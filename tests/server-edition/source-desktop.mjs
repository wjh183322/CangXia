import { app, BrowserWindow, powerMonitor, shell } from 'electron';
import assert from 'node:assert/strict';
import { requestedVisible } from './hidden-desktop.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const root = process.env.CANGXIA_SESSION_FIXTURE;
app.setPath('appData', root);
app.commandLine.appendSwitch('disable-gpu');
await import('../../electron/main.mjs');
const js = (win, script) => win.webContents.executeJavaScript(script);
async function waitFor(fn) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(50);
  }
  throw Error(
    'Windows source login fixture timed out at ' +
      fn.toString() +
      '; ' +
      JSON.stringify(
        await Promise.all(
          BrowserWindow.getAllWindows().map((w) =>
            js(
              w,
              "({role:window.cangxia?.windowRole,status:document.querySelector('[role=status]')?.textContent, modal:document.querySelector('.modal')?.textContent?.slice(-300),toast:document.querySelector('.toast')?.textContent,selection:document.querySelector('.selection-dock')?.textContent})"
            )
          )
        )
      )
  );
}
async function recoverSample(win, click, scenario, hits) {
    scenario('sample-archive-seed');
    await click('同步收藏');
    await click('从头读取 100 条（测试）');
    await click('完成');
    await waitFor(()=>js(win,`(()=>{const b=document.querySelector('[data-work-id="9200"] .card-checkbox');if(!b)return false;b.click();return true;})()`));
    await click('下载所选作品');
    await click('只下载未保存的 1 个');
    await waitFor(()=>js(win,"window.cangxia.listWorks({source:'total'}).then(r=>r.items[0]?.downloaded)"));
    scenario('sample-archive-error');
    await click('同步收藏');
    await click('从头读取 100 条（测试）');
    await waitFor(()=>js(win,"!!document.querySelector('.read-result')"));
    const sampleState=()=>js(win,"window.cangxia.state().then(s=>s.collectionReadInfo.__all__.sample)");
    const unfinished=await sampleState();
    assert.equal(unfinished.status,'finalizing');
    assert.equal(unfinished.checked,1);
    assert.match(await js(win,"document.querySelector('.read-result').textContent"), /9200.*磁盘空间不足/);
    await click('完成');
    await click('同步收藏');
    await js(win,"document.querySelector('[aria-label=同步自建收藏夹]').click()");
    scenario('sample-archive-retry');
    await click('继续整理 NAS 文件');
    await waitFor(()=>js(win,"document.querySelector('.read-result h3')?.textContent==='本轮读取完成'"));
    const finished=await sampleState();
    assert.equal(finished.token,unfinished.token);
    assert.equal(finished.batchId,unfinished.batchId);
    assert.equal(finished.status,'complete');
    assert.equal(finished.checked,1);
    assert.equal(hits('sample-archive-retry','aweme/listcollection/').length,0);
    assert.equal(hits('sample-archive-retry','collects/video/list/').length,0);
    await click('完成');
    await js(win, "window.cangxia.sync({discoverOnly:true}).then(()=>window.cangxia.addCollections(['77']))");
    scenario('full-archive-error');
    await click('同步收藏');
    await js(win, "document.querySelector('[aria-label=同步自建收藏夹]').click(); document.querySelector('.collection-read-full').open=true");
    await click('从头完整核对');
    await waitFor(()=>js(win,"!!document.querySelector('.collection-batch-results')"));
    const errorText = await js(win,"document.querySelector('.collection-batch-results').textContent");
    assert.match(errorText,/9200.*磁盘空间不足/);
    assert.match(errorText,/NAS 文件待整理/);
    assert.match(errorText,/待处理/);
    assert.doesNotMatch(errorText,/finalizing/);
    assert.equal(hits('full-archive-error','collects/video/list/').length,0);
    await click('关闭');
    scenario('full-archive-retry');
    await click('同步收藏');
    await click('继续整理并同步原批次');
    await waitFor(()=>js(win,"document.querySelector('.collection-batch-results')?.textContent.includes('完成 2')"));
    assert.equal(hits('full-archive-retry','aweme/listcollection/').length,0);
    assert.equal(hits('full-archive-retry','collects/video/list/').length,1);
}
app.whenReady().then(async () => {
  try {
    const gate = await waitFor(() =>
      BrowserWindow.getAllWindows().find(
        (w) => !w.webContents.isLoading() && w.webContents.getURL().endsWith('/index.html')
      )
    );
    await assert.rejects(js(gate, 'window.cangxia.startQrLogin()'), /无使用权/);
    const config = JSON.parse(fs.readFileSync(path.join(root, 'connection.json'), 'utf8'));
    const epoch = await js(gate, 'window.cangxia.serverSession().then(s=>s.epoch)');
    await js(gate, `window.cangxia.serverConnect(${JSON.stringify(config)},${epoch})`);
    let win = await waitFor(() => BrowserWindow.getAllWindows().find((w) => w !== gate && requestedVisible(w)));
    await waitFor(() => js(win, '!!document.querySelector(".account-button:not(:disabled)")'));
    await js(win, 'document.querySelector(".account-button").click()');
    const scenario = (name) => fs.writeFileSync(path.join(root, 'scenario'), name);
    const rect = () => js(win, `['.modal','.qr-image-box','.server-login-actions'].map(selector=>{
      const b=document.querySelector(selector)?.getBoundingClientRect();
      return b && [b.x,b.y,b.width,b.height];
    })`);
    async function capture(stage) {
      if (process.env.CANGXIA_QR_SCREENSHOTS)
        fs.writeFileSync(path.join(process.env.CANGXIA_QR_SCREENSHOTS,stage+'.png'), (await win.webContents.capturePage()).toPNG());
      return rect();
    }
    await waitFor(()=>js(win,"document.querySelector('.modal [role=status]')?.textContent.includes('等待')"));
    const initial = await capture('loading');
    assert.ok(initial.every(Boolean));
    scenario('ready');
    await waitFor(() => js(win, '!!document.querySelector(\'img[alt="抖音官方登录二维码"]\')'));
    assert.deepEqual(await capture('ready'), initial);
    scenario('qr-error');
    await waitFor(()=>js(win,"document.querySelector('.modal [role=status]')?.textContent.includes('未能显示')"));
    assert.deepEqual(await capture('error'), initial);
    scenario('loading');
    await js(win,"[...document.querySelectorAll('button')].find(b=>b.textContent==='刷新二维码').click()");
    await waitFor(()=>js(win,"document.querySelector('.modal [role=status]')?.textContent.includes('等待')"));
    assert.deepEqual(await capture('refresh'), initial);
    scenario('ready');
    await waitFor(() => js(win, '!!document.querySelector(\'img[alt="抖音官方登录二维码"]\')'));
    assert.ok(await js(win,"[...document.querySelectorAll('button')].some(b=>b.textContent==='在独立窗口查看验证')"));
    await js(win,"[...document.querySelectorAll('button')].find(b=>b.textContent==='在独立窗口查看验证').click()");
    const detached=await waitFor(()=>BrowserWindow.getAllWindows().find(w=>w!==win&&w!==gate&&requestedVisible(w)));
    await waitFor(()=>js(detached,"!!document.querySelector('img[alt=抖音官方登录二维码]')"));
    await assert.rejects(js(detached,'window.cangxia.state()'),/无使用权/);
    scenario('confirm');
    await waitFor(() => js(win, "document.querySelector('.account-button')?.textContent.includes('样本')"));
    await waitFor(() => detached.isDestroyed() && js(win, "!document.querySelector('.modal')"));
    assert.equal(await js(win, 'window.cangxia.state().then(s=>s.account.uid)'), '7345612390836712341');
    let opened;
    shell.openExternal = async (url) => {
      opened = url;
    };
    const click = async (label) =>
      waitFor(() =>
        js(
          win,
          `(()=>{const b=[...document.querySelectorAll('button')].find(x=>!x.disabled&&(x.textContent.trim()===${JSON.stringify(label)}||x.getAttribute('aria-label')===${JSON.stringify(label)}));if(!b)return false;b.click();return true;})()`
        )
      ).catch(e=>{throw Error(label+'\n'+e.message);});
    const hits = (name, route) =>
      fs
        .readFileSync(path.join(root, 'requests'), 'utf8')
        .split('\n')
        .filter((line) => line.startsWith(name + ' ') && line.includes(route));
    if (process.env.CANGXIA_TEST_SAMPLE_RECOVERY==='1') {
      await recoverSample(win,click,scenario,hits);
      console.log('SOURCE_DESKTOP_VERIFIED');
      return app.exit(0);
    }
    async function reconnect(phase) {
      scenario(phase);
      void js(win, 'window.cangxia.serverRelease()').catch(() => {});
      await waitFor(() => win.isDestroyed() && requestedVisible(gate));
      const nextEpoch = await js(gate, 'window.cangxia.serverSession().then(s=>s.epoch)');
      await js(gate, `window.cangxia.serverConnect(${JSON.stringify(config)},${nextEpoch})`);
      win = await waitFor(() => BrowserWindow.getAllWindows().find(w => w !== gate && requestedVisible(w)));
    }
    const recoveries = phase => fs.readFileSync(path.join(root,'recoveries'),'utf8').split('\n').filter(row => row === phase).length;
    await reconnect('hold-recovery');
    assert.equal(await js(win, "document.querySelector('.account-button').disabled"), true);
    assert.match(await js(win, "document.querySelector('.account-button').textContent"), /核验/);
    assert.equal(await js(win, "window.cangxia.state().then(s=>s.account)"), null);
    await waitFor(() => fs.existsSync(path.join(root, 'hold-recovery-entered')));
    scenario('restored-directory');
    await waitFor(() => js(win, "document.querySelector('.account-button').textContent.includes('样本')"));
    assert.equal(await js(win, "window.cangxia.sync({discoverOnly:true}).then(s=>s.collector.connected, e=>e.message)"), true);
    assert.equal(hits('restored-directory','collects/list/').length, 1);
    assert.equal(recoveries('restored-directory'), 1);
    scenario('reject-directory');
    assert.match(await js(win, "window.cangxia.sync({discoverOnly:true}).then(()=>'', e=>e.message)"), /拒绝/);
    await waitFor(() => js(win, "document.querySelector('.account-button').textContent.includes('连接抖音账号')"));
    await reconnect('refused-recovery');
    await waitFor(() => js(win, "!!document.querySelector('.account-button:not(:disabled)')"));
    assert.equal(recoveries('refused-recovery'), 1);
    assert.equal(await js(win, "window.cangxia.state().then(s=>s.account)"), null);
    await reconnect('repeat-recovery');
    await waitFor(() => js(win, "!!document.querySelector('.account-button:not(:disabled)')"));
    assert.equal(recoveries('repeat-recovery'), 2);
    await reconnect('cancel-recovery');
    await waitFor(() => fs.existsSync(path.join(root, 'cancel-recovery-entered')));
    await js(win, "window.fixtureLogout = window.cangxia.logout(); true");
    await waitFor(() => fs.existsSync(path.join(root, 'logout-entered')));
    scenario('after-cancel');
    assert.equal(await js(win, "window.fixtureLogout.then(s=>s.account)"), null);
    const callsAfterLogout = fs.readFileSync(path.join(root, 'recoveries'), 'utf8');
    scenario('confirm');
    await js(win, "document.querySelector('.account-button').click()");
    await waitFor(() => js(win, "document.querySelector('.account-button').textContent.includes('样本')"));
    await waitFor(() => js(win, "!document.querySelector('.modal')"));
    await click('添加收藏夹');
    assert.doesNotMatch(await js(win,"document.querySelector('.picker-empty').textContent"),/先登录/);
    scenario('failed-directory');
    await click('读取账号里的收藏夹');
    await waitFor(()=>js(win,"document.querySelector('.modal .collection-picker')?.parentElement.textContent.includes('未收到完整响应')"));
    assert.doesNotMatch(await js(win,"document.querySelector('.modal').textContent"),/先登录/);
    scenario('stop-folders');
    await click('读取账号里的收藏夹');
    await waitFor(
      () => fs.existsSync(path.join(root, 'requests')) && hits('stop-folders', 'collects/list/').length === 1
    );
    await click('停止读取');
    await waitFor(() => js(win, "!document.querySelector('.read-progress')"));
    assert.equal(await js(win, "window.cangxia.state().then(s=>s.collections.some(c=>c.id==='55'))"), false);
    scenario('normal');
    await click('读取账号里的收藏夹');
    await waitFor(() =>
      js(
        win,
        "(()=>{const el=[...document.querySelectorAll('label')].find(l=>l.textContent.includes('离线夹'));if(!el)return false;el.querySelector('input').click();return true;})()"
      )
    );
    await click('添加 1 个收藏夹');
    async function run() {
      await click('同步收藏');
      await js(win, "document.querySelector('[aria-label=同步自建收藏夹]').click()");
      await js(win, "document.querySelector('.collection-read-full').open=true");
      await js(win,`window.batchProgressSamples = new Set();
        window.batchProgressWatcher = new MutationObserver(() => {
          const panel = document.querySelector('.read-progress .collection-batch-progress');
          if (panel) window.batchProgressSamples.add(panel.textContent);
        });
        window.batchProgressWatcher.observe(document.body,{subtree:true,childList:true,characterData:true});`);
      await click('从头完整核对');
      await waitFor(() => js(win, "!!document.querySelector('.collection-batch-results')"));
      const samples=await js(win,'window.batchProgressWatcher.disconnect(); [...window.batchProgressSamples]');
      assert.ok(samples.some(s=>/已处理 \d+ \/ [2-9]\d* 个收藏夹/.test(s) && s.includes('当前：')),JSON.stringify(samples));
    }
    await run();
    await click('关闭');
    for (const source of [
      { kind: 'total', id: '__all__' },
      { kind: 'collection', id: '77' }
    ]) {
      const key=source.kind==='total'?'total':'folder:'+source.id;
      await js(win,`(async()=>{const source=${JSON.stringify(key)},api=window.cangxia;const {revision,scope}=await api.listWorks({source});const {token}=await api.previewRemoval({scope:'membership',selection:{source,revision,scope,all:false,ids:['9191']}});await api.confirmRemoval({token});})()`);
    }
    await run();
    await click('查看读取日志');
    await waitFor(() =>
      js(
        win,
        "(()=>{const b=document.querySelector('.read-log-runs button');if(!b)return false;b.click();return true;})()"
      )
    );
    await waitFor(() =>
      js(
        win,
        "(()=>{const b=document.querySelector('.read-log-group .read-log-runs button');if(!b)return false;b.click();return true;})()"
      )
    );
    await click('本轮恢复');
    await click('打开抖音作品 9191');
    await waitFor(() => opened === 'https://www.douyin.com/video/9191');
    await assert.rejects(js(win, "window.cangxia.openOriginal('https://evil.invalid')"));
    await click('关闭');
    const fill = async (selector, value) =>
      js(
        win,
        `(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`
      );
    await click('作品链接');
    await fill('textarea.link-input', 'https://www.douyin.com/video/9192');
    await click('读取作品');
    await waitFor(() =>
      js(win, "[...document.querySelectorAll('button')].some(b=>b.textContent.includes('打开抖音原作品'))")
    );
    await click('关闭弹窗');
    for (const wasLinked of [true, false]) {
      scenario('fail-total');
      await js(win, `window.cangxia.sync({collectionId:'__all__',mode:'full',syncCollections:${wasLinked}})`);
      scenario('restart-' + wasLinked);
      await click('同步收藏');
      if (!wasLinked) await js(win, "document.querySelector('[aria-label=同步自建收藏夹]').click()");
      await js(win, "document.querySelector('.collection-read-full').open=true");
      await click('从头完整核对');
      await click('确认从头读取');
      if (wasLinked) {
        await waitFor(() => js(win, "!!document.querySelector('.read-result')"));
        await click('完成');
      } else {
        await waitFor(() => js(win, "!!document.querySelector('.collection-batch-results')"));
        await click('关闭');
      }
      assert.equal(hits('restart-' + wasLinked, 'collects/video/list/').length, wasLinked ? 0 : 1);
    }
    scenario('two-folders');
    await click('添加收藏夹');
    await click('读取账号里的收藏夹');
    await waitFor(() =>
      js(
        win,
        "(()=>{const l=[...document.querySelectorAll('label')].find(l=>l.textContent.includes('第二夹'));if(!l)return false;l.querySelector('input').click();return true;})()"
      )
    );
    await click('添加 1 个收藏夹');
    scenario('bad-folders');
    await js(win, "window.cangxia.sync({allAdded:true,mode:'full'})");
    scenario('retry-second');
    await waitFor(() =>
      js(
        win,
        "(()=>{const b=[...document.querySelectorAll('button.collection-nav')].find(b=>b.textContent.includes('第二夹'));if(!b)return false;b.click();return true;})()"
      )
    );
    await click('同步收藏');
    await click('继续完整核对');
    await waitFor(() => js(win, "!!document.querySelector('.read-result')"));
    await click('完成');
    const retried = hits('retry-second', 'collects/video/list/');
    assert.equal(retried.length, 1);
    assert.match(retried[0], /collects_id=78/);
    await click('同步收藏');
    assert.equal(await js(win,"document.querySelector('.collection-read-setup').textContent.includes('从头读取 100 条（测试）')"),false);
    await click('关闭弹窗');
    await js(win,"[...document.querySelectorAll('.collection-nav')].find(b=>b.querySelector('span')?.textContent==='总收藏').click()");
    scenario('live-total');
    await click('同步收藏');
    await js(win, "document.querySelector('.collection-read-full').open=true");
    await click('从头完整核对');
    const modalWithCommittedPage = id => js(win,`(()=>{
      const card=document.querySelector('[data-work-id="'+${id}+'"]');
      const progress=document.querySelector('[role="dialog"] .read-progress');
      return !!card && !card.querySelector('.download-badge') && !!progress?.querySelector('[role="progressbar"]')
        && progress.textContent.includes('30') && !progress.textContent.includes('收起');
    })()`);
    await waitFor(()=>modalWithCommittedPage('30000'));
    await js(win,"document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    assert.ok(await js(win,"document.querySelector('.modal .read-progress') && document.querySelector('.workspace').inert"));
    await js(win,"document.querySelector('.read-progress .read-stop').click()");
    await waitFor(()=>js(win,"!!document.querySelector('.read-result')"));
    await click('完成');
    const beforeSample=await js(win,"window.cangxia.state().then(s=>s.collections[0].count)");
    scenario('sample-total');
    await click('同步收藏');
    await js(win, "document.querySelector('[aria-label=同步自建收藏夹]').click()");
    await click('从头读取 100 条（测试）');
    await waitFor(()=>modalWithCommittedPage('40000'));
    await waitFor(()=>js(win,`document.querySelector('.read-progress [role=progressbar]')?.getAttribute('aria-valuenow')==='60' &&
      Number(document.querySelector('.summary-values b')?.textContent)===${beforeSample+60}`));
    await waitFor(()=>js(win,"document.querySelector('.read-result')?.textContent.includes('从头读取 100 条（测试）')"));
    await click('完成');
    const tested=await js(win,"window.cangxia.state().then(s=>s.collectionReadInfo.__all__)");
    assert.equal(tested.sample.checked,100);
    assert.equal(tested.full.canResume,true);
    assert.equal(hits('sample-total','aweme/listcollection/').length,4);
    assert.equal(hits('sample-total','collects/video/list/').length,0);
    scenario('normal');
    await click('作者作品');
    await click('添加作者');
    await fill('#author-link', 'https://www.douyin.com/user/MS4wLjABsynthetic001');
    scenario('stop-author');
    await click('核对并添加作者');
    await waitFor(() => hits('stop-author', 'profile/other/').length === 1);
    await click('停止读取');
    await waitFor(() => js(win, "!document.querySelector('.read-progress')"));
    assert.equal(await js(win, 'window.cangxia.state().then(s=>s.authors.length)'), 0);
    scenario('normal');
    await click('添加作者');
    await fill('#author-link', 'https://www.douyin.com/user/MS4wLjABsynthetic001');
    await click('核对并添加作者');
    await click('从头读取 20 条');
    await waitFor(() => js(win, "!!document.querySelector('.read-result')"));
    assert.equal(await js(win, "document.querySelector('.read-result h3').textContent"), '本段读取完成');
    await click('查看读取日志');
    await waitFor(() =>
      js(
        win,
        "(()=>{const b=document.querySelector('.read-log-runs button');if(!b)return false;b.click();return true;})()"
      )
    );
    await click('在列表里显示作品 9200');
    await waitFor(() =>
      js(
        win,
        `!document.querySelector('.read-history-dialog')&&!!document.querySelector('[data-work-id="9200"].located')`
      )
    );
    await click('读取作者作品');
    await click('继续读到末尾');
    await waitFor(() => js(win, "document.querySelector('.read-result h3')?.textContent==='本轮读取完成'"));
    await click('完成');
    scenario('shrink-author');
    await click('读取作者作品');
    await click('从头全部读取');
    await waitFor(() =>
      js(win, "document.querySelector('.read-result')?.textContent.includes('本轮返回数量明显减少')")
    );
    assert.equal(await js(win, "document.querySelector('.read-result h3').textContent"), '本轮读取完成');
    assert.equal(hits('stop-folders', 'collects/list/').length, 1);
    await click('移除作者');
    await js(win,"document.querySelector('.modal-footer .primary').click()");
    await waitFor(()=>js(win,"!document.querySelector('.author-nav-list .collection-nav')"));
    await click('添加作者');
    await fill('#author-link','https://www.douyin.com/user/MS4wLjABsynthetic001');
    await click('核对并添加作者');
    await waitFor(()=>js(win,"!!document.querySelector('.author-nav-list .collection-nav')"));
    assert.equal(await js(win,"window.cangxia.listWorks({source:'author:MS4wLjABsynthetic001'}).then(r=>r.ids.includes('9200'))"),true);
    await js(win,"document.querySelector('.author-nav-list .collection-nav').click()");
    await waitFor(()=>js(win,`(()=>{const b=document.querySelector('[data-work-id="9200"] .card-checkbox');if(!b)return false;b.click();return true;})()`));
    await click('下载所选作品');
    await click('只下载未保存的 1 个');
    await waitFor(()=>js(win,"!document.querySelector('.modal')&&!document.querySelector('.selection-dock')"));
    await js(win,"document.querySelector('.downloads-nav').click()");
    await click('已下载 · 1');
    await waitFor(()=>js(win,"document.querySelector('.job-title')?.textContent.includes('作者样本')"));
    await js(win,`(()=>{const el=document.querySelector('[aria-label="同时下载作品数"]');el.value='2';el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(()=>js(win,"window.cangxia.state().then(s=>s.queue.concurrency===2)"));
    powerMonitor.emit('resume');
    await waitFor(() => win.isDestroyed() && requestedVisible(gate));
    assert.equal(await js(gate, '!!document.querySelector(".qr-image-box img")'), false);
    assert.equal(fs.readFileSync(path.join(root, 'recoveries'), 'utf8'), callsAfterLogout);
    console.log('SOURCE_DESKTOP_VERIFIED');
    app.exit(0);
  } catch (e) {
    console.error(e.stack);
    app.exit(1);
  }
});
