// Grouping is shared only by the two summaries in an authorized state read.
// The worker's TEMP journal rolls back with its transaction. Other connections
// invalidate the entire cache via data_version on this same long-lived handle.
const maximum=128;
const shown="m.hidden=0 AND (j.state<>'cancelled' OR json_extract(m.body,'$.cleanupPending')=1)";
const activeState=`CASE WHEN ${shown} THEN j.state END`;
const valid='(SELECT reset FROM cx_group_stamp)=0';

function structural(table) {
  return ['INSERT','DELETE','UPDATE OF id,rowid,_rowid_,oid'].map(action=>
    `CREATE TEMP TRIGGER cx_group_${table}_${action.split(' ')[0]} AFTER ${action} ON main.${table}
       WHEN ${valid}
       BEGIN UPDATE cx_group_stamp SET reset=1; END;`).join('\n');
}
function track(table,columns,condition) {
  return `CREATE TEMP TRIGGER cx_group_before_${table} BEFORE UPDATE OF ${columns} ON main.${table}
    WHEN ${valid} AND (${condition}) AND NOT EXISTS(SELECT 1 FROM cx_group_prior WHERE id=OLD.id)
    BEGIN
      INSERT INTO cx_group_prior
        SELECT j.id, ${activeState} FROM download_jobs j JOIN download_manifests m ON m.id=j.id WHERE j.id=OLD.id;
      UPDATE cx_group_stamp SET reset=1 WHERE (SELECT count(*) FROM cx_group_prior)>${maximum};
    END;`;
}

export function queueCounts(db) {
  return db.prepare(`SELECT j.state,count(*) n,count(*) FILTER(WHERE j.id LIKE 'audio:%') audio
    FROM download_manifests m JOIN download_jobs j ON m.id=j.id WHERE ${shown} GROUP BY j.state`).all();
}

function adjusted(rows,changes) {
  if (!changes.length) return rows;
  const groups=new Map(rows.map(row=>[row.state,{...row}]));
  for (const {prior,current,audio} of changes) {
    if (prior===current) continue;
    if (prior!==null) {
      const group=groups.get(prior);
      if (!group) return;
      group.n--;
      group.audio-=audio;
      if (group.n<0 || group.audio<0 || group.audio>group.n) return;
      if (!group.n) groups.delete(prior);
    }
    if (current!==null) {
      const group=groups.get(current)??{state:current,n:0,audio:0};
      group.n++;
      group.audio+=audio;
      groups.set(current,group);
    }
  }
  return [...groups.values()];
}

export function observeQueueCounts(worker) {
  worker.exec(`
    CREATE TEMP TABLE cx_group_stamp(reset INTEGER NOT NULL);
    INSERT INTO cx_group_stamp VALUES(1);
    CREATE TEMP TABLE cx_group_prior(id TEXT PRIMARY KEY,prior TEXT) WITHOUT ROWID;
    ${structural('download_jobs')}
    ${structural('download_manifests')}
    ${track('download_jobs','state','OLD.state IS NOT NEW.state')}
    ${track('download_manifests','hidden,body',`OLD.hidden IS NOT NEW.hidden OR
      (NEW.hidden=0 AND (SELECT state FROM download_jobs WHERE id=OLD.id)='cancelled' AND
       (json_extract(OLD.body,'$.cleanupPending') IS 1)<>(json_extract(NEW.body,'$.cleanupPending') IS 1))`)}
  `);
  const revision=worker.prepare('SELECT data_version AS external,total_changes() AS local FROM pragma_data_version');
  const invalid=worker.prepare('SELECT reset FROM temp.cx_group_stamp');
  const moved=worker.prepare(`SELECT p.prior,${activeState} AS current,j.id LIKE 'audio:%' AS audio
    FROM temp.cx_group_prior p CROSS JOIN download_jobs j ON j.id=p.id
    CROSS JOIN download_manifests m ON m.id=p.id`);
  let cache;
  function stamp(){
    if (worker.isTransaction) return;
    try {return revision.get();}
    catch(error) {
      // A busy worker is not a failed read on the independent snapshot.
      if (![5,6].includes(error.errcode & 255)) throw error;
    }
  }
  function read(db,before,owner){
    if (!before || worker.isTransaction) return queueCounts(db);
    // Read the local transitions before rechecking the snapshot boundary.
    // A concurrent commit must never turn old rows into the next baseline.
    const reusable=cache && cache.owner===owner && cache.external===before.external && !invalid.get().reset;
    const changes=reusable ? moved.all() : [];
    const after=stamp();
    if (!after || after.external!==before.external || after.local!==before.local)
      return queueCounts(db);
    const rows=(reusable ? adjusted(cache.rows,changes) : null) ?? queueCounts(db);
    if (!reusable || changes.length) {
      cache=undefined;
      worker.exec('DELETE FROM temp.cx_group_prior; UPDATE temp.cx_group_stamp SET reset=0');
    }
    cache={owner,external:after.external,rows};
    return rows;
  }
  return {stamp,read};
}
