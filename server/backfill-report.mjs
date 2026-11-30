import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { validId } from '../shared/backup-protocol.mjs';
import { child } from './rehearsal-files.mjs';

// Keep every response bounded even when a single work has thousands of pictures or log items.
const sections = ['works', 'detail', 'sources', 'attempts', 'historySummaries', 'sourceOrders'];
function* leaves(value, path = []) {
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value);
    if (entries.length) {
      for (const [key, item] of entries)
        yield* leaves(item, [...path, Array.isArray(value) ? Number(key) : key]);
      return;
    }
  }
  if (typeof value === 'string' && value.length > 2048) {
    const chunks = value.match(/[\s\S]{1,2048}/gu);
    for (const [i, chunk] of chunks.entries())
      yield { path, value: chunk, part: i + 1, parts: chunks.length };
  } else yield { path, value };
}
export function saveBackfillReport(dir, result, guard) {
  const file = child(dir, 'pages.sqlite');
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec(`BEGIN;
      CREATE TABLE pages(section TEXT, work TEXT, page INTEGER, body TEXT, PRIMARY KEY(section,work,page)) WITHOUT ROWID;
      CREATE TABLE totals(section TEXT, work TEXT, pages INTEGER, total INTEGER, PRIMARY KEY(section,work)) WITHOUT ROWID;
      CREATE TABLE originals(work TEXT PRIMARY KEY, type TEXT) WITHOUT ROWID;`);
    const page = db.prepare('INSERT INTO pages VALUES(?,?,?,?)'),
      totals = db.prepare('INSERT INTO totals VALUES(?,?,?,?)'),
      original = db.prepare('INSERT INTO originals VALUES(?,?)');
    function write(section, work, items) {
      let rows = [],
        bytes = 2,
        pages = 0,
        count = 0;
      function flush() {
        guard();
        page.run(section, work, ++pages, '[' + rows.join(',') + ']');
        rows = [];
        bytes = 2;
      }
      for (const item of items) {
        const json = JSON.stringify(item),
          size = Buffer.byteLength(json) + 1;
        if (rows.length && (rows.length >= 50 || bytes + size > 64 * 1024)) flush();
        rows.push(json);
        bytes += size;
        count++;
      }
      if (rows.length) flush();
      totals.run(section, work, Math.max(1, pages), count);
    }
    const { sources = [], ...summary } = result.summary;
    const works = function* () {
      for (const row of result.rows) {
        guard();
        const { id, workId, type, title, author, category, exists } = row;
        original.run(workId, type);
        write('detail', workId, leaves(row));
        yield {
          id,
          workId,
          type,
          title,
          author,
          category,
          exists,
          reason: (row.reasons[0] ?? '').slice(0, 500),
          availableCount: row.media.availableNumbers.length,
          expectedCount: row.media.expected.length,
          missingCount: row.media.missingNumbers.length,
          missingNumbers: row.media.missingNumbers.slice(0, 25)
        };
      }
    };
    write('works', '', works());
    write(
      'sources',
      '',
      sources.map(({ coverage, ...s }) => {
        const { attempts, ...facts } = coverage;
        return { ...s, coverage: facts };
      })
    );
    const attempts = function* () {
      for (const source of sources)
        for (const attempt of source.coverage.attempts)
          yield { sourceId: source.id, sourceName: source.name, ...attempt };
    };
    write('attempts', '', attempts());
    write('sourceOrders', '', result.sourceOrders);
    write('historySummaries', '', result.historySummaries);
    guard();
    db.exec('COMMIT');
    return summary;
  } finally {
    db.close();
  }
}
export function readBackfillReport(dir, input, summary) {
  const section = input.section ?? 'works';
  const work = input.workId;
  const original = input.action === 'backfill-original';
  if (!sections.includes(section) || (section === 'detail' || original ? !validId(work) : work !== undefined))
    throw Error('报告明细范围无效。');
  const file = child(dir, 'pages.sqlite'),
    st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1) throw Error('只读报告文件无效。');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (original) {
      const row = db.prepare('SELECT work AS workId,type FROM originals WHERE work=?').get(work);
      if (!row || !['images', 'video'].includes(row.type)) throw Error('报告中没有可打开的该作品。');
      return { ...row };
    }
    const totals = db
      .prepare('SELECT pages,total FROM totals WHERE section=? AND work=?')
      .get(section, work ?? '');
    const page = input.page ?? 1;
    if (!totals || !Number.isSafeInteger(page) || page < 1 || page > totals.pages)
      throw Error('报告页码无效。');
    const data = db
      .prepare('SELECT body FROM pages WHERE section=? AND work=? AND page=?')
      .get(section, work ?? '', page);
    return { state: 'done', summary, items: data ? JSON.parse(data.body) : [], page, ...totals };
  } finally {
    db.close();
  }
}
