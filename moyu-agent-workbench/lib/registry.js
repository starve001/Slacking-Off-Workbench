'use strict';

/**
 * 统一工具注册表：jev workflow 工具 + 工作区工具（fs/shell/web）+ 浏览器工具（CDP）
 * + skill 工具 + 专家工具，合并为一个 registry 供 planner / loop /
 * listTools / 审批解析共用。旧工具名不变。
 *
 * skill/专家为动态发现（本地文件可增删），故每次 buildTools() 现组装；
 * 专家 requiresApproval 按其白名单内工具的契约回填（白名单含副作用
 * 工具 → 委派需审批）。
 */

const jev = require('./jev-tools');
const workspace = require('./workspace-tools');
const browser = require('./browser-tools');
const skills = require('./skills');
const experts = require('./experts');
const runtime = require('./market-runtime');

function buildTools() {
  const base = { ...jev.tools, ...workspace.tools, ...browser.tools, ...skills.skillTools() };
  // 两遍：先拿到专家名（白名单可引用 expert.*），再正式注册专家工具。
  const prelim = experts.loadExperts(Object.keys(base));
  const known = [...Object.keys(base), ...prelim.experts.map((e) => 'expert.' + e.name)];
  const expertToolMap = experts.expertTools(known, () => ({ tools: buildTools(), validateArgs }));
  const tools = { ...base, ...expertToolMap };
  for (const tool of Object.values(expertToolMap)) {
    tool.requiresApproval = (tool.whitelist || [])
      .some((n) => tools[n] && tools[n].requiresApproval);
  }
  return { ...tools, ...runtime.connectors() };
}

function validateArgs(toolName, args) {
  const tools = buildTools();
  const tool = tools[toolName];
  if (!tool) throw new jev.ToolArgError('未知工具: ' + toolName);
  const errors = [];
  jev.validateValue(tool.inputSchema, args || {}, 'args', errors);
  if (errors.length) {
    throw new jev.ToolArgError(`工具 ${toolName} 参数不合契约：${errors.join('；')}`);
  }
  return true;
}

function listTools() {
  return Object.values(buildTools()).map((t) => ({
    name: t.name, desc: t.desc, kind: t.kind, source: t.source || 'jev',
    inputSchema: t.inputSchema, output: t.output,
    risk: t.risk, sideEffect: t.sideEffect, idempotent: t.idempotent,
    requiresApproval: t.requiresApproval, timeoutMs: t.timeoutMs,
  }));
}

/** 通用 loop 默认可用工具：工作区 + skill + 专家（不含 jev workflow 专用工具）。 */
function loopToolNames(tools) {
  return Object.keys(tools || buildTools())
    .filter((n) => !/^(jev\.|desktop\.|llm\.|audit\.)/.test(n));
}

function describeSkills() {
  const data = skills.describeSkills();
  const existing = new Set(data.skills.map(s => s.name));
  data.skills.push(...runtime.prompts('skill').filter(s => !existing.has(s.name)));
  return data;
}
function describeExperts() {
  const tools = buildTools();
  const data = experts.describeExperts(Object.keys(tools), tools);
  const existing = new Set(data.experts.map(e => e.name));
  data.experts.push(...runtime.prompts('agent').filter(e => !existing.has(e.name)));
  return data;
}

module.exports = {
  buildTools, validateArgs, listTools, loopToolNames,
  describeSkills, describeExperts,
  actionDigest: jev.actionDigest,
};
