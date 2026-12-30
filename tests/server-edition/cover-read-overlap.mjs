// Retain the pre-adoption lab arms without adding runtime flags to the
// service. The integrated policy is tested through the real module.
import assert from 'node:assert/strict';

export function previewVariant(input,mode){
  assert.ok(['before-lead','overlap','flushed','lead','current-release'].includes(mode));
  let source=input.replaceAll('\r\n','\n');
  function change(key,value){
    assert.equal(source.split(key).length,2,key);
    source=source.replace(key,()=>value);
  }
  if(mode!=='current-release')change('await checkReader(reader);','await reader.guard();');
  const trigger='if (live.length === 1 && deliveredLease === live[0].slot.lease) stage(live[0]);';
  if(mode==='before-lead'||mode==='current-release'){
    change(trigger,'');
  }else if(mode==='overlap'){
    change(trigger,'if (live.length === 1) stage(live[0]);');
  }else if(mode==='flushed'){
    change('async convert(jobs) {','async convert(jobs, written) {');
    change('child.stdin.write(data);','child.stdin.write(data, written);');
    change('async function convert(jobs) {','async function convert(jobs, written) {');
    change('return await active.convert(jobs);','return await active.convert(jobs, written);');
    change('const encoding = convert(live);\n          '+trigger+'\n          const results = await encoding;',
      `let results, accepting = true;
          try {
            results = await convert(live, live.length === 1 ? error => {
              if (!error && accepting) stage(live[0]);
            } : undefined);
          } finally { accepting = false; }`);
  }
  return source;
}
