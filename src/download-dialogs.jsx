import React from 'react';
import {Info} from 'lucide-react';
import {FlatDownloadManager, FlatDownloadSetup} from './flat-download-ui.jsx';
import {FilePicker} from './workspace-ui.jsx';
import {AudioQueue} from './work-audio-ui.jsx';
import {DownloadBatchHistory, DownloadManager} from './download-manager.jsx';
import {createDownloadActions} from './download-actions.mjs';

export function DownloadDialogs({
  Modal,api,modal,setModal,tab,setTab,flat,queue,audioQueue,flatQueue,
  pending,readOnly,act,setData,setToast,initialState,onLeavePage,onDetail,onVerify
}) {
  const server=api.windowRole==='library';
  const actions=createDownloadActions(api,{act,setData,setToast});
  const close=()=>setModal(null);
  const setup=()=>setModal('flatSetup');
  const busy=pending || readOnly;
  return <>
    {modal==='downloads' && <Modal title="下载管理" description="普通下载与单独下载分别管理。" onClose={close}>
      <div className={server?'download-mode-tabs with-history':'download-mode-tabs'}>
        <button className={tab==='audio'?'active':''} onClick={()=>setTab('audio')}>图文配乐</button>
        <button className={tab==='normal'?'active':''} onClick={()=>setTab('normal')}>普通下载</button>
        <button className={tab==='flat'?'active':''} onClick={()=>setTab('flat')}>单独下载 · 本次运行</button>
        {server && <button className={tab==='history'?'active':''} onClick={()=>setTab('history')}>下载记录</button>}
      </div>
      {tab==='history' ? <DownloadBatchHistory queue={queue} audioQueue={audioQueue} getPage={api.downloadBatch}
        onAuthorize={actions.authorizeBatch} busy={busy} onCancel={actions.cancelBatch}/> :
      tab==='audio' ? <AudioQueue queue={audioQueue} api={api} onAction={act}/> :
      tab==='flat' ? <FlatDownloadManager queue={flatQueue} busy={pending} onAction={(method,id)=>act(()=>flat.control(method,id))}/> :
      <DownloadManager queue={queue} getPage={api.downloadPage} initialState={initialState}
        busy={busy} cancelBusy={pending} onLeavePage={onLeavePage}
        onDetail={(id,returnTo)=>act(()=>onDetail(id,{returnTo}))}
        onVerify={id=>act(()=>onVerify(id))}
        onToggle={()=>act(()=>queue.paused?api.resume():api.pause())}
        onHold={actions.onHold} onCancel={actions.onCancel} onClear={actions.onClear}
        onConcurrency={actions.onConcurrency} onRetry={actions.onRetry} onRetryFailed={actions.onRetryFailed}/>}
    </Modal>}
    {modal==='flatSetup' && <Modal title="单独下载" onClose={()=>{if(!pending)close();}}>
      <FlatDownloadSetup count={flat.count} directory={flat.directory} includeCover={flat.cover} onCover={flat.setCover}
        onChoose={()=>setModal('flatPicker')} onStart={()=>act(()=>flat.start())} onCancel={close} busy={pending}/>
    </Modal>}
    {modal==='flatPicker' && <Modal wide title="选择本次下载目录" description="仅用于这批单独下载，不会更改普通下载目录。" onClose={setup}>
      <FilePicker api={api} mode="directory" initial={flat.directory} onCancel={setup} onSelect={flat.choose}/>
    </Modal>}
    {modal==='flatConfirm' && <Modal title="这个文件夹不是空的" onClose={()=>{if(!pending)setup();}}>
      <div className="modal-content">
        <p className="muted">{flat.directory}</p>
        <div className="info-box"><Info size={18}/><p>继续下载到此目录？已有文件不会被覆盖。内容完全相同的文件跳过；同名但不同的文件会加序号保存。</p></div>
      </div>
      <footer className="modal-footer">
        <button className="button secondary" disabled={pending} onClick={setup}>返回</button>
        <button className="button primary" disabled={pending} onClick={()=>act(()=>flat.start(true))}>继续下载</button>
      </footer>
    </Modal>}
  </>;
}
