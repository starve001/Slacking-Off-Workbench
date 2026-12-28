'use strict';

/**
 * Planner（agent framework v3）：让模型从工具契约中选工具组计划。
 *
 * 输出结构化 JSON {steps:[{tool,args,desc}], rationale}，经
 * structured 修复一次后做硬校验：工具存在、args 合 schema、
 * 步数 ≤ 预算、副作用步自动 gate。非法计划抛带 code 的错误，
 * agent 层据此 failed（或按 opts.plannerFallback 回退默认计划），
 * 绝不降级 mock 计划冒充模型规划。
 *
 * 步骤 id 由服务端按顺序重编（1..n），不信任模型给的 id；
 * 审批仍绑定动作 digest，计划变化自然触发重新批准。
 */

const registry = require('./registry');
const { listTools, validateArgs } = registry;
const { parseStructured } = require('./structured');

class PlannerError extends Error {
  constructor(message, code) { super(message); this.code = code || 'PLANNER_INVALID_PLAN'; this.retryable = false; }
}

/** 校验并规范化模型给出的 steps；非法抛 PlannerError。 */
function normalizePlannedSteps(rawSteps, { maxSteps = 20, idOffset = 0 } = {}) {
  if (!Array.isArray(rawSteps) || !rawSteps.length) {
    throw new PlannerError('规划结果 steps 为空或不是数组', 'PLANNER_INVALID_PLAN');
  }
  if (rawSteps.length > maxSteps) {
    throw new PlannerError(`规划步数 ${rawSteps.length} 超过预算 maxSteps=${maxSteps}`, 'PLANNER_BUDGET_EXCEEDED');
  }
  return rawSteps.map((s, i) => {
    const tool = s && registry.buildTools()[s.tool];
    if (!tool) throw new PlannerError(`规划引用未知工具：${s && s.tool}`, 'PLANNER_INVALID_PLAN');
    const args = (s.args && typeof s.args === 'object' && !Array.isArray(s.args)) ? s.args : {};
    try { validateArgs(s.tool, args); }
    catch (e) { throw new PlannerError(`规划步骤 ${s.tool} 参数不合契约：${e.message}`, 'PLANNER_INVALID_PLAN'); }
    return {
      id: idOffset + i + 1,
      tool: s.tool,
      args,
      // 需审批的副作用工具强制 gate，模型写 gate:false 无效。
      // audit.write 等契约声明 requiresApproval:false 的本地写不 gate（与默认计划一致）。
      gate: Boolean(s.gate || tool.requiresApproval),
      desc: String(s.desc || tool.desc || '').slice(0, 200),
    };
  });
}

function toolCatalogForPrompt() {
  return listTools().filter(t => t.kind !== 'mcp').map((t) => ({
    name: t.name, desc: t.desc, kind: t.kind, risk: t.risk,
    sideEffect: t.sideEffect, requiresApproval: t.requiresApproval,
    inputSchema: t.inputSchema, output: t.output,
  }));
}

/**
 * @param {object} provider 模型 provider
 * @param {object} opts {goal, context:{memory,observations,failedStep,completedSteps},
 *                       signal, maxSteps, idOffset}
 * @returns {Promise<{steps, rationale, repairAttempts}>}
 */
async function planWithModel(provider, opts = {}) {
  const maxSteps = Math.max(1, Math.min(Number(opts.maxSteps || 20) || 20, 50));
  const context = opts.context || {};
  const memoryLines = (context.memory || []).map((m) => `- [${m.kind}] ${m.text}`).join('\n');
  const observationLines = (context.observations || [])
    .map((o) => `- 步骤${o.step} ${o.tool} ${o.ok ? 'ok' : '失败:' + (o.error || '')}`)
    .join('\n');
  const replanNote = context.failedStep
    ? `\n这是失败后的重规划：步骤 ${context.failedStep.id}（${context.failedStep.tool}）已失败，只规划剩余步骤，不要重复已完成步${context.completedSteps ? '（已完成：' + context.completedSteps.join(',') + '）' : ''}。`
    : '';

  const r = await provider.chat([
    {
      role: 'system',
      content: '你是 planner 规划器。从给定工具契约中选工具组成执行计划，只输出 JSON：{"steps":[{"tool":"工具名","args":{},"desc":"说明"}],"rationale":"一句话理由"}。'
        + '约束：只能用契约中存在的工具；args 必须符合 inputSchema；副作用工具会被服务端强制审批；'
        + 'fill 类工具必须排在 draft/rank 之后；audit 放最后；绝不自动发送。',
    },
    {
      role: 'user',
      content: `目标：${String(opts.goal || '').slice(0, 2000)}\n步数预算：最多 ${maxSteps} 步${replanNote}`
        + (memoryLines ? `\n相关记忆：\n${memoryLines}` : '')
        + (observationLines ? `\n已观察结果：\n${observationLines}` : '')
        + `\n工具契约：${JSON.stringify(toolCatalogForPrompt())}`,
    },
  ], { signal: opts.signal });

  const parsed = await parseStructured(provider, r && r.content, {
    signal: opts.signal,
    expect: 'object',
    schemaHint: '{"steps":[{"tool":"工具名","args":{},"desc":"说明"}],"rationale":"理由"}',
  });
  if (!parsed.value) {
    throw new PlannerError('规划输出无法解析为结构化计划：' + parsed.error, 'PLANNER_PARSE_FAILED');
  }
  const steps = normalizePlannedSteps(parsed.value.steps, { maxSteps, idOffset: opts.idOffset || 0 });
  return {
    steps,
    rationale: String(parsed.value.rationale || '').slice(0, 500),
    repairAttempts: parsed.repairAttempts,
  };
}

module.exports = { planWithModel, normalizePlannedSteps, PlannerError };
