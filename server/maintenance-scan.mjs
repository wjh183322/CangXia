// This module is launched only for a single, bounded, read-only request.
// No client config, bearer token, account cookie or lease proof is passed.
import {workerData, parentPort} from 'node:worker_threads';
import {connect,inspectLayout,verifyIdentity,CURRENT_SCHEMA} from './library.mjs';
import {sightingSnapshot} from './backup-history.mjs';
import {repairSnapshot} from './maintenance-report.mjs';
import {currentSnapshot} from './maintenance-current.mjs';

function read({location,input,selection,collect,repair,sightings}){
  const layout=inspectLayout(location.root,location.libraryId);
  if(!layout || layout.stat.dev!==location.dev || layout.stat.ino!==location.ino)
    throw Error('Changed library');
  const db=connect(layout);
  try{
    db.exec('PRAGMA query_only=ON; BEGIN');
    if(verifyIdentity(db,location.libraryId)!==CURRENT_SCHEMA)throw Error('Changed schema');
    const snapshot=sightings?sightingSnapshot(db,location.libraryId,input):
      repair?repairSnapshot(db,input):currentSnapshot(db,input,selection,collect);
    db.exec('COMMIT');
    return snapshot;
  }finally{
    db.close();
  }
}

function respond(){
  try{
    parentPort.postMessage({snapshot:read(workerData)});
  }catch(error){
    const busy=error.code==='ERR_SQLITE_ERROR' && [5,261].includes(error.errcode);
    const code=['CHECK_CHANGED','INVALID_CHECK','BACKUP_HISTORY_UNKNOWN'].includes(error.code)?error.code:busy?'CHECK_BUSY':'CHECK_FAILED';
    parentPort.postMessage({code});
  }
}

if(parentPort){
  if(workerData.repair){
    parentPort.once('message',respond);
    parentPort.postMessage({ready:true});
  }else respond();
}
