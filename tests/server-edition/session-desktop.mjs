// Launched only by the Windows integration test, using its private temporary profile.
import {auditEntrypoints} from './compatibility-audit.mjs';
import { app, BrowserWindow, powerMonitor, shell, ipcMain, dialog } from 'electron';
import assert from 'node:assert/strict';
import { requestedVisible } from './hidden-desktop.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.CANGXIA_SESSION_FIXTURE;
const config = JSON.parse(fs.readFileSync(path.join(root, 'connection.json'), 'utf8'));
app.setPath('appData', root);
app.commandLine.appendSwitch('disable-gpu');
// Hold only the specified fixture request after the normal HTTPS operation has completed.
const handle=ipcMain.handle.bind(ipcMain);
const channels=new Set();
let hold, authorSearch, selectionCheck;
ipcMain.handle=(name,fn)=>{channels.add(name.slice('cangxia:'.length));return handle(name,async(event,...args)=>{
  if (name === 'cangxia:catalogueChoices' && authorSearch) authorSearch.queries.push(args[0].query);
  const result=await fn(event,...args);
  if(name==='cangxia:refreshSelection' && selectionCheck && !selectionCheck.release)
    await new Promise(resolve=>{selectionCheck.release=resolve;});
  if (name === 'cangxia:catalogueChoices' && authorSearch && args[0].query === '') {
    await new Promise(resolve => { authorSearch.release = resolve; });
  }
  if(name==='cangxia:workDetail'&&hold?.id===args[0]&&!hold.release){
    const pending=hold;
    await new Promise(resolve=>{pending.release=resolve;});
  }
  return result;
});};
await import('../../electron/main.mjs');
async function waitFor(fn) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(50);
  }
  throw Error(
    'Desktop fixture timed out: ' +
      JSON.stringify(
        BrowserWindow.getAllWindows().map((win) => ({
          visible: win.isVisible(),
          loaded: !win.webContents.isLoading(),
          role: win.webContents.getURL().split('/').at(-1),
          title: win.getTitle()
        }))
      )
  );
}
app.whenReady().then(async () => {
  try {
    const gate = await waitFor(() =>
      BrowserWindow.getAllWindows().find(
        (win) => !win.webContents.isLoading() && win.webContents.getURL().endsWith('/index.html')
      )
    );
    const profile=path.join(root,'藏匣服务版');
    assert.equal(app.getPath('userData'),profile);
    assert.equal(app.getPath('sessionData'),profile);
    assert.equal(gate.webContents.session.isPersistent(),false);
    const js = async (win, script) => {
      try {
        return await win.webContents.executeJavaScript(script);
      } catch (error) {
        // Electron may reject with an empty object. Keep the call site, not
        // the script text, which can contain the connection credentials.
        if (error?.message) throw error;
        throw new Error('Renderer operation rejected without a message', { cause: error });
      }
    };
    async function capture(win,name) {
      if(process.env.CANGXIA_RELEASE_SCREENS!=='1')return;
      const dest=path.resolve('.evidence/14-formal-ui');
      fs.mkdirSync(dest,{recursive:true});
      win.setContentSize(1100,740);win.webContents.setZoomFactor(1);
      await delay(160);
      fs.writeFileSync(path.join(dest,name+'.png'),(await win.webContents.capturePage()).toPNG());
    }
    assert.equal(await js(gate, 'window.cangxia.windowRole'), 'connection');
        await capture(gate,'connection');
assert.ok(await js(gate, 'document.body.innerText.includes("连接 NAS 资料库")'));
    await assert.rejects(js(gate, 'window.cangxia.state()'), /无使用权/);
    // Deliver the native wake notification exactly after pinned status succeeds
    // and before the same user's click can request a lease.
    const send = gate.webContents.send.bind(gate.webContents);
    let wakeBetweenStages = true;
    gate.webContents.send = (channel, ...args) => {
      send(channel, ...args);
      if (
        wakeBetweenStages &&
        channel === 'cangxia:server-session' &&
        args[0]?.reason === '可以取得使用权。'
      ) {
        wakeBetweenStages = false;
        powerMonitor.emit('resume');
      }
    };
    const fields = JSON.stringify([config.url, config.deviceId, config.fingerprint, config.token]);
    await js(
      gate,
      `const values=${fields};[...document.querySelectorAll('form input')].forEach((el,i)=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,values[i]);
    el.dispatchEvent(new Event('input',{bubbles:true}));
  }); document.querySelector('form button').click();`
    );
    await waitFor(() => js(gate, 'document.body.innerText.includes("资料库已锁定，请重新连接。")'));
    assert.equal(BrowserWindow.getAllWindows().length, 1);
    assert.equal((await js(gate, 'window.cangxia.serverSession()')).owned, false);
    gate.webContents.send = send;
    await js(gate, "document.querySelector('form button').click()");
    const win = await waitFor(() => BrowserWindow.getAllWindows().find((w) => w !== gate && requestedVisible(w)));
    assert.equal(win.webContents.session.isPersistent(),false);
    assert.notEqual(win.webContents.session,gate.webContents.session);
    await waitFor(() => js(win, 'document.body.innerText.includes("释放使用权")'));
    assert.equal((await js(win, 'window.cangxia.state()')).storage.mode, 'server');
    const plainState=await js(win,`window.cangxia.state().then(state=>{
      function plain(value){
        if(value===null || typeof value!=='object')return true;
        if(!Array.isArray(value) && Object.getPrototypeOf(value)!==Object.prototype)return false;
        return Object.values(value).every(plain);
      }
      return plain(state);
    })`);
    assert.ok(plainState,'workspace IPC should deliver plain snapshot data');
    assert.equal(await js(win, 'window.cangxia.windowRole'), 'library');
    ipcMain.handle=handle;
    const exposed=await js(win,"Object.keys(window.cangxia).filter(k=>typeof window.cangxia[k]==='function')");
    const audit=auditEntrypoints(channels,exposed);
    assert.equal(audit.rows,142);assert.equal(audit.migration,8);
    await waitFor(()=>js(win,"document.querySelectorAll('[data-work-id]').length===20"));
    await capture(win,'library');
    const buttonText=label=>waitFor(()=>js(win,`(()=>{const button=[...document.querySelectorAll('button')].find(b=>!b.disabled&&b.textContent.trim()===${JSON.stringify(label)});if(!button)return false;button.click();return true;})()`));
    authorSearch = {queries:[]};
    await buttonText('所有作者');
    await waitFor(() => authorSearch.release);
    for (const text of ['远','远方','远方共创']) {
      await js(win, `{const input=document.querySelector('[aria-label="搜索筛选项"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(text)});
        input.dispatchEvent(new Event('input',{bubbles:true}));}`);
      await delay(30);
    }
    authorSearch.release();
    await buttonText('远方共创');
    await waitFor(() => js(win, "document.querySelectorAll('[data-work-id]').length===1"));
    assert.equal(await js(win, "document.querySelector('[data-work-id]').dataset.workId"), '9007199254740993163');
    assert.deepEqual(authorSearch.queries, ['', '远方共创']);
    authorSearch = null;
    assert.equal((await js(win, 'window.cangxia.serverSession()')).owned, true);
    await buttonText('清除作者筛选');
    await waitFor(() => js(win, "document.querySelectorAll('[data-work-id]').length===20"));
    await buttonText('检查与补齐');
    await waitFor(()=>js(win,"document.querySelector('[data-maintenance-history]')"));
    await capture(win,'maintenance');
    await buttonText('检查全部文件');
    await waitFor(()=>js(win,"document.querySelector('[data-check-state]')?.dataset.checkState==='complete'"));
    assert.ok(await js(win,"document.querySelector('[role=dialog]').textContent.includes('登记')"));
    let chosen=0;
    const destination=path.join(root,'selected-diagnostic.json'),save=dialog.showSaveDialog;
    dialog.showSaveDialog=async()=>++chosen===1?{canceled:true}:{canceled:false,filePath:destination};
    await buttonText('导出诊断');await waitFor(()=>chosen===1);assert.ok(!fs.existsSync(destination));
    await buttonText('导出诊断');await waitFor(()=>fs.existsSync(destination));
    assert.match(JSON.parse(fs.readFileSync(destination)).workId,/^\d+$/);assert.ok(!fs.readFileSync(destination,'utf8').includes(config.token));
    dialog.showSaveDialog=save;
    await js(win,"document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await waitFor(()=>js(win,"!document.querySelector('[role=dialog]')"));
    await waitFor(()=>js(win,"document.querySelectorAll('[data-work-id]').length===20"));
    // Visible cards may still belong to the previous page while the
    // catalogue is pending. A disabled button discards .click() silently.
    // Wait for readiness and issue a single click in the same renderer turn.
    const clickText=label=>waitFor(()=>js(win,`(()=>{
      const button=[...document.querySelectorAll('button')].find(b=>b.textContent.includes(${JSON.stringify(label)}));
      if(!button||button.matches(':disabled'))return false;
      button.click();
      return true;
    })()`));
    await clickText('全部结果全选');
    await waitFor(()=>js(win,"document.querySelector('.selection-dock')?.textContent.includes('42')"));
    await capture(win,'selection');
    await js(win,"document.querySelector('[aria-label=顶部下一页]').click()");
    await waitFor(()=>js(win,"!!document.querySelector('[data-work-id=\"9007199254740993143\"]')"));
    await js(win,"document.querySelector('[data-work-id=\"9007199254740993143\"] .card-checkbox').click()");
    await waitFor(()=>js(win,"document.querySelector('.selection-dock')?.textContent.includes('41') && !!document.querySelector('.selection-dock .button:not(:disabled)')"));
    const scroll=await js(win,`(()=>{const grid=document.querySelector('.work-scroll');
      grid.scrollTop=160;return grid.scrollTop;})()`);
    assert.ok(scroll>0);
    selectionCheck={};
    await js(win,"window.cangxia.setTags('9007199254740993123',['selection-fixture'],0)");
    win.webContents.send('cangxia:change',await js(win,'window.cangxia.state()'));
    await waitFor(()=>selectionCheck.release);
    try {
      assert.equal(await js(win,"document.querySelectorAll('[data-work-id]').length"),20);
      assert.equal(await js(win,"document.querySelector('.work-scroll').scrollTop"),scroll);
      assert.equal(await js(win,"document.querySelectorAll('.selection-dock .button:not(:disabled)').length"),0);
    } finally {selectionCheck.release();selectionCheck=null;}
    await waitFor(()=>js(win,"!!document.querySelector('.selection-dock .button:not(:disabled)')"));
    assert.equal(await js(win,"document.querySelector('.work-scroll').scrollTop"),scroll);
    assert.ok(await js(win,"document.querySelector('.selection-dock').textContent.includes('41')"));
    assert.equal(await js(win,`document.querySelector('[data-work-id="9007199254740993143"] .card-checkbox').classList.contains('checked')`),false);
    await js(win,"document.querySelector('.work-scroll').scrollTop=0");
    await js(win,`document.querySelector('[data-work-id="9007199254740993143"] .cover-button').click()`);
    await waitFor(()=>js(win,"document.querySelector('.detail-type')?.textContent.includes('9007199254740993143')"));
    let original;
    shell.openExternal=async url=>{original=url;};
    await js(win,"window.cangxia.openOriginal('9007199254740993143')");
    assert.equal(original,'https://www.douyin.com/note/9007199254740993143');
    await js(win,"window.cangxia.openOriginal('9007199254740993999')");
    assert.equal(original,'https://www.douyin.com/video/9007199254740993999');
    await js(win,"document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await waitFor(()=>js(win,"!document.querySelector('.detail-type')"));
    assert.equal(await js(win,"document.querySelector('[aria-label=顶部跳转页码]').value"),'2');
    await clickText('NAS 媒体库');
    await waitFor(()=>js(win,"document.querySelector('.list-footer')?.textContent.includes('44')"));
    await clickText('账号收藏');
    await waitFor(()=>js(win,"document.querySelector('.list-footer')?.textContent.includes('42')"));
    assert.equal(await js(win,"!!document.querySelector('.selection-dock')"),false,'returning to the previous source must clear its old select-all and exceptions');
    await clickText('全部结果全选');
    const setSearch=text=>js(win,`var e=document.querySelector('[aria-label="搜索作品、作者或标签"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(text)});e.dispatchEvent(new Event('input',{bubbles:true}));`);
    await setSearch('目录 40');
    await waitFor(()=>js(win,"document.querySelectorAll('[data-work-id]').length===1"));
    await setSearch('');
    await waitFor(()=>js(win,"document.querySelectorAll('[data-work-id]').length===20"));
    assert.equal(await js(win,"!!document.querySelector('.selection-dock')"),false,'clearing search must not revive the old selection');
    await clickText('NAS 媒体库');
    const clickWork=index=>js(win,`document.querySelectorAll('.cover-button')[${index}].click()`);
    const chooseContent=value=>js(win,`var select=document.querySelector('[aria-label="NAS 文件状态"]'); select.value=${JSON.stringify(value)};select.dispatchEvent(new Event('change',{bubbles:true}));`);
    assert.equal(await js(win,"[...document.querySelectorAll('nav button')].some(b=>b.textContent==='全部作品')"),false);
    await waitFor(()=>js(win,"document.querySelector('#nas-tab-all')?.textContent==='全部44'"));
    assert.equal(await js(win,"document.querySelector('#nas-tab-collection').textContent"),'收藏42');
    assert.equal(await js(win,"document.querySelector('#nas-tab-author').textContent"),'作者2');
    await capture(win,'nas-library-all');
    await js(win,"document.querySelector('#nas-tab-collection').click()");
    await waitFor(()=>js(win,`!!document.querySelector('[aria-label="NAS 收藏夹 春游"]')`));
    await js(win,`document.querySelector('[aria-label="NAS 收藏夹 春游"]').click()`);
    await waitFor(()=>js(win,"document.querySelectorAll('[data-work-id]').length===3"));
    assert.equal(await js(win,"document.querySelector('[data-work-id]').dataset.workId"),'9007199254740993125');
    await capture(win,'nas-library-folder');
    await clickText('全部结果全选');
    await buttonText('移除当前来源归属');
    await waitFor(()=>js(win,"document.querySelector('[role=dialog]')?.textContent.includes('从收藏夹 77移除 3 条归属')"));
    await buttonText('取消');
    await waitFor(()=>js(win,"!document.querySelector('[role=dialog]')"));
    await js(win,"document.querySelector('#nas-tab-author').click()");
    await waitFor(()=>js(win,`!!document.querySelector('[aria-label="NAS 作者 春"]')`));
    await js(win,`document.querySelector('[aria-label="NAS 作者 春"]').click()`);
    await waitFor(()=>js(win,"document.querySelectorAll('[data-work-id]').length===2"));
    await capture(win,'nas-library-author');
    await js(win,"document.querySelector('#nas-tab-all').click()");
    await chooseContent('records');
    await waitFor(()=>js(win,"document.querySelector('.list-footer')?.textContent.includes('39 个作品')"));
    await capture(win,'nas-library-records');
    await clickText('全部结果全选');
    await waitFor(()=>js(win,"document.querySelector('.selection-dock')?.textContent.includes('39')"));
    await chooseContent('files');
    await waitFor(()=>js(win,"document.querySelectorAll('[data-work-id]').length===5 && !document.querySelector('.selection-dock')"));
    const sortFiles=value=>js(win,`var select=document.querySelector('[aria-label="NAS 媒体库排序"]');select.value=${JSON.stringify(value)};select.dispatchEvent(new Event('change',{bubbles:true}));`);
    await sortFiles('size-desc');
    await waitFor(()=>js(win,"document.querySelector('[data-work-id]')?.dataset.workId==='99'"));
    assert.equal(await js(win,`document.querySelector('[data-work-id="99"] .nas-source-badge').textContent`),'已保留文件');
    await capture(win,'nas-library-files');
    const sourceKeys = id => js(win,`window.cangxia.workDetail(${JSON.stringify(id)}).then(w=>w.media.filter(m=>!m.saved).map(m=>m.key))`);
    assert.deepEqual(await sourceKeys('99'),['video','cover']);
    await clickWork(0);
    await waitFor(()=>js(win,"document.querySelector('.viewer header strong')?.textContent==='保留的视频'"));
    await waitFor(()=>js(win,"document.querySelector('.viewer video')?.videoWidth===64"));
    assert.match(await js(win,"document.querySelector('.viewer video').currentSrc"),/retained-video-/);
    // Wait for the seek to settle before testing playback. The viewer
    // auto-plays, so an outstanding play request may still be in flight.
    await js(win, "var keptVideo=document.querySelector('.viewer video'); keptVideo.pause(); keptVideo.currentTime=1");
    await waitFor(() => js(win, "keptVideo.isConnected && !keptVideo.seeking && Math.abs(keptVideo.currentTime-1)<0.1"));
    await win.webContents.executeJavaScript('keptVideo.play()', true);
    await waitFor(() => js(win, "keptVideo.isConnected && keptVideo.currentTime>1.15"));
    await js(win,"document.querySelector('[aria-label=关闭浏览模式]').click()");
    await waitFor(()=>js(win,"!document.querySelector('.viewer')"));
    await js(win,`document.querySelector('[data-work-id="99"] .card-checkbox').click()`);
    await buttonText('删除 NAS 文件');
    await waitFor(()=>js(win,"document.querySelector('[role=dialog]')?.textContent.includes('retained/video.mp4')"));
    assert.equal(await js(win,"document.querySelector('[role=dialog] h3').textContent"),'1 个作品');
    await buttonText('取消');
    await waitFor(()=>js(win,"!document.querySelector('[role=dialog]')"));
    await sortFiles('original');
    await waitFor(()=>js(win,"document.querySelector('[data-work-id]')?.dataset.workId==='9007199254740993123'"));
    await clickWork(1);
    await waitFor(()=>js(win,"document.querySelector('.viewer header strong')?.textContent==='目录 1'"));
    assert.deepEqual(await sourceKeys('9007199254740993124'),['image-0']);
    await waitFor(()=>js(win,"document.querySelector('.viewer img')?.naturalWidth===1"));
    assert.match(await js(win,"document.querySelector('.viewer img').src"),/retained-image-/);
    const down=()=>js(win,"document.querySelector('[aria-label=下一个作品]').click()");
    const up=()=>js(win,"document.querySelector('[aria-label=上一个作品]').click()");
    hold={id:'9007199254740993125'};await down();await waitFor(()=>hold.release);
    await js(win,"document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await waitFor(()=>js(win,"!document.querySelector('.viewer')"));hold.release();await delay(120);
    assert.equal(await js(win,"!!document.querySelector('.viewer')"),false,'late arrow response reopened a closed viewer');
    hold=undefined;await clickWork(1);
    await waitFor(()=>js(win,"document.querySelector('.viewer header strong')?.textContent==='目录 1'"));
    hold={id:'9007199254740993125'};await down();await waitFor(()=>hold.release);
    await up();
    await waitFor(()=>js(win,"document.querySelector('.viewer header strong')?.textContent==='目录 0'"));
    hold.release();await delay(120);
    assert.equal(await js(win,"document.querySelector('.viewer header strong').textContent"),'目录 0','an older arrow response replaced the latest destination');
    await js(win,"document.querySelector('[aria-label=关闭浏览模式]').click()");
    await clickText('NAS 媒体库');
    await waitFor(()=>js(win,"document.querySelector('.list-footer')?.textContent.includes('44')"));
    const {openLibrary}=await import('../../server/library.mjs');
    const external=openLibrary({root:path.join(root,'volume')});
    external.write(db=>db.prepare('INSERT INTO works VALUES(?,?,?)').run('9812345678912345678','新资料','{"type":"video"}'));
    external.close();
    const heading=await js(win,"document.querySelector('.heading-actions').textContent");
    assert(!heading.includes('打开保存目录'));
    await clickText('刷新资料库');
    await waitFor(()=>js(win,"document.querySelector('.list-footer')?.textContent.includes('45')"));
    await js(win,"document.querySelector('[data-work-id] .card-checkbox').click()");
    // A newly checked item cannot be submitted until its NAS snapshot is ready.
    const receipts=()=>js(win,"window.cangxia.removalHistory({offset:0}).then(rows=>rows.map(row=>row.token))");
    const beforeRemoval=await receipts();
    await buttonText('移除作品记录');
    await waitFor(()=>js(win,"document.body.innerText.includes('回执保存作品')"));
    await js(win,"document.querySelector('[role=dialog] .modal-footer .secondary').click()");
    await waitFor(()=>js(win,"!document.querySelector('[role=dialog]')"));
    assert.deepEqual(await receipts(),beforeRemoval);
    await buttonText('移除作品记录');
    await waitFor(()=>js(win,"document.body.innerText.includes('回执保存作品')"));
    await js(win,"(()=>{const confirm=document.querySelector('[role=dialog] .modal-footer .danger');confirm.click();confirm.click();})()");
    await waitFor(()=>js(win,"document.body.innerText.includes('删除与恢复记录') && document.body.innerText.includes('预览恢复')"));
    assert.equal((await receipts()).length,beforeRemoval.length+1);
    await capture(win,'removal');
    await clickText('预览恢复');
    await waitFor(()=>js(win,"document.body.innerText.includes('确认恢复作品记录')"));
    await clickText('确认恢复作品记录');
    await waitFor(()=>js(win,"document.body.innerText.includes('已还原')"));
    assert.equal((await receipts()).length,beforeRemoval.length+2);
    await js(win,"document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    await waitFor(()=>js(win,"!document.querySelector('[role=dialog]')"));
    const receipt = await js(win, "window.cangxia.setTags('99',['fixture-tag'],0)");
    assert.equal(receipt.entityVersion, 1);
    await js(win, `document.querySelector('button[aria-label="设置"]').click()`);
    await waitFor(() => js(win, 'document.body.innerText.includes("查询 NAS 回执")'));
    assert.equal(await js(win,"typeof window.cangxia.importLoginConfig"),'undefined');
    assert.ok(await js(win,"document.querySelector('[role=dialog]').textContent.includes('在 NAS 官方登录并核验账号')"));
    await capture(win,'settings');
    await buttonText('刷新存储占用');
    await waitFor(()=>js(win,"document.querySelector('[role=dialog]').textContent.includes('NAS 统计已完成')"));
    await js(
      win,
      `const input=document.querySelector('.settings-content form input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(receipt.operationId)});
      input.dispatchEvent(new Event('input',{bubbles:true}));input.form.querySelector('button').click();`
    );
    await waitFor(() => js(win, 'document.body.innerText.includes("NAS 已确认 · set-tags")'));
    await js(
      win,
      `document.querySelector('#root').append(Object.assign(document.createElement('video'),{title:'fixture-secret-media'}));`
    );
    const protectedContents = win.webContents;
    powerMonitor.emit('resume');
    assert.equal(win.isDestroyed(), true);
    await waitFor(() => protectedContents.isDestroyed());
    await waitFor(() => requestedVisible(gate));
    await assert.rejects(js(gate, 'window.cangxia.state()'), /无使用权/);
    assert.equal(await js(gate, '!!document.querySelector("video")'), false);
    const sealed = fs.readFileSync(path.join(profile, 'nas-connection.dpapi'));
    assert.equal(sealed.includes(config.token), false);
    assert.equal(fs.existsSync(path.join(profile, 'library.sqlite')), false);
    console.log('SESSION_DESKTOP_VERIFIED');
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
