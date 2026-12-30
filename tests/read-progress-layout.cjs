const {BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');

exports.checkReadProgressLayout=async function(){
  const win=new BrowserWindow({show:false,width:1280,height:960,useContentSize:true,
    webPreferences:{preload:path.join(__dirname,'layout-preload.cjs'),additionalArguments:['--read-progress-fixture'],backgroundThrottling:false}});
  const idle={connected:true,busy:false}, collections=[{id:'__all__',name:'总收藏',added:true},{id:'9',name:'测试夹',added:true}];
  const state={works:[],authors:[],collections,members:{},localMembers:{},libraryRevision:1,storage:{mode:'server',writable:true},
    collectionReadInfo:{__all__:{baselineKnown:true},9:{baselineKnown:true}},queue:{jobs:[],running:true},collector:idle};
  const oldPoll=Promise.withResolvers(), polling=Promise.withResolvers(), started=Promise.withResolvers(), finish=Promise.withResolvers();
  let calls=0,reading=false;
  ipcMain.handle('progress:state',()=>{
    if(++calls===2){polling.resolve();return oldPoll.promise;}
    return {...state,collector:reading?{busy:true,connected:true,jobId:'batch-1'}:idle};
  });
  ipcMain.handle('progress:sync',(_,options)=>{assert.equal(options.syncCollections,true);reading=true;started.resolve();return finish.promise;});
  const js=code=>win.webContents.executeJavaScript(code,true);
  async function until(fn){
    for(let n=0;n<100;n++){if(await fn())return;await wait(40);}
    throw Error('read progress fixture timed out: '+String(fn)+' calls='+calls+' '+await js('document.body.innerText.slice(0,100)'));
  }
  const rect=()=>js("(()=>{const r=document.querySelector('.read-progress').closest('.modal').getBoundingClientRect();return [r.top,r.height]})()");
  const click=async label=>{const expr=`[...document.querySelectorAll('button')].find(b=>!b.disabled && b.textContent.trim()===${JSON.stringify(label)})`;if(!await js(`!!(${expr})`))throw Error('missing enabled '+label+'; '+await js('document.body.innerText.slice(-800)'));await js(`${expr}.click()`);};
  const batch={running:true,includeTotal:true,total:2,processed:0,succeeded:0,failed:0,skipped:0,currentName:'总收藏'};
  const progress={mode:'quick',name:'总收藏',checked:169,added:16,stage:'reading',startedAt:Date.now()-60000};
  function push(b,p){win.webContents.send('progress:event',{delta:true,collector:{connected:true,busy:true,jobId:'batch-1',collectionBatch:b,readProgress:p}});}
  try{
    await win.loadFile(path.resolve(process.env.CANGXIA_UI_PACKAGE||'dist/index.html'));
    await until(()=>calls>=2);await polling.promise;
    await click('同步收藏');
    await js("document.querySelector('[aria-label=同步自建收藏夹]').click()");
    await click('检查新增');
    await until(()=>reading);await started.promise;
    await until(()=>js("!!document.querySelector('.read-progress')"));const preparing=await rect();
    push(batch,progress);
    await until(()=>js("document.querySelector('.read-progress-main strong')?.textContent.includes('169')"));
    const live=await rect();
    await js(`window.progressFrames=[];window.sampleProgress=()=>{
      const panel=document.querySelector('.read-progress'),m=panel?.closest('.modal'),r=m?.getBoundingClientRect();
      window.progressFrames.push([r?.top,r?.height,m?.querySelector('h2')?.textContent,panel?.querySelector('.read-progress-main strong')?.textContent,!!panel?.querySelector('.collection-batch-progress')]);

    };window.sampleProgress();window.progressTimer=setInterval(window.sampleProgress,32)`);
    oldPoll.resolve({...state,collector:{connected:true,busy:true,jobId:'batch-1'}});
    await wait(1600);
    const frames=await js("clearInterval(window.progressTimer);window.progressFrames");
    assert.ok(frames.length>=10);
    for(const [top,height,title,count,hasBatch] of frames){
      assert.deepEqual([top,height],live,'batch dialog moved during background refresh');
      assert.ok(hasBatch&&title.includes('总收藏与自建收藏夹')&&count.includes('169'),'batch progress was replaced');
    }
    assert.deepEqual(preparing,live,'batch dialog moved when the first progress arrived');
    push(batch,{...progress,stage:'reading',archive:{total:100000,completed:61000,working:1,waiting:37999,pending:1000}});
    await until(()=>js("document.querySelector('.read-progress-caption')?.textContent.includes('读取中 · NAS 归档')"));
    assert.deepEqual(await rect(),live,'batch dialog moved while processing committed pages');
    push(batch,{...progress,stage:'organizing'});
    await until(()=>js("document.querySelector('.read-progress-caption')?.textContent.includes('归档目录')"));
    assert.deepEqual(await rect(),live,'batch dialog moved when organizing started');
    push(batch,{...progress,stage:'organizing',archive:{total:100000,completed:61000,working:4,waiting:37996,pending:1000}});
    await until(()=>js("document.querySelector('.read-progress-caption')?.textContent.includes('完成 61,000 · 处理中 4 · 待处理 37,996 · 待复查 1,000')"));
    assert.deepEqual(await rect(),live,'batch dialog moved when archive counts arrived');
    assert.ok(await js("document.querySelector('.read-progress-main strong').textContent.includes('169')"));
    push(batch,{...progress,stage:'reading',archive:{batchId:'batch-1',total:100000,completed:61000,working:1,waiting:37999,pending:1000,reopened:32000}});
    await until(()=>js("document.querySelector('.collection-batch-progress small')?.textContent.includes('100,000 件 · 32,000 件重新整理')"));
    assert.ok(await js("(()=>{const hint=document.querySelector('.collection-batch-progress small');return hint.scrollWidth<=hint.clientWidth+1})()"));
    assert.deepEqual(await rect(),live,'batch progress moved while showing repeated work');
    push({...batch,currentName:'测试夹'.repeat(70),processed:1,succeeded:1},{...progress,name:'测试夹',checked:1});
    await until(()=>js("document.querySelector('.collection-batch-progress')?.textContent.includes('测试夹')"));
    assert.deepEqual(await rect(),live);
    reading=false;finish.resolve({...state,collector:{...idle,collectionBatch:{...batch,running:false,items:[]}}});
    await until(()=>js("!document.querySelector('.read-progress')"));
    const after=calls;await until(()=>calls>after);
    return {name:'batch read stays in place through queue refresh and folder change',top:live[0],height:live[1],frames:frames.length};
  }finally{
    oldPoll.resolve(state);finish.resolve(state);win.destroy();
    ipcMain.removeHandler('progress:state');ipcMain.removeHandler('progress:sync');
  }
};
