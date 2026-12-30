import {observedMediaBytes} from './download-resources.mjs';

// Membership-backed sources can seek within their own primary key instead of
// walking the whole archive when the user is searching a small collection.
export function textSource(source='total') {
  return source === 'total' || source === 'empty' || /^(?:media-folder|folder|author):/.test(source)
    ? source.replace(/^media-folder:/, 'folder:') : '';
}

// A projection may only be reused across a write whose commit we observed.
// Text matches and saved-media totals depend on different parts of a work.
const text=1, counts=2, membership=4, ordering=8, verdict=16, links=1024, inserted=2048, totalLinks=4096;
const records=text|counts|membership;
const credits=8192;
const paths="'$.title','$.description','$.tags','$.author','$.coAuthors'";
// Keep a single transactional bit mask. A savepoint rollback undoes its
// changes. Don't reparse more bodies after that projection became dirty.
function mark(mask,table,action,when='1',timing='AFTER') {
  return `CREATE TEMP TRIGGER IF NOT EXISTS cx_projection_${mask}_${table}_${action.split(' ')[0]}
    ${timing} ${action} ON main.${table}
    WHEN ((SELECT dirty FROM cx_projection_changes) & ${mask}) <> ${mask} AND (${when})
    BEGIN UPDATE cx_projection_changes SET dirty=dirty | ${mask}; END;\n`;
}
const rows=(mask,table,update='1',action='UPDATE')=>
  mark(mask,table,'INSERT')+mark(mask,table,'DELETE')+mark(mask,table,action,update);
const changedMember='NEW.source_id IS NOT OLD.source_id OR NEW.work_id IS NOT OLD.work_id OR NEW.rowid<>OLD.rowid';
const memberUpdate='UPDATE OF source_id,work_id,rowid,_rowid_,oid';
const common=`
  CREATE TEMP TABLE IF NOT EXISTS cx_projection_changes (dirty INTEGER NOT NULL);
  INSERT INTO cx_projection_changes SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM cx_projection_changes);
` + mark(links|inserted,'works','INSERT') + mark(records,'works','DELETE') +
  mark(records,'works','UPDATE OF rowid,_rowid_,oid','NEW.rowid<>OLD.rowid')+
  rows(links,'source_members',changedMember,memberUpdate);

// Total-favorites statistics ignore other folders. An explicit rowid
// can silently replace a total row even when the new key is elsewhere.
// Check before insertion and conservatively expire on any rowid move.
// A successful insert can replace a work that already belongs to total.
// New links are independently covered below, whichever write runs first.
const totalMembership=mark(totalLinks,'works','INSERT',
  "EXISTS(SELECT 1 FROM main.source_members WHERE source_id='total' AND work_id=NEW.id)")+
  mark(totalLinks,'source_members','INSERT',
    "NEW.source_id='total' OR EXISTS(SELECT 1 FROM main.source_members WHERE rowid=NEW.rowid AND source_id='total')",'BEFORE')+
  mark(totalLinks,'source_members','DELETE',"OLD.source_id='total'")+
  mark(totalLinks,'source_members',memberUpdate,
    "NEW.rowid<>OLD.rowid OR OLD.source_id='total' OR NEW.source_id='total'");

// Search reads either all works or the primary key range of one source.
// A REPLACE can silently evict another source's row via an explicit rowid.
// BEFORE also sees ignored invalid rows. A NULL in either temporary set
// would make later NOT IN checks miss valid changes.
export const sourceLimit=64;
function rememberSources(action,keys,when='1'){
  return `CREATE TEMP TRIGGER IF NOT EXISTS cx_text_sources_${action.split(' ')[0]}
    BEFORE ${action} ON main.source_members
    WHEN ((SELECT dirty FROM cx_projection_changes) & ${text})=0 AND (${when})
    BEGIN
      INSERT INTO cx_text_sources SELECT source_id FROM (${keys})
        WHERE source_id IS NOT NULL AND source_id NOT IN (SELECT source_id FROM cx_text_sources);
      UPDATE cx_projection_changes SET dirty=dirty | ${text}
        WHERE (SELECT count(*) FROM cx_text_sources)>${sourceLimit};
    END;`;
}
const incoming='SELECT NEW.source_id AS source_id UNION SELECT source_id FROM main.source_members WHERE rowid=NEW.rowid';
const newSource='NEW.source_id NOT IN cx_text_sources';
const oldSource='OLD.source_id NOT IN cx_text_sources';
// Resolve changed works to their final source memberships only after all
// writes. The source triggers above also cover any former memberships.
// Inspect work JSON only after SQLite accepts the row. Tag replacement
// needs the earlier rowid owner, so observe it before the change.
function rememberText(table,action,ids,when='1'){
  return `CREATE TEMP TRIGGER IF NOT EXISTS cx_text_works_${table}_${action}
    ${table==='works'?'AFTER':'BEFORE'} ${action} ON main.${table}
    WHEN ((SELECT dirty FROM cx_projection_changes) & ${text})=0 AND (${when})
    BEGIN
      INSERT INTO cx_text_works SELECT work_id FROM (${ids}) WHERE work_id IS NOT NULL AND work_id NOT IN cx_text_works;
      UPDATE cx_projection_changes SET dirty=dirty | ${text}
        WHERE (SELECT count(*) FROM cx_text_works)>${sourceLimit};
    END;`;
}
const incomingTag='SELECT NEW.work_id AS work_id UNION SELECT work_id FROM main.work_tags WHERE rowid=NEW.rowid';
// A new work changes all-work results and its actual sources. Record the
// ID only on INSERT success: an ordinary UPSERT can take the update path.
// Explicit rowid replacement may silently remove a different work.
const displacedWork=mark(text|totalLinks,'works','INSERT',
  'EXISTS(SELECT 1 FROM main.works WHERE rowid=NEW.rowid AND id IS NOT NEW.id)','BEFORE');
const search=`CREATE TEMP TABLE IF NOT EXISTS cx_text_sources(source_id TEXT NOT NULL PRIMARY KEY);
  CREATE TEMP TABLE IF NOT EXISTS cx_text_works(work_id TEXT NOT NULL PRIMARY KEY);
  DELETE FROM cx_text_sources; DELETE FROM cx_text_works;`+
  rememberSources('INSERT',incoming,newSource+' OR EXISTS(SELECT 1 FROM main.source_members WHERE rowid=NEW.rowid AND source_id NOT IN cx_text_sources)')+
  rememberSources('DELETE','SELECT OLD.source_id AS source_id',oldSource)+
  rememberSources(memberUpdate,incoming+' UNION SELECT OLD.source_id',
    `(${changedMember}) AND (${newSource} OR ${oldSource} OR NEW.rowid<>OLD.rowid)`)+
  rememberText('works','INSERT','SELECT NEW.id AS work_id')+
  rememberText('work_tags','INSERT',incomingTag)+
  rememberText('work_tags','DELETE','SELECT OLD.work_id AS work_id')+
  rememberText('work_tags','UPDATE',incomingTag+' UNION SELECT OLD.work_id')+
  rows(text,'source_creator_profiles')+mark(text,'works','UPDATE OF id','NEW.id IS NOT OLD.id')+
  rememberText('works','UPDATE','SELECT NEW.id AS work_id',`NEW.title IS NOT OLD.title OR
    (NEW.body IS NOT OLD.body AND
      json_extract(NEW.body,${paths}) IS NOT json_extract(OLD.body,${paths}))`);

// Keep the first pre-change total per work, including any work displaced
// by SQLite REPLACE (implicit deletes may not invoke DELETE triggers).
export const summaryLimit=128;
function remember(table,action,keys) {
  return `CREATE TEMP TRIGGER IF NOT EXISTS cx_projection_bytes_${table}_${action.split(' ')[0]}
    BEFORE ${action} ON main.${table}
    WHEN ((SELECT dirty FROM cx_projection_changes) & ${counts})=0
    BEGIN
      INSERT INTO cx_projection_media
        SELECT w.id,${observedMediaBytes} FROM (${keys}) w
        WHERE NOT EXISTS(SELECT 1 FROM cx_projection_media prior WHERE prior.id=w.id);
      UPDATE cx_projection_changes SET dirty=dirty | ${counts}
        WHERE (SELECT count(*) FROM cx_projection_media)>${summaryLimit};
    END;\n`;
}
// JSON does not contribute media bytes. Even a new JSON file may replace
// registered media, so filter its previous owners independently.
const nonJson="lower(relative_path) NOT LIKE '%.json'";
const owner=ref=>`SELECT ${ref}.work_id AS id WHERE lower(${ref}.relative_path) NOT LIKE '%.json'`;
const newOwners=`${owner('NEW')} UNION SELECT work_id FROM media_files
  WHERE (id=NEW.id OR relative_path=NEW.relative_path OR rowid=NEW.rowid) AND ${nonJson}`;
const newAssets=`SELECT work_id AS id FROM media_files WHERE (id=NEW.id OR
  id=(SELECT id FROM archive_assets WHERE rowid=NEW.rowid)) AND ${nonJson}`;
const oldAsset=`SELECT work_id AS id FROM media_files WHERE id=OLD.id AND ${nonJson}`;
const visibility=rows(counts|membership,'removed_work_records')+
  mark(counts|membership,'works','UPDATE OF id,body',`NEW.id IS NOT OLD.id OR (NEW.body IS NOT OLD.body AND
    coalesce(json_extract(NEW.body,'$.readHidden'),0) IS NOT coalesce(json_extract(OLD.body,'$.readHidden'),0))`);
const types=mark(membership,'works','UPDATE OF body',`NEW.body IS NOT OLD.body AND
  json_extract(NEW.body,'$.type') IS NOT json_extract(OLD.body,'$.type')`);
// Keep observing credits even if many unrelated edits have exhausted
// the text tracker. In that case the affected source set is unknown.
const creditChanges=rows(credits,'source_creator_profiles')+
  mark(credits,'works','UPDATE OF body',`NEW.body IS NOT OLD.body AND
    json_extract(NEW.body,'$.author','$.coAuthors') IS NOT json_extract(OLD.body,'$.author','$.coAuthors')`);
// Changing one folder's order must not discard an unrelated author's
// entire list. Keep the affected source keys in the same transaction as
// the order changes. Overflow conservatively retires every ordered view.
const positions=`CREATE TEMP TABLE IF NOT EXISTS cx_projection_order(source_id TEXT PRIMARY KEY);
  DELETE FROM cx_projection_order;
  CREATE TEMP TRIGGER IF NOT EXISTS cx_projection_order_change
  AFTER UPDATE OF position,order_generation ON main.source_members
  WHEN ((SELECT dirty FROM cx_projection_changes) & ${ordering|membership})=0
    AND (NEW.position,NEW.order_generation) IS NOT (OLD.position,OLD.order_generation)
    AND NOT EXISTS(SELECT 1 FROM cx_projection_order WHERE source_id=NEW.source_id)
  BEGIN
    INSERT INTO cx_projection_order VALUES(NEW.source_id);
    UPDATE cx_projection_changes SET dirty=dirty | ${ordering} WHERE (SELECT count(*) FROM cx_projection_order)>64;
  END;`;
// Keep in sync with sourceStateSql. Timestamp-only edits do not affect the predicate.
const statusFields="'$.remoteState','$.sourceStatus.state','$.sourceAttempt.state'";
const verdicts=mark(verdict,'works','UPDATE OF body',`NEW.body IS NOT OLD.body AND
  json_extract(NEW.body,${statusFields}) IS NOT json_extract(OLD.body,${statusFields})`);
// Count new works separately. For an existing visible total favorite
// one additional folder cannot change the collection union. Invalidate
// that folder alone. Explicit rowid replacement can displace another
// source without a DELETE trigger, so it always forces a full check.
// Observed media sizes are non-negative. Reserve -1 for a previously
// absent work even if its first registered size is zero.
const unrelated=16384;
const appends=`
  CREATE TEMP TRIGGER IF NOT EXISTS cx_summary_added AFTER INSERT ON main.works
  WHEN ((SELECT dirty FROM cx_projection_changes) & ${counts})=0
  BEGIN
    UPDATE cx_projection_changes SET dirty=dirty | ${counts}
      WHERE EXISTS(SELECT 1 FROM cx_projection_media WHERE id=NEW.id)
      OR (SELECT count(*) FROM cx_projection_media)>=${summaryLimit}
      OR instr(NEW.id,char(0))>0;
    INSERT INTO cx_projection_media SELECT NEW.id,-1
      WHERE ((SELECT dirty FROM cx_projection_changes) & ${counts})=0;
  END;`+
  mark(unrelated,'source_members','INSERT',
    'EXISTS(SELECT 1 FROM main.source_members WHERE rowid=NEW.rowid)','BEFORE')+
  // Keep the visibility predicate in sync with catalogue.visibleRecord.
  `CREATE TEMP TRIGGER IF NOT EXISTS cx_summary_added_link AFTER INSERT ON main.source_members
    WHEN ((SELECT dirty FROM cx_projection_changes) & ${counts|unrelated})=0 AND
      NOT EXISTS(SELECT 1 FROM cx_projection_media WHERE id=NEW.work_id AND bytes=-1)
    BEGIN
      UPDATE cx_projection_changes SET dirty=dirty | ${unrelated} WHERE
        NEW.source_id NOT GLOB 'folder:*' OR instr(NEW.source_id,char(0))<>0 OR
        length(NEW.source_id) NOT BETWEEN 8 AND 47 OR substr(NEW.source_id,8) GLOB '*[^0-9]*' OR
        EXISTS(SELECT 1 FROM cx_summary_folders WHERE source<>NEW.source_id) OR
        (SELECT count(*) FROM cx_summary_folders)>=${summaryLimit} OR
        NOT EXISTS(SELECT 1 FROM main.source_members m CROSS JOIN main.works w INDEXED BY catalogue_text_fields ON w.id=m.work_id
          WHERE m.work_id=NEW.work_id AND m.source_id='total' AND coalesce(json_extract(w.body,'$.readHidden'),0)=0
          AND NOT EXISTS(SELECT 1 FROM main.removed_work_records r WHERE r.work_id=w.id));
      INSERT INTO cx_summary_folders SELECT NEW.source_id
        WHERE ((SELECT dirty FROM cx_projection_changes) & ${unrelated})=0;
    END;`+
  mark(unrelated,'source_members','DELETE')+
  mark(unrelated,'source_members',memberUpdate,changedMember);
const summaryTable=`CREATE TEMP TABLE IF NOT EXISTS cx_projection_media(id TEXT PRIMARY KEY, bytes REAL NOT NULL) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS cx_summary_folders(source TEXT NOT NULL);
    DELETE FROM cx_summary_folders;
    DELETE FROM cx_projection_media;`;
const summary=appends+
  remember('media_files','INSERT',newOwners)+
  remember('media_files','DELETE',owner('OLD'))+
  remember('media_files','UPDATE OF id,work_id,relative_path,size,rowid,_rowid_,oid',
    newOwners+' UNION '+owner('OLD'))+
  remember('archive_assets','INSERT',newAssets)+
  remember('archive_assets','DELETE',oldAsset)+
  remember('archive_assets','UPDATE OF id,kind,rowid,_rowid_,oid',newAssets+' UNION '+oldAsset);

// These bits are only refresh hints for a negotiated read channel. Keep
// them separate from the flags that invalidate local query projections.
export const domains={content:32,membership:64,media:128,queue:256,verification:512};
const {content:C,membership:M,media:F,queue:Q,verification:S}=domains;
const allDomains=C|M|F|Q|S;
const sourceFields="'$.remoteState','$.sourceStatus','$.sourceAttempt'";
const notices=mark(allDomains,'works','INSERT')+mark(allDomains,'works','DELETE')+
  mark(allDomains,'works','UPDATE OF id,rowid,_rowid_,oid','NEW.id IS NOT OLD.id OR NEW.rowid<>OLD.rowid')+
  mark(M,'works','UPDATE OF body',`coalesce(json_extract(NEW.body,'$.readHidden'),0)
    IS NOT coalesce(json_extract(OLD.body,'$.readHidden'),0)`)+
  mark(S,'works','UPDATE OF body',`json_extract(NEW.body,${sourceFields}) IS NOT json_extract(OLD.body,${sourceFields})`)+
  mark(C,'works','UPDATE OF title,body',`NEW.title IS NOT OLD.title OR
    json_remove(NEW.body,${sourceFields},'$.readHidden') IS NOT json_remove(OLD.body,${sourceFields},'$.readHidden')`)+
  rows(C,'source_creator_profiles')+rows(C,'work_tags')+rows(C,'source_audio_hints')+
  rows(M,'source_members')+rows(M,'removed_work_records')+
  rows(M,'read_sources',`(NEW.rowid,NEW.source_id,NEW.uid,NEW.name,NEW.added,NEW.missing)
    IS NOT (OLD.rowid,OLD.source_id,OLD.uid,OLD.name,OLD.added,OLD.missing)`)+
  rows(F,'archive_assets')+rows(F,'media_files')+rows(F,'maintenance_file_state')+
  mark(F,'file_commits','INSERT',"NEW.stage='registered'")+
  mark(F,'file_commits','DELETE',"OLD.stage='registered'")+
  mark(F,'file_commits','UPDATE',"NEW.stage='registered' OR OLD.stage='registered'")+
  rows(Q,'download_jobs','(NEW.id,NEW.work_id,NEW.state) IS NOT (OLD.id,OLD.work_id,OLD.state)')+
  rows(Q,'download_manifests','NEW.body IS NOT OLD.body OR NEW.hidden IS NOT OLD.hidden')+
  rows(Q,'download_options')+rows(Q,'download_batches')+rows(Q,'download_batch_items');

// Only while an unpinned membership scan is active. AFTER INSERT skips
// position-only UPSERTs. A rowid collision can evict a second key without
// a DELETE trigger, so fence it before writing. Empty means no continuation.
// Savepoint rollback restores the minimum. Retained connections keep no
// extra per-row triggers after this transaction.
const watchMembers=`
  CREATE TEMP TABLE cx_member_min(first TEXT);
  INSERT INTO cx_member_min VALUES(NULL);
  CREATE TEMP TRIGGER cx_member_min_insert AFTER INSERT ON main.source_members
  BEGIN UPDATE cx_member_min SET first=NEW.work_id WHERE first IS NULL OR NEW.work_id<first; END;
  CREATE TEMP TRIGGER cx_member_min_replace BEFORE INSERT ON main.source_members
  WHEN EXISTS(SELECT 1 FROM main.source_members WHERE rowid=NEW.rowid)
  BEGIN UPDATE cx_member_min SET first=''; END;
  CREATE TEMP TRIGGER cx_member_min_move AFTER UPDATE OF source_id,work_id,rowid,_rowid_,oid ON main.source_members
  WHEN OLD.source_id IS NOT NEW.source_id OR OLD.work_id IS NOT NEW.work_id OR OLD.rowid<>NEW.rowid
  BEGIN UPDATE cx_member_min SET first='' WHERE first IS NOT ''; END;
  CREATE TEMP TRIGGER cx_member_min_remove AFTER DELETE ON main.source_members
  BEGIN UPDATE cx_member_min SET first='' WHERE first IS NOT ''; END;`;
const stopWatching=`DROP TRIGGER temp.cx_member_min_insert; DROP TRIGGER temp.cx_member_min_replace;
  DROP TRIGGER temp.cx_member_min_move; DROP TRIGGER temp.cx_member_min_remove; DROP TABLE temp.cx_member_min;`;
export function observeMemberInserts(db){
  db.exec(watchMembers);
  return ()=>{
    const {first}=db.prepare('SELECT first FROM temp.cx_member_min').get();
    db.exec(stopWatching);
    return first;
  };
}

// Only these two groups contain trigger declarations alone. Check the live
// temp schema in this transaction, even after a previous successful setup.
// A rollback or a dropped trigger must force registration again.
const connections=new WeakSet();
function conditionalTriggers(sql) {
  const names=Array.from(sql.matchAll(/CREATE TEMP TRIGGER IF NOT EXISTS (cx_\w+)/g),m=>m[1]);
  return present=>present&&names.length&&names.every(n=>present.has(n))?'':sql;
}
const bytesTriggers=conditionalTriggers(summary);
const versionTriggers=conditionalTriggers(notices);
export function observeProjections(db,trackText,trackCounts,view,notify=false,watch=false) {
  if (!trackText && !trackCounts && !view && !notify) return;
  // Inactive bits suppress previously installed triggers on persistent writers.
  const ignore=(trackText?0:text)|(trackCounts?0:counts)|(view?0:membership)|
    (view?.watchTotal?0:totalLinks)|(view?.watchCredits?0:credits)|(view?.ordered?0:ordering)|(view?.filtered?0:verdict)|(notify?0:allDomains);
  let present;
  if(trackCounts||notify){
    if(connections.has(db)){
      const triggers=db.prepare("SELECT name FROM temp.sqlite_schema WHERE type='trigger'");
      triggers.setReturnArrays(true);
      present=new Set(triggers.all().map(row=>row[0]));
    }else connections.add(db);
  }
  db.exec(common+(trackText||view?.watchTotal?displacedWork:'')+
    (trackText?search:'')+(trackCounts||view?visibility:'')+(trackCounts?summaryTable+bytesTriggers(present):'')+
    (view?types:'')+(view?.watchTotal?totalMembership:'')+(view?.watchCredits?creditChanges:'')+(view?.ordered?positions:'')+(view?.filtered?verdicts:'')+
    (notify?versionTriggers(present):'')+'UPDATE cx_projection_changes SET dirty='+ignore+' WHERE dirty<>'+ignore);
  const stop=watch&&trackText?observeMemberInserts(db):null;
  return () => {
    const firstMember=stop?.();
    const {dirty}=db.prepare('SELECT dirty FROM temp.cx_projection_changes').get();
    const result={domains:dirty&allDomains,links:!!(dirty&links),totalLinks:!!(dirty&totalLinks),text:!!(dirty&text),counts:!!(dirty&counts),media:[],membership:!!(dirty&membership),
      order:!!(dirty&ordering),verdict:!!(dirty&verdict),credits:!!(dirty&credits)};
    if(!result.text){
      // BEFORE INSERT also sees a reread that only updates position via
      // UPSERT. Trust the attempted sources only when an AFTER trigger
      // recorded a real link change. Otherwise resolve every edited work
      // against its final sources, even one seen by the BEFORE trigger.
      const keys=db.prepare(`${result.links?'SELECT source_id FROM temp.cx_text_sources UNION ALL':''}
        SELECT '' AS source_id WHERE EXISTS(SELECT 1 FROM temp.cx_text_works)
        UNION ALL SELECT DISTINCT m.source_id FROM temp.cx_text_works w
          CROSS JOIN main.source_members m INDEXED BY catalogue_work_sources ON m.work_id=w.work_id
          ${result.links?'WHERE m.source_id NOT IN temp.cx_text_sources':''}
        LIMIT ${sourceLimit+1}`).all();
      if(keys.length>sourceLimit)result.text=true;
      else {
        result.textSources=keys.map(row=>row.source_id);
        // Include edits and tag changes in the same transaction, not only
        // the new IDs. A gap or a global invalidation has no usable bound.
        if((dirty&inserted)||firstMember){
          const first=db.prepare('SELECT work_id FROM temp.cx_text_works ORDER BY work_id LIMIT 1').get()?.work_id;
          if(dirty&inserted)result.firstChanged=first;
          if(firstMember)result.firstMember=first!==undefined&&first<firstMember?first:firstMember;
        }
      }
    }
    if(view?.ordered&&!result.order)
      result.orderSources=db.prepare('SELECT source_id FROM temp.cx_projection_order').all().map(row=>row.source_id);
    if (!result.counts) {
      const rows=db.prepare(`SELECT w.id,w.bytes,${observedMediaBytes} AS current FROM temp.cx_projection_media w`).all();
      if (rows.some(r=>!Number.isSafeInteger(r.bytes)||!Number.isSafeInteger(r.current))) result.counts=true;
      else result.media=rows.filter(r=>r.bytes!==r.current);
    }
    if(trackCounts&&result.links&&!result.counts&&!(dirty&unrelated)){
      const group=db.prepare('SELECT min(source) source,count(*) n FROM temp.cx_summary_folders').get();
      if(group.n)result.folder=group;
    }
    // Preserve full invalidation for every other consumer of the counts bit.
    if(dirty&inserted){
      result.appended=!result.counts&&!(dirty&unrelated);
      result.counts=true;
    }
    return result;
  };
}
