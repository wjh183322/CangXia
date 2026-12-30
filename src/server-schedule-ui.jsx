import React,{useEffect,useRef,useState} from 'react';
import './server-schedule.css';
import {ScheduleHistory} from './server-schedule-history.jsx';

const scopes={all:'总收藏与全部已添加自建夹',total:'仅总收藏',folders:'全部已添加自建夹',selected:'指定已添加自建夹'};
const phases={idle:'等待下次执行',waiting:'等待中',verifying:'正在核验账号',reading:'正在读取',finalizing:'正在整理归档',
  admitting:'正在核对下载',tracking:'正在跟踪下载',paused:'已暂停',review:'需要核对',complete:'已完成',stopped:'已停止',failed:'未完成'};
const reasons={login:'请在设置中重新登录原账号',account:'请核对绑定账号',verification:'请在设置中重新核验原账号',
  'rate-limit':'来源限流，稍后继续',manual:'请先完成手动读取或处理断点',storage:'请核对存储状态',authorization:'请核对计划授权',
  recovery:'恢复副本需要重新核对',source:'请查看来源记录',queue:'普通下载已暂停',clock:'请核对执行时间和时区',conflict:'正在等待其他任务'};
const stoppable=new Set(['claimed','waiting','paused','review','tracking']);
function when(next,zone){
  if(!next)return '尚未安排';
  try{return new Intl.DateTimeFormat('zh-CN',{timeZone:zone,dateStyle:'medium',timeStyle:'short',hourCycle:'h23'}).format(next.at);}
  catch{return '请核对时区';}
}
function initial(plan){
  const {planId=null,revision=0,authorization=0,scope='all',sourceIds=[],automatic=false,time='03:00',
    timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC'}=plan??{};
  return {planId,revision,authorization,scope,sourceIds,automatic,time,timeZone};
}

function Options({draft,update,folders}){
  const [zones]=useState(()=>[...new Set([draft.timeZone,'Asia/Shanghai','UTC',...(Intl.supportedValuesOf?.('timeZone')??[])])]);
  const ids=draft.sourceIds;
  const allowed=new Set(folders.map(f=>f.id));
  const absent=ids.filter(id=>!allowed.has(id));
  return <>
    <div className="schedule-times">
      <label>每日执行时间<input required type="time" value={draft.time} onChange={e=>update({time:e.target.value})}/></label>
      <label>执行时区<select value={draft.timeZone} onChange={e=>update({timeZone:e.target.value})}>
        {zones.map(zone=><option key={zone} value={zone}>{zone==='Asia/Shanghai'?'Asia/Shanghai（北京时间）':zone}</option>)}
      </select></label>
    </div>
    <label>检查范围<select value={draft.scope} onChange={e=>update({scope:e.target.value,sourceIds:[]})}>
      {Object.entries(scopes).map(([id,name])=><option key={id} value={id}>{name}</option>)}
    </select></label>
    {draft.scope==='selected'&&<div className="schedule-folders">
      {!folders.length&&<p>请先在账号收藏中添加自建夹。</p>}
      {[...folders,...absent.map(id=>({id,name:id+'（已不可用，请取消勾选）'}))].map(f=>
        <label key={f.id} className="schedule-choice">
          <input type="checkbox" checked={ids.includes(f.id)} onChange={e=>update({sourceIds:e.target.checked?[...ids,f.id]:ids.filter(id=>id!==f.id)})}/>
          <span>{f.name}<small>{f.id.slice(7)}</small></span>
        </label>)}
    </div>}
    <label className="schedule-choice"><input type="checkbox" checked={draft.automatic} onChange={e=>update({automatic:e.target.checked})}/>
      检查完成后自动下载新增作品到 NAS</label>
    <p>{draft.automatic?'包含前面新增和本轮补齐。同一作品只下载一次，跳过已保存的文件，保留手动暂停和取消决定。':'仅检查新增。以后开启自动下载时，不会追溯下载这段时间的作品。'}</p>
    <p>定时任务不恢复手动移除的归属。再次读到时会记入执行记录。</p>
  </>;
}

function Preview({value,folders,accept,ack}){
  const byId=new Map(folders.map(f=>[f.id,f.name]));
  const names=ids=><ul className="schedule-names">{ids.map(id=><li key={id}>
    <span>{id==='total'?'总收藏':byId.get(id)??'自建夹'}</span>{id!=='total'&&<small>{id.slice(7)}</small>}
  </li>)}</ul>;
  return <>
    <strong>{value.automatic?'检查后自动下载':'仅检查新增'} · 每天 {value.time}</strong>
    <p>下次执行　{when(value.next,value.timeZone)}（{value.timeZone}）</p>
    <p>{scopes[value.scope]} · 当前 {value.ids.length} 个来源</p>
    {value.scope==='selected'&&<details open={value.ids.length<=5}><summary>选中的自建夹（{value.ids.length}）</summary>{names(value.ids)}</details>}
    {!value.ids.length&&<p>目前没有可用的自建夹。以后在账号收藏中添加的夹会纳入检查。</p>}
    {value.manualTotal&&<p role="alert">请先手动完整读取总收藏，建立对照后再启用。</p>}
    {value.afterCurrentRead&&<p>从下一批正式读取生效。当前手动批次仍由你控制，本批不会自动下载。</p>}
    {value.additionsAfterCurrentRead&&<>
      <p>新加入的范围从下一批正式读取生效。本批中原先已授权的来源仍按原计划处理。</p>
      {value.precedingIds?.length>0&&<details open={value.precedingIds.length<=5}>
        <summary>本批仅用作对照的新增来源（{value.precedingIds.length}）</summary>
        {names(value.precedingIds)}
      </details>}
    </>}
    {value.firstFolders.length>0&&<details open={value.firstFolders.length<=5&&value.scope!=='selected'}>
      <summary>首次读到末尾的自建夹（{value.firstFolders.length}）</summary>{names(value.firstFolders)}
    </details>}
    {value.confirmFirstFolders&&<label className="schedule-choice"><input type="checkbox" checked={ack.first}
      onChange={e=>accept({...ack,first:e.target.checked})}/>
      <span>我已了解，新夹首次读到的全部作品都将核对并下载缺失的文件，可能占用较多流量和空间。{value.scope!=='selected'&&'以后新添加的夹也按此处理。'}</span>
    </label>}
    {value.endingTracking>0&&<label className="schedule-choice"><input type="checkbox" checked={ack.end}
      onChange={e=>accept({...ack,end:e.target.checked})}/>
      <span>确认结束之前 {value.endingTracking} 轮的自动跟踪。已受理的普通下载照常继续，已暂停的任务保持暂停。</span>
    </label>}
  </>;
}

export function ScheduleDialog({Modal,api,epoch,progress:live,onClose}){
  const [data,setData]=useState(null),[draft,setDraft]=useState(null);
  const [progress,setProgress]=useState(live);
  // The idle workspace does not poll. Keep the latest explicit snapshot
  // until a newer workspace notification arrives for this connection.
  function updateProgress(next){
    setProgress(previous=>previous?.revision>next?.revision?previous:next);
  }
  useEffect(()=>{updateProgress(live);},[live]);
  function showPlan(value){
    setData(value);
    if(value && Object.hasOwn(value,'backupProgress'))updateProgress(value.backupProgress);
  }
  const [history,setHistory]=useState(false);
  const [preview,setPreview]=useState(null),[ack,setAck]=useState({first:false,end:false});
  const [control,setControl]=useState(null),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[error,setError]=useState('');
  const request=useRef(null),feedback=useRef(null);
  const plan=data?.plan;
  const run=plan?.latest;
  const reset=()=>{setPreview(null);setControl(null);setAck({first:false,end:false});setError('');setNotice('');};
  async function perform(work,done){
    if(request.current)return;
    const key=request.current={};
    setBusy(true);setError('');setNotice('');
    try{
      const result=await work();
      if(request.current===key)done(result);
    }catch(e){
      if(request.current===key){reset();setError(e.message);}
    }finally{
      if(request.current===key){request.current=null;setBusy(false);}
    }
  }
  function reload(){
    return perform(()=>api.backupPlan(epoch),value=>{
      const changed=value.plan?.planId!==plan?.planId||value.plan?.revision!==plan?.revision;
      reset();showPlan(value);
      if(!draft||changed)setDraft(initial(value.plan));
    });
  }
  useEffect(()=>{
    const off=api.onServerSession?.(state=>{
      if(state.epoch!==epoch||!state.owned||state.backupPlans!==1){request.current=null;onClose();}
    });
    reload();
    return ()=>{request.current=null;off?.();};
  },[api,epoch]);

  useEffect(()=>{
    if(error||notice)feedback.current?.scrollIntoView?.({block:'nearest'});
  },[error,notice]);

  function submit(e){
    e.preventDefault();
    if(!data||busy||request.current)return;
    if(control){
      const {planId,revision,authorization}=plan;
      return mutate(()=>api.controlBackupPlan(epoch,{planId,revision,authorization,action:control,
        ...(control==='stop-run'&&{runId:run.runId,generation:run.generation})}),control==='disable'?'计划已停用。':'已停止本轮。');
    }
    if(!data.bound||plan?.recoveryRequired)return;
    if(!preview)return perform(()=>api.previewBackupPlan(epoch,draft),setPreview);
    if(!canSave)return;
    return mutate(()=>api.saveBackupPlan(epoch,{revision:preview.revision,previewId:preview.previewId,
      confirmed:true,confirmFirstFolders:ack.first,...(preview.endingTracking>0&&{confirmEndTracking:ack.end})}),'计划已保存。');
  }
  async function mutate(send,message){
    return perform(async()=>{
      await send();
      try{return await api.backupPlan(epoch);}
      catch{return null;}
    },value=>{
      reset();showPlan(value);setDraft(value?initial(value.plan):null);
      setNotice(message+(value?'':'请刷新查看最新状态。'));
    });
  }

  const canSave=preview&&!preview.manualTotal&&(!preview.confirmFirstFolders||ack.first)&&(!preview.endingTracking||ack.end);
  if(history&&plan)return <ScheduleHistory Modal={Modal} api={api} epoch={epoch} plan={plan} folders={data.folders}
    onClose={()=>{setHistory(false);reload();}}/>;
  return <Modal title="定时备份" description="NAS 按计划检查新增。关闭 Windows 客户端后仍可执行。" onClose={onClose}
      className="schedule-dialog" dismissible={!busy}>
    <form onSubmit={submit} className="schedule-form">
      <div className="modal-content">
        {data&&!control&&!preview&&<div className="schedule-summary">
          <div><strong>{plan?.enabled?'计划已启用':'计划未启用'}</strong>
            {plan&&<button type="button" className="text-button" disabled={busy} onClick={()=>setHistory(true)}>执行记录</button>}
            <button type="button" className="text-button" disabled={busy} onClick={reload}>刷新状态</button></div>
          {plan?.enabled&&<>
            <p>下次执行　{when(plan.next,plan.timeZone)}（{plan.timeZone}）</p>
            <p>{scopes[plan.scope]} · {plan.automatic?'检查后自动下载':'仅检查新增'}</p>
            {progress&&<p role="status">{phases[progress.phase]}{progress.reason&&' · '+reasons[progress.reason]}
              {progress.sources>0&&` · 已完成 ${progress.finished}/${progress.sources} 个来源 · 实读 ${progress.observed} 件`}</p>}
            <div>
              {stoppable.has(run?.state)&&<button className="text-button" disabled={busy} type="button"
                onClick={()=>{reset();setControl('stop-run');}}>停止本轮</button>}
              <button className="text-button schedule-disable" type="button" disabled={busy} onClick={()=>{reset();setControl('disable');}}>停用计划</button>
            </div>
          </>}
        </div>}
        {data&&<fieldset key={control||preview?.previewId||'edit'} disabled={busy}>
          {control?<p>{control==='disable'?'确认停用计划并停止后续自动处理？':'确认停止本轮？下一个执行时刻仍会检查新增。'}已提交的读取记录会保留，已受理的普通下载不会取消。</p>:
            preview?<Preview value={preview} folders={data.folders} accept={setAck} ack={ack}/>:
            <Options draft={draft} update={patch=>setDraft({...draft,...patch})} folders={data.folders}/>}
        </fieldset>}
        {data&&!data.bound&&!control&&<p>请先登录资料库绑定的抖音账号。</p>}
        {plan?.recoveryRequired&&<p role="alert">此资料库从副本恢复，需要重新核对计划后才能启用。</p>}
        {busy&&<p role="status">{preview?'NAS 正在保存设置。首次启用可能需要一些时间。':'正在等待 NAS 确认…'}</p>}
        {notice&&<p role="status" ref={feedback}>{notice}</p>}
        {error&&<p role="alert" ref={feedback}>{error}</p>}
      </div>
      <footer className="modal-footer">
        <button className="button secondary" type="button" disabled={busy} onClick={preview||control?reset:onClose}>
          {control?'取消':preview?'返回修改':'返回设置'}</button>
        {data?<button key={control||preview?.previewId||'preview'} className={control?'button danger solid':'button primary'} type="submit" disabled={busy||(!control&&(!data.bound||plan?.recoveryRequired||
          (preview?!canSave:draft.scope==='selected'&&!draft.sourceIds.length)))}>
          {control?(control==='disable'?'确认停用':'确认停止'):preview?(plan?.enabled?'确认修改':'确认启用'):'预览计划'}
        </button>:<button type="button" className="button secondary" disabled={busy} onClick={reload}>刷新</button>}
      </footer>
    </form>
  </Modal>;
}
