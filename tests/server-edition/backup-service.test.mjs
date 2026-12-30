import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {fixtureIdentities} from './backup-test-library.mjs';
import {albums} from './album-budget-fixture.mjs';
import {createBackupService,trackingBudget} from '../../server/backup-service.mjs';

const script=fileURLToPath(new URL('./backup-service-rehearsal.mjs',import.meta.url));
for(const reverify of [false,true]){
  test('only scheduled wakes run, closing stops the worker, offline reverify='+reverify,async()=>{
    const result=await promisify(execFile)(process.execPath,reverify?[script,'--login']:[script],
      {windowsHide:true,timeout:30000});
    const sample=JSON.parse(result.stdout);
    assert.equal(sample.closed,true);
    assert.equal(sample.noPlanIdle,true);
    assert.equal(sample.downloads,1);
    assert.equal(sample.reads,2);
    assert.equal(sample.missed,3);
  });
}
test('inactive schedule does not keep a timer or open a source and a closed store cannot take another claim',async()=>{
  const f=albums();
  const store=f.d.store;
  const service=createBackupService({library:f.library,downloads:f.d,source:{recoverForRead:()=>assert.fail('unexpected source')},
    ownsWorker:()=>store.ownsWorker(),schedule:()=>assert.fail('unexpected alarm')});
  try{
    assert.equal(store.ownsWorker(),true);
    assert.equal((await service.start()).state,'idle');
    assert.equal(f.calls.length,0);
  }finally{await service.close();await f.close();}
  assert.equal(store.ownsWorker(),false);
  service.wake();
  await service.close();
});

test('a due backup waits without competing for the manual writer and takes one missed slot on release',async t=>{
  const f=albums({sizes:[1]});
  let writes=0,opens=0,alarm,beforeWrite,now=Date.parse('2026-12-04T03:00:00Z');
  const readers=new Set();
  const library={...f.library,
    read(fn,owner){return f.library.read(db=>{readers.add(db);return fn(db);},owner);},
    write(fn){writes++;beforeWrite?.();return f.library.write(fn);}
  };
  const service=createBackupService({library,downloads:f.d,now:()=>now,ownsWorker:()=>f.d.store.ownsWorker(),
    source:{recoverForRead:async()=>{opens++;return null;}},
    schedule(fn,ms){
      assert.equal(alarm,undefined);
      const entry=alarm={fn,ms};
      return ()=>{if(entry===alarm)alarm=undefined;};
    }
  });
  t.after(async()=>{await service.close();await f.close();});
  const tick=async()=>{
    const {fn,ms}=alarm;
    alarm=undefined;
    now+=ms;
    fn();
    await new Promise(resolve=>setImmediate(resolve));
    return service.status().state;
  };
  f.library.write(db=>{
    fixtureIdentities(db);
    db.prepare("INSERT INTO backup_plans VALUES('p',?,'42',1,1,1,1,0,0,'total','UTC','03:00',?,'2026-12-01T03:00')")
      .run(library.libraryId,Date.parse('2026-12-01T03:00:00Z'));
    db.exec(`INSERT INTO backup_sources VALUES('p','total',1,1,NULL);
      INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
      VALUES('manual','42','a','desktop',1,'running','today')`);
  });
  assert.equal((await service.start()).state,'manual');
  assert.ok(readers.size>0);
  for(const reader of readers)assert.equal(reader.isOpen,false);
  assert.equal(service.progress().reason,'manual');
  assert.equal(alarm.ms,5000);
  for(let i=0;i<3;i++)assert.equal(await tick(),'manual');
  assert.equal(writes,0);
  for(const reader of readers)assert.equal(reader.isOpen,false);
  assert.equal(opens,0);
  f.library.write(db=>db.exec("UPDATE backup_plans SET timezone='invalid/zone'"));
  assert.equal(await tick(),'clock');
  assert.equal(service.progress().reason,'clock');
  f.library.write(db=>db.exec("UPDATE backup_plans SET timezone='UTC'; UPDATE read_batches SET status='complete'"));
  // Another reader can win between the empty snapshot and BEGIN IMMEDIATE.
  beforeWrite=()=>f.library.write(db=>db.exec(`INSERT INTO read_batches
    (id,uid,auth_epoch,owner_boot,owner_generation,status,started)
    VALUES('second','42','b','desktop',1,'running','today')`));
  assert.equal(await tick(),'manual');
  assert.equal(opens,0);
  beforeWrite=undefined;
  f.library.write(db=>{
    assert.equal(db.prepare('SELECT count(*) n FROM backup_runs').get().n,0);
    db.exec("UPDATE read_batches SET status='complete'");
  });
  assert.equal(await tick(),'login');
  assert.equal(await tick(),'login');
  assert.equal(opens,1);
  f.library.read(db=>{
    assert.deepEqual(db.prepare('SELECT coalesced FROM backup_timer_claims').all().map(r=>r.coalesced),[3]);
    assert.equal(db.prepare('SELECT count(*) n FROM backup_runs').get().n,1);
  });
});

test('due plans still get a check at each 64th tracking window, including near a batch boundary',()=>{
  for(const prefix of [0,1,60,61,62,63]){
    const budget=trackingBudget();
    for(let n=0;n<prefix;n++)assert.equal(budget.due(),false);
    let seen=prefix,checks=0;
    while(seen<128){
      let windows=1;
      while(windows<4&&budget.reserveWindow())windows++;
      seen+=windows;
      const due=budget.due();
      assert.equal(due,seen%64===0);
      if(due)checks++;
    }
    assert.equal(seen,128);
    assert.equal(checks,2);
  }
});
