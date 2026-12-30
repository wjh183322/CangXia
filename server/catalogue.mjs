import {textSource} from './catalogue-revisions.mjs';
import {CURRENT_SCHEMA} from './library.mjs';
import {INDEX_SCHEMA} from './catalogue-ledger.mjs';
import {sourceStateSql as srcState,hasMedia,hasAudio,hasVisualMedia,mediaBytes,checking,complete,savedStatus,installDownloadStatus} from './download-resources.mjs';
import {mediaList,displayCover} from './media.mjs';
import { createHmac } from 'node:crypto';
import {
  creatorIndex,
  creatorKey,
  matchesCreator,
  normalizeCreator,
  withCreatorProfile
} from '../shared/creators.mjs';
import { contentHash } from '../shared/content-hash.mjs';
import { failure } from './service-error.mjs';
import { readWorkDetail } from './read-sources.mjs';

const invalid = () => failure(400, 'INVALID_CATALOGUE', '资料库查询参数无效。');
const expired = () => failure(409, 'CATALOGUE_CHANGED', '资料库或选择范围已变化，请重新核对选择。');
const pageSize = 20;
const memberOrder = 'm.order_generation DESC,m.position,m.work_id';
const libraryEdgeLimit = 256;
const libraryOrder = 'm.position IS NULL,m.order_generation DESC,m.position,w.rowid';
const idPattern = /^\d{1,40}$/;
function value(input, max = 256) {
  if (typeof input !== 'string' || input.length > max) throw invalid();
  return input;
}
function option(input, options) {
  if (!options.includes(input)) throw invalid();
  return input;
}
function strings(input, max = 100) {
  if (!Array.isArray(input) || input.length > max) throw invalid();
  return [...new Set(input.map((x) => value(x)))];
}
function scopeOptions(input) {
  const { source = 'total', sort = 'original', filter = {} } = input;
  if (
    !['total', 'all', 'media', 'empty','maintenance','library','library-collections','library-authors'].includes(source) &&
    !(
      typeof source === 'string' &&
      /^(?:folder:\d{1,40}|author:[A-Za-z0-9_-]{1,240}|media-folder:\d{1,40})$/.test(source)
    )
  )
    throw invalid();
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw invalid();
  return {
    source,
    sort: option(sort, ['original', 'size-asc', 'size-desc']),
    filter: {
      query: value(filter.query ?? '')
        .trim()
        .toLocaleLowerCase(),
      type: option(filter.type ?? 'all', ['all', 'images', 'video']),
      author: value(filter.author ?? ''),
      tags: strings(filter.tags ?? []),
      tagMode: option(filter.tagMode ?? 'any', ['all', 'any']),
      localTags: strings(filter.localTags ?? []),
      localTagMode: option(filter.localTagMode ?? 'any', ['all', 'any']),
      source: option(filter.source ?? 'all', ['all', 'available', 'unavailable', 'unchecked', 'unknown']),
      content: option(filter.content ?? 'all', ['all', 'records', 'files', 'partial']),
      downloaded: option(filter.downloaded ?? 'all', ['all', 'complete', 'unsaved', 'missing', 'checking'])
    }
  };
}
export const catalogueRevision = (db) =>
  db.prepare('SELECT revision FROM catalogue_version WHERE id=1').get().revision;
function pageNumber(input) {
  if (!Number.isSafeInteger(input) || input < 1 || input > 1e8) throw invalid();
  return input;
}
const bytes = mediaBytes;
const notHidden = "coalesce(json_extract(w.body,'$.readHidden'),0)=0";
export const visibleRecord = `(${notHidden} AND NOT EXISTS(SELECT 1 FROM removed_work_records r WHERE r.work_id=w.id))`;
const libraryRecord = `(${visibleRecord} OR ${hasMedia})`;
const collections = "(s.source_id='total' OR s.source_id LIKE 'folder:%')";
const authors = "s.source_id LIKE 'author:%'";
const memberOf = predicate => `EXISTS(SELECT 1 FROM source_members s WHERE s.work_id=w.id AND ${predicate})`;
// One row per work for the library, then one per visible membership for
// the sidebar. Reuse the same media bytes, even when the work occurs in
// several folders. Empty or newly added sources still use readState's lookup.
export function librarySummary(db,revision=catalogueRevision(db)) {
  const sources=new Map();
  const cache=dbSearches.get(db);
  const key=cache?.counts&&sourceStatsKey(cache,revision,'total',false);
  const prime=key!==undefined&&!cache.counts.has(key);
  // A positive code still means a total favorite in the existing summary.
  // Keep unfamiliar types in the total without counting them as media kinds.
  const member=memberOf("s.source_id='total'");
  const favorite=prime?`CASE WHEN ${member} THEN CASE json_extract(w.body,'$.type')
    WHEN 'video' THEN 2 WHEN 'images' THEN 3 ELSE 1 END ELSE 0 END`:member;
  let count,value,stats;
  // For sparse folders keep indexed lookups. Stop counting once the
  // number of memberships exceeds a tenth of the materialized works.
  // Unary + keeps the IN test a filter after the work_id lookup. Probing
  // the composite index once per work *per source* is much more expensive.
  const rows=db.prepare(`WITH catalogue AS MATERIALIZED (
    SELECT w.id, ${visibleRecord} AS visible, ${bytes} AS bytes,
      ${favorite} AS favorite FROM works w${prime?' INDEXED BY catalogue_text_fields':''}
  ), active AS MATERIALIZED (
    SELECT r.source_id FROM read_sources r
    WHERE r.uid=coalesce((SELECT uid FROM source_account WHERE singleton=1),'')
      AND (r.added OR r.source_id NOT GLOB 'author:*')
      AND r.source_id<>'total'
  )
  SELECT NULL AS source_id, count(*) AS total, count(bytes) AS mediaCount, coalesce(sum(bytes),0) AS bytes,
    count(*) FILTER(WHERE visible AND favorite) AS favorites,
    ${prime?`count(*) FILTER(WHERE visible AND favorite=2) AS videos,
      count(*) FILTER(WHERE visible AND favorite=3) AS images`:'NULL, NULL'},
    count(*) FILTER(WHERE visible AND (favorite OR ${memberOf("s.source_id LIKE 'folder:%'")})) AS collections,
    count(*) FILTER(WHERE visible AND ${memberOf(authors)}) AS authors
    FROM catalogue w WHERE visible OR bytes IS NOT NULL
  UNION ALL
  SELECT s.source_id, count(*), count(bytes), NULL, NULL, NULL, NULL, NULL, NULL
    FROM catalogue w CROSS JOIN source_members s ON s.work_id=w.id
    WHERE EXISTS(SELECT 1 FROM active a CROSS JOIN source_members m ON m.source_id=a.source_id
      LIMIT 1 OFFSET (SELECT count(*)/10 FROM catalogue))
      AND visible AND s.source_id<>'total' AND +s.source_id IN active
    GROUP BY s.source_id`);
  for(const row of rows.iterate()){
    if(row.source_id===null){
      count=row.favorites;
      if(prime)stats={total:count,videos:row.videos,images:row.images};
      value={counts:{all:row.total,collection:row.collections,author:row.authors},bytes:row.bytes,mediaCount:row.mediaCount};
    }else sources.set(row.source_id,{savedCount:row.total,mediaCount:row.mediaCount});
  }
  if(stats)rememberCount(cache.counts,key,stats);
  const physical=db.prepare('SELECT count(*) n FROM works').get().n;
  const typed=key!==undefined?cache.counts.get(key):null;
  const category=typed&&{...typed,epoch:cache.viewRevision?.(revision,{typeEpoch:true})};
  return {count,value,sources,physical,category};
}
// The one folder flagged by the writer is recounted in readState.
// Other existing works may only change media. A starting size of -1 identifies
// an insert, for which we also require exactly one visible membership
// in total favorites or a user folder.
export function updateSummaryMedia(db,cache,batch) {
  if (!batch) return;
  const {rows:changes,folder}=batch;
  const rows=db.prepare(`SELECT w.id,${visibleRecord} AS visible FROM json_each(?) ids
    CROSS JOIN works w ON w.id=ids.value`).all(JSON.stringify([...changes.keys()]));
  if (rows.length!==changes.size) return;
  const value={...cache.value,counts:{...cache.value.counts}};
  // INSERT OR REPLACE can displace an old ID or an old rowid. Unless
  // every distinct inserted ID increased the row count, discard the batch.
  let added=0;
  for(const {bytes} of changes.values())if(bytes===-1)added++;
  let count=cache.count,category=cache.category;
  let video=0,images=0,kinds;
  const physical=cache.physical+added;
  if(added&&db.prepare('SELECT count(*) n FROM works').get().n!==physical)return;
  const sources=new Map(cache.sources);
  // Discard the affected count before applying media changes so neither
  // the new link nor a concurrent registration can count the same file twice.
  if(folder)sources.delete(folder);
  const memberships=db.prepare('SELECT source_id FROM source_members WHERE work_id=?');
  for(const {id,visible} of rows) {
    const {bytes,current}=changes.get(id);
    const fresh=bytes===-1;
    if(fresh){
      if(!visible)return;
      value.counts.all++;
      value.counts.collection++;
    }
    value.bytes+=current-(fresh?0:bytes);
    if (!Number.isSafeInteger(value.bytes)||value.bytes<0) return;
    const difference=Number(current>0)-Number(bytes>0);
    if (!difference&&!fresh) continue;
    value.mediaCount+=difference;
    if (!visible) {
      value.counts.all+=difference;
      continue;
    }
    let matched=false;
    for(const {source_id} of memberships.iterate(id)) {
      if(fresh){
        if(matched)return;
        if(source_id==='total'){
          count++;
          kinds??=db.prepare(`SELECT CASE json_extract(body,'$.type')
            WHEN 'video' THEN 1 WHEN 'images' THEN 2 ELSE 0 END AS kind
            FROM works INDEXED BY catalogue_text_fields WHERE id=?`);
          const {kind}=kinds.get(id);
          if(kind===1)video++;
          if(kind===2)images++;
        }else if(!source_id.startsWith('folder:'))return;
        matched=true;
      }
      const old=sources.get(source_id);
      if (!old) continue;
      const mediaCount=old.mediaCount+difference;
      const savedCount=old.savedCount+Number(fresh);
      if (mediaCount<0 || mediaCount>savedCount) return;
      sources.set(source_id,{...old,savedCount,mediaCount});
    }
    if(fresh&&!matched)return;
  }
  if (value.mediaCount<0 || value.mediaCount>value.counts.all) return;
  // An order-only total UPSERT together with the new link can also
  // expire the page key. Prime it while the category evidence is current.
  if(folder||count!==cache.count){
    const search=dbSearches.get(db);
    if(search?.counts){
      const revision=catalogueRevision(db);
      const key=sourceStatsKey(search,revision,'total',false);
      const epoch=search.viewRevision?.(revision,{typeEpoch:true});
      const hit=search.counts.get(key);
      const extend=Number.isSafeInteger(epoch)&&category?.epoch===epoch&&category.total===cache.count;
      // An intervening page may have already counted the new items.
      // A previous type edit needs a fresh count even if the total is unchanged.
      const stats=hit||(extend
        ? {total:count,videos:category.videos+video,images:category.images+images}
        : readSourceStats(db,scopeOptions({})));
      if(stats.total!==count){
        if(hit)search.counts.delete(key);
        return;
      }
      category={...stats,epoch};
      if(!hit)rememberCount(search.counts,key,Object.assign(Object.create(null),stats));
    }
  }
  return {...cache,count,value,sources,physical,category};
}
const profileForPerson = `coalesce(
  (SELECT body FROM source_creator_profiles WHERE id='uid:'||json_extract(p.person,'$.uid')),
  (SELECT body FROM source_creator_profiles WHERE json_extract(body,'$.secUid')=nullif(json_extract(p.person,'$.secUid'),'') LIMIT 1)
)`;
const resolvedPerson = `cx_person(p.person,${profileForPerson})`;
const people = `SELECT ${resolvedPerson} AS person FROM catalogue_people p WHERE p.work_id=w.id`;
function resolvePerson(raw, body) {
  const person = JSON.parse(raw);
  return body ? withCreatorProfile(person, creatorIndex([JSON.parse(body)])) : normalizeCreator(person);
}
function foldText(value) {
  return String(value ?? '').toLocaleLowerCase();
}
// Cache a resolved value only within this scan. A UID alone cannot distinguish
// conflicting profile hints, and two labels for one creator can rank differently.
// Both text and picker scans can keep the raw key as an identical profile.
// Cap each input pair before accounting for the actual retained strings.
function scanPeople(project,entries=new Map()) {
  let remaining=1024*1024;
  return (raw,profile)=>{
    if(typeof raw!=='string'||(profile!==null && typeof profile!=='string'))return project(raw,profile);
    const units=raw.length+(profile?.length??0);
    if(units>512)return project(raw,profile);
    const saved=entries.get(raw);
    if(saved && saved.profile===profile)return saved.value;
    const value=project(raw,profile);
    if(!saved && entries.size<8192){
      const same=profile===raw;
      const cost=same?raw.length:units;
      if(remaining>=cost){
        remaining-=cost;
        entries.set(raw,{profile:same?raw:profile,value});
      }
    }
    return value;
  };
}
function personText(raw,body){
  const {nickname,uniqueId,uid,secUid}=resolveAuthor(raw,body);
  return [nickname,uniqueId,uid,secUid].join(' ');
}
// Keep callbacks independent of the request, projection and DB connection.
// The text revision is checked on every slice, so an identical raw credit
// resolves to the same profile within this scan, including secondary IDs.
function textLookup() {
  const entries=new Map();
  let misses=0;
  return {
    resolve:scanPeople((raw,body)=>{
      misses++;
      return personText(raw,body);
    },entries),
    known:raw=>entries.get(raw)?.value??null,
    // Avoid the extra SQL callback when authors seldom repeat.
    useNext(size){
      const reuse=entries.size>0 && misses*2<=size;
      misses=0;
      return reuse;
    }
  };
}
const noKnownText=raw=>null;
function installFunctions(db, personLookup=personText) {
  installDownloadStatus(db);
  db.function('cx_person', { deterministic: true }, (raw, body) => JSON.stringify(resolvePerson(raw, body)));
  db.function('cx_person_text', { deterministic: true }, personLookup);
  db.function('cx_author', { deterministic: true }, (raw, key) =>
    Number(matchesCreator(JSON.parse(raw), key))
  );
  db.function('cx_lower', { deterministic: true }, foldText);
}
// The expression must match its schema index. NULL falls back to the full field.
const shortField=(sql,limit)=>`CASE WHEN octet_length(${sql})<=${limit} THEN ${sql} END`;
const indexedField=(sql,limit)=>`coalesce(${shortField(sql,limit)},${sql})`;
const mainText="concat_ws(' ',w.title,json_extract(w.body,'$.title'),json_extract(w.body,'$.description'))";
// Three fixed SQL variants, independent of the query and library contents.
const separateHits=new Map();
const metadataChecks=new Map();
// Avoid flattening a computed person through four json_extract calls:
// SQLite otherwise repeats the profile lookup and normalization for each field.
function buildText(lookup, reuse=false) {
  const resolved = `cx_person_text(p.person,${lookup})`;
  const person = reuse ? `coalesce(cx_known_text(p.person),${resolved})` : resolved;
  const people = `SELECT group_concat(${person},' ') FROM catalogue_people p WHERE p.work_id=w.id`;
  // Match the bounded expressions in schema/v26.sql. The first field
  // (w.title) is non-null, so the nested join preserves even empty strings.
  const tags="coalesce(w.body->'$.tags','[]')";
  const body=indexedField(mainText,640);
  const metadata=`(${people}),(SELECT group_concat(value,' ') FROM json_each(${indexedField(tags,192)})),(SELECT group_concat(tag,' ') FROM work_tags WHERE work_id=w.id)`;
  const joined=`concat_ws(' ',${body},${metadata})`;
  const hit=field=>`instr(CAST(${field} AS BLOB),CAST(? AS BLOB))`;
  const other=`concat_ws(' ',${metadata})`;
  metadataChecks.set(joined,other);
  separateHits.set(joined,`CASE WHEN ${hit(other)} THEN 1 ELSE ${hit(body)} END AS hit`);
  return joined;
}
const searchText = buildText(profileForPerson);
const repeatedProfilesText = buildText(profileForPerson,true);
const emptyProfilesText = buildText('NULL');
const textPredicate = `(w.id=? OR instr(cx_lower(${searchText}),?)>0)`;
// A Han or hashtag fragment cannot span a field separator. In standard
// JSON these characters occur literally or as Unicode escapes. Numbers
// alone are unsafe because extracting a JSON number may change its spelling.
const unicodeEscape=Buffer.from('\\u');
function guardLongText(db,lookup,fragment,args,result,expression) {
  const needle=Buffer.from(fragment);
  args.push(needle);
  let release=true;
  db.function('cx_possible_body',bytes=>{
    const possible=Buffer.prototype.indexOf.call(bytes,needle)>=0 || Buffer.prototype.indexOf.call(bytes,unicodeEscape)>=0;
    // node:sqlite passes a private copy of the BLOB. Release its backing
    // store before the next row, without retaining or detaching subviews.
    if(release&&bytes.byteLength===bytes.buffer.byteLength){
      try { bytes.buffer.transfer(0); }
      catch(error) {
        // Keep the ordinary GC path if a runtime supplies non-detachable buffers.
        if(!(error instanceof TypeError)&&error.name!=='DataCloneError')throw error;
        release=false;
      }
    }
    return Number(possible);
  });
  const tags=db.prepare('SELECT 1 FROM work_tags LIMIT 1').get();
  if(tags)args.push(needle);
  // The work may lack a shared nickname or the normalized fallback. If
  // credits rarely repeat, check the same display text as the full scan.
  // In the reuse path, pass unfamiliar credits through to that scan.
  const reuse=expression===repeatedProfilesText;
  if(reuse)db.function('cx_possible_person',raw=>Number(lookup.known(raw)?.includes(fragment)??true));
  else args.push(needle);
  const credit=reuse?'cx_possible_person(p.person)':
    `instr(CAST(cx_person_text(p.person,${expression===emptyProfilesText?'NULL':profileForPerson}) AS BLOB),?)`;
  return `CASE WHEN ${shortField(mainText,640)} IS NOT NULL
    OR instr(CAST(w.title AS BLOB),?)
    OR cx_possible_body(CAST(w.body AS BLOB))
    ${tags?'OR EXISTS(SELECT 1 FROM work_tags t WHERE t.work_id=w.id AND instr(CAST(t.tag AS BLOB),?))':''}
    OR EXISTS(SELECT 1 FROM catalogue_people p WHERE p.work_id=w.id AND ${credit})
    THEN (SELECT ${result}) ELSE -2 END AS hit`;
}
const dbSearches = new WeakMap();
export function useSearchCache(db, cache, searchRevision, viewRevision) {
  dbSearches.set(db, {cache:cache.matches, searchRevision, viewRevision, counts:cache.counts ??= new Map()});
}
// A longer literal can match only works that matched its substring, except
// for a new exact ID. Use only completed results for this scope and revision.
// Bound the transient array. SQLite receives at most one slice at a time,
// even when a broad first character found thousands of works.
function refinement(matches, member, query, revision, total, prefixLength, publication) {
  const limit=Math.min(25000,total/4);
  let best, extras, budget=1024*1024;
  for (const [key, hit] of matches) {
    if (hit.stamp !== publication || hit.revision !== revision || hit.count > limit || hit.ids.length > budget) continue;
    const [scope, term] = JSON.parse(key);
    if (scope !== member || !term) continue;
    let extra;
    if (!query.includes(term)) {
      // The old proof covers only the uncached tail. A shorter replacement
      // prefix could leave a gap even at the same revision.
      const hint=hit.suffix;
      if (!hint || prefixLength<hint.prefix || !query.includes(hint.term)) continue;
      extra=hint.extra;
      if (hit.count+extra.length>limit) continue;
    }
    const bytes=hit.ids.length+(extra?.length ? JSON.stringify(extra).length : 0);
    if (bytes>budget) continue;
    best=hit.ids;
    extras=extra;
    budget=bytes-1;
  }
  if (best === undefined) return;
  const ids = JSON.parse(best);
  // The two sets are disjoint. Restore keyset order before slicing.
  if (extras?.length) {
    ids.push(...extras);
    ids.sort();
  }
  // Search hits are in binary ID order. Decimal text has the same order in
  // JS and SQLite. Fall back for nonstandard IDs rather than reorder them.
  if (ids.some(id => !idPattern.test(id))) return;
  // Exact ID equality can become true even if the shorter query had no
  // text hit. Insert it once, preserving order across slice boundaries.
  const at = ids.findIndex(id => id >= query);
  if (at < 0) ids.push(query);
  else if (ids[at] !== query) ids.splice(at, 0, query);
  return ids;
}
// A grid and its filter dialog can ask for the same cold text at once.
// Each subscriber has already checked its own grant and revision. Read
// through a live subscriber on every slice, never through a cancelled owner.
function shareTextScan(scans, key, revision, read, signal, run) {
  signal?.throwIfAborted();
  let scan=scans.get(key);
  if (!scan || scan.revision!==revision || scan.controller.signal.aborted) {
    scan={revision,controller:new AbortController(),waiters:new Set()};
    scans.set(key,scan);
  }
  const {waiters,controller}=scan;
  if(waiters.size)scan.shared=true;
  const waiter={read};
  waiters.add(waiter);
  if (!scan.promise) {
    const current=fn=>{
      controller.signal.throwIfAborted();
      return waiters.values().next().value.read(fn);
    };
    scan.promise=run(current,controller.signal,scan).finally(()=>{
      if (scans.get(key)===scan) scans.delete(key);
    });
  }
  if (!signal) return scan.promise;
  const {promise,resolve,reject}=Promise.withResolvers();
  const cancel=()=>{
    waiters.delete(waiter);
    if (!waiters.size) controller.abort();
    reject(signal.reason);
  };
  signal.addEventListener('abort',cancel,{once:true});
  scan.promise.then(resolve,reject);
  return promise.finally(()=>signal.removeEventListener('abort',cancel));
}

function takeInterruptedText(cache) {
  const prior = cache.interrupted;
  if (prior) {
    clearTimeout(prior.timer);
    cache.interrupted = null;
  }
  return prior;
}

// Keep only folded text from checked slices for a brief gap between
// keystrokes. Never retain the query, its hits, selection or reader.
function keepInterruptedText(cache, member, revision, rows, stamp) {
  const windowMs = 1000;
  const timer = setTimeout(() => {
    if (cache.interrupted?.timer === timer) cache.interrupted = null;
  }, windowMs);
  timer.unref();
  cache.interrupted = {member, revision, rows, stamp, timer, until:performance.now()+windowMs};
}

// A second connection can edit searchable credits without advancing the
// catalogue version. Compare in the same main snapshot as the page.
function textPublication(db) {
  return db.prepare('SELECT stamp FROM main.catalogue_index_state WHERE singleton=1').get().stamp;
}

export async function prepareTextSearch(read, input, cache, signal, searchRevision, scans, continueAfter, watchMembers, pageHint) {
  const {source, filter: {query}} = scopeOptions(input);
  const member = textSource(source), key = JSON.stringify([member, query]);
  if (!query) return;
  // Only an unpinned display request can defer this check to its page
  // transaction. Never publish IDs here or bypass the revision guard.
  if (pageHint && !cache.interrupted && input.revision == null) {
    const hit = cache.matches.get(key);
    if (hit && cache.mayHint?.(hit.revision,member)!==false) {
      pageHint.retained = () => cache.matches.get(key) === hit;
      return hit.revision;
    }
  }
  let publication;
  const revision = read(db=>{
    if(CURRENT_SCHEMA===INDEX_SCHEMA)publication=textPublication(db);
    const prior=cache.matches.get(key);
    if(prior && prior.stamp!==publication)cache.matches.delete(key);
    return catalogueRevision(db);
  });
  if (input.revision != null && input.revision !== revision) throw expired();
  const textRevision = searchRevision(revision,member);
  const interrupted = takeInterruptedText(cache);
  if (cache.matches.get(key)?.revision === textRevision) return textRevision;
  const run = async (reader, stop, scan) => {
    const resume = scan && !cache.projection && interrupted?.member === member &&
      interrupted.revision === textRevision && interrupted.stamp===publication && performance.now() < interrupted.until;
    const prefix = resume ? interrupted.rows : [];
    const eligible=scan&&!resume&&continueAfter;
    let release,advanced=false;
    const watch=eligible&&member&&watchMembers ? ()=>{release=watchMembers();} : undefined;
    const advance=eligible&&(!member||watch) ? (before,after,cursor)=>{
      if(scan.shared||scans.get(key)!==scan||!continueAfter(before,after,cursor,member))return false;
      advanced=true;
      return true;
    } : undefined;
    try {
      return await scanText(reader,cache,stop,current=>searchRevision(current,member),
        {member,query,key,textRevision,prefix,advance,watch,publication});
    } catch (error) {
      // Only the last cancelled display scan may leave text behind.
      // A replacement or a lease handoff removes this scan's ownership.
      if (scan && !advanced && stop.aborted && error === stop.reason && scans.get(key) === scan &&
          scans.size === 1 && !cache.projection && prefix.length) {
        keepInterruptedText(cache, member, textRevision, prefix, publication);
      }
      throw error;
    } finally {
      release?.();
    }
  };
  if (!scans || input.revision != null) return run(read,signal);
  return shareTextScan(scans,key,textRevision,read,signal,run);
}

// A custom folder may include works absent from total. Reuse only an
// entire slice of exact IDs, in the folder's own keyset order. A gap
// sends this slice back through the ordinary text query.
function folderTextSlice(db, member, cursor, size, known) {
  const seek = cursor === undefined ? '' : ' AND work_id>?';
  const scan = db.prepare('SELECT work_id FROM source_members WHERE source_id=?'+seek+' ORDER BY work_id LIMIT ?');
  const result = [];
  let lo = 0;
  for (const {work_id:id} of scan.iterate(member, ...(cursor === undefined ? [] : [cursor]), size)) {
    if (!idPattern.test(id)) return null;
    if (known[lo]?.id !== id) {
      let hi = known.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (known[mid].id < id) lo = mid + 1;
        else hi = mid;
      }
      if (known[lo]?.id !== id) return null;
    }
    result.push(known[lo++]);
  }
  return result;
}

// Give file I/O a few turns between closed read transactions. One slow
// stream cannot keep a scan waiting, even if new requests keep arriving.
function scanTurn(rangeStarts) {
  let remaining = 3;
  return async (signal, canPause = true) => {
    await new Promise(resolve => setImmediate(resolve));
    if (canPause && remaining && rangeStarts?.active && !signal?.aborted) {
      remaining--;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  };
}

// The optional index only proposes candidates. The authenticated main
// reader retains the page, filter, order and selection snapshot.
function copyLost(view,error) {
  return error?.code==='CATALOGUE_CHANGED' &&
    ['storage','permissions','file','directory','replaced','reserve','quota','full'].includes(view.reason);
}
// Only complete native results from this publication prove a superset.
// The bitmap reader checks the longer literal again and adds its exact ID.
function nativeSubset(matches,member,query,revision,view,stamp) {
  if(!stamp)return;
  let best;
  for(const hit of matches.values()){
    if(hit.revision!==revision || hit.lookupMember!==member || hit.stamp!==stamp ||
        hit.count>64 || hit.ids.length>4096 || hit.ids.length>=(best?.length??Infinity) ||
        !hit.term || hit.term.length>=query.length || !query.includes(hit.term) ||
        hit.publisher?.deref()!==view)continue;
    best=hit.ids;
  }
  return best;
}

async function indexedText(read,cache,signal,searchRevision,member,query,key,textRevision,justPublished=false) {
  // Let the shared scan register its first caller's abort handler.
  await Promise.resolve();
  signal?.throwIfAborted();
  const index=cache.catalogueIndex;
  const view=read(()=>index.current());
  let stamp;
  if(!view?.available(value=>{stamp=value;}))return false;
  const guard=()=>read(db=>{
    if(index.current()!==view || searchRevision(catalogueRevision(db))!==textRevision)throw expired();
  });
  let result;
  try{
    const previous=nativeSubset(cache.matches,member,query,textRevision,view,stamp);
    result=await view.find(query,{signal,guard,rangeStarts:cache.rangeStarts,previous});
    // Give timers and pending I/O a turn before finishing an uncached page
    // behind a write. Check the grant and revision again before caching IDs.
    if(justPublished)await new Promise(resolve=>setImmediate(resolve));
    signal?.throwIfAborted();
    if(!result)return false;
    guard();
    let current;
    if(!view.available(value=>{current=value;}) || current!==stamp)throw expired();
  }catch(error){
    signal?.throwIfAborted();
    if(!copyLost(view,error))throw error;
    if(searchRevision(read(catalogueRevision))!==textRevision)throw expired();
    return false;
  }
  const {matches}=cache;
  for(const [word,hit] of matches){
    if(hit.lookupMember===member && hit.revision!==textRevision)matches.delete(word);
  }
  if(matches.size>=8&&!matches.has(key))matches.delete(matches.keys().next().value);
  matches.set(key,{lookupMember:member,revision:textRevision,ids:JSON.stringify(result.ids),count:result.ids.length,
    term:query,stamp,publisher:new WeakRef(view)});
  index.onText?.(result);
  return true;
}

async function scanText(read,cache,signal,searchRevision,{member,query,key,textRevision,prefix,advance,watch,publication}) {
  // A full projection can be populated while the native copy is catching
  // up. Its rows and interrupted prefixes need the same snapshot proof.
  const verifiedRevision=db=>{
    if(publication && publication!==textPublication(db))throw expired();
    return catalogueRevision(db);
  };
  let beforeDelta;
  if(cache.catalogueIndex && member==='total' && query.isWellFormed()){
    // Only live, unpinned display scans may use a publication hint.
    if(advance&&!prefix.length)beforeDelta=cache.catalogueIndex.publishedDeltas;
    const saved=cache.projection;
    const complete=saved?.member===member && saved.revision===textRevision && saved.stamp===publication && !saved.partial;
    if(!complete && await indexedText(read,cache,signal,searchRevision,member,query,key,textRevision))return textRevision;
  }
  const {matches}=cache;
  // The same checked prefix can also serve a folder in this publication.
  const projection=cache.projection?.stamp===publication ? cache.projection : undefined;
  // Keep the number of pending hit strings bounded on every path,
  // including cached-prefix rechecks and fully matched short libraries.
  const ids=[],parts=[];
  let emitted=0;
  function flush(){
    if(!ids.length)return;
    parts.push(JSON.stringify(ids).slice(1,-1));
    emitted+=ids.length;
    ids.length=0;
  }
  function addHit(id){
    ids.push(id);
    if(ids.length===4096)flush();
  }
  function encoded(){
    if(!emitted)return JSON.stringify(ids);
    flush();
    return '['+parts.join(',')+']';
  }
  const warm = projection?.member === member && projection.revision === textRevision;
  // The prefix is always rematched. Keep only a few additional tail IDs
  // for the last word, never including them in the actual phrase results.
  const cut=query.lastIndexOf(' ');
  let suffix=cut>0&&cut+2<query.length?query.slice(cut+1):undefined;
  const extra=[];
  function suffixOnly(id) {
    if (extra.length>=64 || !idPattern.test(id)) suffix=undefined;
    else extra.push(id);
  }
  const rows = warm ? projection.rows : prefix;
  let used = 0;
  if (warm || rows.length) {
    // Always rematch from the first row, including after cancellation.
    for (let i = 0; i < rows.length; i++) {
      if (i % 512 === 0) {
        await new Promise(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
      }
      const {id, text} = rows[i];
      if (!warm) used += id.length + text.length;
      if (id === query || text.includes(query)) addHit(id);
    }
    if (searchRevision(read(verifiedRevision)) !== textRevision) throw expired();
  }
  if (!warm || projection.partial) {
    // Keep one contiguous prefix. On overflow, continue the next keyword
    // strictly after that prefix instead of throwing away all prepared text.
    const known = member.startsWith('folder:') && projection?.member === 'total' &&
      projection.revision === textRevision && projection.rows.length ? projection.rows : null;
    const prior = warm ? refinement(matches,member,query,textRevision,projection.total,rows.length,publication) : undefined;
    // Only a continuous range can use the evidence. Borrowed total-folder
    // rows may still be ahead of the cursor, and a refinement can miss a
    // later key absent from its old hits.
    if(known||prior!==undefined)advance=undefined;
    if(advance)watch?.();
    const column = member ? 'work_id' : 'w.id';
    const subset = prior === undefined ? '' :
      ` AND ${column} IN (SELECT value FROM json_each(?))`;
    // The cancelled query may have continued past the prefix. Resume
    // after the last retained ID, never after the last row it examined.
    let partial = warm, units = used, total = rows.length, cursor = rows.at(-1)?.id;
    let offset = 0;
    if (prior && cursor !== undefined && idPattern.test(cursor)) {
      while (offset < prior.length && prior[offset] <= cursor) offset++;
    }
    // Each slice pays for a short transaction and rechecks the mount and lease.
    // Grow only after two fast reads. Keep yielding between slices on slow NASes.
    const lookup=textLookup();
    let repeated=false;
    // Restrict the shortcut to characters unchanged by locale folding.
    // A miss still needs the full expression (case, aliases, tags and ID).
    let dense=false,canGroup=true;
    let tryTitle=prior===undefined&&/^[a-z0-9#\u4e00-\u9fff]+$/.test(query);
    let tryGuard=true, guardedRows=0, rejected=0;
    // Only use literal matching for characters unaffected by locale casing.
    // Compare the joined text so spaces can still span field boundaries.
    const literal=/^[\u4e00-\u9fff0-9 \p{Punctuation}\u{1f300}-\u{1faff}]+$/u.test(query);
    // A previous subset cannot prove anything about excluded rows.
    if(!literal||prior!==undefined)suffix=undefined;
    let size = 256, fast = 0, checkedRevision;
    const shared=cache.rangeStarts;
    const turn = scanTurn(shared);
    let slices=0,credits=48;
    do {
      await turn(signal);
      // Keep the first two text slices unchanged. Let a concurrent author
      // scan finish cheap repeated ranges without sleeping or holding a DB.
      // Never carry this preference into a new grant or a media start.
      slices++;
      // A small edit can publish during the first existing yield. Do not
      // add a waiter, restart a partial scan, or trust the counter as proof.
      if(slices===1&&!warm&&beforeDelta!==undefined&&cache.catalogueIndex.publishedDeltas!==beforeDelta&&
          await indexedText(read,cache,signal,searchRevision,member,query,key,textRevision,true))return textRevision;
      for(let n=0;slices>2&&n<3&&credits&&shared?.authorScans&&!shared.active&&
          shared===cache.rangeStarts&&!signal?.aborted;n++){
        credits--;
        await new Promise(resolve=>setImmediate(resolve));
      }
      signal?.throwIfAborted();
      const began = performance.now();
      // Decide once per slice. The cache can fill halfway through a slice
      // whose rows still carry text. Retain every ID for keyset pagination.
      const hitsOnly=partial && literal;
      const checkTitle=tryTitle&&partial&&total>=128&&(emitted+ids.length)*2>=total;
      let titleHits=0,guarded=false,group;
      const batch = prior?.slice(offset, offset + size);
      let borrowed = false;
      const guardArgs=[];
      const chunk = read(db => {
        const current=catalogueRevision(db);
        const next=searchRevision(current);
        if(next!==textRevision){
          if(checkedRevision===undefined||cursor===undefined||
             !advance?.(checkedRevision,current,cursor))throw expired();
          textRevision=next;
          if(publication)publication=textPublication(db);
        }
        checkedRevision=current;
        if (known && !partial && (cursor === undefined || cursor < known.at(-1).id)) {
          const slice = folderTextSlice(db, member, cursor, size, known);
          if (slice) {
            borrowed = true;
            return slice;
          }
        }
        const continuation = cursor === undefined ? '' : ` AND ${column}>?`;
        const candidates = member
          ? `SELECT work_id FROM source_members WHERE source_id=?${continuation}${subset} ORDER BY work_id LIMIT ?`
          : `SELECT w.id AS work_id FROM works w WHERE 1${continuation}${subset} ORDER BY w.id LIMIT ?`;
        // Check in this transaction. A profile edit expires the text revision.
        const profiles=db.prepare('SELECT 1 FROM source_creator_profiles LIMIT 1').get();
        const profiledText=repeated ? repeatedProfilesText : searchText;
        const expression=profiles ? profiledText : emptyProfilesText;
        installFunctions(db,profiles?lookup.resolve:personText);
        try{
          if(expression===repeatedProfilesText)db.function('cx_known_text',lookup.known);
          const metadata=checkTitle&&metadataChecks.get(expression);
          if(metadata&&dense&&canGroup){
            // Only after a uniformly matching title slice, try returning
            // the next bounded range without allocating one JS row per ID.
            // A miss reruns this same range normally in the same snapshot.
            const page=db.prepare(`SELECT count(*) n,max(c.work_id) last,
              json_group_array(c.work_id ORDER BY c.work_id) ids
              FROM (${candidates}) c CROSS JOIN works w INDEXED BY catalogue_text_fields ON w.id=c.work_id
              HAVING min(CASE WHEN instr(w.title,?)>0 AND ${metadata} IS NOT NULL THEN 1 ELSE 0 END)=1`)
              .get(...(member?[member]:[]),cursor,size,query);
            // For decimal text the SQLite and JS array encodings coincide.
            if(page?.n>0&&/^\["[0-9]{1,40}"(?:,"[0-9]{1,40}")*\]$/.test(page.ids)){
              group=page;
              return [];
            }
            canGroup=false;
          }
          // The first byte of a complete UTF-8 character cannot start inside
          // another code point. UTF-16 byte searches could match unaligned.
          let result=`${expression} AS text`;
          // No match can cross the separating space if the literal contains
          // none. Check authors and tags before fetching a long work body.
          const bytes=hitsOnly&&db.prepare('PRAGMA encoding').get().encoding==='UTF-8';
          const separate=bytes&&!query.includes(' ')&&separateHits.get(expression);
          if(hitsOnly&&suffix&&(!bytes||(emitted+ids.length)>Math.min(25000,total/5)))suffix=undefined;
          if(hitsOnly)result=separate||(bytes
            ? `instr(CAST(${expression} AS BLOB),CAST(? AS BLOB)) AS hit`
            : `instr(${expression},?) AS hit`);
          // One correlated row keeps the long text expression single-use.
          // -1 identifies a suffix-only hit, not a match for this query.
          if(hitsOnly&&suffix)result=`(SELECT CASE WHEN instr(txt,CAST(? AS BLOB))=0 THEN 0
            WHEN instr(txt,CAST(? AS BLOB))>0 THEN 1 ELSE -1 END
            FROM (SELECT CAST(${expression} AS BLOB) AS txt LIMIT -1 OFFSET 0)) AS hit`;
          if(tryGuard&&bytes&&prior===undefined){
            // When proving a shared suffix, even suffix-only hits must survive.
            const fragment=(suffix||query).match(/#[0-9\u4e00-\u9fff]+|[\u4e00-\u9fff][0-9\u4e00-\u9fff]*/u)?.[0];
            if(fragment){
              guarded=true;
              result=guardLongText(db,lookup,fragment,guardArgs,result,expression);
            }
          }
          if(metadata){
            // -3 is a proven title match outside the stored prefix. Evaluate
            // the metadata even on a hit so invalid profiles still fail.
            guardArgs.unshift(query);
            result=`CASE WHEN instr(w.title,?)>0 AND ${metadata} IS NOT NULL
              THEN -3 ELSE (SELECT ${result}) END AS ${hitsOnly?'hit':'text'}`;
          }
          // An all-library scan can walk the text index directly. A
          // source scan must still use its ordered membership range.
          const scanSql = member ? `SELECT c.work_id AS id, ${result}
            FROM (${candidates}) c CROSS JOIN works w INDEXED BY catalogue_text_fields ON w.id=c.work_id ORDER BY c.work_id` :
            `SELECT w.id AS id, ${result} FROM works w INDEXED BY catalogue_text_fields
             WHERE 1${continuation}${subset} ORDER BY w.id LIMIT ?`;
          return db.prepare(scanSql)
            .all(...guardArgs,...(hitsOnly&&suffix?[suffix]:[]), ...(hitsOnly ? [query] : []), ...(separate ? [query] : []), ...(member ? [member] : []), ...(cursor === undefined ? [] : [cursor]),
              ...(batch ? [JSON.stringify(batch)] : []), size);
        }finally{
          if(guarded){
            db.function('cx_possible_body',noKnownText);
            if(expression===repeatedProfilesText)db.function('cx_possible_person',noKnownText);
          }
          // A retained connection must not keep this scan's entries alive.
          if(expression===repeatedProfilesText)db.function('cx_known_text',noKnownText);
          if(profiles)db.function('cx_person_text',{deterministic:true},personText);
        }
      });
      const scanned=group?.n??chunk.length;
      if (!borrowed) repeated=lookup.useNext(scanned);
      total+=scanned;
      if(group){
        flush();
        parts.push(group.ids.slice(1,-1));
        emitted+=group.n;
      }
      for (const row of chunk) {
        if(checkTitle&&(hitsOnly?row.hit:row.text)===-3){
          titleHits++;
          addHit(row.id);
          continue;
        }
        if (hitsOnly) {
          if(row.hit===-2)rejected++;
          if(suffix&&row.hit===-1)suffixOnly(row.id);
          if (row.id === query || row.hit>0) addHit(row.id);
          continue;
        }
        // Borrowed rows already contain the folded text. Another scan may
        // still be using those same rows, so never modify them.
        if (!borrowed) {
          row.text = foldText(row.text);
        }
        if (!partial) {
          units += row.id.length + row.text.length;
          if (units > 8 * 1024 * 1024 || rows.length >= 100000) partial = true;
          else rows.push(row);
        }
        if (row.id === query || row.text.includes(query)) addHit(row.id);
        // The cache can overflow inside a slice that still carries text.
        else if(partial&&suffix&&row.text.includes(suffix))suffixOnly(row.id);
      }
      dense=!!group||titleHits>=128&&titleHits===scanned;
      if(checkTitle&&!group&&titleHits*4<scanned)tryTitle=false;
      // Avoid paying for two checks on common terms or escape-heavy text.
      // Judge several slices together. A short run of already indexed
      // works near a slice boundary says little about the remaining tail.
      if(guarded){
        guardedRows+=chunk.length;
        if(guardedRows>=1024){
          // Keep filtering while at least two out of three rows can skip
          // the full lookup. Reassess each window as the hit rate changes.
          tryGuard=rejected*3>=guardedRows*2;
          guardedRows=rejected=0;
        }
      }
      if (batch) {
        // A nonexistent exact ID can shorten any result, not just the last.
        offset += batch.length;
        if (offset >= prior.length) break;
      } else {
        if (scanned < size) break;
        cursor = group?.last??chunk.at(-1).id;
      }
      const elapsed = performance.now() - began;
      fast = elapsed < 9 ? fast + 1 : 0;
      if (elapsed > 16) size = Math.max(64, size / 2);
      else if (fast === 2) {
        size = Math.min(1024, size * 2);
        fast = 0;
      }
    } while (true);
    // A larger last slice may have queued cancellation, a lease change or a
    // concurrent edit. Give it a turn before exposing any cached results.
    await new Promise(resolve => setImmediate(resolve));
    signal?.throwIfAborted();
    if (searchRevision(read(verifiedRevision)) !== textRevision) throw expired();
    // A pinned query may have run concurrently with a cancelled display scan.
    if (cache.interrupted) takeInterruptedText(cache);
    if (!warm) cache.projection = {member, revision:textRevision, rows, partial, total};
    // Keep the proven prefix for another independent term. Never update
    // the prior hit lists or displace a concurrent scan's new projection.
    else if (cache.projection === projection && projection.revision !== textRevision)
      cache.projection = {...projection, revision:textRevision, total};
    if(publication && cache.projection?.rows===rows)cache.projection.stamp=publication;
  }
  if (matches.size >= 8 && !matches.has(key)) matches.delete(matches.keys().next().value);
  matches.set(key, {revision:textRevision, ids: encoded(), count:emitted+ids.length});
  if(publication)matches.get(key).stamp=publication;
  if(suffix&&cache.projection?.partial)matches.get(key).suffix={term:suffix,prefix:rows.length,extra};
  return textRevision;
}
function build({ source, sort, filter: f, totals=false, credits=false }, matches, localTags, batchIds) {
  // Matching IDs are already known. For the library visibility check the
  // primary key alone would still fetch every full work just to read
  // readHidden. Keep the normal plan for filters needing the work body.
  const retained=source==='library'||source==='maintenance';
  const coveredHits=retained&&matches!==undefined&&f.source==='all'&&
    f.downloaded==='all'&&f.content!=='partial'&&!f.tags.length;
  const works=credits?'works w INDEXED BY catalogue_credits':
    totals||coveredHits?'works w INDEXED BY catalogue_text_fields':'works w';
  // Start at the small list of known hits. An IN predicate can otherwise
  // scan the entire source index again for every keyword batch.
  const batch=' FROM json_each(?) batch CROSS JOIN '+works+' ON w.id=batch.value';
  let from = batchIds ? batch : ' FROM '+works,
    order = 'w.rowid', rankJoin = '';
  const where = [], args = batchIds ? [batchIds] : [];
  if (retained) where.push(libraryRecord);
  else if (totals && source !== 'empty' && textSource(source)) {
    // All member IDs are non-null TEXT. The inclusive lower bound lets
    // SQLite walk (source_id,work_id) instead of jumping between unrelated
    // work pages in display order. Only the unfiltered counts use this.
    // Removed IDs are also non-null. Test an empty removal table once.
    where.push("m.work_id>=''",notHidden,
      '(NOT EXISTS(SELECT 1 FROM removed_work_records) OR m.work_id NOT IN (SELECT work_id FROM removed_work_records))');
  } else if (source !== 'media') where.push(visibleRecord);
  if (source === 'empty') where.push('0');
  else if (['all','media','maintenance','library','library-collections','library-authors'].includes(source)) {
    if (source === 'library-collections') where.push(memberOf(collections));
    if (source === 'library-authors') where.push(memberOf(authors));
    // The (source_id, work_id) key makes this optional position unique.
    // Counts do not need a rank. Membership filters still apply below.
    rankJoin = " LEFT JOIN source_members m ON m.work_id=w.id AND m.source_id='total'";
    order = libraryOrder;
  } else {
    from = batchIds ? batch+' CROSS JOIN source_members m ON m.work_id=w.id'
      : ' FROM source_members m JOIN '+works+' ON w.id=m.work_id';
    where.push('m.source_id=?');
    args.push(source.replace(/^media-folder:/, 'folder:'));
    order = memberOrder;
  }
  if (source === 'media' || source.startsWith('media-folder:')) where.push(hasMedia);
  // The credit index has neither type nor platform tags. Join the existing
  // bounded text projection by primary key only when an author filter needs it.
  const indexedFilter=credits&&(f.type!=='all'||f.tags.length>0);
  const filterJoin=indexedFilter?' CROSS JOIN works wf INDEXED BY catalogue_text_fields ON wf.id=w.id':'';
  const sourcePredicates=where.length;
  if (sort !== 'original')
    order = bytes + ' IS NULL,' + bytes + (sort === 'size-desc' ? ' DESC,' : ' ASC,') + order;
  const add = (sql, arg) => {
    where.push(sql);
    args.push(arg);
  };
  if (f.content === 'records') where.push(`NOT ${hasMedia}`);
  if (f.content === 'files') where.push(hasMedia);
  if (f.content === 'partial') where.push(`${hasMedia} AND NOT (${checking}) AND NOT (${complete})`);
  if (f.type !== 'all') add(indexedFilter?"json_extract(wf.body,'$.type')=?":"json_extract(w.body,'$.type')=?", f.type);
  if (f.source !== 'all') add(srcState + '=?', f.source);
  if (f.downloaded === 'complete') where.push(complete);
  if (f.downloaded === 'unsaved') where.push('NOT ' + hasMedia + ' AND NOT (' + checking + ')');
  if (f.downloaded === 'missing')
    where.push(`(${srcState})<>'unavailable' AND NOT (${checking}) AND NOT coalesce((${complete}),0)`);
  if (f.downloaded === 'checking') where.push(checking);
  if (f.author) add(`EXISTS(SELECT 1 FROM (${people}) WHERE cx_author(person,?))`, f.author);
  for (const [list, mode, sub, column] of [
    [f.tags, f.tagMode, indexedFilter
      ? "json_each("+indexedField("coalesce(wf.body->'$.tags','[]')",192)+")"
      : "json_each(w.body,'$.tags')", 'value'],
    [f.localTags, f.localTagMode, 'work_tags t', 'tag']
  ]) {
    if (!list.length) continue;
    const predicate =
      (sub === 'work_tags t' ? 't.work_id=w.id AND ' : '') + column + ' IN (SELECT value FROM json_each(?))';
    add(
      mode === 'any'
        ? `EXISTS(SELECT 1 FROM ${sub} WHERE ${predicate})`
        : `(SELECT count(DISTINCT ${column}) FROM ${sub} WHERE ${predicate})=${list.length}`,
      JSON.stringify(list)
    );
  }
  const compact=order===memberOrder && matches?.length<=1024;
  if (f.query) {
    if (matches !== undefined) {
      // Filter at the driving index. With member order the inner join
      // guarantees both IDs are equal, so non-hits need no work lookup.
      const key=order===memberOrder&&!compact?'m.work_id':'w.id';
      add(key+' IN (SELECT value FROM json_each(?))', matches);
    } else {
      add(textPredicate, f.query);
      args.push(f.query);
    }
  }
  const tags=localTags===undefined?'':localTags?' CROSS JOIN work_tags t ON t.work_id=w.id':" CROSS JOIN json_each(w.body,'$.tags') t";
  const suffix=filterJoin+tags+' WHERE '+where.join(' AND ');
  // With a few verified hits, walking the rank index can still visit the
  // entire source to fill a short page. Probe membership by work instead,
  // then sort only those hits. Bound the input before any extra filters.
  const pageFrom=compact
    ? ' FROM '+works+' CROSS JOIN source_members m ON w.id=m.work_id'+suffix : undefined;
  return { pageFrom, from: from+rankJoin+suffix, countFrom: from+suffix, args, order, filtered:where.length!==sourcePredicates };
}
function context(db, input, { grant }) {
  installFunctions(db);
  const options = scopeOptions(input),
    revision = catalogueRevision(db);
  if (input.revision != null && input.revision !== revision) throw expired();
  // Keep the signed selection independent of cache eviction. Equal counts can
  // hide different work IDs when a second writer changes searchable aliases.
  const identity={options,revision};
  if(CURRENT_SCHEMA===INDEX_SCHEMA && options.filter.query)
    identity.publication=textPublication(db);
  const scope = createHmac('sha256', grant.proof).update(contentHash(identity)).digest('hex');
  const matches=searchHits(db,options,revision,identity.publication);
  return { ...build(options,matches), ...identity, scope, matches, needsSearch:!!options.filter.query&&matches===undefined };
}
function searchHits(db,options,revision,publication){
  const searches = dbSearches.get(db);
  if (!searches || !options.filter.query) return;
  const member=textSource(options.source);
  const key=JSON.stringify([member,options.filter.query]);
  const cached=searches.cache.get(key);
  if (!cached || cached.revision!==searches.searchRevision(revision,member)) return;
  if(cached.stamp && cached.stamp!==(publication??textPublication(db))){
    searches.cache.delete(key);
    throw expired();
  }
  // Eviction removes the first key. Promote only a verified result (including
  // zero hits) and preserve the entry identity used by pending page hints.
  if (searches.cache.size>1) {
    searches.cache.delete(key);
    searches.cache.set(key,cached);
  }
  return cached.ids;
}
// Only share prepared statements inside this one read. Each card still
// reads its own current status, including completion proofs and failures.
function cardLookups(db) {
  return {
    media: db.prepare(
      `SELECT ${hasAudio} AS audio,${hasVisualMedia} AS visual,${visibleRecord} AS record_visible,${complete} AS downloaded,${bytes} AS size,${savedStatus} AS saved_status FROM works w WHERE id=?`
    ),
    people: db.prepare(`SELECT ${resolvedPerson} AS person FROM catalogue_people p WHERE p.work_id=?`),
    cover: db.prepare('SELECT version FROM maintenance_cover_failures WHERE work_id=?'),
    sources: db.prepare("SELECT source_id FROM source_members WHERE work_id=? ORDER BY (source_id='total') DESC,source_id")
  };
}
function summary(db, id, lookup = cardLookups(db)) {
  const detail = readWorkDetail(db, { id });
  const media = lookup.media.get(id);
  const rows = lookup.people.all(id);
  const index = creatorIndex(rows.map((x) => JSON.parse(x.person)));
  const author = withCreatorProfile(detail.author, index),
    coAuthors = (detail.coAuthors ?? []).map((p) => withCreatorProfile(p, index));
  const { images, ...fields } = detail;
  const coverFailure = lookup.cover.get(id);
  const recordSources = lookup.sources.all(id)
    .map(({ source_id: key }) =>
      key === 'total' ? '__all__' : key.startsWith('folder:') ? key.slice(7) : key
    );
  return {
    ...fields,
    mediaCover:displayCover(mediaList(db,id)),
    coverFailed:!!coverFailure,coverFailureVersion:coverFailure?.version??null,
    author,
    coAuthors,
    recordSources: media.record_visible ? recordSources : [],
    recordVisible: !!media.record_visible,
    images: [],
    imageCount: images.length,
    light: true,
    local: !!(media.audio || media.visual),
    localAudio: !!media.audio,
    audioOnly: !!media.audio && !media.visual,
    downloaded: !!media.downloaded,
    localStatus: ['unknown', 'checking'].includes(media.saved_status)
      ? media.saved_status
      : media.downloaded
        ? 'complete'
        : media.audio || media.visual
          ? 'partial'
          : 'none',
    localBytes: media.size ?? 0,
    localBytesKnown: media.size !== null
  };
}
import { currentHDCover } from './files.mjs';
export function catalogueDetail(db, { id }) {
  if (typeof id === 'string' && db.prepare(`SELECT 1 FROM works w WHERE id=? AND NOT ${visibleRecord} AND NOT ${hasMedia}`).get(id)) return null;
  const detail = readWorkDetail(db, { id });
  if (!detail) return null;
  if (detail.lastRead) {
    const key = detail.lastRead.sourceId;
    detail.lastRead.name = key === 'total' ? '总收藏' :
      db.prepare('SELECT name FROM read_sources WHERE source_id=?').get(key)?.name ??
      (key.startsWith('folder:') ? '自建收藏夹' : '作者作品');
  }
  installFunctions(db);
  const { light, ...card } = summary(db, id);
  const media=mediaList(db,id);
  const audioVersionMismatch=detail.type==='images' && !media.some(m=>m.key==='audio'&&m.saved) &&
    !!db.prepare("SELECT 1 FROM archive_resources WHERE work_id=? AND key='audio'").get(id);
  return { ...card, ...detail, media, audioVersionMismatch, hdCover: currentHDCover(db,id) ?? null, author: card.author, coAuthors: card.coAuthors };
}
function sourceStatsKey(cache,revision,source,media){
  const version=cache?.viewRevision?cache.viewRevision(revision,{media,totalStats:source==='total'}):revision;
  return version+':'+source;
}
function rememberCount(counts, key, value) {
  if (counts.size >= 64) counts.delete(counts.keys().next().value);
  counts.set(key, value);
}

const usesFiles=source=>['library','maintenance','media'].includes(source)||source.startsWith('media-folder:');
// Display keys are private. Never substitute them for the signed selection scope.
function displayKey(db,ctx,owner,kind) {
  const cache=dbSearches.get(db);
  const {options,revision}=ctx, f=options.filter;
  if (!cache?.viewRevision || f.downloaded!=='all' || f.content==='partial') return ctx.scope;
  // These views order all eligible works by the optional total membership.
  // The collections and authors categories also depend on other sources.
  const orderSource=['all','library','maintenance','media'].includes(options.source)?'total':textSource(options.source);
  const member=textSource(options.source);
  const credits=kind==='authors'&&!!member&&member!=='empty'&&!usesFiles(options.source)&&
    f.type==='all'&&f.source==='all'&&f.content==='all'&&!f.author&&!f.query&&!f.tags.length&&!f.localTags.length;
  const layout=cache.viewRevision(revision,{ordered:!!kind,orderSource,credits,filtered:f.source!=='all',
    media:usesFiles(options.source)||f.content!=='all'});
  // Still observe source changes. Plain author choices only use the
  // ordered credit inputs, never the work titles or searchable tags.
  const text=kind||f.author||f.query||f.tags.length||f.localTags.length
    ? cache.searchRevision(revision,member) : null;
  const key={options,layout,text:credits?null:text};
  if(ctx.publication)key.publication=ctx.publication;
  return createHmac('sha256',owner.grant.proof).update(contentHash(key)).digest('hex');
}

// Each work has at most one position in the total collection. The rest
// follow it by rowid. Read enough of the first group for this page, then
// fill any shortfall from the other group in the same snapshot.
function libraryEdgeIds(db, skip, limit, reverse) {
  const target = skip + limit;
  const order = reverse ? 'm.order_generation ASC,m.position DESC,w.rowid DESC'
                        : 'm.order_generation DESC,m.position,w.rowid';
  const ranked = `SELECT w.id FROM source_members m INDEXED BY source_members_order
    CROSS JOIN works w INDEXED BY catalogue_text_fields ON w.id=m.work_id
    WHERE m.source_id='total' AND ${libraryRecord} ORDER BY ${order} LIMIT ?`;
  const unranked = `SELECT w.id FROM works w INDEXED BY catalogue_text_fields
    WHERE NOT EXISTS(SELECT 1 FROM source_members m WHERE m.source_id='total' AND m.work_id=w.id)
      AND ${libraryRecord} ORDER BY w.rowid ${reverse ? 'DESC' : 'ASC'} LIMIT ?`;
  const ids = [];
  for (const sql of reverse ? [unranked, ranked] : [ranked, unranked]) {
    for (const row of db.prepare(sql).all(target - ids.length)) ids.push(row.id);
    if (ids.length === target) break;
  }
  return ids.slice(skip);
}

function readSourceStats(db,options){
  const base=build({...options,filter:scopeOptions({}).filter,totals:true});
  return db.prepare(
    "SELECT count(*) AS total,count(*) FILTER(WHERE json_extract(w.body,'$.type')='video') AS videos,count(*) FILTER(WHERE json_extract(w.body,'$.type')='images') AS images" +
      base.countFrom
  ).get(...base.args);
}

export function listWorks(db, input, owner) {
  const ctx = input.selectionTracking===true ? selectionContext(db,input,owner) : context(db,input,owner),
    { from, args, order, revision, scope, options } = ctx;
  // File presence can share the media totals version. Completion proofs
  // and repair status can change independently and must stay live.
  const cache=dbSearches.get(db);
  const media=usesFiles(options.source);
  const counts=media&&!cache?.viewRevision ? null : cache?.counts;
  const sourceKey=sourceStatsKey(cache,revision,options.source,media);
  let stats = counts?.get(sourceKey);
  if (!stats) {
    stats=readSourceStats(db,options);
    if (counts) rememberCount(counts, sourceKey, Object.assign(Object.create(null), stats));
  } else {
    stats = Object.assign(Object.create(null), stats);
  }
  const stable=counts && options.filter.downloaded==='all' &&
    (options.filter.content==='all'||(cache.viewRevision && options.filter.content!=='partial'));
  const countKey=stable && ctx.filtered ? displayKey(db,ctx,owner) : null;
  let total = !ctx.filtered ? stats.total : stable ? counts.get(countKey) : undefined;
  if (total === undefined) {
    total = db.prepare('SELECT count(*) AS n' + ctx.countFrom).get(...args).n;
    if (stable) rememberCount(counts, countKey, total);
  }
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(pages, pageNumber(input.page ?? 1));
  // Read the nearer end of the original order. An optional membership
  // needs both its NULL group and its unique work rowid reversed. Take
  // only the actual number of rows on a partial last page.
  const start=(page-1)*pageSize;
  const limit=Math.min(pageSize,total-start);
  const remaining=total-start-limit;
  const nearLibraryEdge = order === libraryOrder && Math.min(start, remaining) + limit <= libraryEdgeLimit;
  const reverse = remaining < start && (order === memberOrder || nearLibraryEdge);
  const skip = reverse ? remaining : start;
  let ids = [];
  if (total && nearLibraryEdge && db.isTransaction && options.source === 'library' && !ctx.filtered) {
    ids = libraryEdgeIds(db, skip, limit, reverse);
  } else if (total) {
    let direction = order;
    if (reverse) direction = order === memberOrder
      ? 'm.order_generation ASC,m.position DESC,m.work_id DESC'
      : '(m.position IS NULL) DESC,m.order_generation ASC,m.position DESC,w.rowid DESC';
    ids = db.prepare('SELECT w.id' + (ctx.pageFrom??from) + ' ORDER BY ' + direction + ' LIMIT ? OFFSET ?')
      .all(...args, reverse ? limit : pageSize, skip)
      .map((row) => row.id);
  }
  if(reverse)ids.reverse();
  const lookup = ids.length ? cardLookups(db) : null;
  return { ids, items: ids.map((id) => summary(db, id, lookup)), page, pages, total, stats, revision, scope,
    ...(ctx.selectionOwner && {selectionOwner:ctx.selectionOwner}) };
}
// Bind an opt-in display snapshot to the normalized query and source account.
// Never expose the account profile or the lease proof to the renderer.
export function selectionContext(db,input,owner) {
  const ctx=context(db,input,owner);
  const binding=db.prepare(`SELECT o.auth_epoch,a.uid,a.profile_id FROM download_options o
    LEFT JOIN source_account a ON a.singleton=1 WHERE o.id=1`).get();
  if (!binding) throw expired();
  const selectionOwner=createHmac('sha256',owner.grant.proof)
    .update(contentHash({options:ctx.options,binding})).digest('hex');
  return {...ctx,selectionOwner};
}
export function cataloguePosition(db, input, owner) {
  if (typeof input.id !== 'string' || !idPattern.test(input.id)) throw invalid();
  const { from, args, order, revision } = context(db, input, owner);
  const row = db
    .prepare(
      'SELECT position FROM (SELECT w.id,row_number() OVER(ORDER BY ' +
        order +
        ')-1 AS position' +
        from +
        ') WHERE id=?'
    )
    .get(...args, input.id);
  return { position: row?.position ?? -1, revision };
}
// Seek by ID before applying visibility or other filters. Even an empty
// result must bound the number of works inspected in one transaction.
function workRange(db,member,cursor,size) {
  const column=member?'m.work_id':'w.id';
  const base=member?'SELECT work_id AS id FROM source_members WHERE source_id=?':'SELECT id FROM works WHERE 1';
  const after=cursor===undefined?'':member?' AND work_id>?':' AND id>?';
  const args=cursor===undefined?[]:[cursor];
  const end=db.prepare(base+after+' ORDER BY id LIMIT 1 OFFSET ?').get(...(member?[member]:[]),...args,size-1);
  let sql=cursor===undefined?'':' AND '+column+'>?';
  if(end){
    sql+=' AND '+column+'<=?';
    args.push(end.id);
  }
  return {sql,args,next:end?.id,cursor};
}

function visiblePrefix(db,source,limit,offset) {
  if(!limit)return 0;
  return db.prepare(`SELECT count(*) n FROM
    (SELECT work_id FROM source_members WHERE source_id=? ORDER BY order_generation DESC,position,work_id
      LIMIT ? OFFSET ?) m CROSS JOIN works w ON w.id=m.work_id WHERE ${visibleRecord}`)
    .get(source,limit,offset).n;
}

// Read-log navigation uses the original order of a single source. Keep the
// general window query for filtered, size-sorted or combined library views.
export async function interactivePosition(read,input,owner,signal) {
  const {id,revision:requested}=input;
  const version=(db,revision)=>dbSearches.get(db)?.viewRevision?.(revision,{ordered:true}) ?? revision;
  const start=read(db=>{
    const {source,sort}=scopeOptions(input);
    if(input.filter!==undefined || sort!=='original' || !(source==='total'||source.startsWith('folder:')||source.startsWith('author:')))
      return cataloguePosition(db,input,owner);
    if(typeof id!=='string' || !idPattern.test(id))throw invalid();
    const revision=catalogueRevision(db);
    if(requested!=null && requested!==revision)throw expired();
    const lookup=db.prepare(`SELECT m.order_generation,m.position FROM source_members m JOIN works w ON w.id=m.work_id
      WHERE m.source_id=? AND m.work_id=? AND ${visibleRecord}`);
    lookup.setReadBigInts(true);
    const target=lookup.get(source,id);
    if(!target)return {position:-1,revision};
    // Count at most 8,193 predecessors through the covering order index.
    // Count raw memberships first so hidden rows cannot make a slice unbounded.
    const rank=db.prepare(`SELECT count(*) n FROM (
      SELECT 1 FROM source_members WHERE source_id=? AND order_generation>?
      UNION ALL SELECT 1 FROM source_members WHERE source_id=? AND order_generation=?
        AND (position,work_id)<(?,?) LIMIT 8193)`)
      .get(source,target.order_generation,source,target.order_generation,target.position,id).n;
    if(rank<=1024)return {position:visiblePrefix(db,source,rank,0),revision};
    return {source,target,rank,version:version(db,revision)};
  });
  if(!start.target)return start;
  const {source,target,rank}=start;
  let cursor,revision,position=0;
  do{
    await new Promise(resolve=>setImmediate(resolve));
    signal?.throwIfAborted();
    read(db=>{
      revision=catalogueRevision(db);
      if((requested!=null && requested!==revision)||version(db,revision)!==start.version)throw expired();
      if(rank<=8192){
        const offset=cursor??0;
        const size=Math.min(1024,rank-offset);
        position+=visiblePrefix(db,source,size,offset);
        cursor=offset+size<rank?offset+size:undefined;
        return;
      }
      const range=workRange(db,source,cursor,2048);
      position+=db.prepare(`SELECT count(*) AS n FROM source_members m CROSS JOIN works w ON w.id=m.work_id
        WHERE m.source_id=?${range.sql} AND (m.order_generation>? OR
          (m.order_generation=? AND (m.position,m.work_id)<(?,?))) AND ${visibleRecord}`)
        .get(source,...range.args,target.order_generation,target.order_generation,target.position,id).n;
      cursor=range.next;
    });
  }while(cursor!==undefined);
  return {position,revision};
}

function authorChoicePage(db, { from, args, order }, cache, query, page, offset, key) {
  if (cache.key !== key) {
    // Rank only the participants. A full work body can carry dozens of media URLs.
    const rows = db.prepare(`WITH ordered AS (
      SELECT json_extract(w.body,'$.author') AS author,json_extract(w.body,'$.coAuthors') AS others,
        row_number() OVER(ORDER BY ${order}) AS rank${from}
    ), participants AS (
      SELECT rank,0 AS ordinal,coalesce(author,'{}') AS person FROM ordered
      UNION ALL SELECT rank,t.key+1,t.value FROM ordered,json_each(ordered.others) t
    ) SELECT ${resolvedPerson} AS person FROM participants p ORDER BY rank,ordinal`).iterate(...args);
    const authors = new Map();
    for (const row of rows) {
      const person = JSON.parse(row.person);
      const id = creatorKey(person);
      // Preserve the first occurrence's position and the last occurrence's label.
      if (!id) continue;
      authors.set(id,authorInfo(id,person));
    }
    cache.authors = authors;
    cache.key = key;
  }
  return authorPage(cache.authors,query,page,offset);
}
function authorInfo(id,person){
  return {id,label:person.nickname,
    search:[person.nickname, person.uniqueId, person.secUid, person.uid, id].join(' ').toLocaleLowerCase()};
}
function authorPage(authors,query,page,offset){
  const items = [];
  let matched = 0;
  for (const author of authors.values()) {
    if (!author.search.includes(query)) continue;
    if (matched++ < offset) continue;
    if (items.length === 50) return { items, hasMore: true, page };
    items.push([author.id, author.label]);
  }
  return { items, hasMore: false, page };
}
function choiceOptions(input) {
  const kind = option(input.kind, ['authors', 'tags', 'myTags', 'library-folders', 'library-authors']);
  const filter = scopeOptions(input).filter;
  if (kind === 'authors') filter.author = '';
  if (kind === 'tags') filter.tags = [];
  if (kind === 'myTags') filter.localTags = [];
  const scope = { source: input.source ?? (kind === 'myTags' ? 'library' : 'total'), filter };
  const q = value(input.query ?? '')
      .trim()
      .toLocaleLowerCase(),
    page = pageNumber(input.page ?? 1),
    offset = (page - 1) * 50;
  return {kind,scope,q,page,offset};
}
// The seek key is independent of the display order. Keep the earliest work
// for collator ties, even when a later chunk precedes the first one on screen.
function earlier(a,b) {
  if (a.position===null || b.position===null) {
    if (a.position!==b.position) return b.position===null;
  } else {
    if (a.generation!==b.generation) return a.generation>b.generation;
    if (a.position!==b.position) return a.position<b.position;
  }
  return a.tie<b.tie;
}
// Membership ID order is not display order. A creator may be both the
// publisher and a co-creator, so compare their ordinals within a work too.
function precedesInWork(a,b) {
  return earlier(a,b) || (!earlier(b,a) && a.ordinal<b.ordinal);
}
// With exactly the same JSON, a single-profile index either has no key
// or merges a creator with itself. Keep mergeCreator's second normalization
// (including trimmed zero values) and withCreatorProfile's role override.
function resolveAuthor(raw,profile){
  if(!profile||raw!==profile)return resolvePerson(raw,profile);
  const normalized=normalizeCreator(JSON.parse(raw));
  if(!normalized.uid&&!normalized.secUid)return normalized;
  const person=normalizeCreator(normalized);
  if(normalized.roleTitle)person.roleTitle=normalized.roleTitle;
  return person;
}
function authorChoice(raw,profile) {
  const person=resolveAuthor(raw,profile);
  const id=creatorKey(person);
  return id ? authorInfo(id,person) : null;
}
// The display key and lease are checked before every slice. During this
// single verified scan an identical raw credit has the same profile lookup.
// Keep the existing size limits and switch back when repeats dry up.
function createAuthorLookup(project){
  const entries=new Map();
  let seen=0,misses=0;
  const resolve=scanPeople((raw,profile)=>{
    misses++;
    return project(raw,profile);
  },entries);
  const choose=(raw,profile)=>{
    seen++;
    return resolve(raw,profile);
  };
  // A dense run can begin halfway through an otherwise repetitive slice.
  // Finish the current work, then defer further collaborator lookups.
  choose.deferMore=()=>misses>=1024;
  choose.repeated=()=>seen>=16&&misses===0;
  // A complete object must already have parsed successfully in this scan.
  // A pair of objects cannot be a key, even when the outer brackets match.
  choose.single=extra=>{
    if(typeof extra!=='string'||!extra.startsWith('[{')||!extra.endsWith('}]'))return;
    const saved=entries.get(extra.slice(1,-1));
    if(!saved)return;
    seen++;
    return saved.value;
  };
  choose.nextSlice=(db,profiles)=>{
    const useMemo=seen>=16&&misses*2<=seen;
    seen=misses=0;
    if(!useMemo)return null;
    // No shared profiles in this transaction. Repeated raw credits can
    // still use bounded batches; a miss resolves locally, without SQL.
    if(!profiles)return raw=>choose(raw,null);
    // The statement belongs to this transaction, never to the scan cache.
    let statement;
    return raw=>{
      seen++;
      const saved=typeof raw==='string'&&raw.length<=512&&entries.get(raw);
      if(saved)return saved.value;
      statement??=db.prepare('SELECT '+profileForPerson+' AS body FROM (SELECT ? AS person) p');
      return resolve(raw,statement.get(raw).body);
    };
  };
  return choose;
}
function addAuthor(authors,choice,generation,position,tie,ordinal){
  if(!choice)return;
  const {id}=choice;
  const rank={generation,position,tie,ordinal},old=authors.get(id);
  if(!old)authors.set(id,{first:rank,last:rank,choice});
  else{
    if(precedesInWork(rank,old.first))old.first=rank;
    if(precedesInWork(old.last,rank)){
      old.last=rank;
      old.choice=choice;
    }
  }
}
// Keep only IDs and ranks until the next verified read. A single normal
// slice can expand to nearly 100,000 collaborators, so neither the payloads
// nor a database handle may be retained across the yield.
function expandCredits(db,pending,authors,resolveChoice){
  const profiles=db.prepare('SELECT 1 FROM source_creator_profiles LIMIT 1').get();
  const cached=resolveChoice.nextSlice(db,profiles);
  const lookup=profiles&&!cached?profileForPerson:'NULL';
  const rows=db.prepare(`SELECT p.person,${lookup},p.ordinal FROM (
    SELECT t.value AS person,t.key+1 AS ordinal FROM works w
    CROSS JOIN json_each(coalesce(json_extract(w.body,'$.coAuthors'),'[]')) t WHERE w.id=?
  ) p`);
  rows.setReadBigInts(true);
  rows.setReturnArrays(true);
  const start=performance.now();
  // Finish a work intact. A time budget lets cheap, repeated lists share
  // a transaction; cap the group even with a coarse or stationary clock.
  for(let i=0;i<96&&pending.length;i++){
    const {id,generation,position,tie}=pending.pop();
    for(const [raw,profile,ordinal] of rows.iterate(id)){
      const choice=cached?cached(raw):resolveChoice(raw,profile);
      addAuthor(authors,choice,generation,position,tie,ordinal);
    }
    if((cached&&resolveChoice.deferMore())||performance.now()-start>=8)break;
  }
}
function authorSlice(db,options,member,range,authors,resolveChoice,pending) {
  const {from,args,filtered}=build({...options,credits:true},undefined,undefined,range.ids);
  // Match v28.sql. A long credit falls back to the original JSON, including
  // the entire ordered collaborator list. Shared profiles are always live.
  const author=indexedField("json_extract(w.body,'$.author')",512);
  // A NULL in the covering index means this list needs a separate slice.
  const field="coalesce(json_extract(w.body,'$.coAuthors'),'[]')";
  const others=`CASE WHEN octet_length(${field})<=320 THEN ${field} END`;
  // This page already needs the resolved object. Read both inputs directly
  // instead of serializing each normalized person in SQLite and reparsing it.
  // Check profile presence inside the same short transaction as this slice.
  const profiles=db.prepare('SELECT 1 FROM source_creator_profiles LIMIT 1').get();
  const cached=resolveChoice.nextSlice(db,profiles);
  if(cached){
    let collaborators;
    function accept(generation,position,tie,raw,extra,id){
      addAuthor(authors,cached(raw),generation,position,tie,0n);
      if(extra==='[]')return;
      if(extra===null||resolveChoice.deferMore()){
        pending.push({id:member?tie:id,generation,position,tie});
        return;
      }
      const single=resolveChoice.single(extra);
      if(single!==undefined){
        addAuthor(authors,single,generation,position,tie,1n);
        return;
      }
      if(!collaborators){
        collaborators=db.prepare('SELECT key+1,value FROM json_each(?)');
        collaborators.setReadBigInts(true);
        collaborators.setReturnArrays(true);
      }
      for(const [ordinal,person] of collaborators.iterate(extra))
        addAuthor(authors,cached(person),generation,position,tie,ordinal);
    }
    const params=[...args,...range.args];
    const column=member?'m.work_id':'w.id';
    function statement(publisher,order=''){
      const sql=`SELECT m.order_generation,m.position,${member?'m.work_id':'w.rowid'},
        ${publisher},${others}${member?'':',w.id'}${from}${range.sql}${order}`;
      const stmt=db.prepare(sql);
      stmt.setReadBigInts(true);
      stmt.setReturnArrays(true);
      return stmt;
    }
    // Stay within the original checked ID range. Only short projections
    // can be materialized in bulk. A long publisher resumes streaming
    // from the last fully consumed batch, not from the last row fetched.
    if(!filtered&&range.cursor!==undefined){
      const limit=256;
      const batch=statement(shortField("json_extract(w.body,'$.author')",512),` ORDER BY ${column} LIMIT ${limit}`);
      for(;;){
        const rows=batch.all(...params);
        if(rows.some(row=>row[3]===null))break;
        for(const row of rows)accept(...row);
        if(rows.length<limit)return resolveChoice.repeated();
        const last=rows.at(-1)[member?2:5];
        if(last===range.next)return resolveChoice.repeated();
        params[args.length]=last;
      }
    }
    const works=statement(`coalesce(${author},'{}')`);
    for(const row of works.iterate(...params))accept(...row);
    return;
  }
  const lookup=profiles?profileForPerson:'NULL';
  const rows=db.prepare(`WITH credits AS MATERIALIZED (
    SELECT m.order_generation AS generation,m.position,${member?'m.work_id':'w.rowid'} AS tie,
      ${author} AS author,${others} AS others${member?'':',w.id AS work_id'}${from}${range.sql}
    ), participants AS (
      SELECT generation,position,tie,0 AS ordinal,coalesce(author,'{}') AS person,
        CASE WHEN others IS NULL THEN ${member?'tie':'work_id'} END AS deferred FROM credits
      UNION ALL SELECT generation,position,tie,t.key+1,t.value,NULL FROM credits,json_each(credits.others) t
    ) SELECT p.person,${lookup},generation,position,tie,ordinal,deferred FROM participants p`);
  rows.setReadBigInts(true);
  rows.setReturnArrays(true);
  for(const [raw,profile,generation,position,tie,ordinal,deferred] of rows.iterate(...args,...range.args)){
    if(deferred!==null)pending.push({id:deferred,generation,position,tie});
    addAuthor(authors,resolveChoice(raw,profile),generation,position,tie,ordinal);
  }
}
function tagSlice(db,options,member,range,local,tags) {
  const {from,args}=build(options,undefined,local,range.ids);
  const columns=local?'t.tag,t.rowid AS ordinal':'t.value AS tag,t.key AS ordinal';
  const sql=`SELECT ${columns},m.order_generation AS generation,m.position,
    ${member?'m.work_id':'w.rowid'} AS tie${from}${range.sql}`;
  const rows=db.prepare(sql);
  rows.setReadBigInts(true);
  rows.setReturnArrays(true);
  for(const [value,ordinal,generation,position,tie] of rows.iterate(...args,...range.args)){
    const row={ordinal,generation,position,tie};
    const tag=typeof value==='bigint'?Number(value):value;
    const old=tags.get(tag);
    if(!old){tags.set(tag,row);continue;}
    // The original personal-tag query takes min(work rank) and
    // min(tag rowid) independently. Source tags use the first array index.
    if(local){
      if(row.ordinal<old.ordinal)old.ordinal=row.ordinal;
      if(earlier(row,old)){row.ordinal=old.ordinal;tags.set(tag,row);}
    }else if(precedesInWork(row,old))tags.set(tag,row);
  }
}
// Work ranks have already been resolved. Only the next row of each run
// can win. Keep the winning run at each node and update one path at a time.
async function mergeAuthorChoices(runs,count,compare,checkpoint,choices=new Array(count)){
  let width=1;
  while(width<runs.length)width*=2;
  const tree=new Int32Array(width*2).fill(-1),next=new Uint32Array(runs.length);
  const winner=(a,b)=>a<0?b:b<0?a:compare(runs[a][next[a]],runs[b][next[b]])<=0?a:b;
  for(let i=0;i<runs.length;i++)tree[width+i]=i;
  for(let i=width-1;i>0;i--)tree[i]=winner(tree[2*i],tree[2*i+1]);
  let at=0;
  while(tree[1]>=0){
    const id=tree[1],run=runs[id];
    let leaf=width+id;
    // Copy the run only if its end strictly precedes every rival head.
    let whole=next[id]===0;
    if(whole){
      const end=run[run.length-1];
      for(let k=leaf;k>1;k>>=1){
        const other=tree[k^1];
        if(other>=0&&compare(end,runs[other][next[other]])>=0){whole=false;break;}
      }
    }
    // Consecutive rows keep the same cancellation and version check budget.
    const end=whole?run.length:next[id]+1;
    while(next[id]<end){
      choices[at++]=run[next[id]++].choice;
      if(at%4096===0)await checkpoint();
    }
    if(next[id]===run.length){
      tree[leaf]=-1;
      runs[id]=null;
    }
    while((leaf>>=1)>0)tree[leaf]=winner(tree[2*leaf],tree[2*leaf+1]);
  }
  return choices;
}

// Large, unordered label sets can spend longer in the locale sort than in
// SQLite. Sort short runs and merge only as far as this page needs.
// For large author maps, fill final offsets as each block is sorted.
// A later overlap invalidates the prefix through that block, including
// earlier blocks which looked disjoint. Recheck after a partial block
// before starting that merge. Tags still use the paged merge below.
async function sortedChoices(entries,compare,query,limit,checkpoint,ranking){
  const runs=[];
  let block=[],n=0;
  const choices=ranking?new Array(ranking.size):null;
  let highest,overlap=0;
  function sortBlock(){
    if(!block.length)return;
    runs.push(block.sort(compare));
    if(!ranking)return;
    const last=block.at(-1);
    if(highest&&compare(highest,block[0])>0)overlap=runs.length;
    else for(let i=0;i<block.length;i++)choices[n-block.length+i]=block[i].choice;
    if(!highest||compare(highest,last)<0)highest=last;
  }
  for(const label of entries){
    if(!query || String(label??'').toLocaleLowerCase().includes(query))block.push(label);
    if(++n%4096===0){
      sortBlock();
      block=[];
      await checkpoint();
    }
  }
  sortBlock();
  if(ranking){
    ranking.clear();
    if(!overlap)return choices;
    if(block.length)await checkpoint();
    runs.length=overlap;
    return mergeAuthorChoices(runs,n,compare,checkpoint,choices);
  }
  while(runs.length>1){
    const a=runs.shift(),b=runs.shift(),out=[];
    let i=0,j=0;
    while(out.length<limit && (i<a.length || j<b.length)){
      out.push(j===b.length || (i<a.length && compare(a[i],b[j])<=0)?a[i++]:b[j++]);
      if(++n%4096===0)await checkpoint();
    }
    runs.push(out);
  }
  return runs[0]??[];
}
function tagPage(labels,q,page,offset) {
  const items=[];
  let n=0;
  for(const label of labels){
    if(q && !String(label??'').toLocaleLowerCase().includes(q))continue;
    if(n++<offset)continue;
    if(items.length===50)return {items,hasMore:true,page};
    items.push([label,label]);
  }
  return {items,hasMore:false,page};
}

// Only a hint for short waits during reopen. Do not touch LRU ordering
// or deserialize the results. The final query checks the lease again.
export function preparedLookup(db,owner,request,choices,first,projection) {
  if(request.kind==='list-works'){
    const search=dbSearches.get(db);
    if(first)return search.cache.size>0;
    const {source,filter}=scopeOptions(request.payload),member=textSource(source);
    const prior=search.cache.get(JSON.stringify([member,filter.query]));
    const complete=projection?.member===member&&!projection.partial;
    if(!prior&&!complete)return false;
    const revision=search.searchRevision(catalogueRevision(db),member);
    return (complete&&projection.revision===revision)||prior?.revision===revision;
  }
  if(!choices.authors)return false;
  if(first)return true;
  const {scope}=choiceOptions(request.payload);
  if(scope.filter.downloaded!=='all'||scope.filter.content==='partial')return false;
  return choices.authors.key===displayKey(db,context(db,scope,owner),owner,'authors');
}

// A returned page belongs to the caller. Keep an independent copy of
// at most 50 pairs, never the mutable response or an open reader.
function copyAuthorHead({items,hasMore,page}) {
  return {items:items.map(([id,label])=>[id,label]),hasMore,page};
}

async function indexedAuthors(read,owner,signal,cache,expectedRevision,{scope,q,page,offset}) {
  const index=cache.catalogueIndex;
  const plain=scope.source==='total'&&JSON.stringify(scope.filter)===JSON.stringify(scopeOptions({}).filter);
  signal?.throwIfAborted();
  const initial=read(db=>{
    const view=index.current();
    let stamp;
    if(!view?.available(plain&&!offset ? current=>{stamp=current;} : undefined))return;
    const ctx=context(db,scope,owner),{revision}=ctx;
    if(expectedRevision!==undefined && dbSearches.get(db).searchRevision(revision,scope.source)!==expectedRevision)throw expired();
    if(cache.authors && cache.authors.key===displayKey(db,ctx,owner,'authors'))
      return {cached:authorPage(cache.authors.choices,q,page,offset)};
    // A visibility edit may change the index stamp without changing the
    // catalogue revision. Require both and the same live publisher.
    const prior=cache.rankHead;
    if(stamp && prior?.stamp===stamp && prior.scope===ctx.scope &&
        prior.q===q && prior.view.deref()===view)
      return {cached:copyAuthorHead(prior.value),repeat:true};
    const value=plain ? view.ranked({q,page,offset}) : undefined;
    return {view,revision,value,stamp,scope:ctx.scope,hits:ctx.matches};
  });
  if(initial?.repeat)index.onRepeat?.();
  if(!initial || initial.cached)return initial;
  const {view,revision,value,hits}=initial;
  if(value){
    if(initial.stamp){
      const units=value.items.reduce((n,[id,label])=>n+id.length+label.length,0);
      cache.rankHead=units<=32768 ? {stamp:initial.stamp,scope:initial.scope,
        view:new WeakRef(view),q,value:copyAuthorHead(value)} : undefined;
    }
    index.onAuthors?.();
    return {value};
  }
  if(plain)return;
  const guard=()=>read(db=>{
    if(index.current()!==view||catalogueRevision(db)!==revision||!view.available())throw expired();
  });
  try{
    const ask=await view.authorScope(scope,{signal,guard,knownHits:hits});
    const result=await ask({page,query:q});
    signal?.throwIfAborted();
    guard();
    if(!result)return {retry:revision};
    if(result.path!=='scan')index.onAuthors?.();
    return {value:result.value};
  }catch(error){
    signal?.throwIfAborted();
    if(!copyLost(view,error))throw error;
    return {retry:revision};
  }
}

export async function interactiveChoices(read,input,owner,signal,cache,expectedRevision){
  const {kind,scope,q,page,offset}=choiceOptions(input);
  if(cache.catalogueIndex && kind==='authors' && (scope.source==='total'||/^folder:[0-9]+$/.test(scope.source)) &&
      q.isWellFormed() && scope.filter.content==='all' && scope.filter.downloaded==='all' && scope.filter.source==='all'){
    const result=await indexedAuthors(read,owner,signal,cache,expectedRevision,{scope,q,page,offset});
    if(result?.value||result?.cached)return result.value??result.cached;
    if(result?.retry!==undefined){
      const original=read;
      read=fn=>original(db=>{
        if(catalogueRevision(db)!==result.retry)throw expired();
        return fn(db);
      });
    }
  }
  const shared=kind==='authors'?cache.rangeStarts:null;
  // This count is scoped to the current grant. Concurrent scans must each
  // withdraw their own hint, including on abort, revision loss or failure.
  let offered=false;
  function withdraw(){
    if(!offered)return;
    offered=false;
    shared.authorScans--;
    signal?.removeEventListener('abort',withdraw);
  }
  function offer(eligible){
    if(!eligible)return withdraw();
    if(!shared||offered||signal?.aborted)return;
    shared.authorScans=(shared.authorScans??0)+1;
    offered=true;
    signal?.addEventListener('abort',withdraw,{once:true});
  }
  try{
    return await scanChoices(read,{kind,scope,q,page,offset},owner,signal,cache,expectedRevision,offer);
  }finally{withdraw();}
}

async function scanChoices(read,{kind,scope,q,page,offset},owner,signal,cache,expectedRevision,offer){
  const local=kind==='myTags',authors=kind==='authors',member=textSource(scope.source);
  const entries=new Map();
  let key,cursor,matched,options,index=0,done=false,choices;
  // A single work may have dozens of co-creators. Start small and
  // adjust after each closed transaction, independent of the ID cursor.
  // Only two consecutive moderate reads after we have actually seen
  // more than 8,192 distinct identities may probe the existing ceiling.
  let size=authors?32:1536;
  let steady=0;
  const reusable=scope.filter.downloaded==='all' && scope.filter.content!=='partial';
  const resolveChoice=authors?createAuthorLookup(authorChoice):null;
  const pending=[];
  function collect(db,range){
    if(authors)return authorSlice(db,options,member,range,entries,resolveChoice,pending);
    else tagSlice(db,options,member,range,local,entries);
  }
  function verify(db){
    const ctx=context(db,scope,owner);
    if(expectedRevision!==undefined && dbSearches.get(db).searchRevision(ctx.revision,member)!==expectedRevision)throw expired();
    const current=displayKey(db,ctx,owner,kind);
    if(key!==undefined && key!==current)throw expired();
    if(key===undefined){
      key=current;
      if(reusable && cache[kind]?.key===key)return;
      options=ctx.options;
      if(ctx.matches!==undefined){
        matched=JSON.parse(ctx.matches);
        options.filter.query='';
      }
    }
  }
  const checkpoint=async ()=>{
    await new Promise(resolve=>setImmediate(resolve));
    signal?.throwIfAborted();
    read(verify);
  };
  const turn = scanTurn(cache.rangeStarts);
  do {
    // Resolve cache hits and single-slice choices without a timer.
    await turn(signal, authors && key !== undefined);
    let fullyReused=false;
    signal?.throwIfAborted();
    const began=performance.now();
    read(db=>{
      verify(db);
      if(reusable && cache[kind]?.key===key){choices=cache[kind].choices;done=true;return;}
      // A verified empty set of text hits cannot contribute any choices.
      // Return the empty page without evicting the last populated scope.
      if(matched?.length===0){choices=[];done=true;return;}
      if(scope.source==='empty' || (local && !cursor && !index && !db.prepare('SELECT 1 FROM work_tags LIMIT 1').get())){
        done=true;
        return;
      }
      if(matched){
        const ids=matched.slice(index,index+size);
        index+=ids.length;
        done=index>=matched.length;
        if(ids.length)collect(db,{sql:'',args:[],ids:JSON.stringify(ids)});
        return;
      }
      // Only an unfiltered, fully reused total-favorites range can
      // continue. The next range may contain unfamiliar credits, so cap
      // both the number of ranges and the time to start another one.
      for(let pass=1;;pass++){
        const range=workRange(db,member,cursor,size);
        const repeated=collect(db,range);
        fullyReused=!!repeated;
        cursor=range.next;
        done=cursor===undefined;
        if(done||!repeated||pending.length||member!=='total'||cache.rangeStarts?.active||
           size!==1536||pass>=3||performance.now()-began>=7)break;
      }
    });
    const elapsed=performance.now()-began;

    // Only the last complete range of this transaction is evidence for
    // the next turn. Stop on new credits, pending expansion or a large map.
    if(authors)offer(fullyReused&&!done&&!pending.length&&!matched&&member==='total'&&entries.size<=8192);
    const mayGrow=authors&&member==='total'&&!matched&&!pending.length&&!cache.rangeStarts?.active&&
      entries.size>8192&&size===1024&&elapsed>=9&&elapsed<11.5;
    steady=mayGrow?steady+1:0;
    if(steady===2)size=1536;
    else if(elapsed>16)size=Math.max(16,Math.floor(size/2));
    else if(elapsed<9)size=Math.min(1536,size*2);
    while(pending.length){
      await new Promise(resolve=>setImmediate(resolve));
      signal?.throwIfAborted();
      read(db=>{
        verify(db);
        expandCredits(db,pending,entries,resolveChoice);
      });
    }
  }while(!done);
  if(authors){
    if(!choices){
      const compare=(a,b)=>precedesInWork(a.first,b.first)?-1:precedesInWork(b.first,a.first)?1:0;
      // For three or more runs, avoid repeatedly copying intermediate lists.
      const direct=entries.size>8192;
      const ordered=await sortedChoices(entries.values(),compare,'',Infinity,checkpoint,direct?entries:undefined);
      choices=direct?ordered:ordered.map(row=>row.choice);
      signal?.throwIfAborted();
      read(verify);
      if(reusable)cache[kind]={key,choices};
    }
    return authorPage(choices,q,page,offset);
  }
  if(!choices){
    const collator=new Intl.Collator('zh-CN');
    const compare=(x,y)=>{
      const diff=collator.compare(x,y);
      if(diff)return diff;
      const a=entries.get(x),b=entries.get(y);
      if(earlier(a,b))return -1;
      if(earlier(b,a))return 1;
      return a.ordinal<b.ordinal?-1:a.ordinal>b.ordinal?1:0;
    };
    if(entries.size>4096){
      const result=await sortedChoices(entries.keys(),compare,q,offset+51,checkpoint);
      signal?.throwIfAborted();
      read(verify);
      return tagPage(result,'',page,offset);
    }
    choices=[...entries.keys()].sort(compare);
    read(verify);
    if(reusable && choices.reduce((sum,x)=>sum+String(x).length,0)<=512*1024)
      cache[kind]={key,choices};
  }
  return tagPage(choices,q,page,offset);
}

// Only visible membership counts are reusable. Names, order and removal
// flags live in read_sources, which may change without a catalogue revision.
function sourceGroupCounts(db,ctx,owner,kind,cache) {
  // Visit a work's memberships together to avoid seeking its visibility
  // entry again for every folder on a large library.
  const sql=`SELECT s.source_id,count(*) n FROM source_members s INDEXED BY catalogue_work_sources
    CROSS JOIN works w INDEXED BY catalogue_text_fields ON w.id=s.work_id
    WHERE ${kind==='library-folders'?collections:authors} AND ${visibleRecord} GROUP BY s.source_id`;
  const direct={sql,args:[]};
  if(!dbSearches.get(db)?.viewRevision)return direct;
  const key=displayKey(db,ctx,owner);
  if(cache.groups?.key!==key || cache.groups.kind!==kind){
    const groups=[];
    let units=0;
    for(const {source_id,n} of db.prepare(sql).iterate()){
      units+=source_id.length+16;
      if(groups.length>=4096 || units>262144)return direct;
      groups.push([source_id,n]);
    }
    const json=JSON.stringify(groups);
    if(json.length>262144)return direct;
    cache.groups={key,kind,json};
  }
  return {sql:'SELECT value->>0 source_id,value->>1 n FROM json_each(?)',args:[cache.groups.json]};
}

export function catalogueChoices(db, input, owner, authorCache = {}) {
  const {kind,scope,q,page,offset}=choiceOptions(input);
  const ctx=context(db,scope,owner);
  const {from,args,order}=ctx;
  if (kind.startsWith('library-')) {
    const id = "CASE WHEN s.source_id='total' THEN '__all__' ELSE substr(s.source_id,8) END";
    const name = "CASE WHEN s.source_id='total' THEN '总收藏' ELSE coalesce(nullif(r.name,''),substr(s.source_id,8)) END";
    const visible=sourceGroupCounts(db,ctx,owner,kind,authorCache);
    // Rank once per source, not once per work. Clamp out-of-range pages
    // within the same query so a later deletion still returns the last page.
    const items=db.prepare(`WITH visible AS MATERIALIZED (${visible.sql}), listed AS (
      SELECT ${id} id,${name} name,s.n count,(r.added=0 OR r.missing=1) removed,
        count(*) OVER() total,row_number() OVER(
          ORDER BY (s.source_id='total') DESC,r.rowid IS NULL,r.rowid,s.source_id) AS pos
      FROM visible s LEFT JOIN read_sources r ON r.source_id=s.source_id
      WHERE instr(cx_lower((${name})||' '||s.source_id),?)>0
    ) SELECT * FROM listed WHERE (pos-1)/50=min(?,(total-1)/50) ORDER BY pos`).all(...visible.args,q,page-1);
    const pages=Math.max(1,Math.ceil((items[0]?.total??0)/50));
    for(const row of items){delete row.pos;delete row.total;}
    return {items,page:Math.min(page,pages),pages};
  }
  if (kind === 'authors') {
    return authorChoicePage(db, ctx, authorCache, q, page, offset, displayKey(db,ctx,owner,kind));
  }
  const ordered = `SELECT w.id,w.body,row_number() OVER(ORDER BY ${order}) AS rank${from}`;
  // Node SQLite has no custom collation hook. Sort distinct matching labels on
  // the NAS with the renderer's locale, retaining first occurrence for equal labels.
  const sourceTags = `WITH ordered AS (${ordered}), seen AS (SELECT t.value AS tag,rank,t.key AS ordinal,
      row_number() OVER(PARTITION BY t.value ORDER BY rank,t.key) AS occurrence FROM ordered,json_each(ordered.body,'$.tags') t)
      SELECT tag FROM seen WHERE occurrence=1 AND instr(cx_lower(tag),?)>0 ORDER BY rank,ordinal`;
  const localTags = `WITH ordered AS (${ordered}) SELECT t.tag FROM ordered JOIN work_tags t ON t.work_id=ordered.id
      WHERE instr(cx_lower(t.tag),?)>0 GROUP BY t.tag ORDER BY min(rank),min(t.rowid)`;
  const rows = db
    .prepare(kind === 'myTags' ? localTags : sourceTags)
    .all(...args, q);
  const collator = new Intl.Collator('zh-CN');
  rows.sort((a, b) => collator.compare(a.tag, b.tag));
  return {
    items: rows.slice(offset, offset + 50).map((r) => [r.tag, r.tag]),
    hasMore: rows.length > offset + 50,
    page
  };
}
// Only the preflight can stop at the signed scope. The downstream command
// still checks membership and materializes its targets inside the writer.
export function confirmedSelection(db, input, owner, { collect = false, paged = false, preview = false, ordered = false, checkSearch = false } = {}) {
  const {from,args,order,scope,revision,needsSearch}=context(db,input,owner);
  if (input.scope !== scope || input.revision !== revision || typeof input.all !== 'boolean') throw expired();
  const ids = strings(input.ids, 10000);
  if (ids.some((id) => !idPattern.test(id))) throw invalid();
  if(checkSearch)return {needsSearch};
  // A second eviction cannot force a synchronous full scan inside a write.
  if(needsSearch&&owner.prepared?.requireSearch)throw expired();
  const membership = 'w.id IN (SELECT value FROM json_each(?))';
  const inside = db
    .prepare('SELECT count(*) AS n' + from + ' AND ' + membership)
    .get(...args, JSON.stringify(ids)).n;
  if (inside !== ids.length) throw expired();
  const selection = from + ' AND ' + (input.all ? 'NOT ' : '') + membership,
    params = [...args, JSON.stringify(ids)];
  const count = db.prepare('SELECT count(*) AS n' + selection).get(...params).n;
  if ((collect || (paged && !preview)) && (!Number.isSafeInteger(input.confirmedCount) || input.confirmedCount !== count))
    throw expired();
  if(paged)return {count,revision,sql:'SELECT w.id'+(ordered?',(SELECT revision FROM download_work_versions v WHERE v.work_id=w.id) AS version':'')+selection+(preview && !ordered?'':' ORDER BY '+order),params};
  return collect
    ? db
        .prepare('SELECT w.id' + selection + ' ORDER BY ' + order)
        .all(...params)
        .map((r) => r.id)
    : { count, revision, scope };
}

// Recheck membership after a catalogue change; only original IDs can be admitted.
export function currentSelectionMembers(db,selection,owner,ids) {
  const {from,args}=context(db,{...selection,revision:undefined},owner);
  return new Set(db.prepare('SELECT w.id'+from+' AND w.id IN (SELECT value FROM json_each(?))').all(...args,JSON.stringify(ids)).map(row=>row.id));
}

export function confirmedPage(db,query,offset) {
  if(catalogueRevision(db)!==query.revision)throw failure(409,'STALE_SELECTION','导出清单已变化，请重新确认选择。');
  installFunctions(db);
  return db.prepare(query.sql+' LIMIT 64 OFFSET ?').all(...query.params,offset);
}

// The on-disk projection must use the exact same text, profile resolution,
// membership filters and author order as a main-database read.
export const indexOperations=Object.freeze({
  searchText,profileForPerson,visibleRecord,installFunctions,foldText,authorChoice,
  scopeOptions,choiceOptions,catalogueRevision,workRange,build,sortedChoices,earlier
});
