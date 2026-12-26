'use strict';

/**
 * 浏览器自动化工具（Chrome DevTools Protocol，零依赖）。
 *
 * 驱动本机已装的 Chrome/Edge/Chromium：自动探测常见安装路径，
 * MOYU_BROWSER_PATH 可覆盖；独立 user-data-dir 在 DATA_ROOT/browser-profile，
 * 与用户日常浏览器 profile 隔离（不读其 cookie/历史）。
 * 默认 headless，MOYU_BROWSER_HEADLESS=0 可看窗口。
 *
 * 安全模型：
 *  - 导航 SSRF 防护：http/https、拒绝凭据 URL、拒绝私网/loopback/
 *    link-local（含 DNS 解析后校验），与 web.fetch 同标准；
 *    MOYU_BROWSER_ALLOW_LOCAL=1 显式放行本地站点（本地开发/测试）。
 *  - browser.click / browser.type 为副作用工具，requiresApproval，
 *    批准绑定具体动作 digest；密码字段拒绝输入（不代填凭据）。
 *  - 不提供 browser.eval：任意 JS 执行面太宽，snapshot/click/type 足够。
 *  - CDP 只连本机回环调试端口（--remote-debugging-port=0 随机端口，
 *    地址从浏览器 stderr 读取），不对外监听固定端口。
 *
 * 运行时：CDP 传输用 Node 内置全局 WebSocket（Node >= 22）。
 * Node 18/20 无全局 WebSocket 时工具明确报错并提示升级；
 * ctx.browserWebSocketImpl / MOYU_BROWSER_WS 可注入实现（测试用）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const dns = require('dns');
const { spawn } = require('child_process');
const { DATA_ROOT, dataPath } = require('./paths');
const { isPrivateIp } = require('./workspace-tools');

class BrowserError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'BROWSER_ERROR';
    this.retryable = false;
  }
}

// ---------- 浏览器探测 ----------
function candidatePaths(env = process.env, platform = process.platform) {
  const out = [];
  if (env.MOYU_BROWSER_PATH) out.push(env.MOYU_BROWSER_PATH);
  if (platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = env.LOCALAPPDATA || '';
    out.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (platform === 'darwin') {
    out.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    out.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium', '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge', '/snap/bin/chromium',
    );
    // Playwright 缓存（开发/CI 环境常见）
    const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
    try {
      for (const dir of fs.readdirSync(cache).sort().reverse()) {
        out.push(
          path.join(cache, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
          path.join(cache, dir, 'chrome-linux', 'chrome'),
        );
      }
    } catch (_) { /* 无缓存目录 */ }
  }
  return out.filter(Boolean);
}

function detectBrowserPath(env = process.env, platform = process.platform, exists = fs.existsSync) {
  for (const candidate of candidatePaths(env, platform)) {
    try { if (exists(candidate)) return candidate; } catch (_) { /* 继续 */ }
  }
  return null;
}

// ---------- SSRF 校验（与 web.fetch 同标准，允许 http） ----------
async function assertBrowserUrl(rawUrl, { lookupImpl, allowLocal } = {}) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch (_) {
    throw new BrowserError('browser.open URL 不合法', 'BROWSER_URL_INVALID');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new BrowserError('browser.open 只允许 http/https', 'BROWSER_URL_INVALID');
  }
  if (url.username || url.password) {
    throw new BrowserError('browser.open URL 不能包含凭据', 'BROWSER_URL_INVALID');
  }
  if (allowLocal || process.env.MOYU_BROWSER_ALLOW_LOCAL === '1') return url;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new BrowserError(`browser.open 拒绝本地主机名：${host}（本地站点请设 MOYU_BROWSER_ALLOW_LOCAL=1）`, 'BROWSER_SSRF_DENIED');
  }
  if (/^[\d.]+$/.test(host) || host.includes(':')) {
    if (isPrivateIp(host)) {
      throw new BrowserError(`browser.open 拒绝私网/loopback 地址：${host}（本地站点请设 MOYU_BROWSER_ALLOW_LOCAL=1）`, 'BROWSER_SSRF_DENIED');
    }
    return url;
  }
  const lookup = lookupImpl || ((h) => dns.promises.lookup(h, { all: true }));
  let records;
  try { records = await lookup(host); } catch (e) {
    throw new BrowserError(`browser.open DNS 解析失败：${host}（${e.message}）`, 'BROWSER_DNS_FAILED');
  }
  const addrs = (Array.isArray(records) ? records : [records]).map((r) => r.address || r);
  if (!addrs.length || addrs.some((a) => isPrivateIp(a))) {
    throw new BrowserError(`browser.open 拒绝解析到私网的域名：${host}`, 'BROWSER_SSRF_DENIED');
  }
  return url;
}

// ---------- CDP 客户端 ----------
class CdpClient {
  constructor(wsUrl, { WebSocketImpl, timeoutMs = 15000 } = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl || globalThis.WebSocket;
    this.timeoutMs = timeoutMs;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
    this.closed = false;
  }

  connect() {
    if (!this.WebSocketImpl) {
      return Promise.reject(new BrowserError(
        '当前 Node 无内置 WebSocket（需 Node >= 22）才能驱动浏览器；请升级 Node，或注入 MOYU_BROWSER_WS 实现',
        'BROWSER_WS_UNAVAILABLE',
      ));
    }
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new BrowserError('CDP 连接超时', 'BROWSER_TIMEOUT')), this.timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(this); }, { once: true });
      ws.addEventListener('error', (e) => {
        clearTimeout(timer);
        reject(new BrowserError('CDP 连接失败：' + (e.message || 'websocket error'), 'BROWSER_CLOSED'));
      }, { once: true });
      ws.addEventListener('message', (ev) => this._onMessage(ev.data));
      ws.addEventListener('close', () => this._onClose());
    });
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch (_) { return; }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new BrowserError(`CDP ${msg.error.message || 'error'}`, 'BROWSER_CDP_ERROR'));
      else resolve(msg.result || {});
      return;
    }
    if (msg.method && this.listeners.has(msg.method)) {
      for (const fn of [...this.listeners.get(msg.method)]) {
        try { fn(msg.params || {}, msg.sessionId); } catch (_) { /* 监听器错误不影响协议 */ }
      }
    }
  }

  _onClose() {
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new BrowserError('浏览器连接已关闭（页面/浏览器崩溃或被关闭）', 'BROWSER_CLOSED'));
    }
    this.pending.clear();
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  send(method, params = {}, { sessionId, timeoutMs, signal } = {}) {
    if (!this.ws || this.closed) {
      return Promise.reject(new BrowserError('浏览器连接已关闭', 'BROWSER_CLOSED'));
    }
    const id = ++this.seq;
    const limit = timeoutMs || this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserError(`CDP ${method} 超时（${limit}ms）`, 'BROWSER_TIMEOUT'));
      }, limit);
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        const e = new Error('运行已取消'); e.code = 'CANCELLED'; e.retryable = false;
        reject(e);
      };
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, {
        timer,
        resolve: (v) => { if (signal) signal.removeEventListener('abort', onAbort); resolve(v); },
        reject: (e) => { if (signal) signal.removeEventListener('abort', onAbort); reject(e); },
      });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try { this.ws && this.ws.close(); } catch (_) { /* 已关闭 */ }
    this._onClose();
  }
}

// ---------- 会话单例 ----------
let session = null; // {proc, cdp, sessionId, targetId, elements, browserPath}

function resetSession() {
  if (session) {
    try { session.cdp && session.cdp.close(); } catch (_) {}
    try { session.proc && session.proc.kill(); } catch (_) {}
  }
  session = null;
}

async function launchBrowser(ctx) {
  const browserPath = (ctx && ctx.browserPath) || detectBrowserPath();
  if (!browserPath) {
    throw new BrowserError(
      '未找到本机 Chrome/Edge/Chromium。请安装 Chrome，或用 MOYU_BROWSER_PATH 指定浏览器可执行文件路径',
      'BROWSER_NOT_FOUND',
    );
  }
  const profileDir = (ctx && ctx.browserProfileDir) || dataPath('browser-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const headless = process.env.MOYU_BROWSER_HEADLESS !== '0';
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-dev-shm-usage',
  ];
  if (headless) args.push('--headless=new');
  if (process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)) args.push('--no-sandbox');
  args.push('about:blank');
  const proc = spawn(browserPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new BrowserError('浏览器启动超时（未等到 DevTools 地址）', 'BROWSER_TIMEOUT')), 20000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(new BrowserError('浏览器启动失败：' + e.message, 'BROWSER_LAUNCH_FAILED')); });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new BrowserError(`浏览器启动后退出（code=${code}）：${buf.slice(-300)}`, 'BROWSER_LAUNCH_FAILED'));
    });
  }).catch((e) => { try { proc.kill(); } catch (_) {} throw e; });

  const WebSocketImpl = (ctx && ctx.browserWebSocketImpl)
    || (process.env.MOYU_BROWSER_WS ? require(process.env.MOYU_BROWSER_WS) : undefined);
  const cdp = new CdpClient(wsUrl, { WebSocketImpl });
  await cdp.connect();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, { sessionId });
  await cdp.send('Runtime.enable', {}, { sessionId });
  const s = { proc, cdp, sessionId, targetId, elements: [], browserPath };
  proc.on('exit', () => { if (session === s) session = null; });
  return s;
}

async function ensureSession(ctx) {
  if (session && !session.cdp.closed) return session;
  session = await launchBrowser(ctx);
  return session;
}

/** 执行浏览器操作；连接已死时清会话重试一次（崩溃恢复）。 */
async function withSession(ctx, fn) {
  try {
    return await fn(await ensureSession(ctx));
  } catch (e) {
    if (e && e.code === 'BROWSER_CLOSED') {
      resetSession();
      return fn(await ensureSession(ctx));
    }
    throw e;
  }
}

async function evaluate(s, expression, { signal, timeoutMs } = {}) {
  const r = await s.cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  }, { sessionId: s.sessionId, signal, timeoutMs });
  if (r.exceptionDetails) {
    const text = r.exceptionDetails.exception?.description || r.exceptionDetails.text || '页面 JS 异常';
    throw new BrowserError('页面执行失败：' + String(text).slice(0, 300), 'BROWSER_PAGE_ERROR');
  }
  return r.result ? r.result.value : undefined;
}

async function waitReady(s, { signal, timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) {
      const e = new Error('运行已取消'); e.code = 'CANCELLED'; e.retryable = false; throw e;
    }
    try {
      const state = await evaluate(s, 'document.readyState', { signal, timeoutMs: 3000 });
      if (state === 'complete' || state === 'interactive') return state;
    } catch (_) { /* 导航中上下文销毁，继续等 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return 'timeout';
}

const SNAPSHOT_EXPR = `(() => {
  const els = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"]')];
  const visible = els.filter((el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  }).slice(0, 100);
  const elements = visible.map((el, i) => {
    el.setAttribute('data-moyu-idx', String(i));
    return {
      index: i,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || undefined,
      text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 120),
      placeholder: el.getAttribute('placeholder') || undefined,
      href: el.href || undefined,
    };
  });
  return {
    url: location.href, title: document.title,
    text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 6000),
    elements,
  };
})()`;

function targetExpr(args) {
  if (Number.isInteger(args.index)) {
    return `document.querySelector('[data-moyu-idx="${args.index}"]')`;
  }
  if (args.selector) return `document.querySelector(${JSON.stringify(String(args.selector).slice(0, 500))})`;
  throw new BrowserError('需要 index（来自 browser.snapshot 编号）或 selector', 'BROWSER_TARGET_REQUIRED');
}

const STR = (maxLength) => ({ type: 'string', maxLength });
const TARGET_PROPS = {
  index: { type: 'integer', minimum: 0, maximum: 999 },
  selector: STR(500),
};

const tools = {
  'browser.open': {
    name: 'browser.open', kind: 'browser', source: 'browser',
    desc: '用本机浏览器打开网页（CDP 驱动 Chrome/Edge；SSRF 防护拒绝私网/loopback）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['url'],
      properties: { url: STR(2000) },
    },
    output: '{url, title, readyState}',
    risk: 'external', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 30000,
    async run(provider, args, ctx, { signal } = {}) {
      const url = await assertBrowserUrl(args.url, { lookupImpl: ctx && ctx.lookupImpl });
      return withSession(ctx, async (s) => {
        const nav = await s.cdp.send('Page.navigate', { url: url.toString() },
          { sessionId: s.sessionId, signal, timeoutMs: 20000 });
        if (nav.errorText) throw new BrowserError('导航失败：' + nav.errorText, 'BROWSER_NAV_FAILED');
        const readyState = await waitReady(s, { signal });
        s.elements = [];
        const info = await evaluate(s, '({url: location.href, title: document.title})', { signal });
        return { ...info, readyState, browser: path.basename(s.browserPath) };
      });
    },
  },
  'browser.snapshot': {
    name: 'browser.snapshot', kind: 'browser', source: 'browser',
    desc: '获取当前页面快照：标题/URL/可见文本摘要/可交互元素清单（带编号，供 click/type）',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    output: '{url, title, text, elements:[{index,tag,type?,text,placeholder?,href?}]}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 20000,
    async run(provider, args, ctx, { signal } = {}) {
      return withSession(ctx, async (s) => {
        const snap = await evaluate(s, SNAPSHOT_EXPR, { signal });
        s.elements = snap.elements || [];
        return snap;
      });
    },
  },
  'browser.click': {
    name: 'browser.click', kind: 'browser', source: 'browser',
    desc: '点击页面元素（index 来自 snapshot 编号，或 selector；副作用，需审批）',
    inputSchema: {
      type: 'object', additionalProperties: false, properties: { ...TARGET_PROPS },
    },
    output: '{clicked:true, url, title}',
    risk: 'write', sideEffect: true, idempotent: false, requiresApproval: true, timeoutMs: 20000,
    async run(provider, args, ctx, { signal } = {}) {
      const target = targetExpr(args);
      return withSession(ctx, async (s) => {
        const ok = await evaluate(s, `(() => {
          const el = ${target};
          if (!el) return false;
          el.scrollIntoView({ block: 'center' });
          el.click();
          return true;
        })()`, { signal });
        if (!ok) throw new BrowserError('元素未找到（先 browser.snapshot 刷新编号）', 'BROWSER_ELEMENT_NOT_FOUND');
        await new Promise((r) => setTimeout(r, 600));
        await waitReady(s, { signal, timeoutMs: 8000 });
        const info = await evaluate(s, '({url: location.href, title: document.title})', { signal });
        return { clicked: true, ...info };
      });
    },
  },
  'browser.type': {
    name: 'browser.type', kind: 'browser', source: 'browser',
    desc: '向输入框填入文本（index/selector；副作用，需审批；密码字段拒绝）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['text'],
      properties: { ...TARGET_PROPS, text: STR(4000), submit: { type: 'boolean' } },
    },
    output: '{typed:true, url, title}',
    risk: 'write', sideEffect: true, idempotent: false, requiresApproval: true, timeoutMs: 20000,
    async run(provider, args, ctx, { signal } = {}) {
      const target = targetExpr(args);
      const text = String(args.text ?? '');
      return withSession(ctx, async (s) => {
        const result = await evaluate(s, `(() => {
          const el = ${target};
          if (!el) return 'not-found';
          if ((el.getAttribute('type') || '').toLowerCase() === 'password') return 'password';
          el.scrollIntoView({ block: 'center' });
          el.focus();
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, ${JSON.stringify(text)}); else el.value = ${JSON.stringify(text)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return 'ok';
        })()`, { signal });
        if (result === 'not-found') throw new BrowserError('输入框未找到（先 browser.snapshot 刷新编号）', 'BROWSER_ELEMENT_NOT_FOUND');
        if (result === 'password') {
          throw new BrowserError('密码字段拒绝代填：请用户本人在浏览器中输入凭据', 'BROWSER_PASSWORD_DENIED');
        }
        if (args.submit) {
          await s.cdp.send('Input.dispatchKeyEvent', {
            type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
          }, { sessionId: s.sessionId, signal });
          await s.cdp.send('Input.dispatchKeyEvent', {
            type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
          }, { sessionId: s.sessionId, signal });
          await new Promise((r) => setTimeout(r, 600));
          await waitReady(s, { signal, timeoutMs: 8000 });
        }
        const info = await evaluate(s, '({url: location.href, title: document.title})', { signal });
        return { typed: true, submitted: args.submit === true, ...info };
      });
    },
  },
  'browser.screenshot': {
    name: 'browser.screenshot', kind: 'browser', source: 'browser',
    desc: '截取当前页面 PNG，保存到数据目录 screenshots/ 并返回路径',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    output: '{path, bytes, url, title}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 20000,
    async run(provider, args, ctx, { signal } = {}) {
      return withSession(ctx, async (s) => {
        const shot = await s.cdp.send('Page.captureScreenshot', { format: 'png' },
          { sessionId: s.sessionId, signal, timeoutMs: 15000 });
        const dir = dataPath('screenshots');
        fs.mkdirSync(dir, { recursive: true });
        const name = `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
        const file = path.join(dir, name);
        const buf = Buffer.from(shot.data || '', 'base64');
        fs.writeFileSync(file, buf);
        const info = await evaluate(s, '({url: location.href, title: document.title})', { signal });
        return { path: path.join('screenshots', name), bytes: buf.length, ...info };
      });
    },
  },
  'browser.close': {
    name: 'browser.close', kind: 'browser', source: 'browser',
    desc: '关闭 agent 浏览器会话（下次 browser.open 重新启动）',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    output: '{closed:true}',
    risk: 'write', sideEffect: true, idempotent: true, requiresApproval: false, timeoutMs: 10000,
    async run() {
      const had = Boolean(session);
      resetSession();
      return { closed: true, wasOpen: had };
    },
  },
};

module.exports = {
  tools, CdpClient, BrowserError,
  detectBrowserPath, candidatePaths, assertBrowserUrl,
  _resetSession: resetSession,
};
