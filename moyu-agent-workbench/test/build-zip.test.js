'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

test('运行包保留服务端核验模块和前端资源，排除顶层评测及个人数据', (t) => {
  const root = path.join(__dirname, '..');
  const temp = fs.mkdtempSync(path.join(__dirname, '.tmp-release-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const target = path.join(temp, 'release.zip');
  execFileSync(process.execPath, [path.join(root, 'scripts/build-zip.js'), target]);
  const zip = fs.readFileSync(target);
  // 文件名始终以 UTF-8 明文写入 ZIP 目录，与正文压缩方式无关。
  const contains = (rel) => zip.includes(Buffer.from('moyu-agent-workbench/' + rel));
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  for (const [, id] of source.matchAll(/require\('\.\/(lib\/[^']+)'\)/g)) {
    const rel = path.relative(root, require.resolve(path.join(root, id))).split(path.sep).join('/');
    assert.ok(contains(rel), `缺少服务端依赖 ${rel}`);
  }
  for (const name of fs.readdirSync(path.join(root, 'public'))) {
    if (/\.(js|html|css|svg)$/.test(name)) assert.ok(contains('public/' + name), name);
  }
  for (const file of ['catalog', 'mcp', 'publish', 'runtime']) {
    assert.ok(contains(`lib/market-${file}.js`), `缺少市场模块 ${file}`);
  }
  assert.ok(contains('docs/market.md'));
  for (const item of ['eval/', 'test/', 'runs/', 'data/profile.local.json', 'data/timetable.json', 'data/market.local.json', 'browser-profile/', '.env']) {
    assert.equal(contains(item), false, `不应包含 ${item}`);
  }
});
