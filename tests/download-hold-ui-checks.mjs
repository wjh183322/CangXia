import assert from 'node:assert/strict';

export async function checkDownloadHoldUI({notify,data,act,settle,click,aria,check}) {
  const api=window.cangxia, original={...api}, base=data(), calls=[];
  const jobs=Array.from({length:51},(_,i)=>({
    id:String(840000+i),title:'暂停测试作品 '+i,state:'waiting',downloadState:'paused'
  }));
  let paused=true, revision=1, supportsJobHold=false;
  const snapshot=()=>({...base,queue:{summary:true,paused,revision,supportsJobHold,jobs:[],counts:{waiting:jobs.length}}});
  api.state=async()=>snapshot();
  api.downloadPage=async({page})=>({jobs:jobs.slice((page-1)*50,page*50).map(job=>({...job,message:job.manualHold?'已单独暂停 · 0/1 项已校验':'0/1 项已校验'}))});
  api.setDownloadHold=async(ids,held)=>{
    calls.push({ids,held});
    ids.forEach(id=>{jobs.find(job=>job.id===id).manualHold=held;});
    revision++;
    return {changed:ids.length};
  };
  const refresh=()=>act(async()=>{notify(snapshot());await settle();});
  try {
    await refresh();
    await act(async()=>{document.querySelector('.downloads-nav').click();await settle();});
    await click('普通下载');
    check('a NAS without individual hold support only shows its existing controls',
      !!document.querySelector('[aria-label="取消下载 暂停测试作品 0"]') &&
      !document.querySelector('[aria-label="保持暂停下载任务 暂停测试作品 0"]') &&
      !document.querySelector('.modal').textContent.includes('暂停所选任务'));
    supportsJobHold=true;revision++;await refresh();
    await aria('保持暂停下载任务 暂停测试作品 1');
    assert.deepEqual(calls.at(-1),{ids:[jobs[1].id],held:true});
    check('single hold is visible while the whole queue is paused',document.querySelector('.job-list').textContent.includes('已单独暂停'));
    await aria('选择下载任务 暂停测试作品 0');
    await click('下一页');
    await aria('选择下载任务 暂停测试作品 50');
    await click('暂停所选任务');
    assert.deepEqual(calls.at(-1),{ids:[jobs[0].id,jobs[50].id],held:true});
    await click('所选随队列继续');
    assert.deepEqual(calls.at(-1),{ids:[jobs[0].id,jobs[50].id],held:false});
    check('releasing checked rows across pages retains the queue pause and other individual holds',
      document.querySelector('.toast').textContent.includes('随队列继续') && jobs[1].manualHold);
    paused=false;revision++;await refresh();await click('上一页');
    await aria('继续下载任务 暂停测试作品 1');
    assert.deepEqual(calls.at(-1),{ids:[jobs[1].id],held:false});
    await aria('关闭弹窗');
  } finally {
    for(const key of Object.keys(api))if(!(key in original))delete api[key];
    Object.assign(api,original);await act(async()=>{notify(data());await settle();});
  }
}
