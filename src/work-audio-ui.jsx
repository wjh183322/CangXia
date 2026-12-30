import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {useQueuePage} from './download-page.mjs';
import {shareWorkspaceState} from './server-snapshot.mjs';
import {Play,Pause,Music2,Volume2,VolumeX} from 'lucide-react';
import {useSound} from './library-ui.jsx';
import {musicClip} from '../shared/music.mjs';
import './work-audio.css';
const nasAudioContext=work=>(work?.nasPreview||work?.nasCatalogue)&&work.nasLibraryId&&Number.isSafeInteger(work.nasRevision)?{source:'nas',libraryId:work.nasLibraryId,revision:work.nasRevision}:undefined;
export function AudioPlayback({api,work,suspended=false}){
 const sound=useSound(),element=useRef(null),session=useRef(null),request=useRef(null),[wanted,setWanted]=useState(false),[message,setMessage]=useState(''),[source,setSource]=useState(null),[music,setMusic]=useState(work?.music),[playing,setPlaying]=useState(false);
 const stop=()=>{element.current?.pause();setPlaying(false);setWanted(false);};
 useEffect(()=>{if(work?.type==='images'&&sound.volume>0&&!suspended)setWanted(true);},[work?.id,sound.volume,suspended]);
 useEffect(()=>{if(!api?.audioPrepare||work?.type!=='images'||!wanted||sound.volume===0||suspended)return;let cancelled=false;const id=work.id,requestId=crypto.randomUUID();request.current=requestId;setMessage('正在取得配乐…');api.audioPrepare(id,requestId,nasAudioContext(work)).then(result=>{if(cancelled){api.audioRelease(id,result.token,requestId).catch(()=>{});return;}session.current={id,...result};setMusic(result.music);setSource(result.url);setMessage('');}).catch(e=>{if(!cancelled)setMessage(e.message);});return()=>{cancelled=true;const saved=session.current;if(saved?.id===id){api.audioRelease(id,saved.token,requestId).catch(()=>{});session.current=null;}else api.audioRelease(id,null,requestId).catch(()=>{});stop();setSource(null);};},[work?.id,work?.music?.id,wanted,sound.volume===0,suspended,work?.nasLibraryId,work?.nasRevision,work?.media?.find(m=>m.key==='audio')?.version]);
 useEffect(()=>{const e=element.current;if(e){e.volume=sound.volume;e.muted=sound.volume===0;if(!sound.volume||suspended)e.pause();}},[sound.volume,suspended]);
 useEffect(()=>{const timer=setInterval(()=>{const s=session.current;if(s&&element.current&&!element.current.paused)api.audioRenew(s.id,s.token).catch(()=>{});},30000);return()=>clearInterval(timer);},[api]);
 if(!api?.audioPrepare||work?.type!=='images')return null;
 const play=()=>{if(!sound.volume)sound.update(.5);setWanted(true);const e=element.current;if(e&&source){sound.claim('audio:'+request.current,stop);e.play().catch(()=>setMessage('点击播放继续'));}};
 return <div className="work-audio-player"><Music2 size={17}/><div className="work-audio-title"><strong>{music?.title||'图文配乐'}</strong><small>{message||((music?.mixPending||music?.clip?.begin!==0||!(music?.clip?.end>0))?'音源试听 · 作品片段待确认':'按作品片段播放')}</small></div><button className="button secondary" disabled={suspended} onClick={()=>playing?stop():play()} aria-label={playing?'暂停图文配乐':'播放图文配乐'}>{playing?<Pause size={14}/>:<Play size={14}/>}</button><button className="text-button" onClick={sound.toggle} aria-label={sound.volume?'静音图文配乐':'取消图文配乐静音'}>{sound.volume?<Volume2 size={15}/>:<VolumeX size={15}/>}</button>{source&&<audio ref={element} src={source} preload="metadata" onLoadedMetadata={e=>{const a=e.currentTarget,c=musicClip(music,a.duration);a.volume=sound.volume;a.muted=sound.volume===0;if(c)a.currentTime=c.start;if(wanted&&!suspended&&sound.volume){sound.claim('audio:'+request.current,stop);a.play().catch(()=>setMessage('点击播放继续'));}}} onTimeUpdate={e=>{const a=e.currentTarget,c=musicClip(music,a.duration);if(c&&a.currentTime>=c.end)a.currentTime=c.start;}} onEnded={e=>{const a=e.currentTarget,c=musicClip(music,a.duration);if(wanted&&!suspended){a.currentTime=c?.start||0;a.play().catch(()=>{});}}} onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onError={()=>{setMessage('配乐暂时无法播放，可重试或补齐');stop();setSource(null);}}/>}</div>;
}
export function AudioActions({api,work,revision,onAction,onRemoveAudio,busy=false,sharedAudio=false}){
 const [status,setStatus]=useState(null);useEffect(()=>{let stopped=false;if(api?.audioStatus&&work?.type==='images')api.audioStatus(work.id,nasAudioContext(work)).then(s=>{if(!stopped)setStatus(s);}).catch(()=>{});return()=>stopped=true;},[work?.id,revision,work?.nasLibraryId,work?.nasRevision,work?.media?.find(m=>m.key==='audio')?.version]);if(!api?.audioSave||work?.type!=='images')return null;
 if(work.serverMedia)return <div className="work-audio-actions"><strong>配乐保存</strong><p>{status?.missing?'已登记配乐文件需核对':status?.versionMismatch?'NAS 保留了旧版配乐':status?.nasSaved?'NAS 已保存配乐':status?.available?'配乐可试听，尚未保存到 NAS':'暂未找到可用配乐'}</p><button className="button secondary" disabled={busy} onClick={()=>onAction(async()=>{await api.audioRefresh(work.id);setStatus(await api.audioStatus(work.id));},'配乐信息已更新')}>更新配乐信息</button><button className="button secondary" disabled={busy||!work.music?.id} onClick={()=>onAction(()=>api.audioSave([work.id],'nas'),'已加入 NAS 配乐队列')}>保存／补齐 NAS 配乐</button>{status?.nasSaved&&<button className="text-button danger-text" disabled={busy} onClick={()=>onRemoveAudio(work.id)}>移除 NAS 配乐</button>}</div>;
 return <div className="work-audio-actions"><strong>配乐保存</strong><p className="muted small">{status?.versionMismatch?'已保存旧配乐，原文件保留。':status?.localSaved?'本机已保存':'本机未永久保存'} · {status?.nasSaved?'NAS 已备份':'NAS 未备份'}<br/>试听只使用受限缓存，不会永久保存所有配乐。</p><div className="work-audio-buttons"><button className="button secondary" disabled={busy} onClick={()=>onAction(()=>nasAudioContext(work)?api.audioSave([work.id],'info',nasAudioContext(work)):api.audioRefresh(work.id),nasAudioContext(work)?'NAS 配乐信息已核对':'配乐信息已更新')}>{nasAudioContext(work)?'核对 NAS 配乐信息':'更新配乐信息'}</button><button className="button secondary" disabled={busy} onClick={()=>onAction(()=>api.audioSave([work.id],'local',nasAudioContext(work)),'已加入本机配乐保存任务')}>保存／补齐本机配乐</button><button className="button secondary" disabled={busy||!sharedAudio} onClick={()=>onAction(()=>api.audioSave([work.id],'nas',nasAudioContext(work)),'已加入仅 NAS 配乐保存任务')}>仅保存配乐到 NAS</button>{status?.localSaved&&<button className="text-button danger-text" disabled={busy} onClick={()=>{if(confirm('删除此作品的本机配乐保存引用？图片、收藏和 NAS 保留；共享音频只有没有其他本机作品使用时才移入回收站。'))onAction(()=>api.audioRemove([work.id]),'本机配乐已处理');}}>删除本机配乐</button>}</div>{!sharedAudio&&<p className="muted small">NAS 配乐保存需要备份服务 0.2.3；普通图片备份不受影响。</p>}</div>;
}
export function AudioQueue({queue,api,onAction}){
 const q=queue||{},counts=q.counts||{};
 const [view,updateView]=useState({page:1,filter:'all'});
 const [reply,setReply]=useState(null);
 // Keep a server clamp for the next refresh without an extra page request.
 const pageRef=useRef(view.page);
 const read=useMemo(()=>api.audioPage && (()=>api.audioPage(pageRef.current,view.filter)),[api,view]);
 const result=reply?.read===read&&read?reply:null;
 const page=result?.page??view.page;
 const jobs=read?result?.jobs:q.jobs;
 useLayoutEffect(()=>{pageRef.current=page;},[page]);
 const cancel=useQueuePage(read,view,q.revision,(next,behind)=>{
   const actual=next.page??page;
   if(!Array.isArray(next.jobs)||!Number.isSafeInteger(next.pages)||next.pages<1||
      !Number.isSafeInteger(actual)||actual!==Math.min(page,next.pages))
     throw Error('配乐列表已变化，请重新查看。');
   if(behind&&(actual!==page||!next.jobs.length))return;
   const value={read,page:actual,pages:next.pages,jobs:next.jobs};
   setReply(old=>old?.read===read?shareWorkspaceState(old,value):value);
 },error=>setReply({read,page,error:error?.message||'配乐列表读取失败。'}));
 function setView(next){
   cancel();
   updateView(next);
 }
 return <div className="modal-content">
   <p>等待 {counts.waiting||0} · 处理中 {counts.running||0} · 完成 {counts.complete||0} · 失败 {counts.failed||0}</p>
   <p className="muted small">{api.windowRole==='library'?'配乐任务由 NAS 处理。':'配乐任务在普通读取和下载空闲时处理。'}同音源复用；暂停或取消不会删除图片、收藏或 NAS 副本。</p>
   <div className="work-audio-buttons">
     <button className="button secondary" onClick={()=>onAction(()=>q.paused?api.audioResume():api.audioPause())}>{q.paused?'继续配乐任务':'暂停配乐任务'}</button>
     <button className="button secondary" onClick={()=>onAction(()=>api.audioCancel())}>取消未完成配乐任务</button>
   </div>
   <label>队列范围 <select aria-label="配乐任务状态" value={view.filter} onChange={e=>setView({filter:e.target.value,page:1})}>
     {[['all','全部'],['waiting','等待'],['running','处理中'],['failed','失败'],['complete','完成']].map(([v,l])=><option key={v} value={v}>{l}</option>)}
   </select></label>
   {result?.error&&<p role="alert">{result.error}</p>}
   <div className="work-audio-jobs">{(jobs||[]).map(j=><div key={j.id}>
     <strong>{j.title}</strong><small>{j.message}</small>
     {j.state==='failed'&&<button className="text-button" onClick={()=>onAction(()=>api.audioSave([j.workId||j.id],api.windowRole==='library'?'nas':j.mode))}>重试</button>}
   </div>)}</div>
   <div className="work-audio-buttons">
     <button className="button secondary" disabled={page<=1} onClick={()=>setView({...view,page:page-1})}>上一页</button>
     <span>{page} / {result?.pages??(api.audioPage?'—':1)}</span>
     <button className="button secondary" disabled={!result?.pages||page>=result.pages} onClick={()=>setView({...view,page:page+1})}>下一页</button>
   </div>
   <p className="muted small">每页 50 条，完整队列保存在{api.windowRole==='library'?' NAS':'本机'}。</p>
 </div>;
}
export function CacheSettings({api,value,onAction}){const [cover,setCover]=useState(768),[audio,setAudio]=useState(256),[state,setState]=useState(value);useEffect(()=>{if(value){setState(value);setCover(Math.round(value.limits.cover/1048576));setAudio(Math.round(value.limits.audio/1048576));}},[value?.limits?.cover,value?.limits?.audio,value?.used?.cover,value?.used?.audio,value?.used?.stage,value?.used?.legacy,value?.migrating,value?.cleaning,value?.progress,value?.lastError]);if(!api?.cacheSettings)return null;const size=n=>(Number(n||0)/1048576).toFixed(1)+' MiB';return <section className="cache-settings"><h3>浏览缓存</h3><p className="muted small">只清理浏览缓存，不删除正式图片、视频、配乐、登录和 NAS。离线时已清掉的缓存可能无法再显示或播放。</p><div className="cache-setting-inputs"><label>封面额度（MiB）<input type="number" min="16" max="16384" value={cover} onChange={e=>setCover(Number(e.target.value))}/></label><label>试听额度（MiB）<input type="number" min="16" max="16384" value={audio} onChange={e=>setAudio(Number(e.target.value))}/></label></div><p>封面 {size(state?.used.cover)} · 试听 {size(state?.used.audio)}<br/>待确认准备／预留 {size(state?.used.stage)} · 旧文件待核实 {size(state?.used.legacy)}</p>{state?.progress&&<p>{state.progress}</p>}{state?.lastError&&<p className="danger-text">{state.lastError}</p>}<div className="work-audio-buttons"><button className="button secondary" onClick={()=>onAction(async()=>setState(await api.cacheSettings({cover:cover*1048576,audio:audio*1048576})),'缓存额度已更新')}>保存额度</button><button className="button secondary" disabled={state?.cleaning} onClick={()=>onAction(async()=>setState(await api.cacheClear(['cover','audio'])),'可清理的浏览缓存已处理')}>清理浏览缓存</button><button className="button secondary" disabled={state?.cleaning} onClick={()=>onAction(async()=>setState(await api.cacheClear(['cover'])),'封面缓存已处理')}>只清理封面</button><button className="button secondary" disabled={state?.cleaning} onClick={()=>onAction(async()=>setState(await api.cacheClear(['audio'])),'试听缓存已处理')}>只清理试听</button>{(api.windowRole!=='library'||state?.cleaning)&&<button className="button secondary" onClick={()=>onAction(()=>api.cacheStop())}>停止清理／盘点</button>}</div><p className="muted small">正在使用与待确认文件受保护，可能暂时超过额度；备份准备的新文件预算为 256 MiB。占用统计包含未完成下载的预留额度。</p></section>;}
