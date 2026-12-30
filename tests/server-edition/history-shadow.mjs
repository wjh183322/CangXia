// Offline experiment only. Defaults to memory. The crash rehearsal passes a disposable SQLite handle.
// No deployment entry point and no user-supplied database path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value);
const fields = ['baseline', 'observed', 'anchor'];

export function readRun(db, runId) {
  const run = db.prepare(`
    SELECT r.job_id,r.uid,r.source_id,r.generation,r.job_epoch,r.received,r.cursor,r.active,
           s.mode,s.outcome,s.status,s.anchor_run,s.superseded,b.hidden,
           EXISTS(SELECT 1 FROM read_page_buffers WHERE run_id=s.id) buffered,
           EXISTS(SELECT 1 FROM read_finalizers WHERE run_id=s.id AND status='pending') pending,
           EXISTS(SELECT 1 FROM read_steps a WHERE a.anchor_run=s.id AND a.status<>'complete') referenced
    FROM source_read_runs r JOIN read_steps s ON s.id=r.job_id
    JOIN read_batches b ON b.id=s.batch_id
    WHERE s.id=? AND s.source_id=r.source_id AND b.uid=r.uid
  `).get(runId);
  assert.ok(run);
  return {...run};
}

export function readSnapshot(db, runId) {
  const run=readRun(db,runId);
  const rows = db.prepare('SELECT work_id,baseline,observed FROM source_read_items WHERE job_id=? ORDER BY work_id').all(runId);
  const anchors = db.prepare('SELECT work_id,position FROM read_anchors WHERE run_id=? ORDER BY work_id').all(runId);
  return {
    run,
    rows: rows.map(row => [row.work_id, row.baseline, row.observed]),
    anchors: anchors.map(row => [row.work_id, row.position])
  };
}

function checkPosition(position) {
  assert.ok(Number.isSafeInteger(position) && position >= 0, 'invalid position');
}
function byId([a],[b]) { return a < b ? -1 : a > b ? 1 : 0; }
function byPosition(a,b) { return a[1] - b[1] || byId(a,b); }

// Auth, run mode, original sequence numbers and generation remain associated
// with each run. Blocks are shared only within the same owner, source and lane.
export function segmentStore(blockSize,db,{existing=false}={}) {
  assert.ok([128,512].includes(blockSize));
  if(existing)assert.ok(db instanceof DatabaseSync);
  db??=new DatabaseSync(':memory:');
  if(!existing)db.exec(`
    CREATE TABLE blocks(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    CREATE TABLE manifests(run TEXT PRIMARY KEY, data TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
  `);
  const put = db.prepare('INSERT OR IGNORE INTO blocks VALUES (?,?)');
  const get = db.prepare('SELECT data FROM blocks WHERE id=?');
  const addRun = db.prepare('INSERT INTO manifests VALUES (?,?,?)');
  function save({run,rows,anchors}) {
    if (run.status !== 'complete' || run.active || run.buffered || run.pending || run.referenced ||
        run.superseded || !['matched','end','sample-end','sample-limit'].includes(run.outcome)) return null;
    assert.ok(rows.every(([,a,b])=>a !== null || b !== null),'unranked item');
    for(const list of [rows,anchors])
      assert.equal(new Set(list.map(row=>row[0])).size,list.length,'duplicate work ID');
    const lists = [
      rows.filter(([,a])=>a !== null).map(([id,pos])=>[id,pos]),
      rows.filter(([,,b])=>b !== null).map(([id,,pos])=>[id,pos]),
      anchors.slice()
    ];
    let references = 0, added = 0;
    db.exec('BEGIN');
    try {
      const lanes = lists.map((list,index) => {
        list.sort(byPosition);
        const refs = [];
        // Partition from the end so prepending a few new works does not
        // invalidate every subsequent block. Preserve gaps and position ties.
        for (let end=list.length; end>0; end-=blockSize) {
          const part = list.slice(Math.max(0,end-blockSize),end);
          const base = part[0][1];
          const pairs = part.map(([id,pos])=>{
            checkPosition(pos);
            assert.match(id,/^\d+$/);
            return [id,pos-base];
          });
          const data = encode([run.uid,run.source_id,fields[index],pairs]);
          const key = digest(data);
          const inserted = put.run(key,data).changes;
          if (!inserted) assert.equal(get.get(key)?.data,data,'block collision');
          added += inserted;
          references++;
          refs.push([key,base]);
        }
        return refs.reverse();
      });
      const body = encode({run,lanes,counts:[rows.length,anchors.length]});
      addRun.run(run.job_id,body,digest(body));
      db.exec('COMMIT');
      return {references,added};
    } catch(error) {
      // SQLITE_FULL can roll back the transaction before control returns.
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  function restore(id) {
    const stored = db.prepare('SELECT data,digest FROM manifests WHERE run=?').get(id);
    assert.ok(stored && digest(stored.data) === stored.digest,'missing or damaged manifest');
    const {run,lanes,counts} = JSON.parse(stored.data);
    assert.equal(run.job_id,id);
    assert.equal(lanes.length,3);
    const positions = new Map(), anchors = [];
    for (const [index,refs] of lanes.entries()) {
      const seen = new Set();
      for (const [key,base] of refs) {
        const bytes = get.get(key)?.data;
        assert.ok(bytes && digest(bytes) === key,'missing or damaged block');
        const [uid,source,field,pairs] = JSON.parse(bytes);
        assert.deepEqual([uid,source,field],[run.uid,run.source_id,fields[index]]);
        checkPosition(base);
        for (const [work,delta] of pairs) {
          assert.match(work,/^\d+$/);
          checkPosition(delta);
          const pos = base + delta;
          checkPosition(pos);
          assert.ok(!seen.has(work),'repeated work in one lane');
          seen.add(work);
          if (index === 2) anchors.push([work,pos]);
          else {
            const item = positions.get(work) ?? [work,null,null];
            item[index+1]=pos;
            positions.set(work,item);
          }
        }
      }
    }
    assert.deepEqual([positions.size,anchors.length],counts);
    return {run,rows:[...positions.values()].sort(byId),anchors:anchors.sort(byId)};
  }
  return {db,save,restore,close:()=>db.close()};
}
