'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ollama = require('../lib/ollama');
const models = require('../lib/models');
const browserTools = require('../lib/browser-tools');
const registry = require('../lib/registry');

// ---------- Ollama ----------
test('ollama 预设：固定回环端点、无 key、本地标注', () => {
  const preset = models.listPresets().find((m) => m.id === 'ollama');
  assert.ok(preset);
  assert.equal(preset.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(preset.local, true);
  assert.equal(preset.noKey, true);
  // 调用方传 baseUrl 不能改址（内置预设固定端点，防 key/数据外泄）
  const provider = models.makeProvider({ preset: 'ollama', baseUrl: 'https://evil.example.com/v1', model: 'qwen2.5:7b' });
  assert.equal(provider.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(provider.mock, false);
});

test('ollama 探测：可用时列模型，不可用时给安装提示不抛错', async () => {
  const okFetch = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ models: [{ name: 'qwen2.5:7b', size: 4700000000 }, { name: 'deepseek-r1:7b' }] }),
  });
  const ok = await ollama.probeOllama({ fetchImpl: okFetch });
  assert.equal(ok.available, true);
  assert.deepEqual(ok.models.map((m) => m.name), ['qwen2.5:7b', 'deepseek-r1:7b']);

  const downFetch = async () => { throw new Error('connect ECONNREFUSED'); };
  const down = await ollama.probeOllama({ fetchImpl: downFetch });
  assert.equal(down.available, false);
  assert.match(down.installHint, /ollama\.com/);

  // MOYU_OLLAMA_URL 非回环时回退默认，防被当转发通道
  assert.equal(ollama.ollamaBase({ MOYU_OLLAMA_URL: 'https://evil.example.com' }), ollama.DEFAULT_BASE);
  assert.equal(ollama.ollamaBase({ MOYU_OLLAMA_URL: 'http://127.0.0.1:9999' }), 'http://127.0.0.1:9999');
});

test('ollama 向量与余弦', async () => {
  const fetchImpl = async (url, opts) => {
    assert.match(url, /\/api\/embeddings$/);
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'nomic-embed-text');
    return { ok: true, status: 200, text: async () => JSON.stringify({ embedding: [1, 0, 0] }) };
  };
  const vec = await ollama.embedText('你好', { model: 'nomic-embed-text', fetchImpl });
  assert.deepEqual(vec, [1, 0, 0]);
  assert.equal(ollama.cosine([1, 0], [1, 0]), 1);
  assert.equal(ollama.cosine([1, 0], [0, 1]), 0);
  assert.equal(ollama.cosine([1], [1, 0]), 0);
});

test('记忆向量检索：融合排序，未启用/失败回退关键词', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moyu-mem-'));
  const prevFile = process.env.MOYU_MEMORY_FILE;
  const prevModel = process.env.MOYU_EMBED_MODEL;
  process.env.MOYU_MEMORY_FILE = path.join(dir, 'memory.json');
  delete process.env.MOYU_EMBED_MODEL;
  delete require.cache[require.resolve('../lib/memory')];
  const memory = require('../lib/memory');
  try {
    memory.add({ kind: 'fact', text: '用户喜欢喝美式咖啡', tags: ['饮食'] });
    memory.add({ kind: 'fact', text: '项目用 Node 零依赖实现', tags: ['技术'] });
    // 未启用向量：关键词检索
    const kw = await memory.searchSmart('咖啡');
    assert.equal(kw[0].text, '用户喜欢喝美式咖啡');
    // 注入假向量：语义相近但无关键词命中也能召回
    const embedImpl = async (text) => (/咖啡|饮品|喝/.test(text) ? [1, 0] : [0, 1]);
    const smart = await memory.searchSmart('想喝点饮品', {}, { embedImpl });
    assert.equal(smart[0].text, '用户喜欢喝美式咖啡');
    // 向量服务失败：静默回退关键词
    const fallback = await memory.searchSmart('咖啡', {}, {
      embedImpl: async () => { throw new Error('ollama down'); },
    });
    assert.equal(fallback[0].text, '用户喜欢喝美式咖啡');
    assert.equal(memory.describe().embedding.enabled, false);
  } finally {
    if (prevFile === undefined) delete process.env.MOYU_MEMORY_FILE; else process.env.MOYU_MEMORY_FILE = prevFile;
    if (prevModel === undefined) delete process.env.MOYU_EMBED_MODEL; else process.env.MOYU_EMBED_MODEL = prevModel;
    delete require.cache[require.resolve('../lib/memory')];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 浏览器工具 ----------
test('browser 工具注册与审批契约', () => {
  const tools = registry.buildTools();
  for (const name of ['browser.open', 'browser.snapshot', 'browser.click', 'browser.type', 'browser.screenshot', 'browser.close']) {
    assert.ok(tools[name], name + ' 已注册');
    assert.equal(tools[name].source, 'browser');
  }
  assert.equal(tools['browser.click'].requiresApproval, true);
  assert.equal(tools['browser.type'].requiresApproval, true);
  assert.equal(tools['browser.open'].requiresApproval, false);
  assert.equal(tools['browser.eval'], undefined, '不提供任意 JS 执行');
  assert.ok(registry.loopToolNames(tools).includes('browser.open'), 'loop 可用');
});

test('browser.open SSRF：私网/loopback/凭据拒绝，本地放行需显式开关', async () => {
  const prev = process.env.MOYU_BROWSER_ALLOW_LOCAL;
  delete process.env.MOYU_BROWSER_ALLOW_LOCAL;
  try {
    await assert.rejects(() => browserTools.assertBrowserUrl('http://127.0.0.1:3080/'), /拒绝/);
    await assert.rejects(() => browserTools.assertBrowserUrl('http://192.168.1.1/'), /拒绝/);
    await assert.rejects(() => browserTools.assertBrowserUrl('http://localhost/'), /拒绝/);
    await assert.rejects(() => browserTools.assertBrowserUrl('https://user:pass@example.com/'), /凭据/);
    await assert.rejects(() => browserTools.assertBrowserUrl('file:///etc/passwd'), /http/);
    await assert.rejects(
      () => browserTools.assertBrowserUrl('https://rebind.example.com/', {
        lookupImpl: async () => [{ address: '10.0.0.5' }],
      }),
      /私网/,
    );
    const ok = await browserTools.assertBrowserUrl('https://example.com/', {
      lookupImpl: async () => [{ address: '93.184.216.34' }],
    });
    assert.equal(ok.hostname, 'example.com');
    process.env.MOYU_BROWSER_ALLOW_LOCAL = '1';
    const local = await browserTools.assertBrowserUrl('http://127.0.0.1:9999/');
    assert.equal(local.hostname, '127.0.0.1');
  } finally {
    if (prev === undefined) delete process.env.MOYU_BROWSER_ALLOW_LOCAL;
    else process.env.MOYU_BROWSER_ALLOW_LOCAL = prev;
  }
});

test('浏览器探测：MOYU_BROWSER_PATH 优先', () => {
  const found = browserTools.detectBrowserPath(
    { MOYU_BROWSER_PATH: '/opt/chrome/chrome' }, 'linux',
    (p) => p === '/opt/chrome/chrome',
  );
  assert.equal(found, '/opt/chrome/chrome');
  assert.equal(browserTools.detectBrowserPath({}, 'linux', () => false), null);
});

test('CDP 客户端：消息匹配、事件、超时、关闭拒绝', async () => {
  class FakeWS {
    constructor() { this.handlers = {}; }
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
    emit(type, ev) { for (const fn of this.handlers[type] || []) fn(ev); }
    send(data) {
      const msg = JSON.parse(data);
      if (msg.method === 'Slow.method') return; // 永不回复 → 超时
      setImmediate(() => {
        this.emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired', params: {}, sessionId: msg.sessionId }) });
        this.emit('message', { data: JSON.stringify({ id: msg.id, result: { echo: msg.method }, sessionId: msg.sessionId }) });
      });
    }
    close() { this.emit('close', {}); }
  }
  const client = new browserTools.CdpClient('ws://127.0.0.1:1/devtools', { WebSocketImpl: FakeWS, timeoutMs: 500 });
  const connecting = client.connect();
  client.ws.emit('open', {});
  await connecting;
  let eventSeen = false;
  client.on('Page.loadEventFired', () => { eventSeen = true; });
  const r = await client.send('Page.enable', {}, { sessionId: 's1' });
  assert.equal(r.echo, 'Page.enable');
  assert.equal(eventSeen, true);
  await assert.rejects(() => client.send('Slow.method', {}, { timeoutMs: 50 }), /超时/);
  client.close();
  await assert.rejects(() => client.send('Page.enable'), /已关闭/);
});

test('CDP 无 WebSocket 时明确报错提示升级 Node', async () => {
  const client = new browserTools.CdpClient('ws://127.0.0.1:1/x', { WebSocketImpl: null });
  client.WebSocketImpl = null;
  await assert.rejects(() => client.connect(), /Node >= 22/);
});

const browserPath = browserTools.detectBrowserPath();
// CI 的 Chrome 环境不稳定（冒烟曾挂起数分钟），默认跳过真实浏览器冒烟；MOYU_BROWSER_SMOKE=1 可强制开启
const canRealBrowser = Boolean(browserPath && globalThis.WebSocket && (!process.env.CI || process.env.MOYU_BROWSER_SMOKE === '1'));
test('真实浏览器冒烟：open/snapshot/type/click/screenshot/密码拒绝', {
  skip: canRealBrowser ? false : '本机无 Chrome/Chromium、Node 无内置 WebSocket，或 CI 默认跳过（MOYU_BROWSER_SMOKE=1 开启）',
  timeout: 60000, // 防浏览器/子进程异常时整套测试挂起（CI 曾挂 9 分钟）
}, async () => {
  const page = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>冒烟页</title>
      <h1>你好浏览器</h1>
      <input id="q" placeholder="搜索词">
      <input id="pw" type="password">
      <button id="go" onclick="document.title='已点击';document.body.insertAdjacentHTML('beforeend','<p id=done>点击完成</p>')">搜索</button>`);
  });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  const prevAllow = process.env.MOYU_BROWSER_ALLOW_LOCAL;
  process.env.MOYU_BROWSER_ALLOW_LOCAL = '1';
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moyu-browser-'));
  const ctx = { browserProfileDir: profileDir };
  let shotPath = null;
  try {
    const tools = browserTools.tools;
    const opened = await tools['browser.open'].run(null, { url: `http://127.0.0.1:${page.address().port}/` }, ctx, {});
    assert.equal(opened.title, '冒烟页');
    const snap = await tools['browser.snapshot'].run(null, {}, ctx, {});
    assert.match(snap.text, /你好浏览器/);
    const input = snap.elements.find((e) => e.placeholder === '搜索词');
    const button = snap.elements.find((e) => e.tag === 'button');
    const password = snap.elements.find((e) => e.type === 'password');
    assert.ok(input && button && password, JSON.stringify(snap.elements));
    const typed = await tools['browser.type'].run(null, { index: input.index, text: '摸鱼' }, ctx, {});
    assert.equal(typed.typed, true);
    await assert.rejects(
      () => tools['browser.type'].run(null, { index: password.index, text: 'secret' }, ctx, {}),
      /密码字段拒绝/,
    );
    const clicked = await tools['browser.click'].run(null, { index: button.index }, ctx, {});
    assert.equal(clicked.title, '已点击');
    const shot = await tools['browser.screenshot'].run(null, {}, ctx, {});
    assert.ok(shot.bytes > 1000);
    shotPath = path.join(__dirname, '..', shot.path);
    assert.ok(fs.existsSync(shotPath));
    const closed = await tools['browser.close'].run(null, {}, ctx, {});
    assert.equal(closed.closed, true);
  } finally {
    // 先等 Chrome 进程真正退出再删 profile，否则子进程仍写文件 → ENOTEMPTY
    await browserTools._resetSession();
    if (prevAllow === undefined) delete process.env.MOYU_BROWSER_ALLOW_LOCAL;
    else process.env.MOYU_BROWSER_ALLOW_LOCAL = prevAllow;
    const rmOpts = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };
    try { if (shotPath) fs.rmSync(shotPath, rmOpts); } catch (_) { /* 清理失败不掩盖测试结果 */ }
    try { fs.rmSync(profileDir, rmOpts); } catch (e) {
      console.error('profile 清理失败（忽略）：' + e.message);
    }
    if (typeof page.closeAllConnections === 'function') page.closeAllConnections();
    await Promise.race([
      new Promise((r) => page.close(() => r())),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
  }
});

// ---------- 桌面壳 / server.start ----------
// 注意：本测试在 test runner 子进程内启动服务，必须做到零 stdout 输出、
// 零悬挂句柄。node 18/20 的 test runner 靠子进程 stdout 回传 v8 序列化
// 结果，服务启动日志的 console.log 突发输出会破坏 IPC 分帧，表现为文件级
// "Unable to deserialize cloned data" 失败；undici fetch 的 keep-alive
// 连接还会让 server.close() 在 node 18 上等满 5s keepAliveTimeout。
test('server.start 可编程启动（桌面壳内嵌）', async () => {
  const { start } = require('../server');
  const logs = [];
  const svc = await start({
    port: 0, host: '127.0.0.1', open: false,
    log: (line) => logs.push(String(line)),
    processHandlers: false,
  });
  try {
    assert.ok(svc.port > 0);
    assert.ok(logs.some((l) => l.includes(svc.url)), '启动日志经注入 logger 输出，不写 stdout');
    const { status, body } = await new Promise((resolve, reject) => {
      const req = http.get(svc.url + '/', { agent: false, headers: { Connection: 'close' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('请求超时')));
    });
    assert.equal(status, 200);
    assert.match(body, /摸鱼/);
  } finally {
    if (typeof svc.server.closeAllConnections === 'function') svc.server.closeAllConnections();
    await new Promise((r) => svc.server.close(() => r()));
  }
});

test('desktop/main.js 与打包配置合法', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
  assert.match(main, /contextIsolation: true/);
  assert.match(main, /nodeIntegration: false/);
  assert.match(main, /requestSingleInstanceLock/);
  assert.match(main, /setWindowOpenHandler/);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.main, 'desktop/main.js');
  assert.ok(pkg.devDependencies.electron);
  assert.ok(pkg.devDependencies['electron-builder']);
  assert.deepEqual(pkg.build.win.target, ['nsis', 'portable']);
  assert.ok(pkg.scripts['desktop:dev'] && pkg.scripts['desktop:build']);
});
