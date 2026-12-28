'use strict';

const Market = (() => {
  const glyph = { agent:'bot', skill:'bolt', workbench:'grid', mcp:'link' };
  const labels = ['低','中','高'];
  const initial = () => ({ q:'', type:'', tag:'', risk:'', certified:false, sort:'smart' });
  let data, page = 'discover', filters = initial(), seq = 0, saving = false;
  const panel = () => $('#market-panel');
  const view = () => $('#market-view');
  const find = id => data.resources.find(x => x.id === id);
  const installed = r => r.install?.previous || r;
  const members = r => r.deps.map(d => find(d.id)).filter(Boolean);
  const badge = r => `<span class="mk-glyph ${r.type}">${icon(glyph[r.type])}</span>`;
  const title = r => `${badge(r)}<div><h3>${esc(r.name)}</h3><small>${data.types[r.type]} · ${esc(r.author)} · v${esc(r.version)}</small></div>`;
  const risk = n => `<span class="mk-risk risk-${n}">${labels[n]}风险</span>`;
  const status = r => r.blocked ? '已下架' : !r.install ? '免费安装' : r.install.previous ? '有更新' : r.install.pending ? '待确认新权限' : r.install.enabled ? '已启用' : r.install.grant ? '已停用' : '未启用';
  const button = (action,label,cls = 'ghost',attrs = '') => `<button type="button" class="btn ${cls}" data-act="${action}" ${attrs}>${label}</button>`;
  const link = (id,label) => `<button type="button" class="mk-link" data-open="${esc(id)}">${esc(label)}</button>`;
  const options = (list,selected) => Object.entries(list).map(([value,text]) => `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(text)}</option>`).join('');
  const stamp = value => value ? new Date(value).toLocaleString('zh-CN') : '暂无';
  function toast(text) {
    const node = $('#market-message');
    if (node) { node.textContent = text; node.hidden = false; }
  }
  function dialog(heading, html, cls = '') {
    const p = panel();
    p.className = 'mk-dialog ' + cls;
    p.innerHTML = `<div class="dialog-head"><h2 id="market-title">${esc(heading)}</h2><button type="button" class="icon-btn" title="关闭" aria-label="关闭" data-dismiss>${icon('close')}</button></div>
      <div id="market-error" role="alert" hidden></div>${html}`;
    $('[data-dismiss]',p).onclick = () => p.close();
    if (!p.open) p.showModal();
    p.scrollTop = 0;
  }
  function error(text) {
    if (!panel().open) { toast(text); return; }
    const box = $('#market-error'); box.hidden = false; box.textContent = text; panel().scrollTop = 0;
  }
  async function load() {
    const n = ++seq;
    const result = await get('/api/market');
    if (seq !== n) return false;
    data = result; renderNav(); return true;
  }
  async function open() {
    if (!data) view().innerHTML = '<div class="wb-loading muted">正在读取本机资源库…</div>';
    try { if (await load()) render(); }
    catch (e) { view().innerHTML = `<p class="warnbox">无法读取资源市场：${esc(e.message)}</p>`; }
  }
  async function apply(body, message, after) {
    if (saving) return;
    saving = true;
    const p = panel(); p.setAttribute('aria-busy','true'); p.inert = true;
    const rev = data.rev;
    try {
      ++seq;
      try { data = await post('/api/market',{ ...body, rev }); }
      catch (e) {
        if (e.code !== 'RESOURCE_BUSY') throw e;
        if (!confirm(e.message)) return;
        data = await post('/api/market',{ ...body, rev, stop:true });
      }
      ++seq;
      await loadAgentRegistry();
      renderNav(); render();
      if (p.open) p.close();
      toast(message);
      if (after && state.activeSection === 'market') after();
    } catch (e) { error(e.message); }
    finally { saving = false; p.inert = false; p.removeAttribute('aria-busy'); }
  }
  function switchPage(id) { page = id; filters = initial(); render(); view().scrollTop = 0; }
  function render() {
    const tabs = { discover:'发现', library:'我的资源库', creator:'创作者中心', ...(data.reviewer ? { review:'本机审核' } : {}) };
    if (!tabs[page]) page = 'discover';
    view().innerHTML = `<div class="mk-shell"><header class="mk-head"><div><h1>资源市场</h1><p>给你的工作台添一项新能力。</p></div>
      <div class="mk-tabs">${Object.entries(tabs).map(([id,text]) => `<button data-page="${id}" aria-pressed="${page===id}">${text}</button>`).join('')}</div></header>
      <div id="market-message" role="status" hidden></div><div id="market-content"></div></div>`;
    for (const b of $$('[data-page]',view())) b.onclick = () => switchPage(b.dataset.page);
    const alerts = data.resources.filter(r => r.blocked && r.install);
    if (alerts.length) toast('安全提醒：' + alerts.map(r => `「${r.name}」${r.blocked}（已停止调用）`).join('；'));
    if (page === 'creator' || page === 'review') {
      MarketCreator.render({ data, page, dialog, apply, button, options, error, stamp }); return;
    }
    $('#market-content').innerHTML = `<div class="mk-search"><label>${icon('search')}<input type="search" placeholder="搜索资源、作者或场景，如「实验报告」" aria-label="搜索市场" value="${esc(filters.q)}"></label>
      <select data-field="sort" aria-label="排序">${options({ smart:'综合推荐', usage:'最多使用', stars:'评分最高', latest:'最近更新' },filters.sort)}</select></div>
      <div class="mk-filter"><div class="mk-types">${Object.entries({ '':'全部', ...data.types }).map(([key,text]) => `<button data-type="${key}" aria-pressed="${filters.type===key}">${key ? icon(glyph[key]) : ''}${text}</button>`).join('')}</div>
      <div class="mk-selects"><select data-field="tag" aria-label="筛选场景">${options({ '':'全部场景', ...Object.fromEntries(data.tags.map(t => [t,t])) },filters.tag)}</select>
      <select data-field="risk" aria-label="筛选风险">${options({ '':'全部风险', low:'低风险', mid:'中风险', high:'高风险' },filters.risk)}</select>
      <label><input type="checkbox" id="mk-certified" ${filters.certified?'checked':''}> 仅官方</label>
      <button class="mk-link" data-reset>重置</button></div></div>
      <div id="mk-results"></div>
      <details class="mk-help"><summary>本机目录 · 排序和统计说明</summary>按名称、简介、标签和作者匹配，兼容版本优先，综合推荐降低高风险资源权重。使用量按本机是否安装过计算，重装不重复计数；不足 5 人的评分不参与排名。本机没有全站数据，不显示虚构热度。安装免费，使用模型或第三方服务可能产生费用。</details>`;
    $('.mk-search input').oninput = e => { filters.q = e.target.value; results(); };
    for (const b of $$('[data-type]',view())) b.onclick = () => {
      filters.type = b.dataset.type;
      for (const t of $$('[data-type]',view())) t.setAttribute('aria-pressed',String(t === b));
      results();
    };
    for (const s of $$('[data-field]',view())) s.onchange = () => { filters[s.dataset.field] = s.value; results(); };
    $('#mk-certified').onchange = e => { filters.certified = e.target.checked; results(); };
    $('[data-reset]',view()).onclick = () => switchPage(page);
    results();
  }
  function results() {
    const { type, tag, risk:level, certified, sort } = filters;
    const q = filters.q.trim().toLowerCase(), mine = page === 'library';
    const score = r => [r.name, r.summary, [r.author,...r.tags,r.description,r.type,data.types[r.type]].join(' ')].findIndex(s => s.toLowerCase().includes(q));
    const rows = data.resources.filter(r => (mine ? r.install : !r.blocked) && (!type || r.type === type)
      && (!tag || r.tags.includes(tag)) && (!certified || r.badge) && (!level || r.risk === ['low','mid','high'].indexOf(level)) && score(r) >= 0);
    const rank = r => sort === 'latest' ? -Date.parse(r.date) : sort === 'usage' ? -Number(!!r.used) : r.risk;
    rows.sort((a,b) => Number(b.compatible)-Number(a.compatible) || score(a)-score(b) || rank(a)-rank(b));
    const bundles = rows.filter(x => x.type === 'workbench');
    const split = !mine && !q && !type && sort === 'smart' && bundles.length;
    const grid = items => `<div class="mk-grid">${items.map(r => `<button type="button" class="mk-card" data-open="${r.id}">
      <div class="mk-identity">${title(r)}</div><p>${esc(r.summary)}</p>
      <div class="mk-line">${risk(r.risk)}${r.badge ? `<span class="mk-verified" title="${esc(r.badge)}">${icon('shield')}官方</span>` : ''}
      <span class="mk-status${r.install?.enabled?' on':''}">${!r.compatible ? '不兼容' : status(r)}</span></div>
    </button>`).join('')}</div>`;
    const manual = data.manual.filter(x => (!type || x.type === type) && !level && !tag && !certified && x.name.toLowerCase().includes(q));
    const showLocal = mine && manual.length > 0;
    $('#mk-results').innerHTML = `${split ? `<h2>场景组合包</h2>${grid(bundles)}` : ''}
      <h2>${mine ? '已安装' : split ? '单项资源' : '全部结果'} <small>${rows.length - (split ? bundles.length : 0)}</small></h2>
      ${sort === 'stars' ? '<p class="mk-tip">本机评价样本不足 5 人，暂不按星级排名。</p>' : ''}
      ${grid(rows.filter(r => !split || r.type !== 'workbench'))}
      ${!rows.length ? `<div class="mk-empty">${icon('box')}<h3>${mine ? '尚无匹配的已安装资源' : '没有找到匹配的资源'}</h3>
      <p>试试「考试复习」「实验报告」，或放宽筛选条件。</p>${button('reset','清空筛选')}${button(mine?'discover':'request',mine?'去发现':'提交需求','')}</div>` : ''}
      ${showLocal ? `<h2>本地手动添加 <small>非市场审核</small></h2><p class="mk-tip">原有技能目录和本机专家配置仍然有效，不由市场覆盖。</p><div class="mk-manual">${manual.map(x => `<span>${icon(glyph[x.type])}${esc(x.name)}</span>`).join('')}</div>` : ''}`;
    for (const b of $$('[data-open]',view())) b.onclick = () => detail(b.dataset.open);
    for (const b of $$('[data-act]',view())) b.onclick = () => {
      if (b.dataset.act === 'request') return feedback('request');
      switchPage(b.dataset.act === 'discover' ? 'discover' : page);
    };
  }
  function feedback(action,r) {
    const label = { report:'举报资源', rate:'评价资源', request:'提交需求' }[action];
    dialog(label, `<p class="mk-tip">保存在这台电脑，供本机审核查看。请勿填写密钥或个人隐私。</p><form id="mk-feedback">
      ${action === 'report' ? `<select aria-label="举报原因" name="reason">${options(Object.fromEntries(data.reports.map(s=>[s,s])))}</select>` : ''}
      ${action === 'rate' ? `<select aria-label="星级" name="stars">${[5,4,3,2,1].map(n => `<option value="${n}">${n} 星</option>`).join('')}</select>` : ''}
      <textarea required aria-label="说明" name="text" placeholder="写下具体说明…" minlength="2" maxlength="300"></textarea><button class="btn">确认${label}</button></form>`);
    $('#mk-feedback').onsubmit = e => {
      e.preventDefault(); const form = new FormData(e.target);
      apply({ action,id:r?.id,reason:form.get('reason'),text:form.get('text'),stars:Number(form.get('stars')) },'已记录在本机。');
    };
  }
  function permissionList(r,ask = false) {
    return `<section class="mk-perms"><strong>${esc(r.name)} · v${esc(r.version)}</strong>
      ${r.perms.map(p => {
        const [label,n] = data.permissions[p];
        return `<div>${risk(n)} <b>${label}</b> · ${esc(r.purposes[p])}</div>${ask && n===2 ? `<label class="mk-danger"><input type="checkbox" data-high="${r.id}:${p}"> 单独授权：${label}</label>` : ''}`;
      }).join('') || '<p>不申请额外敏感权限</p>'}
      ${r.type === 'mcp' ? `<p>${esc(r.credential)} ${find(r.id).endpoint?'已配置 · ••••':'未配置'} · ${data.fee}</p>` + r.tools.map(t => `<div>${esc(t.name)} · ${esc(t.description)} · ${t.effect === 'read' ? '只读' : '外部写入'} · 每次审批</div>`).join('') : ''}</section>`;
  }
  function detail(id) {
    const r = find(id);
    if (!r) return;
    const entry = r.install, local = installed(r);
    const deps = members(r), parents = data.resources.filter(x => x.deps.some(d => d.id === id));
    const missing = members(local).filter(d => !d.install);
    const intro = { agent:'选择专家胶囊即可使用。默认最多 12 步、5 分钟，调用模型可能消耗额度。', skill:'在通用 Agent 中通过 / 手动挂载。仅包含文本指令，无附带脚本。', workbench:'启用后从侧栏进入，组合专家、技能与对话草稿。记录保存在本机，停用或卸载不清除业务数据。', mcp:'自备本机 MCP 服务（Streamable HTTP）。每次调用前显示参数和审批，服务可能再连接外部系统。' }[r.type];
    dialog('资源详情', `<div class="mk-identity">${title(r)}</div><div class="mk-line">${risk(r.risk)}<span>${r.badge || '本机审核上架'}</span> · ${r.install ? status(r) + ' · 免费' : '免费安装'}</div>
      ${r.blocked ? `<p class="mk-danger">${esc(r.blocked)}</p>` : ''}<p>${esc(r.description)}</p><p class="mk-tip">${intro}</p>
      <div class="mk-example"><strong>试试这样说</strong><p>${esc(r.example)}</p><small>预期：${esc(r.output)}</small></div>
      <p>${r.tags.map(esc).join(' / ')} · ${esc(r.license)} · 需要 v${esc(r.minVersion)}+ · ${r.compatible?'与当前版本兼容':'当前版本不兼容'}</p>
      ${entry?.previous ? `<p class="mk-danger">当前使用 v${esc(entry.version)}，新版${r.diff.length ? '待确认新权限：'+esc(r.diff.join('、')):'可更新'}</p><details><summary>已安装版本的权限</summary>${permissionList(local)}</details>` : ''}
      <h3>依赖与权限${missing.length ? ' · 缺 '+missing.length+' 项' : ''}</h3>
      ${r.deps.map(d => { const x=find(d.id); return `<p>${link(d.id,x?.name || d.id)} ≥ ${esc(d.min)} · ${!x || x.blocked ? '已下架' : !x.install?'未安装':status(x)}</p>`; }).join('') || '<p>无市场依赖</p>'}
      ${parents.length?`<p>所属场景：${parents.map(x=>link(x.id,x.name)).join('、')}</p>`:''}
      ${deps.length ? `<p>合计权限：${esc(r.union.map(p=>data.permissions[p][0]).join('、') || '无')} · ${deps.filter(x=>x.type==='mcp').length} 项连接凭据</p>` : ''}
      ${[r,...deps.map(installed)].map(x => permissionList(x)).join('')}
      ${entry?.pending ? `<p class="mk-danger">待确认新权限：${esc(entry.pending.join('、'))}</p>` : ''}
      ${entry ? `<h3>权限管理</h3><p>${entry.grant?`上次授权 v${esc(entry.grant.version)} · ${stamp(entry.grant.time)}`:'尚未授权'}</p>` : ''}
      ${entry && r.type==='mcp' ? `<div class="mk-actions">${button('configure',r.endpoint?'更新本机凭据':'配置本机连接')}${r.endpoint?button('forget','清除使用授权'):''}</div>` + local.tools.map(t=>`<label class="mk-tool"><input type="checkbox" data-tool="${esc(t.name)}" ${entry.disabledTools.includes(t.name)?'':'checked'}> ${esc(t.name)} · ${t.effect==='read'?'查询':'写入'}</label>`).join('') : ''}
      ${entry && r.type==='agent'?`<form id="mk-budget"><label>步数 <input type="number" min="1" max="12" required name="steps" value="${entry.maxSteps}"></label><label>分钟 <input type="number" min="1" max="5" required name="minutes" value="${entry.minutes}"></label><button class="btn ghost">保存上限</button></form>`:''}
      <details><summary>版本记录与权限变更</summary>${r.history.map(h=>`<p>v${esc(h.version)} · ${esc(h.date.slice(0,10))} · ${esc(h.log)} ${h.changes.length?'权限变更：'+esc(h.changes.join('、')):''}</p>`).join('')}</details>
      <details><summary>本机评价 · ${r.rating ? `${r.rating.stars} 星（1 人，样本较少）` : '暂无'}</summary><p>${esc(r.rating?.text || '安装体验后可评价。')}</p></details>
      <div class="mk-actions">${r.used ? button('rate','评价') : ''}${button('report','举报')}</div>
      <div class="mk-actions mk-sticky">${entry ? button('uninstall','卸载') : ''}${entry?.previous && !r.blocked && r.compatible?button('upgrade','更新版本'):''}
      ${r.blocked || (!entry && !r.compatible) ? '' : !entry ? button('install','安装','') : entry.enabled ? button('disable','停用')+button('launch','去使用','') : missing.length ? button('install','补齐依赖','') : button('enable',entry.grant?'重新启用':'启用','')}</div>`);
    for (const b of $$('[data-open]',panel())) b.onclick = () => detail(b.dataset.open);
    for (const b of $$('[data-act]',panel())) b.onclick = () => {
      const a = b.dataset.act;
      if (['rate','report'].includes(a)) return feedback(a,r);
      if (a === 'launch') return launch(r);
      confirmAction(a,r);
    };
    for (const c of $$('[data-tool]',panel())) c.onchange = () => apply({action:'tool',id,tool:c.dataset.tool,on:c.checked},'工具权限已更新。',()=>detail(id));
    if ($('#mk-budget')) $('#mk-budget').onsubmit = e => {
      e.preventDefault(); const b = new FormData(e.target);
      apply({action:'budget',id,steps:Number(b.get('steps')),minutes:Number(b.get('minutes'))},'运行上限已保存。');
    };
  }
  function confirmAction(action, record) {
    const r = action === 'upgrade' ? record : installed(record);
    const id = r.id, deps = members(r).map(installed), all = [r,...deps];
    const affected = ['disable','uninstall','upgrade','forget','configure'].includes(action) ? record.impact.map(find).filter(Boolean) : [];
    const pending = all.filter(x => !find(x.id).install?.enabled);
    const need = pending.filter(x => !find(x.id).install?.grant);
    const ready = all.filter(x => x.type === 'mcp' && !find(x.id).endpoint);
    const texts = {
      install:['安装确认', '安装后保持未启用，不会读取文件、连接服务或自动运行。','确认安装'],
      enable:['审批与权限设置','仅授予以下资源所声明的权限。写文件、执行命令及 MCP 调用仍需逐次人工确认。','确认授权并启用'],
      disable:['停用资源','立即停止新调用，保留本机数据和授权记录。','确认停用'],
      uninstall:['卸载资源','移除市场入口和授权，保留课表、对话、报告及其他业务数据。','确认卸载'],
      upgrade:['更新版本','更新后暂停使用，如权限扩大需重新授权。','确认更新'],
      configure:['本机连接','只连接由你控制的本机服务。令牌只在本机服务进程内存中保存，重启后需重填。更新配置后须重新授权。'+data.fee,'保存到本机内存'],
      forget:['清除凭据授权','停止调用并清除本机进程内令牌。','确认清除'],
    };
    const [heading, hint, submit] = texts[action];
    if (action === 'enable' && !need.length && pending.length === 1 && !ready.length) return apply({ action,id },'已恢复启用。',()=>detail(id));
    const fail = action === 'enable' && ready.length;
    dialog(heading, `<div class="mk-identity">${title(r)}${risk(record.risk)}</div><p>${esc(hint)}</p><form id="mk-confirm">
      ${action === 'install' ? `<p>兼容 v${data.version} · 启用后在资源库点「去使用」。</p>${deps.length ? `<label class="mk-tool"><input type="checkbox" name="deps" checked ${record.install?'disabled':''}> 一并安装依赖（${deps.map(x=>esc(x.name)).join('、')}）</label>` : '<p>无市场依赖</p>'}${all.map(x=>permissionList(x)).join('')}` : ''}
      ${action === 'enable' ? `${pending.map(x=>permissionList(x,need.includes(x))).join('')}${fail?`<p>请先配置以下连接：${ready.map(x=>link(x.id,x.name)).join('、')}</p>`:''}` : ''}
      ${action === 'upgrade' ? `<p>v${record.install.version} → v${r.version} · ${esc(r.log)}</p><p>新增权限或依赖：${esc(record.diff.join('、') || '无')}</p>${permissionList(r)}`:''}
      ${action === 'configure' ? `<label>本机服务地址<input required name="endpoint" type="url" value="${esc(record.endpoint)}" placeholder="http://127.0.0.1:8000/mcp"></label><label>访问令牌（Bearer）<input type="password" name="token" required autocomplete="new-password" maxlength="2048"></label>`:''}
      ${action === 'uninstall' && r.type === 'mcp' ? '<label><input type="checkbox" name="clear"> 同时清除本资源在本机内存中的连接配置和密钥</label>':''}
      ${affected.length ? `<label class="mk-danger"><input type="checkbox" required name="impact"> 我知道以下依赖方将同时停用：${affected.map(x=>esc(x.name)).join('、')}</label>`:''}
      <div class="mk-actions mk-sticky">${button('back',action==='enable'?'取消，暂不启用':'取消')}<button class="btn" type="submit">${submit}</button></div></form>`);
    const form = $('#mk-confirm');
    const disable = () => { $('[type=submit]',form).disabled = Boolean(fail || $('[data-high]:not(:checked),[name=impact]:not(:checked)',form)); };
    form.onchange = disable; disable();
    $('[data-act=back]',form).onclick = () => detail(id);
    for (const b of $$('[data-open]',form)) { b.type='button'; b.onclick = () => detail(b.dataset.open); }
    form.onsubmit = e => {
      e.preventDefault();
      if ($('[type=submit]',form).disabled) return;
      const fields = new FormData(form);
      const body = { action,id, confirm:true, impact:fields.has('impact'), clear:fields.has('clear'), dependencies:!!$('[name=deps]',form)?.checked,
        approved:Object.fromEntries(need.map(x=>[x.id,x.version])), high:Object.fromEntries($$('[data-high]',form).map(c=>[c.dataset.high,c.checked])) };
      if (action === 'configure') { body.endpoint = fields.get('endpoint'); body.token = fields.get('token'); }
      apply(body, action==='install'?'安装完成，还未启用。':'资源库已更新。',action==='uninstall'?null:()=>detail(id));
    };
  }
  async function launch(resource) {
    const id = resource.id;
    try {
      if (!await load()) return;
      const latest = find(id);
      if (!latest?.install?.enabled) return error('资源已停用，请刷新资源库。');
      if (fieldHasDraft() && !confirm('用资源示例替换当前草稿？不会自动发送。')) return;
      if (panel().open) panel().close();
      if (!await loadAgentRegistry()) throw new Error('无法加载专家和技能，请重试。');
      const r = installed(latest), selected = [r,...members(r).map(installed)];
      const expert = selected.find(x=>x.type==='agent');
      const skills = selected.filter(x=>x.type==='skill').map(x=>x.id);
      const available = new Set($$('.agent-skill[data-market=true]').map(c=>c.value));
      if (skills.some(name => !available.has(name)) || (expert && !$$('#agent-expert option[data-market=true]').some(o => o.value === expert.id))) {
        throw new Error('资源已过期或与本地手动资源重名。已保留本地配置，未替换草稿。');
      }
      newChat(); $('#agent-mode').value = 'loop'; applyModeChrome();
      $('#agent-expert').value = expert?.id || '';
      for (const c of $$('.agent-skill')) c.checked = skills.includes(c.value);
      state.marketScene = r.type === 'workbench' ? { id:r.id, name:r.name } : null;
      syncChoices(false);
      saveUiPrefs();
      $('#input').value = r.example; $('#input').dispatchEvent(new Event('input')); $('#input').focus();
      if (state.model.preset === 'mock') Composer.notice('已填入示例。本地模拟不执行自定义指令，请切换真实模型。');
    } catch (e) { error(e.message); }
  }
  function fieldHasDraft() { return $('#input').value.trim() || $('#draft-tags button'); }
  function sceneReady() {
    return !state.marketScene || !!find(state.marketScene.id)?.install?.enabled;
  }
  function shortcuts() {
    return (data?.resources || []).filter(r => r.type === 'workbench' && r.install?.enabled)
      .map(r => ({ id:r.id, name:installed(r).name, launch:()=>launch(r) }));
  }
  function library() { page='library'; filters=initial(); switchSection('market'); }
  function bind() {
    panel().oncancel = e => { if (saving) e.preventDefault(); };
    panel().onclose = () => { if (!panel().open) panel().replaceChildren(); };
    if (sectionFromHash() !== 'market') load().catch(()=>{});
    document.addEventListener('visibilitychange', async () => {
      if (document.hidden || saving || panel().open) return;
      const old = data?.rev;
      try {
        if (await load() && data.rev !== old) {
          await loadAgentRegistry();
          if (state.activeSection === 'market') render();
        }
      } catch (_) { /* 离线时保留上次展示；提交时仍检查版本 */ }
    });
  }
  return { open, bind, shortcuts, library, sceneReady };
})();
