'use strict';

/**
 * 结构化输出解析 + 一次修复（agent framework v3）。
 *
 * 模型输出先走 extractJson 容错提取；解析失败或类型不符（期望 object 却给了
 * array 等）时，把错误与原文片段回喂模型修复一次，仍失败才返回 value=null
 * 由调用方报错/转人工——绝不猜测、绝不降级 mock。
 * mock provider 不触发修复（离线闭环输出本就结构化，修复只会掩盖问题）。
 */

const { extractJson } = require('./models');

function matchesExpect(value, expect) {
  if (value == null) return false;
  if (expect === 'array') return Array.isArray(value);
  if (expect === 'object') return typeof value === 'object' && !Array.isArray(value);
  return true;
}

/**
 * @param {object} provider 模型 provider（mock 时不修复）
 * @param {string} content  模型原始输出
 * @param {object} [opts] { signal, expect:'object'|'array', schemaHint }
 * @returns {Promise<{value:any, repairAttempts:number, error:string|null}>}
 */
async function parseStructured(provider, content, opts = {}) {
  const expect = opts.expect || 'object';
  const first = extractJson(typeof content === 'string' ? content : '');
  if (matchesExpect(first, expect)) return { value: first, repairAttempts: 0, error: null };

  const parseError = first == null
    ? '输出不是可解析的 JSON'
    : `输出 JSON 类型不符：期望 ${expect}，实际 ${Array.isArray(first) ? 'array' : typeof first}`;

  // mock / 无 chat 能力：不修复，直接报告失败。
  if (!provider || provider.mock || typeof provider.chat !== 'function') {
    return { value: null, repairAttempts: 0, error: parseError };
  }

  const snippet = String(content || '').slice(0, 1000);
  try {
    const r = await provider.chat([
      { role: 'system', content: '你是 JSON 修复函数。把用户给出的坏输出修复为合法 JSON，只输出 JSON 本身，不输出解释、不加代码围栏。' },
      {
        role: 'user',
        content: `期望结构：${opts.schemaHint || (expect === 'array' ? 'JSON 数组' : 'JSON 对象')}\n解析错误：${parseError}\n原始输出片段：\n${snippet}`,
      },
    ], { signal: opts.signal });
    const repaired = extractJson(r && r.content);
    if (matchesExpect(repaired, expect)) return { value: repaired, repairAttempts: 1, error: null };
    return { value: null, repairAttempts: 1, error: parseError + '；修复后仍不合法' };
  } catch (e) {
    // 取消/预算等错误向上抛，不吞成解析失败。
    if (e && (e.code === 'CANCELLED' || e.code === 'BUDGET_EXCEEDED')) throw e;
    return { value: null, repairAttempts: 1, error: parseError + '；修复调用失败：' + e.message };
  }
}

module.exports = { parseStructured, matchesExpect };
