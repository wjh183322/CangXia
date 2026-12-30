import { discoveryReads } from './read-sources.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { apiRequest } from '../electron/browser-api.mjs';
import { validAccountIdentity } from '../electron/account-identity.mjs';
import {
  validateSource,
  parseSourcePage,
  parseSourceDetail,
  inspectSourceResponse
} from './source-parser.mjs';
import { createDownloadBrowser, openOfficialProvider } from './source-provider.mjs';
import { SourceError } from './source-error.mjs';
import { inspectLayout, isUuid, syncDirectory, writeDurably } from './library.mjs';

const stale = () => new SourceError('SOURCE_SESSION_LOST', '来源会话已结束，请重新核验账号。');
const loginRequired = () => new SourceError('LOGIN_REQUIRED', '请先使用抖音官方页面完成登录。');
const wrong = () => new SourceError('ACCOUNT_MISMATCH', '抖音账号与此资料库绑定的 UID 不同，请登录原账号。');
const decimal = (v) => typeof v === 'string' && /^\d{1,40}$/.test(v);

function privateStorage(root, libraryId) {
  // Outside the archive database and its migration snapshots.
  function directory() {
    const layout = inspectLayout(root, libraryId);
    const dir = path.join(layout.dir, 'source-session');
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const stat = fs.lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (process.platform !== 'win32' && (stat.mode & 0o077 || stat.uid !== process.getuid()))
    )
      throw Error('NAS 来源会话目录权限无效。');
    return dir;
  }
  function location(id) {
    if (!isUuid(id)) throw Error('无效的 NAS 浏览器会话标识。');
    return path.join(directory(), id + '.json');
  }
  return {
    filesForLogout() {
      const dir = directory();
      return fs
        .readdirSync(dir)
        .filter((name) => name === 'browser.json' || (name.endsWith('.json') && isUuid(name.slice(0, -5))));
    },
    discardFiles(names) {
      const dir = directory();
      for (const name of names) {
        if (name !== 'browser.json' && !(name.endsWith('.json') && isUuid(name.slice(0, -5))))
          throw Error('来源会话文件标识无效。');
        fs.rmSync(path.join(dir, name), { force: true });
      }
      if (names.length) syncDirectory(dir);
    },
    load(id) {
      if (!id) return null;
      const file = location(id);
      let st;
      try {
        st = fs.lstatSync(file);
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
      }
      if (
        !st.isFile() ||
        st.nlink !== 1 ||
        st.size > 8 * 1024 * 1024 ||
        (process.platform !== 'win32' && (st.mode & 0o077 || st.uid !== process.getuid()))
      )
        throw Error('NAS 来源会话文件无效。');
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    },
    stage(id, state) {
      const file = location(id);
      const data = JSON.stringify(state);
      if (Buffer.byteLength(data) > 8 * 1024 * 1024) throw Error('来源会话过大。');
      writeDurably(file, data);
      syncDirectory(path.dirname(file));
    },
    discard(id) {
      if (!id) return;
      const file = location(id);
      fs.rmSync(file, { force: true });
      syncDirectory(path.dirname(file));
    }
  };
}
function requestFor(source, cursor, count = 30) {
  source = validateSource(source);
  if (!decimal(cursor)) throw new SourceError('SOURCE_PAGE_INVALID', '来源游标无效。');
  if (!Number.isInteger(count) || count < 1 || count > 30)
    throw new SourceError('SOURCE_PAGE_INVALID', '读取页大小无效。');
  if (source.kind === 'total')
    return apiRequest('/aweme/v1/web/aweme/listcollection/', { method: 'POST', form: { cursor, count } });
  if (source.kind === 'collection')
    return apiRequest('/aweme/v1/web/collects/video/list/', {
      params: { collects_id: source.id, cursor, count }
    });
  return apiRequest('/aweme/v1/web/aweme/post/', {
    params: {
      sec_user_id: source.id,
      max_cursor: cursor,
      count,
      locate_query: false,
      publish_video_strategy_type: 2
    }
  });
}

export function createSourceBrowser({ library, root, openProvider = openOfficialProvider, onIdentityChange }) {
  const storage = privateStorage(root, library.libraryId);
  function notifyIdentity(){
    // The profile change has already committed. A wake is best effort
    // and cannot block logout cleanup or change the login response.
    try{onIdentityChange?.();}catch{}
  }
  let slot = null,
    closed = false,
    pending = Promise.resolve(),
    resumeAt = 0;
  const refreshBrowser = createDownloadBrowser();
  const shutdown = new AbortController();
  let tail;
  function serial(fn, refresh = false) {
    if (tail) tail.nextRefresh = refresh;
    const ticket = tail = {nextRefresh:false};
    const next = pending.then(async () => {
      if (!refresh) return fn();
      let ok = false;
      try {
        const result = await fn();
        ok = true;
        return result;
      } finally {
        await refreshBrowser.release(ok && ticket.nextRefresh && !closed);
      }
    });
    pending = next.catch(() => {});
    return next;
  }
  const limited = () => new SourceError('SOURCE_RATE_LIMITED', '抖音提示访问频繁，请稍后重试。');
  function pause(seconds) {
    resumeAt = Math.max(resumeAt, Date.now() + 1000 * Math.max(1, Number(seconds) || 60));
    throw limited();
  }
  function guard(session, read = () => null) {
    if (closed || !session || session.signal.aborted) throw stale();
    return session.read(read);
  }
  function retire(current) {
    if (!current) return Promise.resolve();
    if (slot === current) slot = null;
    current.desktop?.signal.removeEventListener('abort', current.stop);
    current.reader?.signal.removeEventListener('abort', current.stop);
    current.end.abort();
    return current.provider?.close().catch(() => {});
  }
  function attach(current, role, session) {
    if (session.signal.aborted) throw stale();
    if (current[role]?.signal === session.signal) return;
    if (current[role]) throw stale();
    current[role] = session;
    session.signal.addEventListener('abort', current.stop, { once: true });
  }
  async function browser(session, { recoveryOnly = false, forLogin = false, reader = false } = {}) {
    const previous = binding(session);
    if (slot?.desktop?.signal === session.signal && !slot.reader && !slot.end.signal.aborted &&
        sameBinding(slot.binding, previous)) return slot;
    await retire(slot);
    const initial = binding(session);
    const saved = storage.load(initial?.profile_id);
    if (recoveryOnly && !saved) return null;
    const current = {
      // An expiring desktop lease must not become the guard for a live reader.
      get session() { return this.reader ?? this.desktop; },
      end: new AbortController(), binding: initial, identity: null, view: null
    };
    current.stop = () => {
      if (current.desktop?.signal.aborted) current.desktop = null;
      if (current.reader?.signal.aborted) current.reader = null;
      if (!current.session) void retire(current);
    };
    attach(current, reader ? 'reader' : 'desktop', session);
    slot = current;
    try {
      current.provider = await openProvider(saved, current.end.signal, { forLogin });
      guard(session);
      if (slot !== current) throw stale();
      return current;
    } catch (e) {
      await retire(current);
      throw e;
    }
  }
  // A UID alone cannot distinguish a new saved profile or a session key
  // that changed and changed back. Keep this snapshot private to the slot.
  function bindingRow(db) {
    return db.prepare(`SELECT a.uid, a.profile_id, d.session_key, o.auth_epoch
      FROM source_account a LEFT JOIN download_auth d ON d.id=1 JOIN download_options o ON o.id=1
      WHERE a.singleton=1`).get();
  }
  function binding(session) {
    return guard(session, bindingRow);
  }
  function sameBinding(a,b) {
    return a?.uid===b?.uid && a?.profile_id===b?.profile_id &&
      a?.session_key===b?.session_key && a?.auth_epoch===b?.auth_epoch;
  }
  async function identify(current, signal) {
    if (Date.now() < resumeAt) throw limited();
    let identity;
    try {
      identity = await current.provider.self(signal);
    } catch (error) {
      if (error.code === 'SOURCE_RATE_LIMITED') pause(error.retryAfter);
      throw error;
    }
    const account = binding(current.session);
    signal.throwIfAborted();
    if (!validAccountIdentity(identity)) {
      current.identity = null;
      throw loginRequired();
    }
    if (account && account.uid !== identity.uid) {
      current.identity = null;
      throw wrong();
    }
    return { uid: identity.uid, nickname: String(identity.nickname || '').slice(0, 100) };
  }
  async function verify(current) {
    const previous = current.identity;
    current.completedView = null;
    current.identity = null;
    let sessionKey = await current.provider.sessionKey();
    if (!sessionKey) throw loginRequired();
    const identity = await identify(current, current.end.signal);
    let state = await current.provider.storage();
    if (sessionKey !== (await current.provider.sessionKey())) throw stale();
    if (current.view) {
      // Replies to already-issued login requests belong to the old cookie jar.
      current.view = null;
      current.provider.endLogin();
      await current.provider.close();
      try {
        guard(current.session);
        current.provider = await openProvider(state, current.end.signal);
        guard(current.session);
        sessionKey = await current.provider.sessionKey();
        if (!sessionKey) throw loginRequired();
        const pinned = await identify(current, current.end.signal);
        if (pinned.uid !== identity.uid) throw wrong();
        state = await current.provider.storage();
        if (sessionKey !== (await current.provider.sessionKey())) throw stale();
      } catch (error) {
        await retire(current);
        throw error;
      }
    }
    guard(current.session);
    const profileId = randomUUID();
    let committed;
    try {
      committed = current.session.write((db) => {
        const row = bindingRow(db);
        if (row && row.uid !== identity.uid) throw wrong();
        if (!sameBinding(current.binding,row)) throw stale();
        storage.stage(profileId, state);
        db.prepare(
          'INSERT INTO source_account(singleton,uid,nickname,profile_id) VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET nickname=excluded.nickname,profile_id=excluded.profile_id'
        ).run(identity.uid, identity.nickname, profileId);
        db.prepare('INSERT INTO download_auth VALUES (1,?) ON CONFLICT(id) DO UPDATE SET session_key=excluded.session_key WHERE session_key<>excluded.session_key').run(sessionKey);
        return bindingRow(db);
      });
    } catch (error) {
      // After an ambiguous COMMIT, preserve files unless the durable pointer is known.
      try {
        if (
          library.read(
            (db) => db.prepare('SELECT profile_id FROM source_account WHERE singleton=1').get()?.profile_id
          ) !== profileId
        )
          storage.discard(profileId);
      } catch {}
      throw error;
    }
    storage.discard(current.binding?.profile_id);
    const sameSession = previous?.uid === identity.uid && current.binding?.session_key === sessionKey;
    current.binding = committed;
    current.identity = {
      ...identity,
      authEpoch: sameSession ? previous.authEpoch : randomUUID()
    };
    current.view = null;
    current.provider.endLogin();
    notifyIdentity();
    return { ...current.identity };
  }
  // The actual login/logout runs in order. Fence the old account immediately:
  // an already dispatched page can return while this command waits its turn.
  function fenceReader(session) {
    if (!slot?.reader) return;
    guard(session);
    slot.identity = null;
    slot.end.abort(stale());
  }
  async function login(session, id, action, value) {
    if (action === 'open' && Date.now() >= resumeAt) fenceReader(session);
    return serial(async () => {
      guard(session);
      if (action === 'open' && slot?.reader && Date.now() < resumeAt) throw limited();
      const current = action === 'open' ? await browser(session, { forLogin: true }) : slot;
      if (current?.desktop?.signal !== session.signal) throw stale();
      if (Date.now() < resumeAt && action !== 'close') throw limited();
      if (action === 'view' && id && current.completedView === id && current.identity) {
        checkBinding(current,binding(session),current.identity.uid);
        return { phase: 'success', account: { ...current.identity } };
      }
      if (action === 'open') {
        current.completedView = null;
        current.identity = null;
        current.view = randomUUID();
      } else if (!id || !current.view || current.view !== id) throw stale();
      if (action === 'close') {
        current.view = null;
        await retire(current);
        return {};
      }
      if (action === 'open' || action === 'refresh') {
        const viewId = current.view;
        await current.provider.beginLogin(() => {
          guard(session);
          if (current !== slot || current.view !== viewId) throw stale();
        });
      }
      if (action === 'shown') return current.provider.qrShown(value);
      if (action === 'manual') await current.provider.manual(value);
      const result = await current.provider.loginView();
      guard(session);
      if (result.phase === 'limited') pause(60);
      if (result.signedIn) {
        const completedView = current.view;
        const account = await verify(current);
        current.completedView = completedView;
        return { phase: 'success', account };
      }
      const { signedIn, ...view } = result;
      return { ...view, viewId: current.view };
    });
  }
  async function checkLive(current, stop, uid = current.identity?.uid) {
    if (Date.now() < resumeAt) throw limited();
    let identity;
    try {
      if ((await current.provider.sessionKey()) !== current.binding.session_key) throw stale();
      identity = await identify(current, stop);
      if (identity.uid !== uid) throw wrong();
      if ((await current.provider.sessionKey()) !== current.binding.session_key) throw stale();
      stop.throwIfAborted();
      checkBinding(current, binding(current.session), uid);
    } catch (e) {
      // A failed transport never authorizes this read. The next explicit read
      // checks both the session key and UID again before requesting any data.
      const cancelled = stop.aborted;
      if (!cancelled && !['SOURCE_RATE_LIMITED', 'SOURCE_READ_FAILED', 'SOURCE_TIMEOUT', 'SOURCE_UPSTREAM_UNAVAILABLE'].includes(e.code))
        current.identity = null;
      throw e;
    }
    stop.throwIfAborted();
    return identity;
  }

  // A read-only recovery can join an already verified provider, never an
  // in-progress sign-in. It cannot persist cookies or grant download access.
  function checkBinding(current, saved, uid) {
    if (!saved?.profile_id || !saved.session_key || saved.uid !== uid || !sameBinding(current.binding,saved)) {
      current.identity = null;
      throw stale();
    }
  }
  async function shareVerified(session, role) {
    guard(session);
    const reader = role === 'reader';
    if (reader && session.libraryId !== library.libraryId) throw stale();
    if (slot?.view || (slot && !slot.identity)) return null;
    if (slot?.[role] && slot[role].signal !== session.signal) throw stale();
    const saved = binding(session);
    if (!saved?.profile_id || !saved.session_key) {
      if (slot?.reader) slot.identity = null;
      return null;
    }
    if (reader && session.uid !== saved.uid) throw wrong();
    const fresh = !slot;
    const current = slot ?? await browser(session, { recoveryOnly: true, reader: true });
    if (!current) return null;
    try {
      checkBinding(current, saved, current.identity?.uid ?? saved.uid);
      guard(current.session);
      const signal = AbortSignal.any([current.end.signal, session.signal]);
      const identity = await checkLive(current, signal, saved.uid);
      guard(current.session);
      if (current !== slot) throw stale();
      checkBinding(current, binding(session), saved.uid);
      if (fresh) current.identity = { ...identity, authEpoch: randomUUID() };
      attach(current, role, session);
      return reader ? {...current.identity} : identity;
    } catch (error) {
      if (fresh) await retire(current);
      throw error;
    }
  }
  async function read({ authEpoch, signal }, request, parse) {
    return serial(async () => {
      const current = slot;
      if (!current?.identity || current.identity.authEpoch !== authEpoch) throw stale();
      const stop = signal ? AbortSignal.any([signal, current.end.signal]) : current.end.signal;
      stop.throwIfAborted();
      checkBinding(current, binding(current.session), current.identity.uid);
      await checkLive(current, stop);
      const raw = await current.provider.read(request, stop);
      stop.throwIfAborted();
      const issue = inspectSourceResponse(raw);
      if (issue.code === 'SOURCE_RATE_LIMITED') pause(issue.retryAfter);
      if (issue.code) {
        current.identity = null;
        throw new SourceError(issue.code, '抖音拒绝了此次来源读取，请检查登录或验证要求。');
      }
      await checkLive(current, stop);
      return parse({ ...raw, observedAt: new Date().toISOString() });
    });
  }
  return {
    account(db) {
      if (!slot?.identity || (db && !sameBinding(slot.binding,bindingRow(db)))) return null;
      return { ...slot.identity };
    },
    hasDownloadProfile(profileId) {
      if(closed)return false;
      const saved=storage.load(profileId);
      return !!saved&&Array.isArray(saved.cookies)&&Array.isArray(saved.origins);
    },
    // Internal entry only. HTTP cannot select the reader role in a grant or request body.
    recoverForRead: session => serial(() => shareVerified(session, 'reader')),
    recover: (session) =>
      serial(async () => {
        if (slot?.reader) return shareVerified(session, 'desktop');
        const current = await browser(session, { recoveryOnly: true });
        if (!current || current.view) return null;
        if (!current.identity) return verify(current);
        await checkLive(current, current.end.signal);
        return { ...current.identity };
      }),
    verifyAccount: (session) => serial(async () => {
      if (!slot?.reader) return verify(await browser(session));
      const account = await shareVerified(session, 'desktop');
      if (!account) throw loginRequired();
      return account;
    }),
    openLogin: (session) => login(session, null, 'open'),
    loginView: (session, id) => login(session, id, 'view'),
    refreshLogin: (session, id) => login(session, id, 'refresh'),
    qrShown: (session, id, token) => login(session, id, 'shown', token),
    manualLogin: (session, id, value) => login(session, id, 'manual', value),
    cancelLogin: (session, id) => login(session, id, 'close'),
    async logout(session) {
      fenceReader(session);
      return serial(async () => {
        guard(session);
        const prior = session.write((db) => {
          const files = storage.filesForLogout();
          db.exec('UPDATE source_account SET profile_id=NULL WHERE singleton=1');
          return files;
        });
        notifyIdentity();
        try {
          storage.discardFiles(prior);
        } finally {
          await retire(slot);
        }
        return {};
      });
    },
    ...discoveryReads(read),
    async readSourcePage({ source, cursor, authEpoch, signal, count }) {
      return read({ authEpoch, signal }, requestFor(source, cursor, count), (raw) =>
        parseSourcePage({ ...raw, source, inputCursor: cursor })
      );
    },
    async readDownloadDetail({workId,uid,sessionKey,authEpoch,profileId:requestedProfile,signal,verifyPage,queueRefresh=false}) {
      if(!decimal(workId))throw stale();
      signal=AbortSignal.any([signal,shutdown.signal]);
      return serial(async()=>{
        const check=expectedProfile=>library.read(db=>{
          signal.throwIfAborted();
          const row=db.prepare('SELECT uid,profile_id,session_key,auth_epoch FROM source_account,download_auth,download_options').get();
          if(closed||!row?.profile_id||row.uid!==uid||row.session_key!==sessionKey||row.auth_epoch!==authEpoch||
              (expectedProfile!==undefined&&row.profile_id!==expectedProfile))throw stale();
          return row;
        });
        if(Date.now()<resumeAt)throw limited();
        const profileId=check(requestedProfile).profile_id;
        const saved=storage.load(profileId);
        if(!saved)throw loginRequired();
        const scope=JSON.stringify([uid,authEpoch,profileId]);
        const provider=await openProvider(saved,signal,queueRefresh ? {
          createContext:state=>refreshBrowser.open(state,scope,signal)
        } : undefined);
        let detail;
        try{
          const verify=async()=>{
            check(profileId);
            if(await provider.sessionKey()!==sessionKey)throw stale();
            const identity=await provider.self(signal);
            if(!validAccountIdentity(identity)||identity.uid!==uid)throw wrong();
            if(await provider.sessionKey()!==sessionKey)throw stale();
            check(profileId);
          };
          await verify();
          const raw=verifyPage ? await provider.readWorkPage(workId,verifyPage,signal)
            : await provider.read(apiRequest('/aweme/v1/web/aweme/detail/',{params:{aweme_id:workId}}),signal);
          const issue=inspectSourceResponse(raw);
          if(issue.code==='SOURCE_RATE_LIMITED')pause(issue.retryAfter);
          if(issue.code)throw new SourceError(issue.code,'请在 Windows 核对来源账号后重试。');
          if (verifyPage && raw.status !== 200) throw new SourceError('SOURCE_UPSTREAM_UNAVAILABLE', '抖音作品详情暂时不可用。');
          await verify();
          detail=parseSourceDetail({...raw,workId,observedAt:new Date().toISOString()});
        } catch(error) {
          // Both identity probes and the detail request can report a limit.
          if(error.code==='SOURCE_RATE_LIMITED' && (error.retryAfter || Date.now()>=resumeAt))pause(error.retryAfter);
          throw error;
        } finally {await provider.close();}
        check(profileId);
        return detail;
      },queueRefresh);
    },
    async readDetail({ workId, authEpoch, signal }) {
      if (!decimal(workId)) throw new SourceError('SOURCE_PAGE_INVALID', '作品 ID 无效。');
      return read(
        { authEpoch, signal },
        apiRequest('/aweme/v1/web/aweme/detail/', { params: { aweme_id: workId } }),
        (raw) => parseSourceDetail({ ...raw, workId })
      );
    },
    async close() {
      closed = true;
      shutdown.abort();
      await retire(slot);
      await pending;
      await refreshBrowser.release();
    }
  };
}
