import React, {useLayoutEffect, useRef} from 'react';
import {Pause, Play} from 'lucide-react';
import {useBatchPage, useDownloadPage} from './download-page.mjs';
import {restorePanelScroll} from './stored-detail-navigation.mjs';

export function DownloadBatchHistory({queue,audioQueue,...actions}) {
  const groups=[['普通下载',queue],['图文配乐',audioQueue]].filter(([,family])=>family?.batches?.length);
  return <div className="modal-content download-batch-history">
    {groups.length===0&&<p className="picker-empty">暂无批量下载记录</p>}
    {groups.map(([name,family])=><section key={name} aria-label={name+'批次'}>
      <h3>{name}</h3>
      <DownloadAdmissions queue={family} {...actions}/>
    </section>)}
  </div>;
}
function DownloadAdmissions({queue,getPage,onCancel,onAuthorize,busy}) {
  const {view,setView,data}=useBatchPage(queue,getPage);
  return (queue?.batches??[]).map(b=><section key={b.id} className="queue-actions" aria-label="所选作品入队进度">
    <div><strong>本次选中 {b.total} 个作品</strong><p role="status">待入队 {b.pending} · 待请求移除旧任务 {b.pendingRemoval??0} · 已入队 {b.queued} · 已在队列 {b.existing} · 已跳过 {b.skipped} · 已请求移除旧任务 {b.removed} · 已取消 {b.cancelled} · 需重新确认 {b.changed+b.failed}</p></div>
    {['waiting-auth','restore-auth'].includes(b.state)&&<div><p>待核验原抖音账号。其余 {b.pending+(b.pendingRemoval??0)} 项保留原确认范围与版本。</p>
      <button className="button secondary" disabled={busy} onClick={()=>onAuthorize(b.id)}>用已核验原账号继续这批入队</button></div>}
    {(b.pending+(b.pendingRemoval??0))>0&&<button className="text-button" disabled={busy} onClick={()=>onCancel(b.id)}>取消这批剩余作品</button>}
    {b.changed+b.failed>0&&<button className="text-button" onClick={()=>setView(view?.id===b.id?null:{id:b.id,page:1})}>查看需确认的作品</button>}
    {view?.id===b.id&&data&&<div>{data.error?<p role="alert">{data.error}</p>:<>
      {data.items.map(i=><p key={i.workId}>{i.workId} · {i.reason}</p>)}
      {data.page>1&&<button onClick={()=>setView({...view,page:data.page-1})}>上一页</button>}
      {data.page*50<data.changed+data.failed&&<button onClick={()=>setView({...view,page:data.page+1})}>下一页</button>}</>}</div>}
  </section>);
}

// Only redraw a job when its visible state or available controls change.
// Actions read the latest committed selection and handlers when clicked.
const DownloadJob=React.memo(function DownloadJob({
  job:j,tab,checked,actions,hold,paused,waiting,busy,cancelBusy,canDetail,canVerify
}){
  const title=<strong>{(j.coverOnly||j.id==='hd:'+j.workId)&&<span>高清图补齐 · </span>}
    {j.id==='audio:'+j.workId&&<span>图文配乐 · </span>}{j.title}</strong>;
  const detail=()=>actions.current.showDetail(j.workId||j.id);
  const pause=hold==='pause';
  const label=pause?(paused?'保持暂停':'暂停'):(paused?'随队列继续':'继续');
  const phase={preparing:'检查文件',connecting:'连接资源',waitingResource:'等待资源',resolving:'刷新资源',
    matching:'处理高清图',transferring:'正在传输'}[j.phase]||'准备下载';
  const status={complete:'已完成',running:phase,waiting,failed:'下载失败',
    unavailable:j.sourceRecovered?'已停止':'原作品已失效'}[j.state];
  return <div className="job">
    <input type="checkbox" aria-label={`${tab==='complete'?'选择下载记录':'选择下载任务'} ${j.title}`}
      disabled={cancelBusy} checked={checked} onChange={()=>actions.current.toggle(j.id)}/>
    <div className="job-body">
      {canDetail?<button className="job-title" title="点击查看作品详情"
        aria-label={`${['failed','unavailable'].includes(j.state)?'查看失败作品详情':'查看下载作品详情'} ${j.id}`}
        disabled={cancelBusy} onClick={detail}>{title}</button>:title}
      <small>{!j.coverOnly&&(j.source==='nas'?'NAS 恢复 · ':'抖音优先 · ')}{!j.manualHold&&<>{status} · </>}{j.message}</small>
      <div className="progress"><span style={{width:`${j.progress||0}%`}}/></div>
    </div>
    {hold&&<button className="text-button" disabled={busy} aria-label={`${label}下载任务 ${j.title}`}
      onClick={()=>actions.current.onHold([j.id],pause)}>{label}</button>}
    {['failed','unavailable'].includes(j.state)&&canDetail&&<button className="text-button" disabled={cancelBusy}
      aria-label={`作品详情按钮 ${j.id}`} onClick={detail}>详情</button>}
    {j.state==='unavailable'&&canVerify&&<button className="text-button" disabled={busy}
      onClick={()=>actions.current.verify(j)}>重新核验</button>}
    {j.state==='unavailable'&&j.retryVersion&&<button className="text-button" disabled={busy}
      aria-label={`重试下载 ${j.title} ${j.id}`} onClick={()=>actions.current.retry(j)}>重试</button>}
    {j.state==='failed'&&<button className="text-button" disabled={busy} onClick={()=>actions.current.retry(j)}>重试</button>}
    {tab!=='complete'&&<button className="text-button" aria-label={`取消下载 ${j.title}`} disabled={cancelBusy}
      onClick={()=>actions.current.cancel(j.id)}>取消</button>}
  </div>;
});

export function DownloadManager({queue,getPage,onLeavePage,onClear,onToggle,onHold,onRetry,onRetryFailed,onDetail,onVerify,onConcurrency,onCancel,cancelBusy=false,busy,initialState}) {
  const listRef=useRef(null),restore=useRef(initialState&&{state:initialState,api:getPage});
  const {
    tab, setTab, current, pages, setPage, count, counts, completed, active, visible, pageError,
    selected, setSelected, selectedIds, selectedSet, settleSelection, reloadPage
  }=useDownloadPage(queue,getPage,initialState);
  async function verify(job) {
    await onVerify(job.workId || job.id);
    // A source check can change eligibility without changing the queue.
    if (queue.summary) reloadPage();
  }
  const supportsHold=queue.supportsJobHold===true && !!onHold && tab==='active';
  function holdAction(job) {
    if (job.id.startsWith('audio:') || !['queued','running','pausing','paused'].includes(job.downloadState)) return null;
    return job.manualHold || (!queue.paused && job.downloadState==='paused') ? 'resume' : 'pause';
  }
  const pageJobs=new Map(visible.map(j=>[j.id,j]));
  const canSetHold=action=>selectedIds.some(id=>!id.startsWith('audio:') && (!pageJobs.has(id)||holdAction(pageJobs.get(id))===action));
  function waitingLabel(job) {
    if (job.downloadState==='pausing') return '正在暂停';
    if (job.downloadState==='awaiting-registration') return '等待归档登记';
    if (queue.paused) return queue.supportsJobHold?'随队列暂停':'已暂停';
    return job.downloadState==='paused'?'已暂停':'等待下载';
  }
  useLayoutEffect(()=>{
    const pending=restore.current;
    if(!pending)return;
    const {state}=pending;
    if(pending.api!==getPage || (state.tab||'active')!==tab || (state.page||1)!==current){
      restore.current=null;
      return;
    }
    if(!visible.length)return;
    restore.current=null;
    const list=listRef.current,modal=list.closest('.modal');
    restorePanelScroll(list,state);
    // A hidden window can defer this frame until long after the user moved.
    const top=list.scrollTop,outer=modal?.scrollTop;
    const frame=window.requestAnimationFrame(()=>{
      if(list.scrollTop===top && modal?.scrollTop===outer)restorePanelScroll(list,state);
    });
    return ()=>window.cancelAnimationFrame(frame);
  },[visible.length,tab,current,getPage]);
  // A delayed detail belongs to the queue page that requested it.
  useLayoutEffect(()=>onLeavePage,[onLeavePage,tab,current]);
  const showDetail=id=>onDetail?.(id,{panel:'downloads',tab,page:current,selection:{ids:selectedIds},scrollTop:listRef.current?.scrollTop||0,modalScrollTop:listRef.current?.closest('.modal')?.scrollTop||0});
  const callbacks={
    showDetail,onHold,verify,
    toggle:id=>setSelected(previous=>previous.includes(id)?previous.filter(x=>x!==id):[...previous,id]),
    cancel:id=>settleSelection(()=>onCancel([id],tab),[id]),
    retry:job=>settleSelection(()=>job.state==='unavailable'
      ?onRetry(job.id,{retryVersion:job.retryVersion})
      :onRetry(job.id,!!job.coverOnly,job.source),[job.id])
  };
  const latest=useRef(callbacks);
  useLayoutEffect(()=>{latest.current=callbacks;});
  const actions=queue.summary?latest:{current:callbacks};
  return <div className="modal-content">
    <div className="tag-mode"><button className={tab==='active'?'active':''} onClick={()=>setTab('active')}>正在下载 · {counts.active}</button><button className={tab==='failed'?'active':''} onClick={()=>setTab('failed')}>下载失败 · {counts.failed}</button><button className={tab==='unavailable'?'active':''} onClick={()=>setTab('unavailable')}>已失效 · {counts.unavailable}</button><button className={tab==='complete'?'active':''} onClick={()=>setTab('complete')}>已下载 · {counts.complete}</button></div>
    {pageError&&<p role="alert">{pageError}</p>}
    <div className="queue-actions"><label>同时下载 <select aria-label="同时下载作品数" disabled={busy} value={queue.concurrency||3} onChange={e=>onConcurrency?.(Number(e.target.value))}>{[1,2,3,4,5,6].map(n=><option value={n} key={n}>{n} 个作品{n===3?'（推荐）':''}</option>)}</select></label><span>正在传输 {active.filter(j=>j.phase==='transferring').length} 个 · 准备 / 等待 {active.filter(j=>j.phase!=='transferring').length} 个</span></div>
    <p className="muted small">默认同时下载 3 个作品。降低数量后，正在下载的作品会先完成；遇到平台限流会暂停。单独下载仍按原方式处理。</p>
    {queue.pauseReason&&<p role="status" className="muted small">{queue.pauseReason}</p>}
    <div className="queue-actions">{tab==='active'?<><span>{supportsHold && queue.paused ? '队列已暂停，可指定哪些任务在队列继续后仍保持暂停。' : '含等待和暂停任务；失败项在“下载失败”中'}</span><button className="button secondary" onClick={onToggle}>{queue.paused?<Play size={14}/>:<Pause size={14}/>} {queue.paused?'继续下载':'暂停下载'}</button></>:tab==='failed'?<><button className="button secondary" disabled={busy||!selectedIds.length} onClick={()=>settleSelection(()=>onRetryFailed(selectedIds))}>重试所选失败任务</button><button className="button primary" disabled={busy||!count} onClick={()=>settleSelection(()=>onRetryFailed(null))}>重试全部失败任务（{count}）</button></>:tab==='unavailable'?<span>任务因原作品失效而停止。来源恢复后可逐项重试。</span>:<><button disabled={busy||!selected.length} className="text-button" onClick={()=>settleSelection(()=>onClear(selected))}>删除选中记录</button><button disabled={busy||!counts.complete} className="text-button" onClick={()=>settleSelection(()=>onClear(queue.summary?null:completed.map(j=>j.id)))}>清空已下载记录</button></>}</div>
    {tab!=='complete'&&<div className="queue-actions"><label><input type="checkbox" aria-label="选择本页下载任务" disabled={cancelBusy||!visible.length} checked={!!visible.length&&visible.every(j=>selectedSet.has(j.id))} onChange={e=>setSelected(e.target.checked?[...new Set([...selected,...visible.map(j=>j.id)])]:selected.filter(id=>!visible.some(j=>j.id===id)))}/> 本页全选</label>{supportsHold&&<>
      <button className="text-button" disabled={busy||!canSetHold('pause')} onClick={()=>onHold(selectedIds,true)}>暂停所选任务</button>
      <button className="text-button" disabled={busy||!canSetHold('resume')} onClick={()=>onHold(selectedIds,false)}>{queue.paused?'所选随队列继续':'继续所选任务'}</button>
    </>}<button className="text-button" disabled={cancelBusy||!selectedIds.length} onClick={()=>settleSelection(()=>onCancel(selectedIds,tab))}>取消所选任务{selectedIds.length?`（${selectedIds.length}）`:''}</button>{tab==='active'&&<button className="text-button" disabled={cancelBusy||!count} onClick={()=>settleSelection(()=>onCancel(null))}>取消全部未完成任务</button>}</div>}
    <div className="job-list" ref={listRef}>
      {visible.map(j=><DownloadJob key={j.id} job={j} tab={tab} checked={selectedSet.has(j.id)} actions={actions}
        hold={supportsHold?holdAction(j):null} paused={queue.paused} waiting={j.state==='waiting'?waitingLabel(j):null}
        busy={busy} cancelBusy={cancelBusy} canDetail={!!onDetail} canVerify={!!onVerify}/>)}
      {!count&&<div className="picker-empty">暂无{tab==='complete'?'已下载记录':tab==='failed'?'失败任务':tab==='unavailable'?'已失效任务':'待处理任务'}</div>}</div>
    {pages>1&&<div className="queue-actions"><button className="button secondary" disabled={current<=1} onClick={()=>setPage(current-1)}>上一页</button><span>每页 50 条 · {current} / {pages}</span><button className="button secondary" disabled={current>=pages} onClick={()=>setPage(current+1)}>下一页</button></div>}
    <p className="muted small">{tab==='active'?'暂停可继续；取消会停止并移出下载队列。':'删除记录只清理下载历史，文件、本地作品及“已下载”标记不受影响。'}</p>
  </div>;
}
