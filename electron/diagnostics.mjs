import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const events=new Set([
  'memory','startup','startup-stage','read-save-failed','read-history-failed','cover-problem-save-failed',
  'nas-unavailable','nas-paused-for-read','nas-request-error','nas-request-retry','api-error','api-format','api-business-error'
]);
const codes=new Set([...Object.keys(os.constants.errno),'ERR_STREAM_PREMATURE_CLOSE','NAS_CONNECT_TIMEOUT',
  'NAS_RESPONSE_TIMEOUT','ENOTFOUND','EAI_AGAIN','ERR_NETWORK_CHANGED','ERR_CONNECTION_RESET']);
const route=/^\/(?:v1\/(?:uploads\/:sha|objects\/:sha|changes|commit|lease|status|preview-index|backup-delete|backup-enable|scopes\/(?:delete|receipt|state|restore\/(?:prepare|commit))|catalogue\/(?:index|overview|work|works))|aweme\/v1\/web\/(?:aweme\/(?:detail|listcollection|post)|collects\/(?:list|video\/list)|user\/profile\/(?:self|other))\/)$/;

// Keep stage, status and resource counters. Do not stringify objects or raw
// exception text: a native error can contain request data or a local path.
function eventLine(input){
  if(!events.has(input?.event))return;
  const clean={time:new Date().toISOString(),event:input.event};
  for(const key of ['elapsedMs','httpStatus','exitCode','rssMiB','heapMiB','freeMiB','count','attempt']){
    if(Number.isFinite(input[key]))clean[key]=input[key];
  }
  for(const key of ['reusedSocket','receivedHeaders']){
    if(typeof input[key]==='boolean')clean[key]=input[key];
  }
  if(typeof input.version==='string'&&/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(input.version))clean.version=input.version;
  if(codes.has(input.code))clean.code=input.code;
  if(Number.isSafeInteger(input.businessCode)||
     (typeof input.businessCode==='string'&&/^-?\d{1,12}$/.test(input.businessCode)))clean.businessCode=input.businessCode;
  if(['connection-visible','Error','TypeError','RangeError','AbortError'].includes(input.name))clean.name=input.name;
  if(['GET','POST','HEAD','PUT','DELETE','PATCH'].includes(input.method))clean.method=input.method;
  if(typeof input.path==='string'){
    const name=input.path.split(/[?#]/,1)[0];
    if(route.test(name))clean.path=name;
  }
  return JSON.stringify(clean)+'\n';
}

const stat=file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
const same=(a,b)=>a&&b&&a.dev===b.dev&&a.ino===b.ino;
const ordinary=info=>info.isFile()&&info.nlink===1n;
export function createDiagnostics(profile){
  const dir=path.join(profile,'diagnostics'),file=path.join(dir,'events.jsonl'),previous=file+'.previous';
  let original;
  try{
    fs.mkdirSync(dir,{recursive:true});
    const info=stat(dir);
    if(info.isDirectory()&&!info.isSymbolicLink())original=info;
  }catch{ /* Optional logging must not prevent the workspace from opening. */ }
  function checkedDirectory(){
    try{
      if(same(original,stat(dir)))return dir;
    }catch{}
    throw Error('诊断目录不可用或已变化，请检查目录后重新启动。');
  }
  function record(input){
    let fd;
    try{
      const line=eventLine(input);
      if(!line)return;
      checkedDirectory();
      let current=stat(file);
      if(current&&!ordinary(current))return;
      if(current?.size>1048576n){
        const prior=stat(previous);
        if(prior&&!ordinary(prior))return;
        // Rotate by name without copying over or truncating another file.
        fs.renameSync(file,previous);
        current=undefined;
      }
      fd=fs.openSync(file,current?'a':'ax',0o600);
      const opened=fs.fstatSync(fd,{bigint:true});
      if(!ordinary(opened)||(current&&!same(current,opened))||!same(opened,stat(file)))return;
      checkedDirectory();
      fs.appendFileSync(fd,line);
    }catch{ /* Skip an inaccessible or concurrently replaced log. */ }
    finally{if(fd!==undefined)try{fs.closeSync(fd);}catch{}}
  }
  const memory=()=>record({event:'memory',rssMiB:Math.round(process.memoryUsage().rss/1048576),
    heapMiB:Math.round(process.memoryUsage().heapUsed/1048576),freeMiB:Math.round(os.freemem()/1048576)});
  const timer=setInterval(memory,60000);
  timer.unref();
  memory();
  return {record,get dir(){return checkedDirectory();},close:()=>clearInterval(timer)};
}
