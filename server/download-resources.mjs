import {contentHash} from '../shared/content-hash.mjs';
import {createHash} from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {isMediaURL} from '../shared/work-model.mjs';
import {SourceError} from './source-error.mjs';

const failure = (code,message) => new SourceError(code,message);
const needsReview = () => failure('NAS_MEDIA_SET_REVIEW','作品资源身份或数量已改变，请重新核对。');
const protectedQuery = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'sessionid',
  'sessionidss',
  'uidtt',
  'uidttss',
  'sidguard',
  'sidtt',
  'mstoken',
  'password',
  'accesstoken',
  'refreshtoken',
  'passportcsrftoken',
  'passportcsrftokendefault'
]);
export function validMediaTarget(value, base) {
  try {
    const url = new URL(value, base);
    const credential = [...url.searchParams.keys()].some((key) =>
      protectedQuery.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''))
    );
    if (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.hash &&
      !credential &&
      url.href.length <= 8192 &&
      isMediaURL(url.href)
    )
      return url.href;
  } catch {
    /* return a fixed error without the signed address */
  }
  throw failure('NAS_MEDIA_TARGET', 'The target is outside the secure source media allowlist.');
}

function candidateList(urls) {
  return [...new Set(urls ?? [])];
}

export function candidateDigest(urls) {
  if (!urls.length) return null;
  const objects = urls.map((address) => {
    const url = new URL(validMediaTarget(address));
    for (const field of ['x-signature', 'x-expires']) url.searchParams.delete(field);
    url.searchParams.sort();
    return url.href;
  });
  return contentHash([...new Set(objects)].sort());
}

export function coverObject(address) {
  const url = new URL(validMediaTarget(address));
  for (const field of ['x-signature', 'x-expires', 'l', 'from', 's', 'lk3s']) url.searchParams.delete(field);
  url.searchParams.sort();
  return contentHash(url.pathname + '?' + url.searchParams.toString());
}

export function wantedResources(work, audioOnly) {
  if (audioOnly) {
    const source = work.audioSourceHints;
    if (work.type !== 'images' || !work.music?.id || (source?.music?.id && source.music.id !== work.music.id))
      throw needsReview();
    return [
      {
        key: 'audio',
        name: '配乐',
        kind: 'audio',
        sourceIdentity: 'music:' + work.music.id,
        candidates: candidateList(source?.sources?.filter((s) => ['music','work'].includes(s.kind)).sort((a,b)=>Number(b.kind==='music')-Number(a.kind==='music')).flatMap((s) => s.urls))
      }
    ];
  }
  const identities = work.mediaQuality?.identities ?? {};
  const entry = (key, name, kind, candidates, sourceIdentity) => ({
    key,
    name,
    kind,
    candidates: candidateList(candidates),
    sourceIdentity: sourceIdentity || null
  });
  if (work.type === 'images' || identities.imageCount) {
    const byIndex = new Map((work.images ?? []).map((image) => [image.index, image]));
    const count = identities.imageCount ?? byIndex.size;
    if (!Number.isInteger(count) || count < 1) throw needsReview();
    return Array.from({ length: count }, (_, index) =>
      entry(
        'image-' + index,
        '图片-' + String(index + 1).padStart(3, '0'),
        'image',
        byIndex.get(index)?.urls,
        identities.images?.[index]
      )
    );
  }
  // The normalized source keeps video quality and original-image candidates in priority order.
  const cover = [...(work.coverVariants ?? [])].sort(
    (a, b) => Number(b.width) * Number(b.height) - Number(a.width) * Number(a.height)
  );
  return [
    entry('video', '视频', 'video', work.videoUrls, identities.video),
    entry(
      'cover',
      '单图',
      'image',
      [...cover.flatMap((variant) => variant.urls), ...(work.coverUrls ?? [])],
      identities.cover
    )
  ];
}

export function freeze(work, audioOnly) {
  const targets = wantedResources(work, audioOnly);
  const expected = targets.map(({ candidates, ...target }) => ({
    ...target,
    identity: contentHash({
      workId: work.id,
      key: target.key,
      kind: target.kind,
      sourceIdentity: target.sourceIdentity
    })
  }));
  const candidates = Object.fromEntries(targets.map((target) => [target.key, target.candidates]));
  return { expected, candidates };
}

export function legacyObservation(target, urls) {
  // Legacy metadata can record offline or retired hosts. Preserve their observation as a digest only.
  let observation;
  if(!target.sourceIdentity){
    try { observation=candidateDigest(urls); } catch { observation=contentHash(urls); }
  }
  return contentHash([target.key,target.kind,target.sourceIdentity??null,observation??null]);
}

export function matchesSavedTarget(asset,target,urls) {
  if(asset.legacyObservation)return asset.legacyObservation===legacyObservation(target,urls);
  if(asset.resourceIdentity!==target.identity)return false;
  return !!target.sourceIdentity || asset.observationIdentity===candidateDigest(urls);
}

// Legacy registrations predate archive_assets. Count recognized media files, alongside typed assets.
const legacyAudioExtensions = ['m4a','mp3','aac','wav','ogg','flac'];
const legacyMediaExtensions = ['mp4','mov','m4v','webm','mkv','jpg','jpeg','png','webp','gif','avif','heic','bmp',...legacyAudioExtensions];
const matchesExtension = extensions => extensions.map(ext => "lower(m.relative_path) LIKE '%." + ext + "'").join(' OR ');
const audioRow = `CASE WHEN a.id IS NULL THEN (${matchesExtension(legacyAudioExtensions)}) ELSE a.kind='audio' END`;
const legacyMedia = matchesExtension(legacyMediaExtensions);
const mediaRows = ` FROM media_files m LEFT JOIN archive_assets a ON a.id=m.id
  WHERE m.work_id=w.id AND m.size>0 AND ((a.kind IN ('video','image','audio') AND lower(m.relative_path) NOT LIKE '%.json') OR (a.id IS NULL AND (${legacyMedia})))`;
export const hasMedia = `EXISTS(SELECT 1${mediaRows})`;
export const hasAudio = `EXISTS(SELECT 1${mediaRows} AND ${audioRow})`;
export const hasVisualMedia = `EXISTS(SELECT 1${mediaRows} AND NOT (${audioRow}))`;
export const mediaBytes = `(SELECT sum(m.size)${mediaRows})`;
// Incremental observations cannot turn integer overflow into a failed write.
// Only safe integer totals are reused, otherwise the reader runs the original query.
export const observedMediaBytes = `(SELECT total(m.size)${mediaRows})`;
export const savedStatus="coalesce((SELECT status FROM maintenance_file_state WHERE work_id=w.id),json_extract(w.body,'$.localStatus'),'')";
export const checking=savedStatus+" IN ('checking','unknown')";
// Only registered typed assets can satisfy a required key. A pre-manifest library may still
// enumerate untyped files as local media, but a filename cannot establish its resource identity.
const fullJob="d.work_id=w.id AND d.state='complete' AND d.id NOT LIKE 'audio:%' AND d.id NOT LIKE 'hd:%'";
const evidence=`(SELECT json_group_array(json_object('key',a.key,'kind',a.kind,'proof',
 (SELECT f.body FROM file_commits f WHERE f.work_id=w.id AND f.resource_id=a.id AND f.stage='registered'
 AND json_extract(f.body,'$.sha256')=a.sha256 AND json_extract(f.body,'$.size')=a.size ORDER BY f.revision DESC LIMIT 1)))
 FROM archive_resources a WHERE a.work_id=w.id AND (a.key IN ('video','cover') OR a.key GLOB 'image-[0-9]*'))`;
const manifestForWork=`(SELECT m.body FROM download_jobs d JOIN download_manifests m ON m.id=d.id
 WHERE ${fullJob} ORDER BY (m.id=w.id) DESC LIMIT 1)`;
const versionForWork='(SELECT revision FROM download_work_versions WHERE work_id=w.id)';
export const complete=`CASE WHEN (${checking}) OR ${savedStatus}='partial' OR NOT EXISTS(SELECT 1 FROM download_jobs d WHERE ${fullJob}) THEN 0
 ELSE coalesce(CASE WHEN cx_has_proof_cache() THEN cx_cached_complete(w.id,${versionForWork},${manifestForWork}) END,
 cx_complete(w.id,w.body,${evidence},${manifestForWork})) END`;
// SQL counterpart of serverSourceState for catalogue and queue predicates.
// Never promote an ordinary list hint above a failed detail check.
export const sourceStateSql = `CASE
  WHEN json_extract(w.body,'$.remoteState')='unavailable' THEN 'unavailable'
  WHEN json_extract(w.body,'$.sourceStatus.state') IN ('available','unavailable')
    THEN json_extract(w.body,'$.sourceStatus.state')
  WHEN json_extract(w.body,'$.sourceStatus.state')='unknown'
    OR json_extract(w.body,'$.sourceAttempt.state')='unknown' THEN 'unknown'
  WHEN json_extract(w.body,'$.remoteState') IN ('available','unknown') THEN json_extract(w.body,'$.remoteState')
  ELSE 'unchecked' END`;
export const downloadStatus=`CASE WHEN (${sourceStateSql})='unavailable' THEN 'unavailable'
 WHEN ${checking} THEN 'checking' WHEN NOT ${hasMedia} THEN 'unsaved'
 WHEN ${complete} THEN 'complete' ELSE 'partial' END`;

const installed=new WeakSet();
const cachesByConnection = new WeakMap();
const manifestHash = body => body === null ? null : createHash('sha256').update(body).digest('base64');
export function useCompletionCache(db, cache) {
  cachesByConnection.set(db, cache);
}

// Open a fresh, grant-checked read for each slice. The lease can renew between
// slices, and the final query checks each cached proof against its current inputs.
export async function warmCompletionCache(read, cache, source) {
  const scoped = source === 'total' || /^(?:folder|author):/.test(source);
  const completed = read(db => db.prepare(`SELECT DISTINCT v.work_id,v.revision
    FROM download_jobs d JOIN download_work_versions v ON v.work_id=d.work_id
    WHERE d.state='complete' AND d.id NOT LIKE 'audio:%' AND d.id NOT LIKE 'hd:%'
    ${scoped ? 'AND d.work_id IN (SELECT work_id FROM source_members WHERE source_id=?)' : ''}`).all(...(scoped ? [source] : [])));
  if (!scoped) {
    const liveIds = new Set(completed.map(row => row.work_id));
    for (const id of cache.keys()) if (!liveIds.has(id)) cache.delete(id);
  }
  const todo = completed.filter(row => cache.get(row.work_id)?.revision !== row.revision);
  const pageSize = 96;
  for (let start = 0; start < todo.length; start += pageSize) {
    await yieldTurn();
    const ids = todo.slice(start, start + pageSize).map(row => row.work_id);
    const rows = read(db => {
      installDownloadStatus(db);
      return db.prepare(`SELECT w.id,${versionForWork} AS revision,${manifestForWork} AS manifest,
        cx_complete(w.id,w.body,${evidence},${manifestForWork}) AS value
        FROM json_each(?) i CROSS JOIN works w ON w.id=i.value`).all(JSON.stringify(ids));
    });
    for (const row of rows) {
      cache.set(row.id, {revision: row.revision, hash: manifestHash(row.manifest), value: row.value});
    }
  }
}
export function installDownloadStatus(db) {
  if(installed.has(db))return;
  db.function('cx_has_proof_cache',()=>Number((cachesByConnection.get(db)?.size ?? 0) > 0));
  db.function('cx_cached_complete',(id,revision,manifest)=>{
    const cache=cachesByConnection.get(db);
    const proof=cache?.get(id);
    if (!proof || proof.revision!==revision) return null;
    // Legacy completion can depend on the previous manifest even when only its
    // body (not the queue state or version) changed.
    if(proof.hash===manifestHash(manifest)) return proof.value;
    cache.delete(id);
    return null;
  });
  db.function('cx_complete',{deterministic:true},(id,body,rows,manifest)=>{
    try{
      const work={...JSON.parse(body),id},old=manifest&&JSON.parse(manifest);
      const plan=freeze(work,false);
      const assets=new Map(JSON.parse(rows).map(a=>[a.key,a]));
      const required=plan.expected.filter(t=>t.key!=='cover'||plan.candidates.cover.length||old?.expected?.some(r=>r.key==='cover'));
      return Number(required.length>0 && required.every(t=>{
        const a=assets.get(t.key);
        if(!a || a.kind!==t.kind || !a.proof)return false;
        const proof=JSON.parse(a.proof);
        if(matchesSavedTarget(proof,t,plan.candidates[t.key]))return true;
        // Older sealed imports predate per-key observations. Only keys proved by that import
        // with no later source identity to reconcile may retain their historical completion.
        return !proof.legacyObservation && !proof.resourceIdentity && !t.sourceIdentity &&
          old?.legacyArchive?.recordedKeys.includes(t.key);
      }));
    }catch{return 0;}
  });
  installed.add(db);
}
