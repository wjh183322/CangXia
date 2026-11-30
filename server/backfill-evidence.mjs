import fs from 'node:fs';
import path from 'node:path';
import { validId } from '../shared/backup-protocol.mjs';
import { audioInfo } from '../electron/audio-info.mjs';
import { visibleRecord } from './catalogue.mjs';
import { verifyFormat } from './downloads.mjs';
import { CURRENT_SCHEMA, verifyIdentity, isUuid, openingRead } from './library.mjs';
import { reconcile } from './legacy-rehearsal.mjs';
import { child, directory, fileProof, validateSeal } from './rehearsal-files.mjs';

const collection = (id) => (id === '__all__' ? 'total' : validId(id) ? 'folder:' + id : null);
const validScope = (id) => id === 'total' || (typeof id === 'string' && /^folder:\d{1,30}$/.test(id));
async function imageFormat(file, size, signal) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(12);
    await handle.read(header, 0, header.length, 0);
    let mime;
    if (header[0] === 0xff && header[1] === 0xd8) mime = 'image/jpeg';
    else if (header.readUInt32BE(0) === 0x89504e47) mime = 'image/png';
    else if (header.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp';
    else if (header.toString('ascii', 4, 8) === 'ftyp') mime = 'image/avif';
    await verifyFormat({ file, size }, mime, signal, { handle });
  } finally {
    await handle.close();
  }
}

function workEvidence(id) {
  return {
    id,
    old: null,
    current: null,
    oldMemberships: [],
    currentMemberships: [],
    assets: [],
    currentAssets: [],
    requiredKeys: [],
    archiveVerified: false,
    mediaIssues: [],
    deletions: [],
    history: [],
    currentHistory: [],
    oldTags: [],
    currentTags: [],
    currentTagsVersion: 0,
    currentMediaIssues: []
  };
}

function deletion(table, key, reason) {
  if (['members', 'author_members', 'member'].includes(table)) {
    const delim = table === 'member' ? '/' : ':',
      split = key.lastIndexOf(delim);
    const label = key.slice(0, split),
      id = key.slice(split + 1);
    const sourceId = table === 'member' ? label : table === 'members' ? collection(label) : 'author:' + label;
    if (sourceId && validId(id)) return { id, scope: 'membership', sourceId, reason };
  }
  const scope = {
    works: 'work',
    account: 'account',
    files: 'files',
    downloads: 'files',
    backup_downloads: 'files',
    local_tags: 'tags'
  }[table];
  if (scope && validId(key)) return { id: key, scope, reason };
}

// Follow native committed page receipts. A terminal cursor alone is also produced by sample truncation.
function observedSequence(db, step) {
  const items = db
    .prepare(
      'SELECT work_id,observed FROM source_read_items WHERE job_id=? AND observed IS NOT NULL ORDER BY observed,work_id'
    )
    .all(step.id);
  const ops = db
    .prepare(
      'SELECT input_cursor,job_epoch,auth_epoch,received_count,ordered_refs,result,digest FROM source_page_operations WHERE job_id=? AND abandoned=0'
    )
    .all(step.id);
  const byCursor = new Map(ops.map((op) => [op.input_cursor, op])),
    observed = new Map();
  let next = '0',
    pages = 0,
    count = 0,
    epoch = 0,
    authEpoch;
  while (next !== null) {
    const op = byCursor.get(next);
    if (
      !op?.result ||
      !op.ordered_refs ||
      !/^[a-f0-9]{64}$/.test(op.digest) ||
      !op.auth_epoch ||
      (op.job_epoch === epoch && op.auth_epoch !== authEpoch) ||
      op.job_epoch < Math.max(1, epoch) ||
      op.job_epoch > step.job_epoch ||
      !Number.isSafeInteger(op.received_count) ||
      op.received_count < 0
    )
      return null;
    epoch = op.job_epoch;
    authEpoch = op.auth_epoch;
    byCursor.delete(next);
    const refs = JSON.parse(op.ordered_refs);
    if (!Array.isArray(refs)) return null;
    let rank = -1;
    for (const ref of refs) {
      if (
        !validId(ref?.workId) ||
        !Number.isSafeInteger(ref.rank) ||
        ref.rank <= rank ||
        ref.rank >= op.received_count
      )
        return null;
      rank = ref.rank;
      if (!observed.has(ref.workId)) observed.set(ref.workId, count + rank);
    }
    count += op.received_count;
    next = JSON.parse(op.result)?.savedCursor;
    if (next !== null && typeof next !== 'string') return null;
    pages++;
  }
  if (
    byCursor.size ||
    authEpoch !== step.auth_epoch ||
    epoch !== step.job_epoch ||
    count !== step.received ||
    observed.size !== items.length ||
    items.some((r) => observed.get(r.work_id) !== r.observed)
  )
    return null;
  return { order: items.map((r) => r.work_id), pages };
}
function coverage(db, id, uid) {
  const attempts = [];
  const steps = db
    .prepare(
      `SELECT s.id,s.batch_id,s.mode,s.status,s.outcome,s.superseded,b.started,b.status batch_status,
    r.job_id,r.uid,r.source_id,r.active,r.cursor,r.received,r.job_epoch,r.auth_epoch,r.generation
    FROM read_steps s JOIN read_batches b ON b.id=s.batch_id LEFT JOIN source_read_runs r ON r.job_id=s.id
    WHERE s.source_id=? AND b.uid=? ORDER BY coalesce(r.generation,0) DESC,s.rowid DESC`
    )
    .all(id, uid);
  let chosen;
  for (const step of steps) {
    let reason, seq;
    if (step.mode === 'sample') reason = 'sample';
    else if (step.outcome === 'matched') reason = 'matched';
    else if (step.status === 'review' || step.outcome === 'end-warning') reason = 'shrink';
    else if (step.mode !== 'full') reason = 'not-full-read';
    else if (step.status !== 'complete' || step.outcome !== 'end' || step.superseded) reason = 'unfinished';
    else if (!step.job_id || step.uid !== uid || step.source_id !== id || step.active || step.cursor !== null)
      reason = 'run-mismatch';
    else if (!chosen) {
      seq = observedSequence(db, step);
      if (!seq) reason = 'page-evidence-missing';
      else {
        const old = db.prepare('SELECT count(baseline) n FROM source_read_items WHERE job_id=?').get(step.id).n;
        if (
          (old > 0 && !seq.order.length) ||
          (old >= 20 && seq.order.length < old / 2) ||
          old - seq.order.length >= 1000
        )
          reason = 'shrink';
      }
    } else continue;
    const attempt = {
      runId: step.id,
      batchId: step.batch_id,
      started: step.started,
      mode: step.mode,
      outcome: step.outcome,
      status: step.status,
      batchStatus: step.batch_status,
      reason: reason ?? 'complete'
    };
    attempts.push(attempt);
    if (!reason) chosen = { ...attempt, seq };
  }
  if (!chosen)
    return {
      observedOrder: [],
      coverage: { status: 'insufficient', reason: attempts[0]?.reason ?? 'no-read', attempts }
    };
  return {
    observedOrder: chosen.seq.order,
    coverage: {
      status: 'complete',
      runId: chosen.runId,
      batchId: chosen.batchId,
      started: chosen.started,
      pages: chosen.seq.pages,
      reason: 'complete',
      attempts
    }
  };
}
function historyScope({ source, scope }) {
  if ((!source || source === 'batch') && (scope === '__batch__' || (!scope && source === 'batch')))
    return { sourceKind: 'batch', sourceId: null };
  if (source === 'author' || (!source && typeof scope === 'string' && scope.startsWith('author:'))) {
    const id = typeof scope === 'string' ? scope.replace(/^author:/, '') : '';
    return {
      sourceKind: 'author',
      sourceId:
        /^[A-Za-z0-9_-]{1,240}$/.test(id) && !['__all__', '__batch__'].includes(id) ? 'author:' + id : null
    };
  }
  const id = !source || source === 'collection' ? collection(scope) : null;
  return { sourceKind: id === 'total' ? 'total' : id ? 'folder' : 'unknown', sourceId: id };
}

function currentEvidence(db, uid, sourceIds, oldSources, works, currentFiles) {
  // SAVEPOINT also operates inside a caller-owned consistent read transaction.
  db.exec('SAVEPOINT backfill_read');
  try {
    const libraryId = openingRead(db, 'SELECT library_id FROM library_identity WHERE singleton=1')?.library_id;
    if (!isUuid(libraryId) || verifyIdentity(db, libraryId) !== CURRENT_SCHEMA)
      throw Error('目标库身份或版本未核实。');
    if (db.prepare('SELECT uid FROM source_account WHERE singleton=1').get()?.uid !== uid)
      throw Error('服务库账号与旧备份不符。');
    const names = new Map([['total', '总收藏'], ...oldSources]);
    for (const row of db
      .prepare("SELECT source_id,name FROM read_sources WHERE uid=? AND source_id LIKE 'folder:%'")
      .iterate(uid))
      names.set(row.source_id, row.name);
    const sources = [],
      bySource = new Map();
    for (const w of works.values())
      for (const m of w.oldMemberships) {
        if (m.position === null) continue;
        const order = bySource.get(m.sourceId) ?? [];
        order.push({ id: w.id, pos: m.position });
        bySource.set(m.sourceId, order);
      }
    for (const id of sourceIds ?? names.keys()) {
      const visibleOrder = db
        .prepare(
          `SELECT m.work_id FROM source_members m JOIN works w ON w.id=m.work_id
        WHERE m.source_id=? AND ${visibleRecord} ORDER BY m.order_generation DESC,m.position,m.work_id`
        )
        .all(id)
        .map((r) => r.work_id);
      const ordered = bySource.get(id) ?? [];
      sources.push({
        id,
        name: names.get(id) ?? id,
        oldOrder: ordered.sort((a, b) => a.pos - b.pos).map((m) => m.id),
        visibleOrder,
        ...coverage(db, id, uid)
      });
    }
    const wanted = JSON.stringify([...works.keys()]);
    const subset = '(SELECT value FROM json_each(?))';
    const rows = (query) => db.prepare(query).iterate(wanted);
    for (const r of rows(
      `SELECT w.*,v.version FROM works w LEFT JOIN entity_versions v ON v.entity='tags:'||w.id WHERE w.id IN ${subset}`
    )) {
      const w = works.get(r.id);
      w.current = { ...JSON.parse(r.body), id: r.id, title: r.title };
      w.currentTagsVersion = r.version ?? 0;
      if (w.current.readHidden)
        w.deletions.push({ scope: 'account', origin: 'current', reason: '服务库隐藏了该账号记录' });
    }
    for (const r of rows(`SELECT * FROM work_tags WHERE work_id IN ${subset} ORDER BY tag`))
      works.get(r.work_id).currentTags.push(r.tag);
    for (const r of rows(`SELECT * FROM source_members WHERE work_id IN ${subset} ORDER BY source_id`))
      works.get(r.work_id).currentMemberships.push(r.source_id);
    for (const r of rows(
      `SELECT m.work_id,m.size,m.sha256,m.relative_path,a.key,a.kind,a.mime FROM media_files m LEFT JOIN archive_assets a ON a.id=m.id WHERE work_id IN ${subset}`
    )) {
      currentFiles.push(r);
    }
    for (const r of rows(`SELECT work_id FROM removed_work_records WHERE work_id IN ${subset}`))
      works.get(r.work_id).deletions.push({ scope: 'work', origin: 'current', reason: '服务库已移除作品记录' });
    for (const r of rows(`SELECT r.* FROM membership_removals r LEFT JOIN source_members m USING(source_id,work_id)
      WHERE m.work_id IS NULL AND r.work_id IN ${subset}`))
      works
        .get(r.work_id)
        .deletions.push({
          scope: 'membership',
          sourceId: r.source_id,
          origin: 'current',
          revision: r.revision,
          reason: '服务库已移除此来源归属'
        });
    for (const r of rows(`SELECT i.work_id,json_extract(i.body,'$.file.key') key FROM removal_items i JOIN removal_batches b USING(token)
      WHERE b.scope='files' AND (i.state='done' OR (i.state='ready' AND b.state IN ('running','paused','checking')))
      AND i.work_id IN ${subset}`))
      works
        .get(r.work_id)
        .deletions.push({
          scope: r.key ? 'asset' : 'files',
          key: r.key,
          origin: 'current',
          reason: '服务库文件移除决定'
        });
    for (const r of rows(`SELECT i.run_id,i.kind,i.body,r.started,r.summary FROM read_legacy_items i JOIN read_legacy_runs r ON i.run_id=r.id
      WHERE json_extract(i.body,'$.id') IN ${subset}`)) {
      const body = JSON.parse(r.body),
        summary = JSON.parse(r.summary);
      works.get(body.id).currentHistory.push({
        runId: r.run_id,
        workId: body.id,
        kind: r.kind,
        position: body.position,
        sourceId: historyScope(summary).sourceId,
        started: r.started,
        foundAt: body.foundAt ?? null,
        batchId: summary.batchId ?? null
      });
    }
    return { libraryId, sources };
  } finally {
    db.exec('RELEASE backfill_read');
  }
}

async function legacyAsset(source, a, signal) {
  const result = { key: a.key, kind: a.kind, size: a.size, sha256: a.sha256, status: 'verified' };
  if (a.key === 'metadata') return result; // reconcile already checked both JSON structure and embedded work ID.
  try {
    const file = child(source.directory, a.from.relative);
    if (a.kind === 'audio') await audioInfo(file, signal);
    else if (a.kind === 'video')
      await verifyFormat({ file, size: a.size }, 'video/mp4', signal, { measureVideo: true });
    else await imageFormat(file, a.size, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (sourceIOErrors.has(error.code)) sourceFailure(error);
    result.status = 'invalid';
    result.reason = '资源格式、加密方式或完整性未能核实';
  }
  return result;
}

const sourceIOErrors = new Set([
  'EACCES',
  'EPERM',
  'EBUSY',
  'EIO',
  'ESTALE',
  'ENOTCONN',
  'ETIMEDOUT',
  'ENETDOWN',
  'EHOSTUNREACH',
  'ENODEV'
]);
export function sourceFailure(error) {
  if (sourceIOErrors.has(error.code))
    throw Object.assign(Error('封存来源当前无法读取，无法核实归档内容。'), {
      code: 'BACKFILL_SOURCE_UNAVAILABLE'
    });
  throw error;
}
function mediaDirectoryStamp(root) {
  try {
    directory(root);
    fs.accessSync(root, fs.constants.R_OK);
    const { dev, ino } = fs.lstatSync(root, { bigint: true });
    return dev + '/' + ino;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    sourceFailure(error);
  }
}

// source is one sealSource() manifest. db is the open formal-library connection (normally connect(layout)).
// Orders contain work IDs. A null membership position and an insufficient coverage status are deliberate
// unknowns. Report writers project public fields rather than serializing either source's full work body.
export async function collectEvidence({ source, db, uid, sourceIds, guard, signal = new AbortController().signal }) {
  signal.throwIfAborted();
  if (!validId(uid) || !['nas', 'windows'].includes(source?.kind))
    throw Error('请选择一份同账号的旧 Windows 或 NAS 备份。');
  if (
    sourceIds !== undefined &&
    (!Array.isArray(sourceIds) ||
      !sourceIds.length ||
      sourceIds.some((id) => !validScope(id)) ||
      new Set(sourceIds).size !== sourceIds.length)
  )
    throw Error('收藏来源范围无效。');
  source = await validateSeal(source, signal).catch(sourceFailure);
  const subtree = source.kind === 'nas' ? 'objects' : source.media;
  const archive = path.join(source.directory, subtree);
  const archiveStamp = mediaDirectoryStamp(archive);
  const sealedMediaRoot =
    source.version === 2
      ? source.mediaRootPresent
      : source.files.some((f) => f.relative.startsWith(subtree + '/'));
  const works = new Map(),
    oldSources = new Map(),
    sourceNames = new Map(),
    runs = new Map(),
    standalone = [],
    historySummaries = [],
    removedSources = new Map(),
    homes = new Map();
  function get(id) {
    if (!works.has(id)) works.set(id, workEvidence(id));
    return works.get(id);
  }
  const legacy = await reconcile([source], uid, {
    guard,
    signal,
    onEvidence(row) {
      const { type, key, work, value } = row;
      if (type === 'work') get(work).old = value;
      if (type === 'member') {
        get(work).oldMemberships.push({ sourceId: value.source, position: value.position });
        if (validScope(value.source) && !oldSources.has(value.source))
          oldSources.set(value.source, value.source === 'total' ? '总收藏' : value.source);
      }
      if (type === 'source') {
        sourceNames.set(key, value.name);
        if (validScope(key)) oldSources.set(key, value.name ?? key);
        if (value.readSummary)
          historySummaries.push({
            sourceId: key,
            sourceKind: key === 'total' ? 'total' : validScope(key) ? 'folder' : 'author',
            sourceName: value.name,
            runId: null,
            started: value.readSummary.time ?? null,
            summary: value.readSummary
          });
      }
      if (type === 'tags') get(work).oldTags = value;
      if (type === 'download')
        get(work).requiredKeys = [...new Set([...get(work).requiredKeys, ...(value.requiredKeys ?? [])])];
      if (type === 'home') homes.set(work, value);
      if (type === 'standaloneAsset') standalone.push({ ...value, work });
      if (type === 'uncheckedAsset') {
        get(work).assets.push(value);
        if (value.status === 'invalid') get(work).mediaIssues.push(value.reason);
      }
      if (type === 'protection') {
        if (row.table === 'collections') removedSources.set(collection(key), row.reason);
        // An order collision is a position conflict, not a removal.
        if (row.table === 'member' && row.reason.startsWith('原来源中多件作品占用')) return;
        const d = deletion(row.table, key, row.reason);
        if (d) {
          const { id, ...protection } = d;
          get(id).deletions.push({ ...protection, origin: 'old' });
        }
      }
    }
  }).catch((error) => {
    // A disappearing mount can also fail during the private database copy. Only map
    // filesystem errors that name the sealed source, leaving scratch and SQLite errors intact.
    if (
      typeof error.path === 'string' &&
      (error.path === source.directory || error.path.startsWith(source.directory + path.sep))
    )
      sourceFailure(error);
    throw error;
  });
  const accessible = archiveStamp !== null && sealedMediaRoot;
  for (const row of legacy.rows.filter((r) => r.type === 'run')) {
    const { summary, started } = row.value;
    const scope = historyScope(summary);
    const run = {
      runId: row.key,
      started,
      ...scope,
      sourceName: summary.name || sourceNames.get(scope.sourceId),
      summary
    };
    if (scope.sourceKind === 'folder' && !oldSources.has(scope.sourceId))
      oldSources.set(scope.sourceId, run.sourceName || scope.sourceId);
    runs.set(row.key, run);
    historySummaries.push(run);
  }
  for (const row of legacy.rows.filter((r) => r.type === 'logItem')) {
    const { run, body, kind, position } = row.value,
      parent = runs.get(run);
    const [, workId] = JSON.parse(row.key);
    if (
      !validScope(parent?.sourceId) ||
      !works.has(workId) ||
      body.id !== workId ||
      !Number.isSafeInteger(position) ||
      position < 0
    )
      continue;
    get(workId).history.push({
      runId: run,
      workId,
      sourceId: parent.sourceId,
      started: parent.started,
      foundAt: body.foundAt ?? null,
      batchId: parent.summary.batchId ?? null,
      kind,
      position
    });
  }
  const standaloneKeys = new Set(standalone.map((a) => a.work + '/' + a.key));
  const standalonePaths = new Set(standalone.map((a) => a.from.relative));
  const unknownFiles = legacy.conflicts.filter((c) => c.type === 'file' && !standalonePaths.has(c.key));
  for (const c of legacy.conflicts) {
    const id = c.key.split('/')[0];
    if (['asset', 'home', 'hdCover', 'audioRef', 'download'].includes(c.type) && works.has(id)) {
      if (
        c.type === 'asset' &&
        (standaloneKeys.has(c.key) ||
          get(id).assets.some((a) => id + '/' + a.key === c.key) ||
          c.reason === '旧清单缺少必需文件')
      )
        continue;
      get(id).mediaIssues.push(c.reason);
    }
    if (c.type === 'member') {
      const [sourceId, workId] = c.key.split('/');
      const m = works.get(workId)?.oldMemberships.find((m) => m.sourceId === sourceId);
      if (m) m.position = null;
    }
    if (c.reason === '设备删除待处理副本') {
      const d = deletion(c.type, c.key, c.reason);
      if (d) {
        const { id, ...protection } = d;
        get(id).deletions.push({ ...protection, origin: 'old' });
      }
    }
  }
  const ownedDirs = new Map();
  for (const [id, home] of homes)
    ownedDirs.set([source.media, home.folder, home.workFolder].join('/').normalize('NFC').toLowerCase(), id);
  const uncertain = new Set();
  for (const f of unknownFiles) {
    const owner = ownedDirs.get(path.posix.dirname(f.key).normalize('NFC').toLowerCase());
    uncertain.add(source.kind === 'nas' || !owner ? null : owner);
  }
  for (const w of works.values()) {
    for (const m of w.oldMemberships) {
      if (removedSources.has(m.sourceId))
        w.deletions.push({
          scope: 'membership',
          sourceId: m.sourceId,
          origin: 'old',
          reason: removedSources.get(m.sourceId)
        });
    }
    // A stray object with no verified owner can conceal an otherwise "missing" resource.
    // Windows can localize strays to an established work directory; NAS objects have opaque names.
    if (uncertain.has(null) || uncertain.has(w.id)) w.mediaIssues.push('归档中有未核实归属的文件');
    if (!accessible)
      w.mediaIssues.push(
        archiveStamp === null
          ? '媒体根目录不存在或不可读'
          : '旧封存清单未记录空媒体目录，无法核实封存时的归档范围'
      );
  }
  for (const a of [...legacy.assets, ...standalone]) {
    signal.throwIfAborted();
    const asset = await legacyAsset(source, a, signal);
    get(a.work).assets.push(asset);
    if (asset.status === 'invalid') get(a.work).mediaIssues.push(asset.reason);
  }
  for (const w of works.values()) w.archiveVerified = accessible && w.mediaIssues.length === 0;
  // Check both ends of the byte inspection, including additions that were never referenced by the old index.
  await validateSeal(source, signal).catch(sourceFailure);
  if (mediaDirectoryStamp(archive) !== archiveStamp) throw Error('封存来源的媒体根目录在核验期间变化。');
  signal.throwIfAborted();
  const currentFiles = [];
  const target = currentEvidence(db, uid, sourceIds, oldSources, works, currentFiles);
  const selected = sourceIds && new Set(sourceIds);
  const included = [...works.values()].filter(
    (w) =>
      !selected ||
      w.oldMemberships.some((m) => selected.has(m.sourceId)) ||
      w.currentMemberships.some((id) => selected.has(id)) ||
      w.deletions.some((d) => d.scope === 'membership' && selected.has(d.sourceId)) ||
      w.history.some((h) => selected.has(h.sourceId))
  );
  const selectedWorkIds = selected && new Set(included.map((w) => w.id));
  // Compare only registered service assets. A stale hash or a filename without a typed key
  // cannot establish that the old resource is already present.
  for (const r of currentFiles) {
    if (selectedWorkIds && !selectedWorkIds.has(r.work_id)) continue;
    signal.throwIfAborted();
    const w = get(r.work_id);
    try {
      if (!r.key || !r.kind) throw Error();
      const file = child(path.join(path.dirname(db.location()), 'media'), r.relative_path);
      const proof = await fileProof(file, signal);
      if (proof.sha256 !== r.sha256 || proof.size !== r.size) throw Error();
      if (r.kind === 'audio') await audioInfo(file, signal);
      else if (r.kind !== 'metadata') {
        if (r.kind === 'video' && r.mime !== 'video/mp4') throw Error();
        await verifyFormat({ file, size: r.size }, r.mime, signal, { measureVideo: r.kind === 'video' });
      }
      w.currentAssets.push({ key: r.key, kind: r.kind, size: r.size, sha256: r.sha256 });
    } catch {
      signal.throwIfAborted();
      w.currentMediaIssues.push({ key: r.key, reason: '服务库登记文件、资源种类或内容未能核实' });
    }
  }
  const selectedParents = new Set(
    historySummaries
      .filter((s) => selected?.has(s.sourceId))
      .map((s) => s.summary.batchId)
      .filter(Boolean)
  );
  const authorRuns = new Set(
    historySummaries.filter((s) => s.sourceKind === 'author' && s.runId).map((s) => s.sourceId)
  );
  return {
    uid,
    ...target,
    seal: source.seal,
    identity: legacy.identities[0],
    works: included,
    historySummaries: historySummaries.filter(
      (s) =>
        !(s.sourceKind === 'author' && !s.runId && authorRuns.has(s.sourceId)) &&
        (!selected || selected.has(s.sourceId) || (s.sourceKind === 'batch' && selectedParents.has(s.runId)))
    )
  };
}
