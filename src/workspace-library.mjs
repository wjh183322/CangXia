import {useEffect, useMemo, useState} from 'react';
import {TOTAL} from '../shared/work-filter.mjs';
import {nasLibrary} from './nas-library.mjs';

export function catalogueScope({
  serverCatalogue, mode, collection, authorSourceId,
  nasTab, nasCollection, nasAuthor, libraryGroup, libraryContent
}) {
  const mediaLibrary = serverCatalogue && mode === 'local';
  const libraryMembership = mediaLibrary && (nasCollection || nasAuthor);
  const libraryScope = libraryGroup || {all:'全部', collection:'所有收藏来源', author:'所有作者'}[nasTab];
  let catalogueSource;
  if (mediaLibrary) {
    if (nasTab === 'all') catalogueSource = 'library';
    else if (nasTab === 'collection') {
      catalogueSource = nasCollection === TOTAL ? 'total' : nasCollection ? 'folder:' + nasCollection : 'library-collections';
    } else catalogueSource = nasAuthor ? 'author:' + nasAuthor : 'library-authors';
  } else if (mode === 'author') {
    catalogueSource = authorSourceId ? 'author:' + authorSourceId : 'empty';
  } else catalogueSource = collection === TOTAL ? 'total' : 'folder:' + collection;

  return {
    mediaLibrary, libraryMembership, libraryScope, catalogueSource,
    fileRange: mediaLibrary && ['files','partial'].includes(libraryContent),
    recordScope: mediaLibrary && !libraryMembership ? 'records' : 'membership'
  };
}

export function useWorkspaceLibrary(api, {data, mode, collection, authorSourceId, onScopeChange}) {
  const serverCatalogue = api.windowRole === 'library';
  const independentNAS = !serverCatalogue && typeof api.nasCataloguePage === 'function';
  const [libraryContent, setLibraryContent] = useState('all');
  const [libraryGroup, setLibraryGroup] = useState('');
  const [localSort, setLocalSort] = useState('original');
  const [nasOverview, setNASOverview] = useState(null);
  const [nasTab, setNASTab] = useState('all');
  const [nasCollection, setNASCollection] = useState('');
  const [nasAuthor, setNASAuthor] = useState('');
  const [nasAuthorQuery, setNASAuthorQuery] = useState('');

  // Only the backup edition reconstructs library groups from local records.
  const local = useMemo(() => serverCatalogue ? null : nasLibrary(data), [
    serverCatalogue, data.works, data.collections, data.localMembers, data.members, data.authors,
    data.authorMembers, data.backupAuthors, data.backupAuthorMembers
  ]);
  const nas = independentNAS ? {
    ...local, ...(nasOverview || data.nasCatalogueOverview || {}),
    counts: nasOverview?.counts || data.nasCatalogueOverview?.counts || local.counts
  } : local;
  useEffect(() => {
    // A remote group may be outside the currently loaded sidebar page.
    if (serverCatalogue || independentNAS) return;
    if (nasCollection && !nas.collections.some(c => c.id === nasCollection)) setNASCollection('');
    if (nasAuthor && !nas.authors.some(a => a.id === nasAuthor)) setNASAuthor('');
  }, [serverCatalogue, independentNAS, nas, nasCollection, nasAuthor]);
  const nasScope = nasTab === 'author'
    ? nas?.authors.find(a => a.id === nasAuthor)?.name || '所有作者'
    : nas?.collections.find(c => c.id === nasCollection)?.name || (nasTab === 'collection' ? '收藏备份' : '全部 NAS 备份');

  function resetNAS() {
    if (serverCatalogue) {
      setLocalSort('original');
      setLibraryContent('all');
      setLibraryGroup('');
    }
    setNASTab('all');
    setNASCollection('');
    setNASAuthor('');
    setNASAuthorQuery('');
  }

  function changeNASScope(tab, folder = '', creator = '', name = '') {
    if (serverCatalogue) {
      setLocalSort('original');
      setLibraryGroup(name);
    }
    setNASTab(tab);
    setNASCollection(folder);
    setNASAuthor(creator);
    setLibraryContent('all');
    onScopeChange();
  }

  function changeNASTab(tab) {
    setNASAuthorQuery('');
    changeNASScope(tab);
  }

  return {
    ...catalogueScope({serverCatalogue, mode, collection, authorSourceId,
      nasTab, nasCollection, nasAuthor, libraryGroup, libraryContent}),
    independentNAS, nas, nasScope, nasTab, nasCollection, nasAuthor, nasAuthorQuery,
    libraryContent, localSort, sizeSortActive: mode === 'local' && localSort !== 'original',
    setNASOverview, setNASCollection, setNASAuthorQuery, setLibraryContent, setLocalSort,
    resetNAS, changeNASScope, changeNASTab
  };
}
