import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { randomBytes, X509Certificate } from 'node:crypto';
import selfsigned from 'selfsigned';
import { Store } from '../../electron/store.mjs';
import { openLibrary } from '../../server/library.mjs';
import { createSessionService } from '../../server/session.mjs';
import { createHttpsService } from '../../server/http.mjs';
import { createRehearsals } from '../../server/rehearsal-service.mjs';
import { sealSource, digest } from '../../server/rehearsal-files.mjs';

test('Windows settings generate, page and reopen a read-only NAS collection report', {
  skip: process.platform !== 'win32' || process.env.CANGXIA_DESKTOP_SESSION_TEST !== '1',
  timeout: 85000
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-backfill-desktop-'));
  const dir = (...parts) => {
    const name = path.join(root, ...parts);
    fs.mkdirSync(name, { recursive: true });
    return name;
  };
  const inputsRoot = dir('approved'), reportsRoot = dir('outputs'), liveRoot = dir('live');
  for (const name of ['manifests','sources','restores']) dir('approved',name);
  for (const name of ['reports','targets']) dir('outputs',name);
  const directory = dir('approved','sources','windows');
  const archive = dir('approved','sources','windows','archive');
  const old = await Store.open(path.join(directory,'library.sqlite'),archive);
  const uid = '42';
  try {
    old.setSetting('account',{uid});
    const ids = Array.from({length:65},(_,index)=>String(1001+index));
    for (const id of ids) old.put('works',id,{id,name:'合成图文 '+id,type:'images',images:[{index:0}]});
    old.ingestMembers('__all__',ids,true);
    for(const [token,scope,source,name] of [
      ['old-total','__all__','collection','总收藏'],['old-folder','7','collection','同名'],
      ['old-author','author:7','author','同名'],['old-batch','__batch__','batch','合成批次'],
      ['old-unknown','unidentified',undefined,'未核实']
    ])old.readHistory.batches.put({token,scope,source,name,startedAt:'2026-01-01T00:00:00Z',checked:3});
    old.put('collections','7',{id:'7',name:'同名'});
  } finally { old.close(); }
  const source = {kind:'windows',directory,database:'library.sqlite'};
  const { directory: sealedDirectory, ...manifest } = await sealSource(source);
  assert.equal(sealedDirectory,directory);
  const bytes = JSON.stringify(manifest);
  fs.writeFileSync(path.join(inputsRoot,'manifests','windows.json'),bytes);
  const accountId = 'fixture-owner';
  const configuration = {accountId,uid,imageDigest:'sha256:'+'f'.repeat(64),sources:{windows:digest(bytes)}};
  const library = openLibrary({root:liveRoot,mode:'init'});
  library.write(db=>db.prepare('INSERT INTO source_account(singleton,uid,nickname) VALUES(1,?,?)').run(uid,'合成账号'));
  const sessions = createSessionService({library});
  const rehearsals = createRehearsals({root:reportsRoot,inputsRoot,liveRoot,configuration});
  const token = randomBytes(32).toString('hex');
  const keys = await selfsigned.generate([{name:'commonName',value:'localhost'}],{keySize:2048});
  // The synthetic profile has no upstream platform login to recover on opening the desktop.
  const sourceSession = {recover:async()=>({connected:false})};
  const server = createHttpsService({sessions,rehearsals,source:sourceSession,credentials:{desktop:{accountId,token}},key:keys.private,cert:keys.cert});
  let ui;
  t.after(async()=>{
    if(ui && ui.exitCode===null && ui.signalCode===null) ui.kill();
    rehearsals.close();
    await sessions.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    library.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:125});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  fs.writeFileSync(path.join(root,'connection.json'),JSON.stringify({
    deviceId:'desktop',token,url:'https://127.0.0.1:'+server.address().port,
    fingerprint:new X509Certificate(keys.cert).fingerprint256
  }));
  const fingerprint = () => library.read(db=>{
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name!='interactive_lease' ORDER BY name").all();
    return digest(JSON.stringify(tables.map(({name})=>{
      // Normal connection and release write grant receipts. Business commands always record their kind.
      const filter = name==='command_receipts' ? " WHERE json_type(result,'$.kind') IS NOT NULL" : '';
      return [name,db.prepare('SELECT * FROM "'+name+'"'+filter).all()];
    })));
  });
  const before = fingerprint();
  const {default:electron} = await import('electron');
  const env = {...process.env,CANGXIA_BACKFILL_DESKTOP_FIXTURE:root};
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CANGXIA_DEV;
  ui = spawn(electron,[fileURLToPath(new URL('./backfill-desktop.mjs',import.meta.url))],{env,windowsHide:true});
  let output = '';
  ui.stdout.on('data',chunk=>output+=chunk);
  ui.stderr.on('data',chunk=>output+=chunk);
  const [code] = await once(ui,'exit');
  assert.equal(code,0,output);
  assert.match(output,/BACKFILL_DESKTOP_VERIFIED/);
  assert.equal(fingerprint(),before);
  assert.equal((await sealSource(source)).seal,manifest.seal);
  assert.deepEqual(fs.readdirSync(path.join(liveRoot,'cangxia-server','media')),[]);
  assert.deepEqual(fs.readdirSync(path.join(reportsRoot,'targets')),[]);
  assert.equal(fs.readdirSync(path.join(reportsRoot,'reports')).length,1);
});
