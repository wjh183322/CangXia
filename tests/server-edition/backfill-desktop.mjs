import { app, BrowserWindow, powerMonitor, shell } from 'electron';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.CANGXIA_BACKFILL_DESKTOP_FIXTURE;
const config = JSON.parse(fs.readFileSync(path.join(root,'connection.json'),'utf8'));
app.setPath('appData',root);
app.commandLine.appendSwitch('disable-gpu');
// Capture what the real, authenticated IPC handler would open, without leaving the fixture.
const originals = [];
shell.openExternal = async url => { originals.push(url); };
await import('../../electron/main.mjs');
let win;
async function until(label,check) {
  for(let i=0;i<240;i++) {
    const result = await check();
    if(result) return result;
    await delay(50);
  }
  const page = win && !win.isDestroyed() ? await win.webContents.executeJavaScript('document.body.innerText.slice(-1100)') : '';
  throw Error('Timed out waiting for '+label+' '+page);
}
const js = code=>win.webContents.executeJavaScript(code,true);
const text = label=>until(label,()=>js('document.body.innerText.includes('+JSON.stringify(label)+')'));
function button(label,scope='body') {
  return until(label,()=>js(`(()=>{
    const parent=document.querySelector(${JSON.stringify(scope)});
    const b=parent && [...parent.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(label)} && !e.disabled);
    if(!b)return false;
    b.click();return true;
  })()`));
}
const report = 'section[aria-label="历史收藏差异报告"]';

app.whenReady().then(async()=>{
  try {
    const gate = await until('connection gate',()=>BrowserWindow.getAllWindows().find(w=>
      w.webContents.getURL().endsWith('/index.html') && !w.webContents.isLoading()));
    win = gate;
    await until('connection form',()=>js("document.querySelectorAll('form input').length===4 && !document.querySelector('form button').disabled"));
    const values = [config.url,config.deviceId,config.fingerprint,config.token];
    await js(`[...document.querySelectorAll('form input')].forEach((el,i)=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(values)}[i]);
      el.dispatchEvent(new Event('input',{bubbles:true}));
    });document.querySelector('form button').click();`);
    win = await until('library window',()=>BrowserWindow.getAllWindows().find(w=>w!==gate && w.isVisible() && !w.webContents.isLoading()));
    await button('连接设置');
    await button('历史收藏补回报告');
    await text('暂无历史收藏报告');
    await button('生成只读报告');
    await text('作品 · 共 65 条');
    assert.equal(await js(`document.querySelector('${report}').querySelectorAll('input[type=checkbox]:checked').length`),0);
    await button('下一页',report);
    await text('合成图文 1051');
    await button('查看作品明细',report);
    await text('合成图文 1051 · 作品 1051');
    await button('查看原作品',report);
    await until('original URL from NAS report',()=>originals.length);
    assert.deepEqual(originals,['https://www.douyin.com/note/1051']);
    await button('返回作品列表',report);
    await text('第 2 / 2 页');
    await button('收藏来源',report);
    await text('完整读取记录待核对');
    await button('旧历史摘要',report);
    for(const label of ['总收藏读取','自建收藏夹读取 · 同名 · ID 7','作者作品读取 · 同名 · ID 7',
      '收藏读取批次 · 合成批次','读取来源未核实 · 未核实','作者作品读取仅供查阅'])await text(label);
    await button('关闭报告',report);
    await text('已生成的报告');
    const id = await js("[...document.querySelectorAll('label')].find(e=>e.textContent.includes('已生成的报告')).querySelector('select').value");
    assert.ok(id);
    await button('打开报告');
    await text('报告编号 '+id);
    await text('作品 · 共 65 条');
    powerMonitor.emit('resume');
    await until('old grant and report closed',()=>win.isDestroyed() && gate.isVisible());
    await assert.rejects(gate.webContents.executeJavaScript(
      'window.cangxia.serverRehearsal('+JSON.stringify({action:'status',id})+')'),/无使用权/);
    assert.deepEqual(originals,['https://www.douyin.com/note/1051']);
    console.log('BACKFILL_DESKTOP_VERIFIED');
    app.exit(0);
  } catch(error) {
    console.error(error);
    app.exit(1);
  }
});
