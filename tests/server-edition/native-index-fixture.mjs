// Assemble the candidate from this checkout's image inputs. The service
// itself uses plain file imports, including the worker and rollback entries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {isBuiltin} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseSync} from 'vite';
import {dockerLayout} from './runtime-layout.mjs';

const root=path.resolve(import.meta.dirname,'../..');
const read=file=>fs.readFileSync(path.join(root,file),'utf8');
const json=file=>JSON.parse(read(file));
const names=['library','upgrade','recovery','migration','session','downloads','catalogue-index','catalogue-service','backup-service','http'];

function dependencies(file,source,files,packages){
  const parsed=parseSync(file,source);
  assert.equal(parsed.errors.length,0,file);
  function visit(node){
    if(Array.isArray(node))return node.forEach(visit);
    if(!node?.type)return;
    let ref;
    if(['ImportDeclaration','ImportExpression','ExportAllDeclaration','ExportNamedDeclaration'].includes(node.type))
      ref=node.source;
    if(node.type==='NewExpression'&&node.callee.name==='URL'&&node.arguments[1]?.object?.type==='MetaProperty')
      ref=node.arguments[0];
    if(ref){
      const name=ref.value;
      assert.equal(typeof name,'string',file);
      if(name.startsWith('.'))files.add(path.posix.join(path.posix.dirname(file),name));
      else if(!isBuiltin(name))packages.add(name);
    }
    for(const value of Object.values(node))if(typeof value==='object')visit(value);
  }
  visit(parsed.program);
}

export async function nativeCandidate(t,{priorStartup=false,priorRanges=false,priorPages=false,priorQueue=false,priorReplacement=false,priorScan=false,priorProgress=false,traceOpen=false,readerArm}={}){
  // Use the exact files from one local pre-optimization commit at a time.
  // Do not edit the checkout, register a loader or weaken the verification.
  const baselines=[
    [priorProgress,'c1f2f65522d6df96d525a2e4bb3b7d43c71d3537',['session','catalogue-service']],
    [priorScan,'037048753a35e432a0b6fcd000afe133f6a88934',['catalogue-service']],
    [priorReplacement,'0919ee7f4d11c38842c02fed22c26a6a6d5ee242',['catalogue-service']],
    [priorQueue,'5fe3a8a205188aedd8a1964d54a3429b72ab5e2c',['catalogue-service','downloads']],
    [priorPages,'7cbb66535e57e9c6088daaaf9d52d93f486f441e',['catalogue','catalogue-service']],
    [priorRanges,'d34eb4fe70f1dd2584712624a14b51d7697184db',['session','media','catalogue','catalogue-bitmap','catalogue-index']],
    [priorStartup,'fc0ef15090b9cda559844bc5602332d3ab7cff37',['catalogue-service','catalogue-index']]
  ].filter(([on])=>on);
  assert.ok(baselines.length<=1);
  const [,pinned,previous]=baselines[0]??[false,null,[]];
  if(readerArm)assert.ok(!pinned&&['plain','index'].includes(readerArm));
  const temp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-native-index-'));
  t.after(()=>temp.remove());
  const tree=temp.path;
  const {copies}=dockerLayout(read('server/Dockerfile'),read('server/Dockerfile.dockerignore'),{
    has:file=>fs.lstatSync(path.join(root,file),{throwIfNoEntry:false})?.isFile()
  });
  const files=new Set(['package.json','server/package.json','server/package-lock.json',
    ...names.map(name=>'server/'+name+'.mjs')]);
  const packages=new Set();
  // Iterating a Set visits newly discovered dependencies once, even in cycles.
  for(const file of files){
    assert.equal(copies.get(file),file);
    assert.ok(!file.startsWith('tests/'));
    const target=path.join(tree,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    if(!file.endsWith('.mjs')){
      fs.copyFileSync(path.join(root,file),target,fs.constants.COPYFILE_EXCL);
      if(file==='server/cover-helper.py')files.add('scripts/cover-frame.py');
      continue;
    }
    let source=previous.some(name=>'server/'+name+'.mjs'===file)
      ?execFileSync('git',['show',pinned+':'+file],{cwd:root,encoding:'utf8',windowsHide:true})
      :read(file);
    if(traceOpen&&file==='server/catalogue-index.mjs'){
      // Use the existing worker observer only in the disposable tree.
      const call="openLater(storage.file,id,initialize,'worker-sliced',lifetime)";
      assert.equal(source.split(call).length,2);
      source=source.replace(call,call.slice(0,-1)+',(start,end,stages)=>openingSamples.push({start,end,stages}))')
        +'\nexport const openingSamples=[];\n';
    }
    // The index arm uses the production module verbatim. Only the
    // historical plain-reader comparison needs the retired schema.
    if(file==='server/library.mjs'&&readerArm==='plain'){
      const declaration=/^export const CURRENT_SCHEMA = 34;$/gm;
      assert.equal(source.match(declaration)?.length,1);
      source=source.replace(declaration,'export const CURRENT_SCHEMA = 28;');
    }
    fs.writeFileSync(target,source,{flag:'wx'});
    dependencies(file,source,files,packages);
  }
  const lock=json('server/package-lock.json').packages;
  const installed=json('server/node_modules/.package-lock.json').packages;
  for(const name of packages){
    assert.match(name,/^[a-z0-9-]+$/);
    const key='node_modules/'+name,dir='server/'+key;
    const pkg=json(dir+'/package.json');
    assert.equal(pkg.name,name);
    assert.equal(pkg.version,lock[''].dependencies[name]);
    assert.equal(pkg.version,lock[key].version);
    assert.equal(installed[key].version,pkg.version);
    assert.ok(lock[key].integrity&&installed[key].integrity===lock[key].integrity);
    fs.cpSync(path.join(root,dir),path.join(tree,dir),{recursive:true,force:false,errorOnExist:true,
      filter:file=>{assert.ok(!fs.lstatSync(file).isSymbolicLink(),file);return true;}});
  }
  // Both arms use the same main database, projection, packages and listener.
  // Only the session implementation differs. No second server process.
  const modules=[...names];
  if(readerArm){
    const prior=execFileSync('git',['show','cf5c94327173f6c0033f7b8bcff44469e77f2443:server/session.mjs'],
      {cwd:root,encoding:'utf8',windowsHide:true});
    const service=read('server/catalogue-service.mjs');
    assert.equal(service.split("from './session.mjs'").length,2);
    fs.writeFileSync(path.join(tree,'server/session-prior.mjs'),prior,{flag:'wx'});
    fs.writeFileSync(path.join(tree,'server/controller-prior.mjs'),
      service.replace("from './session.mjs'","from './session-prior.mjs'"),{flag:'wx'});
    modules.push('controller-prior');
  }
  const [library,upgrade,recovery,migration,session,downloads,index,controller,backup,http,priorController]=await Promise.all(
    modules.map(name=>import(pathToFileURL(path.join(tree,'server',name+'.mjs')).href)));
  assert.equal(library.CURRENT_SCHEMA,readerArm==='plain'?28:34);
  return {tree,library,upgrade,recovery,migration,session,downloads,index,controller,backup,http,priorController};
}
