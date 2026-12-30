import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openLibrary, CURRENT_SCHEMA } from '../../server/library.mjs';
import { inspectUpgrade, applyUpgrade } from '../../server/upgrade.mjs';
import { getJob } from '../../server/download-records.mjs';

const entry = fileURLToPath(new URL('../../server/start.mjs', import.meta.url));
const v1 = new URL('../../server/schema/v1.sql', import.meta.url);
const imageDigest = 'sha256:' + 'b'.repeat(64);
const digest = (data) => createHash('sha256').update(data).digest('hex');
const dbFile = (root) => path.join(root, 'cangxia-server', 'library.sqlite');
const owner = (root) => path.join(root, 'cangxia-server', 'identity.json');
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cangxia-formal-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
}
function command(root, expectedId) {
  return {
    root,
    expectedId,
    from: 1,
    to: CURRENT_SCHEMA,
    imageDigest,
    approval: {
      confirmed: true,
      operationId: randomUUID(),
      libraryId: expectedId,
      from: 1,
      to: CURRENT_SCHEMA,
      imageDigest
    }
  };
}
function cli(...args) {
  return JSON.parse(
    execFileSync(process.execPath, [entry, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  );
}
function oldLibrary(t) {
  const root = temporary(t),
    libraryId = randomUUID(),
    data = path.dirname(dbFile(root));
  fs.mkdirSync(data);
  for (const name of ['media', 'snapshots']) fs.mkdirSync(path.join(data, name));
  fs.writeFileSync(owner(root), JSON.stringify({ appId: 'local.cangxia.server', libraryId }));
  const db = new DatabaseSync(dbFile(root));
  db.exec(fs.readFileSync(v1, 'utf8'));
  db.exec('PRAGMA application_id=0x43585346; PRAGMA user_version=1');
  db.prepare('INSERT INTO library_identity VALUES (1,?,?)').run('local.cangxia.server', libraryId);
  db.exec(`INSERT INTO works VALUES ('9007199254740993123','A','{}'),('9007199254740993124','B','{}');
    INSERT INTO work_tags VALUES ('9007199254740993123','旅行');
    INSERT INTO source_members VALUES ('folder:1','9007199254740993123',2),('total','9007199254740993123',7);
    INSERT INTO download_jobs VALUES ('job-1','9007199254740993124','queued');`);
  const bytes = Buffer.from('sample media bytes');
  fs.writeFileSync(path.join(data, 'media', 'photo.jpg'), bytes);
  db.prepare('INSERT INTO media_files VALUES (?,?,?,?,?)').run(
    'm1',
    '9007199254740993123',
    'photo.jpg',
    bytes.length,
    digest(bytes)
  );
  db.close();
  return { root, libraryId };
}

test('explicit clean init is the sole bootstrap path, normal CLI starts perform no migration', (t) => {
  const root = temporary(t);
  assert.equal(cli('inspect', '--root', root).state, 'empty');
  assert.throws(() => cli('start', '--root', root));
  assert.deepEqual(fs.readdirSync(root), []);
  const { libraryId, state } = cli('init', '--root', root);
  assert.equal(state, 'ready');
  assert.match(libraryId, /^[0-9a-f-]{36}$/);
  const before = fs.readFileSync(dbFile(root));
  assert.equal(cli('inspect', '--root', root, '--library-id', libraryId).state, 'ready');
  assert.throws(() => cli('start', '--root', root, '--library-id', libraryId));
  assert.throws(() => cli('init', '--root', root));
  assert.throws(() => cli('start', '--root', root, '--library-id', randomUUID()));
  assert.deepEqual(fs.readFileSync(dbFile(root)), before);
  const handle = openLibrary({ root, expectedId: libraryId });
  handle.write((db) => db.prepare('INSERT INTO works VALUES (?,?,?)').run('1', 'works', '{}'));
  assert.throws(() =>
    handle.write((db) => {
      db.exec('DELETE FROM works');
      throw Error('cancel');
    })
  );
  assert.equal(
    handle.read((db) => db.prepare('SELECT title FROM works').get().title),
    'works'
  );
  handle.close();
});

test('foreign files, backup and probe volumes, hardlinked databases, and symlinked ancestors fail closed', (t) => {
  for (const name of ['old-backup.sqlite', '.feasibility-probe', 'foreign.txt']) {
    const root = temporary(t);
    fs.writeFileSync(path.join(root, name), 'original');
    assert.throws(() => openLibrary({ root, mode: 'init' }));
    assert.deepEqual(fs.readdirSync(root), [name]);
    assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), 'original');
  }
  const { root, libraryId } = oldLibrary(t);
  const other = temporary(t);
  fs.linkSync(dbFile(root), path.join(other, 'foreign.db'));
  assert.throws(() => inspectUpgrade(root));
  fs.unlinkSync(path.join(other, 'foreign.db'));
  const alias = path.join(other, 'alias');
  fs.symlinkSync(root, alias, 'junction');
  assert.throws(() => openLibrary({ root: alias, expectedId: libraryId }));
  for (const appId of [0, 0x43585042]) {
    const db = new DatabaseSync(dbFile(root));
    db.exec('PRAGMA application_id=' + appId);
    db.close();
    const before = fs.readFileSync(dbFile(root));
    assert.throws(() => inspectUpgrade(root));
    assert.deepEqual(fs.readFileSync(dbFile(root)), before);
  }
});

test('startup and bad confirmations leave an existing old library byte-for-byte intact', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const before = fs.readFileSync(dbFile(root));
  const unapproved = cli('start', '--root', root, '--library-id', libraryId);
  assert.equal(unapproved.state, 'migration-required');
  assert.equal(unapproved.from, 1);
  assert.equal(unapproved.to, CURRENT_SCHEMA);
  assert.ok(unapproved.spaceRequired >= before.length);
  assert.ok(unapproved.reason && unapproved.impact && unapproved.rollback);
  assert.throws(() => openLibrary({ root, expectedId: libraryId }).write(() => {}));
  const valid = command(root, libraryId);
  for (const approval of [
    null,
    true,
    {},
    { ...valid.approval, confirmed: false },
    { ...valid.approval, libraryId: randomUUID() },
    { ...valid.approval, to: CURRENT_SCHEMA + 1 },
    { ...valid.approval, from: 2 },
    { ...valid.approval, imageDigest: 'other' }
  ]) {
    await assert.rejects(applyUpgrade({ ...valid, approval }));
  }
  assert.deepEqual(fs.readFileSync(dbFile(root)), before);
  assert.deepEqual(fs.readdirSync(path.join(root, 'cangxia-server', 'snapshots')), []);
});

test('v18 DDL space exhaustion and process termination leave the v17 queue available for an approved retry', async t => {
  const {root,libraryId}=oldLibrary(t);
  const file=dbFile(root);
  const versions=await import('../../server/library.mjs');
  const db=new DatabaseSync(file);
  try {
    for(let v=1;v<17;v++)db.exec(versions['upgradeV'+v]);
    db.exec(`PRAGMA user_version=17;
      PRAGMA journal_mode=DELETE;
      INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
        VALUES ('batch','42','1','boot',1,'finalizing','today');
      INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
        VALUES ('step','batch',0,'total','test','quick','finalizing');
      WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<500)
        INSERT INTO works SELECT 'work'||i,'test','{}' FROM ids;
      INSERT INTO read_finalizers(run_id,work_id,operation_id)
        SELECT 'step',id,'operation' FROM works WHERE id LIKE 'work%';`);
    const pages=db.prepare('PRAGMA page_count').get().page_count;
    db.exec('PRAGMA max_page_count='+pages);
    assert.throws(()=>db.exec('BEGIN IMMEDIATE;'+versions.upgradeV17),e=>e.errcode===13);
    if (db.isTransaction) db.exec('ROLLBACK');
    assert.equal(versions.verifyIdentity(db,libraryId),17);
  } finally {db.close();}
  // Exit after the DDL and user_version but before the receipt and COMMIT.
  const module=new URL('../../server/library.mjs',import.meta.url).href;
  assert.throws(()=>execFileSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    import {upgradeV17} from ${JSON.stringify(module)};
    import fs from 'node:fs';
    const db=new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA cache_size=3; BEGIN IMMEDIATE;'+upgradeV17+'PRAGMA user_version=18;');
    fs.writeSync(1,'before commit');
    process.kill(process.pid,'SIGKILL');
  `,file],{stdio:'pipe'}),error=>String(error.stdout)==='before commit');
  const altered=temporary(t);
  fs.cpSync(path.dirname(file),path.dirname(dbFile(altered)),{recursive:true});
  const bytes=fs.readFileSync(dbFile(altered));
  const offset=bytes.indexOf(libraryId);
  assert.ok(offset>0);
  bytes.write(randomUUID(),offset);
  fs.writeFileSync(dbFile(altered),bytes);
  assert.throws(()=>inspectUpgrade(altered,libraryId));
  assert.deepEqual(fs.readFileSync(dbFile(altered)),bytes);
  const before=digest(fs.readFileSync(file));
  assert.equal(inspectUpgrade(root,libraryId).from,17);
  assert.equal(digest(fs.readFileSync(file)),before);
  const request=command(root,libraryId);
  request.from=request.approval.from=17;
  await applyUpgrade(request);
  const reopened=openLibrary({root,expectedId:libraryId});
  try {
    reopened.read(db=>{
      assert.equal(db.prepare("SELECT count(*) n FROM read_finalizers WHERE status='pending'").get().n,500);
      assert.equal(db.prepare("SELECT state FROM download_jobs WHERE id='job-1'").get().state,'queued');
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    });
  } finally {reopened.close();}
});

test('v18 queue upgrade initializes an empty media gate without guessing older deadlines',async t=>{
  const {root,libraryId}=oldLibrary(t);
  const versions=await import('../../server/library.mjs');
  const prior=new DatabaseSync(dbFile(root));
  try {
    for(let v=1;v<18;v++)prior.exec(versions['upgradeV'+v]);
    prior.exec(`PRAGMA user_version=18;
      UPDATE download_options SET paused=1;
      UPDATE download_jobs SET state='waiting-rate' WHERE id='job-1';`);
    assert.equal(versions.verifyIdentity(prior,libraryId),18);
  } finally {prior.close();}
  const before=digest(fs.readFileSync(dbFile(root)));
  const preview=inspectUpgrade(root,libraryId);
  assert.equal(preview.from,18);
  assert.match(preview.reason,/限流/);
  const req=command(root,libraryId);
  req.from=18;
  await assert.rejects(applyUpgrade(req),/approval/);
  assert.equal(digest(fs.readFileSync(dbFile(root))),before);
  req.approval.from=18;
  const receipt=await applyUpgrade(req);
  assert.deepEqual(await applyUpgrade(req),receipt);
  const verify=db=>{
    assert.equal(db.prepare("SELECT state FROM download_jobs WHERE id='job-1'").get().state,'waiting-rate');
    assert.equal(db.prepare('SELECT paused FROM download_options').get().paused,1);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  };
  const lib=openLibrary({root,expectedId:libraryId});
  try {
    lib.read(db=>{
      assert.equal(db.prepare('SELECT count(*) n FROM media_limits').get().n,0);
      verify(db);
    });
  } finally {lib.close();}
  const sealed=new DatabaseSync(path.join(root,'cangxia-server',receipt.snapshot,'library.sqlite'),{readOnly:true});
  try {assert.equal(versions.verifyIdentity(sealed,libraryId),18);verify(sealed);}
  finally {sealed.close();}
});

test('upgrading v17 preserves pending archive work and leaves an independently readable rollback snapshot', async t => {
  const {root,libraryId}=oldLibrary(t);
  const versions=await import('../../server/library.mjs');
  const prior=new DatabaseSync(dbFile(root));
  const state=db=>['read_finalizers','read_steps','read_batches','archive_state','download_jobs','source_members',
    'media_files','download_batch_items','download_batches'].map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  let original;
  try {
    for(let v=1;v<17;v++)prior.exec(versions['upgradeV'+v]);
    prior.exec(`PRAGMA user_version=17;
      INSERT INTO read_batches(id,uid,auth_epoch,owner_boot,owner_generation,status,started)
        VALUES ('batch','42','1','boot',1,'finalizing','today');
      INSERT INTO read_steps(id,batch_id,ordinal,source_id,name,mode,status)
        VALUES ('step','batch',0,'total','收藏','quick','finalizing');
      INSERT INTO read_finalizers(run_id,work_id,operation_id)
        VALUES ('step','9007199254740993123','operation');
      UPDATE archive_state SET error='older reason' WHERE work_id='9007199254740993123';
      INSERT INTO download_batches VALUES ('queue','account','missing','{}','{}',1,'paused',1);
      INSERT INTO download_batch_items(batch,work_id,version) VALUES ('queue','9007199254740993124',7);`);
    assert.equal(versions.verifyIdentity(prior,libraryId),17);
    original=state(prior);
  } finally {prior.close();}
  const before=digest(fs.readFileSync(dbFile(root)));
  const preview=inspectUpgrade(root,libraryId);
  assert.equal(preview.state,'migration-required');
  assert.equal(preview.from,17);
  assert.match(preview.reason,/归档/);
  const req=command(root,libraryId);
  req.from=17;
  await assert.rejects(applyUpgrade(req),/approval/);
  assert.equal(digest(fs.readFileSync(dbFile(root))),before);
  req.approval.from=17;
  const receipt=await applyUpgrade(req);
  assert.deepEqual(await applyUpgrade(req),receipt);
  const library=openLibrary({root,expectedId:libraryId});
  try {
    library.read(db=>{
      assert.deepEqual(state(db),original);
      const failure=db.prepare('SELECT * FROM archive_failures').get();
      assert.equal(failure.scope,'unknown');
      assert.equal(failure.stage,'legacy');
      assert.equal(failure.first_at,null);
      assert.equal(failure.occurrences,0);
      assert.equal(failure.resolution,null);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      assert.equal(db.prepare("SELECT count(*) n FROM read_finalizers INDEXED BY pending_archive_work WHERE status='pending'").get().n,1);
    });
  } finally {library.close();}
  const file=path.join(root,'cangxia-server',receipt.snapshot,'library.sqlite');
  const sealed=new DatabaseSync(file,{readOnly:true});
  try {
    assert.equal(versions.verifyIdentity(sealed,libraryId),17);
    assert.deepEqual(state(sealed),original);
    assert.equal(sealed.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='archive_failures'").get().n,0);
  } finally {sealed.close();}
  const manifest=fs.readFileSync(path.join(path.dirname(file),'manifest.json'));
  assert.equal(digest(manifest),receipt.manifestSha256);
  assert.equal(digest(fs.readFileSync(file)),JSON.parse(manifest).databaseSha256);
});

test('online snapshot and durable retry receipt include committed WAL rows and media inventory', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const db = new DatabaseSync(dbFile(root));
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO works VALUES ('wal-only','WAL','{}')"
    );
    assert.ok(fs.statSync(dbFile(root) + '-wal').size > 32);
    const req = command(root, libraryId);
    const receipt = await applyUpgrade(req);
    assert.equal(receipt.libraryId, libraryId);
    assert.equal(receipt.imageDigest, imageDigest);
    const directory = path.join(root, 'cangxia-server', receipt.snapshot);
    const snap = new DatabaseSync(path.join(directory, 'library.sqlite'), { readOnly: true });
    assert.equal(snap.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(snap.prepare("SELECT title FROM works WHERE id='wal-only'").get().title, 'WAL');
    snap.close();
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json')));
    assert.deepEqual(manifest.counts, {
      works: 3,
      work_tags: 1,
      source_members: 2,
      download_jobs: 1,
      media_files: 1
    });
    assert.deepEqual(manifest.media, [
      {
        id: 'm1',
        work_id: '9007199254740993123',
        relative_path: 'photo.jpg',
        size: 18,
        sha256: digest('sample media bytes')
      }
    ]);
    assert.equal(manifest.databaseSha256, digest(fs.readFileSync(path.join(directory, 'library.sqlite'))));
    assert.equal(receipt.manifestSha256, digest(fs.readFileSync(path.join(directory, 'manifest.json'))));
    assert.equal(inspectUpgrade(root).state, 'ready');
    const replay = cli(
      'upgrade',
      '--root',
      root,
      '--library-id',
      libraryId,
      '--from',
      '1',
      '--to',
      String(CURRENT_SCHEMA),
      '--image-digest',
      imageDigest,
      '--approval',
      JSON.stringify(req.approval)
    );
    assert.deepEqual(replay, receipt);
    await assert.rejects(applyUpgrade(command(root, libraryId)));
    assert.equal(fs.readdirSync(path.dirname(directory)).length, 1);
    assert.equal(
      fs.readFileSync(path.join(root, 'cangxia-server', 'media', 'photo.jpg'), 'utf8'),
      'sample media bytes'
    );
  } finally {
    db.close();
  }
});

test('a writer at an unsafe boundary blocks migration; a transaction and peer approval cannot enter during backup', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const writer = new DatabaseSync(dbFile(root));
  try {
    writer.exec('BEGIN IMMEDIATE');
    const req = command(root, libraryId);
    await assert.rejects(applyUpgrade(req));
    assert.deepEqual(fs.readdirSync(path.join(root, 'cangxia-server', 'snapshots')), []);
    writer.exec('ROLLBACK');
    const pending = applyUpgrade(req);
    assert.throws(() => writer.exec("INSERT INTO works VALUES ('race','late','{}')"), /locked|busy/i);
    await assert.rejects(applyUpgrade(command(root, libraryId)));
    await pending;
    assert.equal(writer.prepare('SELECT count(*) AS n FROM works').get().n, 2);
  } finally {
    writer.close();
  }
});

test('snapshot validation and migration failures keep old version and all original data', async (t) => {
  for (const failure of ['snapshot', 'migration']) {
    const { root, libraryId } = oldLibrary(t);
    const db = new DatabaseSync(dbFile(root));
    if (failure === 'snapshot') {
      db.exec("PRAGMA foreign_keys=OFF; INSERT INTO work_tags VALUES ('missing-work','bad reference')");
    } else {
      db.exec("INSERT INTO media_files SELECT 'm2',work_id,relative_path,size,sha256 FROM media_files");
    }
    db.close();
    const before = fs.readFileSync(dbFile(root));
    await assert.rejects(
      applyUpgrade(command(root, libraryId)),
      failure === 'snapshot' ? /integrity|foreign key/i : /unique/i
    );
    const failedSnapshot = inspectUpgrade(root);
    assert.equal(failedSnapshot.from, 1);
    assert.deepEqual(fs.readFileSync(dbFile(root)), before);
    if (failure === 'migration') {
      const snapshots = path.join(root, 'cangxia-server', 'snapshots');
      const [id] = fs.readdirSync(snapshots);
      assert.equal(JSON.parse(fs.readFileSync(path.join(snapshots, id, 'manifest.json'))).from, 1);
      const existing = new DatabaseSync(dbFile(root), { readOnly: true });
      assert.equal(
        existing.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='upgrade_receipts'").get().n,
        0
      );
      existing.close();
    }
  }
});

test('required missing WAL fails before SQLite opens it; cleanly checkpointed WAL mode libraries still open', (t) => {
  const { root } = oldLibrary(t);
  const db = new DatabaseSync(dbFile(root));
  db.exec('PRAGMA journal_mode=WAL');
  db.close();
  assert.equal(fs.existsSync(dbFile(root) + '-wal'), false);
  const detached = temporary(t);
  fs.cpSync(root, detached, { recursive: true });
  assert.equal(inspectUpgrade(root).state, 'migration-required');
  // A normal SQLite read-only transaction may create empty WAL-index sidecars
  // on the mounted live database. The detached fixture still has none.
  const marker = JSON.parse(fs.readFileSync(owner(detached)));
  fs.writeFileSync(owner(detached), JSON.stringify({ ...marker, requiredWal: true }));
  assert.throws(() => inspectUpgrade(detached), /WAL/);
  assert.equal(fs.existsSync(dbFile(detached) + '-wal'), false);
});

test('invalid init UUID fails before claiming an empty mount, unknown control files and schema fail closed', (t) => {
  const root = temporary(t);
  assert.throws(() => openLibrary({ root, mode: 'init', expectedId: null }));
  assert.deepEqual(fs.readdirSync(root), []);
  const old = oldLibrary(t);
  const snapshots = path.join(old.root, 'cangxia-server', 'snapshots');
  fs.writeFileSync(path.join(snapshots, 'foreign-archive'), 'foreign');
  assert.throws(() => inspectUpgrade(old.root));
  fs.unlinkSync(path.join(snapshots, 'foreign-archive'));
  const db = new DatabaseSync(dbFile(old.root));
  db.exec('CREATE TRIGGER unknown_change AFTER INSERT ON works BEGIN DELETE FROM work_tags; END');
  db.close();
  assert.throws(() => inspectUpgrade(old.root));
});

test('space check stops before the first snapshot byte or schema change', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const before = fs.readFileSync(dbFile(root));
  t.mock.method(fs, 'statfsSync', () => ({ bsize: 4096n, bavail: 1n }));
  await assert.rejects(applyUpgrade(command(root, libraryId)), /space/i);
  assert.deepEqual(fs.readFileSync(dbFile(root)), before);
  assert.deepEqual(fs.readdirSync(path.join(root, 'cangxia-server', 'snapshots')), []);
});

test('a supplied approval is bound once across the asynchronous backup', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const req = command(root, libraryId);
  const confirmed = structuredClone(req);
  const pending = applyUpgrade(req);
  req.approval.operationId = randomUUID();
  req.imageDigest = 'sha256:' + 'c'.repeat(64);
  const receipt = await pending;
  assert.equal(receipt.operationId, confirmed.approval.operationId);
  assert.equal(receipt.imageDigest, confirmed.imageDigest);
  assert.deepEqual(await applyUpgrade(confirmed), receipt);
});

test('known required WAL rejects an empty or malformed replacement', (t) => {
  const { root } = oldLibrary(t);
  fs.writeFileSync(
    owner(root),
    JSON.stringify({ ...JSON.parse(fs.readFileSync(owner(root))), requiredWal: true })
  );
  fs.writeFileSync(dbFile(root) + '-wal', Buffer.alloc(4120));
  assert.throws(() => inspectUpgrade(root), /WAL/);
});

test('snapshot publication must preserve the verified database bytes and manifest before migration commits', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const before = fs.readFileSync(dbFile(root));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.basename(from).startsWith('.pending-'))
      fs.appendFileSync(path.join(to, 'manifest.json'), 'corrupted');
  });
  await assert.rejects(applyUpgrade(command(root, libraryId)), /snapshot/i);
  assert.deepEqual(fs.readFileSync(dbFile(root)), before);
  assert.equal(inspectUpgrade(root).from, 1);
  assert.deepEqual(fs.readdirSync(path.join(root, 'cangxia-server', 'snapshots')), []);
});

test('substitution of the private snapshot directory must never delete files on the replacement target', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const foreign = temporary(t);
  const sentinel = path.join(foreign, 'library.sqlite');
  fs.writeFileSync(sentinel, 'keep');
  const parent = path.join(root, 'cangxia-server', 'snapshots');
  const pending = applyUpgrade(command(root, libraryId));
  const [stage] = fs.readdirSync(parent);
  const old = path.join(parent, stage);
  try {
    fs.renameSync(old, old + '-saved');
  } catch (error) {
    // Windows locks the active SQLite destination. Its storage guarantee
    // prevents this substitution during backup.
    if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
    await pending;
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
    return;
  }
  fs.symlinkSync(foreign, old, 'junction');
  await assert.rejects(pending);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  const original = new DatabaseSync(dbFile(root), { readOnly: true });
  try {
    assert.equal(original.prepare('PRAGMA user_version').get().user_version, 1);
  } finally {
    original.close();
  }
});

test('inspect honors another process exclusive rollback transaction without any on-disk journal', (t) => {
  const { root } = oldLibrary(t);
  const db = new DatabaseSync(dbFile(root));
  try {
    db.exec('BEGIN EXCLUSIVE');
    assert.equal(fs.existsSync(dbFile(root) + '-journal'), false);
    assert.throws(() => cli('inspect', '--root', root), /locked|busy/i);
  } finally {
    db.close();
  }
});

test('a second process cannot obtain a rollback-mode write reservation during snapshot', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  const pending = applyUpgrade(command(root, libraryId));
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]);
    try { db.exec('BEGIN IMMEDIATE'); console.log('acquired'); }
    catch (error) { console.log(error.errcode); }
    finally { db.close(); }
  `,
      dbFile(root)
    ],
    { encoding: 'utf8' }
  ).trim();
  await pending;
  assert.equal(result, '5', 'SQLITE_BUSY expected from the competing OS process');
});

test('a compatible read-only data file cannot report writable service readiness', (t) => {
  const root = temporary(t);
  const { libraryId } = cli('init', '--root', root);
  const file = dbFile(root);
  const before = fs.readFileSync(file);
  fs.chmodSync(file, 0o444);
  try {
    assert.throws(() => cli('start', '--root', root, '--library-id', libraryId));
    assert.deepEqual(fs.readFileSync(file), before);
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

function crashWriter(root) {
  const file = dbFile(root);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=DELETE; WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<120)
    INSERT INTO works SELECT 'spill-'||i,'committed',json_quote(hex(zeroblob(2200))) FROM n;`);
  db.close();
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size=3; BEGIN IMMEDIATE; UPDATE works SET title='UNCOMMITTED',body=json_quote(hex(zeroblob(3400)))");
    process.kill(process.pid,'SIGKILL');
  `,
        file
      ],
      { stdio: 'pipe' }
    )
  );
  assert.equal(
    fs
      .readFileSync(file + '-journal')
      .subarray(0, 8)
      .toString('hex'),
    'd9d505f920a163d7'
  );
}

test('an approved retry safely recovers a real crashed writer; preview and wrong identity leave both files intact', async (t) => {
  const { root, libraryId } = oldLibrary(t);
  crashWriter(root);
  const file = dbFile(root);
  const hashes = () => [file, file + '-journal'].map((p) => digest(fs.readFileSync(p)));
  const before = hashes();
  const validMarker = fs.readFileSync(owner(root));
  const foreignId = randomUUID();
  fs.writeFileSync(owner(root), JSON.stringify({ appId: 'local.cangxia.server', libraryId: foreignId }));
  await assert.rejects(applyUpgrade(command(root, foreignId)));
  assert.deepEqual(hashes(), before);
  fs.writeFileSync(owner(root), validMarker);
  const preview = inspectUpgrade(root);
  assert.equal(preview.state, 'migration-required');
  assert.deepEqual(hashes(), before);
  await applyUpgrade(command(root, libraryId));
  const current = openLibrary({ root, expectedId: libraryId });
  assert.equal(
    current.read((db) => db.prepare("SELECT count(*) n FROM works WHERE title='committed'").get().n),
    120
  );
  assert.equal(
    current.read((db) => db.prepare("SELECT count(*) n FROM works WHERE title='UNCOMMITTED'").get().n),
    0
  );
  current.close();
});

for(const from of [19,20,21,22,23,24,25,26,27])test(`v${from} upgrade preserves target evidence, paused jobs and the original recoverable snapshot`,async t=>{
  const {root,libraryId}=oldLibrary(t);
  const versions=await import('../../server/library.mjs');
  const file=dbFile(root);
  const db=new DatabaseSync(file);
  const select=conn=>conn.prepare('SELECT run,ordinal,work_id,result FROM maintenance_items ORDER BY ordinal').all();
  const id='9007199254740993123';
  const plan={id,instanceId:randomUUID(),expected:['video'],candidates:{video:['https://fixture.invalid/held']}};
  const held={id,workId:id,instanceId:plan.instanceId,state:'paused',manualHold:true};
  let original;
  try{
    for(let i=1;i<from;i++)db.exec(versions['upgradeV'+i]);
    db.exec(`PRAGMA user_version=${from};PRAGMA journal_mode=DELETE;
      INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES ('old','test','files','paused',1);
      INSERT INTO maintenance_items(run,ordinal,work_id,result) VALUES
        ('old',2,'9007199254740993124','{"workId":"9007199254740993124","issues":[]}');
      UPDATE download_options SET paused=1;
      UPDATE download_jobs SET state='paused' WHERE id='job-1';
      INSERT INTO media_limits VALUES('account',123456,1);`);
    if(from>=21)db.exec(`INSERT INTO maintenance_items(run,ordinal,work_id,result,target_version,repair_scope)
      VALUES('old',1,'9007199254740993123',NULL,7,'{"version":1}')`);
    else db.exec("INSERT INTO maintenance_items(run,ordinal,work_id,result) VALUES ('old',1,'9007199254740993123',NULL)");
    if(from>=20)db.exec('UPDATE maintenance_items SET target_version=CASE WHEN ordinal=1 THEN 7 ELSE 0 END');
    if(from>=27){
      const body=JSON.stringify(plan);
      db.prepare("INSERT INTO download_jobs VALUES(?,?,'paused')").run(id,id);
      db.prepare('INSERT INTO download_manifests(id,work_id,body) VALUES(?,?,?)')
        .run(id,id,JSON.stringify({...held,queuedPlan:{count:1,digest:digest(body)}}));
      db.prepare('INSERT INTO download_queued_plans VALUES(?,?)').run(id,body);
    }
    original=select(db);
    assert.equal(versions.verifyIdentity(db,libraryId),from);
  }finally{db.close();}
  const preview=inspectUpgrade(root,libraryId);
  assert.equal(preview.from,from);
  assert.equal(preview.state,'migration-required');
  assert.equal(preview.to,CURRENT_SCHEMA);
  assert.match(preview.reason,/检查/);
  const input=command(root,libraryId);
  input.from=input.approval.from=from;
  const unapproved=digest(fs.readFileSync(file));
  await assert.rejects(applyUpgrade({...input,approval:{...input.approval,confirmed:false}}));
  assert.equal(digest(fs.readFileSync(file)),unapproved);
  const module=new URL('../../server/library.mjs',import.meta.url).href;
  assert.throws(()=>execFileSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    import fs from 'node:fs';
    import {upgradeV${from} as upgrade} from ${JSON.stringify(module)};
    const db=new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE;'+upgrade+'PRAGMA user_version=${from+1};');
    fs.writeSync(1,'before commit');
    process.kill(process.pid,'SIGKILL');
  `,file],{stdio:'pipe'}),e=>String(e.stdout)==='before commit');
  assert.equal(inspectUpgrade(root,libraryId).from,from);
  const receipt=await applyUpgrade(input);
  assert.deepEqual(await applyUpgrade(input),receipt);
  const verify=conn=>{
    assert.deepEqual(select(conn),original);
    if(from>=27)assert.deepEqual(getJob(conn,id),{...held,...plan});
    assert.equal(conn.prepare('SELECT state FROM download_jobs WHERE id=?').get('job-1').state,'paused');
    assert.equal(conn.prepare('SELECT paused FROM download_options').get().paused,1);
    assert.equal(conn.prepare('SELECT resume_at FROM media_limits').get().resume_at,123456);
    assert.equal(conn.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(),[]);
  };
  const upgraded=openLibrary({root,expectedId:libraryId});
  try{
    upgraded.read(conn=>{
      verify(conn);
      assert.equal(conn.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='catalogue_credits'").get().n,1);
      assert.equal(conn.prepare('SELECT count(*) n FROM download_queued_plans').get().n,Number(from>=27));
      assert.deepEqual(conn.prepare('SELECT target_version FROM maintenance_items ORDER BY ordinal').all()
        .map(r=>r.target_version),from>=20?[7,0]:[null,null]);
      assert.equal(conn.prepare('SELECT count(repair_scope) n FROM maintenance_items').get().n,Number(from>=21));
      for(const table of ['backup_plans','backup_runs','backup_control_import','backup_work_ids','backup_decisions'])
        assert.equal(conn.prepare('SELECT count(*) n FROM '+table).get().n,0);
    });
  }finally{upgraded.close();}
  const sealed=new DatabaseSync(path.join(path.dirname(file),receipt.snapshot,'library.sqlite'),{readOnly:true});
  try{
    assert.equal(versions.verifyIdentity(sealed,libraryId),from);
    if(from<27)assert.throws(()=>sealed.prepare('SELECT * FROM download_queued_plans'),/no such table/);
    else assert.equal(sealed.prepare('SELECT count(*) n FROM download_queued_plans').get().n,1);
    verify(sealed);
    if(from<21)assert.throws(()=>sealed.prepare('SELECT repair_scope FROM maintenance_items'),/no such column/);
    else assert.equal(sealed.prepare('SELECT count(repair_scope) n FROM maintenance_items').get().n,1);
    if(from<22)assert.throws(()=>sealed.prepare('SELECT * FROM backup_plans'),/no such table/);
    else assert.equal(sealed.prepare('SELECT count(*) n FROM backup_plans').get().n,0);
    if(from<23)assert.throws(()=>sealed.prepare('SELECT * FROM backup_read_waits'),/no such table/);
    else assert.equal(sealed.prepare('SELECT count(*) n FROM backup_read_waits').get().n,0);
    if(from<24)assert.throws(()=>sealed.prepare('SELECT * FROM backup_source_windows'),/no such table/);
    else assert.equal(sealed.prepare('SELECT count(*) n FROM backup_source_windows').get().n,0);
    assert.equal(sealed.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='catalogue_text_fields'").get().n,Number(from>=25));
    assert.equal(sealed.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='catalogue_credits'").get().n,0);
    if(from>=20)assert.deepEqual(sealed.prepare('SELECT target_version FROM maintenance_items ORDER BY ordinal')
      .all().map(r=>r.target_version),[7,0]);
  }
  finally{sealed.close();}
});

test('repair scope is bound at admission and retirement preserves the original evidence',t=>{
  const root=temporary(t);
  const lib=openLibrary({root,mode:'init'});
  t.after(()=>lib.close());
  const scope=JSON.stringify({version:1,keys:['image-2']});
  lib.write(db=>{
    db.exec(`INSERT INTO works VALUES('77','one','{}');
      INSERT INTO maintenance_runs(id,account,kind,state,created) VALUES('r','test','repair','paused',1);`);
    const add=db.prepare("INSERT INTO maintenance_items(run,ordinal,work_id,target_version,repair_scope) VALUES('r',0,'77',?,?)");
    for(const value of ['[1]','{}','null','not-json','{"version":true}','{"version":2}'])assert.throws(()=>add.run(1,value));
    assert.throws(()=>add.run(null,scope));
    add.run(1,scope);
    assert.throws(()=>db.exec('UPDATE maintenance_items SET repair_scope=NULL'),/immutable/);
    assert.throws(()=>db.prepare('UPDATE maintenance_items SET repair_scope=?').run('{"version":1}'),/immutable/);
    db.exec("UPDATE maintenance_items SET result='{}'; INSERT OR REPLACE INTO works VALUES('77','two','{}')");
    const row=db.prepare("SELECT * FROM maintenance_items WHERE run='r'").get();
    assert.equal(row.target_version,0);
    assert.equal(row.repair_scope,scope);
    assert.equal(row.result,'{}');
  });
});

test('the current schema provisions an empty schedule without silently enrolling manual works or the source account',t=>{
  const root=temporary(t);
  const library=openLibrary({root,mode:'init'});
  t.after(()=>library.close());
  library.write(db=>{
    db.exec(`INSERT INTO source_account VALUES(1,'42','sample','profile');
      INSERT INTO works VALUES('1','first','{}');
      INSERT OR REPLACE INTO works VALUES('1','second','{}');
      INSERT INTO source_members VALUES('total','1',0,1)`);
    const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'backup_*'").all();
    assert.equal(tables.length,26);
    for(const {name} of tables){
      assert.match(name,/^backup_[a-z_]+$/);
      assert.equal(db.prepare('SELECT count(*) n FROM '+name).get().n,0,name);
    }
    assert.throws(()=>db.prepare(`INSERT INTO backup_plans
      (id,library_id,uid,revision,authorization,activated_after,scope,timezone,local_time)
      VALUES('test',?,'42',1,1,0,'all','UTC','03:00')`).run(library.libraryId),/import not ready/);
    assert.equal(db.prepare('SELECT count(*) n FROM download_jobs').get().n,0);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  });
});

for(const rehearsal of [false,true])test('v22 retains the old rollback state and quarantines detached exports, detached='+rehearsal,async t=>{
  const {root,libraryId}=oldLibrary(t);
  const versions=await import('../../server/library.mjs');
  const original=new DatabaseSync(dbFile(root));
  try{
    for(let v=1;v<22;v++)original.exec(versions['upgradeV'+v]);
    original.exec(`PRAGMA user_version=22;
      INSERT INTO source_account VALUES(1,'42','fixture','test-profile');
      INSERT INTO backup_control_import(singleton,library_id,uid,complete) SELECT 1,library_id,'42',1 FROM library_identity;
      INSERT INTO backup_plans SELECT 'p',library_id,'42',1,1,1,1,0,0,'folders','UTC','03:00',NULL,NULL FROM library_identity;
      INSERT INTO backup_runs VALUES('r','p','timer','2026-12-02T03:00',1,1,'former',1,'claimed',NULL);`);
  }finally{original.close();}
  const input=command(root,libraryId);
  input.approval.from=input.from=22;
  input.rehearsal=rehearsal;
  const receipt=await applyUpgrade(input);
  const current=openLibrary({root,expectedId:libraryId});
  try{
    current.read(db=>{
      assert.equal(db.prepare('SELECT enabled FROM backup_plans').get().enabled,1);
      assert.equal(db.prepare('SELECT state FROM backup_runs').get().state,'claimed');
      assert.equal(db.prepare('SELECT count(*) n FROM backup_read_waits').get().n,0);
    });
  }finally{current.close();}
  const sealed=new DatabaseSync(path.join(path.dirname(dbFile(root)),receipt.snapshot,'library.sqlite'),{readOnly:true});
  try{
    assert.equal(versions.verifyIdentity(sealed,libraryId),22);
    assert.equal(sealed.prepare('SELECT count(*) n FROM backup_plans WHERE enabled=? AND recovery_required=?')
      .get(Number(!rehearsal),Number(rehearsal)).n,1);
    assert.equal(sealed.prepare('SELECT state FROM backup_runs').get().state,rehearsal?'review':'claimed');
    assert.equal(sealed.prepare('SELECT profile_id FROM source_account').get().profile_id,rehearsal?null:'test-profile');
  }finally{sealed.close();}
});

test('v23 retains existing source boundaries and dates later folder additions independently',async t=>{
  const {root,libraryId}=oldLibrary(t);
  const versions=await import('../../server/library.mjs');
  const original=new DatabaseSync(dbFile(root));
  try{
    for(let v=1;v<23;v++)original.exec(versions['upgradeV'+v]);
    original.exec(`PRAGMA user_version=23;
      INSERT INTO source_account VALUES(1,'42','fixture','test-profile');
      INSERT INTO backup_control_import(singleton,library_id,uid,complete) SELECT 1,library_id,'42',1 FROM library_identity;
      INSERT INTO backup_plans SELECT 'p',library_id,'42',8,3,1,1,0,3,'all','UTC','03:00',NULL,NULL FROM library_identity;
      INSERT INTO backup_sources VALUES('p','total',1,1,NULL),('p','folder:77',1,0,NULL),('p','folder:77',2,1,NULL);
      INSERT INTO source_read_runs(generation,job_id,job_epoch,auth_epoch,uid,source_id,active)
        VALUES(9,'old',1,'prior','42','total',0);`);
  }finally{original.close();}
  const input=command(root,libraryId);
  input.approval.from=input.from=23;
  const receipt=await applyUpgrade(input);
  assert.deepEqual(await applyUpgrade(input),receipt);
  const current=openLibrary({root,expectedId:libraryId});
  try{
    current.write(db=>{
      assert.equal(db.prepare('SELECT count(*) n FROM backup_source_windows WHERE plan_after=3 AND activated_after=3').get().n,3);
      assert.equal(db.prepare('SELECT count(*) n FROM backup_pending_refs').get().n,0);
      db.exec("INSERT INTO backup_sources VALUES('p','folder:78',1,1,NULL)");
      assert.equal(db.prepare("SELECT activated_after n FROM backup_source_windows WHERE source_id='folder:78'").get().n,9);
      assert.throws(()=>db.exec("UPDATE backup_source_windows SET activated_after=1 WHERE source_id='total'"),/fixed source/);
      assert.throws(()=>db.exec("INSERT OR REPLACE INTO backup_source_windows VALUES('p','total',1,3,9)"),/fixed source/);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    });
  }finally{current.close();}
  const fallback=new DatabaseSync(path.join(path.dirname(dbFile(root)),receipt.snapshot,'library.sqlite'),{readOnly:true});
  try{
    assert.equal(versions.verifyIdentity(fallback,libraryId),23);
    assert.throws(()=>fallback.prepare('SELECT * FROM backup_source_windows'),/no such table/);
  }finally{fallback.close();}
});
