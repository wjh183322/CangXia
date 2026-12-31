import {workDiagnostic} from './maintenance-diagnostic.mjs';
import {SourceError} from './source-error.mjs';
import {archiveStamp,localArchive,resumeLinkedMetadata,settleRegistration} from './maintenance-registration.mjs';
import {sha256} from '../shared/content-hash.mjs';
import {isUuid} from './library.mjs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { catalogueRevision, confirmedSelection } from './catalogue.mjs';
import { cleanupReason, withWorkFiles } from './files.mjs';
import { refreshCheckedMedia } from './removal.mjs';
import {
  inventoryReasons,
  inspectInventory,
  saveInventoryState
} from './maintenance-inventory.mjs';
import {matches,reportBody,repairSnapshot} from './maintenance-report.mjs';
import {currentSnapshot,finishCurrent,problemCounts} from './maintenance-current.mjs';
import { observedAccess, serverSourceState, hasSourceVerdict } from '../shared/source-state.mjs';
import { recordedWork } from './download-store.mjs';
import { displayCover, mediaList } from './media.mjs';
import { wantedResources } from './downloads.mjs';
import { downloadScope, repairScopeChanged, summarizeRepairJobs, unavailableSourceReason } from './maintenance-queue.mjs';
import { failure } from './service-error.mjs';
import { directory } from './rehearsal-files.mjs';

const invalid = () => failure(400, 'INVALID_CHECK', '检查范围或参数无效。');
const stale = () => failure(409, 'CHECK_CHANGED', '检查结果或资料库已变化，请刷新并重新选择。');
const reasons = {
  ...inventoryReasons,
  NAS_MEDIA_CHECK_AGAIN: '文件状态变化或任务尚未结束，请稍后重新检查。',
  NAS_FILE_CHECK_REQUIRED: '文件状态需要重新检查。',
  NAS_DOWNLOAD_FAILED: '下载未完成，请在下载管理查看原因并重试。',
  NAS_CLEANUP_PENDING: '下载暂存尚待清理，请在下载管理核对。',
  NAS_REGISTRATION_PENDING: '归档登记未完成，请在下载管理重试。',
  SOURCE_ACCESS_DENIED: '来源拒绝访问，请核对当前账号后重试。',
  SOURCE_AUTH: '来源拒绝访问，请重新核对登录或人工验证。',
  SOURCE_TIMEOUT: '来源响应超时，本次无法确认。',
  SOURCE_CHANGED: '核验期间作品或来源状态已改变，请重新核验。',
  SOURCE_RATE_LIMITED: '来源限流，请稍后继续核验。',
  SOURCE_UNKNOWN: '暂时无法核验该作品，请检查来源账号及网络。',
  SOURCE_UNAVAILABLE: unavailableSourceReason,
  CHECK_TARGET_CHANGED: '原检查中的作品记录已移除或替换，请重新选择并检查。',
  CHECK_INTERRUPTED: '检查已中断，可从已提交的位置继续。',
  REPAIR_SCOPE_CHANGED: repairScopeChanged,
  COVER_DISPLAY_FAILED: '客户端显示封面失败，请重新加载并核对 NAS 文件。',
  REPAIR_FAILED: '补齐未入队，请核对账号、原文件及下载记录。'
};
const message = (code) => reasons[code] ?? reasons.NAS_FILE_OPERATION;
const issue = (code, stage, key) => ({ code, stage, ...(key && { key }), reason: message(code) });
const pageSize = 50;
function sourceStamp(db, id) {
  return db
    .prepare(
      "SELECT json_array(json_extract(w.body,'$.remoteState'),json_extract(w.body,'$.sourceStatus'),json_extract(w.body,'$.sourceAttempt'),r.token) stamp FROM works w LEFT JOIN removed_work_records r ON r.work_id=w.id WHERE w.id=?"
    )
    .get(id)?.stamp;
}
function unavailableReason(reason) {
  if (typeof reason !== 'string') return '抖音已确认当前无法访问此作品。';
  if (reason.startsWith('权限限制或已删除')) return '抖音提示作品权限受限或已被删除，当前无法观看。';
  if (reason.startsWith('隐私限制')) return '受作品隐私设置限制，当前账号无法查看。';
  if (/^平台(?:明确提示作品(?:已下架|不存在|已删除)|返回明确的作品删除标记)$/.test(reason)) return reason;
  return '抖音已确认当前无法访问此作品。';
}

// Produce a verdict without writing anything. The caller rechecks the source
// stamp and account in the transaction that publishes the result.
async function inspectSource(downloads, workId, signal) {
  let auth;
  try {
    auth = downloads.sourceAuthorization();
    const type = recordedWork(downloads.store.db, workId)?.type;
    const observed = await downloads.readMediaDetail(workId, auth, signal, type === 'images' ? 'note' : 'video');
    if (observed?.id !== workId) throw invalid();
    const raw = observedAccess(observed);
    const state = raw === 'unchecked' ? 'unknown' : raw;
    const issues = [];
    if (state === 'unavailable') {
      issues.push({ ...issue('SOURCE_UNAVAILABLE', 'source'), reason: unavailableReason(observed.sourceStatus?.reason) });
    } else if (state !== 'available') {
      issues.push(issue('SOURCE_UNKNOWN', 'source'));
    }
    return {
      auth,
      verdict: state === 'available' || state === 'unavailable' ? state : undefined,
      result: { workId, sourceStatus: state, fileStatus: 'complete', repairable: false, issues }
    };
  } catch (error) {
    signal.throwIfAborted();
    const code = ['SOURCE_ACCESS_DENIED', 'SOURCE_AUTH', 'SOURCE_TIMEOUT', 'SOURCE_RATE_LIMITED'].includes(error.code)
      ? error.code : 'SOURCE_UNKNOWN';
    return { auth, limited: code === 'SOURCE_RATE_LIMITED', result: {
      workId, sourceStatus: 'unknown', fileStatus: 'failed', repairable: false, issues: [issue(code, 'source')]
    } };
  }
}

function pageNumber(page = 1) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000000) throw invalid();
  return page;
}
function owned(db, id, owner) {
  const row = db
    .prepare('SELECT * FROM maintenance_runs WHERE id=? AND account=?')
    .get(id, owner.who.accountId);
  if (!row) throw failure(404, 'CHECK_UNKNOWN', '找不到本次检查。');
  return row;
}
function addRun(db, id, kind, ids, account, plan, commonVersions) {
  if (db.prepare("SELECT 1 FROM maintenance_runs WHERE state='running'").get())
    throw failure(409, 'CHECK_BUSY', '已有检查正在进行，请等待或停止。');
  db.prepare("INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES(?,?,?,'running',?)").run(
    id,
    account,
    kind,
    Date.now()
  );
  // Bound the parameter size, keep IDs as strings and retain the original
  // order across batches. Any missing target aborts the enclosing command.
  if(plan){
    let insert,common,offset=0;
    for(const batch of plan.batches){
      if(typeof batch==='string'){
        insert??=db.prepare(`INSERT INTO maintenance_items(run,ordinal,work_id,target_version,repair_scope)
          SELECT ?,?+key,value->>0,value->>1,value->>2 FROM json_each(?)`);
        offset+=insert.run(id,offset,batch).changes;
      }else{
        common??=db.prepare(`INSERT INTO maintenance_items(run,ordinal,work_id,target_version,repair_scope)
          SELECT ?,?+key,value,?,? FROM json_each(?)`);
        const {changes}=common.run(id,offset,batch.revision,batch.scope,batch.ids);
        if(changes!==512)throw stale();
        offset+=changes;
      }
    }
    if(offset!==plan.count)throw stale();
  }else{
    let insert,common;
    for(let offset=0;offset<ids.length;offset+=512){
      const batch=ids.slice(offset,offset+512);
      const revision=commonVersions?.[offset/512];
      if(batch.length===512 && Number.isSafeInteger(revision) && revision>0){
        common??=db.prepare(`INSERT INTO maintenance_items(run,ordinal,work_id,target_version)
          SELECT ?,?+key,value,? FROM json_each(?)`);
        if(common.run(id,offset,revision,JSON.stringify(batch)).changes!==512)throw stale();
      }else{
        insert??=db.prepare(`INSERT INTO maintenance_items(run,ordinal,work_id,target_version)
          SELECT ?,?+items.key,w.id,v.revision FROM json_each(?) items
            CROSS JOIN works w ON w.id=items.value
            CROSS JOIN download_work_versions v ON v.work_id=w.id`);
        if(insert.run(id,offset,JSON.stringify(batch)).changes!==batch.length)throw stale();
      }
    }
  }
  return { id };
}
class RetiredTarget extends Error {}
class ChangedScope extends Error {}

// A higher version may simply be a paused download. The retirement triggers
// separately detect replacement, including DELETE then INSERT while stopped.
function checkTarget(db,run,workId,localRevision,archive){
  const valid=db.prepare(`SELECT i.repair_scope,i.target_version,v.revision FROM maintenance_items i
    JOIN works w ON w.id=i.work_id
    LEFT JOIN download_work_versions v ON v.work_id=i.work_id
    WHERE i.run=? AND i.work_id=? AND i.result IS NULL
      AND (i.target_version IS NULL OR (i.target_version>0 AND v.revision>=i.target_version))`).get(run,workId);
  if(!valid)throw new RetiredTarget();
  if(archive){
    const stamp=archiveStamp(db,workId);
    if(stamp?.revision!==archive.revision || stamp?.digest!==archive.digest)throw new ChangedScope();
  }else if(valid.repair_scope!==null && valid.revision!==(localRevision??valid.target_version))throw new ChangedScope();
  return valid;
}

function checkedSelection(db, s, owner, forRepair = false) {
  if (s?.view === 'current' || s?.view === 'history') throw invalid();
  if (
    !s ||
    !Array.isArray(s.ids) ||
    s.ids.length > 10000 ||
    new Set(s.ids).size !== s.ids.length ||
    s.ids.some((x) => !/^\d{1,40}$/.test(x)) ||
    typeof s.all !== 'boolean'
  )
    throw invalid();
  const run = owned(db, s.id, owner);
  if (run.version !== s.version || s.revision !== catalogueRevision(db) || run.state === 'running')
    throw stale();
  const { where, args } = matches(s);
  const predicate = ' FROM maintenance_items WHERE run=? AND result IS NOT NULL' + where;
  const membership = 'work_id IN (SELECT value FROM json_each(?))';
  const json = JSON.stringify(s.ids);
  if (
    db.prepare('SELECT count(*) n' + predicate + ' AND ' + membership).get(run.id, ...args, json).n !==
    s.ids.length
  )
    throw stale();
  const ids = db
    .prepare(
      'SELECT work_id,target_version' +
        predicate +
        ' AND ' +
        (s.all ? 'NOT ' : '') +
        membership +
        (forRepair ? ` AND (json_extract(result,'$.repairable')=1 OR
          EXISTS (SELECT 1 FROM json_each(result,'$.issues') WHERE json_extract(value,'$.code') IN ('NAS_CLEANUP_PENDING','NAS_REGISTRATION_PENDING')) OR
          (json_extract(result,'$.fileStatus')='complete' AND EXISTS (
            SELECT 1 FROM json_each(result,'$.issues') WHERE json_extract(value,'$.code')='COVER_DISPLAY_FAILED'
          )))` : '') +
        ' ORDER BY ordinal'
    )
    .all(run.id, ...args, json)
    .map(row=>{
      if(row.target_version===0)throw stale();
      return row.work_id;
    });
  return ids;
}
// For diagnostics rebuild user-facing text from an allowlisted step, even
// for an old or externally edited manifest. Never copy native error details.
function cleanupIssue(step) {
  const detail = cleanupReason(step);
  return { ...issue('NAS_CLEANUP_PENDING','cleanup'),
    ...(detail && {cleanupStep:detail.cleanupStep, reason:detail.message}) };
}
function jobIssues(db, id) {
  const rows = db
    .prepare(
      "SELECT j.id,j.state,json_extract(m.body,'$.finalizationPending') register,json_extract(m.body,'$.cleanupPending') cleanup,json_extract(m.body,'$.reason.cleanupStep') cleanupStep FROM download_jobs j LEFT JOIN download_manifests m ON m.id=j.id WHERE j.work_id=?"
    )
    .all(id);
  return describeJobs(db,id,rows);
}
function describeJobs(db,id,rows) {
  const issues = [];
  if (db.prepare('SELECT 1 FROM maintenance_cover_failures WHERE work_id=?').get(id))
    issues.push(issue('COVER_DISPLAY_FAILED', 'cover'));
  for (const job of rows) {
    const scope = downloadScope(job.id, id);
    if (!scope) continue;
    const add = (code, stage) => issues.push({ ...issue(code, stage), jobId: job.id, jobState: job.state, scope });
    if (job.cleanup) issues.push({
      ...cleanupIssue(job.cleanupStep), jobId: job.id, scope,
      ...(job.state === 'cancelled' && { retryCleanup: true })
    });
    if (job.state === 'finalization-pending' || (job.state==='unavailable' && job.register)) add('NAS_REGISTRATION_PENDING', 'registration');
    else if (
      ['failed', 'review', 'waiting-rate', 'waiting-auth'].includes(job.state) ||
      (job.state === 'unavailable' && serverSourceState(recordedWork(db, id)) === 'available')
    )
      add('NAS_DOWNLOAD_FAILED', 'download');
  }
  if (db.prepare('SELECT 1 FROM archive_state WHERE work_id=? AND revision<>completed').get(id))
    issues.push({ ...issue('NAS_REGISTRATION_PENDING', 'registration'), scope: 'archive' });
  return issues;
}
async function files(downloads, id, signal, inspected, onStampChange) {
  const { store, layout } = downloads,
    work = recordedWork(store.db, id);
  if (!work) throw stale();
  const inventory = await inspectInventory({ store, layout, work, signal, wantedResources, onStampChange });
  inspected?.(inventory);
  const { verified, bytes } = inventory,
    issues = [...jobIssues(store.db, id), ...inventory.issues];
  const state = serverSourceState(work);
  if (state === 'unavailable') issues.push(issue('SOURCE_UNAVAILABLE', 'source'));
  if (state === 'unknown') issues.push(issue('SOURCE_UNKNOWN', 'source'));
  const blocked = issues.some(
    (i) =>
      ['NAS_FILE_REVIEW', 'NAS_FILE_PATH', 'NAS_FILE_OPERATION', 'NAS_MEDIA_SET_REVIEW'].includes(i.code) ||
      (i.code === 'NAS_CLEANUP_PENDING' && !i.retryCleanup &&
        !issues.some((j) => j.jobId === i.jobId && j.code === 'NAS_REGISTRATION_PENDING'))
  );
  const pending = issues.some((i) =>
    i.retryCleanup || ['NAS_FILE_MISSING', 'NAS_DOWNLOAD_FAILED', 'NAS_REGISTRATION_PENDING'].includes(i.code)
  );
  return {
    workId: id,
    fileStatus: blocked ? 'blocked' : pending ? 'pending' : 'complete',
    sourceStatus: state,
    repairable: pending && !blocked && state !== 'unavailable',
    verified,
    bytes,
    issues
  };
}
function repairScopes(workId, issues) {
  const scopes = new Map();
  for (const i of issues) {
    if (i.code === 'NAS_CLEANUP_PENDING') continue;
    if (i.jobId) scopes.set(i.scope, { id: i.jobId, scope: i.scope, retry: true });
    else if (i.code === 'NAS_FILE_MISSING' && i.key && i.key !== 'metadata') {
      const scope = i.key === 'audio' ? 'audio' : i.key === 'cover-hd' ? 'cover-hd' : 'media';
      const current = scopes.get(scope) ?? {
        id: scope === 'audio' ? 'audio:' + workId : scope === 'cover-hd' ? 'hd:' + workId : workId,
        scope
      };
      (current.missing ??= new Set()).add(i.key);
      scopes.set(scope, current);
    }
  }
  return [...scopes.values()];
}
// A work can reuse the same ordinary, audio or HD job ID. Bind the failed
// instance and its actual manifest, including earlier verify-only restrictions.
function failedJobProof(db,workId,id){
  const scope=downloadScope(id,workId);
  if(!scope)return;
  const row=db.prepare(`SELECT m.body FROM download_jobs j JOIN download_manifests m
    ON m.id=j.id AND m.work_id=j.work_id
    WHERE j.id=? AND j.work_id=? AND j.state='failed'`).get(id,workId);
  if(!row)return;
  const job=JSON.parse(row.body);
  if(job?.id!==id || job.workId!==workId || job.state!=='failed' || !isUuid(job.instanceId) ||
    !job.auth?.uid || job.manualHold || job.legacyTask || job.cleanupPending || job.finalizationPending ||
    !Array.isArray(job.expected) || !job.expected.length || !Array.isArray(job.completedKeys) ||
    !!job.audioOnly!==(scope==='audio') || !!job.hdInputs!==(scope==='cover-hd'))return;
  return sha256(row.body);
}

// Authorize only abandoned staging directories of an already cancelled
// instance. Never adopt a replacement task or a formal-file retirement.
function cleanupProof(db,workId,id,settling=[]){
  if(!downloadScope(id,workId))return;
  const row=db.prepare(`SELECT m.body FROM download_jobs j JOIN download_manifests m
    ON m.id=j.id AND m.work_id=j.work_id
    WHERE j.id=? AND j.work_id=? AND j.state='cancelled'`).get(id,workId);
  if(!row)return;
  const job=JSON.parse(row.body);
  if(job?.id!==id || job.workId!==workId || job.state!=='cancelled' || !job.cleanupPending ||
    !isUuid(job.instanceId) || job.legacyTask || job.finalizationPending)return;
  const stages=[];
  const pending=db.prepare(`SELECT id,resource_id,stage,body FROM file_commits WHERE work_id=?
    AND (stage NOT IN ('registered','cancelled','cleaned')
      OR (stage='cancelled' AND id IN (SELECT value FROM json_each(?)))
      OR (stage='registered' AND json_type(body,'$.discardPrevious') IS NOT NULL))
    AND json_extract(body,'$.jobId')=? ORDER BY id`);
  for(const item of pending.iterate(workId,JSON.stringify(settling),id)){
    if(!['cancel-cleanup','cancelled'].includes(item.stage)||!isUuid(item.id))return;
    const {checkpoint,...identity}=JSON.parse(item.body);
    if(!identity.directory||!identity.files)return;
    // A successful partial cleanup can drop the old transfer checkpoint.
    // Directory identity, owned names and exact file identities must match.
    stages.push([item.id,item.resource_id,identity]);
  }
  return {id,proof:sha256(JSON.stringify([row.body,stages])),stages:stages.map(entry=>entry[0])};
}

function assertCleanup(db,workId,approved,started){
  // Retiring a stage keeps its original identity. A vanished record does not.
  const now=cleanupProof(db,workId,approved.id,started?approved.stages:[]);
  if(!now || now.proof!==approved.proof)throw new ChangedScope();
}

function checkedFailures(db,result){
  const jobs=[];
  if(result.repairable && result.sourceStatus==='available'){
    for(const item of result.issues){
      if(item.code!=='NAS_DOWNLOAD_FAILED' || item.jobState!=='failed')continue;
      const proof=failedJobProof(db,result.workId,item.jobId);
      if(proof)jobs.push({id:item.jobId,proof});
    }
  }
  return jobs;
}

function retryCheckedJobs(db,workId,result,retries){
  const operations=[];
  for(const {id,proof} of retries){
    const scope=downloadScope(id,workId);
    if(failedJobProof(db,workId,id)!==proof){
      result.issues.push({...issue('REPAIR_SCOPE_CHANGED','download'),jobId:id,scope});
      continue;
    }
    operations.push({id,scope,retry:true});
  }
  return operations;
}
function limitedRepairScopes(db,workId,result,scope){
  if(result.sourceStatus!=='available')return [];
  if(scope.retries)return retryCheckedJobs(db,workId,result,scope.retries);
  const allowed=new Set(scope.keys);
  const gaps=result.issues.filter(i=>i.code==='NAS_FILE_MISSING' && allowed.has(i.key));
  if(!gaps.length)return [];
  // Leave running, held, failed and rate-limited jobs under their original
  // controls. A new report may reselect a previously verify-only resource.
  const lookup=db.prepare(`SELECT state, json_extract(body,'$.reason.code') reason,
    EXISTS(SELECT 1 FROM json_each(body,'$.expected') WHERE value->>'verifyOnly'=1) limited
    FROM download_jobs LEFT JOIN download_manifests USING(id) WHERE id=?`);
  return repairScopes(workId,gaps).filter(operation=>{
    // HD matching needs the original video and cover to be intact.
    if(operation.scope==='cover-hd' && result.issues.some(i=>i.code==='NAS_FILE_MISSING'
      && (i.key==='video'||i.key==='cover')))return false;
    const job=lookup.get(operation.id);
    return !job || job.state==='complete' || (operation.scope==='media' && job.state==='review' &&
      job.limited && job.reason==='NAS_MEDIA_SET_REVIEW');
  });
}
function admitRepairJobs(db, downloads, run, workId, operations, issues, instances) {
  const jobs = [];
  for (const { id, scope, retry, missing } of operations) {
    db.exec('SAVEPOINT maintenance_enqueue');
    try {
      // A fresh recheck can authorize a newly missing resource. Ordinary
      // queue retry keeps the original manifest and cannot widen it.
      const needsBytes =
        retry && missing &&
        db
          .prepare(
            `SELECT 1 FROM download_manifests WHERE id=? AND (
              json_extract(body,'$.finalizationPending')=1 OR
              (json_extract(body,'$.state')='review'
                AND json_extract(body,'$.reason.code')='NAS_MEDIA_SET_REVIEW' AND EXISTS (
                SELECT 1 FROM json_each(body,'$.expected') WHERE json_extract(value,'$.verifyOnly')=1
              )))`
          )
          .get(id);
      const response =
        retry && !needsBytes
          ? downloads.control(db, { action: 'retry', jobId: id })
          : downloads.enqueue(
              db,
              [workId],
              { media: 'repair', audio: 'audio', 'cover-hd': 'repair-cover' }[scope],
              scope === 'media' ? missing : undefined
            );
      const {state,instance}=db.prepare(`SELECT j.state, json_extract(m.body,'$.instanceId') instance
        FROM download_jobs j LEFT JOIN download_manifests m ON m.id=j.id AND m.work_id=j.work_id
        WHERE j.id=? AND j.work_id=?`).get(id,workId)??{};
      if(instances && !isUuid(instance))throw stale();
      if (
        !(response.queued || response.existing) ||
        !['queued', 'running', 'paused', 'pausing', 'awaiting-registration'].includes(state)
      )
        throw stale();
      db.prepare('INSERT INTO maintenance_queue_links VALUES(?,?,?)').run(run, workId, id);
      if(instances)instances[id]=instance;
      jobs.push({ id, scope, state });
      db.exec('RELEASE maintenance_enqueue');
    } catch (error) {
      if (!db.isTransaction) throw error;
      db.exec('ROLLBACK TO maintenance_enqueue; RELEASE maintenance_enqueue');
      jobs.push({ id, scope, state: 'failed' });
      issues.push({ ...issue('REPAIR_FAILED', 'download'), jobId: id, scope });
    }
  }
  return jobs;
}
// A report version changes in the same transaction as its item results.
// Keep only aggregate counts, never permissions, selection scopes or item data.
function reportCounts(db, run, cache) {
  const prior = cache.get(run.id);
  if (prior?.version === run.version) return prior;
  const totals = db.prepare('SELECT count(*) n,count(result) done FROM maintenance_items WHERE run=?')
    .get(run.id);
  const entry = { ...totals, version: run.version };
  if (!prior && cache.size >= pageSize * 2) cache.delete(cache.keys().next().value);
  cache.set(run.id, entry);
  return entry;
}

function summary(db, r, counts) {
  const { n, done } = counts;
  return {
    id: r.id,
    pendingJobs: db.prepare('SELECT count(*) n FROM maintenance_queue_links WHERE run=?').get(r.id).n,
    kind: r.kind,
    state: r.state,
    created: r.created,
    version: r.version,
    revision: catalogueRevision(db),
    total: n,
    processed: done,
    reason: r.reason ? message(r.reason) : null,
    totals: r.totals ? JSON.parse(r.totals) : null
  };
}
function reportItem(raw,history){
  const {observedAt,updatedAt,atCheck,checkedVersion,checkedJobs,checkedCleanup,checkedArchive,jobInstances,...current}=JSON.parse(raw);
  if(!history)return current;
  // Legacy rows may already include later updates. Never manufacture a
  // check time or an original observation from the latest queue state.
  const initial=atCheck ?? current;
  return {
    ...initial,workId:current.workId,observedAt:observedAt??null,
    evidence:observedAt?'observed':'legacy',
    ...(atCheck && {followUp:current})
  };
}

function getCheckPage(db, input, owner, cache,history=false) {
  const run = owned(db, input.id, owner),
    requested = pageNumber(input.page);
  if (input.version !== undefined && run.version !== input.version) throw stale();
  const { where, args } = matches(input,history),
    from = ' FROM maintenance_items WHERE run=? AND result IS NOT NULL' + where;
  const counts = reportCounts(db, run, cache);
  const progress = summary(db, run, counts);
  const count = where ? db.prepare('SELECT count(*) n' + from).get(run.id, ...args).n : progress.processed;
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const page = input.follow === true ? Math.min(pages, requested) : requested;
  if (page > pages) throw invalid();
  const items = db
    .prepare('SELECT result' + from + ' ORDER BY ordinal LIMIT ? OFFSET ?')
    .all(run.id, ...args, pageSize, (page - 1) * pageSize)
    .map((r) => reportItem(r.result,history));
  const key=history?'initialStages':'stages';
  counts[key] ??= db
    .prepare(
      `SELECT json_extract(j.value,'$.stage') stage,count(DISTINCT i.work_id) n
        FROM maintenance_items i,json_each(${reportBody('i.result',history)},'$.issues') j WHERE i.run=? GROUP BY stage`
    )
    .all(run.id);
  return {
    ...progress,
    ...(history && {view:'history'}),
    count,
    pages,
    page,
    items,
    stageCounts: Object.fromEntries(counts[key].map((r) => [r.stage, r.n]))
  };
}
function diagnostic(db, { workId }, owner) {
  if (typeof workId !== 'string' || !/^\d{1,40}$/.test(workId)) throw invalid();
  const work = recordedWork(db, workId);
  if (!work) throw failure(404, 'WORK_UNKNOWN', '找不到作品。');
  return workDiagnostic(db,workId,owner.who.accountId,work,{issue,cleanupIssue,describeJobs,reasons});
}
async function storageUsage(downloads, signal, update) {
  const { layout, store } = downloads;
  const totals = store.db
    .prepare(
      'SELECT (SELECT count(*) FROM works WHERE id NOT IN(SELECT work_id FROM removed_work_records)) works,(SELECT count(*) FROM source_members) memberships,(SELECT count(*) FROM media_files) registeredFiles,(SELECT count(*) FROM download_jobs) jobs'
    )
    .get();
  Object.assign(totals, { archiveBytes: 0, stagingBytes: 0, files: 0, links: 0 });
  layout.assertCurrent();
  // Windows may legitimately supply TEMP in 8.3 form; enumerate the verified
  // ordinary directory under its native canonical path, including drive casing.
  const canonicalRoot=()=>fs.realpath(directory(layout.media));
  const media=await canonicalRoot(), staging=path.join(media,path.relative(layout.media,layout.staging));
  const stack = [media],
    seen = new Set();
  while (stack.length) {
    signal.throwIfAborted();
    layout.assertCurrent();
    const dir = stack.pop(),
      stat = await fs.lstat(dir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(dir)) !== dir ||
        (await canonicalRoot())!==media) throw Error('directory changed');
    const handle = await fs.opendir(dir);
    for await (const entry of handle) {
      signal.throwIfAborted();
      const file = path.join(dir, entry.name),
        st = await fs.lstat(file, { bigint: true });
      if (st.isSymbolicLink()) {
        totals.links++;
        continue;
      }
      if (st.isDirectory()) {
        stack.push(file);
        continue;
      }
      if (!st.isFile()) continue;
      const key = String(st.dev) + '/' + String(st.ino);
      if (seen.has(key)) continue;
      seen.add(key);
      totals.files++;
      totals[file.startsWith(staging + path.sep) ? 'stagingBytes' : 'archiveBytes'] += Number(st.size);
      if (totals.files % 128 === 0) update(totals);
    }
    const after = await fs.lstat(dir, { bigint: true });
    if (stat.dev !== after.dev || stat.ino !== after.ino || (await fs.realpath(dir)) !== dir ||
        (await canonicalRoot())!==media)
      throw Error('directory changed');
    update(totals);
  }
  return totals;
}

export function createMaintenance({ library, downloads }) {
  const active = new Map();
  const reports = new Map();
  function startCheck(db, { payload, operationId }, owner) {
    const { kind, selection } = payload;
    if (selection?.view === 'history' ||
        (selection!==undefined && (kind==='reconcile' || kind==='storage'))) throw invalid();
    if (selection?.view === 'current') {
      if (!downloads || !['files','source'].includes(kind) || !owner.prepared?.currentTargets)throw invalid();
      const ids=owner.prepared.currentTargets(db);
      if (!ids.length || ids.length!==selection.confirmedCount)throw stale();
      return addRun(db,operationId,kind,ids,owner.who.accountId,undefined,owner.prepared.commonVersions);
    }
    if (kind === 'reconcile') {
      if (!downloads || payload.revision !== catalogueRevision(db)) throw stale();
      const ids = db
        .prepare('SELECT work_id FROM archive_state WHERE revision<>completed ORDER BY work_id')
        .all()
        .map((r) => r.work_id);
      if (!ids.length) throw failure(409, 'NO_ARCHIVE_WORK', '没有待整理的归档。');
      return addRun(db, operationId, kind, ids, owner.who.accountId);
    }
    if (!['files', 'source', 'storage'].includes(kind) || !downloads) throw invalid();
    const ids =
      kind === 'storage'
        ? []
        : selection?.id
          ? checkedSelection(db, selection, owner)
          : confirmedSelection(db, selection, owner, { collect: true });
    return addRun(db, operationId, kind, ids, owner.who.accountId);
  }
  function repairReport(db,payload,owner){
    const {report}=payload.selection;
    if(!downloads || !report || typeof report.id!=='string' ||
      Object.keys(payload).length!==1 || Object.keys(payload.selection).length!==2 ||
      Object.keys(report).some(key=>!['id','version','revision','stage','ids','all','confirmedCount','fileStatus','sourceStatus'].includes(key)) ||
      !['files','cover','download','cleanup','registration'].includes(report.stage) || !Number.isSafeInteger(report.confirmedCount) ||
      report.confirmedCount<1 || !Array.isArray(report.ids) || report.ids.length>10000 ||
      typeof report.all!=='boolean' || new Set(report.ids).size!==report.ids.length ||
      report.ids.some(id=>typeof id!=='string' || !/^\d{1,40}$/.test(id)))throw invalid();
    const run=owned(db,report.id,owner);
    if(run.kind!=='files' || run.state!=='complete' || run.version!==report.version ||
      catalogueRevision(db)!==report.revision)throw stale();
    matches(report);
    return report;
  }
  function retryRepair(db, { operationId, payload }, owner) {
    if(payload.selection?.view==='current'){
      const report=repairReport(db,payload,owner);
      const plan=owner.prepared?.repairPlan ? owner.prepared.repairPlan(db) : repairSnapshot(db,report);
      if(plan.count!==report.confirmedCount || plan.revision!==report.revision)throw stale();
      return addRun(db,operationId,'repair',null,owner.who.accountId,plan);
    }
    const ids = checkedSelection(db, payload.selection, owner, true);
    if (!ids.length) throw failure(409, 'NO_REPAIR_WORK', '所选作品没有需要复查或可自动处理的问题。');
    return addRun(db, operationId, 'repair', ids, owner.who.accountId);
  }
  function control(db, { payload }, owner) {
    const run = owned(db, payload.id, owner);
    if (payload.action === 'stop') {
      db.prepare(
        "UPDATE maintenance_runs SET state='paused',version=version+1 WHERE id=? AND state='running'"
      ).run(run.id);
    } else if (payload.action === 'resume') {
      if (
        !['failed', 'paused'].includes(run.state) ||
        db.prepare("SELECT 1 FROM maintenance_runs WHERE state='running'").get()
      )
        throw stale();
      db.prepare("UPDATE maintenance_runs SET state='running',reason=NULL,version=version+1 WHERE id=?").run(
        run.id
      );
    } else throw invalid();
    return { id: run.id, action: payload.action };
  }
  // Only the current worker can commit these results. On resume, start a
  // fresh scan at the first gap, including gaps in an older interrupted run.
  function* pendingWorks(session, id, guard) {
    let after = -1;
    for (;;) {
      const rows = session.read(db => {
        guard(db);
        return db.prepare(`SELECT ordinal,work_id FROM maintenance_items
          WHERE run=? AND ordinal>? AND result IS NULL ORDER BY ordinal LIMIT 64`).all(id, after);
      });
      if (!rows.length) return;
      for (const row of rows) {
        yield row.work_id;
        after = row.ordinal;
      }
    }
  }
  function storeResult(db, id, workId, result, observedAt=new Date().toISOString(), atCheck) {
    db.prepare('UPDATE maintenance_items SET result=? WHERE run=? AND work_id=?').run(
      JSON.stringify({...result,observedAt,atCheck,...(atCheck && {updatedAt:new Date().toISOString()})}), id, workId
    );
    db.prepare('UPDATE maintenance_runs SET version=version+1 WHERE id=?').run(id);
  }

  async function verifyOne(id, workId, session, signal, guard, commit) {
    const prior = session.read(db => {
      guard(db);
      return {stamp:sourceStamp(db,workId), revision:catalogueRevision(db)};
    });
    const identity = library.observeWorkIdentities(prior.revision);
    try {
      const {auth, verdict, result, limited} = await inspectSource(downloads, workId, signal);
      const applied = commit(db => {
        identity.checkRevision(catalogueRevision(db));
        const changed = () => {
          storeResult(db,id,workId,{
            workId, sourceStatus:serverSourceState(recordedWork(db,workId)),
            fileStatus:'failed', repairable:false, issues:[issue('SOURCE_CHANGED','source')]
          });
          // Do not replay a superseded target, or advance past a real limit.
          if (limited && db.prepare('SELECT 1 FROM maintenance_items WHERE run=? AND result IS NULL LIMIT 1').get(id))
            return pause();
          return false;
        };
        const pause = () => {
          // Resume at the first pending ordinal, without replaying earlier results.
          db.prepare("UPDATE maintenance_runs SET state='paused',reason='SOURCE_RATE_LIMITED',version=version+1 WHERE id=?").run(id);
          return true;
        };
        if (!prior.stamp || !identity.same(workId) || prior.stamp !== sourceStamp(db,workId)) return changed();
        if (auth) {
          const current = downloads.sourceAuthorization();
          if (current.sessionKey !== auth.sessionKey || current.authEpoch !== auth.authEpoch || current.uid !== auth.uid)
            throw stale();
          // A new browser profile can retain the same account and session.
          // Discard the old observation but preserve the account's rate limit.
          if (current.profileId !== auth.profileId) return limited ? pause() : changed();
          const checkedAt = new Date().toISOString();
          if (verdict) {
            const record = {state:verdict, method:'platform', checkedAt};
            if (verdict === 'unavailable') record.reason = result.issues[0].reason;
            db.prepare(
              "UPDATE works SET body=json_set(json_remove(body,'$.sourceAttempt'),'$.remoteState',?,'$.sourceStatus',json(?)) WHERE id=?"
            ).run(verdict,JSON.stringify(record),workId);
            if (verdict === 'unavailable') downloads.fenceUnavailable(db,workId);
          } else {
            const code = result.issues[0]?.code ?? 'SOURCE_UNKNOWN';
            const attempt = JSON.stringify({state:'unknown', method:'platform', checkedAt, code, reason:message(code)});
            // A failed check must not destroy a verdict or turn a list hint into one.
            if (hasSourceVerdict(recordedWork(db, workId)))
              db.prepare("UPDATE works SET body=json_set(body,'$.sourceAttempt',json(?)) WHERE id=?").run(attempt,workId);
            else
              db.prepare("UPDATE works SET body=json_set(body,'$.sourceAttempt',json(?),'$.sourceStatus',json(?)) WHERE id=?")
                .run(attempt,attempt,workId);
          }
        }
        if (limited) return pause();
        storeResult(db,id,workId,result);
        return true;
      });
      if (applied && verdict === 'unavailable') downloads.stopUnavailable(workId);
      return applied && limited;
    } finally {
      identity.release();
    }
  }
  async function processFiles(id, workId, kind, session, signal, guard, commit, target, advance) {
    const scope=target.repair_scope===null?null:JSON.parse(target.repair_scope);
    if(scope && (kind!=='repair' || scope.version!==1 || typeof scope.report!=='string' ||
      !Array.isArray(scope.keys) || scope.keys.some(key=>typeof key!=='string' || !/^(?:cover|cover-hd|audio|video|image-\d{1,6})$/.test(key))))
      throw new ChangedScope();
    if(scope?.retries!==undefined && (scope.keys.length || !Array.isArray(scope.retries) ||
      scope.retries.length>3 || scope.retries.some(job=>!job || !downloadScope(job.id,workId) ||
        typeof job.proof!=='string' || !/^[0-9a-f]{64}$/.test(job.proof)) ||
      new Set(scope.retries.map(j=>j.id)).size!==scope.retries.length))throw new ChangedScope();
    if(scope?.cleanup!==undefined && (scope.keys.length || scope.retries || !Array.isArray(scope.cleanup) ||
      scope.cleanup.length>3 || scope.cleanup.some(job=>!job || !downloadScope(job.id,workId) ||
        typeof job.proof!=='string' || !/^[0-9a-f]{64}$/.test(job.proof) || !Array.isArray(job.stages) ||
        !job.stages.length || job.stages.some(id=>!isUuid(id))) ||
      new Set(scope.cleanup.map(j=>j.id)).size!==scope.cleanup.length))throw new ChangedScope();
    if(scope?.archive && (scope.keys.length || scope.cleanup || scope.retries ||
      !Number.isSafeInteger(scope.archive.revision) || scope.archive.revision<0 ||
      typeof scope.archive.digest!=='string' || !/^[0-9a-f]{64}$/.test(scope.archive.digest) ||
      (scope.archive.journal!==undefined && (typeof scope.archive.journal!=='string' ||
        !/^[0-9a-f]{64}$/.test(scope.archive.journal))) ||
      typeof scope.archive.missing!=='boolean'))throw new ChangedScope();
    let scanRevision,metadataVerified;
    const changes=[];
    const inventory=()=>withWorkFiles(downloads.layout,workId,()=>{
      session.guard(downloads.store.db);
      // A prior owner may have finished registration while this scan was
      // waiting. Read the version only after acquiring the file lock.
      scanRevision=guard(downloads.store.db).revision;
      return files(downloads,workId,signal,info=>{metadataVerified=info.metadataVerified;},
        kind==='files'?change=>changes.push(change):undefined);
    });
    let result, operations = [];
    if (kind === 'reconcile') {
      const outcome = await downloads.archive.reconcileArchive({
        workId,
        signal,
        guard: () => session.read(guard)
      });
      const pending = !!outcome.pending;
      result = {
        workId,
        sourceStatus: serverSourceState(recordedWork(downloads.store.db, workId)),
        fileStatus: pending ? 'failed' : 'complete',
        repairable: pending,
        issues: pending ? [
          { ...issue('NAS_REGISTRATION_PENDING', 'registration'), scope: 'archive' },
          ...jobIssues(downloads.store.db, workId).filter(i => i.stage === 'download')
        ] : []
      };
    } else result = await inventory();
    const observedAt=new Date().toISOString();
    const atCheck=kind==='repair'?structuredClone(result):undefined;
    if(scope?.archive){
      const proof=scope.archive;
      const current=session.read(db=>{guard(db);return localArchive(db,result);});
      if(current){
        if(current.revision!==proof.revision || current.digest!==proof.digest ||
           current.journal!==proof.journal || (current.missing&&!proof.missing))
          throw new ChangedScope();
        const authorize=()=>session.read(db=>guard(db,proof).revision);
        const resumeMetadata=proof.journal && (check=>resumeLinkedMetadata(downloads.store,workId,proof,(db,version)=>{
          check();
          session.guard(db);
          if(version===undefined)guard(db);
          else if(guard(db,proof).revision!==version)
            throw new SourceError('NAS_ARCHIVE_STALE','登记后的作品已变化，请重新检查。');
        }));
        const outcome=await downloads.archive.reconcileArchive({
          workId,signal,expectedRevision:proof.revision,guard:authorize,resumeMetadata
        });
        if(proof.journal && outcome.errors?.[0]?.code==='NAS_ARCHIVE_STALE')throw new ChangedScope();
        advance(authorize());
        result=await inventory();
        result.registration=outcome.pending || !metadataVerified || result.issues.some(i=>i.stage==='files'||
          (i.stage==='registration' && !i.jobId))
          ? 'failed':'complete';
      }
    }
    if(scope?.cleanup?.length){
      for(const approved of scope.cleanup){
        let started=false;
        const check=()=>session.read(db=>{
          guard(db);
          assertCleanup(db,workId,approved,started);
          started=true;
        });
        check();
        const revision=await downloads.retryCancelledCleanup(workId,approved.id,check);
        if(revision!==undefined)advance(revision);
      }
      result=await inventory();
    }
    if (kind === 'repair' && !scope && result.issues.some(i => i.retryCleanup)) {
      for (const i of result.issues.filter(i => i.retryCleanup))
        await downloads.retryCancelledCleanup(workId, i.jobId, () => session.read(guard));
      result = await inventory();
    }
    if (kind === 'repair' && !scope && result.repairable) {
      operations = repairScopes(workId, result.issues);
      if (
        result.issues.some(
          (i) => i.scope === 'archive' || (i.code === 'NAS_FILE_MISSING' && i.key === 'metadata')
        )
      ) {
        if (operations.length) result.registration = 'pending';
        else {
          const outcome = await downloads.archive.reconcileArchive({
            workId,
            signal,
            guard: () =>
              session.read((db) => {
                guard(db);
                if (serverSourceState(recordedWork(db, workId)) === 'unavailable') throw stale();
              })
          });
          result.registration = outcome.pending ? 'failed' : 'complete';
          if (!outcome.pending)
            result.issues = result.issues.filter(
              (i) => i.scope !== 'archive' && !(i.code === 'NAS_FILE_MISSING' && i.key === 'metadata')
            );
        }
      }
    }
    const publish=()=>commit((db,current) => {
      if(scope?.archive && result.registration==='complete' && !settleRegistration(db,result,scope.archive))
        throw new ChangedScope();
      if (kind === 'files' || kind === 'repair') {
        const mediaIssues = result.issues.filter(
          (i) => i.stage === 'files' || i.code === 'NAS_MEDIA_SET_REVIEW'
        );
        if(changes.length && !mediaIssues.length){
          if(current.revision===scanRevision && refreshCheckedMedia(db,downloads.layout,workId,changes)){
            result.refreshedMedia=changes.length;
          }else{
            // Recording a transient block as a file-state change would
            // itself invalidate a pending batch's confirmed work version.
            result.issues.push(issue('NAS_MEDIA_CHECK_AGAIN','files'));
            result.fileStatus='blocked';
            result.repairable=false;
            return storeResult(db,id,workId,result,observedAt);
          }
        }
        saveInventoryState(db, workId, mediaIssues);
        // Saving the inventory may itself advance the work version. Do not
        // certify a scan interrupted by a change to its work or queue.
        if(kind==='files' && current.revision===scanRevision &&
          (mediaIssues.length || result.issues.some(i=>['cover','download','cleanup','registration'].includes(i.stage)))){
          result.checkedVersion=db.prepare('SELECT revision FROM download_work_versions WHERE work_id=?').get(workId)?.revision;
          if(result.issues.some(i=>i.stage==='registration'||i.key==='metadata'))result.checkedArchive=localArchive(db,result);
          if(result.issues.some(i=>i.stage==='download'))result.checkedJobs=checkedFailures(db,result);
          if(result.issues.some(i=>i.stage==='cleanup'))result.checkedCleanup=result.issues
            .filter(i=>i.retryCleanup).map(i=>cleanupProof(db,workId,i.jobId)).filter(job=>job?.stages.length);
        }
      }
      if (kind === 'repair') {
        result.queued = false;
        if (result.repairable) {
          if(scope)operations=limitedRepairScopes(db,workId,result,scope);
          const jobInstances=scope ? {} : undefined;
          const jobs = admitRepairJobs(db, downloads, id, workId, operations, result.issues, jobInstances);
          if (jobs.length)
            result = summarizeRepairJobs({
              ...result,
              jobInstances,
              jobs,
              queued: jobs.some((j) => j.state !== 'failed')
            });
          else if (result.registration) {
            result.fileStatus = result.registration === 'complete' ? 'complete' : 'failed';
            result.repairable = result.registration !== 'complete';
          }
        }
      }
      storeResult(db, id, workId, result, observedAt, atCheck);
    });
    if(changes.length)await withWorkFiles(downloads.layout,workId,publish);
    else publish();
    if (result.queued) void downloads.run().catch(() => {});
  }

  async function run(id, session, signal) {
    const guard = (db) => {
      signal.throwIfAborted();
      const run = db.prepare('SELECT * FROM maintenance_runs WHERE id=?').get(id);
      if (run?.state !== 'running') throw stale();
      return run;
    };
    const commit = (fn) =>
      session.write((db) => {
        guard(db);
        return fn(db);
      });
    const kind = session.read((db) => guard(db).kind);
    if (kind === 'storage') {
      await storageUsage(downloads, signal, (totals) =>
        commit((db) =>
          db
            .prepare('UPDATE maintenance_runs SET totals=?,version=version+1 WHERE id=?')
            .run(JSON.stringify(totals), id)
        )
      );
    } else
      for (const workId of pendingWorks(session, id, guard)) {
        signal.throwIfAborted();
        let localRevision;
        const guardItem=(db,archive)=>{
          guard(db);
          return checkTarget(db,id,workId,localRevision,archive);
        };
        const commitItem=fn=>commit(db=>{
          return fn(db,checkTarget(db,id,workId,localRevision));
        });
        try {
          // A prefetched ID alone never authorizes a later incarnation.
          session.guard(downloads.store.db);
          const target=checkTarget(downloads.store.db,id,workId);
          if(kind==='source'){
            if(await verifyOne(id,workId,session,signal,guardItem,commitItem))return;
          }else await processFiles(id,workId,kind,session,signal,guardItem,commitItem,target,v=>{localRevision=v;});
        } catch(error) {
          if(!(error instanceof RetiredTarget || error instanceof ChangedScope))throw error;
          commit(db=>storeResult(db,id,workId,{
            workId,sourceStatus:'unchecked',fileStatus:'blocked',repairable:false,
            issues:[error instanceof ChangedScope ? issue('REPAIR_SCOPE_CHANGED','files') :
              kind==='source'?issue('SOURCE_CHANGED','source'):issue('CHECK_TARGET_CHANGED','registration')]
          }));
        }
        await nextTurn();
      }
    commit((db) =>
      db.prepare("UPDATE maintenance_runs SET state='complete',version=version+1 WHERE id=?").run(id)
    );
  }
  function wake(receipt, session) {
    if (!['start-check', 'retry-repair', 'control-check'].includes(receipt.kind)) return;
    const id = receipt.id;
    if (receipt.action === 'stop') {
      if (
        session.read((db) => db.prepare('SELECT state FROM maintenance_runs WHERE id=?').get(id)?.state) ===
        'paused'
      )
        active.get(id)?.controller.abort();
      return;
    }
    if (active.has(id)) {
      const slot = active.get(id);
      if (slot.signal.aborted)
        void slot.task.then(() => {
          if (!session.signal.aborted) wake(receipt, session);
        });
      return;
    }
    if (
      session.read((db) => db.prepare('SELECT state FROM maintenance_runs WHERE id=?').get(id)?.state) !==
      'running'
    )
      return;
    const controller = new AbortController(),
      signal = AbortSignal.any([session.signal, controller.signal]);
    const task = nextTurn()
      .then(() => run(id, session, signal))
      .catch(() => {
        if (signal.aborted) return;
        // A replaced service or grant may no longer publish results. Acquisition pauses abandoned runs.
        try {
          session.write((db) =>
            db
              .prepare(
                "UPDATE maintenance_runs SET state='failed',reason='CHECK_INTERRUPTED',version=version+1 WHERE id=? AND state='running'"
              )
              .run(id)
          );
        } catch {}
      })
      .finally(() => active.delete(id));
    active.set(id, { task, controller, signal });
  }
  return {
    repairReport,
    finishCurrent: (snapshot,input,owner)=>finishCurrent(snapshot,input,owner,issue),
    commands: {
      'start-check': startCheck,
      'retry-repair': retryRepair,
      'control-check': control,
      'cover-display': (db, { payload: { workId, failed, identity } }) => {
        if (
          typeof workId !== 'string' ||
          !/^\d{1,40}$/.test(workId) ||
          typeof failed !== 'boolean' ||
          !recordedWork(db, workId)
        )
          throw invalid();
        const cover = displayCover(mediaList(db, workId));
        if (!cover || cover.version !== identity?.version || cover.resourceId !== identity?.resourceId)
          throw stale();
        const version = JSON.stringify([cover.resourceId, cover.version]);
        const change = failed
          ? db
              .prepare(
                'INSERT INTO maintenance_cover_failures(work_id,version) VALUES(?,?) ON CONFLICT(work_id) DO UPDATE SET version=excluded.version WHERE version IS NOT excluded.version'
              )
              .run(workId, version)
          : db.prepare('DELETE FROM maintenance_cover_failures WHERE work_id=?').run(workId);
        return { workId, changed: !!change.changes };
      },
      'mark-source-unavailable': (db, { payload }) => {
        if (
          typeof payload.workId !== 'string' ||
          !/^\d{1,40}$/.test(payload.workId) ||
          payload.revision !== catalogueRevision(db)
        )
          throw stale();
        const state = { state: 'unavailable', method: 'manual', checkedAt: new Date().toISOString() };
        if (
          !db
            .prepare(
              "UPDATE works SET body=json_set(json_remove(body,'$.sourceAttempt'),'$.remoteState','unavailable','$.sourceStatus',json(?)) WHERE id=?"
            )
            .run(JSON.stringify(state), payload.workId).changes
        )
          throw invalid();
        downloads?.fenceUnavailable(db, payload.workId);
        return { workId: payload.workId, sourceStatus: 'unavailable' };
      }
    },
    queries: {
      'check-current': (db,input,owner)=>finishCurrent(currentSnapshot(db,input,false),input,owner,issue),
      'check-page': (db, input, owner) => getCheckPage(db, input, owner, reports),
      'check-history-page': (db,input,owner)=>getCheckPage(db,input,owner,reports,true),
      'work-diagnostic': diagnostic,
      'validate-check-selection': (db, s, owner) => s?.view==='current'
        ? finishCurrent(currentSnapshot(db,s,true),s,owner,issue)
        : {count:checkedSelection(db,s,owner).length},
      'check-history': (db, { page = 1, kind, views }, owner) => {
        const offset = (pageNumber(page) - 1) * pageSize;
        if (kind !== undefined && !['files', 'source', 'storage', 'repair', 'reconcile'].includes(kind))
          throw invalid();
        const rows = db
          .prepare(
            'SELECT * FROM maintenance_runs WHERE account=?' +
              (kind ? ' AND kind=?' : '') +
              ' ORDER BY rowid DESC LIMIT ? OFFSET ?'
          )
          .all(owner.who.accountId, ...(kind ? [kind] : []), pageSize + 1, offset);
        return {
          items: rows.slice(0, pageSize).map((r) => summary(db, r, reportCounts(db, r, reports))),
          hasMore: rows.length > pageSize,
          page,
          revision: catalogueRevision(db),
          ...(!kind && (views===1 && downloads ? {maintenanceViews:1} : {problems:problemCounts(db)})),
          pendingArchive: db.prepare('SELECT count(*) n FROM archive_state WHERE revision<>completed').get().n
        };
      }
    },
    wake,
    close: () => {
      for (const slot of active.values()) slot.controller.abort();
      return Promise.allSettled([...active.values()].map((s) => s.task));
    }
  };
}
