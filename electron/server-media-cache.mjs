import fs from 'node:fs';
import path from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

import { CACHE_DEFAULTS, validCacheLimit } from './media-cache.mjs';
const MiB = 1048576;
// Only the 960px WebP rendition uses the NAS encoder's larger ceiling.
// Neither the configured disk budget nor ordinary image limits change.
export const cardByteLimit=(edge,mime)=>edge===960 && mime==='image/webp'?512*1024:256*1024;
const defaults = { cover: CACHE_DEFAULTS.cover, audio: CACHE_DEFAULTS.audio };
export class ServerMediaCache {
  constructor(profile) {
    this.directory = path.join(profile, 'media-cache');
    fs.mkdirSync(this.directory, { recursive: true });
    if (fs.realpathSync(this.directory) !== this.directory) throw Error('缓存目录已变化。');
    const file = path.join(this.directory, 'media.sqlite');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('缓存文件身份异常。');
    if (stat) {
      const check = new DatabaseSync(file, { readOnly: true });
      try {
        if (check.prepare('PRAGMA application_id').get().application_id !== 0x43584d43)
          throw Error('缓存位置已有其他数据库。');
      } finally {
        check.close();
      }
    }
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA application_id=0x43584d43');
    this.db.exec(`PRAGMA auto_vacuum=FULL;
      CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY,scope TEXT NOT NULL,etag TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,touched INTEGER NOT NULL,bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS limits(scope TEXT PRIMARY KEY,size INTEGER NOT NULL);`);
    this.pins = new Map();
    this.pending = new Map();
    this.generations = { cover: 0, audio: 0 };
    this.reserved = 0;
    this.overBudget = new Set();
  }
  limits() {
    return {
      ...defaults,
      ...Object.fromEntries(
        this.db
          .prepare('SELECT scope,size FROM limits')
          .all()
          .map((r) => [r.scope, r.size])
      )
    };
  }
  summary() {
    const used = { audio: 0, cover: 0, stage: this.reserved };
    for (const row of this.db.prepare('SELECT scope,sum(size) n FROM objects GROUP BY scope').all())
      used[row.scope] = row.n;
    return { used, limits: this.limits(),cleaning:!!this.cleanup };
  }
  setLimits(input) {
    for (const k of Object.keys(defaults))
      if (!validCacheLimit(input?.[k])) throw Error('缓存额度应为 16 至 16384 MiB。');
    for (const k of Object.keys(defaults)) {
      this.db.prepare('INSERT OR REPLACE INTO limits VALUES(?,?)').run(k, input[k]);
      if (this.trim(k, input[k])) this.overBudget.delete(k);
      else this.overBudget.add(k);
    }
    return this.summary();
  }
  trim(scope, limit) {
    let size = this.db.prepare('SELECT coalesce(sum(size),0) AS n FROM objects WHERE scope=?').get(scope).n;
    if (size <= limit) return true;
    for (const row of this.db
      .prepare('SELECT key,size FROM objects WHERE scope=? ORDER BY touched')
      .all(scope)) {
      if (size <= limit) break;
      if (this.pins.has(row.key)) continue;
      this.db.prepare('DELETE FROM objects WHERE key=?').run(row.key);
      size -= row.size;
    }
    return size <= limit;
  }
  generation(scope) {
    return this.generations[scope];
  }
  // Retire cache writes only. Authorized consumers can finish reading,
  // and a new request for the same key can reserve space immediately.
  invalidate(scope) {
    this.generations[scope]++;
    for (const pending of this.pending.values()) if (pending.scope === scope) pending.close();
  }
  clear(scopes) {
    for (const scope of scopes) if (Object.hasOwn(defaults, scope)) {
      this.invalidate(scope);
      this.trim(scope, 0);
    }
    return this.summary();
  }
  async clearCancellable(scopes,notify=()=>{},signal){
    if(!Array.isArray(scopes)||scopes.some(s=>!Object.hasOwn(defaults,s)))throw Error('缓存类别无效。');
    if(this.cleanup)throw Error('已有缓存清理正在进行。');
    const controller=this.cleanup=new AbortController();
    notify();
    try{
      for(const scope of new Set(scopes)){
        let after=0;
        for(;;){
          await nextTurn();
          if(controller.signal.aborted||signal?.aborted)break;
          // Stopping before the first page leaves this scope untouched.
          if(!after)this.invalidate(scope);
          const rows=this.db.prepare('SELECT rowid AS n,key FROM objects WHERE scope=? AND rowid>? ORDER BY rowid LIMIT 16').all(scope,after);
          for(const row of rows)if(!this.pins.has(row.key))this.db.prepare('DELETE FROM objects WHERE rowid=? AND key=?').run(row.n,row.key);
          if(rows.length<16)break;
          after=rows.at(-1).n;
        }
      }
    }finally{this.cleanup=null;notify();}
    return this.summary();
  }
  stopClear(){this.cleanup?.abort();return this.summary();}
  get(key) {
    return this.db.prepare('SELECT mime,etag,size FROM objects WHERE key=?').get(key);
  }
  // Bounded single-delivery images only. Reject inconsistent BLOBs before
  // reading the data into the main process, even if the cache was damaged.
  smallImage(key, size, edge, mime) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > cardByteLimit(edge,mime)) return null;
    const row = this.db.prepare(
      "SELECT bytes,touched FROM objects WHERE key=? AND scope='cover' AND size=? AND length(bytes)=size"
    ).get(key, size);
    if (!row) return null;
    // Cache recency is approximate. A rapid back/forward navigation should
    // not synchronously rewrite every BLOB just to touch its LRU timestamp.
    const now = Date.now();
    if (now - row.touched >= 30_000 || row.touched > now)
      this.db.prepare('UPDATE objects SET touched=? WHERE key=?').run(now, key);
    return row.bytes;
  }
  discardVariant(key, etag, generation) {
    if (generation === this.generation('cover') && !this.pins.has(key)) this.db.prepare(
      "DELETE FROM objects WHERE key=? AND etag=? AND scope='cover'"
    ).run(key, etag);
  }
  reader(key, range, check, entry = this.get(key)) {
    // The key may have been replaced or evicted while the NAS answered HEAD.
    // Check the approved representation in the same write that precedes pinning.
    if (!entry || !this.db.prepare(
      'UPDATE objects SET touched=? WHERE key=? AND etag=? AND mime=? AND size=? AND length(bytes)=size'
    ).run(Date.now(), key, entry.etag, entry.mime, entry.size).changes) return null;
    this.pins.set(key, (this.pins.get(key) || 0) + 1);
    let offset = range.start,
      done = false;
    const release = () => {
      if (done) return;
      done = true;
      const n = this.pins.get(key) - 1;
      if (n) this.pins.set(key, n);
      else {
        this.pins.delete(key);
        for (const scope of this.overBudget)
          if (this.trim(scope, this.limits()[scope])) this.overBudget.delete(scope);
      }
    };
    return new ReadableStream({
      pull: async (controller) => {
        try {
          await check();
          if (offset > range.end) {
            release();
            controller.close();
            return;
          }
          const n = Math.min(128 * 1024, range.end - offset + 1);
          const bytes = this.db
            .prepare('SELECT substr(bytes,?,?) bytes FROM objects WHERE key=?')
            .get(offset + 1, n, key)?.bytes;
          if (bytes?.length !== n) throw Error('缓存条目已变化。');
          offset += n;
          controller.enqueue(bytes);
        } catch (e) {
          release();
          controller.error(e);
        }
      },
      cancel: release
    });
  }
  reservation(key, scope, size, etag, mime, generation = this.generation(scope)) {
    if (
      !scope || generation !== this.generation(scope) ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > 16 * MiB ||
      this.reserved + size > 32 * MiB ||
      this.pending.has(key) ||
      !/^"[^"]+"$/.test(etag || '')
    )
      return null;
    let bytes = Buffer.allocUnsafe(size);
    this.reserved += size;
    let offset = 0,
      done = false;
    const close = () => {
      if (done) return;
      done = true;
      bytes = null;
      this.pending.delete(key);
      this.reserved -= size;
    };
    this.pending.set(key, { scope, close });
    return {
      append(chunk) {
        if (!done && offset + chunk.length <= size) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        } else close();
      },
      commit: () => {
        try {
          if (
            !done &&
            offset === size &&
            !this.pins.has(key) &&
            this.trim(scope, this.limits()[scope] - size)
          )
            this.db
              .prepare('INSERT OR REPLACE INTO objects VALUES(?,?,?,?,?,?,?)')
              .run(key, scope, etag, mime, size, Date.now(), bytes);
        } finally {
          close();
        }
      },
      close
    };
  }
}
