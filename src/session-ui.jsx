import React,{useEffect,useState} from 'react';
import {RefreshCw,LoaderCircle,ShieldCheck,Monitor,StopCircle,Clock,CheckCircle,ChevronDown} from 'lucide-react';
import {InlineLogin} from './inline-login.jsx';
const number=n=>Number(n||0).toLocaleString('zh-CN');
const elapsed=(start,now)=>{const seconds=Math.max(0,Math.floor((now-start)/1000));return `${String(Math.floor(seconds/3600)).padStart(2,'0')}:${String(Math.floor(seconds/60)%60).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`;};
export function ReadProgress({progress={},batch,preparingBatch=false,onStop,stopping=false,stopDisabled=false}){
 const [now,setNow]=useState(Date.now());useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[]);
 const sample=progress.mode==='sample', goal=sample?100:progress.goal;
 const count=sample?(progress.checked||0):progress.source==='author'?(progress.processed||0):(progress.added||0);
 const known=sample||(progress.mode==='partial'&&goal>0),percent=known?Math.min(100,Math.floor(count/goal*100)):null;
 const saving=stopping||['stopping','saving'].includes(progress.stage);
 const archive=progress.archive;
 const batchHint=batch?.running&&archive?.batchId
  ? `本批归档去重后共 ${number(archive.total)} 件${archive.reopened?' · '+number(archive.reopened)+' 件重新整理':''} · 下方为当前夹读取量`
  : '下方作品数量为当前收藏夹的读取进度';
 const organizingCaption=archive
  ? `${progress.stage==='reading'?'读取中 · NAS 归档':'NAS 归档与 JSON'} · 完成 ${number(archive.completed)} · 处理中 ${number(archive.working)} · 待处理 ${number(archive.waiting)} · 待复查 ${number(archive.pending)}`
  : progress.organizing ? `读取内容已保存，正在整理本地作品 ${number(progress.organizing.processed)} / ${number(progress.organizing.total)}` : '读取内容已保存，NAS 正在核对归档目录并更新作品信息 JSON。';
 return <div className="read-progress"><div className="read-progress-emblem"><RefreshCw size={25} className="spin"/></div>{(batch?.running||preparingBatch)&&<div className="collection-batch-progress" role="status">
  <strong>{batch?.running?`已处理 ${number(batch.processed)} / ${number(batch.total)} 个收藏夹`:'正在准备收藏夹列表'}</strong>
  <span title={batch?.currentName}>{batch?.running?`当前：${batch.currentName||'正在准备'} · 完成 ${number(batch.succeeded)} · 失败 ${number(batch.failed)} · 跳过 ${number(batch.skipped)}`:'等待 NAS 返回读取进度'}</span>
  <small>{batchHint}</small></div>}<p className="read-progress-caption">{stopping||progress.stage==='stopping'?'正在停止并保存，请稍候':(progress.stage==='organizing'||(progress.stage==='reading'&&archive))?organizingCaption:progress.stage==='saving'?'正在保存已读取内容':progress.stage==='preparing'?'正在准备读取，请稍候':'正在读取，请稍候'}</p>
  <div className="read-progress-main">{known?<><strong>{number(count)}<small> / {number(goal)}</small></strong><span>{sample||progress.source==='author'?'本次读取':'新增作品'} · {percent}%</span></>:<><strong>{number(progress.checked)}<small> {progress.mode==='folders'?'个':'条'}</small></strong><span>{progress.mode==='folders'?'已发现收藏夹':progress.mode==='quick'?'已检查作品':'累计已读取'}</span></>}</div>
  <div className={`read-progress-track ${known?'':'indeterminate'}`} role="progressbar" aria-label={known?(sample?'总收藏测试读取进度':progress.source==='author'?'作者作品读取进度':'新增作品进度'):'读取进行中'} aria-valuemin={known?0:undefined} aria-valuemax={known?goal:undefined} aria-valuenow={known?count:undefined}><i style={known?{width:`${percent}%`}:undefined}/></div>
  <div className="read-progress-metrics"><span>{known?`已检查 ${number(progress.checked)} 条`:progress.mode==='folders'?'正在读取目录':`新增${progress.mode==='quick'||progress.mode==='full'?'收藏':''} ${number(progress.added)} 条${progress.restored?` · 恢复记录 ${number(progress.restored)} 条`:''}`}</span><span><Clock size={13}/>{elapsed(progress.startedAt||now,now)}</span></div>
  <div className="read-progress-note"><ShieldCheck size={16}/><p>读取期间暂不能进行其他操作。<br/>点击停止后，已读取的内容会保留。</p></div>
  <button className="button secondary read-stop" disabled={saving||stopDisabled} onClick={onStop}>{saving?<LoaderCircle size={16} className="spin"/>:<StopCircle size={16}/>} {saving?'正在保存进度…':'停止读取'}</button>
 </div>;
}
export function LoginPanel({data,api,onSuccess,onError,onState}){
 const [help,setHelp]=useState(false),[method,setMethod]=useState('qr'),[busy,setBusy]=useState(false),[now,setNow]=useState(Date.now());
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[]);
 const qr=data.qr||{},phase=qr.phase||'loading',pending=data.collector.pendingAccount;
 const waiting=['scanned','connecting'].includes(phase),verifying=phase==='verifying',late=now-(qr.phaseSince||now)>=20000;
 async function act(fn){setBusy(true);try{await fn();}catch(e){onError(e.message);}finally{setBusy(false);}}
 const finish=async()=>{await api.finishLogin();onSuccess();};
 if(method==='browser'&&!pending)return <div className="login-panel"><div className="login-state-icon"><Monitor size={32}/></div><h3>请在专用浏览器中完成登录</h3><p className="muted">完成抖音要求的验证后，返回这里继续。<br/>连接完成后，登录窗口会自动关闭。</p><button className="button primary login-primary" disabled={busy} onClick={()=>act(finish)}>{busy?'正在连接…':'已完成登录，继续'}</button><button className="text-button" disabled={busy} onClick={()=>act(async()=>{await api.startQrLogin();setMethod('qr');})}>返回扫码登录</button></div>;
 return <div className={`qr-login-body login-panel ${qr.inline?'inline':''}`}>
  {pending?<div className="login-state-icon"><ShieldCheck size={34}/></div>:qr.inline?<InlineLogin api={api} pageId={qr.pageId} revision={qr.pageRevision} panelFound={qr.panelFound}/>:<div className="qr-image-box">{qr.image?<img src={qr.image} alt="抖音登录二维码"/>:<div className="qr-placeholder">{waiting?<CheckCircle size={34}/>:<LoaderCircle className={['loading','connecting','verifying'].includes(phase)?'spin':''} size={32}/>}<span>{phase==='scanned'?'请在手机上确认登录':verifying||phase==='connecting'?'正在连接账号':phase==='expired'?'二维码已过期':phase==='error'?'登录未完成':'正在获取二维码'}</span></div>}</div>}
  <p className="qr-login-status" role="status">{qr.message||'正在准备登录…'}</p>
  {pending?<><div className="info-box"><p>当前账号：{pending.nickname}（ID {pending.uid}）<br/>请确认它是已有 {number(pending.records)} 条资料的原账号。</p></div><button className="button primary login-primary" disabled={busy} onClick={()=>act(async()=>{const state=await api.confirmLegacyAccount(pending.token);onState(state);onSuccess();})}>确认原账号并继续</button></>:<>
   {!qr.inline&&!waiting&&!verifying&&<button className={`button ${['expired','error'].includes(phase)?'primary':'secondary'}`} disabled={busy} onClick={()=>act(()=>api.refreshQrLogin())}><RefreshCw size={14}/>{phase==='error'?'重新扫码':'刷新二维码'}</button>}
   {(waiting||qr.inline)&&!verifying&&(late||qr.active===false)&&<button className="button secondary" disabled={busy} onClick={()=>act(()=>api.checkQrLogin())}>已完成？重新检查</button>}
   {!verifying&&(!qr.inline||qr.active===false||phase==='error')&&<div className="login-help"><button className="text-button" aria-expanded={help} onClick={()=>setHelp(!help)}>登录遇到问题？<ChevronDown size={13}/></button>{help&&<div className="login-help-options">{!qr.inline&&<button className="button secondary" disabled={busy} onClick={()=>act(()=>api.showQrLoginPage())}>打开当前验证页</button>}<button className="button secondary" disabled={busy} onClick={()=>act(async()=>{await api.openAccount('chrome');setMethod('browser');})}>使用专用浏览器</button><small>需要额外验证时会自动显示；这里只用于处理未识别或显示异常的情况。</small></div>}</div>}
  </>}
  <div className="qr-login-footer"><ShieldCheck size={14}/>登录成功后自动连接并收起窗口</div>
 </div>;
}
