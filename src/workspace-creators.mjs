import {useLayoutEffect, useRef, useState} from 'react';

export function useCreatorRefresh(api, {detailId, accountId, cacheDetail, setData}) {
  const [creatorMessage, setCreatorMessage] = useState('');
  const [creatorRefreshing, setCreatorRefreshing] = useState(false);
  const active = useRef(null);

  useLayoutEffect(() => {
    setCreatorMessage('');
    setCreatorRefreshing(false);
    return () => {
      const request = active.current;
      active.current = null;
      if (request && !request.stopping) void api.stopWorkCreators?.(request.id).catch(() => {});
    };
  }, [api, detailId, accountId]);

  async function refreshCreators(id) {
    if (!id || id !== detailId) return;
    const request = {id, stopping:false};
    active.current = request;
    setCreatorRefreshing(true);
    setCreatorMessage('');
    try {
      const result = await api.refreshWorkCreators(id, {force:true});
      if (active.current !== request) return;
      const next = await api.state();
      if (active.current !== request) return;
      if (api.windowRole === 'library') {
        const work = await api.workDetail(id);
        if (active.current !== request) return;
        if (work && String(work.id) !== id) {
          setCreatorMessage('作品详情与所选 ID 不一致，未跳转到其他作品');
          return;
        }
        cacheDetail(id, work);
        // A workspace notification may have arrived during the detail read.
        setData(current => current.libraryRevision > next.libraryRevision ? current : next);
      } else setData(next);
      setCreatorMessage(result?.message || '作者信息已更新');
    } catch (error) {
      if (active.current === request) setCreatorMessage(error.message);
    } finally {
      if (active.current === request) {
        active.current = null;
        setCreatorRefreshing(false);
      }
    }
  }

  async function stopCreators() {
    const request = active.current;
    if (!request || request.stopping) return;
    request.stopping = true;
    try {
      await api.stopWorkCreators(request.id);
    } catch (error) {
      request.stopping = false;
      if (active.current === request) setCreatorMessage(error.message);
    }
  }

  return {creatorMessage, creatorRefreshing, refreshCreators, stopCreators};
}
