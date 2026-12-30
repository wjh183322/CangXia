// Hand-built in-memory databases preserve their requested UTF encoding.
// The v28 to v34 upgrade installs a ledger, not six sequential SQL files.
import assert from 'node:assert/strict';
import {INDEX_SCHEMA,installCatalogueLedger} from '../../server/catalogue-ledger.mjs';

export function projectionStamp(db){
  return db.prepare('SELECT stamp FROM catalogue_index_state WHERE singleton=1').get().stamp;
}

export function finishFixtureSchema(db,schema){
  assert.equal(schema.CURRENT_SCHEMA,INDEX_SCHEMA);
  db.exec('BEGIN');
  try{
    for(let i=1;i<28;i++)db.exec(schema['upgradeV'+i]);
    installCatalogueLedger(db);
    db.exec('COMMIT');
  }finally{
    if(db.isTransaction)db.exec('ROLLBACK');
  }
}
