// Only a bounded summary can cross the existing workspace channel. Never
// forward a scheduler row, error object, credential or per-work record.
const phases=new Set(['idle','waiting','verifying','reading','finalizing','admitting','tracking',
  'paused','review','complete','stopped','failed']);
const reasons=new Set(['login','account','verification','rate-limit','manual','storage',
  'authorization','recovery','source','queue','clock','conflict']);
const counts=['revision','sources','finished','observed','firstFolder','queued','linked','review','removed','skipped'];

export function publicBackupProgress(value){
  if(!value || value.version!==1 || !phases.has(value.phase))return null;
  const result={version:1,phase:value.phase};
  for(const key of counts){
    const n=value[key];
    if(!Number.isSafeInteger(n)||n<0)return null;
    result[key]=n;
  }
  if(result.finished>result.sources)return null;
  if(value.reason!=null){
    if(!reasons.has(value.reason))return null;
    result.reason=value.reason;
  }
  return result;
}
