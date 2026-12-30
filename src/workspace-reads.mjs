import {useEffect, useState} from 'react';
import {TOTAL} from '../shared/work-filter.mjs';

export function useWorkspaceReads(api, {
  mode, collector, collectionName, authorName, setData, setAccountMenu, setModal, setToast, onAuthor
}) {
  const [readLaunch, setReadLaunch] = useState(null);
  const [stoppingRead, setStoppingRead] = useState(false);
  const [readSummary, setReadSummary] = useState(null);
  const [folderMessage, setFolderMessage] = useState('');
  const server = api.windowRole === 'library';

  // Preserve the launch view until the collector has real progress. After
  // completion, a last snapshot may still contain the previous readProgress.
  const progress = (collector.busy ? collector.readProgress : null) ?? readLaunch;
  const liveCollection = !!((readLaunch || collector.busy) && server && mode === 'account' &&
    ['quick', 'full', 'sample'].includes(progress?.mode));
  const stopDisabled = liveCollection && (!collector.jobId || progress.stage === 'organizing');
  useEffect(() => {
    if (!readLaunch && !collector.busy) setStoppingRead(false);
  }, [readLaunch, collector.busy]);

  function openCollections() {
    setFolderMessage('');
    setModal('collections');
  }

  function showSummary(summary) {
    setReadSummary(summary);
    setModal('readSummary');
  }

  function finishLaunch() {
    setReadLaunch(null);
    setStoppingRead(false);
  }

  async function beginRead(options) {
    const {syncCollections, allAdded, discoverOnly, resume} = options;
    const name = syncCollections ? '总收藏与自建收藏夹' : allAdded ? '全部自建收藏夹' :
      discoverOnly ? '收藏夹目录' : collectionName;
    setAccountMenu(false);
    setStoppingRead(false);
    setReadLaunch({
      batch: server && !!(syncCollections || allAdded),
      mode: discoverOnly ? 'folders' : options.mode || 'quick',
      name, goal: null, checked: 0, added: 0,
      stage: options.mode === 'sample' && resume ? 'organizing' : 'preparing',
      startedAt: Date.now()
    });
    if (discoverOnly) setFolderMessage('');
    else setModal(null);
    try {
      const result = await api.sync(options);
      if (!result?.collector) return;
      setData(old => ({...old, ...result}));
      if ((allAdded || syncCollections || resume) && result.collector.collectionBatch) {
        setModal('collectionBatchResults');
      } else if (result.readSummary && !discoverOnly) {
        showSummary(result.readSummary);
      } else if (discoverOnly && server) {
        const count = result.collections.filter(c => c.id !== TOTAL && !c.remoteMissing).length;
        setFolderMessage('已读取当前账号的 ' + count + ' 个自建收藏夹。');
      } else setToast(result.collector.message);
    } catch (error) {
      if (!discoverOnly) throw error;
      setFolderMessage(error.message);
    } finally {
      finishLaunch();
    }
  }

  async function stopReading() {
    setStoppingRead(true);
    try {
      // Acknowledgement alone does not settle the read or its summary.
      await api.stopSync();
    } catch (error) {
      setStoppingRead(false);
      setToast(error.message);
    }
  }

  async function authorAction(method, input) {
    const adding = method === 'addAuthor';
    setStoppingRead(false);
    setReadLaunch({
      mode: input?.readAll ? 'all' : 'partial', source: 'author',
      name: adding ? '作者信息' : authorName || '作者作品',
      goal: input?.readAll ? null : input?.limit,
      processed: 0, checked: 0, added: 0, stage: 'preparing', startedAt: Date.now()
    });
    setModal(null);
    try {
      const result = await api[method](input);
      if (result?.id) onAuthor(result.id);
      setData(await api.state());
      if (adding && result?.id) setModal('authorRead');
      if (!adding && result?.readSummary) showSummary(result.readSummary);
    } finally {
      finishLaunch();
    }
  }

  return {
    readLaunch, stoppingRead, readSummary, folderMessage, progress, liveCollection, stopDisabled,
    beginRead, stopReading, openCollections,
    addAuthor: text => authorAction('addAuthor', text),
    readAuthor: input => authorAction('readAuthor', input)
  };
}
