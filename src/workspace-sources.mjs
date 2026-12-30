import {useEffect, useMemo, useState} from 'react';
import {TOTAL} from '../shared/work-filter.mjs';

// Selection belongs to the workspace. A directory refresh may finish while
// the picker is covered by the progress dialog or has already closed.
export function useWorkspaceSources(api, {
  collections, authors, mode, collection, authorSourceId, setAuthorSourceId, setModal, setData
}) {
  const [addIds, setAddIds] = useState(new Set());
  const [archiveVersion, setArchiveVersion] = useState(null);
  const authorSource = (authors || []).find(author => author.id === authorSourceId);
  const current = mode === 'author' ? authorSource || {name:'作者作品'} :
    collections.find(item => item.id === collection) || collections[0];
  const available = useMemo(() => collections.filter(c => c.id !== TOTAL && !c.remoteMissing), [collections]);
  useEffect(() => {
    const eligible = new Set(available.filter(c => !c.added).map(c => c.id));
    setAddIds(old => {
      const next = new Set([...old].filter(id => eligible.has(id)));
      return next.size === old.size ? old : next;
    });
  }, [available]);

  function toggle(id) {
    setAddIds(old => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function addCollections() {
    await api.addCollections([...addIds]);
    setAddIds(new Set());
    setModal(null);
  }

  async function confirmRead(run) {
    await api.confirmCollectionRead({collectionId:collection, mode:run.mode, token:run.token});
    setData(await api.state());
    setModal(null);
  }

  function openArchive() {
    setArchiveVersion(authorSource.entityVersion);
    setModal('archiveAuthor');
  }

  async function archiveAuthor() {
    await api.archiveAuthor(authorSourceId, archiveVersion);
    setData(await api.state());
    setAuthorSourceId('');
    setModal(null);
  }

  return {
    authorSource, current, collection, collections, available, addIds, toggle,
    addCollections, confirmRead, openArchive, archiveAuthor
  };
}
