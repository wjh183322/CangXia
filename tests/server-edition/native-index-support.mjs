// Synthetic libraries only. Keep this test setup out of the staged service.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {nativeCandidate} from './native-index-fixture.mjs';
import {seedCatalogue} from './catalogue-session-fixture.mjs';
import * as prior from './library-28.mjs';

export const id=i=>String(7700000000000000000n+BigInt(i));
export const version={from:28,to:34,imageDigest:'sha256:'+'a'.repeat(64)};
const roles=['library','approved','rehearsal','config'];

export async function fixture(t,{size=512,from=28,authorCount=120,priorPages=false}={}){
  const api=await nativeCandidate(t,{priorPages});
  const temp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-native-volume-'));
  const volumes=Object.fromEntries(roles.map(role=>[role,path.join(temp.path,role)]));
  const root=volumes.library;
  let library,index;
  t.after(()=>{index?.close();library?.close();temp.remove();});
  for(const p of Object.values(volumes))fs.mkdirSync(p,{mode:0o700});
  if(process.platform==='linux'){
    const read=fs.readFileSync;
    const table=roles.map((role,i)=>(i+1)+' 0 0:2 /'+role+' '+volumes[role].replaceAll(' ','\\040')+' rw - ext4 disk rw').join('\n');
    t.mock.method(fs,'readFileSync',(p,...args)=>p==='/proc/self/mountinfo'?table:read(p,...args));
  }
  const initial=from===28?prior:api.library;
  const seed=seedCatalogue(root,initial.openLibrary,{count:size,profiles:true,varied:true,symbols:true,authorCount,partnerBase:9000});
  assert.equal(seed.schema,from);
  const layout=initial.inspectLayout(root),expectedId=layout.libraryId;
  const privateDir=path.join(volumes.config,'identity');
  fs.mkdirSync(privateDir,{mode:0o700});
  prior.writeDurably(path.join(privateDir,'library-id'),expectedId);
  const request={root,expectedId,...version,approval:{confirmed:true,libraryId:expectedId,operationId:randomUUID(),...version}};
  const open=()=>{
    library?.close();
    library=api.library.openLibrary({root,expectedId});
    assert.equal(library.state,'ready');
    return library;
  };
  async function attach(){
    index?.close();
    index=await api.index.openCatalogueIndex({root,library,volumes});
    assert.ok(index.current(),index.reason);
    return index;
  }
  const ticket=()=>library.read(db=>db.prepare(`SELECT s.*, (SELECT count(*) FROM catalogue_index_works) works,
    (SELECT count(*) FROM catalogue_index_profiles) profiles FROM catalogue_index_state s`).get());
  return {api,root,volumes,layout,expectedId,open,attach,request,ticket};
}

export async function withSession(api,library,index,fn){
  const app=api.session.createSessionService({library,catalogueIndex:index});
  const who={accountId:'test',deviceId:'local'};
  const grant=app.acquire(who,{operationId:randomUUID(),deviceId:who.deviceId,instanceId:randomUUID()});
  const call=(kind,payload,signal)=>app.interactiveQuery(who,grant,{kind,payload:{source:'total',...payload}},signal);
  const list=(query,extra={},signal)=>call('list-works',{filter:{query},...extra},signal);
  const authors=(params={})=>call('catalogue-choices',{kind:'authors',...params});
  try{return await fn({call,list,authors,app,grant,who});}
  finally{await app.close();}
}

export function launch(f,library){
  const app=f.api.controller.catalogueService({library},{root:f.root,volumes:f.volumes});
  const {service}=app,who={accountId:'test',deviceId:'one'};
  const grant=service.acquire(who,{deviceId:who.deviceId,operationId:randomUUID(),instanceId:randomUUID()});
  const call=(kind,payload,signal)=>service.interactiveQuery(who,grant,{kind,payload:{source:'total',...payload}},signal);
  return {...app,grant,who,list:(query='',extra={},signal)=>call('list-works',{filter:{query},...extra},signal),
    authors:query=>call('catalogue-choices',{kind:'authors',query})};
}

export async function reach(app,phase){
  const limit=performance.now()+30000;
  while(app.status().state!==phase){
    const state=app.status();
    assert.ok(performance.now()<limit&&!['unavailable','stopped'].includes(state.state),JSON.stringify(state));
    await new Promise(resolve=>setImmediate(resolve));
  }
}
