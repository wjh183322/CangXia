import { useEffect, useState } from 'react';
import { sourceState } from '../shared/source-state.mjs';

// An active read owns its progress and catalogue updates. Polling the queue
// during that time could replace the read dialog with a partial snapshot.
export function useWorkspacePolling(api, { enabled, modal, detailId, viewerId, queue }, setData) {
  const waiting = !!queue.counts?.waiting;
  const running = queue.running;
  useEffect(() => {
    if (!enabled || !(modal === 'downloads' || detailId || viewerId || running || waiting)) return;
    let closed = false;
    async function poll() {
      try {
        const next = await api.state();
        if (!closed) setData(next);
      } catch {
        // Connection state is reported separately by the desktop session.
      } finally {
        if (!closed) timer = setTimeout(poll, 1000);
      }
    }
    let timer = setTimeout(poll, 250);
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [api, enabled, modal, detailId, viewerId, running, waiting, setData]);
}

export function useFailedDownloadCheck(api, { enabled, detailId, panelReturn, work, cacheDetail }) {
  const [probe, setProbe] = useState(null);
  useEffect(() => {
    setProbe(null);
    if (!enabled || !detailId || panelReturn?.panel !== 'downloads' || panelReturn.tab !== 'failed' ||
        sourceState(work) === 'unavailable') return;

    let live = true;
    const id = detailId;
    setProbe({ id, checking: true });
    async function check() {
      try {
        const result = await api.checkSource(id);
        if (!live) return;
        const current = await api.workDetail(id);
        if (!live || current?.id !== id) return;
        cacheDetail(id, current);
        const message = result.state === 'unknown' ? '暂无法确认原作品状态。' + (result.reason || '') : '';
        setProbe({ id, message });
      } catch (error) {
        if (live) setProbe({ id, message: error.message || '暂无法核验，请稍后重试。' });
      } finally {
        if (live) setProbe(value => value?.checking ? null : value);
      }
    }
    void check();
    return () => { live = false; };
    // One check per opened detail. Updating the work cache must not start another check.
  }, [api, enabled, detailId, panelReturn]);
  return [probe, setProbe];
}
