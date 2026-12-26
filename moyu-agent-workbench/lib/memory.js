'use strict';

/**
 * 本地长期记忆库（agent framework v3）。
 *
 * 条目 {id, kind: preference|fact|lesson, text, tags, createdAt, lastUsedAt, uses}
 * 存 runs/memory.json（runs/ 已 gitignored；原子写、0600）。
 * MOYU_MEMORY_FILE 可覆盖路径（测试隔离）；MOYU_RUNS_DIR 同步生效。
 * 容量上限 MOYU_MEMORY_MAX（默认 500，超限淘汰最久未用）；
 * TTL MOYU_MEMORY_TTL_DAYS（默认 180 天，0 关闭，按 lastUsedAt/createdAt 清理）。
 *
 * 检索默认关键词打分（拉丁词 + 中文二元组），零依赖、无向量库；
 * 设置 MOYU_EMBED_MODEL 后可选本地 Ollama 向量检索（searchSmart，
 * 余弦与关键词融合，向量存条目 embedding 字段；失败静默回退关键词）。
 * 注入 planner/draft 上下文前由 agent 显式开启（opts.memory），默认不读不写。
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');
const ollama = require('./ollama');
const crypto = require('crypto');

const KINDS = new Set(['preference', 'fact', 'lesson']);
const MAX_TEXT = 1000;
const MAX_TAGS = 10;

function memoryFile() {
  if (process.env.MOYU_MEMORY_FILE) return path.resolve(process.env.MOYU_MEMORY_FILE);
  const runs = process.env.MOYU_RUNS_DIR
    ? path.resolve(process.env.MOYU_RUNS_DIR)
    : dataPath('runs');
  return path.join(runs, 'memory.json');
}

class MemoryError extends Error {
  constructor(message) { super(message); this.code = 'MEMORY_INVALID'; this.statusCode = 400; }
}

function loadAll() {
  try {
    const raw = JSON.parse(fs.readFileSync(memoryFile(), 'utf8'));
    const items = Array.isArray(raw) ? raw : raw.items;
    return Array.isArray(items) ? items.filter((x) => x && x.id && KINDS.has(x.kind)) : [];
  } catch (_) { return []; }
}

function saveAll(items) {
  const file = memoryFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
}

/** TTL + 容量清理，返回保留条目（不落盘，调用方决定）。 */
function prune(items, now = Date.now()) {
  const ttlDays = Number(process.env.MOYU_MEMORY_TTL_DAYS ?? 180);
  const max = Number(process.env.MOYU_MEMORY_MAX ?? 500);
  let kept = items;
  if (ttlDays > 0) {
    kept = kept.filter((x) => {
      const t = Date.parse(x.lastUsedAt || x.createdAt || '');
      return !Number.isFinite(t) || (now - t) / 86400000 <= ttlDays;
    });
  }
  if (max > 0 && kept.length > max) {
    kept = [...kept]
      .sort((a, b) => Date.parse(b.lastUsedAt || b.createdAt) - Date.parse(a.lastUsedAt || a.createdAt))
      .slice(0, max);
  }
  return kept;
}

function normalizeTags(tags) {
  if (tags == null) return [];
  if (!Array.isArray(tags)) throw new MemoryError('tags 必须是数组');
  return [...new Set(tags.map((t) => String(t).trim().slice(0, 40)).filter(Boolean))].slice(0, MAX_TAGS);
}

function list({ kind, limit } = {}) {
  let items = prune(loadAll());
  if (kind) {
    if (!KINDS.has(kind)) throw new MemoryError('kind 必须是 preference|fact|lesson');
    items = items.filter((x) => x.kind === kind);
  }
  items = [...items].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const n = Math.max(1, Math.min(Number(limit) || 100, 500));
  return items.slice(0, n);
}

function add({ kind, text, tags } = {}) {
  if (!KINDS.has(kind)) throw new MemoryError('kind 必须是 preference|fact|lesson');
  const clean = String(text || '').trim();
  if (!clean) throw new MemoryError('text 不能为空');
  if (clean.length > MAX_TEXT) throw new MemoryError(`text 最多 ${MAX_TEXT} 字`);
  const now = new Date().toISOString();
  const item = {
    id: 'MEM-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase(),
    kind, text: clean, tags: normalizeTags(tags),
    createdAt: now, lastUsedAt: null, uses: 0,
  };
  const items = prune([...loadAll(), item]);
  saveAll(items);
  // 向量可选：异步补算不阻塞写入；失败静默（检索时回退关键词）。
  if (embedModel()) enrichEmbeddings().catch(() => {});
  return item;
}

function remove(id) {
  const items = loadAll();
  const kept = items.filter((x) => x.id !== id);
  if (kept.length === items.length) return false;
  saveAll(kept);
  return true;
}

function clear() {
  const items = loadAll();
  saveAll([]);
  return items.length;
}

/** 分词：拉丁/数字词 + 中文二元组（单字时退化为单字）。 */
function tokenize(s) {
  const text = String(s || '').toLowerCase();
  const tokens = new Set();
  for (const w of text.match(/[a-z0-9_]+/g) || []) if (w.length >= 2) tokens.add(w);
  for (const seg of text.match(/[一-鿿]+/g) || []) {
    if (seg.length === 1) tokens.add(seg);
    for (let i = 0; i + 1 < seg.length; i++) tokens.add(seg.slice(i, i + 2));
  }
  return tokens;
}

/**
 * 关键词检索：query 与 tags 命中打分（tag 命中权重更高），
 * 无命中时不硬凑（返回空），query 为空则返回最近条目。
 */
function search(query, { tags, limit, kind } = {}) {
  let items = prune(loadAll());
  if (kind) items = items.filter((x) => x.kind === kind);
  const n = Math.max(1, Math.min(Number(limit) || 5, 50));
  const qTokens = tokenize(query);
  const wantTags = new Set(normalizeTags(tags).map((t) => t.toLowerCase()));
  if (!qTokens.size && !wantTags.size) {
    return [...items].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, n);
  }
  const scored = items.map((item) => {
    const itemTokens = tokenize(item.text + ' ' + (item.tags || []).join(' '));
    let score = 0;
    for (const t of qTokens) if (itemTokens.has(t)) score += 1;
    for (const t of item.tags || []) if (wantTags.has(String(t).toLowerCase())) score += 3;
    // 常用记忆轻微加权，避免冷门条目长期占位。
    score += Math.min(item.uses || 0, 10) * 0.05;
    return { item, score };
  }).filter((x) => x.score >= 1);
  scored.sort((a, b) => b.score - a.score || Date.parse(b.item.createdAt) - Date.parse(a.item.createdAt));
  return scored.slice(0, n).map((x) => x.item);
}

function embedModel() { return String(process.env.MOYU_EMBED_MODEL || '').trim(); }

/** 为缺向量条目补算 embedding 并落盘。返回 {updated, failed}；未启用返回 null。 */
async function enrichEmbeddings({ embedImpl } = {}) {
  const model = embedModel();
  if (!model && !embedImpl) return null;
  const embed = embedImpl || ((text) => ollama.embedText(text, { model }));
  const items = loadAll();
  let updated = 0; let failed = 0;
  for (const item of items) {
    if (Array.isArray(item.embedding) && item.embedding.length && item.embedModel === (model || 'injected')) continue;
    try {
      item.embedding = await embed(item.text + ' ' + (item.tags || []).join(' '));
      item.embedModel = model || 'injected';
      updated++;
    } catch (_) { failed++; }
  }
  if (updated) saveAll(prune(items));
  return { updated, failed };
}

/**
 * 智能检索：MOYU_EMBED_MODEL 未设置时等价 search()（关键词）。
 * 设置后融合余弦相似度（权重 3）与关键词分；向量服务失败静默回退。
 */
async function searchSmart(query, opts = {}, { embedImpl } = {}) {
  const model = embedModel();
  if (!model && !embedImpl) return search(query, opts);
  try {
    await enrichEmbeddings({ embedImpl });
    const embed = embedImpl || ((text) => ollama.embedText(text, { model }));
    const qVec = await embed(String(query || ''));
    let items = prune(loadAll());
    if (opts.kind) items = items.filter((x) => x.kind === opts.kind);
    const n = Math.max(1, Math.min(Number(opts.limit) || 5, 50));
    const keywordHits = new Map(search(query, { ...opts, limit: 50 }).map((x, i) => [x.id, 50 - i]));
    const scored = items.map((item) => {
      const cos = Array.isArray(item.embedding) ? ollama.cosine(qVec, item.embedding) : 0;
      const kw = (keywordHits.get(item.id) || 0) / 50;
      return { item, score: cos * 3 + kw + Math.min(item.uses || 0, 10) * 0.05, cos };
    }).filter((x) => x.cos > 0.3 || keywordHits.has(x.item.id));
    scored.sort((a, b) => b.score - a.score || Date.parse(b.item.createdAt) - Date.parse(a.item.createdAt));
    return scored.slice(0, n).map((x) => x.item);
  } catch (_) {
    return search(query, opts); // 向量失败静默回退关键词
  }
}

/** 标记使用（uses+1、lastUsedAt 刷新），供 TTL/淘汰与排序。 */
function touch(ids) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const wanted = new Set(ids);
  const now = new Date().toISOString();
  let n = 0;
  const items = loadAll().map((x) => {
    if (!wanted.has(x.id)) return x;
    n++;
    return { ...x, uses: (x.uses || 0) + 1, lastUsedAt: now };
  });
  if (n) saveAll(prune(items));
  return n;
}

function describe() {
  return {
    storage: 'runs/memory.json（gitignored、0600，可用 MOYU_MEMORY_FILE 覆盖）',
    kinds: [...KINDS],
    count: loadAll().length,
    max: Number(process.env.MOYU_MEMORY_MAX ?? 500),
    ttlDays: Number(process.env.MOYU_MEMORY_TTL_DAYS ?? 180),
    embedding: embedModel()
      ? { enabled: true, model: embedModel(), note: '本地 Ollama 向量 + 关键词融合；向量服务失败静默回退关键词。' }
      : { enabled: false, model: null, note: '关键词检索；设置 MOYU_EMBED_MODEL=<ollama 模型> 启用本地向量检索。' },
    note: '默认不注入上下文；run 时显式 memory:true 才检索，remember:true 才写入 lesson（脱敏摘要）。',
  };
}

module.exports = { list, add, remove, clear, search, searchSmart, enrichEmbeddings, touch, describe, tokenize, MemoryError, KINDS };
