import {putJob} from '../../server/download-records.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter, once } from 'node:events';
import { registerHooks } from 'node:module';
import { instrumentFirstBlock } from './lab-range-phases.mjs';
import { observeFront } from './soak-foreground.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import selfsigned from 'selfsigned';
import { openLibrary } from '../../server/library.mjs';
import { createDownloads } from '../../server/downloads.mjs';
import { createSessionService, firstBlocks } from '../../server/session.mjs';
import { createHttpsService } from '../../server/http.mjs';
import { createCardPreviews } from '../../server/card-previews.mjs';
import { loadCardEncoder } from './card-encoder-fixture.mjs';
import { imageDimensions } from '../../electron/media-info.mjs';
import { displayCover, mediaList, parseRange, serveMedia } from '../../server/media.mjs';
import { ServerClient, pinnedMedia } from '../../electron/server-client.mjs';
import { ServerMedia, mediaURL } from '../../electron/server-media.mjs';
import { registerCatalogueHandlers } from '../../electron/server-ipc.mjs';

test('single inclusive byte ranges, suffixes and invalid starts', () => {
  assert.deepEqual(parseRange('bytes=10-19', 40), { status: 206, start: 10, end: 19, length: 10 });
  assert.equal(parseRange('bytes=-4', 40).start, 36);
  assert.throws(() => parseRange('bytes=40-', 40));
});
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64'
);
const mp4 = fs.readFileSync(new URL('./fixtures/media-preview.mp4', import.meta.url));
function wav(dataLength = 16000) {
  const bytes = Buffer.alloc(44 + dataLength);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}
const music = wav(),
  base = 'https://p3.douyinpic.com/fixture/';
const keypair = selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
  keySize: 2048,
  algorithm: 'sha256'
});
async function fixture(t, { videoBytes = mp4, audioBytes = music, readDetail, removalHook, interceptAsset, coverPython, gridJpeg } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-media-'));
  const volume = path.join(root, 'volume'),
    profile = path.join(root, 'profile'),
    directory = path.join(root, 'export');
  for (const p of [volume, profile, directory]) fs.mkdirSync(p);
  const library = openLibrary({ root: volume, mode: 'init' }),
    source = {
      account: () => ({ uid: '42' }),
      recover: async () => null,
      readDownloadDetail:
        readDetail ??
        (async ({ workId }) => ({
          id: workId,
          music: { id: '98', title: '新版合成配乐' },
          audioSourceHints: {
            workId,
            music: { id: '98' },
            sources: [{ kind: 'work', urls: [base + 'audio'] }]
          }
        }))
    };
  library.write((db) => {
    db.exec(
      "INSERT INTO source_account VALUES(1,'42','样本','fixture');INSERT INTO download_auth VALUES(1,'key')"
    );
    const author = { nickname: '样本', uid: '42' };
    const works = [
      {
        id: '41',
        name: '视频样本',
        type: 'video',
        author,
        videoUrls: [base + 'video'],
        coverUrls: [base + 'cover']
      },
      {
        id: '42',
        name: '图集样本',
        type: 'images',
        author,
        images: [0, 1].map((index) => ({ index, urls: [base + 'img' + index] })),
        music: { id: '77', title: '合成配乐' }
      },
      { id: '43', name: '未归档', type: 'images', author, images: [{ index: 0, urls: [base + 'remote'] }] }
    ];
    for (const [index, w] of works.entries()) {
      db.prepare('INSERT INTO works VALUES(?,?,?)').run(w.id, w.name, JSON.stringify(w));
      db.prepare("INSERT INTO source_members VALUES('total',?,?,0)").run(w.id, index);
    }
    db.prepare('INSERT INTO source_audio_hints VALUES(?,?)').run(
      '42',
      JSON.stringify({ music: { id: '77' }, sources: [{ kind: 'music', urls: [base + 'audio'] }] })
    );
  });
  let fullVerifications = 0,
    remote = null;
  const downloads = createDownloads({
    library,
    root: volume,
    source,
    coverPython,
    fileHook: (name,info) => {
      removalHook?.(name,info);
      if (name === 'beforeResourceVerify') fullVerifications++;
    },
    fetchAsset: async (url, options) => {
      assert.ok(url.startsWith(base));
      if(interceptAsset){const response=await interceptAsset(url,options);if(response)return response;}
      if (url.startsWith(base + 'remote') && remote) return remote(options, url);
      const [body, mime] = url.endsWith('audio')
        ? [audioBytes, 'audio/wav']
        : url.endsWith('video')
          ? [videoBytes, 'video/mp4']
          : gridJpeg && url.endsWith('cover') ? [gridJpeg, 'image/jpeg'] : [png, 'image/png'];
      const { start, end, status, length } = parseRange(
        new Headers(options.headers).get('range'),
        body.length
      );
      return new Response(body.subarray(start, end + 1), {
        status,
        headers: {
          'content-type': mime,
          'content-length': String(length),
          etag: '"synthetic"',
          ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${body.length}` } : {})
        }
      });
    }
  });
  library.write((db) => downloads.enqueue(db, ['41', '42'], 'missing'));
  await downloads.run();
  assert.equal(
    downloads.store.resources('41').some((x) => x.key === 'video'),
    true
  );
  const bin=path.join(root,'native-bin');if(removalHook)fs.mkdirSync(bin);
  const sessions = createSessionService({ library, source, downloads,removalFiles:removalHook?{...downloads,bin}:undefined });
  const tls = await keypair,
    credentials = { pc: { accountId: 'test', token: 's'.repeat(40) } };
  const server = createHttpsService({
    key: tls.private,
    cert: tls.cert,
    credentials,
    sessions,
    source,
    downloads
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const config = {
    url: 'https://127.0.0.1:' + server.address().port,
    deviceId: 'pc',
    token: credentials.pc.token,
    fingerprint: new X509Certificate(tls.cert).fingerprint256
  };
  const client = new ServerClient(),
    connect = async () => {
      await client.connect(config);
      await client.acquire();
    };
  const manager = new ServerMedia({ client, profile });
  const count = () =>
    library.read((db) => db.prepare('SELECT id,state FROM download_jobs ORDER BY id').all());
  t.after(async () => {
    client.lock();
    await manager.reset();
    manager.cache.db.close();
    sessions.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await downloads.close();
    library.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  return {
    root,
    directory,bin,
    server,
    config,
    library,
    downloads,
    manager,
    client,
    connect,
    count,
    full: () => fullVerifications,
    setRemote: (fn) => {
      remote = fn;
    }
  };
}
test('only saved range GETs count until the first verified bytes, including disconnect cleanup',async t=>{
  const f=await fixture(t);
  const lease=new AbortController();
  const session={signal:lease.signal,guard(){},rangeStarts:{active:0,...firstBlocks(lease.signal)}};
  function start(range,head=false,id='42',blocked=false){
    const res=new EventEmitter(),written=Promise.withResolvers();
    res.destroy=()=>{};
    res.writeHead=status=>{res.status=status;return res;};
    res.end=()=>{};
    res.write=bytes=>{written.resolve(bytes);return !blocked;};
    const {resourceId,version}=mediaList(f.downloads.store.db,id).find(item=>item.resourceId===id+':image-0');
    const task=serveMedia({headers:{range}},res,{downloads:f.downloads,session,body:{resourceId,version,head}});
    return {res,task,written:written.promise};
  }
  for(const [range,head,id,status] of [
    ['bytes=1-5',true,'42',206],['bytes=999-',false,'42',416],
    [undefined,false,'42',200],['bytes=0-15',false,'43',206]
  ]){
    const request=start(range,head,id);
    assert.equal(session.rangeStarts.active,0);
    await request.task;
    assert.equal(request.res.status,status);
    assert.equal(session.rangeStarts.active,0);
  }
  const a=start('bytes=2-7',false,'42',true),b=start('bytes=-5');
  assert.equal(session.rangeStarts.active,2);
  const first=session.rangeStarts.wait();
  assert.ok(first);
  b.res.emit('close');
  await assert.rejects(b.task);
  assert.deepEqual(await a.written,png.subarray(2,8));
  assert.equal(session.rangeStarts.active,0,'backpressure must not hold the scan');
  assert.equal(session.rangeStarts.wait(),undefined);
  await first;
  a.res.emit('drain');
  await a.task;
  assert.equal(session.rangeStarts.active,0);
});

test('projection handoff covers only the first saved video read and survives exit paths',async t=>{
  const url=new URL('../../server/media.mjs?test-first-block',import.meta.url);
  let source=fs.readFileSync(url,'utf8').replaceAll('\r\n','\n');
  instrumentFirstBlock((file,marker,code)=>{
    assert.equal(file,'server/media.mjs');
    assert.equal(source.split(marker).length,2);
    source=source.replace(marker,()=>code);
  });
  // Inject an EOF or a failed read only in this private test module.
  const read='await handle.read(buf, 0, buf.length, pos)';
  assert.equal(source.split(read).length,2);
  source=source.replace(read,'downloads.failRead ? downloads.failRead() : '+read);
  const hooks=registerHooks({load(id,ctx,next){
    return id===url.href?{format:'module',source,shortCircuit:true}:next(id,ctx);
  }});
  const trial=await import('../../server/media.mjs?test-first-block').finally(()=>hooks.deregister());
  const videoBytes=Buffer.concat([mp4,free(1024*1024)]);
  const f=await fixture(t,{videoBytes});
  const {resourceId,version}=mediaList(f.downloads.store.db,'41').find(item=>item.resourceId==='41:video');
  for(const action of ['stall','close','revoke','stale','error','eof','invalid','head','full']){
    const row={t:performance.now()},probe=observeFront('block',()=>row);
    const controller=new AbortController(),res=new EventEmitter(),written=Promise.withResolvers();
    const session={signal:controller.signal,rangeStarts:{active:0,...firstBlocks(controller.signal)},guard(){
      if(action==='stale'&&probe.active)throw Error('stale fixture');
    }};
    const chunks=[];
    let entered=0;
    res.writeHead=status=>{res.status=status;return res;};
    res.destroy=res.end=()=>{};
    res.write=bytes=>{
      assert.equal(probe.active,0);
      assert.equal(session.rangeStarts.active,0);
      chunks.push(bytes);
      written.resolve();
      return action!=='stall'||chunks.length>1;
    };
    const downloads={...f.downloads,rangeClock:{first(signal){
      entered++;
      const done=probe.first(signal);
      assert.equal(probe.active,1);
      if(action==='close')res.emit('close');
      if(action==='revoke')controller.abort();
      return done;
    }}};
    if(action==='error')downloads.failRead=()=>{throw Error('synthetic read failed');};
    if(action==='eof')downloads.failRead=()=>({bytesRead:0});
    const range=action==='invalid'?'bytes='+videoBytes.length+'-':action==='full'?undefined:'bytes=0-';
    const task=trial.serveMedia({headers:{range}},res,{downloads,session,body:{resourceId,version,head:action==='head'}});
    if(action==='stall'){
      await Promise.race([written.promise,task]);
      assert.equal(chunks.length,1);
      await probe.lookup.hook('verify',row.t);
      assert.equal(row.wait,undefined);
      res.emit('drain');
    }
    if(['close','revoke','stale','error','eof'].includes(action))await assert.rejects(task);
    else await task;
    assert.equal(probe.active,0,action);
    assert.equal(session.rangeStarts.active,0,action);
    assert.equal(session.rangeStarts.wait(),undefined,action);
    assert.equal(entered,['invalid','head','full'].includes(action)?0:1,action);
    assert.equal(res.status,action==='invalid'?416:action==='full'?200:206,action);
    if(action==='stall'||action==='full'){
      assert.ok(chunks.length>4);
      assert.deepEqual(Buffer.concat(chunks),videoBytes);
    }else assert.equal(chunks.length,0);
  }
});

function previewRequest(f,item,lease,range){
  const res=new EventEmitter(), data=[];
  res.destroy=()=>{};
  res.writeHead=()=>res;
  res.write=bytes=>{data.push(bytes);return true;};
  res.end=()=>{};
  const task=serveMedia({headers:{range}},res,{downloads:f.downloads,session:{signal:lease,guard(){}},
    body:{resourceId:item.resourceId,version:item.version}});
  return {res,task,data};
}

function switchSourceProfile(f) {
  const credentials = () => {
    const { uid, sessionKey, authEpoch } = f.downloads.sourceAuthorization();
    return { uid, sessionKey, authEpoch };
  };
  const before = credentials();
  f.library.write((db) => {
    const change = db.prepare("UPDATE source_account SET profile_id='next-profile' WHERE profile_id='fixture'").run();
    assert.equal(change.changes, 1);
  });
  assert.deepEqual(credentials(), before);
}

for (const mode of ['refresh','evict','range']) {
  test('source cache handoff rechecks the approved entry after a concurrent '+mode, async t => {
    const f = await fixture(t);
    await f.connect();
    const {client,manager} = f;
    const item = (await client.query('work-detail',{id:'43'})).media[0];
    const url = mediaURL(client.grant.libraryId,item);
    const key = JSON.stringify([client.grant.libraryId,item.resourceId,item.version]);
    const first = Buffer.concat([png,Buffer.from([0])]), second = Buffer.concat([png,Buffer.from([1])]);
    let target = first, gets = 0;
    f.setRemote(({headers}) => {
      const reply = originRange(target, headers.get('range'), 'image/png');
      reply.headers.set('etag',target===first?'"first"':'"second"');
      return reply;
    });
    const play = async (refresh=false, range=false) => {
      const request = new Request(url+(refresh?'?reloadCover=1':''),range?{headers:{Range:'bytes=8-'}}:{});
      const res = await manager.protocol(request,client.epoch);
      assert.equal(res.status,range?206:200);
      return Buffer.from(await res.arrayBuffer());
    };
    assert.deepEqual(await play(),first);
    const initial = manager.cache.get(key);
    assert.ok(initial?.etag);
    const raw = manager.raw.bind(manager);
    const got = Promise.withResolvers(), head = Promise.withResolvers();
    const allowWrite = Promise.withResolvers(), allowProbe = Promise.withResolvers();
    manager.raw = async (entry, options) => {
      const response = await raw(entry,options);
      if (options.head && !options.guard) {
        assert.equal(response.headers.etag,initial.etag);
        head.resolve();
        await allowProbe.promise;
      } else if (!options.head && ++gets===1 && mode!=='evict') {
        got.resolve();
        await allowWrite.promise;
      }
      return response;
    };
    // Hold a stale refresh until the newer HEAD has confirmed the old cache row.
    target = second;
    const delayed = mode==='evict'?null:play(true);
    try {
      if (delayed) await Promise.race([got.promise,delayed.then(()=>assert.fail('expected a GET'))]);
      target = first;
      const pending = play(false,mode==='range');
      await Promise.race([head.promise,pending.then(()=>assert.fail('expected a HEAD'))]);
      allowWrite.resolve();
      if (delayed) assert.deepEqual(await delayed,second);
      else manager.cache.clear(['cover']);
      assert.notEqual(manager.cache.get(key)?.etag,initial.etag);
      allowProbe.resolve();
      assert.deepEqual(await pending,mode==='range'?first.subarray(8):first);
      assert.equal(gets,delayed?2:1);
      assert.equal(manager.cache.pins.size,0);
      assert.equal(manager.cache.reserved,0);
    } finally {
      allowWrite.resolve();
      allowProbe.resolve();
    }
  });
}

test('a profile-only switch cannot erase an account media rate limit', async t => {
  const f = await fixture(t);
  const item = mediaList(f.downloads.store.db,'43')[0], lease = new AbortController().signal;
  let requests = 0;
  f.setRemote(() => {
    requests++;
    switchSourceProfile(f);
    return new Response(null, {status:429,headers:{'retry-after':'60'}});
  });
  await assert.rejects(previewRequest(f,item,lease).task,{code:'SOURCE_RATE_LIMITED'});
  await assert.rejects(previewRequest(f,item,lease).task,{code:'SOURCE_RATE_LIMITED'});
  assert.equal(requests,1);
});

test('queue coexistence: a revoked preview keeps its cancellation and the account keeps the 429', async t => {
  const f = await fixture(t);
  const item = mediaList(f.downloads.store.db,'43')[0], lease = new AbortController();
  let requests = 0;
  f.setRemote(() => {
    requests++;
    lease.abort();
    return new Response(png, {status:429,headers:{'retry-after':'60'}});
  });
  const old = previewRequest(f,item,lease.signal);
  await assert.rejects(old.task,{name:'AbortError'});
  assert.equal(old.data.length,0);
  assert.equal(requests,1);
  const current = previewRequest(f,item,new AbortController().signal);
  await assert.rejects(current.task,{code:'SOURCE_RATE_LIMITED'});
  assert.equal(current.data.length,0);
  assert.equal(requests,1,'the new lease must not reach the origin');
  const limit = f.downloads.store.db.prepare("SELECT resume_at,manual FROM media_limits WHERE uid='42'").get();
  assert.equal(limit.manual,0);
  assert.ok(limit.resume_at > Date.now());
});

test('queue coexistence: audio refresh after logout still requires the original account',async t=>{
  const f=await fixture(t);
  await f.connect();
  f.library.write(db=>db.exec('UPDATE source_account SET profile_id=NULL'));
  await assert.rejects(f.client.call('media/refresh-audio',{id:'42'}),{code:'LOGIN_REQUIRED'});
});

test('queue coexistence: per-work counters publish only commits and retire on ownership changes',async t=>{
  const {library,downloads:{store}}=await fixture(t);
  const a=store.observeMediaQueue('43'),b=store.observeMediaQueue('43');
  const revision=()=>store.db.prepare("SELECT revision FROM download_work_versions WHERE work_id='43'").get().revision;
  const initial=revision();
  library.write(db=>db.exec(`
    INSERT INTO download_jobs VALUES('43','43','queued');
    SAVEPOINT ignored;
    UPDATE download_jobs SET state='running' WHERE id='43';
    ROLLBACK TO ignored; RELEASE ignored;
    UPDATE download_jobs SET state='paused' WHERE id='43';
  `));
  assert.equal(revision()-initial,2);
  assert.equal(a.matches(2),true);
  a.release();
  const c=store.observeMediaQueue('43');
  assert.throws(()=>store.withWrite(db=>{
    db.exec("DELETE FROM download_jobs WHERE id='43'");
    throw Error('roll back');
  }),/roll back/);
  assert.equal(b.matches(2),true);
  assert.equal(c.matches(0),true);
  store.withWrite(db=>db.exec("DELETE FROM download_jobs WHERE id='43'"));
  assert.equal(c.matches(1),true);
  assert.equal(b.matches(3),true);
  assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_temp_schema WHERE name GLOB 'cx_media_*'").get().n,0);
  library.write(db=>db.exec("PRAGMA defer_foreign_keys=ON; UPDATE works SET id='99' WHERE id='43'; UPDATE works SET id='43' WHERE id='99'"));
  assert.equal(b.matches(3),false);
  assert.equal(c.matches(1),false);
  b.release(); c.release();
  const moved=store.observeMediaQueue('41');
  library.write(db=>db.exec("UPDATE media_files SET work_id='43' WHERE id='41:video'; UPDATE media_files SET work_id='41' WHERE id='41:video'"));
  assert.equal(moved.matches(0),false);
  moved.release();
  const held=Array.from({length:256},(_,i)=>store.observeMediaQueue(String(1000+i)));
  assert.equal(store.observeMediaQueue('2000'),null);
  for(const watch of held)watch.release();
  const reused=store.observeMediaQueue('2000');
  assert.equal(reused.matches(0),true);
  reused.release();
});

test('queue coexistence: a fresh queue entry can be paused while an existing preview refreshes',async t=>{
  let claims=0;
  const f=await fixture(t,{async readDetail({workId}){
    claims++;
    f.library.write(db=>{
      f.downloads.enqueue(db,[workId],'missing');
      f.downloads.control(db,{action:'hold',ids:[workId]});
    });
    return {id:workId,type:'images',images:[{index:0,urls:[base+'remote?x-signature=preview']}]};
  }});
  f.setRemote((_,url)=>url.includes('?') ? new Response(png,{headers:{'content-type':'image/png'}}) :
    new Response(null,{status:403}));
  const preview=previewRequest(f,mediaList(f.downloads.store.db,'43')[0],new AbortController().signal);
  await preview.task;
  assert.equal(claims,1);
  assert.deepEqual(Buffer.concat(preview.data),png);
  assert.equal(f.count().find(j=>j.id==='43').state,'paused');
  assert.deepEqual(f.downloads.store.resources('43'),[]);
});

test('queue coexistence: audio refresh survives a pause and edits to another work', {timeout:15000}, async t => {
  const f = await fixture(t);
  await f.connect();
  f.library.write(db => f.downloads.enqueue(db,['42'],'audio'));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const read = f.downloads.readMediaDetail;
  f.downloads.readMediaDetail = async (...args) => {
    const detail = await read(...args);
    entered.resolve();
    await release.promise;
    return detail;
  };
  const refresh = f.client.call('media/refresh-audio',{id:'42'});
  try {
    await Promise.race([entered.promise,refresh.then(() => assert.fail('no audio lookup'))]);
    f.library.write(db => {
      f.downloads.control(db,{action:'pause',jobId:'audio:42'});
      db.exec("INSERT INTO work_tags VALUES('41','updated')");
    });
    assert.equal(f.count().find(job => job.id==='audio:42').state,'paused');
  } finally {
    release.resolve();
  }
  await refresh;
  assert.equal(f.downloads.store.work('42').music.id,'98');
  assert.equal(f.downloads.store.work('42').audioSourceHints.music.id,'98');
});

test('queue coexistence: audio refresh cannot write to an identical replacement of the work', async t => {
  const f = await fixture(t);
  await f.connect();
  const before = f.downloads.store.work('42'), read = f.downloads.readMediaDetail;
  f.downloads.readMediaDetail = async (...args) => {
    const detail = await read(...args);
    f.library.write(db => db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='42'"));
    assert.deepEqual(f.downloads.store.work('42'),before);
    return detail;
  };
  const refresh = () => f.client.call('media/refresh-audio',{id:'42'});
  await assert.rejects(refresh(),{status:409,code:'MEDIA_CHANGED'});
  assert.deepEqual(f.downloads.store.work('42'),before);
  f.downloads.readMediaDetail = read;
  await refresh();
  assert.equal(f.downloads.store.work('42').music.id,'98');
});

test('a profile-only switch fences a late audio refresh without losing the lease', async t => {
  const f = await fixture(t);
  await f.connect();
  const { client, downloads } = f;
  const before = downloads.store.work('42'), read = downloads.readMediaDetail;
  downloads.readMediaDetail = async (...args) => {
    const detail = await read(...args);
    switchSourceProfile(f);
    return detail;
  };
  const refresh = () => client.call('media/refresh-audio', { id: '42' });
  await assert.rejects(refresh(), { status: 409, code: 'MEDIA_CHANGED' });
  assert.deepEqual(downloads.store.work('42'), before);
  downloads.readMediaDetail = read;
  await refresh();
  assert.equal(downloads.store.work('42').music.id, '98');
});

test('a profile-only switch stops a live preview before the next chunk', async t => {
  const f = await fixture(t);
  const item = mediaList(f.downloads.store.db, '43')[0], lease = new AbortController().signal;
  let first = true;
  f.setRemote(() => new Response(new ReadableStream({
    pull(controller) {
      if (first) {
        first = false;
        return controller.enqueue(png.subarray(0, 8));
      }
      switchSourceProfile(f);
      controller.enqueue(png.subarray(8));
      controller.close();
    }
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'image/png', 'content-length': String(png.length) } }));
  const old = previewRequest(f, item, lease);
  await assert.rejects(old.task, { code: 'MEDIA_CHANGED' });
  assert.deepEqual(Buffer.concat(old.data), png.subarray(0, 8));
  f.setRemote(null);
  const current = previewRequest(f, item, lease);
  await current.task;
  assert.deepEqual(Buffer.concat(current.data), png);
});

test('a profile-only switch revokes unread source bytes at the final HTTPS check', async t => {
  const f = await fixture(t);
  await f.connect();
  const { client, manager } = f, epoch = client.epoch;
  const item = (await client.query('work-detail', { id: '43' })).media[0];
  const url = mediaURL(client.grant.libraryId, item);
  const read = () => manager.protocol(new Request(url), epoch);
  const state = async () => {
    const response = await pinnedMedia(client.config, client.grant, item, {
      head: true, guard: true, signal: client.signal()
    });
    response.resume();
    assert.equal(response.statusCode, 204);
    const stamp = response.headers['x-cangxia-media-state'];
    assert.match(stamp, /^[a-f0-9]{64}$/);
    return stamp;
  };
  const initial = await state();
  const finished = new Promise(resolve => f.server.once('request', (req, res) => res.once('finish', resolve)));
  const old = await read();
  assert.equal(old.status, 200);
  await finished;
  switchSourceProfile(f);
  await assert.rejects(old.body.getReader().read());
  assert.notEqual(await state(), initial);
  assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()), png);
  assert.equal(client.epoch, epoch);
});

test('a profile-only switch drops MIME proof for a seek with the same origin validator', async t => {
  const f = await fixture(t);
  const item = mediaList(f.downloads.store.db, '43')[0], lease = new AbortController().signal;
  let bytes = png, probes = 0;
  f.setRemote(({headers}) => {
    const range = headers.get('range');
    if (range.startsWith('bytes=0-')) probes++;
    const response = originRange(bytes, range);
    response.headers.set('etag','"same-entity"');
    return response;
  });
  const seek = () => previewRequest(f, item, lease, 'bytes=8-12');
  for(let i=0;i<2;i++){
    const old = seek();
    await old.task;
    assert.deepEqual(Buffer.concat(old.data),png.subarray(8,13));
  }
  assert.equal(probes,1);
  switchSourceProfile(f);
  bytes = Buffer.alloc(png.length);
  const changed = seek();
  await assert.rejects(changed.task,{code:'MEDIA_UNAVAILABLE'});
  assert.equal(changed.data.length,0);
  assert.equal(probes,2);
});

test('a profile-only switch invalidates cached source bytes even with the same origin ETag and size', async t => {
  const track = wav(16), f = await fixture(t, { audioBytes: track });
  await f.connect();
  const { client, manager } = f, epoch = client.epoch;
  const { url } = await manager.prepareAudio('42', randomUUID());
  let gets = 0;
  f.server.on('request', req => {
    if (req.method === 'GET' && req.url.startsWith('/v1/media?')) gets++;
  });
  const play = async () => {
    const response = await manager.protocol(new Request(url), epoch);
    assert.equal(response.status, 200);
    assert.doesNotMatch(response.headers.get('etag') ?? '', /fixture|next-profile/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), track);
  };
  await play();
  await play();
  assert.equal(gets, 1);
  switchSourceProfile(f);
  track[44] = 1;
  await play();
  await play();
  assert.equal(gets, 2);
  assert.equal(client.epoch, epoch);
});

test('two viewers can share a refresh without joining the download of the same resource',
  {timeout:15000},async t=>{
    const queued=Promise.withResolvers(),preview=Promise.withResolvers();
    const downloadReady=Promise.withResolvers(),previewReady=Promise.withResolvers();
    const uses=[],received=[];
    const f=await fixture(t,{async readDetail({workId,signal,queueRefresh,verifyPage}){
      const kind=queueRefresh?'queue':'preview';
      uses.push([kind,verifyPage]);
      if(queueRefresh){queued.resolve(signal);await downloadReady.promise;}
      else{preview.resolve(signal);await previewReady.promise;}
      signal.throwIfAborted();
      return {id:workId,type:'images',images:[{index:0,urls:[base+'remote?x-signature='+kind]}]};
    }});
    f.setRemote((_,address)=>{
      const signature=new URL(address).searchParams.get('x-signature');
      if(!signature)return new Response(null,{status:403});
      received.push(signature);
      return new Response(png,{headers:{'Content-Type':'image/png','Content-Length':String(png.length)}});
    });
    f.library.write(db=>f.downloads.enqueue(db,['43'],'missing'));
    const task=f.downloads.run();
    try{
      const owner=await Promise.race([queued.promise,task.then(()=>assert.fail('no queue lookup'))]);
      const item=mediaList(f.downloads.store.db,'43')[0];
      const lease=new AbortController().signal;
      const a=previewRequest(f,item,lease),b=previewRequest(f,item,lease);
      const view=await preview.promise;
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(uses,[['queue','note'],['preview',undefined]]);
      assert.notEqual(owner,view);
      a.res.emit('close');
      await assert.rejects(a.task,{name:'AbortError'});
      assert.ok(!owner.aborted&&!view.aborted);
      previewReady.resolve();
      await b.task;
      assert.deepEqual(Buffer.concat(b.data),png);
      assert.deepEqual(received,['preview']);
      assert.equal(f.downloads.store.resources('43').length,0);
    }finally{
      previewReady.resolve();
      downloadReady.resolve();
      await task;
    }
    assert.deepEqual(uses,[['queue','note'],['preview',undefined]]);
    assert.deepEqual(received,['preview','queue']);
    const image=f.downloads.store.resources('43').find(r=>r.key==='image-0');
    assert.ok(fs.readFileSync(path.join(f.downloads.layout.media,image.relative_path)).equals(png));
  });

for (const change of [
  'pause','peer registration','peer tag','cancel download','rollback',
  'replace','remove','remove and restore','replace media','revoke'
]) {
  test('queue coexistence: preview during a pause of the same work, '+change, {timeout:15000}, async t => {
    const queued = Promise.withResolvers(), viewing = Promise.withResolvers(), release = Promise.withResolvers();
    const lease = new AbortController();
    let fresh = 0, lookups = 0;
    const f = await fixture(t,{async readDetail({workId,signal,queueRefresh}){
      if (queueRefresh) {
        queued.resolve(signal);
        await Promise.race([once(signal,'abort'),release.promise]);
      } else {
        lookups++;
        viewing.resolve(signal);
        await release.promise;
      }
      signal.throwIfAborted();
      return {id:workId,type:'images',images:[{index:0,urls:[base+'remote?x-signature=preview']}]};
    }});
    f.setRemote((_,url) => {
      if (!url.includes('?')) return new Response(null,{status:403});
      fresh++;
      return new Response(png,{headers:{'Content-Type':'image/png','Content-Length':String(png.length)}});
    });
    f.library.write(db => f.downloads.enqueue(db,['43'],'missing'));
    const run = f.downloads.run();
    const owner = await Promise.race([queued.promise,run.then(() => assert.fail('no download lookup'))]);
    const item = mediaList(f.downloads.store.db,'43')[0];
    const preview = previewRequest(f,item,lease.signal);
    try {
      const view = await Promise.race([viewing.promise,preview.task.then(() => assert.fail('no preview lookup'))]);
      f.library.write(db => f.downloads.control(db,{action:'pause',jobId:'43'}));
      await f.downloads.run();
      assert.ok(owner.aborted && !view.aborted);
      assert.equal(f.count().find(job => job.id==='43').state,'paused');
      if (change==='peer registration')
        f.library.write(db => assert.equal(db.prepare("UPDATE archive_assets SET revision=revision+1 WHERE id='41:video'").run().changes,1));
      if (change==='peer tag')
        f.library.write(db => db.exec("INSERT INTO work_tags VALUES('41','updated')"));
      if (change==='cancel download') {
        f.library.write(db => f.downloads.control(db,{action:'cancel',jobId:'43'}));
        await f.downloads.run();
        assert.equal(f.count().find(job => job.id==='43').state,'cancelled');
      }
      const replace = db => db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='43'");
      if (change==='rollback')
        assert.throws(() => f.library.write(db => {
          replace(db);
          throw Error('rollback replacement');
        }),/rollback replacement/);
      if (change==='replace') f.library.write(replace);
      if (change==='remove' || change==='remove and restore') {
        f.library.write(db => db.exec("INSERT INTO removal_batches VALUES('drop','test','records',0,'done',0,'{}'); INSERT INTO removed_work_records VALUES('43','drop')"));
        if (change==='remove and restore')
          f.library.write(db => db.exec("DELETE FROM removed_work_records WHERE work_id='43'"));
      }
      if (change==='replace media') {
        // The source version is identical again by the time the delayed lookup returns.
        f.library.write(db => {
          db.prepare("INSERT INTO media_files VALUES('43:image-0','43','43/image.png',?,?)")
            .run(png.length,createHash('sha256').update(png).digest('hex'));
          db.exec("INSERT INTO archive_assets VALUES('43:image-0','image-0','image','image/png',1)");
        });
        assert.equal(mediaList(f.downloads.store.db,'43')[0].saved,true);
        f.library.write(db => db.exec("DELETE FROM archive_assets WHERE id='43:image-0'; DELETE FROM media_files WHERE id='43:image-0'"));
        assert.deepEqual(mediaList(f.downloads.store.db,'43')[0],item);
      }
      if (change==='revoke') lease.abort();
      const share = ['pause','peer registration','peer tag','cancel download','rollback'].includes(change);
      const second = share ? previewRequest(f,item,lease.signal) : null;
      if (second) await new Promise(resolve=>setImmediate(resolve));
      release.resolve();
      if (second) {
        await Promise.all([preview.task,second.task]);
        assert.equal(lookups,1);
        assert.deepEqual(Buffer.concat(preview.data),png);
        assert.deepEqual(Buffer.concat(second.data),png);
        assert.equal(fresh,2);
      } else {
        await assert.rejects(preview.task,change==='revoke' ? {name:'AbortError'} : {code:'MEDIA_CHANGED'});
        assert.equal(preview.data.length,0);
        assert.equal(fresh,0);
      }
      assert.equal(f.downloads.store.resources('43').length,0);
    } finally {
      release.resolve();
      await Promise.allSettled([run,preview.task]);
    }
  });
}

test('expired preview requests share only the live lookup and cancel independently',async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let lookups=0, fresh=0, old=0, underlying;
  const f=await fixture(t,{
    async readDetail({workId,signal}){
      lookups++;
      underlying=signal;
      entered.resolve();
      await release.promise;
      signal.throwIfAborted();
      return {id:workId,type:'images',images:[{index:0,urls:[base+'remote?x-signature=fresh']}]};
    }
  });
  f.setRemote((_,url)=>{
    if(!url.includes('?')){old++;return new Response(null,{status:403});}
    fresh++;
    return new Response(png,{headers:{'Content-Type':'image/png','Content-Length':String(png.length)}});
  });
  const signal=new AbortController().signal;
  const item=mediaList(f.downloads.store.db,'43')[0];
  const start=(lease=signal)=>previewRequest(f,item,lease);
  const a=start(), b=start();
  await entered.promise;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(old,2);
  assert.equal(lookups,1);
  a.res.emit('close');
  await assert.rejects(a.task,{name:'AbortError'});
  assert.equal(underlying.aborted,false);
  release.resolve();
  await b.task;
  assert.deepEqual(Buffer.concat(b.data),png);
  assert.equal(fresh,1);
  await start().task;
  assert.equal(lookups,2,'no settled result cache');
  await Promise.all([start().task,start(new AbortController().signal).task]);
  assert.equal(lookups,4,'distinct leases must never share');
});

test('closing the last preview cancels its lookup, and work replacement fences a late result',async t=>{
  let entered=Promise.withResolvers(), release=Promise.withResolvers(), underlying;
  const f=await fixture(t,{async readDetail({workId,signal}){
    underlying=signal;
    entered.resolve();
    await release.promise;
    return {id:workId,type:'images',images:[{index:0,urls:[base+'remote?x-signature=fresh']}]};
  }});
  f.setRemote(()=>new Response(null,{status:410}));
  const session={signal:new AbortController().signal,guard(){}};
  function start(){
    const res=new EventEmitter();
    res.destroy=()=>{};
    const item=mediaList(f.downloads.store.db,'43')[0];
    return {res,task:serveMedia({headers:{}},res,{downloads:f.downloads,session,body:{resourceId:item.resourceId,version:item.version}})};
  }
  const cancelled=start();
  await entered.promise;
  cancelled.res.emit('close');
  await assert.rejects(cancelled.task,{name:'AbortError'});
  assert.ok(underlying.aborted);
  release.resolve();
  entered=Promise.withResolvers();
  release=Promise.withResolvers();
  const late=start();
  await entered.promise;
  f.library.write(db=>db.exec("INSERT OR REPLACE INTO works SELECT * FROM works WHERE id='43'"));
  release.resolve();
  await assert.rejects(late.task,{code:'MEDIA_CHANGED'});
});

function interceptRequests(server, intercept) {
  const [serve] = server.listeners('request');
  server.removeListener('request', serve);
  server.on('request', (req, res) => {
    if (!intercept(req, res)) return serve(req, res);
  });
}
// Hold fresh TLS requests before their headers. maxSockets initially
// sees no connected sockets while the pinned handshakes are in progress.
async function busyChecks(t) {
  const f=await fixture(t);
  await f.connect();
  const {server,client,manager}=f;
  const peers=new Set(),ids=[],ready=Promise.withResolvers(),pending=[];
  let hold=true;
  interceptRequests(server,(req,res)=>{
    if(!req.url.startsWith('/v1/media?'))return false;
    if(req.method!=='HEAD'){res.end('ok');return true;}
    res.setHeader('Content-Length',png.length);
    peers.add(req.socket);
    ids.push(Number(new URL(req.url,'https://localhost').searchParams.get('id').split(':')[0]));
    if(hold)pending.push(res);
    else res.end();
    if(pending.length===8)ready.resolve();
    return true;
  });
  const check=(n,signal=client.signal())=>manager.raw({resourceId:n+':cover',version:'1-'+'a'.repeat(64)},
    {head:true,guard:true,signal});
  function send(fail=false){
    hold=false;
    for(const response of pending.splice(0))fail?response.destroy():response.end();
  }
  const wave=(n=8)=>Array.from({length:n},(_,i)=>check(i+1));
  const deny=()=>pending.shift().writeHead(403).end();
  return {...f,check,wave,ready:ready.promise,peers,ids,send,deny};
}

test('HEAD validation bounds fresh handshakes and skips cancelled waiters without blocking card GET or renewal',
  {timeout:15000},async t=>{
    const f=await busyChecks(t);
    const cancel=new AbortController();
    const checks=Promise.allSettled([...f.wave(),f.check(9,cancel.signal),...Array.from({length:11},(_,i)=>f.check(i+10))]);
    await f.ready;
    await f.client.renew();
    const card=await f.manager.raw({resourceId:'1:cover',version:'1-'+'a'.repeat(64)},
      {card:true,signal:f.client.signal()});
    assert.equal(card.statusCode,200);
    card.resume();
    const before=f.ids.length;
    cancel.abort();
    f.send();
    const results=await checks;
    assert.equal(before,8);
    assert.equal(f.ids.includes(9),false);
    assert.equal(results[8].reason?.name,'AbortError');
    assert.ok(results.every((r,i)=>i===8||r.value?.statusCode===200));
    assert.equal(f.ids.length,19);
    assert.ok(f.peers.size<=8);
  });

test('HEAD validation reuses a full viewport, releases idle sockets and rechecks each resource',
  {timeout:15000},async t=>{
    const f=await busyChecks(t);
    const first=Promise.all(f.wave());
    await f.ready;
    f.send();
    await first;
    await new Promise(resolve=>setImmediate(resolve));
    const idle=()=>Object.values(f.manager.pool.agent.freeSockets).flat();
    assert.equal(idle().length,8);
    await Promise.all(f.wave());
    assert.equal(f.ids.length,16);
    assert.equal(f.peers.size,8);
    await new Promise(resolve=>setImmediate(resolve));
    const sockets=idle();
    assert.equal(sockets.length,8);
    const closed=Promise.all(sockets.map(socket=>once(socket,'close')));
    f.server.closeIdleConnections();
    await closed;
    assert.equal(idle().length,0);
    assert.equal((await f.check(20)).statusCode,200);
    assert.equal(f.peers.size,9);
    assert.equal(f.ids.length,17);
    assert.ok(f.client.state().owned);
  });

test('HEAD validation failures release all slots and preserve a renewable lease',
  {timeout:15000},async t=>{
    const f=await busyChecks(t);
    const outcomes=Promise.allSettled(f.wave());
    await f.ready;
    const next=f.check(21);
    f.send(true);
    assert.ok((await outcomes).every(r=>r.status==='rejected'&&r.reason.status===502));
    assert.equal((await next).statusCode,200);
    assert.equal(f.ids.length,9);
    assert.equal(f.client.state().owned,true);
  });

test('HEAD validation rejects a revoked grant before queued checks can reuse a slot',
  {timeout:15000},async t=>{
    const f=await busyChecks(t);
    const results=Promise.allSettled(f.wave(12));
    await f.ready;
    f.deny();
    assert.ok((await results).every(r=>r.status==='rejected'));
    assert.equal(f.client.state().owned,false);
    assert.equal(f.ids.length,8);
  });

test('HEAD validation cancels the entire old pool on release, including queued checks',
  {timeout:15000},async t=>{
    const f=await busyChecks(t);
    const results=Promise.allSettled(f.wave(12));
    await f.ready;
    const before=f.client.epoch;
    await f.client.release();
    assert.ok((await results).every(r=>r.status==='rejected'));
    assert.equal(f.ids.length,8);
    f.send();
    await f.connect();
    assert.notEqual(f.client.epoch,before);
    assert.equal((await f.check(13)).statusCode,200);
    assert.equal(f.peers.size,9);
    assert.equal(f.ids.length,9);
  });

// Hold real TLS responses past the headers. This exposes overlapping
// handshakes that do not count towards an Agent's connected socket limit.
async function busyGrid(t,warm=false){
  const f=await fixture(t);
  const {client,manager,server}=f;
  await f.connect();
  let cached;
  if(warm){
    cached=(await client.query('work-detail',{id:'41'})).mediaCover;
    const res=await manager.protocol(new Request(mediaURL(client.grant.libraryId,cached)+'?card=1'),client.epoch);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),png);
  }
  const events=[],held=new Map();
  interceptRequests(server,(req,res)=>{
    if(!req.url.startsWith('/v1/media?'))return false;
    const id=Number(new URL(req.url,'https://localhost').searchParams.get('id').split(':')[0]);
    if(id>=41){
      if(req.method==='GET')events.push(id);
      return false;
    }
    if(req.method==='HEAD'){res.end();return true;}
    events.push(id);
    if(id===9){req.socket.destroy();return true;}
    if(id>4){res.end('done');return true;}
    held.set(id,res);
    res.writeHead(200,{'content-length':4});
    res.write('d');
    return true;
  });
  const read=(n,signal,extra={})=>manager.raw({resourceId:n+':cover',version:'1-'+'a'.repeat(64)},
    {card:true,signal:signal?AbortSignal.any([signal,client.signal()]):client.signal(),...extra});
  const consume=async res=>{
    let text='';
    for await(const chunk of res)text+=chunk;
    return text;
  };
  const batch=[1,2,3,4].map(n=>read(n));
  return {...f,read,consume,batch,held,events,cached};
}

test('grid transfer limit counts handshakes and open bodies, with ordered cancellation and independent validation',
  {timeout:15000},async t=>{
    const {client,batch,held,events,read,consume}=await busyGrid(t);
    const controller=new AbortController();
    const fifth=read(5,controller.signal).then(consume);
    const cancelled=assert.rejects(fifth,{name:'AbortError'});
    const sixth=read(6).then(consume),seventh=read(7).then(consume);
    const settled=Promise.allSettled([cancelled,sixth,seventh]);
    const bodies=await Promise.all(batch);
    await client.renew();
    assert.equal((await read(10,null,{card:false,head:true})).statusCode,200);
    assert.equal(await consume(await read(11,null,{card:false})),'done');
    controller.abort();
    await cancelled;
    assert.deepEqual(events.slice().sort((a,b)=>a-b),[1,2,3,4,11]);
    held.get(1).end('one');
    assert.equal(await consume(bodies[0]),'done');
    assert.equal(await sixth,'done');
    assert.equal(await seventh,'done');
    assert.deepEqual(events.slice(-2),[6,7]);
    assert.ok((await settled).every(r=>r.status==='fulfilled'));
    for(const res of bodies.slice(1))res.destroy();
    assert.equal(client.state().owned,true);
  });

test('grid transfer limit releases on a broken body and a failed request before headers',
  {timeout:15000},async t=>{
    const {client,batch,held,events,read,consume}=await busyGrid(t);
    const bodies=await Promise.all(batch);
    const lost=assert.rejects(read(9),{status:502});
    const after=read(8).then(consume);
    const both=Promise.allSettled([lost,after]);
    const broken=assert.rejects(consume(bodies[0]));
    held.get(1).destroy();
    await broken;
    await lost;
    assert.equal(await after,'done');
    assert.ok((await both).every(r=>r.status==='fulfilled'));
    assert.deepEqual(events.slice(-2),[9,8]);
    assert.equal(client.state().owned,true);
    for(const res of bodies.slice(1))res.destroy();
  });

test('grid transfer limit drops waiting requests across release and reacquisition',
  {timeout:15000},async t=>{
    const {client,connect,batch,events,read,consume}=await busyGrid(t);
    const bodies=await Promise.all(batch);
    const before=client.epoch;
    const old=Promise.allSettled([read(5),read(6)]);
    await client.release();
    assert.ok((await old).every(r=>r.status==='rejected'));
    await connect();
    assert.notEqual(client.epoch,before);
    assert.equal(await consume(await read(7)),'done');
    assert.deepEqual(events.slice().sort((a,b)=>a-b),[1,2,3,4,7]);
    for(const res of bodies)res.destroy();
  });

test('grid transfer limit allows a cached HEAD, retracts a queued duplicate and rejects a replaced version',
  {timeout:15000},async t=>{
    const {client,manager,library,batch,events,held,consume,cached}=await busyGrid(t,true);
    const bodies=await Promise.all(batch);
    const cover=(await client.query('work-detail',{id:'42'})).mediaCover;
    const read=(item,signal)=>manager.protocol(new Request(mediaURL(client.grant.libraryId,item)+'?card=1',{signal}),client.epoch);
    const cancel=new AbortController();
    const discarded=read(cover,cancel.signal);
    const stale=read(cover);
    const hit=await read(cached);
    assert.deepEqual(Buffer.from(await hit.arrayBuffer()),png);
    assert.equal(events.includes(41),false);
    cancel.abort();
    assert.equal((await discarded).ok,false);
    assert.equal(events.includes(42),false);
    library.write(db=>db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(cover.resourceId));
    held.get(1).end('one');
    assert.equal(await consume(bodies[0]),'done');
    assert.equal((await stale).status,409);
    assert.equal(events.filter(id=>id===42).length,1);
    const next=(await client.query('work-detail',{id:'42'})).mediaCover;
    assert.notEqual(next.version,cover.version);
    assert.deepEqual(Buffer.from(await (await read(next)).arrayBuffer()),png);
    assert.equal(events.filter(id=>id===42).length,2);
    assert.equal(client.state().owned,true);
    for(const res of bodies.slice(1))res.destroy();
  });

test('grid transfer limit frees an unread response on cancellation without aborting another body',
  {timeout:15000},async t=>{
    const {batch,held,read,consume,events,client}=await busyGrid(t);
    const bodies=await Promise.all(batch);
    const pending=read(8).then(consume);
    await client.renew();
    assert.equal(events.includes(8),false);
    bodies[0].destroy();
    assert.equal(await pending,'done');
    for(let i=1;i<bodies.length;i++){
      held.get(i+1).end('one');
      assert.equal(await consume(bodies[i]),'done');
    }
    assert.equal(client.state().owned,true);
  });

test('media socket resets fail concurrent GET and cached HEAD locally when the pinned lease renews', async t => {
  const { client, manager, server, connect } = await fixture(t);
  await connect();
  const epoch = client.epoch;
  const detail = await client.query('work-detail', { id: '41' });
  const read = item => manager.protocol(new Request(mediaURL(client.grant.libraryId, item)), epoch);
  const cover = detail.media.find(item => item.key === 'cover');
  const video = detail.media.find(item => item.key === 'video');
  assert.deepEqual(Buffer.from(await (await read(cover)).arrayBuffer()), png);
  let interrupt = true, renewals = 0;
  const media = [];
  interceptRequests(server, req => {
    if (req.url === '/v1/renew') renewals++;
    if (!interrupt || !req.url.startsWith('/v1/media?')) return false;
    media.push(req);
    if (media.length === 2) {
      interrupt = false;
      for (const request of media) request.socket.destroy();
    }
    return true;
  });
  const failed = await Promise.all([read(cover), read(video)]);
  assert.deepEqual(media.map(req => req.method).sort(), ['GET', 'HEAD']);
  assert.equal(client.state().owned, true, client.state().reason);
  assert.equal(client.epoch, epoch);
  assert.equal(renewals, 1);
  for (const res of failed) {
    assert.equal(res.status, 502);
    assert.equal(res.body, null);
  }
  assert.deepEqual(Buffer.from(await (await read(cover)).arrayBuffer()), png);
  assert.deepEqual(Buffer.from(await (await read(video)).arrayBuffer()), mp4);
});
test('loss of both media and lease connections locks the library', async t => {
  const { client, manager, server, connect } = await fixture(t);
  await connect();
  const work = await client.query('work-detail', { id: '41' });
  const scope = client.signal();
  let renewals = 0;
  interceptRequests(server, req => {
    if (req.url === '/v1/renew') renewals++;
    req.socket.destroy();
    return true;
  });
  const failed = await manager.protocol(new Request(mediaURL(client.grant.libraryId, work.mediaCover)), client.epoch);
  assert.equal(failed.ok, false);
  assert.equal(scope.aborted, true);
  assert.equal(client.state().owned, false);
  assert.equal(renewals, 1);
});
test('media cancellation preserves ownership and pin or access rejections lock immediately', async t => {
  for (const outcome of ['cancel', 'changed pin', 401, 403, 426]) {
    await t.test(String(outcome), async t => {
      const { client, manager, server, connect } = await fixture(t);
      await connect();
      const work = await client.query('work-detail', { id: '41' });
      const controller = new AbortController();
      let connections = 0;
      server.on('connection', () => connections++);
      interceptRequests(server, (req, res) => {
        if (!req.url.startsWith('/v1/media?')) return false;
        if (outcome === 'cancel') controller.abort();
        else res.writeHead(typeof outcome === 'number' ? outcome : 200).end();
        return true;
      });
      if (outcome === 'changed pin') client.config.fingerprint = '00'.repeat(32);
      const request = new Request(mediaURL(client.grant.libraryId, work.mediaCover), { signal: controller.signal });
      assert.equal((await manager.protocol(request, client.epoch)).ok, false);
      assert.equal(client.state().owned, outcome === 'cancel');
      assert.equal(connections, 1, 'no control probe after cancellation or definitive rejection');
    });
  }
});
test('an old media failure cannot share a renewal with or lock the next owner', { timeout: 10000 }, async t => {
  const { client, manager, server, connect } = await fixture(t);
  await connect();
  const work = await client.query('work-detail', { id: '41' });
  const read = () => manager.protocol(new Request(mediaURL(client.grant.libraryId, work.mediaCover)), client.epoch);
  const confirmed = Promise.withResolvers(), deliver = Promise.withResolvers();
  const request = client.request;
  let renewals = 0;
  client.request = async (config, route, body, signal) => {
    const value = await request(config, route, body, signal);
    if (route === 'renew' && ++renewals === 1) {
      confirmed.resolve();
      await deliver.promise;
    }
    return value;
  };
  interceptRequests(server, req => {
    if (!req.url.startsWith('/v1/media?')) return false;
    req.socket.destroy();
    return true;
  });
  const oldFailure = read();
  await Promise.race([confirmed.promise, oldFailure.then(() => assert.fail('old request returned before renewal'))]);
  await client.release();
  await client.acquire();
  const epoch = client.epoch;
  try {
    assert.equal((await read()).status, 502);
    assert.equal(renewals, 2);
  } finally {
    deliver.resolve();
  }
  assert.equal((await oldFailure).ok, false);
  assert.equal(client.epoch, epoch);
  assert.equal(client.state().owned, true);
});
test('poster selection preserves typed cover priority and remote thumbnail fallback', () => {
  const saved = key => ({key, saved:true}), source = key => ({key, saved:false});
  const hd = saved('cover-hd'), cover = saved('cover'), image = saved('image-0');
  const retained = saved('retained-image-fixture'), remoteCover = source('cover');
  const thumbnail = source('thumbnail'), remoteImage = source('image-0');
  assert.equal(displayCover([retained,image,cover,hd]),hd);
  assert.equal(displayCover([retained,image,cover]),cover);
  assert.equal(displayCover([remoteCover,retained,image]),image);
  assert.equal(displayCover([remoteCover,retained]),retained);
  assert.equal(displayCover([remoteImage,thumbnail,remoteCover]),remoteCover);
  assert.equal(displayCover([remoteImage,thumbnail]),thumbnail);
});
test('retained media plays offline only through its current registration and verified file', async t => {
  const f = await fixture(t, {
    interceptAsset: async url => url === base+'offline-cover' ? new Response(null,{status:404}) : null
  });
  const dir = path.join(f.downloads.layout.media, 'retained');
  fs.mkdirSync(dir);
  const file = path.join(dir,'video.mp4');
  fs.writeFileSync(file, mp4);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  f.library.write(db => {
    db.prepare('INSERT INTO works VALUES(?,?,?)').run('99','保留视频','{"type":"video"}');
    db.exec("INSERT INTO removal_batches VALUES('kept','test','records',0,'done',0,'{}'); INSERT INTO removed_work_records VALUES('99','kept')");
    db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('retained-video','99','retained/video.mp4',mp4.length,hash(mp4));
  });
  await f.connect();
  const detail = () => f.client.query('work-detail',{id:'99'});
  const proto = (item, method='GET') => f.manager.protocol(new Request(mediaURL(f.client.grant.libraryId,item),
    {method,headers:{range:'bytes=31-75'}}), f.client.epoch);
  const work = await detail();
  assert.deepEqual(work.recordSources, []);
  assert.equal(work.downloaded, false);
  assert.equal(work.media.length, 1);
  const video = work.media[0];
  assert.equal(video.kind,'video');
  const checks = f.full();
  const response = await proto(video);
  assert.equal(response.status,206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),mp4.subarray(31,76));
  assert.equal((await proto(video,'HEAD')).status,206);
  assert.equal(f.full(),checks+1);
  fs.renameSync(file,file+'.original');
  fs.writeFileSync(file,mp4);
  assert.equal((await proto(video,'HEAD')).status,409);
  f.library.write(db => db.prepare("UPDATE media_files SET relative_path='retained/other.mp4' WHERE id='retained-video'").run());
  assert.equal((await proto(video)).status,409);
  const other = path.join(dir,'other.mp4');
  fs.writeFileSync(other,Buffer.alloc(mp4.length));
  const changed = (await detail()).media[0];
  assert.equal((await proto(changed)).status,409);
  f.library.write(db => db.prepare("UPDATE media_files SET sha256=? WHERE id='retained-video'").run(hash(Buffer.alloc(mp4.length))));
  assert.equal((await proto((await detail()).media[0])).status,409);
  const outside = path.join(f.directory,'video.mp4');
  fs.writeFileSync(outside,mp4);
  fs.symlinkSync(f.directory,path.join(dir,'redirect'),'junction');
  fs.linkSync(file,path.join(dir,'linked.mp4'));
  for (const relative of ['../../../export/video.mp4','retained/redirect/video.mp4','retained/linked.mp4']) {
    f.library.write(db => db.prepare("UPDATE media_files SET relative_path=?,sha256=? WHERE id='retained-video'").run(relative,hash(mp4)));
    assert.equal((await proto((await detail()).media[0])).status,409,relative);
  }
  fs.unlinkSync(path.join(dir,'linked.mp4'));
  fs.unlinkSync(path.join(dir,'redirect'));
  fs.unlinkSync(outside);
  fs.writeFileSync(path.join(dir,'photo.png'),png);
  f.library.write(db => {
    db.prepare("UPDATE media_files SET relative_path='retained/photo.png',size=?,sha256=? WHERE id='retained-video'").run(png.length,hash(png));
    db.prepare("UPDATE works SET body=json_set(body,'$.coverUrls',json_array(?)) WHERE id='99'").run(base+'offline-cover');
  });
  const posterDetail = await detail();
  assert.ok(posterDetail.media.some(m => m.key === 'cover' && !m.saved));
  const photo = posterDetail.media.find(m => m.kind === 'image' && m.saved);
  const page = await f.client.query('list-works',{source:'library'});
  assert.deepEqual(page.items.find(w => w.id === '99').mediaCover,photo);
  assert.deepEqual(posterDetail.mediaCover,photo);
  const preview = await f.manager.protocol(new Request(mediaURL(f.client.grant.libraryId,photo)),f.client.epoch);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),png);
  f.library.write(db => db.prepare("DELETE FROM media_files WHERE id='retained-video'").run());
  assert.deepEqual((await detail()),null);
  assert.equal((await proto(video)).status,409);
});
test('grid fallback is bounded and never accepts a changed input or an unknown size', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-no-encoder-'));
  const cards = createCardPreviews(path.join(tmp, 'absent-python'));
  t.after(() => { cards.close(); fs.rmSync(tmp, {recursive:true,force:true}); });
  const controller = new AbortController();
  let reads = 0;
  const bytes = Buffer.alloc(65536);
  // A header is sufficient to exercise a missing executable; there is no decoder.
  Buffer.from('ffd8ffc0001108050002d0','hex').copy(bytes);
  const item = {resourceId:'1:cover',version:'1-'+createHash('sha256').update(bytes).digest('hex'),
    size:bytes.length, mime:'image/jpeg'};
  const args = {item, edge:480, signal:controller.signal,lease:controller.signal, guard:()=>{},
    handle:{async read(target) {reads++; return {bytesRead:bytes.copy(target)};}}};
  for (const options of [{edge:240},{head:true},{item:{...item, size:9*1024*1024}},
    {item:{...item,mime:'image/avif'}},{item:{...item,retainedRow:{}}}]) {
    assert.equal(await cards.get({...args,...options}),null);
  }
  assert.equal(reads,0);
  bytes[100]++;
  await assert.rejects(cards.get(args), /Source changed/);
  bytes[100]--;
  assert.equal(await cards.get(args),null,'no codec -> original image');
  assert.equal(await cards.get(args),null,'do not repeatedly launch a missing helper');
  assert.equal(reads,2);
  controller.abort();
  await assert.rejects(cards.get(args),{name:'AbortError'});
});
// Hold the return from a real file stat, leaving the file, lease and
// disconnect handling in the HTTPS route unchanged. The replacement must
// finish while that one stale stat is still held.
for(const mode of ['current-release','lead-release'])for(const action of ['cancel','handoff']){
  test(mode+' pinned cover survives '+action+' during an outstanding file check',
    {skip:!process.env.CANGXIA_TEST_COVER_PYTHON,timeout:20000},async t=>{
      const python=process.env.CANGXIA_TEST_COVER_PYTHON;
      const jpeg=execFileSync(python,['-I','-c',
        'import cv2,sys,numpy as np; a=np.random.default_rng(87).integers(0,256,(1280,720,3),dtype=np.uint8);sys.stdout.buffer.write(cv2.imencode(".jpg",a)[1].tobytes())'
      ],{windowsHide:true,maxBuffer:3*1024*1024});
      const {client,connect,downloads,count}=await fixture(t,{coverPython:python,gridJpeg:jpeg});
      await connect();
      const item=(await client.query('work-detail',{id:'41'})).mediaCover;
      assert.ok(item.saved&&item.size===jpeg.length);
      const before=count(),grant=client.grant;
      const codec=await loadCardEncoder(mode);
      const trial=codec.createCardPreviews(python);
      const original=downloads.cardPreviews.get;
      const entered=Promise.withResolvers(),release=Promise.withResolvers(),finished=Promise.withResolvers();
      let held,reads=0,deliveries=0;
      downloads.cardPreviews.get=async options=>{
        const handle=options.handle;
        if(!held){
          held=handle;
          const stat=handle.stat.bind(handle),read=handle.read.bind(handle);
          let checks=0;
          handle.read=(...args)=>{reads++;return read(...args);};
          handle.stat=async(...args)=>{
            const value=await stat(...args);
            if(++checks===(action==='cancel'?1:2)){
              entered.resolve();
              await release.promise;
              finished.resolve();
            }
            return value;
          };
        }
        const result=await trial.get(options);
        if(result?.bytes)deliveries++;
        return result;
      };
      async function read(signal,cardEdge=480){
        const response=await pinnedMedia(client.config,client.grant,item,{signal,cardEdge});
        assert.equal(response.statusCode,200);
        const chunks=[];
        for await(const chunk of response)chunks.push(chunk);
        const bytes=Buffer.concat(chunks);
        if(cardEdge){
          assert.equal(response.headers['content-type'],'image/webp');
          assert.deepEqual(imageDimensions(bytes),{width:270,height:480});
          assert.equal(response.headers.etag,'"'+createHash('sha256').update(bytes).digest('hex')+'"');
        }
        return bytes;
      }
      const abort=new AbortController();
      const stale=read(abort.signal).then(()=>undefined,error=>error);
      try{
        await Promise.race([entered.promise,stale.then(error=>{throw error??Error('delivered before the held stat');})]);
        if(action==='cancel')abort.abort();
        else{
          await client.release();
          await connect();
          assert.notEqual(client.grant.generation,grant.generation);
        }
        assert.equal((await stale)?.code,action==='cancel'?'ABORT_ERR':'ECONNRESET');
        const bytes=await read(AbortSignal.timeout(3500));
        assert.equal(held.fd,-1);
        assert.equal(deliveries,1);
        assert.equal(reads>0,action==='handoff');
        release.resolve();
        await finished.promise;
        await client.renew();
        assert.deepEqual(await read(AbortSignal.timeout(3500)),bytes);
        assert.deepEqual(await read(AbortSignal.timeout(3500),0),jpeg);
        assert.equal(deliveries,2);
        assert.deepEqual(count(),before);
        assert.ok(client.state().owned);
      }finally{
        release.resolve();
        abort.abort();
        await stale;
        downloads.cardPreviews.get=original;
        trial.close();
      }
    });
}

test('NAS grid sizes are optional, versioned, authorized and never replace archived images',
  { skip: !process.env.CANGXIA_TEST_COVER_PYTHON }, async t => {
    const coverPython = process.env.CANGXIA_TEST_COVER_PYTHON;
    // The two cards exercise 1/4 and 1/2 JPEG decoding; detail and export stay full size.
    const gridJpeg = execFileSync(coverPython, ['-I', '-c',
      'import cv2,sys,numpy as np; pixels=np.random.default_rng(83).integers(0,256,(3200,1800,3),dtype=np.uint8); sys.stdout.buffer.write(cv2.imencode(".jpg",pixels,[cv2.IMWRITE_JPEG_QUALITY,78])[1].tobytes())'
    ], {maxBuffer:8*1024*1024,windowsHide:true});
    const {client, connect, manager, library, downloads, count, server} = await fixture(t, {coverPython,gridJpeg});
    await connect();
    const before = count();
    const work = await client.query('work-detail',{id:'41'});
    const item = work.mediaCover;
    assert.equal(item.size,gridJpeg.length);
    const baseUrl = mediaURL(client.grant.libraryId, item);
    const get = (suffix='',headers) => manager.protocol(new Request(baseUrl + suffix,{headers}),client.epoch);
    const bytes = async r => Buffer.from(await r.arrayBuffer());
    let requests = 0;
    server.on('request',req=>{if(req.method==='GET' && req.url.startsWith('/v1/media?')) requests++;});
    // Only a real grid page with a saved, eligible cover may start the codec.
    const warm = downloads.cardPreviews.warm;
    const starts = [];
    downloads.cardPreviews.warm = (...args) => {
      const started = warm(...args);
      if (started) starts.push(args[1]);
      return started;
    };
    await client.query('list-works',{source:'total'});
    await client.listCataloguePage({source:'empty'},randomUUID());
    await client.listCataloguePage({source:'total',filter:{type:'images'}},randomUUID());
    assert.equal(starts.length,0);
    const visible = await client.listCataloguePage({source:'total'},randomUUID());
    assert.ok(visible.ids.includes('41'));
    await client.listCataloguePage({source:'total'},randomUUID());
    assert.equal(starts.length,1);
    assert.equal(requests,0,'warmup must not fetch images');
    const grid = '?card=1&edge=480';
    const [first, same] = await Promise.all([get(grid),get(grid)]);
    assert.deepEqual(await bytes(same),await bytes(first.clone()));
    assert.equal(first.headers.get('content-type'),'image/webp');
    const small = await bytes(first);
    assert.deepEqual(imageDimensions(small),{width:270,height:480});
    assert.ok(small.length < gridJpeg.length);
    assert.deepEqual(await bytes(await get(grid)), small);
    assert.equal(requests,1);
    const variantKey = JSON.stringify([client.grant.libraryId,item.resourceId,item.version,'grid-v1',480]);
    assert.equal(manager.cache.db.prepare('UPDATE objects SET bytes=zeroblob(size) WHERE key=?').run(variantKey).changes,1);
    assert.deepEqual(await bytes(await get(grid)),small);
    assert.equal(requests,2);
    const large = await bytes(await get('?card=1&edge=960'));
    assert.deepEqual(imageDimensions(large),{width:540,height:960});
    assert.deepEqual(await bytes(await get()),gridJpeg);
    assert.deepEqual(await bytes(await get('?card=1&edge=999')),gridJpeg);
    assert.deepEqual(await bytes(await get(grid, {Range:'bytes=0-127'})),gridJpeg.subarray(0,128));
    assert.deepEqual(await bytes(await get(grid+'&reloadCover=1')),gridJpeg);
    assert.deepEqual((await client.query('work-detail',{id:'41'})).mediaCover,item);
    assert.deepEqual(before,count());
    manager.cache.clear(['cover']);
    const parallel = await Promise.all([get(grid), get(grid)]);
    for(const response of parallel) assert.deepEqual(await bytes(response),small);
    // The evicted server proof cannot authorize an old cached variant.
    await client.release();
    assert.equal(starts[0].aborted,true);
    await connect();
    // Reconnecting clears the server's rendition but the desktop still has it.
    // Request the grid size again before falling back to full image transfer.
    const negotiated=[];
    server.on('request',req=>{
      if(req.url.startsWith('/v1/media?')&&req.method==='GET')negotiated.push(req.headers['x-cangxia-card-edge']);
    });
    assert.deepEqual(await bytes(await get(grid)),small);
    assert.deepEqual(negotiated,['480']);
    assert.deepEqual(await bytes(await get(grid)),small);
    assert.deepEqual(negotiated,['480']);
    assert.deepEqual(before,count());
    await client.release();
    await connect();
    downloads.cardPreviews.close();
    await assert.rejects(bytes(await get(grid)));
    assert.equal(manager.cache.get(variantKey),undefined);
    assert.deepEqual(await bytes(await get(grid)),gridJpeg);
    library.write(db=>db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(item.resourceId));
    const stale = await get(grid);
    if (stale.ok) await assert.rejects(stale.arrayBuffer());
    else assert.equal(stale.status,409);
  });

test('grid covers reuse pinned GET connections, validate cache at delivery and reload corrupt bytes', async t => {
  const { server, manager, client, connect, library } = await fixture(t);
  await connect();
  const items = await Promise.all(['41','42'].map(async id =>
    (await client.query('work-detail', {id})).mediaCover));
  const [cover] = items;
  const read = (item, extra = '') => manager.protocol(
    new Request(mediaURL(client.grant.libraryId, item) + '?card=1' + extra), client.epoch);
  const requests = [];
  server.on('request', req => {
    if (req.url.startsWith('/v1/media?')) requests.push({method:req.method, socket:req.socket});
  });
  async function image(item, extra) {
    const response = await read(item, extra);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  }
  for (const item of items) await image(item);
  const gets = requests.filter(r => r.method === 'GET');
  assert.equal(gets.length, 2);
  assert.equal(new Set(gets.map(r => r.socket)).size, 1);
  assert.notEqual(gets[0].socket, requests.find(r => r.method === 'HEAD').socket);
  requests.length = 0;
  const changes = () => manager.cache.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  for (const item of items) await image(item);
  assert.deepEqual(requests.map(r => r.method), ['HEAD', 'HEAD']);
  assert.equal(changes(),before,'hot grid reads do not write cache rows again');

  // A valid cached object must never become a shortcut around a newer NAS version.
  const key = JSON.stringify([client.grant.libraryId, cover.resourceId, cover.version]);
  manager.cache.db.prepare('UPDATE objects SET bytes=zeroblob(size) WHERE key=?').run(key);
  requests.length = 0;
  await image(cover);
  assert.equal(requests.filter(r => r.method === 'GET').length, 1);
  requests.length = 0;
  await image(cover, '&reloadCover=1');
  assert.equal(requests.filter(r => r.method === 'GET').length, 1);
  const delayed = await read(cover);
  library.write(db => db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(cover.resourceId));
  await assert.rejects(delayed.arrayBuffer());
  const revoked = await read(items[1]);
  client.lock();
  await assert.rejects(revoked.arrayBuffer());
});

test('pinned ranges, cache versions, foreign files, release, and selection export through real handlers', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const { client: c, manager: m, downloads: d } = f,
    prior = f.count();
  const detail = (id) => c.query('work-detail', { id });
  let video = (await detail('41')).media.find((x) => x.key === 'video');
  const proto = (item, range, extra = {}) =>
    m.protocol(
      new Request(mediaURL(c.grant.libraryId, item), { ...extra, headers: range ? { Range: range } : {} }),
      c.epoch
    );
  // The desktop clip can fit in one buffer. Independently exercise both
  // directions against the pinned service, including overlap and EOF.
  const full = f.full();
  for (const [range, start, end] of [
    ['bytes=31-75', 31, 75],
    ['bytes=' + (mp4.length - 128) + '-', mp4.length - 128, mp4.length - 1],
    ['bytes=0-63', 0, 63],
    ['bytes=-64', mp4.length - 64, mp4.length - 1]
  ]) {
    const seek = await proto(video, range);
    assert.equal(seek.status, 206);
    assert.equal(seek.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + mp4.length);
    assert.equal(Number(seek.headers.get('content-length')), end - start + 1);
    assert.deepEqual(Buffer.from(await seek.arrayBuffer()), mp4.subarray(start, end + 1));
  }
  const past = await proto(video, 'bytes=' + mp4.length + '-');
  assert.equal(past.status, 416);
  assert.equal(past.headers.get('content-range'), 'bytes */' + mp4.length);
  assert.equal(f.full(), full);
  const image = (await detail('42')).media.find((x) => x.key === 'image-0');
  assert.deepEqual(Buffer.from(await (await proto(image)).arrayBuffer()), png);
  const oldkey = JSON.stringify([c.grant.libraryId, image.resourceId, image.version]);
  assert.ok(m.cache.get(oldkey));
  m.cache.db.prepare('UPDATE objects SET bytes=zeroblob(size) WHERE key=?').run(oldkey);
  const reload = await m.protocol(new Request(mediaURL(c.grant.libraryId, image) + '?reloadCover=1'), c.epoch);
  assert.deepEqual(Buffer.from(await reload.arrayBuffer()), png);
  assert.deepEqual(Buffer.from(await (await proto(image)).arrayBuffer()), png);
  assert.equal((await proto(image, 'bytes=-3')).status, 206);
  f.library.write((db) =>
    db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(image.resourceId)
  );
  const newImage = (await detail('42')).media.find((x) => x.key === 'image-0');
  assert.notEqual(image.version, newImage.version);
  assert.equal((await proto(image)).status, 409);
  assert.equal(
    m.cache.get(JSON.stringify([c.grant.libraryId, newImage.resourceId, newImage.version])),
    undefined
  );
  const album = (await detail('43')).media[0];
  assert.equal(album.saved, false);
  assert.deepEqual(Buffer.from(await (await proto(album)).arrayBuffer()), png);
  const list = await c.query('list-works', { source: 'total' }),
    selection = {
      source: 'total',
      scope: list.scope,
      revision: list.revision,
      all: true,
      ids: ['42'],
      confirmedCount: 2
    };
  fs.writeFileSync(path.join(f.directory, '0001_样本_41.mp4'), 'foreign');
  const plan = m.prepare(f.directory, selection, true);
  assert.equal((await m.start(plan.token, false)).needsConfirmation, true);
  const { id } = await m.start(plan.token, true);
  await m.queue.waitForIdle();
  const batch = m.queue.get(id);
  assert.deepEqual(
    batch.jobs.map((j) => [j.id, j.state]),
    [
      ['41', 'complete'],
      ['43', 'complete']
    ],
    JSON.stringify(m.queue.state())
  );
  assert.deepEqual(fs.readFileSync(path.join(f.directory, '0001_样本_41_2.mp4')), mp4);
  assert.deepEqual(fs.readFileSync(path.join(f.directory, '0001_样本_41_封面.png')), png);
  assert.deepEqual(fs.readFileSync(path.join(f.directory, '0002_样本_43_01.png')), png);
  assert.deepEqual(f.count(), prior);
  const row = d.store.resources('41').find((x) => x.key === 'video'),
    file = path.join(d.layout.media, row.relative_path);
  fs.renameSync(file, file + '.original');
  fs.writeFileSync(file, mp4);
  assert.equal((await proto(video)).status, 409);
  const controller = new AbortController();
  f.setRemote(
    ({ signal }) =>
      new Response(
        new ReadableStream({
          start(ctl) {
            ctl.enqueue(png);
            signal.addEventListener('abort', () => ctl.error(Error('revoked')), { once: true });
          }
        }),
        { headers: { 'content-type': 'image/png' } }
      )
  );
  const res = await pinnedMedia(c.config, c.grant, album, { signal: controller.signal });
  const first = once(res, 'data');
  res.resume();
  await first;
  const closed = once(res, 'close').catch(() => {});
  await c.release();
  await closed;
  assert.equal(res.destroyed, true);
  await f.connect();
  const again = await detail('43');
  assert.equal(again.id, '43');
  controller.abort();
});
test(
  'Windows original UI decodes protected MP4, PNG and WAV and exports the chosen selection',
  { skip: process.platform !== 'win32' || process.env.CANGXIA_DESKTOP_SESSION_TEST !== '1', timeout: 90000 },
  async (t) => {
    const f = await fixture(t,{readDetail:async ({workId})=>({
      id:workId, remoteState:workId==='42'?'available':'unknown',
      music:{id:'98',title:'新版合成配乐'},
      audioSourceHints:{workId,music:{id:'98'},sources:[{kind:'work',urls:[base+'audio']}]}
    })}),
      prior = f.count();
    fs.writeFileSync(path.join(f.downloads.layout.media,'sample.wav'),music);
    f.library.write(db=>{
      db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE id IN ('41','42')");
      db.exec("UPDATE works SET body=json_set(body,'$.sourceStatus',json('{\"state\":\"unknown\"}')) WHERE id='42'");
      db.prepare('INSERT INTO works VALUES(?,?,?)').run('44','仅配乐',JSON.stringify({id:'44',name:'仅配乐',type:'images'}));
      db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run('audio-44','44','sample.wav',music.length,createHash('sha256').update(music).digest('hex'));
    });
    const movie = f.downloads.store.resources('41').find(item=>item.key==='video');
    const file = path.join(f.downloads.layout.media,movie.relative_path);
    const modified = fs.statSync(file,{bigint:true}).mtimeNs;
    assert.deepEqual(fs.readFileSync(file),mp4);
    fs.writeFileSync(path.join(f.root, 'connection.json'), JSON.stringify(f.config));
    const { default: electron } = await import('electron'),
      env = { ...process.env, CANGXIA_MEDIA_FIXTURE: f.root };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.CANGXIA_DEV;
    const ui = spawn(electron, [fileURLToPath(new URL('./media-desktop.mjs', import.meta.url)), '--user-data-dir='+f.root], {
      windowsHide: true,
      env
    });
    t.after(() => ui.kill());
    let output = '';
    for (const s of [ui.stdout, ui.stderr]) s.on('data', (b) => (output += b));
    const [code] = await once(ui, 'exit');
    assert.equal(code, 0, output);
    assert.match(output, /MEDIA_DESKTOP_VERIFIED/);
    assert.deepEqual(fs.readFileSync(file),mp4);
    assert.equal(fs.statSync(file,{bigint:true}).mtimeNs,modified);
    assert.equal(f.downloads.store.resources('41').find(item=>item.key==='video').sha256,movie.sha256);
    assert.equal(f.library.read(db=>db.prepare("SELECT count(*) n FROM command_receipts WHERE json_extract(result,'$.kind')='cover-display' AND json_extract(result,'$.workId')='41'").get().n),2,'one synthetic failure and one actual recovery');
    assert.deepEqual(
      f.count().filter((r) => !r.id.startsWith('audio:')),
      prior
    );
    assert.ok(f.downloads.store.resources('42').some((r) => r.key === 'audio'));
  }
);
test('a paused or cancelled flat transfer releases its input and leaves independently created files alone', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const { client, manager } = f;
  const report = await client.query('list-works', { source: 'total' });
  const selection = {
    source: 'total',
    scope: report.scope,
    revision: report.revision,
    all: false,
    ids: ['43'],
    confirmedCount: 1
  };
  const prior = f.count();
  const enter = () => {
    let seen;
    const waiting = new Promise((r) => (seen = r));
    f.setRemote(
      ({ signal }) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(png.subarray(0, 10));
              seen();
              signal.addEventListener('abort', () => controller.error(Error('stopped')), { once: true });
            }
          }),
          { headers: { 'content-type': 'image/png', 'content-length': String(png.length) } }
        )
    );
    return waiting;
  };
  const waiting = enter();
  const id = (await manager.start(manager.prepare(f.directory, selection, false).token, true)).id;
  await waiting;
  const batch = manager.queue.get(id);
  fs.writeFileSync(path.join(batch.stage, 'user-note'), 'keep');
  manager.queue.pause(id);
  await manager.queue.waitForIdle();
  assert.equal(batch.jobs[0].state, 'waiting');
  f.setRemote(() => new Response(null, { status: 404 }));
  manager.queue.resume(id);
  await manager.queue.waitForIdle();
  assert.equal(batch.jobs[0].state, 'failed');
  const again = enter();
  manager.queue.retry(id);
  await again;
  await manager.queue.cancel(id);
  assert.equal(batch.jobs[0].state, 'canceled');
  assert.deepEqual(fs.readdirSync(batch.stage), ['user-note']);
  await manager.queue.clear(id);
  assert.equal(manager.queue.state().batches.length, 0);
  assert.deepEqual(f.count(), prior);
});
test('replacing the music identity preserves the old archive and previews the new work audio candidate', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const { client: c, manager: m } = f,
    call = (kind, payload) => c.command({ kind, payload, entityVersion: 0, operationId: randomUUID() });
  await call('enqueue-download', { workIds: ['42'], selection: 'audio' });
  await f.downloads.run();
  assert.equal((await c.query('work-detail', { id: '42' })).media.find((a) => a.key === 'audio').saved, true);
  let prepared = await m.prepareAudio('42', randomUUID());
  const first = prepared.url;
  assert.deepEqual(Buffer.from(await (await m.protocol(new Request(first), c.epoch)).arrayBuffer()), music);
  m.release('42', prepared.token);
  assert.equal((await m.protocol(new Request(first), c.epoch)).status, 403);
  await c.call('media/refresh-audio', { id: '42' });
  const detail = await c.query('work-detail', { id: '42' }),
    audio = detail.media.find((a) => a.key === 'audio');
  assert.equal(detail.music.id, '98');
  assert.equal(detail.images.length, 2);
  assert.equal(audio.saved, false);
  assert.equal(audio.versionMismatch, true);
  assert.equal(f.downloads.store.resources('42').filter((a) => a.key === 'audio').length, 1);
  prepared = await m.prepareAudio('42', randomUUID());
  const response = await m.protocol(new Request(prepared.url), c.epoch);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), music);
});
test('cache eviction counts current reservations and keeps pinned bytes until release', async (t) => {
  const f = await fixture(t),
    cache = f.manager.cache,
    unit = 1048576;
  cache.setLimits({ cover: 16 * unit, audio: 16 * unit });
  const fill = (key) => {
    const write = cache.reservation(key, 'cover', 9 * unit, '"etag"', 'image/png');
    assert.ok(write);
    write.append(Buffer.alloc(9 * unit));
    write.commit();
  };
  fill('first');
  const reader = cache.reader('first', { start: 0, end: 9 * unit - 1 }, async () => {}).getReader();
  fill('second');
  assert.ok(cache.get('first'));
  assert.equal(cache.get('second'), undefined);
  await reader.cancel();
  fill('second');
  assert.equal(cache.get('first'), undefined);
  assert.ok(cache.get('second'));
  assert.equal(cache.summary().used.stage, 0);
  cache.clear(['cover']);
  assert.equal(cache.summary().used.cover, 0);
});
test('a live registered stream aborts on revision change and historical SHA proof is reused across seeks', async (t) => {
  const f = await fixture(t, { audioBytes: wav(16 * 1048576) });
  await f.connect();
  const { client: c, downloads: d } = f;
  await c.command({
    kind: 'enqueue-download',
    entityVersion: 0,
    operationId: randomUUID(),
    payload: { workIds: ['42'], selection: 'audio' }
  });
  await d.run();
  const id = '42:audio';
  f.library.write((db) =>
    db
      .prepare("UPDATE file_commits SET body=json_remove(body,'$.registeredChangeNs') WHERE resource_id=?")
      .run(id)
  );
  const detail = await c.query('work-detail', { id: '42' }),
    audio = detail.media.find((m) => m.key === 'audio');
  const before = f.full();
  const get = (range) => pinnedMedia(c.config, c.grant, audio, { range, signal: c.signal() });
  for (const range of ['bytes=40-55', 'bytes=15000-15050']) {
    const res = await get(range);
    assert.equal(res.statusCode, 206);
    for await (const chunk of res) assert.ok(chunk.length);
  }
  assert.equal(f.full() - before, 1);
  const stream = await get();
  stream.pause();
  f.library.write((db) => db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(id));
  let read = 0;
  await assert.rejects(async () => {
    for await (const chunk of stream) read += chunk.length;
  });
  assert.ok(stream.destroyed);
  assert.ok(read < audio.size);
  const denied = await get('bytes=1-3');
  assert.equal(denied.statusCode, 409);
  denied.resume();
});
test('resume exports the rest of the exact representation using a nonzero pinned HTTPS Range', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const { client, manager } = f,
    report = await client.query('list-works', { source: 'total' });
  const selection = {
    source: 'total',
    scope: report.scope,
    revision: report.revision,
    all: false,
    ids: ['43'],
    confirmedCount: 1
  };
  const ranges = [];
  f.setRemote(({ signal, headers }) => {
    const range = new Headers(headers).get('range');
    ranges.push(range);
    if (!range)
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(png.subarray(0, 20));
            signal.addEventListener('abort', () => controller.error(Error('paused')), { once: true });
          }
        }),
        { headers: { 'content-type': 'image/png', 'content-length': String(png.length), etag: '"original"' } }
      );
    assert.equal(range, 'bytes=20-');
    return new Response(png.subarray(20), {
      status: 206,
      headers: {
        'content-type': 'image/png',
        'content-length': String(png.length - 20),
        'content-range': `bytes 20-${png.length - 1}/${png.length}`,
        etag: '"original"'
      }
    });
  });
  const { id } = await manager.start(manager.prepare(f.directory, selection, false).token, true);
  const batch = manager.queue.get(id),
    deadline = Date.now() + 5000;
  while (![...batch.owned.keys()].some((file) => fs.statSync(file).size === 20)) {
    assert.ok(Date.now() < deadline, 'first 20 bytes must reach the Windows stage');
    await new Promise((r) => setTimeout(r, 15));
  }
  manager.queue.pause(id);
  await manager.queue.waitForIdle();
  assert.equal(batch.jobs[0].partial?.size, 20);
  manager.queue.resume(id);
  await manager.queue.waitForIdle();
  assert.deepEqual(ranges, [null, 'bytes=20-']);
  assert.equal(batch.jobs[0].state, 'complete', JSON.stringify(manager.queue.state()));
  assert.deepEqual(fs.readFileSync(path.join(f.directory, '0001_样本_43_01.png')), png);
});
test('an unread cached response revokes on change and a different library cannot reuse its entry', async (t) => {
  const a = await fixture(t),
    b = await fixture(t);
  await a.connect();
  const { client, manager } = a;
  const image = async () =>
    (await client.query('work-detail', { id: '42' })).media.find((x) => x.key === 'image-0');
  const item = await image(),
    old = mediaURL(client.grant.libraryId, item),
    epoch = client.epoch;
  await (await manager.protocol(new Request(old), epoch)).arrayBuffer();
  const cached = await manager.protocol(new Request(old), epoch),
    reader = cached.body.getReader();
  a.library.write((db) =>
    db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(item.resourceId)
  );
  await assert.rejects(reader.closed);
  await client.release();
  await client.connect({ ...b.config, libraryId: null });
  await client.acquire();
  const other = await image();
  assert.equal(
    manager.cache.get(JSON.stringify([client.grant.libraryId, other.resourceId, other.version])),
    undefined
  );
  assert.equal((await manager.protocol(new Request(old), epoch)).status, 403);
  assert.deepEqual(
    Buffer.from(
      await (
        await manager.protocol(new Request(mediaURL(client.grant.libraryId, other)), client.epoch)
      ).arrayBuffer()
    ),
    png
  );
});
test('unconsumed cache misses cannot release buffered bytes after the pinned NAS response finishes and its version changes', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const { client, manager } = f;
  for (const mode of ['whole', 'range', 'lease', 'foreign']) {
    const item = (await client.query('work-detail', { id: '41' })).media.find((m) => m.key === 'video');
    const finished = new Promise((resolve) =>
      f.server.once('request', (req, res) => {
        assert.equal(req.method, 'GET');
        res.once('finish', resolve);
      })
    );
    const response = await manager.protocol(
      new Request(mediaURL(client.grant.libraryId, item), {
        headers: mode === 'range' ? { range: 'bytes=30-74' } : {}
      }),
      client.epoch
    );
    assert.equal(response.status, mode === 'range' ? 206 : 200);
    await finished;
    const row = f.downloads.store.resources('41').find((a) => a.key === 'video');
    const file = path.join(f.downloads.layout.media, row.relative_path);
    if (mode === 'foreign') {
      fs.renameSync(file, file + '.held');
      fs.writeFileSync(file, mp4);
    } else if (mode === 'lease') await client.release();
    else
      f.library.write((db) =>
        db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(item.resourceId)
      );
    try {
      await assert.rejects(response.body.getReader().read());
    } finally {
      if (mode === 'lease') await f.connect();
      if (mode === 'foreign') {
        fs.unlinkSync(file);
        fs.renameSync(file + '.held', file);
      }
    }
  }
});
test('export pages check confirmed versions before the first and after the 64th manifest', async (t) => {
  const f = await fixture(t);
  await f.connect();
  f.library.write((db) => {
    for (let i = 0; i < 64; i++) {
      const id = String(100 + i);
      db.prepare('INSERT INTO works VALUES(?,?,?)').run(
        id,
        'fixture ' + id,
        JSON.stringify({ type: 'images', author: { uid: '42', nickname: '样本' }, images: [] })
      );
      db.prepare("INSERT INTO source_members VALUES('total',?,?,0)").run(id, 3 + i);
    }
  });
  async function confirm() {
    const list = await f.client.query('list-works', { source: 'total' });
    return f.client.command({
      kind: 'catalogue-action',
      entityVersion: 0,
      operationId: randomUUID(),
      payload: {
        action: 'flat-download',
        selection: {
          source: 'total',
          scope: list.scope,
          revision: list.revision,
          all: true,
          ids: [],
          confirmedCount: list.total
        }
      }
    });
  }
  const get = (r, offset) => f.client.query('export-page', { token: r.token, offset });
  let receipt = await confirm();
  assert.equal(receipt.count, 67);
  f.library.write((db) => db.prepare("UPDATE works SET title='updated' WHERE id='163'").run());
  await assert.rejects(get(receipt, 0), /重新确认/);
  receipt = await confirm();
  assert.equal((await get(receipt, 0)).length, 64);
  f.library.write((db) => db.exec("INSERT INTO work_tags VALUES('41','fresh')"));
  await assert.rejects(get(receipt, 64), /重新确认/);
  receipt = await confirm();
  f.library.write((db) => db.exec("UPDATE archive_assets SET revision=revision+1 WHERE id='41:video'"));
  await assert.rejects(get(receipt, 0), /重新确认/);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});
for (const count of [3,12]) test('album detail and flat export retain numeric order with missing source positions, count '+count, async (t) => {
  const f = await fixture(t);
  await f.connect();
  const keys=Array.from({length:count},(_,index)=>'image-'+index);
  // Omit the first registered image from the source, and reverse the rest.
  const images=Array.from({length:count-1},(_,i)=>({
    index:count-1-i, urls:[base+'img'+(count-1-i)]
  }));
  f.library.write((db) =>
    db.prepare("UPDATE works SET body=json_set(body,'$.images',json(?)) WHERE id='42'").run(JSON.stringify(images))
  );
  const detail = await f.client.query('work-detail', { id: '42' });
  assert.deepEqual(
    detail.media.filter((a) => a.key.startsWith('image-')).map((a) => a.key),
    keys
  );
  const list = await f.client.query('list-works', { source: 'total' });
  const selection = {
    source: 'total',
    scope: list.scope,
    revision: list.revision,
    all: false,
    ids: ['42'],
    confirmedCount: 1
  };
  const { id } = await f.manager.start(f.manager.prepare(f.directory, selection, false).token, true);
  await f.manager.queue.waitForIdle();
  const job = f.manager.queue.get(id).jobs[0];
  assert.equal(job.state, 'complete', job.message);
  assert.deepEqual(
    job.targets.map((t) => t.key),
    keys
  );
  assert.deepEqual(
    [...job.results.values()].map((r) => path.basename(r.file)),
    keys.map((_,i)=>'0001_样本_42_'+String(i+1).padStart(2,'0')+'.png')
  );
});
test('lowered cache budget is enforced on final reader release without another cache request', async (t) => {
  const f = await fixture(t),
    cache = f.manager.cache,
    unit = 1048576;
  const pin = (key) => {
    const w = cache.reservation(key, 'cover', 9 * unit, '"etag"', 'image/png');
    w.append(Buffer.alloc(9 * unit));
    w.commit();
    return cache.reader(key, { start: 0, end: 9 * unit - 1 }, async () => {}).getReader();
  };
  const first = pin('a'),
    second = pin('b');
  cache.setLimits({ audio: 16 * unit, cover: 16 * unit });
  assert.equal(cache.summary().used.cover, 18 * unit);
  await first.cancel();
  assert.equal(cache.summary().used.cover, 9 * unit);
  await second.cancel();
});
async function contents(res) {
  const chunks = [];
  for await (const b of res) chunks.push(b);
  return Buffer.concat(chunks);
}
test('octet-stream WAV and MP4 use checked signatures, fallback candidates and a bounded independent seek prefix', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const visits = [];
  f.library.write((db) => {
    db.prepare("UPDATE works SET body=? WHERE id='43'").run(
      JSON.stringify({
        type: 'video',
        author: { uid: '42' },
        videoUrls: [base + 'remote-vbad', base + 'remote-vgood']
      })
    );
    db.prepare('UPDATE source_audio_hints SET body=? WHERE work_id=?').run(
      JSON.stringify({
        music: { id: '77' },
        sources: [{ kind: 'music', urls: [base + 'remote-abad', base + 'remote-agood'] }]
      }),
      '42'
    );
  });
  f.setRemote(({ headers }, url) => {
    const range = new Headers(headers).get('range');
    visits.push([url.slice(base.length), range]);
    const buf = url.endsWith('bad')
      ? Buffer.from('<html>missing media</html>')
      : url.includes('-v')
        ? mp4
        : music;
    if (url.endsWith('bad'))
      return new Response(buf, { headers: { 'content-type': 'application/octet-stream' } });
    const part = parseRange(range, buf.length);
    return new Response(buf.subarray(part.start, part.end + 1), {
      status: part.status,
      headers: {
        etag: '"asset"',
        'content-type': 'application/octet-stream',
        'content-length': String(part.length),
        ...(part.status === 206 ? { 'content-range': `bytes ${part.start}-${part.end}/${buf.length}` } : {})
      }
    });
  });
  for (const [id, key, bytes, mime] of [
    ['43', 'video', mp4, 'video/mp4'],
    ['42', 'audio', music, 'audio/wav']
  ]) {
    const work = await f.client.query('work-detail', { id }),
      item = work.media.find((m) => m.key === key);
    let res = await pinnedMedia(f.client.config, f.client.grant, item, {
      range: 'bytes=100-110',
      signal: f.client.signal()
    });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['content-type'], mime);
    assert.deepEqual(await contents(res), bytes.subarray(100, 111));
    res = await pinnedMedia(f.client.config, f.client.grant, item, { signal: f.client.signal() });
    assert.deepEqual(await contents(res), bytes);
  }
  assert.ok(visits.some(([url, range]) => url === 'remote-vgood' && range === 'bytes=0-127'));
  assert.ok(visits.some(([url, range]) => url === 'remote-agood' && range === 'bytes=0-127'));
  f.setRemote(() => new Response('<html>wrong</html>', { headers: { 'content-type': 'video/mp4' } }));
  const item = (await f.client.query('work-detail', { id: '43' })).media.find((m) => m.key === 'video');
  const denied = await pinnedMedia(f.client.config, f.client.grant, item, { signal: f.client.signal() });
  assert.equal(denied.statusCode, 404);
  denied.resume();
});
test('many remote chunks share a parsed work until a committed source identity change interrupts the live stream', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const setHints = (name) =>
    f.library.write((db) =>
      db
        .prepare('UPDATE source_audio_hints SET body=? WHERE work_id=?')
        .run(JSON.stringify({ music: { id: '77' }, sources: [{ kind: 'music', urls: [base + name] }] }), '42')
    );
  setHints('remote-stream');
  let lookups = 0,
    iterations = 0;
  const original = f.downloads.store.work;
  f.downloads.store.work = (id) => {
    lookups++;
    return original(id);
  };
  const bytes = wav(512 * 1024);
  f.setRemote(({ signal }) => {
    let pos = 0;
    return new Response(
      new ReadableStream({
        async pull(controller) {
          await new Promise((r) => setTimeout(r, 2));
          if (signal.aborted) return controller.error(Error('aborted'));
          if (pos === bytes.length) return controller.close();
          const end = Math.min(pos + 1024, bytes.length);
          controller.enqueue(bytes.subarray(pos, end));
          pos = end;
          iterations++;
          if (iterations === 35) setHints('different');
        }
      }),
      { headers: { 'content-type': 'audio/wav', 'content-length': String(bytes.length) } }
    );
  });
  const item = (await f.client.query('work-detail', { id: '42' })).media.find((m) => m.key === 'audio');
  const response = await pinnedMedia(f.client.config, f.client.grant, item, { signal: f.client.signal() });
  assert.equal(response.statusCode, 200);
  await assert.rejects(contents(response));
  assert.ok(iterations >= 35);
  assert.ok(lookups <= 3, `expected reuse across ${iterations} chunks, observed ${lookups} decoded works`);
});
test('generic ISO audio and untagged or weakly tagged byte seeks retain the real track and reject conflicting evidence', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const bytes = fs.readFileSync(new URL('./fixtures/generic-audio.m4a', import.meta.url));
  assert.equal(bytes.toString('ascii', 8, 12), 'isom');
  f.library.write((db) =>
    db.prepare('UPDATE source_audio_hints SET body=? WHERE work_id=?').run(
      JSON.stringify({
        music: { id: '77' },
        sources: [{ kind: 'music', urls: [base + 'remote-iso'] }]
      }),
      '42'
    )
  );
  const item = (await f.client.query('work-detail', { id: '42' })).media.find((m) => m.key === 'audio');
  let buffer = bytes,
    mime = 'audio/mp4',
    tag = null,
    conflict = false;
  f.setRemote(({ headers }) => {
    const range = new Headers(headers).get('range'),
      r = parseRange(range, buffer.length);
    return new Response(buffer.subarray(r.start, r.end + 1), {
      status: r.status,
      headers: {
        'content-type': mime,
        'content-length': String(r.length),
        ...(tag ? { etag: conflict && r.start === 0 ? 'W/"different"' : tag } : {}),
        ...(r.status === 206 ? { 'content-range': `bytes ${r.start}-${r.end}/${buffer.length}` } : {})
      }
    });
  });
  const get = (range) =>
    pinnedMedia(f.client.config, f.client.grant, item, { range, signal: f.client.signal() });
  let res = await get();
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'audio/mp4');
  assert.deepEqual(await contents(res), bytes);
  mime = 'application/octet-stream';
  for (tag of [null, 'W/"track"', '"track"']) {
    res = await get('bytes=400-464');
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['content-type'], 'audio/mp4');
    assert.deepEqual(await contents(res), bytes.subarray(400, 465));
  }
  tag = null;
  res = await get('bytes=0-127');
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-type'], 'audio/mp4');
  assert.deepEqual(await contents(res), bytes.subarray(0, 128));
  tag = 'W/"track"';
  conflict = true;
  res = await get('bytes=400-464');
  assert.equal(res.statusCode, 404);
  res.resume();
  conflict = false;
  mime = 'audio/mp4';
  tag = null;
  buffer = mp4;
  res = await get();
  assert.equal(res.statusCode, 404);
  res.resume();
  buffer = Buffer.from('<html>invalid</html>');
  res = await get();
  assert.equal(res.statusCode, 404);
  res.resume();
});
test('large select-all confirmation leaves descriptor reads to bounded pages and allows heartbeat within the command budget', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const add = 5000;
  f.library.write((db) => {
    const put = db.prepare('INSERT INTO works VALUES(?,?,?)'),
      member = db.prepare("INSERT INTO source_members VALUES('total',?,?,0)");
    const work = JSON.stringify({
      type: 'images',
      author: { uid: '42', nickname: '样本' },
      images: Array.from({ length: 18 }, (_, index) => ({ index, urls: [base + 'image' + index] }))
    });
    for (let i = 0; i < add; i++) {
      const id = String(1000 + i);
      put.run(id, '图集' + id, work);
      member.run(id, i + 3);
    }
  });
  const list = await f.client.query('list-works', { source: 'total' }),
    start = performance.now();
  const [receipt] = await Promise.all([
    f.client.command({
      kind: 'catalogue-action',
      entityVersion: 0,
      operationId: randomUUID(),
      payload: {
        action: 'flat-download',
        selection: {
          source: 'total',
          scope: list.scope,
          revision: list.revision,
          all: true,
          ids: ['43'],
          confirmedCount: list.total - 1
        }
      }
    }),
    f.client.renew()
  ]);
  const elapsed = Math.round(performance.now() - start);
  assert.ok(elapsed < 4500, `command and renewal took ${elapsed} ms`);
  t.diagnostic(`${receipt.count} works confirmed plus concurrent renewal in ${elapsed} ms`);
  const page = await f.client.query('export-page', { token: receipt.token, offset: 64 });
  assert.equal(page.length, 64);
  assert.equal(page[0].id, '1062');
  assert.equal(page.at(-1).id, '1125');
  f.library.write((db) => db.exec("UPDATE archive_assets SET revision=revision+1 WHERE id='41:video'"));
  await assert.rejects(f.client.query('export-page', { token: receipt.token, offset: 128 }), /重新确认/);
});
test('after a pause a changed export scope stops the remaining batch and retains already published files', async (t) => {
  const f = await fixture(t);
  await f.connect();
  let started;
  const entered = new Promise((r) => (started = r));
  f.setRemote(
    ({ signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(png.subarray(0, 20));
            started();
            signal.addEventListener('abort', () => controller.error(Error('paused')), { once: true });
          }
        }),
        { headers: { 'content-type': 'image/png', 'content-length': String(png.length), etag: '"prefix"' } }
      )
  );
  const list = await f.client.query('list-works', { source: 'total' }),
    selection = {
      source: 'total',
      scope: list.scope,
      revision: list.revision,
      all: false,
      ids: ['41', '43'],
      confirmedCount: 2
    };
  const { id } = await f.manager.start(f.manager.prepare(f.directory, selection, false).token, true);
  await entered;
  const batch = f.manager.queue.get(id);
  f.manager.queue.pause(id);
  await f.manager.queue.waitForIdle();
  assert.equal(batch.jobs[0].state, 'complete');
  f.library.write((db) => db.exec("INSERT INTO work_tags VALUES('43','changed')"));
  f.manager.queue.resume(id);
  await f.manager.queue.waitForIdle();
  assert.match(batch.stale, /重新确认/);
  assert.equal(batch.jobs[1].state, 'failed');
  assert.throws(() => f.manager.queue.retry(id), /重新确认/);
  assert.equal(fs.readdirSync(f.directory).filter((n) => n.endsWith('.mp4') || n.endsWith('.png')).length, 1);
});
test('large cached, streamed and unknown-length playback bounds authorization checks by elapsed time and reuses pinned TLS', async (t) => {
  const bytes = wav(8 * 1048576),
    f = await fixture(t, { audioBytes: bytes });
  await f.connect();
  await f.client.command({
    kind: 'enqueue-download',
    entityVersion: 0,
    operationId: randomUUID(),
    payload: { workIds: ['42'], selection: 'audio' }
  });
  await f.downloads.run();
  const sockets = new Set();
  let checks = 0;
  f.server.on('request', (req) => {
    if (req.headers['x-cangxia-media-check']) {
      checks++;
      sockets.add(req.socket);
    }
  });
  async function measure(url, name, pause) {
    const initial = checks,
      start = performance.now(),
      res = await f.manager.protocol(new Request(url), f.client.epoch);
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    let size = 0,
      chunks = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      size += r.value.length;
      chunks++;
      if (pause && chunks === 1) await new Promise((r) => setTimeout(r, 850));
    }
    assert.equal(size, bytes.length);
    const count = checks - initial,
      duration = performance.now() - start;
    assert.ok(count <= Math.ceil(duration / 500) + 3, `${name}: ${chunks} chunks required ${count} checks`);
    assert.ok(chunks > count);
    t.diagnostic(
      `${name}: ${chunks} renderer blocks, ${count} authorization requests in ${Math.round(duration)} ms`
    );
  }
  const prepared = await f.manager.prepareAudio('42', randomUUID());
  await measure(prepared.url, 'NAS archive', true);
  await measure(prepared.url, 'Windows cache', true);
  assert.equal(sockets.size, 1, 'archive and cache playback reuse the same pinned check socket');
  const paused = (await f.manager.protocol(new Request(prepared.url), f.client.epoch)).body.getReader();
  await paused.read();
  await new Promise((r) => setTimeout(r, 850));
  f.library.write((db) => db.exec("UPDATE archive_assets SET revision=revision+1 WHERE id='42:audio'"));
  await assert.rejects(
    paused.read(),
    'a resumed buffered reader must revalidate even just after the idle monitor checked'
  );

  f.library.write((db) => {
    db.prepare("UPDATE works SET body=json_set(body,'$.music.id','88') WHERE id='42'").run();
    db.prepare('UPDATE source_audio_hints SET body=? WHERE work_id=?').run(
      JSON.stringify({
        music: { id: '88' },
        sources: [{ kind: 'music', urls: [base + 'remote-no-length'] }]
      }),
      '42'
    );
  });
  f.setRemote(() => {
    let pos = 0;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (pos === bytes.length) return controller.close();
          const end = Math.min(bytes.length, pos + 8192);
          controller.enqueue(bytes.subarray(pos, end));
          pos = end;
        }
      }),
      { headers: { 'content-type': 'audio/wav' } }
    );
  });
  const remote = await f.manager.prepareAudio('42', randomUUID());
  // Revoking the preceding reader can retire its in-flight socket. Measure reuse on the next reader independently.
  sockets.clear();
  await measure(remote.url, 'unknown-length source', true);
  assert.equal(sockets.size, 1, 'unknown-length playback reuses its pinned TLS check socket');
});
test('an anonymous untagged octet-stream short seek derives the type and returned bytes from one bounded reply', async (t) => {
  const f = await fixture(t);
  await f.connect();
  f.library.write((db) =>
    db
      .prepare("UPDATE works SET body=? WHERE id='43'")
      .run(JSON.stringify({ type: 'video', author: { uid: '42' }, videoUrls: [base + 'remote-anonymous'] }))
  );
  const ranges = [];
  f.setRemote(({ headers }) => {
    const range = new Headers(headers).get('range');
    ranges.push(range);
    const part = parseRange(range, mp4.length);
    return new Response(part.start ? Buffer.alloc(part.length, 0) : mp4.subarray(part.start, part.end + 1), {
      status: 206,
      headers: {
        'content-type': 'application/octet-stream',
        'content-range': `bytes ${part.start}-${part.end}/${mp4.length}`,
        'content-length': String(part.length)
      }
    });
  });
  const item = (await f.client.query('work-detail', { id: '43' })).media.find((m) => m.key === 'video');
  const res = await pinnedMedia(f.client.config, f.client.grant, item, {
    range: 'bytes=400-464',
    signal: f.client.signal()
  });
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-type'], 'video/mp4');
  assert.deepEqual(await contents(res), mp4.subarray(400, 465));
  assert.deepEqual(ranges, ['bytes=400-464', 'bytes=0-' + (mp4.length - 1)]);
});
function fragmentedMovie() {
  const seed = fs.readFileSync(new URL('./fixtures/synthetic-fragment.mp4', import.meta.url));
  const start = seed.indexOf('moof') - 4,
    end = seed.indexOf('mfra') - 4;
  const fragment = seed.subarray(start, end),
    sequence = fragment.indexOf('mfhd') + 8,
    time = fragment.indexOf('tfdt') + 8;
  const pieces = [seed.subarray(0, start)];
  for (let i = 0; i < 600; i++) {
    const copy = Buffer.from(fragment);
    copy.writeUInt32BE(i + 1, sequence);
    copy.writeBigUInt64BE(BigInt(125 * i), time);
    pieces.push(copy);
  }
  return Buffer.concat(pieces);
}
function originRange(bytes, range, type = 'application/octet-stream') {
  const part = parseRange(range, bytes.length);
  return new Response(bytes.subarray(part.start, part.end + 1), {
    status: part.status,
    headers: {
      'content-type': type,
      'content-length': String(part.length),
      ...(part.status === 206 ? { 'content-range': `bytes ${part.start}-${part.end}/${bytes.length}` } : {})
    }
  });
}
function multipartBytes(bytes, start, boundary, reportedStart = start) {
  const total = bytes.length;
  return Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Range: bytes 0-8191/${total}\r\n\r\n`),
    bytes.subarray(0, 8192),
    Buffer.from(
      `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes ${reportedStart}-${total - 1}/${total}\r\n\r\n`
    ),
    bytes.subarray(start),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);
}
async function unarchivedVideo(f, paths) {
  f.library.write((db) =>
    db.prepare("UPDATE works SET body=? WHERE id='43'").run(
      JSON.stringify({
        type: 'video',
        author: { uid: '42' },
        videoUrls: paths.map((p) => base + p)
      })
    )
  );
  return (await f.client.query('work-detail', { id: '43' })).media.find((m) => m.key === 'video');
}
test('a fully checked moov identifies fragmented generic audio and skips an audio-only video candidate', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const audio = fs.readFileSync(new URL('./fixtures/fragmented-generic-audio.m4a', import.meta.url));
  assert.ok(audio.toString('latin1').split('moof').length > 128);
  f.library.write((db) =>
    db.prepare('UPDATE source_audio_hints SET body=? WHERE work_id=?').run(
      JSON.stringify({
        music: { id: '77' },
        sources: [{ kind: 'music', urls: [base + 'remote-fragment-audio'] }]
      }),
      '42'
    )
  );
  const calls = [];
  f.setRemote(({ headers }, url) => {
    const range = new Headers(headers).get('range');
    calls.push([url, range]);
    return originRange(url.endsWith('-audio') ? audio : mp4, range);
  });
  const music = (await f.client.query('work-detail', { id: '42' })).media.find((m) => m.key === 'audio');
  const get = (item, range) =>
    pinnedMedia(f.client.config, f.client.grant, item, { range, signal: f.client.signal() });
  let r = await get(music);
  assert.equal(r.headers['content-type'], 'audio/mp4');
  assert.deepEqual(await contents(r), audio);
  assert.deepEqual(
    calls,
    [[base + 'remote-fragment-audio', null]],
    'sample fragments are not worth fetching to classify the track'
  );
  calls.length = 0;
  const video = await unarchivedVideo(f, ['remote-fragment-audio', 'remote-real-video']);
  r = await get(video);
  assert.equal(r.headers['content-type'], 'video/mp4');
  assert.deepEqual(await contents(r), mp4);
  assert.deepEqual(
    calls.map((c) => c[0]),
    [base + 'remote-fragment-audio', base + 'remote-real-video']
  );
  r = await get(await unarchivedVideo(f, ['remote-fragment-audio']));
  assert.equal(r.statusCode, 404);
  r.resume();
});
test('an open-ended anonymous seek streams an authoritative multi-megabyte suffix before the origin finishes', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const bytes = fragmentedMovie();
  assert.ok(bytes.length > 2 * 1048576);
  const item = await unarchivedVideo(f, ['remote-normal-seek']),
    ranges = [];
  let release,
    used = 0;
  const pause = new Promise((r) => (release = r));
  t.after(release);
  f.setRemote(({ headers, signal }) => {
    const range = new Headers(headers).get('range'),
      part = parseRange(range, bytes.length);
    ranges.push(range);
    let at = part.start;
    return new Response(
      new ReadableStream({
        async pull(controller) {
          if (!part.start && at >= 16384) await pause;
          if (signal.aborted) return controller.error(Error('aborted'));
          if (at > part.end) return controller.close();
          const end = Math.min(part.end + 1, at + 8192);
          controller.enqueue(part.start ? Buffer.alloc(end - at) : bytes.subarray(at, end));
          if (!part.start) used += end - at;
          at = end;
        }
      }),
      {
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(part.length),
          'content-range': `bytes ${part.start}-${part.end}/${bytes.length}`
        }
      }
    );
  });
  const signal = AbortSignal.any([f.client.signal(), AbortSignal.timeout(8000)]);
  try {
    const res = await pinnedMedia(f.client.config, f.client.grant, item, { range: 'bytes=1024-', signal });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['content-range'], `bytes 1024-${bytes.length - 1}/${bytes.length}`);
    assert.equal(Number(res.headers['content-length']), bytes.length - 1024);
    assert.equal(res.headers['content-type'], 'video/mp4');
    const read = res[Symbol.asyncIterator](),
      first = await read.next();
    assert.equal(first.done, false);
    assert.ok(used <= 16384, 'the first output must not wait for or accumulate the entire suffix');
    release();
    const chunks = [first.value];
    for await (const chunk of read) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), bytes.subarray(1024));
    assert.deepEqual(ranges, ['bytes=1024-', 'bytes=0-' + (bytes.length - 1)]);
  } finally {
    release();
  }
});
test('a distant anonymous 206 needs one sparse multipart reply even when the source attests the URL and logical ID', async (t) => {
  const bytes = fragmentedMovie(),
    start = bytes.length - 90000,
    total = bytes.length;
  let mode = 'multipart',
    refreshes = 0;
  const f = await fixture(t, {
    readDetail: async ({ workId }) => {
      refreshes++;
      return {
        id: workId,
        type: 'video',
        videoUrls: [base + 'remote-distant'],
        mediaQuality: { identities: { video: 'origin-object-id' } }
      };
    }
  });
  await f.connect();
  const item = await unarchivedVideo(f, ['remote-distant']),
    ranges = [];
  f.setRemote(({ headers }) => {
    const range = new Headers(headers).get('range');
    ranges.push(range);
    if (range.includes(',')) {
      if (mode !== 'multipart' && mode !== 'bad-header') return new Response(null, { status: 416 });
      const boundary = 'controlled-boundary',
        body = multipartBytes(bytes, start, boundary, mode === 'bad-header' ? start + 1 : start);
      let pos = 0;
      return new Response(
        new ReadableStream({
          pull(c) {
            if (pos === body.length) return c.close();
            const end = Math.min(body.length, pos + 103);
            c.enqueue(body.subarray(pos, end));
            pos = end;
          }
        }),
        {
          status: 206,
          headers: {
            'content-type': 'multipart/byteranges; boundary="' + boundary + '"',
            'content-length': String(body.length)
          }
        }
      );
    }
    const payload = mode === 'multipart' && range.startsWith('bytes=' + start) ? Buffer.alloc(total) : bytes;
    return originRange(payload, range);
  });
  const get = () =>
    pinnedMedia(f.client.config, f.client.grant, item, {
      range: 'bytes=' + start + '-',
      signal: f.client.signal()
    });
  let res = await get();
  assert.equal(res.statusCode, 206);
  assert.deepEqual(await contents(res), bytes.subarray(start));
  assert.equal(refreshes, 0);
  assert.deepEqual(ranges, ['bytes=' + start + '-', `bytes=0-8191,${start}-${total - 1}`]);
  mode = 'bad-header';
  res = await get();
  assert.equal(res.statusCode, 404);
  res.resume();
  assert.equal(refreshes, 0);
  mode = 'single-range';
  ranges.length = 0;
  res = await get();
  assert.equal(res.statusCode, 404);
  res.resume();
  assert.deepEqual(ranges, ['bytes=' + start + '-', `bytes=0-8191,${start}-${total - 1}`]);
});
function delayedIndex(name, indexOffset, total) {
  const seed = fs.readFileSync(new URL('./fixtures/' + name, import.meta.url));
  const head = seed.readUInt32BE(0),
    padding = free(indexOffset - head);
  assert.equal(seed.toString('ascii', head + 4, head + 8), 'moov');
  return Buffer.concat([
    seed.subarray(0, head),
    padding,
    seed.subarray(head),
    free(total - seed.length - padding.length)
  ]);
}
function free(size) {
  const box = Buffer.alloc(size);
  box.writeUInt32BE(size);
  box.write('free', 4);
  return box;
}
test('generic MP4 track reads beyond the selected response prefix require a representation validator', async (t) => {
  const indexOffset = 12 * 1024,
    total = 128 * 1024,
    distant = 96 * 1024;
  const audio = delayedIndex('fragmented-generic-audio.m4a', indexOffset, total),
    video = delayedIndex('synthetic-fragment.mp4', indexOffset, total);
  const f = await fixture(t);
  await f.connect();
  const item = await unarchivedVideo(f, ['remote-delayed-index']),
    ranges = [];
  let stable = false;
  f.setRemote(({ headers }) => {
    const range = new Headers(headers).get('range');
    ranges.push(range);
    if (range?.includes(',')) {
      return new Response(multipartBytes(audio, distant, 'mixed'), {
        status: 206,
        headers: { 'content-type': 'multipart/byteranges; boundary=mixed' }
      });
    }
    const source = stable || parseRange(range, total).start === indexOffset ? video : audio;
    const reply = originRange(source, range);
    if (stable) reply.headers.set('etag', '"fixed-video"');
    return reply;
  });
  const get = (range) =>
    pinnedMedia(f.client.config, f.client.grant, item, { range, signal: f.client.signal() });
  for (const start of [null, 1024, distant]) {
    ranges.length = 0;
    const range = start === null ? null : `bytes=${start}-`;
    const res = await get(range);
    assert.equal(res.statusCode, 404);
    res.resume();
    const expected = [range];
    if (start === 1024) expected.push('bytes=0-' + (total - 1));
    if (start === distant) expected.push(`bytes=0-8191,${distant}-${total - 1}`);
    assert.deepEqual(ranges, expected);
  }
  stable = true;
  ranges.length = 0;
  const res = await get(`bytes=${distant}-`);
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-type'], 'video/mp4');
  assert.deepEqual(await contents(res), video.subarray(distant));
  assert.ok(ranges.includes(`bytes=${indexOffset}-${indexOffset + 8191}`));
});

test('one music ID and URL cannot bind a different equal-length MP4 track index to the selected bytes', async (t) => {
  const total = 128 * 1024,
    indexOffset = 12 * 1024,
    distant = 96 * 1024;
  const audio = delayedIndex('fragmented-generic-audio.m4a', indexOffset, total),
    video = delayedIndex('synthetic-fragment.mp4', indexOffset, total);
  const inline = delayedIndex('fragmented-generic-audio.m4a', 128, total);
  inline[total - 1] = 0x42;
  const digest = (bytes) => 'sha-256=:' + createHash('sha256').update(bytes).digest('base64') + ':';
  const f = await fixture(t);
  await f.connect();
  f.library.write((db) =>
    db.prepare('UPDATE source_audio_hints SET body=? WHERE work_id=?').run(
      JSON.stringify({ music: { id: '77' }, sources: [{ kind: 'music', urls: [base + 'remote-track'] }] }),
      '42'
    )
  );
  const item = (await f.client.query('work-detail', { id: '42' })).media.find((m) => m.key === 'audio');
  const calls = [];
  let mode;
  f.setRemote(({ headers }) => {
    const range = new Headers(headers).get('range');
    calls.push(range);
    if (range?.includes(',')) {
      return new Response(multipartBytes(mode === 'inline' ? inline : video, distant, 'parts'), {
        status: 206,
        headers: { 'content-type': 'multipart/byteranges; boundary=parts' }
      });
    }
    const { start } = parseRange(range, total);
    let bytes = video;
    if (start === indexOffset || mode === 'stable-digest') bytes = audio;
    if (mode === 'inline' && start === 0) bytes = inline;
    const reply = originRange(bytes, range);
    if (mode === 'weak') reply.headers.set('etag', 'W/"same-music"');
    if (mode === 'invalid-digest') reply.headers.set('repr-digest', 'sha-256=:AA==:');
    if (mode === 'changed-digest' || mode === 'stable-digest') reply.headers.set('repr-digest', digest(bytes));
    return reply;
  });
  const get = (range) =>
    pinnedMedia(f.client.config, f.client.grant, item, { range, signal: f.client.signal() });
  for (mode of ['untagged', 'weak', 'invalid-digest', 'changed-digest']) {
    for (const start of [null, 1024, distant]) {
      const range = start === null ? null : `bytes=${start}-`;
      calls.length = 0;
      const res = await get(range);
      assert.equal(res.statusCode, 404, `${mode} at ${start}`);
      res.resume();
      if (mode !== 'changed-digest') assert.ok(!calls.some((r) => r?.startsWith('bytes=' + indexOffset + '-')));
    }
  }
  mode = 'stable-digest';
  calls.length = 0;
  const res = await get(`bytes=${distant}-`);
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-type'], 'audio/mp4');
  assert.deepEqual(await contents(res), audio.subarray(distant));
  assert.ok(calls.includes(`bytes=${indexOffset}-${indexOffset + 8191}`));
  mode = 'inline';
  const head = await pinnedMedia(f.client.config, f.client.grant, item, { head: true, signal: f.client.signal() });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-type'], 'audio/mp4');
  assert.equal(Number(head.headers['content-length']), total);
  assert.equal((await contents(head)).length, 0);
  for (const start of [1024, distant]) {
    const res = await get(`bytes=${start}-`);
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers['content-type'], 'audio/mp4');
    assert.deepEqual(await contents(res), inline.subarray(start));
  }
});

test('verified cancellation on an offline recycle mount refreshes a registered video version and real HTTPS playback', async t=>{
  const f=await fixture(t,{removalHook(stage,info){if(stage==='afterRemovalMove'&&info.file.key==='video')throw Error('simulated receipt interruption');}});
  await f.connect();const c=f.client;
  const cmd=(kind,payload)=>c.command({kind,payload,operationId:randomUUID(),entityVersion:0});
  async function waitFor(kind,payload,matches){for(let i=0;i<200;i++){const r=await c.query(kind,payload);if(matches(r))return r;await new Promise(resolve=>setTimeout(resolve,40));}assert.fail('timed out '+kind);}
  const before=(await c.query('work-detail',{id:'41'})).media.find(x=>x.key==='video');
  const stream=(asset)=>f.manager.protocol(new Request(mediaURL(c.grant.libraryId,asset),{headers:{Range:'bytes=100-122'}}),c.epoch);
  assert.deepEqual(Buffer.from(await(await stream(before)).arrayBuffer()),mp4.subarray(100,123));
  await cmd('start-trash-probe',{supported:true,reference:'fixture',retention:'fixture'});
  const p=await waitFor('trash-status',{},s=>s.phase==='await-native'&&!s.busy);
  fs.renameSync(p.bin,p.original);await cmd('control-trash-probe',{token:p.token,observed:true,action:'verify'});
  await waitFor('trash-status',{},s=>s.verified&&!s.busy);
  const {scope,revision}=await c.query('list-works',{source:'media'});
  const r=await cmd('preview-removal',{scope:'files',selection:{source:'media',scope,revision,ids:['41'],all:false}});
  await cmd('confirm-removal',{token:r.token});await waitFor('removal-status',{token:r.token},s=>s.state==='paused');
  const asset=f.downloads.store.resources('41').find(r=>r.key==='video');
  const saved=()=>f.library.read(db=>JSON.parse(db.prepare("SELECT body FROM file_commits WHERE resource_id=? AND stage='registered' ORDER BY revision DESC LIMIT 1").get(asset.id).body));
  assert.ok(saved().registeredChangeNs);
  const original=path.join(f.downloads.layout.media,asset.relative_path);
  fs.renameSync(path.join(f.bin,asset.relative_path),original);fs.renameSync(f.bin,f.bin+'.offline');
  // Some filesystems retain change time across a rename. Force a metadata-only change there.
  const initialStamp=saved().registeredChangeNs;
  if(String(fs.statSync(original,{bigint:true}).ctimeNs)===initialStamp){
    const arm=path.join(path.dirname(original),'fixture-alias');
    fs.linkSync(original,arm);fs.unlinkSync(arm);
  }
  fs.renameSync(original,original+'.owned');fs.copyFileSync(original+'.owned',original);
  await cmd('control-removal',{token:r.token,action:'cancel'});
  await waitFor('removal-status',{token:r.token},s=>s.state==='paused'&&s.cancelling);
  assert.equal(saved().registeredChangeNs,initialStamp);
  assert.equal((await c.query('work-detail',{id:'41'})).media.find(x=>x.key==='video').version,before.version);
  fs.renameSync(original,original+'.foreign');fs.renameSync(original+'.owned',original);
  await cmd('control-removal',{token:r.token,action:'resume'});
  await waitFor('removal-status',{token:r.token},s=>s.state==='cancelled');
  assert.deepEqual(fs.readFileSync(original+'.foreign'),mp4);
  const current=(await c.query('work-detail',{id:'41'})).media.find(x=>x.key==='video');
  const response=await stream(current);assert.equal(response.status,206);assert.deepEqual(Buffer.from(await response.arrayBuffer()),mp4.subarray(100,123));
  assert.notEqual(current.version,before.version);assert.equal((await stream(before)).status,409);
  assert.equal(saved().registeredChangeNs,String(fs.statSync(original,{bigint:true}).ctimeNs));
});

for(const limited of [false,true])test('repairing an HD-only failure retries its original cover job without touching the completed ordinary download, limited='+limited, async (t) => {
  let fail = false;
  const f = await fixture(t, {
    removalHook(name, info) {
      if (fail && name === 'beforeResourceVerify' && info.work_id === '41')
        throw Object.assign(Error('simulated I/O'), { code: 'EIO' });
    }
  });
  await f.connect();
  const command = (kind, payload) =>
    f.client.command({ kind, payload, operationId: randomUUID(), entityVersion: 0 });
  if(limited)f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE id='41'"));
  fail = true;
  await command('enqueue-download', { workIds: ['41'], selection: 'repair-cover' });
  await f.downloads.run();
  fail = false;
  const jobs = () => f.client.query('download-page', { tab: 'all' });
  assert.equal((await jobs()).jobs.find((j) => j.id === '41').downloadState, 'complete');
  assert.ok(['failed', 'review'].includes((await jobs()).jobs.find((j) => j.id === 'hd:41').downloadState));
  await command('control-download', { action: 'pause', ids: null });
  const view = await f.client.query('list-works', { source: 'all' }),
    selection = {
      source: 'all',
      revision: view.revision,
      scope: view.scope,
      all: false,
      ids: ['41'],
      confirmedCount: 1
    };
  async function result(id) {
    for (let i = 0; i < 100; i++) {
      const page = await f.client.query('check-page', { id });
      if (page.state === 'complete') return page;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.fail('check did not finish');
  }
  const scan = await result((await command('start-check', { kind: 'files', selection })).id);
  const selected = { id: scan.id, version: scan.version, revision: scan.revision, ids: ['41'], all: false };
  const instance=()=>f.library.read(db=>db.prepare("SELECT json_extract(body,'$.instanceId') id FROM download_manifests WHERE id='hd:41'").get().id);
  const prior=instance();
  const repair = await result((await command('retry-repair', { selection: limited ?
    {view:'current',report:{...selected,stage:'download',confirmedCount:1}} : selected })).id);
  assert.deepEqual(repair.items[0].jobs, [{ id: 'hd:41', scope: 'cover-hd', state: 'queued' }]);
  assert.equal(instance(),prior);
  assert.equal((await jobs()).jobs.find((j) => j.id === '41').downloadState, 'complete');
});

test('audio restoration recomputes only its work status, retaining independent missing media', async (t) => {
  const f = await fixture(t);
  await f.connect();
  const cmd = (kind, payload) =>
    f.client.command({ operationId: randomUUID(), kind, payload, entityVersion: 0 });
  const page = () => f.client.query('list-works', { source: 'media' });
  async function settle(id) {
    for (let n = 0; n < 200; n++) {
      const p = await f.client.query('check-page', { id });
      if (p.state === 'complete') return p;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail('scan did not finish');
  }
  await cmd('enqueue-download', { workIds: ['42'], selection: 'audio' });
  await f.downloads.run();
  const audio = path.join(
    f.downloads.layout.media,
    f.downloads.store.resources('42').find((r) => r.key === 'audio').relative_path
  );
  for (const extraMissing of [false, true]) {
    fs.renameSync(audio, audio + '.saved-' + extraMissing);
    const p = await page(),
      scan = await settle(
        (
          await cmd('start-check', {
            kind: 'files',
            selection: {
              source: 'media',
              scope: p.scope,
              revision: p.revision,
              ids: ['42'],
              all: false,
              confirmedCount: 1
            }
          })
        ).id
      );
    assert.equal((await page()).items.find((w) => w.id === '42').localStatus, 'partial');
    await cmd('control-download', { action: 'pause', ids: null });
    const repair = await settle(
      (
        await cmd('retry-repair', {
          selection: { id: scan.id, revision: scan.revision, version: scan.version, ids: ['42'], all: false }
        })
      ).id
    );
    if (extraMissing)
      f.library.write((db) =>
        db
          .prepare("UPDATE works SET body=json_insert(body,'$.images[#]',json(?)) WHERE id='42'")
          .run(JSON.stringify({ index: 2, urls: [base + 'new-picture'] }))
      );
    await cmd('control-download', { action: 'resume', ids: null });
    await f.downloads.run();
    assert.equal(
      (await page()).items.find((w) => w.id === '42').localStatus,
      extraMissing ? 'partial' : 'complete'
    );
    assert.equal(
      f.library.read(
        (db) => db.prepare("SELECT status FROM maintenance_file_state WHERE work_id='42'").get()?.status
      ),
      extraMissing ? 'partial' : undefined
    );
    const report = (await settle(repair.id)).items[0];
    assert.equal(report.jobs[0].state, 'complete');
    assert.equal(report.fileStatus, extraMissing ? 'pending' : 'complete');
    assert.deepEqual(fs.readFileSync(audio), fs.readFileSync(audio + '.saved-' + extraMissing));
  }
});

for (const retryFrom of ['none', 'maintenance', 'download manager'])
  test(
    'shared picture/audio/JSON repair settles one registration; retry from ' + retryFrom,
    async (t) => {
      const failAudio = retryFrom !== 'none';
      let failing = false,
        record = false,
        held = false;
      const entered = Promise.withResolvers(),
        release = Promise.withResolvers(),
        requests = [];
      const f = await fixture(t, {
        interceptAsset: async (url) => {
          if (record) requests.push(url.slice(base.length));
          if (record && url === base + 'audio' && !held) {
            held = true;
            entered.resolve();
            await release.promise;
          }
          if (failing && url === base + 'audio') return new Response(null, { status: 503 });
        }
      });
      await f.connect();
      const cmd = (kind, payload, operationId = randomUUID()) =>
        f.client.command({ kind, payload, operationId, entityVersion: 0 });
      async function settled(id) {
        for (let n = 0; n < 200; n++) {
          const p = await f.client.query('check-page', { id });
          if (p.state === 'complete') return p;
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.fail('check did not finish');
      }
      const jobs = () => f.client.query('download-page', { tab: 'all' });
      const repair = async () => {
        const page = await f.client.query('list-works', { source: 'media' });
        const scan = await settled(
          (
            await cmd('start-check', {
              kind: 'files',
              selection: {
                source: 'media',
                scope: page.scope,
                revision: page.revision,
                ids: ['42'],
                all: false,
                confirmedCount: 1
              }
            })
          ).id
        );
        const payload = {
          selection: { id: scan.id, version: scan.version, revision: scan.revision, ids: ['42'], all: false }
        };
        const op = randomUUID(),
          run = await cmd('retry-repair', payload, op);
        assert.deepEqual(await cmd('retry-repair', payload, op), run);
        return (await settled(run.id)).id;
      };
      await cmd('enqueue-download', { workIds: ['42'], selection: 'audio' });
      await f.downloads.run();
      const file = (key) =>
        path.join(
          f.downloads.layout.media,
          f.downloads.store.resources('42').find((r) => r.key === key).relative_path
        );
      const image = file('image-0'),
        audio = file('audio'),
        meta = file('metadata');
      for (const p of [image, audio, meta]) fs.renameSync(p, p + '.saved');
      await cmd('control-download', { action: 'pause', ids: null });
      const id = await repair();
      assert.equal((await settled(id)).pendingJobs, 2);
      failing = failAudio;
      record = true;
      if (retryFrom === 'download manager')
        await cmd('control-download', { action: 'concurrency', ids: null, value: 1 });
      await cmd('control-download', { action: 'resume', ids: null });
      const deadline=setTimeout(()=>entered.reject(Error('audio scope did not start')),10000);
      try{await entered.promise;}finally{clearTimeout(deadline);}
      try {
        await f.client.release();
        await f.connect();
        const mid = await settled(id);
        assert.equal(mid.pendingJobs, 2);
        assert.equal(mid.items[0].jobs.find((j) => j.id === '42').state, 'awaiting-registration');
        assert.equal(mid.items[0].registration, 'pending');
        assert.equal(fs.existsSync(meta), false);
        assert.ok(
          (await f.client.query('download-page', { tab: 'active' })).jobs.some(
            (j) => j.id === '42' && j.state === 'waiting'
          )
        );
        assert.deepEqual(fs.readFileSync(image), fs.readFileSync(image + '.saved'));
        if (retryFrom === 'download manager') {
          await cmd('enqueue-download', { workIds: ['43'], selection: 'missing' });
          await cmd('control-download', { action: 'pause', ids: ['43'] });
        }
      } finally {
        release.resolve();
      }
      await f.downloads.run();
      const done = await settled(id),
        item = done.items[0];
      assert.equal(done.pendingJobs, 0);
      assert.equal(
        item.jobs.find((j) => j.id === '42').state,
        failAudio ? 'finalization-pending' : 'complete'
      );
      assert.equal(item.jobs.find((j) => j.id === 'audio:42').state, failAudio ? 'failed' : 'complete');
      assert.equal(item.registration, failAudio ? 'failed' : 'complete');
      assert.equal(item.fileStatus, failAudio ? 'failed' : 'complete');
      assert.equal(
        (await jobs()).jobs.find((j) => j.id === '42').downloadState,
        failAudio ? 'finalization-pending' : 'complete'
      );
      assert.equal(requests.filter((x) => x === 'img0').length, 1);
      assert.equal(requests.filter((x) => x === 'img1').length, 0);
      if (failAudio) {
        assert.ok(!fs.existsSync(meta));
        assert.ok(!fs.existsSync(audio));
        if (retryFrom === 'download manager') {
          const ui = {};
          registerCatalogueHandlers({ client: f.client, ipc: (name, _role, fn) => { ui[name] = fn; } });
          const failed = async () => (await ui.downloadPage({ tab: 'failed' })).jobs
            .map((j) => [j.id, j.downloadState]).sort();
          const expected = [['42', 'finalization-pending'], ['audio:42', 'failed']];
          assert.deepEqual(await failed(), expected);
          assert.equal((await ui.retryDownloads()).queued, 2);
          await f.downloads.run();
          assert.deepEqual(await failed(), expected, 'a persistent audio error must stay visible');
          failing = false;
          assert.equal((await ui.retryDownloads()).queued, 2);
          await f.downloads.run();
          assert.deepEqual(await failed(), []);
          const states = new Map((await jobs()).jobs.map((j) => [j.id, j.downloadState]));
          assert.equal(states.get('42'), 'complete');
          assert.equal(states.get('audio:42'), 'complete');
          assert.equal(states.get('43'), 'paused');
          assert.equal((await ui.retryDownloads()).queued, 0);
          assert.deepEqual((await settled(id)).items[0], item, 'the old repair receipt describes its own attempt');
        } else {
          failing = false;
          const again = await repair();
          await f.downloads.run();
          assert.equal((await settled(again)).items[0].fileStatus, 'complete');
        }
        assert.equal(
          requests.filter((x) => x === 'img0').length,
          1,
          'registration-only retry must not transfer the image again'
        );
      }
      const audioAttempts = { none: 1, maintenance: 2, 'download manager': 3 };
      assert.equal(requests.filter((x) => x === 'audio').length, audioAttempts[retryFrom]);
      assert.equal(requests.filter((x) => x === 'img1' || x === 'remote').length, 0);
      assert.deepEqual(fs.readFileSync(image), fs.readFileSync(image + '.saved'));
      assert.deepEqual(fs.readFileSync(audio), fs.readFileSync(audio + '.saved'));
      const keys = JSON.parse(fs.readFileSync(meta)).assets.map((a) => a.key);
      assert.ok(keys.includes('audio') && keys.includes('image-0'));
    }
  );

test('confirmed file repair restores the registered soundtrack alone and leaves the album unchanged', async t=>{
  const requests=[];
  const f=await fixture(t,{interceptAsset:async url=>{requests.push(url);}});
  await f.connect();
  const command=(kind,payload)=>f.client.command({kind,payload,operationId:randomUUID(),entityVersion:0});
  const settle=async id=>{
    for(let n=0;n<150;n++){
      const p=await f.client.query('check-page',{id});
      if(p.state==='complete')return p;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('file inspection did not complete');
  };
  f.library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE id='42'"));
  await command('enqueue-download',{workIds:['42'],selection:'audio'});
  await f.downloads.run();
  const file=key=>path.join(f.downloads.layout.media,f.downloads.store.resources('42').find(r=>r.key===key).relative_path);
  const identity=()=>[0,1].map(i=>fs.statSync(file('image-'+i),{bigint:true}).ino);
  const original=identity();
  const audio=file('audio');
  fs.renameSync(audio,audio+'.saved');
  requests.length=0;
  const view=await f.client.query('list-works',{source:'media'});
  const selection={source:'media',scope:view.scope,revision:view.revision,ids:['42'],all:false,confirmedCount:1};
  const report=await settle((await command('start-check',{kind:'files',selection})).id);
  const run=await command('retry-repair',{selection:{view:'current',report:{
    id:report.id,version:report.version,revision:report.revision,stage:'files',ids:['42'],all:false,confirmedCount:1
  }}});
  const first=await settle(run.id);
  assert.deepEqual(first.items[0].jobs?.map(j=>j.id),['audio:42']);
  await f.downloads.run();
  assert.deepEqual([...new Set(requests)],[base+'audio']);
  assert.deepEqual(identity(),original);
  assert.deepEqual(fs.readFileSync(audio),fs.readFileSync(audio+'.saved'));
  assert.equal((await settle(run.id)).items[0].fileStatus,'complete');
});

for(const changed of [false,true]){
  test('scoped registration settles original images and soundtrack together, changed='+changed,async t=>{
    let requests=0;
    const f=await fixture(t,{interceptAsset:async()=>{requests++;}});
    await f.connect();
    const command=(kind,payload)=>f.client.command({kind,payload,operationId:randomUUID(),entityVersion:0});
    const settle=async id=>{
      for(let i=0;i<150;i++){
        const report=await f.client.query('check-page',{id});
        if(report.state!=='running')return report;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail('scoped registration did not settle');
    };
    await command('enqueue-download',{workIds:['42'],selection:'audio'});
    await f.downloads.run();
    await command('control-download',{action:'pause',ids:null});
    const jobs=()=>f.library.read(db=>db.prepare("SELECT body FROM download_manifests WHERE work_id='42' ORDER BY id").all().map(r=>JSON.parse(r.body)));
    const prior=jobs();
    assert.equal(prior.length,2);
    assert.ok(prior.every(j=>j.state==='complete'));
    f.library.write(db=>{
      for(const job of prior)putJob(db,{...job,state:'finalization-pending',finalizationPending:true});
      db.exec('DELETE FROM download_auth');
    });
    const view=await f.client.query('list-works',{source:'media'});
    const scan=await command('start-check',{kind:'files',selection:{source:'media',scope:view.scope,
      revision:view.revision,ids:['42'],all:false,confirmedCount:1}});
    const report=await settle(scan.id);
    if(changed)f.library.write(db=>db.prepare("UPDATE download_manifests SET body=json_set(body,'$.instanceId',?) WHERE id='audio:42'").run(randomUUID()));
    const before=jobs();
    requests=0;
    const run=await command('retry-repair',{selection:{view:'current',report:{id:scan.id,
      revision:report.revision,version:report.version,stage:'registration',ids:['42'],all:false,confirmedCount:1}}});
    const item=(await settle(run.id)).items[0];
    assert.equal(requests,0);
    if(changed){
      assert.deepEqual(jobs(),before);
      assert.ok(item.issues.some(i=>i.code==='REPAIR_SCOPE_CHANGED'));
    }else{
      assert.equal(item.registration,'complete');
      assert.deepEqual(jobs().map(j=>j.instanceId),prior.map(j=>j.instanceId));
      assert.ok(jobs().every(j=>j.state==='complete' && !j.finalizationPending));
    }
  });
}

test('an abandoned grid GET cannot cancel another authorized card for the same version',
  {skip:!process.env.CANGXIA_TEST_COVER_PYTHON,timeout:20000},async t=>{
    const coverPython=process.env.CANGXIA_TEST_COVER_PYTHON;
    const gridJpeg=execFileSync(coverPython,['-I','-c',
      'import cv2,sys,numpy as np; a=np.random.default_rng(87).integers(0,256,(1280,720,3),dtype=np.uint8);sys.stdout.buffer.write(cv2.imencode(".jpg",a)[1].tobytes())'
    ],{maxBuffer:3*1024*1024,windowsHide:true});
    const {client,connect,manager,downloads,count}=await fixture(t,{coverPython,gridJpeg});
    await connect();
    // Use two desktop caches so this still tests independent NAS subscribers.
    const temp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'cx-second-view-'));
    const secondManager=new ServerMedia({client,profile:temp.path});
    t.after(async()=>{await secondManager.reset();secondManager.cache.db.close();temp.remove();});
    const item=(await client.query('work-detail',{id:'41'})).mediaCover;
    const url=mediaURL(client.grant.libraryId,item)+'?card=1&edge=480';
    const get=signal=>manager.protocol(new Request(url,{signal}),client.epoch);
    const first=Promise.withResolvers(),second=Promise.withResolvers();
    const gate=Promise.withResolvers(),gone=Promise.withResolvers();
    const before=count();
    const original=downloads.cardPreviews.get;
    let gets=0;
    downloads.cardPreviews.get=options=>{
      if(options.head)return original(options);
      if(++gets===1){
        options.signal.addEventListener('abort',()=>gone.resolve(),{once:true});
        return original({...options,guard:async()=>{
          first.resolve();
          await gate.promise;
          return options.guard();
        }});
      }
      const waiting=original(options);
      second.resolve();
      return waiting;
    };
    const controller=new AbortController();
    const old=get(controller.signal).then(r=>r.status,()=>0);
    try{
      await first.promise;
      const waiting=secondManager.protocol(new Request(url),client.epoch);
      await second.promise;
      controller.abort();
      await gone.promise;
      gate.resolve();
      const response=await waiting;
      assert.equal(response.status,200);
      assert.equal(response.headers.get('content-type'),'image/webp');
      const card=Buffer.from(await response.arrayBuffer());
      assert.deepEqual(imageDimensions(card),{width:270,height:480});
      assert.ok(card.length<gridJpeg.length);
      assert.notEqual(await old,200);
      assert.equal(gets,2);
      assert.deepEqual(count(),before);
      assert.deepEqual((await client.query('work-detail',{id:'41'})).mediaCover,item);
    }finally{
      gate.resolve();
      downloads.cardPreviews.get=original;
    }
  });

async function sharedCards(t){
  const f=await fixture(t);
  await f.connect();
  const {client,manager,downloads}=f;
  const item=(await client.query('work-detail',{id:'42'})).mediaCover;
  const url=mediaURL(client.grant.libraryId,item);
  const read=(signal,edge=480,path=url,requestId=randomUUID())=>manager.protocol(
    new Request(path+'?card=1&edge='+edge+'&request='+requestId,{signal}),client.epoch);
  const counts={gets:0,heads:0};
  const entered=Promise.withResolvers(),gate=Promise.withResolvers(),gone=Promise.withResolvers();
  const bytes=Buffer.alloc(8192,57);
  const variant=bytes=>({bytes,etag:'"'+createHash('sha256').update(bytes).digest('hex')+'"'});
  let current=variant(bytes);
  downloads.cardPreviews.get=async({signal,head})=>{
    if(head){counts.heads++;return current;}
    if(++counts.gets===1){
      signal.addEventListener('abort',()=>gone.resolve(),{once:true});
      entered.resolve();
    }
    await gate.promise;
    signal.throwIfAborted();
    return current;
  };
  t.after(()=>gate.resolve());
  return {...f,read,counts,bytes,entered:entered.promise,open:gate.resolve,gone:gone.promise,
    replace:()=>{current=variant(Buffer.alloc(bytes.length,12));}};
}

for(const readers of [1,2]){
  test('cache clearing fences delayed grid responses with '+readers+' reader(s)',{timeout:10000},async t=>{
    const {read,counts,entered,open,bytes,manager}=await sharedCards(t);
    const pending=Array.from({length:readers},()=>read());
    await entered;
    await manager.cache.clearCancellable(['cover']);
    open();
    for(const response of await Promise.all(pending))assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
    assert.equal(counts.gets,1);
    assert.equal(manager.cache.summary().used.cover,0);
    assert.equal(manager.cache.reserved,0);
    assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
    assert.equal(counts.gets,2);
    assert.equal(manager.cache.summary().used.cover,bytes.length);
  });
}

test('cache clearing separates new requests but keeps the other scope and a stopped sweep intact',async t=>{
  const {read,counts,entered,open,bytes,manager}=await sharedCards(t);
  const cache=manager.cache;
  const first=read();
  await entered;
  await cache.clearCancellable(['audio']);
  const second=read();
  const stopped=cache.clearCancellable(['cover']);
  cache.stopClear();
  await stopped;
  const third=read();
  await cache.clearCancellable(['cover']);
  const fresh=read();
  open();
  for(const response of await Promise.all([first,second,third,fresh]))
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
  assert.equal(counts.gets,2);
  assert.equal(cache.summary().used.cover,bytes.length);
  assert.equal(cache.reserved,0);
});

test('cache clearing releases only targeted reservations and stale writes cannot replace a newer entry',async t=>{
  const {manager:{cache}}=await fixture(t);
  const reserve=(key,scope,tag)=>cache.reservation(key,scope,3,'"'+tag+'"','image/png');
  const old=reserve('image','cover','old'),audio=reserve('music','audio','untouched');
  old.append(Buffer.from('o'));
  audio.append(Buffer.from('abc'));
  cache.clear(['cover']);
  assert.equal(cache.reserved,3);
  const fresh=reserve('image','cover','new');
  assert.ok(fresh);
  old.append(Buffer.from('ld'));
  old.commit();
  assert.equal(cache.get('image'),undefined);
  assert.equal(cache.reserved,6);
  fresh.append(Buffer.from('new'));
  fresh.commit();
  audio.commit();
  assert.equal(cache.get('image').etag,'"new"');
  assert.equal(cache.get('music').etag,'"untouched"');
  assert.equal(cache.reserved,0);
});

test('cache clearing protects a new entry from a late missing-rendition probe',async t=>{
  const {read,open,downloads,bytes,manager}=await sharedCards(t);
  open();
  assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
  const delayed=await read();
  await manager.cache.clearCancellable(['cover']);
  assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
  downloads.cardPreviews.get=async()=>null;
  await assert.rejects(delayed.arrayBuffer());
  assert.equal(manager.cache.summary().used.cover,bytes.length);
  assert.equal(manager.cache.reserved,0);
});

test('shared grid delivery verifies each handoff and isolates subscriber bytes', {timeout:10000},async t=>{
  const {read,counts,entered,open,replace,bytes,manager}=await sharedCards(t);
  const a=read();
  await entered;
  const b=read(),c=read();
  open();
  const [first,second,late]=await Promise.all([a,b,c]);
  assert.equal(counts.gets,1);
  assert.equal(counts.heads,0);
  const original=await first.arrayBuffer();
  assert.deepEqual(Buffer.from(original),bytes);
  new Uint8Array(original).fill(0);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()),bytes);
  replace();
  await assert.rejects(late.arrayBuffer());
  assert.deepEqual(counts,{gets:1,heads:3});
  assert.equal(manager.cache.reserved,0);
});

for(const first of [true,false]){
  test('shared grid delivery survives cancellation of the '+(first?'first':'second')+' view',
    {timeout:10000},async t=>{
      const {read,entered,open,counts,bytes,client}=await sharedCards(t);
      const abandoned=new AbortController();
      const a=read(first?abandoned.signal:undefined);
      await entered;
      const b=read(first?undefined:abandoned.signal);
      abandoned.abort();
      assert.equal((await (first?a:b)).ok,false);
      open();
      assert.deepEqual(Buffer.from(await (await (first?b:a)).arrayBuffer()),bytes);
      assert.equal(counts.gets,1);
      assert.equal(client.state().owned,true);
    });
}

test('shared grid delivery revokes the pending request across release and reconnect', {timeout:10000},async t=>{
  const {read,client,connect,entered,gone,open,counts,bytes}=await sharedCards(t);
  const a=read();
  await entered;
  const b=read();
  await client.release();
  await gone;
  assert.equal((await a).ok,false);
  assert.equal((await b).ok,false);
  await connect();
  open();
  assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
  assert.equal(counts.gets,2);
});

test('shared grid delivery rejects a wrong digest and releases the key for retry', {timeout:10000},async t=>{
  const {read,downloads,manager,entered,open,bytes,client}=await sharedCards(t);
  const get=downloads.cardPreviews.get;
  let corrupt=true;
  downloads.cardPreviews.get=async request=>{
    const result=await get(request);
    return corrupt?{...result,bytes:Buffer.alloc(bytes.length,97)}:result;
  };
  const a=read();
  await entered;
  const b=read();
  open();
  for(const response of await Promise.all([a,b]))assert.equal(response.ok,false);
  assert.equal(manager.cache.reserved,0);
  assert.equal(manager.cache.db.prepare('SELECT count(*) AS n FROM objects').get().n,0);
  corrupt=false;
  assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
  assert.equal(client.state().owned,true);
});

test('shared grid delivery rejects the old version after a replacement and ignores other libraries',
  {timeout:10000},async t=>{
    const {read,counts,entered,open,client,library,bytes}=await sharedCards(t);
    const item=async()=>(await client.query('work-detail',{id:'42'})).mediaCover;
    const old=await item();
    const a=read();
    await entered;
    const b=read();
    const foreign=await read(undefined,480,mediaURL('another-library',old));
    assert.equal(foreign.status,404);
    library.write(db=>db.prepare('UPDATE archive_assets SET revision=revision+1 WHERE id=?').run(old.resourceId));
    const changed=await item();
    assert.notEqual(changed.version,old.version);
    const fresh=read(undefined,480,mediaURL(client.grant.libraryId,changed));
    open();
    for(const reply of await Promise.all([a,b]))assert.equal(reply.ok,false);
    assert.deepEqual(Buffer.from(await (await fresh).arrayBuffer()),bytes);
    assert.equal(counts.gets,2);
  });

test('shared grid delivery cannot hand out a truncated response or leave subscribers waiting',
  {timeout:10000},async t=>{
    const {read,entered,open,server,bytes,counts,manager}=await sharedCards(t);
    let cut=true;
    server.prependListener('request',(req,res)=>{
      if(!cut||req.method!=='GET'||!req.url.startsWith('/v1/media?'))return;
      cut=false;
      res.end=function(chunk){
        this.write(chunk.subarray(0,1));
        setImmediate(()=>this.destroy());
        return this;
      };
    });
    const a=read();
    await entered;
    const b=read();
    open();
    for(const reply of await Promise.all([a,b]))assert.equal(reply.ok,false);
    assert.equal(manager.cache.reserved,0);
    assert.equal(counts.gets,1);
    assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
    assert.equal(counts.gets,2);
  });

test('shared grid delivery never buffers a fallback original into a shared rendition', {timeout:10000},async t=>{
  const {read,downloads,client}=await sharedCards(t);
  let requests=0;
  downloads.cardPreviews.get=async()=>{requests++;return null;};
  const replies=await Promise.all([read(),read()]);
  for(const response of replies){
    assert.equal(response.headers.get('content-type'),'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
  }
  assert.equal(requests,2);
  assert.equal(client.state().owned,true);
});

test('shared grid delivery stops only on the final cancellation and a fresh request can reuse that key',
  {timeout:10000},async t=>{
    const {read,entered,open,gone,counts,bytes}=await sharedCards(t);
    const a=new AbortController(),b=new AbortController();
    const first=read(a.signal);
    await entered;
    const second=read(b.signal);
    a.abort();
    assert.equal((await first).ok,false);
    b.abort();
    assert.equal((await second).ok,false);
    await gone;
    const retry=read();
    open();
    assert.deepEqual(Buffer.from(await (await retry).arrayBuffer()),bytes);
    assert.equal(counts.gets,2);
  });

test('shared grid delivery separates sizes and cannot release unread bytes after a lease change',
  {timeout:10000},async t=>{
    const {read,counts,entered,open,client,connect,bytes}=await sharedCards(t);
    const a=read();
    await entered;
    const b=read(),large=read(undefined,960);
    open();
    const [first,other,size]=await Promise.all([a,b,large]);
    assert.equal(counts.gets,2);
    assert.deepEqual(Buffer.from(await size.arrayBuffer()),bytes);
    await client.release();
    await connect();
    await assert.rejects(first.arrayBuffer());
    await assert.rejects(other.arrayBuffer());
    assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
  });

test('high-DPI variants through 512 KiB reuse only checked bytes and still require the original lease',async t=>{
  const {client,server,downloads,manager,connect}=await fixture(t);
  await connect();
  const item=(await client.query('work-detail',{id:'42'})).mediaCover;
  const url=mediaURL(client.grant.libraryId,item);
  const get=edge=>manager.protocol(new Request(url+'?card=1&edge='+edge),client.epoch);
  const key=edge=>JSON.stringify([client.grant.libraryId,item.resourceId,item.version,'grid-v1',edge]);
  const requests=[];
  server.on('request',req=>{
    if(req.url.startsWith('/v1/media?'))requests.push([req.method,req.headers['x-cangxia-card-edge']]);
  });
  // A synthetic encoder keeps the boundary byte-exact. The real signed
  // media route, archive authorization, desktop cache and stream still run.
  let bytes;
  function setSize(size){
    bytes=Buffer.alloc(size,81);
    const etag='"'+createHash('sha256').update(bytes).digest('hex')+'"';
    downloads.cardPreviews.get=async()=>({bytes,etag});
  }
  const read=async edge=>assert.deepEqual(Buffer.from(await (await get(edge)).arrayBuffer()),bytes);
  setSize(512*1024);
  await read(960);
  assert.equal(manager.cache.get(key(960))?.size,bytes.length);
  requests.length=0;
  await read(960);
  assert.deepEqual(requests,[['HEAD','960']]);
  manager.cache.db.prepare('UPDATE objects SET bytes=zeroblob(size) WHERE key=?').run(key(960));
  requests.length=0;
  await read(960);
  assert.equal(requests.filter(([m])=>m==='GET').length,1);
  const revoked=await get(960);
  setSize(310*1024);
  await assert.rejects(revoked.arrayBuffer());
  assert.equal(manager.cache.get(key(960)),undefined);
  await read(480);
  assert.equal(manager.cache.get(key(480)),undefined);
  setSize(512*1024+1);
  await read(960);
  assert.equal(manager.cache.get(key(960)),undefined);
  setSize(310*1024);
  await read(960);
  const held=await get(960);
  await client.release();
  await assert.rejects(held.arrayBuffer());
});

test('a cached grid variant cannot conceal a missing registered original or replace the saved video',
  {skip:!process.env.CANGXIA_TEST_COVER_PYTHON,timeout:20000},async t=>{
    const coverPython=process.env.CANGXIA_TEST_COVER_PYTHON;
    const gridJpeg=execFileSync(coverPython,['-I','-c',
      'import cv2,sys,numpy as np; a=np.random.default_rng(21).integers(0,256,(1280,720,3),dtype=np.uint8);sys.stdout.buffer.write(cv2.imencode(".jpg",a)[1].tobytes())'
    ],{maxBuffer:3*1024*1024,windowsHide:true});
    const requests=[];
    const {client,connect,manager,downloads,count,library,root}=await fixture(t,{coverPython,gridJpeg,
      interceptAsset:async value=>{requests.push(value);}});
    library.write(db=>db.exec("UPDATE works SET body=json_set(body,'$.remoteState','available') WHERE id='41'"));
    requests.length=0;
    await connect();
    const item=(await client.query('work-detail',{id:'41'})).mediaCover;
    const url=mediaURL(client.grant.libraryId,item);
    const read=suffix=>manager.protocol(new Request(url+suffix),client.epoch);
    const grid='?card=1&edge=480';
    const key=JSON.stringify([client.grant.libraryId,item.resourceId,item.version,'grid-v1',480]);
    const file=name=>path.join(downloads.layout.media,downloads.store.resources('41').find(r=>r.key===name).relative_path);
    const cover=file('cover'),video=file('video');
    const before=count(),videoInode=fs.statSync(video,{bigint:true}).ino;
    const first=await read(grid);
    assert.equal(first.headers.get('content-type'),'image/webp');
    const bytes=Buffer.from(await first.arrayBuffer());
    assert.equal(manager.cache.get(key).size,bytes.length);
    const held=await read(grid);
    const change=fs.statSync(cover,{bigint:true}).ctimeNs;
    const saved=path.join(root,'held.jpg');
    fs.renameSync(cover,saved);
    try{
      await assert.rejects(held.arrayBuffer());
      assert.equal(manager.cache.get(key),undefined);
      for(const suffix of [grid,'?card=1&reloadCover=1']){
        const response=await read(suffix);
        assert.equal(response.ok,false);
        assert.equal(fs.existsSync(cover),false);
      }
      assert.equal(client.state().owned,true);
      assert.equal(fs.statSync(video,{bigint:true}).ino,videoInode);
      assert.ok(fs.readFileSync(video).equals(mp4));
      assert.deepEqual(count(),before);
    }finally{fs.renameSync(saved,cover);}
    assert.ok(fs.readFileSync(cover).equals(gridJpeg));
    // An out-of-band rename can change the registered status timestamp.
    // The old URL cannot bypass that check, even for byte-identical files.
    if(fs.statSync(cover,{bigint:true}).ctimeNs!==change)assert.equal((await read(grid)).status,409);
    fs.renameSync(cover,saved);
    const run=async(kind,payload)=>{
      const {id}=await client.command({kind,payload,operationId:randomUUID(),entityVersion:0});
      for(let n=0;n<150;n++){
        const page=await client.query('check-page',{id});
        if(page.state==='complete'&&!page.pendingJobs)return page;
        await new Promise(resolve=>setTimeout(resolve,15));
      }
      assert.fail('file repair did not settle');
    };
    const view=await client.query('list-works',{source:'all'});
    const selection={all:false,ids:['41'],confirmedCount:1};
    const scan=await run('start-check',{kind:'files',selection:{...selection,source:'all',scope:view.scope,revision:view.revision}});
    assert.ok(scan.items[0].issues.some(i=>i.code==='NAS_FILE_MISSING'&&i.key==='cover'));
    const end=await run('retry-repair',{selection:{view:'current',report:{...selection,
      stage:'files',id:scan.id,version:scan.version,revision:scan.revision}}});
    assert.equal(end.items[0].fileStatus,'complete');
    assert.deepEqual(requests,[base+'cover']);
    assert.ok(fs.readFileSync(file('cover')).equals(gridJpeg));
    assert.equal(fs.statSync(video,{bigint:true}).ino,videoInode);
    const current=(await client.query('work-detail',{id:'41'})).mediaCover;
    assert.notEqual(current.version,item.version);
    assert.equal((await read(grid)).status,409);
    const again=await manager.protocol(new Request(mediaURL(client.grant.libraryId,current)+grid),client.epoch);
    assert.equal(again.status,200);
    assert.equal(again.headers.get('content-type'),'image/webp');
    const restored=Buffer.from(await again.arrayBuffer());
    assert.equal(restored.length,bytes.length);
    assert.ok(restored.equals(bytes),'restored rendition differs');
  });

// The NAS can lose just its derived bytes while the source version stays
// valid. Only that case can trigger another grid GET during handoff.
for(const condition of ['evicted','changed','corrupt','revoked','late','cancelled']){
  test('cached grid handoff after a missing NAS rendition: '+condition,{timeout:15000},async t=>{
    const {read,downloads,client,manager,open,bytes,replace}=await sharedCards(t);
    open();
    assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
    const get=downloads.cardPreviews.get;
    let missing=true,gets=0,heads=0;
    const started=Promise.withResolvers(),resume=Promise.withResolvers();
    t.after(()=>resume.resolve());
    downloads.cardPreviews.get=async args=>{
      if(args.head){
        heads++;
        if(missing)return null;
        if(condition==='late')replace();
      }else{
        assert.equal(args.edge,480);
        gets++;
        if(condition==='revoked'||condition==='cancelled'){
          started.resolve();
          await resume.promise;
        }
        missing=false;
        if(condition==='changed')replace();
      }
      const result=await get(args);
      if(!args.head&&condition==='corrupt')return {...result,bytes:Buffer.alloc(bytes.length,9)};
      return result;
    };
    const stop=new AbortController();
    const response=await read(stop.signal);
    assert.equal(gets,0);
    const body=response.arrayBuffer();
    if(condition==='evicted'){
      assert.deepEqual(Buffer.from(await body),bytes);
      assert.equal(heads,2);
      assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
      assert.equal(heads,3);
    }else{
      const rejected=assert.rejects(body);
      if(condition==='revoked'||condition==='cancelled'){
        await started.promise;
        if(condition==='revoked')await client.release();
        else {
          if(typeof globalThis.gc==='function'){
            // The caller now owns only the signal and response, not the
            // Request constructed inside read(). Collect between event turns.
            for(let i=0;i<3;i++){
              await new Promise(resolve=>setImmediate(resolve));
              globalThis.gc();
            }
            t.diagnostic('collected while waiting for the replacement cover');
          }
          stop.abort();
        }
        resume.resolve();
      }
      await rejected;
      assert.equal(manager.cache.db.prepare("SELECT count(*) n FROM objects WHERE scope='cover'").get().n,0);
    }
    assert.equal(gets,1);
    assert.equal(manager.cache.reserved,0);
  });
}

test('an in-flight cover still observes external cancellation after garbage collection',()=>{
  // Run only the existing end-to-end cancellation case in a fresh process.
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT;
  const log=execFileSync(process.execPath,['--expose-gc','--test','--test-reporter=tap',
    '--test-name-pattern=^cached grid handoff after a missing NAS rendition: cancelled$',
    fileURLToPath(import.meta.url)],{env,windowsHide:true,encoding:'utf8',timeout:30000});
  assert.match(log,/collected while waiting for the replacement cover/);
  assert.match(log,/^# pass 1\r?$/m);
});

test('grid cancellation before protocol entry starts no transfer and is scoped to one epoch',async t=>{
  const {read,manager,counts,open,client,bytes}=await sharedCards(t);
  const id=randomUUID();
  manager.cancelGridCovers(['bad',id]);
  open();
  assert.equal((await read(undefined,480,undefined,id)).ok,false);
  assert.equal(counts.gets,0);
  for(let i=0;i<500;i++)manager.cancelGridCovers([randomUUID()]);
  assert.ok(manager.cancelledCovers.size<=128);
  manager.cancelGridCovers([id]);
  await manager.reset();
  assert.equal(manager.cancelledCovers.size,0);
  assert.deepEqual(Buffer.from(await (await read(undefined,480,undefined,id)).arrayBuffer()),bytes);
  assert.equal(manager.coverRequests.size,0);
  assert.ok(client.state().owned);
});

test('grid cancellation isolates a shared reader and still cancels an unread body after headers',async t=>{
  const {read,manager,counts,open,entered,client,bytes}=await sharedCards(t);
  const a=randomUUID(),b=randomUUID(),c=randomUUID();
  const first=read(undefined,480,undefined,a);
  await entered;
  const other=read(undefined,480,undefined,b);
  manager.cancelGridCovers([a]);
  open();
  assert.equal((await first).ok,false);
  assert.deepEqual(Buffer.from(await (await other).arrayBuffer()),bytes);
  assert.equal(counts.gets,1);
  assert.equal(manager.coverRequests.size,0);
  const cached=await read(undefined,480,undefined,c);
  assert.ok(cached.ok);
  manager.cancelGridCovers([c]);
  await assert.rejects(cached.arrayBuffer());
  assert.equal(manager.coverRequests.size,0);
  const cold=randomUUID(),stream=await read(undefined,960,undefined,cold);
  assert.ok(stream.ok);
  manager.cancelGridCovers([cold]);
  await assert.rejects(stream.arrayBuffer());
  assert.equal(manager.coverRequests.size,0);
  assert.equal(manager.cache.reserved,0);
  assert.ok(client.state().owned);
});

test('grid cancellation of the last reader releases a blocked request without cancelling its replacement', {timeout:8000},async t=>{
  const {read,manager,counts,entered,open,gone,bytes}=await sharedCards(t);
  const id=randomUUID();
  const stale=read(undefined,480,undefined,id);
  await entered;
  manager.cancelGridCovers([id]);
  assert.equal((await stale).ok,false);
  await gone;
  const fresh=read();
  manager.cancelGridCovers([id]);
  open();
  assert.deepEqual(Buffer.from(await (await fresh).arrayBuffer()),bytes);
  assert.equal(counts.gets,2);
  assert.equal(manager.coverRequests.size,0);
});

// Hold the next incoming TCP sockets before the fixture's HTTPS server
// can finish TLS. Other sockets (queries, renewal, replacement) run normally.
function stallGridDials(server,count){
  const handlers=server.listeners('connection');
  assert.ok(handlers.length);
  const peers=[],closed=[],ready=Promise.withResolvers();
  function restore(){
    if(!server.listeners('connection').includes(hold))return;
    server.removeListener('connection',hold);
    for(const fn of handlers)server.on('connection',fn);
  }
  function hold(socket){
    peers.push(socket);
    socket.on('error',()=>{});
    closed.push(new Promise(resolve=>socket.once('close',resolve)));
    socket.resume();
    if(peers.length===count){restore();ready.resolve();}
  }
  for(const fn of handlers)server.removeListener('connection',fn);
  server.on('connection',hold);
  return {peers,closed,ready:ready.promise,dispose(){
    restore();
    for(const socket of peers)socket.destroy();
  }};
}
async function promptly(result){
  let timer;
  try{
    return await Promise.race([result,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('stalled TLS did not release grid capacity')),1500);
    })]);
  }finally{clearTimeout(timer);}
}

for(const head of [false,true])test('stalling a grid '+(head?'HEAD':'GET')+' releases capacity on scroll cancellation',
  {timeout:12000},async t=>{
    const {server,client,manager,connect}=await fixture(t);
    await connect();
    const item=(await client.query('work-detail',{id:'41'})).mediaCover;
    const count=head?8:4;
    const stall=stallGridDials(server,count);
    const start=signal=>manager.raw(item,{head,card:!head,signal});
    const stop=new AbortController();
    const signal=AbortSignal.any([client.signal(),stop.signal]);
    const blocked=Promise.allSettled(Array.from({length:count},()=>start(signal)));
    try{
      await promptly(stall.ready);
      const next=start(client.signal()).then(async response=>{
        assert.equal(response.statusCode,200);
        const chunks=[];
        for await(const part of response)chunks.push(part);
        assert.deepEqual(Buffer.concat(chunks),head?Buffer.alloc(0):png);
      });
      const foreground=Promise.all([client.renew(),client.listCataloguePage({source:'total',filter:{query:'未命中'}},randomUUID())]);
      const [,page]=await foreground;
      assert.equal(page.total,0);
      stop.abort();
      const [cancelled]=await promptly(Promise.all([blocked,next,...stall.closed]));
      assert.ok(cancelled.every(r=>r.status==='rejected'&&r.reason.code==='ABORT_ERR'));
      assert.ok(client.state().owned);
    }finally{stop.abort();stall.dispose();}
  });

test('a shared stalled grid handshake ends only after its last reader leaves', {timeout:12000},async t=>{
  const {server,client,manager,read,open,counts,bytes}=await sharedCards(t);
  const stall=stallGridDials(server,1);
  const first=randomUUID(),second=randomUUID();
  try{
    const a=read(undefined,480,undefined,first);
    await promptly(stall.ready);
    const b=read(undefined,480,undefined,second);
    manager.cancelGridCovers([first]);
    assert.equal((await a).ok,false);
    await client.renew();
    assert.ok(!stall.peers[0].destroyed);
    manager.cancelGridCovers([second]);
    assert.equal((await b).ok,false);
    await promptly(stall.closed[0]);
    assert.equal(counts.gets,0);
    open();
    assert.deepEqual(Buffer.from(await (await read()).arrayBuffer()),bytes);
    assert.equal(counts.gets,1);
    assert.equal(manager.coverRequests.size,0);
    assert.equal(manager.cache.reserved,0);
    assert.ok(client.state().owned);
  }finally{open();stall.dispose();}
});

test('a stalled media handshake is retired on release even with a separate reader signal',
  {timeout:12000},async t=>{
    const {server,manager,client,connect}=await fixture(t);
    await connect();
    const item=(await client.query('work-detail',{id:'41'})).mediaCover;
    const stall=stallGridDials(server,2);
    const reader=new AbortController(),old=client.signal();
    try{
      const pending=Promise.allSettled([false,true].map(head=>
        manager.raw(item,{signal:reader.signal,head,card:!head})));
      await promptly(stall.ready);
      await client.release();
      const [outcomes]=await promptly(Promise.all([pending,...stall.closed]));
      assert.ok(old.aborted&&!reader.signal.aborted);
      assert.ok(outcomes.every(v=>v.status==='rejected'));
      await connect();
      const live=await manager.raw(item,{signal:client.signal(),card:true});
      const chunks=[];
      for await(const chunk of live)chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks),png);
    }finally{reader.abort();stall.dispose();}
  });

test('old per-card abort signals cannot close a reused verified connection',async t=>{
  const {manager,client,connect,server}=await fixture(t);
  await connect();
  const item=(await client.query('work-detail',{id:'41'})).mediaCover;
  const sockets=new Set();
  const waiting=Promise.withResolvers(),unblock=Promise.withResolvers();
  interceptRequests(server,(req,res)=>{
    if(!req.url.startsWith('/v1/media?'))return false;
    sockets.add(req.socket);
    if(req.headers['x-cangxia-media-check']){
      waiting.resolve();
      unblock.promise.then(()=>res.end());
      return true;
    }
    return false;
  });
  const first=new AbortController(),second=new AbortController();
  try{
    const response=await manager.raw(item,{head:true,signal:first.signal});
    assert.equal(response.statusCode,200);
    const revisit=manager.raw(item,{head:true,guard:true,signal:second.signal});
    await promptly(waiting.promise);
    first.abort();
    unblock.resolve();
    assert.equal((await revisit).statusCode,200);
    assert.equal(sockets.size,1);
    assert.ok(client.state().owned);
  }finally{unblock.resolve();first.abort();second.abort();}
});

async function inspectById(f,id) {
  const c=f.client;
  const view=await c.query('list-works',{source:'all'});
  const {id:run}=await c.command({kind:'start-check',entityVersion:0,operationId:randomUUID(),
    payload:{kind:'files',selection:{source:'all',revision:view.revision,scope:view.scope,all:false,ids:[id],confirmedCount:1}}});
  for(let i=0;i<150;i++){
    const page=await c.query('check-page',{id:run});
    if(page.state!=='running'){
      assert.equal(page.state,'complete');
      assert.equal(page.items.length,1);
      return page.items[0];
    }
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail('file check did not settle');
}

test('full check renews two ctime-only image registrations once, keeps old URLs stale and original bytes unchanged',async t=>{
  const f=await fixture(t);
  await f.connect();
  const {client,library,downloads}=f;
  const items=async()=>(await client.query('work-detail',{id:'42'})).media.filter(m=>m.key.startsWith('image-'));
  const saved=()=>downloads.store.resources('42').filter(r=>r.key.startsWith('image-'));
  const stamps=()=>saved().map(r=>{
    const s=fs.lstatSync(path.join(downloads.layout.media,r.relative_path),{bigint:true});
    return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,r.sha256];
  });
  const read=async (item,options={})=>{
    const response=await pinnedMedia(client.config,client.grant,item,{signal:client.signal(),...options});
    const data=[];
    for await(const chunk of response)data.push(chunk);
    return [response.statusCode,Buffer.concat(data)];
  };
  const queue=()=>library.read(db=>db.prepare('SELECT id,body FROM download_manifests ORDER BY id').all());
  const before=await items(),initial=stamps(),jobs=queue();
  assert.equal(before.length,2);
  const mark=()=>library.read(db=>db.prepare("SELECT resource_id,json_extract(body,'$.registeredChangeNs') c FROM file_commits WHERE work_id='42' AND resource_id LIKE '42:image-%' AND stage='registered' ORDER BY resource_id").all().map(r=>r.c));
  library.write(db=>assert.equal(db.prepare("UPDATE file_commits SET body=json_set(body,'$.registeredChangeNs','1') WHERE stage='registered' AND resource_id LIKE '42:image-%'").run().changes,2));
  for(const item of before)assert.equal((await read(item))[0],409);
  assert.deepEqual(mark(),['1','1']);
  const count=f.full();
  const result=await inspectById(f,'42');
  assert.equal(result.fileStatus,'complete');
  assert.equal(f.full()-count,downloads.store.resources('42').length,'only one full verification per file');
  const fresh=await items();
  assert.equal(fresh.length,2);
  assert.deepEqual(mark(),initial.map(s=>String(s[4])));
  for(let i=0;i<2;i++){
    const item=fresh[i];
    assert.notEqual(item.version,before[i].version);
    assert.equal((await read(before[i]))[0],409);
    assert.equal((await read(item,{head:true}))[0],200);
    assert.deepEqual(await read(item,{range:'bytes=0-15'}),[206,png.subarray(0,16)]);
    assert.deepEqual(await read(item),[200,png]);
  }
  await inspectById(f,'42');
  assert.deepEqual(await items(),fresh);
  assert.deepEqual(stamps(),initial);
  assert.deepEqual(queue(),jobs);
});

for(const problem of ['mtime','same-size bytes','replacement','changed during scan','pending batch','no stamp','paused job','stale target']){
  test('ctime-only update preserves all versions on '+problem,async t=>{
    let afterFirst;
    const f=await fixture(t,{removalHook(stage,asset){
      if(stage==='beforeResourceVerify'&&asset.id==='42:image-1')afterFirst?.();
    }});
    await f.connect();
    const {library,downloads}=f;
    const rows=()=>library.read(db=>db.prepare(`SELECT a.id,a.revision,f.body FROM archive_assets a
      JOIN file_commits f ON f.resource_id=a.id WHERE a.id LIKE '42:image-%' AND f.stage='registered' ORDER BY a.id`).all());
    const filename=key=>path.join(downloads.layout.media,downloads.store.resources('42').find(r=>r.key===key).relative_path);
    const first=filename('image-0'),second=filename('image-1');
    const workRevision=()=>library.read(db=>db.prepare("SELECT revision FROM download_work_versions WHERE work_id='42'").get().revision);
    library.write(db=>{
      db.exec("UPDATE file_commits SET body=json_set(body,'$.registeredChangeNs','1') WHERE stage='registered' AND resource_id LIKE '42:image-%'");
      if(problem==='no stamp')db.exec("UPDATE file_commits SET body=json_remove(body,'$.registeredChangeNs') WHERE resource_id LIKE '42:image-%'");
      if(problem==='pending batch'){
        db.exec("INSERT INTO download_batches VALUES ('batch','test','missing','{}','{}',1,'pending',1)");
        db.exec("INSERT INTO download_batch_items SELECT 'batch',work_id,revision,'pending',NULL FROM download_work_versions WHERE work_id='42'");
      }
      if(problem==='paused job')db.exec("UPDATE download_jobs SET state='paused' WHERE work_id='42'");
    });
    if(problem==='mtime')fs.utimesSync(second,1,1);
    if(problem==='same-size bytes'){
      const data=fs.readFileSync(second);data[data.length-1]^=1;fs.writeFileSync(second,data);
      library.write(db=>db.prepare("UPDATE file_commits SET body=json_set(body,'$.mtimeNs',?) WHERE resource_id='42:image-1'")
        .run(String(fs.statSync(second,{bigint:true}).mtimeNs)));
    }
    if(problem==='replacement'){
      fs.renameSync(second,second+'.first');
      fs.copyFileSync(second+'.first',second);
    }
    if(problem==='changed during scan')afterFirst=()=>fs.utimesSync(first,1,1);
    if(problem==='stale target')afterFirst=()=>library.write(db=>db.exec("UPDATE works SET title='edited' WHERE id='42'"));
    const before=rows(),revision=workRevision();
    assert.equal(before.length,2);
    const result=await inspectById(f,'42');
    assert.deepEqual(rows(),before);
    if(problem==='pending batch'||problem==='paused job')assert.equal(workRevision(),revision);
    if(problem!=='no stamp')assert.equal(result.fileStatus,'blocked');
  });
}
