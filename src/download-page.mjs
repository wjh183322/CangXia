import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {shareWorkspaceState} from './server-snapshot.mjs';

const pageSize = 50;

// A changing revision can arrive faster than a page. Keep one request per
// opening and coalesce any number of revisions into one catch-up read.
// Switching API, opening or page retires it before the next paint.
export function useQueuePage(getPage,request,revision,accept,reject) {
  const pending=useRef(null);
  useLayoutEffect(()=>()=>{pending.current=null;},[getPage,request]);
  useEffect(()=>{
    if(!request||!getPage)return;
    if(pending.current){
      pending.current.again=true;
      return;
    }
    const task=pending.current={again:false};
    async function load(){
      do{
        task.again=false;
        try{
          const response=await getPage(request);
          if(pending.current!==task)return;
          accept(response,task.again);
        }catch(error){
          if(pending.current!==task)return;
          if(!task.again)reject(error);
        }
      }while(task.again);
      pending.current=null;
    }
    void load();
  },[getPage,request,revision]);
  // A page action can race an old clamp before React commits the new view.
  return ()=>{pending.current=null;};
}

export function useDownloadPage(queue, getPage, initialState) {
  const [tab, updateTab] = useState(initialState?.tab || 'active');
  const [page, updatePage] = useState(initialState?.page || 1);
  const [selected, setSelected] = useState(initialState?.selection?.ids || []);
  const [result, setResult] = useState(null);
  const [refresh, setRefresh] = useState(0);

  // The local edition supplies jobs directly. The server sends group counts
  // and only materializes the page selected by this window.
  const groups = {running:[], waiting:[], complete:[], failed:[], unavailable:[]};
  if (queue.summary) groups.running = queue.jobs.filter(job => job.state === 'running');
  else {
    for (const job of queue.jobs) {
      if (Object.hasOwn(groups,job.state)) groups[job.state].push(job);
    }
  }
  const totals = queue.counts;
  const counts = queue.summary ? {
    active:(totals?.running || 0) + (totals?.waiting || 0),
    failed:totals?.failed || 0, unavailable:totals?.unavailable || 0, complete:totals?.complete || 0
  } : {
    active:groups.running.length + groups.waiting.length,
    failed:groups.failed.length, unavailable:groups.unavailable.length, complete:groups.complete.length
  };
  const count = counts[tab];
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const current = Math.min(page,pages);

  async function settleSelection(submit, ids) {
    if (await submit() !== true) return;
    const submitted = ids && new Set(ids);
    setSelected(current => {
      if (current !== selected) return current;
      return submitted ? current.filter(id => !submitted.has(id)) : [];
    });
  }

  const previousApi=useRef(getPage);
  useLayoutEffect(()=>{
    if(previousApi.current===getPage)return;
    previousApi.current=getPage;
    setSelected(ids=>ids.length?[]:ids);
  },[getPage]);

  function setPage(next) {
    if (next === current) return;
    cancelRead();
    updatePage(next);
    setResult(null);
  }

  function setTab(next) {
    if (next === tab) return;
    cancelRead();
    updateTab(next);
    updatePage(1);
    setSelected([]);
    setResult(null);
  }

  // When the queue shrinks, keep the clamped page even if it grows again.
  useEffect(() => {
    if (current !== page) updatePage(current);
  }, [current,page]);

  const query=queue.summary && (!totals || count>0);
  const request=useMemo(()=>query && getPage ? {tab,page:current,pageSize} : null,
    [query,getPage,tab,current,refresh]);
  const opening=useRef(null);
  useLayoutEffect(()=>{
    opening.current=request;
    return ()=>{opening.current=null;};
  },[request]);
  const cancelRead=useQueuePage(getPage,request,queue.revision,(response,behind)=>{
    const returned=response.page??current;
    if(returned!==current){
      // A newer summary may already have restored this page.
      if(behind)return;
      if(Number.isSafeInteger(returned) && returned>=1 && returned<current && returned===response.pages){
        setResult(null);
        updatePage(returned);
        return;
      }
      throw Error('下载列表已变化，请重新查看。');
    }
    if(behind&&!response.jobs?.length)return;
    const next={request,tab,page:current,jobs:response.jobs};
    setResult(old=>{
      if(old?.request!==request||!old.jobs||!next.jobs)return next;
      const previous=new Map(old.jobs.map(job=>[job.id,job]));
      const jobs=next.jobs.map(job=>shareWorkspaceState(previous.get(job.id),job));
      if(jobs.length===old.jobs.length&&jobs.every((job,i)=>job===old.jobs[i]))return old;
      return {...next,jobs};
    });
  },error=>setResult({request,error:error.message}));

  const jobs = tab === 'active' ? [...groups.running,...groups.waiting] : groups[tab];
  const pageData = result?.request===request && !result.error ? result : null;
  const pageError = result?.request===request ? result.error||'' : '';
  const visible = queue.summary ? pageData?.jobs || [] : jobs.slice((current-1)*pageSize,current*pageSize);
  const validIds = new Set(jobs.map(job=>job.id));
  const selectedIds = queue.summary ? selected : selected.filter(id=>validIds.has(id));
  return {
    tab, setTab, current, pages, setPage, count, counts, completed:groups.complete, active:groups.running, visible, pageData, pageError,
    selected, setSelected, selectedIds, selectedSet:new Set(selected), settleSelection,
    reloadPage: () => {
      // Verification can finish after a different tab or API has taken over.
      if(!request||opening.current!==request)return;
      cancelRead();
      setRefresh(n=>n+1);
    }
  };
}

// An expanded batch belongs to one opening and page. Revisiting the same
// batch must not expose a previous page before this request has returned.
export function useBatchPage(queue,getPage) {
  const [view,updateView] = useState(null);
  const [reply,setReply] = useState(null);
  const batch = view && queue?.batches?.find(item=>item.id===view.id);
  const total = batch ? batch.changed + batch.failed : 0;
  const last = Math.ceil(total/pageSize);

  useEffect(()=>{
    if (!view) return;
    if (!last) {
      updateView(null);
      return;
    }
    if (view.page > last) {
      updateView({id:view.id,page:last});
      return;
    }
  },[view,last]);

  const request=view?.page<=last?view:null;
  const revision=useMemo(()=>[queue?.revision,last],[queue?.revision,last]);
  const cancelRead=useQueuePage(getPage,request,revision,(value,behind)=>{
    if((value.id!=null && value.id!==view.id) || value.page!==view.page)
      throw Error('下载记录已变化，请重新查看。');
    if(behind&&!value.items?.length)return;
    const next={view,getPage,value};
    setReply(old=>old?.view===view && old.getPage===getPage ? shareWorkspaceState(old,next) : next);
  },error=>setReply({view,getPage,value:{error:error.message}}));

  function setView(next){
    if(next===view)return;
    cancelRead();
    updateView(next);
  }
  return {view,setView,data:request && reply?.view===request && reply.getPage===getPage ? reply.value : null};
}
