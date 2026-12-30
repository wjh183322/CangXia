// A daily wall-clock time in the saved IANA zone, independent of the host.
// A clock tick alone is never an authorization to start reading.
const minute=60000,day=1440*minute;
const invalid=()=>{throw new RangeError('Invalid schedule clock or cursor');};
const dateOf=ms=>new Date(ms).toISOString().slice(0,10);

export function dailyClock(timeZone,time){
  if(typeof timeZone!=='string'||!timeZone||/^[+-]/.test(timeZone)||
    typeof time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))invalid();
  const fmt=new Intl.DateTimeFormat('en-GB',{timeZone,calendar:'iso8601',numberingSystem:'latn',
    year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const [hour,min]=time.split(':').map(Number);
  const offset=(hour*60+min)*minute;
  // Represent the local calendar as a scalar only for comparison. Never
  // treat an elapsed UTC day as one recurrence across an offset change.
  function civil(ms){
    const v={};
    for(const {type,value} of fmt.formatToParts(ms))if(type!=='literal')v[type]=Number(value);
    return Date.UTC(v.year,v.month-1,v.day,v.hour,v.minute);
  }
  function today(ms){
    if(!Number.isSafeInteger(ms)||ms<=0||ms>=Date.UTC(9999,11,29))invalid();
    return Math.floor(civil(ms)/day)*day;
  }
  function resolve(midnight){
    const local=dateOf(midnight)+'T'+time;
    const target=midnight+offset;
    // Check both sides of the transition; the earliest matching instant
    // always wins when two UTC instants share the same wall time.
    const offsets=new Set([-2,0,2].map(d=>{
      const t=target+d*day;
      return civil(t)-t;
    }));
    const candidates=[...offsets].map(delta=>target-delta).sort((a,b)=>a-b);
    for(const at of candidates)if(civil(at)===target)return {local,at};
    // A skipped minute lies in a forward jump. The two offset guesses
    // bracket the gap. Locate its end without assuming a one-hour change.
    let lo=candidates[0],hi=candidates.at(-1);
    if(civil(lo)>=target||civil(hi)<target)invalid();
    while(hi-lo>minute){
      const mid=lo+Math.floor((hi-lo)/(2*minute))*minute;
      if(civil(mid)<target)lo=mid;else hi=mid;
    }
    if(civil(hi-minute)>=target||civil(hi)<target)invalid();
    return {local,at:hi};
  }
  function after(now){
    const start=today(now),slot=resolve(start);
    return slot.at>now?slot:resolve(start+day);
  }
  function due(next,now){
    const start=today(now);
    if(typeof next?.local!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(next.local))invalid();
    const first=Date.parse(next.local.slice(0,10)+'T00:00Z');
    if(!Number.isFinite(first))invalid();
    const saved=resolve(first);
    if(saved.local!==next.local||saved.at!==next.at)invalid();
    if(next.at>now)return null;
    const last=resolve(start).at<=now?start:start-day;
    const slot=resolve(last);
    if(last<first||slot.at>now)invalid();
    return {slot,next:after(now),coalesced:(last-first)/day};
  }
  return {after,due};
}
