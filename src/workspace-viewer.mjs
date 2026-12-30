import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';

export function useDetailCache() {
  const [detailCache, setDetailCache] = useState({});
  const cacheDetail = useCallback((id,work) => {
    setDetailCache(old => {
      const retained = Object.entries(old).filter(([key]) => key !== id).slice(-7);
      return Object.fromEntries([...retained, [id,work]]);
    });
  }, []);
  return {detailCache,cacheDetail};
}

function matchesWork(id,work,setToast) {
  if (!work) return false;
  if (String(work.id) === id) return true;
  setToast('作品详情与所选 ID 不一致，未跳转到其他作品');
  return false;
}

function useFocusedDetail(api,id,work,revision,cacheDetail,setToast) {
  const version = work ? JSON.stringify([
    work.checkedAt, work.remoteState, work.sourceStatus, work.sourceAttempt, work.lastRead,
    work.author, work.coAuthors, work.localTags, work.localRecord?.hdCover, revision
  ]) : '';
  const light = work?.light;
  useEffect(() => {
    if (!id || !light || !api.workDetail) return;
    let active = true;
    api.workDetail(id).then(result => {
      if (active && matchesWork(id,result,setToast)) cacheDetail(id,result);
    }).catch(error => {
      if (active) setToast(error.message);
    });
    return () => { active = false; };
  }, [api,id,light,version,cacheDetail,setToast]);
}

export function useWorkspaceViewer(api,{
  report, byId, libraryRevision, catalogueOptions, detailId, modal, pageSize, cacheDetail, setPage, setToast
}) {
  const server = api.windowRole === 'library';
  const [viewerId, updateViewerId] = useState(null);
  const [order, setOrder] = useState([]);
  const request = useRef(0);
  const context = JSON.stringify([catalogueOptions, libraryRevision, detailId, modal]);
  // A page or detail response belongs to the view that requested it.
  useLayoutEffect(() => () => { request.current++; }, [context]);

  const focusedId = detailId || viewerId;
  useFocusedDetail(api,focusedId,byId.get(focusedId),server ? libraryRevision : 0,cacheDetail,setToast);
  const viewerIndex = server && report
    ? (report.page - 1) * pageSize + report.ids.indexOf(viewerId)
    : order.indexOf(viewerId);

  function setViewerId(id) {
    request.current++;
    updateViewerId(id);
  }

  function browse(id,works) {
    if (!server) setOrder(works.map(work => work.id));
    setViewerId(id);
  }

  async function navigateWork(delta) {
    const next = viewerIndex + delta;
    if (!server) {
      if (next >= 0 && next < order.length) {
        setViewerId(order[next]);
        setPage(Math.floor(next/pageSize) + 1);
      }
      return;
    }
    if (!report || next < 0 || next >= report.total) return;
    const ticket = ++request.current;
    try {
      const page = Math.floor(next/pageSize) + 1;
      const target = page === report.page ? report :
        await api.listWorks({...catalogueOptions,page,revision:report.revision});
      if (ticket !== request.current) return;
      const id = target.ids[next % pageSize];
      if (!id) return;
      const work = await api.workDetail(id);
      if (ticket !== request.current || !matchesWork(id,work,setToast)) return;
      cacheDetail(id,work);
      setPage(page);
      setViewerId(id);
    } catch (error) {
      if (ticket === request.current) setToast(error.message);
    }
  }

  return {
    viewerId, setViewerId, viewerIndex, viewerTotal: server ? report?.total ?? 0 : order.length,
    browse, navigateWork
  };
}
