const { contextBridge, ipcRenderer } = require('electron');
const methods = [
  'addAuthor', 'addCollections', 'archiveAuthor', 'audioCancel', 'audioPage', 'audioPause',
  'audioPrepare', 'audioRefresh', 'audioRelease', 'audioRenew', 'audioResume', 'audioSave',
  'audioStatus', 'cacheClear', 'cacheSettings', 'cacheStop', 'cancelBackup', 'cancelDownloads',
  'cancelCatalogueSearch', 'cancelGridCovers', 'cancelFileCheck', 'cancelQrLogin', 'cancelRepairs', 'cancelStorageSize', 'catalogueAction', 'catalogueChoices',
  'cataloguePosition', 'checkRepairs', 'checkSource', 'clearCompleted', 'clearReadHistory', 'confirmCollectionRead',
  'confirmRemoval', 'controlRead', 'controlRemoval', 'controlTrashProbe', 'defectOverview', 'defectPage',
  'download', 'downloadPage', 'exportWorkDiagnostic', 'finishLogin', 'flatCancel', 'flatClear',
  'flatOpen', 'flatPause', 'flatPrepare', 'flatResume', 'flatRetry', 'flatStart',
  'historyItems', 'importLink', 'inspectDefects', 'listDirectory', 'listWorks', 'logout',
  'makeDirectory', 'markSourceUnavailable', 'openCache', 'openDiagnostics', 'openOriginal', 'pause',
  'pickerLocations', 'downloadBatch', 'authorizeDownloadBatch', 'previewDownloadSelection', 'previewDownloads', 'previewRemoval', 'previewRestore', 'readAuthor',
  'readHistoryItems', 'readHistoryRuns', 'refreshFiles', 'refreshQrLogin', 'refreshStorageSize', 'refreshWorkCreators',
  'removalHistory', 'removalStatus', 'repairPage', 'repairVideoCover', 'reportCoverStatus', 'resolveSelection',
  'restoreRemoval', 'resume', 'resumeDefectRepair', 'resumeReconcile', 'retryDownloads', 'serverCommand',
  'serverConnect', 'serverGateReady', 'serverIdentity', 'serverReceipt', 'serverRelease', 'serverSession',
  'setDownloadHold', 'setDownloadConcurrency', 'setTags', 'showQrExternalPage', 'sourceLoginView', 'sourceManualLogin', 'sourceQrShown',
  'startDefectRepair', 'startQrLogin', 'startRead', 'startRepairs', 'startTrashProbe', 'startupReady',
  'freezeSelection', 'refreshSelection', 'forgetSelection',
  'backupPlan', 'previewBackupPlan', 'saveBackupPlan', 'controlBackupPlan', 'backupHistoryPage',
  'state', 'pollState', 'cancelStatePoll', 'stopDefectRepair', 'stopSync', 'stopWorkCreators', 'storageUsage', 'sync',
  'trashStatus', 'validateDefectSelection', 'validateDownloadSelection', 'verificationManual', 'verificationView', 'verifySources',
  'workDetail', 'serverRehearsal'
];
const api = {
  windowRole: typeof process === 'undefined' ? '' : process.argv.find(value=>value.startsWith('--cangxia-window='))?.slice(17)
};
for(const method of methods)api[method]=async(...args)=>{
  const result=await ipcRenderer.invoke('cangxia:'+method,...args);
  if(!result.ok)throw Error(result.error);
  return result.data;
};
// The main process owns coalescing because it observes commands and lease
// changes. Keep newer read progress ahead of a poll already crossing IPC.
const pollState=api.pollState;
let changeSequence=0;
api.pollState=async (id,restart,pace)=>{
  const sequence=changeSequence;
  const result=await pollState(id,restart===true,pace===true);
  return sequence===changeSequence ? result : null;
};
for(const [method,channel] of Object.entries({onChange:'change',onNotice:'notice',onServerSession:'server-session'})){
  api[method]=callback=>{
    const listener=(_event,value)=>{
      if(channel==='change' && (!value?.delta || value.collector || 'account' in value))changeSequence++;
      callback(value);
    };
    ipcRenderer.on('cangxia:'+channel,listener);
    return ()=>ipcRenderer.removeListener('cangxia:'+channel,listener);
  };
}
contextBridge.exposeInMainWorld('cangxia',Object.freeze(api));
