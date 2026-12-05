import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {openDownloadStore} from '../../server/download-store.mjs';
import { openLibrary } from '../../server/library.mjs';
import { discoveryReads } from '../../server/read-sources.mjs';
import { createSessionService } from '../../server/session.mjs';
import { selectWorks } from '../../electron/filter.mjs';
import { creatorIndex } from '../../shared/creators.mjs';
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
