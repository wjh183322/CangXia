import {
  archiveRevision,
  cleanFileStages,
  fileReason,
  finalizeWorkFiles,
  recoverFileCommits,
  resolveResource,
  withWorkFiles,
  workFileBarrier
} from './files.mjs';
import { blocksArchive, createArchiveDispatch, createBatchArchiveProgress, createPageArchive } from './read-archive.mjs';
import {removalOwnsFiles} from './removal.mjs';
import { SourceError } from './source-error.mjs';

const storageFailures = new Set(['ENOSPC','EDQUOT','EROFS','EIO','EMFILE','ENFILE',
  'NAS_FILE_MOVE_UNSUPPORTED','NAS_FILE_EXCHANGE_UNSUPPORTED']);

function failureScope(code) {
  if (storageFailures.has(code)) return 'storage';
  if (code === 'NAS_REMOVAL_BUSY' || code === 'NAS_ARCHIVE_STALE' || code === 'NAS_MEDIA_SET_REVIEW')
    return 'deferred';
  if (code === 'NAS_PATH_TOO_LONG') return 'work';
  // A missing path or access error alone does not prove a single-work issue.
  return 'unknown';
}

export function createArchive(store, transferOwner = () => null) {
  const { db, layout } = store;
  const stopping = new AbortController();
  const archived = db.prepare(
    `SELECT f.run_id,f.operation_id,s.mode FROM read_finalizers f INDEXED BY pending_archive_work
     JOIN read_steps s ON s.id=f.run_id WHERE f.work_id=? AND f.status='pending'`
  );
  const active = new Map(), running = new Map();
  let batch;
  function watchBatch(jobId) {
    const tracker = createBatchArchiveProgress(db,jobId,running);
    batch = tracker;
    return tracker && {
      adopt: tracker.adopt, committed: tracker.committed, snapshot: tracker.snapshot,
      close() { if (batch === tracker) batch = null; }
    };
  }

  async function perform({
    workId,
    expectedRevision = archiveRevision(store, workId),
    guard: owner,
    resumeMetadata,
    signal,
    quickRead = false,
    verificationLane
  }) {
    const jobId = 'archive:' + workId;
    const tickets = archived.all(workId);
    const attempt = {workId,tickets};
    let stage = 'guard', registeredConflict = false, progress = 'waiting';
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
      running.set(workId,attempt);
      batch?.start(attempt);
      stage = 'recovery';
      const recovery = resumeMetadata ? [] : await recoverFileCommits({ store, layout, workId, jobId, guard });
      const failures = recovery.filter(row => row.error);
      if (failures.length) {
        registeredConflict = failures.every(row => row.registeredConflict);
        const failure = (failures.find(row => storageFailures.has(row.error.code)) ?? failures[0]).error;
        throw new SourceError(failure.code, failure.message);
      }
      return await withWorkFiles(layout, workId, async () => {
        guard();
        if (resumeMetadata) {
          await resumeMetadata(guard);
          guard();
        }
        stage = 'preparation';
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
        stage = 'publication';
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
        if (result.pending) {
          registeredConflict = result.registeredConflict === true;
          throw new SourceError(result.errors[0].code, result.errors[0].message);
        }
        stage = 'verification';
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
        stage = 'cleanup';
        if (await cleanFileStages({ store, layout, workId, jobId }))
          throw new SourceError('CLEANUP_PENDING', '归档清理尚未完成。');
        stage = 'registration';
        store.withWrite((conn) => {
          guard();
          if (tickets.length) {
            const complete = conn.prepare(
              "UPDATE read_finalizers SET status='complete' WHERE run_id=? AND work_id=? AND operation_id=? AND status='pending'"
            );
            for (const t of tickets) complete.run(t.run_id, workId, t.operation_id);
          }
          conn
            .prepare('UPDATE archive_state SET completed=revision,error=NULL WHERE work_id=? AND revision=?')
            .run(workId, expectedRevision);
          conn.prepare(`UPDATE archive_failures SET resolution='verified',resolved_revision=?,closed_at=?
            WHERE work_id=? AND resolution IS NULL AND revision<=?`)
            .run(expectedRevision, Date.now(), workId, expectedRevision);
        });
        progress = 'completed';
        return result;
      });
    } catch (error) {
      const reason = fileReason(error);
      const scope = registeredConflict ? 'work' : failureScope(reason.code);
      let isolated;
      if (!stopping.signal.aborted && !signal?.aborted && stage !== 'guard' && reason.code !== 'NAS_ARCHIVE_STALE') {
        const recorded = store.withWrite(conn => {
          // A delayed failure must not reopen a superseded or verified request.
          owner?.();
          const saved = conn.prepare(`UPDATE archive_state SET error=?
            WHERE work_id=? AND revision=? AND completed<>revision`).run(reason.message, workId, expectedRevision);
          if (!saved.changes) return;
          const now = Date.now();
          const refs = tickets.map(t => [t.run_id,t.operation_id]);
          const record = conn.prepare(`INSERT INTO archive_failures
            (work_id,revision,stage,code,scope,tickets,occurrences,first_at,last_at)
            VALUES (?,?,?,?,?,?,1,?,?)
            ON CONFLICT(work_id,revision,stage,code) WHERE resolution IS NULL
            DO UPDATE SET occurrences=occurrences+1,last_at=excluded.last_at,
              scope=CASE WHEN scope=excluded.scope THEN scope ELSE 'unknown' END
            RETURNING id,scope`)
            .get(workId, expectedRevision, stage, reason.code, scope, JSON.stringify(refs), now, now);
          if (registeredConflict && record.scope === 'work') isolated = record.id;
          return true;
        });
        if (recorded) progress = 'pending';
      }
      return { pending: true, errors: [reason], scope, isolated };
    } finally {
      running.delete(workId);
      batch?.finish(attempt,progress);
    }
  }

  function reconcileArchive(request) {
    const {workId, signal, guard, quickRead = false} = request;
    const revision = request.expectedRevision ?? archiveRevision(store, workId);
    const previous = active.get(workId);
    // Never borrow an interactive guard, another signal or a weaker verification.
    if (previous && !guard && !previous.guard && previous.signal === signal &&
        previous.revision === revision && previous.quickRead === quickRead) return previous.task;
    const execute = () => perform({...request, expectedRevision:revision});
    const task = (previous ? previous.task.then(execute) : execute()).finally(() => {
      if (active.get(workId)?.task === task) active.delete(workId);
    });
    active.set(workId,{task,signal,guard,revision,quickRead});
    return task;
  }
  // A committed page is a hint only. The receipt, archive revision and
  // foreground owners must still permit dispatch when its turn arrives.
  const available = db.prepare(`
    SELECT a.revision FROM read_finalizers f JOIN archive_state a ON a.work_id=f.work_id
    WHERE f.run_id=? AND f.work_id=? AND f.operation_id=? AND f.status='pending'
      AND a.completed<>a.revision AND a.error IS NULL
      AND EXISTS (SELECT 1 FROM source_read_runs r JOIN source_members m ON m.source_id=r.source_id
        AND m.work_id=f.work_id AND m.order_generation=r.generation
        WHERE r.job_id=f.run_id AND r.active=1 AND (r.source_id='total' OR EXISTS (
          SELECT 1 FROM read_sources s WHERE s.source_id=r.source_id AND s.uid=r.uid AND s.added=1 AND s.missing=0)))
      AND NOT EXISTS (SELECT 1 FROM archive_failures e WHERE e.work_id=f.work_id AND e.resolution IS NULL)
      AND NOT EXISTS (SELECT 1 FROM download_jobs j WHERE j.work_id=f.work_id AND j.state NOT IN ('complete','cancelled'))
      AND NOT EXISTS (SELECT 1 FROM file_commits c WHERE c.work_id=f.work_id AND c.stage NOT IN ('registered','cancelled','cleaned'))`);
  function pageWriter({stepId,signal,quickRead,guard,report}) {
    return createPageArchive({
      stepId, signal, report,
      lookup(id,operation) {
        if (stopping.signal.aborted || active.has(id) || workFileBarrier(layout,id) || removalOwnsFiles(db,id))
          return null;
        return available.get(stepId,id,operation)?.revision;
      },
      write(workId,expectedRevision) {
        return reconcileArchive({workId,expectedRevision,signal,quickRead,verificationLane:0,guard:()=>guard(db)});
      }
    });
  }
  function transferProof(row,uid) {
    if (!uid || !workFileBarrier(layout,row.work_id)) return null;
    const current = () => {
      const owner = transferOwner(row.work_id,uid);
      if (!owner || removalOwnsFiles(db,row.work_id) ||
          archiveRevision(store,row.work_id) !== row.revision ||
          db.prepare('SELECT 1 FROM archive_failures WHERE work_id=? AND resolution IS NULL').get(row.work_id)) return;
      // Never infer the outcome of an interrupted publication from a download.
      if (store.pendingFileCommits(row.work_id).some(c => c.body.jobId !== owner.id ||
          !['allocating','staged'].includes(c.stage))) return;
      return owner.slot;
    };
    const slot = current();
    if (!slot) return null;
    const tickets = archived.all(row.work_id);
    if (!tickets.length) return null;
    slot.archiveRequested = true;
    return {
      workId:row.work_id, revision:row.revision, tickets:tickets.map(t=>[t.run_id,t.operation_id]),
      valid:()=>current() === slot
    };
  }
  async function run(sourceId, signal, { quickRead = false, onProgress, prior, stepId, transferUid, dispatchSignal } = {}) {
    const rows = sourceId
      ? db
          .prepare(
            `SELECT DISTINCT a.work_id,a.revision FROM read_finalizers f INDEXED BY pending_archive_work
        CROSS JOIN read_steps s ON s.id=f.run_id JOIN archive_state a ON a.work_id=f.work_id WHERE f.status='pending' AND s.source_id=?`
          )
          .all(sourceId)
      : db.prepare('SELECT work_id,revision FROM archive_state WHERE revision<>completed').all();
    if (stopping.signal.aborted || signal?.aborted) return;
    const summary = { total:rows.length, completed:0, pending:0, blocked:null };
    // Snapshot per-work counts only. Do not expose work IDs or error records.
    const settled = stepId ? db.prepare("SELECT count(*) n FROM read_finalizers WHERE run_id=? AND status='complete'").get(stepId).n : 0;
    let working = 0;
    const report = () => onProgress?.({
      total:summary.total+settled, completed:summary.completed+settled, working, pending:summary.pending,
      waiting:summary.total-summary.completed-summary.pending-working
    });
    report();
    const limit = sourceId ? 4 : 1;
    const stop = dispatchSignal || signal ? AbortSignal.any([signal,stopping.signal,dispatchSignal].filter(Boolean)) : stopping.signal;
    const alreadySettled = db.prepare(`SELECT 1 FROM archive_state a
      WHERE a.work_id=? AND a.revision=? AND a.completed=a.revision AND a.error IS NULL
        AND NOT EXISTS(SELECT 1 FROM read_finalizers f WHERE f.work_id=a.work_id AND f.status='pending')`);
    const queue = createArchiveDispatch(rows, row => {
      const current = active.get(row.work_id);
      const barrier = current?.task ?? workFileBarrier(layout,row.work_id);
      if (barrier) row.parked = true;
      if (current) return barrier;
      if (barrier && transferUid) {
        row.transfer = transferProof(row,transferUid);
        if (row.transfer) return null;
      }
      return barrier;
    }, stop);
    let failed = false;
    async function drain(worker) {
      // Four JSON writers share two lanes for reading full media from disk.
      const verificationLane = sourceId ? worker % 2 : undefined;
      while (!failed && !stop.aborted && !summary.blocked) {
        const row = queue.next();
        if (!row) {
          const available = queue.wait();
          if (!available) return;
          await available;
          continue;
        }
        if (row.transfer) {
          (summary.transfers ??= []).push(row.transfer);
          continue;
        }
        // Another owner may have committed the very same revision while
        // this pass was parked. A superseding revision still hits the guard.
        if (row.parked && alreadySettled.get(row.work_id,row.revision)) {
          summary.completed++;
          report();
          continue;
        }
        working++;
        report();
        const earlier = prior?.get(row.work_id);
        // Do not automatically retry a failed early operation at the end of
        // the same read. A later revision requires its own independent check.
        const result = earlier?.revision === row.revision ? earlier.result : await reconcileArchive({
          workId: row.work_id,
          expectedRevision: row.revision,
          signal,
          quickRead,
          verificationLane
        });
        working--;
        if (!result.pending) summary.completed++;
        else {
          summary.pending++;
          if (result.isolated) (summary.isolated ??= []).push(result.isolated);
          // Other workers may be publishing already. Drain them safely, but
          // do not send the remainder of the queue to a failed volume.
          if (blocksArchive(result)) {
            summary.blocked ??= {workId:row.work_id, reason:result.errors[0]};
            queue.close();
          }
        }
        report();
      }
    }
    // A slow file must not hold the other workers at a batch boundary.
    const results = await Promise.allSettled(Array.from({ length: Math.min(limit, rows.length) },
      (_, worker) => drain(worker).catch(error => {
        // A failed transaction or mount check cannot safely record progress.
        failed = true;
        queue.close();
        throw error;
      })));
    queue.close();
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    return summary;
  }
  return {
    reconcileArchive,
    watchBatch,
    pageWriter,
    run,
    async close() {
      stopping.abort();
      await Promise.allSettled([...active.values()].map(row => row.task));
    }
  };
}
