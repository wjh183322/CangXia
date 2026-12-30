import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {TOTAL} from '../shared/work-filter.mjs';

const missing='此作品已不在原列表，读取日志仍保留，可打开抖音原作品';
function origin(run){
  const author=run.source==='author'||String(run.scope).startsWith('author:');
  const scope=author?String(run.scope).replace(/^author:/,''):run.scope;
  return {
    mode:author?'author':'account',scope,
    source:author?'author:'+scope:scope===TOTAL?'total':'folder:'+scope
  };
}

function available(data,target){
  return target.mode==='author' ? data.authors?.some(a=>a.id===target.scope) :
    data.collections.some(c=>c.id===target.scope && c.added && !c.remoteMissing);
}

function member(data,byId,target){
  const groups=target.mode==='author'?data.authorMembers:data.members;
  return !!groups?.[target.scope]?.includes(target.id) && byId.has(target.id);
}

// Resolve a history row against its own live source. A stale page of cards
// can remain visible while loading, but must never determine a new position.
export function useReadLocation(api,{
  data,byId,modal,mode,collection,authorSourceId,hasFilters,filtered,page,pageSize,
  report,catalogueError,workScroll,setPage,setToast,setData,setCatalogueReload,open
}){
  const server=api.windowRole==='library';
  const [target,setTarget]=useState(null);
  const [locatedWork,setLocatedWork]=useState(null);
  const request=useRef(null),timer=useRef(null),frame=useRef(null);
  const account=data.account?.uid;
  function cancel(){
    const active=request.current;
    request.current=null;
    if(active?.ticket)void api.cancelCatalogueSearch?.(active.ticket)?.catch(()=>{});
  }
  useLayoutEffect(()=>()=>{
    cancel();
    if(frame.current!=null)window.cancelAnimationFrame?.(frame.current);
  },[api,modal,mode,collection,authorSourceId,account]);
  useEffect(()=>()=>clearTimeout(timer.current),[]);
  useEffect(()=>{setLocatedWork(null);},[mode,collection,authorSourceId,account]);

  async function locateReadWork(run,id){
    cancel();
    const active={ticket:server?crypto.randomUUID():null};
    request.current=active;
    const next={...origin(run),id,account};
    try{
      let current=data,works=byId;
      // Backup notifications can lag a completed read. Refresh only on a miss.
      if(server || !available(data,next) || !member(data,byId,next)){
        current=await api.state();
        if(request.current!==active)return;
        if(current.account?.uid!==account){
          setToast('账号已变化，请重新打开读取日志');
          return;
        }
        setData(current);
        if(!server)works=new Map(current.works.map(w=>[w.id,w]));
      }
      if(!available(current,next)){
        setToast(next.mode==='author'?'此作者入口已移除，无法在原列表定位，读取日志仍保留':'此收藏夹已不在当前列表，读取日志仍保留');
        return;
      }
      if(server){
        const result=await api.cataloguePosition({source:next.source,id},active.ticket);
        if(request.current!==active)return;
        if(result.position<0){setToast(missing);return;}
        next.targetPage=Math.floor(result.position/pageSize)+1;
        next.revision=result.revision;
      }else if(!member(current,works,next)){
        setToast(missing);
        return;
      }
      setLocatedWork(null);
      open(next.mode,next.scope);
      setTarget(next);
    }catch(error){
      if(request.current===active)throw error;
    }finally{
      if(request.current===active)request.current=null;
    }
  }

  useEffect(()=>{
    if(!target)return;
    if(modal || hasFilters || mode!==target.mode || account!==target.account ||
      (mode==='author'?authorSourceId:collection)!==target.scope){
      setTarget(null);
      return;
    }
    if(server && !target.requested){
      // The workspace resets the page when a source changes. Apply the
      // saved page after that reset, then respect subsequent user paging.
      setPage(target.targetPage);
      setTarget({...target,requested:true});
      return;
    }
    if(server && (catalogueError || page!==target.targetPage)){
      setTarget(null);
      return;
    }
    if(server && (!report || (report.page!==page && !(page>report.pages))))return;
    const offset=server?report.ids.indexOf(target.id):filtered.findIndex(w=>w.id===target.id);
    if(server && (offset<0 || report.page!==page || report.revision<target.revision)){
      if(!target.retried && report.revision!==target.revision){
        if(!target.retrying)setTarget({...target,retrying:true});
        return;
      }
      setToast(offset<0 && report.revision===target.revision?missing:'列表刚刚发生变化，请从读取日志重新定位');
      setTarget(null);
      return;
    }
    if(offset<0){
      setToast('此作品已不在当前列表，读取日志仍保留');
      setTarget(null);
      return;
    }
    const index=server?(report.page-1)*pageSize+offset:offset;
    const destination=Math.floor(index/pageSize)+1;
    if(page!==destination){setPage(destination);return;}
    const node=Array.from(workScroll.current?.querySelectorAll('[data-work-id]')??[])
      .find(element=>element.dataset.workId===target.id);
    if(!node)return;
    setLocatedWork(target.id);
    clearTimeout(timer.current);
    timer.current=setTimeout(()=>setLocatedWork(null),6500);
    frame.current=window.requestAnimationFrame(()=>{
      if(node.isConnected && node.dataset.workId===target.id)node.scrollIntoView?.({block:'center',behavior:'instant'});
    });
    setToast('已定位第 '+(index+1)+' 个作品，第 '+destination+' 页，显示当前保存的列表顺序');
    setTarget(null);
  },[target,server,modal,mode,collection,authorSourceId,account,hasFilters,filtered,report,page,pageSize,catalogueError]);

  useEffect(()=>{
    if(!target?.retrying)return;
    const ticket=crypto.randomUUID();
    const active={ticket};
    request.current=active;
    api.cataloguePosition({source:target.source,id:target.id},ticket).then(result=>{
      if(request.current!==active)return;
      request.current=null;
      if(result.position<0){setTarget(null);setToast(missing);return;}
      setCatalogueReload(value=>value+1);
      setTarget({...target,revision:result.revision,targetPage:Math.floor(result.position/pageSize)+1,
        requested:false,retrying:false,retried:true});
    }).catch(error=>{
      if(request.current!==active)return;
      request.current=null;
      setTarget(null);
      setToast(error.message);
    });
    return ()=>{if(request.current===active)cancel();};
  },[api,target,pageSize]);

  return {locateReadWork,locatedWork};
}
