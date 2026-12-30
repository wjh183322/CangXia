import assert from 'node:assert/strict';
import test from 'node:test';
import {registerReadHandlers} from '../../electron/server-reads.mjs';
import {mergeState} from '../../electron/state-patch.mjs';

test('batch progress counts finished folders and reports the active folder and its own works',async()=>{
  const handlers=new Map(), updates=[];
  const steps=[
    {token:'a',scope:'11',name:'第一夹',status:'complete',mode:'full',checked:9,added:1},
    {token:'b',scope:'22',name:'第二夹',status:'running',mode:'full',checked:30,added:7},
    {token:'c',scope:'33',name:'第三夹',status:'skipped',mode:'full',checked:0,added:0},
  ];
  const job={jobId:'job',steps,running:true,succeeded:1,failed:0,skipped:1,sourceAccount:{uid:'8',nickname:'测试'}};
  let polls=0;
  const client={command:async()=>({jobId:'job'}),signal:()=>new AbortController().signal,
    query:async route=>{
      if(route==='state')return {collector:{}};
      polls++;
      if(polls===1)return job;
      if(polls===2)return {...job,sourceAccount:null};
      if(polls===3){const {sourceAccount,...legacy}=job;return legacy;}
      return {...job,running:false,succeeded:2,steps:steps.map(s=>s.status==='running'?{...s,status:'complete'}:s)};
    }};
  registerReadHandlers({ipc:(key,scope,fn)=>handlers.set(key,fn),client,notify:view=>updates.push(view)});
  await handlers.get('sync')({allAdded:true,mode:'full'});
  const live=updates.find(x=>x.delta);
  assert.equal(live.collector.collectionBatch.processed,2);
  assert.equal(live.collector.collectionBatch.total,3);
  assert.equal(live.collector.collectionBatch.currentName,'第二夹');
  assert.equal(live.collector.readProgress.checked,30);
  assert.deepEqual(live.account,job.sourceAccount);
  const lost=mergeState(live,updates[1]);
  assert.equal(lost.account,null);
  assert.equal(lost.collector.connected,false);
  const legacyAfterLoss=mergeState(lost,updates[2]);
  assert.equal(legacyAfterLoss.account,null);
  assert.equal(legacyAfterLoss.collector.connected,false);
  assert.equal(updates.at(-1).collector.collectionBatch.processed,3);
});

test('quick linked read keeps polling through NAS organization and then tracks the next folder', async () => {
  const total = { token: 't', name: '总收藏', scope: '__all__', mode: 'quick', status: 'finalizing' };
  const folder = { token: 'f', name: '夹', scope: '77', mode: 'quick', status: 'waiting' };
  const job = { jobId: 'j', failed: 0, skipped: 0 };
  const states = [
    { ...job, running: true, organizing: false, succeeded: 0, steps: [{...total,status:'running'}, folder],
      archiveProgress:{stepId:'t',total:3,completed:1,working:1,waiting:1,pending:0} },
    { ...job, running: false, organizing: true, succeeded: 0, steps: [total, folder] },
    { ...job, running: false, organizing: true, succeeded: 0, steps: [total, folder],
      archiveProgress:{stepId:'t',total:4,completed:2,working:1,waiting:0,pending:1} },
    { ...job, running: false, organizing: true, succeeded: 0, steps: [total, folder],
      archiveProgress:{stepId:'obsolete',total:4,completed:2,working:1,waiting:0,pending:1} },
    { ...job, running: true, organizing: false, succeeded: 1,
      batchArchiveProgress:{batchId:'obsolete',total:10,completed:10},
      steps: [{ ...total, status: 'complete' }, { ...folder, status: 'running' }] },
    { ...job, running: true, organizing: false, succeeded: 1,
      batchArchiveProgress:{batchId:'j',total:9,completed:7,waiting:1,working:1,pending:0,reopened:1},
      archiveProgress:{stepId:'f',total:2,completed:0,working:1,waiting:1,pending:0},
      steps: [{ ...total, status: 'complete' }, { ...folder, status: 'running' }] },
    { ...job, running: false, organizing: false, succeeded: 2, steps: [
      { ...total, status: 'complete' }, { ...folder, status: 'complete' }] }
  ];
  const handlers = new Map(), stages = [];
  registerReadHandlers({
    ipc: (key, _scope, fn) => handlers.set(key, fn),
    client: { command: async () => ({ jobId: 'j' }), signal: () => new AbortController().signal,
      query: async route => route === 'state' ? { collector: {} } : states.shift() },
    notify(view) { if (view.delta) {
      const p=view.collector.readProgress;
      stages.push([p.name,p.stage,p.archive?.completed]);
    } }
  });
  const result = await handlers.get('sync')({ mode: 'quick', syncCollections: true });
  assert.deepEqual(stages, [['总收藏','reading',1],['总收藏','organizing',undefined],['总收藏','organizing',2],
    ['总收藏','organizing',undefined],['夹','reading',undefined],['夹','reading',7]]);
  assert.equal(result.collector.collectionBatch.succeeded, 2);
});
