// Test-only SQLite row delivery trial. Keep normal ranking while varying row delivery.
// Never install this module into a running application or a user library.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {registerHooks} from 'node:module';

export function creditVisitor(source){
  const signature='function authorSlice(db,options,member,range,authors,resolveChoice,pending) {';
  const first=source.indexOf(signature);
  const last=source.indexOf('function tagSlice(',first);
  assert.ok(first>0&&last>first);
  let body=source.slice(first,last);
  function sub(before,after){
    assert.equal(body.split(before).length,2,'review credit visitor against catalogue source');
    body=body.replace(before,()=>after);
  }
  const a=body.indexOf('    const params=[...args,...range.args];');
  const b=body.indexOf('    return;\n  }\n  const lookup=',a);
  assert.ok(a>0&&b>a,'review warm author rows');
  body=body.slice(0,a)+`    const sql=\`SELECT count(cx_visit_credit(m.order_generation,m.position,\${member?'m.work_id':'w.rowid'},
      coalesce(\${author},'{}'),\${others}\${member?'':',w.id'}))\${from}\${range.sql}\`;
    visitCredits(db,sql,[...args,...range.args],accept);
`+body.slice(b);
  sub('const rows=db.prepare(`WITH credits AS MATERIALIZED (','const sql=`WITH credits AS MATERIALIZED (');
  sub(') SELECT p.person,${lookup},generation,position,tie,ordinal,deferred FROM participants p`);\n'+
      '  rows.setReadBigInts(true);\n  rows.setReturnArrays(true);\n'+
      '  for(const [raw,profile,generation,position,tie,ordinal,deferred] of rows.iterate(...args,...range.args)){',
      ') SELECT count(cx_visit_credit(p.person,${lookup},generation,position,tie,ordinal,deferred)) FROM participants p`;\n'+
      '  visitCredits(db,sql,[...args,...range.args],(raw,profile,generation,position,tie,ordinal,deferred)=>{');
  sub('  }\n}\n','  });\n}\n');
  return source.slice(0,first)+`
// Consume each credit inside the current checked slice. Keep integer
// ranks exact and never let a retained reader keep the scan's closure.
const visitOptions={useBigIntArguments:true,directOnly:true,varargs:true};
function visitCredits(db,sql,args,visit){
  db.function('cx_visit_credit',visitOptions,visit);
  try{db.prepare(sql).get(...args);}
  finally{db.function('cx_visit_credit',visitOptions,noKnownText);}
}
`+body+source.slice(last);
}

export async function trialChoices(){
  const url=new URL('../../server/catalogue.mjs?visitor',import.meta.url);
  const source=creditVisitor(fs.readFileSync(url,'utf8').replaceAll('\r\n','\n'));
  const hook=registerHooks({load(id,ctx,next){
    return id===url.href?{format:'module',source,shortCircuit:true}:next(id,ctx);
  }});
  try{return (await import(url.href)).interactiveChoices;}
  finally{hook.deregister();}
}
