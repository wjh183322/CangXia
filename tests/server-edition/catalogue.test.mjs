import {finishFixtureSchema,projectionStamp} from './current-schema-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {openDownloadStore} from '../../server/download-store.mjs';
import { catalogueChoices, prepareTextSearch, useSearchCache, listWorks, confirmedSelection } from '../../server/catalogue.mjs';
import { openLibrary } from '../../server/library.mjs';
import { discoveryReads } from '../../server/read-sources.mjs';
import { createSessionService } from '../../server/session.mjs';
import { selectWorks } from '../../electron/filter.mjs';
import { creatorIndex, withCreatorProfile } from '../../shared/creators.mjs';
import {contentHash} from '../../shared/backup-protocol.mjs';

const first = 9007199254740993123n;
function fixture(t, n = 55, catalogueActions = {}, source, customize = work => work) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-catalogue-'));
  const library = openLibrary({ root, mode: 'init' });
  const works = Array.from({ length: n }, (_, i) => customize({
    id: String(first + BigInt(i)),
    name: '春日 ' + i,
    title: '春日 ' + i,
    type: i % 2 ? 'images' : 'video',
    description: '相册',
    author: { uid: '71', nickname: '树' },
    coAuthors: i % 3 ? [] : [{ uid: '42', nickname: '猫', secUid: 'sec42' }],
    tags: i % 2 ? ['A', 'B'] : ['A'],
    images: [],
    localTags: []
  }, i));
  const profile = { uid: '42', secUid: 'sec42', nickname: '新猫', uniqueId: 'cat' };
  library.write((db) => {
    const put = db.prepare('INSERT INTO works VALUES(?,?,?)'),
      member = db.prepare('INSERT INTO source_members VALUES(?,?,?,0)');
    for (const [i, w] of works.entries()) {
      put.run(w.id, w.name, JSON.stringify({ ...w, videoUrl: 'secret-synthetic', readHidden: false }));
      if (i < n - 1) {
        member.run('total', w.id, i);
        member.run('folder:77', w.id, n - i);
        if (i % 3 === 0) member.run('author:sec42', w.id, i);
      }
    }
    db.prepare('INSERT INTO source_creator_profiles VALUES(?,?)').run('uid:42', JSON.stringify(profile));
  });
  const sessions = createSessionService({ library, catalogueActions, source });
  t.after(() => {
    sessions.close();
    library.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const who = { accountId: 'a', deviceId: 'A' };
  const grant = sessions.acquire(who, {
    deviceId: 'A',
    libraryId: library.libraryId,
    instanceId: randomUUID(),
    operationId: randomUUID()
  });
  const query = (kind, payload) => sessions.query(who, grant, { kind, payload });
  return {
    library,
    root,
    works,
    profile,
    query,
    grant,
    sessions,
    who,
    action: (payload, operationId = randomUUID()) =>
      sessions.command(who, grant, { kind: 'catalogue-action', payload, operationId, entityVersion: 0 })
  };
}
test('catalogue preserves absolute independent positions, bounded pages and baseline text, creator and tag filters', (t) => {
  const { query, works, profile } = fixture(t);
  const page = (source, input = {}) => query('list-works', { source, ...input });
  assert.deepEqual(
    page('total', { page: 2 }).ids,
    works.slice(20, 40).map((w) => w.id)
  );
  assert.deepEqual(
    page('folder:77').ids,
    works
      .slice(0, -1)
      .reverse()
      .slice(0, 20)
      .map((w) => w.id)
  );
  assert.equal(page('all', { filter: { query: works.at(-1).id } }).total, 1);
  assert.equal(page('total', { filter: { query: works.at(-1).id } }).total, 0);
  for (const filter of [
    { query: '新猫' },
    { author: 'sec:sec42', type: 'images' },
    { tags: ['B', 'A'], tagMode: 'all' },
    { query: "%' OR 1=1 --" }
  ]) {
    const expected = selectWorks(works.slice(0, -1), { ...filter, creators: creatorIndex([profile]) });
    assert.deepEqual(
      page('total', { filter }).ids,
      expected.slice(0, 20).map((w) => w.id)
    );
  }
  assert.equal(query('catalogue-position', { source: 'folder:77', id: works[2].id }).position, 51);
  assert(!JSON.stringify(page('total')).includes('secret-synthetic'));
  assert.equal(query('state', {}).works.length, 0);
});
test('a cross-page scope excludes exceptions and expires on a metadata change before being used', (t) => {
  const { query, works, library } = fixture(t);
  const page = query('list-works', { source: 'all' });
  const input = { source: 'all', revision: page.revision, scope: page.scope, all: true, ids: [works[2].id] };
  assert.equal(query('resolve-selection', input).count, 54);
  assert.throws(() => query('resolve-selection', { ...input, source: 'total' }));
  library.write((db) => db.prepare('INSERT INTO work_tags VALUES(?,?)').run(works[0].id, '旅行'));
  assert.throws(() => query('resolve-selection', input), /重新/);
});

test('a confirmed action revalidates the count and revision inside the write transaction before applying any IDs', (t) => {
  let applied = [];
  const { query, works, library, action } = fixture(t, 55, {
    download: (_db, ids) => {
      applied.push(...ids);
      return { queued: ids.length };
    }
  });
  const { revision, scope } = query('list-works', { source: 'folder:77' });
  const selection = {
    source: 'folder:77',
    revision,
    scope,
    all: true,
    ids: [works[0].id],
    confirmedCount: 53
  };
  assert.throws(() => action({ action: 'download', selection: { ...selection, confirmedCount: 52 } }));
  assert.deepEqual(applied, []);
  const op = randomUUID(),
    payload = { action: 'download', selection };
  const receipt = action(payload, op);
  assert.deepEqual(
    applied,
    works
      .slice(1, -1)
      .reverse()
      .map((w) => w.id)
  );
  library.write((db) => db.prepare('INSERT INTO work_tags VALUES(?,?)').run(works[1].id, '月'));
  assert.deepEqual(action(payload, op), receipt);
  applied = [];
  assert.throws(() => action(payload), /重新/);
  assert.deepEqual(applied, []);
});

test('facets search beyond the first page, media only ordering, and detail expose safe metadata', (t) => {
  const { query, library, works } = fixture(t, 90),
    id = works[5].id;
  library.write((db) => {
    db.prepare(
      "UPDATE works SET body=json_set(body,'$.url',?,'$.author.token','synthetic-secret','$.coAuthors',json('[]'),'$.author.uid','82','$.author.nickname','夜') WHERE id=?"
    ).run('https://www.douyin.com/note/' + id + '?token=synthetic-secret', id);
    const insert = db.prepare('INSERT INTO work_tags VALUES(?,?)');
    for (let i = 0; i < 78; i++) insert.run(works[0].id, '标签' + String(i).padStart(3, '0'));
    const media = db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)');
    for (const [i, n] of [
      [4, 300],
      [2, 100]
    ])
      media.run('f' + i, works[i].id, i + '/video.mp4', n, 'a'.repeat(64));
  });
  assert.deepEqual(query('catalogue-choices', { kind: 'authors', source: 'total', query: '夜' }).items, [
    ['uid:82', '夜']
  ]);
  assert.equal(query('catalogue-choices', { kind: 'myTags', page: 2 }).items.length, 28);
  assert.deepEqual(query('catalogue-choices', { kind: 'myTags', query: '077' }).items, [
    ['标签077', '标签077']
  ]);
  assert.deepEqual(query('list-works', { source: 'media', sort: 'size-desc' }).ids, [
    works[4].id,
    works[2].id
  ]);
  assert.deepEqual(query('list-works', { source: 'total', filter: { downloaded: 'complete' } }).ids, []);
  library.write((db) => {
    db.prepare("INSERT INTO download_jobs VALUES('job',?,'complete')").run(works[2].id);
    db.prepare("INSERT INTO download_jobs VALUES('untyped-job',?,'complete')").run(works[4].id);
    db.exec("INSERT INTO archive_assets VALUES('f2','video','video','video/mp4',1)");
    db.prepare("INSERT INTO file_commits VALUES('verified',?,'f2','registered',?,1)").run(works[2].id,
      JSON.stringify({size:100,sha256:'a'.repeat(64),resourceIdentity:contentHash({workId:works[2].id,key:'video',kind:'video',sourceIdentity:null}),observationIdentity:null}));
    db.prepare("UPDATE works SET body=json_set(body,'$.localStatus','checking') WHERE id=?").run(works[0].id);
  });
  assert.deepEqual(query('list-works', { source: 'total', filter: { downloaded: 'complete' } }).ids, [
    works[2].id
  ]);
  assert(
    !query('list-works', { source: 'total', filter: { downloaded: 'missing' } }).ids.includes(works[0].id)
  );
  assert.deepEqual(query('list-works', { source: 'total', filter: { downloaded: 'checking' } }).ids, [
    works[0].id
  ]);
  const detail = query('work-detail', { id });
  assert.equal(detail.url, 'https://www.douyin.com/note/' + id);
  assert(!JSON.stringify(detail).includes('synthetic-secret'));
  assert.equal(detail.author.nickname, '夜');
});
test('account card file flags distinguish saved audio, mixed media and plain read records', t => {
  const {query,library,works}=fixture(t,6);
  library.write(db=>{
    const media=db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)');
    const typed=db.prepare('INSERT INTO archive_assets VALUES(?,?,?,?,1)');
    media.run('audio',works[0].id,'0/soundtrack.m4a',30,'a'.repeat(64));
    typed.run('audio','audio','audio','audio/mp4');
    media.run('legacy-audio',works[1].id,'1/配乐.MP3',20,'a'.repeat(64));
    media.run('mixed-audio',works[2].id,'2/audio.wav',10,'a'.repeat(64));
    media.run('mixed-image',works[2].id,'2/image.jpg',10,'a'.repeat(64));
    media.run('metadata',works[3].id,'3/info.json',10,'a'.repeat(64));
  });
  const cards=query('list-works',{source:'total'}).items;
  assert.deepEqual(cards.map(w=>[w.local,w.downloaded,w.localAudio,w.audioOnly]),[
    [true,false,true,true],[true,false,true,true],[true,false,true,false],
    [false,false,false,false],[false,false,false,false]
  ]);
});

test('thousands of synthetic rows stay paged on the server', (t) => {
  const { query, library, works } = fixture(t, 3001);
  const start = performance.now();
  assert.equal(query('list-works', { source: 'total', page: 140 }).ids.length, 20);
  assert.equal(query('list-works', { source: 'all', filter: { query: '新猫' } }).total, 1001);
  assert.equal(query('catalogue-position', { source: 'folder:77', id: works[3].id }).position, 2996);
  const plan = library.read((db) =>
    db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT work_id FROM source_members WHERE source_id='folder:77' ORDER BY order_generation DESC,position,work_id LIMIT 20"
      )
      .all()
  );
  assert(plan.some((r) => r.detail.includes('source_members_order')));
  t.diagnostic('3,001 works, page/search/position ' + Math.round(performance.now() - start) + ' ms');
});

test('author search in a 34,000-work account collection leaves time for renewal', t => {
  const images = Array.from({length: 12}, (_, i) => ({
    width: 1080, height: 1920, urls: ['https://example.invalid/media/' + i + '/' + 'a'.repeat(160)]
  }));
  const {query, sessions, who, grant} = fixture(t, 34001, {}, undefined, (work, i) => ({
    ...work, images, author: {uid: String(1000 + i % 6000), nickname: '作者' + i % 6000}
  }));
  const timings = [];
  function timed(label, fn) {
    sessions.renew(who, grant);
    const start = performance.now();
    const result = fn();
    timings.push([label, Math.round(performance.now() - start)]);
    return result;
  }
  const choices = queryText => query('catalogue-choices', {kind:'authors', source:'total', query:queryText});
  assert.equal(timed('open', () => choices('')).items.length, 50);
  for (const text of ['作', '作者', '作者5999']) {
    const report = timed(text, () => choices(text));
    if (text === '作者5999') assert.deepEqual(report.items, [['uid:6999', text]]);
  }
  assert.equal(timed('select', () => query('list-works', {source:'total', filter:{author:'uid:6999'}})).total, 5);
  t.diagnostic(JSON.stringify(Object.fromEntries(timings)) + ' ms');
  assert.ok(timings.every(([,ms]) => ms < 6000), 'each read fits inside the normal 8-second request deadline');
  assert.ok(timings.slice(1,4).every(([,ms]) => ms < 400), 'typing should only search the distinct authors');
});

test('manual creator lookup verifies each stored work participant before updating shared profiles', async (t) => {
  const epoch = randomUUID(),
    id = String(first),
    sec = 'MS4wLjABsynthetic001',
    other = 'MS4wLjABsynthetic002';
  let detailCalls = 0;
  const source = {
    account: () => ({ uid: '101', authEpoch: epoch }),
    readDetail: async () => {
      detailCalls++;
      throw Error('temporary detail failure');
    },
    lookupAuthor: async (_input, text) =>
      text.includes(other)
        ? { id: other, uid: '888', name: '冒名' }
        : { id: sec, uid: '71', name: '新作者', uniqueId: 'new' }
  };
  const { sessions, library, who, grant, query } = fixture(t, 55, {}, source);
  library.write((db) => {
    db.prepare('INSERT INTO source_account VALUES(1,?,?,?)').run('101', 'fixture', randomUUID());
    db.prepare(
      "UPDATE works SET body=json_set(body,'$.author.secUid',?,'$.coAuthors[0].secUid',?) WHERE id=?"
    ).run(sec, other, id);
  });
  const { registerReadHandlers } = await import('../../electron/server-reads.mjs');
  const handlers = new Map(),
    client = {
      epoch: 1,
      query,
      call: (route, payload) => sessions.sourceOperation(who, grant, route.split('/').pop(), payload),
      command: (input) => sessions.command(who, grant, input),
      signal: () => new AbortController().signal
    };
  registerReadHandlers({ ipc: (name, role, fn) => handlers.set(name, fn), client, notify: () => {} });
  const result = await handlers.get('refreshWorkCreators')(id);
  assert.equal(detailCalls, 1);
  assert.equal(
    library.read((db) => db.prepare('SELECT count(*) AS n FROM read_batches').get().n),
    0
  );
  assert.equal(
    library.read((db) => db.prepare('SELECT count(*) AS n FROM read_finalizers').get().n),
    0
  );
  assert.equal(result.updated, 1);
  assert.equal(query('work-detail', { id }).author.uniqueId, 'new');
  assert(!JSON.stringify(query('work-detail', { id })).includes('冒名'));
  assert.equal(query('state', {}).authors.length, 0);
  source.readDetail = async () => ({
    id,
    observedFields: ['coAuthors', 'name', 'videoUrls'],
    name: '不应替换',
    videoUrls: ['https://example.invalid/should-not-be-stored'],
    coAuthors: [{ uid: '823', nickname: '新共创' }],
    coAuthorsState: 'verified',
    creatorInfoVersion: 2,
    creatorsCheckedAt: '2026-11-26'
  });
  await handlers.get('refreshWorkCreators')(id);
  const after = query('work-detail', { id });
  assert.equal(after.coAuthors[0].nickname, '新共创');
  assert.equal(after.coAuthorsState, 'verified');
  assert.equal(after.name, '春日 0');
  assert.equal(
    library.read((db) => db.prepare('SELECT count(*) AS n FROM read_batches').get().n),
    0
  );
});

test('facet pages follow Chinese tag collation and first creator occurrence in each original source', (t) => {
  const { query, library, works } = fixture(t, 66);
  const labels = ['重庆', '阿坝', '武汉', '北京', '舟山', '成都'];
  const tags = works.map((_, i) => labels[i % labels.length] + i);
  const people = works.map((_, i) => ({
    uid: String(1000 + i),
    nickname: labels[(65 - i) % labels.length] + i
  }));
  const common = { uid: '999', nickname: '共创' };
  library.write((db) => {
    const update = db.prepare('UPDATE works SET body=? WHERE id=?'),
      mine = db.prepare('INSERT INTO work_tags VALUES(?,?)');
    for (const [i, w] of works.entries()) {
      update.run(JSON.stringify({ ...w, author: people[i], coAuthors: [common], tags: [tags[i]] }), w.id);
      mine.run(w.id, tags[i]);
    }
  });
  const pages = (kind, source) =>
    [1, 2].flatMap((page) => query('catalogue-choices', { kind, source, page }).items);
  const chinese = (a, b) => a.localeCompare(b, 'zh-CN');
  assert.deepEqual(
    pages('tags', 'total').map((row) => row[0]),
    tags.slice(0, -1).sort(chinese)
  );
  assert.deepEqual(
    pages('myTags', 'all').map((row) => row[0]),
    [...tags].sort(chinese)
  );
  for (const [source, list] of [
    ['total', people.slice(0, -1)],
    ['folder:77', people.slice(0, -1).reverse()]
  ]) {
    const expected = [list[0], common, ...list.slice(1)].map((p) => ['uid:' + p.uid, p.nickname]);
    assert.deepEqual(pages('authors', source), expected);
  }
});

test('author choices refresh after a rename or membership change and respect the current filters', t => {
  const {library, query, works} = fixture(t, 4);
  const choices = (search, filter) => query('catalogue-choices', {kind:'authors', source:'total', query:search, filter}).items;
  assert.deepEqual(choices('新猫'), [['uid:42', '新猫']]);
  library.write(db =>
    db.prepare("UPDATE source_creator_profiles SET body=json_set(body,'$.nickname',?) WHERE id='uid:42'").run('共创改名'));
  assert.deepEqual(choices('新猫'), []);
  assert.deepEqual(choices('改名'), [['uid:42', '共创改名']]);
  assert.deepEqual(choices('改名', {type:'images'}), []);
  assert.deepEqual(choices('改名', {type:'video'}), [['uid:42', '共创改名']]);
  library.write(db => db.prepare("DELETE FROM source_members WHERE source_id='total' AND work_id=?").run(works[0].id));
  assert.deepEqual(choices('改名', {type:'video'}), []);
});

test('archiving an author fences live reads and old confirmations, and re-add restores the same ordered catalogue', async (t) => {
  const sec = 'MS4wLjABtest0001',
    uid = '101',
    source = {
      account: () => ({ uid, authEpoch: 'fixture' }),
      lookupAuthor: async () => ({ id: sec, uid: '71', name: '树' })
    };
  const { library, works, query, sessions, who, grant } = fixture(t, 55, {}, source);
  library.write((db) => {
    db.prepare('INSERT INTO source_account VALUES(1,?,?,?)').run(uid, 'fixture', randomUUID());
    db.prepare('UPDATE source_members SET source_id=? WHERE source_id=?').run(
      'author:' + sec,
      'author:sec42'
    );
    db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run(
      'file',
      works[0].id,
      'video.mp4',
      20,
      'a'.repeat(64)
    );
  });
  const add = () =>
    sessions.sourceOperation(who, grant, 'author', { text: 'https://www.douyin.com/user/' + sec });
  const archive = (version, operationId = randomUUID()) =>
    sessions.command(who, grant, {
      kind: 'archive-author',
      entityVersion: version,
      payload: { id: sec },
      operationId
    });
  await add();
  const v = query('state', {}).authors[0].entityVersion;
  assert(Number.isSafeInteger(v));
  const before = query('list-works', { source: 'author:' + sec }).ids;
  library.write((db) =>
    db
      .prepare(
        "INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started) VALUES('job','101','epoch','boot',1,'running','date')"
      )
      .run()
  );
  assert.throws(() => archive(v), /读取/);
  library.write((db) => db.prepare("UPDATE read_batches SET status='stopped' WHERE id='job'").run());
  const op = randomUUID(),
    saved = archive(v, op);
  assert.deepEqual(archive(v, op), saved);
  assert.equal(query('state', {}).authors.length, 0);
  assert.equal(query('list-works', { source: 'total' }).total, 54);
  assert.equal(query('list-works', { source: 'media' }).total, 1);
  await add();
  assert.deepEqual(query('list-works', { source: 'author:' + sec }).ids, before);
  assert.throws(() => archive(v), /重新/);
});

test('a sparse raw author response keeps verified names in the shared profile and entry, and a later observed name replaces them', async (t) => {
  const sec = 'MS4wLjABrawlookup001',
    id = String(first),
    epoch = randomUUID();
  let response = { uid: '71', sec_uid: sec };
  const source = {
    ...discoveryReads(async (_input, request, parse) => {
      assert.equal(new URL(request.url).searchParams.get('sec_user_id'), sec);
      return parse({ status: 200, text: JSON.stringify({ status_code: 0, user: response }) });
    }),
    account: () => ({ uid: '101', authEpoch: epoch }),
    readDetail: async () => ({ id, statusOnly: true })
  };
  const { library, sessions, who, grant, query, works } = fixture(t, 55, {}, source);
  library.write((db) => {
    db.prepare('INSERT INTO source_account VALUES(1,?,?,?)').run('101', 'fixture', randomUUID());
    db.prepare("UPDATE works SET body=json_set(body,'$.author.secUid',?,'$.coAuthors',json('[]'))").run(sec);
  });
  const operation = (action, input) => sessions.sourceOperation(who, grant, action, input);
  const add = () => operation('author', { text: 'https://www.douyin.com/user/' + sec });
  const refresh = () => operation('creator-profiles', { id });
  await add();
  assert.equal(query('state', {}).authors[0].name, '未命名作者');
  response = { ...response, nickname: '已核实昵称', unique_id: 'durable' };
  await add();
  await refresh();
  delete response.nickname;
  delete response.unique_id;
  await refresh();
  await add();
  const profile = () =>
    library.read((db) =>
      JSON.parse(db.prepare("SELECT body FROM source_creator_profiles WHERE id='uid:71'").get().body)
    );
  assert.equal(profile().nickname, '已核实昵称');
  assert.equal(query('state', {}).authors[0].name, '已核实昵称');
  assert.equal(query('work-detail', { id: works[1].id }).author.nickname, '已核实昵称');
  response.nickname = '五月';
  await refresh();
  assert.equal(profile().nickname, '五月');
  assert.equal(profile().uniqueId, 'durable');
});

test('UID-only retained creators use verified shared secUid on detail failure and conflicting identity pairs stay isolated', async (t) => {
  const id = String(first),
    sec = 'MS4wLjABshared0001',
    wrong = 'MS4wLjABother0001',
    calls = [];
  const source = {
    account: () => ({ uid: '101', authEpoch: 'fixture' }),
    readDetail: async () => {
      throw Error('offline');
    },
    ...discoveryReads(async (_input, request, parse) => {
      const lookup = new URL(request.url).searchParams.get('sec_user_id');
      calls.push(lookup);
      return parse({
        status: 200,
        text: JSON.stringify({
          status_code: 0,
          user: { uid: '71', sec_uid: lookup, nickname: '实测名称', unique_id: 'verified' }
        })
      });
    })
  };
  const { library, sessions, who, grant } = fixture(t, 55, {}, source);
  library.write((db) => {
    db.prepare('INSERT INTO source_account VALUES(1,?,?,?)').run('101', 'fixture', randomUUID());
    db.prepare('INSERT INTO source_creator_profiles VALUES(?,?)').run(
      'uid:71',
      JSON.stringify({ uid: '71', secUid: sec, nickname: '历史名称' })
    );
    db.prepare("UPDATE works SET body=json_set(body,'$.coAuthors',json('[]')) WHERE id=?").run(id);
  });
  const refresh = () => sessions.sourceOperation(who, grant, 'creator-profiles', { id });
  assert.equal((await refresh()).updated, 1);
  assert.deepEqual(calls, [sec]);
  library.write((db) =>
    db.prepare("UPDATE works SET body=json_set(body,'$.author.secUid',?) WHERE id=?").run(wrong, id)
  );
  assert.equal((await refresh()).updated, 0);
  assert.deepEqual(calls, [sec]);
  library.read((db) => {
    const p = JSON.parse(db.prepare("SELECT body FROM source_creator_profiles WHERE id='uid:71'").get().body);
    assert.equal(p.secUid, sec);
    assert.equal(p.nickname, '实测名称');
  });
});

test('folder media and its count require a visible record even with stale membership', t => {
  const {query, library, works} = fixture(t, 4);
  library.write(db => {
    db.exec(`INSERT INTO source_account VALUES(1,'88','用户','fixture');
      INSERT INTO read_sources VALUES('folder:77','88','收藏夹','{"id":"77","name":"收藏夹"}',1,0);
      INSERT INTO removal_batches VALUES('removed','a','records',0,'done',0,'{}')`);
    db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?").run(works[0].id);
    db.prepare("INSERT INTO removed_work_records VALUES(?, 'removed')").run(works[1].id);
    for (const work of works.slice(0,3)) {
      db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run(work.id,work.id,work.id+'.mp4',30,'a'.repeat(64));
    }
  });
  const ids = source => query('list-works',{source}).ids;
  assert.deepEqual(ids('folder:77'), [works[2].id]);
  assert.deepEqual(ids('media-folder:77'), [works[2].id]);
  assert.equal(query('state',{}).collections.find(folder => folder.id === '77').mediaCount, 1);
  assert.deepEqual(ids('media'), works.slice(0,3).map(w=>w.id));
});
test('NAS catalogue includes records and retained media once and only attributes active source relationships', (t) => {
  const {query, library, works} = fixture(t, 27);
  const ids = works.map(w => w.id);
  library.write(db => {
    const file = db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)');
    db.exec("INSERT INTO removal_batches VALUES('previous','a','records',0,'done',0,'{}')");
    file.run('video', ids[0], '0/video.mp4', 30, 'a'.repeat(64));
    file.run('image', ids[2], '2/image.jpg', 90, 'a'.repeat(64));
    file.run('temporary', ids[1], '1/video.mp4.part', 500, 'b'.repeat(64));
    file.run('empty-file', ids[1], '1/empty.mp4', 0, 'c'.repeat(64));
    file.run('metadata', ids[1], '1/info.json', 150, 'a'.repeat(64));
    db.prepare("INSERT INTO removed_work_records VALUES(?, 'previous')").run(ids[0]);
    db.prepare("INSERT INTO removed_work_records VALUES(?, 'previous')").run(ids[1]);
    db.prepare("DELETE FROM source_members WHERE work_id=?").run(ids[2]);
    db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?").run(ids[3]);
  });
  const list = (source, content='all', sort='original') => query('list-works', {source,filter:{content},sort});
  const report = list('library');
  assert.equal(report.total, 25);
  assert.equal(report.pages, 2);
  const state=query('state', {});
  assert.equal(state.collections[0].count,22);
  const overview=state.libraryOverview;
  assert.deepEqual(overview.counts,{all:25, collection:22, author:7});
  assert.equal(overview.bytes,120);
  assert.deepEqual(list('library', 'files', 'size-desc').ids,[ids[2],ids[0]]);
  assert.deepEqual(list('library', 'partial', 'size-desc').ids,[ids[2],ids[0]]);
  assert.equal(list('library', 'records').total,23);
  assert.equal(list('library-collections').total,22);
  assert.equal(list('library-authors').total,7);
  assert.deepEqual(list('folder:77').ids,ids.slice(6,26).reverse());
  assert.deepEqual(query('catalogue-choices',{kind:'tags',source:'library',filter:{content:'files',tags:['B']}}).items,[['A','A']]);
  assert.deepEqual(query('catalogue-choices',{kind:'authors',source:'library',filter:{content:'files',type:'images'}}).items,[]);
  const kept=query('work-detail',{id:ids[0]});
  assert.deepEqual(kept.recordSources,[]);
  assert.equal(kept.recordVisible,false);
  assert.equal(query('work-detail',{id:ids[1]}),null);
  assert.deepEqual(query('catalogue-choices',{kind:'library-folders'}).items.map(r=>[r.id,r.count]),[['__all__',22],['77',22]]);
  const selection = {source:'library',filter:{content:'records'},scope:list('library','records').scope,revision:report.revision,all:true,ids:[]};
  assert.equal(query('resolve-selection',selection).count,23);
});

test('interactive text search yields to cancellation and preserves legacy selection and order', async t => {
  const {sessions, who, grant, query, works} = fixture(t, 540);
  const options = {source: 'folder:77', filter: {query: '新猫'}, page: 2};
  const request = {kind: 'list-works', payload: options};
  const expected = query(request.kind, options);
  const stop = new AbortController();
  const cancelled = sessions.interactiveQuery(who, grant, request, stop.signal);
  stop.abort();
  await assert.rejects(cancelled);
  const result = await sessions.interactiveQuery(who, grant, request);
  assert.deepEqual(result, expected);
  assert.equal(query('catalogue-position', {...options, id: result.ids[0]}).position, 20);
  assert.equal(query('resolve-selection', {...options, scope: result.scope, revision: result.revision,
    all: true, ids: [result.ids[0]]}).count, result.total-1);
  await assert.rejects(sessions.interactiveQuery(who, grant, {kind:'resolve-selection', payload:{
    ...options, scope:result.scope, all:true, ids:[]}}), {code:'CATALOGUE_CHANGED'});
  const pending = sessions.interactiveQuery(who, grant, {...request, payload: {...options, filter:{query:works[3].id}}});
  sessions.release(who, grant, randomUUID());
  await assert.rejects(pending);
});

test('media registration during each text slice preserves the search, then applies live visibility and revision', async t => {
  const {library,root,who,grant,sessions,works,query}=fixture(t,800);
  const store=openDownloadStore({root,library});
  const options={source:'media', filter:{query:'春'}};
  const run=()=>sessions.interactiveQuery(who,grant,{kind:'list-works',payload:options});
  const writes=[library.write,store.withWrite,library.write];
  const search=run();
  try {
    for (const [i,write] of writes.entries()) {
      await new Promise(resolve=>setImmediate(resolve));
      write(db=>{
        db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('test-'+i,works[i].id,'test-'+i,4,'a'.repeat(64));
        db.prepare('INSERT INTO archive_assets VALUES(?,?,?,?,?)').run('test-'+i,'video','video','video/mp4',1);
      });
    }
    const result=await search;
    assert.equal(result.revision,library.read(db=>db.prepare('SELECT revision FROM catalogue_version').get().revision));
    assert.deepEqual(result.ids,works.slice(0,3).map(work=>work.id));
    assert.deepEqual(result.ids,query('list-works',options).ids);
    const oldOptions={...options,scope:result.scope,revision:result.revision,all:true,ids:[]};
    const textRequest={kind:'list-works',payload:{source:'all',filter:{query:'text-cache-test'}}};
    assert.equal((await sessions.interactiveQuery(who,grant,textRequest)).total,0);
    const insertTag=store.db.prepare('INSERT INTO work_tags VALUES(?,?)');
    store.withWrite(()=>insertTag.run(works[0].id,'text-cache-test'));
    await assert.rejects(sessions.interactiveQuery(who,grant,{kind:'resolve-selection',payload:oldOptions}),{code:'CATALOGUE_CHANGED'});
    const fresh=await sessions.interactiveQuery(who,grant,textRequest);
    assert.deepEqual(fresh.ids,[works[0].id]);
    // A separately opened writer has its own observation history. Its revision
    // gap must invalidate a cached negative/positive even after a local media write.
    const external=openLibrary({root});
    try {
      external.write(db=>db.prepare('DELETE FROM work_tags WHERE work_id=?').run(works[0].id));
    } finally { external.close(); }
    store.withWrite(db=>db.prepare('UPDATE media_files SET size=size+1 WHERE id=?').run('test-1'));
    const after=await sessions.interactiveQuery(who,grant,textRequest);
    assert.deepEqual(after.ids,[]);
  } finally {store.close();}
});

test('unpinned text page restarts after a title and tag change between slices while pinned pages expire', async t => {
  const {library,who,grant,sessions,works}=fixture(t,800);
  const options={source:'all',filter:{query:'mid-scan'}};
  const page=payload=>sessions.interactiveQuery(who,grant,{kind:'list-works',payload});
  const pending=page(options);
  await new Promise(resolve=>setImmediate(resolve));
  library.write(db=>{
    db.prepare('UPDATE works SET title=? WHERE id=?').run('mid-scan',works[1].id);
    db.prepare('INSERT INTO work_tags VALUES(?,?)').run(works[2].id,'mid-scan');
  });
  const result=await pending;
  assert.deepEqual(result.ids,[works[1].id,works[2].id]);
  const pinned=page({...options,filter:{query:'another term'},revision:result.revision});
  await new Promise(resolve=>setImmediate(resolve));
  library.write(db=>db.prepare('UPDATE works SET title=? WHERE id=?').run('another term',works[1].id));
  await assert.rejects(pinned,{code:'CATALOGUE_CHANGED'});
});

test('persistent text churn returns a bounded retryable error and later search succeeds', async t => {
  const {library,who,grant,sessions,works}=fixture(t,600);
  const request={kind:'list-works',payload:{source:'all',filter:{query:'changing'}}};
  let edits=0;
  const edit=()=>library.write(db=>db.prepare('UPDATE works SET title=? WHERE id=?').run('changing '+(++edits),works[0].id));
  const pending=sessions.interactiveQuery(who,grant,request);
  const failed=assert.rejects(pending,{code:'CATALOGUE_CHANGED'});
  // The scan captured the current text revision and yielded before its first slice.
  // Force a new edit before each attempt resumes. Stop even if a regression loops.
  for (let i=0;i<5;i++) {
    edit();
    await new Promise(resolve=>setImmediate(resolve));
  }
  await failed;
  assert.deepEqual((await sessions.interactiveQuery(who,grant,request)).ids,[works[0].id]);
});

test('cold and cached text preserve Unicode casing, punctuation and the tail of oversized fields',async t=>{
  const {works,sessions,query,who,grant}=fixture(t,9,{},undefined,(work,index)=>({
    ...work,description:index===3?'长'.repeat(1024)+'İΔΟΣ\0🦊𐐀':'简短',
    tags:index===3?['字'.repeat(120),'%_ABC']:work.tags
  }));
  const terms=['İΔΟΣ','🦊𐐨','%_aBc','新猫',works[3].id,'不存在'];
  const checks=terms.map(text=>{
    const payload={source:'total',filter:{query:text}};
    return {payload,expected:query('list-works',payload)};
  });
  for(const [i,{payload,expected}] of checks.entries()){
    if(i<3)assert.deepEqual(expected.ids,[works[3].id]);
    assert.deepEqual(await sessions.interactiveQuery(who,grant,{kind:'list-works',payload}),expected);
  }
});

test('different search terms reuse a bounded text projection and keep exact IDs, scopes and cancellation', async t => {
  const {library,who,grant,sessions,works,query} = fixture(t, 540);
  const search = (text, source = 'total', signal) => sessions.interactiveQuery(who,grant,{
    kind:'list-works',payload:{source,filter:{query:text}}
  },signal);
  const terms = ['春','春日','新猫','CAT','不存在','secret-synthetic',works[1].id,works.at(-1).id];
  const expected = terms.map(text => query('list-works',{source:'total',filter:{query:text}}));
  for (const [i,text] of terms.entries()) assert.deepEqual(await search(text),expected[i]);
  assert.equal((await search(works.at(-1).id,'library')).total,1);
  const stop = new AbortController();
  const pending = search('新查询','library',stop.signal);
  stop.abort();
  await assert.rejects(pending);
  library.write(db => db.prepare('INSERT INTO work_tags VALUES(?,?)').run(works[3].id,'新查询'));
  assert.deepEqual((await search('新查询','library')).ids,[works[3].id]);

  const cache = {matches:new Map(),projection:null};
  let reads = 0;
  const prepare = text => prepareTextSearch(fn => {reads++;return library.read(fn);},
    {source:'total',filter:{query:text}},cache,null,library.searchRevision);
  await prepare('春');
  assert.ok(reads >= 4);
  reads = 0;
  await prepare('相册');
  assert.ok(reads <= 2);
  assert.equal(cache.projection.rows.length, works.length - 1);
  assert.ok(!JSON.stringify(cache.projection).includes('secret-synthetic'));
  const large = 'x'.repeat(18000);
  library.write(db => db.prepare('UPDATE works SET title=?').run(large));
  const overflow = {matches:new Map(),projection:null};
  await prepareTextSearch(library.read, {source:'total',filter:{query:'xx'}}, overflow,null,library.searchRevision);
  assert.equal(overflow.projection.partial, true);
  const prefix = overflow.projection.rows;
  assert.ok(prefix.length > 0 && prefix.length < works.length - 1);
  assert.ok(prefix.reduce((sum,row) => sum + row.id.length + row.text.length, 0) <= 8 * 1024 * 1024);
  const extra = async text => {
    await prepareTextSearch(library.read,{source:'total',filter:{query:text}},overflow,null,library.searchRevision);
    return JSON.parse(overflow.matches.get(JSON.stringify(['total',text])).ids);
  };
  assert.deepEqual(await extra('xxx'),works.slice(0,-1).map(w=>w.id));
  assert.deepEqual(await extra(works[prefix.length].id),[works[prefix.length].id]);
  library.write(db=>db.prepare('UPDATE works SET title=? WHERE id=?').run('倒序更新',works[0].id));
  assert.deepEqual(await extra('倒序更新'),[works[0].id]);
  assert.equal(JSON.parse([...overflow.matches.values()][0].ids).length,works.length - 1);
});

test('catalogue counts reuse only the same scope and committed revision, including zero hits', t => {
  const { library, works, grant, who } = fixture(t);
  const cache = {matches:new Map(), projection:null};
  function measured(input) {
    return library.read(db => {
      const prepare = db.prepare.bind(db);
      const calls = [];
      db.prepare = sql => {
        if (sql.startsWith('SELECT count(*) AS total,')) calls.push('stats');
        if (sql.startsWith('SELECT count(*) AS n FROM ')) calls.push('count');
        if (sql.startsWith('SELECT w.id FROM ') && sql.includes('LIMIT ? OFFSET ?')) calls.push('page');
        return prepare(sql);
      };
      useSearchCache(db, cache, library.searchRevision);
      const page = listWorks(db, input, {grant,who});
      return {page, calls};
    });
  }
  const all = {source:'total',filter:{query:'春'}};
  const first = measured(all);
  assert.equal(first.page.total, 54);
  assert.deepEqual(first.calls,['stats','count','page']);
  first.page.stats.total = -1;
  const next = measured({...all,page:2});
  assert.equal(next.page.stats.total,54);
  assert.deepEqual(next.calls,['page']);
  assert.deepEqual(next.page.ids,works.slice(20,40).map(w=>w.id));
  const empty = {source:'total', filter:{query:'无人匹配'}};
  assert.deepEqual(measured(empty).calls,['count']);
  assert.deepEqual(measured(empty).calls,[]);
  assert.deepEqual(measured({...all,source:'folder:77'}).calls,['stats','count','page']);
  assert.deepEqual(measured({...all,filter:{type:'video'}}).calls,['count','page']);
  // The archive proof and file state can change independently of text.
  const dynamic = {source:'total',filter:{downloaded:'unsaved'}};
  measured(dynamic);
  assert.ok(measured(dynamic).calls.includes('count'));
  measured({source:'library'});
  assert.ok(measured({source:'library'}).calls.includes('stats'));
  library.write(db=>db.prepare("DELETE FROM source_members WHERE work_id=? AND source_id='total'").run(works[0].id));
  assert.throws(()=>measured({...all,revision:first.page.revision}),{code:'CATALOGUE_CHANGED'});
  const updated = measured(all);
  assert.deepEqual(updated.calls,['stats','count','page']);
  assert.equal(updated.page.stats.total,53);
  assert.equal(updated.page.total,53);
  assert.equal(updated.page.ids[0],works[1].id);
});

test('cold search adjusts slice size without dropping the cursor at a timing boundary',async t=>{
  const {library,works}=fixture(t,4097);
  let time=0;
  t.mock.method(performance,'now',()=>time);
  const sizes=[];
  const read=fn=>library.read(db=>{
    const value=fn(db);
    if(Array.isArray(value)){
      sizes.push(value.length);
      // Two fast slices permit growth. Slow slices force it back to the floor.
      time+=sizes.length>=5 && sizes.length<=9 ? 20 : 2;
    }
    return value;
  });
  const cache={matches:new Map(),projection:null};
  await prepareTextSearch(read,{source:'total',filter:{query:'春日'}},cache,null,library.searchRevision);
  assert.deepEqual(sizes.slice(0,11),[256,256,512,512,1024,512,256,128,64,64,64]);
  const ids=works.slice(0,-1).map(work=>work.id);
  assert.deepEqual(cache.projection.rows.map(row=>row.id),ids);
  assert.deepEqual(JSON.parse(cache.matches.get('["total","春日"]').ids),ids);
  assert.equal(cache.projection.partial,false);
});

test('the final cold slice yields to cancellation and rechecks text before publishing the cache',async t=>{
  const {library,works}=fixture(t,17);
  for(const edit of [false,true]){
    const cache={matches:new Map(),projection:null};
    const stop=new AbortController();
    const read=fn=>{
      const rows=library.read(fn);
      if(Array.isArray(rows))setImmediate(()=>{
        if(edit)library.write(db=>db.prepare('INSERT INTO work_tags VALUES(?,?)').run(works[0].id,'新标签'));
        else stop.abort();
      });
      return rows;
    };
    const input={source:'total',filter:{query:'新标签'}};
    await assert.rejects(prepareTextSearch(read,input,cache,stop.signal,library.searchRevision),
      edit?{code:'CATALOGUE_CHANGED'}:{name:'AbortError'});
    assert.equal(cache.projection,null);
    assert.equal(cache.matches.size,0);
  }
});

test('cold search uses the same creator text and tag order with empty, populated and cleared profiles',async t=>{
  const {library,works,profile,query}=fixture(t,817);
  const cache={matches:new Map(),projection:null};
  const scan=async(term,expected)=>{
    const input={source:'total',filter:{query:term}};
    await prepareTextSearch(library.read,input,cache,null,library.searchRevision);
    const key=JSON.stringify(['total',term.toLocaleLowerCase()]);
    const hits=JSON.parse(cache.matches.get(key).ids);
    const original=query('list-works',input);
    assert.equal(hits.length,expected);
    assert.equal(hits.length,original.total);
    assert.deepEqual(hits.slice(0,20),original.ids);
    assert.equal(cache.projection.rows.some(row=>row.text.includes('secret-synthetic')),false);
  };
  library.write(db=>{
    db.exec('DELETE FROM source_creator_profiles');
    db.prepare('INSERT INTO work_tags VALUES(?,?)').run(works[0].id,'保留标签');
  });
  await scan('猫  42 sec42 树',272);
  await scan('A 保留标签',1);
  await scan('新猫',0);
  library.write(db=>db.prepare('INSERT INTO source_creator_profiles VALUES(?,?)').run('uid:42',JSON.stringify(profile)));
  await scan('新猫 cat 42 sec42 树',272);
  await scan('猫  42 sec42 树',0);
  library.write(db=>db.exec('DELETE FROM source_creator_profiles'));
  await scan('新猫',0);
  await scan('猫  42 sec42 树',272);
});

test('cold search resolves each creator once and preserves profile, alias and coauthor text', async t => {
  const {library,works,query} = fixture(t, 32);
  const cache = {matches:new Map(),projection:null};
  let calls = 0;
  const read = fn => library.read(db => {
    const install = db.function.bind(db);
    db.function = (name, options, callback) => {
      if (!callback) return install(name, options);
      if (!['cx_person','cx_person_text'].includes(name)) return install(name, options, callback);
      return install(name, options, (person,profile) => { calls++; return callback(person,profile); });
    };
    return fn(db);
  });
  const people = library.read(db => db.prepare(
    "SELECT count(*) n FROM catalogue_people p JOIN source_members m USING(work_id) WHERE m.source_id='total'"
  ).get().n);
  for (const word of ['新猫 cat 42 sec42','树','CAT', '春日 2',works[5].id,'42 sec42 树']) {
    const input = {source:'total',filter:{query:word}};
    await prepareTextSearch(read,input,cache,null,library.searchRevision);
    const hits = JSON.parse(cache.matches.get(JSON.stringify(['total',word.toLocaleLowerCase()])).ids);
    const original = query('list-works', input);
    assert.equal(hits.length, original.total);
    assert.deepEqual(hits.slice(0,20), original.ids);
  }
  assert.equal(calls, people);
  assert.equal(JSON.parse(cache.matches.get('["total","新猫 cat 42 sec42"]').ids).length,11);
});

test('matching IDs survive resort and status-only edits, while ordering, selection and identity remain fresh',async t=>{
  const {library,grant,who,works}=fixture(t,5);
  const cache={matches:new Map(),projection:null};
  const input={source:'total',filter:{query:'春'}};
  const search=async()=>{
    await prepareTextSearch(library.read,input,cache,null,library.searchRevision);
    const page=useCache=>library.read(db=>{
      if(useCache)useSearchCache(db,cache,library.searchRevision);
      return listWorks(db,input,{grant,who});
    });
    const cached=page(true);
    assert.deepEqual(cached,page(false));
    return cached;
  };
  const before=await search();
  const rows=cache.projection.rows;
  const selection=library.selectionRevision(before.revision);
  const last=works[3].id;
  library.write(db=>db.prepare("UPDATE source_members SET order_generation=2 WHERE source_id='total' AND work_id=?").run(last));
  const moved=await search();
  assert.equal(moved.ids[0],last);
  assert.equal(cache.projection.rows,rows);
  assert.notEqual(moved.revision,before.revision);
  assert.notEqual(moved.scope,before.scope);
  assert.notEqual(library.selectionRevision(moved.revision),selection);
  await assert.rejects(prepareTextSearch(library.read,{...input,revision:before.revision},cache,null,library.searchRevision),{code:'CATALOGUE_CHANGED'});
  library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.checkedAt','2026-12-15','$.remoteState','unavailable') WHERE id=?").run(last));
  await search();
  assert.equal(cache.projection.rows,rows);
  library.write(db=>db.prepare("UPDATE source_members SET source_id='folder:222' WHERE source_id='total' AND work_id=?").run(last));
  const changed=await search();
  assert.ok(!changed.ids.includes(last));
  assert.notEqual(cache.projection.rows,rows);
});

test('projection follows real search inputs, savepoint rollback and a persistent writer after an aborted commit',async t=>{
  const {library,root,works}=fixture(t,5);
  const store=openDownloadStore({root,library});
  try {
    const cache={matches:new Map(),projection:null};
    async function hits(query){
      await prepareTextSearch(library.read,{source:'total',filter:{query}},cache,null,library.searchRevision);
      return JSON.parse(cache.matches.get(JSON.stringify(['total',query])).ids);
    }
    const id=works[1].id;
    assert.deepEqual(await hits('海'),[]);
    const before=cache.projection.rows;
    const edit=db=>db.prepare("INSERT INTO work_tags VALUES(?,'海')").run(id);
    assert.throws(()=>store.withWrite(db=>{edit(db);throw Error('rollback');}),/rollback/);
    store.withWrite(db=>{
      db.exec('SAVEPOINT scratch');
      edit(db);
      db.exec('ROLLBACK TO scratch; RELEASE scratch');
      db.prepare("UPDATE source_members SET position=10 WHERE source_id='total' AND work_id=?").run(id);
    });
    assert.deepEqual(await hits('海'),[]);
    assert.equal(cache.projection.rows,before);
    store.withWrite(edit);
    assert.deepEqual(await hits('海'),[id]);
    store.withWrite(db=>db.exec('DELETE FROM work_tags'));
    assert.deepEqual(await hits('海'),[]);
    for(const field of ['title','description','author.nickname','tags[0]','coAuthors']){
      const update=value=>store.withWrite(db=>db.prepare("UPDATE works SET body=json_set(body,?,json(?)) WHERE id=?")
        .run('$.'+field,JSON.stringify(field==='coAuthors'?[{uid:'83',nickname:value}]:value),id));
      update('海');
      assert.deepEqual(await hits('海'),[id],field);
      update('树');
      assert.deepEqual(await hits('海'),[],field);
    }
    store.withWrite(db=>db.prepare("UPDATE works SET title='海' WHERE id=?").run(id));
    assert.deepEqual(await hits('海'),[id]);
    store.withWrite(db=>db.prepare("INSERT OR REPLACE INTO works SELECT id,'树',body FROM works WHERE id=?").run(id));
    assert.deepEqual(await hits('海'),[]);
    store.withWrite(db=>db.exec(`INSERT INTO source_creator_profiles VALUES('uid:71','{"uid":"71","nickname":"海"}')`));
    assert.equal((await hits('海')).length,4);
    assert.equal(library.read(db=>db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'cx_projection_%'").get().n),0);
  } finally {store.close();}
});

test('an external revision gap, library reopen and in-flight text changes cannot return stale hits',async t=>{
  const {library,root,works}=fixture(t,520);
  const cache={matches:new Map(),projection:null};
  const id=works[1].id,input={source:'total',filter:{query:'星'}};
  const find=async reader=>{
    await prepareTextSearch(reader.read,input,cache,null,reader.searchRevision);
    return JSON.parse(cache.matches.get('["total","星"]').ids);
  };
  assert.deepEqual(await find(library),[]);
  const old=cache.projection.rows;
  const other=openLibrary({root});
  t.after(()=>other.close());
  other.write(db=>db.prepare("UPDATE works SET title='星' WHERE id=?").run(id));
  library.write(db=>db.exec('UPDATE source_members SET position=position+1'));
  assert.deepEqual(await find(library),[id]);
  assert.notEqual(cache.projection.rows,old);
  const current=cache.projection.rows;
  assert.deepEqual(await find(other),[id]);
  assert.notEqual(cache.projection.rows,current);
  const ongoing=find(library);
  library.write(db=>db.prepare("UPDATE works SET title='月' WHERE id=?").run(id));
  await assert.rejects(ongoing,{code:'CATALOGUE_CHANGED'});
  assert.deepEqual(await find(library),[]);
});

test('search tracking sleeps after invalidation, resumes after intervening writes and detects direct profile projection edits',async t=>{
  const {library,works}=fixture(t,5);
  const id=works[1].id;
  const cache={matches:new Map(),projection:null};
  const hits=async()=>{
    await prepareTextSearch(library.read,{source:'total',filter:{query:'月'}},cache,null,library.searchRevision);
    return JSON.parse(cache.matches.get('["total","月"]').ids);
  };
  assert.deepEqual(await hits(),[]);
  library.write(db=>db.prepare("UPDATE works SET title='月' WHERE id=?").run(id));
  library.write(db=>{
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_temp_schema WHERE name LIKE 'cx_projection_%'").get().n,0);
    db.exec("UPDATE source_members SET position=position+1");
  });
  assert.deepEqual(await hits(),[id]);
  const active=cache.projection.rows;
  library.write(db=>db.exec("UPDATE source_members SET position=position+1"));
  assert.equal((await hits()).length,1);
  assert.equal(cache.projection.rows,active);
  const other=works[2].id;
  library.write(db=>db.prepare("UPDATE catalogue_people SET person=json_set(person,'$.nickname','月') WHERE work_id=?").run(other));
  assert.deepEqual(await hits(),[id,other]);
  // Rebuilding authors from an unchanged body can now repair the direct edit.
  library.write(db=>db.prepare('UPDATE works SET body=body WHERE id=?').run(other));
  assert.deepEqual(await hits(),[id]);
});

for(const kind of ['tags','myTags']){
  test(kind+' interactive pages match original order across slices, scopes and filters',async t=>{
    const f=fixture(t,1350,{},undefined,(w,i)=>({...w,tags:['广','tag'+(i%68),i%2?'é':'e\u0301','广']}));
    f.library.write(db=>{
      const put=db.prepare('INSERT INTO work_tags VALUES(?,?)');
      for(const [i,w] of f.works.entries()){
        put.run(w.id,'T'+(i%75));
        put.run(w.id,i%2?'é':'e\u0301');
      }
      db.exec("UPDATE source_members SET order_generation=3 WHERE position IN (2,1100); UPDATE source_members SET position=3 WHERE position=4");
    });
    for(const input of [
      {source:'total'},{source:'total',page:2},{source:'folder:77'},{source:'author:sec42'},
      {source:'all',query:'É'},{source:'library-collections',filter:{type:'images'}},
      {source:'total',filter:{tags:['广'],localTags:['T8']}},
      {source:'total',filter:{query:'春日 1'}},{source:'all',filter:{author:'uid:42'}},
      {source:'empty'},{source:'folder:999'},{source:'media'},{query:'t',page:2},{}
    ]){
      const payload={kind,...input};
      assert.deepEqual(await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload}),f.query('catalogue-choices',payload));
    }
  });

  test(kind+' yields, cancels, and never reuses a mixed revision or obsolete lease',async t=>{
    const f=fixture(t,1550);
    if(kind==='myTags')f.library.write(db=>db.prepare("INSERT INTO work_tags VALUES(?,'旧词')").run(f.works[1].id));
    const signal=new AbortController();
    const payload={kind,source:'total'};
    const read=()=>f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload},signal.signal);
    const cancel=read();
    setImmediate(()=>signal.abort());
    await assert.rejects(cancel,{name:'AbortError'});
    const load=()=>f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    const change=()=>f.library.write(db=>kind==='tags'?
      db.prepare("UPDATE works SET body=json_set(body,'$.tags',json_array('新词')) WHERE id=?").run(f.works[0].id):
      db.prepare("INSERT INTO work_tags VALUES(?,'新词')").run(f.works[0].id));
    const pending=load();
    setImmediate(change);
    await assert.rejects(pending,{code:'CATALOGUE_CHANGED'});
    const latest=await load();
    assert.deepEqual(latest,f.query('catalogue-choices',payload));
    assert.ok(latest.items.some(([label])=>label==='新词'));
    f.library.write(db=>db.exec('UPDATE source_members SET position=position+1'));
    const changed=load();
    setImmediate(()=>f.sessions.release(f.who,f.grant,randomUUID()));
    await assert.rejects(changed,e=>e.status===403);
  });
}

test('large source tag sorts retain all collator ties and page boundaries after merging',async t=>{
  const f=fixture(t,1700,{},undefined,(w,i)=>({...w,tags:[
    ...Array.from({length:6},(_,k)=>'词'+((i*47)%1700)+'-'+k),i%2?'é':'e\u0301'
  ]}));
  for(const [query,page] of [['',1],['',137],['词1',43],['é',1],['',205],['',206]]){
    const payload={source:'folder:77',kind:'tags',query,page};
    const actual=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    assert.deepEqual(actual,f.query('catalogue-choices',payload));
  }
});

test('interactive tag choices follow range, content, personal edits and membership without a stale page',async t=>{
  const f=fixture(t,10);
  const compare=async(kind,query='')=>{
    const payload={kind,source:'total',query};
    const result=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    assert.deepEqual(result,f.query('catalogue-choices',payload));
  };
  await compare('myTags');
  await compare('tags');
  f.library.write(db=>{
    db.prepare("INSERT INTO work_tags VALUES(?,'旅行')").run(f.works[0].id);
    db.prepare("UPDATE works SET body=json_set(body,'$.tags',json_array('新标签')) WHERE id=?").run(f.works[0].id);
  });
  await compare('myTags','旅');
  await compare('tags','新');
  f.library.write(db=>db.prepare("DELETE FROM source_members WHERE source_id='total' AND work_id=?").run(f.works[0].id));
  await compare('tags');
  await compare('myTags');
});

const locate=(f,payload,signal)=>f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-position',payload},signal);

test('log position agrees with source order for long IDs, equal positions, missing and hidden records',async t=>{
  const f=fixture(t,4100);
  f.library.write(db=>{
    db.exec(`INSERT INTO removal_batches VALUES('tk','a','total',1,'done',0,'{}');
      UPDATE source_members SET order_generation=(position%17)-5,position=position%23;
      UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE rowid%91=0;`);
    db.prepare("INSERT INTO removed_work_records VALUES(?,'tk')").run(f.works[10].id);
    db.exec("UPDATE source_members SET order_generation=9007199254740993,position=9223372036854775807 WHERE work_id=(SELECT id FROM works WHERE rowid=2)");
  });
  for(const source of ['total','folder:77','author:sec42']){
    for(const index of [0,1,6,9,10,90,127,1023,1024,2047,2048,3072,4098,4099]){
      const payload={source,id:f.works[index].id};
      assert.deepEqual(await locate(f,payload),f.query('catalogue-position',payload),source+' '+index);
    }
  }
  for(const options of [{source:'library'},{source:'media-folder:77'},{source:'total',sort:'size-desc'},
    {source:'total',filter:{type:'images'}},{filter:{query:'相册'}},{source:'empty'},{}]){
    const payload={...options,id:f.works[127].id};
    assert.deepEqual(await locate(f,payload),f.query('catalogue-position',payload));
  }
  for(const payload of [{id:5},{id:'a'},{id:'1',source:'folder:not-an-id'},{id:'1',filter:null}]){
    await assert.rejects(locate(f,payload),{code:'INVALID_CATALOGUE'});
  }
  await assert.rejects(locate(f,{id:'1',revision:-1}),{code:'CATALOGUE_CHANGED'});
});

test('log position drops cancelled and revoked scans before another slice',async t=>{
  const f=fixture(t,2400);
  const payload={source:'total',id:f.works[2300].id};
  const stop=new AbortController();
  const pending=locate(f,payload,stop.signal);
  setImmediate(()=>stop.abort());
  await assert.rejects(pending,{name:'AbortError'});
  const after=locate(f,payload);
  setImmediate(()=>f.sessions.release(f.who,f.grant,randomUUID()));
  await assert.rejects(after,{code:'SESSION_LOST'});
});

test('log position rejects changed membership, order and visibility but accepts independent writes',async t=>{
  const f=fixture(t,2600);
  const payload={source:'total',id:f.works[2500].id};
  const compare=async()=>{
    const value=await locate(f,payload);
    assert.deepEqual(value,f.query('catalogue-position',payload));
    return value.revision;
  };
  for(const change of [
    "UPDATE source_members SET order_generation=1 WHERE source_id='total' AND position=2530",
    "UPDATE source_members SET position=3000 WHERE source_id='total' AND position=10",
    "UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE rowid=12",
    "DELETE FROM source_members WHERE source_id='total' AND position=19"
  ]){
    const pending=locate(f,payload);
    setImmediate(()=>f.library.write(db=>db.exec(change)));
    await assert.rejects(pending,{code:'CATALOGUE_CHANGED'});
    await compare();
  }
  const before=await compare();
  const pending=locate(f,payload);
  setImmediate(()=>{
    f.sessions.renew(f.who,f.grant);
    f.library.write(db=>db.prepare("INSERT INTO download_jobs VALUES('j',?,'queued')").run(f.works[2].id));
  });
  const result=await pending;
  assert.deepEqual(result,f.query('catalogue-position',payload));
  assert.notEqual(result.revision,before);
  const bound=locate(f,{...payload,revision:result.revision});
  setImmediate(()=>f.library.write(db=>db.exec("UPDATE download_jobs SET state='running'")));
  await assert.rejects(bound,{code:'CATALOGUE_CHANGED'});
});

test('log position counts across the bounded prefix and whole-source ID ranges, including an exact multiple',async t=>{
  const f=fixture(t,0);
  f.library.write(db=>db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10240)
    INSERT INTO works SELECT cast(8800000000000000000+i AS text),'work',json_object('readHidden',i%49=0) FROM n;
    INSERT INTO source_members SELECT 'total',id,rowid,0 FROM works;
  `));
  for(const mixed of [false,true]){
    if(mixed)f.library.write(db=>db.exec('UPDATE source_members SET position=position%23,order_generation=position%11'));
    for(const i of [1024,1025,1026,8193,8194,10240]){
      const payload={source:'total',id:String(8800000000000000000n+BigInt(i))};
      assert.deepEqual(await locate(f,payload),f.query('catalogue-position',payload));
    }
  }
});

test('author choices follow first profile insertion and last removal including secondary-only creators',async t=>{
  const f=fixture(t,129,{},undefined,(work,i)=>({...work,
    author:{uid:'71',nickname:'作者'+i},
    coAuthors:[{secUid:'sec42',nickname:'联名'+i},{uniqueId:'alias',nickname:'别名'}]
  }));
  const read=async query=>{
    const payload={source:'total',kind:'authors',query};
    const result=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    assert.deepEqual(result,f.query('catalogue-choices',payload));
    return result.items;
  };
  const clear=()=>f.library.write(db=>db.exec('DELETE FROM source_creator_profiles'));
  clear();
  const expected=[['uid:71','作者127'],['sec:sec42','联名127'],['handle:alias','别名']];
  assert.deepEqual(await read(''),expected);
  assert.deepEqual(await read('cat'),[]);
  f.library.write(db=>db.prepare('INSERT INTO source_creator_profiles VALUES(?,?)').run('uid:42',JSON.stringify(f.profile)));
  assert.deepEqual(await read('cat'),[['uid:42','新猫']]);
  assert.deepEqual(await read('联名'),[]);
  clear();
  assert.deepEqual(await read(''),expected);
  assert.deepEqual(await read('cat'),[]);
});

test('sliced author choices preserve first position and last profile across page, source and creator ties',async t=>{
  const f=fixture(t,1820,{},undefined,(w,i)=>({...w,
    author:{uid:String(i%170+1000),nickname:'首发'+i},
    coAuthors:[...w.coAuthors,{uid:'86',nickname:'合作'+i,uniqueId:'alt'+i},
      {uid:String(i%170+1000),nickname:'同作'+i},{secUid:'sec'+(i%41),nickname:'次'+i}]
  }));
  const compare=async(source,query='',filter={},page=1)=>{
    const payload={source,kind:'authors',query,filter,page};
    const result=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    assert.deepEqual(result,f.query('catalogue-choices',payload));
    return result.items;
  };
  const first=await compare('total');
  assert.deepEqual(first.slice(0,3),[['uid:1000','同作1700'],['uid:42','新猫'],['uid:86','合作1818']]);
  for(const source of ['total','folder:77','author:sec42','library','media','empty']){
    await compare(source);
    await compare(source,'',{},2);
    await compare(source,'合');
    await compare(source,'sec2');
    await compare(source,'',{author:'uid:86',type:'images'});
    await compare(source,'',{query:'春日 1'});
  }
  f.library.write(db=>db.exec("UPDATE source_members SET order_generation=3 WHERE position=99"));
  await compare('total');
  f.library.write(db=>db.exec("UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','改名') WHERE id='uid:42'"));
  assert.deepEqual(await compare('total','改名'),[['uid:42','改名']]);
});

test('sliced author choices discard partial groups on cancel, creator edit and revocation',async t=>{
  const f=fixture(t,1700);
  const payload={source:'total',kind:'authors'};
  const run=signal=>f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload},signal);
  const controller=new AbortController();
  const first=run(controller.signal);
  setImmediate(()=>controller.abort());
  await assert.rejects(first,{name:'AbortError'});
  const second=run();
  setImmediate(()=>f.library.write(db=>db.exec("UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','改名') WHERE id='uid:42'")));
  await assert.rejects(second,{code:'CATALOGUE_CHANGED'});
  assert.deepEqual(await run(),f.query('catalogue-choices',payload));
  f.library.write(db=>db.exec("DELETE FROM source_members WHERE source_id='total' AND position=2"));
  const final=run();
  setImmediate(()=>f.sessions.release(f.who,f.grant,randomUUID()));
  await assert.rejects(final,{code:'SESSION_LOST'});
});

test('sliced author choices merge more than one sorted run and reuse the right scope',async t=>{
  const f=fixture(t,1100,{},undefined,(w,i)=>({...w,
    author:{uid:String(i+1000),nickname:'原'+i},
    coAuthors:Array.from({length:4},(_,j)=>({uid:String(5000+4*i+j),nickname:'合'+i+'-'+j}))
  }));
  const request=(source,query,page)=>({kind:'catalogue-choices',payload:{source,kind:'authors',query,page}});
  const inputs=[request('folder:77','',97),request('total','合',88),request('total','不存在',1)];
  const run=q=>f.sessions.interactiveQuery(f.who,f.grant,q);
  const results=await Promise.all(inputs.slice(0,2).map(run));
  results.push(await run(inputs[2]));
  for(const [index,q] of inputs.entries())assert.deepEqual(results[index],f.query(q.kind,q.payload));
});

test('wide text matches drive author and tag reads by the current batch of long IDs',async t=>{
  const f=fixture(t,1730);
  f.library.write(db=>db.exec("INSERT INTO work_tags SELECT id,'选中' FROM works WHERE rowid%2=0"));
  const read=f.sessions.read;
  let batchQueries=0;
  f.sessions.read=(who,grant,fn)=>read(who,grant,db=>{
    const prepare=db.prepare.bind(db);
    db.prepare=sql=>{
      if(/FROM json_each\(\?\) batch CROSS JOIN works w(?: INDEXED BY catalogue_credits)? ON w\.id=batch\.value/.test(sql))batchQueries++;
      return prepare(sql);
    };
    return fn(db);
  });
  for(const source of ['total','folder:77','library']){
    for(const kind of ['authors','tags','myTags']){
      const payload={source,kind,filter:{query:'相册',type:'images'}};
      batchQueries=0;
      const result=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
      assert.deepEqual(result,f.query('catalogue-choices',payload));
      assert.ok(batchQueries>1,kind+' '+source);
    }
  }
});

test('a repeated profile and unrelated folder order preserve search and an in-flight total author page',async t=>{
  const {saveWorks}=await import('../../server/read-store.mjs');
  const {catalogueRevision}=await import('../../server/catalogue.mjs');
  const f=fixture(t,430,{},undefined,(work,index)=>({...work,author:{uid:String(2000+index),nickname:'样本'+index},coAuthors:[]}));
  const update=nickname=>f.library.write(db=>saveWorks(db,{works:[],aux:{
    creatorProfiles:[{uid:'2000',secUid:'',uniqueId:'',nickname}],audioSourceHints:[]
  }}));
  const text=()=>f.library.read(db=>f.library.searchRevision(catalogueRevision(db)));
  update('现名');
  const previous=text();
  const request={kind:'catalogue-choices',payload:{source:'total',kind:'authors'}};
  const authors=()=>f.sessions.interactiveQuery(f.who,f.grant,request);
  const pending=authors();
  setImmediate(()=>{
    update('现名');
    f.library.write(db=>db.exec("UPDATE source_members SET order_generation=4 WHERE source_id='folder:77'"));
  });
  const first=await pending;
  assert.deepEqual(first,f.query('catalogue-choices',request.payload));
  assert.equal(first.items[0][1],'现名');
  assert.equal(text(),previous);
  update('更名');
  assert.notEqual(text(),previous);
  assert.equal((await authors()).items[0][1],'更名');
  f.library.write(db=>db.prepare("UPDATE source_members SET order_generation=5 WHERE source_id='total' AND work_id=?")
    .run(f.works[3].id));
  assert.equal((await authors()).items[0][1],'样本3');
});

test('per-source ordering invalidates only committed changes, conservatively expiring on overflow',async t=>{
  const {catalogueRevision}=await import('../../server/catalogue.mjs');
  const {library,works}=fixture(t);
  library.write(db=>{
    const add=db.prepare('INSERT INTO source_members VALUES(?,?,0,0)');
    for(let i=0;i<65;i++)add.run('folder:'+i,works[0].id);
  });
  const version=orderSource=>library.read(db=>library.viewRevision(catalogueRevision(db),{ordered:true,orderSource}));
  const total=version('total'),folder=version('folder:77'),global=version();
  library.write(db=>db.exec(`SAVEPOINT tmp;
    UPDATE source_members SET position=999 WHERE source_id='total';
    ROLLBACK TO tmp; RELEASE tmp;
    UPDATE source_members SET position=position+1 WHERE source_id='folder:77'`));
  assert.equal(version('total'),total);
  assert.notEqual(version('folder:77'),folder);
  assert.notEqual(version(),global);
  library.write(db=>db.exec("UPDATE source_members SET order_generation=7 WHERE source_id LIKE 'folder:%'"));
  assert.notEqual(version('total'),total);
  const current=version('total');
  library.write(db=>db.exec("DELETE FROM source_members WHERE source_id='folder:77'"));
  assert.notEqual(version('total'),current);
});

test('the covering text fields preserve JSON tag spelling and ordering across edits and rollback',async t=>{
  const {library,works}=fixture(t,10);
  const kinds=[[],['端午','旅行 计划','A·B','带"引号"','反斜线\\字符'],[0,1,2.5,false,null,'Ａ','B'],
    ['中文','😺','a\nb','\u0000','İ'],null,'单个标签',{a:'一',b:'二'},['又','又'],['宽'.repeat(3000)]];
  library.write(db=>{
    const put=db.prepare("UPDATE works SET body=json_set(body,'$.tags',json(?)) WHERE id=?");
    kinds.forEach((tags,i)=>put.run(JSON.stringify(tags),works[i].id));
    db.prepare("UPDATE works SET body=json_remove(body,'$.tags') WHERE id=?").run(works.at(-1).id);
  });
  function compare(db){
    const before=db.prepare(`SELECT w.id,w.title,json_extract(w.body,'$.type') kind,
      json_extract(w.body,'$.description') description,coalesce(json_extract(w.body,'$.readHidden'),0) hidden,
      (SELECT group_concat(value,' ') FROM json_each(w.body,'$.tags')) tags
      FROM works w NOT INDEXED ORDER BY w.id`).all();
    const indexed=db.prepare(`SELECT w.id,w.title,json_extract(w.body,'$.type') kind,
      json_extract(w.body,'$.description') description,coalesce(json_extract(w.body,'$.readHidden'),0) hidden,
      (SELECT group_concat(value,' ') FROM json_each(w.body->'$.tags')) tags
      FROM works w INDEXED BY catalogue_text_fields ORDER BY w.id`).all();
    assert.deepEqual(indexed,before);
    return indexed;
  }
  const original=library.read(compare);
  library.write(db=>{
    db.exec("SAVEPOINT probe; UPDATE works SET title='标题',body=json_set(body,'$.description','变动','$.readHidden',1,'$.tags',json('[1,2]'))");
    assert.notDeepEqual(compare(db),original);
    db.exec('ROLLBACK TO probe;RELEASE probe');
    assert.deepEqual(compare(db),original);
    db.prepare("UPDATE works SET body=json_set(body,'$.description','已提交') WHERE id=?").run(works[1].id);
  });
  library.read(db=>{
    assert.equal(compare(db)[1].description,'已提交');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  });
});

test('a bounded index never cuts off a description or a tag at the byte boundary',async t=>{
  const {library,who,grant,works}=fixture(t,12);
  const setup=()=>{
    const cache={matches:new Map(),projection:null};
    return async()=>{
      await prepareTextSearch(library.read,{source:'total',filter:{query:'结尾'}},cache,null,library.searchRevision);
      return cache.projection.rows;
    };
  };
  library.write(db=>{
    const put=db.prepare("UPDATE works SET title='',body=json_set(body,'$.title','','$.description',?,'$.tags',json(?)) WHERE id=?");
    for(const [i,n] of [0,1,59,60,61,62,63,209,210,211,1024].entries())
      put.run('文'.repeat(n)+'结尾',JSON.stringify(['标'.repeat(n)+'末端',' Ａ']),works[i].id);
  });
  const rows=await setup()();
  assert.equal(rows.length,11);
  for(const row of rows){
    assert.ok(row.text.startsWith('  文')||row.text.startsWith('  结尾'));
    assert.ok(row.text.includes('结尾'));
    assert.ok(row.text.includes('末端  ａ'));
  }
  const input={source:'total',filter:{query:'文文结尾'}};
  const original=library.read(db=>listWorks(db,input,{who,grant}));
  assert.deepEqual(original.ids,works.slice(2,11).map(w=>w.id));
  library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.description','短') WHERE id=?").run(works[10].id));
  assert.equal((await setup()()).find(r=>r.id===works[10].id).text.includes('结尾'),false);
});

test('library source groups reuse counts across queue changes and read current labels and removals',t=>{
  const {library,query,works}=fixture(t,4);
  const folders=(text='',page=1)=>query('catalogue-choices',{kind:'library-folders',query:text,page});
  const authors=()=>query('catalogue-choices',{kind:'library-authors'});
  library.write(db=>{
    const source=db.prepare("INSERT INTO read_sources VALUES(?,'42',?,'{}',1,0)");
    const member=db.prepare('INSERT INTO source_members VALUES(?,?,0,0)');
    for(let i=0;i<52;i++){
      const id='folder:'+String(7710000000000000000n+BigInt(i));
      source.run(id,'名字'+i);member.run(id,works[0].id);
    }
    member.run('author:known',works[0].id);
  });
  const first=folders();
  assert.equal(first.items.length,50);
  assert.equal(first.items[0].id,'__all__');
  const end=folders('',900);
  assert.equal(end.page,2);
  assert.equal(end.pages,2);
  assert.equal(end.items.length,4);
  assert.equal(end.items.at(-1).id,'77');
  assert.equal(end.items.at(-1).removed,null);
  const id='7710000000000000003';
  library.write(db=>{
    db.prepare("INSERT INTO download_jobs VALUES('job',?,'paused')").run(works[0].id);
    db.prepare('UPDATE read_sources SET name=?,missing=1 WHERE source_id=?').run('混合ABC%_','folder:'+id);
  });
  assert.deepEqual(folders('abc%_').items.map(row=>[row.id,row.count,row.removed]),[[id,1,1]]);
  assert.deepEqual(folders('名字3').items.map(row=>row.name),Array.from({length:10},(_,i)=>'名字3'+i));
  assert.equal(folders('not present',88).page,1);
  assert.equal(folders('not present',88).pages,1);
  assert.equal(authors().items[0].id,'known');
  assert.equal(folders(id).items[0].count,1);
  library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?").run(works[0].id));
  assert.deepEqual(folders(id).items,[]);
  assert.deepEqual(authors().items,[]);
  assert.deepEqual(folders().items.map(row=>row.count),[2,2]);
});

test('library source groups retain exact ordering beyond the cache budget',t=>{
  const {library,query,works}=fixture(t,2);
  library.write(db=>db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<4101)
    INSERT INTO source_members SELECT 'author:'||printf('%05d',n),?,0,0 FROM ids`).run(works[0].id));
  const page=query('catalogue-choices',{kind:'library-authors',page:123});
  assert.equal(page.pages,83);
  assert.equal(page.page,83);
  assert.deepEqual(page.items.map(row=>[row.id,row.count]),[['04101',1],['sec42',1]]);
});

test('a catalogue group cache is bounded by visible membership and the current owner',t=>{
  const {library,works,grant,root}=fixture(t,4);
  const cache={};
  function counts(owner=grant){
    return library.read(db=>{
      useSearchCache(db,{matches:new Map()},library.searchRevision,library.viewRevision);
      return catalogueChoices(db,{kind:'library-folders'},{grant:owner},cache).items.map(r=>r.count);
    });
  }
  assert.deepEqual(counts(),[3,3]);
  const initial=cache.groups;
  assert.ok(initial);
  library.write(db=>db.prepare("INSERT INTO download_jobs VALUES('job',?,'paused')").run(works[0].id));
  assert.deepEqual(counts(),[3,3]);
  assert.equal(cache.groups,initial);
  library.write(db=>db.exec('SAVEPOINT s;DELETE FROM source_members;ROLLBACK TO s;RELEASE s'));
  assert.deepEqual(counts(),[3,3]);
  assert.equal(cache.groups,initial);
  assert.deepEqual(counts({...grant,proof:'a'.repeat(64)}),[3,3]);
  assert.notEqual(cache.groups,initial);
  assert.deepEqual(counts(),[3,3]);
  const other=openLibrary({root});
  try{
    other.write(db=>db.prepare("DELETE FROM source_members WHERE source_id='total' AND work_id=?").run(works[0].id));
  }finally{other.close();}
  assert.deepEqual(counts(),[2,3]);
  library.write(db=>db.prepare("INSERT INTO source_members VALUES('total',?,0,0)").run(works[0].id));
  assert.deepEqual(counts(),[3,3]);
});

test('a profiled scan keeps distinct raw labels, exact secondary IDs and the latest verified profile',async t=>{
  const normal={uid:'42',secUid:'sec42',nickname:'旧名'};
  const collision={...normal,secUid:'another',nickname:'冲突项'};
  const long={uid:'53',nickname:'另一位',roleTitle:'长'.repeat(600)};
  const f=fixture(t,780,{},undefined,(row,i)=>({...row,
    author:i===778?collision:normal,
    coAuthors:[{secUid:'sec55',nickname:'缺少主编号'},long]
  }));
  f.library.write(db=>db.exec(`INSERT INTO source_creator_profiles VALUES
    ('uid:55','{"uid":"55","secUid":"sec55","nickname":"合作者"}'),
    ('uid:53','{"uid":"53","nickname":"长输入"}')`));
  const authors={kind:'catalogue-choices',payload:{source:'total',kind:'authors'}};
  const read=input=>f.sessions.interactiveQuery(f.who,f.grant,input);
  const direct=input=>f.query(input.kind,input.payload);
  const check=async text=>{
    const input={kind:'list-works',payload:{source:'total',filter:{query:text}}};
    const expected=direct(input);
    const result=await read(input);
    assert.deepEqual(result,expected);
    return result.total;
  };
  const initial=direct(authors);
  assert.deepEqual(initial.items,[['uid:42','冲突项'],['uid:55','合作者'],['uid:53','长输入']]);
  assert.deepEqual(await read(authors),initial);
  assert.equal(await check('新猫'),778);
  assert.equal(await check('冲突项'),1);
  assert.equal(await check('合作者'),779);
  assert.equal(await check('长输入'),779);
  f.library.write(db=>db.exec(`SAVEPOINT s;
    UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','撤销');
    ROLLBACK TO s; RELEASE s;
    UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','改名') WHERE id='uid:55'`));
  assert.equal(await check('合作者'),0);
  assert.equal(await check('撤销'),0);
  assert.equal(await check('改名'),779);
  assert.deepEqual((await read(authors)).items,[['uid:42','冲突项'],['uid:55','改名'],['uid:53','长输入']]);
});

test('a cancelled or invalidated creator text scan never publishes a partial projection',async t=>{
  const f=fixture(t,630,{},undefined,w=>({...w,author:{uid:'42',secUid:'sec42'},coAuthors:[]}));
  const input={source:'total',filter:{query:'新猫'}};
  const cache={matches:new Map(),projection:null};
  const interrupted=async(change,expected)=>{
    const stop=new AbortController();
    let fired=false;
    const read=fn=>{
      const result=f.library.read(fn);
      if(!fired && Array.isArray(result) && result.length){
        fired=true;
        change(stop);
      }
      return result;
    };
    await assert.rejects(prepareTextSearch(read,input,cache,stop.signal,f.library.searchRevision),expected);
    assert.ok(fired);
    assert.equal(cache.projection,null);
    assert.equal(cache.matches.size,0);
  };
  await interrupted(stop=>stop.abort(),{name:'AbortError'});
  await interrupted(()=>f.library.write(db=>db.exec(
    "UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','换名') WHERE id='uid:42'"
  )),{code:'CATALOGUE_CHANGED'});
  const request={kind:'list-works',payload:input};
  const result=await f.sessions.interactiveQuery(f.who,f.grant,request);
  assert.equal(result.total,0);
  const next=f.sessions.interactiveQuery(f.who,f.grant,{
    kind:'list-works',payload:{source:'folder:77',filter:{query:'换名'}}
  });
  setImmediate(()=>f.sessions.release(f.who,f.grant,randomUUID()));
  await assert.rejects(next,{code:'SESSION_LOST'});
});

test('author scans keep first rank and last label across repeated raw credits, reverse order and profile edits',async t=>{
  const f=fixture(t,680,{},undefined,(work,i)=>({...work,
    author:{uid:'71',nickname:i===0?'起始':i===678?'末尾':'常用'},
    coAuthors:[{uid:'42',secUid:'sec42',nickname:'旧猫'},{uid:'72',nickname:'常用'},
      {uid:'73',nickname:'长字段',description:'x'.repeat(520)}]
  }));
  const list=async(source,query='')=>{
    const payload={kind:'authors',source,query};
    const expected=f.query('catalogue-choices',payload);
    const actual=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    assert.deepEqual(actual,expected);
    return actual.items;
  };
  assert.deepEqual(await list('total'),[['uid:71','末尾'],['uid:42','新猫'],['uid:72','常用'],['uid:73','长字段']]);
  assert.deepEqual(await list('total','常用'),[['uid:72','常用']]);
  assert.deepEqual((await list('folder:77'))[0],['uid:71','起始']);
  f.library.write(db=>db.exec("UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','改名') WHERE id='uid:42'"));
  assert.deepEqual(await list('total','改名'),[['uid:42','改名']]);
  f.library.write(db=>db.exec('DELETE FROM source_creator_profiles'));
  assert.deepEqual(await list('total','旧猫'),[['uid:42','旧猫']]);
});

test('refining long catalogue searches reads only prior matches beyond the cached prefix and retains exact IDs',async t=>{
  const {library,works,query}=fixture(t,700,{},undefined,(w,i)=>({...w,
    description:'文'.repeat(13500)+(i%10===0?' 🦊测试_%':i%10===1?' 🦊词':''),
    coAuthors:[]
  }));
  const cache={matches:new Map(),projection:null};
  let scanned=0;
  const read=callback=>library.read(db=>{
    const result=callback(db);
    if(Array.isArray(result))scanned+=result.length;
    return result;
  });
  async function search(text,source='total'){
    scanned=0;
    const payload={source,filter:{query:text}};
    await prepareTextSearch(read,payload,cache,null,library.searchRevision);
    const key=JSON.stringify([source==='library'?'':source,text]);
    const ids=JSON.parse(cache.matches.get(key).ids);
    const expected=query('list-works',payload);
    assert.equal(ids.length,expected.total);
    assert.deepEqual(ids.slice(0,20),expected.ids);
    return ids;
  }
  await search('🦊');
  assert.equal(cache.projection.partial,true);
  const prefix=cache.projection.rows;
  const tail=works.slice(prefix.length,-1);
  assert.ok(tail.length>=40);
  const matches=await search('🦊测试_%');
  assert.deepEqual(matches,works.slice(0,-1).filter((_,i)=>i%10===0).map(w=>w.id));
  assert.ok(scanned<=tail.filter(w=>w.description.includes('🦊')).length);
  assert.equal(cache.projection.rows,prefix);
  assert.deepEqual(await search('🦊测试_%新'),[]);
  assert.deepEqual(await search('🦊测试_%新词'),[]);
  assert.equal(scanned,0);
  const exact=tail.at(-1).id;
  assert.deepEqual(await search(exact.slice(0,-1)),[]);
  assert.deepEqual(await search(exact),[exact]);
  assert.equal(scanned,1);
  const stop=new AbortController();
  const cancelled='🦊测试_取消';
  const interrupted=prepareTextSearch(read,{source:'total',filter:{query:cancelled}},cache,stop.signal,library.searchRevision);
  stop.abort();
  await assert.rejects(interrupted,{name:'AbortError'});
  assert.equal(cache.matches.has(JSON.stringify(['total',cancelled])),false);
  // A common substring should keep the direct range scan.
  await search('文');
  await search('文文');
  assert.equal(scanned,tail.length);
  // A full-catalogue match must not leak into a restricted source.
  assert.deepEqual(await search(works.at(-1).id,'library'),[works.at(-1).id]);
  assert.deepEqual(await search(works.at(-1).id,'total'),[]);
  await search('🦊测试_%新');
  const changed=tail[0].id;
  library.write(db=>db.prepare('INSERT INTO work_tags VALUES(?,?)').run(changed,'🦊测试_%新标签'));
  assert.deepEqual(await search('🦊测试_%新标签'),[changed]);
});

test('multi-slice refinement keeps ID order, excludes stale hits and rejects mid-read edits',async t=>{
  const f=fixture(t,2100,{},undefined,(w,i)=>({...w,
    description:'长'.repeat(6100)+(i>=1540&&i<2010?' K9'+(i%7?'X':'Y'):'')
  }));
  const {works,library}=f;
  const cache={matches:new Map(),projection:null};
  const run=async(term,edit)=>{
    let rows=0;
    const read=fn=>{
      const result=library.read(fn);
      if(Array.isArray(result)){
        if(!rows && edit)setImmediate(edit);
        rows+=result.length;
      }
      return result;
    };
    await prepareTextSearch(read,{source:'library',filter:{query:term}},cache,null,library.searchRevision);
    return {ids:JSON.parse(cache.matches.get(JSON.stringify(['',term])).ids),rows};
  };
  const initial=await run('k9');
  assert.equal(initial.ids.length,470);
  assert.ok(cache.projection.partial);
  assert.ok(cache.projection.rows.length<1540);
  const first=await run('k9x');
  assert.equal(first.rows,470);
  assert.deepEqual(first.ids,works.filter(w=>w.description.includes('K9X')).map(w=>w.id));
  // A newly matching work outside the previous hit list must not be lost.
  const extra=works[2033].id;
  await assert.rejects(run('k9y',()=>library.write(db=>{
    db.prepare('INSERT INTO work_tags VALUES(?,?)').run(extra,'K9Y');
  })),{code:'CATALOGUE_CHANGED'});
  assert.equal(cache.matches.has('["","k9y"]'),false);
  const fresh=await run('k9y');
  assert.deepEqual(fresh.ids,[...works.filter(w=>w.description.includes('K9Y')).map(w=>w.id),extra]);
});

test('overflow searches match uncased phrases without returning text and keep case-aware and exact-ID semantics',async t=>{
  const f=fixture(t,740,{},undefined,(w,i)=>({...w,description:'长'.repeat(13200)+
    (i%11===0?'\0海岛7 🦊 ΟΣ İ #试_1%！ Ａ景 K':' 其他')}));
  const cache={matches:new Map(),projection:null};
  const run=async(text,sqlOnly)=>{
    const payload={source:'total',filter:{query:text}};
    let rows=0;
    const read=fn=>f.library.read(db=>{
      const value=fn(db);
      if(Array.isArray(value)){
        rows+=value.length;
        for(const row of value){
          assert.equal(typeof row.text,sqlOnly?'undefined':'string');
          if(sqlOnly)assert.equal(typeof row.hit,'number');
        }
      }
      return value;
    });
    await prepareTextSearch(read,payload,cache,null,f.library.searchRevision);
    const ids=JSON.parse(cache.matches.get(JSON.stringify(['total',text.toLocaleLowerCase()])).ids);
    const expected=f.query('list-works',payload);
    assert.equal(ids.length,expected.total);
    assert.deepEqual(ids.slice(0,20),expected.ids);
    return {ids,rows};
  };
  await prepareTextSearch(f.library.read,{source:'total',filter:{query:'春'}},cache,null,f.library.searchRevision);
  assert.equal(cache.projection.partial,true);
  const relevant=f.works.slice(0,-1).filter((_,i)=>i%11===0).map(w=>w.id);
  const all=await run('海岛',true);
  assert.ok(all.rows>0);
  assert.deepEqual(all.ids,relevant);
  const refined=await run('海岛7',true);
  assert.ok(refined.rows>0 && refined.rows<all.rows);
  assert.deepEqual(refined.ids,relevant);
  assert.deepEqual((await run('不曾命中',true)).ids,[]);
  const id=f.works.at(-2).id;
  assert.deepEqual((await run(id,true)).ids,[id]);
  for(const term of ['海岛7 🦊','#试_1%！','试_1%','🦊','！','%！','#试_2%']){
    const result=await run(term,true);
    assert.ok(result.rows>0);
    assert.deepEqual(result.ids,term==='#试_2%'?[]:relevant);
  }
  for(const term of ['ａ景','k','Σ','试_1%！ ａ景']){
    const result=await run(term,false);
    assert.ok(result.rows>0);
    assert.deepEqual(result.ids,term==='Σ'?[]:relevant);
  }
  assert.deepEqual((await run('ος',false)).ids,relevant);
  assert.deepEqual((await run('i\u0307',false)).ids,relevant);
});

test('bounded author index preserves all pages, long fields, missing credits and edits in every source',async t=>{
  const f=fixture(t,128,{},undefined,(work,i)=>({...work,
    author:i===0?undefined:{uid:String(10000+i),nickname:'作者'+i,...(i%4===1&&{extra:'长'.repeat(180)})},
    coAuthors:i%4===0?undefined:i%4===2?Array.from({length:64},(_,n)=>({
      uid:String(21000+n),nickname:'次序'+n
    })):[{uid:'42',secUid:'sec42',nickname:'旧猫'}]
  }));
  const check=async(source,filter={})=>{
    const all=[];
    for(let page=1;;page++){
      const payload={kind:'authors',source,filter,page};
      const direct=f.query('catalogue-choices',payload);
      const result=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
      assert.deepEqual(result,direct);
      all.push(...result.items);
      if(!result.hasMore)return all;
    }
  };
  const total=await check('total');
  assert.equal(total.length,126+64+1);
  assert.deepEqual(total.slice(0,2),[['uid:10001','作者1'],['uid:42','新猫']]);
  assert.deepEqual(total[66],['uid:21063','次序63']);
  for(const source of ['folder:77','author:sec42','library'])await check(source);
  await check('total',{query:'相册',type:'images'});
  f.library.write(db=>{
    db.exec("SAVEPOINT changed; UPDATE works SET body=json_set(body,'$.readHidden',1); ROLLBACK TO changed; RELEASE changed");
    db.prepare("UPDATE works SET body=json_set(body,'$.author.nickname','改后','$.author.extra','','$.coAuthors',json('[]')) WHERE id=?")
      .run(f.works[1].id);
    db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?").run(f.works[2].id);
  });
  const after=await check('total');
  assert.deepEqual(after[0],['uid:10001','改后']);
  assert.equal(after.length,total.length-1);
  assert.ok(!after.some(([id])=>id==='uid:10002'));
});

test('overflow searches preserve field separators, late coauthor and tag edits and the full selected order',async t=>{
  const f=fixture(t,790,{},undefined,(w,i)=>({...w,
    description:'长'.repeat(13000)+(i>=740?'跨':'底'),
    author:{uid:'71',nickname:'字段'},
    coAuthors:i===787?[{secUid:'sec42',nickname:'旧名'}]:[],
    tags:i===788?['尾'.repeat(350)+'平台']:[],
  }));
  const cache={matches:new Map(),projection:null};
  const search=async text=>{
    const payload={source:'total',filter:{query:text}};
    await prepareTextSearch(f.library.read,payload,cache,null,f.library.searchRevision);
    const ids=JSON.parse(cache.matches.get(JSON.stringify(['total',text])).ids);
    const direct=f.query('list-works',payload);
    const pages=[...direct.ids];
    for(let page=2;pages.length<direct.total;page++){
      const next=f.query('list-works',{...payload,page});
      assert.ok(next.ids.length);
      pages.push(...next.ids);
    }
    assert.deepEqual(ids,pages);
    return ids;
  };
  const tail=f.works.slice(740,-1).map(w=>w.id);
  assert.deepEqual(await search('跨'),tail);
  assert.ok(cache.projection.partial&&cache.projection.rows.length<740);
  assert.deepEqual(await search('跨字段'),[]);
  // The search text is in catalogue_people order. For the collaboration
  // the next name after the description is the collaborator's, not the publisher's.
  assert.deepEqual(await search('跨 字段'),tail.filter(id=>id!==f.works[787].id));
  assert.deepEqual(await search('跨 新猫'),[f.works[787].id]);
  assert.deepEqual(await search('新猫'),[f.works[787].id]);
  assert.deepEqual(await search('平台'),[f.works[788].id]);
  assert.deepEqual(await search('自定'),[]);
  f.library.write(db=>{
    db.exec("UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','改名') WHERE id='uid:42'");
    db.prepare('INSERT INTO work_tags VALUES(?,?)').run(f.works[786].id,'自定');
  });
  assert.deepEqual(await search('新猫'),[]);
  assert.deepEqual(await search('改名'),[f.works[787].id]);
  assert.deepEqual(await search('自定'),[f.works[786].id]);
});

test('literal tail scans distinguish complete Han and digit matches from unaligned UTF-16 bytes',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const schema=await import('../../server/library.mjs');
  for(const encoding of ['UTF-8','UTF-16le','UTF-16be']){
    const db=new DatabaseSync(':memory:');
    try{
      db.exec("PRAGMA encoding='"+encoding+"'");
      db.exec(fs.readFileSync(new URL('../../server/schema/v1.sql',import.meta.url),'utf8'));
      finishFixtureSchema(db,schema);
      assert.equal(db.prepare('PRAGMA encoding').get().encoding,encoding);
      // The two code units below contain the bytes of 测 across a boundary
      // only in the respective UTF-16 representation.
      const stray=encoding==='UTF-16be'?'\u416d\u4b41':'\u4b01\u4e6d';
      if(encoding!=='UTF-8'){
        assert.ok(db.prepare('SELECT instr(CAST(? AS BLOB),CAST(? AS BLOB)) hit').get(stray,'测').hit);
      }
      const put=db.prepare("INSERT INTO works VALUES(?,'',?)");
      put.run('101',JSON.stringify({description:stray}));
      put.run('102',JSON.stringify({description:'长'.repeat(900)+'\0测7 🦊 北 #标签！'}));
      put.run('103','{"description":"\\u6d4b8","tags":["测试"]}');
      put.run('104',JSON.stringify({description:'其他',author:{uid:'88',nickname:'北方'}}));
      const cache={matches:new Map(),projection:{stamp:projectionStamp(db),member:'',revision:1,partial:true,rows:[],total:4}};
      for(const [query,expected] of [
        ['测',['102','103']],['测7',['102']],['测试',['103']],['北',['102','104']],
        ['8',['103','104']],['104',['104']],['7测',[]],['🦊',['102']],['7 🦊 北',['102']],['#标签！',['102']],['#标签!',[]]
      ]){
        await prepareTextSearch(fn=>fn(db),{source:'library',filter:{query}},cache,null,()=>1);
        assert.deepEqual(JSON.parse(cache.matches.get(JSON.stringify(['',query])).ids),expected,encoding+' '+query);
      }
    }finally{db.close();}
  }
});

test('one page prepares card lookups once and reads fresh fields for each work and revision',t=>{
  const {library,works,grant}=fixture(t,22);
  const [one,two,three]=works.map(row=>row.id);
  library.write(db=>{
    db.prepare("INSERT INTO media_files VALUES('a',?,'one.mp4',81,lower(hex(zeroblob(32))))").run(one);
    db.prepare("INSERT INTO maintenance_cover_failures VALUES(?,'test')").run(two);
    db.prepare("DELETE FROM source_members WHERE source_id='folder:77' AND work_id=?").run(three);
  });
  const page=(options={})=>library.read(db=>{
    const prepare=db.prepare.bind(db);
    const calls=[];
    db.prepare=sql=>{
      if(sql.includes(' AS saved_status FROM works w') || sql.includes(' AS person FROM catalogue_people p WHERE p.work_id=?') ||
        sql.startsWith('SELECT version FROM maintenance_cover_failures') ||
        sql.startsWith('SELECT source_id FROM source_members WHERE work_id=?'))calls.push(sql);
      return prepare(sql);
    };
    const result=listWorks(db,{source:'total',...options},{grant});
    assert.equal(new Set(calls).size,result.items.length?4:0);
    assert.equal(calls.length,new Set(calls).size);
    return result;
  });
  const before=page();
  assert.equal(before.items.length,20);
  assert.deepEqual(before.items.slice(0,3).map(w=>[w.localBytes,w.coverFailureVersion,w.recordSources.includes('77')]),
    [[81,null,true],[0,'test',true],[0,null,false]]);
  assert.equal(before.items[0].coAuthors[0].nickname,'新猫');
  assert.deepEqual(before.items[1].coAuthors,[]);
  assert.equal(page({page:2}).items.length,1);
  assert.equal(page({filter:{tags:['absent']}}).items.length,0);
  library.write(db=>{
    db.prepare("UPDATE media_files SET work_id=?,size=42 WHERE id='a'").run(two);
    db.exec("DELETE FROM maintenance_cover_failures;UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','再更新')");
    db.prepare("INSERT INTO source_members VALUES('folder:77',?,40,0)").run(three);
  });
  const after=page();
  assert.notEqual(after.scope,before.scope);
  assert.deepEqual(after.items.slice(0,3).map(w=>[w.localBytes,w.coverFailureVersion,w.recordSources.includes('77')]),
    [[0,null,true],[42,null,true],[0,null,true]]);
  assert.equal(after.items[0].coAuthors[0].nickname,'再更新');
});

test('large prior hit lists refine in bounded slices without dropping exact IDs or publishing stale pages',async t=>{
  const {library}=fixture(t,0);
  const size=50000,base=7700000000000000000n;
  const id=i=>String(base+BigInt(i));
  const prior=Array.from({length:size/4},(_,i)=>id((i+1)*4));
  const exact=id(size-3);
  library.write(db=>db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${size})
    INSERT INTO works SELECT cast(7700000000000000000+i AS text),'fixture',json_object('description',
      hex(zeroblob(160))||CASE WHEN i%8=0 THEN '${exact}' WHEN i%4=0 THEN '77' ELSE 'other' END) FROM n;
    INSERT INTO source_members SELECT 'total',id,rowid,0 FROM works;`));
  const cache={matches:new Map(),projection:null};
  async function lookup(query,afterPage){
    let rows=0,largest=0;
    const read=fn=>{
      const result=library.read(fn);
      if(Array.isArray(result)){
        if(!rows&&afterPage)setImmediate(afterPage);
        rows+=result.length;
        largest=Math.max(largest,result.length);
      }
      return result;
    };
    await prepareTextSearch(read,{source:'total',filter:{query}},cache,null,library.searchRevision);
    return {ids:JSON.parse(cache.matches.get(JSON.stringify(['total',query])).ids),rows,largest};
  }
  assert.deepEqual((await lookup('77')).ids,prior);
  assert.ok(cache.projection.partial);
  const last=cache.projection.rows.at(-1).id;
  assert.ok(exact>last);
  const expected=prior.filter((_,i)=>i%2===1).concat(exact).sort();
  const result=await lookup(exact);
  assert.equal(result.rows,prior.filter(v=>v>last).length+1);
  assert.ok(result.largest<=1024);
  assert.deepEqual(result.ids,expected);
  // A longer decimal input falls in the middle of the sorted tail. The ID
  // does not exist, so this SQL slice returns one fewer row than requested.
  const missing=await lookup(id(33000)+'1');
  assert.equal(missing.rows,result.rows-1);
  assert.deepEqual(missing.ids,[]);
  const extra=id(size-1);
  await assert.rejects(lookup('77变',()=>library.write(db=>db.prepare('INSERT INTO work_tags VALUES(?,?)')
    .run(extra,'77变'))),{code:'CATALOGUE_CHANGED'});
  assert.equal(cache.matches.has('["total","77变"]'),false);
  assert.deepEqual((await lookup('77变')).ids,[extra]);
});

function observeAuthorSlices(sessions,whenStreaming){
  const read=sessions.read.bind(sessions);
  const counts={original:0,stream:0,profile:0};
  sessions.read=(who,grant,fn,owner)=>read(who,grant,db=>{
    const prepare=db.prepare;
    db.prepare=function(sql,...args){
      if(sql.includes('WITH credits AS MATERIALIZED'))counts.original++;
      if(sql.startsWith('SELECT m.order_generation,m.position,')&&sql.includes('INDEXED BY catalogue_credits')){
        counts.stream++;
        if(whenStreaming){
          setImmediate(whenStreaming);
          whenStreaming=null;
        }
      }
      if(sql.includes('AS body FROM (SELECT ? AS person)'))counts.profile++;
      return prepare.call(this,sql,...args);
    };
    try{return fn(db);}
    finally{db.prepare=prepare;}
  },owner);
  return counts;
}

test('repeated credits change query path without conflating identities or changing first rank and last name',async t=>{
  const f=fixture(t,1400,{},undefined,(work,i)=>({
    ...work,
    author:i<128?{uid:'71',nickname:'重复'}:{uid:String(9000+i),nickname:'分散'+i},
    coAuthors:i===40?Array.from({length:64},(_,j)=>({
      uid:String(5000+j),nickname:'协作'+j,extra:'长'.repeat(530)
    })):i===45?[{uid:'42',secUid:'wrong',nickname:'冲突'}]:
      i===46?[{secUid:'sec42',nickname:'旧名字'}]:
      i===1399?[{uid:'71',nickname:'末次'}]:[]
  }));
  const counts=observeAuthorSlices(f.sessions);
  for(const source of ['total','folder:77','library']){
    const previous=counts.stream;
    for(let page=1;;page++){
      const payload={source,kind:'authors',page};
      const actual=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
      assert.deepEqual(actual,f.query('catalogue-choices',payload));
      if(!actual.hasMore)break;
    }
    assert.ok(counts.stream>previous);
  }
  assert.ok(counts.original>3&&counts.profile>0);
  f.library.write(db=>db.exec('DELETE FROM source_creator_profiles'));
  const previous=counts.stream,lookups=counts.profile;
  const payload={source:'total',kind:'authors'};
  assert.deepEqual(await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload}),
    f.query('catalogue-choices',payload));
  assert.ok(counts.stream>previous,'repeated raw credits can batch after profiles are cleared');
  assert.equal(counts.profile,lookups,'a new raw credit must not query an empty profile table');
});

test('an empty profile table cannot hide a new shared name, cancellation or lease loss during batching',async t=>{
  for(const mode of ['insert','cancel','release']){
    const f=fixture(t,900);
    f.library.write(db=>db.exec('DELETE FROM source_creator_profiles'));
    const abort=new AbortController();
    const counts=observeAuthorSlices(f.sessions,()=>{
      if(mode==='insert')f.library.write(db=>db.prepare(
        'INSERT INTO source_creator_profiles VALUES(?,?)'
      ).run('uid:42',JSON.stringify(f.profile)));
      if(mode==='cancel')abort.abort();
      if(mode==='release')f.sessions.release(f.who,f.grant,randomUUID());
    });
    const payload={source:'total',kind:'authors'};
    const run=signal=>f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload},signal);
    await assert.rejects(run(abort.signal),mode==='cancel'?{name:'AbortError'}:
      {code:mode==='release'?'SESSION_LOST':'CATALOGUE_CHANGED'});
    assert.ok(counts.stream>0);
    assert.equal(counts.profile,0);
    if(mode!=='release'){
      const fresh=await run();
      assert.deepEqual(fresh,f.query('catalogue-choices',payload));
      assert.ok(fresh.items.some(([id,label])=>id==='uid:42'&&label===(mode==='insert'?'新猫':'猫')));
    }
  }
});

test('an empty profile table keeps high-cardinality credits on the original query',async t=>{
  const f=fixture(t,650,{},undefined,(work,i)=>({...work,author:{uid:String(i+300),nickname:'不同'+i},coAuthors:[]}));
  f.library.write(db=>db.exec('DELETE FROM source_creator_profiles'));
  const counts=observeAuthorSlices(f.sessions);
  for(let page=1;;page++){
    const payload={source:'total',kind:'authors',page};
    const row=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    assert.deepEqual(row,f.query('catalogue-choices',payload));
    if(!row.hasMore)break;
  }
  assert.ok(counts.original>1);
  assert.equal(counts.stream,0);
  assert.equal(counts.profile,0);
});

test('an active author memo cannot outlive cancellation, profile edits or a revoked lease',async t=>{
  for(const mode of ['cancel','rename','release']){
    const f=fixture(t,700);
    const abort=new AbortController();
    const counts=observeAuthorSlices(f.sessions,()=>{
      if(mode==='cancel')abort.abort();
      if(mode==='rename')f.library.write(db=>db.exec(
        "UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','核实新名') WHERE id='uid:42'"));
      if(mode==='release')f.sessions.release(f.who,f.grant,randomUUID());
    });
    const payload={source:'total',kind:'authors'};
    const run=signal=>f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload},signal);
    await assert.rejects(run(abort.signal),mode==='cancel'?{name:'AbortError'}:
      {code:mode==='rename'?'CATALOGUE_CHANGED':'SESSION_LOST'});
    assert.ok(counts.stream>0);
    assert.equal(counts.profile,0,'identical raw credits should not reopen a profile query');
    if(mode!=='release'){
      const actual=await run();
      assert.deepEqual(actual,f.query('catalogue-choices',payload));
      if(mode==='rename')assert.ok(actual.items.some(([,label])=>label==='核实新名'));
    }
  }
});

test('long coauthor lists yield between complete works without losing ranks, order or filtered hits',async t=>{
  const f=fixture(t,366,{},undefined,(work,i)=>({
    ...work,
    author:{uid:'71',nickname:'发布'},
    coAuthors:i<60?[]:Array.from({length:64},(_,j)=>({
      uid:String(6000+j),nickname:'合作'+j+'-'+i,extra:'较长'.repeat(12)
    }))
  }));
  let bursts=0,rows=0,largest=0;
  const read=f.sessions.read.bind(f.sessions);
  f.sessions.read=(who,grant,fn,owner)=>read(who,grant,db=>{
    const prepare=db.prepare;
    db.prepare=function(sql,...args){
      const stmt=prepare.call(this,sql,...args);
      if(sql.includes('p.ordinal FROM (')){
        bursts++;
        let n=0;
        const iterate=stmt.iterate.bind(stmt);
        stmt.iterate=(...params)=>{
          largest=Math.max(largest,++n);
          rows++;
          return iterate(...params);
        };
      }
      return stmt;
    };
    try{return fn(db);}
    finally{db.prepare=prepare;}
  },owner);
  for(const [source,filter] of [['total',{}],['folder:77',{}],['library',{}],
    ['total',{type:'images',query:'相册'}]]){
    const start=rows;
    for(const page of [1,2]){
      const payload={source,filter,page,kind:'authors'};
      const actual=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
      assert.deepEqual(actual,f.query('catalogue-choices',payload));
    }
    assert.equal(rows-start,filter.type?152:source==='library'?306:305);
  }
  assert.ok(bursts>=14);
  assert.ok(largest>0&&largest<=96);
});

test('cancellation, profile edits and revocation stop deferred coauthor reads before publication',async t=>{
  for(const mode of ['cancel','rename','release']){
    const f=fixture(t,280,{},undefined,w=>({...w,
      coAuthors:[{uid:'42',secUid:'sec42',nickname:'旧名',extra:'x'.repeat(520)}]
    }));
    const controller=new AbortController(),read=f.sessions.read.bind(f.sessions);
    let expanded=0;
    f.sessions.read=(who,grant,fn,owner)=>read(who,grant,db=>{
      const prepare=db.prepare;
      db.prepare=function(sql,...args){
        if(sql.includes('p.ordinal FROM (')&&++expanded===1)setImmediate(()=>{
          if(mode==='cancel')controller.abort();
          if(mode==='rename')f.library.write(conn=>conn.exec(
            "UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','资料改变') WHERE id='uid:42'"));
          if(mode==='release')f.sessions.release(f.who,f.grant,randomUUID());
        });
        return prepare.call(this,sql,...args);
      };
      try{return fn(db);}finally{db.prepare=prepare;}
    },owner);
    const payload={source:'total',kind:'authors'};
    const run=signal=>f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload},signal);
    await assert.rejects(run(controller.signal),mode==='cancel'?{name:'AbortError'}:
      {code:mode==='rename'?'CATALOGUE_CHANGED':'SESSION_LOST'});
    assert.equal(expanded,1);
    if(mode!=='release')assert.deepEqual(await run(),f.query('catalogue-choices',payload));
  }
});

test('a sudden burst of distinct short coauthors does not cause an entire slice of point lookups',async t=>{
  const f=fixture(t,4000,{},undefined,(w,i)=>({...w,
    coAuthors:i<1800?[]:Array.from({length:6},(_,j)=>({
      uid:String(300000+i*6+j),nickname:'搭档'+j
    }))
  }));
  const read=f.sessions.read.bind(f.sessions);
  let max=0;
  f.sessions.read=(who,grant,fn,owner)=>read(who,grant,db=>{
    const prepare=db.prepare;
    let n=0;
    db.prepare=function(sql,...args){
      const stmt=prepare.call(this,sql,...args);
      if(sql.includes('AS body FROM (SELECT ? AS person)')){
        const get=stmt.get.bind(stmt);
        stmt.get=(...values)=>{n++;return get(...values);};
      }
      return stmt;
    };
    try{return fn(db);}
    finally{db.prepare=prepare;max=Math.max(max,n);}
  },owner);
  const payload={kind:'authors',source:'total',query:'搭档',page:264};
  const result=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
  assert.deepEqual(result,f.query('catalogue-choices',payload));
  assert.equal(result.items.length,44);
  // Only one repeating publisher. The last list of six is finished whole.
  assert.ok(max<=1024+5,'point lookup peak '+max);
});

test('a cold text scan skips redundant profile lookups only within one verified scan',async t=>{
  const f=fixture(t,820,{},undefined,(row,i)=>({...row,
    author:{uid:'42',secUid:i===810?'other':'sec42',nickname:i===810?'不同身份':'旧名'},
    coAuthors:[{secUid:'sec55',nickname:'未查到'}, {uid:'73',nickname:'原始名称'}]
  }));
  f.library.write(db=>db.exec(`INSERT INTO source_creator_profiles VALUES
    ('uid:55','{"uid":"55","secUid":"sec55","nickname":"协作人"}')`));
  const owner=Symbol(), cache={matches:new Map()};
  const check=async(term,count)=>{
    let calls=0;
    const read=fn=>f.library.read(db=>{
      const install=db.function;
      db.function=function(name,opts,callback){
        if(name!=='cx_person_text')return install.apply(this,arguments);
        return install.call(this,name,opts,(raw,body)=>{calls++;return callback(raw,body);});
      };
      try{return fn(db);}finally{db.function=install;}
    },owner);
    await prepareTextSearch(read,{source:'total',filter:{query:term}},cache,null,f.library.searchRevision);
    const hits=JSON.parse(cache.matches.get(JSON.stringify(['total',term])).ids);
    assert.equal(hits.length,count);
    assert.deepEqual(hits,f.works.slice(0,-1).filter((_,i)=>i!==810).map(w=>w.id));
    assert.ok(calls>0 && calls<819,'repeated credits should skip the profile subqueries');
    assert.ok(cache.projection.rows.every(({text})=>text.includes('协作人')&&text.includes('原始名称')));
    assert.equal(cache.projection.rows.filter(({text})=>text.includes('不同身份')).length,1);
  };
  try{
    await check('新猫',818);
    f.library.write(db=>db.exec("UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','已改名') WHERE id='uid:42'"));
    await check('已改名',818);
    assert.ok(cache.projection.rows.every(({text})=>!text.includes('新猫')));
  }finally{f.library.releaseReader(owner);}
});

test('cancellation or profile edits after text reuse discard the scan and its reader callbacks',async t=>{
  const f=fixture(t,830,{},undefined,w=>({...w,author:{uid:'42',nickname:'旧名'},coAuthors:[]}));
  const input={source:'total',filter:{query:'新猫'}};
  for(const change of [false,true]){
    const owner=Symbol(), stop=new AbortController(), cache={matches:new Map()};
    let reused=false;
    const read=fn=>{
      const rows=f.library.read(db=>{
        const result=fn(db);
        if(Array.isArray(result)&&db.prepare("SELECT 1 FROM pragma_function_list WHERE name='cx_known_text'").get()){
          reused=true;
          assert.equal(db.prepare('SELECT cx_known_text(person) AS saved FROM catalogue_people LIMIT 1').get().saved,null);
        }
        return result;
      },owner);
      if(reused&&Array.isArray(rows)){
        if(change)f.library.write(db=>db.exec(
          "UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','改名') WHERE id='uid:42'"
        ));
        else stop.abort();
      }
      return rows;
    };
    try{
      await assert.rejects(prepareTextSearch(read,input,cache,stop.signal,f.library.searchRevision),
        change?{code:'CATALOGUE_CHANGED'}:{name:'AbortError'});
      assert.ok(reused);
      assert.equal(cache.projection,undefined);
      assert.equal(cache.matches.size,0);
    }finally{f.library.releaseReader(owner);}
  }
});

test('single profile lookup agrees with shared identity and label rules at normalization boundaries',t=>{
  const {library,grant}=fixture(t,2);
  const credit={uid:'42',secUid:'s',uniqueId:'kept',nickname:'旧名'};
  const variants=[
    {},credit,{uid:'42',nickname:'新名'}, {sec_uid:'s',short_id:'short',name:'别名'},
    {uid:42,secUid:'other'}, {uid:'77',secUid:'s'}, {uid:'42',nickname:'未知作者'},
    {...credit,role_title:'出镜'}, {...credit,roleTitle:'  '}, {user_id:42,shortId:'7',fetchedAt:'time'},
    ...['uid','secUid','uniqueId','nickname'].flatMap(key=>
      [0,'0',' 0 ','未知作者','  名字  ','界'.repeat(119)+' 续','x'.repeat(239)+' 续'].map(value=>({...credit,[key]:value})))
  ];
  library.read(db=>{
    listWorks(db,{source:'total'},{grant});
    const query=db.prepare('SELECT cx_person(?,?) AS result, cx_person_text(?,?) AS text');
    for(const raw of variants)for(const profile of [null,...variants]){
      const body=profile===null?null:JSON.stringify(profile);
      const expected=withCreatorProfile(raw,creatorIndex(profile===null?[]:[profile]));
      const person=JSON.stringify(raw);
      const {result,text}=query.get(person,body,person,body);
      assert.deepEqual(JSON.parse(result),expected);
      assert.equal(text,[expected.nickname,expected.uniqueId,expected.uid,expected.secUid].join(' '));
    }
  });
});

test('NAS list counts omit the optional ranking join and prepared hits do not fetch work bodies for pagination',async t=>{
  const {library,who,grant,works}=fixture(t,65,{},undefined,work=>({...work,description:'说明'.repeat(800)}));
  library.write(db=>{
    db.prepare('DELETE FROM source_members WHERE work_id=?').run(works[0].id);
    db.prepare("UPDATE source_members SET order_generation=2 WHERE work_id=? AND source_id='total'").run(works[43].id);
  });
  const input={source:'library',filter:{query:'春日',type:'images'},selectionTracking:true};
  const cache={matches:new Map()};
  await prepareTextSearch(library.read,input,cache,null,library.searchRevision);
  const plans=[];
  const page=library.read(db=>{
    useSearchCache(db,cache,library.searchRevision,library.viewRevision);
    const prepare=db.prepare.bind(db);
    const root=prepare("SELECT rootpage p FROM sqlite_schema WHERE name='works'").get().p;
    db.prepare=sql=>{
      const kind=sql.startsWith('SELECT count(*) AS total,')?'stats':sql.startsWith('SELECT count(*) AS n FROM ')?'count':
        sql.startsWith('SELECT w.id FROM ')&&sql.includes(' LIMIT ? OFFSET ?')?'page':null;
      const statement=prepare(sql);
      if(!kind)return statement;
      const op=kind==='page'?'all':'get';
      return {[op](...params){
        const code=prepare('EXPLAIN '+sql).all(...params);
        const cursors=code.filter(x=>x.opcode==='OpenRead'&&x.p2===root).map(x=>x.p1);
        const body=code.some(x=>x.opcode==='Column'&&cursors.includes(x.p1)&&x.p2===2);
        plans.push([kind,sql.includes('LEFT JOIN source_members'),body]);
        return statement[op](...params);
      }};
    };
    return listWorks(db,input,{who,grant});
  });
  assert.equal(page.total,32);
  assert.equal(page.stats.total,65);
  assert.equal(page.ids[0],works[43].id);
  assert.deepEqual(plans,[['stats',false,false],['count',false,false],['page',true,false]]);
});

test('prepared library pages agree with direct queries across retained media, visibility, source and tag filters',async t=>{
  const {library,works,grant,who}=fixture(t,57);
  library.write(db=>{
    db.exec("INSERT INTO removal_batches VALUES('old','a','records',0,'done',0,'{}')");
    const file=db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)');
    for(const i of [0,2,4])file.run('video'+i,works[i].id,i+'/a.mp4',20+i,'a'.repeat(64));
    for(const i of [0,1])db.prepare("INSERT INTO removed_work_records VALUES(?,'old')").run(works[i].id);
    for(const i of [2,3])db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?").run(works[i].id);
    db.prepare('DELETE FROM source_members WHERE work_id=?').run(works[4].id);
    db.prepare("INSERT INTO work_tags VALUES(?,'保留')").run(works[2].id);
  });
  const cache={matches:new Map()};
  for(const source of ['library','maintenance','library-collections','library-authors','all','total','folder:77','author:sec42','media','media-folder:77']){
    await prepareTextSearch(library.read,{source,filter:{query:'春日'}},cache,null,library.searchRevision);
    for(const filter of [{},{type:'video'},{content:'records'},{content:'files'},{localTags:['保留']},
      {tags:['A']},{source:'unchecked'},{downloaded:'unsaved'}]){
      const input={source,filter:{query:'春日',...filter},selectionTracking:true,page:filter.type?2:1,
        sort:filter.content==='files'?'size-desc':'original'};
      const direct=library.read(db=>listWorks(db,input,{who,grant}));
      const prepared=library.read(db=>{
        useSearchCache(db,cache,library.searchRevision,library.viewRevision);
        const result=listWorks(db,input,{who,grant});
        // The selection path retains the complete ranking query. Check
        // every count against the exact rows the command could select.
        const selection={...input,revision:result.revision,scope:result.scope,all:true,ids:[]};
        const selected=confirmedSelection(db,selection,{who,grant},{paged:true,preview:true,ordered:true});
        const ids=db.prepare(selected.sql).all(...selected.params).map(row=>row.id);
        assert.equal(result.total,ids.length);
        assert.deepEqual(result.ids,ids.slice((result.page-1)*20,result.page*20));
        return result;
      });
      assert.deepEqual(prepared,direct);
    }
  }
});

test('credit visitors leave no callback state between slices, including a failed visit',async t=>{
  const f=fixture(t,400,{},undefined,(work,i)=>({...work,
    author:{uid:'91',nickname:i===2?'调整后':'原始'},coAuthors:i%5?[{uid:'34',nickname:'协作'}]:[]
  }));
  f.library.write(db=>{
    const set=db.prepare("UPDATE source_members SET position=?,order_generation=? WHERE source_id='total' AND work_id=?");
    set.run(9007199254740992n,9007199254740993n,f.works[2].id);
    set.run(9007199254740993n,9007199254740993n,f.works[3].id);
  });
  const read=f.sessions.read.bind(f.sessions);
  let fail=true,clean=0;
  const seen=new Set();
  f.sessions.read=(who,grant,fn,owner)=>read(who,grant,db=>{
    const register=db.function;
    let used=false;
    db.function=function(name,opts,visit){
      if(name!=='cx_visit_credit'||visit.length<5)return register.apply(this,arguments);
      used=true;
      assert.ok(opts.useBigIntArguments&&opts.directOnly);
      return register.call(this,name,opts,(...args)=>{
        seen.add(args.length);
        if(fail)throw Error('credit fixture');
        return visit(...args);
      });
    };
    try{return fn(db);}
    finally{
      db.function=register;
      if(used){
        assert.equal(db.prepare('SELECT cx_visit_credit(1,2,3,4,5,6,7) v').get().v,null);
        clean++;
      }
    }
  },owner);
  const payload={kind:'authors',source:'total'};
  const choose=await (await import('./catalogue-credit-visitor.mjs')).trialChoices();
  const owner=Symbol();
  const run=async()=>{
    try{return await choose(fn=>f.sessions.read(f.who,f.grant,fn,owner),payload,{who:f.who,grant:f.grant},null,{});}
    finally{f.library.releaseReader(owner);}
  };
  await assert.rejects(run(),/credit fixture/);
  assert.equal(clean,1);
  fail=false;
  assert.deepEqual(await run(),f.query('catalogue-choices',payload));
  assert.ok(seen.has(7)&&seen.has(5)&&clean>=3);
});

test('literal tail matches agree with the full query for author, tag, body and boundary hits',async t=>{
  const f=fixture(t,73,{},undefined,(work,i)=>({...work,
    description:'长'.repeat(1100)+(i%4===0?'佳作':'边界'),
    author:{uid:'71',nickname:'作者'+(i%3)},
    coAuthors:i%5===0?[{secUid:'sec42',nickname:'旧猫'}]:[],
    tags:i%4===0?['佳作','🦊']:i%7===1?['大'.repeat(256)+'尾词']:[]}));
  f.library.write(db=>db.exec("INSERT INTO work_tags SELECT id,'佳作' FROM works WHERE rowid%3=0"));
  for(const source of ['total','folder:77','library']){
    const member=source==='library'?'':source;
    const revision=f.library.read(db=>f.library.searchRevision(db.prepare('SELECT revision FROM catalogue_version').get().revision,member));
    const cache={matches:new Map(),projection:{stamp:f.library.read(projectionStamp),member,revision,partial:true,rows:[],total:f.works.length}};
    for(const query of ['佳作','尾词','作者2','新猫','边界作者','边界 作者','佳作 新猫','🦊','NoNe',f.works[67].id]){
      const input={source,filter:{query}};
      await prepareTextSearch(f.library.read,input,cache,null,f.library.searchRevision);
      const hit=cache.matches.get(JSON.stringify([member,query.toLocaleLowerCase()]));
      const direct=f.query('list-works',input);
      const ids=f.library.read(db=>confirmedSelection(db,{...input,revision:direct.revision,scope:direct.scope,all:true,
        ids:[],confirmedCount:direct.total},{grant:f.grant},{collect:true}));
      assert.equal(hit.count,ids.length);
      assert.deepEqual(JSON.parse(hit.ids),ids.toSorted(),source+' '+query);
      const page=f.library.read(db=>{
        useSearchCache(db,cache,f.library.searchRevision);
        return listWorks(db,input,{grant:f.grant});
      });
      assert.deepEqual(page,direct);
    }
  }
});

for(const shared of [true,false])
test('warm author sub-batches resume before a long credit, shared profiles: '+shared,async t=>{
  const f=fixture(t,3600,{},undefined,(w,i)=>({...w,
    author:{uid:String(i>=3159&&i<=3161?5000+i:80+i%64),nickname:'名字'+i%64,...i===3160?{nickname:'大'.repeat(600)}:{}},
    coAuthors:i===3011?[{uid:'501',nickname:'同名'},{uid:'502',nickname:'同名'}]:
      i===3599?[{uid:'501',nickname:'结束'}]:[{uid:'500',nickname:'常见'}]
  }));
  if(!shared)f.library.write(db=>db.exec('DELETE FROM source_creator_profiles'));
  const original=f.sessions.read.bind(f.sessions);
  let batches=0,largest=0,expanded=0,streams=0,pendingBounds;
  f.sessions.read=(who,grant,fn,owner)=>original(who,grant,db=>{
    const prepare=db.prepare;
    db.prepare=function(sql,...args){
      const stmt=prepare.call(this,sql,...args);
      if(sql.startsWith('SELECT m.order_generation,m.position,')&&sql.includes('INDEXED BY catalogue_credits')){
        const all=stmt.all.bind(stmt),iterate=stmt.iterate.bind(stmt);
        stmt.all=(...a)=>{
          const rows=all(...a);
          assert.equal(pendingBounds,undefined);
          if(rows.some(row=>row[3]===null))pendingBounds=a;
          batches++;
          largest=Math.max(largest,rows.length);
          return rows;
        };
        stmt.iterate=(...a)=>{
          assert.deepEqual(a,pendingBounds,'resume the unconsumed batch at its original lower and upper bounds');
          pendingBounds=undefined;
          streams++;
          return iterate(...a);
        };
      }
      if(sql==='SELECT key+1,value FROM json_each(?)'){
        const iterate=stmt.iterate.bind(stmt);
        stmt.iterate=(...a)=>{expanded++;return iterate(...a);};
      }
      return stmt;
    };
    try{return fn(db);}finally{db.prepare=prepare;}
  });
  for(const source of ['total','folder:77','library']){
    const previous=batches,previousStreams=streams;
    for(let page=1;;page++){
      const payload={source,kind:'authors',page};
      const actual=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
      assert.deepEqual(actual,f.query('catalogue-choices',payload));
      if(!actual.hasMore)break;
    }
    assert.ok(batches>previous);
    assert.equal(streams,previousStreams+1);
    assert.equal(pendingBounds,undefined);
  }
  assert.ok(largest>0&&largest<=256);
  assert.ok(expanded>0&&expanded<50);
});

test('author type and tag filters keep both indexes on the same work and reuse only the verified view',async t=>{
  const large='长'.repeat(100);
  const f=fixture(t,1700,{},undefined,(w,i)=>({...w,
    author:{uid:String(200+i%90),nickname:'发布'+i%90},
    coAuthors:i===798?[{uid:'900',nickname:'大'.repeat(300)}]:w.coAuthors,
    tags:i%11===0?[large,'旅行']:i%7===0?['旅 行','独立']:['旅行','A','A']
  }));
  f.library.write(db=>{
    db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?").run(f.works[12].id);
    db.prepare("UPDATE works SET body=json_remove(body,'$.tags') WHERE id=?").run(f.works[14].id);
    db.prepare('INSERT INTO work_tags VALUES(?,?)').run(f.works[6].id,'私有');
  });
  const original=f.sessions.read.bind(f.sessions);
  let short=0,cold=0;
  f.sessions.read=(who,grant,fn,owner)=>original(who,grant,db=>{
    const prepare=db.prepare;
    db.prepare=function(sql,...args){
      if(sql.includes('INDEXED BY catalogue_credits')&&sql.includes('INDEXED BY catalogue_text_fields')){
        if(sql.includes('WITH credits AS MATERIALIZED'))cold++;
        if(sql.startsWith('SELECT m.order_generation,m.position,'))short++;
      }
      return prepare.call(this,sql,...args);
    };
    try{return fn(db);}finally{db.prepare=prepare;}
  },owner);
  const compare=async(source,filter)=>{
    const collected=[];
    for(let page=1;;page++){
      const payload={source,kind:'authors',filter,page};
      const actual=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
      // The synchronous reference keeps the ordinary single-work path.
      assert.deepEqual(actual,f.query('catalogue-choices',payload));
      collected.push(...actual.items);
      if(!actual.hasMore)return collected;
    }
  };
  const combined={type:'video',tags:['旅行']};
  for(const source of ['total','folder:77','library']){
    await compare(source,{});
    const before=cold+short;
    const rows=await compare(source,combined);
    assert.ok(cold+short>before);
    const end=cold+short;
    assert.deepEqual(await compare(source,combined),rows);
    assert.equal(cold+short,end,'unchanged filter reuses the existing choices');
    await compare(source,{type:'images'});
    await compare(source,{tags:[large,'旅行'],tagMode:'all'});
    await compare(source,{...combined,query:'相册'});
    await compare(source,{tags:['独立','A'],tagMode:'any',query:'相册'});
    await compare(source,{...combined,localTags:['私有'],downloaded:'unsaved'});
  }
  assert.ok(cold&&short);
  const before=await compare('total',combined);
  assert.ok(before.some(([id,title])=>id==='uid:42'&&title==='新猫'));
  f.library.write(db=>db.exec("UPDATE source_creator_profiles SET body=json_set(body,'$.nickname','更新名') WHERE id='uid:42'"));
  assert.ok((await compare('total',combined)).some(([id,title])=>id==='uid:42'&&title==='更新名'));
  f.library.write(db=>db.prepare("UPDATE source_members SET order_generation=12 WHERE source_id='total' AND work_id=?").run(f.works[10].id));
  assert.equal((await compare('total',combined))[0][0],'uid:210');
  f.library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.type','images') WHERE id=?").run(f.works[10].id));
  assert.notEqual((await compare('total',combined))[0][0],'uid:210');
});

test('author tag scans reject an intervening filter edit or lost lease',async t=>{
  for(const mode of ['edit','release']){
    const f=fixture(t,1200);
    const payload={source:'total',kind:'authors',filter:{tags:['A'],type:'video'}};
    const pending=f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    const rejected=assert.rejects(pending,{code:mode==='edit'?'CATALOGUE_CHANGED':'SESSION_LOST'});
    await new Promise(resolve=>setImmediate(resolve));
    if(mode==='edit')f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.tags',json_array('B'))"));
    else f.sessions.release(f.who,f.grant,randomUUID());
    await rejected;
    if(mode==='edit'){
      const result=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
      assert.deepEqual(result.items,[]);
    }
  }
});

test('author filters keep JSON tag values at the 192-byte index limit and on fallback',async t=>{
  const limit='a'.repeat(188),over='b'.repeat(189);
  assert.deepEqual([limit,over].map(tag=>Buffer.byteLength(JSON.stringify([tag]))),[192,193]);
  const variants=[[limit],[over],['旅行','旅行','😀'],['A','旅行'],null,'单个',{a:'甲',b:'乙'},[null,12,false],[],undefined];
  const f=fixture(t,variants.length,{},undefined,(w,i)=>({...w,author:{uid:String(i+500),nickname:'人'+i},
    tags:variants[i],coAuthors:[]}));
  const check=async(tag,indices)=>{
    const payload={source:'library',kind:'authors',filter:{tags:[tag]}};
    const live=await f.sessions.interactiveQuery(f.who,f.grant,{kind:'catalogue-choices',payload});
    assert.deepEqual(live,f.query('catalogue-choices',payload));
    assert.deepEqual(live.items.map(([key])=>key),indices.map(i=>'uid:'+(500+i)));
  };
  await check(limit,[0]);
  await check(over,[1]);
  await check('旅行',[2,3]);
  await check('😀',[2]);
  await check('单个',[5]);
  await check('乙',[6]);
  await check('12',[]);
  f.library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.tags',json_array(?)) WHERE id=?").run(over,f.works[0].id));
  await check(over,[0,1]);
  await check(limit,[]);
});

// Compare every displayed slice against one complete forward traversal.
// The short last page, rank ties and visibility gaps are independent.
test('near-end membership pages retain full forward order across filters and live reordering',async t=>{
  const f=fixture(t,244);
  const {library,works,sessions,who,grant}=f;
  library.write(db=>{
    db.exec(`UPDATE source_members SET order_generation=(position%5)-2,position=position%11;
      UPDATE works SET title=title||'小组' WHERE rowid%7=1;
      UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE rowid%29=0;
      INSERT INTO removal_batches VALUES('removed','a','records',0,'done',0,'{}');
      INSERT INTO removed_work_records SELECT id,'removed' FROM works WHERE rowid%37=0;
      INSERT INTO work_tags SELECT id,'本地' FROM works WHERE rowid%4=1;`);
    db.prepare("UPDATE source_members SET position=9007199254740993,order_generation=9007199254740993 WHERE work_id=?").run(works[3].id);
    db.prepare("UPDATE source_members SET position=9007199254740992,order_generation=9007199254740993 WHERE work_id=?").run(works[4].id);
  });
  async function check(source,filter,predicate){
    const byId=new Map(works.map(w=>[w.id,w]));
    const ids=library.read(db=>db.prepare(`SELECT m.work_id FROM source_members m JOIN works w ON w.id=m.work_id
      WHERE m.source_id=? AND json_extract(w.body,'$.readHidden')=0
      AND NOT EXISTS(SELECT 1 FROM removed_work_records r WHERE r.work_id=w.id)
      ORDER BY m.order_generation DESC,m.position ASC,m.work_id ASC`).all(source).map(x=>x.work_id))
      .filter(id=>predicate(byId.get(id)));
    const pages=Math.max(1,Math.ceil(ids.length/20));
    for(const requested of [100000000,...Array.from({length:pages},(_,i)=>i+1)]){
      const result=await sessions.interactiveQuery(who,grant,{kind:'list-works',
        payload:{source,filter,page:requested,selectionTracking:true}});
      const page=Math.min(requested,pages),expected=ids.slice((page-1)*20,page*20);
      assert.equal(result.page,page);
      assert.equal(result.total,ids.length);
      assert.equal(result.pages,pages);
      assert.deepEqual(result.ids,expected);
      assert.deepEqual(result.items.map(w=>w.id),expected);
    }
  }
  for(const source of ['total','folder:77','author:sec42']){
    await check(source,{},()=>true);
    await check(source,{type:'images',query:'春日',tags:['B']},w=>w.type==='images');
    await check(source,{query:'小组'},w=>(BigInt(w.id)-first)%7n===0n);
    await check(source,{query:'小组',tags:['B']},w=>(BigInt(w.id)-first)%7n===0n&&w.type==='images');
    await check(source,{localTags:['本地']},w=>(BigInt(w.id)-first)%4n===0n);
  }
  await check('total',{query:'无此匹配'},()=>false);
  library.write(db=>{
    db.exec("UPDATE source_members SET order_generation=19 WHERE source_id='total' AND position=4");
    db.prepare("DELETE FROM source_members WHERE source_id='total' AND work_id=?").run(works[6].id);
  });
  await check('total',{},()=>true);
});

test('near-end membership pages bound the skipped rows and use the existing source order index',t=>{
  const {library,grant,works}=fixture(t,102);
  library.read(db=>{
    const prepare=db.prepare.bind(db),pages=[],edges=[];
    db.prepare=function(sql,...rest){
      const stmt=prepare(sql,...rest);
      if(!sql.startsWith('SELECT w.id FROM '))return stmt;
      if(sql.endsWith('LIMIT ?'))return {all(limit){
        edges.push(limit);
        return stmt.all(limit);
      }};
      if(!sql.endsWith('LIMIT ? OFFSET ?'))return stmt;
      return {all(...args){
        const plan=prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail);
        pages.push({args:args.slice(-2),plan});
        return stmt.all(...args);
      }};
    };
    try{
      for(const page of [1,3,4,5,6,99])listWorks(db,{source:'total',page},{grant});
      assert.deepEqual(pages.map(x=>x.args),[[20,0],[20,40],[20,21],[20,1],[1,0],[1,0]]);
      for(const {plan} of pages){
        assert.ok(plan.some(row=>row.includes('source_members_order')));
        assert.ok(!plan.some(row=>row.includes('TEMP B-TREE')));
      }
      listWorks(db,{source:'total',sort:'size-desc',page:5},{grant});
      assert.deepEqual(pages.slice(6).map(x=>x.args),[[20,80]]);
      const page=listWorks(db,{source:'library',page:5},{grant});
      // The nearer end has two trailing rows and one unranked work.
      assert.deepEqual(edges,[22,21]);
      assert.equal(pages.length,7);
      assert.deepEqual(page.ids,works.slice(80,100).map(w=>w.id));
    }finally{db.prepare=prepare;}
  });
});

test('a completed list search needs only its checked page transaction on a repeated word',async t=>{
  const f=fixture(t,106);
  const {library,sessions,who,grant}=f;
  const search=(query,extra={},signal)=>sessions.interactiveQuery(who,grant,{kind:'list-works',
    payload:{source:'total',filter:{query},...extra}},signal);
  const first=await search('春日');
  const read=sessions.read.bind(sessions);
  let calls=0;
  sessions.read=(...args)=>{calls++;return read(...args);};
  const last=await search(' 春日 ',{page:6,selectionTracking:true});
  assert.equal(calls,1);
  assert.equal(last.scope,first.scope);
  assert.equal(last.ids.length,5);
  const stop=new AbortController();
  const pending=search('春日',{},stop.signal);
  stop.abort();
  await assert.rejects(pending,{name:'AbortError'});
  const revision=first.revision;
  const changed=search('春日');
  library.write(db=>db.exec("UPDATE works SET title='别的标题',body=json_set(body,'$.title','别的标题','$.name','别的标题') WHERE rowid=1"));
  const next=await changed;
  assert.equal(next.total,104);
  assert.notEqual(next.revision,revision);
  await assert.rejects(search('春日',{revision}),{code:'CATALOGUE_CHANGED'});
  assert.equal((await search('春日',{source:'folder:77'})).total,104);
  const old=search('春日');
  sessions.release(who,grant,randomUUID());
  await assert.rejects(old,{code:'SESSION_LOST'});
});

test('unfiltered total counts survive unrelated folder growth while membership, cards and selection stay current',t=>{
  const {library,works,grant,who}=fixture(t,11);
  const cache={matches:new Map()};
  let scans=0;
  function page(input={}){
    return library.read(db=>{
      const prepare=db.prepare.bind(db);
      db.prepare=sql=>{
        if(sql.startsWith('SELECT count(*) AS total,'))scans++;
        return prepare(sql);
      };
      useSearchCache(db,cache,library.searchRevision,library.viewRevision);
      return listWorks(db,{source:'total',...input},{grant,who});
    });
  }
  const first=page();
  assert.equal(first.total,10);
  assert.equal(scans,1);
  const id=works[0].id;
  library.write(db=>db.prepare("INSERT INTO source_members VALUES('folder:88',?,1,0)").run(id));
  const second=page();
  assert.equal(second.total,10);
  assert.notEqual(second.revision,first.revision);
  assert.notEqual(second.scope,first.scope);
  assert.ok(second.items[0].recordSources.includes('88'));
  assert.throws(()=>page({revision:first.revision}),{code:'CATALOGUE_CHANGED'});
  assert.equal(scans,1);
  assert.equal(page({source:'folder:88'}).total,1);
  library.write(db=>db.exec("DELETE FROM source_members WHERE source_id='folder:88'"));
  assert.ok(!page().items[0].recordSources.includes('88'));
  assert.equal(scans,2);
  assert.equal(page({source:'folder:88'}).total,0);
  library.write(db=>db.exec("SAVEPOINT old;DELETE FROM source_members WHERE source_id='total';ROLLBACK TO old;RELEASE old;DELETE FROM source_members WHERE source_id='folder:77'"));
  assert.equal(page().total,10);
  assert.equal(scans,3);
  library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.type','images') WHERE id=?").run(id));
  assert.equal(page().stats.videos,4);
  library.write(db=>db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?").run(id));
  assert.equal(page().total,9);
  library.write(db=>db.prepare("INSERT INTO source_members VALUES('total',?,12,0)").run(works.at(-1).id));
  assert.equal(page().total,10);
  library.write(db=>db.prepare("UPDATE source_members SET source_id='folder:99' WHERE source_id='total' AND work_id=?").run(works.at(-1).id));
  assert.equal(page().total,9);
  library.write(db=>db.exec("UPDATE source_members SET source_id='total' WHERE source_id='folder:99'"));
  assert.equal(page().total,10);
  library.write(db=>db.exec("DELETE FROM source_members WHERE source_id='total'"));
  assert.equal(page().total,0);
});

test('total statistics invalidate on implicit rowid replacement even with a retained writer',t=>{
  const {library,works,grant,who,root}=fixture(t,8);
  const cache={matches:new Map()};
  const page=()=>library.read(db=>{
    useSearchCache(db,cache,library.searchRevision,library.viewRevision);
    return listWorks(db,{source:'total'},{grant,who});
  });
  assert.equal(page().total,7);
  const store=openDownloadStore({library,root});
  try{
    const at=i=>store.db.prepare("SELECT rowid AS pos FROM source_members WHERE source_id='total' AND work_id=?").get(works[i].id).pos;
    const victim=at(0);
    store.withWrite(db=>db.prepare("INSERT OR REPLACE INTO source_members(rowid,source_id,work_id,position,order_generation) VALUES(?,'folder:900',?,0,0)").run(victim,works[7].id));
    assert.equal(page().total,6);
    const next=at(1);
    store.withWrite(db=>db.prepare("UPDATE OR REPLACE source_members SET rowid=? WHERE source_id='folder:900'").run(next));
    assert.equal(page().total,5);
    store.withWrite(db=>db.exec("DELETE FROM source_members WHERE source_id='total'"));
    assert.equal(page().total,0);
  }finally{store.close();}
});

test('only a compact, valid member search starts the page at the matching works',async t=>{
  const {library,grant,works,sessions,who}=fixture(t,122);
  library.write(db=>db.exec("UPDATE works SET title='靠后稀疏' WHERE rowid>82"));
  const cache={matches:new Map()},input={source:'total',filter:{query:'靠后稀疏'}};
  const prepare=q=>prepareTextSearch(library.read,q,cache,null,library.searchRevision);
  const inspect=(q,narrow)=>library.read(db=>{
    useSearchCache(db,cache,library.searchRevision,library.viewRevision);
    const original=db.prepare,plans=[];
    db.prepare=function(sql,...params){
      const stmt=original.call(this,sql,...params);
      if(sql.startsWith('SELECT w.id FROM ')&&sql.endsWith('LIMIT ? OFFSET ?')){
        const all=stmt.all;
        stmt.all=function(...args){
          plans.push(original.call(db,'EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail));
          return all.apply(this,args);
        };
      }
      return stmt;
    };
    try{
      const p=listWorks(db,q,{grant,who});
      assert.equal(plans.length,1);
      if(narrow){
        assert.match(plans[0][0],/^SEARCH w .*\(id=\?/);
        assert.ok(plans[0].some(s=>s.startsWith('SEARCH m ')&&s.includes('work_id=?')));
        assert.ok(!plans[0].some(s=>s.includes('source_members_order')));
      }else assert.ok(plans[0].some(s=>s.includes('source_members_order')));
      return p;
    }finally{db.prepare=original;}
  });
  const direct=inspect(input,false);
  await prepare(input);
  assert.deepEqual(inspect(input,true),direct);
  const last=inspect({...input,page:2,selectionTracking:true},true);
  assert.deepEqual(last.ids,works.slice(102,-1).map(w=>w.id));
  const broad={source:'total',filter:{query:'春日'}};
  await prepare(broad);
  inspect(broad,false);
  library.write(db=>db.prepare("DELETE FROM source_members WHERE source_id='total' AND work_id=?").run(works[82].id));
  const current=inspect(input,false);
  assert.equal(current.total,direct.total-1);
  await prepare(input);
  assert.deepEqual(inspect(input,true),current);
  const ask=payload=>sessions.interactiveQuery(who,grant,{kind:'list-works',payload});
  await assert.rejects(ask({...input,revision:last.revision}),{code:'CATALOGUE_CHANGED'});
  assert.deepEqual(await ask(input),current);
  const revoked=ask(input);
  sessions.release(who,grant,randomUUID());
  await assert.rejects(revoked,{code:'SESSION_LOST'});
});

test('single-source statistics follow work IDs but pages retain membership order and visibility',t=>{
  const {library,works,grant,who,query}=fixture(t,62);
  library.write(db=>db.exec(`
    UPDATE source_members SET position=(position*17)%61 WHERE source_id='total';
    UPDATE works SET body=json_set(body,'$.type','other') WHERE rowid=2;
    UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE rowid IN (4,7);
    INSERT INTO removal_batches VALUES('removed','a','records',0,'done',0,'{}');
  `));
  function check(source,indices){
    const ordered=indices.map(i=>works[i]);
    const stats={total:indices.length,videos:indices.filter(i=>i%2===0).length,
      images:indices.filter(i=>i%2===1&&i!==1).length};
    const p=query('list-works',{source});
    assert.deepEqual({...p.stats},stats);
    assert.deepEqual(p.ids,ordered.slice(0,20).map(w=>w.id));
    const filtered=query('list-works',{source,filter:{type:'video'}});
    assert.deepEqual({...filtered.stats},stats);
    assert.equal(filtered.total,stats.videos);
    assert.deepEqual(filtered.ids,ordered.filter(w=>w.type==='video').slice(0,20).map(w=>w.id));
  }
  const byPosition=(a,b)=>a*17%61-b*17%61;
  const all=Array.from({length:61},(_,i)=>i).filter(i=>![3,6].includes(i));
  check('total',all.toSorted(byPosition));
  library.write(db=>db.exec("INSERT INTO removed_work_records SELECT id,'removed' FROM works WHERE rowid IN (1,4,8)"));
  const visible=all.filter(i=>![0,7].includes(i));
  check('total',visible.toSorted(byPosition));
  check('folder:77',visible.toReversed());
  check('author:sec42',visible.filter(i=>i%3===0));
  check('empty',[]);
  check('folder:999',[]);
  library.write(db=>db.exec("DELETE FROM removed_work_records"));
  check('total',all.toSorted(byPosition));
  library.read(db=>{
    const original=db.prepare,plans=[];
    db.prepare=function(sql,...args){
      if(sql.startsWith('SELECT count(*) AS total,')){
        plans.push(original.call(this,'EXPLAIN QUERY PLAN '+sql).all('total').map(x=>x.detail));
      }
      return original.call(this,sql,...args);
    };
    try{listWorks(db,{source:'total'},{grant,who});}
    finally{db.prepare=original;}
    assert.equal(plans.length,1);
    assert.ok(plans[0].some(s=>s.includes('source_id=? AND work_id>?')));
    assert.ok(plans[0].some(s=>s.includes('COVERING INDEX catalogue_text_fields')));
    assert.ok(!plans[0].some(s=>s.includes('source_members_order')||s.includes('TEMP B-TREE')));
  });
});

test('large cached hits stay a set within each source and signed selection',async t=>{
  const {library,works,grant,who,sessions}=fixture(t,223);
  library.write(db=>db.exec(`
    UPDATE source_members SET position=position%9,order_generation=position%5;
    DELETE FROM source_members WHERE source_id='total' AND work_id=(SELECT id FROM works WHERE rowid=1);
    INSERT INTO removal_batches VALUES('removed','a','records',0,'done',0,'{}');
    INSERT INTO removed_work_records SELECT id,'removed' FROM works WHERE rowid%17=0;
    UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE rowid%23=0;
    INSERT INTO work_tags SELECT id,'本地' FROM works WHERE rowid%3=1;
  `));
  for(const source of ['total','folder:77','author:sec42']){
    const input={source,filter:{query:'春日'},selectionTracking:true};
    const cache={matches:new Map()};
    await prepareTextSearch(library.read,input,cache,null,library.searchRevision);
    const hit=cache.matches.get(JSON.stringify([source,'春日']));
    assert.ok(hit.ids.length>1024);
    // Even a duplicated or foreign ID cannot extend a selection.
    hit.ids=JSON.stringify([...JSON.parse(hit.ids),works[0].id,works[0].id,works.at(-1).id]);
    for(const extra of [{},{type:'images',tags:['B']},{localTags:['本地']},{type:'video',downloaded:'unsaved'}]){
      const options={...input,filter:{...input.filter,...extra}};
      library.read(db=>{
        const owner={grant,who};
        useSearchCache(db,{matches:new Map()},library.searchRevision,library.viewRevision);
        const direct=listWorks(db,options,owner);
        const selection={...options,scope:direct.scope,revision:direct.revision,all:true,ids:[]};
        const ordered=()=>confirmedSelection(db,{...selection,confirmedCount:direct.total},owner,{collect:true});
        const expected=ordered();
        useSearchCache(db,cache,library.searchRevision,library.viewRevision);
        assert.deepEqual(listWorks(db,options,owner),direct);
        assert.deepEqual(ordered(),expected);
        assert.deepEqual(listWorks(db,{...options,page:1e8},owner).ids,expected.slice((direct.pages-1)*20));
        if(expected.length)assert.equal(confirmedSelection(db,{...selection,ids:[expected[0]]},owner).count,direct.total-1);
        assert.throws(()=>confirmedSelection(db,{...selection,all:false,ids:[works.at(-1).id]},owner),{code:'CATALOGUE_CHANGED'});
      });
    }
  }
  const search=payload=>sessions.interactiveQuery(who,grant,{kind:'list-works',payload});
  const input={source:'total',filter:{query:'春日'}};
  const before=await search(input);
  library.write(db=>db.prepare("DELETE FROM source_members WHERE source_id='total' AND work_id=?").run(before.ids[0]));
  await assert.rejects(search({...input,revision:before.revision}),{code:'CATALOGUE_CHANGED'});
  assert.equal((await search(input)).total,before.total-1);
  const waiting=search(input);
  sessions.release(who,grant,randomUUID());
  await assert.rejects(waiting,{code:'SESSION_LOST'});
});

test('verified hits and empty results in regular use survive eviction without promoting stale hints',async t=>{
  const {library,grant,who}=fixture(t,55);
  const cache={matches:new Map()};
  const input=(query,source='total')=>({source,filter:{query}});
  const key=q=>JSON.stringify(['total',q]);
  const run=async(q,source)=>{
    const payload=input(q,source);
    await prepareTextSearch(library.read,payload,cache,null,library.searchRevision);
    return library.read(db=>{
      useSearchCache(db,cache,library.searchRevision,library.viewRevision);
      return listWorks(db,payload,{who,grant});
    });
  };
  const first=await run('春日');
  const hit=cache.matches.get(key('春日'));
  const empty=await run('无此作品');
  const none=cache.matches.get(key('无此作品'));
  for(let i=0;i<6;i++)await run('查询'+i);
  const hint={};
  await prepareTextSearch(library.read,input('查询0'),cache,null,library.searchRevision,undefined,
    undefined,undefined,hint);
  assert.ok(hint.retained());
  assert.deepEqual(await run('春日'),first);
  assert.deepEqual(await run('无此作品'),empty);
  await run('春日','folder:77');
  assert.equal(cache.matches.size,8);
  assert.equal(hint.retained(),false);
  for(let i=6;i<16;i++){
    await run('查询'+i);
    await run('春日');
    await run('无此作品');
    assert.equal(cache.matches.size,8);
    assert.equal(cache.matches.get(key('春日')),hit);
    assert.equal(cache.matches.get(key('无此作品')),none);
  }
  library.write(db=>db.exec("UPDATE works SET title='无此作品' WHERE rowid=1"));
  assert.equal((await run('无此作品')).total,1);
  assert.notEqual(cache.matches.get(key('无此作品')),none);
  const keys=[...cache.matches.keys()];
  library.read(db=>{
    useSearchCache(db,cache,library.searchRevision,library.viewRevision);
    listWorks(db,input('春日'),{who,grant});
  });
  assert.deepEqual([...cache.matches.keys()],keys,'an unverified old match cannot change eviction order');
});

test('unfiltered interactive author pages survive a bulk edit, but combined scopes and the grant stay live',async t=>{
  const f=fixture(t,265,{},undefined,(w,i)=>({...w,author:{uid:String(1000+i),nickname:'写者'+i},coAuthors:[]}));
  const {sessions,library,who,grant}=f;
  const read=sessions.read.bind(sessions);
  let calls;
  sessions.read=(...args)=>{calls++;return read(...args);};
  async function authors(source,more={},cached=false){
    calls=0;
    const payload={kind:'authors',source,...more};
    const rows=await sessions.interactiveQuery(who,grant,{kind:'catalogue-choices',payload});
    if(cached)assert.equal(calls,1);
    const reference=library.read(db=>catalogueChoices(db,payload,{who,grant}));
    assert.deepEqual(rows,reference);
    return rows;
  }
  for(const source of ['total','folder:77','author:sec42']){
    await authors(source);
    library.write(db=>db.exec(`UPDATE works SET title=title||'a',
      body=json_set(body,'$.description','已更新','$.tags',json_array('新标签'))`));
    await authors(source,{page:2},true);
    await authors(source,{query:'写者2'},true);
    await authors(source,{filter:{query:'已更新',type:'images',tags:['新标签']}});
    library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.description','第二次')"));
    assert.deepEqual((await authors(source,{filter:{query:'已更新',type:'images',tags:['新标签']}})).items,[]);
  }
  await authors('total');
  library.write(db=>db.exec(`UPDATE works SET title='another';
    UPDATE works SET body=json_set(body,'$.author.nickname','更新昵称') WHERE rowid=1`));
  assert.equal((await authors('total',{query:'更新昵称'})).items.length,1);
  library.write(db=>db.exec(`UPDATE source_members SET order_generation=3 WHERE source_id='total'
    AND work_id=(SELECT id FROM works WHERE rowid=3)`));
  assert.equal((await authors('total')).items[0][1],'写者2');
  const pending=sessions.interactiveQuery(who,grant,{kind:'catalogue-choices',payload:{kind:'authors',source:'total'}});
  sessions.release(who,grant,randomUUID());
  await assert.rejects(pending,{code:'SESSION_LOST'});
});

for(const kind of ['authors','tags','myTags']){
  test('an empty text search does not evict verified '+kind+' choices',async t=>{
    const {sessions,library,who,grant,works}=fixture(t,80);
    library.write(db=>db.prepare("INSERT INTO work_tags VALUES(?,'存档')").run(works[0].id));
    const read=sessions.read.bind(sessions);
    let calls=0;
    sessions.read=(...args)=>{calls++;return read(...args);};
    const request=filter=>({kind:'catalogue-choices',payload:{kind,source:'total',filter}});
    const look=async filter=>{
      calls=0;
      const req=request(filter);
      const result=await sessions.interactiveQuery(who,grant,req);
      const reference=library.read(db=>catalogueChoices(db,req.payload,{who,grant}));
      assert.deepEqual(result,reference);
      return result;
    };
    const initial=await look({});
    assert.ok(initial.items.length);
    const empty={query:'空结果边界'};
    for(let n=0;n<2;n++){
      assert.equal((await look(empty)).items.length,0);
      assert.deepEqual(await look({}),initial);
      assert.equal(calls,1,'returning to the original scope must reuse its choices');
    }
    library.write(db=>db.prepare('UPDATE works SET title=? WHERE id=?').run(empty.query,works[0].id));
    assert.ok((await look(empty)).items.length);
    library.write(db=>db.prepare("DELETE FROM source_members WHERE source_id='total' AND work_id=?").run(works[0].id));
    assert.equal((await look(empty)).items.length,0);
    await look({});
    const cancelled=new AbortController();
    cancelled.abort();
    await assert.rejects(sessions.interactiveQuery(who,grant,request(empty),cancelled.signal),{name:'AbortError'});
    sessions.release(who,grant,randomUUID());
    await assert.rejects(sessions.interactiveQuery(who,grant,request(empty)),{code:'SESSION_LOST'});
  });
}

for(const grouped of [false,true])test(grouped
  ? 'a slice of grouped IDs cannot outlive the current grant'
  : 'a large title match cannot cross a release or reuse the old prefix on reconnect',async t=>{
  const description='x'.repeat(18000);
  const {sessions,library,who,grant,works}=fixture(t,grouped?1538:1026,{},undefined,(w,i)=>({
    ...w,name:'abc '+i,title:'标题',description
  }));
  const read=sessions.read.bind(sessions);
  let revoked=false,packed=false;
  if(grouped){
    const {DatabaseSync}=await import('node:sqlite');
    const prepare=DatabaseSync.prototype.prepare;
    t.mock.method(DatabaseSync.prototype,'prepare',function(sql,...args){
      const stmt=prepare.call(this,sql,...args);
      if(sql.includes('json_group_array(c.work_id ORDER BY c.work_id)')){
        const get=stmt.get.bind(stmt);
        stmt.get=(...params)=>{
          const page=get(...params);
          if(page?.n)packed=true;
          return page;
        };
      }
      return stmt;
    });
  }
  sessions.read=(...args)=>{
    const value=read(...args);
    if(!revoked&&(grouped?packed:Array.isArray(value)&&value.some(r=>r?.text===-3))){
      revoked=true;
      sessions.release(who,grant,randomUUID());
    }
    return value;
  };
  const request={kind:'list-works',payload:{source:'total',filter:{query:'abc'}}};
  await assert.rejects(sessions.interactiveQuery(who,grant,request),{code:'SESSION_LOST'});
  assert.ok(revoked);
  sessions.read=read;
  library.write(db=>db.exec("UPDATE works SET title='更新' WHERE rowid=1"));
  const next=sessions.acquire(who,{deviceId:who.deviceId,instanceId:randomUUID(),operationId:randomUUID()});
  const result=await sessions.interactiveQuery(who,next,request);
  assert.equal(result.total,works.length-2);
  assert.deepEqual(result.ids,works.slice(1,21).map(w=>w.id));
});

test('library edges combine ranked and unranked works without changing selections or tied positions',t=>{
  const {works,library,grant,query}=fixture(t,57);
  library.write(db=>{
    db.exec("DELETE FROM source_members WHERE source_id='total'");
    const put=db.prepare("INSERT INTO source_members VALUES('total',?,?,?)");
    for(let i=0;i<35;i++)put.run(works[i].id,9007199254740992n+BigInt(i%3),9007199254740992n+BigInt(i%2));
    db.exec("INSERT INTO removal_batches VALUES('removed','test','records',0,'done',0,'{}')");
    db.prepare("INSERT INTO removed_work_records VALUES(?,'removed')").run(works[40].id);
    const hide=db.prepare("UPDATE works SET body=json_set(body,'$.readHidden',1) WHERE id=?");
    for(const i of [1,10,39,41])hide.run(works[i].id);
    const file=db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)');
    for(const i of [10,40,41])file.run('asset-'+i,works[i].id,i+'.jpg',103,'a'.repeat(64));
  });
  const ranked=Array.from({length:35},(_,i)=>i).filter(i=>i!==1);
  ranked.sort((a,b)=>b%2-a%2||a%3-b%3||a-b);
  const ids=[...ranked.map(i=>works[i].id),...works.slice(35).filter(w=>w!==works[39]).map(w=>w.id)];
  const ask={source:'library',selectionTracking:true};
  const pages=[1,2,3,999].map(page=>query('list-works',{...ask,page}));
  assert.deepEqual(pages.slice(0,3).flatMap(p=>p.ids),ids);
  assert.deepEqual(pages.at(-1),pages[2]);
  for(const p of pages){
    assert.equal(p.total,ids.length);
    assert.deepEqual(p.items.map(w=>w.id),p.ids);
    assert.equal(p.scope,pages[0].scope);
    assert.equal(p.selectionOwner,pages[0].selectionOwner);
    assert.equal(p.revision,pages[0].revision);
  }
  for(const i of [0,19,20,33,34,39,40,ids.length-1])
    assert.equal(query('catalogue-position',{source:'library',id:ids[i]}).position,i);
  const selection={source:'library',scope:pages[1].scope,revision:pages[1].revision,ids:[ids[34],ids[33]]};
  for(const all of [false,true]){
    const wanted=ids.filter(id=>all!==selection.ids.includes(id));
    const input={...selection,all,confirmedCount:wanted.length};
    assert.equal(query('resolve-selection',input).count,wanted.length);
    assert.deepEqual(library.read(db=>confirmedSelection(db,input,{grant},{collect:true})),wanted);
  }
  library.write(db=>db.exec("DELETE FROM source_members WHERE source_id='total'"));
  assert.throws(()=>query('resolve-selection',{...selection,all:false}),{code:'CATALOGUE_CHANGED'});
  assert.deepEqual(query('list-works',ask).ids,works.filter(w=>w!==works[1]&&w!==works[39]).slice(0,20).map(w=>w.id));
});

test('an external reorder between library groups preserves one snapshot and invalidates its old scope',t=>{
  const {library,works,grant,query}=fixture(t,43);
  library.write(db=>db.exec("DELETE FROM source_members WHERE source_id='total' AND position>=6"));
  const request={source:'library',page:1,selectionTracking:true};
  let writes=0;
  const page=library.read(db=>{
    const prepare=db.prepare;
    db.prepare=function(sql,...args){
      const stmt=prepare.call(this,sql,...args);
      if(sql.includes('source_members_order')&&sql.includes("m.source_id='total'")&&sql.endsWith('LIMIT ?')){
        const all=stmt.all;
        stmt.all=function(...params){
          const result=all.apply(this,params);
          assert.equal(writes++,0);
          library.write(other=>other.prepare("INSERT INTO source_members VALUES('total',?,0,8)").run(works[42].id));
          return result;
        };
      }
      return stmt;
    };
    try{return listWorks(db,request,{grant});}finally{db.prepare=prepare;}
  });
  assert.equal(writes,1);
  assert.deepEqual(page.ids,works.slice(0,20).map(w=>w.id));
  assert.throws(()=>query('list-works',{...request,revision:page.revision}),{code:'CATALOGUE_CHANGED'});
  assert.deepEqual(query('list-works',request).ids,[works[42].id,...works.slice(0,19).map(w=>w.id)]);
});

for(const n of [535,536,537])test('library page at the bounded ranking cutoff, total '+n,t=>{
  const {library,works,grant,query}=fixture(t,n);
  const expected=works.map(w=>w.id);
  const take=(page,more={})=>library.read(db=>{
    let split=0;
    const prepare=db.prepare;
    db.prepare=function(sql,...args){
      if(sql.startsWith('SELECT w.id ')&&sql.endsWith('LIMIT ?'))split++;
      return prepare.call(this,sql,...args);
    };
    try{return {list:listWorks(db,{source:'library',page,...more},{grant}),calls:()=>split};}
    finally{db.prepare=prepare;}
  });
  for(const p of [1,12,13,14,15,16,26,27,999]){
    const {list,calls}=take(p);
    const first=(Math.min(p,27)-1)*20;
    assert.deepEqual(list.ids,expected.slice(first,first+20));
    assert.equal(calls()>0,Math.min(first+20,n-first)<=256);
  }
  assert.equal(take(1,{sort:'size-desc'}).calls(),0);
  assert.equal(take(1,{filter:{type:'video'}}).calls(),0);
  assert.deepEqual(query('list-works',{source:'library',page:1,filter:{query:'不匹配'}}).ids,[]);
});

test('library pages without a read transaction use one ordered lookup',async t=>{
  const {root,grant,works}=fixture(t,45);
  const {DatabaseSync}=await import('node:sqlite');
  const reader=new DatabaseSync(path.join(root,'cangxia-server','library.sqlite'),{readOnly:true});
  try{
    let pages=0;
    const prepare=reader.prepare;
    reader.prepare=function(sql,...args){
      if(sql.startsWith('SELECT w.id ')&&sql.includes(' LIMIT ?')){
        assert.ok(sql.endsWith('LIMIT ? OFFSET ?'));
        pages++;
      }
      return prepare.call(this,sql,...args);
    };
    assert.equal(reader.isTransaction,false);
    for(const page of [1,3]){
      const actual=listWorks(reader,{source:'library',page},{grant});
      const from=(page-1)*20;
      assert.deepEqual(actual.ids,works.slice(from,from+20).map(w=>w.id));
    }
    assert.equal(pages,2);
  }finally{reader.close();}
});
