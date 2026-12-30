import { createHash, randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { abortable, apiRequest, fetchInPage } from '../electron/browser-api.mjs';
import { parsePlatformJSON } from '../shared/work-model.mjs';
import { validAccountIdentity } from '../electron/account-identity.mjs';
import { readVerificationPanel } from '../electron/verification-panel.mjs';
import { readQrPage } from '../electron/qr-page.mjs';
import { inspectLoginPanel, loginQrRegion } from './source-login-dom.mjs';
import { SourceError, retryAfterSeconds } from './source-error.mjs';
import { inspectSourceResponse } from './source-parser.mjs';

const origin = 'https://www.douyin.com',
  home = origin + '/user/self';
const detailRoute = '/aweme/v1/web/aweme/detail/';
const selfRoute = '/aweme/v1/web/user/profile/self/';
const storageHelper =
  /^\/obj\/uc-assets\/zt\/@byted\/x-storage-web\/(4\.0\.5|4\.0\.7|4\.0\.8)\/dist\/latest\/index\.html$/;
const bootstrapReads = new Set([
  selfRoute,
  '/aweme/v1/web/social/count',
  '/aweme/v1/web/solution/resource/list/',
  '/aweme/v1/web/get/user/settings/',
  '/aweme/v1/web/query/user/'
]);
const assetTypes = new Set(['script', 'stylesheet', 'font', 'image']);
const staticHosts = [
  'douyincdn.com',
  'douyinpic.com',
  'douyinstatic.com',
  'bytetos.com',
  'bytegoofy.com',
  'bytescm.com',
  'yhgfb-cn-static.com',
  'ibytedapm.com',
  'applogcdn.com',
  'bytednsdoc.com',
  'zijieapi.com'
];
const official = (url) =>
  !url.username && !url.password && url.origin === origin && ['/', '/user/self'].includes(url.pathname);
const sourceFailure = () =>
  new SourceError('SOURCE_BROWSER', 'NAS 无法打开抖音官方页面，请检查浏览器和网络。');
const unsupported = () => new SourceError('MANUAL_UNAVAILABLE', '当前验证控件已变化，请重新查看抖音的提示。');

// The official page attaches these transport fields to its own source
// fetches. Compare the reserved business parameters; send the original
// browser request unchanged. All other routes retain exact URL matching.
const pageTransportFields = new Set([
  'verifyFp', 'fp', 'a_bogus', 'uifid', 'timestamp', 'x-secsdk-web-signature'
]);
// Observed on the official work page. Only the page supplies these descriptive fields.
const workDetailFields = new Set([
  ...pageTransportFields,
  'aweme_id','device_platform','aid','channel','request_source','origin_type','update_version_code',
  'pc_client_type','pc_libra_divert','support_h265','support_dash','cpu_core_num','version_code',
  'version_name','cookie_enabled','screen_width','screen_height','browser_language','browser_platform',
  'browser_name','browser_version','browser_online','engine_name','engine_version','os_name','os_version',
  'device_memory','platform','downlink','effective_type','round_trip_time','webid'
]);
const decoratedReads = new Map([
  ['/aweme/v1/web/collects/list/', '读取收藏夹目录'],
  ['/aweme/v1/web/collects/video/list/', '读取收藏夹内作品'],
  ['/aweme/v1/web/aweme/listcollection/', '读取总收藏'],
  ['/aweme/v1/web/user/profile/other/', '核对作者主页'],
  ['/aweme/v1/web/aweme/post/', '读取作者作品']
]);
function readUrlDifference(reserved, actual) {
  if (actual.href === reserved) return null;
  if (!decoratedReads.has(actual.pathname)) return '请求地址不同';
  const expected = new URL(reserved);
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
      actual.hash || actual.username || actual.password) return '请求地址不同';
  if (actual.href.length > expected.href.length + 8192) return '附加参数过长';
  const seen = new Set();
  for (const [key, value] of actual.searchParams) {
    if (seen.has(key)) return '参数重复';
    seen.add(key);
    if (expected.searchParams.has(key)) {
      if (value !== expected.searchParams.get(key)) return '读取参数已改变';
    } else if (!pageTransportFields.has(key)) return '含未识别的附加参数';
  }
  for (const key of expected.searchParams.keys()) if (!seen.has(key)) return '缺少读取参数';
  return null;
}

async function allowRequest(request, page, authorize, authorizeNavigation) {
  const url = new URL(request.url());
  const frame = request.frame();
  if (frame.page() !== page) return false;
  const main = frame === page.mainFrame(),
    method = request.method(),
    type = request.resourceType();
  if (main && request.isNavigationRequest()) return authorizeNavigation(request);
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  if (request.isNavigationRequest()) {
    if (method !== 'GET') return false;
    return (
      frame.parentFrame() === page.mainFrame() &&
      (['', 'about:blank'].includes(frame.url()) ||
        (new URL(frame.url()).origin === url.origin && storageHelper.test(new URL(frame.url()).pathname))) &&
      url.origin === 'https://lf-zt.douyin.com' &&
      storageHelper.test(url.pathname)
    );
  }
  if (
    !main &&
    !(
      frame.parentFrame() === page.mainFrame() &&
      frame.url().startsWith('https://lf-zt.douyin.com/') &&
      storageHelper.test(new URL(frame.url()).pathname)
    )
  )
    return false;
  if (url.origin === origin && main) {
    if (assetTypes.has(type)) return method === 'GET' && !url.pathname.startsWith('/passport/');
    if (!['fetch', 'xhr'].includes(type) || request.redirectedFrom()) return false;
    if (method === 'GET' && bootstrapReads.has(url.pathname)) return true;
    return authorize(request, url, method);
  }
  return (
    method === 'GET' &&
    assetTypes.has(type) &&
    staticHosts.some((host) => url.hostname === host || url.hostname.endsWith('.' + host))
  );
}

// Only the recognized official SMS dialog exposes semantic controls. No field value is read.
function smsControls({ key, panel, command }) {
  const surface = document
    .elementsFromPoint(panel.x + panel.width / 2, panel.y + panel.height / 2)
    .find((e) => window[key]?.elements.get(e) === panel.id);
  if (!surface || !panel.challenge) return null;
  const visible = (e) =>
    e.getBoundingClientRect().width > 0 &&
    e.getBoundingClientRect().height > 0 &&
    !e.disabled &&
    getComputedStyle(e).visibility === 'visible' &&
    !e.closest('a,[contenteditable]');
  const unique = (arr) => (arr.length === 1 ? arr[0] : null);
  const code = unique(
    [...surface.querySelectorAll('input')].filter(
      (e) =>
        visible(e) &&
        ['text', 'number', 'tel'].includes(e.type) &&
        /验证码|短信码|one-time-code/i.test(
          [e.placeholder, e.autocomplete, e.getAttribute('aria-label')].join(' ')
        )
    )
  );
  const buttons = [...surface.querySelectorAll('button,[role="button"]')].filter(visible);
  const button = (pattern) => unique(buttons.filter((e) => pattern.test((e.innerText || '').trim())));
  const send = button(/^(获取验证码|发送验证码|接收短信验证码|发送短信验证|重新发送)$/);
  const submit = button(/^(确认|继续验证|完成验证)$/);
  if (!command) return { panelId: panel.id, code: !!(code && submit), send: !!send };
  if (command.panelId !== panel.id) return null;
  if (command.action === 'send' && send) {
    send.click();
    return true;
  }
  if (command.action === 'submit' && code && submit && /^\d{4,8}$/.test(command.code)) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(code, command.code);
    code.dispatchEvent(new Event('input', { bubbles: true }));
    code.dispatchEvent(new Event('change', { bubbles: true }));
    if (submit.isConnected && !submit.disabled) {
      submit.click();
      return true;
    }
  }
  return null;
}
// The official document executes fixed repository functions. No caller-supplied script or selector.
const panelScript = new Function(
  'options',
  `return (${inspectLoginPanel})(${readVerificationPanel},options)`
);
function inspectLoginState(readPage) {
  const lines = (document.body?.innerText ?? '').split(/\r?\n/);
  const refused = /^(?:(?:用户|你|您)?已(?:取消|拒绝)(?:本次)?(?:扫码|授权)?登录|登录已(?:取消|拒绝))[。！!]?$/;
  if (lines.some(line => refused.test(line.trim()))) return {phase:'refused'};
  const {phase,kind} = readPage({});
  return {phase,kind};
}
const stateScript = new Function(`return (${inspectLoginState})(${readQrPage})`);
const launchBrowser = () => chromium.launch({ headless: true, chromiumSandbox: process.platform === 'linux' });
const isolatedContext = (browser,saved) => browser.newContext({
  viewport: { width: 1000, height: 760 },
  storageState: saved || undefined,
  serviceWorkers: 'block',
  acceptDownloads: false
});

async function launchContext(saved) {
  const browser = await launchBrowser();
  try {
    const context = await isolatedContext(browser,saved);
    context.on('close', () => void browser.close().catch(() => {}));
    return context;
  } catch (error) {
    await browser.close();
    throw error;
  }
}

// Used only by the serial download-refresh queue. Never retain a context,
// page or saved profile. Keep the process only for an already waiting request.
export function createDownloadBrowser(launch = launchBrowser) {
  let current;
  async function release(keep = false) {
    if (!current) return;
    const {browser,uses} = current;
    if (keep && uses < 16 && browser.isConnected() && browser.contexts().length === 0) return;
    current = null;
    await browser.close().catch(()=>{});
  }
  async function open(saved,scope,signal) {
    signal.throwIfAborted();
    if (current && (current.scope !== scope || !current.browser.isConnected() ||
        current.browser.contexts().length > 0)) await release();
    signal.throwIfAborted();
    if (!current) current = {browser:await launch(),scope,uses:0};
    signal.throwIfAborted();
    current.uses++;
    return isolatedContext(current.browser,saved);
  }
  return {open,release};
}

export async function openOfficialProvider(
  saved,
  signal,
  { createContext = launchContext, now = Date.now, forLogin = false } = {}
) {
  let context;
  try {
    signal.throwIfAborted();
    context = await createContext(saved);
    signal.throwIfAborted();
    const page = await context.newPage();
    let key = 'cx' + randomUUID(),
      manualPanel,
      login,
      attempt,
      pendingRead,
      workPage;
    const confirmationRequests = new WeakMap();
    let startup = !forLogin,
      clicked = false;
    let startupNav;
    let openingSavedPage = !!saved && !forLogin;
    let reloadableDocument = null;
    const protocol = await context.newCDPSession(page);
    await protocol.send('Page.enable');
    const { frameTree } = await protocol.send('Page.getFrameTree');
    const mainFrameId = frameTree.frame.id;
    const navigation = () => login?.navigation ?? startupNav;
    function revokeNavigation() {
      login = null;
      startupNav = null;
      reloadableDocument = null;
      manualPanel = null;
      pendingRead = null;
    }
    const expired = () => new SourceError('SOURCE_TIMEOUT', '抖音登录页面加载超时，请刷新。');
    function authorizeNavigation(req) {
      if (workPage) {
        if (req.url() !== workPage.url || req.method() !== 'GET' || req.redirectedFrom() || workPage.request ||
            workPage.visits >= 2 || (workPage.visits && page.url() !== workPage.url)) return false;
        workPage.visits++;
        return true;
      }
      const exact = req.url() === home && req.method() === 'GET' && !req.redirectedFrom();
      if (startup) {
        startup = false;
        if (exact) startupNav = { request: req, initial: true };
        return exact;
      }
      const view = login;
      if (!view) {
        // A saved session can reload /user/self before the first DOM is ready.
        const reload = openingSavedPage && reloadableDocument === key && exact &&
          page.url() === home && !startupNav && !signal.aborted;
        reloadableDocument = null;
        if (reload) startupNav = { request: req, initial: false };
        return reload;
      }
      try {
        view.check();
        signal.throwIfAborted();
        const passive =
          view.passive &&
          view.document === key &&
          page.url() === home &&
          !clicked &&
          !view.issueRequest &&
          !manualPanel &&
          now() < view.openUntil;
        if (!exact || view.navigation || (!view.opening && !passive)) throw unsupported();
        view.passiveFrom = passive ? key : null;
        view.navigation = { request: req, initial: view.opening, confirmed: false };
        view.passive = false;
        view.opening = false;
        view.document = null;
        manualPanel = null;
        pendingRead = null;
        return true;
      } catch {
        login = null;
        manualPanel = null;
        return false;
      }
    }
    function commit(frame) {
      if (frame.parentId || frame.id !== mainFrameId) return;
      key = 'cx' + randomUUID();
      manualPanel = null;
      const nav = login?.navigation;
      reloadableDocument = openingSavedPage && startupNav?.initial && startupNav.confirmed &&
        startupNav.request.url() === home && frame.url === home ? key : null;
      startupNav = null;
      if (!nav || !nav.confirmed || frame.url !== nav.request.url()) {
        login = null;
        return;
      }
      try {
        login.check();
        signal.throwIfAborted();
        if (now() >= login.openUntil) throw expired();
      } catch {
        login = null;
        return;
      }
      login.document = key;
      login.passive = nav.initial && frame.url === home;
      login.navigation = null;
    }
    protocol.on('Page.frameNavigated', ({ frame }) => commit(frame));
    protocol.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
      if (frameId !== mainFrameId || !login) return;
      try {
        login.check();
        signal.throwIfAborted();
        if (!official(new URL(url))) throw unsupported();
      } catch {
        login = null;
        manualPanel = null;
      }
    });
    page.on('request', (req) => {
      if (!req.isNavigationRequest() || req.frame() !== page.mainFrame() || !req.redirectedFrom()) return;
      const nav = navigation();
      if (
        nav?.initial &&
        nav.redirect &&
        nav.request === req.redirectedFrom() &&
        req.method() === 'GET' &&
        req.url() === origin + '/'
      )
        nav.request = req;
      else revokeNavigation();
    });
    page.on('requestfailed', (req) => {
      if (navigation()?.request !== req) return;
      revokeNavigation();
    });
    // Chromium follows HTTP redirects natively. Check the main document response before
    // allowing the browser to issue the next request, without reissuing any request.
    protocol.on('Fetch.requestPaused', async (ev) => {
      const { requestId } = ev;
      let allow = true;
      const redirect = [301, 302, 303, 307, 308].includes(ev.responseStatusCode);
      if (redirect && (ev.resourceType !== 'Document' || ev.frameId !== mainFrameId)) allow = false;
      if (redirect && ev.resourceType === 'Document' && ev.frameId === mainFrameId) {
        const nav = navigation();
        try {
          const locations = (ev.responseHeaders || []).filter((h) => h.name.toLowerCase() === 'location');
          if (
            !nav?.initial ||
            nav.redirect ||
            nav.request.url() !== home ||
            ev.request.url !== home ||
            ev.request.method !== 'GET' ||
            locations.length !== 1 ||
            new URL(locations[0].value, home).href !== origin + '/'
          )
            throw unsupported();
          signal.throwIfAborted();
          login?.check();
          nav.redirect = true;
        } catch {
          allow = false;
          revokeNavigation();
        }
      }
      try {
        await protocol.send(
          allow ? 'Fetch.continueRequest' : 'Fetch.failRequest',
          allow ? { requestId } : { requestId, errorReason: 'Aborted' }
        );
      } catch {
        /* Closing the associated context cancels the paused browser request. */
      }
    });
    await protocol.send('Fetch.enable', {
      patterns: [
        { resourceType: 'Document', requestStage: 'Response' },
        ...['XHR','Fetch'].map(resourceType => ({ resourceType, urlPattern: origin + detailRoute + '*', requestStage: 'Response' }))
      ]
    });
    function live() {
      signal.throwIfAborted();
      if (!login || login.document !== key || !official(new URL(page.url()))) throw unsupported();
      login.check();
      return login;
    }
    async function bitmap() {
      const panel = await page.evaluate(panelScript, { key, action: 'locate' });
      if (!panel?.id || panel.challenge) return null;
      const qr = await page.evaluate(loginQrRegion, { key, panel, encode: true, maxBitmapSize: 512 });
      return qr?.png ? { png: qr.png, hash: createHash('sha256').update(qr.png).digest('hex') } : null;
    }
    async function authorize(request, url, method) {
      if (workPage) {
        if (workPage.request || page.url() !== workPage.url || method !== 'GET' || request.postData() !== null ||
            url.pathname !== detailRoute || url.href.length > 8192 || url.searchParams.getAll('aweme_id').length !== 1 ||
            url.searchParams.get('aweme_id') !== workPage.id) return false;
        const keys = [...url.searchParams.keys()];
        if (new Set(keys).size !== keys.length || keys.some(key => !workDetailFields.has(key))) return false;
        workPage.request = request;
        return true;
      }
      if (!url.pathname.startsWith('/passport/')) {
        if (!pendingRead) return false;
        const difference = pendingRead.method !== method ? '请求方法不同'
          : pendingRead.body !== request.postData() ? '请求内容不同' : readUrlDifference(pendingRead.url, url);
        if (difference) {
          if (new URL(pendingRead.url).pathname === url.pathname) pendingRead.changed = difference;
          return false;
        }
        pendingRead.stop.throwIfAborted();
        pendingRead.dispatched = true;
        pendingRead = null;
        return true;
      }
      const view = live(),
        route = url.pathname.replace(/\/$/, '');
      if (view.issueFailure) return false;
      if (route === '/passport/web/get_qrcode') {
        if (method !== 'GET' || view.issueRequest || now() >= view.openUntil) return false;
        view.issueRequest = request;
        return true;
      }
      if (method !== 'POST' || (request.postDataBuffer()?.length ?? 0) > 8192) return false;
      if (route === '/passport/web/check_qrconnect') {
        const mime = request.headers()['content-type'] || '';
        if (
          request.resourceType() !== 'xhr' ||
          !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(mime) ||
          !request.postDataBuffer()?.length ||
          !view.shown ||
          view.remaining <= 0 ||
          now() >= view.pollUntil
        )
          return false;
        const state = await page.evaluate(stateScript);
        if (['limited', 'refused', 'expired', 'verification'].includes(state.phase)) return false;
        if (!['scanned', 'connecting'].includes(state.phase) && (await bitmap())?.hash !== view.shown)
          return false;
        if (live() !== view || !view.shown || view.remaining <= 0 || now() >= view.pollUntil) return false;
        view.remaining--;
        view.confirmation ??= { kind: 'qr', until: view.pollUntil };
        confirmationRequests.set(request, view.confirmation);
        return true;
      }
      const action = view.manual;
      if (!action || now() >= action.until || !action.routes.includes(route)) return false;
      const panel = await page.evaluate(panelScript, { key, action: 'locate' });
      if (
        live() !== view ||
        view.manual !== action ||
        !panel?.challenge ||
        panel.id !== action.node ||
        now() >= action.until
      )
        return false;
      if (action.submit) {
        view.confirmation = { kind: 'sms', until: now() + 45000 };
        confirmationRequests.set(request, view.confirmation);
      }
      view.manual = null;
      return true;
    }
    page.on('response', (response) => {
      if (startupNav?.request === response.request())
        startupNav.confirmed = response.status() === 200 && response.url() === home;
      const confirmation = confirmationRequests.get(response.request());
      if (confirmation && confirmation === attempt?.confirmation) {
        if (response.status() === 200) confirmation.responded = true;
        else {
          attempt.issueFailure = response.status() === 429 ? 'limited' : 'refused';
          attempt.confirmation = null;
          attempt.shown = null;
        }
      }
      const view = login;
      if (view?.navigation?.request === response.request()) {
        view.navigation.confirmed =
          response.status() === 200 && response.url() === view.navigation.request.url();
      }
      if (view?.issueRequest !== response.request()) return;
      view.issued =
        response.status() === 200 && /^application\/json\b/i.test(response.headers()['content-type'] || '');
      if (view.issued) view.observeUntil = now() + 15000;
      if (!view.issued) {
        view.shown = null;
        view.issueFailure = response.status() === 429 ? 'limited' : 'refused';
      }
    });
    const close = () => context.close().catch(() => {});
    signal.addEventListener('abort', close, { once: true });
    context.on('close', () => signal.removeEventListener('abort', close));
    context.on('page', (other) => {
      if (other !== page) void other.close().catch(() => {});
    });
    await context.routeWebSocket('**/*', (socket) => socket.close());
    await context.route('**/*', async (route) => {
      let allowed = false;
      try {
        const req = route.request();
        if (!login?.navigation || (req.isNavigationRequest() && req.frame() === page.mainFrame()))
          allowed = await allowRequest(req, page, authorize, authorizeNavigation);
      } catch {}
      let preserveBlank = false;
      if (!allowed)
        try {
          const req = route.request(),
            frame = req.frame();
          preserveBlank =
            (req.isNavigationRequest() && frame === page.mainFrame()) ||
            (req.isNavigationRequest() &&
              frame.parentFrame() === page.mainFrame() &&
              ['', 'about:blank'].includes(frame.url()));
        } catch {}
      await (allowed ? route.fallback() : route.abort(preserveBlank ? 'aborted' : undefined)).catch(() => {});
    });
    // beginLogin starts its own navigation with the holder and reload checks in place.
    if (!forLogin) {
      try {
        await page.goto(home, { waitUntil: 'domcontentloaded', timeout: 15000 });
      } finally {
        openingSavedPage = false;
        reloadableDocument = null;
      }
    }
    async function fixed(fn, observeBootstrap = false, opening = false) {
      const initial = key,
        view = login;
      const reloaded = () =>
        observeBootstrap && view && view === login && view.passiveFrom === initial && !clicked;

      try {
        signal.throwIfAborted();
        if (!opening && !official(new URL(page.url()))) throw sourceFailure();
        if (observeBootstrap && view?.navigation && !view.navigation.initial) {
          view.check();
          if (now() >= view.openUntil) {
            login = null;
            throw expired();
          }
          return { phase: 'loading' };
        }
        const value = await abortable(fn(), AbortSignal.any([signal, AbortSignal.timeout(16000)]));
        signal.throwIfAborted();
        if (!official(new URL(page.url()))) throw sourceFailure();
        if (reloaded()) {
          view.check();
          if (now() >= view.openUntil) {
            login = null;
            throw expired();
          }
          return { phase: 'loading' };
        }
        if (!opening && (view !== login || key !== initial)) throw unsupported();
        return value;
      } catch (e) {
        if (
          reloaded() &&
          (e.code === 'MANUAL_UNAVAILABLE' || /Execution context was destroyed/.test(e.message))
        ) {
          view.check();
          if (now() >= view.openUntil) {
            login = null;
            throw expired();
          }
          return { phase: 'loading' };
        }
        if (e instanceof SourceError) throw e;
        if (e.name === 'TimeoutError')
          throw new SourceError('SOURCE_TIMEOUT', '抖音页面响应超时，请稍后重试。');
        throw sourceFailure();
      }
    }
    async function read(request, stop = signal) {
      const requestKey = 'cx' + randomUUID();
      const cancel = () => void page.evaluate((k) => window[k]?.abort(), requestKey).catch(() => {});
      stop.throwIfAborted();
      const observed = { ...request, stop };
      const route = new URL(request.url).pathname;
      const stage = route === selfRoute ? '核验抖音账号' : decoratedReads.get(route) ?? '读取抖音来源';
      pendingRead = observed;
      stop.addEventListener('abort', cancel, { once: true });
      try {
        const result = await abortable(
          fixed(() => page.evaluate(fetchInPage, { ...request, key: requestKey, preserveRetryAfter:true })),
          stop
        );
        if (result.error) {
          if (observed.changed && !observed.dispatched && result.error === 'network')
            throw new SourceError('SOURCE_REQUEST_CHANGED', stage + '时，' + observed.changed + '，NAS 已停止此次读取。');
          const reasons = {
            timeout: '等待抖音响应超时，请稍后重试。',
            cancelled: '请求已取消。',
            'page-changed': '抖音页面尚未就绪或已切换，请稍后重试。',
            'too-large': '抖音返回的数据超过单页大小限制。',
            network: '浏览器未收到完整响应，请检查 NAS 网络及抖音页面状态。'
          };
          throw new SourceError(result.error === 'timeout' ? 'SOURCE_TIMEOUT' : 'SOURCE_READ_FAILED',
            stage + '时，' + (reasons[result.error] ?? '浏览器未能完成请求。'));
        }
        if (result.status===429) {
          result.retryAfter=retryAfterSeconds(result.rateHeader);
          delete result.rateHeader;
        }
        return result;
      } catch (error) {
        stop.throwIfAborted();
        if (error.code === 'SOURCE_BROWSER')
          throw new SourceError('SOURCE_READ_FAILED', stage + '时，NAS 上的抖音页面已变化或无法执行读取。');
        throw error;
      } finally {
        pendingRead = null;
        stop.removeEventListener('abort', cancel);
      }
    }
    async function readWorkPage(id, kind, stop) {
      if (forLogin || login || workPage || pendingRead || typeof id !== 'string' || !/^\d{1,40}$/.test(id) || !['video', 'note'].includes(kind)) throw sourceFailure();
      const view = { id, visits: 0, url: origin + '/' + kind + '/' + id };
      const deadline = AbortSignal.any([signal, stop, AbortSignal.timeout(20000)]);
      const timed = () => new SourceError('SOURCE_TIMEOUT', '等待抖音原作品页面确认状态超时。');
      workPage = view;
      try {
        // The page can start its own detail request before navigation completes.
        const reply = page.waitForResponse(r => !!view.request && r.request() === view.request, { timeout: 18000 })
          .then(response => ({ response }), error => ({ error }));
        const doc = await abortable(page.goto(view.url, { waitUntil: 'commit', timeout: 16000 }), deadline);
        if (!doc || doc.url() !== view.url) throw sourceFailure();
        if (doc.status() !== 200) return { status: doc.status(), text: '', retryAfter: retryAfterSeconds(doc.headers()['retry-after']) };
        const { response, error } = await abortable(reply, deadline);
        if (error) throw error;
        if (page.url() !== view.url || response.request().redirectedFrom()) throw sourceFailure();
        const status = response.status(), headers = response.headers();
        const retryAfter = retryAfterSeconds(headers['retry-after']);
        if (status !== 200) return { status, text: '', retryAfter };
        if (!/^application\/json\b/i.test(headers['content-type'] || '') ||
            Number(headers['content-length']) > 8 * 1024 * 1024)
          throw new SourceError('SOURCE_PAGE_INVALID', '原作品页未返回有效的作品详情。');
        const bytes = await abortable(response.body(), deadline);
        if (bytes.length > 8 * 1024 * 1024 || page.url() !== view.url) throw sourceFailure();
        workPage = null;
        startup = true;
        openingSavedPage = !!saved;
        try {
          await abortable(page.goto(home, { waitUntil: 'domcontentloaded', timeout: 15000 }), deadline);
        } finally {
          openingSavedPage = false;
          reloadableDocument = null;
        }
        return { status, text: bytes.toString('utf8'), retryAfter };
      } catch (error) {
        stop.throwIfAborted();
        if (deadline.aborted || error.name === 'TimeoutError') throw timed();
        throw error;
      } finally {
        workPage = null;
      }
    }
    async function sessionKey(includeUid = true) {
      const cookies = (await context.cookies(origin)).filter(
        c => (['sessionid', 'sessionid_ss'].includes(c.name) || (includeUid && c.name === 'uid_tt')) && c.value
      );
      if (!cookies.some(c => ['sessionid', 'sessionid_ss'].includes(c.name))) return null;
      return createHash('sha256')
        .update(JSON.stringify(cookies.map(c => [c.domain, c.path, c.name, c.value]).sort()))
        .digest('hex');
    }
    async function completion(view, phase) {
      const confirmation = view.confirmation;
      if (view.issueFailure) return pollFailure(view);
      if (!confirmation) throw unsupported();
      if (phase === 'connecting') confirmation.completeUntil ??= Math.min(now() + 10000, confirmation.until);
      const key = await sessionKey(false);
      view.check();
      if (view.issueFailure) return pollFailure(view);
      if (now() >= confirmation.until) return { phase: 'expired' };
      if (confirmation.completeUntil && now() >= confirmation.completeUntil)
        throw new SourceError('SOURCE_TIMEOUT', '等待手机确认后的登录会话超时，请核验账号或刷新二维码。');
      if (confirmation === view.confirmation && confirmation.responded && key &&
          key !== view.initialKey && key !== confirmation.challengeKey)
        return { phase: 'connecting', signedIn: true };
      return { phase };
    }
    function pollFailure(view, reason = view.issueFailure) {
      view.issueFailure = reason;
      view.confirmation = null;
      view.shown = null;
      if (reason === 'limited') return { phase: 'limited' };
      throw new SourceError('SOURCE_REFUSED', '抖音未接受此次扫码登录，请检查官方登录要求。');
    }
    return {
      read,
      readWorkPage,
      sessionKey: () => fixed(sessionKey),
      async self(stop) {
        const raw = await read(apiRequest(selfRoute), stop);
        const issue = inspectSourceResponse(raw);
        if (issue.code === 'SOURCE_RATE_LIMITED')
          throw Object.assign(new SourceError(issue.code, '抖音提示访问频繁，请稍后重试。'), {
            retryAfter: issue.retryAfter
          });
        if (raw.status === 401) return null;
        if ([502, 503, 504].includes(raw.status))
          throw new SourceError('SOURCE_UPSTREAM_UNAVAILABLE', '抖音账号核验服务暂时不可用，请稍后重试。');
        if (raw.status !== 200 || issue.code)
          throw new SourceError('SOURCE_REFUSED', '抖音未确认身份，请检查官方登录或验证页面。');
        const data = parsePlatformJSON(raw.text),
          user = data?.user ?? data?.data?.user;
        const identity = {
          uid: String(user?.uid_str ?? user?.uid ?? ''),
          nickname: typeof user?.nickname === 'string' ? user.nickname.slice(0, 100) : ''
        };
        return validAccountIdentity(identity) ? identity : null;
      },
      storage: () => fixed(() => context.storageState()),
      beginLogin: (check) =>
        fixed(
          async () => {
            check();
            login = { check, opening: true, openUntil: now() + 30000, remaining: 24, initialKey: await sessionKey(false) };
            attempt = login;
            clicked = false;
            await page.goto(home, { waitUntil: 'domcontentloaded', timeout: 15000 });
            if (login?.navigation && !login.navigation.initial) login.check();
            else live();
          },
          false,
          true
        ),
      endLogin: () => {
        attempt = null;
        login = null;
        manualPanel = null;
      },
      qrShown: (token) =>
        fixed(async () => {
          const view = live();
          if (
            !view.issued ||
            (!view.pollUntil && now() >= view.observeUntil) ||
            view.token !== token ||
            !view.image ||
            (await bitmap())?.hash !== view.image ||
            live() !== view
          )
            throw unsupported();
          view.shown = view.image;
          view.pollUntil ??= now() + 45000;
          return {};
        }),
      loginView: () =>
        fixed(async () => {
          const view = live();
          if (view.issueFailure) return pollFailure(view);
          const state = await page.evaluate(stateScript);
          if (state.phase === 'refused') return pollFailure(view, 'refused');
          if (['limited', 'expired'].includes(state.phase)) {
            view.shown = null;
            view.image = null;
            view.issued = false;
            view.manual = null;
            view.confirmation = null;
            return { phase: state.phase };
          }
          const panel = await page.evaluate(panelScript, { key, action: 'locate' });
          if (state.phase === 'verification' || panel?.challenge) {
            view.passive = false;
            if (!view.challenged && view.confirmation?.kind === 'qr')
              view.confirmation.challengeKey = await sessionKey(false);
            view.challenged = true;
            view.shown = null;
            view.image = null;
            const manual = panel?.challenge ? await page.evaluate(smsControls, { key, panel }) : null;
            if (manual && (manual.code || manual.send)) {
              if (manualPanel?.node !== panel.id || manualPanel.key !== key)
                manualPanel = { node: panel.id, key, token: randomUUID() };
              return { phase: 'verification', manual: { ...manual, panelId: manualPanel.token } };
            }
            manualPanel = null;
            return { phase: 'verification', manual: null };
          }
          manualPanel = null;
          if (['scanned', 'connecting'].includes(state.phase)) {
            if (view.confirmation) return completion(view, state.phase);
            if (now() >= (view.pollUntil ?? view.openUntil)) throw expired();
            return { phase: state.phase };
          }
          const unread = () => view.issued && !view.pollUntil && now() >= view.observeUntil;
          const unpainted = () => new SourceError('SOURCE_TIMEOUT', '抖音二维码未能显示，请刷新。');
          if (panel?.id && view.issued) {
            if (unread()) throw unpainted();
            if (view.pollUntil && now() >= view.pollUntil) return { phase: 'expired' };
            const qr = await bitmap();
            if (qr && live() === view) {
              if (view.image !== qr.hash) {
                view.confirmation = null;
                view.image = qr.hash;
                view.shown = null;
                view.token = randomUUID();
              }
              if (view.confirmation) {
                const result = await completion(view, view.remaining ? 'ready' : 'connecting');
                if (result.phase !== 'ready') return result;
              }
              if (!view.remaining) return { phase: 'expired' };
              return { phase: 'ready', image: 'data:image/png;base64,' + qr.png, imageToken: view.token };
            }
          }
          if (view.confirmation && !panel?.id) return completion(view, 'connecting');
          if (panel?.loginEntry === 'ready' && !clicked) {
            if (live() !== view) throw unsupported();
            clicked = true;
            view.passive = false;
            const result = await page.evaluate(panelScript, { key, action: 'open' });
            clicked = result?.loginEntry === 'clicked';
          } else if (
            !view.issueRequest && !view.challenged && !panel?.id &&
            (await context.cookies(origin)).some(
              (c) => ['sessionid', 'sessionid_ss'].includes(c.name) && c.value
            )
          ) {
            return { phase: 'connecting', signedIn: true };
          }
          if (unread()) throw unpainted();
          if (!view.issued && now() >= view.openUntil)
            throw new SourceError('SOURCE_TIMEOUT', '等待抖音二维码超时，请刷新。');
          return { phase: 'loading' };
        }, true).catch(error => {
          // An official poll can complete just as the old QR document is revoked.
          // Only inspect status and cookies here. All document and passport grants stay revoked.
          const view = attempt;
          if (error.code !== 'MANUAL_UNAVAILABLE' || login || !view) throw error;
          view.check();
          if (view.issueFailure) return pollFailure(view);
          if (!view.confirmation) throw error;
          return fixed(async () => {
            const state = await page.evaluate(stateScript);
            const panel = await page.evaluate(panelScript, { key, action: 'locate' });
            if (state.phase === 'refused') return pollFailure(view, 'refused');
            if (state.phase === 'verification' || panel?.challenge) return { phase: 'verification', manual: null };
            if (['limited', 'expired'].includes(state.phase)) return { phase: state.phase };
            return completion(view, 'connecting');
          });
        }),
      manual: (command) =>
        fixed(async () => {
          if (
            !command ||
            !['submit', 'send'].includes(command.action) ||
            !manualPanel ||
            command.panelId !== manualPanel.token ||
            Object.keys(command).some((k) => !['panelId', 'action', 'code'].includes(k)) ||
            (command.action === 'submit' &&
              (typeof command.code !== 'string' || !/^\d{4,8}$/.test(command.code)))
          )
            throw unsupported();
          const panel = await page.evaluate(panelScript, { key, action: 'locate' });
          const approved = manualPanel;
          const view = live();
          if (!approved || !panel?.challenge || panel.id !== approved.node || key !== approved.key)
            throw unsupported();
          view.manual = {
            node: approved.node,
            submit: command.action === 'submit',
            until: now() + 3000,
            routes:
              command.action === 'send'
                ? ['/passport/web/send_code']
                : ['/passport/web/validate_code', '/passport/web/verify', '/passport/web/sms_login']
          };
          manualPanel = null;
          try {
            if (
              !(await page.evaluate(smsControls, { key, panel, command: { ...command, panelId: panel.id } }))
            )
              throw unsupported();
          } catch (error) {
            view.manual = null;
            throw error;
          }
        }),
      close
    };
  } catch (e) {
    await context?.close().catch(() => {});
    if (e.name === 'TimeoutError') throw new SourceError('SOURCE_TIMEOUT', '抖音登录页面加载超时。');
    throw sourceFailure();
  }
}
