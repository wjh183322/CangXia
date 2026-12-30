// One writable main connection for change acknowledgements, one disposable
// index. No main write transaction lasts across a yield or an index commit.
import assert from 'node:assert/strict';
import {setImmediate as turn} from 'node:timers/promises';
import {connect,inspectLayout,verifyIdentity,CURRENT_SCHEMA} from './library.mjs';
import {INDEX_SCHEMA,retireCatalogueLedger} from './catalogue-ledger.mjs';
import {initialize,projector} from './catalogue-documents.mjs';
import {liveBitmap} from './catalogue-bitmap.mjs';
import {prepareAuthors,rankedHead} from './catalogue-ranks.mjs';
import {openLater,verifyElsewhere} from './catalogue-integrity.mjs';
import {reserveCatalogueVolume,unavailableReason} from './catalogue-volume.mjs';

// Bitmap maintenance also passes optional trace arguments. Preserve the
// original three-argument callback and time only document writes.
function transaction(db,mode,fn){
  return timedTransaction(db,mode,fn);
}

function timedTransaction(db,mode,fn,timing){
  db.exec('BEGIN '+mode);
  try{
    const result=fn();
    assert.ok(!result?.then);
    const start=timing&&performance.now();
    db.exec('COMMIT');
    if(timing)timing.commitMs=performance.now()-start;
    return result;
  }finally{if(db.isTransaction)db.exec('ROLLBACK');}
}

function maintenance(db,{side,seal,committed},state,owns,valid,storage,available){
  const {project,reorder,finish}=projector(db,side);
  const bitmap=liveBitmap(side,{available,state,owns,valid,seal,committed,transaction,storage});
  const snapshot=side.prepare('SELECT * FROM snapshot');
  // Persist row IDs, not documents, between chunks. A partial copy has no
  // public snapshot marker. The main ledger remains intact through the last
  // commit, so an interrupted batch can resume without publishing half a list.
  const remember=side.prepare('INSERT OR IGNORE INTO todo VALUES (?)');
  // Main work tickets already form an ordered durable list. Only stage
  // the extra IDs implied by changed profile references, before modifying
  // any old dependencies. Bound both the references and each fan-out.
  const changed=db.prepare('SELECT id,order_only FROM main.catalogue_index_works WHERE bank=? ORDER BY id LIMIT ?');
  const later=db.prepare('SELECT id,order_only FROM main.catalogue_index_works WHERE bank=? AND id>? ORDER BY id LIMIT ?');
  const dirty=db.prepare('SELECT 1 FROM main.catalogue_index_works WHERE bank=? AND id=?');
  const refs=db.prepare('SELECT id FROM main.catalogue_index_profiles WHERE bank=? ORDER BY id LIMIT ?');
  const moreRefs=db.prepare('SELECT id FROM main.catalogue_index_profiles WHERE bank=? AND id>? ORDER BY id LIMIT ?');
  const fanout=side.prepare('SELECT work FROM names WHERE ref=? ORDER BY work LIMIT ?');
  const moreWorks=side.prepare('SELECT work FROM names WHERE ref=? AND work>? ORDER BY work LIMIT ?');
  const move=side.prepare('UPDATE building SET ref=?,member=?,expanded=?');
  const drop=side.prepare('DELETE FROM todo WHERE id=?');
  const building=side.prepare('SELECT * FROM building');
  for(const stmt of [refs,moreRefs,building])stmt.setReadBigInts(true);
  function expand({ref,member},limit,bank){
    const batch=ref===null?refs.all(bank,limit):moreRefs.all(bank,ref,limit);
    if(member!==null)batch.unshift({id:ref});
    let budget=limit;
    for(const {id} of batch){
      const hits=member===null?fanout.all(id,budget+1):moreWorks.all(id,member,budget+1);
      const partial=hits.length>budget;
      if(partial)hits.pop();
      for(const {work} of hits)if(!dirty.get(bank,work))remember.run(work);
      budget-=Math.max(hits.length,1);
      if(!budget){
        move.run(id,partial?hits.at(-1).work:null,0);
        return false;
      }
      member=null;
    }
    move.run(null,null,1);
    return true;
  }
  const next=side.prepare('SELECT id FROM todo ORDER BY id LIMIT ?');
  // An initial build must not queue every member in one synchronous read.
  // Seek over the existing source key, never over mutable display positions.
  const first=db.prepare("SELECT work_id id FROM source_members WHERE source_id='total' ORDER BY work_id LIMIT ?");
  const after=db.prepare("SELECT work_id id FROM source_members WHERE source_id='total' AND work_id>? ORDER BY work_id LIMIT ?");
  const advance=side.prepare('UPDATE building SET cursor=?,finished=?');
  function start(main,copy){
    const delta=copy?.library===main.library_id&&copy.stamp===main.ack;
    side.exec('DELETE FROM snapshot; DELETE FROM building; DELETE FROM todo; DELETE FROM affected');
    if(!delta){
      side.exec('DELETE FROM docs;DELETE FROM names;DELETE FROM credits;DELETE FROM choices;DELETE FROM changed;DELETE FROM vacant;DELETE FROM tiles;');
    }
    const mode=delta?'delta':'rebuild';
    side.prepare('INSERT INTO building VALUES (?,?,?,NULL,0,NULL,NULL,?)').run(main.library_id,main.stamp,mode,Number(!delta));
    return building.get();
  }
  // Only one immutable set of work/profile tickets is in flight. New writes
  // enter the other bank until this generation is durably acknowledged.
  // It is safe to see newer work content during the copy: those edits must
  // be replayed before the projection can ever become visible.
  const turnBank=db.prepare('UPDATE main.catalogue_index_state SET flight=stamp,bank=1-bank');
  function freeze(){
    return transaction(db,'IMMEDIATE',()=>{
      const row=state.get();
      assert.ok(row,'capture schema changed');
      if(!owns()||!valid())return false;
      if(row.flight!==null)return true;
      // A restored idle main file may share its stamp with a complete
      // or interrupted build made later. Only resume an existing flight.
      if(row.ack===null||row.stamp===row.ack)db.exec('UPDATE main.catalogue_index_state SET stamp=hex(randomblob(16))');
      turnBank.run();
      return true;
    });
  }
  function step(limit,expected,idle,timing){
    assert.ok(!db.isTransaction&&!side.isTransaction);
    if(!owns()||!valid())return {mode:'changed',published:false,works:0,authors:0};
    storage?.permit(side);
    if(!expected){
      if(available())return {mode:'current',works:0,authors:0,published:true};
      if(!freeze())return {mode:'changed',published:false,works:0,authors:0};
    }
    const result=timedTransaction(side,'IMMEDIATE',()=>transaction(db,'DEFERRED',()=>{
      const head=state.get(),copy=snapshot.get(),current=building.get();
      assert.ok(head,'capture schema changed');
      if(!owns()||!valid()||!head.flight||(expected&&head.flight!==expected))
        return {mode:'changed',works:0,authors:0};
      const main={library_id:head.library_id,stamp:head.flight,ack:head.ack,bank:1-head.bank};
      if(copy?.library===main.library_id&&copy.stamp===main.stamp)
        return {mode:'ack',main,works:0,authors:0};
      const progress=current?.stamp===main.stamp&&current.library===main.library_id
        ?current:start(main,copy);
      const {mode,cursor,finished,expanded}=progress;
      const rebuild=mode==='rebuild';
      if(!expanded&&!expand(progress,limit,main.bank)){
        seal();
        storage?.permit(side);
        return {mode,main,works:0,authors:0,more:true};
      }
      const firstPage=rebuild?first:changed,laterPage=rebuild?after:later;
      const params=rebuild?[]:[main.bank];
      // A replacement with two slow commits can share the bounded idle
      // batch. Keep its cursor and commit checks identical to an idle build.
      const extendBuild=rebuild&&limit===64&&(idle||timing?.slow>=2);
      const capacity=extendBuild?128:limit;
      const batch=finished?[]:cursor===null?firstPage.all(...params,capacity+1):laterPage.all(...params,cursor,capacity+1);
      let remaining=batch.length>capacity;
      if(remaining)batch.pop();
      // expand() deduplicates profile fan-out against all dirty works.
      // A profile ticket anywhere in this frozen bank therefore rules
      // out the shortcut, including when resuming at a sealed cursor.
      const allowOrder=!rebuild&&batch.some(r=>r.order_only===1)&&!refs.get(main.bank,1);
      // Only a full run of cheap order-only updates can borrow idle
      // capacity. Never cross a content ticket, profile fan-out or new ID.
      const extend=limit===64&&remaining&&allowOrder&&batch.every(row=>row.order_only===1)&&idle;
      const deadline=extend?performance.now()+6:0;
      let moved=!!extend;
      const buildDeadline=extendBuild?performance.now()+12:0;
      for(let i=0;i<batch.length;i++){
        if(extendBuild&&i>=limit&&i%8===0&&performance.now()>=buildDeadline){
          batch.length=i;
          remaining=true;
          break;
        }
        const {id,order_only}=batch[i];
        if(!allowOrder||order_only!==1||!reorder(id)){
          moved=false;
          project(id,rebuild);
        }
      }
      if(moved&&performance.now()<deadline){
        // Peek one beyond the ceiling. Any unprocessed row (including a
        // missing work) remains the first ticket on the next normal slice.
        const extra=later.all(main.bank,batch.at(-1).id,193);
        let done=0;
        for(const row of extra){
          if(done===192||!row.order_only||(done%16===0&&performance.now()>=deadline)||!reorder(row.id))break;
          batch.push(row);
          done++;
        }
        remaining=done<extra.length;
      }
      if(!finished)advance.run(batch.at(-1)?.id??null,Number(!remaining));
      let works=batch.length;
      if(!rebuild&&!remaining){
        const capacity=Math.max(0,limit-works),extra=next.all(capacity+1);
        remaining=extra.length>capacity;
        if(remaining)extra.pop();
        for(const {id} of extra){project(id,false);drop.run(id);}
        works+=extra.length;
      }
      const authors=remaining?0:finish(Math.min(limit*4,512));
      const more=remaining||!!side.prepare('SELECT 1 FROM affected LIMIT 1').get();
      if(!more){
        side.exec('DELETE FROM building');
        side.prepare('INSERT INTO snapshot VALUES (?,?)').run(main.library_id,main.stamp);
      }
      seal();
      storage?.permit(side);
      return {mode,main,works,authors,more};
    }),timing);
    const {main,more,...info}=result;
    if(!main)return {...info,published:false};
    if(info.mode==='delta'||info.mode==='rebuild')committed();
    if(more){
      return {...info,next:main.stamp,published:false};
    }
    storage?.permit(side);
    const retired=transaction(db,'IMMEDIATE',()=>{
      const check=state.get(),copy=snapshot.get();
      if(!check||!owns()||!valid()||check.library_id!==main.library_id||check.flight!==main.stamp||
         check.ack!==main.ack||check.bank===main.bank||
         copy?.library!==main.library_id||copy.stamp!==main.stamp)return false;
      db.prepare('DELETE FROM main.catalogue_index_profiles WHERE bank=?').run(main.bank);
      db.prepare('DELETE FROM main.catalogue_index_works WHERE bank=?').run(main.bank);
      db.exec('UPDATE main.catalogue_index_state SET ack=flight,flight=NULL');
      storage?.permit(side);
      return true;
    });
    return {...info,published:retired&&available()};
  }
  function* pieces(limit,initialLimit=limit,repay=false,probeReopen=false,idle,share){
    assert.ok(Number.isInteger(limit)&&limit>0&&limit<=512);
    assert.ok(Number.isInteger(initialLimit)&&initialLimit>0&&initialLimit<=limit);
    // Only redistribute two small initial slices, with at most three
    // larger transactions. Never carry the increment into later batches.
    const boosted=repay?Math.min(512,limit+Math.floor(2*(limit-initialLimit)/3)):limit;
    let works=0,authors=0,expected,part=0,short=false;
    const initial=state.get();
    // Catch up an interrupted generation and at most the edits already
    // pending on entry. A continuous writer must not trap one drain call.
    let resume=initial?.flight&&initial.flight!==initial.stamp;
    do{
      const range=part<2?initialLimit:part<5?boosted:limit;
      part++;
      const reader=share?.activeReader();
      if(share&&share.reader!==reader){
        share.reader=reader;
        share.slow=share.credit=0;
      }
      const info=step(range,expected,idle?.(),reader?share:null);
      if(reader){
        const full=info.mode==='rebuild'&&info.next&&info.works>=64;
        if(full&&share.slow>=2)share.credit+=3*(info.works-64);
        share.slow=full&&share.commitMs>=18?share.slow+1:0;
      }
      works+=info.works;
      authors+=info.authors;
      if(!info.next){
        const head=resume&&!info.published&&state.get();
        if(!head||head.ack!==initial.flight||head.stamp!==initial.stamp||head.flight!==null)
          return {...info,works,authors};
        resume=false;
      }
      expected=info.next;
      // Inspect the immutable bank after the first commit only. Do not
      // accelerate rebuilds, resumptions, profile fan-out or long bursts.
      if(probeReopen&&part===1&&info.mode==='delta'&&initial.flight===null&&expected===initial.stamp){
        const cap=Math.min(limit*5,320);
        short=!refs.get(initial.bank,1)&&
          !db.prepare('SELECT 1 FROM main.catalogue_index_works WHERE bank=? LIMIT 1 OFFSET ?').get(initial.bank,cap);
      }
      yield short&&part<5&&state.get()?.stamp===expected&&
        (()=>owns()&&valid()&&state.get()?.stamp===initial.stamp);
    }while(true);
  }
  async function drain({signal,limit=64,initialLimit,repay=false,pace,paceReopen,idle,activeReader}={}){
    const share=activeReader&&limit===64&&initialLimit===undefined&&!repay&&!paceReopen
      ?{activeReader,reader:null,slow:0,credit:0}:null;
    const run=pieces(limit,initialLimit,repay,!!paceReopen,idle,share);
    for(;;){
      signal?.throwIfAborted();
      const part=run.next();
      if(part.done)return part.value;
      await turn();
      if(part.value)await paceReopen(part.value);
      else if(pace)await pace();
      // Return up to three turns per extra 64 committed works. A reader
      // ending or changing hands cancels the rest before the next slice.
      while(share?.credit>=64&&share.reader===activeReader()&&!signal?.aborted){
        share.credit-=64;
        await turn();
      }
    }
  }
  return {drain,compact:bitmap.compact,find:bitmap.find};
}

// The owning session supplies all authorization checks. This object is
// never exposed to an HTTP caller and never owns an interactive lease.
export async function openCatalogueIndex({root,library,volumes,signal}){
  let db,storage,copy,reason,closed=false,view,writing=false;
  const stop=new AbortController();
  const lifetime=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
  function close(){
    if(closed)return;
    closed=true;
    stop.abort();
    try{copy?.side?.close();}finally{
      try{db?.close();}finally{storage?.close();}
    }
  }
  const result={
    library,current:()=>closed?undefined:view,
    get reason(){return reason??storage?.lost;},
    close
  };
  function off(cause){
    reason=cause;
    close();
    return result;
  }
  if(CURRENT_SCHEMA!==INDEX_SCHEMA || library?.from!==INDEX_SCHEMA)return off('schema');
  try{
    lifetime.throwIfAborted();
    const layout=inspectLayout(root,library.libraryId);
    if(!layout)return off('source');
    const id=library.libraryId;
    // A second mount may contain a byte-identical copy with the same UUID.
    if(library.read(handle=>handle.location())!==layout.file)return off('source');
    db=connect(layout,{writable:true});
    const state=db.prepare(`SELECT library_id,stamp,ack,holder,bank,flight,slot
      FROM library_identity CROSS JOIN main.catalogue_index_state AS i
      WHERE i.singleton=1 AND schema_id=(SELECT schema_version FROM pragma_schema_version)`);
    // Keep the (larger) storage receipts out of the per-slice state query.
    const ledger=db.prepare(`SELECT library_id,i.* FROM library_identity CROSS JOIN main.catalogue_index_state i
      WHERE i.singleton=1 AND schema_id=(SELECT schema_version FROM pragma_schema_version)`);
    let starting=transaction(db,'DEFERRED',()=>{
      if(verifyIdentity(db,id)!==INDEX_SCHEMA)return;
      return ledger.get();
    });
    if(!starting||starting.library_id!==id)return off('schema');
    storage=reserveCatalogueVolume(layout,volumes,{slot:starting.slot,recorded:starting.binding});
    await turn();
    lifetime.throwIfAborted();
    storage.permit();
    const missing=storage.missing();
    if(starting.binding&&!missing&&storage.binding()!==starting.binding)return off('replaced');
    let prebound=false;
    const proof=()=>missing?storage.missing():storage.evidence();
    const before=starting.binding&&!starting.retiring&&proof();
    copy=missing?{reason:'missing'}:await openLater(storage.file,id,initialize,'worker-sliced',lifetime);
    lifetime.throwIfAborted();
    // Failures on an existing file require format, library and schema checks.
    // An unknown file, wrong binding, busy or failed worker is never retired.
    if(!copy.side&&before&&starting.holder&&['untracked','payload','corrupt','missing'].includes(copy.reason)&&
       proof()===before){
      const old=storage;
      old.checkFree(old.measure().bytes);
      const next=reserveCatalogueVolume(layout,volumes,{slot:1-starting.slot});
      let prepared;
      try{
        // Hold both exclusive owners until the new file and marker are
        // durable. A retry may find an empty, already sealed standby.
        prepared=await openLater(next.file,id,initialize,'worker-sliced',lifetime);
        lifetime.throwIfAborted();
        if(!prepared.side)return off('occupied');
        next.bind(prepared.side,prepared.committed);
        const populated=prepared.side.prepare(`SELECT 1 FROM snapshot UNION ALL SELECT 1 FROM building
          UNION ALL SELECT 1 FROM docs UNION ALL SELECT 1 FROM choices LIMIT 1`).get();
        if(populated||!prepared.valid())return off('occupied');
        const active=transaction(db,'IMMEDIATE',()=>{
          if(verifyIdentity(db,id)!==INDEX_SCHEMA||proof()!==before)return;
          next.permit();
          if(!prepared.valid()||!retireCatalogueLedger(db,starting,before,next.binding()))return;
          return ledger.get();
        });
        if(!active)return off('changed');
        starting=active;
        storage=next;
        copy=prepared;
        prebound=true;
      }finally{
        if(storage!==next){
          try{prepared?.side?.close();}finally{next.close();}
        }
      }
      old.close();
    }
    const {side}=copy;
    if(!side)return off(copy.reason);
    if(!prebound)storage.bind(side,copy.committed);
    function valid(){
      if(closed||lifetime.aborted||reason)return false;
      try{
        storage.pinned();
        if(copy.valid())return true;
        reason='storage';
      }catch(error){reason=unavailableReason(error)??'storage';}
      return false;
    }
    if(!valid())return off(reason);
    const snapshot=side.prepare('SELECT library,stamp FROM snapshot');
    let holder;
    const owns=()=>!closed&&!lifetime.aborted&&!!holder&&state.get()?.holder===holder;
    function available(observeStamp){
      if(closed||lifetime.aborted||db.isTransaction||side.isTransaction||!valid())return false;
      try{
        const head=state.get();
        if(!head||head.holder!==holder||head.library_id!==id||head.flight!==null||head.ack!==head.stamp)return false;
        const published=snapshot.get();
        if(published?.library!==id||published.stamp!==head.stamp)return false;
        observeStamp?.(head.stamp);
        return true;
      }catch(error){
        if(!unavailableReason(error))throw error;
        reason='storage';
        return false;
      }
    }
    const work=maintenance(db,copy,state,owns,valid,storage,available);
    // Claim only after preparing all statements, proving the disk identity
    // and checking the schema again under the writer reservation.
    holder=transaction(db,'IMMEDIATE',()=>{
      if(verifyIdentity(db,id)!==INDEX_SCHEMA||!valid()||
         (starting.binding&&starting.binding!==storage.binding()))return;
      return db.prepare(`UPDATE main.catalogue_index_state SET holder=hex(randomblob(16)),binding=?
        WHERE singleton=1 AND slot=? AND holder IS ? AND binding IS ? AND retiring IS ?
          AND schema_id=(SELECT schema_version FROM pragma_schema_version)
        RETURNING holder`).get(storage.binding(),starting.slot,starting.holder,starting.binding,starting.retiring)?.holder;
    });
    if(!holder)return off('changed');
    async function maintain(method,options={}){
      if(writing)return {status:'busy',published:false};
      if(!owns()||!valid())return {status:'unavailable',reason:result.reason,published:false};
      writing=true;
      try{
        storage.permit(side);
        const signal=options.signal?AbortSignal.any([options.signal,lifetime]):lifetime;
        return await work[method]({...options,signal});
      }catch(error){
        const fault=unavailableReason(error);
        if(!fault)throw error;
        if(fault!=='busy')reason=fault;
        return {status:'unavailable',reason:fault,published:false};
      }finally{writing=false;}
    }
    // Detect a lost disk at any query slice. A new owner, a changed
    // revision or a cancelled grant must still take the original error.
    function readFailure(error){
      if(!unavailableReason(error))throw error;
      reason='storage';
      throw Object.assign(Error('Catalogue index unavailable.'),{code:'CATALOGUE_CHANGED',status:409});
    }
    view={
      available,get reason(){return result.reason;},
      async find(query,{signal,guard,rangeStarts,previous}){
        assert.equal(typeof guard,'function');
        try{return await work.find(query,{signal,guard,rangeStarts,dirtyReserve:true,previous});}
        catch(error){readFailure(error);}
      },
      ranked(options){
        if(!available())return;
        const stamp=state.get().stamp;
        try{
          const value=rankedHead(side,options);
          if(available()&&state.get().stamp===stamp)return value;
        }catch(error){
          if(!unavailableReason(error))throw error;
          reason='storage';
        }
      },
      async authorScope(input,options){
        let ask;
        try{ask=await prepareAuthors(db,side,state,owns,available,input,options);}
        catch(error){readFailure(error);}
        return async query=>{
          try{return await ask(query);}
          catch(error){readFailure(error);}
        };
      }
    };
    // Hints only. Neither predicate makes a snapshot readable or skips
    // the grant and revision checks on the next interactive request.
    // A source page can change a title and its author's profile together.
    // Bound both banks and conservatively count existing dependent works
    // even when they are also explicit tickets. Never expand the full list.
    const queued=db.prepare('SELECT count(*) n FROM (SELECT 1 FROM catalogue_index_works LIMIT 321)');
    const profiles=db.prepare('SELECT id FROM catalogue_index_profiles LIMIT 9');
    profiles.setReadBigInts(true);
    const dependents=side.prepare('SELECT count(*) n FROM (SELECT 1 FROM names WHERE ref=? LIMIT ?)');
    const building=side.prepare('SELECT mode FROM building');
    result.pending=()=>{
      if(!owns())return false;
      const head=state.get();
      return head.flight!==null||head.stamp!==head.ack;
    };
    result.hasBase=()=>{
      try{
        if(!owns()||!valid())return false;
        const head=state.get();
        if(!head?.ack||(head.flight===null&&head.ack===head.stamp))return false;
        if(snapshot.get()?.stamp!==head.ack&&building.get()?.mode!=='delta')return false;
        let {n}=queued.get();
        if(!n||n>320)return false;
        const refs=profiles.all();
        if(refs.length>8)return false;
        for(const {id} of refs){
          n+=dependents.get(id,321-n).n;
          if(n>320)return false;
        }
        return true;
      }catch{return false;}
    };
    result.drain=options=>maintain('drain',options);
    result.compact=options=>maintain('compact',options);
    result.usage=()=>{storage.pinned();return storage.measure();};
    // Keep the inactive copy until a second, independent full check of
    // the new file has succeeded. Main reads and writes can continue.
    let retiring=starting.retiring;
    result.replacing=()=>!!retiring;
    result.finishReplacement=async()=>{
      if(!retiring||writing||!available())return false;
      const head=ledger.get();
      if(head?.retiring!==retiring||head.holder!==holder||head.binding!==storage.binding()){
        reason='changed';
        return false;
      }
      const failed=await verifyElsewhere(storage.file,id,lifetime,true);
      if(lifetime.aborted)return false;
      if(failed){reason='storage';return false;}
      if(writing||!available()||state.get()?.stamp!==head.stamp)return false;
      const old=reserveCatalogueVolume(layout,volumes,{slot:1-head.slot,retired:retiring});
      try{
        const same=()=>{
          const row=ledger.get();
          return row?.slot===head.slot&&row.stamp===head.stamp&&row.holder===holder&&
            row.retiring===retiring&&row.binding===storage.binding()&&valid();
        };
        if(!same())return false;
        // Both exclusive leases stay held. No main writer is held over
        // the filesystem work. A retry may find only the old owner left.
        old.retire();
        const cleared=transaction(db,'IMMEDIATE',()=>{
          if(!same())return false;
          db.exec('UPDATE catalogue_index_state SET retiring=NULL WHERE singleton=1');
          return true;
        });
        if(cleared)retiring=null;
        return cleared;
      }finally{old.close();}
    };
    return result;
  }catch(error){
    const why=unavailableReason(error);
    if(why)return off(why);
    close();
    throw error;
  }
}
