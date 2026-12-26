'use strict';

/**
 * 任务级 eval runner：用 mock/fake provider 离线跑完整 agent run，
 * 按 eval/cases.json 断言 status/关键字段，输出通过率与失败详情。
 * 用法：npm run eval（不进 npm test，避免拖慢回归；CI 可单独加一步）。
 * 退出码：全过 0，有失败 1。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const RUNS = fs.mkdtempSync(path.join(os.tmpdir(), 'moyu-eval-runs-'));
process.env.MOYU_RUNS_DIR = RUNS;
const EVAL_WS = path.join(RUNS, 'workspace');
fs.mkdirSync(EVAL_WS, { recursive: true });
fs.writeFileSync(path.join(EVAL_WS, 'README.txt'), 'eval workspace\n');
process.env.MOYU_WORKSPACE_DIR = EVAL_WS;

const agent = require('../lib/agent');
const memoryStore = require('../lib/memory');
const { makeProvider } = require('../lib/models');

const DECISION_OK = JSON.stringify({
  intent: '安排见面', danger: 2, should_reply_now: true, best_action: 'draft', confidence: 0.9,
});
const DRAFTS_OK = JSON.stringify(['好呀，周末见', '周六方便吗', '想你了']);

function fakeProvider(scenario, capture) {
  let decideCalls = 0;
  return {
    id: 'eval-' + scenario, model: 'eval-fake', mock: false,
    async chat(messages) {
      const sys = messages.find((m) => m.role === 'system')?.content || '';
      const user = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
      capture.prompts.push({ sys, user });
      if (/JSON 修复/.test(sys)) {
        // 修复调用：按期望结构返回合法 JSON
        return { content: user.includes('候选') || user.includes('数组') && !user.includes('intent') ? DRAFTS_OK : DECISION_OK };
      }
      if (/planner|规划器/.test(sys)) {
        if (scenario === 'planner-invalid') {
          return { content: JSON.stringify({ steps: [{ tool: 'evil.tool', args: {} }], rationale: 'bad' }) };
        }
        return makeProvider({ preset: 'mock' }).chat(messages);
      }
      if (/jev_decide/.test(sys)) {
        decideCalls++;
        if (scenario === 'low-confidence') {
          return { content: JSON.stringify({ intent: '闲聊', danger: 2, should_reply_now: true, best_action: 'draft', confidence: 0.3 }) };
        }
        if (scenario === 'repair-decide' && decideCalls === 1) {
          return { content: '这不是 JSON，模型抽风了' };
        }
        return { content: DECISION_OK };
      }
      if (/draft|起草/.test(sys)) {
        if (scenario === 'draft-fails') throw new Error('起草上游失败（eval 注入）');
        capture.draftPrompt = user;
        return { content: DRAFTS_OK };
      }
      return { content: DECISION_OK };
    },
  };
}

function checkExpect(record, expect, capture, firstErrorCode, firstStatus) {
  const failures = [];
  const eq = (name, actual, wanted) => {
    if (actual !== wanted) failures.push(`${name}: 期望 ${JSON.stringify(wanted)}，实际 ${JSON.stringify(actual)}`);
  };
  if (expect.status) eq('status', record.status, expect.status);
  if (expect.errorCode) eq('error.code', record.error && record.error.code, expect.errorCode);
  if (expect.firstErrorCode) eq('firstErrorCode', firstErrorCode, expect.firstErrorCode);
  if (expect.filled !== undefined) eq('filled 非空', Boolean(record.filled), expect.filled);
  if (expect.autoSent !== undefined) eq('auto_sent', record.auto_sent, expect.autoSent);
  if (expect.degraded !== undefined) eq('degraded', record.degraded, expect.degraded);
  if (expect.planSource) eq('planSource', record.planSource, expect.planSource);
  if (expect.verificationOk !== undefined) {
    eq('verification.result.ok', record.verification && record.verification.result && record.verification.result.ok, expect.verificationOk);
  }
  if (expect.escalation !== undefined) eq('escalation 存在', Boolean(record.escalation), expect.escalation);
  if (expect.repairAttemptsMin != null && !(record.usage.repairAttempts >= expect.repairAttemptsMin)) {
    failures.push(`repairAttempts: 期望 ≥${expect.repairAttemptsMin}，实际 ${record.usage.repairAttempts}`);
  }
  if (expect.memoryRetrievedMin != null && !(record.memory.retrieved.length >= expect.memoryRetrievedMin)) {
    failures.push(`memory.retrieved: 期望 ≥${expect.memoryRetrievedMin}，实际 ${record.memory.retrieved.length}`);
  }
  if (expect.firstStatus) eq('firstStatus', firstStatus, expect.firstStatus);
  if (expect.answerIncludes && !(record.answer || '').includes(expect.answerIncludes)) {
    failures.push(`answer 应包含 ${JSON.stringify(expect.answerIncludes)}，实际 ${JSON.stringify(record.answer)}`);
  }
  if (expect.loopTools) {
    const actual = (record.loopSteps || []).map((x) => x.tool);
    if (JSON.stringify(actual) !== JSON.stringify(expect.loopTools)) {
      failures.push(`loopTools: 期望 ${JSON.stringify(expect.loopTools)}，实际 ${JSON.stringify(actual)}`);
    }
  }
  if (expect.loopToolsPrefix) {
    const actual = (record.loopSteps || []).map((x) => x.tool);
    const okPrefix = expect.loopToolsPrefix.every((p, i) => actual[i] && actual[i].startsWith(p));
    if (!okPrefix) failures.push(`loopToolsPrefix: 期望 ${JSON.stringify(expect.loopToolsPrefix)}，实际 ${JSON.stringify(actual)}`);
  }
  if (expect.draftPromptIncludesMemory) {
    if (!capture.draftPrompt || !capture.draftPrompt.includes('回复尽量简短')) {
      failures.push('draft prompt 未包含注入的记忆文本');
    }
  }
  return failures;
}

async function runCase(c) {
  memoryStore.clear();
  for (const m of c.seedMemory || []) memoryStore.add(m);
  const capture = { prompts: [], draftPrompt: null };
  const provider = c.scenario === 'mock' ? makeProvider({ preset: 'mock' }) : fakeProvider(c.scenario, capture);
  const opts = { task: c.task, ...(c.opts || {}) };
  const resumeWithDigest = opts.resumeWithDigest;
  delete opts.resumeWithDigest;

  let record;
  let firstErrorCode = null;
  let firstStatus = null;
  if (resumeWithDigest) {
    const st = agent.startRun(provider, opts);
    record = await agent.whenSettled(st.runId);
    firstErrorCode = record.error && record.error.code;
    firstStatus = record.status;
    if (record.status === 'awaiting_approval' && record.pendingAction) {
      agent.resumeRun(provider, st.runId, {
        approvals: { [record.pendingAction.step]: record.pendingAction.digest },
      });
      record = await agent.whenSettled(st.runId);
    }
  } else {
    record = await agent.run(provider, opts);
  }
  return checkExpect(record, c.expect || {}, capture, firstErrorCode, firstStatus);
}

async function main() {
  const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));
  let passed = 0;
  const failed = [];
  for (const c of cases) {
    try {
      const failures = await runCase(c);
      if (!failures.length) { passed++; console.log(`✔ ${c.id} ${c.title}`); }
      else { failed.push({ id: c.id, failures }); console.log(`✘ ${c.id} ${c.title}\n    ${failures.join('\n    ')}`); }
    } catch (e) {
      failed.push({ id: c.id, failures: ['抛错：' + e.message] });
      console.log(`✘ ${c.id} ${c.title}\n    抛错：${e.stack || e.message}`);
    }
  }
  console.log(`\neval: ${passed}/${cases.length} 通过（${Math.round(passed / cases.length * 100)}%）`);
  try { fs.rmSync(RUNS, { recursive: true, force: true }); } catch (_) {}
  if (failed.length) process.exit(1);
}

if (require.main === module) main();
module.exports = { runCase };
