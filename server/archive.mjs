import {
  archiveRevision,
  cleanFileStages,
  fileReason,
  finalizeWorkFiles,
  recoverFileCommits,
  resolveResource,
  withWorkFiles
} from './files.mjs';
import {removalOwnsFiles} from './removal.mjs';
import { SourceError } from './source-error.mjs';

export function createArchive(store) {
  const { db, layout } = store;
  const stopping = new AbortController();
  const archived = db.prepare(
    // The ticket primary key starts with run_id. Seek within each run instead of
    // scanning the complete history for every individual work.
    `SELECT f.run_id,f.operation_id,s.mode FROM read_steps s CROSS JOIN read_finalizers f
     ON f.run_id=s.id AND f.work_id=? WHERE f.status='pending'`
  );
  const pendingTickets = db.prepare(
    `SELECT f.work_id,f.run_id,f.operation_id,s.mode
     FROM read_finalizers f JOIN read_steps s ON s.id=f.run_id WHERE f.status='pending'`
  );
  const tasks = new Set();

  function batchTickets(rows) {
    // Individual seeks are cheaper for short runs. For a large batch, visit
    // the ledger once and group only the selected works, across ALL sources.
    if (rows.length < 32) return;
    // Avoid scanning a large history for a short incremental read. Both
    // estimates affect only the lookup strategy, never which tickets count.
    const { steps, history } = db.prepare(`SELECT
      (SELECT count(*) FROM read_steps) AS steps,
      (SELECT max(rowid) FROM read_finalizers) AS history`).get();
    if (history > rows.length * steps * 8) return;
    const grouped = new Map(rows.map(row => [row.work_id, []]));
    for (const ticket of pendingTickets.iterate()) grouped.get(ticket.work_id)?.push(ticket);
    return grouped;
  }

  async function perform({
    workId,
    expectedRevision = archiveRevision(store, workId),
    guard: owner,
    signal,
    quickRead = false,
    verificationLane,
    tickets = archived.all(workId)
  }) {
    const jobId = 'archive:' + workId;
    const guard = () => {
      if(removalOwnsFiles(db,workId))throw new SourceError('NAS_REMOVAL_BUSY','作品正在处理删除或恢复。');
      stopping.signal.throwIfAborted();
      signal?.throwIfAborted();
      owner?.();
      if (archiveRevision(store, workId) !== expectedRevision)
        throw new SourceError('NAS_ARCHIVE_STALE', '资料已更新，将按最新版本整理。');
    };
    try {
      guard();
      const recovery = await recoverFileCommits({ store, layout, workId, jobId, guard });
      const failure = recovery.find((row) => row.error)?.error;
      if (failure) throw new SourceError(failure.code, failure.message);
      return await withWorkFiles(layout, workId, async () => {
        guard();
        // A download interrupted inside file publication must settle its own journal first.
        if (
          store
            .pendingFileCommits(workId)
            .some(
              (c) =>
                c.body.jobId !== jobId &&
                ['verified', 'swapping', 'moving', 'placed', 'review', 'hd-withdrawing'].includes(c.stage)
            )
        )
          throw new SourceError('NAS_FILE_REVIEW', '下载还有尚未登记的归档文件。');
        if (await cleanFileStages({ store, layout, workId, jobId }))
          throw new SourceError('CLEANUP_PENDING', '旧暂存文件仍待核对。');
        const result = await finalizeWorkFiles({
          store,
          layout,
          workId,
          jobId,
          reuseMediaProof: quickRead && tickets.length > 0 && tickets.every(t => t.mode === 'quick'),
          verificationLane,
          signal: stopping.signal,
          guard
        });
        if (result.pending) throw new SourceError(result.errors[0].code, result.errors[0].message);
        if (
          !(await resolveResource({
            store,
            layout,
            workId,
            key: 'metadata',
            // The writer has just hashed the existing JSON or verified its newly placed bytes.
            verify: result.verifiedMetadata ? 'if-changed' : true,
            signal: stopping.signal
          }))
        )
          throw new SourceError('NAS_FILE_MISSING', '尚未核实作品信息 JSON。');
        if (await cleanFileStages({ store, layout, workId, jobId }))
          throw new SourceError('CLEANUP_PENDING', '归档清理尚未完成。');
        store.withWrite((conn) => {
          guard();
          for (const t of tickets)
            conn
              .prepare(
                "UPDATE read_finalizers SET status='complete' WHERE run_id=? AND work_id=? AND operation_id=? AND status='pending'"
              )
              .run(t.run_id, workId, t.operation_id);
          conn
            .prepare('UPDATE archive_state SET completed=revision,error=NULL WHERE work_id=? AND revision=?')
            .run(workId, expectedRevision);
        });
        return result;
      });
    } catch (error) {
      const reason = fileReason(error);
      if (!stopping.signal.aborted)
        store.withWrite((conn) =>
          conn
            .prepare('UPDATE archive_state SET error=? WHERE work_id=? AND revision=?')
            .run(reason.message, workId, expectedRevision)
        );
      return { pending: true, errors: [reason] };
    }
  }

  function reconcileArchive(request) {
    const task = perform(request).finally(() => tasks.delete(task));
    tasks.add(task);
    return task;
  }
  async function run(sourceId, signal, { quickRead = false } = {}) {
    const rows = sourceId
      ? db
          .prepare(
            `SELECT DISTINCT a.work_id,a.revision FROM archive_state a JOIN read_finalizers f ON f.work_id=a.work_id
        JOIN read_steps s ON s.id=f.run_id WHERE f.status='pending' AND s.source_id=?`
          )
          .all(sourceId)
      : db.prepare('SELECT work_id,revision FROM archive_state WHERE revision<>completed').all();
    if (stopping.signal.aborted || signal?.aborted) return;
    // Every new or superseding ticket bumps archive_state.revision. A change
    // after this snapshot fails the same revision guard as an in-flight write.
    const tickets = batchTickets(rows);
    const limit = sourceId ? 4 : 1;
    const queue = rows.values();
    async function drain(_, worker) {
      // Four JSON writers share two lanes for reading full media from disk.
      const verificationLane = sourceId ? worker % 2 : undefined;
      for (const row of queue) {
        if (stopping.signal.aborted || signal?.aborted) return;
        await reconcileArchive({
          workId: row.work_id,
          expectedRevision: row.revision,
          tickets: tickets?.get(row.work_id),
          signal,
          quickRead,
          verificationLane
        });
      }
    }
    // A slow file must not hold the other workers at a batch boundary.
    const results = await Promise.allSettled(Array.from({ length: Math.min(limit, rows.length) }, drain));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  return {
    reconcileArchive,
    run,
    async close() {
      stopping.abort();
      await Promise.allSettled([...tasks]);
    }
  };
}
