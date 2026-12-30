// Interactive settings only. A preview never grants a worker permission.
// No provider credential, UID or session handle is part of a public result.
import {randomUUID} from 'node:crypto';
import {stopOwnedRun} from './backup-control-actions.mjs';
import {dailyClock} from './backup-clock.mjs';
import {prepareBackupControls} from './backup-controls.mjs';
import {pinExistingBaseline} from './backup-baseline.mjs';
import {boundIdentity} from './read-sources.mjs';
import {failure} from './service-error.mjs';

const stale=()=>failure(409,'BACKUP_PLAN_STALE','定时备份设置、登录或来源已变化，请重新预览。');
const invalid=()=>failure(400,'BACKUP_PLAN_INVALID','请检查备份时间、时区、范围和下载选项。');
const active=()=>failure(409,'BACKUP_PLAN_BUSY','请先完成当前读取或处理未完成的断点，再调整备份范围。');
function exact(obj,keys){
  if(!obj||typeof obj!=='object'||Array.isArray(obj)||Object.keys(obj).length!==keys.length||
     keys.some(key=>!Object.hasOwn(obj,key)))throw invalid();
}
function binding(db,libraryId){
  const account=db.prepare(`SELECT a.uid,a.profile_id,o.auth_epoch FROM source_account a
    CROSS JOIN download_options o JOIN library_identity l ON l.library_id=?`).get(libraryId);
  if(!account)return {};
  const plans=db.prepare('SELECT * FROM backup_plans WHERE library_id=? AND uid=? LIMIT 2').all(libraryId,account.uid);
  if(plans.length>1)throw stale();
  return {account,plan:plans[0]};
}
function choices(db,uid){
  if(!uid)return [];
  return db.prepare(`SELECT source_id id,name FROM read_sources WHERE uid=? AND added=1 AND missing=0
    AND source_id LIKE 'folder:%' ORDER BY rowid`).all(uid).filter(row=>/^folder:\d+$/.test(row.id));
}
function allowed(db,id){
  return db.prepare('SELECT source_id FROM backup_sources WHERE plan_id=? AND allowed=1 ORDER BY rowid')
    .all(id).map(row=>row.source_id);
}
function describe(db,plan){
  if(!plan)return null;
  const latest=db.prepare(`SELECT id runId,state,generation FROM backup_runs WHERE plan_id=? ORDER BY rowid DESC LIMIT 1`).get(plan.id);
  return {planId:plan.id,revision:plan.revision,authorization:plan.authorization,enabled:!!plan.enabled,
    automatic:!!plan.automatic,recoveryRequired:!!plan.recovery_required,scope:plan.scope,
    sourceIds:plan.scope==='selected'?allowed(db,plan.id):[],time:plan.local_time,timeZone:plan.timezone,
    next:plan.next_at===null?null:{at:plan.next_at,local:plan.next_local},latest:latest??null};
}
function resolve(db,uid,input){
  const {scope,sourceIds,automatic}=input;
  if(!['total','all','folders','selected'].includes(scope)||typeof automatic!=='boolean'||
     !Array.isArray(sourceIds)||new Set(sourceIds).size!==sourceIds.length||
     (scope==='selected')!==(sourceIds.length>0))throw invalid();
  if(scope==='total')return ['total'];
  const ids=choices(db,uid).map(row=>row.id);
  if(scope==='selected'){
    const available=new Set(ids);
    if(sourceIds.some(id=>!available.has(id)))throw invalid();
    return [...sourceIds];
  }
  if(scope==='all')return ['total',...ids];
  return ids;
}
function baselineSummary(db,uid,ids){
  const last=db.prepare(`SELECT s.id FROM read_steps s JOIN read_batches b ON b.id=s.batch_id
    WHERE b.uid=? AND s.source_id=? AND s.status='complete' AND s.outcome IN ('end','matched')
    ORDER BY s.rowid DESC LIMIT 1`);
  return ids.map(id=>[id,last.get(uid,id)?.id??null]);
}

// A dynamic range is permission to follow newly added folders, not to
// rediscover folders or re-enable previously retired source generations.
// A running round still reads exclusively from its immutable snapshot.
export function includeAddedFolders(db,uid){
  db.prepare(`INSERT INTO backup_sources(plan_id,source_id,generation,allowed)
    SELECT p.id,f.source_id,1,1 FROM backup_plans p JOIN read_sources f ON f.uid=p.uid
      JOIN source_account a ON a.uid=p.uid AND length(a.profile_id)>0
      JOIN library_identity l ON l.library_id=p.library_id
      JOIN backup_control_import c ON c.library_id=p.library_id AND c.uid=p.uid AND c.complete=1
    WHERE p.uid=? AND p.enabled=1 AND p.recovery_required=0 AND p.scope IN ('all','folders')
      AND f.added=1 AND f.missing=0 AND f.source_id GLOB 'folder:[0-9]*'
      AND substr(f.source_id,8) NOT GLOB '*[^0-9]*'
      AND NOT EXISTS(SELECT 1 FROM backup_sources s WHERE s.plan_id=p.id AND s.source_id=f.source_id)
    ORDER BY f.rowid`).run(uid);
}

export function createBackupSettings({library,source,now,wallTime=Date.now}){
  const {libraryId}=library,previews=new Map();
  function query(db){
    const {account,plan}=binding(db,libraryId);
    return {plan:describe(db,plan),folders:choices(db,account?.uid),bound:!!account?.profile_id};
  }
  function inspect(db,input){
    const {account,plan}=binding(db,libraryId);
    const {uid,authEpoch}=boundIdentity(db,source);
    if(!account || uid!==account.uid || plan?.recovery_required ||
      (plan?.id??null)!==input.planId || (plan?.revision??0)!==input.revision ||
      (plan?.authorization??0)!==input.authorization)throw stale();
    const ids=resolve(db,uid,input);
    const bases=baselineSummary(db,uid,ids);
    const login=JSON.stringify([account,authEpoch]);
    // Pin only additions. Existing sources keep the evidence rights
    // they held at the start of this manual batch, including later steps.
    const expanding=plan?.enabled && !!plan.automatic===input.automatic;
    const current=new Set(expanding?allowed(db,plan.id):[]);
    const additions=ids.filter(id=>!current.has(id));
    const preceding=(!plan||expanding)&&additions.length?db.prepare(`SELECT b.id,(SELECT json_group_array(t.source_id)
        FROM read_steps t WHERE t.batch_id=b.id AND t.superseded=0
          AND t.mode IN ('quick','full') AND t.status IN ('waiting','running','finalizing')) pending
      FROM read_batches b WHERE b.uid=? AND b.status='running'
        AND NOT EXISTS(SELECT 1 FROM backup_read_owners o WHERE o.batch_id=b.id)
        AND EXISTS(SELECT 1 FROM read_steps s JOIN source_read_runs r ON r.job_id=s.id
          WHERE s.batch_id=b.id AND r.uid=b.uid AND s.mode IN ('quick','full'))`).get(uid):null;
    // A switch to check-only revokes future actions under the prior
    // authority. Let the user confirm the exact set of tracking rounds.
    const tracking=plan?.enabled && plan.automatic && !input.automatic?
      db.prepare(`SELECT id,generation FROM backup_runs WHERE plan_id=? AND authorization=?
        AND state='tracking' ORDER BY rowid`).all(plan.id,plan.authorization):[];
    const stamp=JSON.stringify([login,bases,preceding,additions,tracking]);
    return {uid,stamp,login,plan,ids,bases,preceding,additions,tracking};
  }
  function preview(db,payload,{grant}){
    exact(payload,['planId','revision','authorization','scope','sourceIds','automatic','timeZone','time']);
    const input=structuredClone(payload),previewedAt=wallTime();
    let next;
    try{next=dailyClock(input.timeZone,input.time).after(previewedAt);}
    catch(error){if(error instanceof RangeError)throw invalid();throw error;}
    const {uid,stamp,login,plan,ids,bases,preceding,additions,tracking}=inspect(db,input);
    const pending=new Set(preceding?JSON.parse(preceding.pending):[]);
    const precedingIds=additions.filter(id=>pending.has(id));
    const firstFolders=bases.filter(([id,base])=>id!=='total'&&!base&&!pending.has(id)).map(([id])=>id);
    const manualTotal=!pending.has('total')&&bases.some(([id,base])=>id==='total'&&!base);
    const confirmFirstFolders=input.automatic&&input.scope!=='total';
    const previewId=randomUUID();
    if(previews.size>=8)previews.delete(previews.keys().next().value);
    previews.set(previewId,{input,uid,stamp,login,next,previewedAt,confirmFirstFolders,manualTotal,endingTracking:tracking.length,
      expires:now()+120000,owner:grant.generation});
    return structuredClone({...input,previewId,next,ids,precedingIds,firstFolders,manualTotal,confirmFirstFolders,afterCurrentRead:!plan&&!!preceding,additionsAfterCurrentRead:!!plan&&!!preceding,endingTracking:tracking.length});
  }
  function check(db,command,grant,full){
    const {payload,entityVersion}=command;
    const proof=previews.get(payload?.previewId);
    if(!proof||proof.owner!==grant.generation||proof.expires<=now()||proof.input.revision!==entityVersion)throw stale();
    const at=wallTime();
    if(!Number.isSafeInteger(at)||at<=0||proof.next.at<=at)throw stale();
    // A clock correction can put an earlier daily slot back in the future.
    if(at<proof.previewedAt){
      const next=dailyClock(proof.input.timeZone,proof.input.time).after(at);
      if(next.at!==proof.next.at||next.local!==proof.next.local)throw stale();
    }
    exact(payload,['previewId','confirmed','confirmFirstFolders',...(proof.endingTracking?['confirmEndTracking']:[])]);
    if(payload.confirmed!==true||payload.confirmFirstFolders!==proof.confirmFirstFolders||
       (proof.endingTracking && payload.confirmEndTracking!==true))throw invalid();
    if(full){
      const value=inspect(db,proof.input);
      if(value.stamp!==proof.stamp)throw stale();
      if(proof.manualTotal)throw failure(409,'BACKUP_BASELINE_REQUIRED','请先手动完整读取总收藏，建立对照后再启用。');
      return {proof,...value};
    }
    return proof;
  }
  async function prepare(dbRead,command,grant,guard,signal){
    const {proof}=dbRead(db=>check(db,command,grant,true));
    await prepareBackupControls({library,scope:{libraryId,uid:proof.uid},signal,guard:db=>{
      guard(db);
      const {account,plan}=binding(db,libraryId);
      const identity=boundIdentity(db,source);
      if(check(db,command,grant,false)!==proof || account?.uid!==proof.uid ||
         (plan?.revision??0)!==proof.input.revision || identity.uid!==proof.uid ||
         JSON.stringify([account,identity.authEpoch])!==proof.login)throw stale();
      return true;
    }});
    return proof;
  }
  function save(db,command,{grant,prepared}){
    const {proof,uid,plan,ids,preceding,tracking}=check(db,command,grant,true);
    if(prepared!==proof)throw stale();
    const {input,next}=proof;
    const planId=plan?.id??randomUUID(),revision=input.revision+1;
    const reset=!plan?.enabled||!!plan.automatic!==input.automatic;
    const authorization=input.authorization+Number(reset);
    const before=new Set(plan?allowed(db,planId):[]);
    const desired=new Set(ids);
    const add=ids.filter(id=>reset||!before.has(id));
    // A temporarily missing folder is already filtered at claim time.
    // A clock edit must not retire its evidence or advance its generation.
    const dynamic=input.scope==='all'||input.scope==='folders';
    const drop=[...before].filter(id=>reset||(!desired.has(id)&&(!dynamic||id==='total')));
    if(reset && plan?.enabled && db.prepare(`SELECT 1 FROM backup_runs WHERE plan_id=?
          AND state IN ('claimed','waiting','paused','review')`).get(planId))throw active();
    if(add.length && ((!preceding && db.prepare("SELECT 1 FROM read_batches WHERE status='running'").get()) ||
       (reset && db.prepare(`SELECT 1 FROM source_read_runs r JOIN backup_sources s ON s.source_id=r.source_id
         WHERE r.active=1 AND s.plan_id=? AND s.allowed=1`).get(planId))))throw active();
    const after=reset?db.prepare('SELECT coalesce(max(generation),0) n FROM source_read_runs').get().n:plan.activated_after;
    for(const row of tracking)stopOwnedRun(db,planId,row.id);
    const values=[revision,authorization,Number(input.automatic),after,input.scope,input.timeZone,input.time,next.at,next.local];
    if(plan){
      db.prepare(`UPDATE backup_plans SET revision=?,authorization=?,enabled=1,automatic=?,activated_after=?,
        scope=?,timezone=?,local_time=?,next_at=?,next_local=? WHERE id=?`).run(...values,planId);
    }else{
      db.prepare('INSERT INTO backup_plans VALUES(?,?,?,?,?,1,?,0,?,?,?,?,?,?)').run(planId,libraryId,uid,...values);
    }
    if(reset)db.prepare('DELETE FROM backup_pending_refs WHERE plan_id=?').run(planId);
    else if(drop.length)db.prepare(`DELETE FROM backup_pending_refs WHERE plan_id=? AND observation IN (
      SELECT o.seq FROM backup_observations o JOIN backup_steps s USING(plan_id,step_id)
      WHERE o.plan_id=? AND s.source_id IN (SELECT value FROM json_each(?)))`).run(planId,planId,JSON.stringify(drop));
    const retire=db.prepare('UPDATE backup_sources SET allowed=0 WHERE plan_id=? AND source_id=? AND allowed=1');
    for(const id of drop)retire.run(planId,id);
    const allocate=db.prepare(`INSERT INTO backup_sources SELECT ?,?,coalesce(max(generation),0)+1,1,NULL
      FROM backup_sources WHERE plan_id=? AND source_id=? RETURNING generation`);
    for(const sourceId of add){
      const {generation}=allocate.get(planId,sourceId,planId,sourceId);
      pinExistingBaseline(db,{libraryId,uid,planId,authorization,sourceId,generation},preceding?.id);
    }
    return {action:'configure',state:'enabled',planId,revision,authorization,next,sourceCount:ids.length,afterCurrentRead:!plan&&!!preceding,additionsAfterCurrentRead:!!plan&&!!preceding,endedTracking:tracking.length};
  }
  return {query,preview,prepare,save,forget:()=>previews.clear(),consume:id=>previews.delete(id)};
}
