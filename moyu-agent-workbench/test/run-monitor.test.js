'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const RunMonitor = require('../public/run-monitor');

function setup() {
  const scope = new AbortController();
  const requests = [];
  const rendered = [];
  const errors = [];
  const view = { visible: true };
  const monitor = new RunMonitor({
    signal: scope.signal,
    visible: () => view.visible,
    read: (signal) => new Promise((resolve, reject) => requests.push({ signal, resolve, reject })),
    render: (result) => { rendered.push(result.status); return result.status === 'done'; },
    onError: (e) => errors.push(e.message),
  });
  return { monitor, scope, view, requests, rendered, errors };
}

test('切换会话取消读取，即使旧请求随后成功也不能写入新会话', async () => {
  const { monitor, scope, requests, rendered, errors } = setup();
  const pending = monitor.refresh();
  scope.abort();
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve({ status: 'done' });
  await pending;
  await monitor.refresh();
  assert.equal(requests.length, 1);
  assert.deepEqual(rendered, []);
  assert.deepEqual(errors, []);
});

test('刷新时只有最新状态生效，终态停止观察', async () => {
  const { monitor, requests, rendered } = setup();
  const first = monitor.refresh();
  const next = monitor.refresh();
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve({ status: 'done' });
  await next;
  requests[0].resolve({ status: 'running' });
  await first;
  await monitor.refresh();
  assert.equal(requests.length, 2);
  assert.deepEqual(rendered, ['done']);
});

test('工具页或后台标签不轮询，返回对话后可重试网络错误', async () => {
  const { monitor, view, requests, rendered, errors } = setup();
  const first = monitor.refresh();
  view.visible = false;
  await monitor.refresh();
  requests[0].reject(new Error('中止'));
  await first;
  assert.equal(requests.length, 1);
  view.visible = true;
  const next = monitor.refresh();
  requests[1].reject(new Error('临时断线'));
  await next;
  assert.deepEqual(errors, ['临时断线']);
  const retry = monitor.refresh();
  requests[2].resolve({ status: 'done' });
  await retry;
  assert.deepEqual(rendered, ['done']);
});

test('等待审批时允许立即刷新，续跑后结束定时读取', async () => {
  const { monitor, requests, rendered } = setup();
  const first = monitor.refresh();
  requests[0].resolve({ status: 'awaiting_approval' });
  await first;
  const next = monitor.refresh();
  requests[1].resolve({ status: 'done' });
  await next;
  assert.deepEqual(rendered, ['awaiting_approval', 'done']);
});
