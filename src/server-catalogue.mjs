import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {sharePageCards} from './server-snapshot.mjs';

function pageScope(options,report) {
  return {...options,scope:report.scope,revision:report.revision,selectionOwner:report.selectionOwner};
}

// Never carry an old preview or confirmed count forward. The NAS may
// convert a large exclusion list into a smaller explicit selection.
function checkedChoice(previous,page,next) {
  if (!next || next.scope!==page.scope || next.revision!==page.revision ||
      !Number.isSafeInteger(next.count) || next.count<0 || next.count>page.total || next.count>previous.count ||
      typeof next.all!=='boolean' || !Array.isArray(next.ids) || next.ids.length>10000 ||
      next.ids.some(id=>typeof id!=='string'||!/^\d{1,40}$/.test(id))) throw Error();
  const ids=new Set(next.ids);
  if (ids.size!==next.ids.length || (next.all?page.total-ids.size:ids.size)!==next.count ||
      (!previous.all && next.all)) throw Error();
  if (!next.all) {
    for (const id of ids) if (previous.ids.has(id)===previous.all) throw Error();
  } else {
    for (const id of page.ids) if (previous.ids.has(id)&&!ids.has(id)) throw Error();
  }
  return {...previous,scope:page.scope,all:next.all,ids,count:next.count,ready:true};
}

export function useCatalogue(api,enabled,options,page,revision,onError,reload,workspace) {
  const capable=!!(api.freezeSelection&&api.refreshSelection&&api.forgetSelection);
  const selectionKey=JSON.stringify([enabled,workspace,options]);
  const viewKey=JSON.stringify([selectionKey,page]);
  const searching=!!options.filter?.query;
  const [refresh,setRefresh]=useState(0);
  const reading=useRef(null);
  const workspaceRevision=useRef(revision);
  useLayoutEffect(()=>{workspaceRevision.current=revision;},[revision]);
  const key=JSON.stringify([viewKey,reload,searching?refresh:revision]);
  const [result,setResult]=useState(null),[choice,setChoice]=useState(null);
  const selected=useRef(null), tail=useRef(Promise.resolve());

  function retire() {
    const entry=selected.current;
    selected.current=null;
    if(entry?.capture)void entry.capture.then(token=>token&&api.forgetSelection({token})).catch(()=>{});
  }
  function clear() {
    retire();
    setChoice(null);
  }
  function lost() {
    clear();
    onError('无法确认原选择，已清除勾选，请重新选择。');
  }
  useEffect(()=>{
    setChoice(null);
    return retire;
  },[api,selectionKey]);

  function choose(report,all,ids) {
    retire();
    const count=all?report.total-ids.size:ids.size;
    if(!count){setChoice(null);return;}
    const owner=capable&&report.selectionOwner;
    const entry={scope:report.scope,selectionKey,owner,all,ids,count,ready:!owner};
    selected.current=entry;
    if(owner) {
      // Serialize freezes so late requests cannot evict the newest NAS
      // snapshot. Skip superseded clicks before they reach the network.
      const request={...pageScope(options,report),all,ids:[...ids]};
      entry.capture=tail.current.then(async()=>{
        if(selected.current!==entry)return null;
        const saved=await api.freezeSelection(request);
        if(!saved?.token || saved.revision!==request.revision || saved.count!==count)throw Error();
        return saved.token;
      }).catch(()=>null);
      tail.current=entry.capture.then(token=>{
        if(selected.current!==entry)return;
        if(!token)lost();
        else setChoice({...entry,ready:true});
      });
    }
    setChoice(entry);
  }

  async function reconcile(report,current) {
    const entry=selected.current;
    if(!entry || entry.selectionKey!==selectionKey)return;
    if(entry.owner && entry.owner!==report.selectionOwner){lost();return;}
    if(entry.scope===report.scope)return;
    if(!entry.capture){clear();return;}
    const applies=()=>current()&&entry===selected.current;
    try{
      const token=await entry.capture;
      if(!token||!applies())return;
      const next=await api.refreshSelection({...pageScope(options,report),token});
      if(!applies())return;
      if(next?.retryPage)return 'retry';
      const updated=checkedChoice(entry,report,next);
      if(!updated.count)clear();
      else {
        selected.current=updated;
        setChoice(updated);
      }
      const removed=entry.count-updated.count;
      if(removed)onError('已有 '+removed+' 件作品不再符合原选择，已取消这些勾选。');
    }catch{
      if(applies())lost();
    }
  }

  useEffect(()=>{
    if(!enabled)return;
    let current=true;
    const requestId=crypto.randomUUID();
    reading.current=requestId;
    async function load(){
      for(let attempt=0;current;attempt++){
        const report=await api.listWorks({...options,page,...(capable&&{selectionTracking:true})},requestId);
        if(!current)return;
        const observed=workspaceRevision.current;
        const decision=await reconcile(report,()=>current);
        if(!current)return;
        if(decision==='retry'){
          if(attempt===0)continue;
          lost();
        }
        reading.current=null;
        setResult(previous=>({key,viewKey,revision:observed,report:previous?.viewKey===viewKey
          ? sharePageCards(previous.report,report) : report}));
        return;
      }
    }
    load().catch(error=>{
      if(!current)return;
      reading.current=null;
      setResult({key,viewKey,revision,report:null,error:error.message});
      onError(error.message);
    });
    return ()=>{
      current=false;
      if(reading.current===requestId){
        reading.current=null;
        api.cancelCatalogueSearch?.(requestId)?.catch(()=>{});
      }
    };
  },[api,enabled,key]);

  // A search can cover updates received while it was running. Recheck
  // once if its reply arrived ahead of the workspace and the workspace
  // catches up: the owner or a cover failure may have changed in between.
  const pageRevision=result?.report?.revision??result?.revision;
  const stale=searching && result?.viewKey===viewKey &&
    (pageRevision<revision || (pageRevision===revision && result.revision<revision));
  useEffect(()=>{
    if(enabled && stale && !reading.current)setRefresh(value=>value+1);
  },[enabled,stale,revision,result]);

  const report=!stale&&result?.key===key?result.report:null;
  const pending=enabled&&(stale||result?.key!==key);
  const previousPage=result?.viewKey===viewKey?result.report:null;
  const same=choice?.selectionKey===selectionKey;
  const active=same && !!report && choice.scope===report.scope;
  const showing=active || (same && pending && choice.capture && previousPage?.scope===choice.scope);
  return {
    report,previousPage,pending,
    error:enabled&&!stale&&result?.key===key?result.error:null,
    has:id=>!!showing && choice.ids.has(id)!==choice.all,
    count:showing?choice.count:0,
    mark(members,checked){
      if(!report)return;
      const previous=selected.current;
      const valid=previous?.selectionKey===selectionKey && previous.scope===report.scope;
      const all=valid&&previous.all;
      const ids=new Set(valid?previous.ids:[]);
      for(const id of members){
        if(checked!==all)ids.add(id);
        else ids.delete(id);
      }
      choose(report,all,ids);
    },
    selectAll(){if(report)choose(report,true,new Set());},
    clear,
    selection:active && choice.ready
      ? {...options,scope:choice.scope,revision:report.revision,all:choice.all,ids:[...choice.ids]}
      : null
  };
}
