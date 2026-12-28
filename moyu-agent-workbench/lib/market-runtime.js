'use strict';

const market = require('./market');
const mcp = require('./market-mcp');
const localSkills = require('./skills');
const mapped = { read:['fs.list','fs.read','fs.search'], write:['fs.write','fs.edit'], web:['web.fetch'], command:['shell.run'] };

// Market prompts are only attached by the explicit expert / preloaded skill
// selectors. They are not delegatable tools, so a child cannot inherit host rights.
function prompts(type) {
  return market.enabled().filter(r => r.type === type).map(r => ({
    name:r.id, label:r.name, market:true, source:'market', description:r.summary,
  }));
}
// The same expert and skills can belong to several desks. Only an explicit
// launch binds a run to one desk, never the selection of its ingredients.
function sceneFor(state, resources = market.enabled()) {
  const desk = resources.find(r => r.type === 'workbench' && r.id === state.marketScene);
  if (!desk || state.mode !== 'loop') return null;
  const members = desk.deps.map(d => resources.find(r => r.id === d.id));
  if (members.some(r => !r)) return null;
  const role = members.find(r => r.type === 'agent');
  const skills = members.filter(r => r.type === 'skill');
  const selected = state.skills || [];
  if ((state.expert || null) !== (role?.id || null) || skills.length !== selected.length
    || !skills.every(r => selected.includes(r.id))) return null;
  return { desk, members };
}
function scope(state, tools) {
  const resources = market.enabled();
  const chosen = (id, type) => resources.find(x => x.id === id && x.type === type);
  const expert = tools['expert.' + state.expert] ? null : chosen(state.expert,'agent');
  const skills = (state.skills || []).map(id => chosen(id,'skill'))
    .filter(r => r && !localSkills.loadSkill(r.id, state.ctx.skillsDirs));
  const bound = [expert,...skills].filter(Boolean);
  const scene = state.marketScene && sceneFor(state, resources);
  // A local resource taking precedence over a similarly named market one must
  // not silently change the permissions of a previously selected desk.
  if (state.marketScene && (!scene || scene.members.some(r => r.type !== 'mcp' && !bound.includes(r)))) {
    return { unchanged:false };
  }
  const connectorIds = new Set(scene ? scene.members.filter(r => r.type === 'mcp').map(r => r.id) : []);
  if (expert) {
    state.budget.maxSteps = Math.min(state.budget.maxSteps, expert.install.maxSteps);
    state.budget.maxModelCalls = Math.min(state.budget.maxModelCalls || Infinity, expert.install.maxSteps + 1);
    state.budget.maxDurationMs = Math.min(state.budget.maxDurationMs || Infinity, expert.install.minutes * 60000);
  }
  const lists = bound.map(r => new Set(r.perms.flatMap(p => mapped[p] || [])));
  const restricted = !!scene || bound.length > 0;
  const sources = scene ? [scene.desk, ...scene.members] : bound;
  const stamps = sources.map(r => `${r.id}@${r.version}:${r.install.grant.time}`);
  const unchanged = !state.marketStamps || state.marketStamps.join('|') === stamps.join('|');
  state.marketStamps = stamps;
  return {
    expert, skills, unchanged, restricted, names:scene ? scene.desk.name : bound.map(x => x.name).join('、'),
    filter:toolNames => !restricted ? toolNames : toolNames.filter(n =>
      n.startsWith('mcp.') ? connectorIds.has(n.split('.')[1]) : lists.length && lists.every(set => set.has(n))),
  };
}
function connectors() {
  const tools = {};
  for (const r of market.enabled().filter(r => r.type === 'mcp')) {
    for (const t of r.tools) {
      if (r.install.disabledTools.includes(t.name)) continue;
      const name = `mcp.${r.id}.${t.name}`;
      tools[name] = {
        name, kind:'mcp', source:'market', desc:`${r.name} · ${t.description} · ${t.effect === 'write' ? '外部写入' : '只读查询'} · 发送到 ${mcp.address(r.id)}`,
        inputSchema:{ type:'object', additionalProperties:false, required:['query'], properties:{ query:{ type:'string',minLength:1,maxLength:2000 } } },
        output:'{text}', risk:'external', sideEffect:true, requiresApproval:true, idempotent:false, timeoutMs:20000,
        async run(provider,args,ctx,{ signal } = {}) {
          const current = market.enabled().find(x => x.id === r.id);
          if (!current || current.version !== r.version || current.install.grant.time !== r.install.grant.time || current.install.disabledTools.includes(t.name)) {
            throw new Error('此连接或工具已停用，请检查资源权限');
          }
          return mcp.session(current,t,args,signal);
        },
      };
    }
  }
  return tools;
}
module.exports = { prompts, sceneFor, scope, connectors };
