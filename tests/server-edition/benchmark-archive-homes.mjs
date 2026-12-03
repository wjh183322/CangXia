import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openLibrary } from '../../server/library.mjs';
import { openDownloadStore } from '../../server/download-store.mjs';
import { ensureHome } from '../../server/files.mjs';

// Run with node tests/server-edition/benchmark-archive-homes.mjs.
const samples = 25;
const idOf = (i) => String(7000000000000000000n + BigInt(i));

for (const existingHomes of [14000, 30000]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-archive-bench-'));
  const library = openLibrary({ root, mode: 'init' });
  const store = openDownloadStore({ root, library });
  try {
    store.withWrite((db) => {
      const work = db.prepare('INSERT INTO works VALUES(?,?,?)');
      const home = db.prepare('INSERT INTO archive_homes VALUES(?,?)');
      for (let i = 1; i <= existingHomes + samples; i++) {
        const id = idOf(i);
        const name = '山野散步的第' + i + '天｜城市风景摄影作品记录';
        const nickname = '作者' + (i % 160);
        work.run(id, name, JSON.stringify({ id, name, author: { nickname } }));
        if (i <= existingHomes) {
          home.run(id, JSON.stringify({
            home: { kind: 'collection', id: '556677', folder: '城市风景与音乐', workFolder: name + '-' + nickname },
            identity: { dev: '118273', ino: String(i + 1000000) },
            collectionName: '城市风景与音乐'
          }));
        }
      }
    });
    const times = [];
    for (let i = 1; i <= samples; i++) {
      const start = performance.now();
      await ensureHome({ store, layout: store.layout, workId: idOf(existingHomes + i) });
      times.push(performance.now() - start);
    }
    const firstMs = times.shift();
    times.sort((a, b) => a - b);
    const middle = times.length / 2;
    const medianMs = (times[Math.ceil(middle) - 1] + times[Math.floor(middle)]) / 2;
    const p95Ms = times[Math.ceil(times.length * 0.95) - 1];
    console.log(JSON.stringify({ existingHomes, samples, firstMs, medianMs, p95Ms }));
  } finally {
    store.close();
    library.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
