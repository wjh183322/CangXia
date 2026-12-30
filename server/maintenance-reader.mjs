import {Worker} from 'node:worker_threads';
import {largeSightingQuery,removedSightings} from './backup-history.mjs';
import {catalogueRevision} from './catalogue.mjs';
import {slicedRepairSnapshot} from './maintenance-report.mjs';
import {slicedCurrentSnapshot,validateCurrentInput} from './maintenance-current.mjs';
import {failure} from './service-error.mjs';

const busy=()=>failure(409,'CHECK_BUSY','当前问题正在读取，请稍后重试。');
const changed=()=>failure(409,'CHECK_CHANGED','当前问题已变化，请刷新并重新选择。');
const lost=()=>failure(403,'SESSION_LOST','使用权已失效，请重新连接。');

const historyBusy=()=>failure(409,'BACKUP_HISTORY_BUSY','备份记录正在读取，请稍后重试。');
const historyChanged=()=>failure(404,'BACKUP_HISTORY_UNKNOWN','没有找到当前资料库和账号的这条备份记录。');
class WorkerUnavailable extends Error {}

async function scan(workerData,signal,WorkerClass,onReady){
  signal.throwIfAborted();
  let worker;
  try{
    worker=new WorkerClass(new URL('./maintenance-scan.mjs',import.meta.url),{workerData,env:{},execArgv:[]});
  }catch{
    throw new WorkerUnavailable();
  }
  const cancel=()=>{void worker.terminate();};
  signal.addEventListener('abort',cancel,{once:true});
  try{
    const reply=await new Promise((resolve,reject)=>{
      let message;
      const receive=value=>{message=value;};
      worker.once('message',value=>{
        if(!workerData.repair || !value?.ready)return receive(value);
        try{
          onReady();
          worker.once('message',receive);
          worker.postMessage('start');
        }catch(error){reject(error);}
      });
      worker.once('error',()=>reject(new WorkerUnavailable()));
      worker.once('exit',code=>code===0 && message ? resolve(message) : reject(new WorkerUnavailable()));
    });
    signal.throwIfAborted();
    if(reply?.code==='BACKUP_HISTORY_UNKNOWN')throw historyChanged();
    if(reply?.code==='CHECK_BUSY')throw busy();
    if(reply?.code==='CHECK_CHANGED')throw changed();
    if(reply?.code==='INVALID_CHECK')throw failure(400,'INVALID_CHECK','检查范围或参数无效。');
    if(!reply?.snapshot)throw Error('Maintenance query failed.');
    return reply.snapshot;
  }finally{
    signal.removeEventListener('abort',cancel);
    await worker.terminate();
  }
}

export function createCurrentReader(library,finish,WorkerClass=Worker){
  let active,history;
  // Share the bounded read worker. A long history scan must not hold a main
  // thread transaction, or displace an existing maintenance operation.
  async function readHistory(service,who,grant,target,signal,timeout){
    const lease=service.signal(who,grant);
    const stop=AbortSignal.any(signal?[signal,lease,timeout]:[lease,timeout]);
    const observer=library.observeReader();
    try{
      let snapshot;
      try{
        snapshot=await scan({location:observer.location,input:target.input,sightings:true},stop,WorkerClass);
        if(snapshot.uid!==target.uid)throw historyChanged();
      }catch(error){
        if(!(error instanceof WorkerUnavailable))throw error;
      }
      stop.throwIfAborted();
      return service.read(who,grant,db=>{
        if(db.prepare('SELECT uid FROM source_account WHERE singleton=1').get()?.uid!==target.uid)throw historyChanged();
        return removedSightings(db,library.libraryId,target.input,snapshot);
      });
    }catch(error){
      if(lease.aborted)throw lost();
      signal?.throwIfAborted();
      if(timeout.aborted || error.code==='CHECK_BUSY')throw historyBusy();
      throw error;
    }finally{observer.close();}
  }

  async function execute(service,who,grant,request,signal,admit,deadline){
    const lease=service.signal(who,grant);
    signal?.throwIfAborted();
    const selection=request.kind==='validate-check-selection';
    const repair=request.kind==='repair-targets' && typeof admit==='function';
    const collect=repair || (selection && typeof admit==='function');
    if(!repair)validateCurrentInput(request.payload,selection);
    const input=structuredClone(request.payload);
    const revision=service.read(who,grant,catalogueRevision);
    if(input.revision!==undefined && input.revision!==revision)throw changed();
    const remaining=Math.ceil(deadline-performance.now());
    if(remaining<=0)throw busy();
    const timeout=AbortSignal.timeout(remaining);
    const stop=AbortSignal.any(signal?[signal,lease,timeout]:[lease,timeout]);
    let fallback=false;
    function guard(){
      stop.throwIfAborted();
      if(performance.now()>=deadline)throw busy();
    }
    async function readSnapshot(onReady){
      guard();
      if(!fallback){
        try{return await scan({location:observer.location,input,selection,collect,repair},stop,WorkerClass,onReady);}
        catch(error){
          guard();
          if(!(error instanceof WorkerUnavailable))throw error;
          fallback=true;
        }
      }
      const token=Symbol();
      try{
        const read=fn=>{
          guard();
          return service.read(who,grant,db=>{
            if(catalogueRevision(db)!==revision)throw changed();
            return fn(db);
          },token);
        };
        return repair ? await slicedRepairSnapshot(read,input) : await slicedCurrentSnapshot(read,input,selection,collect);
      }finally{library.releaseReader?.(token);}
    }
    // Opening the observer may itself exhaust the request budget. Keep
    // every subsequent deadline check inside the close-on-exit region.
    const observer=library.observeReader({renewals:collect});
    try{
      guard();
      let previous;
      // Other connections can commit while the worker reads.
      // Allow a single fresh comparison, but never deliver a changed page.
      for(let attempt=0;attempt<2;attempt++){
        let before=observer.version();
        const snapshot=await readSnapshot(()=>{
          // The repair worker has not opened the volume yet. Start observing
          // before it reads, so a lease renewal during module loading does
          // not cost a second scan. Later writes still require comparison.
          guard();
          before=observer.version();
        });
        guard();
        const result=service.read(who,grant,db=>{
          if(catalogueRevision(db)!==revision || snapshot.revision!==revision ||
              (previous && previous!==snapshot.version))throw changed();
          if(observer.version()!==before)return null;
          if(repair){
            if(snapshot.count!==input.confirmedCount || !Array.isArray(snapshot.batches))throw changed();
            return snapshot;
          }
          return finish(snapshot,input,{who,grant});
        });
        if(result){
          if(!collect)return result;
          // Keep this observer open until the command owns the SQLite write
          // reservation. A commit between preflight and BEGIN IMMEDIATE
          // invalidates the scan, even for an unversioned cover change.
          return admit(db=>{
            guard();
            if(catalogueRevision(db)!==revision || observer.version()!==before)throw changed();
            if(repair)return snapshot;
            if(snapshot.targets?.length!==result.count)throw changed();
            finish(snapshot,input,{who,grant});
            return snapshot.targets;
          }, repair ? undefined : snapshot.commonVersions);
        }
        previous=snapshot.version;
      }
      throw changed();
    }catch(error){
      if(lease.aborted)throw lost();
      signal?.throwIfAborted();
      if(timeout.aborted || (error.code==='ERR_SQLITE_ERROR' && [5,261].includes(error.errcode)))throw busy();
      throw error;
    }finally{
      observer.close();
    }
  }

  return {
    async sightings(service,who,grant,payload,signal){
      signal?.throwIfAborted();
      const target=service.read(who,grant,db=>largeSightingQuery(db,library.libraryId,payload)
        ?? {result:removedSightings(db,library.libraryId,payload)});
      if(target.result)return target.result;
      // Waiting for a preceding scan consumes the same six-second budget.
      const timeout=AbortSignal.timeout(6000);
      if(active)await active.catch(()=>{});
      signal?.throwIfAborted();
      if(active||timeout.aborted)throw historyBusy();
      const task=readHistory(service,who,grant,target,signal,timeout);
      history=active=task;
      try{return await task;}
      finally{if(active===task)active=null;history=null;}
    },
    async run(service,who,grant,request,signal,admit){
      const deadline=performance.now()+6000;
      if(history){
        service.signal(who,grant);
        await history.catch(()=>{});
      }
      if(active){
        service.signal(who,grant);
        throw busy();
      }
      const task=execute(service,who,grant,request,signal,admit,deadline);
      active=task;
      try{return await task;}
      finally{if(active===task)active=null;}
    },
    async close(){
      if(active)await Promise.allSettled([active]);
    }
  };
}
