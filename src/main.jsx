import {useFlatDownloads} from './flat-download-state.mjs';
import {useCreatorRefresh} from './workspace-creators.mjs';
import {useDetailCache, useWorkspaceViewer} from './workspace-viewer.mjs';
import {useWorkspaceReads} from './workspace-reads.mjs';
import {useFailedDownloadCheck, useWorkspacePolling, useWorkspaceReady, useWorkspaceStartup} from './server-workspace-hooks.mjs';
import {ServerSourceStatus,serverSourceLabels,useSearchInput,useCatalogue,CatalogueChoices} from './server-catalogue-ui.jsx';
import {ScopedDeleteDialog,DeletionProgress,DeletionPendingPanel,ServerRemovalDialog,ServerRemovalHistory,TrashVerification} from './deletion-ui.jsx';
import {serverSourceState,sourceState} from '../shared/source-state.mjs';
import {AudioPlayback,AudioActions,CacheSettings} from './work-audio-ui.jsx';
import {WorkCreators} from './creator-ui.jsx';
import {useServerRemovals} from './workspace-removals.mjs';
import {useReadLocation} from './workspace-read-location.mjs';
import {ReadSummary,ReadHistoryPanel} from './read-history-ui.jsx';
import {creatorIndex,creatorKey,workCreators} from '../shared/creators.mjs';
import {nasWorks} from './nas-library.mjs';
import {useWorkspaceLibrary} from './workspace-library.mjs';
import {NASCataloguePanel,NASCatalogueSidebar,NASRestoreDialog} from './nas-catalogue-ui.jsx';
import {NASTabs,NASSidebar} from './nas-ui.jsx';
import {DefectRepairPanel,ServerMaintenancePanel} from './defect-repair-ui.jsx';
import {useStoredDetails} from './workspace-details.mjs';
import {orderLocalWorks} from '../shared/local-size.mjs';
import {useWorkspaceSources} from './workspace-sources.mjs';
// Keep author styles before flat downloads and collection read controls.
import './author-ui.css';
import './flat-download.css';
import {ServerInlineLogin,DetachedVerification} from './server-login-ui.jsx';
import {ReadProgress,LoginPanel} from './session-ui.jsx';
import {ServerSettingsDialog} from './server-settings-ui.jsx';
import {ServerConnection,SessionHandoff} from './server-connection-ui.jsx';
import {SourceDialogs} from './source-dialogs.jsx';
import {CollectionBatchResults} from './collection-batch-ui.jsx';
import {StorageSize} from './storage-size-ui.jsx';
import React, { useEffect, useMemo, useState, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Archive, ArrowDownToLine, ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Cloud, Download, Filter, ExternalLink, Film, Folder, FolderHeart, FolderOpen, HardDrive, Heart, Image as ImageIcon, Info, LayoutGrid, Link, LoaderCircle, MoreHorizontal, Pause, Plus, RefreshCw, Search, Settings, Settings2, ShieldCheck, Tag, Trash2, X, CircleHelp, CircleAlert, Monitor, Square, StopCircle, LogOut, Users, ListChecks } from 'lucide-react';
import { selectWorks, TOTAL } from '../shared/work-filter.mjs';
import './style.css';
import {BackupPanel,BackupStatus} from './backup-ui.jsx';
import { Pagination, Toast, FilePicker, RepairReport } from './workspace-ui.jsx';
import { SoundProvider, VolumeControl, MediaVideo, Viewer, TagRow, TagChoices, ChoiceList, TagEditor } from './library-ui.jsx';
import {DownloadDialogs} from './download-dialogs.jsx';
import {WorkCard,useCardActions} from './workspace-card.jsx';

const preview = !window.cangxia;
const blank = { works: [], collections: [{ id: TOTAL, name: '收藏', added: true, count: 0 }], members: { [TOTAL]: [] }, root: '下载 / 藏匣', account: null, version: '0.3.0', collector: { phase: 'idle', message: '尚未连接账号', count: 0 }, queue: { jobs: [], paused: false } };
const api = window.cangxia || Object.fromEntries(['refreshStorageSize','cancelStorageSize','prepareScopedDeletion','confirmScopedDeletion','stopScopedDeletion','retryScopedDeletion','cancelPreparedDeletion','deletionPendingPage','refreshDeletionPending','resolveDeletionPending','stopDeletionResolution','validateDeletionSelection','readHistoryRuns','readHistoryItems','clearReadHistory','cancelRepairs','repairPage','previewDownloads','stopWorkCreators','refreshWorkCreators','checkBackup','syncBackup','inspectDefects','defectOverview','startDefectRepair','resumeDefectRepair','stopDefectRepair','addAuthor','readAuthor','flatPrepare','flatStart','flatPause','flatResume','flatRetry','flatCancel','flatClear','flatOpen','state','openAccount','startQrLogin','refreshQrLogin','cancelQrLogin','showQrLoginPage','finishLogin','importLoginConfig','sync','stopSync','addCollections','importLink','download','pause','resume','cancelDownloads','repairVideoCover','setDownloadConcurrency','chooseRoot','openRoot','openFolder','openOriginal','prepareDelete','prepareNASRemoval','confirmNASRemoval','cancelNASRemoval','resumeNASRemoval','cancelLocalRemoval','confirmDelete','checkRepairs','startRepairs','pickerLocations','listDirectory','makeDirectory','setTags','checkSource','refreshFiles','clearCompleted'].map(k => [k, async () => { if (k === 'state' || k === 'refreshFiles') return blank; throw new Error('浏览器仅用于界面预览，请在 Windows 桌面程序中操作'); }]));
const fmt = n => Number(n || 0).toLocaleString('zh-CN');
const size = bytes => bytes > 1073741824 ? (bytes / 1073741824).toFixed(1) + ' GB' : (bytes / 1048576).toFixed(1) + ' MB';

function Modal({ title, description, children, onClose, wide = false, side = false, dismissible = true, className = '' }) {
  const panel=useRef(null),close=useRef(onClose);close.current=dismissible?onClose:()=>{};
  useEffect(()=>{const previous=document.activeElement;panel.current?.querySelector('button')?.focus();
    const fn=e=>{if([...document.querySelectorAll('.modal')].at(-1)!==panel.current)return;
      if(e.key==='Escape'){e.preventDefault();close.current();}
      if(e.key==='Tab'){const items=[...panel.current.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea,a[href],summary')].filter(el=>el.getClientRects().length);const first=items[0],last=items.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}}
    };document.addEventListener('keydown',fn);return()=>{document.removeEventListener('keydown',fn);if(previous?.isConnected)previous.focus();};
  },[]);
  return <div className="overlay" onMouseDown={e => { if(dismissible&&e.target === e.currentTarget) onClose(); }}><section ref={panel} className={`modal ${wide ? 'wide' : ''} ${side ? 'detail-drawer' : ''} ${className}`} role="dialog" aria-modal="true" aria-label={title}><header className="modal-head"><div><h2>{title}</h2>{description && <p>{description}</p>}</div>{dismissible&&<button className="icon-button" aria-label="关闭弹窗" onClick={onClose}><X size={20}/></button>}</header>{children}</section></div>;
}
function App() {
  const serverCatalogue=api.windowRole==='library';
  const [loading,setLoading]=useState(true);
  const [data,setData] = useState(blank), [mode,setMode] = useState('account'), [collection,setCollection] = useState(TOTAL);
  const [authorSourceId,setAuthorSourceId]=useState('');
  const [nasRestore,setNASRestore]=useState(null);
  const {
    mediaLibrary, independentNAS, catalogueSource, libraryMembership, recordScope, fileRange,
    libraryScope, libraryContent, setLibraryContent, localSort, setLocalSort, sizeSortActive,
    nas, nasScope, nasTab, nasCollection, setNASCollection, nasAuthor, nasAuthorQuery, setNASAuthorQuery,
    setNASOverview, resetNAS, changeNASScope, changeNASTab
  } = useWorkspaceLibrary(api, {data, mode, collection, authorSourceId, onScopeChange:resetScopeResults});
  const [sourceFilter,setSourceFilter]=useState('all'),[manualSourceId,setManualSourceId]=useState(null);
  const searchInput = useSearchInput(serverCatalogue, JSON.stringify([mode, collection, authorSourceId, nasTab, nasCollection, nasAuthor]));
  const {query} = searchInput;
  const [type,setType] = useState('all'), [tags,setTags] = useState([]), [tagMode,setTagMode] = useState('any'), [author,setAuthor] = useState(''), [downloaded,setDownloaded] = useState('all');
  const [page,setPage] = useState(1), pageSize = 20, [selected,setSelected] = useState(new Set());
  const [modal,setModal] = useState(null), [detailId,setDetailId] = useState(null), [toast,setToast] = useState(''), [pending,setPending] = useState(false), [tagPanel,setTagPanel] = useState(false);
  const [downloadPanelState,setDownloadPanelState]=useState(null),[defectPanelState,setDefectPanelState]=useState(null);
  useEffect(()=>{if(modal==='downloads'&&downloadPanelState)setDownloadPanelState(null);if(modal==='defects'&&defectPanelState)setDefectPanelState(null);},[modal,downloadPanelState,defectPanelState]);
  const [link,setLink] = useState(''), [tagInput,setTagInput] = useState('');
  const sources=useWorkspaceSources(api,{
    collections:data.collections, authors:data.authors, mode, collection, authorSourceId,
    setAuthorSourceId, setModal, setData
  });
  const {authorSource,current}=sources;
  const [videoError,setVideoError]=useState(false);
  const {detailCache,cacheDetail}=useDetailCache();
  const [selectedCreator,setSelectedCreator]=useState(null);
  const {creatorMessage,creatorRefreshing,refreshCreators,stopCreators}=useCreatorRefresh(api,{
    detailId,accountId:data.account?.uid,cacheDetail,setData
  });
  const profiles=useMemo(()=>creatorIndex(data.creatorProfiles||[]),[data.creatorProfiles]);
  const [importPreview,setImportPreview]=useState(null);
  const storage=data.storage||{mode:'backup',writable:false},readOnly=!storage.writable;
  const [coverRefresh,setCoverRefresh]=useState(0),[catalogueReload,setCatalogueReload]=useState(0);
  async function refreshCatalogue(){setData(await api.state());setCatalogueReload(n=>n+1);}
  const deletionCoverRevision=useRef('');
  useEffect(()=>{const op=data.scopedDeletion;if(!op?.confirmed||op.running)return;const key=[op.operationId,op.phase,op.processed,op.failed].join(':');if(deletionCoverRevision.current!==key){deletionCoverRevision.current=key;setCoverRefresh(value=>value+1);}},[data.scopedDeletion?.operationId,data.scopedDeletion?.phase,data.scopedDeletion?.running,data.scopedDeletion?.processed,data.scopedDeletion?.failed]);
  useEffect(()=>{if(storage.connected)setCoverRefresh(v=>v+1);},[storage.connected]);
  const coverURL=w=>w.serverMedia?w.serverCoverURL:preview?w.thumbnail:`app-media://cover/${w.id}?revision=${encodeURIComponent(w.localRecord?.hdCover?.key||w.backupRecord?.hdCover?.key||w.backupCover?.sha256||w.backupRecord?.assets?.map(a=>a.sha256).join('-')||'local')}&local=${w.local?1:0}&refresh=${coverRefresh}`;
  async function storageAction(fn){await fn();setData(await api.state());setSelected(new Set());setDetailId(null);setCollection(TOTAL);setModal('settings');}
  const [downloadTab,setDownloadTab]=useState('normal');
  const flatDownloads=useFlatDownloads(api,{
    setModal,setData,
    onStarted(){clearSelection();setBulk(null);setDownloadTab('flat');}
  });
  const [accountMenu,setAccountMenu]=useState(false),[loggingOut,setLoggingOut]=useState(false);
  useEffect(()=>window.cangxia?.onNotice?.(setToast),[]);
  const reads = useWorkspaceReads(api, {
    mode, collector:data.collector, collectionName:current?.name, authorName:authorSource?.name,
    setData, setAccountMenu, setModal, setToast,
    onAuthor:id=>{setAuthorSourceId(id);changeMode('author');}
  });
  const {
    readLaunch, stoppingRead, readSummary, progress, liveCollection, stopDisabled,
    stopReading, openCollections, addAuthor
  }=reads;
  const workScroll=useRef(null);
  const [repairReport,setRepairReport]=useState(null),[defectReport,setDefectReport]=useState(null);
  const [coverPlan,setCoverPlan]=useState(null);
  const [downloadPlan,setDownloadPlan]=useState(null);
  async function prepareDownloads(ids){const report=await api.previewDownloads(ids);setDownloadPlan({ids:[...ids],...report});setModal('downloadSelection');}
  async function submitDownloads(scope){if(serverCatalogue&&scope==='repair'){const run=await api.checkRepairs(downloadPlan.selection??downloadPlan.ids);setCheckId(run.id);setDetailId(null);setModal('serverChecks');return;}const result=downloadPlan.selection?await api.catalogueAction(scope==='missing'?'download-missing':'download',{...downloadPlan.selection,...(downloadPlan.previewId?{previewId:downloadPlan.previewId}:{})}):await api.download(downloadPlan.ids,{source:'douyin',scope,revision:downloadPlan.revision,previewId:downloadPlan.previewId});if(serverCatalogue){catalogue.clear();setData(await api.state());}setSelected(new Set());setModal(null);setDownloadPlan(null);setToast(result?.batchId?`已受理 ${result.accepted} 个作品，可在「下载管理 → 下载记录」查看入队进度`:`新加入 ${result?.queued||0} 个下载任务${result?.unavailable?`，跳过 ${result.unavailable} 个已失效作品`:''}${result?.existing?`，${result.existing} 个已在队列`:''}${result?.removed?`；已移除 ${result.removed} 个本次无需下载的旧任务`:''}`);}
  const [scopedRequest,setScopedRequest]=useState(null),[deletionNoticeDismissed,setDeletionNoticeDismissed]=useState(false);
  function prepareNASAction(ids){setDetailId(null);setScopedRequest({ids:[...ids],source:collection,records:false,files:true,target:'nas'});setModal('scopedDelete');}
  async function deletionStarted(){const next=await api.state();setData(next);setSelected(new Set());setDetailId(null);setModal(next.scopedDeletion&&(next.scopedDeletion.running||scopedRequest.files)?'scopedProgress':null);}
  function prepareCoverRepair(ids){if(serverCatalogue){act(async()=>{const report=await api.previewDownloads(ids);setCoverPlan({ids,skipped:0,revision:report.revision});setModal('coverRepair');});return;}const requested=new Set(ids),chosen=data.works.filter(w=>requested.has(w.id)),eligible=chosen.filter(w=>w.type==='video'&&w.localRecord?.assets.some(a=>a.key==='video'&&a.exists));setCoverPlan({ids:eligible.map(w=>w.id),skipped:chosen.length-eligible.length});setModal('coverRepair');}
  async function startCoverRepair(){const result=await api.repairVideoCover(coverPlan.ids,coverPlan.revision);setData(await api.state());setSelected(new Set());setDetailId(null);setDownloadTab('normal');setModal('downloads');setToast(result?.batchId?`已受理 ${result.accepted} 个作品，可在「下载管理 → 下载记录」查看入队进度`:`已加入 ${result?.queued??coverPlan.ids.length} 个高清图补齐任务，可在下载管理暂停或取消`);}
  useEffect(()=>{if(data.localRemoval?.running||data.localRemoval?.phase==='interrupted')setModal('localRemoval');},[data.localRemoval?.running,data.localRemoval?.phase]);
  const defectWasRunning=useRef(false);
  useEffect(()=>{if(defectWasRunning.current&&!data.defectRepair?.running)setCoverRefresh(v=>v+1);defectWasRunning.current=!!data.defectRepair?.running;},[data.defectRepair?.running]);
  const [recoveredCover,setRecoveredCover]=useState(null);
  const [checkId,setCheckId]=useState(null),[checkReturn,setCheckReturn]=useState(null),failedCovers=useRef(new Map());
  const coverStatus=React.useCallback((work, failed, force = false)=>{
    if (!serverCatalogue) {
      void api.reportCoverStatus?.(work.id, failed).catch(() => {});
      return;
    }
    if (!work.mediaCover) return;
    const { resourceId, version } = work.mediaCover,
      key = JSON.stringify([resourceId, version]);
    const prior = failedCovers.current.get(work.id);
    if (!force) {
      if (prior?.key === key && prior.failed === failed) return;
      if (!failed && !work.coverFailed && !prior?.failed) return;
      if (failed && !prior && work.coverFailureVersion === key) return;
    }
    const entry = { key, failed };
    const reported = Promise.resolve(prior?.done)
      .then(() => api.reportCoverStatus(work.id, failed, { resourceId, version }));
    entry.done = reported.catch(() => {
      if (failedCovers.current.get(work.id) === entry) failedCovers.current.delete(work.id);
    });
    failedCovers.current.set(work.id, entry);
    if (force) return reported.then(result=>{
      setRecoveredCover({url:work.serverCoverURL,resourceId,version});
      return result;
    });
  },[serverCatalogue]);
  async function openDefects(){if(serverCatalogue){setDetailId(null);setCheckId(null);setCheckReturn(null);setModal('serverChecks');return;}setDetailId(null);setModal('defects');setDefectReport(await api.defectOverview());}
  async function scanDefects(input){setDefectReport(await api.inspectDefects(input===undefined?{}:Array.isArray(input)?{ids:input}:{selection:input}));setData(await api.state());}
  async function startDefects(ids){await api.startDefectRepair(ids);setData(await api.state());setCoverRefresh(v=>v+1);}
  async function requestDelete(ids,kind,source=mode==='author'?'author:'+authorSourceId:collection){
    if(serverCatalogue)return removals.detail(ids,kind,source);
    setDetailId(null);setScopedRequest({ids:[...ids],source,records:kind==='records',files:kind==='local',target:'local'});setModal('scopedDelete');}
  async function checkRepair(ids){setRepairReport({running:true,phase:'checking',total:ids.length,checked:0,complete:0,missing:0,errors:0,items:[]});setModal('repair');try{setRepairReport(await api.checkRepairs(ids));}catch(error){setRepairReport({running:false,phase:'failed',message:error.message,total:ids.length,checked:0,complete:0,missing:0,errors:0,items:[]});throw error;}}
  async function startRepair(){const input=repairReport.token||repairReport.items.filter(i=>i.status==='missing').map(i=>i.id);setRepairReport(old=>({...old,running:true,phase:'confirming',checked:0,total:old.missing,message:'正在后台重新确认缺失文件'}));try{const report=await api.startRepairs(input);setRepairReport(report);if(report.started){setModal(null);setToast(`已开始补齐 ${report.started} 个作品，仅处理缺失内容`);}else setToast(report.phase==='cancelled'?'已停止检查，未添加补齐任务':report.errors?'部分作品无法检查，未开始补齐':'文件已完整，无需补齐，未添加下载任务');}catch(error){setRepairReport(old=>({...old,running:false,phase:'failed',message:error.message}));throw error;}}

  const [myTags,setMyTags]=useState([]),[myTagMode,setMyTagMode]=useState('any');
  useEffect(()=>setVideoError(false),[detailId]);
  useEffect(()=>window.cangxia?.onExitRequested?.(()=>setModal('exitBackup')),[]);
  useWorkspaceStartup(api,setData,setLoading,setToast,
    preview && import.meta.env.DEV && new URLSearchParams(location.search).get('fixture')==='1'
      ? ()=>fetch('/__test__/snapshot').then(r=>r.json()) : undefined);
  useEffect(()=>{if(data.needsFullState)api.state().then(setData).catch(e=>setToast(e.message));},[data.needsFullState]);
  useEffect(()=>{if(modal!=='login'||preview||api.windowRole==='library')return;api.startQrLogin().catch(e=>setToast(e.message));return()=>{api.cancelQrLogin().catch(()=>{});};},[modal]);
  useEffect(()=>{if(modal==='login'&&data.qr?.phase==='success'){setModal(null);setToast('登录成功，可以同步收藏');}},[modal,data.qr?.phase]);
  useEffect(() => { if (!toast) return; const t = setTimeout(()=>setToast(''),6500); return()=>clearTimeout(t); },[toast]);
  useEffect(()=>{setPage(1);setSelected(new Set());},[mode,collection,authorSourceId,nasTab,nasCollection,nasAuthor,query,type,tags,tagMode,myTags,myTagMode,author,downloaded,sourceFilter,pageSize,localSort,libraryContent]);
  useEffect(()=>{if(mode==='account'&&collection!==TOTAL&&data.collections.find(c=>c.id===collection)?.remoteMissing&&!data.collections.find(c=>c.id===collection)?.historical)setCollection(TOTAL);},[data.collections,mode,collection]);
  const actionInFlight=useRef(false);
  async function act(fn, success) { if(actionInFlight.current)return;actionInFlight.current=true;setPending(true); try { const result=await fn(); if(success)setToast(success); return result; } catch(e){setToast(e.message); return undefined;} finally{actionInFlight.current=false;setPending(false);} }
  async function refreshSourceDetail(id) {
    const work = await api.workDetail(id);
    if (!work) return;
    cacheDetail(id, work);
    if (serverCatalogue) {
      // Server cards come from the paged catalogue. Refresh its scope too:
      // a new verdict may remove the work from the current filter.
      await refreshCatalogue();
      return;
    }
    setData(old=>({...old,works:old.works.map(w=>w.id===id?{...w,remoteState:work.remoteState,sourceStatus:work.sourceStatus,sourceAttempt:work.sourceAttempt}:w)}));
  }
  async function checkWorkSource(id){setSourceProbe(null);const result=await api.checkSource(id);await refreshSourceDetail(id);setToast(({available:'原作品可访问，可手动重试下载',unavailable:'已确认原作品失效，停止自动补齐',unknown:'暂无法确认原作品状态'}[result?.state]||'原作品状态核验完成')+(result?.reason?' · '+result.reason:'')+(result?.preservedUnavailable?'；此前失效标记保留':''));}
  async function verifySources(input){await api.verifySources(input);setData(await api.state());setModal('defects');}
  const catalogueOptions={source:catalogueSource,sort:sizeSortActive?localSort:'original',filter:{content:mediaLibrary?libraryContent:'all',query,type,tags,tagMode,localTags:myTags,localTagMode:myTagMode,author,downloaded,source:sourceFilter}};
  const catalogue=useCatalogue(api,serverCatalogue&&!searchInput.pending&&!loading,catalogueOptions,page,data.libraryRevision,setToast,catalogueReload,[mode,data.account?.uid]);
  useWorkspaceReady(api,loading,serverCatalogue&&!!catalogue.report);
  const report=catalogue.report ?? (liveCollection || catalogue.pending ? catalogue.previousPage : null);
  const byId = useMemo(()=>new Map((serverCatalogue?report?.items||[]:data.works).map(w=>[w.id,w])),[serverCatalogue,report,data.works]);
  const {
    panelReturn, detailDeletionSource, showDetail, openStoredDetail, closeStoredDetail, openLink, invalidateDetail
  }=useStoredDetails(api,{
    mode, collection, authorSourceId, modal, downloadTab, detailId, data, detailCache, byId,
    memberSource:libraryMembership ? (nasAuthor ? 'author:'+nasAuthor : nasCollection) : undefined,
    cacheDetail, setData, setToast, setModal, setDetailId, onClose:()=>setTagInput(''),
    onReturn(target){
      if(target.panel==='serverChecks'){
        setCheckId(target.run);
        setCheckReturn(target);
      }else if(target.panel==='downloads'){
        setDownloadPanelState(target);
        setDownloadTab('normal');
      }else if(target.panel==='defects'){
        setDefectPanelState(target);
      }
      setModal(target.panel);
    }
  });
  const [sourceProbe, setSourceProbe] = useFailedDownloadCheck(api, {
    enabled: serverCatalogue, detailId, panelReturn, work: detailCache[detailId], cacheDetail
  });
  const {viewerId,setViewerId,viewerIndex,viewerTotal,browse,navigateWork}=useWorkspaceViewer(api,{
    report, byId, libraryRevision:data.libraryRevision, catalogueOptions, detailId, modal,
    pageSize, cacheDetail, setPage, setToast
  });
  useEffect(()=>{document.body.style.overflow=modal||detailId||viewerId?'hidden':'';return()=>{document.body.style.overflow='';};},[modal,detailId,viewerId]);
  useWorkspacePolling(api, {
    enabled: serverCatalogue && !readLaunch,
    modal, detailId, viewerId, queue: data.queue
  }, setData);
  const source = useMemo(()=>{
    if(mode==='author')return (data.authorMembers?.[authorSourceId]||[]).map(id=>byId.get(id)).filter(Boolean);
    const order=(mode!=='account'?(data.localMembers||data.members):data.members)[collection] || [];
    if(mode==='backup')return nasWorks(nas,nasTab,{collection:nasCollection,author:nasAuthor});
    if(mode==='account') return order.map(id=>byId.get(id)).filter(Boolean);
    const listed=order.map(id=>byId.get(id)).filter(w=>w?.local);
    const included=new Set(order);
    const archived=data.works.filter(w=>w.local&&!included.has(w.id)&&(collection===TOTAL||w.localRecord?.collectionId===collection));
    return [...listed,...archived];
  },[data.works,data.members,data.localMembers,data.authorMembers,authorSourceId,mode,collection,byId,nas,nasTab,nasCollection,nasAuthor]);
  const [filterResult,setFilterResult]=useState(null),filterRequest=useRef(0);
  const sourceIds=useMemo(()=>source.map(w=>w.id),[source]),sourceKey=useMemo(()=>sourceIds.join(','),[sourceIds]);
  const hasFilters=(mediaLibrary&&libraryContent!=='all')||!!query.trim()||type!=='all'||tags.length>0||myTags.length>0||!!author||downloaded!=='all'||sourceFilter!=='all';
  const indexedFilter=!serverCatalogue&&!!api.filterWorks&&source.some(w=>w.light)&&(hasFilters||sizeSortActive);
  const filterKey=JSON.stringify([sourceKey,data.contentRevision,downloaded==='all'&&!sizeSortActive?0:data.libraryRevision,query,type,tags,tagMode,myTags,myTagMode,author,downloaded,sourceFilter,sizeSortActive?localSort:'original']);
  useEffect(()=>{if(!indexedFilter)return;const request=++filterRequest.current;api.filterWorks(sourceIds,{query,type,tags,tagMode,localTags:myTags,localTagMode:myTagMode,author,downloaded,source:sourceFilter,sort:sizeSortActive?localSort:'original'}).then(result=>{if(request===filterRequest.current)setFilterResult({key:filterKey,ids:[...new Set(result.ids)]});}).catch(error=>{if(request===filterRequest.current){setToast(error.message);setFilterResult({key:filterKey,ids:[]});}});return()=>{filterRequest.current++;};},[indexedFilter,filterKey]);
  const filterPending=searchInput.pending||catalogue.pending||indexedFilter&&filterResult?.key!==filterKey;
  const filtered=useMemo(()=>{if(indexedFilter){if(filterPending)return [];const allowed=new Set(sourceIds);return filterResult.ids.filter(id=>allowed.has(id)).map(id=>byId.get(id)).filter(Boolean);}const result=hasFilters?selectWorks(source,{query,type,tags,tagMode,localTags:myTags,localTagMode:myTagMode,author,downloaded,source:sourceFilter,creators:profiles}):source;return sizeSortActive?orderLocalWorks(result,localSort):result;},[source,sourceIds,byId,indexedFilter,filterPending,filterResult,hasFilters,query,type,tags,tagMode,myTags,myTagMode,author,downloaded,sourceFilter,profiles,sizeSortActive,localSort]);
  const resultCount=serverCatalogue?report?.total??0:filtered.length;
  const pages=serverCatalogue?report?.pages??1:Math.max(1,Math.ceil(filtered.length/pageSize)); const actualPage=serverCatalogue?report?.page??page:Math.min(page,pages);
  useEffect(()=>{workScroll.current?.scrollTo({top:0,behavior:'instant'});},[actualPage,mode,collection,nasTab,nasCollection,nasAuthor,query,type,tags,myTags,author,downloaded,sourceFilter,localSort]);
  const visible=serverCatalogue?report?.items??[]:filtered.slice((actualPage-1)*pageSize,actualPage*pageSize);
  const {locateReadWork,locatedWork}=useReadLocation(api,{
    data,byId,modal,mode,collection,authorSourceId,hasFilters,filtered,page,pageSize,
    report:catalogue.report,catalogueError:catalogue.error,workScroll,setPage,setToast,setData,setCatalogueReload,
    open(next,scope){
      changeMode(next);
      if(next==='author')setAuthorSourceId(scope);else setCollection(scope);
      if(!serverCatalogue){setSelected(new Set());setDetailId(null);setViewerId(null);}
      setModal(null);
    }
  });
  const pendingMembers=new Set((mode!=='account'?(data.localPendingMembers||data.pendingMembers):data.pendingMembers)?.[collection]||[]), currentMembers=new Set((mode!=='account'?(data.localMembers||data.members):data.members)[collection]||[]);
  const groupFor=w=>serverCatalogue?'ordered':mode==='author'||mode==='backup'||sizeSortActive?'ordered':!currentMembers.has(w.id)?'archive':pendingMembers.has(w.id)?'pending':'ordered';
  const allTags=useMemo(()=>[...new Set(source.flatMap(w=>w.tags||[]))].sort((a,b)=>a.localeCompare(b,'zh-CN')),[source]);
  const allMyTags=useMemo(()=>[...new Set(data.works.flatMap(w=>w.localTags||[]))].sort((a,b)=>a.localeCompare(b,'zh-CN')),[data.works]);
  const viewer=detailCache[viewerId]||byId.get(viewerId);
  function filterTag(tag,custom=false){const set=custom?setMyTags:setTags;set(old=>old.includes(tag)?old:[...old,tag]);setDetailId(null);setViewerId(null);setModal(null);}
  async function logout(pause=false){setAccountMenu(false);setLoggingOut(true);try{const result=await api.logout(pause);if(result.needsPause){setModal('logoutConfirm');return;}if(api.windowRole==='library')setData(result);else setData(old=>({...old,collector:result.collector,queue:result.queue,flatQueue:result.flatQueue}));setModal(null);setToast('已退出登录，本地资料和进度已保留');}finally{setLoggingOut(false);}}

  function chooseAuthor(id){changeMode('author');setAuthorSourceId(id);}
  const authors=useMemo(()=>[...new Map(source.flatMap(w=>workCreators(w,profiles)).filter(a=>creatorKey(a)).map(a=>[creatorKey(a),a.nickname])).entries()],[source,profiles]);
  const authorLabel=authors.find(([id])=>id===author)?.[1]||(selectedCreator&&(selectedCreator.choiceKey||creatorKey(selectedCreator))===author?selectedCreator.nickname:author||'所有作者');
  function filterCreator(person){changeMode('account');setCollection(TOTAL);setAuthor(creatorKey(person));setSelectedCreator(person);setSelected(new Set());setPage(1);setDetailId(null);setViewerId(null);setModal(null);}
  const detail=(detailCache[detailId]||byId.get(detailId)); const added=data.collections.filter(c=>c.added && c.id!==TOTAL && (mode==='local'||!c.remoteMissing||c.historical));
  const activeJobs=data.queue.jobs.filter(j=>['running','waiting'].includes(j.state)),activeJobCount=data.queue.summary?(data.queue.counts?.running||0)+(data.queue.counts?.waiting||0):activeJobs.length;
  const totalLocal=serverCatalogue?data.mediaCount??0:data.works.filter(w=>w.local).length;
  const totalBackup=data.works.filter(w=>w.backedUp).length;
  const totalBytes=(data.audioQueue?.stats?.bytes||0)+data.works.reduce((n,w)=>n+(w.localBytes??(w.localRecord?.assets||[]).filter(a=>a.exists).reduce((s,a)=>s+(a.size||0),0)),0);
  function toggle(id) { if(serverCatalogue){catalogue.mark([id],!catalogue.has(id));return;}setSelected(old=>{const n=new Set(old);n.has(id)?n.delete(id):n.add(id);return n;}); }
  function changeMode(next) {
    if(serverCatalogue)setViewerId(null);
    setMode(next);
    setSelectedCreator(null);
    resetNAS();
    setCollection(TOTAL);
    searchInput.clear();
    setTags([]);setMyTags([]);setType('all');setAuthor('');setDownloaded('all');setSourceFilter('all');
  }
  function resetScopeResults() {
    setPage(1);
    setSelected(new Set());
    setDetailId(null);
    setViewerId(null);
    clearResultFilters();
  }
  function clearFilters(){setLibraryContent('all');clearResultFilters();}
  function clearResultFilters(){setSourceFilter('all');searchInput.clear();setType('all');setTags([]);setMyTags([]);setAuthor('');setDownloaded('all');}
  const filteredIdSet=new Set(filtered.map(w=>w.id));
  const selectedIds=[...selected].filter(id=>filteredIdSet.has(id));
  const selectedCount=serverCatalogue?catalogue.count:selectedIds.length;
  const cardActions=useCardActions(serverCatalogue,{browse:id=>browse(id,filtered),showDetail,toggle,filterTag});
  const isSelected=id=>serverCatalogue?catalogue.has(id):selected.has(id);
  const clearSelection=()=>{catalogue.clear();setSelected(new Set());};
  const [bulk,setBulk]=useState(null);
  const removals=useServerRemovals(api,{
    modal,detailId,mode,account:data.account?.uid,recordScope,catalogueSource,catalogueOptions,
    report:catalogue.report,setModal,setDetailId,clearSelection,refreshCatalogue,setToast
  });
  async function prepareBulk(action){
    const selection=catalogue.selection;
    if(!selection)return;
    if(action==='移除当前来源归属')return removals.preview('membership',selection);
    if(action==='移除作品记录')return removals.preview('records',selection);
    if(action==='删除 NAS 文件')return removals.preview('files',selection);
    if(action==='下载所选作品'){
      const report=await api.previewDownloadSelection({...selection,admissionPreview:true});
      if(report.selected){setDownloadPlan({...report,selection:{...selection,confirmedCount:report.selected}});setModal('downloadSelection');}
      return;
    }
    const {count}=await api.resolveSelection(selection);
    if(count && action==='单独下载'){
      flatDownloads.open({...selection,confirmedCount:count});return;
    }
    if(count){setBulk({action,selection:{...selection,confirmedCount:count},count});setModal('catalogueBulk');}
  }
  async function submitBulk(){
    const actions={'下载所选作品':'download','单独下载':'flat-download','补齐高清图':'repair-cover','图文配乐':'audio','检查并补齐':'repair'};
    if(bulk.action==='检查并补齐'){const run=await api.checkRepairs(bulk.selection);setCheckId(run.id);setModal('serverChecks');clearSelection();return;}
    const result=await api.catalogueAction(actions[bulk.action],bulk.selection);
    if(result.batchId)setToast(`已受理 ${result.accepted} 个作品，可在「下载管理 → 下载记录」查看入队进度`);else if(actions[bulk.action]==='repair-cover')setToast(`已加入 ${result.queued} 个高清图补齐任务，可在下载管理查看结果`);
    clearSelection();setBulk(null);setModal(null);setData(await api.state());
  }
  const busy=pending || data.scopedDeletion?.running || data.deletionResolution?.running || data.repairCheck?.running || creatorRefreshing || data.nasRemoval?.running || data.localRemoval?.running || data.collector.busy || data.defectRepair?.running || readOnly;
  const deleteBusy=pending||data.collector.busy||creatorRefreshing||data.defectRepair?.running||data.repairCheck?.running||data.localRemoval?.running||data.nasRemoval?.running||data.scopedDeletion?.running||data.deletionResolution?.running;
  const nasBlocked=pending||storage.syncing||data.queue.running||data.flatQueue?.running||data.collector.busy||data.defectRepair?.running||data.localRemoval?.running||data.nasRemoval?.running;
  if(loading)return <div className="library-loading" role="status"><Archive size={38}/><h2>正在加载本地资料</h2><p>收藏和下载记录保留在原位置</p><LoaderCircle className="spin" size={19}/></div>;
  return <div className={`app-shell ${mediaLibrary?'nas-view server-library':mode==='backup'?'nas-view':''}`}>
    <aside className="sidebar" inert={liveCollection}>
      <div className="brand"><div className="brand-mark"><Archive size={25} strokeWidth={2}/></div><div><strong>藏匣<span>{serverCatalogue?' 服务版':' 备份版'}</span></strong><small>把喜欢的，好好收藏</small></div></div>
      <div className="nav-label">我的资料库</div>
      <nav className="main-nav" aria-label="资料库切换">
        <button className={mode==='account'?'active':''} onClick={()=>changeMode('account')}><Cloud size={19}/><span>账号收藏</span>{mode==='account'&&<span className="active-dot"/>}</button>
        <button className={mode==='author'?'active':''} onClick={()=>changeMode('author')}><Users size={19}/><span>作者作品</span><small>{(data.authors||[]).length||''}</small></button>
        <button className={mode==='local'?'active':''} onClick={()=>changeMode('local')}><HardDrive size={19}/><span>{serverCatalogue?'NAS 媒体库':'本地媒体库'}</span><small>{fmt(serverCatalogue?data.libraryOverview?.counts.all:totalLocal)}</small></button>
        {!serverCatalogue&&<button className={mode==='backup'?'active':''} onClick={()=>changeMode('backup')}><Cloud size={19}/><span>NAS 备份</span><small>{fmt(totalBackup)}</small></button>}
      </nav>
      <div className="sidebar-divider"/>
      {mediaLibrary?<NASCatalogueSidebar key={nasTab} mediaLibrary api={api} tab={nasTab} overview={data.libraryOverview} collection={nasCollection} author={nasAuthor} revision={data.libraryRevision} onCollection={(id,name)=>changeNASScope('collection',id,'',name)} onAuthor={(id,name)=>changeNASScope('author','',id,name)}/>:mode==='backup'&&independentNAS?<NASCatalogueSidebar api={api} tab={nasTab} overview={nas} collection={nasCollection} author={nasAuthor} revision={data.nasCatalogue?.revision} onCollection={id=>changeNASScope('collection',id)} onAuthor={id=>changeNASScope('author','',id)}/>:mode==='backup'?<NASSidebar tab={nasTab} library={nas} collection={nasCollection} author={nasAuthor} query={nasAuthorQuery} setQuery={setNASAuthorQuery} onCollection={id=>changeNASScope('collection',id)} onAuthor={id=>changeNASScope('author','',id)}/>:mode==='author'?<><div className="collection-heading"><span>已添加作者</span><button aria-label="添加作者" onClick={()=>setModal('addAuthor')}><Plus size={16}/></button></div><div className="author-nav-list">{(data.authors||[]).map(a=><button key={a.id} className={`collection-nav ${a.id===authorSourceId?'chosen':''}`} onClick={()=>chooseAuthor(a.id)} title={`${a.name} · ${a.uniqueId||a.uid}`}><Users size={17}/><span>{a.name}</span><small>{fmt(a.count)}</small></button>)}{!data.authors?.length&&<div className="folder-hint"><Users size={24}/><p>添加一个作者<br/>挑选喜欢的作品</p><button onClick={()=>setModal('addAuthor')}>添加作者 <Plus size={13}/></button></div>}</div></>:<>
      <button className={`collection-nav ${collection===TOTAL?'chosen':''}`} onClick={()=>setCollection(TOTAL)}><Heart size={18}/><span>{serverCatalogue?'总收藏':'收藏'}</span><small>{fmt(serverCatalogue?(liveCollection&&collection===TOTAL&&report?report.stats.total:data.collections[0]?.count):mode==='local'?totalLocal:mode==='backup'?totalBackup:(data.members[TOTAL]?.length||0))}</small></button>
      <div className="collection-heading"><span>自建收藏夹</span>{mode==='account'&&<button className="collection-batch-launch" aria-label="同步全部自建收藏夹" title="同步藏匣已添加的自建收藏夹" disabled={busy||!data.collector.connected||!data.collections.some(c=>c.added&&c.id!==TOTAL&&!c.remoteMissing)} onClick={()=>setModal('collectionBatchSetup')}><RefreshCw size={12}/>同步全部</button>}<button title="添加收藏夹" aria-label="添加收藏夹" onClick={openCollections}><Plus size={16}/></button></div>
      <div className="collection-list">
        {added.map(c=><button key={c.id} className={`collection-nav ${collection===c.id?'chosen':''}`} onClick={()=>setCollection(c.id)} title={c.name}><Folder size={17}/><span>{c.name}</span><small>{fmt(serverCatalogue?(liveCollection&&collection===c.id&&report?report.stats.total:c.savedCount||0):mode==='local'?data.works.filter(w=>w.local&&w.localRecord.collectionId===c.id).length:(data.members[c.id]?.length||0))}</small></button>)}
        {!added.length&&<div className="folder-hint"><div className="folder-hint-icon"><FolderHeart size={23}/></div><p>让每一份喜欢<br/>都有自己的位置</p><button onClick={openCollections}>添加收藏夹 <Plus size={13}/></button></div>}
      </div>
      </>}
      <button className="downloads-nav" onClick={()=>{setDownloadTab(data.flatQueue?.batches?.length?'flat':'normal');setModal('downloads');}}><ArrowDownToLine size={18}/><span>下载管理</span>{activeJobCount>0&&<b>{activeJobCount}</b>}</button>
      {serverCatalogue?<div className="storage-card"><div className="storage-title"><HardDrive size={16}/><span>NAS 资料库</span><span className="local-dot"/></div><span>{fmt(totalLocal)} 个作品有媒体文件</span><button className="storage-settings" onClick={()=>setModal('settings')}>连接设置<ChevronRight size={13}/></button></div>:<div className="storage-card"><div className="storage-title"><HardDrive size={16}/><span>本机存储</span><span className="local-dot"/></div><StorageSize api={api} root={data.root} estimatedBytes={totalBytes} works={totalLocal} scan={storage.directorySize} disabled={data.collector.busy} onError={setToast} onChange={value=>setData(old=>old.root!==value.root?old:{...old,storage:{...old.storage,directorySize:value}})}/><button className="root-path" title={data.root} onClick={()=>act(()=>api.openRoot())}>{data.root}<FolderOpen size={13}/></button><button className="storage-settings" onClick={()=>setModal('settings')}>存储设置<ChevronRight size={13}/></button></div>}
      <button className="sidebar-footer read-log-nav" onClick={()=>setModal('readLogs')}><ListChecks size={14}/>读取日志</button>
    </aside>
    <main className="main-content">
      <header className="topbar"><div className="breadcrumb">我的资料库 <ChevronRight size={13}/><span>{mode==='author'?'作者主页':mode==='account'?'账号收藏':mode==='backup'?'NAS 备份':serverCatalogue?'NAS 媒体库':'本地媒体库'}</span></div><div className="top-actions">{api.windowRole==='library'&&<SessionHandoff api={api}/>} {preview&&<span className="preview-badge">浏览器界面预览</span>}{api.windowRole!=='library'&&<BackupStatus storage={storage} onOpen={()=>setModal('settings')}/>}{storage.deletionPending>0&&<button className="button secondary" aria-label="查看 NAS 删除待处理" onClick={()=>setModal('deletionPending')}>删除待处理 {storage.deletionPending}</button>}{data.scopedDeletion&&!['prepared','preparing','cancelled'].includes(data.scopedDeletion.phase)&&<button className="text-button" onClick={()=>setModal('scopedProgress')}>{data.scopedDeletion.running?'正在删除':'删除处理记录'}</button>}<VolumeControl/><button className="icon-button" aria-label="设置" onClick={()=>setModal('settings')}><Settings size={19}/></button><button className="icon-button" aria-label="使用帮助" onClick={()=>setModal('help')}><CircleHelp size={19}/></button><span className="top-divider"/><div className="account-controls"><button className="account-button" disabled={pending||data.sourceRecovering} aria-expanded={accountMenu} onClick={()=>data.collector.connected||data.collector.needsLogin||data.collector.logoutIncomplete?setAccountMenu(!accountMenu):setModal('login')}><span className="avatar">{data.collector.connected?(data.account?.nickname?.slice(0,1)||'抖'):<Cloud size={17}/>}</span><span>{data.collector.connected?(data.account?.nickname||'抖音已连接'):data.sourceRecovering?'正在核验抖音账号…':'连接抖音账号'}</span><ChevronDown size={14}/></button>{accountMenu&&<><button className="account-dismiss" aria-label="关闭账号菜单" onClick={()=>setAccountMenu(false)}/><div className="account-menu" role="menu"><strong>{data.account?.nickname||'抖音账号'}</strong><small>退出后，本地资料仍会保留</small>{!data.collector.connected&&<button role="menuitem" onClick={()=>{setAccountMenu(false);setModal('login');}}><Cloud size={16}/>登录原账号</button>}<button role="menuitem" onClick={()=>act(()=>logout())}><LogOut size={16}/>{data.collector.logoutIncomplete?'重试清理登录信息':'退出登录'}</button></div></>}</div></div></header>
      <div className="workspace" inert={liveCollection}>
        {storage.deletionPending>0&&!deletionNoticeDismissed&&<div className="deletion-notice"><span>NAS 中有 {storage.deletionPending} 个作品的对应内容已删除，本机仍保留。</span><button className="text-button" onClick={()=>setModal('deletionPending')}>查看并处理</button><button className="text-button" onClick={()=>setDeletionNoticeDismissed(true)}>稍后</button></div>}<section className="page-heading"><div><div className="eyebrow">{mode==='account'?'你的喜欢，都在这里':'留住每一个喜欢的瞬间'}</div><h1>{mediaLibrary?'NAS 媒体库':mode==='backup'?'NAS 备份':current?.name || '收藏'}<span className={`mode-badge ${mode}`}>{mode==='account'?<Cloud size={12}/>:<HardDrive size={12}/>} {mode==='author'?'作者主页':mode==='account'?'账号收藏':mode==='backup'?'NAS 备份':serverCatalogue?'NAS 保存':'本地保存'}</span></h1><p>{serverCatalogue?(mediaLibrary?'浏览读取记录与已保存的 NAS 文件。':mode==='author'?'按作者主页读取顺序浏览作品。':'按所选收藏来源的顺序浏览作品。'):mode==='author'?'独立读取作者主页，选择喜欢的作品保存并备份。':mode==='account'?'读取收藏后保存到本机，NAS 在后台同步。':mode==='backup'?'查看、恢复和管理已经保存到 NAS 的作品。':'本机已有的媒体可以直接浏览，清理本机文件会保留 NAS 备份。'}</p></div><div className="heading-actions">{data.nasRemoval?.phase==='paused'&&data.nasRemoval.processed<data.nasRemoval.total&&<button className="button secondary" onClick={()=>setModal('nasProgress')}>NAS 操作进度</button>}{mode!=='backup'&&<button className="button secondary" disabled={pending} onClick={()=>act(openDefects)}><RefreshCw size={16}/>检查与补齐</button>}{mode==='author'?<><button className="button secondary" disabled={busy} onClick={()=>setModal('addAuthor')}><Plus size={16}/>添加作者</button><button className="button primary" disabled={busy||data.sourceRecovering||!authorSource} onClick={()=>setModal('authorRead')}><RefreshCw size={16}/>读取作者作品</button></>:mode==='account'?<><button className="button secondary" disabled={busy} onClick={()=>setModal('link')}><Link size={16}/>作品链接</button><button className="button primary" disabled={pending||readOnly||data.sourceRecovering} onClick={()=>data.collector.busy?act(()=>api.stopSync()):setModal('sync')}>{data.collector.busy?<StopCircle size={16}/>:<RefreshCw size={16}/>} {data.collector.busy?'停止读取':'同步收藏'}</button></> :mode==='backup'?<><button className="button secondary" aria-label="NAS 页面删除待处理" onClick={()=>setModal('deletionPending')}>删除待处理{storage.deletionPending?' · '+storage.deletionPending:''}</button><button className="button secondary" disabled={nasBlocked} onClick={()=>storage.config?.url?act(async()=>setData(await api.checkBackup()),'NAS 状态已更新'):setModal('settings')}><RefreshCw size={16}/>重新检查</button><button className="button primary" disabled={nasBlocked||readOnly} onClick={()=>act(async()=>setData(await api.syncBackup()),'NAS 同步已完成')}><Cloud size={16}/>立即同步</button></>:serverCatalogue?<button className="button secondary" disabled={pending} onClick={()=>act(refreshCatalogue,'资料库已刷新')}><RefreshCw size={16}/>刷新资料库</button>:<><button className="button secondary" onClick={()=>act(async()=>{setData(await api.refreshFiles());setCoverRefresh(v=>v+1);},'本地文件状态已更新')}><RefreshCw size={16}/>刷新文件状态</button><button className="button primary" onClick={()=>act(()=>api.openRoot())}><FolderOpen size={16}/>打开保存目录</button></>}</div></section>
        {(mode==='backup'||mediaLibrary)&&<NASTabs mediaLibrary={mediaLibrary} tab={nasTab} library={mediaLibrary?(data.libraryOverview||{counts:{}}):nas} onChange={changeNASTab}/>}
        {mode==='backup'&&independentNAS?<NASCataloguePanel api={api} Modal={Modal} tab={nasTab} collection={nasCollection} author={nasAuthor} storage={storage} state={data.nasCatalogue} localRevision={data.contentRevision+':'+data.deletionRevision} onOverview={setNASOverview} onDetail={id=>act(async()=>{const work=await api.nasCatalogueWork(id);cacheDetail(id,work);setDetailId(id);setModal(null);})} onDelete={request=>{setScopedRequest(request);setModal('scopedDelete');}} onState={()=>api.state().then(setData)} onError={setToast}/>:<>
        <div className="collection-summary"><div className="summary-values">{mediaLibrary&&<strong className="nas-scope-title">{libraryScope}</strong>}{mode==='backup'&&<strong className="nas-scope-title" title={nasScope}>{nasScope}</strong>}<span><b>{fmt(serverCatalogue?report?.stats.total??0:source.length)}</b> 个作品</span><i/><span><Film size={14}/>{fmt(serverCatalogue?report?.stats.videos??0:source.filter(w=>w.type==='video').length)} 视频</span><span><ImageIcon size={14}/>{fmt(serverCatalogue?report?.stats.images??0:source.filter(w=>w.type==='images').length)} 图文</span></div><div className={`sync-note ${data.collector.phase==='attention'||data.collector.phase==='error'?'warning':''}`}>{data.collector.busy?<LoaderCircle className="spin" size={13}/>:<span className="status-dot"/>}<span>{mode==='backup'?'当前列表仅包含 NAS 已备份媒体':mode==='local'?serverCatalogue?'已连接 NAS 媒体库':'离线可用 · 手动删除前一直保留':data.collector.message}</span>{mode!=='backup'&&data.collector.needsLogin&&<button className="text-button" onClick={()=>setModal('login')}>重新登录 / 完成验证</button>}{current?.complete===false&&mode==='account'&&<b>部分读取</b>}</div></div>
        <div className="filter-panel"><section className="filters"><div className="type-tabs" role="group" aria-label="作品类型">{[['all','全部'],['video','视频'],['images','图文']].map(([v,label])=><button key={v} className={type===v?'active':''} onClick={()=>setType(v)}>{label}</button>)}</div><div className="search-box"><Search size={16}/><input {...searchInput.bindings} placeholder="搜索作品、作者或标签" aria-label="搜索作品、作者或标签"/>{searchInput.draft&&<button aria-label="清除搜索" onClick={()=>searchInput.clear()}><X size={14}/></button>}</div><div className="filter-buttons legacy-filters"><button className={`button filter-button ${author?'selected':''}`} onClick={()=>setModal('authors')}>{authorLabel}</button><button className={`button filter-button ${downloaded!=='all'?'selected':''}`} onClick={()=>setModal('downloadFilter')}>{{all:'下载状态',unsaved:'未保存到本机',complete:'已下载',missing:'待下载 / 待补齐',checking:'待检查 / 暂不可确认'}[downloaded]}</button></div></section>
        <div className={`filter-grid source-filters  ${mode==='backup'&&nasTab==='author'?'nas-author-filters':''}`}>{mode==='backup'&&nasTab==='all'&&<label className="nas-folder-filter">收藏夹<select aria-label="NAS 收藏夹筛选" value={nasCollection} onChange={e=>setNASCollection(e.target.value)}><option value="">不限</option>{nas.collections.map(c=><option key={c.id} value={c.id}>{c.name}{c.removed?'（已移除）':''}</option>)}</select></label>}{!(mode==='backup'&&nasTab==='author')&&<button className={`filter-tile ${author?'selected':''}`} onClick={()=>setModal('authors')}><span>作者</span><strong>{authorLabel}</strong><ChevronDown size={14}/></button>}{mediaLibrary?<label className="nas-folder-filter">文件状态<select aria-label="NAS 文件状态" value={libraryContent} onChange={e=>setLibraryContent(e.target.value)}><option value="all">全部内容</option><option value="records">仅有读取记录</option><option value="files">有媒体文件</option><option value="partial">文件不完整</option></select></label>:<button className={`filter-tile ${downloaded!=='all'?'selected':''}`} onClick={()=>setModal('downloadFilter')}><span>下载状态</span><strong>{{all:'不限',unsaved:'未保存到本机',complete:'已下载',missing:'待下载 / 待补齐',checking:'待检查 / 暂不可确认'}[downloaded]}</strong><ChevronDown size={14}/></button>}<button className={`filter-tile ${sourceFilter!=='all'?'selected':''}`} onClick={()=>setModal('sourceFilter')}><span>原作品</span><strong>{serverCatalogue ? serverSourceLabels[sourceFilter] : {all:'不限',unchecked:'未核对',available:'可访问',unavailable:'已失效',unknown:'暂无法确认'}[sourceFilter]}</strong><ChevronDown size={14}/></button><button className={`filter-tile ${tags.length?'selected':''}`} onClick={()=>setModal('tags')}><span>标签</span><strong>{tags.length?`已选 ${tags.length} 个 · ${tagMode==='any'?'任意':'全部'}`:'不限'}</strong><ChevronDown size={14}/></button><button className={`filter-tile ${myTags.length?'selected':''}`} onClick={()=>setModal('myTags')}><span>我的标签</span><strong>{myTags.length?`已选 ${myTags.length} 个 · ${myTagMode==='any'?'任意':'全部'}`:'不限'}</strong><ChevronDown size={14}/></button></div>
        {(tags.length>0||myTags.length>0)&&<div className="chosen-filters">{tags.map(t=><button key={'source-'+t} onClick={()=>setTags(tags.filter(x=>x!==t))}>标签 · #{t}<X size={12}/></button>)}{myTags.map(t=><button key={'mine-'+t} className="personal" onClick={()=>setMyTags(myTags.filter(x=>x!==t))}>我的 · #{t}<X size={12}/></button>)}<button className="text-button" onClick={clearFilters}>清除筛选</button></div>}</div>
        {mode==='account'&&author&&selectedCreator&&<div className="creator-filter-note"><Filter size={13}/><span>账号收藏 · {authorLabel}（含共创作品）</span><button onClick={()=>{setAuthor('');setSelectedCreator(null);}}>清除作者筛选</button></div>}
        <div className="selection-toolbar"><div className="select-actions"><button className="check-control" aria-label="本页全选" onClick={()=>serverCatalogue?catalogue.mark(visible.map(w=>w.id),!visible.every(w=>isSelected(w.id))):setSelected(old=>{const n=new Set(old);const all=visible.every(w=>n.has(w.id));visible.forEach(w=>all?n.delete(w.id):n.add(w.id));return n;})} disabled={!visible.length||catalogue.pending}><span className={`checkbox ${visible.length&&visible.every(w=>isSelected(w.id))?'checked':''}`}>{visible.length>0&&visible.every(w=>isSelected(w.id))&&<Check size={12}/>}</span>本页全选</button><button className="text-button" onClick={()=>serverCatalogue?catalogue.selectAll():setSelected(new Set(filtered.map(w=>w.id)))} disabled={!resultCount||catalogue.pending}>全部结果全选 <span>({fmt(resultCount)})</span></button>{selectedCount>0&&<span className="selected-count">已选 {selectedCount} 个<button aria-label="取消选择" onClick={clearSelection}><X size={12}/></button></span>}</div><div className="list-view-actions">{mode==='local'&&<label className="local-size-sort" title={mediaLibrary?'按 NAS 已登记的视频、图片及配乐文件大小排列。大小待确认的作品排在最后。':'按已登记作品文件统计；共享配乐、浏览缓存及未登记文件另计。大小待确认的作品排在最后。'}><span>排列顺序</span><select aria-label={mediaLibrary?'NAS 媒体库排序':'本地媒体库排序'} value={localSort} onChange={e=>setLocalSort(e.target.value)}><option value="original">{mediaLibrary?'来源顺序':'收藏顺序'}</option><option value="size-desc">文件从大到小</option><option value="size-asc">文件从小到大</option></select></label>}<Pagination page={actualPage} pages={pages} onChange={setPage} location="顶部"/></div></div>
        <section className="work-scroll" id={mode==='backup'||mediaLibrary?'nas-work-panel':undefined} role={mode==='backup'||mediaLibrary?'tabpanel':undefined} aria-labelledby={mode==='backup'||mediaLibrary?'nas-tab-'+nasTab:undefined} ref={workScroll} aria-label="作品列表" tabIndex={0}>
        {mode==='author'&&authorSource&&<div className="author-source-meta"><strong>{authorSource.name}</strong> · 抖音号 {authorSource.uniqueId||'未提供'} · 已读取 {authorSource.count} 条<button className="text-button" disabled={busy} onClick={sources.openArchive}>移除作者</button></div>}
        {visible.length>0?<div className="cover-grid">{visible.map((w,i)=><React.Fragment key={w.id}>{(i===0||groupFor(w)!==groupFor(visible[i-1]))&&groupFor(w)!=='ordered'&&<div className="order-section"><strong>{groupFor(w)==='pending'?'待确认收藏顺序':'已保留的本地作品'}</strong><span>{groupFor(w)==='pending'?'按已保存的自建收藏夹顺序显示；读取总收藏后按总收藏顺序归位':'不在最近的收藏列表中，文件继续保留'}</span></div>}
        <WorkCard key={w.id} work={w} mode={mode} mediaLibrary={mediaLibrary} serverCatalogue={serverCatalogue}
          selected={isSelected(w.id)} located={locatedWork===w.id} pending={catalogue.pending} actions={cardActions}
          profiles={profiles} nas={mode==='backup'?nas:null} coverStatus={coverStatus} url={coverURL(w)}
          reload={recoveredCover?.url===w.serverCoverURL?recoveredCover:undefined}/>
      </React.Fragment>)}</div>:<section className="empty-state">{mode==='backup'&&source.length===0?<><Cloud size={38} strokeWidth={1}/><h2>{nasTab==='author'?'暂无作者媒体备份':nasTab==='collection'?'暂无收藏媒体备份':'暂无 NAS 媒体备份'}</h2><p>本机下载的媒体在空闲同步后会显示在这里。<br/>收藏和作者记录的同步不计入媒体备份数量。</p></>:serverCatalogue&&catalogue.error?<><CircleAlert size={38}/><h2>资料库查询失败</h2><p>{catalogue.error}</p><button className="button secondary" onClick={()=>setCatalogueReload(n=>n+1)}>重新查询</button></>:serverCatalogue?<><Search size={38}/><h2>{filterPending?'正在读取资料库…':hasFilters?'没有找到匹配的作品':'此来源尚无作品'}</h2>{hasFilters&&<button className="button secondary" onClick={clearFilters}>清除筛选条件</button>}</>:source.length===0?<><div className="empty-illustration" ><div className="illustration-card back"><Film size={24}/></div><div className="illustration-card middle"><ImageIcon size={24}/></div><div className="illustration-folder"><FolderHeart size={53} strokeWidth={1.4}/></div><div className="spark s1">+</div><div className="spark s2">+</div><div className="spark s3"/></div><h2>{mode==='account'?'把抖音里的喜欢，收藏到这里':'喜欢的作品，值得一直留着'}</h2><p>{mode==='account'?(data.collector.connected?'点击同步收藏，读取当前收藏夹里的作品。':'连接你的抖音账号，读取收藏与自建收藏夹。'):'从账号收藏中选择作品，视频、高清单图和文案一起保存。'}<br/>{mode==='account'?'选好作品后，再将它们保存到本地。':'下载完成后，就可以在这里离线浏览和筛选。'}</p><button className="button primary" disabled={mode==='account'&&data.collector.connected&&(pending||readOnly||data.collector.busy)} onClick={()=>mode==='account'?setModal(data.collector.connected?'sync':'login'):changeMode('account')}>{mode==='account'?(data.collector.connected?<RefreshCw size={17}/>:<Cloud size={17}/>):<Heart size={17}/>} {mode==='account'?(data.collector.connected?'同步收藏':'连接抖音账号'):'去账号收藏挑选'}</button><div className="empty-features"><span><LayoutGrid size={14}/>原样收藏</span><span><ImageIcon size={14}/>视频与高清单图</span><span><Tag size={14}/>标签查找</span></div></>:<><Search size={38} strokeWidth={1}/><h2>{filterPending?'正在筛选作品…':'没有找到匹配的作品'}</h2><p>试试其他关键词，或减少筛选条件。</p><button className="button secondary" onClick={clearFilters}>清除筛选条件</button></>}</section>}
        </section><footer className="list-footer"><span>共 {fmt(resultCount)} 个作品 · {mode==='backup'?'仅显示已有 NAS 媒体副本':mediaLibrary?(sizeSortActive?(localSort==='size-desc'?'按 NAS 文件从大到小排列':'按 NAS 文件从小到大排列'):'来源顺序'):sizeSortActive?(localSort==='size-desc'?'按本机文件从大到小排列':'按本机文件从小到大排列'):'保留抖音读取顺序'}</span><Pagination page={actualPage} pages={pages} onChange={setPage} location="底部"/></footer>
        </>}
      </div>
      {serverCatalogue&&!liveCollection&&selectedCount>0&&<div className="selection-dock" aria-busy={!catalogue.selection} title={!catalogue.selection?'正在核对选择，请稍候':undefined}><span>已选择 <b>{selectedCount}</b> 个作品</span><button className="text-button" onClick={clearSelection}>取消选择</button><div className="dock-spacer"/>{(fileRange?['补齐高清图','删除 NAS 文件','单独下载','图文配乐','检查并补齐']:[recordScope==='records'?'移除作品记录':'移除当前来源归属','单独下载','图文配乐','下载所选作品']).map(action=><button key={action} className="button secondary" disabled={busy||!catalogue.selection} onClick={()=>act(()=>prepareBulk(action))}>{action}</button>)}</div>}
      {!serverCatalogue&&!(mode==='backup'&&independentNAS)&&selectedIds.length>0&&<div className="selection-dock"><div className="dock-icon"><Check size={18}/></div><span>已选择 <b>{selectedIds.length}</b> 个作品</span><button className="text-button" onClick={clearSelection}>取消选择</button><div className="dock-spacer"/>{mode==='backup'&&<button className="button danger" disabled={deleteBusy||!storage.scopedDeletion} onClick={()=>act(()=>prepareNASAction(selectedIds))}><Trash2 size={16}/>删除 NAS 备份</button>}{mode==='local'&&<button className="button secondary" disabled={busy} onClick={()=>prepareCoverRepair(selectedIds)}><ImageIcon size={16}/>补齐高清图</button>}{mode!=='backup'&&<button className="button danger" disabled={deleteBusy} onClick={()=>act(()=>requestDelete(selectedIds,mode==='local'?'local':'records'))}><Trash2 size={16}/>{mode==='local'?'删除本地文件':'删除读取记录'}</button>}{mode!=='backup'&&<button className="button secondary" disabled={busy} onClick={()=>{flatDownloads.open(filtered.filter(w=>isSelected(w.id)).map(w=>w.id));}}><Download size={16}/>单独下载</button>}<button className="button secondary" disabled={pending||data.collector.busy} onClick={()=>setModal('audioSelection')}>图文配乐</button><button className="button primary" disabled={busy} onClick={()=>mode==='local'?act(()=>checkRepair(selectedIds)):mode==='backup'?act(async()=>{await api.download(selectedIds,{source:'nas'});setSelected(new Set());},'已加入 NAS 恢复任务'):act(()=>prepareDownloads(selectedIds))}><Download size={17}/>{mode==='backup'?'从 NAS 恢复到本机':mode==='local'?'检查并补齐':'下载所选作品'}</button></div>}
    </main>

    <SourceDialogs Modal={Modal} modal={modal} busy={busy} act={act} onClose={()=>setModal(null)}
      sources={sources} reads={reads} collector={data.collector} recovering={data.sourceRecovering}
      readInfo={data.collectionReadInfo} server={serverCatalogue}/>
    {modal==='login'&&<Modal title={data.qr?.inline?'完成抖音验证':'登录抖音'} description={data.qr?.inline?'请完成下方验证，软件会自动继续。':'打开手机抖音扫一扫，确认后自动连接。'} onClose={()=>setModal(null)}>{api.windowRole==='library'?<ServerInlineLogin api={api} onSuccess={async()=>{setData(await api.state());setModal(null);setToast('登录成功，可以同步收藏');}}/>:<LoginPanel data={data} api={api} onError={setToast} onState={setData} onSuccess={()=>{setModal(null);setToast('登录成功，可以同步收藏');}}/>}</Modal>}
    {modal==='link'&&<Modal title="打开作品链接" description="粘贴抖音分享文案或链接，读取作品详情。" onClose={()=>setModal(null)}><div className="modal-content"><textarea className="link-input" value={link} onChange={e=>setLink(e.target.value)} placeholder="粘贴 https://v.douyin.com/… 或整段分享文案"/><p className="muted small">通过已连接的会话读取作品信息。</p></div><footer className="modal-footer"><button className="button secondary" onClick={()=>setModal(null)}>取消</button><button className="button primary" disabled={!link.trim()||busy} onClick={()=>act(()=>openLink(link))}>{pending?<LoaderCircle className="spin" size={16}/>:<Link size={16}/>}读取作品</button></footer></Modal>}
    <DownloadDialogs Modal={Modal} api={api} modal={modal} setModal={setModal}
      tab={downloadTab} setTab={setDownloadTab} flat={flatDownloads} queue={data.queue}
      audioQueue={data.audioQueue} flatQueue={data.flatQueue} pending={pending} readOnly={readOnly}
      act={act} setData={setData} setToast={setToast} initialState={downloadPanelState}
      onLeavePage={invalidateDetail} onDetail={openStoredDetail} onVerify={checkWorkSource}/>
    {modal==='settings'&&serverCatalogue&&<ServerSettingsDialog Modal={Modal} api={api} version={data.version} progress={data.backupProgress}
      cache={data.mediaCache} onAction={act} onClose={()=>setModal(null)} onLogin={()=>setModal('login')}
      onHistory={()=>setModal('serverRemovalHistory')} onVerify={()=>setModal('trashVerification')}/>}
    {modal==='settings'&&api.windowRole!=='library'&&<Modal title="设置" description="日常使用本机资料，后台与 NAS 同步。" onClose={()=>setModal(null)}><div className="modal-content settings-content"><BackupPanel storage={storage} busy={pending||data.collector.busy||data.queue.running} api={api} onUpdated={async()=>setData(await api.state())} onImport={kind=>act(async()=>{setImportPreview(await api.previewExistingLibrary(kind));setModal('importBackup');})} onConflict={()=>setModal('backupConflict')}/><button className="text-button" onClick={()=>act(()=>api.openDiagnostics())}>打开诊断目录</button><label>下载根目录</label><div className="path-box"><FolderOpen size={19}/><span>{data.root}</span></div><div className="settings-actions"><button className="button secondary" disabled={busy||data.rootLocked||totalLocal>0} onClick={()=>setModal('rootPicker')}>选择目录</button><button className="button secondary" disabled={pending} onClick={()=>act(async()=>{setData(await api.refreshFiles());setCoverRefresh(v=>v+1);},'已重新检查磁盘上的文件')}>重新检查文件</button><button className="button secondary" onClick={()=>act(()=>api.openRoot())}>在资源管理器中打开</button></div><div className="info-box"><Info size={17}/><p>目录结构：收藏夹 / 标题-作者 / 视频、高清单图、作品信息。<br/>{data.rootLocked?'原目录仍有文件（含图片、作品信息或未完成文件），或暂时无法检查，保存目录暂时锁定。':'未检测到本地作品文件，可以选择新的保存目录。'}<br/>在资源管理器删除文件后，点击“重新检查文件”即可更新状态。</p></div><dl><dt>本地作品</dt><dd>{fmt(totalLocal)} 个</dd><dt>已保存文件</dt><dd>{size(totalBytes)}</dd><dt>软件版本</dt><dd>{data.version}</dd></dl><details className="advanced-login"><summary>高级：复用已有工具的登录会话</summary><p>仅用于导入参考下载工具 config.json 中保存的登录会话，省去重新扫码。不会导入收藏列表、视频或图片；正常扫码登录不需要使用它。</p><button className="button secondary" disabled={busy} onClick={()=>setModal('configPicker')}><FolderOpen size={15}/>导入登录会话配置</button><small>文件只在本机读取，登录信息由 Windows 加密保存。</small></details></div><div className="modal-content"><CacheSettings api={api} value={data.storage.cache} onAction={act}/></div></Modal>}
    {modal==='help'&&<Modal title="开始使用藏匣" description={serverCatalogue?'账号收藏和作者作品按来源读取，NAS 媒体库汇总记录与文件。':'账号收藏负责读取，本地媒体库负责保存。'} onClose={()=>setModal(null)}><div className="modal-content help-steps">{[['连接账号','点击“连接抖音账号”，在软件弹窗中扫码，登录成功后自动连接。'],['添加收藏夹','读取账号的自建收藏夹，选择需要添加的夹，然后再次同步。'],['选择并保存','可以逐个勾选、全选当前列表的全部页，或只选择当前页视频。'],(serverCatalogue?['浏览 NAS 媒体库','在全部、收藏和作者之间切换，用文件状态筛选仅有记录或已有媒体的作品。单独下载可将文件导出到 Windows。']:['离线浏览','进入本地媒体库播放视频、查看图片，按作者和标签筛选。'])].map(([t,d],i)=><div key={t}><b>{i+1}</b><span><strong>{t}</strong><p>{d}</p></span></div>)}<div className="info-box"><Info size={17}/><p>同步未完成时，请在系统浏览器检查是否需要登录或验证。作品是否失效需单独核验，取消收藏不会删除本地文件。</p></div></div></Modal>}
    {modal==='serverRemoval'&&removals.plan&&<ServerRemovalDialog key={removals.plan.token} Modal={Modal} api={api} initial={removals.plan} onClose={removals.dismiss} onConfirm={removals.confirmed} onVerify={removals.verify}/>}
    {modal==='serverRemovalHistory'&&<ServerRemovalHistory Modal={Modal} api={api} onClose={()=>act(async()=>{setModal(null);await refreshCatalogue();})} onReceipt={removals.showReceipt} onRestore={removals.restore}/>}
    {modal==='trashVerification'&&<TrashVerification Modal={Modal} api={api} onClose={()=>setModal('settings')}/>}
    {modal==='catalogueBulk'&&bulk&&<Modal title={bulk.action} onClose={()=>setModal(null)}><div className="modal-content">当前{mediaLibrary?'NAS 媒体库 · '+libraryScope:current?.name||'资料库'}筛选范围内已选择 {bulk.count} 个作品，包含其他页的选择。</div><footer className="modal-footer"><button className="button secondary" onClick={()=>setModal(null)}>取消</button><button className="button primary" disabled={busy} onClick={()=>act(submitBulk)}>确认{bulk.action}</button></footer></Modal>}
    {viewer&&<Viewer api={api} key={viewerId} work={viewer} index={viewerIndex} total={viewerTotal} onWork={navigateWork} onClose={()=>setViewerId(null)} onDetail={()=>showDetail(viewerId)} suspended={!!detail||!!modal}/>}
    {detail&&!modal&&<Modal title="作品详情" onClose={()=>act(closeStoredDetail)} wide side={!!viewer}><div className="detail-layout"><div className="detail-media">{detail.nasCatalogue&&!detail.nasMediaAssets?.length?<div className="nas-record-preview"><img src={detail.nasCoverURL} alt="NAS 已保存的封面"/><p>{detail.nasHasAudio?'NAS 保存了配乐与记录，未保存视频或图片。':'NAS 仅保存了读取记录，没有原视频或图片。'}</p></div>:detail.type==='video'?<MediaVideo key={detail.id} controls preload="metadata" onError={()=>setVideoError(true)} src={detail.nasCatalogue?detail.nasMediaAssets?.find(a=>a.kind==='video')?.url:(detail.localRecord?.assets.find(a=>a.kind==='video'&&a.saved&&a.exists)||detail.localRecord?.assets.find(a=>a.key==='video'&&a.exists))?.url || (preview?(detail.previewURL||''):`app-media://stream/${detail.id}`)} poster={detail.serverMedia?detail.serverCoverURL:detail.nasCatalogue?detail.nasCoverURL:preview?detail.thumbnail:`app-media://cover/${detail.id}`}/>:<img key={coverURL(detail)} src={detail.nasCatalogue?detail.nasCoverURL:coverURL(detail)} alt={detail.name}/>}{videoError&&<p className="muted small">{detail.remoteState==='unavailable'?'原作品已失效，当前视频无法预览。':'视频暂时无法预览，可重新同步资源，或打开抖音原作品查看。'}</p>}<div className="asset-strip">{detail.localRecord?.assets.filter(a=>a.kind==='image'&&a.exists).map(a=><a key={a.key} href={a.url} onClick={e=>{e.preventDefault();setModal('images');}}><img src={a.url} alt={a.file}/><span>{a.file}{a.width ? ` · ${a.width}×${a.height}` : ''}</span></a>)}</div></div><div className="detail-info"><span className="detail-type">{detail.type==='video'?'视频作品':'图文作品'} · {detail.id}</span><h2>{detail.name}</h2>{serverCatalogue && (serverSourceState(detail)==='unavailable'
      ? <div className="invalid-note" role="status"><CircleAlert size={16}/><span><strong>原作品已失效</strong>{detail.sourceStatus?.reason && <> · {detail.sourceStatus.reason}</>}</span></div>
      : sourceProbe?.id===detail.id && (sourceProbe.checking || sourceProbe.message) && <p className="muted small" role="status">{sourceProbe.checking?'正在核验原作品状态…':sourceProbe.message}</p>)}<WorkCreators work={detail} profiles={profiles} busy={busy||data.queue.running||data.flatQueue?.running} refreshing={creatorRefreshing} message={creatorMessage} onFilter={filterCreator} onRefresh={()=>refreshCreators(detail.id)} onCancel={stopCreators} onOpen={person=>{setDetailId(null);const existing=(data.authors||[]).find(a=>a.id===person.secUid);if(existing){setViewerId(null);chooseAuthor(existing.id);}else act(()=>addAuthor(`https://www.douyin.com/user/${person.secUid}`));}}/><AudioPlayback key={'audio:'+detail.id} api={api} work={detail}/><AudioActions api={api} onRemoveAudio={id=>act(()=>removals.audio(id))} work={detail} revision={data.libraryRevision} onAction={act} busy={pending||data.collector.busy||data.queue.running} sharedAudio={!!data.storage.sharedAudio}/><p className="description">{detail.description||'作品未提供文案'}</p><label className="detail-tag-label">标签</label><div className="detail-tags">{detail.tags.map(t=><button key={t} onClick={()=>filterTag(t)}>#{t}</button>)}</div><TagEditor lookup={serverCatalogue?api.catalogueChoices:undefined} cancelLookup={serverCatalogue?api.cancelCatalogueSearch:undefined} key={'tags:'+detail.id} work={detail} allTags={allMyTags} busy={busy} onSave={ts=>act(async()=>{await api.setTags(detail.id,ts,detail.entityVersion??0);if(serverCatalogue){cacheDetail(detail.id,await api.workDetail(detail.id));setData(await api.state());}},'标注已保存')} onFilter={t=>filterTag(t,true)}/>{detail.localRecord?.assets.find(a=>a.key==='cover')?.comparisons?.length>0&&<div className="cover-comparison"><label>单图来源与实际像素</label>{detail.localRecord.assets.find(a=>a.key==='cover').comparisons.map(c=><div key={c.source}><span>{{origin_cover:'原始静态封面',cover_original_scale:'原比例封面',cover:'页面封面'}[c.source]||c.source}</span><b>{c.width&&c.height?`${c.width}×${c.height}`:'尺寸未知'}</b>{detail.localRecord.coverSource===c.source&&<Check size={13}/>}</div>)}<small>按实际像素选择；不代表已取得作者上传的原文件。</small></div>}{detail.localRecord?.coverWarning&&<div className="invalid-note"><Info size={16}/>{detail.localRecord.coverWarning}</div>}{!serverCatalogue&&detail.remoteState==='unavailable'&&<div className="invalid-note"><CircleAlert size={16}/>原作品已失效，请妥善保留本地文件。</div>}{serverCatalogue?<ServerSourceStatus work={detail}/>:(<div className="source-status-box"><strong>原作品状态：{{unchecked:'未核对',available:'可访问',unavailable:'已失效',unknown:'暂无法确认'}[sourceState(detail)]}</strong>{detail.sourceStatus?.reason&&<p>{detail.sourceStatus.reason}</p>}{detail.sourceStatus?.checkedAt&&<small>核验时间：{new Date(detail.sourceStatus.checkedAt).toLocaleString('zh-CN')}</small>}</div>)}<div className="detail-actions">{mode==='backup'&&detail.backedUp&&<button className="button danger" disabled={deleteBusy||!storage.scopedDeletion} onClick={()=>act(()=>prepareNASAction([detail.id]))}>删除 NAS 备份</button>}{detail.backupRecord?.backupDeleted&&<><p className="muted small">此作品的 NAS 文件已删除。请在 NAS 删除待处理中明确恢复，普通同步不会自动重新上传。</p></>}{detail.type==='video'&&detail.local&&<><p className="muted small">{(detail.hdCover?.accepted||detail.localRecord?.hdCover?.status==='ready')?`${(detail.hdCover||detail.localRecord.hdCover).source==='video_frame'?'视频截帧（按视频实际像素保存）':'平台高清封面'} · ${(detail.hdCover||detail.localRecord.hdCover).width}×${(detail.hdCover||detail.localRecord.hdCover).height}`:'封面清晰度尚未通过核对'}</p><button className="button secondary" disabled={busy} onClick={()=>prepareCoverRepair([detail.id])}>补齐高清图</button></>}<button className="button primary" disabled={mode==='backup'&&independentNAS?deleteBusy||!storage.connected:busy} onClick={()=>mode==='backup'?independentNAS?(()=>{setNASRestore({ids:[detail.id],records:!detail.backedUp&&!!detail.nasHasRecords,files:!!detail.backedUp});setDetailId(null);setModal('nasRestore');})():act(()=>api.download([detail.id],{source:'nas'}),'已加入 NAS 恢复任务'):serverCatalogue?act(async()=>{if(detail.local){const report=await api.previewDownloads([detail.id]);setDownloadPlan({...report,ids:[detail.id],verify:true});setModal('downloadSelection');}else await prepareDownloads([detail.id]);}):detail.local?act(()=>checkRepair([detail.id])):act(()=>api.download([detail.id],{source:'douyin'}),'已加入下载任务')}><Download size={16}/>{mode==='backup'?'从 NAS 恢复到本机':detail.downloaded?'检查并补齐文件':detail.local?'补齐缺失内容':'保存视频 / 图片与信息'}</button>{!detail.serverMedia&&detail.localRecord&&<button className="button secondary" onClick={()=>act(()=>api.openFolder(detail.id))}><FolderOpen size={16}/>打开作品文件夹</button>}<button className="text-button" onClick={()=>act(()=>api.openOriginal(detail.id))}><ExternalLink size={14}/>打开抖音原作品</button>{serverCatalogue&&<button className="text-button" onClick={()=>act(()=>api.exportWorkDiagnostic(detail.id))}>导出作品诊断</button>}<button className="text-button" disabled={busy || (sourceProbe?.id===detail.id && sourceProbe.checking)} onClick={()=>act(()=>checkWorkSource(detail.id))}><RefreshCw size={14}/>核验原作品状态</button><button className="text-button" disabled={busy||data.queue.running||detail.remoteState==='unavailable'} onClick={()=>{setManualSourceId(detail.id);setModal('confirmSourceUnavailable');}}>标记原作品已失效</button>{!detail.nasCatalogue&&mode!=='backup'&&(recordScope==='records'?detail.recordVisible:detailDeletionSource)&&<button className="text-button danger-text" disabled={deleteBusy} onClick={()=>act(()=>requestDelete([detail.id],'records',detailDeletionSource))}><Trash2 size={14}/>{serverCatalogue?(recordScope==='records'?'移除作品记录':'移除当前来源归属'):'删除读取记录'}</button>}{!detail.nasCatalogue&&detail.local&&<button className="text-button danger-text" disabled={deleteBusy} onClick={()=>act(()=>requestDelete([detail.id],'local',detailDeletionSource||TOTAL))}><Trash2 size={14}/>{serverCatalogue?'删除 NAS 文件':'删除本地作品'}</button>}</div>{detail.localRecord?.path&&<p className="detail-path">{detail.localRecord.path}</p>}</div></div></Modal>}
    {modal==='images'&&detail&&<Modal title={serverCatalogue?"作品图片":"本地图片"} onClose={()=>setModal(null)} wide><div className="image-gallery">{detail.localRecord.assets.filter(a=>a.kind==='image'&&a.exists).map(a=><figure key={a.key}><img src={a.url} alt={a.file}/><figcaption>{a.file}{a.width ? ` · ${a.width}×${a.height}` : ''}</figcaption></figure>)}</div></Modal>}
    {modal==='audioSelection'&&<Modal title="保存所选图文配乐" onClose={()=>setModal(null)}><div className="modal-content"><p>已选择 {selected.size} 个作品，仅处理其中的图文。</p><p className="muted small">图片、收藏和 NAS 已有副本保留。同音源共用文件；永久保存到本机与仅保存到 NAS 分别选择。</p></div><footer className="modal-footer"><button className="button secondary" onClick={()=>act(async()=>{await api.audioSave([...selected],'info');setSelected(new Set());setDownloadTab('audio');setModal('downloads');})}>只更新配乐信息</button><button className="button secondary" onClick={()=>act(async()=>{await api.audioSave([...selected],'local');setSelected(new Set());setDownloadTab('audio');setModal('downloads');})}>保存／补齐到本机</button><button className="button primary" disabled={!data.storage.sharedAudio} onClick={()=>act(async()=>{await api.audioSave([...selected],'nas');setSelected(new Set());setDownloadTab('audio');setModal('downloads');})}>仅保存到 NAS</button></footer></Modal>}
    {modal==='downloadSelection'&&downloadPlan&&<Modal title="下载所选作品" onClose={()=>{if(!pending)setModal(null);}}><div className="modal-content"><h3>已选择 {fmt(downloadPlan.selected)} 个作品</h3>{downloadPlan.absent>0&&<p>预览期间已移除 {fmt(downloadPlan.absent)} 个作品，已跳过。</p>}{downloadPlan.actions?.unsaved.changed>0&&<p>只下载未保存的作品时，有 {fmt(downloadPlan.actions.unsaved.changed)} 个作品发生变化，需重新确认。</p>}{downloadPlan.actions?.missing.changed>0&&<p>下载并补齐时，有 {fmt(downloadPlan.actions.missing.changed)} 个作品发生变化，需重新确认。</p>}{downloadPlan.unavailable>0&&<p>原作品已失效 {fmt(downloadPlan.unavailable)} 个，默认跳过；本地文件与 NAS 副本保留。</p>}<p>未保存到{serverCatalogue?' NAS':'本机'} {fmt(downloadPlan.unsaved)} 个 · 已完整保存 {fmt(downloadPlan.complete)} 个<br/>可补齐 {fmt(downloadPlan.partial)} 个 · 待检查 {fmt(downloadPlan.checking)} 个</p><p className="muted small">默认只下载未保存的作品。已完整保存的作品会跳过；待检查的作品等文件状态确认后再补齐。</p>{downloadPlan.actions&&<p>只下载未保存的作品：待入队 {fmt(downloadPlan.actions.unsaved.pending)} 个，已在队列 {fmt(downloadPlan.actions.unsaved.existing??0)} 个。{downloadPlan.partial>0&&<><br/>下载并补齐：待入队 {fmt(downloadPlan.actions.missing.pending)} 个，已在队列 {fmt(downloadPlan.actions.missing.existing??0)} 个。</>}</p>}{downloadPlan.excludedTasks>0&&<p className="muted small">只下载未保存作品时，会移除所选作品中 {fmt(downloadPlan.excludedTasks)} 个无需下载的旧普通任务。已保存文件、收藏记录和 NAS 副本保留。</p>}</div><footer className="modal-footer"><button className="button secondary" disabled={pending} onClick={()=>setModal(null)}>取消</button>{downloadPlan.verify&&<button className="button primary" disabled={busy} onClick={()=>act(()=>submitDownloads('repair'))}>检查并补齐 NAS 文件</button>}{downloadPlan.partial>0&&<button className="button secondary" disabled={busy||(downloadPlan.actions?.missing.pending===0&&!downloadPlan.actions?.missing.changed)} onClick={()=>act(()=>submitDownloads('missing'))}>{downloadPlan.actions?.missing.changed&&!downloadPlan.actions.missing.pending?'记录补齐待确认作品':`下载并补齐 ${fmt(downloadPlan.actions?.missing.pending??downloadPlan.unsaved+downloadPlan.partial)} 个`}</button>}<button className="button primary" disabled={busy||(!(downloadPlan.actions?.unsaved.pending??downloadPlan.unsaved)&&!downloadPlan.excludedTasks&&!downloadPlan.actions?.unsaved.changed)} onClick={()=>act(()=>submitDownloads('unsaved'))}>{(downloadPlan.actions?.unsaved.pending??downloadPlan.unsaved)?`只下载未保存的 ${fmt(downloadPlan.actions?.unsaved.pending??downloadPlan.unsaved)} 个`:downloadPlan.excludedTasks?'移除无需下载的旧任务':downloadPlan.actions?.unsaved.changed?'记录待确认作品':'无需下载'}</button></footer></Modal>}
    {['tags','myTags'].includes(modal)&&<Modal title={modal==='tags'?'标签筛选':'我的标签筛选'} description="两栏之间取交集，每栏可选择满足任意或全部标签。" onClose={()=>setModal(null)}><div className="modal-content">{serverCatalogue?<CatalogueChoices api={api} source={catalogueSource} filter={mediaLibrary?catalogueOptions.filter:undefined} kind={modal} value={modal==='tags'?tags:myTags} onChange={modal==='tags'?setTags:setMyTags} mode={modal==='tags'?tagMode:myTagMode} onMode={modal==='tags'?setTagMode:setMyTagMode} onError={setToast}/>:<TagChoices values={modal==='tags'?allTags:allMyTags} selected={modal==='tags'?tags:myTags} onChange={modal==='tags'?setTags:setMyTags} mode={modal==='tags'?tagMode:myTagMode} onMode={modal==='tags'?setTagMode:setMyTagMode}/>}</div><footer className="modal-footer"><button className="button primary" onClick={()=>setModal(null)}>完成</button></footer></Modal>}
    {['authors','downloadFilter'].includes(modal)&&<Modal title={modal==='authors'?'按作者筛选':'按下载状态筛选'} onClose={()=>setModal(null)}><div className="modal-content">{serverCatalogue&&modal==='authors'?<CatalogueChoices api={api} source={catalogueSource} filter={mediaLibrary?catalogueOptions.filter:undefined} kind="authors" value={author} onError={setToast} onChange={(v,label)=>{setAuthor(v);setSelectedCreator(v?{choiceKey:v,nickname:label}:null);setModal(null);}}/>:<ChoiceList values={modal==='authors'?[['','所有作者'],...authors]:[['all','不限下载状态'],['unsaved','未保存到本机'],['complete','已下载'],['missing','待下载 / 待补齐'],['checking','待检查 / 暂不可确认']]} selected={modal==='authors'?author:downloaded} onChange={v=>{if(modal==='authors')setAuthor(v);else setDownloaded(v);setModal(null);}}/>}</div></Modal>}
    {['rootPicker','configPicker'].includes(modal)&&<Modal wide title={modal==='rootPicker'?'选择保存目录':'导入登录会话配置'} description={modal==='rootPicker'?'浏览文件夹，或输入完整路径打开。':'仅在本机读取 JSON 文件，不会上传登录信息。'} onClose={()=>setModal('settings')}><FilePicker key={modal} api={api} mode={modal==='rootPicker'?'directory':'json'} initial="" onCancel={()=>setModal('settings')} onSelect={async file=>{if(modal==='rootPicker')await api.chooseRoot(file);else await api.importLoginConfig(file);setData(await api.state());setModal('settings');setToast('设置已更新');}}/></Modal>}
    {modal==='localRemoval'&&data.localRemoval&&<Modal title="删除本地文件" dismissible={!data.localRemoval.running} onClose={()=>setModal(null)}><div className="modal-content"><h3>{data.localRemoval.message}</h3><p>已处理 {data.localRemoval.processed} / {data.localRemoval.total} 个作品 · 已删除 {data.localRemoval.deleted} 个 · 失败 {data.localRemoval.failed} 个</p><progress style={{width:'100%'}} max={Math.max(1,data.localRemoval.total)} value={data.localRemoval.processed}/>{data.localRemoval.current&&<p className="muted small">{data.localRemoval.current}</p>}<p className="muted small">取消会在当前作品移入回收站后停止。已删除的文件不会自动恢复；尚未处理的文件保留。NAS 已有副本和收藏记录保留。</p>{data.localRemoval.lastError&&<p className="danger-text">最近失败原因：{data.localRemoval.lastError}</p>}</div><footer className="modal-footer">{data.localRemoval.running?<button className="button secondary" disabled={pending||data.localRemoval.phase==='stopping'} onClick={()=>act(async()=>{await api.cancelLocalRemoval();setData(await api.state());})}>{data.localRemoval.phase==='stopping'?'正在停止…':'取消删除'}</button>:<button className="button secondary" onClick={()=>setModal(null)}>关闭</button>}</footer></Modal>}
    {modal==='coverRepair'&&coverPlan&&<Modal title="补齐高清图" onClose={()=>{if(!pending)setModal(null);}}><div className="modal-content"><h3>为 {coverPlan.ids.length} 个本地视频补齐高清图</h3><p>先检查平台封面，必要时匹配本地视频的对应画面。原封面保留，匹配结果另存并标注来源。</p>{coverPlan.skipped>0&&<p className="muted small">已跳过 {coverPlan.skipped} 个图文作品或本地视频不完整的作品。</p>}<p className="muted small">只处理本次选择，普通下载不会自动匹配。开始后可在下载管理中暂停或取消。</p></div><footer className="modal-footer"><button className="button secondary" disabled={pending} onClick={()=>setModal(null)}>取消</button><button className="button primary" disabled={pending||!coverPlan.ids.length} onClick={()=>act(startCoverRepair)}>开始补齐 {coverPlan.ids.length} 个视频</button></footer></Modal>}
    {modal==='nasRestore'&&nasRestore&&<NASRestoreDialog Modal={Modal} api={api} request={nasRestore} progress={data.nasCatalogue} onClose={()=>setModal(null)} onDone={async result=>{setData(await api.state());setModal(null);setToast(`读取记录已恢复 ${result.restoredRecords||0} 个 · 文件恢复任务 ${result.queuedFiles||0} 个`);}}/>}
    {modal==='scopedDelete'&&scopedRequest&&<ScopedDeleteDialog Modal={Modal} api={api} request={scopedRequest} storage={storage} onClose={()=>setModal(null)} onStarted={()=>void deletionStarted()}/>}
    {modal==='scopedProgress'&&data.scopedDeletion&&<DeletionProgress Modal={Modal} api={api} operation={data.scopedDeletion} onRefresh={()=>api.state().then(setData).catch(e=>setToast(e.message))} onClose={()=>setModal(null)}/>}
    {modal==='deletionPending'&&<DeletionPendingPanel Modal={Modal} api={api} storage={storage} progress={data.deletionResolution} revision={data.deletionRevision} onClose={()=>setModal(null)}/>}
    {modal==='serverChecks'&&<Modal wide title="作品检查与补齐" className="defect-dialog" onClose={()=>act(async()=>{await refreshCatalogue();setModal(null);})}><ServerMaintenancePanel api={api} onCoverLoaded={work=>coverStatus(work,false,true)} initialId={checkId} initialState={checkReturn?.run===checkId?checkReturn:null} onClose={()=>act(async()=>{await refreshCatalogue();setModal(null);})} onDetail={(id,returnTo)=>act(()=>openStoredDetail(id,{returnTo}))}/></Modal>}
    {modal==='defects'&&<Modal wide title="作品检查与补齐" className="defect-dialog" description="按收藏顺序检查，只补齐缺失内容。" dismissible={!data.defectRepair?.running&&!pending} onClose={()=>setModal(null)}><DefectRepairPanel initialState={defectPanelState} onDetail={(id,returnTo)=>act(()=>openStoredDetail(id,{returnTo}))} report={defectReport} job={data.defectRepair} busy={pending} canWrite={!readOnly} getPage={api.defectPage} onVerify={input=>act(()=>verifySources(input))} onScan={input=>act(()=>scanDefects(input))} onStart={ids=>act(()=>startDefects(ids))} onStop={()=>api.stopDefectRepair().catch(e=>setToast(e.message))} onResume={()=>act(async()=>{await api.resumeDefectRepair();setData(await api.state());})} onOpenWork={id=>act(()=>api.openOriginal(id))} onExportDiagnostic={id=>act(()=>api.exportWorkDiagnostic(id))} onClose={()=>setModal(null)}/></Modal>}
    {modal==='repair'&&repairReport&&<Modal title="本地文件检查" description="后台检查已保存的作品，确认后才开始补齐。" dismissible={!(data.repairCheck?.running||repairReport.running||pending)} onClose={()=>setModal(null)}><RepairReport report={data.repairCheck?.running?{...data.repairCheck,items:[]}:repairReport} getPage={api.repairPage} busy={pending} onStop={()=>api.cancelRepairs().catch(e=>setToast(e.message))} onClose={()=>setModal(null)} onStart={()=>act(startRepair)}/></Modal>}
    {modal==='importBackup'&&importPreview&&<Modal title="导入已有资料" onClose={()=>{if(!pending)setModal('settings');}}><div className="modal-content"><p>将复制 {importPreview.works} 条有效作品记录和 {importPreview.files} 个现有文件（{size(importPreview.bytes)}）到备份版。</p><p>原版资料和登录凭据保留；备份版需要单独登录抖音。导入后可立即同步到 NAS。</p></div><footer className="modal-footer"><button className="button secondary" disabled={pending} onClick={()=>setModal('settings')}>取消</button><button className="button primary" disabled={pending} onClick={()=>act(async()=>{const r=await api.importExistingLibrary(importPreview.token);setData(await api.state());setModal('settings');setToast('已导入 '+r.works+' 条记录、'+r.files+' 个文件'+(r.errors.length?'，部分文件未复制，请检查':''));})}>{pending?'正在复制…':'复制导入'}</button></footer></Modal>}
    {modal==='backupConflict'&&<Modal title="处理双方更新" onClose={()=>setModal('settings')}><div className="modal-content"><p>本机和 NAS 都有尚未合并的修改，程序已停止覆盖。</p><p>采用 NAS 资料前，会把本机记录另存为恢复副本。本机视频、图片原文件保留；活动列表将使用 NAS 的记录。</p></div><footer className="modal-footer"><button className="button secondary" disabled={pending} onClick={()=>setModal('settings')}>保持只读</button><button className="button primary" disabled={pending} onClick={()=>act(()=>storageAction(()=>api.acceptRemoteBackup()))}>保存恢复副本并采用 NAS 资料</button></footer></Modal>}
    {modal==='exitBackup'&&<Modal title="还有内容未同步" onClose={()=>setModal(null)}><div className="modal-content"><p>本机有尚未同步到 NAS 的内容。换电脑前建议等同步完成；直接退出会把待同步内容保留在这台电脑。</p></div><footer className="modal-footer"><button className="button secondary" disabled={pending} onClick={()=>act(()=>api.finishBackupExit('keep'))}>保留本机，直接退出</button><button className="button primary" disabled={pending||!storage.writable} onClick={()=>act(()=>api.finishBackupExit('sync'))}>同步完成后退出</button></footer></Modal>}
    {modal==='logoutConfirm'&&<Modal title="暂停下载并退出登录？" description="退出登录可能影响资源地址刷新和后续下载。" onClose={()=>{if(!loggingOut)setModal(null);}}><div className="modal-content"><div className="info-box"><ShieldCheck size={19}/><p>已完整保存的文件不会重复下载。<br/>可安全续传的片段会保留，重新登录原账号后可手动继续。单独下载只能在本次运行中继续。</p></div></div><footer className="modal-footer"><button className="button secondary" onClick={()=>setModal(null)}>取消</button><button className="button primary" onClick={()=>act(()=>logout(true))}>暂停任务并退出登录</button></footer></Modal>}
    {modal==='readSummary'&&readSummary&&<Modal title="读取总结" className="read-history-dialog" onClose={()=>setModal(null)}><ReadSummary summary={readSummary} onClose={()=>setModal(null)} onLogs={()=>setModal('readLogs')}/></Modal>}
    {modal==='collectionBatchResults'&&data.collector.collectionBatch&&<Modal title={data.collector.collectionBatch?.includeTotal?"总收藏与自建收藏夹同步结果":"自建收藏夹同步结果"} className="collection-batch-dialog" onClose={()=>setModal(null)}><CollectionBatchResults batch={data.collector.collectionBatch} onClose={()=>setModal(null)} onLogs={()=>setModal('readLogs')}/></Modal>}
    {modal==='sourceFilter'&&<Modal title="按原作品状态筛选" onClose={()=>setModal(null)}><div className="modal-content"><ChoiceList values={[['all','全部原作品状态'],['unchecked',serverCatalogue?'未核验':'未核对'],['available',serverCatalogue?'正常':'可访问'],['unavailable','已失效（包括已下载作品）'],['unknown','暂无法确认']]} selected={sourceFilter} onChange={value=>{setSourceFilter(value);setModal(null);}}/></div></Modal>}
    {modal==='confirmSourceUnavailable'&&<Modal title="确认原作品已失效" onClose={()=>setModal(null)}><div className="modal-content"><p>请在抖音确认该作品已经失效后再标记。标记后停止该作品的自动下载与补齐，收藏、本地文件和 NAS 副本保留。</p><p>将记录为“用户确认失效”；以后可以再次核验，确认恢复后手动下载。</p></div><footer className="modal-footer"><button className="button secondary" disabled={pending} onClick={()=>setModal(null)}>取消</button><button className="button primary" disabled={pending} onClick={()=>act(async()=>{await api.markSourceUnavailable(manualSourceId,data.libraryRevision);await refreshSourceDetail(manualSourceId);setModal(null);setManualSourceId(null);setToast('已标记原作品失效，已有文件与备份保留');})}>确认标记已失效</button></footer></Modal>}
    {modal==='readLogs'&&<Modal title="读取日志" className="read-history-dialog" wide onClose={()=>setModal(null)}><ReadHistoryPanel api={api} onClose={()=>setModal(null)} onWork={(id,run)=>act(()=>openStoredDetail(id,{source:run?.scope}))} onLocate={(run,id)=>act(()=>locateReadWork(run,id))} onOriginal={id=>act(()=>api.openOriginal(id))}/></Modal>}
    {(readLaunch||data.collector.busy)&&<Modal dismissible={false} title={`读取「${data.collector.collectionBatch?.running?(data.collector.collectionBatch.includeTotal?'总收藏与自建收藏夹':'全部自建收藏夹'):progress?.name||'收藏'}」`} description="正在读取期间，请等候或使用下方的停止按钮。" onClose={()=>{}}><ReadProgress progress={progress??undefined} batch={data.collector.collectionBatch} preparingBatch={readLaunch?.batch} onStop={stopReading} stopping={stoppingRead} stopDisabled={stopDisabled}/></Modal>}
    {loggingOut&&<Modal dismissible={false} title="正在退出登录" onClose={()=>{}}><div className="logout-working"><LoaderCircle size={28} className="spin"/><p>正在保存下载进度并清理登录信息…</p><small>本地资料和媒体文件会保留</small></div></Modal>}
    {toast&&<Toast message={toast} onClose={()=>setToast('')}/>}
  </div>;
}
createRoot(document.getElementById('root')).render(api.windowRole==='verification'?<DetachedVerification api={api}/>:api.windowRole==='connection'?<ServerConnection api={api}/>:<SoundProvider><App/></SoundProvider>);
import './workspace.css';
