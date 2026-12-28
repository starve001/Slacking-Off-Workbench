'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-dialogue-'));
process.env.MOYU_RUNS_DIR = dir;
const agent = require('../lib/agent');
const models = require('../lib/models');
const dialogue = require('../lib/dialogue');
const { group } = require('../public/replies');
const { answerPreview, readCompletion } = require('../lib/chat-stream');
const mock = models.makeProvider({ preset: 'mock' });
const options = (goal, parentRunId) => ({ mode: 'loop', conversation: true, goal, parentRunId, stream: true });
const ask = async (provider, goal, parent) => {
  const queued = agent.startRun(provider, options(goal, parent));
  await agent.whenSettled(queued.runId);
  return agent.getRunState(queued.runId);
};
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
test.beforeEach(() => agent.clearRuns());

test('连续问答带入整条问题和最终答案；不转发内部思考，历史不落入后续状态/轨迹', async () => {
  const calls = [];
  const provider = { id: 'test', model: 'vision', baseUrl: 'local', async chat(messages, opts) {
    calls.push(structuredClone(messages));
    opts.onPreview('生成中');
    return { content: JSON.stringify({ thought: 'private', final: { answer: '上一条回答的全文' } }), usage: { total_tokens: 12 } };
  } };
  const task = '这是第一条内容特别长特别长的问题，用来确认没有被截成标题。';
  const first = await ask(provider, task);
  const second = await ask(provider, '然后呢？', first.runId);
  assert.equal(first.threadId, second.threadId);
  assert.deepEqual(calls[1].slice(1), [
    { role: 'user', content: task }, { role: 'assistant', content: '上一条回答的全文' }, { role: 'user', content: '目标：然后呢？' },
  ]);
  assert.equal(second.usage.contextTurns, 1);
  assert.equal(second.usage.tokens, 12);
  assert.equal(first.turn.question, task);
  assert.ok(!JSON.stringify(agent.listRuns()).includes('上一条回答的全文'));
  for (const suffix of ['.state.json', '.trace.json']) {
    const text = fs.readFileSync(path.join(dir, second.runId + suffix), 'utf8');
    assert.doesNotMatch(text, /上一条回答的全文|第一条内容|private|生成中/);
  }
  const third = await ask({ ...provider, baseUrl: 'other' }, '换服务', second.runId);
  assert.equal(third.usage.contextTurns, 0);
  assert.equal(calls[2].length, 2);
  const fourth = await ask({ ...provider, model: 'other' }, '换模型', first.runId);
  assert.equal(fourth.usage.contextTurns, 0);
});
test('本地模拟能复述上一轮，新对话隔离，分组搜索命中追问，整组清除释放缓存', async () => {
  const first = await ask(mock, '你好');
  const second = await ask(mock, '我刚才说了什么？', first.runId);
  assert.match(second.answer, /你好/);
  const other = await ask(mock, '我刚才说了什么？');
  assert.match(other.answer, /没有上一条/);
  const groups = group(agent.listRuns());
  assert.equal(groups.length, 2);
  const combined = group(agent.listRuns(), second.runId.toLowerCase());
  assert.equal(combined[0].task, '你好');
  assert.deepEqual(combined[0].items.map((r) => r.runId), [first.runId, second.runId]);
  assert.equal(agent.deleteThread(first.threadId), 2);
  assert.equal(dialogue.turn(first.runId), undefined);
  assert.equal(agent.getRunState(second.runId), null);
  assert.equal(agent.listRuns().length, 1);
  assert.throws(() => agent.startRun(mock, options('追问', second.runId)), { code: 'INVALID_PARENT' });
  agent.clearRuns();
  assert.equal(dialogue.turn(other.runId), undefined);
});
test('正在生成时禁止继续同一会话或删除整组，不误删旧消息', async () => {
  const first = await ask(mock, '你好');
  const queued = agent.startRun(mock, options('谢谢', first.runId));
  assert.throws(() => agent.deleteThread(first.threadId), { code: 'RUN_BUSY' });
  assert.throws(() => agent.startRun(mock, options('继续', queued.runId)), { code: 'INVALID_PARENT' });
  assert.equal(agent.listRuns().length, 2);
  agent.cancelRun(queued.runId);
  await agent.whenSettled(queued.runId);
  const after = await ask(mock, '我刚才说了什么？', queued.runId);
  assert.match(after.answer, /你好/);
});
test('上文限制 8 轮及 16000 字符，断链后不会从其他对话补齐', () => {
  const state = { mode: 'loop', threadId: 'thread', destination: 'a', task: '问题', status: 'done', loop: { answer: '回答' } };
  for (let i = 0; i < 10; i++) {
    dialogue.remember({ ...state, runId: 't' + i, parentRunId: 't' + (i - 1) });
  }
  assert.equal(dialogue.context({ ...state, parentRunId: 't9' }).length, 16);
  dialogue.forget('t8');
  assert.equal(dialogue.context({ ...state, parentRunId: 't9' }).length, 2);
  assert.equal(dialogue.context({ ...state, threadId: 'elsewhere', parentRunId: 't9' }).length, 0);
  for (let i = 0; i < 10; i++) {
    dialogue.remember({ ...state, task: 'a'.repeat(4000), loop: { answer: 'b'.repeat(9000) }, runId: 't' + i, parentRunId: 't' + (i - 1) });
  }
  assert.ok(dialogue.context({ ...state, parentRunId: 't9' }).reduce((n, m) => n + m.content.length, 0) <= 16000);
  for (let i = 0; i < 10; i++) dialogue.forget('t' + i);
});
test('流预览仅提取 final.answer，支持转义和未完成的 Unicode，不泄露工具参数', () => {
  assert.equal(answerPreview('{"thought":"秘密","action":{"args":{"final":{"answer":"不可见"}}}'), '');
  assert.equal(answerPreview('{"thought":"秘密","final":{"answer":"正文\\n\\u4e'), '正文\n');
  assert.equal(answerPreview('```json\n{"final": {"answer": "你好\\"朋友\\""}}'), '你好"朋友"');
});
test('SSE 支持跨字节中文、用量块和结束标记；半截响应失败而非假成功', async () => {
  const line = (value) => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
  const sse = line({ choices: [{ delta: { content: '{"final":{"answer":"好' } }] })
    + line({ choices: [{ delta: { content: '呀"}}' } }] }) + line({ usage: { total_tokens: 6 } });
  const raw = Buffer.from(sse + 'data: [DONE]');
  const values = [];
  const reply = await readCompletion(Array.from(raw, (n) => Buffer.from([n])), (value) => values.push(value), 'test');
  assert.equal(values.at(-1), '好呀');
  assert.equal(JSON.parse(reply.content).final.answer, '好呀');
  assert.equal(reply.usage.total_tokens, 6);
  await assert.rejects(readCompletion([Buffer.from(sse)], () => {}), /中断/);
});
