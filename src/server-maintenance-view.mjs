// A live issue list, a running operation and its historical evidence have
// independent versions. Never turn an unsupported selection into an all scan.
export const liveFileStates={partial:'有文件缺失',checking:'需要核对',unrecorded:'无文件异常登记'};
export const actionLabels={
  files:'复查并处理所选文件',download:'重试所选失败任务',registration:'整理所选归档',
  cleanup:'复查所选暂存',cover:'复查所选封面'
};

export function maintenanceQuery(view,id,filters){
  if(view==='current')return {...filters,view};
  if(!id)return null;
  return {...filters,id,...(view==='history' && {view})};
}

export function maintenanceSelection(report,filters,marked){
  if(!report || report.view==='history')return null;
  const {ids,all}=marked;
  const confirmedCount=all?report.count-ids.length:ids.length;
  const base={version:report.version,revision:report.revision,...filters,ids,all};
  return report.view==='current'?{...base,view:'current',confirmedCount}:{...base,id:report.id};
}

export function scopedRepair(report,selection){
  if(!selection || report?.view || report?.kind!=='files' || report.state!=='complete')return null;
  const {ids,all}=selection;
  const confirmedCount=all?report.count-ids.length:ids.length;
  if(confirmedCount<1)return null;
  let stage=selection.stage;
  if(stage==='all'){
    // Without a specific filter, the selected rows must all be visible
    // and share an action. Never infer an action for unseen pages.
    const selected=new Set(ids);
    const items=report.items.filter(item=>all!==selected.has(item.workId));
    if(items.length!==confirmedCount)return null;
    stage=Object.keys(actionLabels).find(name=>items.every(item=>item.issues.some(i=>i.stage===name)));
  }
  if(!Object.hasOwn(actionLabels,stage))return null;
  if(stage==='download'){
    const marked=new Set(ids);
    const visible=report.items.filter(item=>all!==marked.has(item.workId));
    if(visible.length===confirmedCount && visible.every(item=>
      item.issues.some(i=>i.stage==='download' && i.jobState==='unavailable') &&
      !item.issues.some(i=>i.stage==='download' && i.jobState==='failed')))return null;
  }
  return {view:'current',report:{...selection,stage,confirmedCount}};
}
