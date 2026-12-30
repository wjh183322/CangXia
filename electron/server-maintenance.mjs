import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DirectorySize } from './directory-size.mjs';

export function registerMaintenanceHandlers({
  ipc,
  client,
  chooseDiagnostic,
  openDirectory,
  diagnostics,
  cache
}) {
  const handle = (name, fn) => ipc(name, 'workspace', fn);
  const command = (kind, payload) =>
    client.command({ kind, payload, operationId: randomUUID(), entityVersion: 0 });
  const control = (id, action) => command('control-check', { id, action });
  let cacheResult;
  const usage = new DirectorySize({
    getRoot: () => cache.directory,
    getSaved: () => cacheResult,
    save: (r) => {
      cacheResult = r;
    }
  });
  async function selection(ids) {
    const view = await client.query('list-works', { source: 'maintenance' });
    return {
      source: 'maintenance',
      scope: view.scope,
      revision: view.revision,
      all: !ids,
      ids: ids ?? [],
      confirmedCount: ids ? ids.length : view.total
    };
  }
  async function start(kind, input) {
    return command('start-check', {
      kind,
      selection: Array.isArray(input) || !input ? await selection(input) : input
    });
  }
  for (const name of ['refreshFiles', 'checkRepairs', 'inspectDefects'])
    handle(name, (input) => start('files', input));
  for (const name of ['cancelFileCheck', 'cancelRepairs', 'stopDefectRepair'])
    handle(name, (id) => control(id, 'stop'));
  handle('repairPage', q=>client.query('check-page',q));
  async function liveIssues(query){
    const epoch=client.epoch;
    const started=performance.now();
    for(let attempt=1;;attempt++){
      try{return await client.query('check-current',query);}
      catch(error){
        // Opening a live page may race a download or renewal. Never retry a
        // selection, pinned snapshot, command or read under another grant.
        if(attempt>=3 || performance.now()-started>2000 || query.version!==undefined ||
          query.revision!==undefined || client.epoch!==epoch || error.status!==409 ||
          !['CHECK_CHANGED','CHECK_BUSY'].includes(error.code))throw error;
        await delay(100*attempt);
        if(client.epoch!==epoch)throw error;
      }
    }
  }
  handle('defectPage', ({view,...query})=>{
    if(view===undefined)return client.query('check-page',query);
    if(view==='current' && !('id' in query))return liveIssues(query);
    if(view==='history' && query.id)return client.query('check-history-page',query);
    throw Error('检查视图或范围无效，请重新打开。');
  });
  for (const name of ['startRepairs', 'startDefectRepair'])
    handle(name, (selection) => command('retry-repair', { selection }));
  handle('validateDefectSelection', (selection) => client.query('validate-check-selection', selection));
  handle('resumeDefectRepair', (id) => control(id, 'resume'));
  handle('resumeReconcile', (revision) => command('start-check', { kind: 'reconcile', revision }));
  handle('defectOverview', (query) => client.query('check-history', query ?? {}));
  handle('verifySources', (s) => start('source', s));
  handle('checkSource', async (id) => {
    const { id: run } = await start('source', [id]);
    for (;;) {
      const page = await client.query('check-page', { id: run });
      if (page.state !== 'running') {
        const item = page.items[0];
        // A rejected observation can carry the previously saved verdict.
        const confirmed = page.state === 'complete' && item?.workId === id && item?.fileStatus === 'complete' &&
          !item.issues?.some(issue => issue.code === 'SOURCE_CHANGED');
        return {
          state: confirmed ? item.sourceStatus ?? 'unknown' : 'unknown',
          reason: page.reason ?? item?.issues?.[0]?.reason,
          id: run
        };
      }
      await delay(120, undefined, { signal: client.signal() });
    }
  });
  handle('markSourceUnavailable', (workId, revision) =>
    command('mark-source-unavailable', { workId, revision })
  );
  handle('reportCoverStatus', (workId, failed, identity) =>
    command('cover-display', { workId, failed, identity })
  );
  handle('openDiagnostics', () => openDirectory(diagnostics.dir));
  handle('exportWorkDiagnostic', async (workId) => {
    const epoch = client.epoch,
      record = await client.query('work-diagnostic', { workId });
    const { canceled, filePath } = await chooseDiagnostic({
      title: '导出作品诊断',
      defaultPath: path.join(diagnostics.dir, '作品诊断-' + record.workId + '.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    client.assert(epoch);
    if (canceled || !filePath) return { saved: false };
    const temporary = path.join(path.dirname(filePath), '.cangxia-diagnostic-' + randomUUID() + '.tmp');
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(record, null, 2) + '\n', 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      client.assert(epoch);
      await fs.rename(temporary, filePath);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
    return { saved: true };
  });
  handle('refreshStorageSize', async () => {
    const receipt = await command('start-check', { kind: 'storage' });
    const signal = client.signal(),
      stop = () => usage.cancel();
    signal.addEventListener('abort', stop, { once: true });
    void usage.start().finally(() => signal.removeEventListener('abort', stop));
    return receipt;
  });
  handle('cancelStorageSize', async (id) => {
    const receipt = await control(id, 'stop');
    usage.cancel();
    return receipt;
  });
  handle('storageUsage', async () => {
    const latest = await client.query('check-history', { kind: 'storage' });
    const local = usage.state();
    return {
      run: latest.items[0],
      cache: {
        phase: local.phase,
        bytes: local.bytes ?? local.result?.bytes,
        files: local.files,
        message: local.message
      }
    };
  });
}
