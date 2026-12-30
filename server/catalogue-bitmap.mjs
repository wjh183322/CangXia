// Slot numbers in the catalogue projection never encode the
// display order. Dirty slots remain part of every literal search until their
// entire block and the corresponding acknowledgements commit together.
import assert from 'node:assert/strict';
import {setImmediate as turn} from 'node:timers/promises';
import {witness} from './catalogue-integrity.mjs';

// CXI1 format. One UTF-16 unit marks the first region. Each adjacent
// pair marks three more. All candidate hits need a literal recheck.
const singles=8192,width=4096,mask=width-1;
const blockSize=1024,words=blockSize/32,slots=singles+3*width;
const packed=15,tiles=Math.ceil(slots/packed),perTile=packed*words;
const candidateCap=size=>Math.min(25000,Math.floor(size/4));
const little=new Uint8Array(new Uint32Array([1]).buffer)[0]===1;

export function createBitmapTables(db){
  db.exec(`CREATE TABLE vacant(slot INTEGER PRIMARY KEY${witness('vacant')}) STRICT;
    CREATE TABLE changed(slot INTEGER PRIMARY KEY${witness('changed')}) STRICT;
    CREATE TABLE tiles(part INTEGER PRIMARY KEY,bits BLOB NOT NULL${witness('tiles')}) STRICT;`);
}

export function maintainText(db){
  const initial=db.prepare('INSERT INTO docs(id,body) VALUES(?,?)');
  const upsert=db.prepare(`INSERT INTO docs(slot,id,body)
    VALUES(coalesce((SELECT min(slot) FROM vacant),(SELECT coalesce(max(slot),0)+1 FROM docs)),?,?)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE body IS NOT excluded.body RETURNING slot`);
  const remove=db.prepare('DELETE FROM docs WHERE id=? RETURNING slot');
  const free=db.prepare('INSERT INTO vacant VALUES (?)');
  const reserve=db.prepare('DELETE FROM vacant WHERE slot=?');
  const mark=db.prepare('INSERT OR IGNORE INTO changed VALUES (?)');
  return (id,body,rebuild)=>{
    // The rebuild starts empty and advances a unique work cursor in
    // this transaction. Do not ignore collisions or consult delta slots.
    if(rebuild){
      const {lastInsertRowid}=initial.run(id,body);
      mark.run(lastInsertRowid);
      return;
    }
    const row=body===undefined?remove.get(id):upsert.get(id,body);
    if(!row)return;
    (body===undefined?free:reserve).run(row.slot);
    mark.run(row.slot);
  };
}

function mix(x){
  x=Math.imul(x^(x>>>16),0x7feb352d);
  x=Math.imul(x^(x>>>15),0x846ca68b);
  return x^(x>>>16);
}
// CXI1 column mapping is shared. Keep query collection out of the hot
// write loop, including when building another block after a query.
const single=c=>c&(singles-1);
const pair=(left,right)=>mix((left<<16)|right);
const firstColumn=h=>singles+(h&mask);
const secondColumn=h=>singles+width+((h>>>12)&mask);
const thirdColumn=h=>singles+2*width+(mix(h)&mask);

function queryColumns(q){
  if(q.length===1)return new Set([single(q.charCodeAt(0))]);
  const columns=new Set();
  for(let j=1;j<q.length&&j<24;j++){
    const h=pair(q.charCodeAt(j-1),q.charCodeAt(j));
    columns.add(firstColumn(h));
    columns.add(secondColumn(h));
    columns.add(thirdColumn(h));
  }
  return columns;
}

function setBits(map,row,base){
  const pos=row.slot-base-1;
  const word=pos>>>5,bit=1<<(pos&31);
  const text=Buffer.from(row.body.buffer,row.body.byteOffset,row.body.byteLength).toString();
  let previous;
  for(let j=0;j<text.length;j++){
    const c=text.charCodeAt(j);
    map[single(c)*words+word]|=bit;
    if(j){
      const h=pair(previous,c);
      map[firstColumn(h)*words+word]|=bit;
      map[secondColumn(h)*words+word]|=bit;
      map[thirdColumn(h)*words+word]|=bit;
    }
    previous=c;
  }
}

// Several sparse bitmap groups can finish within one short read. Do not
// cross a verification, dirty-slot or full-scan boundary. The caller checks
// the live grant and revision around each closed transaction.
export function bitmapSlice(run,now=()=>performance.now()){
  const until=now()+2;
  let part=run.next();
  for(let calls=1;calls<4&&!part.done&&part.value==='bitmap'&&now()<until;calls++)part=run.next();
  return part;
}

export function liveBitmap(db,{available,state,valid,owns,seal,committed,transaction,storage}){
  const next=db.prepare('SELECT min(slot) AS first FROM changed WHERE slot>?');
  const count=db.prepare('SELECT count(*) AS n FROM changed WHERE slot>? AND slot<=?');
  const present=db.prepare('SELECT 1 FROM docs WHERE slot>? AND slot<=? LIMIT 1');
  const docs=db.prepare('SELECT slot,body FROM docs WHERE slot>? AND slot<=? ORDER BY slot LIMIT 64');
  const put=db.prepare(`INSERT INTO tiles(part,bits) VALUES (?,?) ON CONFLICT(part)
    DO UPDATE SET bits=excluded.bits WHERE bits IS NOT excluded.bits`);
  const clear=db.prepare('DELETE FROM tiles WHERE part>=? AND part<?');
  const ack=db.prepare('DELETE FROM changed WHERE slot>? AND slot<=?');
  const check=db.prepare(`SELECT count(*) AS n FROM tiles WHERE part>=? AND part<?
    AND check_bytes IS lookup_check(part,bits)`);
  const read=db.prepare('SELECT bits FROM tiles WHERE part=?');
  const settled=db.prepare(`SELECT 1 FROM docs d WHERE d.slot>? AND d.slot<=?
    AND NOT EXISTS (SELECT 1 FROM changed c WHERE c.slot=d.slot) LIMIT 1`);
  const full=db.prepare('SELECT id FROM docs WHERE id=? OR instr(body,?) ORDER BY id');
  const narrow=db.prepare(`SELECT id FROM docs WHERE slot IN (SELECT value FROM json_each(?))
    AND (id=? OR instr(body,?)) ORDER BY id`);
  const census=db.prepare(`SELECT (SELECT max(slot) FROM docs) high,(SELECT count(*) FROM docs) size,
    (SELECT count(*) FROM changed) pending`);
  let running=false,parts,edits,resumeAfter=0;
  // A sparse patch can use only a complete, verified previous block. Read
  // a bounded page at a time before starting the ordinary write transaction.
  async function restoreBlock(map,offset,yieldRead,hook){
    parts??=db.prepare(`SELECT part,bits,check_bytes IS lookup_check(part,bits) AS ok
      FROM tiles WHERE part>=? AND part<? ORDER BY part LIMIT 128`);
    const bytes=new Uint8Array(map.buffer);
    for(let from=0;from<tiles;){
      const page=parts.all(offset+from,offset+tiles);
      if(!page.length)return false;
      for(const row of page){
        if(row.part!==offset+from||!row.ok||row.bits.byteLength!==perTile*4)return false;
        bytes.set(row.bits,from*perTile*4);
        from++;
      }
      hook('afterTiles');
      if(!await yieldRead())return null;
    }
    return true;
  }
  // Clear removed slots too. If a slot has since been reused, the current
  // document is the only one allowed to set its bits again.
  function replaceSlots(map,base,end,n){
    edits??=db.prepare(`SELECT c.slot,d.body FROM changed c LEFT JOIN docs d ON d.slot=c.slot
      WHERE c.slot>? AND c.slot<=? ORDER BY c.slot LIMIT 64`);
    const rows=edits.all(base,end);
    assert.equal(rows.length,n);
    const masks=new Uint32Array(words);
    for(const {slot}of rows){
      const pos=slot-base-1;
      masks[pos>>>5]|=1<<(pos&31);
    }
    for(let w=0;w<words;w++)if(masks[w]){
      const keep=~masks[w];
      for(let i=w;i<map.length;i+=words)map[i]&=keep;
    }
    let loaded=0;
    for(const row of rows)if(row.body!==null){setBits(map,row,base);loaded++;}
    return loaded;
  }
  async function compact({signal,minimum=1,limit=Infinity,patchLimit=0,rotate=false,idle,hook=()=>{},pace,trace}={}){
    assert.ok(Number.isInteger(patchLimit)&&patchLimit>=0&&patchLimit<=64);
    assert.ok(Number.isInteger(minimum)&&minimum>=1&&minimum<=blockSize);
    assert.ok(limit===Infinity||Number.isInteger(limit)&&limit>0);
    // Only a bounded pass can spend idle time. Ordinary compaction,
    // initial builds and explicit drain operations retain the old scope.
    if(idle!==undefined)assert.ok(typeof idle==='function'&&Number.isFinite(limit));
    if(running||!available())return {status:'unavailable'};
    running=true;
    const stamp=state.get().stamp;
    const stats={blocks:0,retired:0,changed:0,skipped:0,rows:0,longest:0};
    const live=()=>valid()&&owns()&&state.get()?.stamp===stamp;
    // The dirty table remains authoritative. A hint only changes which
    // pending block is serviced first during a bounded idle visit.
    const origin=rotate?resumeAfter:0;
    let after=origin,wrapped=false,start=performance.now();
    function record(){
      trace?.('bitmap',start,performance.now());
      stats.longest=Math.max(stats.longest,performance.now()-start);
    }
    const pause=Symbol();
    const done=()=>({...stats,status:'ok',pending:db.prepare('SELECT count(*) n FROM changed').get().n});
    const yieldRead=async()=>{
      record();
      await turn();
      if(pace)await pace();
      signal?.throwIfAborted();
      start=performance.now();
      if(!available()||!live())return false;
      if(idle&&!idle())throw pause;
      return true;
    };
    try{
      let map,reduce=Infinity;
      signal?.throwIfAborted();
      if(idle){
        const {size,pending}=census.get();
        reduce=pending-Math.floor(candidateCap(size)/8);
      }
      while(stats.blocks<limit&&stats.changed<reduce){
        signal?.throwIfAborted();
        if(idle&&!idle())throw pause;
        const {first}=next.get(after);
        if(first===null&&origin&&!wrapped){
          wrapped=true;
          after=0;
          continue;
        }
        if(first===null||(wrapped&&first>origin))break;
        const block=Math.floor((first-1)/blockSize),base=block*blockSize,end=base+blockSize;
        after=end;
        const n=count.get(base,end).n;
        if(n<minimum&&present.get(base,end)){
          stats.skipped+=n;
          if(!await yieldRead())return {...stats,status:'changed'};
          continue;
        }
        map??=new Uint32Array(tiles*perTile);
        const offset=block*tiles;
        let cursor=base,patched=false;
        if(n<=patchLimit&&settled.get(base,end)){
          patched=await restoreBlock(map,offset,yieldRead,hook);
          if(patched===null)return {...stats,status:'changed'};
          if(patched){
            stats.rows+=replaceSlots(map,base,end,n);
            hook('afterRead');
            if(!await yieldRead())return {...stats,status:'changed'};
          }
        }
        if(!patched)map.fill(0);
        while(!patched){
          const rows=docs.all(cursor,end);
          for(const row of rows)setBits(map,row,base);
          stats.rows+=rows.length;
          hook('afterRead');
          if(!await yieldRead())return {...stats,status:'changed'};
          if(rows.length<64)break;
          cursor=rows.at(-1).slot;
        }
        storage?.permit(db);
        transaction(db,'IMMEDIATE',()=>{
          if(!live())throw Error('stale bitmap block');
          if(cursor===base&&!present.get(base,end)){
            clear.run(offset,offset+tiles);
            stats.retired++;
          }else{
            for(let i=0;i<tiles;i++)put.run(offset+i,map.subarray(i*perTile,(i+1)*perTile));
            assert.equal(check.get(offset,offset+tiles).n,tiles);
          }
          hook('beforeAck');
          signal?.throwIfAborted();
          // Our own reserved transaction may already have extended the
          // WAL. Recheck main ownership here, then resample after COMMIT.
          if(!owns()||state.get()?.stamp!==stamp)throw Error('stale bitmap block');
          assert.equal(ack.run(base,end).changes,n);
          seal();
          storage?.permit(db);
        },trace,'bitmapCommit');
        committed();
        storage?.permit(db);
        // Never advance over a failed, abandoned or rolled-back commit.
        if(rotate)resumeAfter=end;
        if(patched)stats.patched=(stats.patched??0)+1;
        stats.blocks++;
        stats.changed+=n;
        hook('afterBlock');
        if(!await yieldRead())return {...stats,status:'changed'};
      }
      record();
      return done();
    }catch(error){
      // The in-memory partial map is disposable. Keep the ledger and
      // rotation cursor at the last successfully acknowledged block.
      if(error===pause)return {...done(),interrupted:true};
      throw error;
    }finally{running=false;}
  }

  function* candidates(q,high,cap,limit){
    // Snapshot dirty slots FIRST. Concurrent compaction can retire a
    // ticket just after a reader has inspected the older bitmap for it.
    // Slots retired before this scan are already reflected in the tiles.
    const needed=new Set();
    const equal=exact.get(q);
    if(equal)needed.add(equal.slot);
    let at=0;
    while(at<high&&needed.size<=cap){
      const batch=changes.all(at,limit);
      for(const [slot] of batch)needed.add(slot);
      if(batch.length<limit)break;
      at=batch.at(-1)[0];
      yield 'changes';
    }
    // A slot can already be required by both the dirty ledger and an
    // exact ID. Only new distinct slots count against the recheck limit.
    if(needed.size>cap)return;
    const columns=queryColumns(q);
    const match=new Uint32Array(words);
    for(let base=0;base<high;base+=blockSize){
      if(base%(8*blockSize)===0)yield 'bitmap';
      const offset=base/blockSize*tiles;
      match.fill(0xffffffff);
      for(const column of columns){
        const data=read.get(offset+Math.floor(column/packed))?.bits;
        // An empty or brand new block has no postings. Skip it only if
        // every remaining document is already in the exact-change scan.
        if(!data){
          if(settled.get(base,base+blockSize))return;
          match.fill(0);
          break;
        }
        if(data.byteLength!==perTile*4)return;
        const view=new DataView(data.buffer,data.byteOffset+column%packed*words*4,words*4);
        let any=0;
        for(let j=0;j<words;j++)any|=(match[j]&=view.getUint32(j*4,little));
        if(!any)break;
      }
      for(let j=0;j<words;j++)for(let mask=match[j];mask;mask&=mask-1){
        needed.add(base+32*j+32-Math.clz32(mask&-mask));
        if(needed.size>cap)return;
      }
    }
    return [...needed];
  }

  function search(q,scan=false){
    assert.ok(q&&q.isWellFormed());
    const {high,size,pending}=census.get(),needle=Buffer.from(q);
    const cap=candidateCap(size);
    const run=candidates(q,high,cap,1024);
    let part;
    if(!scan&&pending<=cap)do{part=run.next();}while(!part.done);
    const hits=part?.value;
    if(!hits)return {ids:full.all(q,needle).map(row=>row.id),route:'full',pending};
    return {ids:narrow.all(JSON.stringify(hits),q,needle).map(row=>row.id),
      route:'bits',candidates:hits.length,pending};
  }

  const changes=db.prepare('SELECT slot FROM changed WHERE slot>? ORDER BY slot LIMIT ?');
  const exact=db.prepare('SELECT slot FROM docs WHERE id=?');
  const subset=db.prepare(`SELECT id FROM docs WHERE slot IN (SELECT value FROM json_each(?))
    AND (id=? OR instr(body,?))`);
  // Bound rows examined even if no text matches. ORDER BY id preserves
  // the binary ID order when slots have been reused after deletions.
  const columns='SELECT id,(id=? OR instr(body,?)) FROM docs';
  const head=db.prepare(columns+' ORDER BY id LIMIT ?');
  const more=db.prepare(columns+' WHERE id>? ORDER BY id LIMIT ?');
  for(const stmt of [head,more,subset,changes])stmt.setReturnArrays(true);
  const refine=db.prepare(`SELECT id FROM docs WHERE id=?
    UNION SELECT id FROM docs WHERE id IN (SELECT value FROM json_each(?)) AND instr(body,?)
    ORDER BY id`);
  refine.setReturnArrays(true);
  function* pages(q,limit,scan,dirtyReserve,previous){
    const {high,size,pending}=census.get(),needle=Buffer.from(q);
    const cap=candidateCap(size);
    const ids=[];
    if(!scan&&previous!==undefined){
      yield 'verify';
      for(const [id] of refine.all(q,previous,needle))ids.push(id);
      return {ids,route:'refine',pending};
    }
    if(!scan&&pending<=cap){
      // Only the exact overlay can increase
      // the original threshold. Keep the hard ceiling and page bounds.
      const allowance=dirtyReserve?Math.min(pending,Math.floor(cap/4)):0;
      const slots=yield* candidates(q,high,Math.min(25000,cap+allowance),limit);
      if(slots){
        for(let from=0;from<slots.length;from+=limit){
          yield 'verify';
          const batch=JSON.stringify(slots.slice(from,from+limit));
          for(const [id] of subset.all(batch,q,needle))ids.push(id);
        }
        // Work IDs are decimal strings. Never convert them to Number.
        ids.sort();
        return {ids,route:'bits',candidates:slots.length,pending};
      }
    }
    let cursor;
    for(;;){
      yield 'full';
      const batch=cursor===undefined?head.all(q,needle,limit):more.all(q,needle,cursor,limit);
      for(const [id,match] of batch)if(match)ids.push(id);
      if(batch.length<limit)break;
      cursor=batch.at(-1)[0];
    }
    return {ids,route:'full',pending};
  }

  async function find(q,{signal,guard,hook,limit=1024,scan=false,dirtyReserve=false,rangeStarts,previous}={}){
    assert.ok(q&&q.isWellFormed()&&Number.isInteger(limit)&&limit>0&&limit<=2048);
    signal?.throwIfAborted();
    if(!available())return;
    const stamp=state.get().stamp;
    const run=pages(q,limit,scan,dirtyReserve,previous);
    let longest=0,chunks=0;
    // No statement or transaction may survive a turn. The caller verifies
    // its live lease and text revision, including after the last SQL slice.
    const checkLive=()=>{
      signal?.throwIfAborted();
      if(guard)assert.ok(!guard()?.then,'expected synchronous grant check');
      signal?.throwIfAborted();
      if(!available()||state.get().stamp!==stamp)
        throw Object.assign(Error('lookup changed'),{code:'CATALOGUE_CHANGED',status:409});
    };
    for(;;){
      const start=performance.now();
      checkLive();
      // A caller observing internal phases needs the original checkpoints.
      const part=transaction(db,'DEFERRED',()=>hook?run.next():bitmapSlice(run));
      longest=Math.max(longest,performance.now()-start);
      chunks++;
      if(hook)await hook(part.done?'complete':part.value,start);
      await turn();
      if(!part.done){
        // No open transaction here. Recheck the grant, revision and stamp
        // before advancing, including after cancellation or a media timeout.
        if(rangeStarts?.active&&(part.value==='bitmap'||part.value==='verify')){
          const pause=rangeStarts.wait?.(signal);
          if(pause){
            rangeStarts=undefined;
            await pause;
          }
        }
        continue;
      }
      // Some file reads only start during the last turn. The transaction
      // has ended and all live checks still run after the final hook.
      if(hook?.beforeFinal)await hook.beforeFinal(signal);
      checkLive();
      return {...part.value,chunks,longest};
    }
  }
  return {compact,search,find};
}
