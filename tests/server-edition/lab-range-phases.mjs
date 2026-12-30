// Only loaded by the loopback synthetic fixture. No request parameters,
// paths or clock origins are reported. The six positions stay in memory.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export function rangeTimings(now=()=>performance.now()){
  const rows=Array.from({length:6},()=>[]);
  function start(index){
    assert.ok(Number.isInteger(index)&&index>=0&&index<6);
    const points=[now()];
    rows[index].push(points);
    return ()=>points.push(now());
  }
  function finish(samples,groups,intervals){
    const fields=['locate','open','beforeHeaders','read','recheck'];
    // The clock returns disjoint synchronous spans in service time order.
    let previous=-Infinity;
    for(const [a,b] of intervals){
      assert.ok(Number.isFinite(a)&&Number.isFinite(b)&&a>=previous&&b>=a);
      previous=b;
    }
    assert.equal(groups.length,samples.length);
    for(const stream of rows)assert.equal(stream.length,groups.length);
    return groups.map((group,i)=>{
      assert.equal(group.length,6);
      let longest=-1,result;
      for(const [index,client] of group.entries()){
        assert.equal(client.length,3);
        const total=client.reduce((a,b)=>a+b,0);
        assert.ok(client.every(t=>Number.isFinite(t)&&t>=0)&&total<=samples[i]+0.01);
        const points=rows[index][i];
        assert.equal(points.length,fields.length+1);
        const ms={},busy={};
        for(const [j,key] of fields.entries()){
          const lo=points[j],hi=points[j+1];
          assert.ok(lo<=hi);
          ms[key]=hi-lo;
          for(const [a,b,kind] of intervals){
            if(b<=lo)continue;
            if(a>=hi)break;
            const overlap=Math.min(hi,b)-Math.max(lo,a);
            if(overlap>0)busy[kind]=(busy[kind]??0)+overlap;
          }
        }
        assert.ok(Object.values(busy).reduce((a,b)=>a+b,0)<=points.at(-1)-points[0]+0.01);
        // Use one actual slowest request per set, not six unrelated maxima.
        if(total>longest){
          longest=total;
          const [detail,headers,body]=client;
          result={detail,headers,body,ms,busy};
        }
      }
      return result;
    });
  }
  function single(){
    return rows.map(stream=>{
      assert.equal(stream.length,1);
      assert.equal(stream[0].length,6);
      return stream[0].slice();
    });
  }
  return {start,finish,single};
}

export function addRangeClocks({file,patch,nas,client}){
  const helper='tests/server-edition/lab-range-phases.mjs';
  fs.copyFileSync(helper,file(helper));
  fs.appendFileSync(file(nas),"\nimport {rangeTimings} from '../lab-range-phases.mjs';\n");
  patch(nas,"const phases=[],context=repeatContext;","const phases=[],context=repeatContext,rangeClock=rangeTimings();");
  patch(nas,"return {phases,port:server.address().port","return {phases,rangeClock,port:server.address().port");
  patch(nas,'cert,downloads:f.d,source:',"cert,downloads:{...f.d,rangeClock},source:");
  instrumentRange(patch);
  patch(client,'async function media(client,index){','async function media(client,index){ const began=performance.now();');
  patch(client,"  const resource=detail.media.find(","  const described=performance.now(); const resource=detail.media.find(");
  patch(client,"  assert.equal(response.statusCode,206);","  const ready=performance.now(); assert.equal(response.statusCode,206);");
  patch(client,"  assert.equal(bytes.length,16);","  const end=performance.now(); assert.equal(bytes.length,16);");
  patch(client,"  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');",`
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  return [described-began,ready-described,end-ready];`);
  patch(client,'  let stage=','  const rangeRows=[]; let stage=');
  patch(client,"    await timed('rangeSix',()=>Promise.all(Array.from({length:6},(_,i)=>media(client,i))));",
    "    rangeRows.push(await timed('rangeSix',()=>Promise.all(Array.from({length:6},(_,i)=>media(client,i)))));");
  patch(client,'return {order,samples,count,','return {rangeRows,order,samples,count,');
}

// Shared marker positions for the standalone and coexisting-load trials.
export function instrumentRange(patch){
  const media='server/media.mjs';
  patch(media,'    const { work, item } = readCurrent();',`
    const mark=downloads.rangeClock.start(Number(workId)-700);
    const { work, item } = readCurrent();`);
  patch(media,'          if (!resource || resource.revision','          mark(); if (!resource || resource.revision');
  patch(media,'      const dbStamp = store.db.prepare(', '      mark(); const dbStamp = store.db.prepare(');
  patch(media,"      res.writeHead(range.status, {","      mark(); res.writeHead(range.status, {");
  patch(media,'          if (!bytesRead) throw stale();','          mark(); if (!bytesRead) throw stale();');
  patch(media,'          await send(buf.subarray(0, bytesRead));','          mark(); await send(buf.subarray(0, bytesRead));');
}

// In-memory lab copy only. Exit via the product's existing cleanup on
// success, short reads, stale state and exceptions, before backpressure.
export function instrumentFirstBlock(patch){
  const file='server/media.mjs';
  patch(file,'  function finishRangeStart() {',`
  let finishFirst;
  function finishRangeStart() {
    finishFirst?.();
    finishFirst=undefined;`);
  const read='          const { bytesRead } = await handle.read(buf, 0, buf.length, pos);';
  patch(file,read,`          if(starting&&pos===range.start)finishFirst=downloads.rangeClock.first(signal);
`+read);
}
