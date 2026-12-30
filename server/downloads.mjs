import {freezeBackupBlock,previewBackup as previewBackupBlock,inspectBackup,stageBackup,reconcileBackup,recordFirstBackupArchive} from './backup-admission.mjs';
import { createDownloadScheduler } from './download-scheduling.mjs';
import { observeQueueCounts, queueCounts } from './queue-counts.mjs';
import { abortable } from '../electron/browser-api.mjs';
import { createMediaGate, mediaLimit, mediaLimitMessage, releaseManualLimit } from './media-limit.mjs';
import {decodeJob,getJob,priorJob,putJob as put,fenceUnavailable} from './download-records.mjs';
import {legacyCleanupProof,legacyCleanupKey,admitPreviewBatch,admitBatch,admissionThreshold,batchList,batchPage,controlBatches,dispatchBatches} from './download-batches.mjs';
import {inspectInventory} from './maintenance-inventory.mjs';
import {downloadScope,sharedRepairPeers,needsResourceWork} from './maintenance-queue.mjs';
import {isUuid} from './library.mjs';
import {removalOwnsFiles} from './removal.mjs';
import { createArchive } from './archive.mjs';
import { assessCover } from './covers.mjs';
import { comparableResolution } from '../electron/hd-cover.mjs';
import { createHash,randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { contentHash } from '../shared/content-hash.mjs';
import {sourceStateSql, validMediaTarget, candidateDigest, coverObject, freeze, wantedResources, matchesSavedTarget, downloadStatus, installDownloadStatus} from './download-resources.mjs';
export {candidateDigest,wantedResources} from './download-resources.mjs';
import { imageDimensions } from '../electron/media-info.mjs';
import { createCardPreviews } from './card-previews.mjs';
import { transferAsset } from '../electron/resumable-transfer.mjs';
import { SourceError } from './source-error.mjs';
import { openDownloadStore, recordedWork } from './download-store.mjs';
import { avifDimensions } from './avif-dimensions.mjs';
import { audioInfo } from '../electron/audio-info.mjs';
import {
  archiveRevision,
  assertFileStage,
  assertResourceCurrent,
  currentHDCover,
  assertWorkFiles,
  cleanFileStages,
  ensureHome,
  fileReason,
  finalizeWorkFiles,
  openFileStage,
  openStagedPartial,
  recoverFileCommits,
  registeredAssetProof,
  resolveResource,
  stageCheckpoints,
  sealTransfer,
  stagedTransfer,
  discardInvalidTransfer,
  trackStagedFile,
  verifyAndPlace,
  workFileBarrier,
  withWorkFiles
} from './files.mjs';

const redirectCodes = [301, 302, 303, 307, 308];
const mediaTypes = new Map([
  ['image/jpeg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/avif', '.avif']
]);
const mimeByExtension = new Map(
  [...mediaTypes].map(([mime, ext]) => [ext, mime]).concat([['.mp4', 'video/mp4']])
);
const storage = new Set(['ENOSPC', 'EIO', 'EACCES', 'EPERM', 'EROFS', 'EMFILE', 'ENFILE', 'EDQUOT', 'EBUSY']);
const failure = (code, message) => new SourceError(code, message);
const formatError = () => failure('NAS_MEDIA_FORMAT', '文件格式或内容校验未通过。');

const needsReview = () => failure('NAS_MEDIA_SET_REVIEW', '作品资源身份或数量已改变，请重新核对。');
const notAvailable = () => failure('NAS_MEDIA_UNAVAILABLE', '此资源没有可用的来源地址。');
const retryableStatus = new Set([401, 403, 404, 410]);
const sourceRetry = (error) =>
  retryableStatus.has(error?.httpStatus) || error?.code === 'NAS_MEDIA_UNAVAILABLE';

function hdSourceProof(db, workId) {
  const hdInputs = {},
    hdSources = {};
  for (const asset of db
    .prepare("SELECT * FROM archive_resources WHERE work_id=? AND key IN ('video','cover')")
    .all(workId)) {
    const proof = registeredAssetProof(db, workId, asset);
    if (!proof?.identity || !proof.mtimeNs) throw needsReview();
    hdInputs[asset.key] = asset.sha256;
    hdSources[asset.key] = {
      identity: proof.resourceIdentity ?? null,
      observation: proof.observationIdentity ?? null,
      group: proof.group ?? null,
      selectedIdentity: proof.selectedCoverIdentity ?? null,
      fileIdentity: proof.identity,
      mtimeNs: proof.mtimeNs
    };
  }
  if (!hdSources.video) throw needsReview();
  return { hdInputs, hdSources };
}

function assertHDSources(frozen, sources) {
  for (const [key, proof] of Object.entries(sources)) {
    const target = frozen.expected.find((item) => item.key === key);
    if (!target) throw needsReview();
    const urls = frozen.candidates[key];
    if (key === 'cover') {
      // A manifest's preferred URI can belong to a different variant than the pixel winner.
      if (proof.group && urls.some((url) => coverObject(url) === proof.group)) continue;
      if (target.sourceIdentity && target.identity === proof.selectedIdentity) continue;
      if (!proof.group && proof.observation && proof.observation === candidateDigest(urls)) continue;
    } else if (
      target.identity === proof.identity &&
      (target.sourceIdentity || (proof.observation && proof.observation === candidateDigest(urls)))
    )
      continue;
    throw needsReview();
  }
}

export function verifyHDRegistration(db, workId, expected) {
  const current = hdSourceProof(db, workId);
  if (
    contentHash(current.hdInputs) !== contentHash(expected.hdInputs) ||
    (expected.hdSources && contentHash(current.hdSources) !== contentHash(expected.hdSources))
  )
    throw needsReview();
  assertHDSources(freeze(recordedWork(db,workId), false), current.hdSources);
  return current.hdSources;
}

function refreshCandidates(job, work) {
  const observed = wantedResources(work, job.audioOnly);
  if (observed.length !== job.expected.length) throw needsReview();
  for (const [index, expected] of job.expected.entries()) {
    const candidate = observed[index];
    if (candidate.key !== expected.key || candidate.kind !== expected.kind) throw needsReview();
    // The verified detail may add an original-cover URI ahead of its old page-cover URI.
    // This exception only reads candidates for HD repair. The video still has to match its frozen identity.
    if (job.hdInputs && expected.key === 'cover') continue;
    if (expected.sourceIdentity && candidate.sourceIdentity) {
      if (expected.sourceIdentity !== candidate.sourceIdentity) throw needsReview();
      continue;
    }
    const before = job.candidates[expected.key];
    if (!before.length && ['video', 'cover'].includes(expected.key)) continue;
    if (candidateDigest(before) !== candidateDigest(candidate.candidates)) throw needsReview();
  }
  return Object.fromEntries(observed.map((candidate) => [candidate.key, candidate.candidates]));
}

function extension(contentType, kind) {
  const mime = contentType?.split(';', 1)[0].trim().toLowerCase();
  if (
    kind === 'audio' &&
    [
      'audio/mpeg',
      'audio/mp3',
      'audio/mp4',
      'audio/x-m4a',
      'audio/aac',
      'audio/wav',
      'audio/x-wav',
      'application/octet-stream'
    ].includes(mime)
  )
    return '.bin';
  if (kind === 'video' && ['video/mp4', 'video/x-m4v', 'application/octet-stream'].includes(mime))
    return '.mp4';
  if (kind === 'image' && mediaTypes.has(mime)) return mediaTypes.get(mime);
  throw formatError();
}

async function headAt(file, size, position) {
  const bytes = Buffer.allocUnsafe(size);
  if ((await file.read(bytes, 0, size, position)).bytesRead !== size) throw formatError();
  return bytes;
}

async function isoBoxes(file, size, signal, start = 0) {
  const boxes = new Map(),
    mediaData = [], tracks=[];
  let at = start;
  let count = 0;
  while (at < size) {
    signal.throwIfAborted();
    if (++count > 4096 || size - at < 8) throw formatError();
    const header = await headAt(file, 8, at);
    const type = header.toString('ascii', 4, 8);
    let length = header.readUInt32BE(0);
    let headerBytes = 8;
    if (length === 0) length = size - at;
    if (length === 1) {
      if (size - at < 16) throw formatError();
      length = Number((await headAt(file, 8, at + 8)).readBigUInt64BE());
      headerBytes = 16;
    }
    if (length < headerBytes || length > size - at) throw formatError();
    const extent = { at: at + headerBytes, length: length - headerBytes };
    if (!boxes.has(type)) boxes.set(type, extent);
    if (type === 'mdat') mediaData.push(extent);
    if(type==='trak')tracks.push(extent);
    at += length;
  }
  return { boxes, mediaData, tracks };
}

async function videoResolution(file,tracks,signal){
  let resolution;
  for(const track of tracks){
    const children=(await isoBoxes(file,track.at+track.length,signal,track.at)).boxes;
    const media=children.get('mdia'),header=children.get('tkhd');
    if(!media||!header)continue;
    const handler=(await isoBoxes(file,media.at+media.length,signal,media.at)).boxes.get('hdlr');
    if(!handler||handler.length<12||(await headAt(file,4,handler.at+8)).toString('ascii')!=='vide')continue;
    const version=(await headAt(file,1,header.at))[0],offset=version===1?12:0;
    if(version>1||header.length<84+offset)throw formatError();
    const values=await headAt(file,44,header.at+40+offset);
    let width=values.readUInt32BE(36)/65536,height=values.readUInt32BE(40)/65536;
    if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<=0||height<=0)throw formatError();
    if(values.readInt32BE(0)===0&&Math.abs(values.readInt32BE(4))===65536&&Math.abs(values.readInt32BE(12))===65536&&values.readInt32BE(16)===0)
      [width,height]=[height,width];
    if(resolution&&(width!==resolution.width||height!==resolution.height))throw formatError();
    resolution={width,height};
  }
  if(!resolution)throw formatError();
  return resolution;
}

async function verifyPng(file, size, signal, prefix) {
  let at = 8;
  let hasData = false;
  let start = 0, window = prefix, buffer;
  // Chunks and their CRCs are contiguous on disk. Keep the prefix already read by verifyFormat.
  async function bytesAt(position, minimum) {
    if (position + minimum > size) throw formatError();
    if (position < start || position + minimum > start + window.length) {
      buffer ??= Buffer.allocUnsafe(Math.min(size, 512 * 1024));
      const length = Math.min(buffer.length, size - position);
      let filled = 0;
      while (filled < minimum) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled);
        if (!bytesRead) throw formatError();
        filled += bytesRead;
      }
      start = position;
      window = buffer.subarray(0, filled);
    }
    return window.subarray(position - start);
  }
  for (let chunks = 0; chunks < 16384 && at + 12 <= size; chunks++) {
    signal.throwIfAborted();
    const header = await bytesAt(at, 8);
    const length = header.readUInt32BE();
    const type = header.toString('ascii', 4, 8);
    const tail = at + 8 + length;
    if (
      tail + 4 > size ||
      !/^[A-Za-z]{4}$/.test(type) ||
      (chunks === 0 ? type !== 'IHDR' || length !== 13 : type === 'IHDR')
    )
      throw formatError();
    let crc = crc32(header.subarray(4, 8));
    for (let offset = at + 8; offset < tail; ) {
      signal.throwIfAborted();
      const part = (await bytesAt(offset, 1)).subarray(0, tail - offset);
      crc = crc32(part, crc);
      offset += part.length;
    }
    if (crc !== (await bytesAt(tail, 4)).readUInt32BE()) throw formatError();
    if (type === 'IDAT' && length > 0) hasData = true;
    at = tail + 4;
    if (type === 'IEND' && length === 0 && hasData && at === size) return;
    if (type === 'IEND') break;
  }
  throw formatError();
}

export async function verifyFormat(asset, mime, signal, {measureVideo=false,handle:opened}={}) {
  signal.throwIfAborted();
  const { file, size } = asset;
  if (size < 16) throw formatError();
  const handle = opened ?? await open(file, 'r');
  try {
    const bytes = await headAt(handle, Math.min(size, 64 * 1024), 0);
    if (mime === 'video/mp4' || mime === 'image/avif') {
      const { boxes, mediaData } = await isoBoxes(handle, size, signal);
      const brand = boxes.get('ftyp');
      if (!brand || brand.length < 8 || brand.length > 512) throw formatError();
      const flags = await headAt(handle, brand.length, brand.at);
      const brands = [flags.toString('ascii', 0, 4)];
      for (let index = 8; index + 4 <= flags.length; index += 4)
        brands.push(flags.toString('ascii', index, index + 4));
      const movie = boxes.get('moov');
      if (
        mime === 'video/mp4' &&
        movie?.length &&
        boxes.get('mdat')?.length > 0 &&
        brands.some((value) => /^(?:iso[m2-9]|mp4[12]|avc1|M4V |dash)$/.test(value))
      ){
        const {tracks}=await isoBoxes(handle,movie.at+movie.length,signal,movie.at);
        if(!tracks.some(t=>t.length>0))throw formatError();
        return measureVideo?await videoResolution(handle,tracks,signal):{};
      }
      if (
        mime === 'image/avif' &&
        brands.some((value) => /^avi[fs]$/.test(value)) &&
        boxes.get('meta')?.length > 0
      ) {
        const meta = boxes.get('meta');
        if (meta.length > 2 * 1024 * 1024) throw formatError();
        try {
          return avifDimensions(await headAt(handle, meta.length, meta.at), mediaData);
        } catch {
          throw formatError();
        }
      }
      throw formatError();
    }

    const { width, height } = imageDimensions(bytes);
    if (!width || !height) throw formatError();
    if (mime === 'image/png') {
      if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
        await verifyPng(handle, size, signal, bytes);
        return { width, height };
      }
    }
    if (mime === 'image/jpeg') {
      const end = await headAt(handle, 2, size - 2);
      if (bytes.subarray(0, 2).toString('hex') === 'ffd8' && end.toString('hex') === 'ffd9')
        return { width, height };
    }
    if (
      mime === 'image/webp' &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP' &&
      bytes.readUInt32LE(4) === size - 8
    )
      return { width, height };
    throw formatError();
  } finally {
    if (!opened) await handle.close();
  }
}

const invalid = () => failure('INVALID_DOWNLOAD', '下载选择或队列操作无效。');
const authRequired = () => failure('LOGIN_REQUIRED', '请在 Windows 核验原账号并手动继续下载。');
const authErrors = new Set([
  'LOGIN_REQUIRED',
  'SOURCE_SESSION_LOST',
  'ACCOUNT_MISMATCH',
  'SOURCE_AUTH',
  'SOURCE_VERIFICATION'
]);
const retryStates = new Set(['failed', 'waiting-auth', 'waiting-rate', 'finalization-pending', 'review']);
const stopping = new Set(['pausing', 'cancelling']);
const bindingSql = 'SELECT uid,profile_id,session_key,auth_epoch FROM source_account,download_auth,download_options';
function binding(db, statement = db.prepare(bindingSql), includeProfile = false) {
  const value = statement.get();
  if (!value?.profile_id) throw authRequired();
  const auth = { uid: value.uid, sessionKey: value.session_key, authEpoch: value.auth_epoch };
  // Bind in-flight reads only. Durable queue manifests survive a same-session login.
  if (includeProfile) auth.profileId = value.profile_id;
  return auth;
}
// A broken pending plan cannot authorize any network or file work. Recheck
// under the writer lock so that a replacement job is never quarantined.
function rejectPendingPlan(db,id,state,filter){
  const row=db.prepare(`SELECT m.body,j.state FROM download_manifests m JOIN download_jobs j ON j.id=m.id
    WHERE j.id=? AND m.work_id=j.id AND j.work_id=j.id AND j.state IN ('queued','review','paused')`).get(id);
  if(!row || (state==='review' && row.state!=='queued'))return null;
  try{decodeJob(db,id,row.body);return null;}
  catch(error){
    if(error.code!=='NAS_QUEUE_PLAN_INVALID')throw error;
    const job=JSON.parse(row.body);
    if(filter && publicJob(job).state!==filter)return false;
    job.state=state;
    job.reason={code:error.code,message:error.message};
    db.prepare('UPDATE download_manifests SET body=? WHERE id=?').run(JSON.stringify(job),id);
    db.prepare('UPDATE download_jobs SET state=? WHERE id=?').run(state,id);
    db.exec('UPDATE download_options SET revision=revision+1');
    return true;
  }
}

function publicJob(job) {
  const state = ['queued', 'paused', 'pausing','awaiting-registration'].includes(job.state)
    ? 'waiting'
    : retryStates.has(job.state) || job.cleanupPending
      ? 'failed'
      : job.state;
  const n = job.completedKeys.length,
    total = job.queuedPlan?.count ?? job.expected?.length ?? 0;
  const partial =
    job.phase === 'transferring' && job.byteTotal ? Math.min(1, (job.bytes || 0) / job.byteTotal) : 0;
  const detail =
    job.phase === 'transferring' && job.bytes
      ? ' · 当前资源已传 ' + (job.bytes / 1048576).toFixed(1) + ' MiB'
      : '';
  const verified = n + '/' + total + ' 项已校验' + detail;
  const message = job.reason?.message || (job.audioOnly && job.state === 'paused' ? '已暂停' : verified);
  return {
    id: job.id,
    workId: job.workId,
    title: job.title,
    state,
    downloadState: job.state,
    manualHold: !!job.manualHold,
    phase: job.phase,
    message: job.manualHold ? (job.state === 'pausing' ? '正在单独暂停' : '已单独暂停') + ' · ' + message : message,
    reason: job.reason,
    progress: job.state === 'complete' ? 100 : total ? Math.min(99, Math.floor((100 * (n + partial)) / total)) : 0,
    bytes: job.bytes || 0,
    cleanupPending: job.cleanupPending,
    filesComplete: job.filesComplete,
    finalizationPending: job.finalizationPending
  };
}
const tabs = {
  active: ['queued', 'running', 'paused', 'pausing', 'cancelling','awaiting-registration'],
  failed: [...retryStates],
  complete: ['complete'],
  unavailable: ['unavailable']
};
function filterSql(tab) {
  if (tab === 'all') return '1';
  if (!Object.hasOwn(tabs, tab)) throw invalid();
  const states=tab==='failed'?[...tabs.failed,'cancelled']:tabs[tab];
  const match = 'j.state IN (' + states.map((s) => "'" + s + "'").join(',') + ')';
  return tab==='failed' ? match+" AND (j.state<>'cancelled' OR json_extract(m.body,'$.cleanupPending')=1)" : match;
}
const join = ' FROM download_manifests m JOIN download_jobs j ON m.id=j.id WHERE m.hidden=0 AND ';
// Bind a restored-source retry to the visible job instance and work revision.
// A page read never changes a queue state or reauthorizes any download.
const retryViewSql = `SELECT v.revision,m.body FROM download_jobs j
  JOIN download_manifests m ON m.id=j.id AND m.work_id=j.work_id
  JOIN works w ON w.id=j.work_id JOIN download_work_versions v ON v.work_id=w.id
  WHERE j.id=? AND j.work_id=? AND j.state='unavailable' AND m.hidden=0
    AND (${sourceStateSql})='available'`;
function recoveredRetry(row, job) {
  if (!row || job.state !== 'unavailable') return;
  const scope = downloadScope(job.id,job.workId);
  if (!scope || !isUuid(job.instanceId) || !job.auth?.uid || job.cleanupPending ||
      job.finalizationPending || job.manualHold || job.legacyTask || !Array.isArray(job.completedKeys) ||
      !(job.expected?.length || job.queuedPlan?.count) ||
      !!job.audioOnly !== (scope === 'audio') || !!job.hdInputs !== (scope === 'cover-hd')) return;
  return contentHash([job.id,job.workId,row.revision,row.body]);
}

function downloadPage(db, { tab = 'active', page = 1 } = {}, audioOnly=false) {
  if (!Number.isSafeInteger(page) || page < 1) throw invalid();
  const audioFilter=audioOnly && ['waiting','running'].includes(tab);
  const condition=audioFilter ? (tab==='running'?"j.state='running'":"j.state IN ('queued','paused','pausing','awaiting-registration')") : filterSql(tab);
  let rows,total;
  if(!audioOnly && (tab==='complete'||tab==='all')){
    // A dense history can walk the manifest order directly without a sort.
    const query=join+condition;
    total=db.prepare('SELECT COUNT(*) AS n'+query).get().n;
    const offset=Math.min(page-1,Math.max(0,Math.ceil(total/50)-1))*50;
    rows=db.prepare('SELECT m.id,m.work_id,m.body'+query+' ORDER BY m.rowid DESC LIMIT 50 OFFSET ?').all(offset);
  }else{
    const family = audioOnly ? "j.id LIKE 'audio:%' AND " : "";
    const active = tab === 'active';
    // Filter on the compact job rows before opening any matching manifest.
    // Materialize only positions and priority. Count, clamp and read in one snapshot.
    const priority = active ? "CASE j.state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END" : "0";
    const order = active ? 'priority, position' : 'position DESC';
    rows=db.prepare(`WITH eligible AS MATERIALIZED (
      SELECT m.rowid AS position,${priority} AS priority
      FROM download_jobs j CROSS JOIN download_manifests m ON m.id=j.id
      WHERE ${family}${condition} AND m.hidden=0
    ), summary AS (SELECT count(*) n FROM eligible),
    visible AS MATERIALIZED (
      SELECT position,priority FROM eligible ORDER BY ${order}
      LIMIT 50 OFFSET (SELECT min(?,max(0,(n-1)/50))*50 FROM summary)
    )
    SELECT summary.n,m.id,m.work_id,m.body FROM summary LEFT JOIN visible ON 1
      LEFT JOIN download_manifests m ON m.rowid=visible.position ORDER BY ${order}`).all(page-1);
    total=rows[0].n;
    if(!total)rows=[];
  }
  const pages=Math.max(1,Math.ceil(total/50));
  page=Math.min(page,pages);
  const retryView = tab === 'unavailable' ? db.prepare(retryViewSql) : null;
  const jobs = rows.map(r => {
    const job = JSON.parse(r.body);
    const row = publicJob(job);
    const recovered = retryView && r.id===job.id && r.work_id===job.workId && retryView.get(r.id,r.work_id);
    if (recovered) {
      row.sourceRecovered = true;
      row.retryVersion = recoveredRetry(recovered,job);
      row.message = row.retryVersion ? '来源已恢复正常，等待单独重试。' :
        job.finalizationPending ? '来源正常，请复查归档登记。' : '来源正常，请核对原任务和文件。';
    }
    return row;
  });
  return {total, page, pages, jobs};
}
function queueState(db, audioOnly=false, rows=queueCounts(db)) {
  const opts = db.prepare('SELECT * FROM download_options').get();
  const limit=mediaLimit(db);
  const batches=batchList(db,audioOnly);
  const family = audioOnly?"j.id LIKE 'audio:%' AND ":"";
  const counts = { waiting: 0, running: 0, complete: 0, failed: 0, unavailable: 0 };
  for (const r of rows) {
    const n = audioOnly ? r.audio : r.n;
    if (!n) continue;
    const key = tabs.active.includes(r.state)
      ? r.state === 'running'
        ? 'running'
        : 'waiting'
      : r.state === 'cancelled' || retryStates.has(r.state)
        ? 'failed'
        : r.state;
    counts[key] = (counts[key] || 0) + n;
  }
  return {
    summary: true,
    ...(!audioOnly && { supportsJobHold: true }),
    batches,
    ...(limit && {pauseReason:mediaLimitMessage(limit)}),
    paused: audioOnly?(batches.some(b=>b.state==='paused')||rows.some(r=>r.audio && ['paused','pausing'].includes(r.state))):!!(opts.paused||limit?.manual),
    revision: opts.revision,
    concurrency: opts.concurrency,
    counts,
    running: counts.running > 0,
    jobs: counts.running ? db
      .prepare('SELECT m.body' + join + family + "j.state='running' LIMIT 6")
      .all()
      .map((r) => publicJob(JSON.parse(r.body))) : []
  };
}
function selectionRows(query) {
  return `WITH selected AS (${query.sql}), statuses AS MATERIALIZED (
    SELECT w.id,${downloadStatus} AS group_name,j.state AS job_state,m.id AS manifest_id
    FROM selected s JOIN works w ON w.id=s.id LEFT JOIN download_jobs j ON j.id=w.id
    LEFT JOIN download_manifests m ON m.id=j.id)`;
}
function previewQuery(db,query) {
  installDownloadStatus(db);
  const report={selected:0,unavailable:0,unsaved:0,partial:0,complete:0,checking:0,existing:0,excludedTasks:0};
  for(const row of db.prepare(selectionRows(query)+` SELECT group_name,count(*) AS n,
    count(*) FILTER(WHERE job_state IN ('queued','running','paused','pausing','awaiting-registration')) AS existing,
    count(*) FILTER(WHERE job_state NOT IN ('complete','unavailable','cancelled') AND manifest_id IS NOT NULL) AS excluded
    FROM statuses GROUP BY group_name`).all(...query.params)){
    report.selected+=row.n;report[row.group_name]=row.n;
    if(row.group_name==='unsaved')report.existing+=row.existing;
    else report.excludedTasks+=row.excluded;
  }
  return report;
}
function classifyAdmission(db,ids) {
  installDownloadStatus(db);
  const rows=db.prepare(`SELECT s.value AS id,v.revision,${downloadStatus} AS status,
    j.state,m.id AS manifest,json_extract(m.body,'$.legacyTask') AS legacy,
    json_extract(m.body,'$.cleanupPending') AS cleaning,json_extract(m.body,'$.instanceId') AS instanceId,
    CASE WHEN m.id IS NOT NULL AND j.state NOT IN ('complete','cancelled') AND
      json_extract(m.body,'$.instanceId') IS NULL THEN ${legacyCleanupProof} END AS legacyIdentity
    FROM json_each(?) s JOIN works w ON w.id=s.value
    JOIN download_work_versions v ON v.work_id=s.value LEFT JOIN download_jobs j ON j.id=w.id
    LEFT JOIN download_manifests m ON m.id=j.id ORDER BY s.key`).all(JSON.stringify(ids)).map(row=>{
      const existing=row.manifest&&!row.legacy&&(tabs.active.includes(row.state)||row.cleaning);
      const remove=row.manifest&&!['complete','cancelled'].includes(row.state);
      // New admissions always get a UUID. An older manifest remains distinguishable
      // from its replacement even when the ordinary queue ID is reused.
      const cleanupId=remove?(row.instanceId??legacyCleanupKey(row.legacyIdentity)):null;
      const eligible=existing?'existing':'pending';
      return {id:row.id,version:row.revision,status:row.status,cleanupId,
        unsaved:row.status==='unsaved'?eligible:remove?'remove':'skipped',
        missing:['unsaved','partial'].includes(row.status)?eligible:'skipped'};
    });
  return rows;
}

// Only preview and confirmation compare media digests. Dispatch checks the
// persisted work version and the current action, without rebuilding the proof.
function admissionRows(db, ids) {
  const rows = classifyAdmission(db, ids);
  const pending=rows.filter(row=>row.missing==='pending');
  if(pending.length){
    // Bind both the source media and saved-file proofs. Title/tag edits alone do not expand download consent.
    const inputs=db.prepare(`SELECT w.id,w.body,
      (SELECT json_group_array(json_array(m.id,m.sha256,m.size,a.key,a.revision) ORDER BY m.id)
       FROM media_files m LEFT JOIN archive_assets a ON a.id=m.id WHERE m.work_id=w.id) AS assets,
      (SELECT json_group_array(json_array(f.id,f.revision) ORDER BY f.id) FROM file_commits f
       WHERE f.work_id=w.id AND f.stage='registered') AS proofs
      FROM json_each(?) s JOIN works w ON w.id=s.value ORDER BY s.key`).all(JSON.stringify(pending.map(row=>row.id)));
    for(const [i,input] of inputs.entries()){
      const work=JSON.parse(input.body);
      pending[i].mediaDigest=contentHash([work.type,work.images,work.videoUrls,work.coverUrls,
        work.coverVariants,work.mediaQuality,input.assets,input.proofs].map(value=>value??null));
    }
  }
  return rows;
}
function admissionReport(rows){
  const counts=()=>({pending:0,remove:0,existing:0,skipped:0});
  const actions={unsaved:counts(),missing:counts()};
  const report={selected:rows.length,unavailable:0,unsaved:0,partial:0,complete:0,checking:0,actions};
  for(const row of rows){
    report[row.status]=(report[row.status]??0)+1;
    for(const scope of ['unsaved','missing']){const key=row[scope];actions[scope][key]=(actions[scope][key]??0)+1;}
  }
  return {...report,existing:actions.unsaved.existing,excludedTasks:actions.unsaved.remove};
}

function explicitIds(ids) {
  if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!/^\d{1,40}$/.test(id)))throw invalid();
  const selected=[...new Set(ids)];
  return {sql:'SELECT value AS id FROM json_each(?)',params:[JSON.stringify(selected)],count:selected.length};
}
const statusStatements=new WeakMap();
function groupsFor(db,ids) {
  explicitIds(ids);
  installDownloadStatus(db);
  let status=statusStatements.get(db);
  if(!status){
    status=db.prepare('SELECT '+downloadStatus+' AS group_name FROM works w WHERE w.id=?');
    statusStatements.set(db,status);
  }
  const groups={unsaved:[],partial:[],complete:[],unavailable:[],checking:[]};
  for(const id of new Set(ids)){
    const row=status.get(id);
    if(!row)throw invalid();
    groups[row.group_name].push(id);
  }
  return groups;
}

export function createDownloads({
  library,
  root,
  source,
  fetchAsset = globalThis.fetch,
  fileHook,
  checkpointBytes,
  coverPython
}) {
  const store = openDownloadStore({ library, root, fileHook }),
    { db, layout } = store;
  const archive = createArchive(store, (workId,uid) => {
    // A stored "running" flag cannot identify a live transfer after a restart.
    for (const [id,slot] of active) {
      if (slot.workId !== workId || !slot.inTransfer || slot.controller.signal.aborted) continue;
      const job=getJob(db,id);
      if (job?.state === 'running' && job.auth?.uid === uid && store.canPublishDownload(id))
        return { id, slot };
    }
  });
  const gate=createMediaGate(store,()=>void Promise.resolve().then(()=>{
    if (!closing && !gate.held() && db.prepare("SELECT 1 FROM download_jobs WHERE state IN ('queued','running') LIMIT 1").get())
      return runJobs();
  }).catch(()=>{}));
  const cardPreviews = createCardPreviews(coverPython);
  const unavailable = () =>
    failure('NAS_SOURCE_UNAVAILABLE', '原作品已失效，已保留现有文件。核验来源可访问后可手动重试。');
  const sourceState = (conn, id) =>
    conn.prepare(`SELECT ${sourceStateSql} AS state FROM works w WHERE w.id=?`).get(id)?.state;
  // These checks run for every streamed chunk. Reuse the statements, and read live values on every call.
  const sourceCheckSql = `SELECT coalesce(json_extract(m.body,'$.sourceFence'),0) AS fence,
    json_extract(m.body,'$.instanceId') AS instance, ${sourceStateSql} AS remoteState FROM download_manifests m
    JOIN works w ON w.id=m.work_id WHERE m.id=? AND m.work_id=?`;
  const sourceCheck = db.prepare(sourceCheckSql);
  const writerState = db.prepare('SELECT state FROM download_jobs WHERE id=?');
  const writerBinding = db.prepare(bindingSql);
  store.assertDownloadSource = (conn, workId, jobId) => {
    if (!jobId) return;
    const row = (conn === db ? sourceCheck : conn.prepare(sourceCheckSql)).get(jobId, workId);
    const slot = active.get(jobId);
    if (slot && (!row || slot.instance!==row.instance)) throw needsReview();
    if (!row) return;
    if (row.remoteState === 'unavailable' || (slot && slot.fence !== row.fence)) throw unavailable();
  };
  function stopUnavailable(workId) {
    for (const slot of active.values())
      if (slot.workId === workId && sourceState(db, workId) === 'unavailable')
        slot.controller.abort(unavailable());
  }
  const validateHDSource=(workId,expected)=>verifyHDRegistration(db,workId,expected);
  store.hdCommitCurrent = (commit) => {
    try {
      validateHDSource(commit.workId, commit.body);
      return true;
    } catch (error) {
      if (['NAS_MEDIA_SET_REVIEW', 'NAS_MEDIA_TARGET'].includes(error.code)) return false;
      throw error;
    }
  };
  store.canPublishDownload = (id, pending) => {
    const job = getJob(db, id);
    if (!job) return false;
    let current;
    try {
      current = binding(db);
      store.assertDownloadSource(db,job.workId,id);
      // A retry may now target another image. Do not link a verified
      // staging file for the old plan. Already placed bytes still recover.
      if (job.instanceId && pending?.key?.startsWith('image-')) {
        const target = job.expected.find(item => item.key === pending.key);
        if (!target || !matchesSavedTarget(pending, target, job.candidates[target.key])) return false;
      }
    } catch {
      return false;
    }
    return (
      current.uid === job.auth.uid &&
      current.sessionKey === job.auth.sessionKey &&
      current.authEpoch === job.auth.authEpoch
    );
  };
  const active = new Map();
  let task,
    rerun = false,
    closing = false;
  const change = (id, fn) =>
    store.withWrite((conn) => {
      const job = getJob(conn, id);
      const slot = active.get(id);
      if (slot && (job?.workId !== slot.workId || (job.instanceId ?? null) !== slot.instance))
        throw needsReview();
      fn(job);
      put(conn, job);
      return job;
    });
  function interactiveAuth(conn){
    const auth=binding(conn);
    if(source?.account()?.uid!==auth.uid)throw authRequired();
    return auth;
  }
  function backgroundAuth(conn,original){
    try{
      const current=binding(conn);
      if(original?.uid!==current.uid||original.authEpoch!==current.authEpoch||original.sessionKey!==current.sessionKey)return null;
      const profile=conn.prepare('SELECT profile_id FROM source_account WHERE singleton=1').get()?.profile_id;
      const present=source?.hasDownloadProfile ? source.hasDownloadProfile(profile) : source?.account()?.uid===current.uid;
      return present?current:null;
    }catch{return null;}
  }
  function enqueue(conn,ids,scope='unsaved',missingKeys){
    return enqueueAuthorized(conn,ids,scope,interactiveAuth(conn),missingKeys);
  }
  function enqueueAuthorized(conn, ids, scope, auth, missingKeys, batch) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      !['unsaved', 'missing', 'repair', 'audio', 'repair-cover'].includes(scope)
    )
      throw invalid();
    if(ids.some(id=>removalOwnsFiles(conn,id,batch)))throw failure('NAS_REMOVAL_BUSY','作品正在处理删除或恢复，请先核对回执。');
    const groups = groupsFor(conn, ids);
    const eligible =
      scope === 'unsaved'
        ? groups.unsaved
        : scope === 'missing'
          ? [...groups.unsaved, ...groups.partial]
          : scope === 'repair'
            ? [...groups.partial, ...groups.complete, ...groups.unsaved]
            : scope === 'repair-cover'
              ? [...new Set(ids)].filter(
                  (id) =>
                    !groups.unavailable.includes(id) &&
                    recordedWork(conn, id).type === 'video' &&
                    conn.prepare("SELECT 1 FROM archive_resources WHERE work_id=? AND key='video'").get(id)
                )
              : ids.filter(
                  (id) => recordedWork(conn, id).type === 'images' && !groups.unavailable.includes(id)
                );
    let existing = 0,
      queued = 0,
      first,
      removed = 0;
    const checks=batch??{};
    for (const workId of eligible) {
      const jobId =
        scope === 'audio' ? 'audio:' + workId : scope === 'repair-cover' ? 'hd:' + workId : workId;
      const old = priorJob(conn, jobId);
      first ??= jobId;
      if (!old) {
        checks.hasJob??=conn.prepare('SELECT 1 FROM download_jobs WHERE id=?');
        if (checks.hasJob.get(jobId)) throw needsReview();
      }
      checks.unregistered??=conn.prepare(
        'SELECT 1 FROM media_files m LEFT JOIN archive_assets a ON m.id=a.id WHERE m.work_id=? AND a.id IS NULL LIMIT 1'
      );
      if (checks.unregistered.get(workId)) throw needsReview();
      if (old && !old.legacyTask && (tabs.active.includes(old.state) || old.cleanupPending)) {
        existing++;
        continue;
      }
      if (old?.state === 'waiting-auth' && old.auth.uid !== auth.uid) throw authRequired();
      const work = recordedWork(conn, workId);
      const frozen = freeze(work, scope === 'audio');
      if (missingKeys) {
        // Preserve the full manifest for identity checks and finalization.
        // A later gap must not turn a healthy sibling into a transfer.
        if (scope !== 'repair' || ids.length !== 1 || !missingKeys.size) throw needsReview();
        let matched = 0;
        for (const target of frozen.expected) {
          if (missingKeys.has(target.key)) matched++;
          else target.verifyOnly = true;
        }
        if (matched !== missingKeys.size) throw needsReview();
      }
      for (const candidates of Object.values(frozen.candidates))
        for (const url of candidates) validMediaTarget(url);
      let hd;
      if (scope === 'repair-cover') {
        hd = hdSourceProof(conn, workId);
        assertHDSources(frozen, hd.hdSources);
      }
      put(conn, {
        id: jobId,
        instanceId:randomUUID(),
        workId,
        sourceFence:old?.sourceFence??0,
        title: work.name,
        ...frozen,
        auth,
        audioOnly: scope === 'audio',
        ...hd,
        state: 'queued',
        completedKeys: [],
        filesComplete: false,
        cleanupPending: false,
        finalizationPending: false,
        reason: null
      },undefined,!old && (scope==='missing'||scope==='unsaved') ? batch : undefined);
      queued++;
    }
    if (scope === 'unsaved') {
      for (const id of [...groups.partial, ...groups.complete, ...groups.checking, ...groups.unavailable]) {
        const job = getJob(conn, id);
        if (job && job.state !== 'complete' && job.state !== 'cancelled') {
          job.state = 'cancelling';
          put(conn, job);
          removed++;
        }
      }
    }
    return { jobId: first, queued, existing, removed, unavailable: groups.unavailable.length };
  }
  function admit(conn,query,scope,context){
    const auth=interactiveAuth(conn);
    return admitBatch(conn,query,scope,{...context,auth});
  }
  function authorizeBatch(conn,{payload:{id}},{who}){
    const batch=conn.prepare('SELECT state,auth,account FROM download_batches WHERE id=?').get(id);
    if(!batch || !['waiting-auth','restore-auth'].includes(batch.state) ||
       (batch.state!=='restore-auth' && batch.account!==who.accountId))throw authRequired();
    const current=interactiveAuth(conn);
    if(JSON.parse(batch.auth).uid!==current.uid||!backgroundAuth(conn,current))throw authRequired();
    conn.prepare("UPDATE download_batches SET account=?,auth=?,state='pending' WHERE id=?").run(who.accountId,JSON.stringify(current),id);
    conn.exec('UPDATE download_options SET revision=revision+1');
    return {batchId:id,authorized:true};
  }
  function submitIds(conn,ids,scope,context){
    const query=explicitIds(ids);
    if(query.count<=admissionThreshold)return enqueue(conn,ids,scope);
    if(!Number.isSafeInteger(context.selection.revision))throw invalid();
    return admit(conn,query,scope,context);
  }
  // Bulk changes for ordinary jobs do not need thousands of JSON round trips through JS.
  // Receipt-linked repairs, active transfers and staged files retain the normal per-job path.
  function simpleQueueControl(conn,action){
    if(action==='clear'){
      const n=conn.prepare("UPDATE download_manifests SET hidden=1 WHERE hidden=0 AND id IN (SELECT id FROM download_jobs WHERE state='complete')").run().changes;
      if(n)conn.exec('UPDATE download_options SET revision=revision+1');
      return n;
    }
    const from={pause:"j.state='queued'",resume:"j.state='paused' AND coalesce(json_extract(m.body,'$.manualHold'),0)=0",cancel:"j.state IN ('queued','paused')",
      retry:"j.state IN ('failed','review','waiting-auth','waiting-rate','finalization-pending')"}[action];
    if(!from)return 0;
    const resuming=action==='resume'||action==='retry';
    let auth;
    if(resuming){
      try{auth=binding(conn);if(source?.account()?.uid!==auth.uid)return 0;}catch{return 0;}
    }
    conn.exec('CREATE TEMP TABLE IF NOT EXISTS cx_control_ids(id TEXT PRIMARY KEY) WITHOUT ROWID; DELETE FROM cx_control_ids');
    const selected=conn.prepare(`INSERT INTO cx_control_ids SELECT j.id FROM download_jobs j JOIN download_manifests m ON m.id=j.id
      JOIN works w ON w.id=j.work_id WHERE m.hidden=0 AND ${from}
      AND json_extract(m.body,'$.legacyTask') IS NULL AND coalesce(json_extract(m.body,'$.cleanupPending'),0)=0
      AND j.id NOT IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM maintenance_queue_links l WHERE l.job=j.id)
      ${action==='pause'?'':"AND NOT EXISTS (SELECT 1 FROM removal_items i JOIN removal_batches b ON b.token=i.token WHERE i.work_id=j.work_id AND b.scope IN ('files','restore-files') AND b.state IN ('running','paused','restoring','checking'))"}
      ${action==='cancel'?"AND NOT EXISTS (SELECT 1 FROM file_commits f WHERE f.work_id=j.work_id AND json_extract(f.body,'$.jobId')=j.id)":''}
      ${resuming?`AND json_extract(m.body,'$.auth.uid')=? AND (${sourceStateSql})<>'unavailable'`:''}`)
      .run(JSON.stringify([...active.keys()]),...(resuming?[auth.uid]:[])).changes;
    if(!selected)return 0;
    const to={pause:'paused',resume:'queued',retry:'queued',cancel:'cancelled'}[action];
    const extra=resuming?",'$.auth',json(?),'$.reason',NULL":'';
    const body = action === 'cancel' ? "json_remove(body,'$.manualHold','$.resumeAfterPause')" : 'body';
    conn.prepare(`UPDATE download_manifests SET body=json_set(${body},'$.state',?${extra}) WHERE id IN cx_control_ids`)
      .run(to,...(resuming?[JSON.stringify(auth)]:[]));
    conn.prepare('UPDATE download_jobs SET state=? WHERE id IN cx_control_ids').run(to);
    conn.exec('UPDATE download_options SET revision=revision+1');
    return selected;
  }
  function resumeJob(conn, job) {
    const auth = interactiveAuth(conn);
    if (auth.uid !== job.auth.uid) throw authRequired();
    job.auth = auth;
    // Let the previous writer settle its checkpoint before making this job runnable.
    if (job.state === 'pausing') job.resumeAfterPause = true;
    else job.state = 'queued';
    job.reason = null;
  }
  function setJobHold(conn, ids, held) {
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)) throw invalid();
    const queuePaused = !!conn.prepare('SELECT paused FROM download_options').get().paused;
    let changed = 0;
    for (const id of new Set(ids)) {
      const job = getJob(conn, id);
      if (!job || job.audioOnly || id.startsWith('audio:') ||
          !['queued', 'running', 'paused', 'pausing'].includes(job.state)) continue;
      if (held) {
        if (job.manualHold) continue;
        job.manualHold = true;
        delete job.resumeAfterPause;
        if (job.state === 'running' || active.has(id)) job.state = 'pausing';
        else if (job.state === 'queued') job.state = 'paused';
      } else {
        if (!job.manualHold && (queuePaused || job.state !== 'paused')) continue;
        delete job.manualHold;
        if (!queuePaused) {
          if (sourceState(conn, job.workId) === 'unavailable') {
            fenceUnavailable(conn, job.workId);
            continue;
          }
          if (removalOwnsFiles(conn, job.workId)) throw failure('NAS_REMOVAL_BUSY','请先处理此作品的删除或恢复回执。');
          if (job.legacyTask) {
            const converted = enqueue(conn, [job.workId], job.legacyTask.coverOnly ? 'repair-cover' : 'repair');
            if (converted.jobId && converted.jobId !== id) {
              job.state = 'cancelled';
              put(conn, job);
            }
            changed += converted.queued + converted.existing;
            continue;
          }
          resumeJob(conn, job);
        }
      }
      put(conn, job);
      changed++;
    }
    return { changed };
  }
  function control(conn, { action, jobId, ids, value, state, retryVersion }) {
    if (retryVersion !== undefined || (action==='retry' && state==='unavailable')) {
      if (action !== 'retry' || state !== 'unavailable' || jobId !== undefined || !Array.isArray(ids) ||
          ids.length !== 1 || typeof ids[0] !== 'string' || typeof retryVersion !== 'string') throw invalid();
      const job = getJob(conn, ids[0]);
      if (job?.id !== ids[0] || recoveredRetry(conn.prepare(retryViewSql).get(job.id,job.workId),job) !== retryVersion)
        throw failure('NAS_DOWNLOAD_CHANGED','原任务或来源已变化，请刷新下载列表后重试。');
    }
    if (action === 'hold' || action === 'release-hold') return setJobHold(conn, ids, action === 'hold');
    if (action === 'concurrency') {
      if (!Number.isInteger(value) || value < 1 || value > 6) throw invalid();
      conn.prepare('UPDATE download_options SET concurrency=?,revision=revision+1').run(value);
      return { concurrency: value };
    }
    if (!['pause', 'resume', 'retry', 'cancel', 'clear'].includes(action)) throw invalid();
    const all = ids === null && !jobId;
    if (!all && !jobId && !Array.isArray(ids)) throw invalid();
    if (action==='retry' || (action==='resume' && all)) {
      const limit=mediaLimit(conn);
      if(limit?.manual) {
        const retrying=action==='retry' && conn.prepare(`SELECT 1 FROM download_jobs j
          JOIN download_manifests m ON m.id=j.id WHERE j.state='waiting-rate'
          AND json_extract(m.body,'$.auth.uid')=? AND (? OR j.id IN (SELECT value FROM json_each(?))) LIMIT 1`)
          .get(limit.uid,Number(all),JSON.stringify(jobId?[jobId]:ids));
        if(action==='resume'||retrying)releaseManualLimit(conn,interactiveAuth(conn).uid);
      }
    }
    if (all && ['pause', 'resume'].includes(action))
      conn
        .prepare('UPDATE download_options SET paused=?,revision=revision+1')
        .run(Number(action === 'pause'));
    const batchChanges=controlBatches(conn,action,all?null:jobId?[jobId]:ids);
    if(!all && !jobId)ids=ids.filter(id=>!id.startsWith('batch:'));
    if(jobId?.startsWith('batch:'))return {changed:batchChanges,cancelled:batchChanges};
    const fast=all&&!state?simpleQueueControl(conn,action):0;
    const relevant={pause:"j.state IN ('running','queued','awaiting-registration','pausing')",resume:"j.state IN ('paused','pausing') AND coalesce(json_extract(m.body,'$.manualHold'),0)=0",
      clear:"j.state='complete'",cancel:"(j.state NOT IN ('complete','cancelled') OR json_extract(m.body,'$.cleanupPending')=1)"}[action];
    const keys = all && action==='retry'
      ? conn.prepare('SELECT j.id'+join+filterSql('failed')).all().map(row=>row.id)
      : all
      ? conn.prepare('SELECT j.id'+join+(relevant??'1')).all().map(r=>r.id)
      : jobId
        ? [jobId]
        : [...new Set(ids)];
    let changed = batchChanges+fast;
    for (const id of keys) {
      let job;
      try{job=getJob(conn,id);}
      catch(error){
        if(error.code!=='NAS_QUEUE_PLAN_INVALID'||action!=='cancel'||active.has(id))throw error;
        const cancelled=rejectPendingPlan(conn,id,'cancelled',state);
        if(cancelled===null)throw error;
        if(cancelled)changed++;
        continue;
      }
      if (!job) {
        if (jobId) throw invalid();
        continue;
      }
      if (state && publicJob(job).state !== state) continue;
      if (action === 'resume' && job.manualHold) continue;
      if (action === 'pause' && job.resumeAfterPause) {
        delete job.resumeAfterPause;
        put(conn, job);
        changed++;
        continue;
      }
      if(['resume','retry'].includes(action)&&sourceState(conn,job.workId)==='unavailable'){
        fenceUnavailable(conn,job.workId);continue;
      }
      if(['resume','retry','cancel'].includes(action)&&removalOwnsFiles(conn,job.workId))throw failure('NAS_REMOVAL_BUSY','请先处理此作品的删除或恢复回执。');
      if (job.legacyTask && !['complete', 'cancelled'].includes(job.state)) {
        if (action === 'cancel') {
          job.state = 'cancelled';
          put(conn, job);
          changed++;
          continue;
        }
        const resume = action === 'resume' && job.state === 'paused';
        const retry = action === 'retry' && ['failed', 'review', 'unavailable'].includes(job.state);
        if (resume || retry) {
          changed += enqueue(conn, [job.workId], job.legacyTask.coverOnly ? 'repair-cover' : 'repair').queued;
          continue;
        }
      }
      if (action === 'clear' && job.state === 'complete') {
        conn.prepare('UPDATE download_manifests SET hidden=1 WHERE id=?').run(id);
        conn.exec('UPDATE download_options SET revision=revision+1');
        changed++;
        continue;
      }
      if (action === 'pause' && ['running', 'queued','awaiting-registration'].includes(job.state))
        job.state = job.state === 'running' || active.has(id) ? 'pausing' : 'paused';
      else if (
        (action === 'resume' && (job.state === 'paused' || (all && job.state === 'pausing'))) ||
        (action==='retry'&&!all&&job.state==='unavailable'&&sourceState(conn,job.workId)==='available') ||
        (['resume', 'retry'].includes(action) && retryStates.has(job.state) && (!all || action === 'retry'))
      ) {
        resumeJob(conn, job);
      } else if (
        action === 'cancel' &&
        ((job.state !== 'complete' && job.state !== 'cancelled') || job.cleanupPending)
      )
        job.state = 'cancelling';
      else continue;
      put(conn, job);
      changed++;
    }
    return { queued: changed, cancelled: changed, changed };
  }
  function requireWriter(job, signal) {
    store.assertDownloadSource(db,job.workId,job.id);
    signal.throwIfAborted();
    if (closing || writerState.get(job.id)?.state !== 'running')
      throw failure('NAS_DOWNLOAD_STOP', '下载任务已停止。');
    const auth = binding(db, writerBinding);
    if (
      auth.uid !== job.auth.uid ||
      auth.sessionKey !== job.auth.sessionKey ||
      auth.authEpoch !== job.auth.authEpoch
    )
      throw authRequired();
  }
  async function fetchSourceMedia(url, options, guard, queueUid) {
    let target = validMediaTarget(url);
    const headers = new Headers(options.headers);
    headers.set('Referer', 'https://www.douyin.com/');
    headers.set('Accept-Encoding','identity');
    for (let hops = 0; hops < 6; hops++) {
      guard();
      const probe=gate.check();
      const uid=queueUid ?? binding(db,writerBinding).uid;
      const response = await fetchAsset(target, {
        method: options.method==='HEAD'?'HEAD':'GET',
        headers,
        redirect: 'manual',
        credentials: 'omit',
        signal: options.signal
      });
      try {
        if (response.url && validMediaTarget(response.url) !== target)
          throw failure('NAS_MEDIA_TARGET', '来源返回了未核对的资源地址。');
        if (response.status === 429) {
          // The origin has already refused this account's request. A late
          // pause or revoked preview still wins for the caller, never for
          // shortening the account's deadline.
          try { gate.refused(uid,response.headers?.get?.('retry-after')); }
          finally { guard(response.status); }
        }
        guard(response.status);
        if (redirectCodes.includes(response.status)) {
          target = validMediaTarget(response.headers.get('location'), target);
          await response.body?.cancel();
          continue;
        }
        if (response.ok && queueUid && gate.accepted(probe,uid)) wake?.();
        return {
          url: target,
          status: response.status,
          headers: response.headers,
          ok: response.ok,
          body: response.body
        };
      } catch (e) {
        await response.body?.cancel().catch(() => {});
        throw e;
      }
    }
    throw failure('NAS_MEDIA_REDIRECTS', '资源重定向次数过多。');
  }
  const fetchMedia = (url, options, job) =>
    fetchSourceMedia(url, options, () => requireWriter(job, options.signal),job.auth.uid);
  function requestDetail(job, signal, profileId) {
    requireWriter(job, signal);
    const work = store.work(job.workId);
    if (!work) throw needsReview();
    return source.readDownloadDetail({
      workId: job.workId, ...job.auth, profileId, signal, queueRefresh:true, verifyPage: work.type === 'images' ? 'note' : 'video'
    });
  }
  function applyDetail(job, signal, observed) {
    requireWriter(job, signal);
    if (observed?.id !== job.workId) throw needsReview();
    if (observed.remoteState === 'unavailable') {
      store.withWrite((conn) => {
        requireWriter(job, signal);
        conn
          .prepare(
            "UPDATE works SET body=json_set(json_remove(body,'$.sourceAttempt'),'$.remoteState','unavailable','$.sourceStatus',json(?)) WHERE id=?"
          )
          .run(
            JSON.stringify(observed.sourceStatus ?? { state: 'unavailable', method: 'platform' }),
            job.workId
          );
        fenceUnavailable(conn, job.workId);
      });
      stopUnavailable(job.workId);
      throw unavailable();
    }
    if (observed.statusOnly) throw notAvailable();
    if (job.hdInputs) assertHDSources(freeze(observed, false), validateHDSource(job.workId, job));
    const candidates = refreshCandidates(job, observed);
    return change(job.id, (current) => {
      current.candidates = candidates;
    });
  }

  // HD repairs and legacy manifests keep their file lock during lookup,
  // but must discard stale results just like unlocked ordinary downloads.
  async function refresh(job, signal) {
    gate.check();
    const prepared=prepareRefresh(job,undefined,signal);
    let observed;
    try {
      try {
        observed=await abortable(requestDetail(job,signal,prepared.profile),signal);
      } finally {
        // A failed lookup may still fall back to a stored cover candidate.
        validateRefresh(prepared,signal);
      }
    } finally {
      prepared.identity.release();
    }
    return applyDetail(job,signal,observed);
  }

  const catalogue = db.prepare('SELECT revision FROM catalogue_version WHERE id=1');
  function resourcePlan(job) {
    const work=assertWorkFiles(store,job.workId);
    return contentHash([work.type,wantedResources(work,job.audioOnly).map(item=>[
      item.key,item.kind,item.sourceIdentity,candidateDigest(item.candidates)
    ])]);
  }
  function prepareRefresh(job,index,signal) {
    requireWriter(job,signal);
    refreshCandidates(job,assertWorkFiles(store,job.workId));
    const plan=resourcePlan(job);
    const current=index===undefined ? getJob(db,job.id) : change(job.id,item=>{
      if (item.instanceId!==job.instanceId) throw needsReview();
      item.phase='preparing';
    });
    if (current?.workId!==job.workId || current.instanceId!==job.instanceId) throw needsReview();
    return {
      job:current, index, plan, manifest:contentHash(current),
      profile:writerBinding.get().profile_id, limitEpoch:gate.epoch(),
      identity:library.observeWorkIdentities(catalogue.get().revision)
    };
  }

  function validateRefresh(prepared,signal) {
    const {job,identity}=prepared;
    requireWriter(job,signal);
    const current=getJob(db,job.id);
    if (!current || current.instanceId!==job.instanceId || current.workId!==job.workId ||
        current.manualHold || contentHash(current)!==prepared.manifest) throw needsReview();
    if (writerBinding.get().profile_id!==prepared.profile) throw authRequired();
    gate.check();
    if (prepared.limitEpoch!==gate.epoch()) throw failure('SOURCE_RATE_LIMITED','媒体来源的等待条件已变化，请稍后重试。');
    identity.checkRevision(catalogue.get().revision);
    if (!identity.same(job.workId) || resourcePlan(job)!==prepared.plan) throw needsReview();
    if (removalOwnsFiles(db,job.workId)) throw failure('NAS_REMOVAL_BUSY','请先处理此作品的删除或恢复回执。');
  }

  // Only the provider read leaves the per-work critical section. Keep the
  // admitted queue slot until the same operation has settled or been stopped.
  async function resumeRefresh(prepared,signal) {
    const { job,index,identity }=prepared;
    let released=false;
    try {
      validateRefresh(prepared,signal);
      const observed=await abortable(requestDetail(job,signal,prepared.profile),signal);
      signal.throwIfAborted();
      // An archive or maintenance operation can now own the same work.
      // Wait without reserving its lock, so a pause can release our slot.
      let barrier;
      while ((barrier=workFileBarrier(layout,job.workId))) {
        await abortable(barrier.catch(()=>{}),signal);
        signal.throwIfAborted();
      }
      return await withWorkFiles(layout,job.workId,async()=>{
        validateRefresh(prepared,signal);
        identity.release();
        released=true;
        if (store.pendingFileCommits(job.workId).some(c=>
          ['verified','swapping','moving','placed','review','hd-withdrawing'].includes(c.stage)))
          throw failure('NAS_FILE_REVIEW','作品有待核对的文件提交，请先完成整理。');
        const next=applyDetail(job,signal,observed);
        // Reopen and verify the current home and target; never use paths or
        // file handles from before the lookup. The one refresh is spent.
        return saveJob(next,signal,index);
      });
    } finally {
      if (!released) identity.release();
    }
  }

  // Every admitted work already reserves one connection until its files
  // settle. Lend an unused slot only when there is no other runnable work.
  let borrowed = 0;
  function canBorrow(additional, third = false) {
    // A third image only helps when one album has the engine to itself.
    // Leave a slot available for a work arriving during the transfer.
    if (third && active.size !== 1) return false;
    const opts=db.prepare('SELECT concurrency,paused FROM download_options').get();
    const required=active.size+borrowed+additional+Number(third);
    if (opts.paused || required>opts.concurrency || gate.held() ||
        required>gate.concurrency(opts.concurrency)) return false;
    const busy = [...active.values()].map(slot=>slot.workId);
    if (!nextCandidates(0,busy,matcherBusy()).length) return true;
    wake?.();
    return false;
  }
  function freshImage(job,target){
    return !db.prepare('SELECT 1 FROM media_files WHERE id=?').get(job.workId+':'+target.key) &&
      !store.pendingFileCommits(job.workId).some(c=>c.body.key===target.key);
  }
  // A later image can lose its borrowed slot or run strictly in order.
  // Validate the same target in either case, including a replaced URL list.
  function checkImageTarget(job,target,current){
    if (!job.instanceId || !target.key.startsWith('image-')) return;
    current ??= getJob(db,job.id);
    const index=job.expected.indexOf(target);
    if (current?.instanceId!==job.instanceId || current.workId!==job.workId ||
        !current.expected?.[index] || !Array.isArray(current.candidates?.[target.key]) ||
        contentHash(current.expected[index])!==contentHash(target) ||
        contentHash(current.candidates[target.key])!==contentHash(job.candidates[target.key]))
      throw needsReview();
  }
  const albumWindow = 3;
  function startNextImage(job, index, home, signal, depth = 2) {
    if (depth > albumWindow) return;
    const target = job.expected[index];
    const third = depth === 3;
    if (!job.instanceId || target?.verifyOnly || !target?.key.startsWith('image-') ||
        !job.candidates[target.key]?.length || job.completedKeys.includes(target.key)) return;
    if (!canBorrow(1,third)) return;
    // Existing files and checkpoints stay on the normal repair/resume path.
    if (!freshImage(job,target)) return;
    const controller=new AbortController();
    const stop=AbortSignal.any([signal,controller.signal]);
    // Only a valid response for the second image can admit the third.
    // Borrow again through the same live queue, rate and capacity checks.
    const slot={controller};
    borrowed++;
    slot.done=downloadOne(job,target,home,stop,false,{
      stageOnly:true,third,started:performance.now(),
      beginNext(){
        if (depth < albumWindow) slot.next ??= startNextImage(job,index+1,home,stop,depth+1);
      }
    })
      .then(best=>({best}),error=>{
        slot.next?.controller.abort();
        return {error};
      })
      .finally(()=>{
        borrowed--;
        wake?.();
      });
    return slot;
  }

  async function downloadOne(job, target, home, signal, candidateOnly = false, pair) {
    const existing = await resolveResource({
      store,
      layout,
      workId: job.workId,
      key: target.key,
      verify: true,
      allowMissing: true,
      signal
    });
    if (pair?.stageOnly && existing) return;
    // The original image can commit progress before the borrowed slot
    // resumes here. After a slow turn, let other work run before the next
    // stage is allocated. Never carry the earlier admission across a yield.
    if (pair?.stageOnly && performance.now()-pair.started>=18) {
      await new Promise(resolve=>setImmediate(resolve));
      signal.throwIfAborted();
      await new Promise(resolve=>setImmediate(resolve));
      requireWriter(job,signal);
      if (!canBorrow(0,pair.third)||!freshImage(job,target)) return;
    }
    const observationIdentity = target.sourceIdentity ? null : candidateDigest(job.candidates[target.key]);
    const changed =
      !!existing &&
      !matchesSavedTarget(existing,target,job.candidates[target.key]);
    if (existing && !candidateOnly) {
      if (!existing.missing && !changed) {
        requireWriter(job, signal);
        saveProgress(job, target);
        return;
      }
      change(job.id, (current) => {
        current.completedKeys = current.completedKeys.filter((key) => key !== target.key);
        current.filesComplete = false;
      });
    }
    if (target.verifyOnly)
      throw failure('NAS_MEDIA_SET_REVIEW', '复查后其他文件发生变化，请在作品检查与补齐中重新检查并确认缺失文件。');
    if (!job.candidates[target.key].length) throw notAvailable();
    requireWriter(job, signal);
    const cover = target.key === 'cover';
    const handled = new Set();
    const comparisons = [];
    let lastError = notAvailable();
    for (const url of job.candidates[target.key]) {
      requireWriter(job, signal);
      const group = cover ? coverObject(url) : null;
      if (handled.has(group)) continue;
      const urlHash = contentHash(url);
      const stage = await openFileStage({
        store,
        layout,
        jobId: job.id,
        workId: job.workId,
        key: candidateOnly ? 'cover-hd' : target.key,
        kind: target.kind,
        resourceIdentity: target.identity,
        observationIdentity,
        urlHash,
        group,guard:()=>requireWriter(job,signal)
      });
      try {
        store.fileHook('beforeFileWrite', { workId: job.workId, kind: target.kind, file: stage.dir });
        // A waiting work or a lower limit can claim the slot while the
        // directory opens. The ordinary path will recheck this stage.
        if (pair?.stageOnly && !canBorrow(0,pair.third)) return;
        let lastProgress = 0;
        const result =
          (await stagedTransfer(stage, urlHash, signal)) ??
          (await transferAsset({
            dir: stage.dir,
            target: { name: 'payload', kind: target.kind },
            url,
            signal,
            extension,
            checkpointBytes,
            fetchMedia: async (address, options) => {
              checkImageTarget(job,target);
              const response = await fetchMedia(address, options, job);
              try {
                await assertFileStage(stage, layout);
              } catch (error) {
                await response.body?.cancel().catch(() => {});
                throw error;
              }
              return response;
            },
            sealPartial: (result) =>
              sealTransfer({
                store,
                layout,
                stage,
                result,
                urlHash,
                guard: () => requireWriter(job, signal)
              }),
            verifyDigests: true,
            beforeWrite:()=>store.assertDownloadSource(db,job.workId,job.id),
            openPartial: (file) => {requireWriter(job,signal);return openStagedPartial(stage, file, layout);},
            checkpoints: stageCheckpoints(store, stage),
            maxBytes: target.kind === 'audio' ? 256 * 1024 * 1024 : Infinity,
            progress(bytes, totalBytes) {
              requireWriter(job, signal);
              if (bytes===0) pair?.beginNext();
              if (pair?.stageOnly) return;
              if (bytes === 0 || Date.now() - lastProgress >= 750) {
                lastProgress = Date.now();
                change(job.id, (current) => {
                  current.bytes = bytes;
                  current.byteTotal = totalBytes;
                  current.phase = 'transferring';
                });
              }
            },
            onFileWrite(file, opened) {
              trackStagedFile(store, stage, file, opened);
            }
          }));
        if (existing?.missing && !changed && existing.sha256 !== result.sha256)
          throw failure('NAS_HASH_MISMATCH', '下载内容与已知 SHA-256 摘要不同。');
        const audio = target.kind === 'audio' ? await audioInfo(result.file, signal) : null;
        const ext = audio ? '.' + audio.format : result.extension;
        const mime = audio
          ? { wav: 'audio/wav', mp3: 'audio/mpeg', aac: 'audio/aac', m4a: 'audio/mp4' }[audio.format]
          : mimeByExtension.get(ext);
        const dimensions = audio ? { duration: audio.duration } : await verifyFormat(result, mime, signal);
        comparisons.push({ stage, result, mime, ext, dimensions });
        handled.add(group);
        if (!cover) break;
      } catch (error) {
        const saved = stage.commit.body.checkpoint;
        if (!pair?.stageOnly && saved?.offset && writerState.get(job.id)?.state === 'pausing')
          change(job.id, current => {
            current.phase = 'transferring';
            current.bytes = saved.offset;
            current.byteTotal = saved.total;
          });
        if (error.code === 'CONTENT_DIGEST_MISMATCH') error = failure('NAS_HASH_MISMATCH', error.message);
        if (
          signal.aborted ||
          storage.has(error?.code) ||
          authErrors.has(error?.code) ||
          (error?.code === 'NAS_MEDIA_SET_REVIEW' && job.instanceId && target.key.startsWith('image-')) ||
          ['NAS_MEDIA_TARGET', 'NAS_MEDIA_REDIRECTS', 'SOURCE_RATE_LIMITED', 'NAS_FILE_REVIEW'].includes(
            error?.code
          )
        )
          throw error;
        discardInvalidTransfer(store, stage);
        lastError = error;
      }
    }
    if (!comparisons.length) throw lastError;
    requireWriter(job, signal);
    const area = ({ dimensions }) => (dimensions.width ?? 0) * (dimensions.height ?? 0);
    const best = comparisons.toSorted((a, b) => area(b) - area(a))[0];
    if (candidateOnly || pair?.stageOnly) return best;
    if (cover && target.sourceIdentity && new Set(job.candidates.cover.map(coverObject)).size === 1) {
      best.stage.commit.body.selectedCoverIdentity = target.identity;
    }
    const previous = existing
      ? {
          missing: !!existing.missing,
          superseded: changed && !existing.missing,
          size: existing.size,
          identity: existing.identity,
          mtimeNs: existing.mtimeNs,
          relative: existing.relative_path,
          revision: existing.revision,
          sha256: existing.sha256
        }
      : null;
    return publishDownload(job,target,home,signal,best,previous);
  }

  async function publishDownload(job,target,home,signal,best,previous) {
    requireWriter(job,signal);
    await verifyAndPlace({
      store,
      layout,
      stage: best.stage,
      transferred: best.result,
      mime: best.mime,
      filename: target.name + best.ext,
      home,
      previous,
      signal,
      dimensions: best.dimensions,
      onRegistered: () => {
        requireWriter(job, signal);
        saveProgress(job, target);
      },
      guard: () => {
        requireWriter(job,signal);
        checkImageTarget(job,target);
      }
    });
    {
      const pending = await cleanFileStages({
        store,
        layout,
        workId: job.workId,
        jobId: job.id,
        key: target.key
      });
      if (pending)
        change(job.id, (current) => {
          current.cleanupPending = true;
        });
    }
  }

  function saveProgress(expected, target) {
    return change(expected.id, (job) => {
      checkImageTarget(expected,target,job);
      job.phase = 'preparing';
      job.bytes = 0;
      job.byteTotal = null;
      if (!job.completedKeys.includes(target.key)) job.completedKeys.push(target.key);
      job.filesComplete = job.completedKeys.length === job.expected.length;
    });
  }

  async function repairCover(job, home, signal) {
    const { workId } = job;
    const resolve = (key,allowMissing=false) => resolveResource({ store, layout, workId, key, verify: true, allowMissing, signal });
    const video = await resolve('video'),
      cover = await resolve('cover');
    if (!video) throw failure('NAS_FILE_MISSING', '请先补齐视频。');
    if (video.sha256 !== job.hdInputs.video || cover?.sha256 !== job.hdInputs.cover) throw needsReview();
    const hdSources = validateHDSource(workId, job);
    assertHDSources(job, hdSources);
    let freshReference;
    const guard = () => {
      validateHDSource(workId, job);
      requireWriter(job, signal);
      if (!cover && store.resources(workId).some((row) => row.key === 'cover')) throw needsReview();
      freshReference?.();
      for (const asset of [video, cover].filter(Boolean))
        assertResourceCurrent({ store, resource: asset, stat: lstatSync(asset.file, { bigint: true }) });
    };
    guard();
    const old = currentHDCover(db, workId);
    if(old){
      const registered=await resolve(old.key,true);
      if(registered&&!registered.missing&&registered.sha256===old.sha256)return;
    }
    const target = job.expected.find((item) => item.key === 'cover');
    const identity = contentHash(job.hdInputs);
    const publish = async ({ stage, result, mime, ext, dimensions }, source) => {
      guard();
      const existing = await resolveResource({
        store,
        layout,
        workId,
        key: 'cover-hd',
        verify: true,
        allowMissing: true,
        signal
      });
      if (!existing || existing.sha256 !== result.sha256 || existing.missing) {
        stage.commit.body.hdInputs = job.hdInputs;
        stage.commit.body.hdSources = hdSources;
        const previous = existing && {
          missing: !!existing.missing,
          superseded: !existing.missing,
          size: existing.size,
          identity: existing.identity,
          mtimeNs: existing.mtimeNs,
          relative: existing.relative_path,
          revision: existing.revision,
          sha256: existing.sha256
        };
        await verifyAndPlace({
          store,
          layout,
          stage,
          transferred: result,
          mime,
          filename: (source === 'platform' ? '高清封面-' : '视频截帧-') + result.sha256.slice(0, 16) + ext,
          home,
          previous,
          signal,
          guard,
          dimensions: { width: dimensions.width, height: dimensions.height }
        });
      }
      guard();
      return {
        key: 'cover-hd',
        source,
        sha256: result.sha256,
        width: dimensions.width,
        height: dimensions.height
      };
    };
    const result = await assessCover({
      store,
      video,
      cover,
      signal,
      guard,
      python: coverPython,
      async platform(resolution) {
        let best;
        function handleCandidateError(error) {
          guard();
          if (
            storage.has(error.code) ||
            authErrors.has(error.code) ||
            [
              'SOURCE_RATE_LIMITED',
              'NAS_MEDIA_SET_REVIEW',
              'NAS_REMOVAL_BUSY',
              'NAS_FILE_REVIEW',
              'NAS_MEDIA_TARGET',
              'NAS_FILE_OPERATION'
            ].includes(error.code)
          )
            throw error;
        }
        if (source?.readDownloadDetail) {
          try {
            job = await refresh(job, signal);
          } catch (error) {
            handleCandidateError(error);
          }
        }
        try {
          best = await downloadOne(job, target, home, signal, true);
        } catch (error) {
          handleCandidateError(error);
        }
        if (!best) return;
        if (comparableResolution(best.dimensions, resolution))
          return { ready: await publish(best, 'platform') };
        if (!cover) {
          const { file, size, sha256 } = best.result;
          const proof = best.stage.commit.body.transfer;
          freshReference = () => {
            const stat = lstatSync(file, { bigint: true }),
              dirStat = lstatSync(best.stage.dir, { bigint: true });
            if (
              !dirStat.isDirectory() ||
              String(dirStat.dev) !== best.stage.commit.body.directory.dev ||
              String(dirStat.ino) !== best.stage.commit.body.directory.ino
            )
              throw failure('NAS_FILE_REVIEW', '候选封面暂存目录已变更。');
            if (
              !proof ||
              !stat.isFile() ||
              stat.nlink !== 1n ||
              String(stat.dev) !== proof.identity.dev ||
              String(stat.ino) !== proof.identity.ino ||
              String(stat.mtimeNs) !== proof.mtimeNs ||
              Number(stat.size) !== size ||
              proof.sha256 !== sha256
            )
              throw failure('NAS_FILE_REVIEW', '候选封面身份已变更。');
          };
          freshReference();
          return { reference: { file, size, sha256 } };
        }
      },
      async publish(bytes, dimensions) {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const stage = await openFileStage({
          store,
          layout,
          jobId: job.id,
          workId,
          key: 'cover-hd',
          kind: 'image',
          resourceIdentity: identity,
          guard
        });
        const file = path.join(stage.dir, 'payload.png');
        const handle = await open(file, 'wx', 0o600);
        try {
          trackStagedFile(store, stage, file, await handle.stat({ bigint: true }));
          guard();
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        return publish(
          { stage, result: { file, size: bytes.length, sha256 }, mime: 'image/png', ext: '.png', dimensions },
          'video_frame'
        );
      }
    });
    if (!result.accepted) {
      const pending = await cleanFileStages({ store, layout, workId, jobId: job.id });
      if (pending)
        change(job.id, (current) => {
          current.cleanupPending = true;
        });
      throw failure('NAS_COVER_REJECTED', result.message);
    }
    store.withWrite((conn) => {
      guard();
      conn
        .prepare('INSERT OR REPLACE INTO hd_covers VALUES(?,?,?,?)')
        .run(workId, video.sha256, cover?.sha256 ?? '', JSON.stringify(result));
    });
  }

  async function saveJob(job, signal, resumeIndex = null) {
    const { workId } = job;
    assertWorkFiles(store, workId);
    if (store.pendingFileCommits(workId).some((commit) => commit.stage === 'review')) {
      throw failure('NAS_FILE_REVIEW', 'A file commit for this work needs review.');
    }
    const home = await ensureHome({ store, layout, workId, guard: () => requireWriter(job, signal) });

    let refreshed = resumeIndex !== null;
    if (job.hdInputs && !job.finalizationPending) {
      change(job.id, (current) => {
        current.phase = 'matching';
      });
      try {
        await withWorkFiles(layout, '\0hd-matching', () => repairCover(job, home, signal));
      } finally {
        active.get(job.id).matching=false;
        wake?.();
      }
      for (const item of job.expected) saveProgress(job, item);
    }
    // A later collection read can supply the cover missing from a saved queue entry.
    if (!job.hdInputs && !job.finalizationPending && job.candidates.cover?.length === 0) {
      const work = store.work(workId);
      if (work?.coverUrls?.length || work?.coverVariants?.length) {
        try {
          const cover = refreshCandidates(job, work).cover;
          if (cover?.length) job = change(job.id, current => { current.candidates.cover = cover; });
        } catch (error) {
          if (error.code !== 'NAS_MEDIA_SET_REVIEW') throw error;
          // Incompatible stored observations still require the exact work's fresh detail.
        }
      }
    }
    const targets = job.hdInputs || job.finalizationPending ? [] : job.expected;
    let ahead;
    for (let index=resumeIndex ?? 0; index<targets.length; index++) {
      const target=targets[index];
      const slot = active.get(job.id);
      slot.inTransfer = true;
      try {
        requireWriter(job,signal);
        if (ahead) {
          const result=await ahead.done;
          ahead=ahead.next;
          requireWriter(job,signal);
          if (result.error) throw result.error;
          if (result.best) {
            // A later image may finish first, but registration, progress
            // and cleanup always follow the original image order.
            checkImageTarget(job,target);
            await publishDownload(job,target,home,signal,result.best,null);
            continue;
          }
        }
        const pair = target.key.startsWith('image-') && index+1<targets.length
          ? {beginNext(){ ahead ??= startNextImage(job,index+1,home,signal); }}
          : undefined;
        await downloadOne(job,target,home,signal,false,pair);
      } catch (error) {
        while (ahead) {
          ahead.controller.abort();
          await ahead.done;
          ahead=ahead.next;
        }
        if (!sourceRetry(error) || refreshed || signal.aborted) throw error;
        if (job.instanceId) return {lookup:prepareRefresh(job,index,signal)};
        // Legacy jobs without a durable instance ID retain the locked path.
        refreshed = true;
        job = await refresh(job, signal);
        await downloadOne(job, target, home, signal);
      } finally {
        slot.inTransfer = false;
      }
    }
    requireWriter(job, signal);
    if (sharedRepairPeers(db, job).some(needsResourceWork) && getJob(db, job.id).filesComplete) {
      const cleanup = await cleanFileStages({ store, layout, workId, jobId: job.id });
      requireWriter(job, signal);
      if (!cleanup && sharedRepairPeers(db, job).some(needsResourceWork)) {
        const keys = job.hdInputs ? [currentHDCover(db, workId)?.key] : job.expected.map((t) => t.key);
        const rows = store.resources(workId);
        const assets = keys.map((key) => {
          const row = rows.find((a) => a.key === key),
            proof = row && registeredAssetProof(db, workId, row);
          if (!proof?.identity) throw needsReview();
          return { id: row.id, sha256: row.sha256, identity: proof.identity };
        });
        change(job.id, (current) => {
          current.state = 'awaiting-registration';
          current.finalizationPending = true;
          current.cleanupPending = false;
          current.reason = {
            code: 'NAS_REGISTRATION_PENDING',
            message: '此范围字节已保存，等待同一作品的其他范围完成后核验登记。'
          };
          current.registrationAssets = assets;
        });
        return;
      }
    }
    const deferred = db
      .prepare(
        "SELECT 1 FROM maintenance_queue_links l JOIN maintenance_items i ON i.run=l.run AND i.work_id=l.work_id WHERE l.job=? AND json_extract(i.result,'$.registration')='pending' LIMIT 1"
      )
      .get(job.id);
    // Release the transfer's work lock before verifying all waiting read tickets.
    if (active.get(job.id)?.archiveRequested || deferred ||
        sharedRepairPeers(db,job).some(p=>p.state==='awaiting-registration')) return {registration:job};
    const initial = job.id === workId && !!job.instanceId && archiveRevision(store, workId) === 0;
    const result = await finalizeWorkFiles({
      store,
      layout,
      workId,
      jobId: job.id,
      jobInstanceId: job.instanceId,
      signal,
      guard: () => requireWriter(job, signal)
    });
    await finishJob(job, signal, result, initial && result.verifiedMetadata === true);
  }
  async function finishJob(job, signal, result, firstArchive = false) {
    const { workId } = job;
    requireWriter(job, signal);
    const cleanupPending = await cleanFileStages({
      store, layout, workId, jobId: job.id, registrationPending: !result.ok
    });
    const checkNeeded = db
      .prepare(
        'SELECT 1 FROM maintenance_file_state WHERE work_id=? UNION ALL SELECT 1 FROM maintenance_queue_links WHERE job=? LIMIT 1'
      )
      .get(workId, job.id);
    const inventory = checkNeeded
      ? await inspectInventory({ store, layout, work: store.work(workId), signal, wantedResources })
      : null;
    if (inventory) inventory.registrationConfirmed = !!result.ok && inventory.metadataVerified;
    requireWriter(job, signal);
    store.withWrite((conn) => {
      const current = getJob(conn, job.id);
      if (current?.state !== 'running' || current.workId!==workId || current.instanceId!==job.instanceId || closing) return;
      current.cleanupPending = cleanupPending;
      current.state = result.ok && !current.cleanupPending ? 'complete' : 'finalization-pending';
      current.finalizationPending = current.state !== 'complete';
      current.reason = !result.ok
        ? result.errors[0]
        : current.cleanupPending
          ? { code: 'CLEANUP_PENDING', message: '下载已登记，临时文件仍待清理。' }
          : null;
      put(conn, current, inventory);
      if (firstArchive && current.state === 'complete') recordFirstBackupArchive(conn, current);
    });
  }

  async function execute(id, controller) {
    const before=getJob(db,id);
    const { workId,instanceId } = before;
    const owns=job=>job?.workId===workId && job.instanceId===instanceId;
    try {
      const guardRecovery=()=>{
        controller.signal.throwIfAborted();
        if(!stopping.has(before.state))store.assertDownloadSource(db,workId,id);
      };
      guardRecovery();
      const recovered = await recoverFileCommits({
        store,
        layout,
        workId,
        jobId: id,
        guard: guardRecovery
      });
      let outcome=await withWorkFiles(layout, workId, async () => {
        const current = getJob(db, id);
        if (!owns(current) || !['queued', 'running'].includes(current.state) || closing) return;
        const error = recovered.find((r) => r.error)?.error;
        if (error) throw failure(error.code, error.message);
        const job = change(id, (j) => {
          j.state = 'running';
          j.reason = null;
          j.phase = 'preparing';
        });
        requireWriter(job, controller.signal);
        return saveJob(job, controller.signal);
      });
      if(outcome?.lookup) outcome=await resumeRefresh(outcome.lookup,controller.signal);
      const deferred=outcome?.registration;
      if(deferred){
        const signal=controller.signal;
        const result=await archive.reconcileArchive({workId,signal,guard:()=>requireWriter(deferred,signal)});
        await withWorkFiles(layout,workId,()=>finishJob(deferred,signal,result));
      }
    } catch (e) {
      if (!closing && owns(getJob(db,id)))
        change(id, (job) => {
          if (stopping.has(job.state)||job.state==='unavailable'||active.get(id)?.fence!==(job.sourceFence??0)) return;
          job.reason =
            e.code === 'ENOSPC'
              ? { code: e.code, message: 'NAS 空间不足，腾出空间后可重试。' }
              : fileReason(e);
          job.state =
            e.code === 'NAS_SOURCE_UNAVAILABLE'
              ? 'unavailable'
              : authErrors.has(e.code)
                ? 'waiting-auth'
                : e.code === 'SOURCE_RATE_LIMITED'
                  ? 'waiting-rate'
                  : e.code === 'NAS_FILE_REVIEW' || e.code === 'NAS_MEDIA_SET_REVIEW'
                    ? 'review'
                    : 'failed';
        });
    } finally {
      const job = getJob(db, id);
      if (owns(job) && job.state === 'pausing')
        change(id, (j) => {
          j.state = j.resumeAfterPause && !j.manualHold ? 'queued' : 'paused';
          delete j.resumeAfterPause;
        });
      if (owns(job) && job.state === 'cancelling') await cleanCancelledJob(workId, id, 'cancelling');
    }
  }
  async function cleanCancelledJob(workId, id, expectedState, guard) {
    const requested = getJob(db,id);
    if (requested?.workId !== workId || requested.state !== expectedState) return;
    const owns = job => job?.workId === workId && job.instanceId === requested.instanceId &&
      job.state === expectedState && (expectedState !== 'cancelled' || job.cleanupPending);
    const stillCurrent = () => {
      guard?.();
      return owns(getJob(db,id)) && !removalOwnsFiles(db,workId);
    };
    return withWorkFiles(layout, workId, async () => {
      guard?.();
      if (!owns(getJob(db,id))) return;
      // A cancelling row must leave the dispatch set even when file removal
      // has taken over. Retain the cleanup obligation instead of spinning.
      let reviewReason;
      const pending = removalOwnsFiles(db,workId) || await cleanFileStages({
        store, layout, workId, jobId: id, stillCurrent, onReview(reason) {
          // Keep precise existing review instructions ahead of generic cleanup stages.
          if (!reviewReason || reason.code === 'NAS_FILE_REVIEW') reviewReason = reason;
        }
      });
      guard?.();
      return store.withWrite(conn => {
        const current = getJob(conn, id);
        if (!owns(current) || (expectedState==='cancelled' && removalOwnsFiles(conn,workId))) return;
        current.state = 'cancelled';
        current.cleanupPending = pending;
        current.reason = pending ? reviewReason ?? { code: 'CLEANUP_PENDING', message: '临时文件清理未完成，请核对暂存目录。' } : null;
        put(conn, current);
        // The cleanup flag itself advances the work version. Return only
        // the version produced inside this transaction to the repair owner.
        if(guard)return conn.prepare('SELECT revision FROM download_work_versions WHERE work_id=?').get(workId)?.revision;
      });
    });
  }
  const nextCandidates = createDownloadScheduler(db);
  const grouped = observeQueueCounts(db);
  const matcherBusy = () => [...active.values()].some(slot=>slot.matching);
  let wake, dispatch;
  const failures = [];
  function notify() { wake?.(); }
  function failed(error) {
    failures.push(error);
    notify();
  }
  async function drain() {
    try {
      while (!closing && !failures.length) {
        const opts = db.prepare('SELECT concurrency,paused FROM download_options').get();
        const held = opts.paused || Number(gate.held());
        const capacity = held ? opts.concurrency : gate.concurrency(opts.concurrency)-borrowed;
        const candidates = active.size < capacity
          ? nextCandidates(held, [...active.values()].map(slot => slot.workId),matcherBusy())
          : [];
        // Registration checks every registered file. Run this work's admitted byte repairs first.
        const nextByWork = new Map();
        for (const row of candidates) {
          const next = nextByWork.get(row.work_id);
          if (!next || (next.registration_only && !row.registration_only)) nextByWork.set(row.work_id, row);
        }
        let rescan=false;
        for (const row of nextByWork.values()) {
          if (active.size >= capacity) break;
          if (active.has(row.id) || [...active.values()].some((a) => a.workId === row.work_id)) continue;
          let admitted;
          try{admitted=getJob(db,row.id);}
          catch(error){
            if(error.code!=='NAS_QUEUE_PLAN_INVALID')throw error;
            if(!store.withWrite(conn=>rejectPendingPlan(conn,row.id,'review')))throw error;
            rescan=true;
            continue;
          }
          const controller = new AbortController(),
            slot = { workId: row.work_id, controller, fence: admitted.sourceFence ?? 0,
              instance:admitted.instanceId ?? null,
              matching:!!admitted.hdInputs && !admitted.finalizationPending && !stopping.has(admitted.state) };
          active.set(row.id, slot);
          // A catalogue reader may revoke the source while this socket is waiting for a response.
          const monitor = setInterval(() => {
            if (controller.signal.aborted) return;
            try {
              const state = db.prepare('SELECT state FROM download_jobs WHERE id=?').get(row.id)?.state;
              if (!stopping.has(state)) store.assertDownloadSource(db, row.work_id, row.id);
            } catch (error) {
              controller.abort(error);
            }
          }, 350);
          monitor.unref();
          // One completion subscription per slot, even if thousands of
          // shorter jobs finish while this transfer is still pending.
          slot.task = execute(row.id, controller).catch(failed).finally(() => {
            clearInterval(monitor);
            active.delete(row.id);
            notify();
          });
          // Requery before filling the remaining slots. Other HD repairs
          // cannot run yet, even if they occupy the next 32 queue positions.
          if (slot.matching) {
            rescan=true;
            break;
          }
        }
        if (rescan && active.size<capacity) continue;
        if (!active.size && !dispatch) break;
        // Install the waiter without yielding between the check and assignment.
        await new Promise(resolve => { wake = resolve; });
        wake = null;
      }
    } catch (error) {
      failed(error);
    }
    // Reject only after every previously admitted writer has settled.
    if (active.size || dispatch) await Promise.all([dispatch,...[...active.values()].map(slot=>slot.task)]);
    if (failures.length) return;
    if (!closing) {
      const nextPass=new AbortController();
      wake=()=>nextPass.abort();
      try { await archive.run(undefined,undefined,{dispatchSignal:nextPass.signal}); }
      finally { wake=null; }
    }
  }
  function wakeJobs() {
    // A batch can cancel an active partial transfer. Interrupt that request
    // after the batch commit, even if its body has not produced more bytes.
    for (const [id, slot] of active) if (stopping.has(writerState.get(id)?.state)) slot.controller.abort();
    notify();
  }
  function runJobs() {
    if (closing) return task || Promise.resolve();
    if (task) {
      rerun = true;
      try { wakeJobs(); } catch (error) { failed(error); }
      return task;
    }
    rerun = false;
    task = drain().catch(failed).then(async () => {
      // A new batch may have started while the final archive was running.
      // Keep the stop condition visible until its dispatcher has returned.
      if (failures.length && dispatch) await dispatch;
      task = null;
      if (failures.length === 1) throw failures.pop();
      if (failures.length) throw new AggregateError(failures.splice(0),'下载任务异常');
      if (rerun && !closing) return runJobs();
    });
    return task;
  }
  function run(){
    if(closing)return task??Promise.resolve();
    if(!dispatch && !failures.length)dispatch=dispatchBatches(store,{
      enqueue:(conn,ids,scope,auth,statements)=>enqueueAuthorized(conn,ids,scope,auth,undefined,statements),
      classify:classifyAdmission,closed:()=>closing||failures.length>0,wake:wakeJobs,
      authorized:backgroundAuth}).catch(failed).finally(()=>{dispatch=null;notify();});
    return runJobs();
  }
  const backup={library,store,classify:classifyAdmission,account:()=>source?.account?.(),enqueue};
  return {
    enqueue,
    admit,submitIds,previewQuery,batchPage,authorizeBatch,explicitIds,admissionRows,admissionReport,
    freezeBackupBlock,
    stageBackup:(db,block,ledger)=>stageBackup(db,block,ledger,backup),
    inspectBackup:(block,id,access,signal)=>inspectBackup(backup,block,id,access,signal),
    reconcileBackup:(block,id,ledger,signal)=>reconcileBackup(backup,block,id,ledger,signal),
    saveBackupResult:(block,id,ledger,signal,readOwner)=>reconcileBackup(backup,block,id,ledger,signal,{save:true,readOwner}),
    stageBackupRepair:(block,id,ledger,proposal,signal,readOwner)=>reconcileBackup(backup,block,id,ledger,signal,{proposal,readOwner}),
    previewBackup:(db,block,authority,receipt)=>previewBackupBlock(db,block,authority,receipt,classifyAdmission),
    previewUid:()=>source?.account()?.uid??null,
    admitPreview(conn,rows,scope,context){
      const auth=interactiveAuth(conn);
      if(auth.uid!==context.uid)throw failure('STALE_SELECTION','账号已变化，请重新预览。');
      return admitPreviewBatch(conn,rows,scope,{...context,auth,classify:admissionRows});
    },
    fenceUnavailable,stopUnavailable,
    fetchSourceMedia,
    sourceAuthorization: () => binding(db,writerBinding,true),
    readMediaDetail:(workId,auth,signal,verifyPage)=>source.readDownloadDetail({workId,...auth,signal,verifyPage}),
    archive,
    cardPreviews,
    retryCancelledCleanup: (workId, id, guard) => cleanCancelledJob(workId, id, 'cancelled', guard),
    control,
    preview: (conn, ids) => {
      const query=explicitIds(ids),report=previewQuery(conn,query);
      if(report.selected!==query.count)throw invalid();
      return report;
    },
    page: (db,input)=>downloadPage(db,input),
    validateSelection:(db,{tab,ids})=>{
      if(!Array.isArray(ids)||ids.length>10000||ids.some(id=>typeof id!=='string'||id.length>100))throw invalid();
      const visible=new Set(db.prepare('SELECT j.id'+join+filterSql(tab)+' AND j.id IN(SELECT value FROM json_each(?))').all(JSON.stringify(ids)).map(r=>r.id));
      const kept=ids.filter(id=>visible.has(id));
      return {ids:kept,invalid:ids.length-kept.length};
    },
    audioPage:(db,{page,filter})=>{
      const tab={all:'all',waiting:'waiting',running:'running',failed:'failed',complete:'complete'}[filter];
      if(!tab)throw invalid();
      return downloadPage(db,{page,tab},true);
    },
    audioState:db=>queueState(db,true),
    state: queueState,
    // In-process work only. Paused or queued manifests do not imply active I/O.
    hasActiveWork:()=>!closing&&active.size>0,
    queueReadStamp:()=>closing ? undefined : grouped.stamp(),
    states: (db,stamp,owner) => {
      const rows = grouped.read(db,stamp,owner);
      return { queue: queueState(db, false, rows), audioQueue: queueState(db, true, rows) };
    },
    store,
    layout,
    run,
    async close() {
      if (closing) return;
      closing = true;
      gate.close();
      cardPreviews.close();
      wake?.();
      for (const slot of active.values()) slot.controller.abort();
      try {
        const results=await Promise.allSettled([task,dispatch,archive.close()]);
        const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);
        if(errors.length===1)throw errors[0];
        if(errors.length)throw new AggregateError(errors,'下载服务关闭时发生异常');
      } finally {
        store.close();
      }
    }
  };
}
