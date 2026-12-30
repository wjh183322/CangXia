import {shareWorkspaceState} from './server-snapshot.mjs';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {mergeState} from '../electron/state-patch.mjs';
import { sourceState } from '../shared/source-state.mjs';

// Only the library window starts the normal initial request before paint.
// Keep the request and its subscription scoped to this mount. No prefetch.
export function useWorkspaceStartup(api,setData,setLoading,setToast,load){
  const server=api.windowRole==='library';
  function start(){
    let live=true;
    const stop=api.onChange?.(update=>{
      if(!live)return;
      setData(previous=>{
        const next=mergeState(previous,update);
        return server?shareWorkspaceState(previous,next):next;
      });
    });
    async function read(){
      try{
        const value=await (load?load():api.state());
        if(live)setData(value);
      }catch(error){
        if(live)setToast(error.message);
      }finally{
        if(live)setLoading(false);
      }
    }
    void read();
    return ()=>{live=false;stop?.();};
  }
  useLayoutEffect(()=>{if(server)return start();},[api]);
  useEffect(()=>{if(!server)return start();},[api]);
}

let nextPollId=0;

// An active read owns its progress and catalogue updates. Polling the queue
// during that time could replace the read dialog with a partial snapshot.
export function useWorkspacePolling(api, { enabled, modal, detailId, viewerId, queue }, setData) {
  // Panels consume the same workspace snapshot. Switching between them
  // must not cancel a live wait or postpone its next poll indefinitely.
  const active = enabled && !!(modal === 'downloads' || detailId || viewerId || queue.running || queue.counts?.waiting);
  useEffect(() => {
    if (!active) return;
    let closed = false, polling, first=true;
    async function poll() {
      let wait=1000;
      try {
        if (api.pollState) polling=++nextPollId;
        let next = polling ? await api.pollState(polling,first,true) : await api.state();
        if(polling && next && Object.hasOwn(next,'pollAdvanced')){
          const {pollAdvanced,pollBaseline,...state}=next;
          if(pollAdvanced===true)wait=450;
          else if(first&&pollBaseline===true)wait=500;
          next=state;
        }
        first=false;
        if (!closed && next) setData(current=>
          current?.libraryRevision>next.libraryRevision ? current : shareWorkspaceState(current,next));
      } catch {
        // Connection state is reported separately by the desktop session.
      } finally {
        polling=undefined;
        if (!closed) timer = setTimeout(poll, wait);
      }
    }
    let timer = setTimeout(poll, 250);
    return () => {
      closed = true;
      clearTimeout(timer);
      if (polling) void api.cancelStatePoll(polling).catch(()=>{});
    };
  }, [api, active, setData]);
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

// A hidden window may not get an animation frame. A current catalogue
// result (including an empty page) has already committed by this effect.
// Never use a previous page or postpone the slow/error path's timeout.
export function useWorkspaceReady(api,loading,pageCommitted){
  const sent=useRef(false);
  useEffect(()=>{
    if(loading||!api.startupReady||sent.current)return;
    let active=true;
    const ready=()=>{
      if(!active||sent.current)return;
      sent.current=true;
      void api.startupReady().catch(()=>{});
    };
    if(pageCommitted){ready();return;}
    const frame=window.requestAnimationFrame(ready);
    const fallback=setTimeout(ready,500);
    return ()=>{
      active=false;
      window.cancelAnimationFrame(frame);
      clearTimeout(fallback);
    };
  },[api,loading,pageCommitted]);
}
