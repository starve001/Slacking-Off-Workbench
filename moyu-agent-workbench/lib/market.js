'use strict';

const fs = require('fs');
const { randomUUID } = require('crypto');
const { dataPath } = require('./paths');
const { builtin, types, tags, permissions, checklist, reports, fee } = require('./market-catalog');
const { publish, reviewer, check, compare } = require('./market-publish');
const mcp = require('./market-mcp');
const version = require('../package.json').version;
const file = dataPath('data','market.local.json');
const session = randomUUID();
function read() {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') throw new Error('本机市场记录读取失败，请检查 data/market.local.json');
    return { rev:0, releases:{}, installed:{}, blocked:{}, drafts:[], audit:[], reports:[], requests:[], ratings:{}, ever:{} };
  }
}
function save(db) {
  fs.mkdirSync(dataPath('data'), { recursive:true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  db.rev++;
  fs.writeFileSync(tmp, JSON.stringify(db), { mode:0o600 });
  fs.renameSync(tmp,file);
}
const all = db => [...builtin, ...Object.values(db.releases).flat()];
const catalog = db => [...builtin, ...Object.values(db.releases).map(list => list.at(-1))];
const current = (db,id) => all(db).find(x => x.id === id && x.version === db.installed[id]?.version);
const compatible = r => compare(version,r.minVersion) >= 0;
const available = (db,r) => r && compatible(r) && !db.blocked[r.id];
function active(db,r, stack = []) {
  if (!available(db,r) || stack.includes(r.id)) return false;
  const entry = db.installed[r.id];
  return !!(entry?.enabled && entry.version === r.version && entry.grant?.version === r.version
    && (r.type !== 'mcp' || (entry.session === session && mcp.address(r.id)))
    && r.deps.every(d => {
      const child = current(db,d.id);
      return child && compare(child.version,d.min) >= 0 && active(db,child,[...stack,r.id]);
    }));
}
function enabled() {
  try {
    const db = read();
    return Object.keys(db.installed).map(id => current(db,id)).filter(r => active(db,r)).map(r => ({ ...r, install:db.installed[r.id] }));
  } catch (_) {
    // Never activate a resource from unreadable records; keep non-market chat available.
    // GET /api/market still reports the read error instead of resetting user data.
    return [];
  }
}
function impact(db,id) {
  return Object.keys(db.installed).filter(key => current(db,key)?.deps.some(d => d.id === id));
}
function changes(prev, next) {
  if (!prev) return [];
  return [
    ...next.perms.filter(p => !prev.perms.includes(p)).map(p => permissions[p][0]),
    ...next.tools.filter(t => !prev.tools.some(o => t.name === o.name && o.effect === t.effect)).map(t => '工具 ' + t.name),
    ...next.deps.filter(d => !prev.deps.some(o => o.id === d.id && o.min === d.min)).map(d => '依赖 ' + d.id),
  ];
}
function view(registry) {
  const db = read();
  const list = catalog(db);
  const resources = list.filter(r => !db.blocked[r.id] || db.installed[r.id]).map(r => {
    const { id } = r, prev = current(db,id), entry = db.installed[id];
    const history = all(db).filter(x => x.id === id);
    const include = r.deps.map(d => current(db,d.id) || list.find(x => x.id === d.id)).filter(Boolean);
    const union = [...new Set([r,...include].flatMap(x => x.perms))];
    return {
      ...r, union, risk:Math.max(0,...union.map(p => permissions[p][1])), compatible:compatible(r), blocked:db.blocked[id],
      history:history.map((x,i) => ({ version:x.version,date:x.date,log:x.log,changes:changes(history[i-1],x) })).reverse(),
      install:entry ? { ...entry, session:undefined, enabled:active(db,prev), previous:prev?.version !== r.version ? prev : undefined } : null,
      diff:changes(prev,r), impact:impact(db,id), used:db.ever[id], rating:db.ratings[id], endpoint:mcp.address(id),
    };
  });
  const manual = registry ? [
    ...registry.describeExperts().experts.filter(e => e.source === 'local').map(e => ({ type:'agent', name:e.name })),
    ...registry.describeSkills().skills.filter(s => !s.market).map(s => ({ type:'skill', name:s.name })),
  ] : [];
  return {
    resources, types, tags, permissions, reports, fee, version, rev:db.rev, manual,
    drafts:db.drafts, reviewer:!!reviewer(),
    ...(reviewer() ? { review:{ checklist, audit:db.audit, reports:db.reports, requests:db.requests } } : {}),
  };
}
function verify(db, body) {
  if (body.rev !== db.rev) throw Object.assign(new Error('市场状态已变化，请刷新后重试'), { statusCode:409 });
}
function stop(db,id) {
  for (const key of [id,...impact(db,id)]) if (db.installed[key]) db.installed[key].enabled = false;
}
function install(db, root, withDeps) {
  const list = catalog(db);
  function add(r, stack) {
    check(available(db,r), '资源不兼容或已下架：' + (r?.name || '未知资源'));
    check(!stack.includes(r.id), '检测到循环依赖：' + r.name);
    for (const dep of r.deps) {
      const member = current(db,dep.id) || list.find(x => x.id === dep.id);
      check(member && available(db,member) && compare(member.version,dep.min) >= 0, '依赖不兼容，请先更新或检查：' + (member?.name || dep.id));
      if (withDeps) add(member,[...stack,r.id]);
    }
    if (db.installed[r.id]) return;
    db.installed[r.id] = { enabled:false, version:r.version, disabledTools:[], maxSteps:12, minutes:5 };
    db.ever[r.id] ||= { version:r.version, installedAt:new Date().toISOString() };
  }
  add(root,[]);
}
async function enable(db, root, body) {
  const candidates = [root, ...root.deps.map(dep => {
    const r = current(db,dep.id);
    check(r && compare(r.version,dep.min) >= 0, '请先补齐依赖：' + (catalog(db).find(x => x.id === dep.id)?.name || dep.id));
    return r;
  })];
  const pending = candidates.filter(r => !active(db,r));
  for (const r of pending) {
    check(available(db,r), '无法启用：' + r.name);
    const entry = db.installed[r.id];
    if (!entry.grant || entry.grant.version !== r.version) {
      check(body.approved?.[r.id] === r.version, '请确认授权：' + r.name);
      for (const p of r.perms) {
        if (permissions[p][1] === 2) check(body.high?.[r.id + ':' + p] === true, '请单独确认高风险权限：' + permissions[p][0]);
      }
    }
    if (r.type === 'mcp') check(mcp.address(r.id), '请先填写本机服务地址与凭据：' + r.name);
  }
  for (const r of pending) {
    const entry = db.installed[r.id];
    if (r.type === 'mcp') {
      await mcp.session(r, null, null, AbortSignal.timeout(8000));
      verify(read(),body);
      entry.session = session;
    }
    entry.enabled = true;
    delete entry.pending;
    if (entry.grant?.version !== r.version) entry.grant = { version:r.version, time:new Date().toISOString() };
    db.ever[r.id].activated = true;
  }
}
// Each request edits a fresh snapshot, committed once. A revision check also covers
// the round trip while probing a connector. Installed versions never follow latest implicitly.
async function mutate(body, runs = {}) {
  const db = read(); verify(db,body);
  const { id, action } = body;
  const latest = catalog(db).find(x => x.id === id);
  const r = latest && current(db,id), entry = r && db.installed[id];
  const removal = ['disable','uninstall','upgrade','configure','forget','tool','budget'].includes(action);
  if (removal || action === 'enable') check(entry,'资源尚未安装');
  if (action === 'uninstall') check(body.confirm === true, '请确认卸载');
  if (removal) {
    if (['disable','uninstall','forget','configure','upgrade'].includes(action)) {
      check(!impact(db,id).length || body.impact === true, '请先确认对关联工作台的影响');
    }
    const affected = runs.using?.(id) || [];
    if (affected.length && body.stop !== true) throw Object.assign(new Error('有任务正在使用此资源，是否停用并终止相关未执行步骤？'),{ code:'RESOURCE_BUSY', statusCode:409 });
    for (const run of affected) runs.cancel(run);
  }
  switch (action) {
    case 'install':
      check(latest && !db.blocked[id], '资源未上架');
      install(db, r || latest, body.dependencies === true); break;
    case 'enable': await enable(db,r,body); break;
    case 'disable': stop(db,id); break;
    case 'uninstall':
      stop(db,id); delete db.installed[id];
      if (body.clear === true) mcp.forget(id);
      break;
    case 'upgrade': {
      check(available(db,latest) && compare(latest.version,r.version) > 0, '没有兼容的新版本');
      stop(db,id);
      if (changes(r,latest).length) { entry.grant = null; entry.pending = changes(r,latest); }
      else if (entry.grant) entry.grant.version = latest.version;
      entry.version = latest.version;
      install(db,latest,false); break;
    }
    case 'configure': case 'forget':
      check(r.type === 'mcp','只有 MCP 需要本机凭据');
      if (action === 'configure') mcp.configure(id,body.endpoint,body.token); else mcp.forget(id);
      stop(db,id); entry.grant = null; break;
    case 'tool':
      check(r.type === 'mcp' && r.tools.some(t => t.name === body.tool),'未知工具');
      entry.disabledTools = entry.disabledTools.filter(x => x !== body.tool);
      if (!body.on) entry.disabledTools.push(body.tool);
      break;
    case 'budget':
      check(r.type === 'agent' && Number.isInteger(body.steps) && body.steps > 0 && body.steps <= 12
        && Number.isInteger(body.minutes) && body.minutes > 0 && body.minutes <= 5, '请输入 1–12 步、1–5 分钟');
      entry.maxSteps = body.steps; entry.minutes = body.minutes; break;
    default:
      publish(db,body,catalog(db).filter(x => !db.blocked[x.id]));
      if (action === 'withdraw' || action === 'resolve') {
        for (const key of Object.keys(db.blocked)) {
          stop(db,key);
          for (const run of runs.using?.(key) || []) runs.cancel(run);
        }
      }
  }
  verify(read(),body);
  save(db);
}
module.exports = { enabled, view, mutate };
