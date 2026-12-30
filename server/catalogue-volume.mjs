// On-disk catalogue data is disposable. Its ownership record binds both
// the private parent and the actual database file, not only the library UUID.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {separatePaths,checkLinuxMountTrees,directory as absolute} from './rehearsal-files.mjs';
import {isUuid,syncDirectory,writeDurably} from './library.mjs';

const MiB=1024*1024;
const data='search.sqlite',guard='owner.sqlite';
const files=new Set([data,data+'-wal',data+'-shm',data+'-journal',guard,'file.id']);
export function reject(reason){
  throw Object.assign(Error('projection storage unavailable'),{projectionReason:reason});
}
export function unavailableReason(error){
  if(error.projectionReason)return error.projectionReason;
  if(error.code==='ERR_SQLITE_ERROR'){
    const base=error.errcode&255;
    if(base===5||base===6)return 'busy';
    if(base===13)return 'full';
    if([8,10,11,14,26].includes(base))return 'storage';
  }
  if(error.syscall)return ['ENOSPC','EDQUOT'].includes(error.code)?'full':'storage';
}
const stamp=s=>s.dev.toString(16)+'-'+s.ino.toString(16);
const info=p=>fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});
const principal=process.platform==='win32'?null:BigInt(process.geteuid());
export function requirePrivate(stat,isDir,uid=principal){
  // Only POSIX permissions are asserted. Windows ACLs cannot be inferred
  // from the Unix mode bits returned by Node on that platform.
  if(uid!==null&&(stat.uid!==uid||(stat.mode&0o7777n)!==(isDir?0o700n:0o600n)))reject('permissions');
}
export function regular(p,owned=true){
  const s=info(p);
  if(!s?.isFile()||s.nlink!==1n||!s.ino)reject('file');
  if(owned)requirePrivate(s,false);
  return s;
}
export function directory(p,owned=false){
  const s=info(p);
  if(!s?.isDirectory()||!s.ino)reject('directory');
  if(owned)requirePrivate(s,true);
  return stamp(s);
}

export function checkIndexMounts(roots,mountInfo,privateConfig=false){
  try{
    assert.ok(roots.length===(privateConfig?4:5)&&mountInfo.trim());
    checkLinuxMountTrees(roots,mountInfo);
    const target=roots.at(-1),seen=new Set();
    let ownerLength=-1,readOnly;
    for(const row of mountInfo.trim().split('\n')){
      const fields=row.split(' '),raw=fields[4];
      const at=raw.replace(/\\([0-7]{3})/g,(_,digits)=>String.fromCharCode(parseInt(digits,8)));
      if(at.startsWith(target+'/'))reject('mount');
      // A stacked source mount can mask a bind alias even when the index
      // target itself is unique. Reject ambiguous ancestry in either order.
      if(roots.some(p=>at==='/'||at===p||p.startsWith(at+'/'))){
        if(seen.has(at))reject('mount');
        seen.add(at);
      }
      if(at==='/'||at===target||target.startsWith(at+'/')){
        if(at.length>ownerLength){
          const split=fields.indexOf('-',6);
          if(split<0||!fields[split+3])reject('mount');
          if(privateConfig&&at===target&&['tmpfs','ramfs','devtmpfs'].includes(fields[split+1]))reject('mount');
          const options=[fields[5],fields[split+3]];
          ownerLength=at.length;
          readOnly=options.some(group=>group.split(',').includes('ro')||!group.split(',').includes('rw'));
        }
      }
    }
    if(privateConfig&&!roots.every(p=>seen.has(p)))reject('mount');
    if(readOnly!==false)reject('mount');
  }catch{reject('mount');}
}
export function free(folder){
  const value=fs.statfsSync(folder,{bigint:true});
  return value.bavail*value.bsize;
}

export function indexDirectory(layout,base,slot=0){
  if(slot!==0&&slot!==1)reject('slot');
  if(!isUuid(layout.libraryId))reject('source');
  return path.join(base,'projection-'+layout.libraryId+'-'+stamp(layout.stat)+(slot?'-next':''));
}

// Use only the existing private configuration mount. Never infer it from
// a supplied device file or create it on a missing mount. The deployment
// entry point owns all four paths. No request can choose a destination.
export function reserveCatalogueVolume(layout,{library,approved,rehearsal,config},{slot=0,retired,recorded}={}){
  const roots=[library,approved,rehearsal,config];
  try{
    roots.forEach(absolute);
    separatePaths(roots,null);
    if(layout.root!==library&&path.dirname(layout.root)!==library)reject('source');
    if(process.platform==='linux'){
      checkIndexMounts(roots,fs.readFileSync('/proc/self/mountinfo','utf8'),true);
    }
  }catch(error){reject(error.projectionReason??'mount');}
  const identity=path.join(config,'identity'),idFile=path.join(identity,'library-id');
  directory(config,true);
  const parent=directory(identity,true),id=regular(idFile);
  if(id.size!==36n||fs.readFileSync(idFile,'utf8')!==layout.libraryId)reject('source');
  const original=stamp(id);
  function checkBinding(){
    if(directory(identity,true)!==parent)reject('source');
    const live=regular(idFile);
    if(stamp(live)!==original||live.size!==id.size||live.ctimeNs!==id.ctimeNs||live.mtimeNs!==id.mtimeNs)
      reject('source');
  }
  // These directories can share a pool even if stat reports different
  // devices. Recheck live headroom before extending the file or WAL.
  return claimIndex(layout,config,{slot,retired,recorded,available(folder){
    const target=free(folder),source=free(layout.dir);
    return target<source?target:source;
  }},checkBinding);
}

// The caller must validate the parent directory as a private volume first.
// Extra byte ceilings are only used when an explicit budget was supplied.
export function claimIndex(layout,base,{slot=0,retired,recorded,budget,reserve=128*MiB,margin=32*MiB,available=free}={},checkBinding){
  for(const n of [budget??0,reserve,margin])assert.ok(Number.isSafeInteger(n)&&n>=0);
  assert.ok(margin>=MiB);
  const dir=indexDirectory(layout,base,slot),file=path.join(dir,data),lockFile=path.join(dir,guard);
  const baseId=directory(base,true),source=stamp(layout.stat),rootId=directory(layout.root),libraryId=directory(layout.dir);
  const recordFile=path.join(dir,'file.id');
  const marker=s=>[stamp(s),s.size,s.mtimeNs,s.ctimeNs].join(':');
  let lock,dirId,lockId,fileId,recordId,closed=false,peak=0,peakWal=0,peakShm=0;
  function checkFree(growth=0){
    const space=available(base);
    if(typeof space!=='bigint'||space<BigInt(reserve)+BigInt(margin)+BigInt(growth))reject('reserve');
    if(budget!==undefined&&budget<margin+65536)reject('quota');
  }
  function assertSource(){
    checkBinding?.();
    if(directory(layout.root)!==rootId||directory(layout.dir)!==libraryId||
      stamp(regular(layout.file,false))!==source)reject('source');
  }
  let bound=false,lost,ownerMark;
  const companions=new Map();
  function pinned(live=true){
    if(lost)reject(lost);
    try{
      if(closed||directory(base,true)!==baseId||directory(dir,true)!==dirId)reject('replaced');
      const owner=regular(lockFile);
      if(stamp(owner)!==lockId||(ownerMark&&marker(owner)!==ownerMark))reject('replaced');
      assertSource();
      if(recordId&&marker(regular(recordFile))!==recordId)reject('replaced');
      if(fileId&&stamp(regular(file))!==fileId)reject('replaced');
      if(live&&bound){
        for(const suffix of ['-wal','-shm']){
          const stat=info(file+suffix);
          if(!stat&&!companions.has(suffix))continue;
          if(!stat?.isFile()||stat.nlink!==1n||!stat.ino)reject('file');
          requirePrivate(stat,false);
          const key=stamp(stat);
          if(companions.has(suffix)&&companions.get(suffix)!==key)reject('replaced');
          companions.set(suffix,key);
        }
      }
    }catch(error){
      // Never trust a temporarily inaccessible namespace again until the
      // next full open verifies the volume, owner, and SQLite payload.
      lost=unavailableReason(error)??'storage';
      throw error;
    }
  }
  function measure(){
    let bytes=0,wal=0,shm=0;
    for(const name of fs.readdirSync(dir)){
      if(!files.has(name))reject('unexpected');
      const s=regular(path.join(dir,name));
      bytes+=Number(s.size);
      if(name===data+'-wal')wal=Number(s.size);
      if(name===data+'-shm')shm=Number(s.size);
    }
    peak=Math.max(peak,bytes);peakWal=Math.max(peakWal,wal);peakShm=Math.max(peakShm,shm);
    return {bytes,wal,shm,peak,peakWal,peakShm};
  }
  function permit(side){
    pinned();
    const {bytes}=measure();
    let growth=0;
    if(side){
      const pageSize=side.prepare('PRAGMA page_size').get().page_size;
      const pages=side.prepare('PRAGMA page_count').get().page_count;
      growth=Math.max(0,pageSize*pages-Number(regular(file).size));
    }
    if(budget!==undefined&&bytes+growth>budget-margin)reject('quota');
    checkFree(growth);
  }
  function bind(side,committed){
    pinned();
    if(!fileId){
      fileId=stamp(regular(file));
      writeDurably(recordFile,fileId);
      recordId=marker(regular(recordFile));
      syncDirectory(dir);
    }
    bound=true;
    pinned();
    const size=side.prepare('PRAGMA page_size').get().page_size;
    const current=measure();
    if(current.wal>margin){
      // A long snapshot can keep the previous WAL even after its writer
      // closed. Only checkpoint a verified, pinned copy before claiming it.
      const pages=side.prepare('PRAGMA page_count').get().page_count;
      const growth=Math.max(0,size*pages-Number(regular(file).size));
      if(budget!==undefined&&current.bytes+growth>budget)reject('quota');
      checkFree(growth);
      if(side.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy)reject('busy');
      pinned();
      committed();
    }
    permit(side);
    if(budget===undefined)return;
    const cap=Math.floor((budget-margin)/size);
    if(side.prepare('PRAGMA max_page_count='+cap).get().max_page_count>cap)reject('quota');
  }
  function close(){
    if(closed)return;
    closed=true;
    lock?.close();
  }
  // No path comes from a stored proof. Each candidate's two directories
  // are derived from the same live, verified library and a single bit.
  function binding(){
    pinned(false);
    if(!lock?.isTransaction)reject('ownership');
    return JSON.stringify([baseId,rootId,libraryId,source,dirId,lockId,fileId,recordId?.split(':')[0]]);
  }
  // A missing database is recoverable only in its original, still
  // exclusively held directory. Never recreate a file in an unknown path.
  function missing(){
    if(!recorded||fileId||info(file))return;
    const expected=JSON.parse(recorded);
    if(!Array.isArray(expected)||expected.length!==8||!expected[6])return;
    const id=expected[6];
    expected[6]=null;
    if(!recordId)expected[7]=null;
    if(binding()!==JSON.stringify(expected))return;
    if(recordId&&fs.readFileSync(recordFile,'utf8')!==id)return;
    if(fs.readdirSync(dir).length!==(recordId?2:1))return;
    return JSON.stringify([recorded,null,ownerMark,recordId]);
  }
  function evidence(){
    const names=fs.readdirSync(dir);
    if(!fileId||names.length!==3||!names.includes(guard)||!names.includes(data)||!names.includes('file.id'))return;
    const key=binding();
    return JSON.stringify([key,marker(regular(file)),ownerMark,recordId]);
  }
  function vacant(){
    const names=fs.readdirSync(dir);
    return !fileId&&!recordId&&names.length===1&&names[0]===guard;
  }
  function retire(){
    if(!retired||!lock?.isTransaction)reject('ownership');
    pinned(false);
    if(fileId){
      if(evidence()!==retired)reject('replaced');
      discard(retired);
    }else if(recordId){
      // A process died between the two unlinks. The marker must still
      // carry the recorded file ID and have its original file identity.
      const [previous,,owner,record]=JSON.parse(retired);
      const key=JSON.parse(previous);
      const absent=JSON.parse(binding());
      const id=key[6];
      key[6]=null;
      if(!id||owner!==ownerMark||record!==recordId||JSON.stringify(key)!==JSON.stringify(absent)||
         fs.readdirSync(dir).length!==2||fs.readFileSync(recordFile,'utf8')!==id)reject('replaced');
      pinned(false);
      fs.unlinkSync(recordFile);
      recordId=undefined;
      syncDirectory(dir);
    }
    if(!vacant())reject('unexpected');
  }
  function discard(expected){
    // Called only after closing the verified data handle, with exclusive
    // ownership of the marker retained. Never recursively delete entries.
    pinned(false);
    if(!fileId||!lock?.isTransaction)reject('ownership');
    const names=fs.readdirSync(dir);
    if(names.length!==3||!names.includes(guard)||!names.includes(data)||!names.includes('file.id'))reject('not-idle');
    if(stamp(regular(file))!==fileId||regular(recordFile).size>128n||
        fs.readFileSync(recordFile,'utf8')!==fileId)reject('replaced');
    if(expected&&evidence()!==expected)reject('replaced');
    fs.unlinkSync(file);
    syncDirectory(dir);
    fileId=undefined;
    if(marker(regular(recordFile))!==recordId)reject('replaced');
    fs.unlinkSync(recordFile);
    recordId=undefined;
    syncDirectory(dir);
  }
  try{
    checkFree();
    assertSource();
    const create=!info(dir);
    if(create&&(retired||recorded))reject('replaced');
    if(create)fs.mkdirSync(dir,{mode:0o700});
    dirId=directory(dir,true);
    if(create)fs.closeSync(fs.openSync(lockFile,'wx',0o600));
    const guardInfo=regular(lockFile);
    if(guardInfo.size>65536n)reject('owner');
    lockId=stamp(guardInfo);
    if(!create&&(info(file)||info(recordFile))){
      if(!(retired||recorded)||info(file))fileId=stamp(regular(file));
      const record=regular(recordFile);
      recordId=marker(record);
      if(record.size>128n||(fileId&&fs.readFileSync(recordFile,'utf8')!==fileId))reject('replaced');
    }
    permit();
    lock=new DatabaseSync(lockFile,{timeout:0});
    const expected=[path.basename(dir),dirId,lockId,baseId,rootId,libraryId].join('/');
    lock.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    if(create){
      lock.exec('CREATE TABLE binding(value TEXT NOT NULL) STRICT');
      lock.prepare('INSERT INTO binding VALUES(?)').run(expected);
      syncDirectory(dir);syncDirectory(base);
    }
    lock.exec('BEGIN EXCLUSIVE');
    const record=lock.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='binding'").get();
    if(record?.sql!=='CREATE TABLE binding(value TEXT NOT NULL) STRICT'||
       lock.prepare('SELECT count(*) AS n FROM binding').get().n!==1||
       lock.prepare('SELECT value FROM binding').get()?.value!==expected)reject('owner');
    ownerMark=marker(regular(lockFile));
    permit();
    return {dir,file,bind,permit,pinned,discard,close,measure,assertSource,
      binding,evidence,missing,vacant,retire,checkFree,get lost(){return lost;}};
  }catch(error){close();throw error;}
}
