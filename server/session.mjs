import {hasArchiveOwners} from './files.mjs';
import {backupRuns,backupRunSources,backupRunWorks,removedSightings} from './backup-history.mjs';
import {createBackupSettings,includeAddedFolders} from './backup-settings.mjs';
import {controlBackup} from './backup-control-actions.mjs';
import {beginManualEvidence,recordManualEvidence} from './backup-manual.mjs';
import {recordCancellation} from './backup-controls.mjs';
import {publicBackupProgress} from '../shared/backup-progress.mjs';
import {createRemovalService} from './removal.mjs';
import {createSelectionSnapshots} from './selection-snapshots.mjs';
import {createWorkspaceWatch} from './workspace-watch.mjs';
import {needsDownloadStatusScan} from '../shared/download-status-query.mjs';
import {useCompletionCache, warmCompletionCache} from './download-resources.mjs';
import {createMaintenance} from './maintenance.mjs';
import {createCurrentReader} from './maintenance-reader.mjs';
import {textSource} from './catalogue-revisions.mjs';
import {prepareTextSearch,preparedLookup,useSearchCache,librarySummary,updateSummaryMedia,catalogueRevision,listWorks,catalogueChoices,interactiveChoices,cataloguePosition,interactivePosition,catalogueDetail,currentSelectionMembers,confirmedSelection,confirmedPage} from './catalogue.mjs';
import {AdmissionRefresh,admissionThreshold,controlBatches} from './download-batches.mjs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { contentHash, sha256 as hash } from '../shared/content-hash.mjs';
import { nasVersion } from './build-info.mjs';
import { serverIdentity } from '../shared/server-identity.mjs';
import { createReadJobs, interactiveRead, readState } from './read-jobs.mjs';
import { historyRuns, historyItems, jobSummary } from './read-history.mjs';
import { archiveAuthor, boundIdentity, connectedIdentity, createSourceOperations } from './read-sources.mjs';
import { createReadStore } from './read-store.mjs';
import { failure } from './service-error.mjs';
import { isUuid } from './library.mjs';

// Per grant. Only saved ranges already waiting for their first verified
// bytes can postpone a lookup. A slow reader cannot extend this deadline.
export function firstBlocks(lease) {
  const pending = new Set();
  function begin(signal) {
    if (signal.aborted) return;
    const listeners = new Set();
    pending.add(listeners);
    const cancel = addAbortListener(signal, done);
    function done() {
      if (!pending.delete(listeners)) return;
      cancel[Symbol.dispose]();
      for (const notify of listeners) notify();
      listeners.clear();
    }
    return done;
  }
  function wait(signal) {
    if (!pending.size || lease.aborted || signal?.aborted) return;
    const current = [...pending];
    return new Promise(resolve => {
      let left = current.length;
      const notify = () => { if (!--left) finish(); };
      const timer = setTimeout(finish, 24);
      const cancel = addAbortListener(signal ? AbortSignal.any([lease, signal]) : lease, finish);
      for (const listeners of current) listeners.add(notify);
      function finish() {
        clearTimeout(timer);
        cancel[Symbol.dispose]();
        for (const listeners of current) listeners.delete(notify);
        resolve();
      }
    });
  }
  return { begin, wait };
}

export const ttlMs = 20_000;
const stale = () => failure(403, 'SESSION_LOST', '使用权已失效，请重新连接。');
export { failure } from './service-error.mjs';
const invalid = () => failure(400, 'INVALID_REQUEST', '请求参数无效。');
const conflict = () => failure(409, 'OPERATION_CONFLICT', '操作标识已用于不同的请求。');
function commandDigest(command){
  const { operationId, kind, payload, entityVersion } = command;
  if (
    !isUuid(operationId) ||
    typeof kind !== 'string' ||
    !payload ||
    Array.isArray(payload) ||
    typeof payload !== 'object' ||
    !Number.isSafeInteger(entityVersion) ||
    entityVersion < 0
  )
    throw invalid();
  return contentHash({ kind: 'command', action: kind, payload, entityVersion });
}
function receiptRow(db, accountId, operationId, digest) {
  if (!isUuid(operationId)) throw invalid();
  const row = db.prepare('SELECT * FROM command_receipts WHERE operation_id=?').get(operationId);
  if (!row) return null;
  if (row.account_id !== accountId) {
    if (digest) throw conflict();
    return null;
  }
  if (digest && row.digest !== digest) throw conflict();
  return JSON.parse(row.result);
}
function save(db, accountId, operationId, digest, result) {
  db.prepare('INSERT INTO command_receipts VALUES (?,?,?,?)').run(
    operationId,
    accountId,
    digest,
    JSON.stringify(result)
  );
  return result;
}
function setTags(db, { payload, entityVersion }) {
  const { id, tags } = payload;
  if (
    typeof id !== 'string' ||
    !Array.isArray(tags) ||
    tags.length > 100 ||
    tags.some((x) => typeof x !== 'string' || !x.trim() || x.length > 80)
  )
    throw invalid();
  if (!db.prepare('SELECT 1 FROM works WHERE id=?').get(id))
    throw failure(404, 'WORK_UNKNOWN', '找不到作品。');
  const entity = 'tags:' + id;
  const version = db.prepare('SELECT version FROM entity_versions WHERE entity=?').get(entity)?.version ?? 0;
  if (version !== entityVersion) throw failure(409, 'STALE_ENTITY', '作品标签已更新，请重新读取。');
  db.prepare('DELETE FROM work_tags WHERE work_id=?').run(id);
  const add = db.prepare('INSERT INTO work_tags VALUES (?,?)');
  for (const tag of new Set(tags.map(t=>t.trim().replace(/^#/,'')).filter(Boolean))) add.run(id, tag);
  db.prepare('INSERT OR REPLACE INTO entity_versions VALUES (?,?)').run(entity, version + 1);
  return { id, entityVersion: version + 1 };
}
function initialState(revision, overview, count) {
  return {
    version: serverIdentity.version, // Used as the desktop label by protocol-1 clients.
    nasVersion,
    works: [],
    libraryRevision: revision,
    contentRevision: revision,
    libraryOverview: {...overview,counts:{...overview.counts}},
    mediaCount:overview.mediaCount,
    collections: [{ id: '__all__', name: '总收藏', added: true, count }],
    members: { __all__: [] },
    queue: { jobs: [], paused: false },
    collector: { phase: 'idle', message: '已连接 NAS' },
    storage: { mode: 'server', connected: true, writable: true },
    account: null
  };
}

export function createSessionService({
  library,
  now = () => performance.now(),
  source,
  readDelay,
  ownsInteractiveRead=interactiveRead,
  onReadEvidence,
  backupProgress,
  onBackupControl,
  backupWallTime,
  downloads,
  removalFiles,
  commands = {},
  catalogueIndex,
  catalogueActions = {},
  queries = {}
}) {
  // A projection is local to the service's open library, never a query option.
  if (catalogueIndex && (catalogueIndex.library !== library || typeof catalogueIndex.current !== 'function'))
    throw Error('Catalogue index must belong to this library.');
  const bootId = randomUUID(),
    libraryId = library.libraryId;
  const settings=typeof onBackupControl==='function' && createBackupSettings({library,source,now,wallTime:backupWallTime});
  const removal=createRemovalService({library,files:removalFiles??(downloads?.store&&downloads)});
  const maintenance=createMaintenance({library,downloads});
  const currentReader=createCurrentReader(library,maintenance.finishCurrent);
  const discovery = createSourceOperations();
  // Derive ownership only after validating the lease. Neither command payloads
  // nor extra grant fields choose the execution role or shape its lifetime.
  const readOwner = grant => ({ bootId, generation: grant.generation });
  const jobs = createReadJobs({
    source, readDelay, archive: downloads?.archive, ownsBatch: ownsInteractiveRead,
    onReadStart:onReadEvidence?undefined:beginManualEvidence, onReadEvidence:onReadEvidence??recordManualEvidence
  });
  const selections=createSelectionSnapshots(library);
  // Optional in-memory snapshot, scoped to this library and authenticated
  // account. No provider means no capability, listener or status work.
  const progressFor=typeof backupProgress==='function' && backupProgress.constructor?.name!=='AsyncFunction' ? who=>{
    try{
      const state=backupProgress({libraryId,accountId:who.accountId});
      if(typeof state?.then==='function'){
        Promise.resolve(state).catch(()=>{});
        return null;
      }
      return publicBackupProgress(state);
    }catch{return null;}
  } : null;
  const workspaceWatch=createWorkspaceWatch({downloads,source,progressFor});
  // Pair at most one live total search and one author scan. Both must
  // finish a private, grant-checked transaction first. The symbol selects
  // an idle handle only. Neither a transaction nor its answers are shared.
  let readerPair;
  async function catalogueReads(who,grant,run,kind) {
    let owner=library.releaseReader?Symbol():undefined;
    try {
      return await run(fn=>{
        const observe=catalogueIndex?.onCatalogueRead;
        const start=observe&&performance.now();
        const value=service.read(who,grant,fn,owner);
        if(observe)observe(performance.now()-start);
        if(kind&&owner&&localGrant){
          if(!readerPair)readerPair={kind,owner};
          else if(!readerPair.taken&&readerPair.kind!==kind){
            library.releaseReader(owner);
            readerPair.taken=true;
            owner=readerPair.owner;
          }
          kind=undefined;
        }
        return value;
      });
    } finally {
      if(readerPair?.owner===owner)readerPair=undefined;
      library.releaseReader?.(owner);
    }
  }
  const previews=new Map(),previewTtl=120000;
  const stalePreview=()=>failure(409,'STALE_SELECTION','预览已失效，请重新选择并预览。');
  function discardPreview(id){
    const entry=previews.get(id);
    if(!entry)return;
    clearTimeout(entry.timer);
    entry.identities.release();
    previews.delete(id);
  }
  async function previewAdmission(who,grant,kind,input,signal){
    const {admissionPreview,...selection}=input;
    const owner={who,grant},read=fn=>service.read(who,grant,fn);
    const direct=kind==='preview-download';
    let identities;
    try{
      const {selected,revision,uid}=read(db=>{
        const query=direct?downloads.explicitIds(selection.workIds):confirmedSelection(db,selection,owner,{paged:true,preview:true,ordered:true});
        const selected=direct?db.prepare(`SELECT s.value id,v.revision version FROM json_each(?) s
          JOIN works w ON w.id=s.value JOIN download_work_versions v ON v.work_id=w.id ORDER BY s.key`).all(...query.params):
          db.prepare(query.sql).all(...query.params);
        if(selected.length!==query.count)throw stalePreview();
        const revision=catalogueRevision(db);
        identities=library.observeWorkIdentities(revision);
        return {selected,revision,uid:downloads.previewUid()};
      });
      const rows=[];
      for(let i=0;i<selected.length;i+=192){
        if(i)await new Promise(resolve=>setImmediate(resolve));
        signal?.throwIfAborted();
        const slice=selected.slice(i,i+192);
        rows.push(...read(db=>{
          if(downloads.previewUid()!==uid)throw stalePreview();
          identities.checkRevision(catalogueRevision(db));
          const found=new Map(downloads.admissionRows(db,slice.map(row=>row.id)).map(row=>[row.id,row]));
          return slice.map(original=>{
            const current=found.get(original.id);
            if(!current)return {...original,status:'absent',unsaved:'skipped',missing:'skipped'};
            if(current.version!==original.version&&!identities.same(original.id)){
              // A deletion and reinsertion under the same ID cannot inherit the original consent.
              for(const action of ['unsaved','missing'])if(['pending','remove'].includes(current[action]))current[action]='changed';
            }
            return current;
          });
        }));
      }
      if(downloads.previewUid()!==uid)throw stalePreview();
      const previewId=randomUUID();
      for(const [id,entry] of previews)if(entry.until<=now())discardPreview(id);
      while(previews.size>=8)discardPreview(previews.keys().next().value);
      const timer=setTimeout(()=>discardPreview(previewId),previewTtl).unref();
      previews.set(previewId,{kind,digest:contentHash(selection),generation:grant.generation,uid,revision,identities,rows,until:now()+previewTtl,timer});
      identities=null;
      return {...downloads.admissionReport(rows),revision,previewId};
    }finally{identities?.release();}
  }
  function confirmAdmission(db,command,owner,scope,direct){
    const payload=command.payload;
    const {previewId,confirmedCount,...selection}=direct?{previewId:payload.previewId,workIds:payload.workIds}:payload.selection;
    const entry=previews.get(previewId);
    if(!entry||entry.until<=now()||entry.generation!==owner.grant.generation||entry.uid!==downloads.previewUid()||
       entry.kind!==(direct?'preview-download':'download-selection')||contentHash(selection)!==entry.digest||
       !['unsaved','missing'].includes(scope)||(direct?payload.revision!==entry.revision:confirmedCount!==entry.rows.length))throw stalePreview();
    const prepared=owner.prepared,revision=catalogueRevision(db);
    let resolveMembers;
    if(!direct&&revision!==entry.revision){
      resolveMembers=(ids,versions)=>{
        const epoch=library.selectionRevision(revision);
        const saved=prepared?.membership;
        const reuse=saved && saved.epoch===epoch;
        const dirty=reuse?ids.filter(id=>!saved.versions.has(id)||saved.versions.get(id)!==versions.get(id)):ids;
        if(dirty.length>192){
          const membership={epoch,versions:new Map(ids.map(id=>[id,versions.get(id)])),
            members:reuse?new Set(saved.members):new Set()};
          throw new AdmissionRefresh(dirty,membership);
        }
        const matched=reuse?new Set(saved.members):new Set();
        if(dirty.length){
          const current=currentSelectionMembers(db,selection,owner,dirty);
          for(const id of dirty)if(current.has(id))matched.add(id);else matched.delete(id);
        }
        return matched;
      };
    }
    entry.identities.checkRevision(revision);
    return downloads.admitPreview(db,entry.rows,scope,{uid:entry.uid,resolveMembers,prepared,
      sameWork:entry.identities.same,operationId:command.operationId,account:owner.who.accountId});
  }
  const exportsByGrant = new Map();
  const completionCache = new Map();
  const completedSteps = new Map();
  const textSearches = { matches: new Map(), projection: null, catalogueIndex, mayHint: library.mayHintText };
  const textScans = new Map();
  const statusScans = new Map();
  function sourceAccount(db) {
    const identity = connectedIdentity(db, source);
    return identity ? { uid: identity.uid, nickname: identity.nickname } : null;
  }
  function exportWork(db,id){
    const work=catalogueDetail(db,{id});
    if(!work)throw invalid();
    const positions=new Set(work.images.map((image,i)=>image.index??i));
    for(const asset of work.media)if(/^image-\d+$/.test(asset.key))positions.add(Number(asset.key.slice(6)));
    const images=[...positions].sort((a,b)=>a-b).map(index=>({index}));
    return {id,name:work.name,type:work.type,author:work.author,images,media:work.media.filter(m=>/^(video|cover|image-\d+)$/.test(m.key))};
  }
  function confirmExport(db,query,{grant}) {
    const token=randomUUID();
    exportsByGrant.set(token,{generation:grant.generation,query});
    return {token,count:query.count,revision:query.revision};
  }
  let overviewCache, overviewTimer;
  const authorChoices = {};
  let interactiveChoiceCache={};
  const customActions=catalogueActions;
  const batchScopes=new Map([['download','unsaved'],['download-missing','missing'],['repair','repair'],['repair-cover','repair-cover'],['audio','audio']]);
  if(downloads) catalogueActions={download:(db,ids)=>downloads.enqueue(db,ids,'unsaved'),
    'flat-download':confirmExport, 'download-missing':(db,ids)=>downloads.enqueue(db,ids,'missing'),repair:(db,ids)=>downloads.enqueue(db,ids,'repair'),'repair-cover':(db,ids)=>downloads.enqueue(db,ids,'repair-cover'),audio:(db,ids)=>downloads.enqueue(db,ids,'audio'),...catalogueActions};
  const mutations = new Map(
    Object.entries({
      ...(settings&&{'save-backup-plan':settings.save}),
      'control-backup': (db,{payload}) => controlBackup(db,libraryId,payload),
      'start-read': (db,cmd,{grant}) => jobs.start(db,cmd,readOwner(grant)),
      'control-read': (db,cmd,{grant}) => jobs.control(db,cmd,readOwner(grant)),
      'clear-read-history': (db) => {
        db.exec(
          "UPDATE read_batches SET hidden=1 WHERE status IN ('complete','stopped','continued'); DELETE FROM read_legacy_runs"
        );
        return { cleared: true };
      },
      'add-folders': (db, { payload }) => {
        const { uid } = boundIdentity(db, source);
        if (!Array.isArray(payload.ids) || !payload.ids.length) throw invalid();
        for (const id of payload.ids) {
          if (
            typeof id !== 'string' ||
            !/^\d+$/.test(id) ||
            !db
              .prepare('UPDATE read_sources SET added=1 WHERE source_id=? AND uid=? AND NOT missing')
              .run('folder:' + id, uid).changes
          )
            throw invalid();
        }
        if(settings)includeAddedFolders(db,uid);
        return { added: true };
      },
      ...(downloads&&{
        'authorize-download-batch':downloads.authorizeBatch,
        'enqueue-download':(db,command,owner)=>{
          const {payload,operationId}=command,{who}=owner;
          if(Object.keys(payload).some(k=>!['workIds','selection','revision','previewId'].includes(k)))throw invalid();
          if(Object.hasOwn(payload,'previewId'))return confirmAdmission(db,command,owner,payload.selection,true);
          if(payload.revision!==undefined&&catalogueRevision(db)!==payload.revision)throw failure(409,'STALE_SELECTION','作品列表已更新，请重新确认。');
          return downloads.submitIds(db,payload.workIds,payload.selection??'unsaved',{operationId,account:who.accountId,selection:payload});
        },
        'control-audio':(db,{payload:{action}})=>{
          if(!['pause','resume','cancel'].includes(action))throw invalid();
          const ids=db.prepare("SELECT id FROM download_manifests WHERE hidden=0 AND id LIKE 'audio:%'").all().map(r=>r.id);
          const stopped=controlBatches(db,action,null,true);
          const result=downloads.control(db,{action,ids});
          return {...result,cancelled:result.cancelled+stopped};
        },
        'control-download':(db,{payload,operationId})=>{
          const apply=()=>downloads.control(db,payload);
          return payload.action==='cancel'?recordCancellation(db,operationId,apply).result:apply();
        }
      }),
      'set-tags': setTags,
      'archive-author':archiveAuthor,
      'catalogue-action': (db,command,owner)=>{
        const {action,selection}=command.payload;
        if(selection&&Object.hasOwn(selection,'previewId'))return confirmAdmission(db,command,owner,batchScopes.get(action),false);
        if(catalogueActions[action]===confirmExport){
          const query=confirmedSelection(db,selection,owner,{paged:true});
          return confirmExport(db,query,owner);
        }
        if(downloads && batchScopes.has(action) && !Object.hasOwn(customActions,action) &&
           selection?.confirmedCount>admissionThreshold){
          const query=confirmedSelection(db,selection,owner,{paged:true});
          return downloads.admit(db,query,batchScopes.get(action),{operationId:command.operationId,account:owner.who.accountId,selection});
        }
        const ids=confirmedSelection(db,selection,owner,{collect:true});
        if(!Object.hasOwn(catalogueActions,action))throw failure(409,'ACTION_UNAVAILABLE','当前服务尚未启用此操作，未处理任何作品。');
        return catalogueActions[action](db,ids,{...owner,selection,operationId:command.operationId});
      },
      ...removal.commands,
      ...maintenance.commands,
      ...commands
    })
  );
  const reads = new Map(
    Object.entries({
      ...(settings&&{
        'backup-plan':(db,input,{who})=>{
          const result=settings.query(db);
          if(progressFor && input?.backupProgress===1)
            result.backupProgress=result.bound && result.plan?.enabled ? progressFor(who) : null;
          return result;
        },
        'preview-backup-plan':settings.preview,
        'backup-runs':(db,payload)=>backupRuns(db,libraryId,payload),
        'backup-run-sources':(db,payload)=>backupRunSources(db,libraryId,payload),
        'backup-run-works':(db,payload)=>backupRunWorks(db,libraryId,payload),
        'backup-removed':(db,payload)=>removedSightings(db,libraryId,payload)
      }),
      ...(downloads&&{'download-selection':(db,input,owner)=>{
        return downloads.previewQuery(db,confirmedSelection(db,input,owner,{paged:true,preview:true}));
      },'download-page':downloads.page,'download-batch':downloads.batchPage,'preview-download':(db,{workIds})=>({...downloads.preview(db,workIds),revision:catalogueRevision(db)})}),
      ...(downloads && {'audio-page':downloads.audioPage,'validate-downloads':downloads.validateSelection}),
      'export-page': (db,{token,offset},{grant})=>{
        const batch=exportsByGrant.get(token);
        if(!batch || batch.generation!==grant.generation || !Number.isSafeInteger(offset) || offset<0) throw invalid();
        const page=confirmedPage(db,batch.query,offset).map(({id})=>exportWork(db,id));
        if(offset+page.length>=batch.query.count)exportsByGrant.delete(token);
        return page;
      },
      'work-detail': catalogueDetail,
      ...selections.queries,
      'list-works': listWorks,
      'catalogue-position': cataloguePosition,
      'catalogue-choices': (db, input, owner) => catalogueChoices(db, input, owner, authorChoices),
      'resolve-selection': confirmedSelection,
      'read-job': (db, { jobId }) => {
        const job = jobSummary(db, jobId, { completed: completedSteps });
        const organizing = job.status === 'finalizing' && jobs.working(jobId);
        const progress = (job.running || organizing) && jobs.archiveProgress(jobId);
        const batch = (job.running || organizing) && jobs.batchProgress(jobId);
        return { ...job, organizing, ...(progress && { archiveProgress:progress }),
          ...(batch && { batchArchiveProgress:batch }),
          libraryRevision: catalogueRevision(db), sourceAccount: sourceAccount(db) };
      },
      'history-runs': (db, input) => historyRuns(db, input, completedSteps),
      'history-items': historyItems,
      state: (db, input, {grant,queueStamp,who}) => {
        const revision = catalogueRevision(db);
        const key=library.summaryRevision(revision);
        if (overviewCache?.key!==key || overviewCache.generation!==grant.generation) {
          const prior=overviewCache?.generation===grant.generation ? overviewCache : null;
          const changes=library.takeMediaChanges(prior?.key,revision);
          const updated=updateSummaryMedia(db,prior,changes);
          overviewCache=updated ? {...updated,key} : {key,generation:grant.generation,...librarySummary(db,revision)};
        }
        const state = initialState(revision,overviewCache.value,overviewCache.count);
        if(downloads){Object.assign(state, downloads.states(db,queueStamp,grant.bootId+':'+grant.generation));state.storage.sharedAudio=true;}
        state.account = sourceAccount(db);
        state.collector.connected = !!state.account;
        if(progressFor && input?.backupProgress===1)state.backupProgress=progressFor(who);
        if(input?.catalogueVersions===1)state.catalogueVersions=library.catalogueVersions(revision);
        return readState(db, state, completedSteps, overviewCache.sources, ownsInteractiveRead);
      },
      ...removal.queries,
      ...maintenance.queries,
      ...queries
    })
  );
  let localGrant,
    timer,
    closed = false;
  // A failed boot must not change jobs while the prior lease is still valid.
  library.write(db=>{
    db.exec(`UPDATE removal_batches SET state='paused' WHERE state='running';
      UPDATE removal_batches SET state=json_extract(body,'$.manual.prior'),
        body=json_set(json_remove(body,'$.manual'),'$.reason','上次原位核对中断，请打开文件清单重新核对该项。')
        WHERE state='checking'`);
    db.prepare(`INSERT INTO interactive_lease VALUES(1,?,0,NULL)
      ON CONFLICT(singleton) DO UPDATE SET boot_id=excluded.boot_id,holder=NULL`).run(bootId);
  });
  function current(db) {
    return leaseRow(db.prepare('SELECT * FROM interactive_lease WHERE singleton=1').get());
  }
  function leaseRow(row) {
    if (closed) throw stale();
    if (row.boot_id !== bootId) throw stale();
    const holder = JSON.parse(row.holder);
    return { generation: row.generation, holder: holder && now() < holder.until ? holder : null };
  }
  function verifyGrant({holder,generation}, who, grant) {
    if (
      !holder ||
      !grant ||
      grant.bootId !== bootId ||
      grant.libraryId !== libraryId ||
      grant.accountId !== who.accountId ||
      grant.deviceId !== who.deviceId ||
      grant.generation !== generation ||
      holder.deviceId !== who.deviceId ||
      holder.accountId !== who.accountId ||
      holder.instanceId !== grant.instanceId ||
      typeof grant.proof !== 'string' ||
      !/^[0-9a-f]{64}$/.test(grant.proof) ||
      !timingSafeEqual(Buffer.from(holder.digest, 'hex'), Buffer.from(hash(grant.proof), 'hex'))
    )
      throw stale();
    return holder;
  }
  function checked(db, who, grant) {
    const holder = verifyGrant(current(db), who, grant);
    useSearchCache(db, textSearches, library.searchRevision,library.viewRevision);
    useCompletionCache(db, completionCache);
    return holder;
  }
  // A reader key only selects an idle handle. It never authorizes a read.
  // Both grant checks in service.read and the file checks still run each time.
  let mediaBatch;
  function clearMediaBatch(){
    if(!mediaBatch)return;
    const {owner,expiry}=mediaBatch;
    mediaBatch=undefined;
    clearTimeout(expiry);
    library.releaseReader(owner);
  }
  function mediaOwner(who,grant,kind){
    const lease=localGrant;
    if(!library.mediaReader || !lease || lease.controller.signal.aborted || !grant ||
       who.accountId!==lease.accountId || who.deviceId!==lease.deviceId ||
       grant.accountId!==lease.accountId || grant.deviceId!==lease.deviceId ||
       grant.instanceId!==lease.instanceId || grant.generation!==lease.generation ||
       grant.bootId!==bootId || grant.libraryId!==libraryId ||
       typeof grant.proof!=='string' || !/^[0-9a-f]{64}$/.test(grant.proof) ||
       !timingSafeEqual(Buffer.from(grant.proof),Buffer.from(lease.proof)))return;
    if(!mediaBatch || mediaBatch.kind!==kind || mediaBatch.uses>=6 || performance.now()>=mediaBatch.until){
      clearMediaBatch();
      const owner=library.mediaReader();
      const expiry=setTimeout(()=>{if(mediaBatch?.owner===owner)clearMediaBatch();},16);
      expiry.unref();
      mediaBatch={owner,kind,expiry,until:performance.now()+16,uses:0};
    }
    mediaBatch.uses++;
    return mediaBatch.owner;
  }
  function forget() {
    if(readerPair){
      library.releaseReader(readerPair.owner);
      readerPair=undefined;
    }
    clearMediaBatch();
    clearTimeout(timer);
    selections.clear();
    if(settings)settings.forget();
    for(const id of previews.keys())discardPreview(id);
    exportsByGrant.clear();
    completedSteps.clear();
    authorChoices.key=undefined;
    authorChoices.authors=undefined;
    authorChoices.groups=undefined;
    interactiveChoiceCache={};
    textSearches.rangeStarts = undefined;
    textSearches.matches.clear();
    textSearches.counts?.clear();
    textSearches.projection = null;
    clearTimeout(textSearches.interrupted?.timer);
    textSearches.interrupted = null;
    clearTimeout(overviewTimer);
    overviewTimer=undefined;
    overviewCache=undefined;
    textScans.clear();
    statusScans.clear();
    completionCache.clear();
    localGrant?.controller.abort();
    workspaceWatch.clear();
    library.clearCatalogueVersions?.();
    localGrant = null;
  }
  // Prepare only the aggregate already cached by state. A normal state
  // request still checks its revision and reads live account and queue data.
  function prepareWorkspaceOverview(lease) {
    if (closed || localGrant !== lease || overviewCache) return;
    try {
      if (downloads?.hasActiveWork?.() || (catalogueIndex && !catalogueIndex.idleForOverview?.())) return;
      const summary = service.read(lease, lease, db => {
        if (db.prepare("SELECT 1 FROM read_batches WHERE status='running'").get() ||
            !db.prepare('SELECT 1 FROM works LIMIT 1 OFFSET 8192').get()) return;
        // A timer can start writing memberships before the window asks for state.
        if (db.prepare("SELECT 1 FROM backup_runs WHERE state='claimed'").get() ||
            db.prepare('SELECT 1 FROM backup_plans WHERE enabled=1 AND recovery_required=0 AND next_at<=? LIMIT 1')
              .get((backupWallTime ?? Date.now)() + ttlMs)) return;
        const revision = catalogueRevision(db);
        return { key: library.summaryRevision(revision), generation: lease.generation, ...librarySummary(db, revision) };
      });
      if (summary && localGrant === lease && !overviewCache) overviewCache = summary;
    } catch {
      // Speculation cannot fail an acquisition. The real request retries
      // through the normal checked read and reports any persistent failure.
    }
  }
  function watch(grant, until, prepareOverview) {
    if (localGrant?.generation !== grant.generation) {
      forget();
      localGrant = { ...grant, controller: new AbortController() };
      // Old streams may still be unwinding when a different lease starts.
      catalogueIndex?.onLease?.(localGrant.controller.signal);
      // Give ordinary launches and queued writes the first turn. Only
      // overlap a slow window load. The state handler never awaits this.
      if (prepareOverview === 1)
        overviewTimer = setTimeout(prepareWorkspaceOverview, 400, localGrant).unref();
      interactiveChoiceCache.catalogueIndex = catalogueIndex;
      textSearches.rangeStarts = interactiveChoiceCache.rangeStarts = { active: 0 };
      if (catalogueIndex) Object.assign(textSearches.rangeStarts, firstBlocks(localGrant.controller.signal));
    }
    clearTimeout(timer);
    // Also notice a competing service boot while a stream is already open.
    function check() {
      try {
        library.read((db) => checked(db, grant, grant));
      } catch {
        forget();
        return;
      }
      timer = setTimeout(check, Math.max(1, Math.min(1000, until - now())));
      timer.unref();
    }
    timer = setTimeout(check, Math.max(1, Math.min(1000, until - now())));
    timer.unref();
  }
  const service = {
    status() {
      return {
        protocolVersion: serverIdentity.protocolVersion,
        capabilities:{workspaceWatch:1,prepareOverview:1,catalogueVersions:1,...(settings&&{backupPlans:1,backupHistory:1}),...(progressFor && {backupProgress:1})},
        occupied: library.read((db) => !!current(db).holder)
      };
    },
    acquire(who, { libraryId: expected, deviceId, instanceId, operationId, prepareOverview }) {
      if (expected != null && expected !== libraryId)
        throw failure(409, 'LIBRARY_CHANGED', 'NAS 资料库身份已更换，请核对连接设置。');
      if (deviceId !== who.deviceId || !isUuid(instanceId) || !isUuid(operationId)) throw invalid();
      const digest = contentHash({ kind: 'acquire', deviceId, instanceId, libraryId });
      const result = library.write((db) => {
        const state = current(db);
        const saved = receiptRow(db, who.accountId, operationId, digest);
        if (saved) {
          if (
            !state.holder ||
            localGrant?.generation !== saved.generation ||
            state.generation !== saved.generation
          )
            throw stale();
          const { controller, ...grant } = localGrant;
          return {
            grant: { ...grant, ttlMs: Math.floor(state.holder.until - now()) },
            until: state.holder.until
          };
        }
        if (state.holder) throw failure(409, 'OCCUPIED', '另一台电脑正在使用资料库。');
        const generation = state.generation + 1,
          proof = randomBytes(32).toString('hex'),
          until = now() + ttlMs;
        const holder = { ...who, instanceId, digest: hash(proof), until };
        db.prepare('UPDATE interactive_lease SET generation=?,holder=? WHERE singleton=1').run(
          generation,
          JSON.stringify(holder)
        );
        jobs.stopExpired(db, { bootId, generation });
        db.exec("UPDATE maintenance_runs SET state='paused',reason='CHECK_INTERRUPTED',version=version+1 WHERE state='running'");
        save(db, who.accountId, operationId, digest, { generation });
        return { grant: { ...who, libraryId, bootId, generation, instanceId, proof, ttlMs }, until };
      });
      watch(result.grant, result.until, prepareOverview);
      return result.grant;
    },
    renew(who, grant) {
      const until = library.renewObservedLease?.(row => {
        verifyGrant(leaseRow(row), who, grant);
        return now() + ttlMs;
      }, hasArchiveOwners(downloads?.store?.db) ? downloads.store : undefined) ?? library.write((db) => {
        const holder = checked(db, who, grant);
        holder.until = now() + ttlMs;
        db.prepare('UPDATE interactive_lease SET holder=? WHERE singleton=1').run(JSON.stringify(holder));
        return holder.until;
      });
      watch(grant, until);
      return { ...grant, ttlMs };
    },
    release(who, grant, operationId) {
      if (
        !grant ||
        grant.accountId !== who.accountId ||
        grant.deviceId !== who.deviceId ||
        grant.libraryId !== libraryId ||
        grant.bootId !== bootId ||
        typeof grant.proof !== 'string'
      )
        throw stale();
      const digest = contentHash({
        kind: 'release',
        accountId: who.accountId,
        deviceId: who.deviceId,
        instanceId: grant.instanceId,
        libraryId,
        bootId: grant.bootId,
        generation: grant.generation,
        proof: hash(grant.proof)
      });
      const result = library.write((db) => {
        current(db);
        const saved = receiptRow(db, who.accountId, operationId, digest);
        if (saved) return saved;
        checked(db, who, grant);
        db.exec('UPDATE interactive_lease SET holder=NULL WHERE singleton=1');
        return save(db, who.accountId, operationId, digest, { released: true });
      });
      if (localGrant?.generation === grant.generation) forget();
      return result;
    },
    read(who, grant, fn, owner) {
      return library.read((db) => {
        checked(db, who, grant);
        const value = fn(db);
        checked(db, who, grant);
        return value;
      },owner);
    },
    readStore(who, grant) {
      return createReadStore({ session: service.sourceSession(who, grant), browser: source });
    },
    sourceOperation(who, grant, action, payload) {
      return discovery.call(source, service.sourceSession(who, grant), action, payload).then(result => {
        const {archiveChanged,...response}=result;
        if(downloads && (archiveChanged || ['creator-profiles','author'].includes(action))) void downloads.run().catch(()=>{});
        return response;
      });
    },
    sourceSession(who, grant, media = false) {
      const signal = service.signal(who, grant, media ? mediaOwner(who,grant,'grant') : undefined);
      return {
        signal,
        rangeStarts: textSearches.rangeStarts,
        guard: (db) => checked(db, who, grant),
        read: (fn) => service.read(who, grant, fn),
        write: (fn) =>
          library.write((db) => {
            checked(db, who, grant);
            const result = fn(db);
            checked(db, who, grant);
            return result;
          })
      };
    },
    // Admission hints never grant access or return cached results. Normal
    // reads still verify the lease, filter and revision on the main library.
    admission(who, grant, request, first, includeText=false) {
      return service.read(who, grant, db => ({
        lease: localGrant.controller.signal,
        prepared: preparedLookup(db, {who,grant}, request, interactiveChoiceCache, first, includeText?textSearches.projection:undefined)
      }));
    },
    signal(who, grant, owner) {
      service.read(who, grant, () => null, owner);
      return localGrant.controller.signal;
    },
    query(who, grant, { kind, payload, gridCovers }, expectedRevision) {
      const queueStamp=kind==='state' ? downloads?.queueReadStamp?.() : undefined;
      const result = service.read(who, grant, (db) => {
        if (expectedRevision !== undefined && library.searchRevision(catalogueRevision(db),textSource(payload.source)) !== expectedRevision)
          throw failure(409, 'CATALOGUE_CHANGED', '资料库已变化，请重新核对选择。');
        const run = reads.get(kind);
        if (!run) throw failure(404, 'UNKNOWN_QUERY', '服务不支持此查询。');
        return run(db, payload, { who, grant, queueStamp });
      }, kind==='work-detail' && !Object.hasOwn(queries,kind) ? mediaOwner(who,grant,'detail') : undefined);
      if (kind === 'list-works' && gridCovers === true && localGrant && downloads?.cardPreviews) {
        // Let the HTTP response go first: starting a child process can itself
        // take several milliseconds. Never borrow a later client's lease.
        const signal = localGrant.controller.signal;
        setImmediate(() => downloads.cardPreviews.warm(result.items, signal));
      }
      return result;
    },
    async interactiveQuery(who, grant, request, signal) {
      if(request.kind==='watch-state')return workspaceWatch.watch(service,who,grant,request.payload,signal);
      if(settings && library.observeReader && request.kind==='backup-removed' && !Object.hasOwn(queries,request.kind))
        return currentReader.sightings(service,who,grant,request.payload,signal);
      if(library.observeReader && !Object.hasOwn(queries,request.kind) &&
         (request.kind==='check-current' || (request.kind==='validate-check-selection' && request.payload?.view==='current')))
        return currentReader.run(service,who,grant,request,signal);
      const tokenPreview = downloads && request.payload?.admissionPreview === true &&
        ['download-selection','preview-download'].includes(request.kind);
      if (tokenPreview) {
        if (request.kind === 'download-selection' && request.payload.filter?.query) {
          await prepareTextSearch(fn => service.read(who, grant, fn), request.payload, textSearches, signal, library.searchRevision);
        }
        signal?.throwIfAborted();
        return previewAdmission(who,grant,request.kind,request.payload,signal);
      }
      const snapshot=['freeze-selection','refresh-selection'].includes(request.kind);
      if (downloads && needsDownloadStatusScan(snapshot?'resolve-selection':request.kind, request.payload)) {
        service.signal(who, grant);
        const source = request.payload?.source ?? 'total';
        let scan = statusScans.get(source);
        if (!scan) {
          scan = {waiters:new Set([signal])};
          statusScans.set(source, scan);
          const read = fn => {
            // A preview sharing this warm-up has its own signal and still needs it.
            if ([...scan.waiters].every(waiter => waiter?.aborted)) throw failure(409, 'QUERY_CANCELLED', '查询已取消。');
            return service.read(who, grant, fn);
          };
          scan.promise = warmCompletionCache(read, completionCache, source).finally(() => {
            if (statusScans.get(source) === scan) statusScans.delete(source);
          });
        } else scan.waiters.add(signal);
        await scan.promise;
      }
      signal?.throwIfAborted();
      if(request.kind==='catalogue-position' && reads.get(request.kind)===cataloguePosition &&
          request.payload && request.payload.filter===undefined)
        return catalogueReads(who,grant,read=>interactivePosition(read,request.payload,{who,grant},signal));
      if(request.kind==='catalogue-choices' && !Object.hasOwn(queries,request.kind) &&
          ['authors','tags','myTags'].includes(request.payload?.kind)){
        const {kind,source,filter,revision}=request.payload;
        const plain=kind==='authors'&&source==='total'&&filter===undefined&&revision==null;
        return catalogueReads(who,grant,async read=>{
          const input=request.payload.kind==='myTags'?{source:'library',...request.payload}:request.payload;
          const revision=input.filter?.query ? await prepareTextSearch(read,input,textSearches,signal,library.searchRevision,textScans) : undefined;
          return interactiveChoices(read,input,{who,grant},signal,interactiveChoiceCache,revision);
        },plain&&'authors');
      }
      if ((!snapshot && !['list-works','catalogue-choices','catalogue-position','resolve-selection','download-selection'].includes(request.kind)) ||
          !request.payload?.filter?.query) return service.query(who, grant, request);
      const input = request.payload;
      // Browse against the latest text after an edit. Selected scopes keep their
      // original revision. Each attempt yields before evaluating its first slice.
      let retries = request.kind === 'list-works' && input.revision == null ? 2 : 0;
      let pageHint = retries && reads.get(request.kind) === listWorks ? {} : null;
      const continueAfter=retries&&library.unchangedTextPrefix ? (before,after,cursor,member)=>{
        if(!retries||!library.unchangedTextPrefix(before,after,cursor,member))return false;
        retries--;
        return true;
      } : undefined;
      for (;;) {
        try {
          const prepare=read=>prepareTextSearch(read,input,textSearches,signal,library.searchRevision,
            request.kind==='list-works'?textScans:undefined,continueAfter,library.observeMemberScan,pageHint);
          const expectedRevision=request.kind==='list-works'
            ? await catalogueReads(who,grant,prepare,pageHint&&input.source==='total'&&'search')
            : await prepare(fn=>service.read(who,grant,fn));
          signal?.throwIfAborted();
          if (pageHint?.retained && !pageHint.retained()) {
            pageHint = null;
            continue;
          }
          return service.query(who, grant, request, expectedRevision);
        } catch (error) {
          signal?.throwIfAborted();
          if (error.code !== 'CATALOGUE_CHANGED' || !retries) throw error;
          // A stale hint has not started a scan. Prepare normally once
          // without reducing the existing retry budget for live edits.
          if (pageHint?.retained) {
            pageHint = null;
            continue;
          }
          pageHint = null;
          retries--;
        }
      }
    },
    async interactiveCommand(who,grant,command,signal){
      if(settings && command.kind==='save-backup-plan'){
        const intent=structuredClone(command),digest=commandDigest(intent);
        const read=fn=>service.read(who,grant,fn);
        const saved=read(db=>receiptRow(db,who.accountId,intent.operationId,digest));
        if(saved)return saved;
        const lease=service.signal(who,grant);
        const lifetime=signal?AbortSignal.any([signal,lease]):lease;
        const prepared=await settings.prepare(read,intent,grant,db=>checked(db,who,grant),lifetime);
        lifetime.throwIfAborted();
        return service.command(who,grant,intent,prepared);
      }
      if(['start-check','retry-repair'].includes(command.kind) && command.payload?.selection?.view==='current'){
        const intent=structuredClone(command);
        const digest=commandDigest(intent);
        const saved=service.read(who,grant,db=>receiptRow(db,who.accountId,intent.operationId,digest));
        if(saved)return saved;
        if(intent.kind==='retry-repair'){
          const report=service.read(who,grant,db=>maintenance.repairReport(db,intent.payload,{who,grant}));
          if(!report.all && report.ids.length<=512)return service.command(who,grant,intent);
          return currentReader.run(service,who,grant,{kind:'repair-targets',payload:report},
            undefined,repairPlan=>service.command(who,grant,intent,{repairPlan}));
        }
        const {kind,selection}=intent.payload;
        if(!downloads || !library.observeReader || !['files','source'].includes(kind) ||
          Object.keys(intent.payload).some(key=>key!=='kind' && key!=='selection'))
          throw failure(400,'INVALID_CHECK','检查范围或参数无效。');
        return currentReader.run(service,who,grant,{kind:'validate-check-selection',payload:selection},
          undefined,(currentTargets,commonVersions)=>service.command(who,grant,intent,{currentTargets,commonVersions}));
      }
      const direct=command.kind==='enqueue-download';
      const previewId=direct?command.payload?.previewId:command.kind==='catalogue-action'&&command.payload?.selection?.previewId;
      const selection=command.payload?.selection;
      if(selection?.filter?.query && (
        (command.kind==='catalogue-action'&&!Object.hasOwn(selection,'previewId')) ||
        command.kind==='preview-removal' ||
        (command.kind==='start-check'&&!selection.id&&!selection.view)
      )){
        const intent=structuredClone(command),input=intent.payload.selection;
        const cold=service.read(who,grant,db=>
          !receiptRow(db,who.accountId,intent.operationId,commandDigest(intent)) &&
          confirmedSelection(db,input,{who,grant},{checkSearch:true}).needsSearch);
        if(cold){
          await catalogueReads(who,grant,read=>prepareTextSearch(read,input,textSearches,signal,library.searchRevision));
          signal?.throwIfAborted();
        }
        // Recheck the receipt, lease, selection and count inside the writer.
        return service.command(who,grant,intent,{requireSearch:true});
      }
      if(!previewId)return service.command(who,grant,command);
      const prepared={changes:new Map()};
      for(let attempt=1;;attempt++){
        try{return service.command(who,grant,command,prepared);}
        catch(error){
          if(!(error instanceof AdmissionRefresh))throw error;
          if(attempt===5)throw stalePreview();
          for(let i=0;i<error.ids.length;i+=192){
            await new Promise(resolve=>setImmediate(resolve));
            const ids=error.ids.slice(i,i+192);
            service.read(who,grant,db=>{
              if(error.membership){
                const current=currentSelectionMembers(db,command.payload.selection,{who,grant},ids);
                for(const id of ids)if(current.has(id))error.membership.members.add(id);else error.membership.members.delete(id);
              }else{
                const classified=downloads.admissionRows(db,ids),found=new Set();
                for(const row of classified){prepared.changes.set(row.id,row);found.add(row.id);}
                const absent=ids.filter(id=>!found.has(id));
                if(absent.length)for(const row of db.prepare('SELECT work_id,revision FROM download_work_versions WHERE work_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(absent)))
                  prepared.changes.set(row.work_id,{version:row.revision});
              }
            });
          }
          if(error.membership)prepared.membership=error.membership;
        }
      }
    },
    command(who, grant, command, prepared) {
      let replay = false;
      const receipt = library.write((db) => {
        checked(db, who, grant);
        const {operationId,kind,payload}=command;
        const digest=commandDigest(command);
        const saved = receiptRow(db, who.accountId, operationId, digest);
        if (saved) {
          replay = true;
          return saved;
        }
        const run = mutations.get(kind);
        if (!run) throw failure(404, 'UNKNOWN_COMMAND', '服务不支持此操作。');
        if (
          (kind === 'archive-author' || kind === 'start-read' || (kind === 'control-read' && payload.action !== 'stop')) &&
          discovery.busy(localGrant.controller.signal)
        )
          throw failure(409, 'READ_CONFLICT', '已有来源读取正在进行。');
        const value = run(db, command, { who, grant, prepared });
        if (!value || typeof value.then === 'function') throw Error('Commands must commit synchronously.');
        checked(db, who, grant);
        return save(db, who.accountId, operationId, digest, { ...value, operationId, kind });
      });
      const previewId=command.kind==='catalogue-action'?command.payload.selection?.previewId:command.kind==='enqueue-download'?command.payload.previewId:null;
      if(previewId)discardPreview(previewId);
      if(settings && command.kind==='save-backup-plan')settings.consume(command.payload.previewId);
      if(!replay && ['control-backup','save-backup-plan'].includes(command.kind))onBackupControl?.(receipt);
      removal.wake(receipt);
      if(command.kind==='mark-source-unavailable')downloads?.stopUnavailable(receipt.workId);
      if(['start-check','retry-repair','control-check'].includes(command.kind))maintenance.wake(receipt,service.sourceSession(who,grant));
      if (['start-read', 'control-read'].includes(command.kind))
        jobs.wake(service.sourceSession(who, grant), readOwner(grant), receipt.jobId, replay);
      if(downloads && !(command.kind==='catalogue-action' && command.payload.action==='flat-download') && ['authorize-download-batch','enqueue-download','control-audio','control-download','catalogue-action','set-tags','archive-author','add-folders'].includes(command.kind))void downloads.run().catch(()=>{});
      return receipt;
    },
    receipt(who, grant, operationId) {
      return service.read(who, grant, (db) => receiptRow(db, who.accountId, operationId));
    },
    close() {
      closed = true;
      forget();
      return Promise.all([removal.close(),maintenance.close(),currentReader.close()]);
    }
  };
  return service;
}
