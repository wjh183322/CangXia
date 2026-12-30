import { randomUUID } from 'node:crypto';
import {workspaceProgress} from './server-workspace-watch.mjs';
// These are workspace operations bound to the connection on which the
// settings dialog was opened. The renderer cannot choose the command name,
// receipt owner, operation ID, HTTP route, or server-side execution role.
function registerScheduleHandlers(ipc,client){
  function check(epoch){
    const state=client.state();
    if(!state.owned || epoch!==state.epoch || state.backupPlans!==1)
      throw Error('当前连接不支持管理定时备份，请重新打开设置。');
  }
  const history=new Map([['runs','backup-runs'],['sources','backup-run-sources'],
    ['works','backup-run-works'],['removed','backup-removed']]);
  ipc('backupPlan','workspace',async epoch=>{
    check(epoch);
    const progress=client.progressEnabled===true;
    const result=await client.query('backup-plan',progress?{backupProgress:1}:{});
    check(epoch);
    return workspaceProgress(result,progress);
  });
  ipc('previewBackupPlan','workspace',(epoch,input)=>{
    check(epoch);
    return client.query('preview-backup-plan',input);
  });
  ipc('backupHistoryPage','workspace',(epoch,view,input)=>{
    check(epoch);
    const kind=history.get(view);
    if(!kind)throw Error('请选择定时备份记录。');
    return client.query(kind,input);
  });
  ipc('saveBackupPlan','workspace',(epoch,input)=>{
    check(epoch);
    if(!Number.isSafeInteger(input?.revision)||input.revision<0||
       input.confirmed!==true||typeof input.confirmFirstFolders!=='boolean'||
       typeof input.previewId!=='string'||!input.previewId)
      throw Error('请重新预览并确认定时备份范围。');
    const {revision,...payload}=input;
    return client.command({kind:'save-backup-plan',operationId:randomUUID(),entityVersion:revision,payload},epoch);
  });
  ipc('controlBackupPlan','workspace',(epoch,payload)=>{
    check(epoch);
    if(!Number.isSafeInteger(payload?.revision)||payload.revision<1||!['stop-run','disable'].includes(payload.action))
      throw Error('请刷新后重新选择要停止的计划或轮次。');
    return client.command({kind:'control-backup',operationId:randomUUID(),entityVersion:payload.revision,payload},epoch);
  });
}

export function registerWorkspaceStateHandlers({ipc,client}) {
  registerScheduleHandlers(ipc,client);
  const polls=new Map();
  ipc('state','workspace',()=>client.readWorkspaceState());
  ipc('pollState','workspace',async (id,restart,pace)=>{
    const key=client.epoch+':'+id;
    if (!Number.isSafeInteger(id) || id<1 || polls.has(key)) throw Error('状态查询编号无效。');
    const controller=new AbortController();
    polls.set(key,controller);
    try {
      const watch=client.workspaceWatch;
      const before=watch?.snapshot?.cursor;
      // A subscriber joining a full refresh or another wait did not open
      // a new watch. Only the initiating poll can use the one-time hint.
      const starting=restart===true&&watch?.active&&!client.stateRead;
      const state=await client.readWorkspaceState({poll:true,signal:controller.signal,restart:restart===true});
      if(!state || pace!==true)return state;
      // The main process derives both hints from the negotiated watch.
      // A fallback, unsolicited reset or empty reply cannot claim progress.
      const after=client.workspaceWatch?.snapshot?.cursor;
      const pollAdvanced=!!(before && after && client.workspaceWatch.active && restart!==true &&
        before.bootId===after.bootId && before.generation===after.generation &&
        before.streamId===after.streamId && after.sequence===before.sequence+1);
      const pollBaseline=!!(starting&&!controller.signal.aborted&&client.workspaceWatch===watch&&
        watch.active&&after?.sequence===1&&after.streamId!==before?.streamId);
      return {...state,pollAdvanced,pollBaseline};
    } catch(error) {
      if (controller.signal.aborted) return null;
      throw error;
    } finally {
      polls.delete(key);
    }
  });
  ipc('cancelStatePoll','workspace',id=>{
    if (Number.isSafeInteger(id)) polls.get(client.epoch+':'+id)?.abort();
  });
}

export function registerCatalogueHandlers({ ipc, client }) {
  ipc('serverRehearsal','workspace',input=>client.call('rehearsal',{input}));
  const command = (kind, payload) =>
    client.command({ kind, payload, operationId: randomUUID(), entityVersion: 0 });
  for (const [method,kind] of Object.entries({previewRemoval:'preview-removal',confirmRemoval:'confirm-removal',previewRestore:'preview-restore',restoreRemoval:'restore-removal',controlRemoval:'control-removal',startTrashProbe:'start-trash-probe',controlTrashProbe:'control-trash-probe'}))
    ipc(method,'workspace',payload=>command(kind,payload));
  for (const [method,kind] of Object.entries({removalStatus:'removal-status',removalHistory:'removal-history',trashStatus:'trash-status'}))
    ipc(method,'workspace',payload=>client.query(kind,payload??{}));
  const control = (action, ids = null, extra = {}) => command('control-download', { action, ids, ...extra });
  ipc('downloadPage', 'workspace', (query) => client.query('download-page', query));
  ipc('downloadBatch', 'workspace', (query) => client.query('download-batch', query));
  ipc('authorizeDownloadBatch','workspace',id=>command('authorize-download-batch',{id}));
  ipc('validateDownloadSelection','workspace',query=>client.query('validate-downloads',query));
  ipc('previewDownloads', 'workspace', (workIds) => client.query('preview-download', { workIds,admissionPreview:true }));
  ipc('repairVideoCover', 'workspace', (workIds, revision) =>
    command('enqueue-download', { workIds, selection: 'repair-cover', revision })
  );
  ipc('download', 'workspace', (workIds, options = {}) =>
    command('enqueue-download', {
      workIds,
      selection: options.scope || 'missing',
      revision: options.revision,...(options.previewId?{previewId:options.previewId}:{})
    })
  );
  ipc('setDownloadConcurrency', 'workspace', (value) => control('concurrency', null, { value }));
  ipc('pause', 'workspace', () => control('pause'));
  ipc('resume', 'workspace', () => control('resume'));
  ipc('setDownloadHold', 'workspace', (ids, held) => {
    if (typeof held !== 'boolean') throw Error('下载任务暂停操作无效。');
    return control(held ? 'hold' : 'release-hold', ids);
  });
  ipc('retryDownloads', 'workspace', (ids, options) =>
    control('retry', ids ?? null, options?.state === 'unavailable' ?
      { state: 'unavailable', retryVersion: options.retryVersion } : options?.state === 'failed' ? {state:'failed'} : {})
  );
  ipc('cancelDownloads', 'workspace', (ids, options) =>
    control('cancel', ids ?? null, { state: options?.state })
  );
  ipc('clearCompleted', 'workspace', (ids) => control('clear', ids ?? null));
  ipc('catalogueAction', 'workspace', (action, selection) =>
    client.command({
      operationId: randomUUID(),
      kind: 'catalogue-action',
      entityVersion: 0,
      payload: { action, selection }
    })
  );
  ipc('refreshSelection','workspace',async payload=>{
    try {return await client.query('refresh-selection',payload);}
    catch(error){
      if(error.code==='CATALOGUE_CHANGED')return {retryPage:true};
      throw error;
    }
  });
  ipc('cancelCatalogueSearch', 'workspace', id => client.cancelCatalogueSearch(id));
  ipc('listWorks', 'workspace', (payload, id) => client.listCataloguePage(payload, id));
  for(const [method,kind] of [['cataloguePosition','catalogue-position'],['catalogueChoices','catalogue-choices']])
    ipc(method,'workspace',(payload,id)=>id?client.readCatalogue(kind,payload,id):client.query(kind,payload));
  for (const [method, query] of Object.entries({
    previewDownloadSelection: 'download-selection',
    freezeSelection: 'freeze-selection',
    forgetSelection: 'forget-selection',
    resolveSelection: 'resolve-selection'
  }))
    ipc(method, 'workspace', (payload) => client.query(query, payload));
}
