import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {crc32} from 'node:zlib';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {openLibrary} from '../../server/library.mjs';
import {createDownloads} from '../../server/downloads.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
export function picture(key) {
  const text=Buffer.from('title\0'+key);
  const chunk=Buffer.alloc(12+text.length);
  chunk.writeUInt32BE(text.length);
  chunk.write('tEXt',4);
  text.copy(chunk,8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
  return Buffer.concat([png.subarray(0,-12),chunk,png.subarray(-12)]);
}
const digest=b=>createHash('sha256').update(b).digest('hex');
export async function until(check) {
  const limit=Date.now()+8000;
  while (!check()){
    if(Date.now()>limit)throw Error('album event did not arrive');
    await delay(10);
  }
}

export function albums({sizes=[4],capacity=2,fetch,detail,factory=createDownloads,hook,openVolume=openLibrary}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'cx-album-budget-'));
  let library=openVolume({root,mode:'init'});
  const works=sizes.map((length,i)=>{
    const id=String(700+i);
    return {id,name:id,type:'images',author:{nickname:'test'},images:Array.from({length},(_,index)=>({
      index,urls:['https://p3.douyinpic.com/'+id+'-'+index]
    }))};
  });
  library.write(db=>{
    db.exec("INSERT INTO source_account VALUES(1,'42','fixture','profile'); INSERT INTO download_auth VALUES(1,'fixture')");
    for(const work of works)db.prepare('INSERT INTO works VALUES(?,?,?)').run(work.id,work.name,JSON.stringify(work));
  });
  const calls=[],finished=[],details=[],openAtStart=[];
  let open=0,peak=0,d;
  const source={account:()=>({uid:'42'}),async readDownloadDetail(args){
    details.push(args.workId);
    if(!detail)throw Error('unexpected detail');
    return detail(works.find(w=>w.id===args.workId),args);
  }};
  const start=()=>{
    d=factory({library,root,source,checkpointBytes:8,fileHook:hook,
      async fetchAsset(url,options){
        const parsed=new URL(url),key=parsed.pathname.slice(1);
        const call={key,url,signal:options.signal,headers:new Headers(options.headers)};
        calls.push(key);
        peak=Math.max(peak,++open);
        openAtStart.push(open);
        let closed=false;
        const close=()=>{if(!closed){closed=true;open--;finished.push(key);}};
        const data=picture(key);
        let settings;
        try {settings=await fetch?.(call) ?? {};} catch(error){close();throw error;}
        const {status=200,headers={},wait=0,gate,cut=0}=settings;
        if(status>=400){close();return new Response(null,{status,headers});}
        const offset=Number(call.headers.get('range')?.match(/^bytes=(\d+)-$/)?.[1]??0);
        let sent=offset;
        const body=new ReadableStream({
          async pull(controller){
            try {
              if(cut && sent===offset){controller.enqueue(data.subarray(offset,cut));sent=cut;return;}
              if(gate)await gate;
              if(wait)await delay(wait,undefined,{signal:call.signal});
              call.signal.throwIfAborted();
              controller.enqueue(data.subarray(sent));
              settings.onChunk?.();
              sent=data.length;
              controller.close();
            }catch(error){controller.error(error);}
            finally{if(!cut||sent!==cut||call.signal.aborted)close();}
          },
          cancel:close
        },{highWaterMark:0});
        return new Response(body,{status:offset?206:status,headers:{
          'content-type':'image/png','content-length':String(data.length-offset),etag:'"'+key+'"',
          ...(offset?{'content-range':'bytes '+offset+'-'+(data.length-1)+'/'+data.length}:{}),...headers
        }});
      }
    });
  };
  start();
  const control=payload=>library.write(db=>d.control(db,payload));
  control({action:'concurrency',value:capacity});
  const job=id=>library.read(db=>JSON.parse(db.prepare('SELECT body FROM download_manifests WHERE id=?').get(id).body));
  function verify(id='700'){
    const work=works.find(w=>w.id===id);
    const keys=work.images.map(im=>'image-'+im.index);
    assert.equal(job(id).state,'complete',JSON.stringify(job(id).reason));
    assert.deepEqual(job(id).completedKeys,keys);
    const rows=d.store.resources(id);
    assert.equal(rows.length,keys.length+1);
    const proofs=[];
    for(const key of [...keys,'metadata']){
      const row=rows.find(r=>r.key===key);
      const bytes=fs.readFileSync(path.join(d.layout.media,row.relative_path));
      assert.equal(digest(bytes),row.sha256);
      if(key==='metadata')assert.deepEqual(JSON.parse(bytes).assets.map(asset=>asset.key),keys);
      else assert.deepEqual(bytes,picture(id+'-'+key.slice(6)));
      proofs.push([key,row.relative_path,row.sha256]);
    }
    return proofs;
  }
  return {get library(){return library;},calls,finished,openAtStart,details,works,control,job,verify,get d(){return d;},
    get peak(){return peak;},get open(){return open;},
    enqueue:(ids=works.map(w=>w.id))=>library.write(db=>d.enqueue(db,ids,'missing')),
    async reopen({volume=false}={}){
      await d.close();
      if(volume){
        const expectedId=library.libraryId;
        library.close();
        library=openVolume({root,expectedId});
      }
      start();
    },
    async close(){await d.close();library.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:4});}
  };
}
