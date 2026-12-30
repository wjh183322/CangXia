import { mergeReadOrder } from '../electron/read-history.mjs';
import { validateSource } from './source-parser.mjs';
import { failure } from './service-error.mjs';

export function sourceKey(source) {
  const { kind, id } = validateSource(source);
  if (kind === 'total') return 'total';
  return (kind === 'collection' ? 'folder:' : 'author:') + id;
}

export function orderedMemberships(db, source) {
  return db
    .prepare(
      `SELECT m.work_id AS workId, coalesce(r.version,0) AS entityVersion
    FROM source_members m LEFT JOIN membership_removals r USING(source_id,work_id)
    WHERE m.source_id=? ORDER BY m.order_generation DESC,m.position,m.work_id`
    )
    .all(sourceKey(source));
}

export function removeMembership(db, { source, workId, expectedVersion }) {
  if (
    typeof workId !== 'string' ||
    !/^\d+$/.test(workId) ||
    !/[1-9]/.test(workId) ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0
  )
    throw failure(400, 'INVALID_REQUEST', '归属参数无效。');
  const key = sourceKey(source);
  const version =
    db.prepare('SELECT version FROM membership_removals WHERE source_id=? AND work_id=?').get(key, workId)
      ?.version ?? 0;
  if (version !== expectedVersion) throw failure(409, 'STALE_ENTITY', '归属已变更，请重新读取。');
  const removed = db.prepare('DELETE FROM source_members WHERE source_id=? AND work_id=?').run(key, workId);
  if (!removed.changes) throw failure(404, 'MEMBERSHIP_UNKNOWN', '找不到该来源的可见归属。');
  const revision = db
    .prepare('SELECT coalesce(max(revision),0)+1 AS next FROM membership_removals')
    .get().next;
  db.prepare(
    `INSERT INTO membership_removals VALUES(?,?,?,?) ON CONFLICT(source_id,work_id)
    DO UPDATE SET revision=excluded.revision,version=excluded.version`
  ).run(key, workId, revision, version + 1);
  return { source, workId, entityVersion: version + 1, removalRevision: revision };
}

export function removedObservations(db, run, page) {
  const removed = new Map();
  const lookup = db.prepare(`SELECT r.version FROM membership_removals r
    WHERE r.source_id=? AND r.work_id=? AND NOT EXISTS(
      SELECT 1 FROM source_members m WHERE m.source_id=r.source_id AND m.work_id=r.work_id)`);
  for (const [index,ref] of page.refs.entries()) {
    const prior = lookup.get(run.source_id,ref.workId);
    if (!prior) continue;
    const work = page.works[index];
    removed.set(ref.workId,{workId:ref.workId,position:run.received+ref.rank,
      removalVersion:prior.version,title:work.name || work.title || '',author:work.author?.nickname || '',
      observedAt:work.checkedAt});
  }
  return removed;
}

export function publishMemberships(db, run, ticket, page, titles, preserveNewerOrder = false, removed) {
  const restoredIds = [];
  const observe = db.prepare(`INSERT INTO source_read_items(job_id,work_id,observed) VALUES(?,?,?)
    ON CONFLICT(job_id,work_id) DO UPDATE SET observed=coalesce(observed,excluded.observed)`);
  const relation = db.prepare(`SELECT r.revision, EXISTS(SELECT 1 FROM source_members m
    WHERE m.source_id=r.source_id AND m.work_id=r.work_id) AS visible FROM membership_removals r
    WHERE r.source_id=? AND r.work_id=?`);
  const publish =
    db.prepare(`INSERT INTO source_members(source_id,work_id,position,order_generation) VALUES(?,?,?,?)
    ON CONFLICT(source_id,work_id) DO UPDATE SET position=excluded.position,order_generation=excluded.order_generation
    WHERE source_members.order_generation<excluded.order_generation`);
  const restore = db.prepare(
    'UPDATE membership_removals SET version=version+1 WHERE source_id=? AND work_id=?'
  );
  const event = db.prepare(
    'INSERT INTO membership_restorations VALUES(?,?,?,?,?) ON CONFLICT(job_id,work_id) DO NOTHING'
  );
  for (const { workId, rank } of page.refs) {
    const position = run.received + rank;
    observe.run(run.job_id, workId, position);
    // A scheduled read records the observation but cannot restore a removal.
    // Its lookup and these writes share the same page transaction.
    if (removed?.has(workId)) continue;
    const prior = removed ? null : relation.get(run.source_id, workId);
    if (prior && !prior.visible) {
      if (prior.revision > ticket.removalRevision) continue;
      restore.run(run.source_id, workId);
      if (event.run(run.job_id, run.source_id, workId, titles.get(workId), position).changes)
        restoredIds.push(workId);
    }
    publish.run(run.source_id, workId, position, run.generation);
  }
  if (page.terminal && !preserveNewerOrder) {
    // Without older members, the visible baseline is a subset of this
    // generation. Only gaps or ties (e.g. duplicate observations) can
    // require repair. Read all corrections before mutating the order index.
    const older = db.prepare(
      'SELECT 1 FROM source_members WHERE source_id=? AND order_generation<? LIMIT 1'
    ).get(run.source_id, run.generation);
    if (!older) {
      const update = db.prepare(
        'UPDATE source_members SET order_generation=?,position=? WHERE source_id=? AND work_id=?'
      );
      const gaps = db.prepare(`SELECT work_id,expected FROM (
        SELECT work_id,position,row_number() OVER (ORDER BY position,work_id)-1 expected
        FROM source_members WHERE source_id=? AND order_generation=?
      ) WHERE position<>expected`).all(run.source_id, run.generation);
      for (const row of gaps) update.run(run.generation, row.expected, run.source_id, row.work_id);
      return restoredIds;
    }
    // The baseline is historical. Ignore removals and newer generations.
    // The order index also carries the exact rowid, so corrections need no
    // second random lookup by work id. Only use it inside this transaction.
    const members = db.prepare(`SELECT work_id,rowid,
      CASE WHEN order_generation=? THEN position END AS published
      FROM source_members WHERE source_id=? AND order_generation<=?
      ORDER BY order_generation DESC,position,work_id`);
    members.setReadBigInts(true);
    members.setReturnArrays(true);
    const slots = new Map(), returned = [];
    for (const row of members.all(run.generation, run.source_id, run.generation)) {
      const [id, , position] = row;
      slots.set(id, row);
      if (position !== null) returned.push(id);
    }
    const baseline = [];
    const previous = db.prepare(`SELECT work_id FROM source_read_items
      WHERE job_id=? AND baseline IS NOT NULL ORDER BY baseline`);
    previous.setReturnArrays(true);
    for (const [id] of previous.all(run.job_id)) {
      if (slots.has(id)) baseline.push(id);
    }
    const order = mergeReadOrder(baseline, returned);
    // Keep one bounded set of native bindings per statement, including
    // exact 64-bit rowids. NOT INDEXED avoids scanning the whole source
    // for each batch. SQLite can still seek directly by integer rowid.
    const batchSize = 128;
    const prepare = count => db.prepare(`WITH fixes(target,rank,id) AS (
      VALUES ${Array(count).fill('(?,?,?)').join(',')}
    ) UPDATE source_members AS m NOT INDEXED SET order_generation=?,position=fixes.rank
      FROM fixes WHERE m.rowid=fixes.target AND m.source_id=? AND m.work_id=fixes.id`);
    const changes = [];
    let batch;
    for (const [position, id] of order.entries()) {
      const [, rowid, published] = slots.get(id);
      if (published !== null && published === BigInt(position)) continue;
      changes.push(rowid, position, id);
      if (changes.length === 3 * batchSize) {
        batch ??= prepare(batchSize);
        batch.run(...changes, run.generation, run.source_id);
        changes.length = 0;
      }
    }
    if (changes.length) prepare(changes.length / 3).run(...changes, run.generation, run.source_id);
  }
  return restoredIds;
}
