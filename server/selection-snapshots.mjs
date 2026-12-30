import {randomUUID} from 'node:crypto';
import {confirmedSelection,selectionContext} from './catalogue.mjs';
import {failure} from './service-error.mjs';

const stale=()=>failure(409,'STALE_SELECTION','原选择已过期，请重新选择。');
// The existing write path accepts at most 10,000 explicit or excluded IDs.
// Never approximate a larger intersection with a broader "all" selection.
const maxIds=10000, maxTracked=100000;
const valid=input=>input && typeof input==='object' && !Array.isArray(input);
function fits(ids,ctx,owner) {
  if (ids.length>maxIds || ids.some(id=>!/^\d{1,40}$/.test(id))) return false;
  const payload={...ctx.options,scope:ctx.scope,revision:ctx.revision,all:false,ids};
  return Buffer.byteLength(JSON.stringify({kind:'resolve-selection',payload,grant:owner.grant}))<=256*1024;
}

export function createSelectionSnapshots(library) {
  const slots=new Map();
  function discard(token) {
    const entry=slots.get(token);
    if (!entry) return;
    slots.delete(token);
    entry.identity.release();
  }
  function validate(db,input,owner) {
    if (!valid(input)) throw stale();
    const ctx=selectionContext(db,input,owner);
    if (input.selectionOwner!==ctx.selectionOwner || input.scope!==ctx.scope ||
        input.revision!==ctx.revision) throw stale();
    return ctx;
  }
  function freeze(db,input,owner) {
    const {selectionOwner,revision}=validate(db,input,owner);
    const query=confirmedSelection(db,input,owner,{paged:true,preview:true});
    if (!query.count || query.count>maxTracked) throw stale();
    const selected=new Set();
    for (const {id} of db.prepare(query.sql).iterate(...query.params)) selected.add(id);
    if (selected.size!==query.count) throw stale();
    const token=randomUUID();
    // Keep the previous snapshot during rapid changes in one workspace.
    while (slots.size>=2) discard(slots.keys().next().value);
    slots.set(token,{selectionOwner,selected,all:input.all,identity:library.observeWorkIdentities(revision)});
    return {token,count:selected.size,revision};
  }
  function refresh(db,input,owner) {
    const token=input?.token,entry=slots.get(token);
    if (!entry) throw stale();
    const ctx=validate(db,input,owner);
    const {selectionOwner,revision,scope,from,args}=ctx;
    entry.identity.checkRevision(revision);
    if (entry.selectionOwner!==selectionOwner || !entry.identity.reliable()) {
      discard(token);
      throw stale();
    }
    // An explicit selection needs only those rows. A cross-page selection
    // must also exclude every newly matching or recreated work.
    const sql='SELECT w.id'+from+(entry.all?'':' AND w.id IN (SELECT value FROM json_each(?))');
    const params=entry.all?args:[...args,JSON.stringify([...entry.selected])];
    const kept=new Set(),excluded=[];
    for (const {id} of db.prepare(sql).iterate(...params)) {
      if (entry.selected.has(id) && entry.identity.same(id)) kept.add(id);
      else if (entry.all && excluded.length<=maxIds) excluded.push(id);
      if (excluded.length>maxIds && kept.size>maxIds) {
        discard(token);
        throw stale();
      }
    }
    const removed=entry.selected.size-kept.size;
    const all=entry.all && kept.size>0 && fits(excluded,ctx,owner);
    const ids=all?excluded:[...kept];
    if (!all && !fits(ids,ctx,owner)) {
      discard(token);
      throw stale();
    }
    entry.selected=kept;
    entry.all=all;
    if (!kept.size) discard(token);
    // This is a display result. No receipt, confirmation, or preview token
    // is issued. The caller still has to confirm against the new revision.
    return {scope,revision,all,ids,count:kept.size,removed};
  }
  return {
    queries:{
      'freeze-selection':freeze,
      'refresh-selection':refresh,
      'forget-selection':(_db,input)=>{discard(input?.token);return {released:true};}
    },
    clear(){for(const token of slots.keys())discard(token);}
  };
}
