import https from 'node:https';
import { queryPool, sameGrant, watchDial } from './server-query-pool.mjs';
import { abortable } from './browser-api.mjs';
import { WorkspaceWatch, workspaceProgress } from './server-workspace-watch.mjs';
import tls from 'node:tls';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeFingerprint } from './backup-transport.mjs';
import { serverIdentity } from '../shared/server-identity.mjs';
import { needsDownloadStatusScan } from '../shared/download-status-query.mjs';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function validated(input) {
  const url = new URL(input.url);
  const fingerprint = normalizeFingerprint(input.fingerprint);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !fingerprint
  )
    throw Error('请输入 HTTPS 服务地址和 SHA256 证书指纹。');
  if (
    !/^[A-Za-z0-9_-]{1,128}$/.test(input.deviceId ?? '') ||
    !/^[A-Za-z0-9._~-]{32,256}$/.test(input.token ?? '')
  )
    throw Error('设备标识或服务访问凭据无效。');
  return {
    url: url.origin,
    fingerprint,
    deviceId: input.deviceId,
    token: input.token,
    libraryId: input.libraryId ?? null
  };
}
function pinnedAgent(config,stop,keepAlive=false,maxSockets=8) {
  const agent=new https.Agent(keepAlive?{keepAlive:true,maxSockets,maxFreeSockets:maxSockets}:{keepAlive:false});
  agent.createConnection = ({dialSignal,...options}, ready) => {
    const socket = tls.connect({
      ...options,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: false,
      // A long-lived grant must not retain a listener per closed TLS socket.
      // Pooled agents are destroyed on grant abort and guard each dial below.
      signal: keepAlive ? undefined : stop
    });
    const failed = (error) => ready(error);
    socket.once('error', failed);
    // Until the pinned socket is assigned, ClientRequest cannot cancel
    // a dial. A shared card can outlive one reader, never its grant.
    if(keepAlive)watchDial(socket,dialSignal&&dialSignal!==stop?AbortSignal.any([stop,dialSignal]):stop);
    socket.once('secureConnect', () => {
      socket.removeListener('error', failed);
      const raw = socket.getPeerCertificate().raw;
      if (!raw || createHash('sha256').update(raw).digest('hex') !== config.fingerprint) {
        socket.destroy();
        ready(Object.assign(Error('NAS 服务证书指纹已更换，请核对。'), { code: 'PIN_CHANGED' }));
      } else ready(null, socket);
    });
  };
  return agent;
}
export function mediaCheckAgent(config,leaseSignal,maxSockets=8) {
  const agent=pinnedAgent(config,leaseSignal,true,maxSockets);
  leaseSignal.addEventListener('abort',()=>agent.destroy(),{once:true});
  return agent;
}
export async function pinnedMedia(config, grant, resource, {range,head=false,guard=false,signal,checkAgent,cardAgent,cardEdge,selectionRevision}={}) {
  const agent=checkAgent??cardAgent??pinnedAgent(config,signal),url=new URL('/v1/media',config.url);
  url.searchParams.set('id',resource.resourceId);
  url.searchParams.set('version',resource.version);
  return new Promise((resolve,reject)=>{
    const req=https.request(url,{agent,signal,dialSignal:signal,method:head?'HEAD':'GET',headers:{
      authorization:'Bearer '+config.token,'x-cangxia-device':config.deviceId,
      'x-cangxia-protocol':String(serverIdentity.protocolVersion),
      'x-cangxia-grant':Buffer.from(JSON.stringify(grant)).toString('base64url'),
      ...(guard?{'x-cangxia-media-check':'1'}:{}),
      ...(cardEdge ? {'x-cangxia-card-edge':String(cardEdge)} : {}),
      ...(selectionRevision!==undefined?{'x-cangxia-export-revision':String(selectionRevision)}:{}),
      ...(range?{range}:{})
    }},res=>{
      if(checkAgent){
        res.once('error',reject);
        res.once('end',()=>resolve(res));
        res.resume();
      }else{
        if(!cardAgent)res.once('close',()=>agent.destroy());
        resolve(res);
      }
    });
    req.on('error',error=>{if(!checkAgent&&!cardAgent)agent.destroy();reject(error);});
    req.end();
  });
}
const endsSession=status=>[401,403,426].includes(status) || status>=500;
export async function pinnedRequest(input, route, body, signal, lifetime, verify) {
  const config = validated(input);
  const statusScan = route === 'query' && needsDownloadStatusScan(body.kind, body.payload);
  const textSearch = route === 'query' && !!body.payload?.filter?.query;
  const admissionPreview = route === 'query' && body.kind === 'preview-download' && body.payload?.admissionPreview === true;
  const admissionConfirm = route === 'command' && ((body.kind === 'enqueue-download' && body.payload?.previewId) ||
    (body.kind === 'catalogue-action' && body.payload?.selection?.previewId));
  // First enrollment may import tens of thousands of prior cancellation
  // decisions in bounded transactions. Keep lease renewals independent.
  const enrollment=route==='command' && body.kind==='save-backup-plan';
  const timeout = AbortSignal.timeout(statusScan || textSearch || admissionPreview || admissionConfirm || enrollment ? 120_000 :
    route.startsWith('source/') || route.startsWith('identity/') || route==='media/refresh-audio' ? 45_000 : 8000);
  const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
  // Only keyword pages and author choices share connections. Keep commands,
  // status, renewal, media and direct calls without an owner independent.
  const pooled = lifetime && route==='query' && body.grant &&
    ((body.kind==='list-works' && textSearch) ||
     (body.kind==='catalogue-choices' && body.payload?.kind==='authors'));
  const pool=pooled?queryPool(lifetime,config,body.grant,pinnedAgent):null;
  const pending=pool?AbortSignal.any([stop,lifetime]):stop;
  const agent=pool?.agent??pinnedAgent(config,stop);
  let release;
  try {
    const payload=JSON.stringify(body);
    if(pool){
      release=await pool.enter(textSearch,pending);
      pending.throwIfAborted();
      verify?.();
      pool.check(validated(input),body.grant);
    }
    return await new Promise((resolve, reject) => {
      // A reset after the response headers cannot erase an explicit denial.
      // An incomplete write still needs its receipt, not a guessed outcome.
      let denied;
      const failed=error=>reject(denied && !error.status
        ? Object.assign(Error(`NAS 查询失败，未能完整接收响应（HTTP ${denied}）。`,{cause:error}),{status:denied})
        : error);
      const req = https.request(
        new URL('/v1/' + route, config.url),
        {
          agent,
          signal: pending,
          dialSignal: pool?pending:undefined,
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + config.token,
            'x-cangxia-device': config.deviceId,
            'x-cangxia-protocol': String(serverIdentity.protocolVersion),
            'content-type': 'application/json'
          }
        },
        (res) => {
          if(route==='query' && endsSession(res.statusCode))denied=res.statusCode;
          const chunks = [];
          let size = 0;
          res.on('error', failed);
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > 4 * 1024 * 1024) {
              res.destroy(Error('NAS 响应过大。'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            try {
              const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (res.statusCode !== 200)
                throw Object.assign(Error(result.message ?? 'NAS 请求失败。'), {
                  status: res.statusCode,
                  code: result.code
                });
              resolve(result);
            } catch (error) {
              failed(error);
            }
          });
        }
      );
      req.on('error', failed);
      req.end(payload);
    });
  } finally {
    release?.();
    if(!pool)agent.destroy();
  }
}
export function connectionProfile(profile, safeStorage) {
  const file = path.join(profile, 'nas-connection.dpapi');
  function check() {
    if (!safeStorage.isEncryptionAvailable()) throw Error('Windows 凭据加密不可用。');
  }
  return {
    load() {
      if (!fs.existsSync(file)) return {};
      check();
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    },
    save(value) {
      check();
      const temp = file + '.' + randomUUID();
      try {
        fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify(value)), {
          flag: 'wx',
          mode: 0o600,
          flush: true
        });
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  };
}
const catalogueReads=new Set(['list-works','catalogue-choices','catalogue-position']);
const locked = () => Object.assign(Error('资料库已锁定，请重新连接。'), { status: 403 });

export class ServerClient {
  constructor({
    request = pinnedRequest,
    profile = null,
    onChange = () => {},
    now = () => performance.now()
  } = {}) {
    this.request = request;
    this.profile = profile;
    this.onChange = onChange;
    this.now = now;
    this.saved = profile?.load() ?? {};
    this.pending = this.saved.pending ?? {};
    this.epoch = 0;
    this.reason = '请连接 NAS 取得使用权。';
    this.scope = new AbortController();
    this.scope.abort();
    this.inFlight = new Set();
    this.catalogueRequests=new Map();
  }
  settings() {
    const { url = '', fingerprint = '', deviceId = '', libraryId = null } = this.saved.config ?? {};
    return { url, fingerprint, deviceId, libraryId };
  }
  save() {
    this.profile?.save({
      config: this.saved.config,
      pending: this.pending,
      acquireIntent: this.saved.acquireIntent
    });
  }
  state() {
    const owned = !!this.grant && this.now() < this.deadline;
    return {
      owned,
      epoch: this.epoch,
      reason: this.reason,
      settings: this.settings(),
      ...(owned && this.scheduleEnabled && {backupPlans:1}),
      ...(owned
        ? { libraryId: this.grant.libraryId, reconciling: !!this.reconciling, recent: this.recent ?? null }
        : {})
    };
  }
  emit() {
    this.onChange(this.state());
  }
  lock(reason = '资料库已锁定。') {
    ++this.epoch;
    this.checkingLease=null;
    // Release only drains this connection's writes. Keep unresolved IDs in
    // their original library/account receipt list across a reconnect.
    this.inFlight.clear();
    this.catalogueRequests.clear();
    this.catalogueSearch=null;
    this.invalidateWorkspaceState();
    this.watchOffer=null;
    this.overviewOffer=null;
    this.progressOffer=null;
    this.progressEnabled=false;
    this.scheduleOffer=null;
    this.scheduleEnabled=false;
    this.workspaceWatch=null;
    clearTimeout(this.expiry);
    clearTimeout(this.heartbeat);
    this.scope.abort();
    this.scope = new AbortController();
    this.grant = null;
    this.deadline = 0;
    this.reason = reason;
    this.reconciling = false;
    this.recent = null;
    this.closing = false;
    this.releaseTask = null;
    this.emit();
  }
  assert(epoch = this.epoch) {
    if (epoch !== this.epoch || !this.grant) throw locked();
    if (this.now() >= this.deadline) {
      this.lock('NAS 使用权已到期。');
      throw locked();
    }
  }
  signal() {
    this.assert();
    return this.scope.signal;
  }
  async connect(input = {}, displayedEpoch = this.epoch) {
    if (displayedEpoch !== this.epoch) throw locked();
    this.lock();
    this.config = null;
    const epoch = this.epoch,
      previous = this.saved.config;
    const config = validated({ ...previous, ...input, token: input.token || previous?.token });
    // A stored credential and library binding belong to their verified endpoint.
    if (
      previous &&
      (previous.url !== config.url ||
        previous.deviceId !== config.deviceId ||
        previous.fingerprint !== config.fingerprint) &&
      !input.token
    )
      throw Error('更换连接时请重新输入服务访问凭据。');
    const status = await this.request(config, 'status', {}, this.scope.signal);
    if (epoch !== this.epoch) throw locked();
    if (status.protocolVersion !== serverIdentity.protocolVersion)
      throw Error('服务协议不兼容，请核对版本。');
    this.watchOffer=status.capabilities?.workspaceWatch===1 ? epoch : null;
    this.overviewOffer=status.capabilities?.prepareOverview===1 ? epoch : null;
    this.progressOffer=status.capabilities?.backupProgress===1 ? epoch : null;
    this.scheduleOffer=status.capabilities?.backupPlans===1 && status.capabilities?.backupHistory===1 ? epoch : null;
    this.config = config;
    // Persist the new binding only after acquire identifies the actual library.
    this.saved.config = { ...config, libraryId: config.libraryId ?? previous?.libraryId ?? null };
    this.save();
    this.reason = status.occupied ? '另一台电脑正在使用资料库。' : '可以取得使用权。';
    this.emit();
    return { ...status, attempt: epoch };
  }
  schedule(grant, start) {
    if (
      !grant ||
      !Number.isInteger(grant.ttlMs) ||
      grant.ttlMs <= 0 ||
      grant.ttlMs > 20000 ||
      !grant.libraryId ||
      this.now() >= start + grant.ttlMs
    )
      throw locked();
    this.grant = grant;
    this.deadline = start + grant.ttlMs;
    clearTimeout(this.expiry);
    clearTimeout(this.heartbeat);
    this.expiry = setTimeout(() => this.lock('NAS 使用权已到期。'), Math.max(1, this.deadline - this.now()));
    this.expiry.unref?.();
    this.heartbeat = setTimeout(
      () => void this.renew().catch(() => {}),
      Math.max(1, Math.min(6000, (this.deadline - this.now()) / 2))
    );
    this.heartbeat.unref?.();
  }
  async requestGrant(epoch, prepareOverview) {
    const config = this.config;
    const scope = createHash('sha256')
      .update(
        JSON.stringify([config.url, config.fingerprint, config.deviceId, config.libraryId, config.token])
      )
      .digest('hex');
    let previous = this.saved.acquireIntent?.scope === scope ? this.saved.acquireIntent.body : null;
    for (;;) {
      if (epoch !== this.epoch) throw locked();
      const body = previous ?? {
        libraryId: config.libraryId,
        deviceId: config.deviceId,
        instanceId: randomUUID(),
        operationId: randomUUID()
      };
      this.saved.acquireIntent = { scope, body };
      this.save();
      const start = this.now();
      try {
        // A scheduling hint belongs only to this fresh request, never to
        // a saved intent or an acquisition being reconciled after a restart.
        const request = prepareOverview && !previous ? { ...body, prepareOverview: 1 } : body;
        const grant = await this.request(config, 'acquire', request, this.scope.signal);
        return { grant, instanceId: body.instanceId, start };
      } catch (error) {
        if (epoch !== this.epoch) throw locked();
        if (error.status >= 400 && error.status < 500) {
          delete this.saved.acquireIntent;
          this.save();
        }
        // A fresh click can create a new lease after the server positively
        // rejects an older, expired acquire receipt. Never replay after a local lock.
        if (previous && error.code === 'SESSION_LOST') {
          previous = null;
          continue;
        }
        throw error;
      }
    }
  }
  async acquire(attempt = this.epoch, { workspace = false } = {}) {
    if (attempt !== this.epoch || !this.config) throw locked();
    const prepareOverview = workspace && this.overviewOffer === attempt &&
      !Object.values(this.pending).some(ids => ids?.length);
    const supportsWatch=this.watchOffer===attempt;
    const supportsProgress=this.progressOffer===attempt;
    const supportsPlans=this.scheduleOffer===attempt;
    this.lock();
    const epoch = this.epoch;
    try {
      const { grant, instanceId, start } = await this.requestGrant(epoch, prepareOverview);
      if (epoch !== this.epoch) throw locked();
      if (
        !grant ||
        !uuidPattern.test(grant.libraryId) ||
        !uuidPattern.test(grant.bootId) ||
        !Number.isSafeInteger(grant.generation) ||
        grant.generation < 1 ||
        grant.instanceId !== instanceId ||
        grant.deviceId !== this.config.deviceId ||
        typeof grant.accountId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(grant.accountId) ||
        !/^[0-9a-f]{64}$/.test(grant.proof)
      )
        throw locked();
      if (this.config.libraryId && grant.libraryId !== this.config.libraryId)
        throw Error('NAS 资料库身份已更换。');
      this.config.libraryId = grant.libraryId;
      this.saved.config = this.config;
      delete this.saved.acquireIntent;
      this.save();
      this.schedule(grant, start);
      if(supportsWatch)this.workspaceWatch=new WorkspaceWatch();
      this.progressEnabled=supportsProgress;
      this.scheduleEnabled=supportsPlans;
      this.reason = '已取得使用权。';
      await this.reconcile();
      this.assert(epoch);
      this.emit();
      return this.state();
    } catch (e) {
      if (epoch === this.epoch) this.lock(e.message);
      throw e;
    }
  }
  invalidateWorkspaceState() {
    this.stateBoundary = {};
    this.workspaceWatch?.clear();
    if(this.stateRead?.watch)this.stateRead.controller.abort();
    this.stateRead = null;
  }
  // Only the library window's full snapshots share a flight. Read controls,
  // login checks and completion summaries continue to query independently.
  async readWorkspaceState({signal, poll=false, restart=false}={}) {
    const epoch=this.epoch;
    signal?.throwIfAborted();
    // Explicit refreshes must never queue behind a four-second wait.
    if (!poll && this.stateRead?.watch)this.invalidateWorkspaceState();
    if (!poll || (restart && !this.stateRead))this.workspaceWatch?.clear();
    for (;;) {
      this.assert(epoch);
      signal?.throwIfAborted();
      let entry=this.stateRead;
      if (!entry) {
        const watch=poll && this.workspaceWatch?.active;
        entry={boundary:this.stateBoundary,controller:new AbortController(),waiting:0,watch};
        this.stateRead=entry;
        const options=this.progressEnabled?{backupProgress:1}:{};
        const read=watch ? this.workspaceWatch.read(this,entry.controller.signal,options)
          : this.call('query',{kind:'state',payload:options},entry.controller.signal);
        entry.result=read.finally(()=>{
          entry.settled=true;
          if (this.stateRead===entry) this.stateRead=null;
        });
      }
      entry.waiting++;
      // A restart can arrive before the cancelled caller's await unwinds.
      // Detach synchronously so it cannot join an abandoned transport.
      let attached=true;
      const detach=()=>{
        if (!attached) return;
        attached=false;
        if (--entry.waiting===0 && !entry.settled) {
          if (this.stateRead===entry) {
            if(entry.watch)this.workspaceWatch?.clear();
            this.stateRead=null;
          }
          entry.controller.abort();
        }
      };
      signal?.addEventListener('abort',detach,{once:true});
      if (signal?.aborted) detach();
      try {
        const value=await abortable(entry.result,signal);
        this.assert(epoch);
        signal?.throwIfAborted();
        if (entry.boundary===this.stateBoundary) return structuredClone(workspaceProgress(value,this.progressEnabled));
        // A poll may skip a turn. An explicit refresh needs a current snapshot
        // and can join the new read, but never replays the intervening command.
        if (poll) return null;
      } catch(error) {
        if(entry.watch && entry.controller.signal.aborted && epoch===this.epoch && !signal?.aborted)return null;
        throw error;
      } finally {
        signal?.removeEventListener('abort',detach);
        detach();
      }
    }
  }
  async call(route, body, cancelled) {
    this.assert();
    const epoch = this.epoch;
    const changesState=!['query','renew','receipt'].includes(route);
    if (changesState && this.checkingLease) {
      body=structuredClone(body);
      await this.waitForProof(epoch);
      this.assert(epoch);
      cancelled?.throwIfAborted();
      if(this.closing && route!=='release')throw Error('正在交接使用权。');
    }
    if (changesState) this.invalidateWorkspaceState();
    try {
      const value = await this.request(this.config, route, { ...body, grant: this.grant },
        cancelled ? AbortSignal.any([this.scope.signal, cancelled]) : this.scope.signal,
        this.scope.signal,()=>this.assert(epoch));
      this.assert(epoch);
      cancelled?.throwIfAborted();
      return value;
    } catch (error) {
      // Renderer cancellation is local. A genuine lease/authorization failure still locks below.
      const interrupted=!error.status && ['ABORT_ERR','ECONNRESET','ETIMEDOUT'].includes(error.code);
      const busy=error.status===409 && error.code==='CATALOGUE_BUSY' && catalogueReads.has(body?.kind);
      if (cancelled?.aborted && (busy || (!error.status && (error===cancelled.reason || interrupted))))throw error;
      if (epoch===this.epoch && route==='query' && (interrupted || busy)) {
        // The same in-flight renewal can prove several interrupted reads.
        // Ordinary scheduled renewals do not block commands on their own.
        this.assert(epoch);
        this.checkingLease=this.renew();
        await abortable(this.waitForProof(epoch),cancelled);
        this.assert(epoch);
        cancelled?.throwIfAborted();
        throw Object.assign(Error(busy?'NAS 资料库繁忙，请稍后重试。':'NAS 查询中断，请重试。', {cause:error}),
          {leaseRechecked:true});
      }
      if (
        epoch === this.epoch &&
        (!error.status || endsSession(error.status))
      )
        this.lock('NAS 使用权未能确认。' + error.message);
      throw error;
    } finally {
      if (changesState && epoch===this.epoch) this.invalidateWorkspaceState();
    }
  }
  async waitForProof(epoch) {
    while(this.checkingLease){
      const proof=this.checkingLease;
      try { await proof; }
      finally { if(this.checkingLease===proof)this.checkingLease=null; }
      this.assert(epoch);
    }
  }
  renew() {
    const epoch = this.epoch;
    if (this.renewal?.epoch === epoch) return this.renewal.promise;
    const promise = this.renewCurrent(epoch).finally(() => {
      if (this.renewal?.epoch === epoch) this.renewal = null;
    });
    this.renewal = { epoch, promise };
    return promise;
  }
  async renewCurrent(epoch) {
    const start = this.now();
    try {
      const grant = await this.call('renew', {});
      this.assert(epoch);
      if(!sameGrant(this.grant,grant))throw locked();
      this.schedule(grant, start);
    } catch (error) {
      if (epoch === this.epoch) this.lock(error.message);
      throw error;
    }
  }
  cancelCatalogueSearch(id) {
    this.catalogueRequests.get(id)?.abort();
  }
  listCataloguePage(payload,id) {
    return this.readCatalogue('list-works',payload,id);
  }
  async readCatalogue(kind,payload,id) {
    if(!catalogueReads.has(kind))throw Error('不支持此目录查询。');
    if(!id)return this.query(kind,payload);
    this.assert();
    const epoch=this.epoch,boundary=this.stateBoundary;
    const page=kind==='list-works';
    const body={kind,payload:structuredClone(payload),...(page&&{gridCovers:true})};
    const controller=new AbortController();
    if(page)this.catalogueSearch?.abort();
    this.cancelCatalogueSearch(id);
    this.catalogueRequests.set(id,controller);
    if(page)this.catalogueSearch=controller;
    try {
      try {
        return await this.call('query',body,controller.signal);
      } catch(error) {
        if(!error.leaseRechecked || this.closing || boundary!==this.stateBoundary ||
           this.catalogueRequests.get(id)!==controller)throw error;
        this.assert(epoch);
        controller.signal.throwIfAborted();
        // Repeat exactly once with the original filters, scope and revision.
        return await this.call('query',body,controller.signal);
      }
    } finally {
      if(this.catalogueRequests.get(id)===controller)this.catalogueRequests.delete(id);
      if(this.catalogueSearch===controller)this.catalogueSearch=null;
    }
  }
  query(kind, payload = {}) {
    return this.call('query', { kind, payload });
  }
  receipt(operationId) {
    return this.call('receipt', { operationId });
  }
  get scopeKey() {
    return JSON.stringify([this.grant.libraryId, this.grant.accountId]);
  }
  async reconcile() {
    this.assert();
    const epoch = this.epoch,
      key = this.scopeKey;
    const ids = this.pending[key] ?? [];
    if (!ids.length) return;
    this.reconciling = true;
    this.emit();
    for (const id of [...ids]) {
      const result = await this.receipt(id);
      this.assert(epoch);
      this.recent = { operationId: id, confirmed: !!result };
      this.pending[key] = this.pending[key].filter((x) => x !== id);
      this.save();
    }
    this.reconciling = false;
    this.emit();
  }
  async command(command,scheduleEpoch) {
    this.assert();
    if(['save-backup-plan','control-backup'].includes(command.kind) &&
       (!this.scheduleEnabled || scheduleEpoch!==this.epoch))
      throw Error('请在当前连接的定时备份设置中确认操作。');
    if (this.closing) throw Error('正在交接使用权。');
    const epoch=this.epoch;
    if(this.checkingLease){
      // Unsent intent is not a pending receipt. Keep the caller's original
      // payload and drop it if handoff, expiry or revocation intervenes.
      command=structuredClone(command);
      await this.waitForProof(epoch);
      this.assert(epoch);
      if(this.closing)throw Error('正在交接使用权。');
    }
    const key=this.scopeKey,id=command.operationId;
    if (!id) throw Error('缺少操作标识。');
    this.pending[key] = [...new Set([...(this.pending[key] ?? []), id])];
    this.save();
    const pending = this.call('command', command);
    this.inFlight.add(pending);
    try {
      const receipt = await pending;
      this.assert(epoch);
      this.pending[key] = this.pending[key].filter((x) => x !== id);
      this.save();
      this.recent = { operationId: id, confirmed: true };
      this.emit();
      return receipt;
    } catch (error) {
      if (epoch === this.epoch && error.status >= 400 && error.status < 500) {
        this.pending[key] = this.pending[key].filter((x) => x !== id);
        this.save();
      }
      throw error;
    } finally {
      this.inFlight.delete(pending);
    }
  }
  async release() {
    this.assert();
    this.releaseTask ??= this.releaseCurrent();
    return this.releaseTask;
  }
  async releaseCurrent() {
    const epoch = this.epoch;
    this.closing = true;
    try {
      await Promise.allSettled([...this.inFlight]);
      this.assert(epoch);
      await this.reconcile();
      this.assert(epoch);
      const key = this.scopeKey,
        operationId = randomUUID();
      this.pending[key] = [...(this.pending[key] ?? []), operationId];
      this.save();
      await this.call('release', { operationId });
      this.assert(epoch);
      this.pending[key] = this.pending[key].filter((id) => id !== operationId);
      this.save();
    } finally {
      if (epoch === this.epoch) this.lock('已释放使用权。');
    }
  }
}
