'use strict';

/**
 * agent framework v2 测试：工具契约 / 审批 digest / 安全重试 / 取消 /
 * 异步状态机 / resume 不重跑 / 落盘脱敏 / HTTP 异步+SSE。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('node:child_process');

const RUNS = path.join(__dirname, '.tmp-runs-agent-v2');
process.env.MOYU_RUNS_DIR = RUNS;

const agent = require('../lib/agent');
const jevTools = require('../lib/jev-tools');
const { makeProvider } = require('../lib/models');
const mock = makeProvider({ preset: 'mock' });

test.beforeEach(() => { try { fs.rmSync(RUNS, { recursive: true, force: true }); } catch (_) {} });
test.after(() => { try { fs.rmSync(RUNS, { recursive: true, force: true }); } catch (_) {} });

async function waitStatus(runId, wanted, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = agent.getRunState(runId);
    if (st && wanted.includes(st.status)) return st;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等待状态超时: ' + wanted.join(','));
}

// ---------- 阶段一：工具契约 ----------
test('契约: listTools 返回元数据，validateArgs 拒绝非法参数', () => {
  const list = jevTools.listTools();
  const fill = list.find((t) => t.name === 'jev.fill');
  assert.equal(fill.risk, 'write');
  assert.equal(fill.sideEffect, true);
  assert.equal(fill.idempotent, false);
  assert.equal(fill.requiresApproval, true);
  assert.ok(fill.inputSchema && fill.output && fill.timeoutMs > 0);
  const decide = list.find((t) => t.name === 'jev.decide');
  assert.equal(decide.kind, 'decision');
  assert.equal(decide.idempotent, true);
  assert.throws(() => jevTools.validateArgs('jev.fill', { index: -1 }), /参数不合契约/);
  assert.throws(() => jevTools.validateArgs('jev.fill', { index: 0, evil: 1 }), /不是允许的参数/);
  assert.throws(() => jevTools.validateArgs('nope.tool', {}), /未知工具/);
  assert.equal(jevTools.validateArgs('jev.fill', { index: 1 }), true);
});

test('契约: 参数不合 schema 执行前 failed 且不重试', async () => {
  const r = await agent.run(mock, {
    task: 'x',
    plan: [{ id: 1, tool: 'jev.fill', args: { index: -1 } }],
    approvals: { 1: true },
    retry: 3,
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'TOOL_ARG_INVALID');
  assert.ok(r.trace.some((t) => t.event === 'arg_invalid'));
  assert.ok(!r.trace.some((t) => t.event === 'retry'));
});

// ---------- 阶段一：审批绑定动作 digest ----------
test('审批: digest 与参数绑定，参数变化则 gate 拦截', async () => {
  const plan = agent.defaultPlan('周末约饭');
  const fillStep = plan.find((s) => s.id === 5);
  const wrongDigest = jevTools.actionDigest('jev.fill', { index: 1 });
  const rightDigest = jevTools.actionDigest(fillStep.tool, fillStep.args);
  assert.notEqual(wrongDigest, rightDigest);

  const blocked = await agent.run(mock, {
    task: '周末约饭', plan,
    approvals: { 3: true, 5: wrongDigest },
  });
  assert.equal(blocked.status, 'awaiting_approval');
  assert.equal(blocked.error.code, 'APPROVAL_DIGEST_MISMATCH');
  assert.equal(blocked.pendingAction.digest, rightDigest);
  assert.equal(blocked.filled, null);

  const ok = await agent.run(mock, {
    task: '周末约饭', plan: agent.defaultPlan('周末约饭'),
    approvals: { 3: jevTools.actionDigest('llm.draft', {}), 5: rightDigest },
  });
  assert.equal(ok.status, 'done');
  assert.ok(ok.filled);
  assert.ok(ok.trace.some((t) => t.event === 'gate_approved' && t.via === 'digest'));
  assert.ok(ok.trace.every((t) => t.event !== 'observe' || typeof t.durationMs === 'number'));
  assert.ok(ok.startedAt && ok.finishedAt && ok.budget.maxSteps > 0);
});

// ---------- 阶段一：安全重试 ----------
test('重试: 副作用工具即使可重试错误也不自动重试', async () => {
  const orig = jevTools.tools['jev.fill'].run;
  let calls = 0;
  jevTools.tools['jev.fill'].run = async () => {
    calls++;
    const e = new Error('上游 500'); e.status = 500; throw e;
  };
  try {
    const r = await agent.run(mock, {
      task: '周末约饭', retry: 3, approvals: { 3: true, 5: true },
    });
    assert.equal(r.status, 'failed');
    assert.equal(calls, 1, '副作用工具只能执行一次');
  } finally { jevTools.tools['jev.fill'].run = orig; }
});

test('重试: 幂等工具遇 500 可重试并成功', async () => {
  const orig = jevTools.tools['jev.rank'].run;
  let calls = 0;
  jevTools.tools['jev.rank'].run = async (provider, args, ctx, opts) => {
    calls++;
    if (calls === 1) { const e = new Error('上游 500'); e.status = 500; throw e; }
    return orig(provider, args, ctx, opts);
  };
  try {
    const r = await agent.run(mock, {
      task: '周末约饭', retry: 2, approvals: { 3: true, 5: true },
    });
    assert.equal(r.status, 'done');
    assert.equal(calls, 2);
    assert.ok(r.trace.some((t) => t.event === 'retry' && t.tool === 'jev.rank'));
  } finally { jevTools.tools['jev.rank'].run = orig; }
});

test('重试: 幂等工具遇不可重试错误不重试', async () => {
  const orig = jevTools.tools['jev.rank'].run;
  let calls = 0;
  jevTools.tools['jev.rank'].run = async () => {
    calls++;
    const e = new Error('参数错误'); e.status = 400; throw e;
  };
  try {
    const r = await agent.run(mock, {
      task: '周末约饭', retry: 3, approvals: { 3: true, 5: true },
    });
    assert.equal(r.status, 'failed');
    assert.equal(calls, 1);
  } finally { jevTools.tools['jev.rank'].run = orig; }
});

// ---------- 阶段一：取消 + 落盘脱敏 ----------
test('取消: AbortSignal 中断挂起的模型调用，状态 cancelled', async () => {
  let call = 0;
  const hanging = {
    id: 'hang', model: 'x', mock: false,
    chat(messages, opts = {}) {
      call++;
      if (call === 1) {
        return Promise.resolve({ content: JSON.stringify({ intent: '闲聊', danger: 2, should_reply_now: true, best_action: 'draft', confidence: 0.9 }) });
      }
      return new Promise((_, reject) => {
        opts.signal?.addEventListener('abort', () => {
          const e = new Error('已取消'); e.code = 'CANCELLED'; reject(e);
        }, { once: true });
      });
    },
  };
  const st = agent.startRun(hanging, { task: '周末约饭', approvals: { 3: true, 5: true } });
  await new Promise((r) => setTimeout(r, 100));
  agent.cancelRun(st.runId);
  const record = await agent.whenSettled(st.runId);
  assert.equal(record.status, 'cancelled');
  assert.equal(record.error.code, 'CANCELLED');
  assert.equal(agent.getRunState(st.runId).status, 'cancelled');
});

test('脱敏: trace 落盘 drafts/filled 脱敏，返回值完整，终态 state 抹除 ctx 原文', async () => {
  const r = await agent.run(mock, { task: '周末约饭', runId: 'redact-v2', approvals: { 3: true, 5: true } });
  assert.equal(r.status, 'done');
  assert.ok(r.drafts.length > 0 && r.filled, '返回值保留完整内容供前端展示');
  const traceRaw = fs.readFileSync(path.join(RUNS, 'redact-v2.trace.json'), 'utf8');
  assert.ok(!traceRaw.includes(r.filled), 'trace 文件不应含 filled 明文');
  assert.ok(traceRaw.includes('[redacted]'));
  const fromDisk = agent.getRun('redact-v2');
  assert.deepEqual(fromDisk.drafts, r.drafts.map(() => '[redacted]'));
  const state = JSON.parse(fs.readFileSync(path.join(RUNS, 'redact-v2.state.json'), 'utf8'));
  assert.equal(state.ctx.snapshot, null);
  assert.equal(state.ctx.drafts, null);
  // Windows 的 stat.mode 不表示 ACL；仅 POSIX 断言权限位。
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(RUNS, 'redact-v2.state.json')).mode & 0o777, 0o600);
  }
});

// ---------- 阶段二：异步状态机 + resume ----------
test('异步+resume: gate 拦截后批准续跑，不重跑已完成步', async () => {
  let decideCalls = 0;
  let draftCalls = 0;
  const counting = {
    id: 'count', model: 'x', mock: false,
    async chat(messages) {
      const sys = messages.find((m) => m.role === 'system')?.content || '';
      if (/jev_decide/.test(sys)) {
        decideCalls++;
        return { content: JSON.stringify({ intent: '闲聊', danger: 2, should_reply_now: true, best_action: 'draft', confidence: 0.9 }) };
      }
      draftCalls++;
      return { content: JSON.stringify(['好呀，周末见', '周六方便吗', '想你了']) };
    },
  };
  const st = agent.startRun(counting, { task: '周末约饭', approvals: {} });
  assert.ok(st.runId && ['queued', 'running'].includes(st.status), 'startRun 立即返回');

  const waiting1 = await waitStatus(st.runId, ['awaiting_approval']);
  assert.equal(waiting1.pendingAction.step, 3);
  assert.deepEqual(waiting1.completedStepIds, [1, 2]);
  assert.ok(fs.existsSync(path.join(RUNS, st.runId + '.state.json')));

  agent.resumeRun(counting, st.runId, { approvals: { 3: waiting1.pendingAction.digest } });
  const waiting2 = await waitStatus(st.runId, ['awaiting_approval']);
  assert.equal(waiting2.pendingAction.step, 5);
  assert.deepEqual(waiting2.completedStepIds, [1, 2, 3, 4]);

  agent.resumeRun(counting, st.runId, { approvals: { 5: waiting2.pendingAction.digest } });
  const record = await agent.whenSettled(st.runId);
  assert.equal(record.status, 'done');
  assert.ok(record.filled);
  assert.equal(decideCalls, 1, 'decide 不应重跑');
  assert.equal(draftCalls, 1, 'draft 不应重跑');
  assert.ok(agent.listRunStates().some((s) => s.runId === st.runId && s.status === 'done'));
  assert.throws(() => agent.resumeRun(counting, st.runId, { approvals: {} }), /不可恢复/);
});

test('异步: cancel awaiting_approval 的 run', async () => {
  const st = agent.startRun(mock, { task: '周末约饭', approvals: {} });
  await waitStatus(st.runId, ['awaiting_approval']);
  const cancelled = agent.cancelRun(st.runId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(agent.getRunState(st.runId).status, 'cancelled');
});

// ---------- HTTP：异步创建 / SSE / resume / cancel ----------
const PORT = 3287 + (process.pid % 100);
const BASE = `http://127.0.0.1:${PORT}`;
let child;
async function httpApi(pathname, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers['X-Moyu-Token'] = token;
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let json = null;
  try { json = await r.json(); } catch (_) {}
  return { status: r.status, json };
}
test.before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      MOYU_PORT: String(PORT),
      MOYU_RUNS_DIR: path.join(__dirname, '.tmp-runs-agent-v2-http'),
      MOYU_TIMETABLE_FILE: path.join(__dirname, '.tmp-timetable-v2.json'),
      MOYU_PROFILE_FILE: path.join(__dirname, '.tmp-profile-v2.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE + '/'); if (r.ok) return; } catch (_) {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server 启动超时');
});
test.after(() => {
  if (child && !child.killed) child.kill();
  for (const f of ['.tmp-runs-agent-v2-http', '.tmp-timetable-v2.json', '.tmp-profile-v2.json']) {
    try { fs.rmSync(path.join(__dirname, f), { recursive: true, force: true }); } catch (_) {}
  }
});

test('HTTP: 异步 run 202 + state + approval actions + resume 到 done + SSE 回放', async () => {
  const html = await (await fetch(BASE + '/')).text();
  const token = html.match(/name="moyu-token" content="([a-f0-9]+)"/)[1];

  const created = await httpApi('/api/agent/runs', { method: 'POST', token, body: { preset: 'mock', task: '周末约饭' } });
  assert.equal(created.status, 202);
  const runId = created.json.runId;
  assert.ok(runId);

  async function pollState(wanted) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const r = await httpApi(`/api/agent/runs/${runId}/state`, { token });
      if (wanted.includes(r.json.status)) return r.json;
      await new Promise((res) => setTimeout(res, 30));
    }
    throw new Error('poll 超时');
  }

  let st = await pollState(['awaiting_approval']);
  assert.equal(st.pendingAction.step, 3);

  // SSE：回放 trace + status，读到首块即断开
  const ctrl = new AbortController();
  const sse = await fetch(`${BASE}/api/agent/runs/${runId}/events`, {
    headers: { 'X-Moyu-Token': token }, signal: ctrl.signal,
  });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type'), /text\/event-stream/);
  const reader = sse.body.getReader();
  const first = await reader.read();
  const text = new TextDecoder().decode(first.value);
  assert.match(text, /"type":"(trace|status)"/);
  ctrl.abort();

  for (const step of [3, 5]) {
    const grant = await httpApi('/api/agent/approval', {
      method: 'POST', token,
      body: { actions: [{ step: st.pendingAction.step, tool: st.pendingAction.tool, args: st.pendingAction.args }] },
    });
    assert.equal(grant.status, 200);
    assert.equal(grant.json.actions[0].digest, st.pendingAction.digest);
    const resumed = await httpApi(`/api/agent/runs/${runId}/resume`, {
      method: 'POST', token, body: { approvalToken: grant.json.token },
    });
    assert.equal(resumed.status, 202);
    st = await pollState(step === 3 ? ['awaiting_approval'] : ['done']);
  }
  assert.equal(st.status, 'done');
  assert.ok(st.result.filled, 'state.result 含完整结果供前端展示');

  // cancel 接口
  const c2 = await httpApi('/api/agent/runs', { method: 'POST', token, body: { preset: 'mock', task: '周末约饭' } });
  const id2 = c2.json.runId;
  const deadline = Date.now() + 5000;
  for (;;) {
    const r = await httpApi(`/api/agent/runs/${id2}/state`, { token });
    if (r.json.status === 'awaiting_approval' || Date.now() > deadline) break;
    await new Promise((res) => setTimeout(res, 30));
  }
  const cancelled = await httpApi(`/api/agent/runs/${id2}/cancel`, { method: 'POST', token, body: {} });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.status, 'cancelled');
});
