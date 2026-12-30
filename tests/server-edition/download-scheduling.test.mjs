import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDownloadScheduler } from '../../server/download-scheduling.mjs';

test('dispatch keeps manifest order and immediately sees earlier retries from another connection', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cx-scheduling-'));
  const file = path.join(root, 'queue.sqlite');
  const db = new DatabaseSync(file), writer = new DatabaseSync(file);
  t.after(() => { writer.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`
    CREATE TABLE download_jobs(id TEXT PRIMARY KEY, work_id TEXT, state TEXT);
    CREATE INDEX catalogue_download_state ON download_jobs(work_id,state);
    CREATE TABLE download_manifests(id TEXT PRIMARY KEY, work_id TEXT, body TEXT);
  `);
  const put = (id, work, pos, state, finalizationPending = false) => {
    db.prepare('INSERT INTO download_jobs VALUES(?,?,?)').run(id, work, state);
    db.prepare('INSERT INTO download_manifests(rowid,id,work_id,body) VALUES(?,?,?,?)')
      .run(pos, id, work, JSON.stringify({ finalizationPending }));
  };
  put('new', 'work-3', 920, 'queued');
  put('early', 'work-1', -5, 'complete');
  put('registration', 'work-2', 800, 'queued', true);
  put('bytes', 'work-2', 845, 'queued');
  put('stop', 'work-4', 910, 'pausing');
  for (let i = 0; i < 40; i++) put('tail' + i, 't' + i, 1000 + i, 'queued');
  const next = createDownloadScheduler(db);
  const ready = (paused = false, active = []) => next(Number(paused), active).map(row => row.id);
  assert.deepEqual(ready().slice(0, 3), ['bytes', 'stop', 'new']);
  assert.equal(ready().length, 32);
  writer.exec("UPDATE download_jobs SET state='queued' WHERE id='early'");
  assert.deepEqual(ready().slice(0, 4), ['early', 'bytes', 'stop', 'new']);
  assert.deepEqual(ready(false, ['work-2']).slice(0, 3), ['early', 'stop', 'new']);
  assert.deepEqual(ready(true), ['stop']);
  writer.exec("UPDATE download_jobs SET state='complete' WHERE id='bytes'");
  assert.deepEqual(ready().slice(0, 4), ['early', 'registration', 'stop', 'new']);
});

function pair(t) {
  const root=mkdtempSync(path.join(tmpdir(),'cx-queue-cursor-'));
  const file=path.join(root,'tasks.sqlite');
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA trusted_schema=OFF;
    CREATE TABLE download_jobs(id TEXT PRIMARY KEY, work_id TEXT NOT NULL,state TEXT NOT NULL) STRICT;
    CREATE INDEX catalogue_download_state ON download_jobs(work_id,state);
    CREATE TABLE download_manifests(id TEXT PRIMARY KEY,work_id TEXT NOT NULL,body TEXT NOT NULL) STRICT;`);
  const other=new DatabaseSync(file);
  t.after(()=>{
    other.close();
    db.close();
    rmSync(root,{recursive:true,force:true,maxRetries:4});
  });
  function add(id,work,position,state,registration=false){
    db.prepare('INSERT INTO download_jobs VALUES (?,?,?)').run(id,work,state);
    db.prepare('INSERT INTO download_manifests(rowid,id,work_id,body) VALUES(?,?,?,?)')
      .run(position,id,work,JSON.stringify({finalizationPending:registration}));
  }
  return {db,other,add};
}

test('cached lookup handles active rotation, peer changes, negative and maximum rowids, replacements and reordering',t=>{
  const {db,other,add}=pair(t);
  const next=createDownloadScheduler(db);
  const list=(active=[],paused=0)=>next(paused,active).map(row=>row.id);
  assert.deepEqual(list(),[]);
  add('a','1',-9223372036854775808n,'running');
  add('wait','2',-4,'queued',true);
  add('b','2',55,'queued');
  add('c','3',9223372036854775807n,'queued');
  assert.deepEqual(list(['1','2']),['c']);
  assert.deepEqual(list(['1','2','3']),[]);
  assert.deepEqual(list(['2','3']),['a']);
  assert.deepEqual(list(['1']),['b','c']);
  db.exec("UPDATE download_jobs SET state='complete' WHERE id='b'");
  assert.deepEqual(list(['1']),['wait','c']);
  db.exec("UPDATE download_jobs SET state='queued' WHERE id='b'");
  assert.deepEqual(list(['1']),['b','c']);
  db.exec("UPDATE download_manifests SET body='{}' WHERE id='wait'");
  assert.deepEqual(list(['1']),['wait','b','c']);
  assert.deepEqual(list([],1),[]);
  db.exec("UPDATE download_jobs SET state='cancelling' WHERE id='c'");
  assert.deepEqual(list([],1),['c']);
  db.exec("UPDATE download_jobs SET state='pausing' WHERE id='a'");
  assert.deepEqual(list([],1),['a','c']);
  db.exec("UPDATE download_jobs SET state='complete' WHERE id IN ('a','wait')");
  assert.deepEqual(list(),['b','c']);
  db.exec("UPDATE download_manifests SET _rowid_=-19 WHERE id='c'");
  assert.deepEqual(list(),['c','b']);
  db.exec("INSERT OR REPLACE INTO download_jobs VALUES ('a','1','queued')");
  assert.deepEqual(list(),['a','c','b']);
  other.exec("UPDATE download_jobs SET state='complete'");
  assert.deepEqual(list(),[]);
  other.exec("UPDATE download_jobs SET state='queued' WHERE id='wait'");
  assert.deepEqual(list(),['wait']);
});

test('caller transactions and rollback cannot publish an uncommitted position or mask an external WAL retry',t=>{
  const {db,other,add}=pair(t);
  add('old','1',-5,'complete');
  add('later','2',25,'queued');
  const next=createDownloadScheduler(db);
  const list=()=>next(0,[]).map(row=>row.id);
  assert.deepEqual(list(),['later']);
  db.exec("BEGIN; UPDATE download_jobs SET state='queued' WHERE id='old'");
  assert.deepEqual(list(),['old','later']);
  assert.ok(db.isTransaction);
  db.exec("UPDATE download_jobs SET state='complete'");
  assert.deepEqual(list(),[]);
  db.exec('ROLLBACK');
  assert.deepEqual(list(),['later']);
  db.exec('BEGIN');
  assert.deepEqual(list(),['later']);
  other.exec("UPDATE download_jobs SET state='queued' WHERE id='old'");
  assert.deepEqual(list(),['later']);
  db.exec('COMMIT');
  assert.deepEqual(list(),['old','later']);
  const schema=other.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'cx_queue_%'").get();
  assert.equal(schema.n,0);
});

test('mixed queue transitions agree with an independent ordered scan for every local and foreign operation',t=>{
  const {db,other,add}=pair(t);
  let seed=4937;
  const pick=n=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n);
  const states=['failed','complete','queued','running','paused','waiting-auth','waiting-rate','pausing','cancelling'];
  for(let i=0;i<160;i++) add('job'+i,'work'+(i%80),i*2-20,states[pick(states.length)],i%3===0);
  const next=createDownloadScheduler(db);
  const ordered=db.prepare(`SELECT j.id,j.work_id,j.state,json_extract(m.body,'$.finalizationPending') AS reg
    FROM download_manifests m JOIN download_jobs j ON m.id=j.id ORDER BY m.rowid`);
  function check(iteration){
    const paused=Number(pick(5)===0);
    const active=Array.from({length:pick(7)},()=> 'work'+pick(80));
    const rows=ordered.all();
    const bytes=new Set(rows.filter(row=>['queued','running'].includes(row.state)&& !row.reg).map(row=>row.work_id));
    const expected=rows.filter(row=>!active.includes(row.work_id) &&
      (['pausing','cancelling'].includes(row.state) ||
       (!paused && ['queued','running'].includes(row.state) && !(row.reg && bytes.has(row.work_id)))))
      .slice(0,32).map(row=>row.id);
    assert.deepEqual(next(paused,active).map(row=>row.id),expected,'step '+iteration);
  }
  for(let i=0;i<800;i++){
    const writer=pick(6)===0?other:db;
    const id='job'+pick(160);
    if(i%11===0) writer.prepare('UPDATE download_manifests SET rowid=? WHERE id=?').run(-1000-i,id);
    else if(i%7===0)writer.prepare('UPDATE download_manifests SET body=? WHERE id=?')
      .run(JSON.stringify({finalizationPending:!!pick(2)}),id);
    else writer.prepare('UPDATE download_jobs SET state=? WHERE id=?').run(states[pick(states.length)],id);
    check(i);
  }
});

test('a busy HD matcher skips long repair prefixes but never hides a peer, cancellation or registration when ready',t=>{
  const {db,add,other}=pair(t);
  for(let i=1;i<=80;i++) add('hd:'+i,String(i),i,'queued');
  add('1','1',90,'queued');
  add('hd:rest','rest',91,'queued',true);
  add('normal','normal',92,'queued');
  const next=createDownloadScheduler(db);
  const ids=(matching=true,active=[])=>next(0,active,matching).map(r=>r.id);
  assert.equal(ids(false)[0],'hd:1');
  assert.deepEqual(ids(),['hd:rest','normal']);
  assert.deepEqual(ids(true,['normal']),['hd:rest']);
  assert.equal(ids(false)[0],'hd:1');
  assert.deepEqual(ids(),['hd:rest','normal']);
  db.exec("UPDATE download_jobs SET state='cancelling' WHERE id='hd:7'");
  assert.deepEqual(ids(),['hd:7','hd:rest','normal']);
  assert.deepEqual(next(1,[],true).map(r=>r.id),['hd:7']);
  db.exec("UPDATE download_jobs SET state='complete' WHERE id IN ('hd:7','hd:1')");
  assert.deepEqual(ids(),['1','hd:rest','normal']);
  db.exec("UPDATE download_manifests SET body=json_set(body,'$.finalizationPending',1) WHERE id='hd:3'");
  assert.deepEqual(ids(),['hd:3','1','hd:rest','normal']);
  other.exec("UPDATE download_jobs SET state='pausing' WHERE id='hd:2'");
  assert.deepEqual(ids(),['hd:2','hd:3','1','hd:rest','normal']);
  other.exec("UPDATE download_jobs SET state='queued' WHERE id='hd:1'");
  assert.deepEqual(ids(),['hd:2','hd:3','hd:rest','normal']);
  assert.equal(ids(false)[0],'hd:1');
});
