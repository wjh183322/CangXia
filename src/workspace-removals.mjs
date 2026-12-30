import {useLayoutEffect,useRef,useState} from 'react';
import {TOTAL} from '../shared/work-filter.mjs';

const invalid=()=>Error('预览范围已变化，请重新选择并核对。');

export async function removalPage(api,original,offset){
  const next=await api.removalStatus({token:original.token,offset});
  if(next.token!==original.token || next.scope!==original.scope || next.offset!==offset ||
    next.source!==original.source || next.parent!==original.parent ||
    (next.state==='preview')!==(original.state==='preview') ||
    (original.state==='preview' && ['revision','count','total','files','relations'].some(key=>next[key]!==original[key])))
    throw invalid();
  return next;
}

// Never use a catalogue bulk-action object as a removal or restoration receipt.
// Only the server preview supplies a token. This hook never confirms a plan.
export function useServerRemovals(api,{
  modal,detailId,mode,account,recordScope,catalogueSource,catalogueOptions,report,
  setModal,setDetailId,clearSelection,refreshCatalogue,setToast
}){
  const [plan,setPlan]=useState(null);
  const pending=useRef(null);
  useLayoutEffect(()=>()=>{pending.current=null;},[api,modal,mode,detailId,account,catalogueSource]);

  async function load(expect,read){
    const ticket=Symbol();
    pending.current=ticket;
    const current=()=>pending.current===ticket;
    try{
      const result=await read(current);
      if(!result && !current())return;
      if(!result?.token || result.scope!==expect.scope ||
        (expect.token && (result.token!==expect.token || result.state==='preview')) ||
        (!expect.token && result.state!=='preview') ||
        (expect.parent && result.parent!==expect.parent) ||
        (expect.source && result.source!==expect.source))throw invalid();
      if(!current()){
        // The user left the source while the preview was being prepared.
        // Discard only the unconfirmed preview, never a history receipt.
        if(!expect.token)await api.controlRemoval({token:result.token,action:'discard'});
        return;
      }
      setPlan(result);
      setDetailId(null);
      setModal('serverRemoval');
    }catch(error){
      if(current())throw error;
    }finally{
      if(current())pending.current=null;
    }
  }

  function preview(scope,selection){
    const input=structuredClone(selection);
    return load({scope,source:input.source},()=>api.previewRemoval({scope,selection:input}));
  }

  function fromSource(scope,source,ids,asset){
    const chosen=[...ids];
    return load({scope,source},async current=>{
      const view=await api.listWorks({source});
      if(!current())return;
      return api.previewRemoval({scope,...(asset && {asset}),
        selection:{source,scope:view.scope,revision:view.revision,all:false,ids:chosen}});
    });
  }

  function detail(ids,kind,source){
    const scope=kind==='local'?'files':recordScope;
    if(scope==='membership' && (typeof source!=='string'||!source))throw invalid();
    const sourceKey=scope==='files'?'media':scope==='records'?'all':
      source===TOTAL?'total':source.startsWith('author:')?source:'folder:'+source;
    if(report && ids.every(id=>report.ids.includes(id)) && (scope!=='membership'||catalogueSource===sourceKey)){
      return preview(scope,{...catalogueOptions,scope:report.scope,revision:report.revision,ids,all:false});
    }
    return fromSource(scope,sourceKey,ids);
  }

  function restore({token,scope}){
    if(!['records','files'].includes(scope) || !token)throw invalid();
    return load({scope:'restore-'+scope,parent:token},()=>api.previewRestore({token}));
  }

  function showReceipt({token,scope}){
    if(!token)throw invalid();
    return load({scope,token},()=>api.removalStatus({token}));
  }

  function leave(next){
    setPlan(null);
    setModal(next);
  }

  async function confirmed(){
    // A failed read after acceptance must not offer the same confirm button again.
    clearSelection();
    leave('serverRemovalHistory');
    try{await refreshCatalogue();}
    catch{setToast('操作已提交，资料库刷新失败，请在删除与恢复记录中核对进度。');}
  }

  return {
    plan,preview,detail,restore,showReceipt,confirmed,
    audio:id=>fromSource('files','media',[id],'audio'),
    dismiss:()=>leave(plan?.state==='preview'?null:'serverRemovalHistory'),
    verify:()=>leave('trashVerification')
  };
}
