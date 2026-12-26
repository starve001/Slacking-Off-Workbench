'use strict';

/**
 * 本地 Ollama 适配：模型探测（/api/tags）与向量（/api/embeddings）。
 * 固定回环地址 http://127.0.0.1:11434，不接受调用方改址——本地模型
 * 定位就是离线/不出本机，避免被当作任意端点转发通道。
 * MOYU_OLLAMA_URL 仅供测试/特殊端口覆盖，且仍强制回环主机。
 */

const DEFAULT_BASE = 'http://127.0.0.1:11434';
const INSTALL_HINT = '未检测到本地 Ollama。安装：https://ollama.com/download ，然后执行 ollama pull qwen2.5:7b（或 deepseek-r1:7b），再刷新本页。';

function ollamaBase(env = process.env) {
  const raw = String(env.MOYU_OLLAMA_URL || DEFAULT_BASE).trim().replace(/\/$/, '');
  let url;
  try { url = new URL(raw); } catch (_) { return DEFAULT_BASE; }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '::1' || host.startsWith('127.');
  if (!loopback || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return DEFAULT_BASE;
  }
  return url.toString().replace(/\/$/, '');
}

async function fetchJson(url, { fetchImpl, timeoutMs = 2500, method = 'GET', body, signal } = {}) {
  const impl = fetchImpl || globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const resp = await impl(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* 非 JSON 按错误处理 */ }
    if (!resp.ok) {
      const err = new Error(`Ollama HTTP ${resp.status}: ${(json && json.error) || text.slice(0, 200)}`);
      err.status = resp.status;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** 探测本地 Ollama 是否在跑、装了哪些模型。失败不抛错，返回 available:false。 */
async function probeOllama({ fetchImpl, timeoutMs, env } = {}) {
  const base = ollamaBase(env);
  try {
    const json = await fetchJson(base + '/api/tags', { fetchImpl, timeoutMs });
    const models = (Array.isArray(json && json.models) ? json.models : []).map((m) => ({
      name: String(m.name || m.model || ''),
      size: Number(m.size) || null,
      modifiedAt: m.modified_at || null,
    })).filter((m) => m.name);
    return { available: true, baseUrl: base + '/v1', models, installHint: null };
  } catch (e) {
    return {
      available: false, baseUrl: base + '/v1', models: [],
      installHint: INSTALL_HINT, error: e.message,
    };
  }
}

/** 文本向量：优先 /api/embeddings（旧），响应兼容 embeddings 数组。 */
async function embedText(text, { model, fetchImpl, timeoutMs = 15000, env, signal } = {}) {
  const name = String(model || (env || process.env).MOYU_EMBED_MODEL || '').trim();
  if (!name) throw new Error('未设置 MOYU_EMBED_MODEL');
  const json = await fetchJson(ollamaBase(env) + '/api/embeddings', {
    fetchImpl, timeoutMs, method: 'POST', signal,
    body: { model: name, prompt: String(text || '').slice(0, 8000) },
  });
  const vec = (json && (json.embedding || (Array.isArray(json.embeddings) && json.embeddings[0]))) || null;
  if (!Array.isArray(vec) || !vec.length || vec.some((n) => !Number.isFinite(n))) {
    throw new Error('Ollama 向量响应不合法');
  }
  return vec;
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

module.exports = { DEFAULT_BASE, INSTALL_HINT, ollamaBase, probeOllama, embedText, cosine };
