import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { catalogueRevision, confirmedSelection, visibleRecord } from './catalogue.mjs';
import { removeMembership } from './memberships.mjs';
import { createTrashAdapter } from './trash.mjs';
import { assertResourceCurrent, registeredAssetProof, withWorkFiles } from './files.mjs';
import { child } from './rehearsal-files.mjs';
import { failure } from './service-error.mjs';
import { writeDurably } from './library.mjs';

const error = (message) => failure(409, 'REMOVAL_REVIEW', message);
const stale = () => error('资料、选择或删除回执已变化，请重新预览。');
const checkBin = '请在 NAS 设置中核对共享文件夹的回收站、权限和保留期限，再用绿联回收站还原验证样本。';
const parse = (row) => row && { ...row, body: JSON.parse(row.body) };
const sourceOf = (key) =>
  key === 'total'
    ? { kind: 'total', id: '__all__' }
    : key?.startsWith('folder:')
      ? { kind: 'collection', id: key.slice(7) }
      : key?.startsWith('author:')
        ? { kind: 'author', id: key.slice(7) }
        : null;
const belongs = (owner, b) =>
  b.body.boot === owner.grant.bootId && b.body.generation === owner.grant.generation;
const sourceAccount = (db) =>
  db.prepare('SELECT uid FROM source_account WHERE singleton=1').get()?.uid ?? null;
const previewOwner = (owner) => ({ boot: owner.grant.bootId, generation: owner.grant.generation });
const allItems = (db, token) =>
  db.prepare('SELECT * FROM removal_items WHERE token=? ORDER BY ordinal').all(token).map(parse);
const putItem = (db, token, ordinal, id, body) =>
  db
    .prepare("INSERT INTO removal_items VALUES(?,?,?,'ready',?)")
    .run(token, ordinal, id, JSON.stringify(body));
function batch(db, token, owner) {
  const b = parse(
    db.prepare('SELECT * FROM removal_batches WHERE token=? AND account=?').get(token, owner.who.accountId)
  );
  if (!b) throw stale();
  return b;
}
function mark(db, token, state, body) {
  db.prepare('UPDATE removal_batches SET state=?,body=? WHERE token=?').run(
    state,
    JSON.stringify(body),
    token
  );
}
function newBatch(db, owner, scope, body) {
  const token = randomUUID(),
    revision = catalogueRevision(db);
  db.prepare("INSERT INTO removal_batches VALUES(?,?,?,?,'preview',?,?)").run(
    token,
    owner.who.accountId,
    scope,
    revision,
    Date.now(),
    JSON.stringify({ ...body, ...previewOwner(owner) })
  );
  return token;
}
function fileBusy(db, id, except = '', also = '') {
  return !!db
    .prepare(
      `SELECT 1 FROM download_jobs WHERE work_id=? AND state NOT IN ('complete','cancelled','failed')
    UNION ALL SELECT 1 FROM file_commits WHERE work_id=? AND stage NOT IN ('registered','cleaned','cancelled')
    UNION ALL SELECT 1 FROM archive_state WHERE work_id=? AND revision<>completed
    UNION ALL SELECT 1 FROM removal_items i JOIN removal_batches b ON b.token=i.token WHERE i.work_id=? AND b.token NOT IN (?,?)
    AND b.scope IN ('files','restore-files') AND ((b.state IN ('running','paused','restoring','checking') AND i.state='ready') OR (b.state='checking' AND i.ordinal=json_extract(b.body,'$.manual.ordinal'))) LIMIT 1`
    )
    .get(id, id, id, id, except, also);
}
export function removalOwnsFiles(db, id, statements={}) {
  statements.removal??=db.prepare(
    `SELECT 1 FROM removal_items i JOIN removal_batches b ON b.token=i.token WHERE i.work_id=?
    AND b.scope IN ('files','restore-files') AND ((b.state IN ('running','paused','restoring','checking') AND i.state='ready') OR (b.state='checking' AND i.ordinal=json_extract(b.body,'$.manual.ordinal'))) LIMIT 1`
  );
  return !!statements.removal.get(id);
}
function resource(db, file) {
  const row = db.prepare('SELECT * FROM archive_resources WHERE id=?').get(file.id);
  if (
    !row ||
    ['key', 'kind', 'mime', 'revision', 'work_id', 'relative_path', 'size', 'sha256'].some(
      (k) => row[k] !== file[k]
    )
  )
    throw stale();
  const proof = registeredAssetProof(db, file.work_id, row);
  if (!proof || JSON.stringify(proof.identity) !== JSON.stringify(file.identity)) throw stale();
}
function free(db, file) {
  if (
    db
      .prepare(
        `SELECT 1 FROM media_files WHERE id=? OR relative_path=? UNION ALL SELECT 1 FROM archive_resources
    WHERE work_id=? AND key=? LIMIT 1`
      )
      .get(file.id, file.relative_path, file.work_id, file.key)
  )
    throw error('文件登记或原路径已有新版本，请保留两个版本并核对。');
}
function registerVerifiedOriginal(db, f, changeNs, restore) {
  if (!/^\d+$/.test(changeNs)) throw stale();
  if (restore) free(db, f);
  else resource(db, f);
  const row = db
    .prepare(
      "SELECT id,body FROM file_commits WHERE work_id=? AND resource_id=? AND stage='registered' AND json_extract(body,'$.sha256')=? AND json_extract(body,'$.size')=? ORDER BY revision DESC LIMIT 1"
    )
    .get(f.work_id, f.id, f.sha256, f.size);
  const proof = row && JSON.parse(row.body);
  if (
    !proof ||
    proof.mtimeNs !== f.mtimeNs ||
    proof.identity?.dev !== f.identity.dev ||
    proof.identity?.ino !== f.identity.ino
  )
    throw stale();
  const revision = db
    .prepare('UPDATE download_options SET revision=max(revision,?)+1 RETURNING revision')
    .get(f.revision).revision;
  if (restore) {
    db.prepare('INSERT INTO media_files VALUES(?,?,?,?,?)').run(
      f.id,
      f.work_id,
      f.relative_path,
      f.size,
      f.sha256
    );
    db.prepare('INSERT INTO archive_assets VALUES(?,?,?,?,?)').run(f.id, f.key, f.kind, f.mime, revision);
  } else db.prepare('UPDATE archive_assets SET revision=? WHERE id=?').run(revision, f.id);
  db.prepare("UPDATE file_commits SET body=json_set(body,'$.registeredChangeNs',?) WHERE id=?").run(
    changeNs,
    row.id
  );
}
// As with a verified return from the recycle bin, the previous URL must
// expire. The caller holds the work lock and the inventory result transaction.
export function refreshCheckedMedia(db, layout, workId, changes) {
  if (!db.isTransaction || fileBusy(db, workId)) return false;
  if (db.prepare(`SELECT 1 FROM download_batches b CROSS JOIN download_batch_items i ON i.batch=b.id
      WHERE b.state IN ('pending','paused','waiting-auth','restore-auth') AND i.work_id=?
        AND i.state IN ('pending','pending-removal')
      UNION ALL SELECT 1 FROM backup_work_ids w JOIN backup_items i ON i.identity=w.identity
      WHERE w.work_id=? AND w.live=1 AND i.owns_transfer=1 LIMIT 1`).get(workId,workId)) return false;
  const home=db.prepare('SELECT body FROM archive_homes WHERE work_id=?').get(workId);
  if(!home)return false;
  const identity=JSON.parse(home.body).identity;
  const seen=new Set();
  layout.assertCurrent();
  for(const {asset,verifiedStamp,homeIdentity} of changes){
    if(asset.work_id!==workId || seen.has(asset.key) || !['image','video','audio'].includes(asset.kind) ||
      identity?.dev!==homeIdentity.dev || identity?.ino!==homeIdentity.ino ||
      registeredAssetProof(db,workId,asset)?.registeredChangeNs!==asset.registeredChangeNs) return false;
    seen.add(asset.key);
    try{
      const file=child(layout.media,asset.relative_path);
      const parent=fs.lstatSync(path.dirname(file),{bigint:true});
      const stat=fs.lstatSync(file,{bigint:true});
      if(file!==asset.file || String(parent.dev)!==identity.dev || String(parent.ino)!==identity.ino ||
        String(stat.ctimeNs)!==verifiedStamp)return false;
      assertResourceCurrent({store:{db},resource:asset,stat});
    }catch(e){
      if(e.code==='ERR_SQLITE_ERROR')throw e;
      return false;
    }
  }
  for(const {asset,verifiedStamp} of changes)registerVerifiedOriginal(db,asset,verifiedStamp,false);
  return true;
}
function summary(db, b, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw stale();
  const { total, done, restorable } = db
    .prepare(
      "SELECT count(*) total,count(*) FILTER(WHERE state IN ('done','restored')) done,count(*) FILTER(WHERE state='done') restorable FROM removal_items WHERE token=?"
    )
    .get(b.token);
  const items = db
    .prepare(
      'SELECT ordinal,work_id,state,body FROM removal_items WHERE token=? ORDER BY ordinal LIMIT 20 OFFSET ?'
    )
    .all(b.token, offset)
    .map((row) => {
      const data = JSON.parse(row.body);
      return {
        ordinal: row.ordinal,
        workId: row.work_id,
        state: row.state,
        title: data.title,
        path: data.file?.relative_path ?? null,
        ...(data.file && {
          sha256: data.file.sha256,
          original: b.body.binding ? path.join(b.body.binding.media.path, data.file.relative_path) : null,
          recycled: b.body.binding ? path.join(b.body.binding.recycle.path, data.file.relative_path) : null
        }),
        size: data.file?.size ?? null
      };
    });
  const { count, files, relations, source, reason, parent } = b.body;
  return {
    token: b.token,
    scope: b.scope,
    state: b.state,
    revision: b.revision,
    count,
    files,
    relations,
    source,
    reason,
    parent: parent ?? null,
    total,
    done,
    restorable,
    cancelling: !!b.body.cancelling,
    cancelled: db
      .prepare("SELECT count(*) n FROM removal_items WHERE token=? AND state='cancelled'")
      .get(b.token).n,
    offset,
    items,
    created: b.created
  };
}
export function createRemovalService({ library, files }) {
  const adapter =
    files &&
    createTrashAdapter({ layout: files.layout, bin: files.bin ?? process.env.CANGXIA_RECYCLE_MEDIA_ROOT });
  const probe = (db) =>
    JSON.parse(db.prepare('SELECT body FROM trash_probe WHERE singleton=1').get()?.body || 'null');
  const saveProbe = (db, p) =>
    db.prepare('INSERT OR REPLACE INTO trash_probe VALUES(1,?)').run(JSON.stringify(p));
  function verified(db) {
    const p = probe(db);
    if (!adapter || !p || p.phase !== 'verified') throw error(checkBin);
    adapter.check(p.binding);
    return p.binding;
  }
  function preview(db, { payload: { scope, selection, asset } }, owner) {
    if (asset !== undefined && (asset !== 'audio' || scope !== 'files')) throw stale();
    if (!['membership', 'records', 'files'].includes(scope)) throw stale();
    if (!selection || typeof selection.source !== 'string') throw stale();
    const source = selection.source;
    if (scope === 'membership' && !sourceOf(source))
      throw error('请从总收藏、指定收藏夹或作者来源选择作品。');
    const { count } = confirmedSelection(db, selection, owner);
    const ids = confirmedSelection(db, { ...selection, confirmedCount: count }, owner, { collect: true });
    if (!count) throw stale();
    const token = newBatch(db, owner, scope, {});
    let reason = '',
      binding,
      ordinal = 0,
      files = 0,
      relations = 0;
    if (scope === 'files')
      try {
        binding = verified(db);
      } catch (e) {
        reason = e.message;
      }
    let eligible = 0;
    if (scope === 'membership') {
      // Membership confirmation uses only the original relation version. The
      // work and its files remain in place, so there is no restore snapshot.
      const selected = JSON.stringify(ids);
      eligible = db.prepare(`INSERT INTO removal_items(token,ordinal,work_id,state,body)
        SELECT ?,i.key,w.id,'ready',json_object('title',w.title,'version',coalesce(r.version,0))
        FROM json_each(?) i JOIN works w ON w.id=i.value
        LEFT JOIN membership_removals r ON r.source_id=? AND r.work_id=w.id`)
        .run(token, selected, source).changes;
      relations = eligible;
      files = db.prepare(`SELECT count(*) n FROM json_each(?) i
        JOIN media_files m ON m.work_id=i.value`).get(selected).n;
    } else {
      for (const id of ids) {
        if (scope === 'records' && !db.prepare(`SELECT 1 FROM works w WHERE w.id=? AND ${visibleRecord}`).get(id)) continue;
        eligible++;
        const work = db.prepare('SELECT title,body FROM works WHERE id=?').get(id);
        const members = db.prepare('SELECT * FROM source_members WHERE work_id=? ORDER BY source_id').all(id);
        const media = asset==='audio'
          ? db.prepare("SELECT * FROM archive_resources WHERE work_id=? AND key='audio' AND kind='audio' ORDER BY relative_path").all(id)
          : db.prepare('SELECT * FROM media_files WHERE work_id=? ORDER BY relative_path').all(id);
        files += media.length;
        relations += members.length;
        if (scope === 'files') {
          const home = JSON.parse(
            db.prepare('SELECT body FROM archive_homes WHERE work_id=?').get(id)?.body || 'null'
          );
          if (fileBusy(db, id)) reason = '请先处理此作品正在运行或尚未核对的下载、归档或删除任务。';
          for (const m of media) {
            const row = db.prepare('SELECT * FROM archive_resources WHERE id=?').get(m.id);
            const proof = row && registeredAssetProof(db, id, row);
            if (!proof?.identity || !home?.identity) reason = '文件缺少已登记的归档身份，请先核对 NAS 文件。';
            putItem(db, token, ordinal++, id, {
              title: work.title,
              file: { ...m, ...row, identity: proof?.identity, mtimeNs: proof?.mtimeNs, parent: home?.identity }
            });
          }
        } else {
          const tags = db.prepare('SELECT tag FROM work_tags WHERE work_id=? ORDER BY tag')
            .all(id).map(row => row.tag);
          const version =
            db
              .prepare('SELECT version FROM membership_removals WHERE source_id=? AND work_id=?')
              .get(source, id)?.version || 0;
          putItem(db, token, ordinal++, id, {
            title: work.title,
            work: JSON.parse(work.body),
            members,
            tags,
            media,
            version
          });
        }
      }
    }
    if (!eligible) throw error('所选作品的读取记录均已移除。');
    if (scope === 'files' && !files) reason = '所选作品没有已登记文件。';
    mark(db, token, 'preview', {
      ...previewOwner(owner),
      count: eligible,
      files,
      relations,
      source,
      protocol: 2,
      sourceUid: sourceAccount(db),
      binding,
      reason
    });
    return summary(db, batch(db, token, owner));
  }
  function checkReady(db, b, owner) {
    if (
      b.body.sourceUid !== sourceAccount(db) ||
      b.state !== 'preview' ||
      b.revision !== catalogueRevision(db) ||
      !belongs(owner, b)
    )
      throw stale();
    if (b.body.reason) throw error(b.body.reason);
  }
  function confirm(db, { payload: { token } }, owner) {
    const b = batch(db, token, owner);
    checkReady(db, b, owner);
    if (b.scope.startsWith('restore-')) throw stale();
    for (const item of allItems(db, token)) {
      if (b.scope === 'files') {
        adapter.check(verified(db));
        adapter.check(b.body.binding);
        if (fileBusy(db, item.work_id)) throw stale();
        resource(db, item.body.file);
      } else {
        if (b.scope === 'membership')
          removeMembership(db, {
            workId: item.work_id,
            source: sourceOf(b.body.source),
            expectedVersion: item.body.version
          });
        else db.prepare('INSERT INTO removed_work_records VALUES(?,?)').run(item.work_id, token);
        db.prepare("UPDATE removal_items SET state='done' WHERE token=? AND ordinal=?").run(
          token,
          item.ordinal
        );
      }
    }
    mark(db, token, b.scope === 'files' ? 'running' : 'done', b.body);
    return summary(db, batch(db, token, owner));
  }
  function previewRestore(db, { payload: { token } }, owner) {
    const prior = batch(db, token, owner);
    if (prior.body.sourceUid !== sourceAccount(db)) throw stale();
    if (prior.scope === 'membership')
      throw error('请重新读取对应来源；只有该来源返回作品并提交该页后才会恢复归属。');
    if (
      !['done', 'paused', 'cancelled'].includes(prior.state) ||
      (prior.state === 'paused' && active.has(token)) ||
      !['records', 'files'].includes(prior.scope)
    )
      throw stale();
    const completed = allItems(db, token).filter((i) => i.state === 'done');
    if (!completed.length) throw stale();
    const scope = 'restore-' + prior.scope,
      body = { ...prior.body, parent: token, priorState: prior.state, cancelling: false, reason: '' };
    if (prior.scope === 'files') {
      body.files = completed.length;
      body.count = new Set(completed.map((i) => i.work_id)).size;
    }
    if (prior.scope === 'files')
      try {
        verified(db);
        adapter.check(body.binding);
      } catch (e) {
        body.reason = e.message;
      }
    if (prior.scope === 'files' && !body.reason) {
      for (const i of completed)
        try {
          free(db, i.body.file);
          if (adapter.originalOccupied(i.body.file, body.binding))
            throw error('原路径已被占用，请保留两份文件并核对：' + i.body.file.relative_path);
        } catch (e) {
          body.reason = e.status ? e.message : '无法验证原目录，请核对原路径和挂载。';
          break;
        }
    }
    const next = newBatch(db, owner, scope, body);
    for (const item of completed) {
      const { attempt, ...saved } = item.body;
      putItem(db, next, item.ordinal, item.work_id, saved);
    }
    return summary(db, batch(db, next, owner));
  }
  function restore(db, { payload: { token } }, owner) {
    const b = batch(db, token, owner);
    if (b.scope === 'membership') throw error('请重新读取对应来源以恢复归属。');
    checkReady(db, b, owner);
    if (
      !b.scope.startsWith('restore-') ||
      batch(db, b.body.parent, owner).state !== b.body.priorState ||
      (b.body.priorState === 'paused' && active.has(b.body.parent))
    )
      throw stale();
    for (const item of allItems(db, token)) {
      if (b.scope === 'restore-records') {
        if (
          !db
            .prepare('DELETE FROM removed_work_records WHERE work_id=? AND token=?')
            .run(item.work_id, b.body.parent).changes
        )
          throw stale();
        db.prepare("UPDATE removal_items SET state='done' WHERE token=? AND ordinal=?").run(
          token,
          item.ordinal
        );
      } else {
        verified(db);
        adapter.check(b.body.binding);
        if (fileBusy(db, item.work_id, b.body.parent)) throw stale();
        free(db, item.body.file);
        if (
          db
            .prepare('SELECT state FROM removal_items WHERE token=? AND ordinal=?')
            .get(b.body.parent, item.ordinal)?.state !== 'done'
        )
          throw stale();
      }
    }
    mark(db, token, b.scope === 'restore-files' ? 'running' : 'done', b.body);
    db.prepare('UPDATE removal_batches SET state=? WHERE token=?').run(
      b.scope === 'restore-files' ? 'restoring' : 'restored',
      b.body.parent
    );
    return summary(db, batch(db, token, owner));
  }
  const active = new Map();
  let closed = false;
  function legacy(b) {
    return (
      b.body.binding && ['media', 'recycle'].every((k) => !Object.hasOwn(b.body.binding[k], 'filesystem'))
    );
  }
  function originalBatchState(db, token) {
    const states = db
      .prepare('SELECT state FROM removal_items WHERE token=? GROUP BY state')
      .all(token)
      .map((r) => r.state);
    if (states.includes('ready')) return 'paused';
    if (states.includes('done')) return states.includes('cancelled') ? 'cancelled' : 'done';
    return states.includes('restored') ? 'restored' : 'cancelled';
  }
  async function checkManualOriginal(b) {
    const { ordinal, prior } = b.body.manual;
    const { manual, ...body } = b.body;
    const item = library.read((db) =>
      parse(db.prepare('SELECT * FROM removal_items WHERE token=? AND ordinal=?').get(b.token, ordinal))
    );
    try {
      await withWorkFiles(files.layout, item.work_id, async () => {
        const f = item.body.file;
        const intact = await adapter.intactOriginal(
          f,
          body.binding,
          item.body.attempt || item.body.receiptPaths
        );
        if (!intact) throw error('原路径的文件身份、长度、修改时间或 SHA-256 不符，原有资料和回执已保留。');
        library.write((db) => {
          const row = db.prepare('SELECT state FROM removal_batches WHERE token=?').get(b.token);
          if (
            row?.state !== 'checking' ||
            sourceAccount(db) !== body.sourceUid ||
            fileBusy(db, f.work_id, b.token, body.parent ?? '')
          )
            throw stale();
          const home = JSON.parse(
            db.prepare('SELECT body FROM archive_homes WHERE work_id=?').get(f.work_id)?.body || 'null'
          );
          if (home?.identity?.dev !== f.parent.dev || home.identity.ino !== f.parent.ino) throw stale();
          const restore = b.scope === 'restore-files',
            insert = restore || item.state === 'done';
          registerVerifiedOriginal(db, f, intact(), insert);
          const state = restore ? 'done' : insert ? 'restored' : 'cancelled';
          db.prepare('UPDATE removal_items SET state=? WHERE token=? AND ordinal=? AND state=?').run(
            state,
            b.token,
            ordinal,
            item.state
          );
          if (restore) {
            if (
              !db
                .prepare(
                  "UPDATE removal_items SET state='restored' WHERE token=? AND ordinal=? AND state='done'"
                )
                .run(body.parent, ordinal).changes
            )
              throw stale();
            const unfinished = db
              .prepare("SELECT 1 FROM removal_items WHERE token=? AND state='ready' LIMIT 1")
              .get(b.token);
            if (!unfinished)
              db.prepare('UPDATE removal_batches SET state=? WHERE token=?').run(
                originalBatchState(db, body.parent),
                body.parent
              );
            mark(db, b.token, unfinished ? 'paused' : 'done', { ...body, reason: '' });
          } else mark(db, b.token, originalBatchState(db, b.token), { ...body, reason: '' });
        });
      });
    } catch (e) {
      library.write((db) =>
        mark(db, b.token, prior, {
          ...body,
          reason:
            item.body.file.relative_path +
            ' — ' +
            (e.status ? e.message : '无法核对原目录及文件，请核对后重试。')
        })
      );
    }
  }
  async function run(token) {
    const b = library.read((db) =>
      parse(db.prepare('SELECT * FROM removal_batches WHERE token=?').get(token))
    );
    if (b?.state === 'checking') return checkManualOriginal(b);
    if (!b || b.state !== 'running') return;
    while (!closed) {
      const item = library.read((db) => {
        if (db.prepare('SELECT state FROM removal_batches WHERE token=?').get(token)?.state !== 'running')
          return;
        return parse(
          db
            .prepare("SELECT * FROM removal_items WHERE token=? AND state='ready' ORDER BY ordinal LIMIT 1")
            .get(token)
        );
      });
      if (!item) {
        library.write((db) => {
          if (db.prepare("SELECT 1 FROM removal_items WHERE token=? AND state='ready' LIMIT 1").get(token))
            return;
          mark(db, token, b.body.cancelling ? 'cancelled' : 'done', { ...b.body, reason: '' });
          if (b.scope === 'restore-files') {
            const remaining = db
              .prepare("SELECT 1 FROM removal_items WHERE token=? AND state='ready' LIMIT 1")
              .get(b.body.parent);
            db.prepare('UPDATE removal_batches SET state=? WHERE token=?').run(
              remaining
                ? 'paused'
                : db
                      .prepare("SELECT 1 FROM removal_items WHERE token=? AND state='done' LIMIT 1")
                      .get(b.body.parent)
                  ? b.body.priorState === 'cancelled'
                    ? 'cancelled'
                    : 'done'
                  : 'restored',
              b.body.parent
            );
          }
        });
        return;
      }
      const f = item.body.file;
      try {
        await withWorkFiles(files.layout, item.work_id, async () => {
          const restoring = b.scope === 'restore-files';
          function guard(db) {
            if (b.body.sourceUid !== sourceAccount(db)) throw stale();
            verified(db);
            adapter.check(b.body.binding);
            const currentHome = JSON.parse(
              db.prepare('SELECT body FROM archive_homes WHERE work_id=?').get(item.work_id)?.body || 'null'
            );
            if (JSON.stringify(currentHome?.identity) !== JSON.stringify(f.parent)) throw stale();
            if (restoring) free(db, f);
            else resource(db, f);
          }
          const previous = item.body.attempt || item.body.receiptPaths;
          const options = {
            paths: previous,
            rebound: !!b.body.previousBinding,
            allowSettled: !!item.body.attempt || b.body.protocol !== 2,
            beforeMove(paths) {
              library.write((db) => {
                guard(db);
                item.body.attempt = paths;
                db.prepare('UPDATE removal_items SET body=? WHERE token=? AND ordinal=?').run(
                  JSON.stringify(item.body),
                  token,
                  item.ordinal
                );
              });
            }
          };
          let observed;
          if (b.body.cancelling) {
            if (!restoring) {
              const intact = await adapter.intactOriginal(f, b.body.binding, previous);
              if (intact) {
                library.write((db) => {
                  registerVerifiedOriginal(db, f, intact(), false);
                  db.prepare("UPDATE removal_items SET state='cancelled' WHERE token=? AND ordinal=?").run(
                    token,
                    item.ordinal
                  );
                });
                return;
              }
            }
            observed = await adapter.inspect(f, b.body.binding, options);
            const origin = restoring ? observed.recycled : observed.original,
              destination = restoring ? observed.original : observed.recycled;
            if (origin === 'owned') {
              library.write((db) => {
                const stamp = adapter.assertObserved(f, b.body.binding, observed);
                if (!restoring) registerVerifiedOriginal(db, f, stamp, false);
                db.prepare("UPDATE removal_items SET state='cancelled' WHERE token=? AND ordinal=?").run(
                  token,
                  item.ordinal
                );
              });
              return;
            }
            if (origin !== 'missing' || destination !== 'owned')
              throw error('上次移动的结果仍待核对，请恢复原目录或回收位置后再次核对。');
          } else {
            library.read(guard);
            observed = await adapter[restoring ? 'restore' : 'trash'](f, b.body.binding, options);
            files.store.fileHook('afterRemovalMove', { token, file: f, restoring });
          }
          library.write((db) => {
            guard(db);
            const stamp = adapter.assertObserved(f, b.body.binding, observed);
            if (restoring) {
              db.prepare("UPDATE removal_items SET state='restored' WHERE token=? AND ordinal=?").run(
                b.body.parent,
                item.ordinal
              );
              registerVerifiedOriginal(db, f, stamp, true);
            } else {
              db.prepare('DELETE FROM archive_assets WHERE id=?').run(f.id);
              db.prepare('DELETE FROM media_files WHERE id=?').run(f.id);
            }
            db.prepare("UPDATE removal_items SET state='done',body=? WHERE token=? AND ordinal=?").run(
              JSON.stringify({ ...item.body, receiptPaths: observed.paths }),
              token,
              item.ordinal
            );
          });
        });
      } catch (e) {
        library.write((db) =>
          mark(db, token, 'paused', {
            ...b.body,
            reason:
              f.relative_path +
              ' — ' +
              (e.status ? e.message : '文件处理暂停，请检查回收位置、磁盘权限和路径冲突。')
          })
        );
        return;
      }
    }
  }
  function control(db, { payload: { token, action, ordinal, restored } }, owner) {
    const b = batch(db, token, owner);
    if(action==='discard'){
      if(b.state!=='preview'||!belongs(owner,b))throw stale();
      // Keep the token for idempotent command receipts. No item has run yet.
      db.prepare('DELETE FROM removal_items WHERE token=?').run(token);
      mark(db,token,'discarded',b.body);
      return {token};
    }
    if (action === 'manual') {
      if (
        !legacy(b) ||
        !['files', 'restore-files'].includes(b.scope) ||
        !['done', 'paused', 'cancelled'].includes(b.state) ||
        active.has(token) ||
        restored !== true ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 0
      )
        throw stale();
      const item = db
        .prepare('SELECT work_id,state FROM removal_items WHERE token=? AND ordinal=?')
        .get(token, ordinal);
      if (
        !item ||
        (b.scope === 'restore-files' ? item.state !== 'ready' : !['ready', 'done'].includes(item.state)) ||
        fileBusy(db, item.work_id, token, b.body.parent ?? '')
      )
        throw stale();
      mark(db, token, 'checking', { ...b.body, manual: { ordinal, prior: b.state } });
      return { token };
    }
    if (action === 'rebind') {
      if (
        !['files', 'restore-files'].includes(b.scope) ||
        !['paused', 'done', 'cancelled'].includes(b.state) ||
        active.has(token)
      )
        throw stale();
      const current = verified(db),
        previous = b.body.binding;
      if (!adapter.sameVolume(previous, current) || JSON.stringify(previous) === JSON.stringify(current))
        throw error('只能重新绑定已完成新验证的同一卷、原媒体目录、回收目录及服务身份。');
      mark(db, token, b.state, { ...b.body, previousBinding: previous, binding: current });
      return { token };
    }
    if (
      !['files', 'restore-files'].includes(b.scope) ||
      !['running', 'paused'].includes(b.state) ||
      !['pause', 'resume', 'cancel'].includes(action)
    )
      throw stale();
    if (action === 'cancel') {
      if (b.state !== 'paused' || active.has(token)) throw error('请先暂停并等待当前文件完成核对。');
      if (b.body.protocol === 2)
        db.prepare(
          "UPDATE removal_items SET state='cancelled' WHERE token=? AND state='ready' AND json_extract(body,'$.attempt') IS NULL"
        ).run(token);
      b.body.cancelling = true;
    }
    mark(db, token, action === 'pause' ? 'paused' : 'running', { ...b.body, reason: '' });
    return { token };
  }
  function startProbe(db, { payload }, owner) {
    if (
      !adapter ||
      payload.supported !== true ||
      typeof payload.reference !== 'string' ||
      !payload.reference.trim() ||
      payload.reference.length > 400 ||
      typeof payload.retention !== 'string' ||
      !payload.retention.trim() ||
      payload.retention.length > 160
    )
      throw error('请填写厂商对当前机型、固件和服务端映射的支持文档或工单编号，以及已核对的清理期限。');
    const binding = adapter.binding(),
      old = probe(db);
    if (old && !['verified', 'failed'].includes(old.phase)) throw error('请先完成已有验证或明确结束该验证。');
    const token = randomUUID(),
      relative_path = '藏匣回收验证-' + token + '/样本-' + token + '.txt';
    saveProbe(db, {
      token,
      account: owner.who.accountId,
      phase: 'create',
      binding,
      relative_path,
      reference: payload.reference.trim(),
      retention: payload.retention.trim()
    });
    return { probeToken: token };
  }
  function controlProbe(db, { payload: { token, action, observed } }, owner) {
    const p = probe(db);
    if (!p || p.token !== token || p.account !== owner.who.accountId || active.has(token)) throw stale();
    if (action === 'end') {
      saveProbe(db, {
        ...p,
        phase: 'failed',
        reason: '验证已结束；样本保留，可按上述文件名在原路径或回收站找回。'
      });
      return {};
    }
    adapter.check(p.binding);
    if (action === 'verify' && p.phase === 'await-native' && observed === true) {
      p.phase = 'check-native';
      p.observed = true;
    } else if (
      action !== 'retry' ||
      !['create', 'move', 'check-native', 'second-trash', 'second-restore'].includes(p.phase)
    )
      throw stale();
    delete p.reason;
    saveProbe(db, p);
    return { probeToken: token };
  }
  async function runProbe(token) {
    let p = library.read(probe);
    if (!p || p.token !== token) return;
    const save = (phase) => {
      p = { ...p, phase };
      library.write((db) => saveProbe(db, p));
    };
    try {
      adapter.check(p.binding);
      if (p.phase === 'create') {
        const bytes = Buffer.from('Cangxia NAS recovery test ' + token),
          file = path.join(files.layout.media, p.relative_path);
        fs.mkdirSync(path.dirname(file), { mode: 0o700 });
        writeDurably(file, bytes);
        const stat = fs.lstatSync(file, { bigint: true });
        const parent = fs.lstatSync(path.dirname(file), { bigint: true });
        p.file = {
          relative_path: p.relative_path,
          identity: { dev: String(stat.dev), ino: String(stat.ino) },
          parent: { dev: String(parent.dev), ino: String(parent.ino) },
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex')
        };
        save('move');
      }
      if (p.phase === 'move') {
        await adapter.trash(p.file, p.binding);
        save('await-native');
        return;
      }
      if (p.phase === 'check-native') {
        const status = await adapter.inspect(p.file, p.binding);
        if (status.original !== 'owned' || status.recycled !== 'missing') {
          save('await-native');
          throw error('绿联还原后的原路径、文件身份或 SHA-256 尚未通过核对。');
        }
        save('second-trash');
      }
      if (p.phase === 'second-trash') {
        await adapter.trash(p.file, p.binding);
        save('second-restore');
      }
      if (p.phase === 'second-restore') {
        await adapter.restore(p.file, p.binding);
        save('verified');
      }
    } catch (e) {
      p.reason =
        e.code === 'TRASH_REVIEW' || e.status
          ? e.message
          : '样本操作未完成，请检查共享目录映射、权限和样本位置。';
      library.write((db) => saveProbe(db, p));
    }
  }
  const commands = {
    'preview-removal': preview,
    'confirm-removal': confirm,
    'preview-restore': previewRestore,
    'restore-removal': restore,
    'control-removal': control,
    'start-trash-probe': startProbe,
    'control-trash-probe': controlProbe
  };
  function receiptView(db, b, offset) {
    const value = summary(db, b, offset);
    value.manualReconcile =
      !!legacy(b) &&
      ['files', 'restore-files'].includes(b.scope) &&
      ['done', 'paused', 'cancelled'].includes(b.state);
    if (
      !b.body.binding ||
      !['files', 'restore-files'].includes(b.scope) ||
      !['done', 'paused', 'cancelled'].includes(b.state)
    )
      return value;
    try {
      const current = verified(db);
      if (JSON.stringify(current) !== JSON.stringify(b.body.binding)) {
        value.rebindRequired = !!adapter.sameVolume(b.body.binding, current);
        value.reason = value.rebindRequired
          ? '已验证同一个卷和目录的新挂载。请明确重新绑定此回执，处理文件时将再次核对身份和内容。'
          : value.reason ||
            (value.manualReconcile
              ? '旧证据无法核对当前挂载。请在绿联回收站手动还原后，打开文件清单逐项核对原位。'
              : '卷、原目录、回收目录或服务身份不符，请找回原位置。');
      }
    } catch (e) {
      value.reason = value.reason || e.message;
    }
    return value;
  }
  const queries = {
    'removal-status': (db, { token, offset }, owner) => receiptView(db, batch(db, token, owner), offset),
    'removal-history': (db, { offset = 0 }, owner) => {
      if (!Number.isSafeInteger(offset) || offset < 0) throw stale();
      return db
        .prepare(
          "SELECT * FROM removal_batches WHERE account=? AND state NOT IN ('preview','discarded') ORDER BY created DESC,rowid DESC LIMIT 20 OFFSET ?"
        )
        .all(owner.who.accountId, offset)
        .map((row) => receiptView(db, parse(row)));
    },
    'trash-status': (db, input, owner) => {
      const p = probe(db);
      let verifiedNow = false,
        reason = '';
      try {
        verified(db);
        verifiedNow = true;
      } catch (e) {
        reason = e.message;
      }
      if (!p || p.account !== owner.who.accountId) return { verified: verifiedNow, reason };
      return {
        token: p.token,
        phase: p.phase,
        verified: verifiedNow,
        reason: p.reason || reason,
        sample: p.relative_path,
        original: path.join(p.binding.media.path, p.relative_path),
        bin: path.join(p.binding.recycle.path, p.relative_path),
        sha256: p.file?.sha256,
        retention: p.retention,
        reference: p.reference,
        busy: active.has(p.token)
      };
    }
  };
  return {
    commands,
    queries,
    wake(receipt) {
      const token = receipt.probeToken || receipt.token;
      if (['confirm-removal', 'restore-removal'].includes(receipt.kind) && receipt.state !== 'running')
        return;
      if (
        !token ||
        active.has(token) ||
        ![
          'confirm-removal',
          'control-removal',
          'restore-removal',
          'start-trash-probe',
          'control-trash-probe'
        ].includes(receipt.kind)
      )
        return;
      const job = Promise.resolve()
        .then(() => (receipt.probeToken ? runProbe(token) : run(token)))
        .finally(() => active.delete(token));
      active.set(token, job);
      job.catch(() => {});
    },
    close() {
      closed = true;
      return Promise.allSettled([...active.values()]).finally(() => adapter?.close());
    }
  };
}
