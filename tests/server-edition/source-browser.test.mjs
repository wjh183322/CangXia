import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openLibrary } from '../../server/library.mjs';
import {createDownloads} from '../../server/downloads.mjs';
import { createSessionService } from '../../server/session.mjs';
import { parseWork, parsePlatformJSON } from '../../electron/model.mjs';

import { createSourceBrowser } from '../../server/source-browser.mjs';
const fixtures = parsePlatformJSON(
  fs.readFileSync(new URL('../../feasibility/nas-b/fixtures/source-pages.json', import.meta.url), 'utf8')
);
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-source-'));
  const library = openLibrary({ root, mode: 'init' }),
    sessions = createSessionService({ library });
  const who = { deviceId: 'fixture', accountId: 'operator' };
  const grant = sessions.acquire(who, {
    deviceId: who.deviceId,
    instanceId: randomUUID(),
    operationId: randomUUID()
  });
  const session = sessions.sourceSession(who, grant);
  const provider = {
    uid: '7345612390836712341',
    phase: 'loading',
    reads: [],
    restored: false,
    async self() {
      return this.uid ? { uid: this.uid, nickname: '样本' } : null;
    },
    async sessionKey() {
      return 'synthetic-session';
    },
    async storage() {
      return { cookies: [], origins: [] };
    },
    async loginView() {
      return {
        phase: this.phase,
        ...(this.phase === 'ready'
          ? {
              image:
                'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAB0AAAAdAQAAAAB+6FqiAAAAgElEQVR4nGP8z8Dwk4mBgYEBQbB81F+4g4l9/XwGpr/1nxiYGHgbGJgY/jMwsDC3MTAw/dRPZGBina/NwPA76toPpj/3fzQwgk35db6EgfHrjn28YAmGD5LnKhi+3///g+GLX/EPJob/PxoYvkRd+8H4/dHXVQwf5P//gGhDtRwAVUkz5RgsuKAAAAAASUVORK5CYII=',
              imageToken: 'fixture-render-token'
            }
          : {})
      };
    },
    async read(request) {
      this.reads.push(request);
      return { status: 200, text: JSON.stringify(this.page || fixtures['unsafe-integer']) };
    },
    async beginLogin() {},
    endLogin() {},
    async qrShown(token) {
      this.shown = token;
      return {};
    },
    async close() {},
    async refresh() {
      this.phase = 'loading';
    }
  };
  const make = () =>
    createSourceBrowser({
      library,
      root,
      openProvider: async (saved) => {
        provider.restored = !!saved;
        provider.lastSaved = saved;
        return provider;
      }
    });
  const source = make();
  const cleanups=[];
  t.after(async () => {
    for(const fn of cleanups)await fn();
    await source.close();
    sessions.close();
    library.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { source, provider, session, library, make, sessions, who, grant, root, cleanups };
}
test('restored NAS state is verified against self, and another UID makes no change', async (t) => {
  const { source, provider, session, make, library } = setup(t);
  const first = await source.verifyAccount(session);
  assert.equal(first.uid, '7345612390836712341');
  await source.close();
  const next = make();
  t.after(() => next.close());
  const recovered = await next.recover(session);
  assert.equal(recovered.uid, first.uid);
  assert.equal(provider.restored, true);
  const dump = () => library.read((db) => db.prepare('SELECT * FROM source_account').all());
  const before = dump();
  provider.uid = '876';
  await assert.rejects(next.verifyAccount(session), { code: 'ACCOUNT_MISMATCH' });
  assert.deepEqual(dump(), before);
  assert.equal(next.account(), null);
});
test('a transient identity lookup blocks that read and lets the next explicit read recheck the same session', async t => {
  const { source, provider, session } = setup(t);
  const account = await source.verifyAccount(session);
  const input = { authEpoch: account.authEpoch, signal: session.signal };
  provider.page = { has_more: 0, collects_list: [] };
  const self = provider.self.bind(provider);
  provider.self = async () => { throw Object.assign(Error('抖音页面暂时无响应'), {code:'SOURCE_READ_FAILED'}); };
  await assert.rejects(source.discoverFolders(input), { code: 'SOURCE_READ_FAILED' });
  assert.equal(provider.reads.length, 0);
  assert.deepEqual(source.account(), account);
  provider.self = self;
  assert.deepEqual(await source.discoverFolders(input), []);
  assert.equal(provider.reads.length, 1);
  provider.uid = '42';
  await assert.rejects(source.discoverFolders(input), { code: 'ACCOUNT_MISMATCH' });
  assert.equal(provider.reads.length, 1);
  assert.equal(source.account(), null);
});

test('late recovery rechecks an already verified lease without interrupting it or rotating its profile', async t => {
  const { source, provider, session } = setup(t);
  const account = await source.verifyAccount(session);
  const profile = () => session.read(db => db.prepare('SELECT profile_id FROM source_account').get().profile_id);
  const before = profile();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const self = provider.self.bind(provider);
  provider.self = async () => { started.resolve(); await release.promise; return self(); };
  const recovery = source.recover(session);
  await started.promise;
  const during = source.account();
  release.resolve();
  assert.deepEqual(await recovery, account);
  assert.deepEqual(during, account);
  assert.equal(profile(), before);
  provider.uid = '42';
  await assert.rejects(source.recover(session), { code: 'ACCOUNT_MISMATCH' });
  assert.equal(source.account(), null);
});

test('late startup recovery cannot consume an interactive login view', async t => {
  const { source, provider, session } = setup(t);
  const login = await source.openLogin(session);
  assert.equal(login.phase, 'loading');
  assert.equal(await source.recover(session), null);
  assert.equal(source.account(), null);
  provider.phase = 'ready';
  assert.equal((await source.loginView(session, login.viewId)).phase, 'ready');
});

test('workspace account and read admission share the current profile binding', async t => {
  const { source, sessions, library, who, grant } = setup(t);
  sessions.release(who, grant, randomUUID());
  sessions.close();
  const service = createSessionService({ library, source });
  t.after(() => service.close());
  const next = service.acquire(who, { deviceId: who.deviceId, instanceId: randomUUID(), operationId: randomUUID() });
  const session = service.sourceSession(who, next);
  await source.verifyAccount(session);
  const state = () => service.query(who, next, { kind: 'state', payload: {} });
  assert.equal(state().collector.connected, true);
  const command = (kind, payload) => service.command(who, next, {kind, payload, operationId: randomUUID(), entityVersion: 0});
  const {jobId} = command('start-read', {source:{kind:'total', id:'__all__'}, mode:'full'});
  command('control-read', {jobId, action:'stop'});
  const job = () => service.query(who, next, {kind:'read-job', payload:{jobId}});
  assert.deepEqual(job().sourceAccount, state().account);
  session.write(db => db.exec('UPDATE source_account SET profile_id=NULL WHERE singleton=1'));
  await assert.rejects(service.sourceOperation(who, next, 'folders', {}), { code: 'LOGIN_REQUIRED' });
  assert.equal(state().account, null);
  assert.equal(job().sourceAccount, null);
  assert.ok(!state().collector.connected);
});

for (const during of ['before-page','after-page']) {
  test('stopping a read keeps the verified account during the ' + during + ' identity check', async t => {
    const {source,provider,session} = setup(t);
    const account = await source.verifyAccount(session);
    const stop = new AbortController();
    const entered = Promise.withResolvers();
    const self = provider.self.bind(provider);
    let checks = 0;
    provider.self = async signal => {
      checks++;
      if (checks !== (during === 'before-page' ? 1 : 2)) return self();
      entered.resolve();
      return new Promise((_,reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
    };
    const options = {source:{kind:'total',id:'__all__'},cursor:'0',authEpoch:account.authEpoch};
    const reading = source.readSourcePage({...options,signal:stop.signal});
    await entered.promise;
    stop.abort();
    await assert.rejects(reading,{name:'AbortError'});
    assert.deepEqual(source.account(),account);
    provider.self = self;
    await source.readSourcePage({...options,signal:session.signal});
    provider.uid = '123';
    await assert.rejects(source.readSourcePage({...options,signal:session.signal}),{code:'ACCOUNT_MISMATCH'});
    assert.equal(source.account(),null);
  });
}

test('three scoped page requests preserve decimal identities, cursors and source attribution', async (t) => {
  const { source, provider, session, sessions, who, grant } = setup(t);
  const { authEpoch } = await source.verifyAccount(session);
  const cursor = '7345612390836712344';
  for (const [kind, id, route] of [
    ['total', '__all__', 'aweme/listcollection/'],
    ['collection', '123', 'collects/video/list/'],
    ['author', 'fixture_author', 'aweme/post/']
  ]) {
    const page = await source.readSourcePage({
      source: { kind, id },
      cursor,
      authEpoch,
      signal: session.signal
    });
    const req = provider.reads.at(-1),
      url = new URL(req.url);
    assert.equal(url.origin, 'https://www.douyin.com');
    assert.equal(url.pathname, '/aweme/v1/web/' + route);
    assert.equal(req.method, kind === 'total' ? 'POST' : 'GET');
    const fixed = {
      device_platform: 'webapp',
      aid: '6383',
      channel: 'channel_pc_web',
      update_version_code: '170400',
      pc_client_type: '1',
      version_code: '190500',
      version_name: '19.5.0'
    };
    const params =
      kind === 'collection'
        ? { collects_id: '123', cursor, count: '30' }
        : kind === 'author'
          ? {
              sec_user_id: 'fixture_author',
              max_cursor: cursor,
              count: '30',
              locate_query: 'false',
              publish_video_strategy_type: '2'
            }
          : {};
    assert.deepEqual(Object.fromEntries(url.searchParams), { ...fixed, ...params });
    assert.equal(req.body, kind === 'total' ? 'cursor=' + cursor + '&count=30' : null);
    assert.deepEqual(page.source, { kind, id });
    assert.equal(page.works[0].id, '7345612390836712343');
    assert.equal(page.works[0].music.id, '7345612390836712347');
    assert.equal(page.nextCursor, '7345612390836712345');
  }
  const input = { source: { kind: 'total', id: '__all__' }, cursor, authEpoch, signal: session.signal };
  await assert.rejects(
    source.readSourcePage({ ...input, source: { kind: 'url', id: 'https://fixture.invalid' } })
  );
  provider.uid = '998';
  await assert.rejects(source.readSourcePage(input), { code: 'ACCOUNT_MISMATCH' });
  assert.equal(provider.reads.length, 3);
  sessions.release(who, grant, randomUUID());
  await assert.rejects(source.verifyAccount(session));
});
test('media and detail fields match the baseline including unknown and verified co-authors', async (t) => {
  const { source, provider, session } = setup(t);
  const { authEpoch } = await source.verifyAccount(session);
  provider.page = fixtures.media;
  const page = await source.readSourcePage({
    source: { kind: 'total', id: '__all__' },
    cursor: '0',
    authEpoch,
    signal: session.signal
  });
  const raw = fixtures.media.data.aweme_list[0],
    baseline = parseWork(raw);
  const work = page.works[0];
  assert.deepEqual(work.coAuthors, baseline.coAuthors);
  assert.equal(work.coAuthors[0].roleTitle, 'Camera');
  assert.deepEqual(work.music, baseline.music);
  assert.deepEqual(work.coverVariants, baseline.coverVariants);
  assert.deepEqual(
    page.aux.audioSourceHints[0].sources.map((s) => s.kind),
    ['music', 'work']
  );
  const rawDetail = { ...raw };
  delete rawDetail.cooperation_info;
  provider.page = { aweme_detail: rawDetail };
  const detail = await source.readDetail({ workId: work.id, authEpoch, signal: session.signal });
  assert.equal(detail.coAuthorsState, 'unknown');
  assert.ok(detail.creatorsCheckedAt);
  provider.page = { aweme_list: [rawDetail], has_more: false };
  assert.equal(
    (await source.readSourcePage({ source: page.source, cursor: '0', authEpoch, signal: session.signal }))
      .works[0].coAuthorsState,
    undefined
  );
});
test('lost holder cannot deliver a QR or bind the result of an in-flight verification', async (t) => {
  const { source, provider, session, sessions, who, grant, library } = setup(t);
  const pending = Promise.withResolvers(),
    entered = Promise.withResolvers();
  provider.self = () => {
    entered.resolve();
    return pending.promise;
  };
  const verifying = source.verifyAccount(session);
  await entered.promise;
  sessions.release(who, grant, randomUUID());
  pending.resolve({ uid: '12', nickname: 'late' });
  await assert.rejects(verifying);
  assert.equal(
    library.read((db) => db.prepare('SELECT count(*) n FROM source_account').get().n),
    0
  );
  await assert.rejects(source.openLogin(session));
});

test('first login navigates only after the holder opens it and handles an immediate self reload', async (t) => {
  const {createRequire} = await import('node:module');
  const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
  const {openOfficialProvider} = await import('../../server/source-provider.mjs');
  const engine = await chromium.launch({headless:true, chromiumSandbox:process.platform === 'linux'});
  t.after(() => engine.close());
  const context = await engine.newContext();
  let documents = 0;
  await context.route('**/*', route => {
    assert.equal(route.request().url(), 'https://www.douyin.com/user/self');
    return route.fulfill({contentType:'text/html', body:++documents === 1
      ? '<script>location.reload()</script>' : '<body>fixture</body>'});
  });
  const provider = await openOfficialProvider(null, new AbortController().signal, {
    forLogin:true, createContext:async () => context
  });
  t.after(() => provider.close());
  assert.equal(documents, 0);
  await provider.beginLogin(() => {});
  await context.pages()[0].waitForSelector('body:text("fixture")');
  assert.equal(documents, 2);
  assert.equal((await provider.loginView()).phase, 'loading');
});

test('saved-account startup handles one early self-page reload before checking the actual UID', async t => {
  const {createRequire} = await import('node:module');
  const {chromium} = createRequire(new URL('../../server/package.json',import.meta.url))('playwright-core');
  const {openOfficialProvider} = await import('../../server/source-provider.mjs');
  const engine = await chromium.launch({headless:true, chromiumSandbox:process.platform === 'linux'});
  t.after(() => engine.close());
  const saved = {cookies:[{name:'sessionid',value:'fixture',domain:'www.douyin.com',path:'/',
    expires:-1,httpOnly:true,secure:true,sameSite:'Lax'}],origins:[]};
  const context = await engine.newContext({storageState:saved});
  const home = 'https://www.douyin.com/user/self';
  let documents = 0, identities = 0;
  await context.route('**/*', route => {
    const req = route.request();
    if (req.url() === home) {
      documents++;
      return route.fulfill({contentType:'text/html',body:documents === 1
        ? '<script>location.reload()</script>' : '<body>ready</body>'});
    }
    assert.equal(new URL(req.url()).pathname,'/aweme/v1/web/user/profile/self/');
    identities++;
    return route.fulfill({json:{status_code:0,user:{uid:'12345',nickname:'样本'}}});
  });
  const signal = new AbortController().signal;
  const provider = await openOfficialProvider(saved,signal,{createContext:async () => context});
  t.after(() => provider.close());
  assert.deepEqual(await provider.self(signal),{uid:'12345',nickname:'样本'});
  assert.equal(identities,1);
  await assert.rejects(context.pages()[0].goto(home,{timeout:2000}));
  assert.equal(documents,2);
});

test('manual work verification reads only the official page response for the exact work, then restores the account page', async t => {
  const { createRequire } = await import('node:module');
  const { chromium } = createRequire(new URL('../../server/package.json',import.meta.url))('playwright-core');
  const { openOfficialProvider } = await import('../../server/source-provider.mjs');
  const { parseSourceDetail } = await import('../../server/source-parser.mjs');
  const engine = await chromium.launch({ headless:true, chromiumSandbox:process.platform === 'linux' });
  t.after(() => engine.close());
  const context = await engine.newContext(), signal = new AbortController().signal;
  const id = '7714355968020273023', endpoint = '/aweme/v1/web/aweme/detail/';
  let status = 200, available = false;
  const calls = [];
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/user/self') return route.fulfill({contentType:'text/html',body:'<body>account</body>'});
    if (url.pathname === '/video/' + id || url.pathname === '/note/' + id)
      return route.fulfill({contentType:'text/html',body:`<script>
        fetch('${endpoint}?aweme_id=123').catch(()=>{});
        fetch('${endpoint}?aweme_id=${id}&aweme_id=123').catch(()=>{});
        fetch('${endpoint}?aweme_id=${id}&request_source=300');
        </script>`});
    calls.push(url.pathname + url.search);
    return route.fulfill({status,json:available
      ? {status_code:0,aweme_detail:{aweme_id:id,video:{play_addr:{url_list:['https://www.douyin.com/video-fixture.mp4']}}}}
      : {status_code:0,aweme_detail:null,filter_detail:{aweme_id:id,filter_reason:'status_self_see',
        notice:'抱歉，作品不见了',detail_msg:'因作品权限或已被删除，无法观看，去看看其他作品吧'}}});
  });
  const provider = await openOfficialProvider(null,signal,{createContext:async()=>context});
  t.after(() => provider.close());
  const read = async kind => parseSourceDetail({...await provider.readWorkPage(id,kind,signal),workId:id,observedAt:'2026-12-07T12:00:00Z'});
  const gone = await read('video');
  assert.equal(gone.remoteState,'unavailable');
  assert.match(gone.sourceStatus.reason,/权限限制或已删除/);
  assert.equal(context.pages()[0].url(),'https://www.douyin.com/user/self');
  available = true;
  assert.equal((await read('note')).remoteState,'available');
  assert.deepEqual(calls, Array(2).fill(endpoint+'?aweme_id='+id+'&request_source=300'));
  status = 403;
  await assert.rejects(read('video'),{code:'SOURCE_AUTH'});
});

test('official self lookup distinguishes temporary upstream failures from expired, refused and limited credentials', async t => {
  const {createRequire} = await import('node:module');
  const {chromium} = createRequire(new URL('../../server/package.json', import.meta.url))('playwright-core');
  const {openOfficialProvider} = await import('../../server/source-provider.mjs');
  const engine = await chromium.launch({headless:true, chromiumSandbox:process.platform === 'linux'});
  t.after(() => engine.close());
  const context = await engine.newContext();
  let status = 200;
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, 'https://www.douyin.com');
    if (url.pathname === '/user/self')
      return route.fulfill({contentType:'text/html',body:'<script defer src="/fixture.js"></script><body>fixture</body>'});
    if (url.pathname === '/fixture.js')
      return route.fulfill({contentType:'application/javascript',body:'document.title="bootstrap ready"'});
    assert.equal(url.pathname, '/aweme/v1/web/user/profile/self/');
    return route.fulfill({status, contentType:'application/json', body:'{}'});
  });
  const stop = new AbortController().signal;
  const provider = await openOfficialProvider(null, stop, {createContext:async () => context});
  t.after(() => provider.close());
  assert.equal(await context.pages()[0].title(), 'bootstrap ready');
  for (status of [502, 503, 504])
    await assert.rejects(provider.self(stop), {code:'SOURCE_UPSTREAM_UNAVAILABLE'});
  status = 401;
  assert.equal(await provider.self(stop), null);
  status = 403;
  await assert.rejects(provider.self(stop), {code:'SOURCE_REFUSED'});
  status = 429;
  await assert.rejects(provider.self(stop), {code:'SOURCE_RATE_LIMITED'});
});

test('bundled Chromium handles late official 4.0.8 dialog, repaint, expiry and explicit human OTP offline', async (t) => {
  const { exerciseProvider } = await import('./source-provider-fixture.mjs');
  const provider = await import('../../server/source-provider.mjs').catch(() => ({}));
  await exerciseProvider(t, provider.openOfficialProvider);
});
test('pinned HTTPS source login requires the live grant, supports QR polling and accepts no caller route', async (t) => {
  const { source, provider, sessions, who, grant } = setup(t);
  const { config } = await httpsFixture(t, sessions, source);
  const { pinnedRequest } = await import('../../electron/server-client.mjs');
  const call = (route, body) => pinnedRequest(config, route, body);
  await assert.rejects(call('source/open', {}), { code: 'SESSION_LOST' });
  const login = await call('source/open', { grant });
  assert.equal(login.phase, 'loading');
  provider.phase = 'ready';
  const qr = await call('source/view', { grant, viewId: login.viewId });
  assert.match(qr.image, /^data:image\/png/);
  const identity = await call('identity/verify', { grant });
  assert.equal(identity.uid, provider.uid);
  await assert.rejects(call('source/open', { grant, url: 'https://fixture.invalid' }), {
    code: 'INVALID_REQUEST'
  });
  await assert.rejects(call('source/read', { grant }), { code: 'UNKNOWN_ROUTE' });
  sessions.release(who, grant, randomUUID());
  await assert.rejects(call('source/view', { grant, viewId: login.viewId }), { code: 'SESSION_LOST' });
});

async function httpsFixture(t, sessions, source) {
  const { createHttpsService } = await import('../../server/http.mjs');
  const { default: selfsigned } = await import('selfsigned');
  const { X509Certificate } = await import('node:crypto');
  const tls = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
    keySize: 2048,
    algorithm: 'sha256'
  });
  const token = 'fixture'.repeat(7);
  const svc = createHttpsService({
    sessions,
    source,
    credentials: { fixture: { accountId: 'operator', token } },
    key: tls.private,
    cert: tls.cert
  });
  await new Promise((r) => svc.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => svc.close(r)));
  return {
    config: {
      url: 'https://127.0.0.1:' + svc.address().port,
      deviceId: 'fixture',
      token,
      fingerprint: new X509Certificate(tls.cert).fingerprint256
    }
  };
}
for (const sampleRecovery of [false,true]) test(
  sampleRecovery ? 'actual Windows sample and linked full reads retry NAS finalization on the original run without fetching another total page' : 'actual Windows account button opens the NAS QR, verifies the NAS account and locks on wake',
  {
    skip: process.platform !== 'win32' || process.env.CANGXIA_DESKTOP_SESSION_TEST !== '1',
    timeout: 120000
  },
  async (t) => {
    const { source, provider, who, grant, sessions, library,root:volume,cleanups } = setup(t);
    sessions.release(who, grant, randomUUID());
    sessions.close();
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==','base64');
    const downloads=createDownloads({library,root:volume,source,fileHook(name){
      if (name==='beforeMetadataExchange' && ['sample-archive-error','full-archive-error'].includes(fs.readFileSync(path.join(root,'scenario'),'utf8')))
        throw Object.assign(Error('fixture archive full'),{code:'ENOSPC'});
    },fetchAsset:async url=>{
      assert.equal(url,'https://p3.douyinpic.com/test-image');
      return new Response(png,{headers:{'Content-Type':'image/png','Content-Length':String(png.length)}});
    }});
    cleanups.push(()=>downloads.close());
    const live = createSessionService({ library, source,downloads });
    t.after(() => live.close());
    const { config } = await httpsFixture(t, live, source);
    const qrView = provider.loginView.bind(provider);
    const self = provider.self.bind(provider);
    const recover = source.recover;
    source.recover = session => {
      const file = path.join(root, 'scenario');
      const phase = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      fs.appendFileSync(path.join(root, 'recoveries'), phase + '\n');
      return recover(session);
    };
    const logout = source.logout;
    source.logout = session => {
      fs.writeFileSync(path.join(root, 'logout-entered'), '');
      return logout(session);
    };
    provider.self = async signal => {
      const scenario = path.join(root, 'scenario');
      const phase = fs.existsSync(scenario) && fs.readFileSync(scenario, 'utf8');
      if (phase === 'hold-recovery' || phase === 'cancel-recovery') {
        fs.writeFileSync(path.join(root, phase + '-entered'), '');
        while (fs.readFileSync(scenario, 'utf8') === phase) {
          signal.throwIfAborted();
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw Object.assign(Error('模拟首次核验超时'), {code:'SOURCE_TIMEOUT', status:409});
      }
      if (phase === 'repeat-recovery') throw Object.assign(Error('持续的临时故障'), {code:'SOURCE_READ_FAILED', status:409});
      if (phase === 'refused-recovery') throw Object.assign(Error('模拟拒绝核验'), {code:'SOURCE_REFUSED', status:409});
      return self();
    };
    provider.loginView = () => {
      const step = fs.existsSync(path.join(root, 'scenario')) ? fs.readFileSync(path.join(root, 'scenario'), 'utf8') : '';
      if (step === 'confirm') return {phase:'connecting', signedIn:true};
      if (step === 'qr-error') throw Object.assign(Error('二维码未能显示，请刷新。'), {status:409,code:'SOURCE_TIMEOUT'});
      provider.phase = step === 'ready' ? 'ready' : 'loading';
      return qrView();
    };
    provider.read = async ({ url, body }, signal) => {
      const route = new URL(url).pathname;
      const scenarioFile = path.join(root, 'scenario');
      const scenario = fs.existsSync(scenarioFile) ? fs.readFileSync(scenarioFile, 'utf8') : '';
      if (scenario === 'reject-directory' && route.endsWith('/collects/list/'))
        return { status: 403, text: 'Forbidden' };
      fs.appendFileSync(
        path.join(root, 'requests'),
        scenario + ' ' + route + ' ' + new URL(url).search + '\n'
      );
      const canceledLookup = scenario === 'stop-author' && route.endsWith('/user/profile/other/');
      if (canceledLookup) {
        await new Promise((resolve) => {
          const timeout = setTimeout(resolve, 5000);
          const stop = () => {
            clearTimeout(timeout);
            resolve();
          };
          if (signal.aborted) stop();
          else signal.addEventListener('abort', stop, { once: true });
        });
      }
      if (scenario === 'failed-directory' && route.endsWith('/collects/list/'))
        throw Object.assign(Error('读取收藏夹目录时，浏览器未收到完整响应。'), {status:409,code:'SOURCE_READ_FAILED'});
      if (scenario === 'restored-directory' && route.endsWith('/collects/list/'))
        return { status: 200, text: JSON.stringify({ has_more: 0, collects_list: [] }) };
      if (scenario === 'stop-folders' && route.endsWith('/collects/list/'))
        return {
          status: 200,
          text: JSON.stringify({
            has_more: 1,
            cursor: '55',
            collects_list: [{ collects_id: '55', collects_name: '取消样本' }]
          })
        };
      if (['live-total','sample-total'].includes(scenario) && route.endsWith('/aweme/listcollection/')) {
        const form = new URLSearchParams(body);
        const start = Number(form.get('cursor')), count = Number(form.get('count'));
        if (scenario === 'live-total' && start > 0)
          await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener('abort',resolve,{once:true}));
        const base = scenario === 'live-total' ? 30000 : 40000;
        return {status:200,text:JSON.stringify({has_more:1,cursor:String(start+count),
          aweme_list:Array.from({length:count},(_,i)=>({aweme_id:String(base+start+i),item_title:'分页样本 '+(start+i)}))})};
      }
      if (scenario === 'fail-total' && route.endsWith('/aweme/listcollection/'))
        return { status: 503, text: 'fixture' };
      if (scenario === 'bad-folders' && route.endsWith('/collects/video/list/'))
        return { status: 200, text: JSON.stringify({ has_more: 0, aweme_list: [{ aweme_id: 'bad' }] }) };
      const author = { uid: '88', sec_uid: 'MS4wLjABsynthetic001', nickname: '离线作者' };
      if (['sample-archive-seed','sample-archive-error','full-archive-error'].includes(scenario) && route.endsWith('/aweme/listcollection/'))
        return {status:200,text:JSON.stringify({has_more:0,aweme_list:[{aweme_id:'9200',item_title:scenario==='sample-archive-seed'?'初次收藏样本':scenario==='full-archive-error'?'再次更新收藏样本':'已归档的收藏样本',
          aweme_type:68,images:[{uri:'fixture-image',origin_image:{uri:'fixture-image',url_list:['https://p3.douyinpic.com/test-image']}}],author}]})};
      if (route.endsWith('/user/profile/other/'))
        return { status: 200, text: JSON.stringify({ user: author }) };
      if (route.endsWith('/aweme/detail/'))
        return {
          status: 200,
          text: JSON.stringify({ aweme_detail: { aweme_id: '9192', item_title: '分享样本', author } })
        };
      if (route.endsWith('/aweme/post/'))
        return {
          status: 200,
          text: JSON.stringify({
            has_more: 0,
            aweme_list: Array.from({ length: scenario === 'shrink-author' ? 1 : 30 }, (_, i) => ({
              aweme_id: String(9200 + i),
              item_title: '作者样本',
              ...(i===0&&{aweme_type:68,images:[{uri:'fixture-image',origin_image:{uri:'fixture-image',url_list:['https://p3.douyinpic.com/test-image']}}]}),
              author
            }))
          })
        };
      if (route.endsWith('/collects/list/'))
        return {
          status: 200,
          text: JSON.stringify({
            has_more: 0,
            collects_list: [
              { collects_id: '77', collects_name: '离线夹' },
              ...(scenario === 'two-folders' ? [{ collects_id: '78', collects_name: '第二夹' }] : [])
            ]
          })
        };
      return {
        status: 200,
        text: JSON.stringify({ has_more: 0, aweme_list: [{ aweme_id: '9191', item_title: '离线作品' }] })
      };
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-source-desktop-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    fs.writeFileSync(path.join(root, 'connection.json'), JSON.stringify(config));
    const { spawn } = await import('node:child_process'),
      { once } = await import('node:events'),
      { fileURLToPath } = await import('node:url');
    const { default: electron } = await import('electron');
    const env = { ...process.env, CANGXIA_SESSION_FIXTURE: root, CANGXIA_TEST_SAMPLE_RECOVERY: sampleRecovery?'1':'0' };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(electron, [fileURLToPath(new URL('./source-desktop.mjs', import.meta.url))], {
      env,
      windowsHide: true
    });
    t.after(() => child.kill());
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, output);
    assert.match(output, /SOURCE_DESKTOP_VERIFIED/);
    assert.equal(provider.shown, 'fixture-render-token');
  }
);
test('changed provider session during self verification cannot persist an identity or credential', async (t) => {
  const { source, provider, session, library } = setup(t);
  let binding = 'first';
  provider.sessionKey = async () => binding;
  provider.storage = async () => {
    binding = 'second';
    return { cookies: [], origins: [] };
  };
  await assert.rejects(source.verifyAccount(session), { code: 'SOURCE_SESSION_LOST' });
  assert.equal(
    library.read((db) => db.prepare('SELECT count(*) n FROM source_account').get().n),
    0
  );
});
test('rate-limit pauses subsequent pages and refuses to expose a cursor or provider response', async (t) => {
  const { source, provider, session } = setup(t);
  const { authEpoch } = await source.verifyAccount(session);
  let calls = 0;
  provider.read = async () => {
    calls++;
    return { status: 429, retryAfter: 60, text: 'fixture-private-session-marker' };
  };
  const input = { source: { kind: 'total', id: '__all__' }, cursor: '0', authEpoch, signal: session.signal };
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      source.readSourcePage(input),
      (err) =>
        err.code === 'SOURCE_RATE_LIMITED' && !JSON.stringify(err).includes('fixture-private-session-marker')
    );
  assert.equal(calls, 1);
});
for (const version of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
  test('schema ' + version + ' requires verified migration and preserves the bound account', async (t) => {
    const { DatabaseSync } = await import('node:sqlite');
    const {
      APP_ID,
      APPLICATION_ID,
      CURRENT_SCHEMA,
      upgradeV1,
      upgradeV2,
      upgradeV3,
      upgradeV4,
      upgradeV5,
      upgradeV6,upgradeV7,upgradeV8,upgradeV9,upgradeV10,upgradeV11,upgradeV12,upgradeV13,upgradeV14
    } = await import('../../server/library.mjs');
    const { inspectUpgrade, applyUpgrade } = await import('../../server/upgrade.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-source-upgrade-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const expectedId = randomUUID(),
      dir = path.join(root, 'cangxia-server'),
      file = path.join(dir, 'library.sqlite');
    for (const name of ['media', 'snapshots']) fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'identity.json'),
      JSON.stringify({ appId: APP_ID, libraryId: expectedId })
    );
    const db = new DatabaseSync(file);
    db.exec(fs.readFileSync(new URL('../../server/schema/v1.sql', import.meta.url), 'utf8'));
    db.exec(upgradeV1);
    db.exec(upgradeV2);
    if (version >= 4) {
      db.exec(upgradeV3);
      db.exec("INSERT INTO source_account VALUES(1,'101','fixture')");
    }
    if (version >= 5) db.exec(upgradeV4);
    if (version >= 6) db.exec(upgradeV5);
    if (version>=7)db.exec(upgradeV6);
    if (version>=8)db.exec(upgradeV7);
    if(version>=9)db.exec(upgradeV8);
    if(version>=10)db.exec(upgradeV9);
    if(version>=11)db.exec(upgradeV10);
    if(version>=12)db.exec(upgradeV11);
    if(version>=13)db.exec(upgradeV12);
    if(version>=14)db.exec(upgradeV13);
    if(version===15){
      db.exec(upgradeV14);
      db.exec("INSERT INTO works VALUES('77','old','{}'); INSERT INTO maintenance_cover_failures VALUES('77'); INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES('old-run','test','repair','complete',1); INSERT INTO maintenance_items VALUES('old-run',0,'77',json_object('downloadState','queued')); INSERT INTO maintenance_queue_links VALUES('old-run','77','audio:77')");
    }
    if (version === 7) {
      db.prepare('UPDATE source_account SET profile_id=?').run(randomUUID());
      db.prepare("INSERT INTO works VALUES('500','author baseline','{}')").run();
      for (const [index, id] of ['MS4wLjABlegacy001', 'MS4wLjABlegacy002', '78'].entries()) {
        const key = (index === 2 ? 'folder:' : 'author:') + id,
          stepId = randomUUID(),
          batchId = randomUUID(),
          epoch = randomUUID();
        db.prepare('INSERT INTO read_sources VALUES(?,?,?,?,1,0)').run(
          key,
          '101',
          '作者' + index,
          JSON.stringify({ id, uid: '55', name: '作者' + index })
        );
        db.prepare(
          "INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started) VALUES(?,'101',?,'b',1,'review','2026-11-01')"
        ).run(batchId, epoch);
        db.prepare(
          "INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status,outcome) VALUES(?,?,0,?,'作者','full','review','end')"
        ).run(stepId, batchId, key);
        db.prepare(
          "INSERT INTO source_read_runs(job_id,job_epoch,auth_epoch,uid,source_id,active,cursor) VALUES(?,1,?,'101',?,1,NULL)"
        ).run(stepId, epoch, key);
        db.prepare("INSERT INTO source_read_items(job_id,work_id,baseline) VALUES(?,'500',0)").run(stepId);
        db.prepare("INSERT INTO source_members(source_id,work_id,position) VALUES(?,'500',0)").run(key);
        if (index === 1)
          db.prepare("INSERT INTO read_finalizers VALUES(?,'500',?,'pending')").run(stepId, randomUUID());
      }
      db.exec(
        "INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started) VALUES('old-group','101','a','b',1,'complete','2026-11-01')"
      );
      db.exec(
        "INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status,outcome) VALUES('old-run','old-group',0,'folder:77','旧夹','full','complete','end')"
      );
    }
    db.prepare('INSERT INTO library_identity VALUES(1,?,?)').run(APP_ID, expectedId);
    db.exec('PRAGMA application_id=' + APPLICATION_ID);
    db.exec('PRAGMA user_version=' + version + "; INSERT INTO works VALUES('29','fixture','{}')");
    db.exec(
      "INSERT INTO source_members(source_id,work_id,position) VALUES('folder:77','29',7); INSERT INTO work_tags VALUES('29','manual')"
    );
    if (version===10) {
      db.prepare('INSERT INTO archive_homes VALUES(?,?)').run('29',JSON.stringify({home:{kind:'collection',id:'77',folder:'旧夹',workFolder:'原作品'},identity:{dev:'1',ino:'42'},collectionName:'旧夹'}));
    }
    db.close();
    const bytes = fs.readFileSync(file);
    const preview = inspectUpgrade(root, expectedId);
    assert.equal(preview.state, 'migration-required');
    assert.equal(preview.from, version);
    assert.equal(preview.to, CURRENT_SCHEMA);
    assert.deepEqual(fs.readFileSync(file), bytes);
    const approval = {
      from: version,
      to: CURRENT_SCHEMA,
      libraryId: expectedId,
      operationId: randomUUID(),
      confirmed: true,
      imageDigest: 'sha256:' + 'c'.repeat(64)
    };
    const receipt = await applyUpgrade({ ...approval, root, expectedId, approval });
    const snapshot = new DatabaseSync(path.join(dir, receipt.snapshot, 'library.sqlite'), { readOnly: true });
    assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, version);
    snapshot.close();
    const upgraded = openLibrary({ root, expectedId });
    t.after(() => upgraded.close());
    if(version===15){
      upgraded.write(db=>{
        assert.equal(db.prepare("SELECT version FROM maintenance_cover_failures WHERE work_id='77'").get().version,null);
        assert.equal(db.prepare("SELECT job FROM maintenance_queue_links WHERE run='old-run'").get().job,'audio:77');
        db.exec("INSERT INTO maintenance_queue_links VALUES('old-run','77','77')");
      });
    }

    if (version===10) {
      assert.equal(upgraded.read(db=>db.prepare("SELECT revision=completed AS clean FROM archive_state WHERE work_id='29'").get().clean),1);
      assert.equal(upgraded.read(db=>JSON.parse(db.prepare("SELECT body FROM archive_homes WHERE work_id='29'").get().body).home.folder),'旧夹');
    }
    if (version === 7) {
      const { jobSummary } = await import('../../server/read-history.mjs');
      const old = upgraded.read((db) => jobSummary(db, 'old-group'));
      assert.equal(old.steps[0].historyCount, null);
      assert.equal(old.steps[0].name, '旧夹');
      const { registerReadHandlers } = await import('../../electron/server-reads.mjs');
      const { ServerClient } = await import('../../electron/server-client.mjs');
      const identity = { uid: '101', authEpoch: randomUUID() };
      let networkReads = 0;
      const source = {
        account: () => identity,
        readSourcePage: async () => {
          networkReads++;
          throw Error('terminal page fetched');
        }
      };
      const service = createSessionService({ library: upgraded, source, readDelay: 0 });
      t.after(() => service.close());
      const { config } = await httpsFixture(t, service, source),
        client = new ServerClient();
      await client.connect(config);
      await client.acquire();
      t.after(() => client.lock());
      const handlers = new Map();
      registerReadHandlers({ ipc: (name, access, fn) => handlers.set(name, fn), client, notify: () => {} });
      const { authors } = await client.query('state');
      for (const [index, a] of authors.entries()) {
        const { readSummary } = await handlers.get('readAuthor')({
          id: a.id,
          resume: true,
          readAll: true,
          checkpoint: { jobId: a.run.batchId, stepId: a.run.token }
        });
        assert.equal(readSummary.outcome, 'end-warning');
        assert.equal(readSummary.warning, true);
        assert.equal(readSummary.status, index ? 'finalizing' : 'complete');
      }
      const pendingFolder = (await client.query('state')).collectionReadInfo['78'].full;
      await assert.rejects(
        handlers.get('sync')({
          collectionId: '78',
          mode: 'full',
          resume: true,
          checkpoint: { jobId: pendingFolder.batchId, stepId: pendingFolder.token }
        }),
        /确认/
      );
      assert.equal((await client.query('read-job', { jobId: pendingFolder.batchId })).status, 'review');
      assert.equal(networkReads, 0);
      assert.equal(
        upgraded.read((db) => db.prepare('SELECT count(*) n FROM read_anchors').get().n),
        0
      );
    }
    if (version === 4) {
      const privateDir = path.join(dir, 'source-session');
      fs.mkdirSync(privateDir, { mode: 0o700 });
      fs.writeFileSync(path.join(privateDir, 'browser.json'), JSON.stringify({ cookies: [], origins: [] }), {
        mode: 0o600
      });
      const services = createSessionService({ library: upgraded });
      const who = { deviceId: 'fixture', accountId: 'operator' };
      const grant = services.acquire(who, {
        deviceId: 'fixture',
        instanceId: randomUUID(),
        operationId: randomUUID()
      });
      const gateway = createSourceBrowser({
        library: upgraded,
        root,
        openProvider: () => {
          throw Error('unreferenced legacy file used');
        }
      });
      assert.equal(await gateway.recover(services.sourceSession(who, grant)), null);
      await gateway.close();
      services.close();
    }
    assert.deepEqual(
      upgraded.read((conn) => [
        conn.prepare("SELECT title FROM works WHERE id='29'").get().title,
        conn.prepare('SELECT count(*) n FROM source_account').get().n
      ]),
      ['fixture', version >= 4 ? 1 : 0]
    );
    const { orderedMemberships } = await import('../../server/memberships.mjs');
    assert.deepEqual(
      upgraded.read((db) => orderedMemberships(db, { kind: 'collection', id: '77' }).map((m) => m.workId)),
      ['29']
    );
    assert.equal(
      upgraded.read((db) => db.prepare('SELECT tag FROM work_tags').get().tag),
      'manual'
    );
  });

test('same UID reverified under a new provider session fences queued reads from the prior epoch', async (t) => {
  const { source, provider, session } = setup(t);
  let fingerprint = 'first';
  provider.sessionKey = async () => fingerprint;
  const first = await source.verifyAccount(session);
  assert.equal((await source.verifyAccount(session)).authEpoch, first.authEpoch);
  fingerprint = 'second';
  const second = source.verifyAccount(session);
  const queued = source.readSourcePage({
    source: { kind: 'total', id: '__all__' },
    cursor: '0',
    authEpoch: first.authEpoch,
    signal: session.signal
  });
  const [verified] = await Promise.all([second, assert.rejects(queued, { code: 'SOURCE_SESSION_LOST' })]);
  assert.notEqual(verified.authEpoch, first.authEpoch);
  assert.equal(provider.reads.length, 0);
});

test('typed details keep audio candidates, distinguish missing/private/deleted, and require matched filter evidence', async (t) => {
  const { source, provider, session } = setup(t);
  const { authEpoch } = await source.verifyAccount(session);
  const id = '7345612390836712343';
  const read = async (data) => {
    provider.page = data;
    return source.readDetail({ workId: id, authEpoch, signal: session.signal });
  };
  const media = await read({ aweme_detail: { ...fixtures.media.data.aweme_list[0], aweme_id: id } });
  assert.equal(media.sourceStatus.state, 'available');
  assert.deepEqual(
    media.audioSourceHints.sources.map((s) => s.kind),
    ['music', 'work']
  );
  assert.equal(media.audioSourceHints.workId, id);
  for (const [raw, state] of [
    [{ aweme_id: id }, 'unknown'],
    [{ aweme_id: id, is_private: 1 }, 'unknown'],
    [{ aweme_id: id, is_delete: 1 }, 'unavailable']
  ]) {
    const result = await read({ aweme_detail: raw });
    assert.equal(result.sourceStatus.state, state);
    assert.equal(result.remoteState, state);
  }
  const filter = {
    status_code: 0,
    aweme_detail: null,
    filter_detail: { aweme_id: id, filter_reason: 'status_audit_self_see' }
  };
  const unavailable = await read(filter);
  assert.equal(unavailable.id, id);
  assert.equal(unavailable.sourceStatus.state, 'unavailable');
  assert.equal(unavailable.statusOnly, true);
  const unknown = await read({ ...filter, filter_detail: { aweme_id: id, filter_reason: 'unrecognized' } });
  assert.equal(unknown.sourceStatus.state, 'unknown');
  assert.equal((await read({ status_code: 0, aweme_detail: null })).sourceStatus.state, 'unknown');
  await assert.rejects(read({ ...filter, filter_detail: { ...filter.filter_detail, aweme_id: '33' } }), {
    code: 'SOURCE_PAGE_INVALID'
  });
  await assert.rejects(read({ aweme_detail: { aweme_id: '33', is_delete: 1 } }), {
    code: 'SOURCE_PAGE_INVALID'
  });
});
test('post-write rejection retains prior committed profile and leaves first failed binding unrecoverable', async (t) => {
  const { source, provider, session, make } = setup(t);
  const rejected = {
    ...session,
    write: (fn) =>
      session.write((db) => {
        fn(db);
        throw Error('simulated transaction rollback');
      })
  };
  provider.storage = async () => ({ cookies: [], origins: [], fixture: 'uncommitted' });
  await assert.rejects(source.verifyAccount(rejected), /rollback/);
  await source.close();
  const second = make();
  t.after(() => second.close());
  assert.equal(await second.recover(session), null);
  provider.storage = async () => ({ cookies: [], origins: [], fixture: 'first' });
  await second.verifyAccount(session);
  await second.close();
  const third = make();
  t.after(() => third.close());
  provider.storage = async () => ({ cookies: [], origins: [], fixture: 'uncommitted' });
  await assert.rejects(third.verifyAccount(rejected), /rollback/);
  await third.close();
  const restored = make();
  t.after(() => restored.close());
  await restored.recover(session);
  assert.equal(provider.lastSaved.fixture, 'first');
});

test('a status check uses the bound account before and after the official work page while downloads keep their existing detail path', async t => {
  const { source, provider, library, session } = setup(t);
  const { uid } = await source.verifyAccount(session);
  const auth = library.read(db => db.prepare('SELECT session_key sessionKey,auth_epoch authEpoch FROM download_auth,download_options').get());
  const workId = '7714355968020273023', args = {workId, uid, ...auth, signal:session.signal};
  const gone = {status_code:0,aweme_detail:null,filter_detail:{aweme_id:workId,filter_reason:'status_self_see',
    detail_msg:'因作品权限或已被删除，无法观看，去看看其他作品吧',notice:'抱歉，作品不见了'}};
  let changeUid = false;
  provider.readWorkPage = async (id,kind) => {
    assert.equal(id,workId);
    assert.equal(kind,'video');
    if(changeUid) provider.uid = '123';
    return { status:200, text:JSON.stringify(gone) };
  };
  assert.equal((await source.readDownloadDetail({...args,verifyPage:'video'})).remoteState,'unavailable');
  assert.equal(provider.reads.length,0);
  provider.page = gone;
  assert.equal((await source.readDownloadDetail(args)).remoteState,'unavailable');
  assert.equal(provider.reads.length,1);
  changeUid = true;
  await assert.rejects(source.readDownloadDetail({...args,verifyPage:'video'}),{code:'ACCOUNT_MISMATCH'});
});
test('typed exact work lookup recognizes explicit gone business messages while HTTP failures and ambiguity retain work', async (t) => {
  const { source, provider, session } = setup(t);
  const { authEpoch } = await source.verifyAccount(session);
  const workId = '101';
  const detail = (page) => {
    provider.page = page;
    return source.readDetail({ workId, authEpoch, signal: session.signal });
  };
  const result = await detail({ status_code: 42, status_msg: '该作品已下架' });
  assert.equal(result.sourceStatus.state, 'unavailable');
  assert.match(result.sourceStatus.reason, /已下架/);
  assert.equal(result.id, workId);
  assert.equal(source.account().authEpoch, authEpoch);
  await assert.rejects(detail({ status_code: 42, status_msg: '该作品已下架', data: { aweme_id: '202' } }), {
    code: 'SOURCE_PAGE_INVALID'
  });
  assert.equal(
    (await detail({ status_code: 0, status_msg: '作品可能已删除' })).sourceStatus.state,
    'unknown'
  );
  provider.read = async () => ({ status: 503, text: JSON.stringify({ status_msg: '该作品已下架' }) });
  await assert.rejects(source.readDetail({ workId, authEpoch, signal: session.signal }), {
    code: 'SOURCE_PAGE_INVALID'
  });
});
test('successful verification detaches the reader from a late login response', async (t) => {
  const { library, session, root } = setup(t);
  let login, reader;
  const makeProvider = async (saved) => {
    const p = {
      uid: saved?.fixtureUid ?? '101',
      async self() {
        return { uid: this.uid, nickname: 'fixture' };
      },
      async sessionKey() {
        return 'fingerprint-' + this.uid;
      },
      async storage() {
        return { cookies: [], origins: [], fixtureUid: this.uid };
      },
      async beginLogin() {},
      async loginView() {
        return { phase: 'loading' };
      },
      endLogin() {},
      async close() {},
      async read() {
        return { status: 200, text: '{"aweme_list":[],"has_more":false}' };
      }
    };
    if (saved) reader = p;
    else login = p;
    return p;
  };
  const source = createSourceBrowser({ library, root, openProvider: makeProvider });
  t.after(() => source.close());
  await source.openLogin(session);
  const { authEpoch } = await source.verifyAccount(session);
  login.uid = '202'; // A response already dispatched by the retired login browser.
  const page = await source.readSourcePage({
    source: { kind: 'total', id: '__all__' },
    cursor: '0',
    authEpoch,
    signal: session.signal
  });
  assert.equal(page.terminal, true);
  assert.equal(reader.uid, '101');
  assert.notEqual(login, reader);
});
for (const [mode, title] of [
  ['revoked','a delayed native QR status response cannot set credentials in the verified Chromium reader'],
  ['refused','a refused first native poll cannot verify an account'],
  ['limited','a limited first native poll cannot verify an account'],
  ['painted','a confirmed session verifies the bound UID while the original QR remains painted'],
  ['sms','an explicitly submitted SMS challenge verifies the bound UID on the connecting screen']
]) {
  test(title, { timeout:12000 }, async t => {
    const { library, root, session } = setup(t);
    const { openOfficialProvider } = await import('../../server/source-provider.mjs');
    const { verifyLoginInChromium } = await import('./source-provider-fixture.mjs');
    await verifyLoginInChromium(t, openProvider => createSourceBrowser({ library, root, openProvider }),
      openOfficialProvider, session, mode);
  });
}
test(
  'native redirect, history, passive reload completion, cancellation and deadline share only the approved document',
  { timeout: 20000 },
  async (t) => {
    const { openOfficialProvider } = await import('../../server/source-provider.mjs');
    const { testNavigation } = await import('./source-navigation-fixture.mjs');
    await testNavigation(t, openOfficialProvider);
  }
);
