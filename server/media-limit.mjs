import { retryAfterSeconds, SourceError } from './source-error.mjs';

const current = `SELECT a.uid,l.resume_at,l.manual FROM source_account a
  JOIN media_limits l ON l.uid=a.uid WHERE a.singleton=1 AND (l.manual=1 OR l.resume_at>?)`;

export function mediaLimit(db) {
  return db.prepare(current).get(Date.now());
}

export function mediaLimitMessage(limit) {
  const remaining=Math.max(0,Math.ceil((limit.resume_at-Date.now())/1000));
  const wait=remaining ? '来源要求至少再等 '+remaining+' 秒。' : '来源未指定恢复时间。';
  return '媒体请求受到限流。'+wait+(limit.manual?'请稍后点击“继续下载”。':'尚未开始的任务将在等待结束后继续。')+
    '已受限的任务需手动重试。';
}

const limited=()=>new SourceError('SOURCE_RATE_LIMITED','媒体请求受到限流，请等待限制解除后手动重试。');

// A response must never shorten a concurrent wait or undo a manual hold.
export function recordMediaLimit(db,uid,header) {
  const now=Date.now(), seconds=retryAfterSeconds(header,now);
  db.prepare(`INSERT INTO media_limits(uid,resume_at,manual) VALUES (?,?,?)
    ON CONFLICT(uid) DO UPDATE SET resume_at=max(resume_at,excluded.resume_at),
      manual=max(manual,excluded.manual)`).run(uid,seconds ? now+seconds*1000 : 0,seconds ? 0 : 1);
  db.exec('UPDATE download_options SET revision=revision+1');
}

export function releaseManualLimit(db,uid) {
  if (db.prepare('UPDATE media_limits SET manual=0 WHERE uid=? AND manual=1').run(uid).changes)
    db.exec('UPDATE download_options SET revision=revision+1');
}

export function createMediaGate(store,wake) {
  const gate=store.db.prepare(current);
  let timer, scheduled, probe, closed=false, epoch=0;
  function schedule(limit) {
    if (limit && probe?.uid!==limit.uid) probe={uid:limit.uid};
    const deadline=limit && !limit.manual ? limit.resume_at : 0;
    if (closed || deadline===scheduled) return;
    clearTimeout(timer);
    scheduled=deadline;
    if (!deadline) return;
    timer=setTimeout(()=>{
      scheduled=0;
      if (closed) return;
      // Re-enter through the scheduler so pause, account and the current
      // deadline are all checked again before any work is dispatched.
      wake();
    },Math.max(1,Math.min(2147483647,deadline-Date.now())));
    timer.unref();
  }
  return {
    held() {
      const limit=gate.get(Date.now());
      schedule(limit);
      return !!limit;
    },
    epoch:()=>epoch,
    concurrency(max) {
      if (!probe) return max;
      const uid=store.db.prepare('SELECT uid FROM source_account WHERE singleton=1').get()?.uid;
      return uid===probe.uid ? 1 : max;
    },
    check() {
      if (gate.get(Date.now())) throw limited();
      return probe;
    },
    accepted(ticket,uid) {
      if (!ticket || ticket!==probe || ticket.uid!==uid || closed) return false;
      probe=null;
      return true;
    },
    refused(uid,header) {
      if (uid && !closed) {
        const currentAccount=store.withWrite(db=>{
          recordMediaLimit(db,uid,header);
          return db.prepare('SELECT uid FROM source_account WHERE singleton=1').get()?.uid;
        });
        if (currentAccount===uid) {
          epoch++;
          probe={uid};
          schedule(gate.get(Date.now()));
        }
      }
      throw limited();
    },
    close() {
      closed=true;
      clearTimeout(timer);
    }
  };
}
