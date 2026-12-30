// The cold grid fixture uses one encoder and ten distinct, single 480 jobs.
// The optional new row follows the same encoder across all 25 requests.
// Emit durations and synthetic page positions only. Keep stdout unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {timedPlan} from './lab-query-time.mjs';

function patch(input,changes){
  let source=input.replaceAll('\r\n','\n');
  for(const [a,b]of changes){
    assert.equal(source.split(a).length,2,'review cold timing marker '+a);
    source=source.replace(a,()=>b);
  }
  return source;
}

export function timedPreview(py){
  return patch(py,[
    ['import os','from time import perf_counter as stamp\nboot = stamp()\nimport os'],
    ['cv2.setNumThreads(1)',`cv2.setNumThreads(1)
print('GRID_READY', stamp()-boot, file=sys.stderr, flush=True)`],
    ['    image = cv2.imdecode','    start = stamp()\n    image = cv2.imdecode'],
    ['    height, width = image.shape','    decoded = stamp()\n    height, width = image.shape'],
    ['    ok, webp = cv2.imencode','    resized = stamp()\n    ok, webp = cv2.imencode'],
    ['    return webp.tobytes()',`    print('GRID_FRAME',decoded-start,resized-decoded,stamp()-resized,file=sys.stderr,flush=True)
    return webp.tobytes()`]
  ]);
}

export function traceEncoder(input,dir){
  const script=path.join(dir.path,'timed-preview.py');
  const py=fs.readFileSync(new URL('../../server/card-preview.py',import.meta.url),'utf8');
  fs.writeFileSync(script,timedPreview(py),{flag:'wx'});
  return patch(input,[
    ["fileURLToPath(new URL('./card-preview.py', import.meta.url))",JSON.stringify(script)],
    ["function encoder(python) {","function encoder(python,trace) {\n  trace.spawn();"],
    ["stdio:['pipe','pipe','ignore']","stdio:['pipe','pipe','pipe']"],
    ["  const stop = () => child.kill();","  trace.listen(child.stderr);\n  const stop = () => child.kill();"],
    ["? 'python' : 'python3') {","? 'python' : 'python3',trace) {"],
    ["worker ??= encoder(python);","worker ??= encoder(python,trace);"],
    ["worker = encoder(python);","worker = encoder(python,trace);"],
    ["    async convert(jobs) {","    async convert(jobs) {\n      trace.submit(jobs);"],
    ["  async function prepare(slot) {","  async function prepare(slot) {\n    trace.mark(slot.item,'start');"],
    ["      const bytes = Buffer.allocUnsafe(item.size);","      trace.mark(item,'guard');\n      const bytes = Buffer.allocUnsafe(item.size);"],
    ["    if (sha(data) !==","    trace.mark(item,'read');\n    if (sha(data) !=="],
    ["    const plan = decodePlan(data, item.mime, edge);","    const plan = decodePlan(data, item.mime, edge);\n    trace.mark(item,'prepared');"],
    ...(dir.rowTrace?[["          const results = await encoding;","          const results = await encoding;\n          trace.mark(live[0].slot.item,'converted');"]]:[]),
    ["        remember(slot.key, value);","        trace.mark(slot.item,'published');\n        remember(slot.key, value);"],
    ["      if (head) return null;","      if (head) return null;\n      trace.mark(item,'queue');"]
  ]);
}

// Record the first observed visible card. Its assigned and visible milestones
// are sampled by the original grid poll. Do not trigger a request or repaint.
export function traceRenderer(input){
  return patch(input,[
    ['    let pendingRow;',`    const assigned=new Map();
    let pendingRow;`],
    ['          if(visible.some(v=>v.img))result.first??=elapsed();',`          if(stages&&current&&label===null&&startId===700&&!result.lead){
            for(const v of visible)if(v.assigned&&!assigned.has(v.workId))assigned.set(v.workId,elapsed());
            const first=visible.find(v=>v.img);
            if(first){
              const lead=result.lead={slot:Number(first.workId)-700,assigned:assigned.get(first.workId),
                visible:elapsed(),ties:visible.filter(v=>v.img).length};
              first.img.decode().then(()=>{
                if(!matches(first)||!shown(first))return reject(Error('stale first image'));
                lead.decoded=elapsed();
                requestAnimationFrame(()=>{lead.frame=elapsed();});
              },reject);
            }
          }
          if(visible.some(v=>v.img))result.first??=elapsed();`]
  ]);
}

const round=v=>Math.round(v*100)/100;
const millis=v=>round(v*1000);
function ordered(values){
  assert.ok(values.every((x,i)=>Number.isFinite(x)&&x>=0&&(!i||x>=values[i-1])));
}
export function coldTrace(now=()=>performance.now(),row=false){
  const count=row?25:10;
  const slots=Array.from({length:row?30:10},()=>({})),arrivals=[],jobs=[],frames=[];
  let spawn,ready,imports,rest='';
  const intervals=[];
  let recording=false;
  const submitted=row?Promise.withResolvers():null;
  // Only synchronous work in the new row window. Count an outer call once,
  // even when it commits another timed operation on the same stack.
  function timed(kind,fn){
    if(!row||arrivals.length<21||recording)return fn();
    recording=true;
    const from=now();
    try{return fn();}
    finally{intervals.push([from,now(),kind]);recording=false;}
  }
  function background(lo,hi){
    const result={planRead:0,planWrite:0,downloadWrite:0};
    for(const [a,b,kind]of intervals)result[kind]+=Math.max(0,Math.min(b,hi)-Math.max(a,lo));
    return Object.fromEntries(Object.entries(result).map(([k,v])=>[k,round(v)]));
  }
  function mark(item,key){
    record(Number(item.resourceId.split(':')[0])-700,key);
  }
  function record(i,key){
    if(!row&&!slots[i])return;
    assert.ok(slots[i]);
    assert.equal(slots[i][key],undefined);
    slots[i][key]=now();
  }
  return {
    mark,
    firstRowSubmit:submitted?.promise,
    plan:lib=>timedPlan(lib,timed),
    files:lib=>({...lib,commitWrite:(...args)=>timed('downloadWrite',()=>lib.commitWrite(...args))}),
    spawn(){assert.equal(spawn,undefined);spawn=now();},
    listen(stream){
      stream.setEncoding('utf8');
      stream.on('data',s=>{
        const lines=(rest+s).split(/\r?\n/);
        rest=lines.pop();
        assert.ok(rest.length<500);
        for(const line of lines){
          const [tag,...values]=line.split(' ');
          if(tag==='GRID_READY'){ready=now();imports=millis(Number(values[0]));}
          if(tag==='GRID_FRAME'&&(row||frames.length<count)){
            assert.ok(frames.length<count);
            frames.push(values.map(x=>millis(Number(x))));
          }
        }
      });
    },
    get(i,res){
      if(!row&&!slots[i])return;
      record(i,'arrival');
      arrivals.push(i);
      res.once('finish',()=>{slots[i].finish=now();});
    },
    headers(i){record(i,'headers');},
    submit(batch){
      if(!row&&jobs.length>=count)return;
      assert.ok(jobs.length<count);
      assert.equal(batch.length,1);
      const {item,edge}=batch[0].slot;
      assert.equal(edge,480);
      mark(item,'submit');
      jobs.push(Number(item.resourceId.split(':')[0])-700);
      if(jobs.length===21)submitted?.resolve('submitted');
    },
    result({lead,desktop}){
      assert.equal(new Set(jobs).size,count);
      assert.equal(arrivals.length,count);
      assert.equal(frames.length,count);
      assert.ok(Number.isInteger(lead.slot)&&lead.slot>=0&&lead.slot<10&&lead.ties>=1&&lead.ties<=10);
      ordered([lead.assigned,lead.visible,lead.decoded,lead.frame]);
      ordered([spawn,ready]);ordered([imports]);
      for(const i of jobs){
        const r=slots[i];
        ordered([r.arrival,r.queue,r.start,r.guard,r.read,r.prepared,r.submit,r.published,r.finish]);
        const frame=frames[jobs.indexOf(i)];
        assert.equal(frame.length,3);
        frame.forEach(value=>ordered([value]));
      }
      const i=lead.slot,r=slots[i],idx=jobs.indexOf(i);
      const stamp=k=>{
        const values=desktop['cold'+i+k];
        assert.equal(values.length,1);
        return values[0];
      };
      const [request,get,headers,end,head,admit,checked]=['Request','Get','Headers','End','Head','Admit','Checked'].map(stamp);
      ordered([request,get,headers,end]);
      ordered([request,head,admit,checked]);
      const [decode,resize,encode]=frames[idx];
      return {slot:i,ties:lead.ties,arrival:arrivals.indexOf(i),encoded:idx,
        assigned:lead.assigned,visible:lead.visible,display:round(lead.visible-lead.assigned),
        decodeWait:round(lead.decoded-lead.visible),frame:round(lead.frame-lead.decoded),
        delivery:round(end-request),get:round(headers-get),head:round(checked-head),
        nas:round(r.finish-r.arrival),locate:round(r.queue-r.arrival),queue:round(r.start-r.queue),
        guard:round(r.guard-r.start),read:round(r.read-r.guard),prepare:round(r.prepared-r.read),
        queuedAfterRead:round(r.submit-r.prepared),convert:round(r.published-r.submit),
        startup:round(ready-spawn),imports,submittedAt:round(r.submit-spawn),
        readyAfterSubmit:round(ready-r.submit),decode,resize,encode};
    },
    rowResult(){
      assert.ok(row);
      // Page two contributes ten frames before the new row. Neither the
      // order of incoming GETs nor the card index identifies a Python frame.
      const range=(first,n)=>Array.from({length:n},(_,i)=>i+first);
      for(const ids of [jobs,arrivals]){
        assert.deepEqual(ids.slice(0,10).sort((a,b)=>a-b),range(0,10));
        assert.deepEqual(ids.slice(10,20).sort((a,b)=>a-b),range(20,10));
        assert.deepEqual(ids.slice(20).sort((a,b)=>a-b),range(10,5));
      }
      assert.equal(frames.length,count);
      const start=slots[arrivals[20]].arrival;
      const cards=jobs.slice(20).map((slot,index)=>{
        const r=slots[slot],frame=frames[20+index];
        ordered([start,r.arrival,r.queue,r.start,r.guard,r.read,r.prepared,r.submit,
          r.converted,r.published,r.headers,r.finish]);
        assert.equal(frame.length,3);
        frame.forEach(value=>ordered([value]));
        const [decode,resize,encode]=frame;
        return {slot,arrivalAt:round(r.arrival-start),submitAt:round(r.submit-start),
          headersAt:round(r.headers-start),locate:round(r.queue-r.arrival),queue:round(r.start-r.queue),
          guard:round(r.guard-r.start),read:round(r.read-r.guard),prepare:round(r.prepared-r.read),
          queuedAfterRead:round(r.submit-r.prepared),convert:round(r.converted-r.submit),
          verify:round(r.published-r.converted),respond:round(r.headers-r.published),
          finish:round(r.finish-r.headers),decode,resize,encode};
      });
      const end=Math.max(...jobs.slice(20).map(i=>slots[i].headers));
      const first=Math.min(...jobs.slice(20).map(i=>slots[i].queue));
      return {cards,allHeaders:round(end-start),firstQueued:round(first-start),
        beforeQueue:background(start,first),afterQueue:background(first,end)};
    }
  };
}
