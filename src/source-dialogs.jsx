import React from 'react';
import {Check, Folder, FolderOpen, LoaderCircle, RefreshCw} from 'lucide-react';
import {TOTAL} from '../shared/work-filter.mjs';
import {AuthorReadSetup, AuthorSetup} from './author-ui.jsx';
import {CollectionReadSetup} from './collection-read-ui.jsx';
import {CollectionBatchSetup} from './collection-batch-ui.jsx';

function CollectionPicker({sources, busy, recovering, collector, message, onDiscover, onAdd, onClose}) {
  const {available, addIds, toggle} = sources;
  return <>
    <div className="modal-content">
      <button className="button secondary full-width" disabled={busy || recovering} onClick={onDiscover}>
        {collector.busy ? <LoaderCircle className="spin" size={16}/> : <RefreshCw size={16}/>}读取账号里的收藏夹
      </button>
      <p className="muted small" role="status">{message || collector.message}</p>
      <div className="collection-picker">
        {available.map(c => <label key={c.id} className={c.added ? 'already-added' : ''}>
          <input type="checkbox" disabled={c.added} checked={c.added || addIds.has(c.id)} onChange={()=>toggle(c.id)}/>
          <Folder size={21}/><span><strong>{c.name}</strong><small>{c.count} 个作品</small></span>
          {c.added && <em><Check size={12}/>已添加</em>}
        </label>)}
        {!available.length && <div className="picker-empty">
          <FolderOpen size={30}/><p>尚未发现自建收藏夹</p>
          <small>{collector.connected || message ? '点击上方按钮读取当前账号的收藏夹目录。' : '先登录抖音，再读取账号里的收藏夹。'}</small>
        </div>}
      </div>
    </div>
    <footer className="modal-footer">
      <button className="button secondary" onClick={onClose}>取消</button>
      <button className="button primary" disabled={!addIds.size || busy} onClick={onAdd}>添加 {addIds.size || ''} 个收藏夹</button>
    </footer>
  </>;
}

export function SourceDialogs({Modal, modal, busy, act, onClose, sources, reads, collector, recovering, readInfo, server}) {
  const {authorSource, current, collection, collections, available} = sources;
  const total = collection === TOTAL;
  return <>
    {modal==='addAuthor' && <Modal title="添加作者" description="作者作品与账号收藏分别管理。" onClose={onClose}>
      <AuthorSetup busy={busy} onAdd={text=>act(()=>reads.addAuthor(text))}/>
    </Modal>}
    {modal==='archiveAuthor' && authorSource && <Modal title="移除作者" onClose={onClose}>
      <div className="modal-content"><p>移除「{authorSource.name}」的作者入口。已保存的本地文件、NAS 副本及收藏关系继续保留。以后重新添加同一作者可恢复列表。</p></div>
      <footer className="modal-footer">
        <button className="button secondary" onClick={onClose}>取消</button>
        <button className="button primary" disabled={busy}
          onClick={()=>act(sources.archiveAuthor,'作者入口已移除，文件和收藏保留')}>移除作者</button>
      </footer>
    </Modal>}
    {modal==='authorRead' && authorSource && <Modal title={`读取「${authorSource.name}」`} onClose={onClose}>
      <AuthorReadSetup author={authorSource} busy={busy}
        onRead={options=>act(()=>reads.readAuthor({id:authorSource.id,...options}))}/>
    </Modal>}
    {modal==='collections' && <Modal title="添加自建收藏夹" description="选择想在藏匣中浏览和保存的收藏夹。已添加的收藏夹会一直保留。" onClose={onClose}>
      <CollectionPicker sources={sources} busy={busy} recovering={recovering} collector={collector}
        message={reads.folderMessage} onDiscover={()=>act(()=>reads.beginRead({discoverOnly:true}))}
        onAdd={()=>act(sources.addCollections,'收藏夹已添加，点击“同步收藏”读取夹内作品')} onClose={onClose}/>
    </Modal>}
    {modal==='sync' && <Modal title={`读取「${current.name}」`}
      description={total?'可选择在总收藏完成后同步已添加的自建收藏夹。':'只读取当前选中的收藏夹，保留抖音返回顺序。'} onClose={onClose}>
      <CollectionReadSetup allowSample={server && total} info={readInfo?.[collection] || {}}
        followupFolders={total ? available.filter(c=>c.added) : null} readInfo={readInfo} busy={busy}
        onRead={options=>act(()=>reads.beginRead({collectionId:collection,...options}))}
        onConfirm={run=>act(()=>sources.confirmRead(run),'已采用本次列表，本地文件保留')}/>
    </Modal>}
    {modal==='collectionBatchSetup' && <Modal title="同步全部自建收藏夹" className="collection-batch-dialog" onClose={onClose}>
      <CollectionBatchSetup collections={collections} readInfo={readInfo} busy={busy}
        onRead={options=>act(()=>reads.beginRead(options))} onClose={onClose}/>
    </Modal>}
  </>;
}
