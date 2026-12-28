'use strict';

/**
 * 专家（子 agent）注册表：每个专家 = 角色 system prompt + 工具白名单
 * + 可选模型预设，注册为工具 expert.<name>，内部跑通用 agent loop 子 run。
 *
 * 内置：researcher / coder / reviewer / writer / math-modeler。
 * 可由 data/experts.local.json（gitignored，MOYU_EXPERTS_FILE 可覆盖）
 * 新增或覆盖同名专家：{"experts":[{name,description,systemPrompt,
 * tools:[...],modelPreset?}]}；工具名校验（精确名或 "skill."/"fs.*" 前缀），
 * 非法条目跳过并在 describe 的 errors 里报告，不整表失败。
 *
 * 安全与预算：
 *  - 白名单强制：子 loop 只能调用白名单工具，越权作为 observation 拒绝。
 *  - 深度上限 2：主 loop depth=0，专家子 run depth=1，嵌套专家 depth=2，
 *    depth=2 的子 run 不再提供 expert.* 工具，防递归爆炸。
 *  - 白名单含副作用工具的专家，expert.<name> 本身 requiresApproval：
 *    用户批准的是"把该任务委派给专家"这一动作（digest 绑定 task/context），
 *    子 run 内的写入/命令在委派范围内执行并回摘要 trace；只读专家免审批。
 *  - signal 透传；provider 沿用父 run 的预算计数包装（modelCalls 计入父预算），
 *    expert.modelPreset 且 ctx.providerFactory 存在时按预设重建并同样包装。
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');
const { runLoop, buildSystemPrompt, summarizeObservation } = require('./loop');

const MAX_DEPTH = 2;
const READ_TOOLS = ['fs.list', 'fs.read', 'fs.search', 'skill.list', 'skill.'];
const BUILTIN = [
  {
    name: 'researcher', description: '调研：查文件与网页，汇总结论与出处',
    systemPrompt: '你是调研专家。先用 fs.search/fs.read 查本地资料，必要时 web.fetch 查公开网页；结论要标注来源（文件路径或 URL），区分事实与推测，不编造出处。',
    tools: [...READ_TOOLS, 'web.fetch', 'browser.open', 'browser.snapshot', 'browser.screenshot'],
  },
  {
    name: 'coder', description: '编码：读代码、改代码、跑测试验证',
    systemPrompt: '你是编码专家。先读相关代码再改，改动最小化并遵循现有风格；改完跑相关测试/检查验证，失败就修到绿或明确报告卡点。不要提交 git、不要改 CI 配置，除非任务明确要求。',
    tools: [...READ_TOOLS, 'fs.write', 'fs.edit', 'shell.run'],
  },
  {
    name: 'reviewer', description: '审查：只读检查代码/文档，找问题按严重度报告',
    systemPrompt: '你是审查专家。只读检查，不修改文件；问题按严重度排序，给出文件:行号与证据，区分真问题与风格建议；没问题就明确说没问题。',
    tools: [...READ_TOOLS, 'shell.run'],
  },
  {
    name: 'writer', description: '写作：起草/润色文档与文案',
    systemPrompt: '你是写作专家。先读现有材料与语境再动笔，保持原有语气与格式；产出可直接使用的成稿，改文件时说明改了哪里。',
    tools: [...READ_TOOLS, 'fs.write', 'fs.edit'],
  },
  {
    name: 'math-modeler', description: '数学建模：建模、求解、写可复现脚本与报告',
    systemPrompt: '你是数学建模专家。先明确问题、变量与假设，再选模型；求解写成可复现脚本并实际运行验证，报告含模型、算法、结果与敏感性/局限分析，数字必须来自真实运行输出。',
    tools: [...READ_TOOLS, 'fs.write', 'fs.edit', 'shell.run', 'web.fetch'],
  },
];

function expertsFile(ctx) {
  return (ctx && ctx.expertsFile) || process.env.MOYU_EXPERTS_FILE
    || dataPath('data', 'experts.local.json');
}

function isKnownToolEntry(entry, knownToolNames) {
  if (typeof entry !== 'string' || !entry) return false;
  if (knownToolNames.includes(entry)) return true;
  const prefix = entry.endsWith('*') ? entry.slice(0, -1) : entry;
  if (prefix.endsWith('.')) return knownToolNames.some((n) => n.startsWith(prefix));
  return false;
}

function validateExpert(raw, knownToolNames) {
  const errors = [];
  const name = String((raw && raw.name) || '');
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(name)) errors.push(`专家名不合法: ${name || '(空)'}`);
  const systemPrompt = String((raw && raw.systemPrompt) || '');
  if (!systemPrompt || systemPrompt.length > 4000) errors.push(`专家 ${name} systemPrompt 必填且 ≤4000 字符`);
  const tools = Array.isArray(raw && raw.tools) ? raw.tools.map(String) : [];
  if (!tools.length || tools.length > 50) errors.push(`专家 ${name} tools 必须 1..50 项`);
  for (const t of tools) {
    if (!isKnownToolEntry(t, knownToolNames)) errors.push(`专家 ${name} 引用未知工具: ${t}`);
  }
  if (errors.length) return { expert: null, errors };
  return {
    expert: {
      name,
      description: String(raw.description || '').slice(0, 500),
      systemPrompt,
      tools,
      modelPreset: raw.modelPreset ? String(raw.modelPreset).slice(0, 50) : null,
    },
    errors: [],
  };
}

/** 加载专家表（内置 + 本地覆盖）。knownToolNames 用于校验白名单。 */
function loadExperts(knownToolNames, ctx) {
  const byName = new Map();
  const errors = [];
  const file = expertsFile(ctx);
  let localList = [];
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : parsed.experts;
      if (!Array.isArray(list)) throw new Error('experts.local.json 需为数组或 {experts:[...]}');
      localList = list.slice(0, 50);
    } catch (e) {
      errors.push(`专家本地配置读取失败（${file}）：${e.message}`);
    }
  }
  // 白名单可引用 expert.*（含自引用）：先收集全部专家名再校验。
  const known = [...knownToolNames,
    ...BUILTIN.map((e) => 'expert.' + e.name),
    ...localList.map((e) => 'expert.' + String((e && e.name) || ''))];
  for (const raw of BUILTIN) {
    const { expert, errors: errs } = validateExpert(raw, known);
    if (expert) byName.set(expert.name, { ...expert, source: 'builtin' });
    errors.push(...errs);
  }
  for (const raw of localList) {
    const { expert, errors: errs } = validateExpert(raw, known);
    if (expert) byName.set(expert.name, { ...expert, source: 'local' });
    errors.push(...errs);
  }
  return { experts: [...byName.values()], errors };
}

/** 白名单展开为具体工具名（前缀条目匹配注册表）。 */
function expandWhitelist(entries, allToolNames) {
  const out = [];
  for (const entry of entries) {
    if (allToolNames.includes(entry)) { if (!out.includes(entry)) out.push(entry); continue; }
    const prefix = entry.endsWith('*') ? entry.slice(0, -1) : entry;
    if (prefix.endsWith('.')) {
      for (const n of allToolNames) if (n.startsWith(prefix) && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

const TASK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['task'],
  properties: {
    task: { type: 'string', minLength: 1, maxLength: 4000 },
    context: { type: 'string', maxLength: 4000 },
  },
};

/**
 * 把专家注册为工具。getRegistry 注入统一注册表（避免循环依赖）：
 * () => ({tools, validateArgs})。
 */
function expertTools(knownToolNames, getRegistry) {
  const { experts } = loadExperts(knownToolNames);
  const tools = {};
  for (const expert of experts) {
    const toolName = 'expert.' + expert.name;
    const whitelist = expandWhitelist(expert.tools, knownToolNames).filter(n => !n.startsWith('mcp.'));
    tools[toolName] = {
      name: toolName, kind: 'expert', source: 'expert',
      desc: `委派子任务给专家「${expert.name}」：${expert.description}（工具白名单：${expert.tools.join(', ')}）`,
      inputSchema: TASK_SCHEMA,
      output: '{expert, status, answer, steps:[摘要]}',
      risk: 'external', sideEffect: false, idempotent: false,
      // 白名单含副作用工具时，委派本身需审批（digest 绑定 task/context）。
      requiresApproval: null, // 由 registry 按白名单工具元数据回填
      timeoutMs: 600000,
      expert,
      whitelist,
      async run(provider, args, ctx, { signal } = {}) {
        const depth = Number((ctx && ctx.depth) || 0);
        if (depth >= MAX_DEPTH) {
          const e = new Error(`专家嵌套深度已达上限 ${MAX_DEPTH}，拒绝再委派`);
          e.code = 'EXPERT_DEPTH_EXCEEDED'; e.retryable = false;
          throw e;
        }
        const registry = getRegistry();
        const allTools = registry.tools;
        // 重新加载专家定义（本地配置可能已变更），白名单以最新为准。
        const fresh = loadExperts(Object.keys(allTools), ctx).experts
          .find((e) => e.name === expert.name) || expert;
        let toolNames = expandWhitelist(fresh.tools, Object.keys(allTools)).filter(n => !n.startsWith('mcp.'));
        if (depth + 1 >= MAX_DEPTH) toolNames = toolNames.filter((n) => !n.startsWith('expert.'));
        // 专家不调用 workflow 专用工具（jev/desktop/llm.draft/audit）。
        toolNames = toolNames.filter((n) => !/^(jev\.|desktop\.|llm\.|audit\.)/.test(n));

        let subProvider = provider;
        if (fresh.modelPreset && ctx && typeof ctx.providerFactory === 'function') {
          subProvider = ctx.providerFactory(fresh.modelPreset);
          if (typeof ctx.wrapProvider === 'function') subProvider = ctx.wrapProvider(subProvider);
        }
        const subCtx = {
          ...(ctx || {}),
          depth: depth + 1,
          expert: fresh.name,
          decision: null, drafts: null, ranked: null, filled: null,
        };
        const goal = args.task + (args.context ? `\n上下文：${args.context}` : '');
        const result = await runLoop({
          provider: subProvider,
          goal,
          tools: allTools,
          toolNames,
          validateArgs: registry.validateArgs,
          signal,
          maxSteps: 12,
          systemPrompt: buildSystemPrompt({
            tools: allTools, toolNames, expertPrompt: fresh.systemPrompt,
          }),
          async executeTool(step, name, toolArgs) {
            const tool = allTools[name];
            const timeoutMs = tool.timeoutMs || 30000;
            const ctrl = new AbortController();
            const onAbort = () => ctrl.abort();
            if (signal) {
              if (signal.aborted) ctrl.abort();
              else signal.addEventListener('abort', onAbort, { once: true });
            }
            let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
            try {
              subCtx.signal = ctrl.signal;
              const value = await Promise.race([
                Promise.resolve().then(() => tool.run(subProvider, toolArgs, subCtx, { signal: ctrl.signal })),
                new Promise((_, rej) => {
                  ctrl.signal.addEventListener('abort', () => {
                    const e = new Error(timedOut ? '工具超时' : '运行已取消');
                    e.code = timedOut ? 'TIMEOUT' : 'CANCELLED';
                    e.retryable = timedOut;
                    rej(e);
                  }, { once: true });
                }),
              ]);
              if (ctx && ctx.sharedUsage) ctx.sharedUsage.stepsExecuted += 1;
              return { result: value };
            } finally {
              clearTimeout(timer);
              if (signal) signal.removeEventListener('abort', onAbort);
            }
          },
        });
        if (result.status === 'cancelled') {
          const e = new Error('运行已取消'); e.code = 'CANCELLED'; e.retryable = false;
          throw e;
        }
        if (result.error && result.error.code === 'BUDGET_EXCEEDED') {
          const e = new Error(result.error.message); e.code = 'BUDGET_EXCEEDED'; e.retryable = false;
          throw e;
        }
        return {
          expert: fresh.name,
          status: result.status,
          answer: result.answer,
          error: result.error,
          steps: result.steps.map((s) => ({
            step: s.step, tool: s.tool, ok: s.ok,
            observation: summarizeObservation(s.observation, 300),
          })),
        };
      },
    };
  }
  return tools;
}

function describeExperts(knownToolNames, allTools, ctx) {
  const { experts, errors } = loadExperts(knownToolNames, ctx);
  return {
    experts: experts.map((e) => {
      const whitelist = expandWhitelist(e.tools, knownToolNames);
      return {
        name: e.name, description: e.description, source: e.source,
        tool: 'expert.' + e.name,
        tools: e.tools, whitelist,
        modelPreset: e.modelPreset,
        requiresApproval: whitelist.some((n) => allTools && allTools[n] && allTools[n].requiresApproval),
      };
    }),
    errors,
    maxDepth: MAX_DEPTH,
    note: '白名单含副作用工具的专家，委派本身需审批；子 run 深度上限 2，预算计入父 run。',
  };
}

module.exports = {
  BUILTIN, MAX_DEPTH, loadExperts, expandWhitelist, expertTools, describeExperts, validateExpert,
};
