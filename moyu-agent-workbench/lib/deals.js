'use strict';

/**
 * 找羊毛 —— 只读好价/羊毛/AI 额度巡查（原生 Node，零依赖）。
 *
 * 产品思路参考 gyf2026/zhao-yang-mao（MIT）：关注关键词命中优先、新鲜度闸门、
 * 同款去重、价值打分排序、限额展示；抓取失败与「没有好价」严格分开报告。
 * 本模块为独立实现，未复制参考项目代码。
 *
 * 安全边界：
 *  - 数据源是代码内写死的白名单，API 不接受调用方传入的任意 URL（防 SSRF）；
 *  - 重定向只允许跳到同一数据源的白名单域名，且必须是 https；
 *  - 每个源独立超时、限响应大小、失败隔离，一个源挂了不拖垮整轮；
 *  - 全程只读：不登录、不保存 cookie、不下单、不领券、不填表单。
 */

const SOURCE_TIMEOUT_MS = 8000;
const SOURCE_MAX_BYTES = 1_500_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const DEFAULT_MAX_AGE_HOURS = 168; // V2EX 优惠节点是天级更新，72h 会整源过期
const TYPES = ['好价', '羊毛', 'AI额度'];

const SOURCES = [
  {
    id: 'v2ex',
    name: 'V2EX 优惠信息',
    url: 'https://www.v2ex.com/api/topics/show.json?node_name=deals',
    homepage: 'https://www.v2ex.com/go/deals',
    allowedHosts: ['www.v2ex.com', 'v2ex.com'],
    kind: 'v2ex-json',
    note: '官方公开 API（优惠信息节点），无需登录',
  },
  {
    id: 'iqnew',
    name: '爱Q生活网',
    url: 'https://www.iqnew.com/activity/',
    homepage: 'https://www.iqnew.com/activity/',
    allowedHosts: ['www.iqnew.com', 'iqnew.com'],
    kind: 'iqnew-html',
    note: '公开活动列表页，只读解析标题/链接/日期（日期仅精确到天）',
  },
  {
    id: 'smzdm',
    name: '什么值得买 · 全部好价',
    url: 'https://faxian.smzdm.com/',
    homepage: 'https://faxian.smzdm.com/',
    allowedHosts: ['faxian.smzdm.com', 'www.smzdm.com', 'smzdm.com'],
    kind: 'smzdm-html',
    note: '全部好价公开列表；被验证码/风控拦截时明确报 blocked，不冒充「没有好价」',
  },
];

// ---------- 文本清洗 ----------
const ENTITIES = {
  '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'",
  '&nbsp;': ' ', '&#160;': ' ',
};
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp);|&#39;|&#160;/g, (m) => ENTITIES[m] || m);
}
function cleanText(s, maxLen = 300) {
  const text = decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxLen ? text.slice(0, maxLen - 1) + '…' : text;
}

/** 标题归一化（去重键）：小写、去标点空白、去价格数字，让同款不同价能合并。 */
function normalizeTitle(title) {
  return cleanText(title, 500)
    .toLowerCase()
    .replace(/\d+(?:\.\d+)?\s*(?:元|块|折|%|％|token|tokens|万|亿|gb|tb|g|ml|kg|寸|英寸)?/gi, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 120);
}

function safeHttpUrl(raw, base) {
  try {
    const u = new URL(String(raw || ''), base);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch (_) { return null; }
}

// ---------- 分类与价值信号 ----------
const AI_RE = /(?:\bAI\b|人工智能|大模型|模型额度|api\s*(?:额度|免费|试用|key)|token|tokens|免费额度|试用额度|学生优惠.*(?:ai|模型)|gemini|chatgpt|claude|deepseek|通义|智谱|kimi|豆包.*(?:额度|token))/i;
const WOOL_RE = /(红包|立减|话费|免费领|0撸|零撸|秒到|现金|抽奖|免单|优惠券|领券|体验金|京豆|积分兑换|签到|打卡|羊毛|白嫖|免费得|免费送|赠送|补贴|返现)/;
const VALUE_SIGNALS = [
  { tag: '免费', re: /(免费|0撸|零撸|白嫖|0元|免单)/, weight: 18 },
  { tag: '历史低价', re: /(历史低价|历史最低|新低|绝对值|史低|最低价)/, weight: 20 },
  { tag: '错价', re: /(错价|bug价|漏洞价|标价错误)/i, weight: 22 },
  { tag: '立减', re: /(立减|满\s*\d+\s*减\s*\d+|直降|降价|补贴)/, weight: 12 },
  { tag: '红包', re: /(红包|现金|秒到|返现|体验金)/, weight: 12 },
  { tag: '话费', re: /(话费|流量)/, weight: 10 },
  { tag: 'AI额度', re: AI_RE, weight: 16 },
  { tag: '大额', re: /(?:[1-9]\d{2,}(?:\.\d+)?\s*元|满\s*[1-9]\d{2,}\s*减)/, weight: 10 },
  { tag: '限时', re: /(限时|今日|今晚|手慢无|先到先得|限量)/, weight: 5 },
  { tag: '券', re: /(优惠券|领券|无门槛|券后)/, weight: 8 },
];

function classify(item) {
  const text = `${item.title} ${item.summary || ''}`;
  if (AI_RE.test(text)) return 'AI额度';
  if (item.sourceId === 'smzdm') return '好价';
  if (WOOL_RE.test(text)) return '羊毛';
  if (item.sourceId === 'iqnew') return '羊毛';
  return '好价';
}

function extractAmountText(text) {
  const t = cleanText(text, 500);
  const patterns = [
    /满\s*\d+(?:\.\d+)?\s*减\s*\d+(?:\.\d+)?(?:\s*元)?/,
    /\d+(?:\.\d+)?\s*(?:亿|万)?\s*(?:token|tokens)/i,
    /(?:到手价?|券后|售价|价格|只要|低至|仅需?|实付)\s*[:：]?\s*\d+(?:\.\d+)?\s*元/,
    /\d+(?:\.\d+)?\s*元(?:立减金|红包|现金|话费|优惠券|券|体验金)?/,
    /\d+(?:\.\d+)?\s*折/,
    /免费(?:领|得|送)?/,
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m) return m[0].replace(/\s+/g, '');
  }
  return '';
}

function scoreItem(item, { keywords, now }) {
  const text = `${item.title} ${item.summary || ''}`.toLowerCase();
  const matchedKeywords = keywords.filter((k) => text.includes(k.toLowerCase()));
  const tags = [];
  let score = 0;
  for (const sig of VALUE_SIGNALS) {
    if (sig.re.test(`${item.title} ${item.summary || ''}`)) {
      tags.push(sig.tag);
      score += sig.weight;
    }
  }
  // 金额量级：同样是红包，88 元比 0.88 元更值得先看（对数缩放，封顶）
  const amount = Number((String(item.amountText || '').match(/\d+(?:\.\d+)?/) || [])[0] || 0);
  if (amount > 0) score += Math.min(14, Math.log10(amount + 1) * 7);
  // 关注关键词命中是硬优先级
  score += Math.min(3, matchedKeywords.length) * 40;
  // 新鲜度衰减：0 小时 +12，72 小时趋近 0
  const ageHours = Math.max(0, (now - item.publishedAtMs) / 3600000);
  score += Math.max(0, 12 - ageHours / 6);
  if (item.replies) score += Math.min(6, Math.log10(item.replies + 1) * 3);
  return { score: Math.round(score * 10) / 10, matchedKeywords, tags };
}

// ---------- 参数校验 ----------
function paramError(message) {
  const err = new Error(message);
  err.code = 'DEALS_BAD_PARAM';
  err.statusCode = 400;
  return err;
}

function parseKeywords(raw) {
  if (raw == null || raw === '') return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(/[,，、;；\n]+/);
  const keywords = [];
  for (const part of parts) {
    const k = String(part).trim();
    if (!k) continue;
    if (k.length > 30) throw paramError(`关注关键词过长（单个最多 30 字）：${k.slice(0, 20)}…`);
    if (/[\u0000-\u001f\u007f]/.test(k)) throw paramError('关注关键词包含非法控制字符');
    if (!keywords.includes(k)) keywords.push(k);
  }
  if (keywords.length > 10) throw paramError('关注关键词最多 10 个');
  return keywords;
}

function parseDealsParams(query = {}) {
  // 明确拒绝任意 URL 参数：数据源只能是白名单，防 SSRF
  for (const key of Object.keys(query)) {
    if (!['keywords', 'limit', 'maxAgeHours', 'type', 'refresh'].includes(key)) {
      throw paramError(`不支持的参数：${key}（数据源为固定白名单，不能传任意 URL）`);
    }
  }
  const keywords = parseKeywords(query.keywords);
  let limit = DEFAULT_LIMIT;
  if (query.limit != null && query.limit !== '') {
    if (!/^\d+$/.test(String(query.limit))) throw paramError('limit 必须是正整数');
    limit = Number(query.limit);
    if (limit < 1 || limit > MAX_LIMIT) throw paramError(`limit 必须在 1-${MAX_LIMIT} 之间`);
  }
  let maxAgeHours = DEFAULT_MAX_AGE_HOURS;
  if (query.maxAgeHours != null && query.maxAgeHours !== '') {
    maxAgeHours = Number(query.maxAgeHours);
    if (!Number.isFinite(maxAgeHours) || maxAgeHours < 1 || maxAgeHours > 720) {
      throw paramError('maxAgeHours 必须在 1-720 之间');
    }
  }
  let type = '全部';
  if (query.type != null && query.type !== '') {
    type = String(query.type);
    if (type !== '全部' && !TYPES.includes(type)) {
      throw paramError(`type 只能是 全部 / ${TYPES.join(' / ')}`);
    }
  }
  const refresh = query.refresh === '1' || query.refresh === 'true' || query.refresh === true;
  return { keywords, limit, maxAgeHours, type, refresh };
}

// ---------- 各源解析（纯函数，可用 fixture 测） ----------
function parseV2ex(jsonText, fetchedAtMs) {
  let data;
  try { data = JSON.parse(jsonText); } catch (_) {
    const err = new Error('V2EX 返回的不是合法 JSON');
    err.code = 'SOURCE_PARSE_ERROR';
    throw err;
  }
  if (!Array.isArray(data)) {
    const err = new Error('V2EX 返回结构异常（预期主题数组）');
    err.code = 'SOURCE_PARSE_ERROR';
    throw err;
  }
  return data.map((t) => ({
    id: `v2ex-${t.id}`,
    title: cleanText(t.title, 200),
    url: safeHttpUrl(t.url, 'https://www.v2ex.com/'),
    sourceId: 'v2ex',
    source: 'V2EX 优惠信息',
    publishedAtMs: Number(t.created) > 0 ? Number(t.created) * 1000 : fetchedAtMs,
    summary: cleanText(t.content, 220),
    replies: Number(t.replies) || 0,
  }));
}

function parseIqnew(html, fetchedAtMs) {
  const byId = new Map();
  const re = /<a[^>]+href=["'](\/activity\/(\d+)\.html)["'][^>]*(?:title=["']([^"']*)["'])?[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const [, href, id, titleAttr, inner] = m;
    // 列表页结构：<span class="time">2026-12-26</span> 标题；日期只精确到天
    const dateMatch = inner.match(/(\d{4})-(\d{2})-(\d{2})/);
    const title = cleanText(titleAttr || inner.replace(/<span[^>]*class=["']time["'][^>]*>[\s\S]*?<\/span>/i, ''), 200);
    if (!title) continue;
    const publishedAtMs = dateMatch
      ? Date.parse(`${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T12:00:00+08:00`)
      : fetchedAtMs;
    const prev = byId.get(id);
    // 同一活动在列表页可能出现多次（置顶/推荐位）；只留一份，优先有日期的那条
    if (prev && prev.publishedAtMs !== fetchedAtMs) continue;
    byId.set(id, {
      id: `iqnew-${id}`,
      title,
      url: safeHttpUrl(href, 'https://www.iqnew.com/'),
      sourceId: 'iqnew',
      source: '爱Q生活网',
      publishedAtMs,
      summary: '',
      replies: 0,
    });
  }
  return [...byId.values()];
}

function isCaptchaPage(html) {
  return /(TencentCaptcha|WafCaptcha|captcha\.qq\.com|安全验证|请完成验证|滑动验证|访问过于频繁|请求过于频繁)/i.test(String(html || ''));
}

function parseSmzdm(html, fetchedAtMs) {
  if (isCaptchaPage(html)) {
    const err = new Error('什么值得买返回验证码/风控页，本轮被拦截（不代表没有好价）');
    err.code = 'SOURCE_BLOCKED';
    throw err;
  }
  const items = [];
  const seen = new Set();
  const re = /<a[^>]+href=["']((?:https?:)?\/\/(?:www\.)?smzdm\.com\/p\/(\d+)\/?[^"']*)["'][^>]*(?:title=["']([^"']*)["'])?[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const [, href, id, titleAttr, inner] = m;
    if (seen.has(id)) continue;
    const title = cleanText(titleAttr || inner, 200);
    if (!title || title.length < 6) continue;
    seen.add(id);
    // 在链接附近窗口里找价格与时间（全部好价列表的常见排布）
    const windowText = cleanText(html.slice(m.index, m.index + 1600), 600);
    const priceMatch = windowText.match(/\d+(?:\.\d+)?\s*元(?:返[^，。\s]*)?/);
    const timeMatch = windowText.match(/(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/)
      || windowText.match(/(?:^|\s)(\d{1,2}):(\d{2})(?:\s|$)/);
    let publishedAtMs = fetchedAtMs;
    if (timeMatch && timeMatch.length === 5) {
      const year = new Date(fetchedAtMs).getFullYear();
      publishedAtMs = Date.parse(`${year}-${timeMatch[1]}-${timeMatch[2]}T${timeMatch[3]}:${timeMatch[4]}:00+08:00`);
      if (publishedAtMs > fetchedAtMs + 3600000) publishedAtMs -= 365 * 24 * 3600000;
    } else if (timeMatch) {
      const d = new Date(fetchedAtMs);
      publishedAtMs = Date.parse(
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}:00+08:00`,
      );
      if (publishedAtMs > fetchedAtMs + 3600000) publishedAtMs -= 24 * 3600000;
    }
    items.push({
      id: `smzdm-${id}`,
      title,
      url: safeHttpUrl(href.startsWith('//') ? 'https:' + href : href, 'https://faxian.smzdm.com/'),
      sourceId: 'smzdm',
      source: '什么值得买 · 全部好价',
      publishedAtMs,
      summary: '',
      priceText: priceMatch ? priceMatch[0].replace(/\s+/g, '') : '',
      replies: 0,
    });
  }
  return items;
}

const PARSERS = { 'v2ex-json': parseV2ex, 'iqnew-html': parseIqnew, 'smzdm-html': parseSmzdm };

// ---------- 抓取（超时/限大小/重定向白名单/失败隔离） ----------
async function readBodyLimited(res, maxBytes) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        const err = new Error(`响应超过大小上限 ${maxBytes} 字节`);
        err.code = 'SOURCE_TOO_LARGE';
        throw err;
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const text = await res.text();
  const buf = Buffer.from(text, 'utf8');
  if (buf.length > maxBytes) {
    const err = new Error(`响应超过大小上限 ${maxBytes} 字节`);
    err.code = 'SOURCE_TOO_LARGE';
    throw err;
  }
  return buf;
}

function decodeBody(buf) {
  const utf8 = buf.toString('utf8');
  // GBK 站点用 utf8 解会满是替换符；此时回退 gb18030（Node 全 ICU 支持）
  const replacements = (utf8.match(/\uFFFD/g) || []).length;
  if (replacements > 20) {
    try { return new TextDecoder('gb18030').decode(buf); } catch (_) { return utf8; }
  }
  return utf8;
}

async function fetchSource(source, { fetchImpl, timeoutMs = SOURCE_TIMEOUT_MS, maxBytes = SOURCE_MAX_BYTES, now = Date.now() } = {}) {
  const started = Date.now();
  const fetchedAt = new Date(now).toISOString();
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { source, status: 'error', items: [], fetchedAt, durationMs: 0, error: '当前 Node 环境没有 fetch（需要 Node >= 18）', code: 'SOURCE_NO_FETCH' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = source.url;
    let res = null;
    for (let hop = 0; hop <= 2; hop += 1) {
      res = await doFetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'moyu-agent-workbench/0.2 (+local read-only deals)',
          Accept: 'text/html,application/json;q=0.9,*/*;q=0.5',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
        if (!location) break;
        const next = new URL(location, url);
        // 重定向只能跳到本源白名单域名且必须 https，防 SSRF 跳板
        if (next.protocol !== 'https:' || !source.allowedHosts.includes(next.hostname.toLowerCase())) {
          const err = new Error(`重定向到非白名单地址，已拒绝：${next.hostname}`);
          err.code = 'SOURCE_REDIRECT_BLOCKED';
          throw err;
        }
        url = next.toString();
        continue;
      }
      break;
    }
    if (res.status === 403 || res.status === 429) {
      const err = new Error(`源返回 HTTP ${res.status}（被风控/限流拦截，不代表没有好价）`);
      err.code = 'SOURCE_BLOCKED';
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`源返回 HTTP ${res.status}`);
      err.code = 'SOURCE_HTTP_ERROR';
      throw err;
    }
    const buf = await readBodyLimited(res, maxBytes);
    const text = decodeBody(buf);
    const items = PARSERS[source.kind](text, now);
    if (source.kind !== 'v2ex-json' && items.length === 0) {
      // HTML 列表一条都没解析出来：大概率是改版/拦截页，绝不能报成「没有好价」
      const err = new Error(isCaptchaPage(text)
        ? '源返回验证码/风控页，本轮被拦截（不代表没有好价）'
        : '列表页未解析出任何条目（可能改版或被拦截，不代表没有好价）');
      err.code = isCaptchaPage(text) ? 'SOURCE_BLOCKED' : 'SOURCE_PARSE_EMPTY';
      throw err;
    }
    return { source, status: 'ok', items, fetchedAt, durationMs: Date.now() - started };
  } catch (e) {
    const isTimeout = e && (e.name === 'AbortError' || e.code === 20);
    const code = isTimeout ? 'SOURCE_TIMEOUT' : (e.code || 'SOURCE_ERROR');
    return {
      source,
      status: code === 'SOURCE_BLOCKED' ? 'blocked' : 'error',
      items: [],
      fetchedAt,
      durationMs: Date.now() - started,
      error: isTimeout ? `抓取超时（>${timeoutMs}ms）` : String(e.message || e),
      code,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 汇总：去重 / 新鲜度 / 打分 / 限额 ----------
function rankDeals(rawItems, { keywords = [], limit = DEFAULT_LIMIT, maxAgeHours = DEFAULT_MAX_AGE_HOURS, type = '全部', now = Date.now() } = {}) {
  const byReason = {};
  const reject = (reason) => { byReason[reason] = (byReason[reason] || 0) + 1; };
  const fetchedAt = new Date(now).toISOString();

  const enriched = [];
  for (const raw of rawItems) {
    if (!raw.title || !raw.url) { reject('invalid'); continue; }
    const ageHours = (now - raw.publishedAtMs) / 3600000;
    if (!Number.isFinite(ageHours) || ageHours > maxAgeHours) { reject('stale'); continue; }
    if (ageHours < -24) { reject('future_dated'); continue; }
    const item = {
      id: raw.id,
      title: raw.title,
      url: raw.url,
      source: raw.source,
      sourceId: raw.sourceId,
      type: classify(raw),
      publishedAt: new Date(raw.publishedAtMs).toISOString(),
      fetchedAt,
      priceText: raw.priceText || '',
      amountText: extractAmountText(`${raw.title} ${raw.priceText || ''}`),
      summary: raw.summary || '',
      replies: raw.replies || 0,
      publishedAtMs: raw.publishedAtMs,
    };
    const { score, matchedKeywords, tags } = scoreItem(item, { keywords, now });
    item.score = score;
    item.matchedKeywords = matchedKeywords;
    item.tags = tags;
    // 价值门槛：既没命中关注词、又没有任何价值信号的条目不进精选
    if (matchedKeywords.length === 0 && tags.length === 0) { reject('low_signal'); continue; }
    if (type !== '全部' && item.type !== type && matchedKeywords.length === 0) { reject('type_filtered'); continue; }
    enriched.push(item);
  }

  // 同款去重：归一化标题相同只留分最高（并列留最新），记录合并来源
  const byKey = new Map();
  for (const item of enriched) {
    const key = normalizeTitle(item.title) || item.id;
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, { ...item, duplicateCount: 0, alsoSeenIn: [] }); continue; }
    reject('duplicate');
    const keep = (item.score > prev.score
      || (item.score === prev.score && item.publishedAtMs > prev.publishedAtMs)) ? item : prev;
    const drop = keep === item ? prev : item;
    byKey.set(key, {
      ...keep,
      duplicateCount: (prev.duplicateCount || 0) + 1,
      alsoSeenIn: [...new Set([...(prev.alsoSeenIn || []), drop.source])],
      matchedKeywords: [...new Set([...keep.matchedKeywords, ...drop.matchedKeywords])],
      tags: [...new Set([...keep.tags, ...drop.tags])],
    });
  }

  const ranked = [...byKey.values()].sort((a, b) =>
    (b.matchedKeywords.length - a.matchedKeywords.length)
    || (b.score - a.score)
    || (b.publishedAtMs - a.publishedAtMs));
  const selected = ranked.slice(0, limit).map(({ publishedAtMs, ...rest }) => rest);
  if (ranked.length > limit) byReason.over_limit = ranked.length - limit;

  return {
    selected,
    rejected: {
      count: Object.values(byReason).reduce((a, b) => a + b, 0),
      byReason,
    },
    candidateCount: ranked.length,
  };
}

// 原始抓取结果的进程内缓存：刷新按钮才强制重抓，平时 5 分钟内复用，减轻源站压力
let rawCache = null; // { at, results }

async function collectDeals(options = {}) {
  const params = parseDealsParams(options.query || options);
  const now = options.now || Date.now();
  const useCache = !options.fetchImpl && !params.refresh
    && rawCache && (now - rawCache.at) < CACHE_TTL_MS;
  let results;
  if (useCache) {
    results = rawCache.results;
  } else {
    const sources = options.sources || SOURCES;
    results = await Promise.all(sources.map((source) => fetchSource(source, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      now,
    })));
    if (!options.fetchImpl && !options.sources) rawCache = { at: now, results };
  }

  const rawItems = results.flatMap((r) => r.items);
  const { selected, rejected, candidateCount } = rankDeals(rawItems, { ...params, now });
  const sourceStatus = results.map((r) => ({
    id: r.source.id,
    name: r.source.name,
    homepage: r.source.homepage,
    status: r.status, // ok | blocked | error —— blocked/error 绝不等于「没有好价」
    itemCount: r.items.length,
    fetchedAt: r.fetchedAt,
    durationMs: r.durationMs,
    cached: Boolean(useCache),
    ...(r.error ? { error: r.error, code: r.code } : {}),
  }));
  const failedSources = sourceStatus.filter((s) => s.status !== 'ok');
  return {
    generatedAt: new Date(now).toISOString(),
    query: { keywords: params.keywords, limit: params.limit, maxAgeHours: params.maxAgeHours, type: params.type },
    selected,
    rejected,
    candidateCount,
    sourceStatus,
    // 给前端/调用方的明确口径：有源失败时，空结果不能解读为「今天没有好价」
    notice: failedSources.length
      ? `${failedSources.map((s) => s.name).join('、')} 本轮抓取失败/被拦截，以下结果不完整；源失败不代表没有好价。`
      : '',
  };
}

function describeDeals() {
  return {
    name: '找羊毛',
    boundary: '全程只读：不登录、不保存 cookie、不下单、不领券、不填表单；数据源为固定白名单，API 不接受任意 URL。',
    failurePolicy: '源被验证码/风控拦截或抓取失败时明确报 blocked/error，绝不把「没抓到」说成「没有好价」。',
    sources: SOURCES.map(({ id, name, homepage, note }) => ({ id, name, homepage, note })),
    types: TYPES,
    defaults: { limit: DEFAULT_LIMIT, maxLimit: MAX_LIMIT, maxAgeHours: DEFAULT_MAX_AGE_HOURS, cacheTtlMs: CACHE_TTL_MS },
    params: {
      keywords: '关注关键词，逗号分隔，最多 10 个，命中优先排序',
      limit: `展示上限 1-${MAX_LIMIT}，默认 ${DEFAULT_LIMIT}`,
      maxAgeHours: `新鲜度窗口（小时）1-720，默认 ${DEFAULT_MAX_AGE_HOURS}`,
      type: `全部 / ${TYPES.join(' / ')}`,
      refresh: 'refresh=1 绕过 5 分钟缓存强制重抓',
    },
    reference: {
      project: 'gyf2026/zhao-yang-mao',
      url: 'https://github.com/gyf2026/zhao-yang-mao',
      license: 'MIT',
      note: '产品思路参考（关注清单、新鲜度、同款去重、打分限额、失败口径）；本板块为原生 Node 独立实现，未复制其脚本代码。',
    },
  };
}

module.exports = {
  SOURCES,
  TYPES,
  describeDeals,
  collectDeals,
  parseDealsParams,
  parseKeywords,
  normalizeTitle,
  classify,
  extractAmountText,
  scoreItem,
  rankDeals,
  fetchSource,
  parseV2ex,
  parseIqnew,
  parseSmzdm,
  isCaptchaPage,
};
