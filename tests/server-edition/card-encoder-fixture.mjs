// Isolate a previous server pair or simulate a single effective CPU.
// The caller owns the disposable directory including the prior worker file.
import {execFileSync} from 'node:child_process';
import {registerHooks} from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const prior=p=>execFileSync('git',['show','a229ed1:server/'+p],{encoding:'utf8'});
export async function loadCardEncoder(mode,dir){
  const url=new URL('../../server/card-previews.mjs',import.meta.url);
  if(mode==='current'||mode==='lead-release')return import(url);
  const trial=['before-lead','overlap','flushed','lead','current-release'].includes(mode);
  assert.ok(mode==='prior'||mode==='serial'||trial||mode==='cold');
  const cold=mode==='cold'&&(await import('./cover-cold-trace.mjs')).traceEncoder;
  const transform=trial?(await import('./cover-read-overlap.mjs')).previewVariant:null;
  // A grid fixture may already have loaded the current module.
  url.search=mode;
  const hook=registerHooks({load(id,context,next){
    if(id!==url.href)return next(id,context);
    let source;
    if(cold)source=cold(fs.readFileSync(url,'utf8'),dir);
    else if(mode==='prior'){
      const script=path.join(dir.path,'card-preview.py');
      fs.writeFileSync(script,prior('card-preview.py'));
      source=prior('card-previews.mjs').replace("fileURLToPath(new URL('./card-preview.py', import.meta.url))",JSON.stringify(script));
      assert.ok(source.includes(JSON.stringify(script)));
    }else if(transform){
      source=transform(fs.readFileSync(url,'utf8'),mode);
    }else{
      source=fs.readFileSync(url,'utf8').replace('os.availableParallelism()', '1');
      assert.ok(source.includes('const pairs = 1 >= 4'));
    }
    return {format:'module',source,shortCircuit:true};
  }});
  try{return await import(url);}
  finally{hook.deregister();}
}
