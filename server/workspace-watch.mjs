import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {sha256 as digest} from '../shared/content-hash.mjs';
import {isUuid} from './library.mjs';
import {failure} from './service-error.mjs';

const validCursor=value=>value && !Array.isArray(value) && isUuid(value.streamId) &&
  isUuid(value.bootId) && Number.isSafeInteger(value.generation) && value.generation>0 &&
  Number.isSafeInteger(value.sequence) && value.sequence>0;
const continues=(current,previous)=>current && previous &&
  current.streamId===previous.streamId && current.sequence===previous.sequence &&
  current.bootId===previous.bootId && current.generation===previous.generation;

// A hint to skip recomputing the snapshot, never an authorization check.
// Use the worker's persistent connection to notice both local changes and
// commits from other connections. Login state can also change in memory.
function marker(downloads,source) {
  const stamp=downloads?.queueReadStamp?.();
  if (!stamp) return null;
  const account=source?.account?.();
  return digest(JSON.stringify([stamp.external,stamp.local,account?.uid,account?.nickname,account?.authEpoch]));
}

// Keep only digests of the JSON fields sent over HTTPS. The original state
// reader remains authoritative for all fields, including future additions.
function compare(state,previous) {
  const hashes=new Map(), changed=[];
  for(const [key,value] of Object.entries(state)){
    const json=JSON.stringify(value);
    if(json===undefined)continue;
    const hash=digest(json);
    hashes.set(key,hash);
    if(previous?.get(key)!==hash)changed.push([key,value]);
  }
  const removed=previous?[...previous.keys()].filter(key=>!hashes.has(key)):[];
  return {hashes,fields:Object.fromEntries(changed),removed,changed:!!(changed.length||removed.length)};
}

export function createWorkspaceWatch({downloads,source,progressFor}) {
  let last,pending;
  async function watch(service,who,grant,payload,cancel) {
    const lease=service.signal(who,grant);
    const waitMs=payload?.waitMs===undefined ? 4000 : payload.waitMs;
    if (payload?.version!==1 || !Number.isSafeInteger(waitMs) || waitMs<0 || waitMs>4000 ||
        (payload.cursor!=null && !validCursor(payload.cursor)))
      throw failure(400,'INVALID_REQUEST','工作区等待参数无效。');
    if(cancel?.aborted)throw failure(409,'QUERY_CANCELLED','查询已取消。');
    const controller=new AbortController();
    const signal=AbortSignal.any([lease,controller.signal,...(cancel?[cancel]:[])]);
    const deadline=performance.now()+waitMs;
    // Exactly one live library window per grant. An interrupted caller may
    // already have reconnected before the previous socket finishes closing.
    pending?.abort();
    pending=controller;
    try {
      const wantsProgress=!!progressFor && payload.backupProgress===1;
      const wantsVersions=payload.catalogueVersions===1;
      const reset=!continues(payload.cursor,last?.cursor) || wantsProgress!==last.wantsProgress ||
        wantsVersions!==last.wantsVersions ||
        last.cursor.bootId!==grant.bootId ||
        last.cursor.generation!==grant.generation || last.cursor.sequence===Number.MAX_SAFE_INTEGER;
      for(;;){
        signal.throwIfAborted();
        const stamp=marker(downloads,source);
        if(reset || !stamp || stamp!==last.stamp || last.timed){
          const state=service.query(who,grant,{kind:'state',payload:{
            ...(wantsProgress&&{backupProgress:1}),...(wantsVersions&&{catalogueVersions:1})}});
          const diff=compare(state,reset?null:last.hashes);
          signal.throwIfAborted();
          const base=reset?0:last.cursor.sequence;
          const cursor={bootId:grant.bootId,generation:grant.generation,
            streamId:reset?randomUUID():last.cursor.streamId,sequence:base+Number(reset||diff.changed)};
          // Retain the pre-read stamp. A commit during the read must be
          // observed by the next check, even if its own reply was lost.
          last={cursor,hashes:diff.hashes,stamp,wantsProgress,wantsVersions,timed:!!(state.queue?.pauseReason||state.audioQueue?.pauseReason)};
          if(reset || diff.changed)
            return {version:1,base,cursor:{...cursor},reset,fields:diff.fields,removed:diff.removed};
        } else if(wantsProgress) {
          // Only the in-memory task may have advanced. The DB marker still
          // covers every ordinary workspace field. Recheck the lease on delivery.
          const backupProgress=progressFor(who);
          const hash=digest(JSON.stringify(backupProgress));
          if(last.hashes.get('backupProgress')!==hash){
            service.read(who,grant,()=>null);
            signal.throwIfAborted();
            const base=last.cursor.sequence;
            last.hashes.set('backupProgress',hash);
            last.cursor={...last.cursor,sequence:base+1};
            return {version:1,base,cursor:{...last.cursor},reset:false,fields:{backupProgress},removed:[]};
          }
        }
        const remaining=deadline-performance.now();
        if(remaining<=0){
          service.read(who,grant,()=>null);
          return {version:1,base:last.cursor.sequence,cursor:{...last.cursor},reset:false,fields:{},removed:[]};
        }
        // No SQLite transaction, writer or media connection lives across this await.
        await delay(Math.min(500,Math.ceil(remaining)),undefined,{signal});
      }
    } catch(error) {
      if(lease.aborted)throw failure(403,'SESSION_LOST','使用权已失效，请重新连接。');
      if(signal.aborted)throw failure(409,'QUERY_CANCELLED','查询已取消。');
      throw error;
    } finally {
      if(pending===controller)pending=undefined;
    }
  }
  return {watch,clear(){last=undefined;pending?.abort();pending=undefined;}};
}
