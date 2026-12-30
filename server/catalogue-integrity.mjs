// A disposable derived file must never
// initialize a nonempty path, repair a foreign file or change the main schema.
import fs from 'node:fs';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {createHash,hash as oneShot} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

// CXI1 identifies the 8192 single-unit and three 4096 pair regions.
// Change the ID whenever the collision map, encoding or schema changes.
// Reopen verification uses this module in both the owner and the worker.
const format=0x43584931;
const columns={
  snapshot:'library,stamp', docs:'slot,id,body', vacant:'slot', changed:'slot', tiles:'part,bits', names:'work,ref',
  credits:'work,ordinal,author,label,words,generation,position',
  choices:'author,label,words,generation,position,work,ordinal',
  building:'library,stamp,mode,cursor,finished,ref,member,expanded',todo:'id',affected:'author'
};
const tables=Object.keys(columns);
function dropBlob(value){
  // Only complete, detachable buffers from the synchronous SQLite callback.
  if(value.buffer.byteLength===value.byteLength){
    try{value.buffer.transfer(0);}
    catch(error){if(!(error instanceof TypeError)&&error.name!=='DataCloneError')throw error;}
  }
}

function streamed(fields){
  const hash=createHash('sha256');
  for(const value of fields){
    const data=value instanceof Uint8Array?value:Buffer.from(String(value));
    hash.update(typeof value+':'+data.length+':');
    hash.update(data);
    if(value instanceof Uint8Array)dropBlob(value);
  }
  return hash.digest();
}

// Each connection has one synchronous callback. Preserve the original
// type, UTF-8 byte count and bytes for every field, including nulls.
function rowCheck(){
  const scratch=Buffer.allocUnsafe(16*1024);
  return (...fields)=>{
    let text='',used=0;
    for(const value of fields){
      if(value instanceof Uint8Array){
        text+='object:'+value.length+':';
        if(used+Buffer.byteLength(text)+value.length>scratch.length)return streamed(fields);
        used+=scratch.write(text,used);
        text='';
        scratch.set(value,used);
        used+=value.length;
      }else{
        const part=String(value);
        if(text.length+part.length>scratch.length)return streamed(fields);
        text+=typeof value+':'+Buffer.byteLength(part)+':'+part;
      }
    }
    if(!used)return oneShot('sha256',text,'buffer');
    if(text){
      if(used+Buffer.byteLength(text)>scratch.length)return streamed(fields);
      used+=scratch.write(text,used);
    }
    // No input is released until the entire row fits. A late overflow
    // must still be able to stream all original fields.
    for(const value of fields)if(value instanceof Uint8Array)dropBlob(value);
    return oneShot('sha256',scratch.subarray(0,used),'buffer');
  };
}

export function witness(table){
  return ',check_bytes BLOB GENERATED ALWAYS AS (lookup_check('+columns[table]+')) STORED';
}
function fileId(file,metadata=false){
  const st=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if(!st)return;
  if(!st.isFile()||st.nlink!==1n)throw Error('unexpected file type');
  const key=st.dev+':'+st.ino;
  return metadata?[key,st.size,st.mtimeNs,st.ctimeNs].join(':'):key;
}
function* verify(side,id,sliced=false,stages){
  let start=stages&&performance.now();
  function mark(name){
    if(!stages)return;
    const end=performance.now();
    stages[name]=end-start;
    start=end;
  }
  if(side.prepare('PRAGMA application_id').get().application_id!==format)return 'format';
  const meta=side.prepare('SELECT library,generation,clean FROM seal').all();
  if(meta.length!==1||meta[0].library!==id)return 'identity';
  if(meta[0].generation!==side.prepare('PRAGMA schema_version').get().schema_version)return 'schema';
  const rows=side.prepare('SELECT library FROM snapshot UNION ALL SELECT library FROM building').all();
  if(rows.length>1||rows.some(row=>row.library!==id))return 'identity';
  if(meta[0].clean!==1)return 'untracked';
  mark('header');
  if(sliced)yield;
  if(side.prepare('PRAGMA integrity_check(1)').get().integrity_check!=='ok')return 'corrupt';
  mark('integrity');
  // integrity_check alone misses valid SQLite pages with changed payloads.
  const primary={docs:'slot',vacant:'slot',changed:'slot',tiles:'part',names:'work,ref',credits:'work,ordinal',todo:'id',affected:'author'};
  for(const table of tables){
    const fields=columns[table];
    if(!sliced){
      if(side.prepare(`SELECT 1 FROM ${table} NOT INDEXED
          WHERE check_bytes IS NOT lookup_check(${fields}) LIMIT 1`).get())return 'payload';
      continue;
    }
    // Keyset paging closes the statement at every yield, including on
    // WITHOUT ROWID tables with mixed integer and string secondary keys.
    const key=primary[table]??'rowid';
    const names=key.split(',');
    const batch=where=>{
      const stmt=side.prepare(`SELECT ${key},check_bytes IS lookup_check(${fields}) AS ok
        FROM ${table} NOT INDEXED ${where} ORDER BY ${key} LIMIT 256`);
      stmt.setReadBigInts(true);
      stmt.setReturnArrays(true);
      return stmt;
    };
    const first=batch(''),next=batch(`WHERE (${key})>(${names.map(()=>'?').join(',')})`);
    let last;
    for(;;){
      yield;
      const rows=last?next.all(...last):first.all();
      if(rows.some(r=>r[names.length]!==1n))return 'payload';
      if(rows.length<256)break;
      last=rows.at(-1).slice(0,names.length);
    }
    mark(table);
  }

}

function install(side,id,initialize){
  side.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
  try{
    initialize(side);
    side.exec('PRAGMA application_id='+format+'; CREATE TABLE seal(library TEXT,generation INTEGER,clean INTEGER) STRICT');
    for(const table of tables)for(const event of ['INSERT','UPDATE','DELETE']){
      side.exec(`CREATE TRIGGER seal_${table}_${event} AFTER ${event} ON ${table}
        BEGIN UPDATE seal SET clean=0 WHERE clean=1; END`);
    }
    side.prepare('INSERT INTO seal SELECT ?,schema_version,1 FROM pragma_schema_version').run(id);
    side.exec('COMMIT');
  }finally{if(side.isTransaction)side.exec('ROLLBACK');}
}

function prepare(filename,id,initialize){
  let side,ok=false;
  try{
    const existing=fileId(filename);
    const associated=['-wal','-shm','-journal'].map(ext=>fileId(filename+ext));
    if(!existing){
      if(associated.some(Boolean))return {reason:'orphan'};
      fs.closeSync(fs.openSync(filename,'wx',0o600));
    }
    const identity=existing??fileId(filename);
    side=connection(filename,false);
    if(!existing)install(side,id,initialize);
    else side.exec('PRAGMA synchronous=FULL');
    const version=side.prepare('PRAGMA data_version');
    const start=version.get().data_version;
    // Capture BEFORE checking payloads. Even a write to an already checked
    // page must invalidate the result if it occurs while we yield.
    const stamp=()=>fileId(filename,true)+'|'+fileId(filename+'-wal',true);
    let expected=stamp();
    const committed=()=>{expected=stamp();};
    const valid=()=>{
      try{return identity===fileId(filename)&&stamp()===expected&&version.get().data_version===start;}
      catch{return false;}
    };
    if(!valid())return {reason:'changed'};
    ok=true;
    return {side,valid,committed,existing:!!existing};
  }catch(error){return rejected(error);}
  finally{if(!ok)side?.close();}
}

function connection(filename,readOnly){
  const side=new DatabaseSync(filename,{readOnly});
  try{
    side.function('lookup_check',{deterministic:true,varargs:true,useBigIntArguments:true},rowCheck());
    side.exec('PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE');
    return side;
  }catch(error){side.close();throw error;}
}

function rejected(error){
  if(error.code!=='ERR_SQLITE_ERROR'&&!error.syscall&&error.message!=='unexpected file type')throw error;
  return {reason:'unreadable'};
}

function publish(copy,reason){
  if(!copy.valid())return {reason:'changed'};
  if(reason)return {reason};
  const clean=copy.side.prepare('UPDATE seal SET clean=1 WHERE clean=0');
  return {...copy,seal:()=>clean.run()};
}

function whole(side,id){
  const part=verify(side,id).next();
  if(!part.done)return 'incomplete';
  return part.value;
}

async function slicedCheck(side,id,valid,signal,stages){
  const scan=verify(side,id,true,stages);
  for(;;){
    await new Promise(resolve=>setImmediate(resolve));
    signal?.throwIfAborted();
    if(valid&&!valid())return 'changed';
    const part=scan.next();
    if(part.done)return part.value;
  }
}

export function openCopy(filename,id,initialize){
  const copy=prepare(filename,id,initialize);
  if(!copy.side)return copy;
  let result;
  try{
    result=publish(copy,copy.existing?whole(copy.side,id):undefined);
    return result;
  }catch(error){return rejected(error);}
  finally{if(!result?.side)copy.side.close();}
}

export async function verifyElsewhere(filename,id,signal,sliced,observe){
  signal.throwIfAborted();
  const start=observe&&performance.now();
  const worker=new Worker(new URL(import.meta.url),{
    execArgv:[],env:{},workerData:{task:'check-lookup',filename,id,sliced,measure:!!observe}
  });
  let result='worker',stages;
  const done=new Promise(resolve=>{
    worker.once('message',value=>{
      if(observe){
        if(!value?.stages||!Object.hasOwn(value,'reason'))return;
        stages=value.stages;
        value=value.reason;
      }
      result=value===null?undefined:value||'worker';
    });
    worker.once('error',()=>{result='worker';});
    worker.once('exit',code=>resolve(code===0?result:'worker'));
  });
  const abort=()=>{void worker.terminate();};
  signal.addEventListener('abort',abort,{once:true});
  try{
    const reason=await done;
    if(!reason&&observe)observe(start,performance.now(),stages);
    return reason;
  }finally{signal.removeEventListener('abort',abort);}
}

if(!isMainThread&&workerData?.task==='check-lookup'){
  const {id,filename}=workerData;
  const side=connection(filename,true);
  try{
    // Send only elapsed intervals from the worker, never clock origins.
    const stages=workerData.measure?{}:undefined;
    const reason=workerData.sliced?await slicedCheck(side,id,null,null,stages):whole(side,id);
    parentPort.postMessage(stages?{reason:reason??null,stages}:reason??null);
  }
  finally{side.close();}
}

// The caller keeps a single connection and the original version guard.
// The worker cannot acknowledge changes or write to the projection.
export async function openLater(filename,id,initialize,policy,signal,observe){
  signal.throwIfAborted();
  const copy=prepare(filename,id,initialize);
  if(!copy.side)return copy;
  let result;
  try{
    let reason;
    if(copy.existing){
      reason=policy==='sliced'?await slicedCheck(copy.side,id,copy.valid,signal)
        :await verifyElsewhere(filename,id,signal,policy==='worker-sliced',observe);
    }
    signal.throwIfAborted();
    result=publish(copy,reason);
    return result;
  }catch(error){return rejected(error);}
  finally{if(!result?.side)copy.side.close();}
}
