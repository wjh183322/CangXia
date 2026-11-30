import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { child, directory, disjoint, digest, segment, separatePaths } from './rehearsal-files.mjs';
import { collectEvidence, sourceFailure } from './backfill-evidence.mjs';
import { classifyBackfill } from './backfill-preview.mjs';
import { saveBackfillReport, readBackfillReport } from './backfill-report.mjs';
import { previewImport, importApproved } from './migration.mjs';
import { preserveBeforeRollback, verifyRestore, restoreApproved } from './recovery.mjs';
import { connect, CURRENT_SCHEMA, inspectLayout, isUuid, verifyIdentity, writeDurably, syncDirectory } from './library.mjs';

const nameOf = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value))
    throw Error('请选择有效的彩排名称。');
  return segment(value);
};
const readJson = (file) => {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1) throw Error('配置或报告不是独立普通文件。');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};
function configAt(root,inputsRoot,configuration) {
  directory(root);
  for (const n of ['targets', 'reports']) directory(child(root,n));
  for (const n of ['sources','manifests','restores']) directory(child(inputsRoot,n));
  const config = configuration ?? readJson(child(inputsRoot,'rehearsal.json'));
  for (const n of [...Object.keys(config.sources), ...Object.keys(config.restores ?? {})]) nameOf(n);
  if (
    !/^[0-9]{1,30}$/.test(config.uid) ||
    !/^sha256:[a-f0-9]{64}$/.test(config.imageDigest) ||
    typeof config.accountId !== 'string'
  )
    throw Error('请配置彩排账号、来源及镜像摘要。');
  return config;
}
function checkRehearsalPaths(root, inputsRoot, liveRoot, config, selected) {
  const area = (name) => directory(child(['sources','restores','manifests'].includes(name)?inputsRoot:root,name));
  const reports = area('reports'),
    targets = area('targets'),
    sources = area('sources'),
    restores = area('restores'),
    manifests = area('manifests');
  const mountInfo = process.platform === 'linux' ? fs.readFileSync('/proc/self/mountinfo', 'utf8') : null;
  separatePaths([liveRoot, reports, targets, sources, restores, manifests], mountInfo);
  const sourceRoots = Object.keys(config.sources).map((n) => child(sources, nameOf(n)));
  const restoreRoots = Object.keys(config.restores ?? {}).map((n) => child(restores, nameOf(n)));
  const targetRoots = fs.readdirSync(targets).map((n) => child(targets, segment(n)));
  if (selected) {
    const named = child(targets, nameOf(selected));
    if (!targetRoots.includes(named)) targetRoots.push(named);
  }
  separatePaths([liveRoot, reports, manifests, ...sourceRoots, ...restoreRoots, ...targetRoots], mountInfo);
  const operands = restoreRoots.flatMap((base) => [path.join(base, 'snapshot'), path.join(base, 'media')]);
  separatePaths([liveRoot, reports, manifests, ...sourceRoots, ...targetRoots, ...operands], mountInfo);
  return reports;
}
function owner(config, session, accountId) {
  if (accountId !== config.accountId) throw Error('此账号无权访问这组彩排资料。');
  session.read((db) => {
    const active = db.prepare('SELECT uid FROM source_account WHERE singleton=1').get();
    if (active && active.uid !== config.uid) throw Error('当前账号与彩排来源不符。');
  });
}
function filesFor(root, config, names) {
  if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length)
    throw Error('须选择不重复的来源。');
  // All configured current/deletion sources are one protection set. Omitting one could resurrect deleted data.
  if (Object.keys(config.sources).sort().join() !== [...names].sort().join())
    throw Error('必须核对整组已配置来源及删除范围。');
  return [...names].sort().map((n) => registeredSource(root, config, n));
}
function registeredSource(root, config, name) {
  const n = nameOf(name);
  if (!Object.hasOwn(config.sources, n)) throw Error('请选择已登记的封存来源。');
  const file = child(root, 'manifests/' + n + '.json');
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1) throw Error('来源清单无效。');
  const bytes = fs.readFileSync(file);
  if (digest(bytes) !== config.sources[n]) throw Error('来源清单与管理员记录的摘要不符。');
  return { ...JSON.parse(bytes), directory: directory(child(root, 'sources/' + n)) };
}
function boundLibrary(session, uid) {
  return session.read((db) => {
    if (db.prepare('SELECT uid FROM source_account WHERE singleton=1').get()?.uid !== uid)
      throw Error('当前服务库账号与封存来源不符。');
    return db.prepare('SELECT library_id FROM library_identity WHERE singleton=1').get().library_id;
  });
}
async function backfill({ inputsRoot, liveRoot, input, config, libraryId, dir }, guard, signal) {
  const layout = inspectLayout(liveRoot, libraryId);
  if (!layout) throw Error('运行库身份不符。');
  const db = connect(layout);
  const identity = {
    reportId: path.basename(dir),
    uid: config.uid,
    libraryId,
    source: input.source,
    manifestSha256: config.sources[input.source]
  };
  let source;
  try {
    db.exec('BEGIN');
    if (verifyIdentity(db, libraryId) !== CURRENT_SCHEMA) throw Error('运行库身份或版本不符。');
    if (db.prepare('SELECT uid FROM source_account WHERE singleton=1').get()?.uid !== config.uid)
      throw Error('当前服务库账号与封存来源不符。');
    db.exec('COMMIT');
    function readSource() {
      try {
        return registeredSource(inputsRoot, config, input.source);
      } catch (error) {
        // A readable input that fails integrity must never become an availability-only report.
        if (error.code === 'ENOENT')
          throw Object.assign(Error('登记的封存来源或清单当前缺失。'), {
            code: 'BACKFILL_SOURCE_UNAVAILABLE'
          });
        sourceFailure(error);
      }
    }
    source = readSource();
    const evidence = await collectEvidence({
      source,
      db,
      uid: config.uid,
      sourceIds: input.sourceIds,
      guard,
      signal
    });
    if (evidence.libraryId !== libraryId) throw Error('报告比对期间运行库身份变化。');
    readSource();
    const report = classifyBackfill(evidence);
    Object.assign(report.summary, identity);
    return report;
  } catch (error) {
    signal.throwIfAborted();
    if (error.code !== 'BACKFILL_SOURCE_UNAVAILABLE') throw error;
    return {
      summary: {
        ...identity,
        seal: source?.seal ?? null,
        unavailable: error.message,
        counts: null,
        historyCoverage: null
      },
      rows: [],
      sourceOrders: [],
      historySummaries: []
    };
  } finally {
    db.close();
  }
}
async function run(data, guard, signal) {
  const { root, inputsRoot, liveRoot, input, config } = data;
  const action = input.action;
  if (action === 'backfill-preview') return backfill(data, guard, signal);
  if (['verify', 'restore'].includes(action)) {
    const restore = nameOf(input.restore),
      expected = config.restores?.[restore];
    if (!expected) throw Error('请选择配置好的独立恢复副本。');
    const base = directory(child(inputsRoot, 'restores/' + restore));
    const args = {
      snapshot: directory(child(base, 'snapshot')),
      mediaRoot: directory(child(base, 'media')),
      manifestSha256: expected.manifestSha256,
      libraryId: expected.libraryId,
      uid: config.uid,
      guard
    };
    disjoint(liveRoot, args.snapshot);
    disjoint(liveRoot, args.mediaRoot);
    if (action === 'verify')
      return { ...(await verifyRestore(args)), restore, manifestSha256: args.manifestSha256 };
    if (
      input.manifestSha256 !== args.manifestSha256 ||
      input.libraryId !== args.libraryId ||
      input.uid !== config.uid
    )
      throw Error('请重新核对恢复点、库身份和账号后批准。');
    const target = child(root, 'targets/' + nameOf(input.target));
    disjoint(liveRoot, target);
    return restoreApproved({ ...args, target, confirmed: input.confirmed });
  }
  const target = child(root, 'targets/' + nameOf(input.target));
  disjoint(liveRoot, target);
  if (action === 'handoff') {
    if (input.uid !== config.uid || input.confirmed !== true)
      throw Error('请批准当前运行库的独立回退恢复点。');
    const layout = inspectLayout(liveRoot, input.libraryId);
    if (!layout) throw Error('当前运行库身份不符。');
    if (fs.existsSync(target)) throw Error('移交目标名已存在。');
    fs.mkdirSync(target, { mode: 0o700 });
    return preserveBeforeRollback({
      root: liveRoot,
      libraryId: input.libraryId,
      uid: config.uid,
      destination: target,
      imageDigest: config.imageDigest,
      confirmed: true,
      guard
    });
  }
  if (action === 'preserve') {
    const layout = inspectLayout(target, input.libraryId);
    if (!layout) throw Error('找不到指定彩排目标。');
    const db = connect(layout);
    try {
      const published = db
        .prepare(
          "SELECT 1 FROM upgrade_receipts WHERE operation_id=json_extract(body,'$.previewId') AND json_extract(body,'$.libraryId')=? AND json_extract(body,'$.uid')=?"
        )
        .get(input.libraryId, config.uid);
      if (!published) throw Error('仅允许封存本账号已发布的彩排目标。');
    } finally {
      db.close();
    }
    return preserveBeforeRollback({
      root: target,
      uid: config.uid,
      libraryId: input.libraryId,
      imageDigest: config.imageDigest,
      confirmed: input.confirmed,
      guard
    });
  }
  const sources = filesFor(inputsRoot, config, input.sources),
    args = { sources, target, uid: config.uid, imageDigest: config.imageDigest, guard, signal };
  for (const s of sources) disjoint(liveRoot, s.directory);
  if (action === 'preview') return previewImport(args);
  if (action === 'import')
    return importApproved({
      ...args,
      previewId: input.previewId,
      approval: {
        confirmed: input.confirmed === true && input.uid === config.uid,
        uid: input.uid,
        target,
        previewId: input.previewId
      }
    });
  throw Error('彩排操作无效。');
}
function finishReport(dir, name, value) {
  const pending = path.join(dir, name + '.pending');
  writeDurably(pending, JSON.stringify(value));
  fs.renameSync(pending, path.join(dir, name));
  syncDirectory(dir);
}
function saveResult(dir, result, checkDir) {
  const summary = { ...result };
  const audit = summary.conflicts ?? [],
    verification = summary.verification ?? summary;
  if (Array.isArray(summary.inactiveMedia)) {
    for (const r of summary.inactiveMedia) audit.push(r);
    summary.inactiveMedia = summary.inactiveMedia.length;
  }
  for (const key of ['matched', 'missing', 'changed', 'extra'])
    if (Array.isArray(verification[key])) {
      for (const file of verification[key])
        audit.push({
          type: 'media',
          key: file,
          reason: { matched: '已核验', missing: '缺失', changed: '变动', extra: '清单外文件，须另行核对' }[
            key
          ]
        });
      verification[key] = verification[key].length;
    }
  delete summary.conflicts;
  const disk = fs.statfsSync(dir, { bigint: true });
  const needed = BigInt(
    Buffer.byteLength(JSON.stringify(summary)) +
      audit.reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)) + 2, 0) +
      1048576
  );
  if (disk.bavail * disk.bsize < needed) throw Error('独立报告目录空间不足。');
  for (let pos = 0; pos < audit.length; pos += 50) {
    checkDir();
    writeDurably(
      path.join(dir, 'page-' + (pos / 50 + 1) + '.json'),
      JSON.stringify(audit.slice(pos, pos + 50))
    );
  }
  checkDir();
  finishReport(dir, 'result.json', { ...summary, total: audit.length });
}
if (!isMainThread && workerData?.rehearsalWorker) {
  const { flag, dir } = workerData;
  const cancellation=new AbortController(),shared=new Int32Array(flag);
  const cancel=()=>cancellation.abort(Error('彩排已取消或控制权已失效。'));
  const onMessage=message=>{if(message==='cancel')cancel();};
  parentPort.on('message',onMessage);
  const guard = () => {
    if (Atomics.load(shared,0))cancel();
    cancellation.signal.throwIfAborted();
  };
  const checkDir = () => {
    directory(dir);
    const current = fs.lstatSync(dir, { bigint: true });
    if (String(current.dev) + '/' + String(current.ino) !== workerData.reportIdentity)
      throw Error('彩排报告目录身份已变化。');
  };
  const validateOutput = () => {
    checkRehearsalPaths(workerData.root, workerData.inputsRoot, workerData.liveRoot, workerData.config, workerData.input.target);
    checkDir();
  };
  try {
    validateOutput();
    const result = await run(workerData, guard,cancellation.signal);
    guard();
    validateOutput();
    if (workerData.input.action === 'backfill-preview') {
      const summary = saveBackfillReport(dir, result, () => {
        guard();
        checkDir();
      });
      guard();
      validateOutput();
      finishReport(dir, 'result.json', summary);
    } else saveResult(dir, result, checkDir);
    parentPort.postMessage('ready');
  } catch (e) {
    validateOutput();
    let message = e.message;
    if (workerData.input.action === 'backfill-preview') {
      if (e.path || e.syscall) message = '读取封存资料或写入独立报告时发生文件系统错误。';
      else if (e.name !== 'Error' || e.code === 'ERR_SQLITE_ERROR')
        message = '无法解析或核实封存资料及报告结构。';
    }
    finishReport(dir, 'error.json', { message });
  } finally {
    parentPort.off('message',onMessage);
  }
}
export function createRehearsals({ root, liveRoot, inputsRoot=root, configuration }) {
  const running = new Map();
  if (root) {
    directory(root);
    directory(liveRoot);
    disjoint(root, liveRoot);
  }
  function requireConfig() {
    if (!root) throw Error('请在 NAS 配置独立彩排目录和封存清单。');
    return configAt(root,inputsRoot,configuration);
  }
  return {
    handle(session, accountId, input = {}) {
      const config = requireConfig();
      owner(config, session, accountId);
      const reports = checkRehearsalPaths(root, inputsRoot, liveRoot, config, input.target);
      if (input.action === 'list') {
        const jobs = fs
          .readdirSync(reports)
          .filter((id) => isUuid(id) && fs.existsSync(child(reports, id + '/request.json')))
          .map((id) => ({ id, ...readJson(child(reports, id + '/request.json')) }))
          .filter((r) => r.accountId === accountId && r.uid === config.uid)
          .sort((a, b) => b.started.localeCompare(a.started));
        const backfills = input.kind === 'backfill-preview';
        const libraryId = backfills
          ? boundLibrary(session, config.uid)
          : session.read(
              (db) => db.prepare('SELECT library_id FROM library_identity WHERE singleton=1').get().library_id
            );
        const matching = jobs.filter((j) =>
          backfills
            ? j.action === 'backfill-preview' && j.libraryId === libraryId
            : j.action !== 'backfill-preview'
        );
        const page = input.page ?? 1,
          pages = Math.max(1, Math.ceil(matching.length / 50));
        if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw Error('报告页码无效。');
        return {
          sources: Object.keys(config.sources).sort(),
          restores: Object.keys(config.restores ?? {}),
          uid: config.uid,
          libraryId, page, pages,
          jobs: matching.slice((page-1)*50, page*50)
        };
      }
      if (['status', 'cancel', 'backfill-original'].includes(input.action)) {
        if (!isUuid(input.id)) throw Error('彩排编号无效。');
        const dir = directory(child(reports, input.id)),
          request = readJson(child(dir, 'request.json'));
        if (request.accountId !== accountId || request.uid !== config.uid) throw Error('彩排账号不符。');
        const isBackfill = request.action === 'backfill-preview';
        if (isBackfill && request.libraryId !== boundLibrary(session, config.uid))
          throw Error('报告的目标库身份不符。');
        if (input.action === 'backfill-original' && !isBackfill) throw Error('请选择历史收藏报告。');
        if (input.action === 'cancel') {
          running.get(input.id)?.abort();
          return { id: input.id };
        }
        // A result can reach disk just before the worker releases the job slot.
        if (running.has(input.id)) return { state: 'running' };
        if (fs.existsSync(child(dir, 'error.json')))
          return { state: 'failed', ...readJson(child(dir, 'error.json')) };
        if (!fs.existsSync(child(dir, 'result.json')))
          return { state: 'interrupted' };
        const summary = readJson(child(dir, 'result.json'));
        if (isBackfill) return readBackfillReport(dir, input, summary);
        const page = input.page ?? 1;
        if (!Number.isSafeInteger(page) || page < 1 || page > Math.max(1, Math.ceil(summary.total / 50)))
          throw Error('报告页码无效。');
        return {
          state: 'done',
          summary,
          items: summary.total ? readJson(child(dir, 'page-' + page + '.json')) : [],
          page
        };
      }
      if (
        !['preview', 'import', 'verify', 'preserve', 'restore', 'handoff', 'backfill-preview'].includes(
          input.action
        )
      )
        throw Error('彩排操作无效。');
      if (running.size) throw Error('已有彩排正在执行，请先查看或取消。');
      let libraryId;
      if (input.action === 'backfill-preview') {
        if (
          Object.keys(input).some((k) => !['action', 'source', 'sourceIds'].includes(k)) ||
          !Object.hasOwn(config.sources, nameOf(input.source))
        )
          throw Error('请选择一份已登记的封存来源。');
        if (
          input.sourceIds !== undefined &&
          (!Array.isArray(input.sourceIds) ||
            !input.sourceIds.length ||
            new Set(input.sourceIds).size !== input.sourceIds.length ||
            input.sourceIds.some((s) => typeof s !== 'string' || !/^(?:total|folder:\d{1,30})$/.test(s)))
        )
          throw Error('收藏来源范围无效。');
        libraryId = boundLibrary(session, config.uid);
      }
      const id = randomUUID(),
        dir = child(reports, id);
      fs.mkdirSync(dir, { mode: 0o700 });
      const created = fs.lstatSync(dir, { bigint: true }),
        reportIdentity = String(created.dev) + '/' + String(created.ino);
      finishReport(dir, 'request.json', {
        accountId,
        uid: config.uid,
        action: input.action,
        target: input.target ?? null,
        ...(libraryId ? { libraryId, source: input.source } : {}),
        started: new Date().toISOString()
      });
      const flag = new SharedArrayBuffer(4);
      const worker = new Worker(fileURLToPath(import.meta.url), {
        workerData: { rehearsalWorker: true, root, inputsRoot, liveRoot, input, config, flag, dir, reportIdentity, libraryId }
      });
      const abort=()=>{
        if(Atomics.exchange(new Int32Array(flag),0,1)===0)worker.postMessage('cancel');
      };
      const check = setInterval(() => {
        try {
          owner(config, session, accountId);
          if (libraryId && boundLibrary(session, config.uid) !== libraryId) abort();
        } catch {
          abort();
        }
      }, 250);
      check.unref();
      running.set(id, { abort });
      session.signal.addEventListener('abort', abort, { once: true });
      worker.on('error', () => abort());
      worker.once('exit', () => {
        running.delete(id);
        clearInterval(check);
        session.signal.removeEventListener('abort', abort);
      });
      return { id, state: 'running' };
    },
    close() {
      for (const op of running.values()) op.abort();
    }
  };
}
