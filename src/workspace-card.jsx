import React,{memo,useLayoutEffect,useRef} from 'react';
import {Check,CheckCheck,CircleAlert,Cloud,Image as ImageIcon,Info,Play} from 'lucide-react';
import {workCreators} from '../shared/creators.mjs';
import {serverSourceState} from '../shared/source-state.mjs';
import {CoverAction,LocalSizeLabel} from './library-ui.jsx';
import {ServerGridCover,LibrarySourceBadge} from './server-catalogue-ui.jsx';
import {NASSourceBadge} from './nas-ui.jsx';

function time(ms){
  if(!Number.isFinite(Number(ms))||ms<0)return '--:--';
  const digits=value=>String(Math.floor(value)).padStart(2,'0');
  return `${digits(ms/60000)}:${digits(ms/1000%60)}`;
}

// Queue progress may change without changing any card. Keep callbacks for
// the last committed view so a retained card always uses the current selection.
export function useCardActions(server,actions){
  const latest=useRef(actions);
  useLayoutEffect(()=>{latest.current=actions;});
  // The legacy viewer snapshots its original list at click time.
  return server?latest:{current:actions};
}

function DownloadBadge({work,mode,mediaLibrary}){
  if(mode==='backup')return <span className="download-badge"><Cloud size={12}/>已备份</span>;
  if(work.downloaded)return <span className="download-badge"><CheckCheck size={12}/>{mediaLibrary?'文件完整':'已下载'}</span>;
  if(!work.local)return mediaLibrary?<span className="download-badge partial">仅有读取记录</span>:null;
  const label=work.audioOnly?'仅配乐':work.localStatus==='checking'?'待检查':
    work.localStatus==='unknown'?'暂不可确认':mediaLibrary?'文件不完整':'待补齐';
  return <span className="download-badge partial">{label}</span>;
}

export const WorkCard=memo(function WorkCard({
  work:w,mode,mediaLibrary,serverCatalogue,selected,located,pending,actions,profiles,nas,coverStatus,url,reload
}){
  const state=serverCatalogue?serverSourceState(w):w.remoteState;
  const local=mode==='local'&&(!mediaLibrary||w.local);
  return <article className={`work-card ${selected?'selected':''} ${located?'located':''}`} data-work-id={w.id}>
    <CoverAction className="cover-button" aria-label={`查看 ${w.name}`} local={local}
        onBrowse={()=>actions.current.browse(w.id)} onDetail={()=>actions.current.showDetail(w.id)}>
      {w.serverMedia?<ServerGridCover key={w.serverCoverURL} work={w} onStatus={coverStatus} reload={reload}/>:
        <img key={url} src={url} alt="" loading="lazy"
          onLoad={e=>{e.currentTarget.style.display='';coverStatus(w,false);}}
          onError={e=>{e.currentTarget.style.display='none';coverStatus(w,true);}}/>}
      <div className="cover-placeholder"><ImageIcon size={32}/><span>{w.author.nickname}</span></div>
      <div className="cover-gradient"/>
      <div className="cover-bottom">
        <div className="cover-title">{w.name}</div>
        <div className="cover-meta">
          <span>@{w.author.nickname}</span>
          <span>{w.type==='video'?<><Play size={10} fill="currentColor"/>{time(w.duration)}</>:
            <><ImageIcon size={11}/>{w.imageCount??w.images?.length??0} 张</>}</span>
        </div>
      </div>
    </CoverAction>
    <button className={`card-checkbox ${selected?'checked':''}`} aria-label={`选择 ${w.name}`}
        disabled={pending} onClick={()=>actions.current.toggle(w.id)}>{selected&&<Check size={14}/>}</button>
    <DownloadBadge work={w} mode={mode} mediaLibrary={mediaLibrary}/>
    {w.coAuthors?.length>0&&<span className="coauthor-badge"
      title={workCreators(w,profiles).slice(1).map(a=>a.nickname+(a.roleTitle?' · '+a.roleTitle:'')).join('、')}>
      共创 · {w.coAuthors.length+1} 人</span>}
    {state==='unavailable'&&<span className="invalid-badge"><CircleAlert size={11}/>原作品已失效</span>}
    {serverCatalogue&&state==='unknown'&&<span className="invalid-badge"><CircleAlert size={11}/>待确认</span>}
    <div className="card-tags">{w.tags.slice(0,3).map(t=><button key={t} onClick={()=>actions.current.filterTag(t)}>#{t}</button>)}</div>
    {local&&<LocalSizeLabel work={w} nas={mediaLibrary}/>}
    <div className="card-tags my-card-tags">{(w.localTags||[]).slice(0,3).map(t=>
      <button key={t} onClick={()=>actions.current.filterTag(t,true)}>#{t}</button>)}</div>
    <button className="card-detail text-button" aria-label={`作品详情 ${w.name}`}
        onClick={()=>actions.current.showDetail(w.id)}><Info size={12}/>详情</button>
    {mediaLibrary&&<LibrarySourceBadge work={w}/>} {mode==='backup'&&<NASSourceBadge id={w.id} library={nas}/>}
  </article>;
});
