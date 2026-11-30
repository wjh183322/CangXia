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
