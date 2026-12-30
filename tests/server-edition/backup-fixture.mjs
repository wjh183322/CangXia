// Only generated data. No caller-supplied path or active volume.
import assert from 'node:assert/strict';
import {fixtureIdentities} from './backup-test-library.mjs';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {backup,DatabaseSync} from 'node:sqlite';
import {openLibrary} from '../../server/library.mjs';
import {setTime,claimTime} from './backup-timer-shadow.mjs';

export async function fixture(t){
  const sample=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-clock-'));
  const root=path.join(sample.path,'seed'),file=path.join(sample.path,'clock.sqlite');
  fs.mkdirSync(root);
  const lib=openLibrary({root,mode:'init'}),libraryId=lib.libraryId;
  try{
    lib.write(db=>db.exec(`INSERT INTO source_account VALUES(1,'42','test','fixture');
      INSERT INTO read_sources VALUES('folder:77','42','folder','{}',1,0)`));
  }finally{lib.close();}
  const original=new DatabaseSync(path.join(root,'cangxia-server','library.sqlite'),{readOnly:true});
  try{await backup(original,file);}finally{original.close();}
  const open=()=>{
    const db=new DatabaseSync(file,{timeout:0});
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
    return db;
  };
  let db=open(),peer=open();
  t.after(()=>{
    try{
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(db.prepare('SELECT count(*) n FROM download_jobs').get().n,0);
      assert.equal(db.prepare('SELECT count(*) n FROM interactive_lease WHERE holder IS NOT NULL').get().n,0);
    }finally{db.close();peer.close();sample.remove();}
  });
  fixtureIdentities(db);
  db.prepare(`INSERT INTO backup_plans(id,library_id,uid,revision,authorization,enabled,automatic,
    recovery_required,activated_after,scope,timezone,local_time) VALUES('p',?,'42',1,1,1,1,0,0,'all','UTC','03:00')`).run(libraryId);
  db.exec("INSERT INTO backup_sources(plan_id,source_id,generation,allowed) VALUES('p','total',1,1),('p','folder:77',1,1)");
  const identity={libraryId,uid:'42',boot:randomUUID(),planId:'p',revision:1,authorization:1,ready:true};
  const configure=(now,time='03:00',zone='UTC')=>{
    const result=setTime(db,{...identity,now,time,zone});
    identity.revision=result.revision;
    return result;
  };
  return {identity,configure,get db(){return db;},peer,
    reopen(){db.close();db=open();identity.boot=randomUUID();},
    claim:(now,options={})=>claimTime(db,{...identity,now,...options})};
}
