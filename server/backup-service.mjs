// The NAS owns one source browser and a single exclusive download worker.
// A wake is only a hint: reload the persisted plan and fence every action.
import {createScheduleProgress} from './backup-status.mjs';
import {randomUUID} from 'node:crypto';
import {createBackupTimer} from './backup-timer.mjs';
import {createBackupExecution} from './backup-execution.mjs';

const later=(fn,ms)=>{
  const timer=setTimeout(fn,ms);
  timer.unref();
  return ()=>clearTimeout(timer);
};

// Additional empty pages count towards the original 64-step due-plan
// check. Leave room for the current step, charged after it completes.
export function trackingBudget(){
  let steps=0;
  return {
    reserveWindow(){
      if(steps>=63)return false;
      steps++;
      return true;
    },
    due(){
      if(++steps<64)return false;
      steps=0;
      return true;
    }
  };
}

export function createBackupService({library,downloads,source,ownsWorker,now=Date.now,schedule=later,readDelay}){
  const bootId=randomUUID(),shutdown=new AbortController();
  const owns=()=>!shutdown.signal.aborted && ownsWorker()===true;
  const timer=createBackupTimer({library,bootId,now,authorized:owns,exclusive:owns});
  const parked=new Map(),loginWait=new Map();
  const progress=createScheduleProgress(library);
  // Reuse only the handle, never the transaction or the ownership check.
  const pollReader=Symbol();
  let focus;
  let active,scheduled,immediate=false,flight,again=false,started=false,alarm=0;
  let status={state:'idle'};
  function detach(){
    active?.worker.close();
    active=null;
  }
  function plans(db){
    const rows=db.prepare(`SELECT p.id planId,p.library_id libraryId,p.uid,p.revision,p.authorization,
        p.next_at due,a.profile_id profile,o.auth_epoch epoch,o.revision queue,o.paused,c.revision catalogue
      FROM backup_plans p JOIN source_account a ON a.uid=p.uid
      JOIN library_identity l ON l.library_id=p.library_id
      JOIN backup_control_import i ON i.uid=p.uid AND i.library_id=p.library_id AND i.complete=1
      CROSS JOIN download_options o CROSS JOIN catalogue_version c
      WHERE p.enabled=1 AND p.recovery_required=0 ORDER BY p.next_at,p.id`).all();
    if(!rows.length)return [];
    const runs=db.prepare(`SELECT id,state,boot,generation,authorization,release_limit FROM backup_runs WHERE plan_id=?
      AND state IN ('claimed','waiting','paused','review','tracking') ORDER BY rowid`);
    return rows.map(row=>{
      const history=runs.all(row.planId);
      const manual=row.profile && row.due!==null && row.due<=now() &&
        history.every(r=>r.state==='tracking') && timer.waitsForReader(db,row);
      return {...row,runs:history,manual};
    });
  }
  function choose(rows){
    const time=now();
    let delay=60000,state='early',tracking;
    for(const plan of rows){
      const blocked=loginWait.get(plan.planId);
      if(!plan.profile || (blocked?.profile===plan.profile && blocked.epoch===plan.epoch)){
        state=plan.profile?blocked.reason:'login';continue;
      }
      loginWait.delete(plan.planId);
      const current=plan.runs.find(row=>row.state!=='tracking');
      if(current?.release_limit!=null && plan.paused){
        state='paused';delay=Math.min(delay,5000);
      }else if(current && (current.authorization!==plan.authorization || ['paused','review'].includes(current.state))){
        state='review';
      }else if(current || (plan.due!==null && plan.due<=time)){
        const result=plan.manual?{state:'manual'}:timer.claim(plan);
        if(result.state==='active' && current?.boot===bootId && current.state==='claimed')return {plan,ticket:current};
        if(['claimed','resumed'].includes(result.state))return {plan,ticket:result};
        state=result.state;
        delay=Math.min(delay,['manual','checkpoint','busy'].includes(state)?5000:60000);
      }else if(plan.due!==null)delay=Math.min(delay,Math.max(1,plan.due-time));
      for(const row of plan.runs){
        if(row.state!=='tracking'||row.authorization!==plan.authorization)continue;
        const marker=parked.get(row.id);
        delay=Math.min(delay,5000);
        if(marker && marker.queue===plan.queue && marker.catalogue===plan.catalogue && marker.profile===plan.profile &&
          marker.until>time)continue;
        tracking??={plan,row};
      }
    }
    if(tracking){
      const {plan,row}=tracking;
      const ticket=timer.resumeTracking({...plan,runId:row.id});
      if(ticket.state==='tracking')return {plan,ticket};
      state=ticket.state;
    }
    return {state,delay};
  }

  async function work(){
    focus=active?.id;
    if(!owns()){detach();return {state:'closed'};}
    if(!active){
      const rows=library.read(plans,pollReader);
      if(!rows.length){parked.clear();loginWait.clear();return {state:'idle'};}
      const live=new Set(rows.flatMap(plan=>plan.runs.map(run=>run.id)));
      for(const id of parked.keys())if(!live.has(id))parked.delete(id);
      const selected=choose(rows);
      if(!selected.ticket)return selected;
      const {ticket,plan}=selected;
      const budget=trackingBudget();
      const worker=createBackupExecution({library,source,downloads,timer,ticket,authorized:owns,
        signal:shutdown.signal,readDelay,reserveWindow:budget.reserveWindow});
      active={planId:plan.planId,id:ticket.id,worker,budget,profile:plan.profile,epoch:plan.epoch};
      focus=ticket.id;
      progress.update('verifying',focus);
    }
    const current=active;
    const result=await current.worker.advance();
    if(current!==active || !owns())return {state:'closed'};
    const {state}=result;
    if(state!=='idle')current.idleSince=undefined;
    if(state==='idle'){
      // An ordinary transfer can briefly leave no file ready to verify.
      // Give its next revision a chance before releasing the reader.
      const instant=now();
      current.idleSince??=instant;
      if(instant>=current.idleSince && instant-current.idleSince<1500)return {state,delay:250};
      const row=library.read(db=>db.prepare(`SELECT o.revision queue,c.revision catalogue,a.profile_id profile
        FROM download_options o CROSS JOIN catalogue_version c CROSS JOIN source_account a`).get());
      if(row)parked.set(current.id,{...row,until:now()+60000});
      detach();
      return {state,delay:100};
    }
    if(['complete','waiting','stopped'].includes(state)){
      parked.delete(current.id);
      detach();
      return {state,delay:100};
    }
    if(['login','verification','unauthorized','review','failed','partial','paused','manual','checkpoint'].includes(state)){
      if(['login','verification','unauthorized'].includes(state))waitForLogin(state);
      detach();
      return {state,delay:['manual','checkpoint','paused'].includes(state)?5000:60000};
    }
    // Let due reads preempt a long series of local result checks.
    if((state==='tracking'||state==='scanning') && current.budget.due()){
      if(library.read(db=>db.prepare(`SELECT 1 FROM backup_plans WHERE enabled=1 AND recovery_required=0
        AND next_at<=? LIMIT 1`).get(now())))detach();
    }
    return {state,delay:state==='reading'?350:0};
  }
  function waitForLogin(reason='login'){
    if(active)loginWait.set(active.planId,{profile:active.profile,epoch:active.epoch,reason});
  }
  function queue(ms){
    if(!started||shutdown.signal.aborted)return;
    // Pending callbacks do not capture a plan. Every hint still fences
    // the previous reader synchronously before sharing this immediate wake.
    if(scheduled && immediate && ms===0)return;
    immediate=ms===0;
    const id=++alarm;
    scheduled?.();
    scheduled=schedule(()=>{
      if(!started || id!==alarm)return;
      scheduled=null;
      // Only a regular poll can arm the *existing* read. Fast sources
      // keep the first interval. The timer remains the recovery path.
      if(ms>0 && status.state==='reading' && active){
        const current=active;
        current.worker.onReadComplete(()=>{
          if(current!==active)return;
          if(flight)again=true;
          else if(scheduled && status.state==='reading')queue(0);
        });
      }
      void pump();
    },ms);
  }
  function pump(){
    if(flight)return flight;
    if(shutdown.signal.aborted)return Promise.resolve({state:'closed'});
    flight=work().catch(error=>{
      const busy=error?.code==='ERR_SQLITE_ERROR' && (error.errcode&255)===5;
      const login=['ACCOUNT_MISMATCH','LOGIN_REQUIRED','SOURCE_LOGIN_REQUIRED','SOURCE_VERIFICATION_REQUIRED'].includes(error?.code);
      if(login)waitForLogin();
      detach();
      return {state:busy?'busy':login?'login':error?.code==='SOURCE_RATE_LIMITED'?'limited':'review',delay:busy?1000:60000};
    }).then(result=>{
      status={state:result.state,delay:result.delay};
      if(shutdown.signal.aborted||result.delay===undefined)progress.clear();
      else progress.update(result.state,focus,focus===undefined?pollReader:undefined);
      return status;
    }).finally(()=>{
      library.releaseReader?.(pollReader);
      flight=null;
      if(again){again=false;queue(0);}
      else if(status.state!=='closed')queueNext();
    });
    return flight;
  }
  function queueNext(){
    if(status.delay!==undefined)queue(status.delay);
  }
  return {
    start(){
      if(started||shutdown.signal.aborted)return;
      started=true;
      return pump();
    },
    wake(change){
      if(!started||shutdown.signal.aborted)return;
      if(change?.action==='identity'){
        // A new durable login profile or explicit logout fences the old
        // reader. Recheck the stored binding, never trust an event as proof.
        if(!active&&!scheduled&&!flight)return;
        detach();
        progress.clear();
      }
      if(change?.planId)progress.clear();
      if(change && active && change.planId===active.planId &&
        (change.action==='disable'||change.endedTracking>0||change.runId===active.id))detach();
      if(flight){again=true;return;}
      queue(0);
    },
    status:()=>({...status}),
    progress:progress.current,
    async close(){
      started=false;
      scheduled?.();scheduled=null;
      shutdown.abort();
      progress.clear();
      detach();
      await flight;
      parked.clear();
      loginWait.clear();
    }
  };
}
