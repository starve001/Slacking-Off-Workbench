'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-history-'));
process.env.MOYU_RUNS_DIR = dir;
const agent = require('../lib/agent');
const mock = require('../lib/models').makeProvider({ preset: 'mock' });
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
test.beforeEach(() => agent.clearRuns());

function write(name, obj) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj));
}

test('会话列表按真实时间排序，state 优先于 trace，不读取重复文件或返回上下文', () => {
  write('a.state.json', { runId: 'a', status: 'running', startedAt: '2026-01-02T12:00:00Z',
    taskPreview: '标题', task: '完整任务', ctx: { snapshot: '不进入列表' }, pendingAction: { args: { text: '参数' } } });
  write('a.trace.json', { runId: 'a', status: 'done', task: '旧数据' });
  write('z.trace.json', { runId: 'z', status: 'done', task: '历史', trace: [{ ts: '2026-01-01T12:00:00Z' }] });
  write('b.state.json', { runId: 'b', status: 'queued', startedAt: '2026-01-01T15:00:00Z', taskPreview: '排队' });
  const originalRead = fs.readFileSync;
  const reads = [];
  let list;
  try {
    fs.readFileSync = (file, ...args) => {
      reads.push(path.basename(file));
      return originalRead(file, ...args);
    };
    list = agent.listRuns();
  } finally { fs.readFileSync = originalRead; }
  assert.deepEqual(reads.sort(), ['a.state.json', 'b.state.json', 'z.trace.json']);
  assert.deepEqual(list.map((s) => s.runId), ['a', 'b', 'z']);
  assert.equal(list[0].status, 'running');
  assert.equal(list[0].task, '标题');
  assert.doesNotMatch(JSON.stringify(list), /完整任务|不进入列表|参数|旧数据/);
});

test('损坏的 state 回退到历史 trace；损坏记录不影响其他会话', () => {
  fs.writeFileSync(path.join(dir, 'x.state.json'), '{');
  write('x.trace.json', { runId: 'x', status: 'done', task: '旧格式', trace: [{ ts: '2026-02-01T00:00:00Z' }] });
  fs.writeFileSync(path.join(dir, 'y.state.json'), '{');
  const list = agent.listRuns();
  assert.equal(list.length, 2);
  assert.equal(list[0].task, '旧格式');
  assert.equal(list[1].status, 'corrupt');
});

test('清空同时释放进程内结果，进行中的任务不允许直接删除', async () => {
  const { runId } = agent.startRun(mock, { task: '周末约饭', approvals: { 3: true, 5: true } });
  assert.throws(() => agent.deleteRun(runId), { code: 'RUN_BUSY' });
  agent.clearRuns();
  assert.ok(agent.getRunState(runId));
  await agent.whenSettled(runId);
  assert.ok(agent.getRun(runId)?.filled);
  assert.ok(agent.clearRuns() > 0);
  assert.equal(agent.getRun(runId), null);
  assert.equal(agent.getRunState(runId), null);
  assert.deepEqual(agent.listRuns(), []);
});

test('排队时立即取消不会在下一个事件循环重新运行任务', async () => {
  const { runId } = agent.startRun(mock, { task: '立即取消' });
  assert.equal(agent.cancelRun(runId).status, 'cancelled');
  const result = await agent.whenSettled(runId);
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.completedStepIds, []);
  assert.equal(agent.getRunState(runId).status, 'cancelled');
});

test('批准后排队状态不混入上次待批结果，清空后也不能继续旧任务', async () => {
  const { runId } = agent.startRun(mock, { task: '周末约饭' });
  const waiting = await agent.whenSettled(runId);
  assert.equal(waiting.status, 'awaiting_approval');
  const action = waiting.pendingAction;
  const queued = agent.resumeRun(mock, runId, { approvals: { [action.step]: action.digest } });
  assert.equal(queued.status, 'queued');
  assert.equal(queued.result, null);
  const next = await agent.whenSettled(runId);
  assert.notEqual(next.pendingAction.step, action.step);
  agent.clearRuns();
  assert.throws(() => agent.resumeRun(mock, runId), { code: 'RUN_NOT_FOUND' });
});
