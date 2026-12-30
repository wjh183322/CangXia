// The workspace action guard returns undefined for rejected or skipped
// actions. Only a completed command may clear the selection that launched it.
export function createDownloadActions(api,{act,setData,setToast}) {
  async function accepted(run,notice) {
    return (await act(async()=>{
      await run();
      return true;
    },notice)) === true;
  }
  async function refresh() {
    const next=await api.state();
    setData(next);
    return next;
  }
  return {
    onHold:api.setDownloadHold ? (ids,held)=>accepted(async()=>{
      const result=await api.setDownloadHold(ids,held);
      const next=await refresh();
      setToast(held ? `已为 ${result.changed} 个任务设置单独暂停` :
        next.queue.paused ? `${result.changed} 个任务将随队列继续` : `${result.changed} 个任务已恢复排队`);
    }) : undefined,
    onCancel:(ids,tab)=>accepted(async()=>{
      const state=['failed','unavailable'].includes(tab) ? {state:tab} : undefined;
      const result=await api.cancelDownloads(ids,state);
      await refresh();
      setToast(result.cleanupFailed ?
        `已停止下载，但有 ${result.cleanupFailed} 个任务的文件清理未完成：${result.failures?.[0]?.message||'原因未提供'}；可在失败列表再次取消重试清理` :
        `已取消 ${result.cancelled} 个下载任务`);
    }),
    onRetry:(id,options)=>accepted(()=>options?.retryVersion
      ? api.retryDownloads([id],{state:'unavailable',retryVersion:options.retryVersion})
      : api.retryDownloads([id],{state:'failed'})),
    onRetryFailed:ids=>accepted(async()=>{
      const result=await api.retryDownloads(ids,ids?{state:'failed'}:undefined);
      setToast('已加入 '+result.queued+' 个失败任务重试');
    }),
    onClear:ids=>accepted(()=>api.clearCompleted(ids),'已删除下载记录，文件与下载状态保留'),
    onConcurrency:value=>act(()=>api.setDownloadConcurrency(value)),
    authorizeBatch:id=>accepted(async()=>{
      await api.authorizeDownloadBatch(id);
      await refresh();
    }),
    cancelBatch:id=>accepted(async()=>{
      await api.cancelDownloads(['batch:'+id]);
      await refresh();
    })
  };
}
