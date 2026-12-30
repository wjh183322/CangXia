// Compare plain IPC data only. Large or unfamiliar branches keep the new
// value. A library revision alone cannot describe playback or queue progress.
const record=value=>value!==null && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype;
const fieldLimit=16384;
function sameSection(before,after,budget,depth=0) {
  if(Object.is(before,after))return true;
  if(depth>=32 || budget.left<=0)return false;
  if(Array.isArray(before)){
    if(!Array.isArray(after) || before.length!==after.length || after.length>budget.left)return false;
  }else if(!record(before)||!record(after))return false;
  const keys=Object.keys(after);
  budget.left-=keys.length;
  if(budget.left<0)return false;
  const prior=Object.keys(before);
  if(prior.length!==keys.length)return false;
  for(let i=0;i<keys.length;i++){
    const key=keys[i];
    if(prior[i]!==key || !sameSection(before[key],after[key],budget,depth+1))return false;
  }
  return true;
}

export function shareWorkspaceState(before,after) {
  if(Object.is(before,after)||!record(before)||!record(after))return after;
  const keys=Object.keys(after),prior=Object.keys(before);
  if(keys.length>fieldLimit)return after;
  const budget={left:fieldLimit-keys.length};
  let unchanged=keys.length===prior.length;
  const result={...after};
  for(let i=0;i<keys.length;i++){
    const key=keys[i];
    if(prior[i]!==key)unchanged=false;
    if(Object.hasOwn(before,key) && sameSection(before[key],after[key],budget))result[key]=before[key];
    else unchanged=false;
  }
  return unchanged?before:result;
}

// Limit reuse to the same rendered page and account. Keep the new report,
// order, revision and scope even if every visible item's fields match.
export function sharePageCards(before,after) {
  if(!after.selectionOwner || before?.selectionOwner!==after.selectionOwner ||
     before.page!==after.page || !Array.isArray(before.items) || !Array.isArray(after.items))return after;
  const previous=new Map(before.items.map(item=>[item.id,item]));
  const budget={left:fieldLimit};
  const items=after.items.map(item=>{
    const prior=previous.get(item.id);
    return prior && sameSection(prior,item,budget) ? prior : item;
  });
  return {...after,items};
}
