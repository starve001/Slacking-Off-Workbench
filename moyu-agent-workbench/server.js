'use strict';

/**
 * 摸鱼Agent工作台 —— 零依赖本地后端（Node 内置 http）
 * 形态参考 DeepSeek Harness：本地 Web UI + 后端运行时；含真实 agent loop 执行引擎。
 *
 * 安全边界：
 *  - 默认 mock 模式，离线演示闭环，不联网、不消耗 key。
 *  - live 模式需用户在服务端设置环境变量（如 ZHIPU_API_KEY）；API key 只从 process.env 读，
 *    前端只传"用哪个预设/环境变量名"，绝不传、也不落盘任何明文 key。
 *  - jev 工具集 fill-only：只填输入框，绝不自动发送、不碰支付。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const data = require('./lib/data');
const APP_VERSION = (() => { try { return require('./package.json').version; } catch { return data.version; } })();
const profileStore = require('./lib/profile');
const models = require('./lib/models');
const agent = require('./lib/agent');
const registry = require('./lib/registry');
const market = require('./lib/market');
const desktop = require('./lib/desktop');
const decider = require('./lib/decider');
const course = require('./lib/course');
const courseEval = require('./lib/eval/course.eval');
const homework = require('./lib/homework');
const homeworkEval = require('./lib/eval/homework.eval');
const project = require('./lib/project');
const projectEval = require('./lib/eval/project.eval');
const timetable = require('./lib/timetable');
const campus = require('./lib/campus');
const timetableImage = require('./lib/timetable-image');
const timetableEval = require('./lib/eval/timetable.eval');
const deals = require('./lib/deals');
const chaoxing = require('./lib/chaoxing');
const memoryStore = require('./lib/memory');
const ollama = require('./lib/ollama');
const { appPath, DATA_ROOT, IS_PACKAGED } = require('./lib/paths');
const { spawn } = require('child_process');

// 进程级兜底：本地工具应"出错但不崩"，避免单个漏网 async 拒绝导致整个服务退出。
// 注意：这只是防护网，正常路径仍须在各路由内 try/catch（见 /api/course/create 的教训）。
// 只在 start() 时安装（见下方）：仅 require 本模块（如测试/桌面壳预加载）不应
// 污染宿主进程的异常处理与 stdout——node:test 子进程靠 stdout 回传序列化结果，
// 额外的 console 输出会破坏其 IPC 分帧（node 18/20 上表现为
// "Unable to deserialize cloned data" 文件级失败）。
let processHandlersInstalled = false;
function installProcessHandlers() {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;
  process.on('unhandledRejection', (reason) => {
    console.error('[未处理的 Promise 拒绝]', reason && reason.stack ? reason.stack : reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[未捕获异常]', err && err.stack ? err.stack : err);
  });
}

let HOST = process.env.MOYU_HOST || '127.0.0.1';
let PORT = Number(process.env.MOYU_PORT || 3080);
const PUB = appPath('public');

// ---------- 本地 API 访问控制 ----------
// 威胁：恶意网页通过 DNS rebinding 把域名指向 127.0.0.1，借浏览器同源身份读写本地 API
// （读取 runs/ 里的私密对话、触发 agent.run、篡改 profile）。三层防护：
//   1) Host 白名单 —— 只认 localhost/127.0.0.1/::1，rebinding 的外来 Host 直接拒绝；
//   2) Origin 校验 —— 写操作必须来自同源，跨站 Origin 拒绝；
//   3) 会话 token —— 页面启动时由静态 HTML 注入，API 请求须带 X-Moyu-Token，
//      纯跨站请求无法读取 token（同源策略），彻底阻断伪造请求。
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex');
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
// 调试/集成开关：显式开启才放行非本地 Host 与无 token 请求，并在启动时醒目警告。
const INSECURE = process.env.MOYU_ALLOW_INSECURE === '1';

function hostOf(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end > 0 ? host.slice(1, end) : '';
  }
  return host.split(':')[0];
}
function originAllowed(req, method) {
  if (INSECURE) return true;
  const origin = req.headers.origin;
  // 无 Origin：curl / 同源导航 / 浏览器 GET 常见，交给 Host + token 判断
  if (!origin) return true;
  let h;
  try { h = new URL(origin).hostname.toLowerCase(); } catch (_) { return false; }
  if (ALLOWED_HOSTS.has(h)) return true;
  // 只有 GET/HEAD 的只读请求容忍外来 Origin（仍需 token）；写操作严格拒绝
  return method === 'GET' || method === 'HEAD';
}

// ---------- 审批凭证（一次性、短期、绑定 session） ----------
// 前端不再直接传裸 approvals（可被任意脚本伪造）。改为先向后端申请批准凭证，
// 后端签发一次性 token 并记录其批准的 step 集合；执行时校验并消费。
// 注意：这是纵深防御的一层，真正的安全下限是 agent.js 的服务端高危强拦。
const APPROVAL_TTL_MS = 60_000;
const approvals = new Map(); // token -> { approvals:{stepId:digest}, exp, session }
function issueApproval(approvalsObj, session) {
  const now = Date.now();
  for (const [oldToken, rec] of approvals) {
    if (rec.exp < now) approvals.delete(oldToken);
  }
  const token = crypto.randomBytes(24).toString('hex');
  approvals.set(token, { approvals: approvalsObj, exp: Date.now() + APPROVAL_TTL_MS, session });
  return token;
}
function consumeApproval(token, session) {
  const rec = approvals.get(token);
  if (!rec) return null;
  approvals.delete(token); // 一次性：无论成功失败都消费，防重放
  if (rec.exp < Date.now()) return null;
  if (rec.session && session && rec.session !== session) return null;
  return rec.approvals;
}

/**
 * 把审批请求解析为 {stepId: actionDigest}。
 * - actions:[{step,tool,args}]：服务端按 tool+args 计算 digest（不信任客户端 digest）。
 * - 旧 steps:[3,5]：按默认计划（task/realMode）生成对应动作 digest；
 *   run 时计划参数变化则 digest 不匹配，gate 拦截——旧接口也绑定动作。
 */
function resolveApprovalActions(body) {
  const out = {};
  if (Array.isArray(body.actions)) {
    for (const a of body.actions.slice(0, 50)) {
      const step = a && a.step;
      if (!Number.isInteger(step) || step < 1 || step > 50) continue;
      if (!registry.buildTools()[a.tool]) continue;
      const args = (a.args && typeof a.args === 'object' && !Array.isArray(a.args)) ? a.args : {};
      try { registry.validateArgs(a.tool, args); } catch (_) { continue; }
      out[step] = registry.actionDigest(a.tool, args);
    }
    return out;
  }
  const steps = Array.isArray(body.steps)
    ? [...new Set(body.steps.filter((n) => Number.isInteger(n) && n >= 1 && n <= 50))]
    : [];
  const plan = agent.defaultPlan(String(body.task || '').slice(0, 4000), body.realMode === true);
  for (const stepId of steps) {
    const step = plan.find((x) => x.id === stepId);
    if (step) out[stepId] = registry.actionDigest(step.tool, step.args);
  }
  return out;
}

/** 按请求体构建 provider（同步/异步/resume 共用）。失败抛带 statusCode 的错误。 */
function buildProvider(body) {
  const preset = String(body.preset || 'mock');
  if (!models.PRESETS[preset]) {
    const e = new Error(`未知模型预设: ${preset}。可用: ${Object.keys(models.PRESETS).join(', ')}`);
    e.statusCode = 400; throw e;
  }
  let customBaseUrl = '';
  if (preset === 'custom') {
    try { customBaseUrl = models.normalizeBaseUrl(body.baseUrl); }
    catch (err) { err.statusCode = 400; throw err; }
    if (!customBaseUrl) {
      const e = new Error('custom 预设需要 http(s) 开头的 baseUrl（如 http://127.0.0.1:11434/v1）。');
      e.statusCode = 400; throw e;
    }
  }
  let apiKey = process.env[models.PRESETS[preset].env] || '';
  if (preset === 'custom'
    && !models.isLoopbackBaseUrl(customBaseUrl)
    && process.env.MOYU_ALLOW_CUSTOM_KEY_TO_REMOTE !== '1') {
    apiKey = '';
  }
  if (preset !== 'mock' && preset !== 'custom' && !models.PRESETS[preset].noKey && !apiKey) {
    const e = new Error(`服务端未设置环境变量 ${models.PRESETS[preset].env}，无法以 live 模式运行。请在启动服务前设置。`);
    e.statusCode = 400; throw e;
  }
  const provider = models.makeProvider({ preset, baseUrl: customBaseUrl, model: body.model, apiKey });
  const providerSpec = { preset, model: body.model || null, baseUrl: preset === 'custom' ? customBaseUrl : null };
  return { provider, providerSpec };
}

/** 消费 approvalToken -> approvals digest 对象；无 token 返回 {}，无效返回 null。 */
function approvalsFromBody(body, req) {
  if (!body.approvalToken) return {};
  return consumeApproval(body.approvalToken, req.headers['x-moyu-token'] || '');
}

/** 阶段三 run 选项白名单透传（planner/预算/记忆等），类型在 agent 层再收敛。 */
function agentOptionsFromBody(body) {
  const out = {};
  for (const k of ['planner', 'replanOnFailure', 'verify', 'memory', 'remember']) {
    if (body[k] !== undefined) out[k] = body[k] === true;
  }
  if (body.plannerFallback !== undefined) out.plannerFallback = body.plannerFallback === 'default' ? 'default' : null;
  if (body.confidenceThreshold !== undefined) out.confidenceThreshold = Number(body.confidenceThreshold);
  if (Array.isArray(body.memoryTags)) out.memoryTags = body.memoryTags.slice(0, 10).map(String);
  if (body.memoryLimit !== undefined) out.memoryLimit = Number(body.memoryLimit);
  // 通用 agent 模式：mode/goal/expert/skills 白名单校验，未知专家/skill 直接 400。
  if (body.mode !== undefined) {
    if (!['workflow', 'loop'].includes(body.mode)) {
      const e = new Error('mode 必须是 workflow 或 loop'); e.statusCode = 400; throw e;
    }
    out.mode = body.mode;
  }
  if (out.mode === 'loop' && body.conversation === true) {
    out.conversation = true;
    out.stream = body.stream === true;
    if (body.parentRunId) out.parentRunId = String(body.parentRunId);
  }
  if (body.goal !== undefined) out.goal = String(body.goal).slice(0, 4000);
  if (body.expert !== undefined && body.expert !== null && body.expert !== '') {
    const names = registry.describeExperts().experts.map((e) => e.name);
    if (!names.includes(body.expert)) {
      const e = new Error(`未知专家: ${body.expert}。可用: ${names.join(', ')}`); e.statusCode = 400; throw e;
    }
    out.expert = body.expert;
  }
  if (body.skills !== undefined) {
    if (!Array.isArray(body.skills)) {
      const e = new Error('skills 必须是数组'); e.statusCode = 400; throw e;
    }
    const names = registry.describeSkills().skills.map((x) => x.name);
    out.skills = body.skills.slice(0, 10).map(String);
    for (const name of out.skills) {
      if (!names.includes(name)) {
        const e = new Error(`未知 skill: ${name}。可用: ${names.join(', ') || '(无)'}`); e.statusCode = 400; throw e;
      }
    }
  }
  if (body.budget && typeof body.budget === 'object' && !Array.isArray(body.budget)) {
    out.budget = {
      maxSteps: body.budget.maxSteps,
      maxDurationMs: body.budget.maxDurationMs,
      maxModelCalls: body.budget.maxModelCalls,
    };
  }
  return out;
}

const MAX_JSON_BODY_BYTES = 1_000_000;
function readJsonBody(req, cb, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  let settled = false;
  const done = (err, body) => {
    if (settled) return;
    settled = true;
    cb(err, body);
  };
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error('请求体过大');
      err.statusCode = 413;
      done(err);
      req.resume();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (settled) return;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON body 必须是对象');
      done(null, body);
    } catch (e) { done(e); }
  });
  req.on('error', done);
}

function sendJsonBodyError(res, err) {
  return send(res, err.statusCode || 400, { error: err.statusCode ? err.message : 'invalid json' });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    // 同源前端不需要 CORS；移除通配符，避免任意网页跨域读写本地 profile / 触发 agent 运行。
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  let pathnameDecoded;
  try { pathnameDecoded = decodeURIComponent(rel); } catch (_) { return send(res, 400, { error: 'bad path' }); }
  const file = path.resolve(PUB, '.' + pathnameDecoded);
  if (file !== PUB && !file.startsWith(PUB + path.sep)) return send(res, 403, { error: 'forbidden' });
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: 'not found' });
  const realPub = fs.realpathSync(PUB);
  const realFile = fs.realpathSync(file);
  if (realFile !== realPub && !realFile.startsWith(realPub + path.sep)) return send(res, 403, { error: 'forbidden' });
  let body = fs.readFileSync(file);
  // 仅对首页注入本次会话 token（同源脚本可读；跨站页面受同源策略无法读取）
  if (file.endsWith('index.html')) {
    const html = body.toString('utf8').replace('</head>', `<meta name="moyu-token" content="${SESSION_TOKEN}" /></head>`);
    body = Buffer.from(html, 'utf8');
  }
  send(res, 200, body, MIME[path.extname(file)] || 'application/octet-stream');
}

// ---------- 计划与审批门禁（模拟） ----------
function buildPlan(sectionId, taskText) {
  const s = data.sections.find((x) => x.id === sectionId);
  if (!s) return null;
  const steps = [
    { id: 1, cmd: `check --section ${s.codename}`, desc: '摊开本次档案与路径，缺字段抛标准题面', gate: false },
    { id: 2, cmd: 'ask --missing', desc: '按 ask-first 一次问全缺失项（只在档案里登记引用）', gate: true },
    ...(s.id === 'course_auto' ? [
      { id: 3, cmd: 'discover --urls <course>', desc: '识别课程页与视频 DOM，探测验证码/弹题', gate: false },
      { id: 4, cmd: 'run --daemon', desc: '启动无人值守播放（外层守护壳）', gate: true },
      { id: 5, cmd: 'audit --progress', desc: '逐章节进度自检，异常交接清单', gate: false },
    ] : s.id === 'jev_reply' ? [
      { id: 3, cmd: 'jev.decide --state <snapshot>', desc: 'Jev 判意图/危险等级/是否该回（choice/score/noul）', gate: false },
      { id: 4, cmd: 'llm.draft --n 3', desc: '生成模型起草 3 条候选并交 Jev 排序', gate: false },
      { id: 5, cmd: 'send --policy draft_only', desc: '只填输入框；发送需人工确认', gate: true },
    ] : s.id === 'homework' ? [
      { id: 3, cmd: 'notebook init -m jupyter-lab-report', desc: '套用母版模板生成可执行 notebook 骨架', gate: false },
      { id: 4, cmd: 'notebook run --cells all', desc: '逐单元执行，产出图表/表格与运行日志', gate: false },
      { id: 5, cmd: 'audit --trace', desc: '结论—输出追溯校验，封面脱敏自检', gate: true },
    ] : [
      { id: 3, cmd: 'ommw init -m dual', desc: '初始化 Research Core 与双渲染工作区', gate: false },
      { id: 4, cmd: 'ommw verify', desc: '反幻觉门控：数字挂 R-xxx、引用挂 S-xxx', gate: true },
      { id: 5, cmd: 'ommw render -m dual && package', desc: 'LaTeX+Word 双渲染 + 竞赛提交包', gate: false },
    ]),
    { id: 6, cmd: 'deliver --no-overwrite', desc: '按命名规则交付，默认不覆盖', gate: true },
    { id: 7, cmd: 'clean && pack', desc: '清临时件、打脱敏分享包（不带出凭据引用清单）', gate: false },
  ];
  return {
    planId: 'PLAN-' + Date.now().toString(36).toUpperCase(),
    section: s.name,
    task: taskText || '(未填写任务描述)',
    steps,
    approvalGates: steps.filter((x) => x.gate).map((x) => x.id),
    disclaimer: '这是方案工作台的模拟计划：不会执行真实刷课/回复/建模，也不接触真实凭据。',
  };
}

// ---------- 课程表（P4，纯本地） ----------
/** 允许用 ?at=ISO 注入时钟（测试/演示用），非法值回退当前时间 */
function atParam(raw) {
  if (!raw) return new Date();
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}
/** 统一的课程表错误映射：冲突 409、未找到 404、超限 413、文件损坏 500 */
function sendTimetableError(res, e) {
  const code = e && e.code;
  const status = code === 'TIMETABLE_CONFLICT' ? 409
    : code === 'TIMETABLE_NOT_FOUND' ? 404
      : code === 'TIMETABLE_LIMIT' ? 413
        : code === 'TIMETABLE_CORRUPT' ? 500
          : 400;
  return send(res, status, { error: e.message, code, conflicts: e.conflicts || undefined, details: e.details || undefined });
}
/** 一次性读取 + 视图 + 今日，供前端单次渲染 */
function timetableSnapshot({ week, now }) {
  const data = timetable.read();
  const view = timetable.view(data, { week, now });
  return { ...view, updatedAt: data.updatedAt, courses: data.courses, today: timetable.today(data, { now }) };
}

function health() {
  const p = profileStore.read();
  const placeholders = profileStore.findPlaceholders(p);
  return {
    engine: { runtime: 'node ' + process.version, mode: 'mock-workbench', ok: true },
    profile: {
      path: 'data/profile.local.json (gitignored)',
      placeholders,
      verdict: placeholders.length > 0 ? 'DEGRADED（占位档案，模拟 check 会拒绝）' : 'PASS',
    },
    sections: data.sections.map((s) => ({ id: s.id, name: s.name, priority: s.priority, status: s.status })),
    snapshotNote: data.SNAPSHOT_NOTE,
  };
}

// ---------- 路由 ----------
function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method || 'GET';

  if (p === '/api/meta' && method === 'GET') {
    return send(res, 200, { name: '摸鱼Agent工作台', version: APP_VERSION, updated: data.updated, snapshotNote: data.SNAPSHOT_NOTE, disclaimer: '方案原型，不执行真实自动化、不接触真实凭据。' });
  }
  if (p === '/api/sections' && method === 'GET') {
    return send(res, 200, data.sections.map(({ id, name, icon, priority, status, goal }) => ({ id, name, icon, priority, status, goal })));
  }
  if (p.startsWith('/api/sections/') && method === 'GET') {
    const id = p.split('/')[3];
    const s = data.sections.find((x) => x.id === id);
    return s ? send(res, 200, s) : send(res, 404, { error: 'section not found' });
  }
  if (p === '/api/kernel' && method === 'GET') return send(res, 200, data.sharedKernel);
  if (p === '/api/harness' && method === 'GET') return send(res, 200, data.harness);
  if (p === '/api/roadmap' && method === 'GET') return send(res, 200, data.roadmap);
  if (p === '/api/questions' && method === 'GET') return send(res, 200, data.openQuestions);
  if (p === '/api/health' && method === 'GET') return send(res, 200, health());

  if (p === '/api/profile' && method === 'GET') return send(res, 200, profileStore.read());
  if (p === '/api/profile' && method === 'PUT') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 200, profileStore.write(body)); }
      catch (e) { return send(res, 400, { error: e.message }); }
    });
  }

  if (p === '/api/plan' && method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      const plan = buildPlan(body.sectionId, body.task);
      return plan ? send(res, 200, plan) : send(res, 404, { error: 'section not found' });
    });
  }
  // ---------- 自动任务执行引擎 ----------
  if (p === '/api/models' && method === 'GET') {
    return send(res, 200, models.listPresets().map((m) => ({
      ...m,
      keyReady: (m.id === 'mock' || m.noKey) ? true : Boolean(process.env[m.env]),
    })));
  }
  if (p === '/api/models/test' && method === 'POST') {
    return readJsonBody(req, async (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try {
        const { provider } = buildProvider(body);
        if (provider.mock) return send(res, 400, { error: '本地模拟不连接模型。' });
        const start = Date.now();
        const reply = await provider.chat([{ role: 'user', content: '仅回复 OK' }], { timeoutMs: 30000 });
        if (!reply.content?.trim()) throw new Error('模型没有返回正文');
        return send(res, 200, { ms: Date.now() - start, model: provider.model });
      } catch (e) {
        return send(res, 400, { error: e.statusCode ? e.message : '连接失败，请检查模型名称、密钥和服务地址。' });
      }
    });
  }
  if (p === '/api/models/local' && method === 'GET') {
    // 本地 Ollama 探测：可用性 + 已装模型；未装时给安装提示，不报错。
    return ollama.probeOllama().then((r) => send(res, 200, r));
  }
  if (p === '/api/tools' && method === 'GET') return send(res, 200, registry.listTools());
  if (p === '/api/desktop' && method === 'GET') return send(res, 200, desktop.capabilities());
  if (p === '/api/decider' && method === 'GET') return send(res, 200, decider.describe());

  // ---------- 刷课（P1）----------
  if (p === '/api/course/meta' && method === 'GET') return send(res, 200, course.describeBackends());
  if (p === '/api/course/sessions' && method === 'GET') return send(res, 200, course.listSessions());
  if (p === '/api/course/create' && method === 'POST') {
    return readJsonBody(req, async (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      // createSession 是 async：必须 await + try/catch，否则 rejected Promise 会逃逸并崩溃进程
      try { return send(res, 200, await course.createSession(body)); }
      catch (e) { return send(res, e.code === 'AUTO_ANSWER_AUTH_REQUIRED' ? 403 : 400, { error: e.message, code: e.code }); }
    });
  }
  if (p.startsWith('/api/course/') && method === 'POST') {
    const rest = p.slice('/api/course/'.length);
    const sid = decodeURIComponent(rest.split('/')[0]);
    const action = rest.split('/')[1] || '';
    if (action === 'tick') {
      return readJsonBody(req, async (err, body) => {
        if (err) return sendJsonBodyError(res, err);
        try { return send(res, 200, await course.tick(sid, body)); }
        catch (e) { return send(res, e.code === 'COURSE_BRIDGE_UNAVAILABLE' ? 503 : 400, { error: e.message, code: e.code }); }
      });
    }
    if (action === 'pause') {
      try { return send(res, 200, course.pause(sid)); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (action === 'resume') {
      try { return send(res, 200, course.resumeAfterHuman(sid)); } catch (e) { return send(res, 400, { error: e.message }); }
    }
    if (action === 'eval') {
      return courseEval.evaluate(course.getSession(sid))
        .then((result) => send(res, 200, result))
        .catch((e) => send(res, 400, { error: e.message }));
    }
  }
  if (p.startsWith('/api/course/') && method === 'DELETE') {
    const sid = decodeURIComponent(p.slice('/api/course/'.length).split('/')[0]);
    return send(res, 200, { deleted: course.deleteSession(sid) });
  }

  // ---------- 作业（P2）----------
  if (p === '/api/homework/meta' && method === 'GET') {
    return send(res, 200, { steps: homework.STEPS, pipeline: 'jupyter-lab-report SOP', boundary: '不代写、不伪造数据；骨架生成需 U2 生成前询问，报告交付需生成后采用确认' });
  }
  if (p === '/api/homework/sessions' && method === 'GET') return send(res, 200, homework.listSessions());
  if (p.startsWith('/api/homework/') && method === 'GET' && !p.endsWith('/sessions') && !p.endsWith('/meta')) {
    const sid = decodeURIComponent(p.slice('/api/homework/'.length).split('/')[0]);
    const s = homework.getSession(sid);
    return s ? send(res, 200, s) : send(res, 404, { error: 'session not found' });
  }
  if (p === '/api/homework/create' && method === 'POST') {
    return readJsonBody(req, async (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 200, await homework.createSession(body)); }
      catch (e) { return send(res, e.code === 'ASK_BEFORE_REQUIRED' ? 403 : 400, { error: e.message, code: e.code }); }
    });
  }
  if (p.startsWith('/api/homework/') && method === 'POST') {
    const rest = p.slice('/api/homework/'.length);
    const sid = decodeURIComponent(rest.split('/')[0]);
    const action = rest.split('/')[1] || '';
    if (action === 'advance') {
      return readJsonBody(req, async (err, body) => {
        if (err) return sendJsonBodyError(res, err);
        try { return send(res, 200, await homework.advance(sid, body)); }
        catch (e) { return send(res, e.code === 'ASK_AFTER_REQUIRED' ? 403 : 400, { error: e.message, code: e.code }); }
      });
    }
    if (action === 'eval') {
      try { return send(res, 200, homeworkEval.evaluate(homework.getSession(sid))); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
  }
  if (p.startsWith('/api/homework/') && method === 'DELETE') {
    const sid = decodeURIComponent(p.slice('/api/homework/'.length).split('/')[0]);
    return send(res, 200, { deleted: homework.deleteSession(sid) });
  }

  // ---------- 竞赛（P3）----------
  if (p === '/api/project/meta' && method === 'GET') {
    return send(res, 200, { stages: project.STAGES, verdicts: project.VERDICTS, method: 'Claim/Obligation/Evidence + 独立审计（MIT 许可借鉴，自研实现）', boundary: '证据不足保持 INCONCLUSIVE；数字须冻结；引用须有来源' });
  }
  if (p === '/api/project/sessions' && method === 'GET') return send(res, 200, project.listSessions());
  if (p.startsWith('/api/project/') && method === 'GET' && !p.endsWith('/sessions') && !p.endsWith('/meta')) {
    const sid = decodeURIComponent(p.slice('/api/project/'.length).split('/')[0]);
    const s = project.getSession(sid);
    return s ? send(res, 200, s) : send(res, 404, { error: 'session not found' });
  }
  if (p === '/api/project/create' && method === 'POST') {
    return readJsonBody(req, async (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 200, await project.createSession(body)); }
      catch (e) { return send(res, e.code === 'ASK_BEFORE_REQUIRED' ? 403 : 400, { error: e.message, code: e.code }); }
    });
  }
  if (p.startsWith('/api/project/') && method === 'POST') {
    const rest = p.slice('/api/project/'.length);
    const sid = decodeURIComponent(rest.split('/')[0]);
    const action = rest.split('/')[1] || '';
    if (action === 'advance') {
      return readJsonBody(req, async (err, body) => {
        if (err) return sendJsonBodyError(res, err);
        try { return send(res, 200, await project.advance(sid, body)); }
        catch (e) { return send(res, e.code === 'ASK_AFTER_REQUIRED' ? 403 : 400, { error: e.message, code: e.code }); }
      });
    }
    if (action === 'eval') {
      try { return send(res, 200, projectEval.evaluate(project.getSession(sid))); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
  }
  if (p.startsWith('/api/project/') && method === 'DELETE') {
    const sid = decodeURIComponent(p.slice('/api/project/'.length).split('/')[0]);
    return send(res, 200, { deleted: project.deleteSession(sid) });
  }
  // ---------- 课程表（P4，纯本地）----------
  if (p === '/api/campus/today' && method === 'GET') {
    try { return send(res, 200, campus.snapshot(atParam(url.searchParams.get('at')))); }
    catch { return send(res, 500, { error: '日程读取失败，请检查本地课表和作业数据。' }); }
  }
  if (p === '/api/timetable/meta' && method === 'GET') return send(res, 200, timetable.describe());
  if (p === '/api/timetable' && method === 'GET') {
    try {
      const week = url.searchParams.get('week');
      return send(res, 200, timetableSnapshot({
        week: week ? Number(week) : undefined,
        now: atParam(url.searchParams.get('at')),
      }));
    } catch (e) { return sendTimetableError(res, e); }
  }
  if (p === '/api/timetable/today' && method === 'GET') {
    try { return send(res, 200, timetable.today(timetable.read(), { now: atParam(url.searchParams.get('at')) })); }
    catch (e) { return sendTimetableError(res, e); }
  }
  if (p === '/api/timetable/digest' && method === 'GET') {
    try { return send(res, 200, timetable.digest(atParam(url.searchParams.get('at')))); }
    catch (e) { return sendTimetableError(res, e); }
  }
  if (p === '/api/timetable/term' && method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 200, timetable.setTerm(body)); } catch (e) { return sendTimetableError(res, e); }
    });
  }
  if (p === '/api/timetable/courses' && method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 200, timetable.addCourse(body, { force: body.force === true })); }
      catch (e) { return sendTimetableError(res, e); }
    });
  }
  if (p === '/api/timetable/courses' && method === 'DELETE') {
    try { return send(res, 200, timetable.clearCourses()); } catch (e) { return sendTimetableError(res, e); }
  }
  if (p.startsWith('/api/timetable/courses/') && method === 'PUT') {
    const id = decodeURIComponent(p.slice('/api/timetable/courses/'.length).split('/')[0]);
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 200, timetable.updateCourse(id, body, { force: body.force === true })); }
      catch (e) { return sendTimetableError(res, e); }
    });
  }
  if (p.startsWith('/api/timetable/courses/') && method === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/timetable/courses/'.length).split('/')[0]);
    try { return send(res, 200, timetable.removeCourse(id)); } catch (e) { return sendTimetableError(res, e); }
  }
  if (p === '/api/timetable/recognize' && method === 'POST') {
    return readJsonBody(req, async (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        const { provider } = buildProvider(body);
        const courses = await timetableImage.recognize(provider, body.image, controller.signal);
        if (!res.destroyed) send(res, 200, { courses });
      } catch (e) {
        if (!res.destroyed) send(res, 400, { error: e.message });
      }
    }, 4050000);
  }
  if (p === '/api/timetable/import' && method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try {
        return send(res, 200, timetable.importData(body, {
          mode: body.mode === 'merge' ? 'merge' : 'replace',
          dryRun: body.dryRun === true,
        }));
      } catch (e) { return sendTimetableError(res, e); }
    });
  }
  if (p === '/api/timetable/demo' && method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 200, timetable.loadDemo({ replace: body.replace !== false })); }
      catch (e) { return sendTimetableError(res, e); }
    });
  }
  if (p === '/api/timetable/import/ics' && method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try {
        return send(res, 200, timetable.importIcs(String(body.ics || ''), {
          dryRun: body.dryRun === true,
          mode: body.mode === 'replace' ? 'replace' : 'merge',
        }));
      } catch (e) { return sendTimetableError(res, e); }
    });
  }
  if (p === '/api/timetable/export.ics' && method === 'GET') {
    try {
      const r = timetable.exportIcs();
      return send(res, 200, r.ics, 'text/calendar; charset=utf-8');
    } catch (e) { return sendTimetableError(res, e); }
  }
  if (p === '/api/timetable/eval' && method === 'POST') {
    try { return send(res, 200, timetableEval.evaluate(timetable.read())); }
    catch (e) { return sendTimetableError(res, e); }
  }


  // ---------- 学习通课程（本地管理，不登录不抓取不代交） ----------
  if (p === '/api/chaoxing/meta' && method === 'GET') return send(res, 200, chaoxing.describe());
  if (p === '/api/chaoxing' && method === 'GET') {
    try { return send(res, 200, chaoxing.snapshot()); }
    catch (e) { return send(res, e.statusCode || 400, { error: e.message, code: e.code }); }
  }
  if (p === '/api/chaoxing/export' && method === 'GET') {
    try { return send(res, 200, chaoxing.exportData()); }
    catch (e) { return send(res, e.statusCode || 400, { error: e.message, code: e.code }); }
  }
  if (p.startsWith('/api/chaoxing')) {
    const cxErr = (e) => send(res, e.statusCode || 400, { error: e.message, code: e.code });
    const courseMatch = p.match(/^\/api\/chaoxing\/courses\/([^/]+)$/);
    const assignmentMatch = p.match(/^\/api\/chaoxing\/assignments\/([^/]+)$/);
    if (method === 'DELETE' && (courseMatch || assignmentMatch)) {
      try {
        const id = decodeURIComponent((courseMatch || assignmentMatch)[1]);
        return send(res, 200, courseMatch ? chaoxing.deleteCourse(id) : chaoxing.deleteAssignment(id));
      } catch (e) { return cxErr(e); }
    }
    if (method === 'POST' || method === 'PUT') {
      return readJsonBody(req, (err, body) => {
        if (err) return sendJsonBodyError(res, err);
        try {
          if (p === '/api/chaoxing/courses' && method === 'POST') return send(res, 201, chaoxing.createCourse(body));
          if (courseMatch && method === 'PUT') return send(res, 200, chaoxing.updateCourse(decodeURIComponent(courseMatch[1]), body));
          if (p === '/api/chaoxing/assignments' && method === 'POST') return send(res, 201, chaoxing.createAssignment(body));
          if (assignmentMatch && method === 'PUT') return send(res, 200, chaoxing.updateAssignment(decodeURIComponent(assignmentMatch[1]), body));
          if (p === '/api/chaoxing/import' && method === 'POST') return send(res, 200, chaoxing.importData(body));
          return send(res, 404, { error: 'api not found' });
        } catch (e) { return cxErr(e); }
      });
    }
    return send(res, 404, { error: 'api not found' });
  }

  // ---------- 找羊毛（只读巡查，白名单数据源） ----------
  if (p === '/api/deals/meta' && method === 'GET') return send(res, 200, deals.describeDeals());
  if (p === '/api/deals' && method === 'GET') {
    const query = Object.fromEntries(url.searchParams.entries());
    return deals.collectDeals({ query })
      .then((result) => send(res, 200, result))
      .catch((e) => send(res, e.statusCode || 400, { error: e.message, code: e.code }));
  }

  // ---------- 通用 agent 注册表：全部工具契约 / 专家 / skill ----------
  if (p === '/api/market' && method === 'GET') {
    try { return send(res, 200, market.view(registry)); }
    catch (e) { return send(res, 500, { error:e.message }); }
  }
  if (p === '/api/market' && method === 'POST') {
    return readJsonBody(req, async (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try {
        await market.mutate(body, { using:agent.usingMarket, cancel:agent.cancelRun });
        return send(res, 200, market.view(registry));
      } catch (e) { return send(res, e.statusCode || 400, { error:e.message, code:e.code }); }
    });
  }
  if (p === '/api/agent/tools' && method === 'GET') return send(res, 200, { tools: registry.listTools() });
  if (p === '/api/agent/experts' && method === 'GET') return send(res, 200, registry.describeExperts());
  if (p === '/api/agent/skills' && method === 'GET') return send(res, 200, registry.describeSkills());

  // ---------- Agent 长期记忆（本地 JSON，默认不注入上下文） ----------
  if (p === '/api/agent/memory/meta' && method === 'GET') return send(res, 200, memoryStore.describe());
  if (p === '/api/agent/memory' && method === 'GET') {
    const q = url.searchParams.get('q');
    const kind = url.searchParams.get('kind') || undefined;
    const limit = url.searchParams.get('limit');
    const pending = q ? memoryStore.searchSmart(q, { kind, limit }) : Promise.resolve(memoryStore.list({ kind, limit }));
    return pending
      .then((items) => send(res, 200, { items, meta: memoryStore.describe() }))
      .catch((e) => send(res, e.statusCode || 400, { error: e.message, code: e.code }));
  }
  if (p === '/api/agent/memory' && method === 'POST') {
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try { return send(res, 201, memoryStore.add(body)); }
      catch (e) { return send(res, e.statusCode || 400, { error: e.message, code: e.code }); }
    });
  }
  const memoryMatch = p.match(/^\/api\/agent\/memory\/([^/]+)$/);
  if ((p === '/api/agent/memory' || memoryMatch) && method === 'DELETE') {
    const id = memoryMatch ? decodeURIComponent(memoryMatch[1]) : url.searchParams.get('id');
    if (!id) return send(res, 200, { cleared: memoryStore.clear() });
    const ok = memoryStore.remove(id);
    return ok ? send(res, 200, { deleted: true }) : send(res, 404, { error: 'memory not found' });
  }

  if (p === '/api/agent/approval' && method === 'POST') {
    // 签发一次性审批凭证，绑定具体动作 digest（actions 或旧 steps+默认计划）。
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      const approvalsObj = resolveApprovalActions(body);
      const token = issueApproval(approvalsObj, req.headers['x-moyu-token'] || '');
      return send(res, 200, {
        token,
        steps: Object.keys(approvalsObj).map(Number),
        actions: Object.entries(approvalsObj).map(([step, digest]) => ({ step: Number(step), digest })),
        expiresInMs: APPROVAL_TTL_MS,
      });
    });
  }
  if (p === '/api/agent/run' && method === 'POST') {
    // 同步兼容入口：等待执行到终态/待批。裸 approvals 不接受，只认一次性 token。
    return readJsonBody(req, async (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try {
        const approvalsObj = approvalsFromBody(body, req);
        if (!approvalsObj) return send(res, 403, { error: '审批凭证无效、已使用或已过期，请重新批准' });
        const { provider, providerSpec } = buildProvider(body);
        const record = await agent.run(provider, {
          task: body.task,
          realMode: body.realMode === true,
          approvals: approvalsObj,
          maxSteps: body.maxSteps,
          retry: body.retry,
          timeoutMs: body.timeoutMs,
          runId: body.runId,
          providerSpec,
          providerFactory: (preset) => buildProvider({ preset }).provider,
          ...agentOptionsFromBody(body),
        });
        return send(res, 200, record);
      } catch (e) { return send(res, e.statusCode || 400, { error: e.message, code: e.code }); }
    });
  }
  // An explicit desk launch uses the normal run schema and all its safety checks.
  const sceneRun = p.match(/^\/api\/market\/scenes\/(market-[a-z0-9-]+)\/runs$/);
  if ((p === '/api/agent/runs' || sceneRun) && method === 'POST') {
    // 异步创建：202 立即返回状态，进度走 SSE / state 轮询。
    return readJsonBody(req, (err, body) => {
      if (err) return sendJsonBodyError(res, err);
      try {
        const approvalsObj = approvalsFromBody(body, req);
        if (!approvalsObj) return send(res, 403, { error: '审批凭证无效、已使用或已过期，请重新批准' });
        const { provider, providerSpec } = buildProvider(body);
        const state = agent.startRun(provider, {
          marketScene: sceneRun?.[1],
          task: body.task,
          realMode: body.realMode === true,
          approvals: approvalsObj,
          maxSteps: body.maxSteps,
          retry: body.retry,
          timeoutMs: body.timeoutMs,
          runId: body.runId,
          providerSpec,
          providerFactory: (preset) => buildProvider({ preset }).provider,
          ...agentOptionsFromBody(body),
        });
        return send(res, 202, state);
      } catch (e) { return send(res, e.statusCode || 400, { error: e.message, code: e.code }); }
    });
  }
  if (p === '/api/agent/runs' && method === 'GET') return send(res, 200, agent.listRuns());
  if (p === '/api/agent/runs' && method === 'DELETE') {
    const n = agent.clearRuns();
    return send(res, 200, { cleared: n });
  }
  const threadMatch = p.match(/^\/api\/agent\/threads\/([A-Za-z0-9_-]{1,64})$/);
  if (threadMatch && method === 'DELETE') {
    try { return send(res, 200, { deleted: agent.deleteThread(threadMatch[1]) }); }
    catch (e) { return send(res, e.code === 'RUN_BUSY' ? 409 : 500, { error: e.message, code: e.code }); }
  }
  const runMatch = p.match(/^\/api\/agent\/runs\/([^/]+)(?:\/(state|events|cancel|resume))?$/);
  if (runMatch) {
    const runId = decodeURIComponent(runMatch[1]);
    const action = runMatch[2] || '';
    if (!action && method === 'GET') {
      const runRec = agent.getRun(runId);
      return runRec ? send(res, 200, runRec) : send(res, 404, { error: 'run not found' });
    }
    if (!action && method === 'DELETE') {
      try {
        const ok = agent.deleteRun(runId);
        return ok ? send(res, 200, { deleted: true }) : send(res, 404, { error: 'run not found or invalid id' });
      } catch (e) {
        if (e.code === 'RUN_BUSY') return send(res, 409, { error: e.message, code: e.code });
        throw e;
      }
    }
    if (action === 'state' && method === 'GET') {
      const state = agent.getRunState(runId);
      return state ? send(res, 200, state) : send(res, 404, { error: 'run not found' });
    }
    if (action === 'cancel' && method === 'POST') {
      return readJsonBody(req, (err) => {
        if (err) return sendJsonBodyError(res, err);
        const state = agent.cancelRun(runId);
        return state ? send(res, 200, state) : send(res, 404, { error: 'run not found' });
      });
    }
    if (action === 'resume' && method === 'POST') {
      return readJsonBody(req, (err, body) => {
        if (err) return sendJsonBodyError(res, err);
        try {
          const approvalsObj = approvalsFromBody(body, req);
          if (!approvalsObj) return send(res, 403, { error: '审批凭证无效、已使用或已过期，请重新批准' });
          const current = agent.getRunState(runId);
          if (!current) return send(res, 404, { error: 'run not found' });
          // provider 按请求体或落盘 providerSpec 重建（key 仍只从环境变量取）。
          const spec = body.preset ? body : { ...(current.providerSpec || {}), preset: (current.providerSpec || {}).preset || 'mock' };
          const { provider } = buildProvider(spec);
          const state = agent.resumeRun(provider, runId, { approvals: approvalsObj, providerFactory: (preset) => buildProvider({ preset }).provider, ...agentOptionsFromBody(body) });
          return send(res, 202, state);
        } catch (e) {
          const code = e.code === 'RUN_NOT_FOUND' ? 404 : e.code === 'RUN_NOT_RESUMABLE' || e.code === 'RUN_BUSY' ? 409 : (e.statusCode || 400);
          return send(res, code, { error: e.message, code: e.code });
        }
      });
    }
    if (action === 'events' && method === 'GET') {
      const state = agent.getRunState(runId);
      if (!state) return send(res, 404, { error: 'run not found' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      const writeEvent = (event) => {
        try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch (_) {}
      };
      // 先回放已有 trace 与当前状态，再订阅增量。
      for (const item of state.trace || []) writeEvent({ type: 'trace', event: item });
      writeEvent({ type: 'status', state });
      const unsubscribe = agent.subscribe(runId, writeEvent);
      const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 15000);
      heartbeat.unref?.();
      req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
      return;
    }
    return send(res, 404, { error: 'api not found' });
  }

  if (p === '/api/projects/search' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const all = [];
    data.sections.forEach((s) => s.projects.forEach((pr) => all.push({ section: s.name, ...pr })));
    data.harness.forEach((h) => all.push({ section: '运行底座', role: h.tag, repo: h.repo, stars: h.stars, license: h.license, why: h.why, verify: '' }));
    return send(res, 200, q ? all.filter((x) => (x.repo + x.why + x.role).toLowerCase().includes(q)) : all);
  }

  return send(res, 404, { error: 'api not found' });
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, `http://${HOST}:${PORT}`); }
  catch (e) { return send(res, 400, { error: 'bad url' }); }

  // 1) Host 白名单：抵御 DNS rebinding（外来域名指向 127.0.0.1）
  if (!INSECURE && !ALLOWED_HOSTS.has(hostOf(req))) {
    return send(res, 403, { error: 'forbidden host' });
  }

  if (url.pathname.startsWith('/api/')) {
    const method = req.method || 'GET';
    // 2) Origin 校验：写操作只接受同源
    if (!originAllowed(req, method)) return send(res, 403, { error: 'forbidden origin' });
    // 3) 会话 token：API 必须携带页面注入的 token
    if (!INSECURE && req.headers['x-moyu-token'] !== SESSION_TOKEN) {
      return send(res, 401, { error: 'missing or invalid session token' });
    }
    return handleApi(req, res, url);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
  return serveStatic(req, res, url.pathname);
});

function openBrowser(url) {
  // 仅打包模式默认自动打开；MOYU_NO_OPEN=1 关闭，源码模式默认不开（MOYU_OPEN=1 可开）
  if (process.env.MOYU_NO_OPEN === '1') return;
  if (!IS_PACKAGED && process.env.MOYU_OPEN !== '1') return;
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch (_) { /* 打开失败不影响服务 */ }
}

/**
 * 可编程启动（Electron 桌面壳 / 测试内嵌用）：start({port, host}) 返回
 * Promise<{server, url, port, host}>；port=0 时系统分配。CLI 直接运行
 * （node server.js / pkg exe）行为不变，仍自动监听并按原规则开浏览器。
 * quiet=true 或传入 log 函数可抑制/接管启动日志（内嵌宿主与测试用，
 * 避免污染宿主 stdout）；processHandlers=false 可跳过进程级兜底安装。
 */
let started = false;
function start({ port, host, open, quiet, log, processHandlers } = {}) {
  if (started) return Promise.reject(new Error('服务已启动'));
  if (port !== undefined) PORT = Number(port);
  if (host) HOST = String(host);
  if (processHandlers !== false) installProcessHandlers();
  const say = typeof log === 'function' ? log : (quiet ? () => {} : (...a) => console.log(...a));
  const warn = typeof log === 'function' ? log : (quiet ? () => {} : (...a) => console.warn(...a));
  started = true;
  return new Promise((resolve, reject) => {
    const onError = (err) => { started = false; reject(err); };
    server.once('error', onError);
    server.listen(PORT, HOST, () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
      const url = `http://${HOST}:${actualPort}`;
      say(`摸鱼Agent工作台 v${APP_VERSION} running at ${url}`);
      say(`[数据目录] ${DATA_ROOT}（runs/ 与 data/ 在此，MOYU_DATA_DIR 可改）`);
      if (open !== false) openBrowser(url);
      say('含 agent loop 自动执行引擎；默认 mock，live 模式需在服务端设置模型 API key 环境变量。');
      say('jev 工具集 fill-only：只填输入框，绝不自动发送、不碰支付。');
      if (INSECURE) {
        warn('[安全警告] MOYU_ALLOW_INSECURE=1：已关闭 Host/Origin/token 校验，仅可用于受信任的本地调试，切勿在联网/公网环境使用。');
      } else {
        say('[安全] 已启用 Host 白名单 + Origin 校验 + 会话 token（抵御 DNS rebinding）。');
      }
      resolve({ server, url, port: actualPort, host: HOST });
    });
  });
}

if (require.main === module) {
  start().catch((err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[启动失败] 端口 ${PORT} 已被占用。服务可能已在运行，请直接访问 http://${HOST}:${PORT}`);
      console.error('如需重启：先停止占用该端口的进程（Ctrl+C 或关闭旧终端），或换端口 MOYU_PORT=3081 node server.js');
    } else {
      console.error('[启动失败]', err.message);
    }
    process.exit(1);
  });
}

module.exports = { server, start, buildPlan, health };
