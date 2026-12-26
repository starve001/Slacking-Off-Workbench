'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { APP_ROOT, DATA_ROOT, REPO_ROOT, IS_PACKAGED, appPath, dataPath, resolveDataRoot } = require('../lib/paths');

test('paths: 源码模式 DATA_ROOT=APP_ROOT，资产/数据路径分离', () => {
  assert.equal(IS_PACKAGED, false);
  assert.equal(DATA_ROOT, APP_ROOT);
  assert.equal(appPath('public'), path.join(APP_ROOT, 'public'));
  assert.equal(dataPath('runs'), path.join(APP_ROOT, 'runs'));
  assert.equal(REPO_ROOT, path.dirname(APP_ROOT));
});

test('paths: resolveDataRoot 优先级 MOYU_DATA_DIR > exe 目录 > APP_ROOT', () => {
  const exe = path.join(path.sep, 'apps', 'moyu', 'moyu.exe');
  assert.equal(resolveDataRoot({ MOYU_DATA_DIR: 'rel/data' }, true, exe, '/app'), path.resolve('rel/data'));
  assert.equal(resolveDataRoot({}, true, exe, '/app'), path.dirname(exe));
  assert.equal(resolveDataRoot({}, false, exe, '/app'), '/app');
});
