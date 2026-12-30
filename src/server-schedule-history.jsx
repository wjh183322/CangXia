import React,{useEffect,useRef,useState} from 'react';
import './server-schedule-history.css';

const stages={claimed:'执行中',waiting:'等待中',running:'读取中',assigned:'已安排',paused:'已暂停',review:'待核对',
  tracking:'跟踪下载中',complete:'已完成',stopped:'已停止',failed:'未完成',cancelled:'已取消',excluded:'已排除',finalizing:'整理归档中'};
const results={unsubmitted:'未受理',queued:'已入队',link:'关联已有任务',verify:'待核对文件',verified:'文件已核实',
  register:'待登记',repair:'待补齐',repairing:'补齐中',review:'待核对',excluded:'已排除'};
const queue={queued:'排队中',running:'正在下载',paused:'已暂停',pausing:'正在暂停','awaiting-registration':'待登记',
  failed:'下载失败',unavailable:'已失效',cancelled:'已取消',cancelling:'正在取消',complete:'下载完成'};
const reasons={cancelled:'已手动取消',identity:'作品身份已变化',removed:'记录已移除',scope:'来源范围已变化',
  decision:'等待人工确认',unavailable:'原作品已失效',media:'媒体信息变化',batch:'已有批次在处理',removal:'正在移除',
  instance:'下载任务已变更',manifest:'下载清单需核对',authorization:'账号权限已变化',registration:'归档登记待核对',
  checking:'正在检查',status:'文件状态待核对',changed:'状态已变化',files:'文件需复查',unauthorized:'授权失效'};
const membership={retired:'旧作品记录已移除或替换',restored:'现在已恢复归属',removed:'当前已移除',absent:'当前不在此来源'};
const number=n=>n==null?'—':n.toLocaleString('zh-CN');
const dates=new Map();
const label=(values,key)=>Object.hasOwn(values,key)?values[key]:'待核对';
function instant(value,zone){
  if(value==null)return '—';
  try{
    if(!dates.has(zone)){
      if(dates.size>=8)dates.clear();
      dates.set(zone,new Intl.DateTimeFormat('zh-CN',{timeZone:zone,hourCycle:'h23',dateStyle:'short',timeStyle:'medium'}));
    }
    return dates.get(zone).format(new Date(value));
  }catch{return '时间待核对';}
}
function runName(run){
  return (run.trigger==='timer'?'定时':'手动')+' · '+run.local.replace('T',' ')+(run.timeZone?'（'+run.timeZone+'）':'');
}

function Round({row,open}){
  return <>
    <div><strong>{runName(row)}</strong><b>{label(stages,row.state)}</b></div>
    <p>完成 {row.finished}/{row.sources} 个来源 · 排除 {row.excluded} 个 · {row.candidates===null?'暂无下载清单':'下载候选 '+number(row.candidates)+' 件'}</p>
    {row.claimedAt!=null&&<p>实际开始　{instant(row.claimedAt,row.timeZone)}{row.coalesced>0&&' · 合并错过的 '+row.coalesced+' 个时点'}</p>}
    <nav aria-label={runName(row)}>
      <button className="text-button" onClick={()=>open(row,'sources')}>来源进度</button>
      <button className="text-button" onClick={()=>open(row,'works')}>作品结果</button>
      <button className="text-button" onClick={()=>open(row,'removed')}>已移除但再次读到 · {number(row.removedWorks)} 件作品 · {number(row.sightings)} 条来源记录</button>
    </nav>
  </>;
}

function Source({row,zone,show}){
  return <>
    <div><strong>{row.name}</strong><b>{label(stages,row.readStatus||row.state)}{row.readStatus&&row.state==='excluded'?' · 本轮已排除':''}</b></div>
    <p>{row.sourceId==='total'?'总收藏':'收藏夹 '+row.sourceId.slice(7)} · 开始 {instant(row.started,zone)}</p>
    <p>来源返回 {number(row.received)} 条 · 已确认实读 {number(row.observed)} 件</p>
    {!!row.sightings&&<button className="text-button" onClick={()=>show(row)}>已移除但再次读到 · {number(row.sightings)} 件</button>}
  </>;
}

function Work({row}){
  return <>
    <div><strong>{number(row.position+1)}. {row.title||'未命名作品'}</strong><b>{label(results,row.state)}</b></div>
    <p>作品 {row.workId} · {number(row.evidence)} 条来源记录{row.reason&&' · '+label(reasons,row.reason)}</p>
    {row.queueState&&<p>对应普通下载任务 · {label(queue,row.queueState)}</p>}
  </>;
}

function Sighting({row,zone,summary}){
  return <>
    <div><strong>{row.title||'未命名作品'}</strong><b>{label(membership,row.currentState)}</b></div>
    <p>{row.author?'作者 '+row.author+' · ':''}作品 {row.workId}</p>
    <p>{row.sourceName||'原来源'}{row.sourceId!=='total'&&'（'+row.sourceId.slice(7)+'）'} · 当时按手动移除决定跳过，未恢复</p>
    {summary?<p>首次 {instant(row.firstAt,zone)} · 最近 {instant(row.lastAt,zone)} · 共 {number(row.rounds)} 轮</p>:
      <p>读取时间　{instant(row.lastAt,zone)}</p>}
    <p>当时移除版本 {row.removalVersion}{row.currentRemovalVersion!=null&&row.currentRemovalVersion!==row.removalVersion&&
      ' · 最新移除版本 '+row.currentRemovalVersion}</p>
  </>;
}

export function ScheduleHistory({Modal,api,epoch,plan,folders,onClose}){
  const [screen,setScreen]=useState({view:'runs',page:1});
  const [response,setResponse]=useState(null);
  const [known,setKnown]=useState(()=>new Map([['total','总收藏'],...folders.map(f=>[f.id,f.name])]));
  const list=useRef(null);
  const {run,view,page,sourceId}=screen;
  const zone=run?.timeZone||plan.timeZone;
  const current=response?.screen===screen?response:null;
  const data=current?.data;
  const count=data?Math.max(1,Math.ceil(data.total/data.pageSize)):1;
  const nav=run?[['sources','来源进度'],['works','作品结果'],['removed','已移除但再次读到']]:
    [['runs','全部轮次'],['removed','已移除但再次读到']];
  const back=()=>run?setScreen({view:'runs',page:screen.returnPage}):onClose();
  const open=(row,view)=>setScreen({view,page:1,run:row,returnPage:page});
  const change=(view,sourceId)=>setScreen({...screen,view,sourceId,page:1});
  useEffect(()=>{
    let live=true;
    const payload={planId:plan.planId,page,...(run&&{runId:run.runId}),...(sourceId&&{sourceId})};
    async function load(){
      try{
        const result=await api.backupHistoryPage(epoch,view,payload);
        if(!live)return;
        if(result.planId!==payload.planId||result.page!==page||result.pageSize!==50||
          (result.runId??null)!==(payload.runId??null)||(result.sourceId??null)!==(sourceId??null)||
          !Number.isSafeInteger(result.total)||result.total<0||!Array.isArray(result.items)||result.items.length>50)
          throw Error('执行记录与当前选择不符，请刷新。');
        const last=Math.max(1,Math.ceil(result.total/result.pageSize));
        if(page>last){setScreen({...screen,page:last});return;}
        if(view==='sources'||view==='removed')setKnown(prior=>{
          const next=new Map(prior);
          for(const row of result.items)if(!next.has(row.sourceId))next.set(row.sourceId,row.sourceName||row.name);
          return next;
        });
        setResponse({screen,data:result});
        if(list.current)list.current.scrollTop=0;
      }catch(error){
        if(live)setResponse({screen,error:error.message});
      }
    }
    load();
    return ()=>{live=false;};
  },[api,epoch,plan.planId,screen]);

  return <Modal title="定时备份执行记录" description={run?runName(run):'仅查看 NAS 已记录的结果，不会读取来源、恢复归属或下载作品。'}
      className="schedule-dialog schedule-history" onClose={back}>
    <div className="schedule-tabs">
      {nav.map(([key,title])=><button key={key} aria-pressed={view===key} onClick={()=>change(key)}>{title}</button>)}
      <button className="text-button" disabled={!current} onClick={()=>setScreen({...screen})}>刷新</button>
    </div>
    <div className="modal-content" ref={list}>
      {view==='removed'&&<>
        <label>筛选来源<select value={sourceId??''} onChange={e=>change('removed',e.target.value||undefined)}>
          <option value="">全部来源</option>
          {[...known].map(([id,name])=><option key={id} value={id}>{name}{id!=='total'&&'（'+id.slice(7)+'）'}</option>)}
        </select></label>
        <p>仅记录实际读到的作品。快速检查未覆盖的部分无法据此判断是否失效。时间按 {zone} 显示。</p>
        {data&&<strong>{number(data.works)} 件作品 · {number(data.total)} 条来源记录 · 共出现 {number(data.occurrences)} 次</strong>}
      </>}
      {view==='works'&&data?.counts&&<p>共 {number(data.total)} 件 · 已核实 {number(data.counts.verified)} · 待跟踪 {number(data.counts.pending)} · 待核对 {number(data.counts.review)} · 排除 {number(data.counts.excluded)} · 未受理 {number(data.counts.unsubmitted)}</p>}
      {run?.state==='stopped'&&<p>本轮已停止自动处理。此前受理的普通下载仍按原队列执行。</p>}
      {!current&&<p role="status">正在读取执行记录…</p>}
      {current?.error&&<p role="alert">{current.error}</p>}
      {data&&!data.total&&<p role="status">{view==='removed'?(run?'本轮未再次读到已移除作品。':'所选范围暂无再次读到的已移除作品。'):
        view==='works'?(data.frozen?'本轮没有需要下载的作品。':'本轮尚无下载清单。'):view==='runs'?'还没有执行记录。':'本轮没有来源记录。'}</p>}
      {data?.items.length>0&&<ol className="schedule-entries">{data.items.map((row,i)=><li key={i}>
        {view==='runs'&&<Round row={row} open={open}/>}
        {view==='sources'&&<Source row={row} zone={zone} show={r=>change('removed',r.sourceId)}/>}
        {view==='works'&&<Work row={row}/>}
        {view==='removed'&&<Sighting row={row} zone={zone} summary={!run}/>}
      </li>)}</ol>}
    </div>
    <footer className="modal-footer">
      <button className="button secondary" onClick={back}>{run?'返回轮次':'返回定时备份'}</button>
      {data&&<><button className="button secondary" disabled={page<=1} onClick={()=>setScreen({...screen,page:page-1})}>上一页</button>
        <span>{page} / {count}</span>
        <button className="button secondary" disabled={page>=count} onClick={()=>setScreen({...screen,page:page+1})}>下一页</button></>}
    </footer>
  </Modal>;
}
