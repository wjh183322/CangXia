import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { imageDimensions } from '../electron/media-info.mjs';
import { sha256 as sha } from '../shared/content-hash.mjs';

const script = fileURLToPath(new URL('./card-preview.py', import.meta.url));
const cacheLimit = 16 * 1024 * 1024;

function supported(item) {
  return item && !item.retainedRow && ['image/jpeg','image/png'].includes(item.mime) &&
    item.size >= 65536 && item.size <= 8 * 1024 * 1024;
}

const renditionKey = (item, edge) => JSON.stringify([item.resourceId, item.version, edge]);

// Use original bytes for colour profiles, transparency, animation or formats
// whose display semantics cannot be reproduced by this limited encoder.
function decodePlan(data, mime, edge) {
  if (mime === 'image/jpeg') {
    if (data.readUInt16BE(0) !== 0xffd8 || data.includes('ICC_PROFILE') || data.includes('MPF\0')) return false;
  } else if (mime === 'image/png') {
    if (data.toString('ascii', 1, 4) !== 'PNG' || data[24] !== 8 || data[25] !== 2 ||
        ['acTL','tRNS','iCCP','eXIf'].some(tag => data.includes(tag))) return false;
  } else return false;
  const {width, height} = imageDimensions(data);
  const longest = Math.max(width, height);
  if (!width || !height || longest <= edge || longest > 8192 || width * height > 16777216) return 0;
  const small = width * height <= 2 * 1024 * 1024;
  // Only reduce JPEGs that keep at least 1.5x the final size. Exact divisibility
  // preserves the original aspect ratio, including EXIF rotations.
  if (mime === 'image/jpeg') {
    for (const factor of [4, 2]) {
      if (longest >= factor * edge * 1.5 && width % factor === 0 && height % factor === 0)
        return { factor, small };
    }
  }
  return { factor: 1, small };
}

// One batch at a time in one helper. Fail closed to the original
// media path on worker errors; never accept a partial frame.
function encoder(python) {
  const child = spawn(python, ['-I', script], {
    windowsHide:true, stdio:['pipe','pipe','ignore']
  });
  const stop = () => child.kill();
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', stop);
  const chunks = child.stdout[Symbol.asyncIterator]();
  return {
    stop,
    async convert(jobs) {
      if (jobs.length === 2) child.stdin.write(Buffer.alloc(9));
      for (const { data, slot, factor } of jobs) {
        const header = Buffer.alloc(9);
        header.writeUInt32BE(data.length);
        header.writeUInt32BE(slot.edge, 4);
        header.writeUInt8(factor, 8);
        child.stdin.write(header);
        child.stdin.write(data);
      }
      // A pair can arrive as one chunk or split anywhere. Validate both
      // frames in submission order before publishing either one.
      let pending = Buffer.alloc(0);
      async function take(size) {
        const out = Buffer.allocUnsafe(size);
        let offset = 0;
        while (offset < size) {
          if (!pending.length) {
            const {value, done} = await chunks.next();
            if (done) throw Error('Preview worker stopped');
            pending = value;
          }
          const count = pending.copy(out, offset);
          pending = pending.subarray(count);
          offset += count;
        }
        return out;
      }
      const results = [];
      for (const { slot } of jobs) {
        const size = (await take(4)).readUInt32BE();
        if (size > 512 * 1024) throw Error('Invalid preview length');
        const result = await take(size);
        if (!size) {
          results.push(null);
          continue;
        }
        const {width, height} = imageDimensions(result);
        if (!width || !height || Math.max(width,height) !== slot.edge || result.toString('ascii',8,12) !== 'WEBP')
          throw Error('Invalid WebP');
        results.push({bytes:result, etag:'"' + sha(result) + '"'});
      }
      if (pending.length) throw Error('Invalid preview response');
      return results;
    }
  };
}

export function createCardPreviews(python = process.platform === 'win32' ? 'python' : 'python3') {
  const cache = new Map(), pending = new Map();
  let used = 0, worker, idle, closed = false, processing = false, retryAt = 0;
  let owner, deliveredLease;
  function reset() {
    owner?.removeEventListener('abort', reset);
    owner = undefined;
    deliveredLease = undefined;
    retire();
    cache.clear();
    const ended = new DOMException('Card session ended', 'AbortError');
    for (const slot of pending.values()) settle(slot, null, ended);
    used = 0;
  }

  function bind(lease) {
    lease.throwIfAborted();
    if (lease === owner) return;
    reset();
    owner = lease;
    lease.addEventListener('abort', reset, {once:true});
  }
  function expireWhenIdle() {
    clearTimeout(idle);
    idle = setTimeout(retire, 20_000);
    idle.unref();
  }
  function retire() {
    clearTimeout(idle);
    worker?.stop();
    worker = null;
  }
  function remember(key, entry) {
    cache.set(key, entry);
    used += entry?.bytes.length ?? 0;
    while (cache.size > 512 || used > cacheLimit) {
      const oldest = cache.keys().next().value;
      used -= cache.get(oldest)?.bytes.length ?? 0;
      cache.delete(oldest);
    }
  }
  function remove(slot) {
    if (pending.get(slot.key) === slot) pending.delete(slot.key);
    if (!pending.size) deliveredLease = undefined;
  }
  function settle(slot, value, error) {
    remove(slot);
    for (const reader of slot.readers) {
      reader.signal.removeEventListener('abort', reader.cancel);
      reader.leaveCheck?.();
      if (error) reader.reject(error);
      else reader.resolve(value);
    }
    slot.readers.clear();
  }

  // A cancelled metadata check can still be waiting for stat(). Let one
  // finish separately. Further cancellations wait for that place or their
  // own completion. Never detach a file read, an encode or a live check.
  let detachedCheck = false;
  const waitingChecks = new Set();
  function checkReader(reader) {
    const done = Promise.withResolvers();
    let detached = false;
    function leave() {
      if (detached) return;
      if (detachedCheck) {
        waitingChecks.add(leave);
        return;
      }
      waitingChecks.delete(leave);
      detached = detachedCheck = true;
      done.resolve();
    }
    reader.leaveCheck = leave;
    async function verify() {
      try {
        await reader.guard();
        done.resolve();
      } catch (error) {
        done.reject(error);
      } finally {
        reader.leaveCheck = undefined;
        waitingChecks.delete(leave);
        if (detached) {
          detachedCheck = false;
          waitingChecks.values().next().value?.();
        }
      }
    }
    void verify();
    return done.promise;
  }

  async function withReader(slot, fn) {
    while (slot.readers.size) {
      const reader = slot.readers.values().next().value;
      try {
        await checkReader(reader);
        if (!slot.readers.has(reader)) continue;
        const result = await fn(reader);
        if (slot.readers.has(reader)) return result;
      } catch (error) {
        // Only a cancelled request can relinquish its handle. A genuine
        // file or authorization failure still invalidates the shared result.
        if (slot.readers.has(reader)) throw error;
      }
    }
  }

  async function prepare(slot) {
    if (closed || Date.now() < retryAt) return;
    const { item, edge } = slot;
    const data = await withReader(slot, async reader => {
      const bytes = Buffer.allocUnsafe(item.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await reader.handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead || !slot.readers.has(reader)) return;
        offset += bytesRead;
      }
      return bytes;
    });
    if (!data || !slot.readers.size) return;
    if (sha(data) !== item.version.split('-')[1]) throw Error('Source changed');
    const plan = decodePlan(data, item.mime, edge);
    return plan ? { slot, data, ...plan } : null;
  }

  async function convert(jobs) {
    if (closed || Date.now() < retryAt) return;
    clearTimeout(idle);
    let active;
    const deadline = setTimeout(() => { if (worker === active) retire(); }, 4000);
    try {
      worker ??= encoder(python);
      active = worker;
      return await active.convert(jobs);
    } catch {
      if (worker === active) retire();
      if (jobs.some(({slot}) => slot.readers.size && owner === slot.lease)) retryAt = Date.now() + 30_000;
    } finally {
      clearTimeout(deadline);
      if (worker && worker === active) expireWhenIdle();
    }
  }

  async function publish(slot, value) {
    try {
      if (value !== undefined && await withReader(slot, () => true) &&
          slot.readers.size && owner === slot.lease && pending.get(slot.key) === slot) {
        remember(slot.key, value);
        settle(slot, value);
        if (pending.size && value && slot.edge === 480) deliveredLease = slot.lease;
      } else settle(slot, null);
    } catch (error) {
      settle(slot, null, error || new Error('Preview verification failed'));
    }
  }

  // Only after the first 480 preview has been delivered, read one queued
  // neighbour during encoding. No extra encoder or change to output order.
  let ahead;
  function stage(job) {
    if (job.slot.edge !== 480 || !job.small) return;
    const it = pending.values();
    if (it.next().value !== job.slot) return;
    const next = it.next().value;
    if (!next || next.edge !== 480 || next.lease !== job.slot.lease ||
        next.item.size + job.data.length > 8 * 1024 * 1024) return;
    // Observe failures immediately, report them only to this exact slot.
    ahead = prepare(next).then(value => ({slot:next, value}), error => ({slot:next, error}));
  }
  async function take(slot) {
    const prepared = ahead;
    ahead = undefined;
    const result = await prepared;
    if (result.slot !== slot) return prepare(slot);
    if ('error' in result) throw result.error;
    return result.value;
  }

  // Only pair adjacent 960 requests already waiting, within one input cap.
  const pairs = os.availableParallelism() >= 4;
  async function drain() {
    if (processing) return;
    processing = true;
    try {
      while (pending.size || ahead) {
        if (!pending.size) {
          // A cancelled input may still be reading. Consume it before a
          // fresh burst starts so repeated cancellations stay bounded.
          await ahead;
          ahead = undefined;
          continue;
        }
        const queue = pending.values();
        const first = queue.next().value;
        const next = pairs && queue.next().value;
        const slots = next && first.edge === 960 && next.edge === 960 && first.item.size + next.item.size <= 8 * 1024 * 1024
          ? [first, next] : [first];
        const jobs = [];
        for (const slot of slots) {
          try {
            const job = await (ahead ? take(slot) : prepare(slot));
            if (job) jobs.push(job);
            else await publish(slot, job);
            if (job && !job.small) break;
          } catch (error) {
            settle(slot, null, error || new Error('Preview verification failed'));
          }
        }
        // A large second image is processed separately, still in order.
        const batches = jobs.length === 2 && !jobs[1].small ? jobs.map(job => [job]) : [jobs];
        for (const batch of batches) {
          const live = batch.filter(({slot}) => slot.readers.size && pending.get(slot.key) === slot);
          if (!live.length) continue;
          const encoding = convert(live);
          if (live.length === 1 && deliveredLease === live[0].slot.lease) stage(live[0]);
          const results = await encoding;
          for (const [index,{slot}] of live.entries()) await publish(slot, results?.[index]);
        }
      }
    } finally {
      ahead = undefined;
      deliveredLease = undefined;
      processing = false;
    }
  }

  return {
    // Start importing OpenCV while the desktop renders the catalogue.
    // No files, image bytes or jobs are touched until a real cover GET.
    warm(items, lease) {
      if (closed || lease.aborted || worker || Date.now() < retryAt) return false;
      if (!items.some(({mediaCover: item, coverFailed}) =>
        !coverFailed && item?.saved && /^\d+-[a-f0-9]{64}$/.test(item.version) && supported(item) &&
        !cache.has(renditionKey(item, 480)) && !cache.has(renditionKey(item, 960)))) return false;
      bind(lease);
      try {
        worker = encoder(python);
        expireWhenIdle();
        return true;
      } catch {
        retryAt = Date.now() + 30_000;
        return false;
      }
    },
    async get({item, edge, handle, head, signal, guard, lease}) {
      if (closed || ![480,960].includes(edge) || !supported(item)) return null;
      signal.throwIfAborted();
      bind(lease);
      const key = renditionKey(item, edge);
      if (cache.has(key)) {
        const value = cache.get(key);
        cache.delete(key);
        cache.set(key, value);
        return value;
      }
      if (head) return null;
      let slot = pending.get(key);
      if (!slot) {
        if (pending.size >= 8) return null;
        slot = { key, item, edge, lease, readers:new Set() };
        pending.set(key, slot);
      }
      return new Promise((resolve, reject) => {
        const reader = { signal, guard, handle, resolve, reject };
        reader.cancel = () => {
          if (!slot.readers.delete(reader)) return;
          reader.leaveCheck?.();
          if (!slot.readers.size) remove(slot);
          reject(signal.reason);
        };
        slot.readers.add(reader);
        signal.addEventListener('abort', reader.cancel, {once:true});
        void drain();
      });
    },
    close() {
      closed = true;
      reset();
    }
  };
}
