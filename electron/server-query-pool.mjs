// Reserve capacity before opening a TLS socket. The HTTPS agent cannot
// count a pending asynchronous dial toward maxSockets.
// At most one long text scan may run, leaving capacity for author lookups.
import {addAbortListener} from 'node:events';

const cancelled=signal=>Object.assign(new Error('catalogue request aborted',{cause:signal.reason}),
  {name:'AbortError',code:'ABORT_ERR'});

function querySlots(){
  const waiting=new Set();
  let active=0,scanning=false;
  function drain(){
    for(const item of waiting){
      if(active===2)break;
      if(scanning&&item.text)continue;
      waiting.delete(item);
      item.watch[Symbol.dispose]();
      active++;
      if(item.text)scanning=true;
      item.resolve(()=>{
        // Give a rejected request's owner time to revoke its scope before
        // admitting another request. No transaction spans this boundary.
        const release=()=>{
          active--;
          if(item.text)scanning=false;
          drain();
        };
        if(waiting.size)setImmediate(release);
        else release();
      });
    }
  }
  return (text,signal)=>new Promise((resolve,reject)=>{
    if(signal.aborted)return reject(cancelled(signal));
    const item={text,resolve};
    item.watch=addAbortListener(signal,()=>{
      waiting.delete(item);
      reject(cancelled(signal));
    });
    waiting.add(item);
    if(active<2&&(!text||!scanning))drain();
  });
}

// ClientRequest cannot destroy a socket it has not been given yet. Once
// the handshake completes the request owns cancellation, never the next user.
export function watchDial(socket,signal){
  if(!signal)return;
  const watch=addAbortListener(signal,()=>socket.destroy(cancelled(signal)));
  const clear=()=>{
    watch[Symbol.dispose]();
    socket.off('secureConnect',clear);
    socket.off('close',clear);
  };
  socket.once('secureConnect',clear);
  socket.once('close',clear);
}

const pools=new WeakMap();
const identity=['deviceId','accountId','libraryId','instanceId','bootId','generation','proof'];
export function sameGrant(a,b){
  return identity.every(k=>a?.[k]!=null&&a[k]===b?.[k]);
}

// The abort signal belongs to a single grant, independent of request
// cancellation. Renewal changes the grant object, not its identity.
export function queryPool(lifetime,config,grant,createAgent){
  lifetime.throwIfAborted();
  let pool=pools.get(lifetime);
  if(!pool){
    const agent=createAgent(config,lifetime,true,2);
    const owner={...grant};
    pool={
      agent,enter:querySlots(),
      check(current,holder){
        if(!sameGrant(owner,holder)||Object.keys(config).some(k=>config[k]!==current[k]))
          throw Object.assign(Error('NAS 连接或使用权已变化，请重新连接。'),{code:'QUERY_SCOPE_CHANGED'});
      }
    };
    pools.set(lifetime,pool);
    addAbortListener(lifetime,()=>{
      pools.delete(lifetime);
      agent.destroy();
    });
  }
  pool.check(config,grant);
  return pool;
}
