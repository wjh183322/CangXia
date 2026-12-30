import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {TOTAL} from '../shared/work-filter.mjs';
import {capturePanelReturn} from './stored-detail-navigation.mjs';

// An empty server list is authoritative. Only the backup edition consults
// its local membership maps. Never substitute a different explicit source.
export function recordSourceFor(id, preferred, snapshot, sources) {
  if (sources !== undefined) {
    if (preferred === undefined) return sources[0] ?? null;
    return sources.includes(preferred) ? preferred : null;
  }
  const account = Object.values(snapshot.members || {}).some(ids => ids.includes(id));
  if (preferred !== undefined) {
    const present = preferred?.startsWith('author:')
      ? snapshot.authorMembers?.[preferred.slice(7)]?.includes(id)
      : preferred === TOTAL ? account : snapshot.members?.[preferred]?.includes(id);
    return present ? preferred : null;
  }
  if (account) return TOTAL;
  const author = Object.entries(snapshot.authorMembers || {}).find(([,ids]) => ids.includes(id));
  return author ? 'author:' + author[0] : null;
}

async function validateReturn(api, target) {
  const {selection, filters, tab} = target;
  try {
    const result = target.panel === 'downloads'
      ? await api.validateDownloadSelection({tab, ids:selection.ids})
      : await api.validateDefectSelection({
          view:tab, ids:selection.ids, fileStatus:filters.status, sourceStatus:filters.sourceFilter,
          kind:filters.kind, jobId:filters.jobId
        });
    const allowed = new Set(result.ids);
    const repairable = new Set(result.repairableIds);
    // Returning to a list may remove an obsolete selection, never add one.
    selection.ids = selection.ids.filter(id => allowed.has(id));
    selection.repairIds = selection.repairIds.filter(id => allowed.has(id) && repairable.has(id));
    if (result.invalid) return '有 ' + result.invalid + ' 个作品已不符合原列表条件，已清除相应选择';
  } catch {
    selection.ids = [];
    selection.repairIds = [];
    return '未能确认原选择，已清除选择；列表位置保留';
  }
}

export function useStoredDetails(api, {
  mode, collection, authorSourceId, memberSource, modal, downloadTab, detailId, data,
  detailCache, byId, cacheDetail, setData, setToast, setModal, setDetailId, onClose, onReturn
}) {
  const server = api.windowRole === 'library';
  const [panelReturn, setPanelReturn] = useState(null);
  const [record, setRecord] = useState(null);
  const sequence = useRef(0);
  const invalidateDetail = useCallback(() => { sequence.current++; }, []);
  useLayoutEffect(() => invalidateDetail, [
    api, modal, downloadTab, detailId, mode, collection, authorSourceId, memberSource, data.account?.uid, invalidateDetail
  ]);
  useEffect(() => {
    if (!detailId && panelReturn) setPanelReturn(null);
  }, [detailId, panelReturn]);

  function showDetail(id) {
    invalidateDetail();
    const preferred = mode === 'author' ? 'author:' + authorSourceId : mode === 'account' ? collection : memberSource;
    const sources = server ? (detailCache[id] || byId.get(id))?.recordSources || [] : undefined;
    const source = mode === 'backup' ? null : recordSourceFor(id,preferred,data,sources);
    setPanelReturn(null);
    setRecord({id,source});
    setDetailId(id);
  }

  async function openStoredDetail(id, {returnTo, source} = {}) {
    const ticket = ++sequence.current;
    try {
      const work = await api.workDetail(id);
      if (ticket !== sequence.current) return;
      if (!work) {
        setToast('当前资料库已没有此作品记录，可以打开抖音原作品');
        return;
      }
      if (String(work.id) !== id) {
        setToast('作品详情与所选 ID 不一致，未跳转到其他作品');
        return;
      }
      const preferred = server ? memberSource || source || undefined : source;
      let origin = recordSourceFor(id,preferred,data,server ? work.recordSources || [] : undefined);
      if (!server && !origin) {
        const snapshot = await api.state();
        if (ticket !== sequence.current) return;
        setData(snapshot);
        origin = recordSourceFor(id,preferred,snapshot);
      }
      setPanelReturn(returnTo?.panel === 'serverChecks' ? returnTo : returnTo ? capturePanelReturn(returnTo) : null);
      setRecord({id,source:origin});
      cacheDetail(id,work);
      setModal(null);
      setDetailId(id);
    } catch (error) {
      if (ticket === sequence.current) throw error;
    }
  }

  async function openLink(text) {
    const ticket = ++sequence.current;
    const id = await api.importLink(text);
    if (!id || ticket !== sequence.current) return;
    if (server) return openStoredDetail(id);
    const snapshot = await api.state();
    if (ticket !== sequence.current) return;
    setData(snapshot);
    setRecord({id,source:recordSourceFor(id,undefined,snapshot)});
    setDetailId(id);
    setModal(null);
  }

  async function closeStoredDetail() {
    const ticket = ++sequence.current;
    let target = panelReturn;
    if (target && target.panel !== 'serverChecks') {
      target = capturePanelReturn(target);
      if (!target.selection.all && target.selection.ids.length) {
        const message = await validateReturn(api,target);
        if (ticket !== sequence.current) return;
        if (message) setToast(message);
      }
    }
    setDetailId(null);
    onClose();
    setPanelReturn(null);
    if (target) onReturn(target);
  }

  return {
    panelReturn, detailDeletionSource:record?.id === detailId ? record?.source : null,
    showDetail, openStoredDetail, closeStoredDetail, openLink, invalidateDetail
  };
}
