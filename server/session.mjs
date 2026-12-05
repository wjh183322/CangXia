import {createRemovalService} from './removal.mjs';
import {needsDownloadStatusScan} from '../shared/download-status-query.mjs';
import {useCompletionCache, warmCompletionCache} from './download-resources.mjs';
import {createMaintenance} from './maintenance.mjs';
import {prepareTextSearch,useSearchCache,libraryOverview,visibleRecord,catalogueRevision,listWorks,catalogueChoices,cataloguePosition,catalogueDetail,currentSelectionMembers,confirmedSelection,confirmedPage} from './catalogue.mjs';
import {AdmissionRefresh,admissionThreshold,controlBatches} from './download-batches.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { contentHash } from '../shared/backup-protocol.mjs';
import { nasVersion } from './build-info.mjs';
import { serverIdentity } from '../shared/server-identity.mjs';
import { createReadJobs, readState } from './read-jobs.mjs';
import { historyRuns, historyItems, jobSummary } from './read-history.mjs';
import { archiveAuthor, boundIdentity, connectedIdentity, createSourceOperations } from './read-sources.mjs';
import { createReadStore } from './read-store.mjs';
import { failure } from './service-error.mjs';
import { isUuid } from './library.mjs';

export const ttlMs = 20_000;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const stale = () => failure(403, 'SESSION_LOST', '使用权已失效，请重新连接。');
export { failure } from './service-error.mjs';
const invalid = () => failure(400, 'INVALID_REQUEST', '请求参数无效。');
const conflict = () => failure(409, 'OPERATION_CONFLICT', '操作标识已用于不同的请求。');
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
function initialState(db, overview) {
  const count = db.prepare(`SELECT count(*) AS n FROM source_members m JOIN works w ON w.id=m.work_id WHERE source_id='total' AND ${visibleRecord}`).get().n;
  return {
    version: serverIdentity.version, // Used as the desktop label by protocol-1 clients.
    nasVersion,
    works: [],
    libraryRevision: catalogueRevision(db),
    contentRevision: catalogueRevision(db),
    libraryOverview: overview,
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
  downloads,
  removalFiles,
  commands = {},
  catalogueActions = {},
  queries = {}
}) {
  const bootId = randomUUID(),
    libraryId = library.libraryId;
  const removal=createRemovalService({library,files:removalFiles??(downloads?.store&&downloads)});
  const maintenance=createMaintenance({library,downloads});
  const discovery = createSourceOperations();
  const jobs = createReadJobs({ source, readDelay, archive: downloads?.archive });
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
        const epoch=library.searchRevision(revision);
        const saved=prepared?.membership;
        if(saved?.epoch===epoch){
          // Text, author and source membership stayed unchanged. Media/queue/proof
          // changes only invalidate their own work version.
          const dirty=ids.filter(id=>!saved.versions.has(id)||saved.versions.get(id)!==versions.get(id));
          const matched=new Set(saved.members);
          if(dirty.length){
            const current=currentSelectionMembers(db,selection,owner,dirty);
            for(const id of dirty)if(current.has(id))matched.add(id);else matched.delete(id);
          }
          return matched;
        }
        if(!saved&&prepared&&ids.length>192)
          throw new AdmissionRefresh(ids,{epoch,versions:new Map(ids.map(id=>[id,versions.get(id)]))});
        // When a text/author/membership edit overlaps the sliced check, resolve
        // the candidate IDs once under this write lock instead of restarting.
        return currentSelectionMembers(db,selection,owner,ids);
      };
    }
    entry.identities.checkRevision(revision);
    return downloads.admitPreview(db,entry.rows,scope,{uid:entry.uid,resolveMembers,prepared,
      sameWork:entry.identities.same,operationId:command.operationId,account:owner.who.accountId});
  }
  const exportsByGrant = new Map();
  const completionCache = new Map();
  const textSearches = new Map();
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
  let overviewCache;
  const authorChoices = {};
  const customActions=catalogueActions;
  const batchScopes=new Map([['download','unsaved'],['download-missing','missing'],['repair','repair'],['repair-cover','repair-cover'],['audio','audio']]);
  if(downloads) catalogueActions={download:(db,ids)=>downloads.enqueue(db,ids,'unsaved'),
    'flat-download':confirmExport, 'download-missing':(db,ids)=>downloads.enqueue(db,ids,'missing'),repair:(db,ids)=>downloads.enqueue(db,ids,'repair'),'repair-cover':(db,ids)=>downloads.enqueue(db,ids,'repair-cover'),audio:(db,ids)=>downloads.enqueue(db,ids,'audio'),...catalogueActions};
  const mutations = new Map(
    Object.entries({
      'start-read': jobs.start,
      'control-read': jobs.control,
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
        'control-download':(db,{payload})=>downloads.control(db,payload)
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
      'list-works': listWorks,
      'catalogue-position': cataloguePosition,
      'catalogue-choices': (db, input, owner) => catalogueChoices(db, input, owner, authorChoices),
      'resolve-selection': confirmedSelection,
      'read-job': (db, { jobId }) => {
        const job = jobSummary(db, jobId);
        return { ...job, organizing: job.status === 'finalizing' && jobs.working(jobId), libraryRevision: catalogueRevision(db), sourceAccount: sourceAccount(db) };
      },
      'history-runs': historyRuns,
      'history-items': historyItems,
      state: (db) => {
        const revision = catalogueRevision(db);
        if (overviewCache?.revision !== revision) overviewCache = {revision, value: libraryOverview(db)};
        const state = initialState(db, overviewCache.value);
        if(downloads){Object.assign(state, downloads.states(db));state.storage.sharedAudio=true;}
        state.account = sourceAccount(db);
        state.collector.connected = !!state.account;
        return readState(db, state);
      },
      ...removal.queries,
      ...maintenance.queries,
      ...queries
    })
  );
  let localGrant,
    timer,
    closed = false;
  library.write(db=>db.exec("UPDATE removal_batches SET state='paused' WHERE state='running'; UPDATE removal_batches SET state=json_extract(body,'$.manual.prior'),body=json_set(json_remove(body,'$.manual'),'$.reason','上次原位核对中断，请打开文件清单重新核对该项。') WHERE state='checking'"));
  library.write((db) =>
    db
      .prepare(
        `INSERT INTO interactive_lease VALUES(1,?,0,NULL)
    ON CONFLICT(singleton) DO UPDATE SET boot_id=excluded.boot_id,holder=NULL`
      )
      .run(bootId)
  );
  function current(db) {
    if (closed) throw stale();
    const row = db.prepare('SELECT * FROM interactive_lease WHERE singleton=1').get();
    if (row.boot_id !== bootId) throw stale();
    const holder = JSON.parse(row.holder);
    return { generation: row.generation, holder: holder && now() < holder.until ? holder : null };
  }
  function checked(db, who, grant) {
    const { holder, generation } = current(db);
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
    useSearchCache(db, textSearches, library.searchRevision);
    useCompletionCache(db, completionCache);
    return holder;
  }
  function forget() {
    clearTimeout(timer);
    for(const id of previews.keys())discardPreview(id);
    exportsByGrant.clear();
    textSearches.clear();
    statusScans.clear();
    completionCache.clear();
    localGrant?.controller.abort();
    localGrant = null;
  }
  function watch(grant, until) {
    if (localGrant?.generation !== grant.generation) {
      forget();
      localGrant = { ...grant, controller: new AbortController() };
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
        occupied: library.read((db) => !!current(db).holder)
      };
    },
    acquire(who, { libraryId: expected, deviceId, instanceId, operationId }) {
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
      watch(result.grant, result.until);
      return result.grant;
    },
    renew(who, grant) {
      const until = library.write((db) => {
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
    read(who, grant, fn) {
      return library.read((db) => {
        checked(db, who, grant);
        const value = fn(db);
        checked(db, who, grant);
        return value;
      });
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
    sourceSession(who, grant) {
      const signal = service.signal(who, grant);
      return {
        signal,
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
    signal(who, grant) {
      service.read(who, grant, () => null);
      return localGrant.controller.signal;
    },
    query(who, grant, { kind, payload }, expectedRevision) {
      return service.read(who, grant, (db) => {
        if (expectedRevision !== undefined && library.searchRevision(catalogueRevision(db)) !== expectedRevision)
          throw failure(409, 'CATALOGUE_CHANGED', '资料库已变化，请重新核对选择。');
        const run = reads.get(kind);
        if (!run) throw failure(404, 'UNKNOWN_QUERY', '服务不支持此查询。');
        return run(db, payload, { who, grant });
      });
    },
    async interactiveQuery(who, grant, request, signal) {
      const tokenPreview = downloads && request.payload?.admissionPreview === true &&
        ['download-selection','preview-download'].includes(request.kind);
      if (tokenPreview) {
        if (request.kind === 'download-selection' && request.payload.filter?.query) {
          await prepareTextSearch(fn => service.read(who, grant, fn), request.payload, textSearches, signal, library.searchRevision);
        }
        signal?.throwIfAborted();
        return previewAdmission(who,grant,request.kind,request.payload,signal);
      }
      if (downloads && needsDownloadStatusScan(request.kind, request.payload)) {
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
      if (!['list-works','catalogue-choices','catalogue-position','resolve-selection','download-selection'].includes(request.kind) ||
          !request.payload?.filter?.query) return service.query(who, grant, request);
      const input = request.kind === 'catalogue-choices' && request.payload.kind === 'myTags'
        ? {source:'library', ...request.payload} : request.payload;
      // Browse against the latest text after an edit. Selected scopes keep their
      // original revision. Each attempt yields before evaluating its first slice.
      const maxAttempts = request.kind === 'list-works' && input.revision == null ? 3 : 1;
      for (let attempt = 1; ; attempt++) {
        try {
          const expectedRevision = await prepareTextSearch(fn => service.read(who, grant, fn), input, textSearches, signal, library.searchRevision);
          signal?.throwIfAborted();
          return service.query(who, grant, request, expectedRevision);
        } catch (error) {
          signal?.throwIfAborted();
          if (error.code !== 'CATALOGUE_CHANGED' || attempt >= maxAttempts) throw error;
        }
      }
    },
    async interactiveCommand(who,grant,command){
      const direct=command.kind==='enqueue-download';
      const previewId=direct?command.payload?.previewId:command.kind==='catalogue-action'&&command.payload?.selection?.previewId;
      if(!previewId)return service.command(who,grant,command);
      const prepared={changes:new Map()};
      for(let attempt=0;attempt<5;attempt++){
        try{return service.command(who,grant,command,prepared);}
        catch(error){
          if(!(error instanceof AdmissionRefresh))throw error;
          const members=new Set();
          for(let i=0;i<error.ids.length;i+=192){
            await new Promise(resolve=>setImmediate(resolve));
            const ids=error.ids.slice(i,i+192);
            service.read(who,grant,db=>{
              if(error.membership){
                for(const id of currentSelectionMembers(db,command.payload.selection,{who,grant},ids))members.add(id);
              }else{
                const classified=downloads.admissionRows(db,ids),found=new Set();
                for(const row of classified){prepared.changes.set(row.id,row);found.add(row.id);}
                const absent=ids.filter(id=>!found.has(id));
                if(absent.length)for(const row of db.prepare('SELECT work_id,revision FROM download_work_versions WHERE work_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(absent)))
                  prepared.changes.set(row.work_id,{version:row.revision});
              }
            });
          }
          if(error.membership)prepared.membership={...error.membership,members};
        }
      }
      throw stalePreview();
    },
    command(who, grant, command, prepared) {
      const receipt = library.write((db) => {
        checked(db, who, grant);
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
        const digest = contentHash({ kind: 'command', action: kind, payload, entityVersion });
        const saved = receiptRow(db, who.accountId, operationId, digest);
        if (saved) return saved;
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
      removal.wake(receipt);
      if(command.kind==='mark-source-unavailable')downloads?.stopUnavailable(receipt.workId);
      if(['start-check','retry-repair','control-check'].includes(command.kind))maintenance.wake(receipt,service.sourceSession(who,grant));
      if (['start-read', 'control-read'].includes(command.kind))
        jobs.wake(service.sourceSession(who, grant), grant, receipt.jobId);
      if(downloads && !(command.kind==='catalogue-action' && command.payload.action==='flat-download') && ['authorize-download-batch','enqueue-download','control-audio','control-download','catalogue-action','set-tags','archive-author','add-folders'].includes(command.kind))void downloads.run().catch(()=>{});
      return receipt;
    },
    receipt(who, grant, operationId) {
      return service.read(who, grant, (db) => receiptRow(db, who.accountId, operationId));
    },
    close() {
      closed = true;
      forget();
      return Promise.all([removal.close(),maintenance.close()]);
    }
  };
  return service;
}
