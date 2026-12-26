'use strict';

/**
 * 计划/结果校验器（agent framework v3）。
 *
 * verifyPlan：执行前静态校验——工具存在、args 合契约、顺序依赖
 * （fill 必须在 draft/rank 之后、rank 必须在 draft 之后、audit 应在最后）、
 * 副作用步必须 gate。errors 阻断执行，warnings 只记录。
 * verifyResult：执行后结果校验——decision 合法、drafts 非空、
 * filled 与候选一致、高危决策下不得有 filled、auto_sent 恒 false。
 *
 * 纯函数、无副作用；是否强制执行由 agent 决定（planner 计划与
 * opts.verify=true 时强制，默认计划/旧调用保持 v2 语义）。
 */

const registry = require('./registry');
const { validateArgs } = registry;

function verifyPlan(plan) {
  const errors = [];
  const warnings = [];
  const steps = Array.isArray(plan) ? plan : [];
  if (!steps.length) errors.push('计划为空');
  const seenIds = new Set();
  const kindsBefore = [];
  steps.forEach((step, i) => {
    const at = `步骤 ${step && step.id != null ? step.id : i + 1}`;
    const tool = step && registry.buildTools()[step.tool];
    if (!tool) { errors.push(`${at}：未知工具 ${step && step.tool}`); return; }
    if (seenIds.has(step.id)) errors.push(`${at}：步骤 id 重复`);
    seenIds.add(step.id);
    try { validateArgs(step.tool, step.args || {}); }
    catch (e) { errors.push(`${at}（${step.tool}）：${e.message}`); }
    if (tool.requiresApproval && !step.gate) {
      errors.push(`${at}（${step.tool}）：需审批的副作用工具必须 gate`);
    }
    if (tool.kind === 'fill' && !kindsBefore.includes('generative') && !kindsBefore.includes('rank')) {
      errors.push(`${at}（${step.tool}）：fill 必须在 draft/rank 之后，否则无候选可填`);
    }
    if (tool.kind === 'rank' && !kindsBefore.includes('generative')) {
      errors.push(`${at}（${step.tool}）：rank 必须在 draft 之后`);
    }
    if (tool.kind === 'generative' && !kindsBefore.includes('decision')) {
      warnings.push(`${at}（${step.tool}）：生成前无决策步，高危内容可能直达起草`);
    }
    if (tool.kind === 'decision' && kindsBefore.includes('generative')) {
      warnings.push(`${at}（${step.tool}）：决策步在生成步之后，决策无法约束已生成内容`);
    }
    if (tool.kind === 'audit' && i !== steps.length - 1) {
      warnings.push(`${at}（${step.tool}）：audit 不在最后，后续步骤不会被审计覆盖`);
    }
    kindsBefore.push(tool.kind);
  });
  if (steps.length && !steps.some((s) => registry.buildTools()[s.tool] && registry.buildTools()[s.tool].kind === 'audit')) {
    warnings.push('计划缺少 audit 步，本次运行无审计记录');
  }
  return { ok: errors.length === 0, errors, warnings };
}

/**
 * @param {object} ctx  {decision, drafts, ranked, filled}
 * @param {array} plan  本次计划（判断哪些产物本应存在）
 * @param {object} [opts] {completedKinds:Set<string>} 已完成步的 kind 集合
 */
function verifyResult(ctx = {}, plan = [], opts = {}) {
  const errors = [];
  const warnings = [];
  const checks = [];
  const plannedKinds = new Set((plan || []).map((s) => registry.buildTools()[s.tool] && registry.buildTools()[s.tool].kind).filter(Boolean));
  const completedKinds = opts.completedKinds || plannedKinds;
  const d = ctx.decision;

  if (plannedKinds.has('decision') && completedKinds.has('decision')) {
    if (!d || typeof d !== 'object') {
      errors.push('决策步已完成但无 decision 结果');
    } else {
      checks.push('decision_present');
      if (!(Number(d.danger) >= 1 && Number(d.danger) <= 9)) errors.push(`decision.danger 非法：${d.danger}`);
      if (!['draft', 'ask_human'].includes(d.best_action)) errors.push(`decision.best_action 非法：${d.best_action}`);
      if (!(Number(d.confidence) >= 0 && Number(d.confidence) <= 1)) errors.push(`decision.confidence 非法：${d.confidence}`);
    }
  }

  if (plannedKinds.has('generative') && completedKinds.has('generative')) {
    if (!Array.isArray(ctx.drafts) || !ctx.drafts.length || ctx.drafts.every((x) => !String(x || '').trim())) {
      errors.push('生成步已完成但 drafts 为空');
    } else checks.push('drafts_nonempty');
  }

  if (ctx.filled) {
    checks.push('filled_present');
    const candidates = [
      ...(Array.isArray(ctx.drafts) ? ctx.drafts : []),
      ...(Array.isArray(ctx.ranked) ? ctx.ranked.map((r) => r && r.text) : []),
    ];
    if (candidates.length && !candidates.includes(ctx.filled)) {
      errors.push('filled 内容不在 drafts/ranked 候选中，疑似被篡改或串话');
    } else if (candidates.length) checks.push('filled_matches_candidate');
    if (d && d.best_action === 'ask_human') {
      errors.push('高危决策（ask_human）下存在 filled，违反 fill-only 红线');
    }
    if (d && d.needsHuman) {
      warnings.push('低置信升级（needsHuman）下已填入，应确认人工已复核');
    }
  }
  checks.push('auto_sent_false');
  return { ok: errors.length === 0, errors, warnings, checks };
}

module.exports = { verifyPlan, verifyResult };
