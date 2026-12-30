// The fixtures provide fake authority and time. Transaction handling here
// is exclusively for detached SQLite files, without a live library owner.
import {createBackupTimer} from '../../server/backup-timer.mjs';

function write(db,fn){
  try{db.exec('BEGIN IMMEDIATE');}
  catch(error){if(error.errcode===5)return {state:'busy'};throw error;}
  try{
    const result=fn();
    db.exec('COMMIT');
    return result;
  }finally{if(db.isTransaction)db.exec('ROLLBACK');}
}

function fixtureTimer(db,key,synthetic=true){
  return createBackupTimer({
    library:{write:fn=>write(db,()=>fn(db))},
    bootId:key.boot,now:()=>key.now,
    authorized:()=>key.ready===true,
    exclusive:()=>key.exclusive===true,
    sourceComplete:synthetic?()=>true:undefined
  });
}
export const setTime=(db,key)=>fixtureTimer(db,key).configure(key);
export const claimTime=(db,key)=>fixtureTimer(db,key).claim(key);
export const finishObservedClaim=(db,ticket,state)=>fixtureTimer(db,{boot:ticket.boot,ready:true},false).finish(ticket,state);
export const finishClaim=(db,ticket,state)=>fixtureTimer(db,{boot:ticket.boot,ready:true}).finish(ticket,state);
