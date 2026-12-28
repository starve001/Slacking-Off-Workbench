'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const dir = fs.mkdtempSync(path.join(__dirname,'.tmp-market-'));
process.env.MOYU_DATA_DIR = dir;
process.env.MOYU_RUNS_DIR = path.join(dir,'runs');
const market = require('../lib/market');
const agent = require('../lib/agent');
const registry = require('../lib/registry');
const mcp = require('../lib/market-mcp');
const file = path.join(dir,'data','market.local.json');
const desk = 'market-lab-studio', expert = 'market-lab-mentor', skill = 'market-lab-outline', connector = 'market-library-link';
const visible = id => market.view().resources.find(r => r.id === id);
const installed = id => visible(id)?.install;
const act = (action,id,values = {}) => market.mutate({ rev:market.view().rev, action,id,...values }, { using:agent.usingMarket, cancel:agent.cancelRun });
const enable = (...ids) => act('enable',ids[0], { approved:Object.fromEntries(ids.map(id => [id,installed(id).version])) });
const request = (tool,args) => ({ content:JSON.stringify({ action:{ tool,args } }) });
const done = { content:'{"final":{"answer":"完成"}}' };
const options = { mode:'loop', goal:'生成提纲', workspaceDir:dir };
const draft = {
  type:'skill', name:'错题整理', author:'同学', summary:'按错误类别整理数学错题和对应知识点', description:'面向有整理笔记需求的同学，整理错因并标注易错点，不替代学习和练习。'.repeat(8),
  content:'提取错题类型、错因、应掌握的知识和复习日期。', example:'整理本周错题', output:'错题表格', tags:['考试复习'],
  version:'1.0.0', minVersion:'0.4.0', license:'MIT', log:'首次发布', perms:[], badge:'平台官方出品',
};
const submit = (data,id) => act('submit',id,{ data,promises:[true,true,true] });
const approve = id => act('review',id,{ approve:true, checks:[true,true,true,true,true], reason:'逐项核对通过' });
const reviewer = () => { process.env.MOYU_MARKET_REVIEWER = '本机测试'; };
test.beforeEach(() => {
  delete process.env.MOYU_MARKET_REVIEWER;
  fs.rmSync(file,{ force:true });
  mcp.forget(connector);
});
test.after(() => {
  if (path.dirname(dir) === __dirname && path.basename(dir).startsWith('.tmp-market-')) fs.rmSync(dir,{recursive:true,force:true});
});

test('四类资源；安装与启用分离，允许稍后补齐，权限确认必须逐个覆盖依赖', async () => {
  assert.equal(new Set(market.view().resources.map(r => r.type)).size,4);
  await act('install',desk);
  assert.equal(installed(desk).enabled,false); assert.equal(installed(expert),null);
  await assert.rejects(enable(desk), /补齐依赖/);
  await act('install',desk,{ dependencies:true });
  assert.ok(!registry.describeExperts().experts.some(r=>r.name===expert));
  assert.ok(!registry.describeSkills().skills.some(r=>r.name===skill));
  await assert.rejects(enable(desk,expert), /确认授权/);
  assert.equal(installed(expert).grant, undefined);
  await enable(desk,expert,skill);
  assert.equal(installed(desk).enabled,true);
  assert.ok(registry.describeExperts().experts.some(r=>r.name===expert));
  assert.ok(registry.describeSkills().skills.some(r=>r.name===skill));
});
test('停用撤出入口，恢复无需重复同意；卸载必须确认依赖影响且保留业务数据', async () => {
  const business = path.join(dir,'data','timetable.json');
  await act('install',desk,{ dependencies:true }); await enable(desk,expert,skill);
  fs.writeFileSync(business,'学生数据');
  const grant = installed(skill).grant;
  await assert.rejects(act('disable',skill),/关联工作台/);
  await act('disable',skill,{impact:true}); assert.equal(installed(desk).enabled,false);
  await act('enable',desk); assert.deepEqual(installed(skill).grant,grant);
  await assert.rejects(act('uninstall',expert,{confirm:true}),/关联工作台/);
  await act('uninstall',expert,{confirm:true,impact:true});
  assert.equal(installed(desk).enabled,false); assert.equal(installed(expert),null);
  assert.equal(fs.readFileSync(business,'utf8'),'学生数据');
});
test('指令和角色真正进入模型，收紧预算，拦截越权写入和委派', async () => {
  await act('install',desk,{dependencies:true}); await enable(desk,expert,skill);
  await act('budget',expert,{steps:4,minutes:2,impact:true});
  let prompt;
  const provider = { id:'qa',chat:async messages => { prompt=messages[0].content; return request('fs.write',{path:'不要创建.txt',content:'禁止'}); } };
  const result = await agent.run(provider,{...options,expert,skills:[skill]});
  assert.match(prompt,/提取评分点/); assert.match(prompt,/测量值/); assert.doesNotMatch(prompt,/^- fs.write/m);
  assert.equal(result.budget.maxSteps,4); assert.equal(result.budget.maxDurationMs,120000);
  assert.equal(result.error.code,'MARKET_DENIED'); assert.equal(result.status,'failed');
  assert.ok(!fs.existsSync(path.join(dir,'不要创建.txt')));
  const blocked = await agent.run({ id:'qa',chat:async()=>request('expert.coder',{task:'委派'}) },{...options,skills:[skill]});
  assert.equal(blocked.error.code,'MARKET_DENIED');
});
test('相同专家和技能不隐式进入工作台，停用工作台只终止显式启动的场景任务', async () => {
  reviewer();
  const writer = 'market-source-editor';
  await submit({ ...draft, type:'workbench', deps:[{id:writer,min:'1.0.0'}] });
  const id = market.view().drafts[0].id;
  await approve(id); await act('install',id,{dependencies:true}); await enable(id,writer);
  const provider = {id:'qa',chat:async()=>request('fs.write',{path:'待确认.txt',content:'草稿'})};
  const opts = {...options,expert:writer};
  const manual = await agent.run(provider,opts);
  assert.equal(manual.status,'awaiting_approval');
  assert.deepEqual(agent.usingMarket(id),[]);
  await assert.rejects(agent.run(provider,{...options,marketScene:id}),/场景/);
  const launched = await agent.run(provider,{...opts,marketScene:id});
  assert.equal(launched.status,'awaiting_approval');
  assert.deepEqual(agent.usingMarket(id),[launched.runId]);
  await assert.rejects(act('disable',id), {code:'RESOURCE_BUSY'});
  await act('disable',id,{stop:true});
  assert.equal(agent.getRunState(launched.runId).status,'cancelled');
  assert.equal(agent.getRunState(manual.runId).status,'awaiting_approval');
  await assert.rejects(agent.run(provider,{...opts,marketScene:id}),/场景/);
  agent.cancelRun(manual.runId);
});
test('正在等待审批的市场任务：停用要先确认终止，授权写入仍然需要当次审批', async () => {
  const id = 'market-source-editor'; await act('install',id); await enable(id);
  const provider = {id:'qa',chat:async()=>request('fs.write',{path:'草稿.txt',content:'尚未确认'})};
  const result = await agent.run(provider,{...options,expert:id});
  assert.equal(result.status,'awaiting_approval'); assert.deepEqual(agent.usingMarket(id),[result.runId]);
  await assert.rejects(act('disable',id), {code:'RESOURCE_BUSY'});
  await act('disable',id,{stop:true});
  assert.equal(agent.getRunState(result.runId).status,'cancelled');
  assert.ok(!fs.existsSync(path.join(dir,'草稿.txt')));
});
test('MCP 必须就绪并单独确认高风险项，令牌不入库；启用只检查服务与工具，逐次审批、开关和停用生效', async t => {
  const commands = []; const key = 'temporary-testing-value';
  const server = http.createServer((req,res) => {
    let body=''; req.on('data',chunk => { body+=chunk; }); req.on('end',()=>{
      if (req.headers.authorization !== 'Bearer '+key) { res.writeHead(403).end(); return; }
      const { method,id }=JSON.parse(body); commands.push(method);
      if (method === 'notifications/initialized') return res.writeHead(202).end();
      const result = method === 'initialize' ? {protocolVersion:'2025-06-18'} : method === 'tools/list'
        ? { tools:[{name:'search_papers'},{name:'save_paper'}] } : { content:[{type:'text',text:'结果 '+key}] };
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{ server.closeAllConnections(); server.close(); });
  const endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
  const body = {approved:{[connector]:'1.0.0'},high:{[connector+':external']:true}};
  const query = `mcp.${connector}.search_papers`, write=`mcp.${connector}.save_paper`;
  await act('install',connector);
  await assert.rejects(act('enable',connector,body),/本机服务/);
  await assert.rejects(act('configure',connector,{endpoint:'https://example.org/mcp',token:key}),/本机地址/);
  await act('configure',connector,{endpoint,token:key});
  await assert.rejects(enable(connector),/单独确认/);
  assert.equal(commands.length,0); assert.ok(!registry.buildTools()[query]);
  await act('enable',connector,body);
  assert.deepEqual(commands,['initialize','notifications/initialized','tools/list']);
  assert.ok(!JSON.stringify(market.view()).includes(key)); assert.ok(!fs.readFileSync(file,'utf8').includes(key));
  assert.equal(registry.buildTools()[write].requiresApproval,true);
  await act('tool',connector,{tool:'save_paper',on:false});
  assert.ok(!registry.buildTools()[write]); assert.ok(registry.buildTools()[query]);
  let calls=0; const provider={id:'qa',chat:async()=>++calls===1?request(query,{query:'误差分析'}):done};
  const initial = await agent.run(provider, options);
  assert.equal(initial.status,'awaiting_approval'); assert.ok(!commands.includes('tools/call'));
  agent.resumeRun(provider,initial.runId,{approvals:{1:initial.pendingAction.digest}});
  const final = await agent.whenSettled(initial.runId);
  assert.equal(final.status,'done'); assert.equal(commands.filter(x=>x==='tools/call').length,1);
  assert.ok(!JSON.stringify(final).includes(key));
  // Two desks share a role and a skill. Only the deliberately selected one includes the connector.
  reviewer();
  await submit({ ...draft, type:'workbench', deps:[expert,skill,connector].map(id=>({id,min:'1.0.0'})) });
  const scene = market.view().drafts[0].id;
  await approve(scene); await act('install',scene,{dependencies:true}); await enable(scene,expert,skill,connector);
  await act('install',desk,{dependencies:true}); await enable(desk);
  const selected = {...options, expert, skills:[skill]};
  const probe = { id:'qa',chat:async()=>request(query,{query:'误差分析'}) };
  for (const marketScene of [undefined,desk]) {
    const denied = await agent.run(probe,{...selected,marketScene});
    assert.equal(denied.error.code,'MARKET_DENIED');
  }
  const pending = await agent.run(probe,{...selected,marketScene:scene});
  assert.equal(pending.status,'awaiting_approval');
  assert.equal(commands.filter(x=>x==='tools/call').length,1);
  await act('disable',connector,{impact:true,stop:true}); assert.ok(!registry.buildTools()[query]);
  assert.equal(agent.getRunState(pending.runId).status,'cancelled');
  await act('forget',connector,{impact:true}); assert.equal(visible(connector).endpoint,'');
});
test('发布要求自检；待审不公开；普通用户无法审核；驳回后可重提，认证不能自封', async () => {
  await assert.rejects(act('submit',null,{data:draft}),/自检/);
  await assert.rejects(submit({...draft,name:'官方错题整理'}),/误导/);
  await submit(draft); const id=market.view().drafts[0].id;
  assert.ok(!visible(id)); assert.ok(!market.view().review);
  await assert.rejects(approve(id),/审核员/); reviewer();
  await act('review',id,{approve:false,checks:[false,true,true,true,true],reason:'资料缺失：请说明适用人群'});
  assert.equal(market.view().drafts[0].status,'rejected');
  await submit(draft,id); await approve(id);
  assert.equal(visible(id).badge,''); assert.equal(market.view().review.audit.length,2);
  await act('withdraw',id,{reason:'停止维护'}); assert.equal(visible(id),undefined);
});
test('扩权不能自动升级、不能无确认启用，已装旧版保留原授予范围', async () => {
  reviewer(); await submit(draft); const id=market.view().drafts[0].id; await approve(id);
  await act('install',id); await enable(id);
  await assert.rejects(submit(draft,id),/递增/);
  const next = {...draft,version:'1.1.0',perms:['command'],purposes:{command:'执行本地检查脚本'}};
  await assert.rejects(submit(next,id),/权限变更/);
  await submit({...next,log:'权限变更：新增执行命令'},id); await approve(id);
  assert.equal(installed(id).version,'1.0.0'); assert.equal(installed(id).enabled,true);
  assert.deepEqual(visible(id).diff,['命令执行']);
  await act('upgrade',id); assert.equal(installed(id).enabled,false);
  await assert.rejects(enable(id),/单独确认/);
  await act('enable',id,{approved:{[id]:'1.1.0'},high:{[id+':command']:true}});
  assert.equal(installed(id).enabled,true);
});
test('兼容拦截、过期请求、仅安装后评价、严重举报处置与重新安装保护', async () => {
  reviewer(); await submit({...draft,minVersion:'99.0.0'}); const id=market.view().drafts[0].id; await approve(id);
  await assert.rejects(act('install',id),/不兼容/);
  await assert.rejects(act('install',expert,{rev:0}),/刷新/);
  await assert.rejects(act('rate',expert,{stars:5,text:'尚未安装'}),/安装/);
  await act('install',expert); await enable(expert);
  await act('rate',expert,{stars:4,text:'有用'}); assert.equal(visible(expert).rating.stars,4);
  await act('report',expert,{reason:'虚假描述',text:'示例与实际功能不符'});
  const ticket=market.view().review.reports[0].ticket;
  await act('resolve',null,{ticket,blocked:true,reason:'人工核实后暂停'});
  assert.match(visible(expert).blocked,/安全下架/); assert.equal(installed(expert).enabled,false);
  await assert.rejects(act('install',expert),/未上架/);
  await assert.rejects(act('enable',expert),/无法启用/);
});
