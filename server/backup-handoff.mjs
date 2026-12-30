// NAS-only journal. One transaction stages at most 64 ordinary works.
// A desktop selection, a queue count or a projection cannot grant access.
import {contentHash} from '../shared/content-hash.mjs';
import {check,enrolledRead,handoffContext,scopeBlock,freezeBackupScope} from './backup-scope.mjs';
import {freezeBackupBlock,readBackupManifest} from './backup-admission.mjs';
import {resultJournal,trackingStatus} from './backup-results.mjs';
import {isUuid} from './library.mjs';

function previousOwner(db,current){
  const owner=db.prepare(`SELECT i.instance_id,i.media_digest,i.run_id,i.block_ordinal,
      b.receipt,b.operation_id,b.digest,r.plan_id,r.authorization,j.state,c.instance repair_instance,c.body repair
    FROM backup_items i JOIN backup_runs r ON r.id=i.run_id
    LEFT JOIN backup_blocks b ON b.run_id=i.run_id AND b.ordinal=i.block_ordinal
    LEFT JOIN backup_repairs c ON c.run_id=i.run_id AND c.identity=i.identity
    LEFT JOIN download_jobs j ON j.id=? AND j.work_id=j.id
    WHERE i.identity=? AND i.owns_transfer=1`);
  const checked=new Map();
  return target=>{
    const row=owner.get(target.id,target.identity);
    if(!row)return;
    if(!row.receipt || row.plan_id!==current.planId || row.authorization!==current.authorization ||
       !target.instanceId || target.instanceId!==(row.repair_instance??row.instance_id) || !target.media || target.media!==row.media_digest ||
       !['queued','running','paused','pausing','awaiting-registration'].includes(row.state))return {action:'review'};
    if(!checked.has(row.operation_id)){
      const {receipt,outcomes}=JSON.parse(row.receipt);
      check(receipt.state==='staged' && receipt.runId===row.run_id && receipt.ordinal===row.block_ordinal &&
        receipt.operationId===row.operation_id && receipt.digest===row.digest &&
        contentHash(outcomes)===receipt.outcomesDigest);
      checked.set(row.operation_id,{digest:receipt.outcomesDigest,items:new Map(outcomes.map(item=>[item.id,item]))});
    }
    const {items,digest}=checked.get(row.operation_id);
    const prior=items.get(target.id);
    check(prior && prior.instanceId===row.instance_id);
    if(row.repair){
      const repair=JSON.parse(row.repair),{digest:seal,...proof}=repair.proof;
      const operation=contentHash(['backup-repair',row.operation_id,digest,target.id]);
      check(['queued','verify'].includes(prior.action) && repair.instanceId===target.instanceId &&
        repair.operationId===operation && proof.operationId===operation && proof.action==='repair' &&
        proof.id===target.id && proof.instanceId===prior.instanceId && contentHash(proof)===seal &&
        repair.digest===contentHash([seal,repair.instanceId]) &&
        Array.isArray(proof.keys) && proof.keys.length && new Set(proof.keys).size===proof.keys.length);
      return {action:'allow',repairKeys:proof.keys};
    }
    check(prior.action==='queued' && prior.instanceId===target.instanceId);
    // Same immutable task and same authorization. This grants only a link
    // because the job is active and pinned in the current frozen manifest.
    return {action:'allow'};
  };
}


function prepared(db,claim,ordinal,current,create){
  check(current.ceiling!==null && Number.isSafeInteger(ordinal) && ordinal>=0);
  const entry=db.prepare('SELECT * FROM backup_blocks WHERE run_id=? AND ordinal=?').get(claim.id,ordinal);
  const original=scopeBlock(db,claim.id,ordinal);
  if(!entry){
    check(create);
    if(ordinal)check(db.prepare('SELECT 1 FROM backup_blocks WHERE run_id=? AND ordinal=?').get(claim.id,ordinal-1));
    const block=freezeBackupBlock(db,{...current,ordinal},original);
    db.prepare('INSERT INTO backup_blocks VALUES(?,?,?,?,?,NULL)').run(claim.id,ordinal,block.operationId,
      block.digest,JSON.stringify(block));
    return {block,original};
  }
  const block=readBackupManifest(entry.manifest);
  check(block && block.runId===claim.id && block.ordinal===ordinal &&
    block.libraryId===current.libraryId && block.uid===current.uid && block.planId===current.planId &&
    block.authorization===current.authorization && entry.operation_id===block.operationId && block.digest===entry.digest &&
    block.items.length===original.length && block.items.every((v,i)=>v.id===original[i].id &&
      v.identity===original[i].identity && contentHash(v.sources)===contentHash(original[i].sources)));
  return {block,original};
}

function authority(db,block,actor){
  const current=handoffContext(db,actor.ticket);
  const sourcesFor=new Map();
  const start=block.ordinal*64;
  for(const row of db.prepare(`SELECT o.identity,s.source_id,s.generation,o.seq,o.operation_id,o.removal_version,
      o.kind,d.new_work,
      CASE WHEN d.new_work IS NOT 1 AND o.kind<>'first' THEN EXISTS(
        SELECT 1 FROM backup_observations t INDEXED BY backup_observations_work CROSS JOIN backup_steps z USING(plan_id,step_id)
        CROSS JOIN source_read_runs sample ON sample.job_id=z.step_id
        CROSS JOIN read_differences origin ON origin.run_id=z.step_id AND origin.work_id=w.work_id
        WHERE t.identity=o.identity AND t.plan_id=o.plan_id AND z.origin='sample' AND t.kind='sample'
          AND z.source_id=s.source_id AND z.generation=s.generation AND z.authorization=s.authorization
          AND origin.new_work=1 AND sample.uid=p.uid AND sample.source_id=s.source_id
          AND sample.generation>enrollment.activated_after AND sample.generation<reader.generation
      ) END firstSeenInTrial
    FROM backup_runs b JOIN backup_plans p ON p.id=b.plan_id
      CROSS JOIN backup_scope_refs f ON f.run_id=b.id AND f.position>=? AND f.position<?
      CROSS JOIN backup_observations o ON o.seq=f.observation AND o.plan_id=b.plan_id
      CROSS JOIN backup_steps s ON s.plan_id=o.plan_id AND s.step_id=o.step_id AND s.authorization=b.authorization
      CROSS JOIN backup_run_sources x ON x.run_id=b.id AND x.ordinal=f.ordinal AND x.source_id=s.source_id AND x.generation=s.generation
      CROSS JOIN backup_sources a ON a.plan_id=x.plan_id AND a.source_id=x.source_id AND a.generation=x.generation
      CROSS JOIN backup_releases l ON l.plan_id=o.plan_id AND l.step_id=o.step_id AND l.seq<=b.release_limit
      CROSS JOIN backup_work_ids w ON w.identity=o.identity AND w.live=1
      ${enrolledRead}
      LEFT JOIN read_differences d ON d.run_id=s.step_id AND d.work_id=w.work_id
    WHERE b.id=? AND a.allowed=1 AND o.kind IN ('front','fill','first') AND s.origin<>'sample'
      AND ((s.source_id='total' AND p.scope IN ('total','all','selected')) OR
        (s.source_id LIKE 'folder:%' AND p.scope<>'total'))
      AND NOT EXISTS(SELECT 1 FROM backup_item_sources WHERE observation=o.seq)
    ORDER BY f.position,f.ordinal,f.observation`).iterate(start,start+64,block.runId)){
    if(!sourcesFor.has(row.identity))sourcesFor.set(row.identity,[]);
    sourcesFor.get(row.identity).push(row);
  }
  const decision=db.prepare(`SELECT action FROM backup_decisions WHERE uid=? AND identity=?
    AND scope='ordinary' ORDER BY seq DESC LIMIT 1`);
  const retired=new Set(db.prepare(`SELECT work_id FROM backup_work_ids WHERE live=0
    AND work_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(block.items.map(row=>row.id))).map(r=>r.work_id));
  // Resolve each selected ID against the live queue once. A work can
  // have many old batch references, but any one is enough to require review.
  const uncertain=new Set(db.prepare(`WITH todo AS MATERIALIZED (
      SELECT t.value FROM json_each(?) t WHERE NOT EXISTS(
        SELECT 1 FROM download_jobs j WHERE j.id=t.value)
    )
    SELECT DISTINCT i.work_id FROM download_batches b CROSS JOIN todo t
      CROSS JOIN download_batch_items i ON i.batch=b.id AND i.work_id=t.value
      WHERE b.scope IN ('unsaved','missing','repair') AND i.state NOT IN ('skipped','changed')`)
    .all(JSON.stringify(block.items.map(row=>row.id))).map(r=>r.work_id));
  const live=db.prepare('SELECT identity FROM backup_work_ids WHERE work_id=? AND live=1');
  const prior=previousOwner(db,current);
  const items=new Map();
  for(const target of block.items){
    const identity=live.get(target.id)?.identity;
    if(identity!==target.identity){
      items.set(target.id,{id:target.id,identity,decision:'review'});
      continue;
    }
    const eligible=sourcesFor.get(target.identity)??[];
    const manual=decision.get(current.uid,target.identity)?.action;
    const negative=manual==='cancel'||manual==='review';
    const owner=negative?null:prior(target);
    const explicit=owner?.action??manual;
    // Only a new identity or the actual first read of an authorized folder
    // grants new transfers. Other old works may be linked or inspected only.
    const grants=explicit || retired.has(target.id)||uncertain.has(target.id)?[]:eligible.filter(r=>
      r.removal_version===0 && (r.new_work===1 || r.firstSeenInTrial===1 || r.kind==='first'));
    const action=explicit??(retired.has(target.id)?'review':grants.length?'allow':'inspect');
    const sources=(grants.length?grants:eligible).map(r=>({sourceId:r.source_id,generation:r.generation,
      operationId:r.operation_id,removalVersion:r.removal_version}));
    items.set(target.id,{id:target.id,identity:target.identity,sources,repairKeys:owner?.repairKeys,decision:action==='cancel'?'cancelled':action});
  }
  return {...current,enabled:true,items,sourceEpoch:actor.authEpoch};
}

function stage(db,claim,ordinal,current,downloads,actor){
  const {block,original}=prepared(db,claim,ordinal,current,false);
  const get=db.prepare('SELECT receipt FROM backup_blocks WHERE run_id=? AND ordinal=?');
  function lookup(conn){
    check(conn===db);
    const saved=JSON.parse(get.get(claim.id,ordinal).receipt);
    if(!saved)return;
    check(contentHash(saved.outcomes)===saved.receipt.outcomesDigest);
    return saved.receipt;
  }
  function record(conn,receipt,outcomes){
    check(conn===db && outcomes.length===original.length);
    const add=db.prepare(`INSERT INTO backup_items(run_id,identity,block_ordinal,media_digest,state,reason,instance_id,owns_transfer)
      VALUES(?,?,?,?,?,?,?,?)`);
    const link=db.prepare('INSERT INTO backup_item_sources VALUES(?,?,?)');
    const retire=db.prepare(`DELETE FROM backup_pending_refs
      WHERE plan_id=? AND observation=? AND EXISTS(
        SELECT 1 FROM backup_observations o JOIN backup_work_ids w USING(identity)
        WHERE o.seq=backup_pending_refs.observation AND o.identity=? AND w.live=0)`);
    for(const [i,outcome] of outcomes.entries()){
      const target=block.items[i];
      check(target.id===outcome.id);
      add.run(claim.id,target.identity,ordinal,target.media,outcome.action,outcome.reason??null,
        outcome.instanceId??null,Number(outcome.action==='queued'));
      // A retired identity must never be linked to its replacement. The
      // frozen reference and its disposition remain durable. Retire only
      // the derived pending index entries for this exact former identity.
      for(const seq of original[i].refs){
        if(outcome.action==='review' && outcome.reason==='identity')
          check(retire.run(block.planId,seq,target.identity).changes===1);
        else link.run(claim.id,target.identity,seq);
      }
    }
    check(db.prepare('UPDATE backup_blocks SET receipt=? WHERE run_id=? AND ordinal=? AND receipt IS NULL')
      .run(JSON.stringify({receipt,outcomes}),claim.id,ordinal).changes===1);
  }
  if(ordinal)check(db.prepare('SELECT 1 FROM backup_blocks WHERE run_id=? AND ordinal=? AND receipt IS NOT NULL')
    .get(claim.id,ordinal-1));
  return downloads.stageBackup(db,block,{lookup,authority:conn=>authority(conn,block,{ticket:claim,...actor}),record});
}

export function createBackupHandoff({library,downloads,ticket,authorized,readOwner}){
  const claim={id:ticket.id,boot:ticket.boot,generation:ticket.generation};
  function write(fn){
    return library.write(db=>{
      const current=handoffContext(db,claim);
      const actor=authorized(db);
      check(actor?.uid===current.uid && isUuid(actor.authEpoch));
      const epoch=actor.authEpoch;
      const result=fn(db,current,{uid:current.uid,authEpoch:epoch});
      const latest=handoffContext(db,claim),after=authorized(db);
      check(latest.uid===current.uid && latest.libraryId===current.libraryId &&
        latest.authorization===current.authorization && latest.authEpoch===current.authEpoch &&
        after?.uid===current.uid && after.authEpoch===epoch);
      return result;
    });
  }
  function follow(db){
    const current=handoffContext(db,claim,true);
    const actor=authorized(db);
    check(actor?.uid===current.uid && isUuid(actor.authEpoch));
    return {...current,sourceEpoch:actor.authEpoch};
  }
  async function observe(ordinal,id,signal,repair){
    signal.throwIfAborted();
    const {block,ledger,proposal}=library.read(db=>{
      const context=follow(db);
      const {block}=prepared(db,claim,ordinal,context,false);
      check(block.authEpoch===context.authEpoch);
      const access=conn=>{
        const live=follow(conn);
        check(live.sourceEpoch===context.sourceEpoch && live.authEpoch===block.authEpoch);
        return live;
      };
      const journal=resultJournal(block,id,access);
      return {block,ledger:journal.ledger,proposal:repair?journal.proposal(db):undefined};
    },readOwner);
    return repair?downloads.stageBackupRepair(block,id,ledger,proposal,signal,readOwner):
      downloads.saveBackupResult(block,id,ledger,signal,readOwner);
  }
  async function register(ordinal,id,signal){
    signal.throwIfAborted();
    const {registration,digest,revision}=library.write(db=>{
      const context=follow(db);
      const {block}=prepared(db,claim,ordinal,context,false);
      const {registration}=resultJournal(block,id,conn=>{
        const active=follow(conn);
        check(active.authEpoch===block.authEpoch && active.sourceEpoch===context.sourceEpoch);
        return active;
      });
      const digest=registration(db);
      db.prepare('INSERT INTO archive_state(work_id,revision) VALUES(?,1) ON CONFLICT DO NOTHING').run(id);
      const {revision}=db.prepare('SELECT revision FROM archive_state WHERE work_id=?').get(id);
      return {registration,digest,revision};
    });
    const guard=()=>{
      signal.throwIfAborted();
      const db=downloads.store.db;
      if(db.isTransaction)registration(db,digest);
      else library.read(conn=>registration(conn,digest),readOwner);
    };
    await downloads.archive.reconcileArchive({workId:id,expectedRevision:revision,guard,signal});
    return observe(ordinal,id,signal,false);
  }
  return {
    register,
    observe:(ordinal,id,signal)=>observe(ordinal,id,signal,false),
    repair:(ordinal,id,signal)=>observe(ordinal,id,signal,true),
    status:()=>library.read(db=>{follow(db);return trackingStatus(db,claim.id);},readOwner),
    finishTracking:()=>library.write(db=>{
      follow(db);
      const result=trackingStatus(db,claim.id);
      if(result.pending || result.unsubmitted || result.owned)return false;
      return db.prepare("UPDATE backup_runs SET state='complete' WHERE id=? AND state='tracking'").run(claim.id).changes===1;
    }),
    freeze:()=>write(db=>freezeBackupScope(db,claim)),
    prepare:ordinal=>write((db,current)=>{
      const {block}=prepared(db,claim,ordinal,current,true);
      return {ordinal,operationId:block.operationId,count:block.items.length};
    }),
    stage:ordinal=>write((db,current,actor)=>stage(db,claim,ordinal,current,downloads,actor))
  };
}
