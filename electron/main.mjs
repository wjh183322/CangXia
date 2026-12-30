import {ServerMedia,attachMedia} from './server-media.mjs';
import {listDirectory,makeDirectory,pickerLocations} from './file-browser.mjs';
import {registerCatalogueHandlers,registerWorkspaceStateHandlers} from './server-ipc.mjs';
import {registerMaintenanceHandlers} from './server-maintenance.mjs';
import { app, BrowserWindow, protocol, ipcMain, powerMonitor, safeStorage, screen,shell,dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDiagnostics } from './diagnostics.mjs';
import {registerReadHandlers} from './server-reads.mjs';
import { connectionProfile, ServerClient } from './server-client.mjs';
import { serverIdentity, serverProfilePath } from '../shared/server-identity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const development = !app.isPackaged && process.env.CANGXIA_DEV === '1';
const devOrigin = 'http://127.0.0.1:5173';
const profile = serverProfilePath(app.getPath('appData'));
app.setName(serverIdentity.productName);
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
if (process.platform === 'win32') app.setAppUserModelId(serverIdentity.appId);
if (!app.requestSingleInstanceLock()) app.exit(0);

protocol.registerSchemesAsPrivileged([{scheme:'app-media',privileges:{standard:true,secure:true,stream:true,supportFetchAPI:true}}]);
let media;
let verification,verificationId;
function closeVerification(){
  if(alive(verification))verification.destroy();
  verification=null;verificationId=null;
}
let gate,
  workspace,
  client,
  quitting = false,
  closing = false;
const alive = (w) => w && !w.isDestroyed();
function discardWorkspace() {
  closeVerification();
  const old = workspace;
  workspace = null;
  if (!alive(old)) return;
  const session = old.webContents.session;
  old.hide();
  old.webContents.setAudioMuted(true);
  old.webContents.stop();
  old.destroy();
  void Promise.allSettled([session.closeAllConnections(), session.clearCache(), session.clearStorageData()]);
}
function changed(state) {
  if (!state.owned) {
    discardWorkspace();
    void media?.reset();
    if (!quitting && alive(gate)) gate.show();
  }
  for (const window of [gate, workspace])
    if (alive(window)) window.webContents.send('cangxia:server-session', state);
}
function createWindow(role) {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    title: serverIdentity.productName,
    icon: path.join(here, '..', 'assets', 'icon.ico'),
    useContentSize: true,
    width: Math.min(1400, Math.floor(area.width * 0.94)),
    height: Math.min(area.height - 40, Math.floor(area.height * 0.92)),
    show: false,
    backgroundColor: '#f7f8fa',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      partition: 'cangxia-' + role + '-' + randomUUID(),
      additionalArguments: ['--cangxia-window=' + role]
    }
  });
  const wc = win.webContents;
  if(role==='library'){
    const epoch=client.epoch;
    wc.session.protocol.handle('app-media',req=>media.protocol(req,epoch));
  }
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  // Protected content is fetched by the pinned main-process transport only.
  wc.session.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => {
      const origin = new URL(details.url).origin;
      const devAsset = development && (origin === devOrigin || origin === 'ws://127.0.0.1:5173');
      callback({ cancel: !devAsset });
    }
  );
  return win;
}
const loadWindow = (win) =>
  development ? win.loadURL(devOrigin) : win.loadFile(path.join(here, '..', 'dist', 'index.html'));
function from(event, window) {
  return (
    alive(window) && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
  );
}
async function publishSourceState(win) {
  if (win !== workspace || !alive(win)) return;
  const { account, collector } = await client.query('state');
  if (win === workspace && alive(win))
    win.webContents.send('cangxia:change', { delta: true, account, collector, sourceRecovering: win.sourceRecovering });
}
function workspaceState(data, win) {
  return { ...data, sourceRecovering: win.sourceRecovering, flatQueue: media.queue.state(), mediaCache: media.cache.summary() };
}
async function recoverWorkspaceSource(win, epoch) {
  const current = () => workspace === win && alive(win) && client.epoch === epoch && win.sourceRecovering;
  try {
    try {
      await client.call('identity/recover', {});
    } catch (error) {
      if (!current() || !['SOURCE_READ_FAILED', 'SOURCE_TIMEOUT', 'SOURCE_UPSTREAM_UNAVAILABLE'].includes(error.code))
        throw error;
      await delay(750);
      if (current()) await client.call('identity/recover', {});
    }
  } catch (error) {
    if (current()) win.webContents.send('cangxia:notice', error.message);
  } finally {
    if (current()) {
      win.sourceRecovering = false;
      await publishSourceState(win).catch(() => {});
    }
  }
}
function ipc(name, access, action) {
  ipcMain.handle('cangxia:' + name, async (event, ...args) => {
    const win = workspace;
    let interruptedRecovery = false;
    try {
      const onGate = from(event, gate),
        onWorkspace = from(event, workspace);
      const onVerification=from(event,verification);
      if (!(access === 'gate' ? onGate : access === 'both' ? onGate || onWorkspace : access==='verification'?onVerification:onWorkspace))
        throw Error('当前窗口无使用权。');
      if (onWorkspace||onVerification) client.assert();
      const epoch=client.epoch;
      if (onWorkspace && win.sourceRecovering && ['startQrLogin', 'finishLogin', 'cancelQrLogin', 'logout'].includes(name)) {
        win.sourceRecovering = false;
        interruptedRecovery = true;
      }
      let data=await action(...args);
      if((onWorkspace||onVerification) && name!=='serverRelease')client.assert(epoch);
      if(onWorkspace && name==='listWorks')data={...data,items:data.items.map(w=>attachMedia(w,client.grant.libraryId))};
      if(onWorkspace && name==='workDetail')data=attachMedia(data,client.grant.libraryId);
      if(onWorkspace && data?.storage?.mode==='server')data=workspaceState(data,win);
      return {ok:true,data};
    } catch (error) {
      if (win === workspace && from(event, win) && /^(?:SOURCE_|LOGIN_REQUIRED$|ACCOUNT_MISMATCH$|MANUAL_UNAVAILABLE$)/.test(error.code)) {
        if (win.sourceRecovering && error.code === 'LOGIN_REQUIRED')
          return { ok: false, error: '正在核验已保存的抖音账号，请稍候。' };
        await publishSourceState(win).catch(() => {});
      }
      return { ok: false, error: error.message };
    } finally {
      if (interruptedRecovery) await publishSourceState(win).catch(() => {});
    }
  });
}
async function openWorkspace(config, displayedEpoch) {
  if (!Number.isSafeInteger(displayedEpoch)) throw Error('资料库已锁定，请重新连接。');
  const { attempt } = await client.connect(config, displayedEpoch);
  const state = await client.acquire(attempt, { workspace: true }),
    epoch = state.epoch;
  client.assert(epoch);
  const win = createWindow('library');
  win.sourceRecovering = true;
  workspace = win;
  win.on('close', (event) => {
    if (quitting || workspace !== win) return;
    event.preventDefault();
    void quit();
  });
  win.webContents.on('render-process-gone', () => {
    if (workspace === win) client.lock('资料库窗口已关闭。');
  });
  try {
    await loadWindow(win);
    client.assert(epoch);
    if (workspace !== win) throw Error('资料库已锁定。');
  } catch (error) {
    if (client.epoch === epoch) client.lock(error.message);
    throw error;
  }
  return state;
}
async function quit() {
  if (closing) return;
  closing = true;
  if(alive(workspace)&&!(await confirmExportExit())){closing=false;return;}
  quitting = true;
  discardWorkspace();
  try {
    if (client?.state().owned) await client.release();
  } catch {
    /* Outstanding operation identities remain in the encrypted profile. */
  } finally {
    client?.lock();
    await media?.cleaning;
    app.exit(0);
  }
}
async function confirmExportExit(){
  if(!media?.queue.state().batches.some(b=>!b.canceled&&(b.failed||b.jobs.some(j=>['running','waiting'].includes(j.state)))))return true;
  const {response}=await dialog.showMessageBox(workspace,{type:'question',buttons:['返回藏匣','取消未完成导出并继续'],defaultId:0,cancelId:0,message:'本次 Windows 导出尚未结束。退出后保留已完成文件，取消剩余项目。'});
  return response===1;
}

app.on('second-instance', () => {
  const win = alive(workspace) ? workspace : gate;
  if (alive(win)) {
    win.show();
    win.focus();
  }
});
app.on('before-quit', (event) => {
  if (!quitting) {
    event.preventDefault();
    void quit();
  }
});
app.on('window-all-closed', () => {
  if (!quitting) void quit();
});
app
  .whenReady()
  .then(async () => {
    const diagnostics = createDiagnostics(profile);
    diagnostics.record({ event: 'startup', version: serverIdentity.version });
    client = new ServerClient({ profile: connectionProfile(profile, safeStorage), onChange: changed });
    for (const event of ['suspend', 'resume', 'lock-screen'])
      powerMonitor.on(event, () => client.lock('电脑已锁定、睡眠或唤醒，请重新取得使用权。'));
    gate = createWindow('connection');
    ipc('serverIdentity', 'both', () => serverIdentity);
    ipc('serverSession', 'both', () => client.state());
    ipc('serverGateReady', 'gate', () =>
      diagnostics.record({ event: 'startup-stage', name: 'connection-visible' })
    );
    ipc('serverConnect', 'gate', openWorkspace);
    ipc('cancelBackup','gate',async()=>{
      if(client.state().owned)await client.release();
      else client.lock('已停止等待连接。');
      return client.state();
    });
    ipc('serverRelease', 'workspace', async () => {
      if(!(await confirmExportExit()))throw Error('已保留本次导出及使用权。');
      return client.release();
    });
    ipc('serverReceipt', 'workspace', (id) => client.receipt(id));
    ipc('serverCommand', 'workspace', (command) => client.command(command));
    const notifyMedia=()=>{if(alive(workspace)&&client.state().owned)workspace.webContents.send('cangxia:change',{delta:true,flatQueue:media.queue.state(),mediaCache:media.cache.summary()});};
    media=new ServerMedia({client,profile,notify:notifyMedia});
    const handle=(name,fn)=>ipc(name,'workspace',fn);
    handle('flatPrepare',(...args)=>media.prepare(...args));
    handle('flatStart',(...args)=>media.start(...args));
    for(const action of ['Pause','Resume','Retry','Cancel','Clear'])
      handle('flat'+action,id=>media.queue[action.toLowerCase()](id));
    const openDirectory=async dir=>{const error=await shell.openPath(dir);if(error)throw Error(error);};
    registerMaintenanceHandlers({ipc,client,diagnostics,cache:media.cache,openDirectory,chooseDiagnostic:options=>dialog.showSaveDialog(workspace,options)});
    handle('flatOpen',id=>openDirectory(media.queue.checkDirectory(media.queue.get(id).directory)));
    handle('openCache',()=>{const dir=media.cache.directory;if(!fs.lstatSync(dir).isDirectory()||fs.realpathSync(dir)!==dir)throw Error('缓存目录已变化。');return openDirectory(dir);});
    handle('cancelGridCovers',ids=>media.cancelGridCovers(ids));
    handle('cacheSettings',input=>media.cache.setLimits(input));
    handle('cacheClear',scopes=>media.cache.clearCancellable(scopes,notifyMedia,client.signal()));
    handle('cacheStop',()=>media.cache.stopClear());
    handle('pickerLocations',()=>pickerLocations(id=>app.getPath(id)));
    handle('listDirectory',dir=>listDirectory(dir,'directory'));
    handle('makeDirectory',makeDirectory);
    handle('audioPrepare',(...args)=>media.prepareAudio(...args));
    handle('audioRelease',(...args)=>media.release(...args));
    handle('audioRenew',(...args)=>media.renew(...args));
    handle('audioStatus',async id=>{
      const work=await client.query('work-detail',{id});
      const item=work?.media.find(m=>m.key==='audio');
      if(!item?.saved)return {nasSaved:false,available:!!item,versionMismatch:!!work?.audioVersionMismatch};
      const probe=await media.raw(item,{signal:client.signal(),head:true});
      try{return {nasSaved:probe.statusCode===200,available:probe.statusCode===200,missing:probe.statusCode!==200};}
      finally{probe.destroy();}

    });
    handle('audioRefresh',id=>client.call('media/refresh-audio',{id}));
    handle('audioSave',async(workIds,mode)=>{
      if(mode!=='nas')throw Error('正式配乐保存在 NAS。');
      const receipt=await client.command({kind:'enqueue-download',operationId:randomUUID(),entityVersion:0,payload:{workIds,selection:'audio'}});
      const state=await client.query('state');
      if(alive(workspace))workspace.webContents.send('cangxia:change',workspaceState(state,workspace));
      return receipt;
    });
    handle('audioPage',(page,filter)=>client.query('audio-page',{page,filter}));
    for(const action of ['Pause','Resume','Cancel'])
      handle('audio'+action,()=>client.command({kind:'control-audio',operationId:randomUUID(),entityVersion:0,payload:{action:action.toLowerCase()}}));
    registerCatalogueHandlers({ipc,client});
    registerReadHandlers({ipc,client,openExternal:url=>shell.openExternal(url),notify:value=>{
      if (!value.delta) client.invalidateWorkspaceState();
      if(alive(workspace)&&client.state().owned)workspace.webContents.send('cangxia:change',workspaceState(value,workspace));
    }});
    registerWorkspaceStateHandlers({ipc,client});
    ipc('startQrLogin', 'workspace', () => client.call('source/open', {}));
    ipc('showQrExternalPage','workspace',async viewId=>{
      const epoch=client.epoch;
      await client.call('source/view',{viewId});
      client.assert(epoch);
      if(alive(verification)&&verificationId===viewId){verification.focus();return {shown:true};}
      closeVerification();
      const win=createWindow('verification');verification=win;verificationId=viewId;
      win.setParentWindow(workspace);win.setTitle('抖音官方验证');win.setSize(500,640);
      try{await loadWindow(win);client.assert(epoch);if(verification!==win)throw Error('验证流程已结束。');win.show();return {shown:true};}
      catch(e){if(verification===win)closeVerification();throw e;}
    });
    ipc('verificationView','verification',()=>client.call('source/view',{viewId:verificationId}));
    ipc('verificationManual','verification',input=>client.call('source/manual',{viewId:verificationId,input}));
    ipc('sourceLoginView', 'workspace', viewId => client.call('source/view', {viewId}));
    ipc('refreshQrLogin', 'workspace', viewId => client.call('source/refresh', {viewId}));
    ipc('cancelQrLogin', 'workspace', viewId => {if(verificationId===viewId)closeVerification();return client.call('source/cancel', {viewId});});
    ipc('sourceQrShown','workspace',(viewId,token)=>client.call('source/shown',{viewId,token}));
    ipc('sourceManualLogin', 'workspace', (viewId,input) => client.call('source/manual', {viewId,input}));
    ipc('finishLogin', 'workspace', async () => {const value=await client.call('identity/verify', {});closeVerification();return value;});
    ipc('logout', 'workspace', async () => {
      await client.call('source/logout', {});
      return client.query('state');
    });
    ipc('startupReady', 'workspace', () => {
      const win = workspace;
      if (win.sourceRecovering && !win.sourceRecovery)
        win.sourceRecovery = recoverWorkspaceSource(win, client.epoch);
      win.show();
      gate.hide();
      return { ready: true };
    });
    ipc('setTags', 'workspace', (id, tags, entityVersion) =>
      client.command({
        operationId: randomUUID(),
        kind: 'set-tags',
        payload: { id, tags },
        entityVersion
      })
    );
    gate.on('close', (event) => {
      if (!quitting) {
        event.preventDefault();
        void quit();
      }
    });
    await loadWindow(gate);
    gate.show();
  })
  .catch((error) => {
    console.error('Windows 客户端启动失败', error.message);
    app.exit(1);
  });
