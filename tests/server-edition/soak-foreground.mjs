// Synthetic foreground-only replay. All six patterns do the same amount
// of work. Only order and overlap vary, never the file or query contents.
import assert from 'node:assert/strict';
import {addAbortListener} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

const keys=['together','separate','text','author','mediaFirst','textFirst'];
export function pattern(n){
  assert.ok(Number.isInteger(n)&&n>0);
  const idx=(n-1)%6;
  return keys[Math.floor((n-1)/6)%2?5-idx:idx];
}
export async function overlap(kind,{text,author,range},wait=delay){
  const query=()=>Promise.all([text(),author()]);
  switch(kind){
    case 'together':await Promise.all([query(),range()]);break;
    case 'separate':await range();await query();break;
    case 'text':await Promise.all([text(),range()]);await author();break;
    case 'author':await Promise.all([author(),range()]);await text();break;
    case 'mediaFirst':await Promise.all([range(),wait(15).then(query)]);break;
    case 'textFirst':await Promise.all([query(),wait(35).then(range)]);break;
    default:assert.fail('unexpected replay order');
  }
}

const ms=x=>Math.round(x*100)/100;
export function observeFront(policy,frame,now=()=>performance.now()){
  assert.ok(['base','small','drain','early','block','ready'].includes(policy));
  const firstOnly=policy==='block'||policy==='ready';
  const pending=new Set();
  let waiting;
  function first(signal){
    if(!firstOnly)return;
    signal.throwIfAborted();
    const token=Symbol();
    pending.add(token);
    function done(){
      if(!pending.delete(token))return;
      listener[Symbol.dispose]();
      if(waiting?.delete(token)&&!waiting.size)resume?.();
    }
    const listener=addAbortListener(signal,done);
    return done;
  }
  function file(response){
    if(firstOnly)return;
    pending.add(response);
    const done=()=>{
      response.off('finish',done);
      response.off('close',done);
      pending.delete(response);
      if(!pending.size)resume?.();
    };
    response.once('finish',done);
    response.once('close',done);
  }
  let resume;
  async function hook(kind,start,signal){
    const stop=now(),row=frame();
    const entry={kind,from:ms(start-row.t),to:ms(stop-row.t),active:pending.size};
    (row.slices??=[]).push(entry);
    // A single bounded handoff. No cursor or database transaction is
    // open here. The next step must still verify the lease and revision.
    const eligible=policy==='ready'?kind==='ready':
      policy==='drain'||policy==='block'?kind==='verify':policy==='early'&&['bitmap','verify'].includes(kind);
    if(!eligible||!pending.size||row.wait!==undefined)return;
    row.wait=0;
    // Only the reads already under way can postpone this verification.
    // A late arrival or a long response cannot extend the wait.
    if(firstOnly)waiting=new Set(pending);
    await new Promise(resolve=>{
      let cancel;
      const finish=()=>{
        clearTimeout(timer);
        cancel?.[Symbol.dispose]();
        resume=waiting=undefined;
        resolve();
      };
      const timer=setTimeout(finish,24);
      resume=finish;
      if(signal)cancel=addAbortListener(signal,finish);
    });
    row.wait=ms(now()-stop);
  }
  if(policy==='ready')hook.beforeFinal=signal=>hook('ready',now(),signal);
  return {file,first,get active(){return pending.size;},get waitingCount(){return waiting?.size??0;},
    lookup:{limit:policy==='small'?384:1024,hook}};
}

export function results(front,rows,live){
  return rows.map(({n,t,requests,slices=[],wait=0})=>{
    const select=k=>requests.filter(r=>r.kind===k);
    const detail=select('detail'),media=select('range');
    assert.equal(detail.length,6);
    assert.equal(media.length,6);
    assert.equal(select('text').length,1);
    assert.equal(select('authors').length,1);
    const [text]=select('text'),[author]=select('authors');
    assert.equal(live,!!slices.length);
    if(live)assert.equal(slices.at(-1).kind,'complete');
    assert.ok(Number.isFinite(t)&&Number.isFinite(wait));
    const a=Math.min(...detail.map(r=>r.accepted)),b=Math.max(...media.map(r=>r.flushed));
    const end=Math.max(...detail.map(r=>r.flushed));
    const sum=(lo,hi)=>ms(slices.reduce((v,x)=>v+Math.max(0,Math.min(hi,x.to)-Math.max(lo,x.from)),0));
    assert.ok(b>=a&&text.begin<=text.end&&author.begin<=author.end);
    return {n,pattern:pattern(n),policy:front,wait,
      detail:ms(end-a),media:ms(b-a),text:ms(text.end-text.begin),author:ms(author.end-author.begin),
      sync:sum(-Infinity,Infinity),inGroup:sum(a,b),duringMedia:sum(Math.min(...media.map(r=>r.accepted)),b),
      slices,requests:requests.filter(r=>['text','authors','detail','range','renew'].includes(r.kind))};
  });
}

export function installFront(patch,policy,rounds,live,mixed){
  assert.ok(['base','small','drain','early'].includes(policy));
  patch("    import {windowClock}", "    import {observeFront} from '../soak-foreground.mjs';\n    import {windowClock}");
  patch('const probe=windowClock();',"const probe=windowClock();const foreground=observeFront('"+policy+"',probe.frame);");
  patch('      return probe.receive(req,res,handle);',
    "      if(route==='/v1/media')foreground.file(res);\n      return probe.receive(req,res,handle);");
  patch(`watch=await watchVolume(volume,library,volumeApi,${live});`,`watch=await watchVolume(volume,library,volumeApi,${live},foreground.lookup);`);
  if(mixed)return;
  patch('        assert.ok(loads<'+rounds+'&&stats().completed===loads&&verified===loads*30&&!loadError);\n        probe.start(loads+1);load();\n        await watch.begin(loads);',
    '        assert.ok(loads<'+rounds+');await watch.begin(++loads);await watch.finish(loads);probe.start(loads);');
}
