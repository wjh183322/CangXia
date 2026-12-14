import {hasMedia,hasAudio,hasVisualMedia,mediaBytes,checking,complete,savedStatus,installDownloadStatus} from './download-resources.mjs';
import {mediaList,displayCover} from './media.mjs';
import { createHmac } from 'node:crypto';
import {
  creatorIndex,
  creatorKey,
  matchesCreator,
  normalizeCreator,
  withCreatorProfile
} from '../shared/creators.mjs';
import { contentHash } from '../shared/backup-protocol.mjs';
import { failure } from './service-error.mjs';
import { readWorkDetail } from './read-sources.mjs';

const invalid = () => failure(400, 'INVALID_CATALOGUE', '资料库查询参数无效。');
const expired = () => failure(409, 'CATALOGUE_CHANGED', '资料库或选择范围已变化，请重新核对选择。');
const pageSize = 20;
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
const srcState =
  "CASE WHEN json_extract(w.body,'$.remoteState')='unavailable' THEN 'unavailable' ELSE coalesce(json_extract(w.body,'$.sourceStatus.state'),'unchecked') END";
const bytes = mediaBytes;
export const visibleRecord = "(coalesce(json_extract(w.body,'$.readHidden'),0)=0 AND NOT EXISTS(SELECT 1 FROM removed_work_records r WHERE r.work_id=w.id))";
const collections = "(s.source_id='total' OR s.source_id LIKE 'folder:%')";
const authors = "s.source_id LIKE 'author:%'";
const memberOf = predicate => `EXISTS(SELECT 1 FROM source_members s WHERE s.work_id=w.id AND ${predicate})`;
export function libraryOverview(db) {
  const row = db.prepare(`WITH catalogue AS MATERIALIZED (
    SELECT w.id, ${visibleRecord} AS visible, ${bytes} AS bytes FROM works w
  ) SELECT count(*) AS total, coalesce(sum(bytes),0) AS bytes, count(bytes) AS mediaCount,
    count(*) FILTER(WHERE visible AND ${memberOf(collections)}) AS collections,
    count(*) FILTER(WHERE visible AND ${memberOf(authors)}) AS authors
    FROM catalogue w WHERE visible OR bytes IS NOT NULL`).get();
  return {counts:{all:row.total,collection:row.collections,author:row.authors},bytes:row.bytes,mediaCount:row.mediaCount};
}
const resolvedPerson = `cx_person(p.person,coalesce(
  (SELECT body FROM source_creator_profiles WHERE id='uid:'||json_extract(p.person,'$.uid')),
  (SELECT body FROM source_creator_profiles WHERE json_extract(body,'$.secUid')=nullif(json_extract(p.person,'$.secUid'),'') LIMIT 1)
))`;
const people = `SELECT ${resolvedPerson} AS person FROM catalogue_people p WHERE p.work_id=w.id`;
function installFunctions(db) {
  installDownloadStatus(db);
  db.function('cx_person', { deterministic: true }, (raw, body) => {
    const person = JSON.parse(raw);
    return JSON.stringify(
      body ? withCreatorProfile(person, creatorIndex([JSON.parse(body)])) : normalizeCreator(person)
    );
  });
  db.function('cx_author', { deterministic: true }, (raw, key) =>
    Number(matchesCreator(JSON.parse(raw), key))
  );
  db.function('cx_lower', { deterministic: true }, (s) => String(s ?? '').toLocaleLowerCase());
}
const personText = `SELECT group_concat(json_extract(person,'$.nickname')||' '||json_extract(person,'$.uniqueId')||' '||json_extract(person,'$.uid')||' '||json_extract(person,'$.secUid'),' ') FROM (${people})`;
const textPredicate = `(w.id=? OR instr(cx_lower(concat_ws(' ',w.title,json_extract(w.body,'$.title'),json_extract(w.body,'$.description'),(${personText}),(SELECT group_concat(value,' ') FROM json_each(w.body,'$.tags')),(SELECT group_concat(tag,' ') FROM work_tags WHERE work_id=w.id))),?)>0)`;
const dbSearches = new WeakMap();
export function useSearchCache(db, cache, searchRevision) {
  dbSearches.set(db, {cache, searchRevision});
}
// Membership-backed sources can seek within their own primary key instead of
// walking the whole archive when the user is searching a small collection.
function textSource(source) {
  return source === 'total' || source === 'empty' || /^(?:media-folder|folder|author):/.test(source)
    ? source.replace(/^media-folder:/, 'folder:') : '';
}
export async function prepareTextSearch(read, input, cache, signal, searchRevision) {
  const {source, filter: {query}} = scopeOptions(input);
  const member = textSource(source), key = JSON.stringify([member, query]);
  if (!query) return;
  const revision = read(catalogueRevision);
  if (input.revision != null && input.revision !== revision) throw expired();
  const textRevision = searchRevision(revision);
  if (cache.get(key)?.revision === textRevision) return textRevision;
  const ids = [];
  let cursor;
  do {
    await new Promise(resolve => setImmediate(resolve));
    signal?.throwIfAborted();
    const chunk = read(db => {
      if (searchRevision(catalogueRevision(db)) !== textRevision) throw expired();
      installFunctions(db);
      // Bound candidates before applying text matching, including for zero-hit terms.
      const continuation = cursor === undefined ? '' : member ? ' AND work_id>?' : ' WHERE id>?';
      const candidates = member
        ? `SELECT work_id FROM source_members WHERE source_id=?${continuation} ORDER BY work_id LIMIT 256`
        : `SELECT id AS work_id FROM works${continuation} ORDER BY id LIMIT 256`;
      const rows = db.prepare(`SELECT c.work_id cursor, CASE WHEN ${textPredicate} THEN w.id END id
        FROM (${candidates}) c CROSS JOIN works w ON w.id=c.work_id ORDER BY c.work_id`);
      return rows.all(query, query, ...(member ? [member] : []), ...(cursor === undefined ? [] : [cursor]));
    });
    for (const row of chunk) if (row.id !== null) ids.push(row.id);
    cursor = chunk.length === 256 ? chunk.at(-1).cursor : undefined;
  } while (cursor !== undefined);
  if (cache.size >= 8 && !cache.has(key)) cache.delete(cache.keys().next().value);
  cache.set(key, {revision:textRevision, ids: JSON.stringify(ids)});
  return textRevision;
}
function build({ source, sort, filter: f }, matches) {
  let from = ' FROM works w',
    order = 'w.rowid';
  const where = [], args = [];
  if (source === 'library' || source === 'maintenance') where.push(`(${visibleRecord} OR ${hasMedia})`);
  else if (source !== 'media') where.push(visibleRecord);
  if (source === 'empty') where.push('0');
  else if (['all','media','maintenance','library','library-collections','library-authors'].includes(source)) {
    if (source === 'library-collections') where.push(memberOf(collections));
    if (source === 'library-authors') where.push(memberOf(authors));
    from += " LEFT JOIN source_members m ON m.work_id=w.id AND m.source_id='total'";
    order = 'm.position IS NULL,m.order_generation DESC,m.position,w.rowid';
  } else {
    from = ' FROM source_members m JOIN works w ON w.id=m.work_id';
    where.push('m.source_id=?');
    args.push(source.replace(/^media-folder:/, 'folder:'));
    order = 'm.order_generation DESC,m.position,m.work_id';
  }
  if (source === 'media' || source.startsWith('media-folder:')) where.push(hasMedia);
  if (sort !== 'original')
    order = bytes + ' IS NULL,' + bytes + (sort === 'size-desc' ? ' DESC,' : ' ASC,') + order;
  const add = (sql, arg) => {
    where.push(sql);
    args.push(arg);
  };
  if (f.content === 'records') where.push(`NOT ${hasMedia}`);
  if (f.content === 'files') where.push(hasMedia);
  if (f.content === 'partial') where.push(`${hasMedia} AND NOT (${checking}) AND NOT (${complete})`);
  if (f.type !== 'all') add("json_extract(w.body,'$.type')=?", f.type);
  if (f.source !== 'all') add(srcState + '=?', f.source);
  if (f.downloaded === 'complete') where.push(complete);
  if (f.downloaded === 'unsaved') where.push('NOT ' + hasMedia + ' AND NOT (' + checking + ')');
  if (f.downloaded === 'missing')
    where.push(`(${srcState})<>'unavailable' AND NOT (${checking}) AND NOT coalesce((${complete}),0)`);
  if (f.downloaded === 'checking') where.push(checking);
  if (f.author) add(`EXISTS(SELECT 1 FROM (${people}) WHERE cx_author(person,?))`, f.author);
  for (const [list, mode, sub, column] of [
    [f.tags, f.tagMode, "json_each(w.body,'$.tags')", 'value'],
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
  if (f.query) {
    if (matches !== undefined) add('w.id IN (SELECT value FROM json_each(?))', matches);
    else {
      add(textPredicate, f.query);
      args.push(f.query);
    }
  }
  return { from: from + ' WHERE ' + where.join(' AND '), args, order };
}
function context(db, input, { grant }) {
  installFunctions(db);
  const options = scopeOptions(input),
    revision = catalogueRevision(db);
  if (input.revision != null && input.revision !== revision) throw expired();
  const scope = createHmac('sha256', grant.proof).update(contentHash({ options, revision })).digest('hex');
  const searches = dbSearches.get(db);
  const cached = options.filter.query && searches?.cache.get(JSON.stringify([textSource(options.source), options.filter.query]));
  return { ...build(options, cached && cached.revision === searches.searchRevision(revision) ? cached.ids : undefined), options, revision, scope };
}
function summary(db, id) {
  const detail = readWorkDetail(db, { id });
  const media = db
    .prepare(
      `SELECT ${hasAudio} AS audio,${hasVisualMedia} AS visual,${visibleRecord} AS record_visible,${complete} AS downloaded,${bytes} AS size,${savedStatus} AS saved_status FROM works w WHERE id=?`
    )
    .get(id);
  const rows = db
    .prepare(`SELECT ${resolvedPerson} AS person FROM catalogue_people p WHERE p.work_id=?`)
    .all(id);
  const index = creatorIndex(rows.map((x) => JSON.parse(x.person)));
  const author = withCreatorProfile(detail.author, index),
    coAuthors = (detail.coAuthors ?? []).map((p) => withCreatorProfile(p, index));
  const { images, ...fields } = detail;
  const coverFailure=db.prepare('SELECT version FROM maintenance_cover_failures WHERE work_id=?').get(id);
  const recordSources = db
    .prepare(
      "SELECT source_id FROM source_members WHERE work_id=? ORDER BY (source_id='total') DESC,source_id"
    )
    .all(id)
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
  installFunctions(db);
  const { light, ...card } = summary(db, id);
  const media=mediaList(db,id);
  const audioVersionMismatch=detail.type==='images' && !media.some(m=>m.key==='audio'&&m.saved) &&
    !!db.prepare("SELECT 1 FROM archive_resources WHERE work_id=? AND key='audio'").get(id);
  return { ...card, ...detail, media, audioVersionMismatch, hdCover: currentHDCover(db,id) ?? null, author: card.author, coAuthors: card.coAuthors };
}
export function listWorks(db, input, owner) {
  const ctx = context(db, input, owner),
    { from, args, order, revision, scope, options } = ctx;
  const base = build({ ...options, filter: scopeOptions({}).filter });
  const stats = db
    .prepare(
      "SELECT count(*) AS total,count(*) FILTER(WHERE json_extract(w.body,'$.type')='video') AS videos,count(*) FILTER(WHERE json_extract(w.body,'$.type')='images') AS images" +
        base.from
    )
    .get(...base.args);
  // Without extra predicates the source statistics already count this
  // exact result set, including record visibility and retained media.
  const total = from === base.from
    ? stats.total
    : db.prepare('SELECT count(*) AS n' + from).get(...args).n;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(pages, pageNumber(input.page ?? 1));
  const ids = db
    .prepare('SELECT w.id' + from + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?')
    .all(...args, pageSize, (page - 1) * pageSize)
    .map((row) => row.id);
  return { ids, items: ids.map((id) => summary(db, id)), page, pages, total, stats, revision, scope };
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
function authorChoicePage(db, { from, args, order, scope }, cache, query, page, offset) {
  if (cache.scope !== scope) {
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
      authors.set(id, {
        id,
        label: person.nickname,
        search: [person.nickname, person.uniqueId, person.secUid, person.uid, id].join(' ').toLocaleLowerCase()
      });
    }
    cache.authors = authors;
    cache.scope = scope;
  }
  const items = [];
  let matched = 0;
  for (const author of cache.authors.values()) {
    if (!author.search.includes(query)) continue;
    if (matched++ < offset) continue;
    if (items.length === 50) return { items, hasMore: true, page };
    items.push([author.id, author.label]);
  }
  return { items, hasMore: false, page };
}
export function catalogueChoices(db, input, owner, authorCache = {}) {
  const kind = option(input.kind, ['authors', 'tags', 'myTags', 'library-folders', 'library-authors']);
  const filter = scopeOptions(input).filter;
  if (kind === 'authors') filter.author = '';
  if (kind === 'tags') filter.tags = [];
  if (kind === 'myTags') filter.localTags = [];
  const ctx = context(db, { source: input.source ?? (kind === 'myTags' ? 'library' : 'total'), filter }, owner);
  const { from, args, order } = ctx;
  const q = value(input.query ?? '')
      .trim()
      .toLocaleLowerCase(),
    page = pageNumber(input.page ?? 1),
    offset = (page - 1) * 50;
  if (kind.startsWith('library-')) {
    const folders = kind === 'library-folders';
    const id = "CASE WHEN s.source_id='total' THEN '__all__' ELSE substr(s.source_id,8) END";
    const name = "CASE WHEN s.source_id='total' THEN '总收藏' ELSE coalesce(nullif(r.name,''),substr(s.source_id,8)) END";
    const groups = ` FROM source_members s JOIN works w ON w.id=s.work_id
      LEFT JOIN read_sources r ON r.source_id=s.source_id
      WHERE ${visibleRecord} AND ${folders ? collections : authors} AND instr(cx_lower((${name})||' '||s.source_id),?)>0
      GROUP BY s.source_id`;
    const total = db.prepare('SELECT count(*) n FROM (SELECT 1'+groups+')').get(q).n;
    const pages = Math.max(1, Math.ceil(total/50)), selectedPage = Math.min(page,pages);
    const items = db.prepare(`SELECT ${id} id,${name} name, count(*) count, (r.added=0 OR r.missing=1) removed${groups}
      ORDER BY (s.source_id='total') DESC,r.rowid IS NULL,r.rowid,s.source_id LIMIT 50 OFFSET ?`).all(q,(selectedPage-1)*50);
    return {items,page:selectedPage,pages};
  }
  if (kind === 'authors') {
    return authorChoicePage(db, ctx, authorCache, q, page, offset);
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
// Called inside the downstream command's write transaction. Materialize NAS-side only,
// before mutating anything, because the command may change its own filter or revision.
export function confirmedSelection(db, input, owner, { collect = false, paged = false, preview = false, ordered = false } = {}) {
  const { from, args, order, scope, revision } = context(db, input, owner);
  if (input.scope !== scope || input.revision !== revision || typeof input.all !== 'boolean') throw expired();
  const ids = strings(input.ids, 10000);
  if (ids.some((id) => !idPattern.test(id))) throw invalid();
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
