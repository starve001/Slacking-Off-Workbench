'use strict';

/**
 * 路径统一层：区分只读资产根与可写数据根。
 *
 * - APP_ROOT：程序资产根（public/、skills/、config/、data/*.example.json）。
 *   源码模式为 moyu-agent-workbench/；pkg 打包后为快照内对应目录（只读）。
 * - DATA_ROOT：可写数据根（runs/、data/*.local.json、data/timetable.json）。
 *   优先级：env MOYU_DATA_DIR > pkg 模式下 exe 所在目录 > APP_ROOT（源码模式不变）。
 * - REPO_ROOT：APP_ROOT 的父目录（仓库根 SKILL.md 所在处；pkg 资产含 ../SKILL.md）。
 * - IS_PACKAGED：是否运行在 pkg 打包的单文件可执行程序中。
 */

const path = require('path');

const APP_ROOT = path.join(__dirname, '..');
const IS_PACKAGED = Boolean(process.pkg);

function resolveDataRoot(env, isPackaged, execPath, appRoot) {
  const e = env || {};
  if (e.MOYU_DATA_DIR) return path.resolve(e.MOYU_DATA_DIR);
  if (isPackaged) return path.dirname(execPath);
  return appRoot;
}

const DATA_ROOT = resolveDataRoot(process.env, IS_PACKAGED, process.execPath, APP_ROOT);
const REPO_ROOT = path.join(APP_ROOT, '..');

/** 只读资产路径（相对 APP_ROOT）。 */
function appPath(...parts) { return path.join(APP_ROOT, ...parts); }
/** 可写数据路径（相对 DATA_ROOT）。 */
function dataPath(...parts) { return path.join(DATA_ROOT, ...parts); }

module.exports = { APP_ROOT, DATA_ROOT, REPO_ROOT, IS_PACKAGED, appPath, dataPath, resolveDataRoot };
