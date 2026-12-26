'use strict';

/**
 * jev 自动回复工具集 + 工具契约注册表（agent framework v2）。
 *
 * 每个工具自带契约元数据，agent 引擎只读元数据做门禁/重试/超时，
 * 不再在引擎里硬编码工具名集合：
 *  - kind: snapshot|decision|generative|rank|fill|audit（决策/生成类由 kind 识别）
 *  - risk: read|write|external；sideEffect: 是否产生副作用
 *  - idempotent: 是否可安全重试；requiresApproval: 是否强制审批门禁
 *  - inputSchema: JSON-schema 子集（type/properties/required/additionalProperties/
 *    enum/minimum/maximum/minLength/maxLength/items），由 validateArgs 校验
 *  - output: 输出说明；timeoutMs: 单次调用超时上限
 *
 * 关键边界不变：fill-only、绝不自动发送、高危强制转人工、全流程审计。
 */

const fs = require('fs');
const path = require('path');
const { dataPath, DATA_ROOT } = require('./paths');
const crypto = require('crypto');
const { parseStructured } = require('./structured');
const decider = require('./decider');
const desktop = require('./desktop');

const RUNS = process.env.MOYU_RUNS_DIR
  ? path.resolve(process.env.MOYU_RUNS_DIR)
  : dataPath('runs');

function safe(s) { return String(s == null ? '' : s).slice(0, 2000); }

/** 规范化 JSON：对象键排序，保证同一动作得到同一 digest。 */
function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalize(value[k]);
  }
  return out;
}

/**
 * 动作摘要：审批绑定的是"具体动作"而非步骤号。
 * digest = sha256(tool + 规范化 args)。desc 是展示文案，不进 digest，
 * 避免改文案导致审批失效；参数变化必然改变 digest。
 */
function actionDigest(tool, args) {
  const payload = JSON.stringify({ tool: String(tool || ''), args: canonicalize(args || {}) });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

class ToolArgError extends Error {
  constructor(message) { super(message); this.code = 'TOOL_ARG_INVALID'; this.retryable = false; }
}

/** JSON-schema 子集校验器（零依赖）。返回错误字符串数组，空数组=通过。 */
function validateValue(schema, value, at, errors) {
  if (!schema || typeof schema !== 'object') return;
  const where = at || 'args';
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${where} 必须是 ${schema.enum.join('|')} 之一`);
    return;
  }
  const t = schema.type;
  if (t === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { errors.push(`${where} 必须是对象`); return; }
    for (const req of schema.required || []) {
      if (value[req] === undefined) errors.push(`${where}.${req} 必填`);
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) validateValue(props[k], v, `${where}.${k}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${where}.${k} 不是允许的参数`);
    }
  } else if (t === 'array') {
    if (!Array.isArray(value)) { errors.push(`${where} 必须是数组`); return; }
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push(`${where} 最多 ${schema.maxItems} 项`);
    if (schema.items) value.forEach((v, i) => validateValue(schema.items, v, `${where}[${i}]`, errors));
  } else if (t === 'string') {
    if (typeof value !== 'string') { errors.push(`${where} 必须是字符串`); return; }
    if (schema.minLength != null && value.length < schema.minLength) errors.push(`${where} 长度至少 ${schema.minLength}`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${where} 长度最多 ${schema.maxLength}`);
  } else if (t === 'integer' || t === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (t === 'integer' && !Number.isInteger(value))) {
      errors.push(`${where} 必须是${t === 'integer' ? '整数' : '数字'}`); return;
    }
    if (schema.minimum != null && value < schema.minimum) errors.push(`${where} 不能小于 ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) errors.push(`${where} 不能大于 ${schema.maximum}`);
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${where} 必须是布尔值`);
  }
}

function validateArgs(toolName, args) {
  const tool = tools[toolName];
  if (!tool) throw new ToolArgError('未知工具: ' + toolName);
  const errors = [];
  validateValue(tool.inputSchema, args || {}, 'args', errors);
  if (errors.length) throw new ToolArgError(`工具 ${toolName} 参数不合契约：${errors.join('；')}`);
  return true;
}

const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false };
const INDEX_ARGS = {
  type: 'object', additionalProperties: false,
  properties: { index: { type: 'integer', minimum: 0, maximum: 99 } },
};

/** 工具注册表：agent loop 通过 name 调用，契约元数据驱动门禁策略。 */
const tools = {
  'jev.snapshot': {
    name: 'jev.snapshot', kind: 'snapshot',
    desc: '读取当前会话快照（mock 的对话文本）',
    inputSchema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', maxLength: 4000 } } },
    output: '{snapshot, length}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 5000,
    async run(provider, args, ctx) {
      ctx.snapshot = safe(args.text || ctx.snapshot || '');
      return { snapshot: ctx.snapshot, length: ctx.snapshot.length };
    },
  },
  'jev.decide': {
    name: 'jev.decide', kind: 'decision',
    desc: 'Jev 类型化决策：意图/危险等级(1-9)/是否立即回/最佳动作（后端可插拔：mock/llm/anyjev）',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        decider: {
          type: 'object', additionalProperties: false,
          properties: {
            backend: { type: 'string', enum: ['mock', 'llm', 'anyjev'] },
            endpoint: { type: 'string', maxLength: 300 },
            timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 },
          },
        },
      },
    },
    output: '{intent, danger, should_reply_now, best_action, confidence, source}',
    risk: 'external', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 20000,
    async run(provider, args, ctx, { signal } = {}) {
      const d = await decider.decide(provider, ctx.snapshot || '', {
        ...(args.decider || {}), signal,
        confidenceThreshold: ctx.confidenceThreshold,
      });
      ctx.decision = d;
      if (d.repairAttempts) ctx.repairAttempts = (ctx.repairAttempts || 0) + d.repairAttempts;
      return d;
    },
  },
  'llm.draft': {
    name: 'llm.draft', kind: 'generative',
    desc: '生成模型起草 3 条候选回复',
    inputSchema: NO_ARGS,
    output: '{drafts: string[3]}',
    risk: 'external', sideEffect: false, idempotent: true, requiresApproval: true, timeoutMs: 30000,
    async run(provider, args, ctx, { signal } = {}) {
      const memoryLines = (ctx.memory || []).map((m) => `- [${m.kind}] ${m.text}`).join('\n');
      const r = await provider.chat([
        { role: 'system', content: '你是 draft 起草函数。基于会话与决策，输出 3 条口语化中文候选回复的 JSON 数组，不输出解释。' },
        {
          role: 'user',
          content: `会话：${ctx.snapshot || '(无)'}\n决策：${JSON.stringify(ctx.decision || {})}`
            + (memoryLines ? `\n相关记忆（偏好/事实/经验，起草时参考）：\n${memoryLines}` : ''),
        },
      ], { signal });
      // 结构化修复：非数组输出回喂修复一次（mock 不触发）；修复后仍非法则报错，
      // 不再把整段原文当候选蒙混过关。mock 的纯文本兜底保留（离线闭环兼容）。
      const parsed = await parseStructured(provider, r && r.content, {
        signal, expect: 'array', schemaHint: '["候选1","候选2","候选3"]',
      });
      if (parsed.repairAttempts) ctx.repairAttempts = (ctx.repairAttempts || 0) + parsed.repairAttempts;
      let list = parsed.value;
      if (!Array.isArray(list)) {
        if (!provider.mock) {
          const e = new Error('起草输出不是 JSON 数组且修复失败：' + parsed.error);
          e.code = 'STRUCTURED_OUTPUT_INVALID'; e.retryable = false;
          throw e;
        }
        list = [String(r.content || '').trim()];
      }
      ctx.drafts = list.slice(0, 3).map((x) => safe(x));
      return { drafts: ctx.drafts };
    },
  },
  'jev.rank': {
    name: 'jev.rank', kind: 'rank',
    desc: '用 Jev 对候选回复排序（score）',
    inputSchema: NO_ARGS,
    output: '{ranked: [{text, score}]}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 5000,
    async run(provider, args, ctx) {
      const score = (s) => (/见|周末|休息|关心|想你|好呀/.test(s) ? 0.8 : 0.5) + (s.length < 30 ? 0.1 : 0);
      ctx.ranked = (ctx.drafts || []).map((s) => ({ text: s, score: Number(score(s).toFixed(2)) }))
        .sort((a, b) => b.score - a.score);
      return { ranked: ctx.ranked };
    },
  },
  'jev.fill': {
    name: 'jev.fill', kind: 'fill',
    desc: 'fill-only：把选中回复写入输入框（mock），绝不自动发送',
    inputSchema: INDEX_ARGS,
    output: '{filled, text, auto_sent:false}',
    risk: 'write', sideEffect: true, idempotent: false, requiresApproval: true, timeoutMs: 5000,
    async run(provider, args, ctx) {
      if (ctx.decision?.best_action === 'ask_human') {
        return { filled: false, reason: '高危决策：已升级人工，不填不发送' };
      }
      const idx = Number(args.index || 0);
      ctx.filled = ctx.ranked?.[idx]?.text || ctx.drafts?.[idx] || '';
      return { filled: true, text: ctx.filled, auto_sent: false, note: '仅填入输入框，发送由用户决定' };
    },
  },
  'desktop.readClipboard': {
    name: 'desktop.readClipboard', kind: 'snapshot',
    desc: '[真实] 读取系统剪贴板文本作为会话快照（需用户先复制对方消息）',
    inputSchema: NO_ARGS,
    output: '{snapshot, length, source, real}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 8000,
    async run(provider, args, ctx) {
      const text = desktop.readClipboard();
      ctx.snapshot = safe(text);
      return { snapshot: ctx.snapshot, length: ctx.snapshot.length, source: 'clipboard', real: true };
    },
  },
  'desktop.writeClipboard': {
    name: 'desktop.writeClipboard', kind: 'fill',
    desc: '[真实] 把选中回复写入系统剪贴板（用户自行粘贴，绝不自动发送）',
    inputSchema: INDEX_ARGS,
    output: '{written, text, auto_sent:false, real}',
    risk: 'write', sideEffect: true, idempotent: false, requiresApproval: true, timeoutMs: 8000,
    async run(provider, args, ctx) {
      if (ctx.decision?.best_action === 'ask_human') {
        return { written: false, reason: '高危决策：已升级人工，不写入剪贴板', real: true };
      }
      const idx = Number(args.index || 0);
      const text = ctx.ranked?.[idx]?.text || ctx.drafts?.[idx] || ctx.filled || '';
      if (!text) return { written: false, reason: '无可用回复', real: true };
      desktop.writeClipboard(text);
      ctx.filled = text;
      return { written: true, text, auto_sent: false, note: '已写入剪贴板，请自行粘贴；未自动发送', real: true };
    },
  },
  'audit.write': {
    name: 'audit.write', kind: 'audit',
    desc: '写审计日志（默认脱敏：对话原文只存哈希与长度，不落明文）',
    inputSchema: NO_ARGS,
    output: '{file, auditMode}',
    risk: 'write', sideEffect: true, idempotent: false, requiresApproval: false, timeoutMs: 5000,
    async run(provider, args, ctx) {
      if (!fs.existsSync(RUNS)) fs.mkdirSync(RUNS, { recursive: true });
      const full = process.env.MOYU_AUDIT_FULL === '1';
      const fingerprint = (s) => {
        if (!s) return null;
        return { sha256: crypto.createHash('sha256').update(String(s)).digest('hex'), length: String(s).length };
      };
      const record = {
        ts: new Date().toISOString(),
        runId: ctx.runId,
        snapshot: full ? safe(ctx.snapshot) : fingerprint(ctx.snapshot),
        decision: ctx.decision,
        drafts: full ? ctx.drafts : (ctx.drafts || []).map(() => '[redacted]'),
        ranked: full ? ctx.ranked : (ctx.ranked || []).map((r) => ({ score: r.score, text: '[redacted]' })),
        filled: full ? (ctx.filled || null) : (ctx.filled ? '[redacted]' : null),
        auto_sent: false,
        auditMode: full ? 'full' : 'redacted',
      };
      const file = path.join(RUNS, ctx.runId + '.audit.json');
      const tmp = file + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch (_) {}
      return { file: path.relative(DATA_ROOT, file), auditMode: record.auditMode };
    },
  },
};

function listTools() {
  return Object.values(tools).map((t) => ({
    name: t.name, desc: t.desc, kind: t.kind,
    inputSchema: t.inputSchema, output: t.output,
    risk: t.risk, sideEffect: t.sideEffect, idempotent: t.idempotent,
    requiresApproval: t.requiresApproval, timeoutMs: t.timeoutMs,
  }));
}

module.exports = { tools, listTools, validateArgs, validateValue, actionDigest, canonicalize, ToolArgError };
