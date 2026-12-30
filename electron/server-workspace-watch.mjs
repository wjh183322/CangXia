import {publicBackupProgress} from '../shared/backup-progress.mjs';
const streamId=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);

// Apply only complete, contiguous envelopes for this live grant. Never merge
// a delta into a renderer object (it also contains local media/queue state).
export function nextWorkspaceSnapshot(previous,reply,grant) {
  const cursor=reply?.cursor;
  if (reply?.version!==1 || !object(cursor) || cursor.bootId!==grant.bootId ||
      cursor.generation!==grant.generation || typeof cursor.streamId!=='string' ||
      !streamId.test(cursor.streamId) || !Number.isSafeInteger(cursor.sequence) || cursor.sequence<1 ||
      !object(reply.fields) || !Array.isArray(reply.removed)) return null;
  const keys=Object.keys(reply.fields),all=[...keys,...reply.removed];
  if (all.some(k=>typeof k!=='string' || !k || ['__proto__','prototype','constructor'].includes(k)) ||
      new Set(all).size!==all.length) return null;
  if (reply.reset===true) {
    if (reply.base!==0 || cursor.sequence!==1 || reply.removed.length ||
        previous?.cursor.streamId===cursor.streamId) return null;
  } else {
    if (reply.reset!==false || !previous || previous.cursor.streamId!==cursor.streamId ||
        previous.cursor.bootId!==cursor.bootId || previous.cursor.generation!==cursor.generation ||
        previous.cursor.sequence!==reply.base || cursor.sequence!==reply.base+Number(all.length>0)) return null;
    if (!all.length) return previous;
  }
  const state={...(reply.reset?{}:previous.state),...reply.fields};
  for(const key of reply.removed){
    if(!Object.hasOwn(state,key))return null;
    delete state[key];
  }
  if (!Number.isSafeInteger(state.libraryRevision) || state.libraryRevision<0 ||
      (previous && state.libraryRevision<previous.state.libraryRevision) ||
      state.storage?.mode!=='server' || !Array.isArray(state.collections) ||
      !Array.isArray(state.works) || !Array.isArray(state.queue?.jobs) || !object(state.collector))return null;
  return {cursor,state};
}

export function workspaceProgress(state,enabled){
  if(!state || !Object.hasOwn(state,'backupProgress'))return state;
  const {backupProgress,...fields}=state;
  if(enabled)fields.backupProgress=publicBackupProgress(backupProgress);
  return fields;
}

export class WorkspaceWatch {
  active=true;
  failures=0;
  snapshot=null;

  clear() {
    this.snapshot=null;
  }

  async read(client,signal,options={}) {
    const epoch=client.epoch;
    const check=()=>{client.assert(epoch);signal.throwIfAborted();};
    const fallback=()=>client.call('query',{kind:'state',payload:options},signal);
    const payload={version:1,waitMs:4000,...options};
    if(this.snapshot)payload.cursor=this.snapshot.cursor;
    let reply;
    try {
      reply=await client.call('query',{kind:'watch-state',payload},signal);
    } catch(error) {
      check();
      this.clear();
      if (error.leaseRechecked===true) {
        // ServerClient.call already renewed and checked the same lease.
        if (++this.failures<2)return null;
      } else if (error.status===404 && error.code==='UNKNOWN_QUERY') {
        await client.renew();
        check();
      } else throw error;
      this.active=false;
      return fallback();
    }
    check();
    if ((reply?.cursor?.bootId!=null && reply.cursor.bootId!==client.grant.bootId) ||
        (reply?.cursor?.generation!=null && reply.cursor.generation!==client.grant.generation)) {
      client.lock('NAS 使用权已变化，请重新连接。');
      throw Error('资料库已锁定，请重新连接。');
    }
    const next=nextWorkspaceSnapshot(this.snapshot,reply,client.grant);
    if (!next) {
      this.clear();
      await client.renew();
      check();
      this.active=false;
      return fallback();
    }
    this.failures=0;
    const state=workspaceProgress(next.state,options.backupProgress===1);
    this.snapshot={...next,state};
    return state;
  }
}
