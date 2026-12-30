// The server opens its ordinary authenticated session immediately. All
// index work is optional and happens between the main writer's commits.
import {setImmediate as turn} from 'node:timers/promises';
import {createSessionService} from './session.mjs';
import {openCatalogueIndex} from './catalogue-index.mjs';
import {INDEX_SCHEMA} from './catalogue-ledger.mjs';
import {unavailableReason} from './catalogue-volume.mjs';

const minimum=10000;
// An existing binding is only a scheduling hint. The owner still checks
// the four mounts, file receipts, ledger, and every row before serving it.
const activation=db=>db.prepare(`SELECT binding IS NOT NULL AS existing
  FROM catalogue_index_state WHERE singleton=1 AND EXISTS(
    SELECT 1 FROM source_members WHERE source_id='total' LIMIT 1 OFFSET ?)`).get(minimum-1);

// One cumulative wait allowance per generation. An endless series of short
// reads can delay maintenance, but cannot indefinitely prevent publication.
export function foreground(signal){
  const initialBudget=1800,normalBudget=1200;
  let lease,until=0,spent=0,budget=normalBudget,release,extended=false;
  function attach(token){
    // Do not carry successful requests, active counts or the short
    // follow-up interval across a handoff. Keep the same time budget.
    const here=lease={active:0,served:false};
    token.addEventListener('abort',()=>{
      if(lease!==here)return;
      lease=undefined;
      until=0;
      release?.();
    },{once:true});
  }
  function wait(ms){
    return new Promise(resolve=>{
      const timer=setTimeout(done,Math.ceil(ms));
      function done(){
        clearTimeout(timer);
        signal.removeEventListener('abort',done);
        release=undefined;
        resolve();
      }
      release=done;
      signal.addEventListener('abort',done,{once:true});
    });
  }
  // A long fallback scan and the replacement writer share this loop.
  // Count actual busy time over the two existing turns. A pending but
  // inactive foreground request alone must not delay replacement.
  let replacementBudget=normalBudget,observeRead;
  async function pause(startup=false,replacing=false){
    const start=performance.now();
    if(startup)until=Math.max(until,start+100);
    if(signal.aborted||(!lease?.active&&until<=start))return;
    if(spent>=budget){
      const current=lease;
      const sample=replacing&&replacementBudget>=1&&current?.active&&performance.eventLoopUtilization();
      for(let i=0;i<2&&lease?.active&&!signal.aborted;i++)await turn();
      if(!sample||current!==lease||!current.active||signal.aborted||
          performance.eventLoopUtilization(sample).active<24)return;
      // The same ceiling applies through handoffs and catch-up batches.
      // A wake caused by cancellation or completion ends this pause.
      const admitted=performance.now();
      let reads=0;
      observeRead=ms=>{reads+=ms;};
      try{await wait(Math.min(80,replacementBudget));}
      finally{observeRead=undefined;}
      // Only successful synchronous reads under this lease earn time.
      // Even continuous progress spends at least a tenth of elapsed
      // time, bounding the total to 12 s plus the final late wake.
      const elapsed=performance.now()-admitted;
      const credit=current===lease?Math.min(reads,elapsed*.9):0;
      replacementBudget-=Math.max(1,elapsed-credit);
      return;
    }
    // A query arriving just after the first write should get the same
    // bounded window as one arriving immediately at launch.
    let deadline=start+Math.min(budget===initialBudget?budget:250,budget-spent),extensionLease;
    while(!signal.aborted){
      const now=performance.now();
      // Let one already running follow-up finish, for at most another
      // normal window. A lone slow call or a failed request earns no credit.
      if(extensionLease&&lease!==extensionLease)break;
      const active=lease?.active;
      if(active&&lease.served&&!extended&&budget===initialBudget&&now>=deadline-1){
        extensionLease=lease;
        deadline+=normalBudget;
        extended=true;
      }
      const remaining=(active?deadline:Math.min(until,deadline))-now;
      if(remaining<1)break;
      await wait(remaining);
      // Success may be immediately followed by an author query or a
      // renewal. Keep the ordinary 8 ms grace inside the same ceiling.
    }
    spent+=performance.now()-start;
  }
  return {
    pause,attach,
    get onRead(){return observeRead;},
    reset(initial=false){
      spent=0;
      extended=false;
      if(lease)lease.served=false;
      budget=initial?initialBudget:normalBudget;
    },
    get active(){return !!lease?.active;},
    get reader(){return lease?.active?lease:null;},
    async run(call,maintaining=false){
      const current=lease;
      if(!current)return call();
      current.active++;
      try{
        // Cached pages can complete with promises alone. Let a queued
        // writer reach its own bounded gate before a serial follow-up.
        // No grant, snapshot or result is carried past this yield.
        if(maintaining&&current.served&&current.active===1)await turn();
        const response=await call();
        if(current===lease){
          current.served=true;
          until=performance.now()+8;
        }
        return response;
      }finally{if(!--current.active&&current===lease)release?.();}
    }
  };
}

// A transfer and the replacement writer share the same event loop. A
// late timer can mean the transfer itself was busy committing file state.
// Only while rebuilding an unpublished replacement, charge idle time with
// a minimum per wake and a second, hard elapsed limit across the whole pump.
// Ordinary maintenance retains its original elapsed-time allowance.
export function downloadTurns(gate,signal,waiters,downloads){
  let remaining=250,wall=1500;
  const eligible=()=>!signal.aborted&&!gate.active&&!waiters.size&&downloads?.hasActiveWork?.();
  return async function pace(replacing=false){
    await gate.pause(false,replacing);
    if(remaining<1||wall<1||!eligible())return;
    const start=performance.now();
    const before=replacing&&performance.eventLoopUtilization();
    let cost=0,elapsed=0,wakes=0;
    do{
      const wait=Math.min(8,remaining-cost,wall-elapsed);
      if(wait<1)break;
      await new Promise(resolve=>setTimeout(resolve,wait));
      elapsed=Math.max(++wakes,performance.now()-start);
      cost=before?Math.max(wakes,performance.eventLoopUtilization(before).idle):elapsed;
      // Six short wakes at most before the next batch. Return as soon
      // as there was enough idle time, or the competing work has ended.
    }while(before&&cost<6&&eligible());
    remaining-=cost;
    wall-=elapsed;
  };
}

export function catalogueService(options,{root,volumes}={}){
  const {library}=options;
  if(!volumes||library.from!==INDEX_SCHEMA)return {service:createSessionService(options)};
  const lifetime=new AbortController(),{signal}=lifetime,gate=foreground(signal);
  let owner,visible,work,requested=false,state='waiting',reason,stopping,retryAfter=0,verifyReplacement=false;
  let checks=0,opens=0,passes=0,works=0,searches=0,authors=0,repeatedAuthors=0,changed=true;
  const status=()=>({state,reason,checks,opens,passes,works,searches,authors,repeatedAuthors});
  const waiters=new Set();
  const release=()=>{for(const finish of waiters)finish();};
  const index={
    // Do not make an opening search compete with verification or a rebuild.
    idleForOverview:()=>state==='ready'&&!work&&!gate.active&&!signal.aborted,
    get onCatalogueRead(){return gate.onRead;},
    library,publishedDeltas:0,onLease:gate.attach,onText(){searches++;},onAuthors(){authors++;},onRepeat(){repeatedAuthors++;},
    current(){
      // This is called only after the normal main read has checked its grant.
      const retry=state==='small'?changed:performance.now()>=retryAfter;
      if(!signal.aborted&&!work&&(!owner||owner.reason)&&retry)wake(true);
      return visible;
    }
  };
  function detach(){
    visible=undefined;
    release();
    const old=owner;
    owner=undefined;
    old?.close();
  }
  function unavailable(why){
    reason=why;
    state='unavailable';
    retryAfter=performance.now()+(why==='busy'?250:30000);
    requested=false;
    detach();
  }
  async function pump(){
    const pace=downloadTurns(gate,signal,waiters,options.downloads);
    while(requested&&!signal.aborted){
      await turn();
      signal.throwIfAborted();
      requested=false;
      if(owner?.reason)detach();
      if(!owner){
        checks++;
        const candidate=library.read(activation);
        if(!candidate){
          state='small';
          reason=undefined;
          changed=false;
          return;
        }
        state='opening';
        reason=undefined;
        // Cold writes share this thread with the first queries. A re-open
        // can start the read-only verifier in parallel on a worker.
        gate.reset(!candidate.existing);
        if(!candidate.existing)await gate.pause(true);
        signal.throwIfAborted();
        opens++;
        owner=await openCatalogueIndex({root,library,volumes,signal});
        signal.throwIfAborted();
        if(!owner.current())return unavailable(owner.reason??'open');
        verifyReplacement=owner.replacing();
        if(candidate.existing&&verifyReplacement){
          // Failed verification can turn a reopen into a full rebuild.
          gate.reset(true);
          await gate.pause(true);
          signal.throwIfAborted();
        }
      }else{
        if(!owner.pending()&&visible?.available())continue;
        gate.reset();
      }
      const view=owner.current();
      if(!view.available())visible=undefined;
      state='building';
      passes++;
      const drainPace=verifyReplacement?()=>pace(true):pace;
      const result=await owner.drain({pace:drainPace,signal,idle:()=>!gate.active&&!waiters.size,
        activeReader:verifyReplacement?()=>!waiters.size&&gate.reader:null});
      signal.throwIfAborted();
      works+=result.works??0;
      if(!result.published){
        if(result.reason||owner.reason||result.mode==='changed'||!owner.pending())
          return unavailable(result.reason??owner.reason??'changed');
        // A write on either connection may have arrived while draining
        // the immutable bank. Do not rely on a second notification.
        requested=true;
        release();
        continue;
      }
      if(!verifyReplacement&&result.mode!=='rebuild'&&view.available()){
        visible=view;
        if(result.mode==='delta')index.publishedDeltas++;
        release();
      }
      state='compacting';
      const bits=await owner.compact({minimum:128,signal,pace:visible?gate.pause:pace});
      signal.throwIfAborted();
      if(bits.reason||owner.reason)return unavailable(bits.reason??owner.reason);
      if(!view.available()){
        if(!owner.pending())return unavailable('changed');
        visible=undefined;
        requested=true;
        continue;
      }
      if(verifyReplacement){
        // Keep readers on the main library during the independent check.
        // A busy or changed predecessor can wait for the next open. Do not
        // recheck a full healthy index at every subsequent small write.
        state='verifying';
        release();
        try{await owner.finishReplacement();}
        catch(error){if(!unavailableReason(error))throw error;}
        signal.throwIfAborted();
        if(owner.reason)return unavailable(owner.reason);
        if(owner.pending()){requested=true;continue;}
        if(!view.available())return unavailable('changed');
        verifyReplacement=false;
      }
      visible=view;
      state='ready';
      release();
      // Sparse writes already participate in exact searches. Bound the
      // extra idle work, and yield as soon as a foreground request arrives.
      if(bits.pending){
        await turn();
        signal.throwIfAborted();
        const idle=()=>!gate.active&&!(requested&&owner.pending());
        if(!idle())continue;
        const pass=await owner.compact({limit:8,patchLimit:64,rotate:true,idle,signal});
        if(pass.reason||owner.reason)return unavailable(pass.reason??owner.reason);
        if(!signal.aborted&&owner.pending())requested=true;
      }
    }
  }
  function wake(force=false){
    if(signal.aborted||(!force&&!owner&&!work))return;
    requested=true;
    if(work)return;
    work=pump().catch(error=>{
      if(!signal.aborted)unavailable(unavailableReason(error)??'failed');
    }).finally(()=>{
      work=undefined;
      release();
      if(requested&&!signal.aborted)wake(true);
    });
  }
  async function settled(){
    while(work)await work;
    return status();
  }
  const unsubscribe=library.watchProjection(()=>{changed=true;wake();});
  let service;
  try{service=createSessionService({...options,catalogueIndex:index});}
  catch(error){unsubscribe();throw error;}
  const query=service.interactiveQuery.bind(service),close=service.close.bind(service);
  service.interactiveQuery=async(who,grant,request,cancel)=>{
    const {kind,payload}=request;
    const call=()=>query(who,grant,request,cancel);
    if(kind!=='list-works'&&kind!=='catalogue-choices')return call();
    try{
      // Only admit a bounded number of unpinned, first-page queries for
      // an already published copy during a delta. Never wait for cold build.
      const word=payload?.filter?.query;
      const searched=kind==='list-works'?typeof word==='string'&&word.trim():payload?.kind==='authors';
      // A page can commit before the pump gets its next turn. The old
      // snapshot is already stale even though the task still says ready.
      const updating=work&&!verifyReplacement&&
        (state==='ready'||state==='building'||state==='compacting');
      if(searched&&payload.source==='total'&&payload.revision==null&&(payload.page??1)===1&&
          updating&&waiters.size<8&&owner?.hasBase()){
        const hint=service.admission(who,grant,request,false,true);
        if(!hint.prepared){
          const abort=AbortSignal.any(cancel?[signal,hint.lease,cancel]:[signal,hint.lease]);
          if(!abort.aborted)await new Promise(resolve=>{
            const timer=setTimeout(done,300);
            function done(){
              clearTimeout(timer);waiters.delete(done);
              abort.removeEventListener('abort',done);
              resolve();
            }
            waiters.add(done);
            abort.addEventListener('abort',done,{once:true});
          });
          cancel?.throwIfAborted();
        }
      }
      return await gate.run(call,!!work&&state!=='ready');
    }finally{
      // A maintenance hint must never change a completed business response.
      if(owner&&!work){
        try{if(owner.reason||owner.pending())wake();}
        catch{wake();}
      }
    }
  };
  service.close=()=>{
    if(stopping)return stopping;
    unsubscribe();
    visible=undefined;
    lifetime.abort();
    release();
    stopping=Promise.all([close(),settled().finally(detach)]).finally(()=>{state='stopped';});
    return stopping;
  };
  wake(true);
  return {service,status,settled,refresh(){wake(true);return settled();}};
}
