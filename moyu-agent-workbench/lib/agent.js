'use strict';

/**
 * 自动任务执行引擎（agent framework v2）
 *
 * 阶段一：工具契约驱动（lib/jev-tools.js 元数据）、审批绑定动作 digest、
 *         安全重试（仅幂等+可重试错误）、AbortSignal 真取消、落盘脱敏。
 * 阶段二：异步 run（startRun 立即返回）、状态机落盘、SSE 事件订阅、
 *         gate 拦截后 resume（不重跑已完成步）、cancel。
 *
 * 产品红线不变：fill-only、高危转人工、决策失败禁降级、审批一次性
 * （HTTP token 层）、trace/audit 脱敏。非决策工具失败不再降级 mock：
 * 失败即 failed 并保留 trace，避免 mock 结果冒充 live。
 *
 * 落盘文件（runs/，0600，原子写）：
 *  - <id>.trace.json  脱敏记录（drafts/ranked/filled 默认 [redacted]，
 *                     MOYU_AUDIT_FULL=1 才落明文）；run() 返回值保留完整内容供前端展示，
 *                     getRun() 读到的是脱敏版。
 *  - <id>.state.json  可恢复状态。awaiting_approval 时含 ctx 原文（snapshot/drafts，
 *                     resume 需要），仅本地 0600 + TTL 清理；终态后 ctx 原文被抹除。
 *  - <id>.audit.json  audit.write 工具的脱敏审计。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { tools, validateArgs, actionDigest } = require('./jev-tools');

const RUNS = process.env.MOYU_RUNS_DIR
  ? path.resolve(process.env.MOYU_RUNS_DIR)
  : path.join(__dirname, '..', 'runs');

class AgentError extends Error {
  constructor(message, code, step) { super(message); this.code = code; this.step = step; }
}

/** 默认计划：jev 场景固定安全链；realMode 时用真实剪贴板工具替换 mock 读/填 */
function defaultPlan(taskText, realMode = false) {
  const snapshotStep = realMode
    ? { id: 1, tool: 'desktop.readClipboard', args: {}, gate: false, desc: '[真实] 读取剪贴板会话（用户先复制）' }
    : { id: 1, tool: 'jev.snapshot', args: { text: taskText }, gate: false, desc: '读取会话快照' };
  const fillStep = realMode
    ? { id: 5, tool: 'desktop.writeClipboard', args: { index: 0 }, gate: true, desc: '[真实] 写入剪贴板（需审批，用户自行粘贴）' }
    : { id: 5, tool: 'jev.fill', args: { index: 0 }, gate: true, desc: 'fill-only 填入输入框（需审批）' };
  return [
    snapshotStep,
    { id: 2, tool: 'jev.decide', args: {}, gate: false, desc: 'Jev 判意图/危险/是否回复' },
    { id: 3, tool: 'llm.draft', args: {}, gate: true, desc: '起草 3 条候选（需审批）' },
    { id: 4, tool: 'jev.rank', args: {}, gate: false, desc: '对候选排序' },
    fillStep,
    { id: 6, tool: 'audit.write', args: {}, gate: false, desc: '写审计日志' },
  ];
}

// ---------- 落盘工具 ----------
function ensureRuns() { if (!fs.existsSync(RUNS)) fs.mkdirSync(RUNS, { recursive: true }); }
function writeJsonAtomic(file, obj) {
  ensureRuns();
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}
const stateFile = (id) => path.join(RUNS, id + '.state.json');
const traceFile = (id) => path.join(RUNS, id + '.trace.json');
const validRunId = (id) => /^[A-Za-z0-9_-]{1,64}$/.test(String(id || ''));

function fingerprint(s) {
  if (s == null || s === '') return null;
  return { sha256: crypto.createHash('sha256').update(String(s)).digest('hex'), length: String(s).length };
}
function summarize(obj, stepTool) {
  if (stepTool === 'jev.snapshot' || stepTool === 'desktop.readClipboard') {
    return { redacted: true, fingerprint: fingerprint(obj && obj.snapshot) };
  }
  // 生成/排序/填入结果含候选明文：trace 只记计数与分数，不落原文。
  const kind = tools[stepTool] && tools[stepTool].kind;
  if (kind === 'generative') return { redacted: true, draftCount: obj?.drafts?.length || 0 };
  if (kind === 'rank') return { redacted: true, ranked: (obj?.ranked || []).map((r) => ({ score: r.score })) };
  if (kind === 'fill') return { redacted: true, filled: Boolean(obj?.filled || obj?.written), auto_sent: false };
  try {
    const s = JSON.stringify(obj);
    return s.length > 400 ? s.slice(0, 400) + '…' : s;
  } catch (e) { return String(obj); }
}

/** 落盘脱敏版 record：drafts/ranked/filled 默认不落明文（MOYU_AUDIT_FULL=1 例外）。 */
function redactRecord(record) {
  if (process.env.MOYU_AUDIT_FULL === '1') return record;
  return {
    ...record,
    drafts: record.drafts ? record.drafts.map(() => '[redacted]') : null,
    ranked: record.ranked ? record.ranked.map((r) => ({ score: r.score, text: '[redacted]' })) : null,
    filled: record.filled ? '[redacted]' : null,
    redacted: true,
  };
}

// ---------- 活跃 run 注册表（事件订阅 / 取消 / 完整结果缓存） ----------
const active = new Map(); // runId -> {controller, listeners:Set, promise, lastRecord, state}

function emit(runId, event) {
  const entry = active.get(runId);
  if (!entry) return;
  for (const fn of [...entry.listeners]) {
    try { fn(event); } catch (_) { entry.listeners.delete(fn); }
  }
}
function subscribe(runId, listener) {
  let entry = active.get(runId);
  if (!entry) {
    entry = { controller: null, listeners: new Set(), promise: null, lastRecord: null, state: null };
    active.set(runId, entry);
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (!entry.listeners.size && !entry.promise) active.delete(runId);
  };
}

// ---------- 状态构建 / 持久化 ----------
function normalizePlan(rawPlan) {
  const plan = (Array.isArray(rawPlan) ? rawPlan : []).map((s) => {
    const tool = tools[s && s.tool];
    const args = (s && s.args && typeof s.args === 'object' && !Array.isArray(s.args)) ? s.args : {};
    return {
      id: s && s.id,
      tool: s && s.tool,
      args,
      // 契约驱动：工具声明 requiresApproval 时强制 gate，调用方写 gate:false 无效。
      gate: Boolean((s && s.gate) || (tool && tool.requiresApproval)),
      desc: String((s && s.desc) || (tool && tool.desc) || ''),
      digest: tool ? actionDigest(s.tool, args) : null,
    };
  });
  const seen = new Set();
  for (const s of plan) {
    if (!Number.isInteger(s.id) || s.id < 1 || s.id > 50) {
      throw new AgentError('plan 步骤 id 必须是 1..50 的整数', 'PLAN_INVALID', s.id);
    }
    if (seen.has(s.id)) throw new AgentError('plan 步骤 id 重复: ' + s.id, 'PLAN_INVALID', s.id);
    seen.add(s.id);
  }
  return plan;
}

function createState(provider, opts) {
  const task = String(opts.task || '').slice(0, 4000);
  const runId = validRunId(opts.runId)
    ? String(opts.runId)
    : ('RUN-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase());
  const maxSteps = Math.max(1, Math.min(Number(opts.maxSteps || 20) || 20, 50));
  const budget = {
    maxSteps,
    retry: Math.max(0, Math.min(Number(opts.retry ?? 1) || 0, 3)),
    timeoutMs: opts.timeoutMs ? Math.max(100, Number(opts.timeoutMs) || 8000) : null,
  };
  let plan = [];
  let planError = null;
  try {
    plan = normalizePlan(opts.plan || defaultPlan(task, opts.realMode === true)).slice(0, maxSteps);
  } catch (e) { planError = e; }
  const now = new Date().toISOString();
  return {
    runId,
    status: 'queued',
    taskPreview: task.length > 24 ? task.slice(0, 24) + '…' : task,
    provider: { id: provider.id, model: provider.model, mode: provider.mock ? 'mock' : 'live', requestedMode: provider.mock ? 'mock' : 'live' },
    providerSpec: opts.providerSpec || null,
    realMode: opts.realMode === true,
    plan,
    planError: planError ? { message: planError.message, code: planError.code, step: planError.step || null } : null,
    nextStepIndex: 0,
    completedStepIds: [],
    ctx: { runId, snapshot: task, decision: null, drafts: null, ranked: null, filled: null },
    trace: [],
    pendingAction: null,
    error: null,
    budget,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    result: null,
  };
}

const TERMINAL = new Set(['done', 'failed', 'cancelled']);

function persistState(state) {
  state.updatedAt = new Date().toISOString();
  const copy = JSON.parse(JSON.stringify(state));
  if (TERMINAL.has(state.status)) {
    // 终态不再需要恢复：抹除 ctx 原文与完整结果，只留脱敏版。
    copy.ctx = { runId: state.runId, snapshot: null, decision: state.ctx.decision || null, drafts: null, ranked: null, filled: null };
    if (copy.result) copy.result = redactRecord(copy.result);
  }
  writeJsonAtomic(stateFile(state.runId), copy);
}

function publicState(state, entry) {
  if (!state) return null;
  return {
    runId: state.runId,
    status: state.status,
    task: state.taskPreview,
    provider: state.provider,
    providerSpec: state.providerSpec,
    realMode: state.realMode,
    plan: state.plan,
    completedStepIds: state.completedStepIds,
    pendingAction: state.pendingAction,
    trace: state.trace,
    error: state.error,
    budget: state.budget,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    finishedAt: state.finishedAt,
    // 完整结果仅进程内缓存（落盘为脱敏版）；重启后读到脱敏版属预期。
    result: (entry && entry.lastRecord) || state.result || null,
  };
}

function buildRecord(state) {
  const ctx = state.ctx;
  return {
    runId: state.runId,
    status: state.status,
    task: state.taskPreview,
    provider: state.provider,
    degraded: false,
    degradedSteps: [],
    decision: ctx.decision || null,
    decider: { backend: ctx.decision?.source || 'mock' },
    drafts: ctx.drafts || null,
    ranked: ctx.ranked || null,
    filled: ctx.filled || null,
    auto_sent: false,
    trace: state.trace,
    error: state.error,
    pendingAction: state.pendingAction,
    completedStepIds: state.completedStepIds,
    budget: state.budget,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
  };
}

function isRetryable(err) {
  if (!err) return false;
  if (err.code === 'CANCELLED' || err.code === 'TOOL_ARG_INVALID') return false;
  if (err.retryable === true) return true;
  if (err.retryable === false) return false;
  if (err.code === 'TIMEOUT') return true;
  if (Number.isInteger(err.status)) return err.status === 429 || err.status >= 500;
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(err.code);
}

function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const e = new Error('已取消'); e.code = 'CANCELLED'; e.retryable = false; reject(e); return;
    }
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => {
      clearTimeout(timer);
      const e = new Error('已取消'); e.code = 'CANCELLED'; e.retryable = false; reject(e);
    }, { once: true });
  });
}

/**
 * 执行引擎：从 state.nextStepIndex 继续（新建与 resume 共用）。
 * approvals: {stepId: true|digest}。true 仅进程内兼容；HTTP 层只传 digest。
 */
async function execute(state, provider, opts = {}) {
  const entry = active.get(state.runId) || { listeners: new Set() };
  const controller = new AbortController();
  entry.controller = controller;
  entry.state = state;
  active.set(state.runId, entry);
  const onExternalAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const approvals = opts.approvals || {};
  const askHooks = (opts.askHooks && typeof opts.askHooks === 'object') ? opts.askHooks : {};
  const ctx = state.ctx;
  ctx.runId = state.runId;

  function log(step, event, extra) {
    const item = { ts: new Date().toISOString(), step, event, ...(extra || {}) };
    state.trace.push(item);
    emit(state.runId, { type: 'trace', event: item });
    return item;
  }
  function setStatus(status) {
    state.status = status;
    if (TERMINAL.has(status)) state.finishedAt = new Date().toISOString();
    persistState(state);
    emit(state.runId, { type: 'status', state: publicState(state, entry) });
  }

  try {
    if (state.planError) {
      state.error = state.planError;
      log(0, 'plan_invalid', { error: state.planError.message, code: state.planError.code });
      setStatus('failed');
      return finish(state, entry);
    }
    if (state.nextStepIndex === 0 && state.trace.length === 0) {
      log(0, 'start', {
        runId: state.runId, provider: provider.id, model: provider.model,
        task: fingerprint(ctx.snapshot), steps: state.plan.length, mode: provider.mock ? 'mock' : 'live',
        budget: state.budget,
      });
    } else {
      log(0, 'resume', { runId: state.runId, fromStepIndex: state.nextStepIndex, completedStepIds: state.completedStepIds });
    }
    setStatus('running');
    state.error = null;
    state.pendingAction = null;

    while (state.nextStepIndex < state.plan.length) {
      const step = state.plan[state.nextStepIndex];
      const tool = tools[step.tool];
      const stepStart = Date.now();

      if (controller.signal.aborted) {
        state.error = { message: '运行已取消', code: 'CANCELLED', step: step.id };
        log(step.id, 'cancelled', { tool: step.tool, durationMs: 0 });
        setStatus('cancelled');
        return finish(state, entry);
      }
      if (!tool) {
        state.error = { message: '未知工具: ' + step.tool, code: 'UNKNOWN_TOOL', step: step.id };
        log(step.id, 'unknown_tool', { tool: step.tool, durationMs: Date.now() - stepStart });
        setStatus('failed');
        return finish(state, entry);
      }
      // 参数契约校验：执行前报错，不重试、不进 gate。
      try {
        validateArgs(step.tool, step.args);
      } catch (e) {
        state.error = { message: e.message, code: e.code, step: step.id };
        log(step.id, 'arg_invalid', { tool: step.tool, error: e.message, code: e.code, durationMs: Date.now() - stepStart });
        setStatus('failed');
        return finish(state, entry);
      }
      // 高危强拦：副作用工具在 ask_human 决策下无论审批如何都拒绝。
      if (tool.sideEffect && ctx.decision?.best_action === 'ask_human') {
        state.error = { message: '高危决策：已升级人工，服务端拒绝执行写入动作', code: 'HIGH_RISK_BLOCKED', step: step.id };
        state.pendingAction = null;
        log(step.id, 'blocked_high_risk', { tool: step.tool, desc: step.desc, reason: 'ask_human', digest: step.digest, durationMs: Date.now() - stepStart });
        setStatus('awaiting_approval');
        return finish(state, entry);
      }
      // 审批门禁：绑定动作 digest。true 为进程内兼容，digest 必须精确匹配。
      if (step.gate) {
        const granted = approvals[step.id];
        if (granted !== true && granted !== step.digest) {
          state.pendingAction = { step: step.id, tool: step.tool, args: step.args, desc: step.desc, digest: step.digest };
          state.error = granted
            ? { message: '审批绑定的动作与当前计划不一致（参数已变化），请重新批准', code: 'APPROVAL_DIGEST_MISMATCH', step: step.id }
            : null;
          log(step.id, 'blocked_by_gate', {
            tool: step.tool, desc: step.desc, digest: step.digest,
            reason: granted ? 'digest_mismatch' : 'awaiting_approval',
            durationMs: Date.now() - stepStart,
          });
          setStatus('awaiting_approval');
          return finish(state, entry);
        }
        log(step.id, 'gate_approved', { tool: step.tool, digest: step.digest, via: granted === true ? 'in_process' : 'digest' });
      }
      // U2 生成前询问。
      if (tool.kind === 'generative' && typeof askHooks.beforeGenerate === 'function') {
        let before;
        try {
          before = await askHooks.beforeGenerate({ runId: state.runId, stepId: step.id, kind: 'before', tool: step.tool, summary: step.desc || '生成内容', digest: step.digest });
        } catch (e) { before = { approved: false, reason: e.message }; }
        if (!before || before.approved !== true) {
          state.pendingAction = { step: step.id, tool: step.tool, args: step.args, desc: step.desc, digest: step.digest };
          state.error = { message: '生成前询问未通过，未执行生成', code: 'ASK_BEFORE_DECLINED', step: step.id };
          log(step.id, 'ask_before_declined', { tool: step.tool, reason: before?.reason || 'user declined', digest: step.digest });
          setStatus('awaiting_approval');
          return finish(state, entry);
        }
        log(step.id, 'ask_before_approved', { tool: step.tool, digest: step.digest });
      }

      // 执行 + 安全重试：仅幂等工具 + 可重试错误；副作用工具绝不自动重试。
      const maxAttempts = tool.idempotent ? state.budget.retry + 1 : 1;
      let result = null;
      let lastErr = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const attemptCtrl = new AbortController();
        const onRunAbort = () => attemptCtrl.abort();
        if (controller.signal.aborted) attemptCtrl.abort();
        else controller.signal.addEventListener('abort', onRunAbort, { once: true });
        const timeoutMs = state.budget.timeoutMs || tool.timeoutMs || 8000;
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; attemptCtrl.abort(); }, timeoutMs);
        try {
          ctx.signal = attemptCtrl.signal;
          result = await Promise.race([
            Promise.resolve().then(() => tool.run(provider, step.args || {}, ctx, { signal: attemptCtrl.signal })),
            new Promise((_, rej) => {
              attemptCtrl.signal.addEventListener('abort', () => {
                const e = new Error(timedOut ? '工具超时' : '运行已取消');
                e.code = timedOut ? 'TIMEOUT' : 'CANCELLED';
                e.retryable = timedOut;
                rej(e);
              }, { once: true });
            }),
          ]);
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          if (controller.signal.aborted && e.code !== 'TIMEOUT') {
            lastErr = Object.assign(new Error('运行已取消'), { code: 'CANCELLED', retryable: false });
          }
          const willRetry = attempt < maxAttempts && tool.idempotent && isRetryable(lastErr);
          log(step.id, willRetry ? 'retry' : 'attempt_failed', {
            tool: step.tool, attempt, error: lastErr.message, code: lastErr.code || null,
            retryable: isRetryable(lastErr), idempotent: tool.idempotent,
          });
          if (!willRetry) break;
          try { await abortableDelay(50 * attempt, controller.signal); }
          catch (e2) { lastErr = e2; break; }
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', onRunAbort);
          ctx.signal = controller.signal;
        }
      }

      if (lastErr) {
        const durationMs = Date.now() - stepStart;
        if (lastErr.code === 'CANCELLED' || controller.signal.aborted) {
          state.error = { message: '运行已取消', code: 'CANCELLED', step: step.id };
          log(step.id, 'cancelled', { tool: step.tool, durationMs });
          setStatus('cancelled');
          return finish(state, entry);
        }
        if (tool.kind === 'decision') {
          state.error = { message: '决策模型调用失败且禁止降级为 mock，已转人工', code: 'DECISION_DEGRADE_FORBIDDEN', step: step.id };
          log(step.id, 'degrade_forbidden', { tool: step.tool, reason: lastErr.message, durationMs });
        } else {
          // 不再降级 mock：失败即 failed，trace 保留，避免模拟结果冒充真实。
          state.error = { message: lastErr.message, code: lastErr.code || 'TOOL_FAILED', step: step.id };
          log(step.id, 'failed', { tool: step.tool, error: lastErr.message, code: state.error.code, durationMs });
        }
        setStatus('failed');
        return finish(state, entry);
      }

      log(step.id, 'observe', {
        tool: step.tool, digest: step.digest,
        result: summarize(result, step.tool),
        durationMs: Date.now() - stepStart,
      });
      state.completedStepIds.push(step.id);
      state.nextStepIndex += 1;
      persistState(state);

      // U2 完成后询问：未采用则产物作废，停在当前步之后等待重新处理。
      if (tool.kind === 'generative' && typeof askHooks.afterGenerate === 'function') {
        let after;
        try {
          after = await askHooks.afterGenerate({
            runId: state.runId, stepId: step.id, kind: 'after', tool: step.tool,
            summary: step.desc || '生成内容',
            draftCount: Array.isArray(ctx.drafts) ? ctx.drafts.length : 0,
            disclosure: 'AI 生成草稿，未经发送；最终措辞由用户确认。',
          });
        } catch (e) { after = { approved: false, action: 'discard', reason: e.message }; }
        const action = after?.action || (after?.approved === true ? 'adopt' : 'discard');
        log(step.id, 'ask_after', { tool: step.tool, action, reason: after?.reason || null });
        if (action !== 'adopt') {
          ctx.drafts = null; ctx.ranked = null; ctx.filled = null;
          state.nextStepIndex -= 1;
          state.completedStepIds = state.completedStepIds.filter((id) => id !== step.id);
          state.pendingAction = { step: step.id, tool: step.tool, args: step.args, desc: step.desc, digest: step.digest };
          state.error = { message: '完成后询问未采用，产物已作废', code: 'ASK_AFTER_NOT_ADOPTED', step: step.id };
          setStatus('awaiting_approval');
          return finish(state, entry);
        }
        persistState(state);
      }
    }

    state.error = null;
    state.pendingAction = null;
    log(state.plan.length + 1, 'done', { filled: fingerprint(ctx.filled), auto_sent: false });
    setStatus('done');
    return finish(state, entry);
  } finally {
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
    entry.controller = null;
  }
}

function finish(state, entry) {
  const record = buildRecord(state);
  state.result = record;
  entry.lastRecord = record;
  entry.state = state;
  writeJsonAtomic(traceFile(state.runId), redactRecord(record));
  persistState(state);
  emit(state.runId, { type: 'status', state: publicState(state, entry) });
  pruneRuns();
  return record;
}

/** 同步兼容入口：等待执行到终态/待批后返回完整 record。 */
async function run(provider, opts = {}) {
  const state = createState(provider, opts);
  const entry = { controller: null, listeners: new Set(), promise: null, lastRecord: null, state };
  active.set(state.runId, entry);
  persistState(state);
  try {
    return await execute(state, provider, opts);
  } finally {
    if (!entry.listeners.size) active.delete(state.runId);
  }
}

/** 异步入口：立即返回公开状态，后台执行。 */
function startRun(provider, opts = {}) {
  const state = createState(provider, opts);
  const entry = { controller: null, listeners: new Set(), promise: null, lastRecord: null, state };
  active.set(state.runId, entry);
  persistState(state);
  entry.promise = new Promise((resolve) => {
    setImmediate(async () => {
      try { resolve(await execute(state, provider, opts)); }
      catch (e) {
        state.error = { message: e.message, code: e.code || 'RUN_FAILED', step: e.step || null };
        state.status = 'failed';
        state.finishedAt = new Date().toISOString();
        resolve(finish(state, entry));
      } finally {
        entry.promise = null;
        if (!entry.listeners.size && TERMINAL.has(state.status)) {
          // 保留 lastRecord 供前端取完整结果；无监听且终态后延迟清理注册表。
          setTimeout(() => { if (!entry.listeners.size) active.delete(state.runId); }, 60_000).unref?.();
        }
      }
    });
  });
  return publicState(state, entry);
}

/** 从 gate 拦截处恢复：不重跑已完成步。provider 由调用方按 providerSpec 重建。 */
function resumeRun(provider, runId, opts = {}) {
  const state = loadState(runId);
  if (!state) {
    const e = new Error('run 不存在'); e.code = 'RUN_NOT_FOUND'; throw e;
  }
  if (state.status !== 'awaiting_approval' || !state.pendingAction) {
    const e = new Error(`run 当前状态 ${state.status} 不可恢复`); e.code = 'RUN_NOT_RESUMABLE'; throw e;
  }
  const existing = active.get(runId);
  if (existing && existing.promise) {
    const e = new Error('run 正在执行中'); e.code = 'RUN_BUSY'; throw e;
  }
  const entry = existing || { controller: null, listeners: new Set(), promise: null, lastRecord: null, state };
  entry.state = state;
  active.set(runId, entry);
  state.status = 'queued';
  state.pendingAction = null;
  persistState(state);
  entry.promise = new Promise((resolve) => {
    setImmediate(async () => {
      try { resolve(await execute(state, provider, opts)); }
      catch (e) {
        state.error = { message: e.message, code: e.code || 'RUN_FAILED', step: e.step || null };
        state.status = 'failed';
        state.finishedAt = new Date().toISOString();
        resolve(finish(state, entry));
      } finally { entry.promise = null; }
    });
  });
  return publicState(state, entry);
}

function loadState(runId) {
  if (!validRunId(runId)) return null;
  const entry = active.get(runId);
  if (entry && entry.state) return entry.state;
  return readJson(stateFile(runId));
}

function getRunState(runId) {
  const state = loadState(runId);
  if (!state) return null;
  return publicState(state, active.get(runId));
}

function listRunStates() {
  ensureRuns();
  return fs.readdirSync(RUNS).filter((f) => f.endsWith('.state.json')).map((f) => {
    const id = f.replace(/\.state\.json$/, '');
    const s = getRunState(id);
    return s ? {
      runId: s.runId, status: s.status, task: s.task, provider: s.provider,
      pendingAction: s.pendingAction, startedAt: s.startedAt, updatedAt: s.updatedAt, finishedAt: s.finishedAt,
    } : { file: f, status: 'corrupt' };
  }).reverse();
}

function cancelRun(runId) {
  const state = loadState(runId);
  if (!state) return null;
  const entry = active.get(runId);
  if (entry && entry.controller) {
    entry.controller.abort();
    return publicState(state, entry);
  }
  if (state.status === 'queued' || state.status === 'awaiting_approval' || state.status === 'running') {
    state.status = 'cancelled';
    state.error = { message: '运行已取消', code: 'CANCELLED', step: state.pendingAction?.step || null };
    state.pendingAction = null;
    state.finishedAt = new Date().toISOString();
    state.trace.push({ ts: new Date().toISOString(), step: 0, event: 'cancelled' });
    const record = buildRecord(state);
    state.result = record;
    if (entry) { entry.lastRecord = record; entry.state = state; }
    writeJsonAtomic(traceFile(runId), redactRecord(record));
    persistState(state);
    emit(runId, { type: 'status', state: publicState(state, entry) });
  }
  return publicState(state, entry);
}

/** 等待异步 run 到达终态/待批（测试与服务端内部用）。 */
async function whenSettled(runId) {
  const entry = active.get(runId);
  if (entry && entry.promise) return entry.promise;
  const state = loadState(runId);
  if (!state) return null;
  return (entry && entry.lastRecord) || state.result || buildRecord(state);
}

function listRuns() {
  ensureRuns();
  const byId = new Map();
  for (const f of fs.readdirSync(RUNS).filter((x) => x.endsWith('.trace.json'))) {
    const id = f.replace(/\.trace\.json$/, '');
    const j = readJson(path.join(RUNS, f));
    if (j) byId.set(id, { runId: j.runId, status: j.status, task: j.task, provider: j.provider, ts: j.trace?.[0]?.ts });
    else byId.set(id, { file: f, status: 'corrupt' });
  }
  // 异步 run 在 trace 落盘前也要出现在列表里；状态文件为准。
  for (const s of listRunStates()) {
    if (s.runId) byId.set(s.runId, { runId: s.runId, status: s.status, task: s.task, provider: s.provider, ts: s.startedAt });
  }
  return [...byId.values()].reverse();
}

function getRun(runId) {
  if (!validRunId(runId)) return null;
  const entry = active.get(runId);
  if (entry && entry.lastRecord) return entry.lastRecord;
  return readJson(traceFile(runId));
}

/**
 * 保留期清理：默认保留 7 天、最多 100 个 run，trace/audit/state 同进同退。
 * 活跃 run 不清理。MOYU_RUN_TTL_DAYS / MOYU_RUN_MAX 可调，0 关闭对应策略。
 */
function pruneRuns() {
  if (!fs.existsSync(RUNS)) return 0;
  const ttlDays = Number(process.env.MOYU_RUN_TTL_DAYS ?? 7);
  const maxRuns = Number(process.env.MOYU_RUN_MAX ?? 100);
  const files = fs.readdirSync(RUNS).filter((f) => /^[A-Za-z0-9_-]+\.(trace|audit|state)\.json$/.test(f));
  const now = Date.now();
  let removed = 0;
  const byRun = new Map();
  for (const f of files) {
    const id = f.replace(/\.(trace|audit|state)\.json$/, '');
    const stat = fs.statSync(path.join(RUNS, f));
    const prev = byRun.get(id);
    if (!prev || stat.mtimeMs < prev.mtimeMs) byRun.set(id, { mtimeMs: stat.mtimeMs, files: prev ? prev.files.concat(f) : [f] });
    else prev.files.push(f);
  }
  const ordered = [...byRun.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
  let keep = ttlDays > 0 ? ordered.filter(([, v]) => (now - v.mtimeMs) / 86400000 <= ttlDays) : ordered.slice();
  if (maxRuns > 0 && keep.length > maxRuns) keep = keep.slice(-maxRuns);
  const keepIds = new Set(keep.map(([id]) => id));
  for (const [id, v] of ordered) {
    if (keepIds.has(id)) continue;
    const entry = active.get(id);
    if (entry && entry.promise) continue;
    for (const f of v.files) { try { fs.unlinkSync(path.join(RUNS, f)); removed++; } catch (_) {} }
    active.delete(id);
  }
  return removed;
}

function deleteRun(runId) {
  if (!validRunId(runId)) return false;
  const entry = active.get(runId);
  if (entry && entry.controller) entry.controller.abort();
  let removed = 0;
  for (const suffix of ['.trace.json', '.audit.json', '.state.json']) {
    const f = path.join(RUNS, runId + suffix);
    if (fs.existsSync(f)) { fs.unlinkSync(f); removed++; }
  }
  active.delete(runId);
  return removed > 0;
}

function clearRuns() {
  if (!fs.existsSync(RUNS)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(RUNS)) {
    if (/^[A-Za-z0-9_-]+\.(trace|audit|state)\.json$/.test(f)) {
      const id = f.replace(/\.(trace|audit|state)\.json$/, '');
      const entry = active.get(id);
      if (entry && entry.promise) continue;
      fs.unlinkSync(path.join(RUNS, f)); n++;
    }
  }
  return n;
}

module.exports = {
  run, startRun, resumeRun, cancelRun, whenSettled, subscribe,
  defaultPlan, listRuns, getRun, getRunState, listRunStates,
  deleteRun, clearRuns, pruneRuns, AgentError,
};
