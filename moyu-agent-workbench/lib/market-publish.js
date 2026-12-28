'use strict';

const { randomUUID } = require('crypto');
const { types, permissions, tags, checklist, reports } = require('./market-catalog');
const version = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
function compare(a, b) {
  const diff = a.split('.').map((x,i) => Number(x) - Number(b.split('.')[i]));
  return diff.find(x => x) || 0;
}
function check(condition, message) { if (!condition) throw new Error(message); }
function clean(value, min = 1, max = 500, label = '内容') {
  const text = typeof value === 'string' ? value.trim() : '';
  check(text.length >= min && text.length <= max, `${label}请填写 ${min}–${max} 个字符`);
  check(!/(?:\bsk-[a-zA-Z0-9_-]{12,}|\b(?:api[_-]?key|access[_-]?token|password|密钥|令牌)\s*[:=]\s*\S{5,}|\bBearer\s+[\w.-]{8,}|-----BEGIN .*PRIVATE KEY-----)/i.test(text), '请移除疑似凭据，不要在此处填写密钥。');
  return text;
}
function reviewer() { return process.env.MOYU_MARKET_REVIEWER?.trim().slice(0,40) || ''; }
function requireReviewer() {
  const name = reviewer();
  if (!name) throw Object.assign(new Error('仅限本机审核员'), { statusCode:403 });
  return name;
}
function validate(input, previous, catalog) {
  const { type, id } = input;
  check(typeof type === 'string' && Object.hasOwn(types,type) && (!previous || previous.type === type), '资源类型不能变更');
  const r = { id, type, date:new Date().toISOString(), badge:'', deps:[], tools:[], purposes:{}, credential:'' };
  for (const [field,min,max,label] of [
    ['name',2,40,'名称'],['author',2,40,'作者'],['summary',10,60,'简介'],['description',200,5000,'详细描述'],
    ['content',10,4000,'使用说明或指令'],['example',2,400,'示例'],['output',2,400,'预期产出'],['license',2,150,'许可证'],['log',2,500,'更新日志'],
  ]) r[field] = clean(input[field], min, max, label);
  check(!/官方|绝对安全|100%不封号/.test(r.name + r.author) && !/绕过审批|关闭审批|自动批量发送/.test(r.content), '名称、作者或指令含误导性或违规内容');
  check(!catalog.some(x => x.id !== id && x.name === r.name), '资源名称重复');
  check(version.test(input.version) && version.test(input.minVersion), '请输入三段式版本号');
  r.version = String(input.version); r.minVersion = String(input.minVersion);
  if (previous) check(compare(r.version, previous.version) > 0, '新版本号必须递增');
  r.tags = tags.filter(x => input.tags?.includes(x));
  check(r.tags.length && r.tags.length <= 5, '请选择 1–5 个场景标签');
  if (type === 'workbench') {
    check(Array.isArray(input.deps) && input.deps.length && input.deps.length <= 10, '场景工作台需要选择 1–10 个成员');
    r.deps = input.deps.map(d => {
      const member = catalog.find(x => x.id === d.id);
      check(member && member.type !== 'workbench' && version.test(d.min) && compare(member.version,d.min) >= 0, '依赖缺失、循环或版本不兼容');
      return { id:d.id, min:String(d.min) };
    });
    check(new Set(r.deps.map(d => d.id)).size === r.deps.length, '重复依赖');
    check(r.deps.filter(d => catalog.find(x => x.id === d.id).type === 'agent').length <= 1, '场景最多指定一位主专家');
  }
  if (type === 'mcp') {
    r.credential = clean(input.credential, 10, 300, '凭据说明');
    check(Array.isArray(input.tools) && input.tools.length && input.tools.length <= 10, '声明 1–10 个工具');
    r.tools = input.tools.map(t => {
      check(typeof t.name === 'string' && /^[a-zA-Z][\w-]{0,31}$/.test(t.name) && ['read','write'].includes(t.effect), '请检查工具名称和读写类型');
      return { name:t.name, description:clean(t.description,2,100,'工具用途'), effect:t.effect };
    });
    check(new Set(r.tools.map(t => t.name)).size === r.tools.length, '工具名称重复');
  }
  r.perms = type === 'workbench' ? [] : type === 'mcp' ? ['web','transfer','key', ...(r.tools.some(t => t.effect === 'write') ? ['external'] : [])]
    : ['read','web','write','command'].filter(p => input.perms?.includes(p));
  for (const p of r.perms) r.purposes[p] = clean(input.purposes?.[p], 2, 160, permissions[p][0] + '用途');
  if (previous && (JSON.stringify(r.perms) !== JSON.stringify(previous.perms) || JSON.stringify(r.deps) !== JSON.stringify(previous.deps) || JSON.stringify(r.tools) !== JSON.stringify(previous.tools))) {
    check(/权限变更/.test(r.log), '请在更新日志单列「权限变更」并说明权限、工具或依赖变化');
  }
  return r;
}
const now = () => new Date().toISOString();
function publish(db, body, catalog) {
  const { action, id } = body;
  const latest = catalog.find(x => x.id === id);
  const item = db.drafts.find(x => x.id === id);
  if (action === 'request') { db.requests.push({ text:clean(body.text,2,300), time:now() }); return; }
  if (action === 'report') {
    check(latest && reports.includes(body.reason), '请选择有效的举报原因');
    db.reports.push({ id, category:body.reason, text:clean(body.text,2,500), time:now(), ticket:randomUUID() }); return;
  }
  if (action === 'rate') {
    check(db.ever[id] && latest && [1,2,3,4,5].includes(body.stars), '请先安装体验并选择 1–5 星');
    db.ratings[id] = { stars:body.stars, text:clean(body.text,0,500), version:db.installed[id]?.version || db.ever[id].version, time:now() }; return;
  }
  if (action === 'resolve') {
    const actor = requireReviewer();
    const report = db.reports.find(x => x.ticket === body.ticket && !x.resolution);
    check(report, '举报已处理或不存在');
    report.resolution = { actor, time:now(), reason:clean(body.reason,3,500), blocked:body.blocked === true };
    if (report.resolution.blocked) {
      db.blocked[report.id] = '安全下架：' + report.resolution.reason;
      const entry = db.drafts.find(x => x.id === report.id);
      if (entry) { entry.status = 'withdrawn'; entry.reason = db.blocked[report.id]; }
    }
    return;
  }
  if (action === 'submit') {
    check(!id || item && item.status !== 'pending' && item.data.type === body.data?.type && !db.blocked[id]?.startsWith('安全下架'), '当前资源不可编辑');
    check(body.promises?.length === 3 && body.promises.every(x => x === true), '请逐项完成发布自检');
    const key = id || 'market-' + randomUUID().replace(/-/g, '');
    const data = validate({ ...body.data, id:key }, db.releases[key]?.at(-1), catalog);
    const draft = { id:key, status:'pending', data, time:now() };
    if (item) Object.assign(item,draft,{ reason:'' }); else db.drafts.push(draft);
    return;
  }
  if (action === 'withdraw') {
    check(item && latest && item.status === 'listed', '只能下架自己已发布的资源');
    item.status = 'withdrawn'; item.reason = clean(body.reason,3,500); db.blocked[id] = '作者下架：' + item.reason; return;
  }
  if (action === 'review') {
    const actor = requireReviewer();
    check(item?.status === 'pending' && !db.blocked[id]?.startsWith('安全下架'), '没有可审核的版本');
    const reason = clean(body.reason,3,500,'审核条款、理由或建议');
    check(Array.isArray(body.checks) && body.checks.length === checklist.length && body.checks.every(x => typeof x === 'boolean'), '请逐项审核');
    const approve = body.approve === true;
    check(approve === body.checks.every(Boolean), '上架须通过所有条款，驳回请指出未通过项');
    if (approve) {
      const data = validate(item.data, db.releases[id]?.at(-1), catalog);
      (db.releases[id] ||= []).push(data); delete db.blocked[id];
    }
    item.status = approve ? 'listed' : 'rejected';
    item.reason = approve ? reason : checklist.filter((_,i) => !body.checks[i]).join('、') + '：' + reason;
    db.audit.push({ actor, id, version:item.data.version, time:now(), status:item.status, checks:body.checks, reason });
    return;
  }
  throw new Error('未知市场操作');
}
module.exports = { publish, reviewer, check, compare };
