'use strict';

/**
 * 找羊毛板块测试：全部用注入 fetch / fixture，不真联网。
 * 覆盖归一化去重、打分排序、关键词命中、新鲜度、参数校验、
 * 源失败隔离（blocked/error 与「没有好价」分开）、HTML 解析。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const deals = require('../lib/deals');

const NOW = Date.parse('2026-12-26T12:00:00+08:00');
const HOUR = 3600000;

function fakeResponse({ status = 200, body = '', headers = {} } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[String(name).toLowerCase()] || null },
    body: null,
    text: async () => body,
  };
}

function rawItem(overrides = {}) {
  return {
    id: 'x-1',
    title: '建行周三 60-20 微信立减金免费领',
    url: 'https://example.com/a',
    sourceId: 'iqnew',
    source: '爱Q生活网',
    publishedAtMs: NOW - HOUR,
    summary: '',
    replies: 0,
    ...overrides,
  };
}

test('deals: 标题归一化去掉价格与标点，同款可合并', () => {
  assert.equal(
    deals.normalizeTitle('【历史低价】某显卡 RTX 5060 2599元！'),
    deals.normalizeTitle('历史低价 某显卡RTX5060 2399元'),
  );
  const { selected, rejected } = deals.rankDeals([
    rawItem({ id: 'a', title: '某显卡 历史低价 2599元', source: '什么值得买 · 全部好价', sourceId: 'smzdm' }),
    rawItem({ id: 'b', title: '某显卡历史低价 2399元', source: 'V2EX 优惠信息', sourceId: 'v2ex', publishedAtMs: NOW - 2 * HOUR }),
  ], { now: NOW });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].duplicateCount, 1);
  assert.equal(rejected.byReason.duplicate, 1);
});

test('deals: 关注关键词命中优先于普通高分条目', () => {
  const { selected } = deals.rankDeals([
    rawItem({ id: 'a', title: '免费领 88元现金红包秒到' }),
    rawItem({ id: 'b', title: '动态血糖仪 历史低价 199元', sourceId: 'smzdm', source: '什么值得买 · 全部好价' }),
  ], { now: NOW, keywords: ['血糖仪'] });
  assert.equal(selected[0].id, 'b');
  assert.deepEqual(selected[0].matchedKeywords, ['血糖仪']);
});

test('deals: 价值信号打分（免费/红包/大额 > 无信号）且无信号被过滤', () => {
  const { selected, rejected } = deals.rankDeals([
    rawItem({ id: 'a', title: '普通商品上架通知' }),
    rawItem({ id: 'b', title: '免费领 100元话费红包' }),
    rawItem({ id: 'c', title: '签到领 1元红包' }),
  ], { now: NOW });
  assert.deepEqual(selected.map((x) => x.id), ['b', 'c']);
  assert.ok(selected[0].score > selected[1].score);
  assert.ok(selected[0].tags.includes('免费'));
  assert.equal(rejected.byReason.low_signal, 1);
});

test('deals: 新鲜度窗口过滤过期条目', () => {
  const { selected, rejected } = deals.rankDeals([
    rawItem({ id: 'fresh', title: '免费红包 A', publishedAtMs: NOW - 2 * HOUR }),
    rawItem({ id: 'stale', title: '免费红包 B', publishedAtMs: NOW - 100 * HOUR }),
  ], { now: NOW, maxAgeHours: 72 });
  assert.deepEqual(selected.map((x) => x.id), ['fresh']);
  assert.equal(rejected.byReason.stale, 1);
});

test('deals: 类型分类 AI额度 / 羊毛 / 好价', () => {
  assert.equal(deals.classify(rawItem({ title: '某大模型送 5亿 token 免费额度' })), 'AI额度');
  assert.equal(deals.classify(rawItem({ title: '移动领 10元话费红包' })), '羊毛');
  assert.equal(deals.classify(rawItem({ title: '某耳机 499元', sourceId: 'smzdm' })), '好价');
});

test('deals: 参数严格校验，拒绝任意 URL', () => {
  assert.throws(() => deals.parseDealsParams({ url: 'http://127.0.0.1/admin' }), /不支持的参数/);
  assert.throws(() => deals.parseDealsParams({ limit: '0' }), /limit/);
  assert.throws(() => deals.parseDealsParams({ limit: '999' }), /limit/);
  assert.throws(() => deals.parseDealsParams({ limit: 'abc' }), /limit/);
  assert.throws(() => deals.parseDealsParams({ maxAgeHours: '0' }), /maxAgeHours/);
  assert.throws(() => deals.parseDealsParams({ maxAgeHours: '9999' }), /maxAgeHours/);
  assert.throws(() => deals.parseDealsParams({ type: '随便' }), /type/);
  assert.throws(() => deals.parseDealsParams({ keywords: Array.from({length:11},(_,i)=>'k'+i).join(',') }), /最多 10 个/);
  const ok = deals.parseDealsParams({ keywords: '显卡, 话费', limit: '10', maxAgeHours: '24', type: '羊毛' });
  assert.deepEqual(ok.keywords, ['显卡', '话费']);
  assert.equal(ok.limit, 10);
  assert.equal(ok.type, '羊毛');
});

test('deals: V2EX JSON 解析', () => {
  const items = deals.parseV2ex(JSON.stringify([{
    id: 123, title: '免费领云空间 90TB', url: 'https://www.v2ex.com/t/123',
    content: '活动到元宵节', created: Math.floor(NOW / 1000) - 3600, replies: 42,
  }]), NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'v2ex-123');
  assert.equal(items[0].replies, 42);
  assert.equal(items[0].publishedAtMs, NOW - HOUR);
});

test('deals: 爱Q列表 HTML 解析（标题/链接/日期）', () => {
  const html = `<ul class="list-item">
    <li><a href="/activity/217159.html" title="支付宝兑0.01元手机壳"><span class="time">2026-12-26</span> 支付宝兑0.01元手机壳</a></li>
    <li><a href="/activity/217154.html"><span class="time">2026-12-25</span> 移动抽100元话费兑换券</a></li>
  </ul>`;
  const items = deals.parseIqnew(html, NOW);
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://www.iqnew.com/activity/217159.html');
  assert.equal(items[0].title, '支付宝兑0.01元手机壳');
  assert.equal(new Date(items[1].publishedAtMs).getUTCDate(), 25);
});

test('deals: 什么值得买 HTML 解析与验证码识别', () => {
  const html = `<div class="feed"><a href="https://www.smzdm.com/p/123456/" title="某显卡 历史低价">某显卡 历史低价</a>
    <span>2399元</span><span>12-26 10:30</span></div>`;
  const items = deals.parseSmzdm(html, NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].priceText, '2399元');
  assert.equal(items[0].id, 'smzdm-123456');

  const captcha = '<script src="https://ssl.captcha.qq.com/TCaptcha.js"></script>';
  assert.equal(deals.isCaptchaPage(captcha), true);
  assert.throws(() => deals.parseSmzdm(captcha, NOW), (e) => e.code === 'SOURCE_BLOCKED');
});

test('deals: 源失败隔离 —— 一个源 blocked、一个源超时，其余照常返回且明确提示', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('v2ex.com')) {
      return fakeResponse({
        body: JSON.stringify([{
          id: 1, title: '免费领 50元话费红包', url: 'https://www.v2ex.com/t/1',
          content: '', created: Math.floor(NOW / 1000) - 600, replies: 3,
        }]),
      });
    }
    if (url.includes('iqnew.com')) return fakeResponse({ status: 403, body: 'forbidden' });
    // smzdm: 验证码页
    return fakeResponse({ body: '<script>new TencentCaptcha("x")</script>' });
  };
  const result = await deals.collectDeals({ fetchImpl, now: NOW, query: {} });
  assert.equal(result.selected.length, 1);
  const byId = Object.fromEntries(result.sourceStatus.map((s) => [s.id, s]));
  assert.equal(byId.v2ex.status, 'ok');
  assert.equal(byId.iqnew.status, 'blocked');
  assert.equal(byId.smzdm.status, 'blocked');
  assert.match(result.notice, /不代表没有好价/);
});

test('deals: 全部源失败时 selected 为空但 notice 明确不是「没有好价」', async () => {
  const fetchImpl = async () => { throw new Error('network down'); };
  const result = await deals.collectDeals({ fetchImpl, now: NOW, query: {} });
  assert.equal(result.selected.length, 0);
  assert.ok(result.sourceStatus.every((s) => s.status === 'error'));
  assert.match(result.notice, /不代表没有好价/);
});

test('deals: 重定向到非白名单域名被拒绝（防 SSRF 跳板）', async () => {
  const source = deals.SOURCES.find((s) => s.id === 'iqnew');
  const fetchImpl = async () => fakeResponse({ status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data/' } });
  const result = await deals.fetchSource(source, { fetchImpl, now: NOW });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'SOURCE_REDIRECT_BLOCKED');
});

test('deals: 响应超大小上限被拒绝', async () => {
  const source = deals.SOURCES.find((s) => s.id === 'iqnew');
  const fetchImpl = async () => fakeResponse({ body: 'x'.repeat(5000) });
  const result = await deals.fetchSource(source, { fetchImpl, now: NOW, maxBytes: 1024 });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'SOURCE_TOO_LARGE');
});

test('deals: meta 说明含数据源、只读边界与参考项目', () => {
  const meta = deals.describeDeals();
  assert.equal(meta.sources.length, 3);
  assert.match(meta.boundary, /只读/);
  assert.match(meta.failurePolicy, /没有好价/);
  assert.equal(meta.reference.license, 'MIT');
});
