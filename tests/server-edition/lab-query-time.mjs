// All callbacks below are synchronous on one thread. Keep only outermost
// intervals and only while a foreground query is open, never SQL or args.
import assert from 'node:assert/strict';

export function createClock(now=()=>performance.now()){
  const open=new Set();
  let nested=false;
  function time(kind,fn){
    if(nested||!open.size)return fn();
    const start=now();
    nested=true;
    try{
      const value=fn();
      assert.ok(typeof value?.then!=='function','trace synchronous work only');
      return value;
    }finally{
      nested=false;
      const end=now();
      for(const parts of open)parts.push([start,end,kind]);
    }
  }
  function begin(){
    const parts=[];
    open.add(parts);
    return (start,end)=>{
      assert.ok(open.delete(parts));
      const totals={},intervals=[];
      let previous=start;
      for(const [lo,hi,kind] of parts){
        const a=Math.max(start,lo),b=Math.min(end,hi);
        if(b<=a)continue;
        assert.ok(a>=previous);
        previous=b;
        totals[kind]=(totals[kind]??0)+b-a;
        intervals.push([a-start,b-start,kind]);
      }
      const other=end-start-Object.values(totals).reduce((sum,n)=>sum+n,0);
      assert.ok(other>=-1e-6);
      return {totals,other:Math.max(0,other),intervals};
    };
  }
  return {time,begin};
}
export const {time,begin}=createClock();

export function timedPlan(library,record=time){
  return {...library,
    read:(...args)=>record('planRead',()=>library.read(...args)),
    write:(...args)=>record('planWrite',()=>library.write(...args)),
    ...(library.writeBackupResult&&{
      writeBackupResult:(...args)=>record('planWrite',()=>library.writeBackupResult(...args))
    })};
}
