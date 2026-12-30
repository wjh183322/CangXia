// Only derived data lives on the side volume. The source tables, ordered
// membership, and definitions used for direct searches stay authoritative.
import assert from 'node:assert/strict';
import {indexOperations as catalogue} from './catalogue.mjs';
import {createBitmapTables,maintainText} from './catalogue-bitmap.mjs';
import {witness} from './catalogue-integrity.mjs';

const order='generation DESC,position,work,ordinal';
const reverse='generation,position DESC,work DESC,ordinal DESC';
export function initialize(side){
  createBitmapTables(side);
  side.exec(`CREATE TABLE snapshot(library TEXT NOT NULL,stamp TEXT NOT NULL${witness('snapshot')}) STRICT;
    CREATE TABLE docs(slot INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,body BLOB NOT NULL${witness('docs')}) STRICT;
    CREATE TABLE names(work TEXT,ref ANY${witness('names')},PRIMARY KEY(work,ref)) STRICT, WITHOUT ROWID;
    CREATE INDEX by_ref ON names(ref,work);
    CREATE TABLE credits(work TEXT,ordinal INTEGER,author TEXT NOT NULL,label TEXT NOT NULL,
      words BLOB NOT NULL,generation INTEGER NOT NULL,position INTEGER NOT NULL${witness('credits')},
      PRIMARY KEY(work,ordinal)) STRICT, WITHOUT ROWID;
    CREATE INDEX by_author ON credits(author,${order});
    CREATE TABLE choices(author TEXT PRIMARY KEY,label TEXT NOT NULL,words BLOB NOT NULL,
      generation INTEGER NOT NULL,position INTEGER NOT NULL,work TEXT NOT NULL,ordinal INTEGER NOT NULL${witness('choices')}) STRICT;
    CREATE INDEX display_order ON choices(${order});
    CREATE TABLE building(library TEXT,stamp TEXT,mode TEXT,cursor TEXT,finished INTEGER,
      ref ANY,member TEXT,expanded INTEGER${witness('building')}) STRICT;
    CREATE TABLE todo(id TEXT PRIMARY KEY${witness('todo')}) STRICT, WITHOUT ROWID;
    CREATE TABLE affected(author TEXT PRIMARY KEY${witness('affected')}) STRICT, WITHOUT ROWID;`);
}

export function projector(db,side){
  catalogue.installFunctions(db);
  const work=db.prepare(`SELECT ${catalogue.searchText} AS text,${catalogue.visibleRecord} AS visible,
    m.order_generation,m.position FROM works w JOIN source_members m ON w.id=m.work_id
    WHERE m.source_id='total' AND w.id=?`);
  work.setReadBigInts(true);
  // The text index reads catalogue_people. The author list uses the work
  // directly. Record dependencies from BOTH, including unresolved aliases.
  // Dependency-only rows need both aliases, never a resolved profile.
  const people=db.prepare(`SELECT ordinal,p.person,
    CASE WHEN ordinal<0 THEN NULL ELSE ${catalogue.profileForPerson} END AS profile,
    'uid:'||json_extract(p.person,'$.uid') AS uid,
    nullif(json_extract(p.person,'$.secUid'),'') AS secondary
    FROM (
      SELECT 0 AS ordinal,coalesce(json_extract(body,'$.author'),'{}') AS person FROM works WHERE id=?1
      UNION ALL SELECT j.key+1,j.value FROM works w,json_each(coalesce(json_extract(w.body,'$.coAuthors'),'[]')) j WHERE w.id=?1
      UNION ALL SELECT -1,person FROM catalogue_people WHERE work_id=?1
    ) p`);
  people.setReadBigInts(true);
  const mark=side.prepare('INSERT OR IGNORE INTO affected SELECT author FROM credits WHERE work=?');
  const del=['credits','names'].map(name=>side.prepare('DELETE FROM '+name+' WHERE work=?'));
  const text=maintainText(side);
  const addRef=side.prepare('INSERT OR IGNORE INTO names VALUES (?,?)');
  const add=side.prepare('INSERT INTO credits VALUES (?,?,?,?,?,?,?)');
  const removeChoice=side.prepare('DELETE FROM choices WHERE author=?');
  const choice=side.prepare(`INSERT INTO choices
    SELECT first.author,last.label,last.words,first.generation,first.position,first.work,first.ordinal FROM
      (SELECT * FROM credits WHERE author=? ORDER BY ${order} LIMIT 1) first CROSS JOIN
      (SELECT label,words FROM credits WHERE author=? ORDER BY ${reverse} LIMIT 1) last`);
  // Re-reading the same work still consumes its durable ticket. Compare
  // settled dependencies and ordered credits before invalidating authors.
  // Oversized prior lists use the old streaming rewrite, not an unbounded map.
  const oldCredits=side.prepare('SELECT * FROM credits WHERE work=? LIMIT 65');
  const oldRefs=side.prepare('SELECT ref FROM names WHERE work=? LIMIT 257');
  for(const stmt of [oldCredits,oldRefs])stmt.setReadBigInts(true);
  const affected=side.prepare('INSERT OR IGNORE INTO affected VALUES(?)');
  const dropCredit=side.prepare('DELETE FROM credits WHERE work=? AND ordinal=?');
  const dropRef=side.prepare('DELETE FROM names WHERE work=? AND ref=?');
  // In the STRICT ANY column, numeric 42 and 42.0 compare equal while
  // string "42" is a separate dependency. Bind the original SQL value.
  const key=ref=>Number.isInteger(ref)?BigInt(ref):ref;
  const position=db.prepare("SELECT order_generation,position FROM source_members WHERE source_id='total' AND work_id=?");
  position.setReadBigInts(true);
  const stored=side.prepare('SELECT 1 FROM docs WHERE id=?');
  const move=side.prepare('UPDATE credits SET generation=?,position=? WHERE work=? AND (generation,position) IS NOT (?,?)');
  function reorder(id){
    const row=position.get(id);
    if(!row||!stored.get(id))return false;
    const {order_generation:g,position:p}=row;
    if(move.run(g,p,id,g,p).changes)mark.run(id);
    return true;
  }
  function project(id,rebuild){
    const row=work.get(id);
    let credits,refs=rebuild?new Map():undefined;
    if(!rebuild&&row){
      const previous=oldCredits.all(id),names=oldRefs.all(id);
      if(previous.length<=64&&names.length<=256){
        credits=new Map(previous.map(r=>[r.ordinal,r]));
        refs=new Map(names.map(r=>[key(r.ref),r.ref]));
      }
    }
    if(!rebuild&&!credits){
      mark.run(id);
      for(const stmt of del)stmt.run(id);
    }
    if(!row){
      text(id);
      return;
    }
    const folded=catalogue.foldText(row.text);
    assert.ok(folded.isWellFormed());
    text(id,Buffer.from(folded),rebuild);
    function retire(old){
      dropCredit.run(id,old.ordinal);
      affected.run(old.author);
    }
    for(const person of people.iterate({'?1':id})){
      for(const ref of [person.uid,person.secondary]){
        if(ref===null)continue;
        // Both input streams can name the same dependency. Mark a prior
        // key as retained without losing it on the first occurrence.
        const k=refs&&key(ref);
        if(refs?.has(k))refs.set(k,undefined);
        else{
          addRef.run(id,ref);
          // In a rebuild the two streams often contain the same keys.
          // Oversized or excess references still reach the unique index.
          if(rebuild&&refs.size<256&&(typeof k!=='string'||k.length<=256))refs.set(k,undefined);
        }
      }
      if(!row.visible||person.ordinal<0)continue;
      const info=catalogue.authorChoice(person.person,person.profile);
      if(!info)continue;
      const words=Buffer.from(info.search),old=credits?.get(person.ordinal);
      if(old){
        credits.delete(person.ordinal);
        if(old.author===info.id&&old.label===info.label&&old.generation===row.order_generation&&
            old.position===row.position&&words.equals(old.words))continue;
        retire(old);
      }
      add.run(id,person.ordinal,info.id,info.label,words,row.order_generation,row.position);
      if(credits)affected.run(info.id);
    }
    if(!credits)mark.run(id);
    else{
      for(const old of credits.values())retire(old);
      for(const ref of refs.values())if(ref!==undefined)dropRef.run(id,ref);
    }
  }
  // Aggregate each identity once after the work rows settle. Its ticket
  // must survive a restart between the last work and the final ranking.
  const authors=side.prepare('SELECT author FROM affected ORDER BY author LIMIT ?');
  const retire=side.prepare('DELETE FROM affected WHERE author=?');
  return {project,reorder,finish(limit){
    const batch=authors.all(limit);
    for(const {author} of batch){
      removeChoice.run(author);
      choice.run(author,author);
      retire.run(author);
    }
    return batch.length;
  }};
}
