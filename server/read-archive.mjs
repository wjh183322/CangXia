// An unclassified failure can affect the entire mount. Do not accept
// another page or dispatch more file operations until the cause is checked.
export function blocksArchive(result) {
  return result.scope==='storage' || result.scope==='unknown';
}

// One bounded writer overlaps the next source request. The durable queue is
// read_finalizers. Closing this lane never acknowledges or removes a ticket.
export function createPageArchive({ stepId, signal, lookup, write, report }) {
  const queue = new Map(), states = new Map(), failures = new Map();
  const counts = { waiting:0, working:0, completed:0, pending:0 };
  let timer, task, pressure, closed = false, fault, blocked;

  function mark(id,state) {
    const prior = states.get(id);
    if (prior) counts[prior]--;
    states.set(id,state);
    counts[state]++;
  }
  const emit = () => report?.({stepId,total:states.size,...counts});
  function relieve() {
    if (pressure && (closed || fault || blocked || queue.size + counts.working <= 128)) {
      pressure.resolve();
      pressure = null;
    }
  }
  function cancel() {
    closed = true;
    clearTimeout(timer);
    queue.clear();
    relieve();
    signal.removeEventListener('abort',cancel);
  }
  signal.addEventListener('abort',cancel,{once:true});

  async function drain() {
    while (!closed && !signal.aborted && queue.size) {
      const [id,operation] = queue.entries().next().value;
      queue.delete(id);
      const revision = lookup(id,operation);
      if (revision == null) {
        // Held by another owner or awaiting external work. Leave it for the
        // normal finalizer, outside the read throttle.
        relieve();
        continue;
      }
      mark(id,'working');
      emit();
      const result = await write(id,revision);
      if (blocksArchive(result)) blocked = {workId:id,reason:result.errors[0]};
      // A new observation can supersede this write while it owns the lock.
      if (!queue.has(id)) {
        if (result.pending) {
          mark(id,'pending');
          failures.set(id,{revision,result});
        } else mark(id,'completed');
      }
      emit();
      relieve();
      if (blocked) break;
    }
  }
  function start() {
    clearTimeout(timer);
    timer = null;
    if (task || closed || signal.aborted || blocked || fault || !queue.size) return;
    task = drain().catch(error => { fault = error; }).finally(()=>{
      task = null;
      relieve();
      if (queue.size) start();
    });
  }

  async function offer(ids,operation) {
    if (closed || signal.aborted || fault || blocked || !ids.length) return;
    for (const id of ids) {
      failures.delete(id);
      mark(id,'waiting');
      queue.set(id,operation);
    }
    emit();
    if (queue.size >= 64) start();
    else if (!task && !timer) timer = setTimeout(start,500);
    if (queue.size + counts.working > 256) {
      // Recompute eligibility before applying backpressure. Paused transfers
      // and external owners cannot make progress as a result of more waiting.
      for (const [id,op] of queue) if (lookup(id,op) == null) queue.delete(id);
      if (queue.size + counts.working > 256 && !fault && !blocked) {
        pressure ??= Promise.withResolvers();
        await pressure.promise;
      }
    }
  }

  return {
    stepId, offer, cancel,
    check() {
      if (fault) throw fault;
      return blocked;
    },
    async finish() {
      // Stop dispatch, then wait only for the writer already in a file commit.
      // The final pass reads the latest pending revisions from SQLite.
      cancel();
      await task;
      if (fault) throw fault;
      return {failures,blocked};
    }
  };
}

// The active batch owns this projection. It is never a source of authority
// for publishing files or advancing read cursors. Rebuild on every resume.
export function createBatchArchiveProgress(db, batchId, running) {
  const steps = db.prepare(`SELECT s.id FROM read_steps s JOIN read_batches b ON b.id=s.batch_id
    WHERE b.id=? AND b.selected_step IS NULL ORDER BY s.ordinal`).all(batchId);
  if (steps.length < 2) return null;
  const runs = new Set(), works = new Map();
  const counts = { completed:0, working:0, waiting:0, pending:0, reopened:0 };
  // Avoid a join or temporary per-row objects for the common completed case.
  const receipts = db.prepare(`SELECT f.work_id,
    CASE WHEN f.status='complete' THEN 'completed'
         WHEN EXISTS(SELECT 1 FROM archive_state a WHERE a.work_id=f.work_id AND a.error IS NOT NULL)
         THEN 'pending' ELSE 'waiting' END
    FROM read_finalizers f WHERE f.run_id=?`);
  receipts.setReturnArrays(true);

  function set(id, state, attempt = null, wasComplete = false) {
    const old = works.get(id);
    if (old) {
      counts[old.state]--;
      if (old.reopened) counts.reopened--;
    }
    const reopened = state !== 'completed' && !!(wasComplete || old?.reopened || old?.state === 'completed');
    if (reopened) counts.reopened++;
    counts[state]++;
    works.set(id,{state,attempt,reopened});
  }

  function start(attempt) {
    const { workId, tickets } = attempt;
    const work = works.get(workId);
    if (!work || work.state === 'completed' || !tickets.some(t=>runs.has(t.run_id))) return;
    set(workId,'working',attempt);
  }
  function finish(attempt,state) {
    // Another committed page may already have requested a new revision.
    if (works.get(attempt.workId)?.attempt === attempt) set(attempt.workId,state);
  }
  function load(stepId) {
    runs.add(stepId);
    for (const [id,state] of receipts.iterate(stepId)) {
      const prior=works.get(id);
      if (state === 'completed') {
        // A different source's pending operation takes precedence.
        if (!prior) set(id,state);
        else if (prior.state!=='completed' && !prior.reopened)
          set(id,prior.state,prior.attempt,true);
      } else set(id,state);
    }
  }
  for (const step of steps) load(step.id);
  for (const attempt of running.values()) start(attempt);

  return {
    start, finish,
    // An adopted checkpoint replaces an empty waiting step. Its old batch
    // keeps only a history link, not ownership of this live progress.
    adopt(stepId) {
      if (runs.has(stepId)) return;
      if (!db.prepare('SELECT 1 FROM read_steps WHERE batch_id=? AND id=?').get(batchId,stepId)) return;
      load(stepId);
      for (const attempt of running.values()) if (attempt.tickets.some(t=>t.run_id===stepId)) start(attempt);
    },
    committed(stepId,ids) {
      if (runs.has(stepId)) for (const id of ids) set(id,'waiting');
    },
    snapshot() {
      return works.size ? { batchId, total:works.size, ...counts } : null;
    }
  };
}

// Busy work must not occupy a writer. A parked row keeps its original
// revision and is checked again after the previous owner settles.
export function createArchiveDispatch(rows, barrier, signal) {
  let index = 0, wake, closed = false;
  const ready = [], parked = new Set();
  function notify() {
    wake?.resolve();
    wake = null;
  }
  function close() {
    closed = true;
    signal.removeEventListener('abort', close);
    for (const waiter of parked) waiter.release = null;
    parked.clear();
    notify();
  }
  signal.addEventListener('abort', close, { once:true });
  function next() {
    while (!closed && !signal.aborted && (ready.length || index < rows.length)) {
      const row = ready.length ? ready.shift() : rows[index++];
      const busy = barrier(row);
      if (!busy) return row;
      const waiter = {release(){
        parked.delete(waiter);
        ready.push(row);
        notify();
      }};
      parked.add(waiter);
      onSettled(busy,waiter);
    }
    return null;
  }
  return {
    next, close,
    wait() {
      if (closed || signal.aborted || !parked.size) return null;
      wake ??= Promise.withResolvers();
      return wake.promise;
    }
  };
}

// Keep only a detachable callback on long transfers after a read is stopped.
function onSettled(task, waiter) {
  const resume = () => waiter.release?.();
  task.then(resume,resume);
}
