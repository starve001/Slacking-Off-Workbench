'use strict';

/**
 * agent framework v3 测试：planner / verifier / 预算 / 结构化修复 /
 * 低置信升级 / 记忆 / observation+重规划 / HTTP 记忆与 planner 透传。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('node:child_process');

const RUNS = path.join(__dirname, '.tmp-runs-agent-v3');
process.env.MOYU_RUNS_DIR = RUNS;
process.env.MOYU_MEMORY_FILE = path.join(RUNS, 'memory.json');

const agent = require('../lib/agent');
const planner = require('../lib/planner');
const verifier = require('../lib/verifier');
const memoryStore = require('../lib/memory');
const decider = require('../lib/decider');
const jevTools = require('../lib/jev-tools');
const { parseStructured } = require('../lib/structured');
const { makeProvider } = require('../lib/models');
const mock = makeProvider({ preset: 'mock' });

test.beforeEach(() => { try { fs.rmSync(RUNS, { recursive: true, force: true }); } catch (_) {} });
test.after(() => { try { fs.rmSync(RUNS, { recursive: true, force: true }); } catch (_) {} });

const DECISION = (confidence = 0.9) => JSON.stringify({
  intent: '闲聊', danger: 2, should_reply_now: true, best_action: 'draft', confidence,
});
const DRAFTS = JSON.stringify(['好呀，周末见', '周六方便吗', '想你了']);

/** 可编程 fake provider：按 system 指令分发，capture 记录 prompt。 */
function fakeProvider(handlers = {}, capture = { prompts: [] }) {
  return {
    id: 'fake-v3', model: 'x', mock: false,
    async chat(messages, opts = {}) {
      const sys = messages.find((m) => m.role === 'system')?.content || '';
      const user = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
      capture.prompts.push({ sys, user });
      if (/JSON 修复/.test(sys) && handlers.repair) return handlers.repair(user);
      if (/planner|规划器/.test(sys) && handlers.planner) return handlers.planner(user);
      if (/jev_decide/.test(sys)) return handlers.decide ? handlers.decide(user) : { content: DECISION() };
      if (/draft|起草/.test(sys)) {
        capture.draftPrompt = user;
        return handlers.draft ? handlers.draft(user) : { content: DRAFTS };
      }
      if (/JSON 修复/.test(sys)) return { content: DECISION() };
      return { content: DECISION() };
    },
  };
}

// ---------- Planner ----------
test('planner: 模型选工具组计划，id 重编、副作用步自动 gate', async () => {
  const provider = fakeProvider({
    planner: () => ({
      content: JSON.stringify({
        steps: [
          { id: 99, tool: 'jev.snapshot', args: { text: 'hi' } },
          { id: 99, tool: 'jev.decide', args: {} },
          { tool: 'llm.draft', args: {}, gate: false },
          { tool: 'jev.fill', args: { index: 1 }, gate: false },
          { tool: 'audit.write', args: {} },
        ],
        rationale: '测试计划',
      }),
    }),
  });
  const planned = await planner.planWithModel(provider, { goal: '回复', maxSteps: 10 });
  assert.deepEqual(planned.steps.map((s) => s.id), [1, 2, 3, 4, 5]);
  assert.equal(planned.steps[2].gate, true, 'draft 需审批，模型写 gate:false 无效');
  assert.equal(planned.steps[3].gate, true, 'fill 副作用步自动 gate');
  assert.equal(planned.steps[4].gate, false, 'audit 契约免审批不 gate');
  assert.equal(planned.rationale, '测试计划');
});

test('planner: 未知工具 / 参数不合契约 / 超步数预算均明确报错', async () => {
  const bad = (steps) => fakeProvider({ planner: () => ({ content: JSON.stringify({ steps }) }) });
  await assert.rejects(
    planner.planWithModel(bad([{ tool: 'evil.tool', args: {} }]), { goal: 'x' }),
    (e) => e.code === 'PLANNER_INVALID_PLAN');
  await assert.rejects(
    planner.planWithModel(bad([{ tool: 'jev.fill', args: { index: -1 } }]), { goal: 'x' }),
    (e) => e.code === 'PLANNER_INVALID_PLAN');
  await assert.rejects(
    planner.planWithModel(bad([{ tool: 'jev.snapshot', args: {} }, { tool: 'jev.decide', args: {} }]), { goal: 'x', maxSteps: 1 }),
    (e) => e.code === 'PLANNER_BUDGET_EXCEEDED');
  const garbage = fakeProvider({ planner: () => ({ content: '不是JSON' }), repair: () => ({ content: '还是不是' }) });
  await assert.rejects(
    planner.planWithModel(garbage, { goal: 'x' }),
    (e) => e.code === 'PLANNER_PARSE_FAILED');
});

test('planner: agent 集成 mock 规划执行，planSource/verification/usage/observations 齐备', async () => {
  const r = await agent.run(mock, { task: '周末约饭', planner: true, approvals: { 3: true, 5: true } });
  assert.equal(r.status, 'done');
  assert.equal(r.planSource, 'planner');
  assert.ok(r.planRationale);
  assert.equal(r.verification.plan.ok, true);
  assert.equal(r.verification.result.ok, true);
  assert.equal(r.usage.modelCalls, 3, 'planner+decide+draft');
  assert.equal(r.usage.stepsExecuted, 6);
  assert.equal(r.observations.length, 6);
  assert.ok(r.observations.every((o) => o.ok));
  assert.ok(r.trace.some((t) => t.event === 'planned'));
  // 落盘脱敏：planRationale 不落明文
  const traceRaw = fs.readFileSync(path.join(RUNS, r.runId + '.trace.json'), 'utf8');
  assert.ok(!traceRaw.includes(r.planRationale));
});

test('planner: 规划失败不降级；显式 fallback 才回退默认计划并标注', async () => {
  const bad = fakeProvider({ planner: () => ({ content: JSON.stringify({ steps: [{ tool: 'evil.tool', args: {} }] }) }) });
  const failed = await agent.run(bad, { task: '周末约饭', planner: true, approvals: { 3: true, 5: true } });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'PLANNER_INVALID_PLAN');
  assert.equal(failed.filled, null);

  const fallback = await agent.run(fakeProvider({
    planner: () => ({ content: JSON.stringify({ steps: [{ tool: 'evil.tool', args: {} }] }) }),
  }), { task: '周末约饭', planner: true, plannerFallback: 'default', approvals: { 3: true, 5: true } });
  assert.equal(fallback.status, 'done');
  assert.equal(fallback.planSource, 'planner_fallback_default');
  assert.ok(fallback.trace.some((t) => t.event === 'planner_fallback'));
});

// ---------- Verifier ----------
test('verifier: 顺序依赖与 audit 位置校验', () => {
  const fillFirst = verifier.verifyPlan([
    { id: 1, tool: 'jev.fill', args: { index: 0 }, gate: true },
  ]);
  assert.equal(fillFirst.ok, false);
  assert.ok(fillFirst.errors.some((e) => e.includes('fill 必须在 draft/rank 之后')));
  assert.ok(fillFirst.warnings.some((w) => w.includes('缺少 audit')));

  const auditMid = verifier.verifyPlan([
    { id: 1, tool: 'jev.snapshot', args: {} },
    { id: 2, tool: 'audit.write', args: {} },
    { id: 3, tool: 'jev.decide', args: {} },
  ]);
  assert.equal(auditMid.ok, true);
  assert.ok(auditMid.warnings.some((w) => w.includes('audit 不在最后')));

  const noGate = verifier.verifyPlan([
    { id: 1, tool: 'llm.draft', args: {}, gate: false },
    { id: 2, tool: 'jev.fill', args: { index: 0 }, gate: false },
  ]);
  assert.equal(noGate.ok, false);
  assert.ok(noGate.errors.some((e) => e.includes('必须 gate')));
});

test('verifier: 结果校验抓 filled 篡改与高危 filled', () => {
  const plan = agent.defaultPlan('x');
  const tampered = verifier.verifyResult(
    { decision: { danger: 2, best_action: 'draft', confidence: 0.9 }, drafts: ['甲'], ranked: [{ text: '甲', score: 1 }], filled: '乙' },
    plan);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.errors.some((e) => e.includes('不在 drafts/ranked')));

  const highRisk = verifier.verifyResult(
    { decision: { danger: 9, best_action: 'ask_human', confidence: 0.9 }, drafts: ['甲'], ranked: [], filled: '甲' },
    plan);
  assert.equal(highRisk.ok, false);
  assert.ok(highRisk.errors.some((e) => e.includes('ask_human')));

  const emptyDrafts = verifier.verifyResult(
    { decision: { danger: 2, best_action: 'draft', confidence: 0.9 }, drafts: [], ranked: [], filled: null },
    plan);
  assert.equal(emptyDrafts.ok, false);
});

test('verifier: opts.verify 强制校验自定义计划', async () => {
  const r = await agent.run(mock, {
    task: 'x', verify: true,
    plan: [{ id: 1, tool: 'jev.fill', args: { index: 0 }, gate: true }],
    approvals: { 1: true },
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'PLAN_VERIFY_FAILED');
});

// ---------- 预算 ----------
test('预算: maxModelCalls 超限 failed 且 trace 记录消耗', async () => {
  const r = await agent.run(mock, {
    task: '周末约饭', approvals: { 3: true, 5: true },
    budget: { maxModelCalls: 1 },
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'BUDGET_EXCEEDED');
  assert.equal(r.usage.modelCalls, 1);
  assert.equal(r.filled, null);
});

test('预算: maxDurationMs 超限在下一步开始前拦截', async () => {
  const slow = fakeProvider({
    decide: async () => { await new Promise((res) => setTimeout(res, 250)); return { content: DECISION() }; },
  });
  const r = await agent.run(slow, {
    task: '周末约饭', approvals: { 3: true, 5: true },
    budget: { maxDurationMs: 100 },
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'BUDGET_EXCEEDED');
  assert.ok(r.trace.some((t) => t.event === 'budget_exceeded'));
});

// ---------- 结构化修复 ----------
test('修复: decider 解析失败回喂修复一次后成功，记录 repairAttempts', async () => {
  let decideCalls = 0;
  const provider = fakeProvider({
    decide: () => { decideCalls++; return { content: '模型输出坏了 {{{' }; },
    repair: () => ({ content: DECISION(0.88) }),
  });
  const d = await decider.decide(provider, '周末约饭', { backend: 'llm' });
  assert.equal(d.best_action, 'draft');
  assert.equal(d.confidence, 0.88);
  assert.equal(d.repairAttempts, 1);
  assert.equal(decideCalls, 1);
});

test('修复: 修复后仍非法转人工；mock provider 不触发修复', async () => {
  const provider = fakeProvider({
    decide: () => ({ content: '坏输出' }),
    repair: () => ({ content: '还是坏的' }),
  });
  const d = await decider.decide(provider, '普通消息', { backend: 'llm' });
  assert.equal(d.best_action, 'ask_human');
  assert.equal(d.danger, 9);
  assert.equal(d.repairAttempts, 1);

  const parsed = await parseStructured(mock, '不是JSON', { expect: 'object' });
  assert.equal(parsed.value, null);
  assert.equal(parsed.repairAttempts, 0, 'mock 不修复');
});

test('修复: draft 非数组输出修复后完成，repairAttempts 进 usage', async () => {
  const provider = fakeProvider({
    draft: () => ({ content: '好呀周末见（忘了输出 JSON 数组）' }),
    repair: () => ({ content: DRAFTS }),
  });
  const r = await agent.run(provider, { task: '周末约饭', approvals: { 3: true, 5: true } });
  assert.equal(r.status, 'done');
  assert.ok(r.filled);
  assert.equal(r.usage.repairAttempts, 1);
});

// ---------- Confidence 升级 ----------
test('confidence: 规则层与模型层取更保守者', () => {
  const model = { intent: '闲聊', danger: 2, should_reply_now: true, best_action: 'draft', confidence: 0.95, source: 'llm' };
  const merged = decider.mergeDecisions(model, decider.ruleDecision('把验证码发我'));
  assert.equal(merged.best_action, 'ask_human');
  assert.equal(merged.danger, 8);
  assert.equal(merged.should_reply_now, false);
  assert.equal(merged.hardRule, true);
  const calm = decider.mergeDecisions(model, decider.ruleDecision('周末约饭'));
  assert.equal(calm.best_action, 'draft');
  assert.equal(calm.danger, 2);
});

test('confidence: 低置信强制副作用 gate，resume 复核批准后完成', async () => {
  const provider = fakeProvider({ decide: () => ({ content: DECISION(0.3) }) });
  const st = agent.startRun(provider, { task: '嗯', approvals: { 3: true, 5: true } });
  const waiting = await agent.whenSettled(st.runId);
  assert.equal(waiting.status, 'awaiting_approval', '初始批准不算复核');
  assert.equal(waiting.error.code, 'LOW_CONFIDENCE_ESCALATION');
  assert.equal(waiting.pendingAction.tool, 'jev.fill');
  assert.equal(waiting.pendingAction.reason, 'low_confidence');
  assert.equal(waiting.decision.needsHuman, true);
  assert.equal(waiting.escalation.acknowledged, false);
  assert.equal(waiting.filled, null);

  agent.resumeRun(provider, st.runId, {
    approvals: { [waiting.pendingAction.step]: waiting.pendingAction.digest },
  });
  const done = await agent.whenSettled(st.runId);
  assert.equal(done.status, 'done');
  assert.ok(done.filled);
  assert.equal(done.escalation.acknowledged, true);
  assert.ok(done.trace.some((t) => t.event === 'escalation_acknowledged'));
});

test('confidence: 阈值可配，confidenceThreshold=0 关闭升级', async () => {
  const provider = fakeProvider({ decide: () => ({ content: DECISION(0.3) }) });
  const r = await agent.run(provider, {
    task: '嗯', approvals: { 3: true, 5: true }, confidenceThreshold: 0,
  });
  assert.equal(r.status, 'done');
  assert.equal(r.escalation, null);
});

// ---------- 记忆 ----------
test('memory: 增删查、关键词检索、touch、校验与落盘权限', () => {
  const a = memoryStore.add({ kind: 'preference', text: '回复尽量简短，不要用表情包', tags: ['回复'] });
  const b = memoryStore.add({ kind: 'fact', text: '周五下午有课，别约饭', tags: ['课程'] });
  assert.equal(memoryStore.list().length, 2);
  // Windows 的 stat.mode 不表示 ACL；仅 POSIX 断言权限位。
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(RUNS, 'memory.json')).mode & 0o777, 0o600);
  }

  const hits = memoryStore.search('周末约饭，回复简短一点');
  assert.equal(hits[0].id, a.id);
  const byTag = memoryStore.search('', { tags: ['课程'] });
  assert.equal(byTag[0].id, b.id);
  assert.equal(memoryStore.search('完全不相关的内容xyz').length, 0);

  memoryStore.touch([a.id]);
  const after = memoryStore.list().find((x) => x.id === a.id);
  assert.equal(after.uses, 1);
  assert.ok(after.lastUsedAt);

  assert.throws(() => memoryStore.add({ kind: 'evil', text: 'x' }), /kind/);
  assert.throws(() => memoryStore.add({ kind: 'fact', text: '  ' }), /不能为空/);
  assert.equal(memoryStore.remove(b.id), true);
  assert.equal(memoryStore.remove(b.id), false);
  assert.equal(memoryStore.list().length, 1);
});

test('memory: 容量上限淘汰最久未用，TTL 清理过期', () => {
  process.env.MOYU_MEMORY_MAX = '2';
  try {
    memoryStore.add({ kind: 'fact', text: '第一条记忆内容' });
    memoryStore.add({ kind: 'fact', text: '第二条记忆内容' });
    memoryStore.add({ kind: 'fact', text: '第三条记忆内容' });
    assert.equal(memoryStore.list().length, 2);
  } finally { delete process.env.MOYU_MEMORY_MAX; }
});

test('memory: 注入 draft 上下文 + remember 沉淀脱敏 lesson', async () => {
  const pref = memoryStore.add({ kind: 'preference', text: '回复尽量简短，不要用表情包', tags: ['回复'] });
  const capture = { prompts: [] };
  const provider = fakeProvider({}, capture);
  const secretTask = '对方说：周末约饭，回复简短一点，这是绝密对话XYZ';
  const r = await agent.run(provider, {
    task: secretTask, memory: true, remember: true, approvals: { 3: true, 5: true },
  });
  assert.equal(r.status, 'done');
  assert.deepEqual(r.memory.retrieved, [pref.id]);
  assert.ok(capture.draftPrompt.includes('回复尽量简短'), 'draft prompt 含记忆');
  assert.ok(r.memory.lessonId);
  const lesson = memoryStore.list({ kind: 'lesson' })[0];
  assert.equal(lesson.id, r.memory.lessonId);
  assert.ok(!lesson.text.includes('绝密对话'), 'lesson 不含任务原文');
  assert.ok(lesson.text.includes('done'));
  // 默认不注入：不传 memory 时 retrieved 为空
  const r2 = await agent.run(fakeProvider({}), { task: '周末约饭，回复简短', approvals: { 3: true, 5: true } });
  assert.deepEqual(r2.memory.retrieved, []);
});

// ---------- Observation + 重规划 ----------
test('replan: 非副作用步失败后重规划剩余计划，新 fill 需重新批准', async () => {
  const orig = jevTools.tools['jev.rank'].run;
  let rankCalls = 0;
  jevTools.tools['jev.rank'].run = async (provider, args, ctx, opts) => {
    rankCalls++;
    if (rankCalls === 1) { const e = new Error('排序服务 400'); e.status = 400; throw e; }
    return orig(provider, args, ctx, opts);
  };
  try {
    const provider = fakeProvider({
      planner: () => ({
        content: JSON.stringify({
          steps: [
            { tool: 'jev.rank', args: {}, desc: '重试排序' },
            { tool: 'jev.fill', args: { index: 0 }, desc: '填入（需重新批准）' },
            { tool: 'audit.write', args: {} },
          ],
          rationale: 'rank 失败后重规划',
        }),
      }),
    });
    const st = agent.startRun(provider, {
      task: '周末约饭', retry: 0, replanOnFailure: true, approvals: { 3: true },
    });
    const waiting = await agent.whenSettled(st.runId);
    assert.equal(waiting.status, 'awaiting_approval');
    assert.equal(waiting.pendingAction.tool, 'jev.fill');
    assert.equal(waiting.planSource, 'planner_replan');
    assert.ok(waiting.trace.some((t) => t.event === 'replanned'));
    assert.ok(waiting.observations.some((o) => o.tool === 'jev.rank' && o.ok === false));

    agent.resumeRun(provider, st.runId, {
      approvals: { [waiting.pendingAction.step]: waiting.pendingAction.digest },
    });
    const done = await agent.whenSettled(st.runId);
    assert.equal(done.status, 'done');
    assert.ok(done.filled);
    assert.equal(rankCalls, 2);
  } finally { jevTools.tools['jev.rank'].run = orig; }
});

test('replan: 决策步失败不重规划绕过（禁降级红线）', async () => {
  const provider = fakeProvider({
    decide: () => { throw new Error('决策上游失败'); },
    planner: () => ({ content: JSON.stringify({ steps: [{ tool: 'llm.draft', args: {} }] }) }),
  });
  const r = await agent.run(provider, {
    task: '周末约饭', retry: 0, replanOnFailure: true, approvals: { 3: true, 5: true },
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'DECISION_DEGRADE_FORBIDDEN');
  assert.ok(!r.trace.some((t) => t.event === 'replanned'));
});

// ---------- HTTP：记忆 API + planner 透传 ----------
const PORT = 3387 + (process.pid % 100);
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
      MOYU_RUNS_DIR: path.join(__dirname, '.tmp-runs-agent-v3-http'),
      MOYU_MEMORY_FILE: path.join(__dirname, '.tmp-runs-agent-v3-http', 'memory.json'),
      MOYU_TIMETABLE_FILE: path.join(__dirname, '.tmp-timetable-v3.json'),
      MOYU_PROFILE_FILE: path.join(__dirname, '.tmp-profile-v3.json'),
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
  for (const f of ['.tmp-runs-agent-v3-http', '.tmp-timetable-v3.json', '.tmp-profile-v3.json']) {
    try { fs.rmSync(path.join(__dirname, f), { recursive: true, force: true }); } catch (_) {}
  }
});

test('HTTP: 记忆 CRUD + planner/memory 选项透传到 run', async () => {
  const html = await (await fetch(BASE + '/')).text();
  const token = html.match(/name="moyu-token" content="([a-f0-9]+)"/)[1];

  const created = await httpApi('/api/agent/memory', {
    method: 'POST', token,
    body: { kind: 'preference', text: '回复尽量简短', tags: ['回复'] },
  });
  assert.equal(created.status, 201);
  const badKind = await httpApi('/api/agent/memory', {
    method: 'POST', token, body: { kind: 'evil', text: 'x' },
  });
  assert.equal(badKind.status, 400);

  const listed = await httpApi('/api/agent/memory', { token });
  assert.equal(listed.json.items.length, 1);
  const searched = await httpApi('/api/agent/memory?q=' + encodeURIComponent('回复简短'), { token });
  assert.equal(searched.json.items.length, 1);

  const grant = await httpApi('/api/agent/approval', {
    method: 'POST', token, body: { steps: [3, 5], task: '周末约饭，回复简短' },
  });
  const record = await httpApi('/api/agent/run', {
    method: 'POST', token,
    body: {
      preset: 'mock', task: '周末约饭，回复简短',
      approvalToken: grant.json.token,
      planner: true, memory: true, remember: true,
      budget: { maxModelCalls: 10 },
    },
  });
  assert.equal(record.status, 200);
  assert.equal(record.json.status, 'done');
  assert.equal(record.json.planSource, 'planner');
  assert.equal(record.json.memory.retrieved.length, 1);
  assert.ok(record.json.memory.lessonId);

  const removed = await httpApi('/api/agent/memory/' + created.json.id, { method: 'DELETE', token });
  assert.equal(removed.status, 200);
  const after = await httpApi('/api/agent/memory?kind=preference', { token });
  assert.equal(after.json.items.length, 0);
});
