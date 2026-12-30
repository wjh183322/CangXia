// The experimental 29, 32 and 33 layouts must never be treated as product
// upgrades. Normal opening still requires an exact physical schema match.
export const INDEX_SCHEMA=34;
export const isIndexTable=name=>name==='catalogue_index_state'||name==='catalogue_index_works'||name==='catalogue_index_profiles';

const peopleGuardSql=`
    DROP TRIGGER catalogue_people_update;
    CREATE TRIGGER catalogue_people_update AFTER UPDATE OF body ON works
    WHEN OLD.id IS NOT NEW.id OR
      (SELECT json_group_array(person||'' ORDER BY rowid)
       FROM catalogue_people WHERE work_id=OLD.id) IS NOT
      (SELECT json_group_array(person||'')
       FROM catalogue_people_input WHERE work_id=NEW.id)
    BEGIN
      DELETE FROM catalogue_people WHERE work_id=OLD.id;
      INSERT INTO catalogue_people SELECT * FROM catalogue_people_input WHERE work_id=NEW.id;
    END;
  `;

// Only the durable total-favorites copy can rely on these predicates.
// Folder filtering and folder order are read from the live source tables.
// Treat an invalid pending body conservatively without parsing it here.
function affectsCopy(table,event){
  if(table==='source_members'){
    if(event==='INSERT')return "NEW.source_id='total'";
    if(event==='DELETE')return "OLD.source_id='total'";
    return "OLD.source_id='total' OR NEW.source_id='total' OR NEW.rowid<>OLD.rowid";
  }
  if(table==='works'&&event==='UPDATE'){
    const fields="'$.title','$.description','$.tags','$.author','$.coAuthors','$.readHidden'";
    return `OLD.rowid<>NEW.rowid OR OLD.id IS NOT NEW.id OR OLD.title IS NOT NEW.title OR
      CASE WHEN OLD.body IS NEW.body THEN 0 WHEN NOT json_valid(NEW.body) THEN 1 ELSE
        json_extract(OLD.body,${fields}) IS NOT json_extract(NEW.body,${fields}) END`;
  }
}

// All changes and their tickets commit together. Until the first freeze
// there is no published base to update, so writes need no per-work rows.
export function installCatalogueLedger(db){
  if(!db.isTransaction)throw Error('Catalogue installation requires a write transaction.');
  db.exec(`CREATE TABLE catalogue_index_state(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      slot INTEGER NOT NULL DEFAULT 0 CHECK(slot IN (0,1)),binding TEXT,retiring TEXT,
      stamp TEXT NOT NULL CHECK(length(stamp)=32),ack TEXT CHECK(length(ack)=32),
      schema_id INTEGER NOT NULL,holder TEXT CHECK(length(holder)=32),
      bank INTEGER NOT NULL CHECK(bank IN (0,1)),flight TEXT CHECK(length(flight)=32)
    ) STRICT;
    CREATE TABLE catalogue_index_works(id TEXT NOT NULL,order_only INTEGER NOT NULL DEFAULT 0 CHECK(order_only IN (0,1)),
      bank INTEGER NOT NULL CHECK(bank IN (0,1)),PRIMARY KEY(bank,id)) STRICT, WITHOUT ROWID;
    CREATE TABLE catalogue_index_profiles(id ANY NOT NULL,bank INTEGER NOT NULL CHECK(bank IN (0,1)),
      PRIMARY KEY(bank,id)) STRICT, WITHOUT ROWID;`);
  db.exec(peopleGuardSql);
  const active="EXISTS(SELECT 1 FROM main.catalogue_index_state WHERE ack IS NOT NULL OR flight IS NOT NULL)";
  const gate=condition=>condition?active+' AND ('+condition+')':active;
  for(const [table,key] of [['works','id'],['catalogue_people','work_id'],['source_members','work_id'],
      ['work_tags','work_id'],['source_creator_profiles','id'],['removed_work_records','work_id']]){
    const profiles=table==='source_creator_profiles';
    const into=profiles?'catalogue_index_profiles':'catalogue_index_works';
    // A content change must upgrade an earlier ordering hint in this
    // bank. No later movement may downgrade a full update.
    const work=!profiles;
    const conflict=work?'DO UPDATE SET order_only=0 WHERE catalogue_index_works.order_only=1 AND excluded.order_only=0':'DO NOTHING';
    for(const event of ['INSERT','UPDATE','DELETE']){
      // A repeated relationship may resolve to DO NOTHING. Defer its
      // capture until insertion succeeds. An explicit rowid replacement
      // still needs the displaced work's ID before SQLite removes it.
      const defer=event==='INSERT'&&['source_members','work_tags','works'].includes(table);
      const displaced=table==='source_members'?"source_id='total'":key+' IS NOT NEW.'+key;
      if(defer)db.exec(`CREATE TRIGGER catalogue_index_${table}_evict BEFORE INSERT ON main.${table}
        WHEN ${gate(`EXISTS(SELECT 1 FROM main.${table} WHERE rowid=NEW.rowid AND ${displaced})`)}
        BEGIN
          UPDATE catalogue_index_state SET stamp=hex(randomblob(16));
          INSERT INTO catalogue_index_works(id,bank) SELECT ${key},(SELECT bank FROM catalogue_index_state)
            FROM main.${table} WHERE rowid=NEW.rowid ON CONFLICT ${conflict};
        END;`);
      const cols=[prefix=>prefix+key];
      if(profiles)cols.push(prefix=>"json_extract("+prefix+"body,'$.secUid')");
      const changes=cols.flatMap(field=>{
        const col=field(''),targets=[];
        if(event!=='INSERT')targets.push('SELECT '+field('OLD.')+' AS v');
        if(event!=='DELETE'){
          targets.push('SELECT '+field('NEW.')+' AS v');
          // A REPLACE with an explicit rowid can evict an unrelated item.
          if(!defer)targets.push('SELECT '+col+' AS v FROM main.'+table+' WHERE rowid=NEW.rowid');
          if(profiles)targets.push('SELECT '+col+' AS v FROM main.'+table+' WHERE id=NEW.id');
        }
        return targets;
      });
      const moved=work&&table==='source_members'&&event==='UPDATE'
        ? "OLD.source_id='total' AND NEW.source_id='total' AND OLD.work_id=NEW.work_id AND OLD.rowid=NEW.rowid"
        : '0';
      const when=gate(affectsCopy(table,event));
      db.exec(`CREATE TRIGGER catalogue_index_${table}_${event} ${defer?'AFTER':'BEFORE'} ${event} ON main.${table}
        WHEN ${when}
        BEGIN
          UPDATE catalogue_index_state SET stamp=hex(randomblob(16));
          INSERT INTO ${into}${work?'(id,bank,order_only)':''} SELECT v,(SELECT bank FROM catalogue_index_state)${work?','+moved:''}
          FROM (${changes.join(' UNION ALL ')})
          WHERE v IS NOT NULL ON CONFLICT ${conflict};
        END;`);
    }
  }
  resetCatalogueLedger(db);
}

// Never transfer index ownership, even to a restored library with the same
// UUID. Bind after the last schema-changing statement, including VACUUM.
export function resetCatalogueLedger(db){
  if(!db.isTransaction)throw Error('Catalogue reset requires a write transaction.');
  db.exec(`DELETE FROM catalogue_index_profiles;
    DELETE FROM catalogue_index_works;
    DELETE FROM catalogue_index_state;
    INSERT INTO catalogue_index_state(singleton,stamp,bank,schema_id)
      SELECT 1,hex(randomblob(16)),0,schema_version FROM pragma_schema_version;`);
}

export function rebindDetachedLedger(db){
  // A detached copy has already been reset. A live owner is never rebound.
  const result=db.prepare(`UPDATE main.catalogue_index_state SET schema_id=(SELECT schema_version FROM pragma_schema_version)
    WHERE singleton=1 AND slot=0 AND binding IS NULL AND retiring IS NULL AND holder IS NULL AND ack IS NULL AND flight IS NULL AND bank=0
    AND NOT EXISTS(SELECT 1 FROM main.catalogue_index_works) AND NOT EXISTS(SELECT 1 FROM main.catalogue_index_profiles)`).run();
  if(result.changes!==1)throw Error('Catalogue index still attached.');
}

// Switch only the current owner and both banks atomically. A detached
// writer or late storage warning cannot discard a newer assignment.
export function retireCatalogueLedger(db,expected,evidence,nextBinding){
  if(!db.isTransaction||!expected?.holder||!expected.binding||!evidence||!nextBinding)throw Error('expected a bound capture in a write transaction');
  const {library_id,holder,stamp,ack,flight,bank,slot,binding}=expected;
  db.exec('SAVEPOINT retire_capture');
  try{
    const retired=db.prepare(`UPDATE main.catalogue_index_state SET stamp=hex(randomblob(16)),
      slot=1-slot,binding=?,retiring=?,holder=hex(randomblob(16)),ack=NULL,flight=NULL,bank=0
      WHERE slot=? AND binding=? AND retiring IS NULL AND holder=? AND stamp=? AND ack IS ? AND flight IS ? AND bank=?
        AND (SELECT count(*) FROM main.catalogue_index_state)=1
        AND schema_id=(SELECT schema_version FROM pragma_schema_version)
        AND EXISTS(SELECT 1 FROM main.library_identity WHERE library_id=?)`)
      .run(nextBinding,evidence,slot,binding,holder,stamp,ack,flight,bank,library_id);
    if(retired.changes>1)throw Error('ambiguous index ownership');
    if(retired.changes===1)db.exec('DELETE FROM main.catalogue_index_works; DELETE FROM main.catalogue_index_profiles;');
    db.exec('RELEASE retire_capture');
    return retired.changes===1;
  }catch(error){
    if(db.isTransaction)db.exec('ROLLBACK TO retire_capture; RELEASE retire_capture');
    throw error;
  }
}
