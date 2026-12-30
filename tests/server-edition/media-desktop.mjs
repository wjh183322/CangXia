import { app, BrowserWindow, powerMonitor, shell } from 'electron';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { requestedVisible } from './hidden-desktop.mjs';
import { setTimeout as delay } from 'node:timers/promises';
const root = process.env.CANGXIA_MEDIA_FIXTURE,
  config = JSON.parse(fs.readFileSync(path.join(root, 'connection.json')));
assert.match(config.url,/^https:\/\/127\.0\.0\.1:\d+$/);
app.setPath('appData', root);
app.commandLine.appendSwitch('disable-gpu');
// Optional fault at the second delivery, after the panel decoded the
// restored synthetic image and the NAS accepted the recovery report.
const {ServerMedia}=await import('../../electron/server-media.mjs');
const originalProtocol=ServerMedia.prototype.protocol;
let exportStage='not started';
function exportError(error){
  const code=String(error?.code??'');
  if(/^[A-Z_]{2,36}$/.test(code))return code;
  const text=String(error?.message??'');
  if(/选择范围|清单已变化/.test(text))return 'selection-changed';
  if(/目录|文件夹/.test(text))return 'directory';
  if(/已过期/.test(text))return 'expired';
  if(/锁定|使用权/.test(text))return 'grant';
  return 'other';
}
const prepareExport=ServerMedia.prototype.prepare, startExport=ServerMedia.prototype.start;
ServerMedia.prototype.prepare=function(...args){
  exportStage='prepare';
  try{
    const plan=prepareExport.apply(this,args);
    exportStage=plan.nonempty?'nonempty':'prepared';
    return plan;
  }catch(error){exportStage+=' '+exportError(error);throw error;}
};
ServerMedia.prototype.start=function(...args){
  exportStage='start';
  const job=startExport.apply(this,args);
  job.then(result=>{exportStage=result.needsConfirmation?'confirm':'queued';},
    error=>{exportStage+=' '+exportError(error);});
  return job;
};
const repaintStatuses=[];
const dropRepaint=process.env.CANGXIA_TEST_DROP_FIRST_REPAINT==='1';
ServerMedia.prototype.protocol=async function(request,epoch){
  const url=new URL(request.url);
  if(url.searchParams.get('card')!=='1'||url.searchParams.get('reloadCover')!=='1'||
      !url.pathname.includes('42%3Aimage-0'))return originalProtocol.call(this,request,epoch);
  const response=dropRepaint && !repaintStatuses.length ? new Response(null,{status:503}) :
    await originalProtocol.call(this,request,epoch);
  repaintStatuses.push(response.status);
  return response;
};
await import('../../electron/main.mjs');
let win,
  stage = '';
async function wait(check, label) {
  stage = label;
  for (let i = 0; i < 180; i++) {
    if (await check()) return;
    await delay(50);
  }
  if(label==='.flat-directory'||label==='export complete'){
    const evidence=await js('JSON.stringify(window.exportProbe)');
    console.error('Export timing',exportStage,evidence);
  }
  if(label==='missing card hidden'||label==='same-version grid recovery'){
    const picture=await js(`(()=>{const node=document.querySelector('[data-work-id="42"] .cover-button img');
      return node&&{complete:node.complete,width:node.naturalWidth,style:node.style.display,
        saved:node.src.includes('image-0'),present:node.hasAttribute('src'),load:node.src.includes('reloadCover'),
        visibility:document.visibilityState,viewport:[window.innerWidth,window.innerHeight],
        box:node.closest('.cover-button')?.getBoundingClientRect().toJSON(),
        bounds:node.closest('.work-scroll')?.getBoundingClientRect().toJSON()};})()`);
    const count=await js("window.cangxia.defectOverview({}).then(r=>r.problems.cover??0)");
    throw Error('Card status: '+JSON.stringify({picture,count,repaintStatuses}));
  }
  if(label==='export complete'){
    const summary=await js(`window.cangxia.state().then(s=>s.flatQueue.batches.map(b=>({
      complete:b.complete,failed:b.failed,paused:b.paused,jobs:b.jobs.map(j=>({state:j.state,done:j.done,total:j.total,
      reason:/清单已变化/.test(j.message)?'selection changed':/目录已变化/.test(j.message)?'directory changed':/校验/.test(j.message)?'verification':'other'}))})))`);
    throw Error('Timed out waiting for export at '+exportStage+': '+JSON.stringify(summary));
  }
  throw Error(
    'Timed out: ' +
      label +
      ' ' +
      JSON.stringify(
        BrowserWindow.getAllWindows().map((w) => [
          w.isVisible(),
          w.webContents.getURL(),
          w.webContents.isLoading()
        ])
      )
  );
}
const js = (code) => win.webContents.executeJavaScript(code, true);
const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click()`);
const button = (label) =>
  js(
    `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)} && !b.disabled).click()`
  );
const visible = (selector) =>
  wait(() => js(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
const escape = () => js("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
app.whenReady().then(async () => {
  try {
    await wait(() => {
      win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html'));
      return win && !win.webContents.isLoading();
    }, 'connection');
    const gate = win;
    async function connect() {
      const deadline = Date.now() + 24000;
      for (;;) {
        const epoch = (await gate.webContents.executeJavaScript('window.cangxia.serverSession()')).epoch;
        try {
          await gate.webContents.executeJavaScript(
            `window.cangxia.serverConnect(${JSON.stringify(config)},${epoch})`
          );
          break;
        } catch (e) {
          if (Date.now() > deadline || !e.message.includes('正在使用')) throw e;
          await delay(600);
        }
      }
      await wait(() => {
        win = BrowserWindow.getAllWindows().find((w) => w !== gate && requestedVisible(w));
        return win;
      }, 'workspace');
      await visible('[data-work-id="41"]');
    }
    await connect();
    await wait(
      () => js('document.querySelector(\'[data-work-id="41"] img\')?.naturalWidth===1'),
      'PNG cover'
    );
    assert.deepEqual(await js(`(() => {
      const image = document.querySelector('[data-work-id="41"] img');
      return [new URL(image.src).searchParams.get('card'), image.decoding, image.fetchPriority];
    })()`), ['1','async','high']);
    assert.equal(await js(`document.querySelector('[data-work-id="41"] .invalid-badge')`),null);
    assert.match(await js(`document.querySelector('[data-work-id="42"] .invalid-badge')?.textContent`),/待确认/);
    await click('[data-work-id="41"] .cover-button');
    await wait(() => js('document.querySelector(".detail-media video")?.videoWidth===64'), 'H264 metadata');
    assert.match(await js('document.querySelector(".source-status-box").textContent'),/原作品状态：正常.*尚未单独核验/);
    assert.equal(await js(`new URL(document.querySelector(".detail-media video").poster).searchParams.has('card')`), false);
    // This generated clip is 12 fps. A changed currentTime alone does not
    // establish that the decoder produced a frame from the requested point.
    await js('var v=document.querySelector(".detail-media video");v.pause()');
    for(const target of [1.5,0.25,1]){
      stage='H264 seek '+target;
      const frame=await js(`new Promise((resolve,reject)=>{
        const at=${target};
        let sought=false,shown;
        const timer=setTimeout(()=>reject(Error('seek timeout '+[sought,shown,v.currentTime,v.readyState])),5000);
        function verify(){
          if(!sought||shown===undefined)return;
          clearTimeout(timer);
          resolve({time:v.currentTime,shown,ready:v.isConnected&&v.paused&&!v.seeking&&v.readyState>=2});
        }
        v.addEventListener('seeked',()=>{sought=true;verify();},{once:true});
        v.requestVideoFrameCallback(function displayed(_,frame){
          if(Math.abs(frame.mediaTime-at)>1/12)return v.requestVideoFrameCallback(displayed);
          shown=frame.mediaTime;
          verify();
        });
        v.currentTime=at;
      })`);
      assert.ok(frame.ready&&Math.abs(frame.time-target)<0.1&&Math.abs(frame.shown-target)<=1/12,JSON.stringify(frame));
    }
    await js('v.play()');
    await wait(() => js('v.isConnected && v.currentTime>1.15'), 'H264 playback after seek');
    await button('核验原作品状态');
    await wait(() => js('document.querySelector(".source-status-box")?.textContent.includes("暂无法确认")'), 'inconclusive source verdict');
    await escape();
    await wait(() => js(`document.querySelector('[data-work-id="41"] .invalid-badge')?.textContent.includes('待确认')`), 'grid reflects source check');
    await click('[data-work-id="42"] .cover-button');
    await visible('.asset-strip a');
    await click('.asset-strip a');
    await wait(
      () =>
        js('[...document.querySelectorAll(".image-gallery img")].filter(i=>i.naturalWidth===1).length===2'),
      'gallery PNGs'
    );
    await escape();
    await visible('[aria-label="播放图文配乐"]');
    await click('[aria-label="播放图文配乐"]');
    await wait(() => js('document.querySelector("audio")?.currentTime>0.1'), 'unarchived WAV playback');
    await click('[aria-label="暂停图文配乐"]');
    await wait(
      () => js('!document.querySelector("audio") || document.querySelector("audio").paused'),
      'audio pause'
    );
    await button('保存／补齐 NAS 配乐');
    await wait(() => js('window.cangxia.audioStatus("42").then(s=>s.nasSaved)'), 'permanent NAS audio');
    // Saving audio bytes precedes the metadata/queue commit. The export below deliberately
    // tests a stable confirmed catalogue revision, after the independent audio write settles.
    await wait(()=>js("window.cangxia.downloadPage({tab:'all'}).then(r=>r.jobs.some(j=>j.id==='audio:42'&&j.downloadState==='complete'))"),'audio registration before export');
    await escape();
    await js("[...document.querySelectorAll('.main-nav button, nav button')].find(b=>b.textContent.includes('NAS 媒体库')).click()");
    await visible('[data-work-id="44"] .local-size-label');
    assert.equal(await js("document.querySelector('[data-work-id=\"44\"] .local-size-label').textContent"),'15.7 KB 已登记文件');
    assert.equal(await js("document.querySelector('[data-work-id=\"44\"] .download-badge').textContent"),'仅配乐');
    assert.doesNotMatch(await js("document.querySelector('[data-work-id=\"42\"] .local-size-label').textContent"),/共享|另计/);
    await button('账号收藏');
    // Work 43 also belongs to the outgoing NAS page. Wait for its replacement
    // and the end of the catalogue query before clicking the enabled control.
    await wait(() => js(`(() => {
      if (document.querySelector('[data-work-id="44"]')) return false;
      const checkbox = document.querySelector('[data-work-id="43"] .card-checkbox:not(:disabled)');
      if (!checkbox) return false;
      checkbox.click();
      return true;
    })()`), 'select work in account collection');
    await visible('.selection-dock[aria-busy="false"] .button:not(:disabled)');
    // Only observe this synthetic window. Record the short-lived error category,
    // never account data or paths, even if the toast disappears before timeout.
    await js(`(() => {
      window.exportProbe={};
      const probe=new MutationObserver(()=>{
        const text=document.querySelector('.toast span')?.textContent;
        if(!text)return;
        window.exportProbe.notice=/资料库或选择范围|导出清单|原选择/.test(text)?'selection':
          /使用权|连接/.test(text)?'connection':/目录|文件夹/.test(text)?'directory':'other';
      });
      probe.observe(document.body,{subtree:true,childList:true,characterData:true});
      window.stopExportProbe=()=>probe.disconnect();
    })()`);
    await button('单独下载');
    await visible('.flat-directory');
    await click('.flat-directory');
    await visible('.picker-address input');
    const dir = path.join(root, 'export');
    await wait(
      () => js('document.querySelector(".file-entries")?.getAttribute("aria-busy")==="false"'),
      'picker ready'
    );
    await js(
      `var input=document.querySelector('.picker-address input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(dir)});input.dispatchEvent(new Event('input',{bubbles:true}));`
    );
    await button('前往');
    await wait(
      () => js(`document.querySelector('.picker-selected strong')?.textContent===${JSON.stringify(dir)}`),
      'chosen output'
    );
    await button('使用此目录');
    // The confirmation is a different dialog. Wait for the chosen path to
    // reach the enabled control, then submit once without accepting a retry.
    await wait(()=>js(`document.querySelector('.flat-directory span')?.textContent===${JSON.stringify(dir)}
      && !!document.querySelector('.flat-setup + .modal-footer .primary:not(:disabled)')`),'export destination ready');
    await button('开始单独下载');
    await wait(() => js("document.querySelector('.flat-badge')?.textContent==='已完成'"), 'export complete');
    await js('window.stopExportProbe()');
    let opened;
    shell.openPath = async (dir) => {
      opened = dir;
      return '';
    };
    await click('.flat-path');
    await wait(() => opened === dir, 'open export folder');
    assert.ok(fs.existsSync(path.join(dir, '0001_样本_43_01.png')));
    await escape();
    await wait(()=>js("window.cangxia.downloadPage({tab:'all'}).then(r=>r.jobs.some(j=>j.id==='audio:42'&&j.downloadState==='complete'))"),'audio finalized');
    const conn=new DatabaseSync(path.join(root,'volume','cangxia-server','library.sqlite'),{readOnly:true});
    const audioFile=path.join(root,'volume','cangxia-server','media',conn.prepare("SELECT relative_path FROM archive_resources WHERE work_id='42' AND key='audio'").get().relative_path);
    conn.close();
    fs.renameSync(audioFile,audioFile+'.fixture');
    await js('window.cangxia.pause()');
    await button('检查与补齐');
    await wait(()=>js("document.querySelector('.defect-tabs .active')?.textContent==='当前问题' && !!document.querySelector('[aria-label=\"选择作品 42\"]')"),'current issues first');
    const panelHeight=()=>js("document.querySelector('.defect-dialog').getBoundingClientRect().height");
    const initialHeight=await panelHeight();
    await button('历史检查');
    await wait(()=>js("!!document.querySelector('[data-check-state]')&&!document.querySelector('.defect-list input[type=checkbox]')"),'read-only history');
    assert.ok(Math.abs((await panelHeight())-initialHeight)<1);
    await button('当前问题');
    // Work 42 started with unknown availability. Recheck just that source
    // before requesting a new external transfer under the scoped protocol.
    await wait(()=>js("!!document.querySelector('[aria-label=\\\"选择作品 42\\\"]')"),'issue selection after history');
    await js(`[...document.querySelector('[aria-label="选择作品 42"]').closest('article').querySelectorAll('button')]
      .find(b=>b.textContent.trim()==='核验此作品来源').click()`);
    await wait(()=>js(`document.querySelector('[data-check-state="complete"]')?.textContent.startsWith('来源核验')
      && document.querySelector('.defect-list')?.textContent.includes('来源正常')`),'verified source from current issue');
    await button('检查全部文件');
    const marked='input[aria-label="选择作品 42"]';
    // The previous source report can be complete while the new file check
    // is still starting. Only interact with the latter's rendered selection.
    await wait(()=>js(`document.querySelector('[data-check-state="complete"]')?.textContent.startsWith('文件检查')
      && !!document.querySelector(${JSON.stringify(marked)})`),'file check with work 42 complete');
    // A fresh issue check must keep the selected issue type without
    // starting a download before the operator confirms its new report.
    await button('当前问题');
    await visible(marked);
    await js(`(()=>{const filter=document.querySelectorAll('.defect-filters select')[2];filter.value='files';
      filter.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await wait(()=>js(`document.querySelectorAll('.defect-filters select')[2]?.value==='files'
      && !!document.querySelector(${JSON.stringify(marked)})`),'current file issues');
    await click(marked);
    await button('复查所选文件');
    await wait(()=>js(`document.querySelector('[data-check-state="complete"]')?.textContent.startsWith('文件检查')
      && document.querySelectorAll('.defect-filters select')[2]?.value==='files'
      && !!document.querySelector(${JSON.stringify(marked)})`),'scoped report keeps the selected stage');
    assert.equal(await js("window.cangxia.downloadPage({tab:'all'}).then(r=>r.jobs.find(j=>j.id==='audio:42')?.downloadState)"),'complete');
    await click(marked);await button('复查并处理所选文件');
    await wait(()=>js("!!document.querySelector('[data-repair-job][data-job-state=queued]')"),'repair queued');
    await js("window.cangxia.cancelDownloads(['audio:42'])");
    await wait(()=>js("!!document.querySelector('[data-repair-job][data-job-state=cancelled]')"),'visible result follows queued repair cancellation');
    await button('历史检查');
    await wait(()=>js(`document.querySelector('.defect-list')?.textContent.includes('后续处理')
      && !!document.querySelector('[data-repair-job][data-job-state=cancelled]')
      && !document.querySelector('.defect-list input[type=checkbox]')`),'history separates the initial observation and later cancellation');
    assert.ok(Math.abs((await panelHeight())-initialHeight)<1);
    await escape();fs.renameSync(audioFile+'.fixture',audioFile);await js('window.cangxia.resume()');
    // Temporarily make the synthetic album directory unavailable. Moving
    // the file itself would change its registered change stamp and must
    // still fail the integrity check, even after it is moved back.
    await button('作者作品');
    await wait(()=>js("!document.querySelector('[data-work-id=\"42\"]')"),'old grid unmounted');
    const files=new DatabaseSync(path.join(root,'volume','cangxia-server','library.sqlite'),{readOnly:true});
    const imagePath=path.join(root,'volume','cangxia-server','media',files.prepare("SELECT relative_path FROM archive_resources WHERE work_id='42' AND key='image-0'").get().relative_path);
    files.close();
    const originalBytes=fs.readFileSync(imagePath);
    const album=path.dirname(imagePath);
    const mediaRoot=path.resolve(root,'volume','cangxia-server','media');
    assert.ok(path.resolve(album).startsWith(mediaRoot+path.sep));
    assert.ok(!fs.existsSync(album+'.test-withheld'));
    // Unmounting the grid does not mean the last cover handle is closed
    // on Windows. Retry only the temporary fixture move, never a media read.
    async function moveAlbum(from,to) {
      for (let attempt=0;;attempt++) {
        try { return await fs.promises.rename(from,to); }
        catch(error) {
          if (attempt>=20 || !['EPERM','EBUSY','EACCES'].includes(error.code)) throw error;
          await delay(50);
        }
      }
    }
    await moveAlbum(album,album+'.test-withheld');
    try{
      await button('账号收藏');
      await wait(()=>js(`document.querySelector('[data-work-id="42"] .cover-button img')?.style.display==='none'`),'missing card hidden');
      await wait(()=>js("window.cangxia.defectOverview({}).then(r=>r.problems.cover===1)"),'one failure recorded');
      await button('检查与补齐');
      await wait(()=>js(`[...document.querySelectorAll('.defect-list button')].some(b=>b.textContent.trim()==='重新加载封面')`),'retry cover in current issues');
      await button('重新加载封面');
      await wait(()=>js("document.querySelector('.defect-dialog')?.textContent.includes('当前封面仍无法显示')"),'absent image retains its issue');
      assert.equal(await js("window.cangxia.defectOverview({}).then(r=>r.problems.cover)"),1);
    }finally{
      await moveAlbum(album+'.test-withheld',album);
    }
    await button('重新加载封面');
    await wait(()=>js(`(()=>{
      const image=document.querySelector('[data-work-id="42"] .cover-button img');
      return image?.complete && image.naturalWidth===1 && image.style.display!=='none'
        && new URL(image.src).searchParams.get('reloadCover')==='1';
    })()`),'same-version grid recovery');
    if(dropRepaint)assert.deepEqual(repaintStatuses,[503,200]);
    assert.equal(await js("window.cangxia.defectOverview({}).then(r=>r.problems.cover??0)"),0);
    assert.deepEqual(fs.readFileSync(imagePath),originalBytes);
    await escape();
    await wait(()=>js("!document.querySelector('[role=dialog]')"),'close cover report');
    await js("window.cangxia.workDetail('41').then(w=>window.cangxia.reportCoverStatus('41',true,{resourceId:w.mediaCover.resourceId,version:w.mediaCover.version}))");
    assert.equal(await js("window.cangxia.defectOverview({}).then(r=>r.problems.cover)"),1);
    const old = win;
    powerMonitor.emit('resume');
    assert.ok(old.isDestroyed());
    await assert.rejects(gate.webContents.executeJavaScript('window.cangxia.audioStatus("42")'), /无使用权/);
    await connect();
    assert.equal(await js('window.cangxia.state().then(s=>s.flatQueue.batches.length)'), 0);
    await wait(
      () => js('document.querySelector(\'[data-work-id="41"] img\')?.naturalWidth===1'),
      'cache after reconnect'
    );
    await wait(()=>js("window.cangxia.defectOverview({}).then(r=>!r.problems.cover)"),'successful cover on new renderer clears its recorded failure');
    await js(`for(let i=0;i<12;i++)document.querySelector('[data-work-id="41"] img').dispatchEvent(new Event('load'));`);
    await delay(150);
    console.log('MEDIA_DESKTOP_VERIFIED');
    app.exit(0);
  } catch (e) {
    console.error(stage, e);
    if (win && !win.isDestroyed())
      console.error(
        await js(
          'document.body.innerText.slice(-1600)+" "+JSON.stringify([...document.querySelectorAll("video,audio")].map(x=>[x.currentSrc,x.error?.message,x.readyState]))'
        ).catch(() => '')
      );
    app.exit(1);
  }
});
