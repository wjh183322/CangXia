// Synthetic databases only. Build a genuine pre-schedule catalogue rather
// than relabelling a new one or weakening the normal identity check.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import * as schema from '../../server/library.mjs';
import {beginControlImport} from '../../server/backup-controls.mjs';

export function createV21(file,libraryId){
  fs.writeFileSync(file,Buffer.alloc(0),{flag:'wx'});
  const db=new DatabaseSync(file);
  try{
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
    db.exec(fs.readFileSync(new URL('../../server/schema/v1.sql',import.meta.url),'utf8'));
    for(let i=1;i<=20;i++)db.exec(schema['upgradeV'+i]);
    db.prepare('INSERT INTO library_identity VALUES(1,?,?)').run(schema.APP_ID,libraryId);
    db.exec('PRAGMA application_id='+schema.APPLICATION_ID+';PRAGMA user_version=21;COMMIT');
    assert.equal(schema.verifyIdentity(db,libraryId),21);
    return db;
  }catch(error){db.close();throw error;}
}

// These tests supply identities, permissions and decisions independently.
// The paged control import is exercised in backup-controls-rehearsal.
export function fixtureIdentities(db,identities=new Map()){
  db.exec('SAVEPOINT fixture_identities');
  try{
    beginControlImport(db,db.prepare('SELECT library_id libraryId,uid FROM library_identity CROSS JOIN source_account').get());
    const track=db.prepare('INSERT INTO backup_work_ids VALUES(?,?,1)');
    const keys=db.prepare('SELECT id FROM works ORDER BY id').all();
    for(const {id} of keys)track.run(identities.get(id)??randomUUID(),id);
    const save=db.prepare('UPDATE backup_control_import SET processed=?,cursor=?,complete=? WHERE singleton=1');
    for(let first=0;first<keys.length;first+=256){
      const n=Math.min(keys.length,first+256);
      save.run(n,keys[n-1].id,Number(n===keys.length));
    }
    if(!keys.length)save.run(0,'',1);
    db.exec('RELEASE fixture_identities');
  }catch(error){db.exec('ROLLBACK TO fixture_identities; RELEASE fixture_identities');throw error;}
}
