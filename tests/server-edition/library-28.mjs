// Archived comparisons run in their own module graph. Only imports with
// this private URL tag may open a schema 28 library as their current layout.
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

const tag='?fixture-schema-28';
const url=new URL('../../server/library.mjs?fixture-schema-28',import.meta.url).href;
const root=new URL('.',url).href;
const fixtures=new Map([
  ['library',()=>import('../../server/library.mjs?fixture-schema-28')],
  ['session',()=>import('../../server/session.mjs?fixture-schema-28')],
  ['controller',()=>import('../../server/catalogue-service.mjs?fixture-schema-28')],
  ['upgrade',()=>import('../../server/upgrade.mjs?fixture-schema-28')],
  ['recovery',()=>import('../../server/recovery.mjs?fixture-schema-28')],
  ['control',()=>import('./lab-diagnostics/native-runtime.mjs?fixture-schema-28')]
]);

export async function load28(name){
  const load=fixtures.get(name);
  assert.ok(load,'Unknown schema 28 fixture');
  const hook=registerHooks({
    resolve(key,ctx,next){
      const result=next(key,ctx);
      if(ctx.parentURL?.endsWith(tag)&&result.url.startsWith(root)&&result.url.endsWith('.mjs'))
        return {...result,url:result.url+tag};
      return result;
    },
    load(name,ctx,next){
      const result=next(name,ctx);
      if(name!==url)return result;
      const source=String(result.source);
      const declaration='export const CURRENT_SCHEMA = 34;';
      assert.equal(source.split(declaration).length,2);
      return {...result,source:source.replace(declaration,'export const CURRENT_SCHEMA = 28;')};
    }
  });
  try{return await load();}
  finally{hook.deregister();}
}
export const library=await load28('library');
export const {CURRENT_SCHEMA,openLibrary,inspectLayout,writeDurably,verifyIdentity}=library;
assert.equal(CURRENT_SCHEMA,28);
