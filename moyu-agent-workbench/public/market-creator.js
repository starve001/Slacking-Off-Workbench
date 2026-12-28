'use strict';

// The creator and reviewer use the same local catalogue but different server-side
// capabilities. Draft edits stay in this browser until explicitly submitted.
const MarketCreator = (() => {
  const key = 'moyu.market.draft.v1';
  const statuses = { pending:'审核中', listed:'已上架', rejected:'已驳回', withdrawn:'已下架' };
  const promises = ['内容真实，有权分发，不含密钥与隐私','权限用途已逐项说明，保留人工审批','示例、依赖与版本要求已经核对'];
  function readDraft() {
    try { return JSON.parse(localStorage.getItem(key)) || null; } catch (_) { return null; }
  }
  function edit(ctx, old) {
    const { data, dialog, button, options, apply } = ctx;
    const saved = readDraft();
    const resume = saved && saved.id === (old?.id || '');
    if (saved && !resume && !confirm('切换资源会覆盖当前浏览器中未提交的草稿，继续吗？')) return;
    const item = resume ? saved.data : old?.data || {};
    const value = (name, fallback='') => esc(item[name] ?? fallback);
    const input = (name,label,min,max,def='') => `<label>${label}<input name="${name}" required minlength="${min}" maxlength="${max}" value="${value(name,def)}"></label>`;
    const area = (name,label,min,max) => `<label>${label}<textarea name="${name}" required minlength="${min}" maxlength="${max}">${value(name)}</textarea></label>`;
    const labels = { agent:'专家角色与限制', skill:'技能步骤（仅文本，不执行附带脚本）', workbench:'工作台使用步骤与数据说明', mcp:'服务提供方、用途与数据去向' };
    dialog(old ? '编辑资源 · 提交新版本' : '发布到本机市场', `<form id="creator-form">
      <small id="draft-status">仅保存在当前浏览器。请勿填写真实令牌、密钥或个人数据。</small>
      <fieldset><legend>1 / 3　基础信息</legend><label>资源类型<select name="type" ${old?'disabled':''}>${options(data.types,item.type)}</select></label>
      ${input('name','资源名称',2,40)}${input('author','作者',2,40,'本机创作者')}${input('summary','一句话简介（10–60 字）',10,60)}
      ${area('description','详细描述（200–5000 字）：人群、用途与边界',200,5000)}
      <strong>使用场景 · 选 1–5 项</strong><div class="mk-actions">${data.tags.map(t=>`<label><input name="tags" type="checkbox" value="${t}" ${item.tags?.includes(t)?'checked':''}> ${t}</label>`).join('')}</div>
      </fieldset>
      <fieldset hidden><legend>2 / 3　能力与权限</legend>
      <label><span id="content-caption"></span><textarea name="content" minlength="10" maxlength="4000" required>${value('content')}</textarea></label>
      ${area('example','示例任务',2,400)}${input('output','预期产出',2,400)}
      <div id="creator-deps"><p>选择组合成员（至多一位主专家），最低版本为当前目录版本。</p>${data.resources.filter(r=>!r.blocked && r.type !== 'workbench').map(r=>`<label><input type="checkbox" name="deps" value="${r.id}" ${item.deps?.some(x=>x.id===r.id)?'checked':''}> ${esc(r.name)} · ${data.types[r.type]} · ${r.version}</label>`).join('')}</div>
      <div id="creator-mcp">${input('credential','令牌申请说明（不要填实际令牌）',10,300)}<label>本机工具（每行：英文工具名|read 或 write|用途，参数固定为 query）<textarea name="tools" placeholder="search_papers|read|查询论文">${esc(item.tools?.map(t=>[t.name,t.effect,t.description].join('|')).join('\n'))}</textarea></label></div>
      <div id="creator-perms">${Object.entries(data.permissions).map(([p,[label]])=>`<div data-permission="${p}"><label><input type="checkbox" name="perms" value="${p}" ${item.perms?.includes(p)?'checked':''}> ${label}</label><input aria-label="${label}用途" name="purpose-${p}" maxlength="160" placeholder="说明用途" value="${esc(item.purposes?.[p])}"></div>`).join('')}</div>
      </fieldset>
      <fieldset hidden><legend>3 / 3　版本与自检</legend>
      ${input('license','许可证',2,150,'Apache-2.0')}${input('version','版本号',5,17,'1.0.0')}${input('minVersion','最低工作台版本',5,17,data.version)}
      ${area('log','版本日志（变更权限或依赖时单列「权限变更」）',2,500)}
      ${promises.map(p=>`<label><input type="checkbox" name="promise" required> ${p}</label>`).join('')}
      </fieldset><p class="mk-danger" id="creator-warning"></p>
      <div class="mk-actions mk-sticky">${button('prev','上一步')}${button('next','下一步','')}<button class="btn" id="creator-submit" disabled>提交审核</button></div></form>`);
    const form = $('#creator-form'), fields = form.elements;
    const sets = $$('fieldset',form);
    let step = resume ? saved.step : 0;
    if (!item.log) fields.log.value = '首次发布';
    function update() {
      const type = fields.type.value;
      $('#content-caption').textContent = labels[type];
      $('#creator-mcp').hidden = type !== 'mcp'; fields.credential.disabled = type !== 'mcp';
      fields.tools.disabled = type !== 'mcp'; fields.tools.required = type === 'mcp';
      $('#creator-deps').hidden = type !== 'workbench';
      for (const d of $$('[data-permission]',form)) {
        const p = d.dataset.permission, check = $('input',d), purpose = fields['purpose-'+p];
        const connector = type === 'mcp';
        d.hidden = type === 'workbench' || !(connector ? ['web','key','transfer', ...(/\|\s*write\s*\|/.test(fields.tools.value)?['external']:[])] : ['read','web','write','command']).includes(p);
        check.disabled = connector || d.hidden;
        if (connector) check.checked = !d.hidden;
        purpose.hidden = purpose.disabled = d.hidden || !check.checked;
        purpose.required = !purpose.hidden;
      }
      sets.forEach((s,i)=>{ s.hidden = step !== i; });
      $('[data-act=prev]',form).hidden = step===0; $('[data-act=next]',form).hidden = step===2;
      $('#creator-submit').hidden = step !== 2;
      $('#creator-submit').disabled = !!$('[name=promise]:not(:checked)',form);
    }
    function collect() {
      const values = new FormData(form);
      const d = Object.fromEntries(['name','summary','author','description','version','minVersion','log','license','content','example','output','credential'].map(k=>[k,fields[k].value]));
      d.type = fields.type.value; d.tags = values.getAll('tags'); d.perms = values.getAll('perms');
      d.purposes = Object.fromEntries(Object.keys(data.permissions).map(p=>[p,fields['purpose-'+p].value]));
      d.deps = values.getAll('deps').map(id=>({id,min:data.resources.find(x=>x.id===id).version}));
      d.tools = fields.tools.value.trim().split('\n').filter(Boolean).map(line=>{
        const [name,effect,description] = line.split('|').map(s=>s.trim()); return { name,effect,description };
      });
      return { id:old?.id || '', step, data:d };
    }
    function save() {
      update();
      try {
        const raw = JSON.stringify(collect());
        if (/sk-[a-z\d_-]{12,}|Bearer\s+[\w.-]{8,}|(?:api[_-]?key|token|密钥|令牌)\s*[:=]\s*\S{5,}/i.test(raw)) {
          $('#draft-status').textContent = '发现疑似密钥，已暂停保存。请删除后再试。'; return;
        }
        localStorage.setItem(key,raw); $('#draft-status').textContent = '草稿已保存在当前浏览器 · 请勿填写密钥';
      } catch (_) { $('#draft-status').textContent = '浏览器不允许保存草稿，请不要关闭窗口。'; }
    }
    form.oninput = save;
    $('[data-act=prev]',form).onclick = () => { step--; save(); };
    $('[data-act=next]',form).onclick = () => {
      for (const el of $$('input,textarea',sets[step])) if (!el.reportValidity()) return;
      const n = $$('[name=tags]:checked',form).length;
      if (!n || n>5) { $('#creator-warning').textContent='请选 1–5 个场景标签。'; return; }
      $('#creator-warning').textContent=''; step++; save(); $('#market-panel').scrollTop = 0;
    };
    form.onsubmit = e => {
      e.preventDefault(); if (step !== 2) return;
      apply({ ...collect(), action:'submit', promises:$$('[name=promise]',form).map(x=>x.checked) },'已提交本机审核。',()=>{
        try { localStorage.removeItem(key); } catch (_) {}
        const create = $('[data-act=create]');
        if (create) create.textContent = '新建资源';
      });
    };
    update();
  }
  function moderation(ctx, draft) {
    const { data, dialog, apply } = ctx, r = draft.data;
    dialog('人工审核 · ' + r.name, `<p>${esc(r.author)} · ${data.types[r.type]} · ${esc(r.version)} · ≥ ${esc(r.minVersion)} · ${esc(r.license)}</p>
      <p>${esc(r.summary)}</p><p>${esc(r.description)}</p><p>指令 / 说明：${esc(r.content)}</p><p>示例：${esc(r.example)} → ${esc(r.output)}</p>
      <p>版本日志：${esc(r.log)} · ${esc(r.tags.join(' / '))}</p>
      <p>权限：${r.perms.map(p=>`${data.permissions[p][0]} · ${esc(r.purposes[p])}`).join('；') || '无'}</p>
      <p>依赖：${r.deps.map(d=>`${esc(data.resources.find(x=>x.id===d.id)?.name || d.id)} ≥ ${esc(d.min)}`).join('、') || '无'}</p>
      ${r.tools.map(t=>`<p>${esc(t.name)} · ${t.effect} · ${esc(t.description)}</p>`).join('')}${esc(r.credential)}
      <form id="review-form">${data.review.checklist.map(text=>`<label><input type="checkbox"> ${text}</label>`).join('')}
      <label>常用驳回理由<select id="review-template">
        <option value="">选择后可补充说明</option>
        <option>请补充适用人群、使用限制和可核对的输入输出示例。</option>
        <option>请移除不必要的权限，逐项说明保留权限的用途和数据去向。</option>
        <option>请核对最低版本和依赖，补充连接配置步骤，不要提供真实凭据。</option>
        <option>请补充许可来源和人工审批说明，删除可能误导用户的承诺。</option>
      </select></label>
      <label>判定条款、字段及修改建议<textarea name="reason" required minlength="3" maxlength="500"></textarea></label>
      <div class="mk-actions"><button class="btn ghost" value="reject">驳回修改</button><button class="btn" value="accept">通过并上架</button></div></form>`);
    $('#review-template').onchange = e => {
      const field = $('#review-form textarea');
      field.value = [field.value.trim(), e.target.value].filter(Boolean).join('\n').slice(0,field.maxLength);
      e.target.value = ''; field.focus();
    };
    $('#review-form').onsubmit = e => {
      e.preventDefault();
      apply({ action:'review', id:r.id, approve:e.submitter.value === 'accept', reason:e.target.elements.reason.value,
        checks:$$('input',e.target).map(c=>c.checked) },'审核结果已记录。');
    };
  }
  function render(ctx) {
    const { data, page, button, apply, stamp } = ctx;
    const review = page==='review', saved=readDraft();
    const drafts = data.drafts.filter(d=>!review || d.status==='pending');
    $('#market-content').innerHTML = `<h2>${review?'待审核资源':'我的发布'}</h2>
      <p class="mk-tip">${review?'只处理本机提交的资源。每次判定均记录条款、审核人和时间。':'只向本机目录提交。需人工审核后才会出现在发现页，不会上传到公共平台。'}</p>
      ${review?'':button('create',saved && !saved.id?'继续编辑草稿':'新建资源','')}
      ${drafts.map((d,i)=>`<div class="mk-record"><strong>${esc(d.data.name)} · ${esc(d.data.version)} · ${statuses[d.status]}</strong><p>${stamp(d.time)} ${esc(d.reason)}</p>
        ${review || d.status !== 'pending' ? button('edit',review?'开始审核':d.status==='listed'?'更新版本':'编辑重提','ghost',`data-index="${i}"`):''}
        ${!review && d.status==='listed'?button('withdraw','主动下架','ghost',`data-index="${i}"`):''}</div>`).join('') || '<p class="mk-tip">暂无记录</p>'}
      ${review?`<h2>举报队列</h2>${data.review.reports.filter(x=>!x.resolution).map(r=>`<div class="mk-record">${esc(data.resources.find(s=>s.id===r.id)?.name || r.id)} · ${esc(r.category)}<p>${esc(r.text)}</p>${button('resolve','未发现违规','ghost',`data-ticket="${r.ticket}"`)}${button('block','严重违规，停止调用并下架','ghost',`data-ticket="${r.ticket}"`)}</div>`).join('')||'暂无'}
      <h2>本机需求</h2>${data.review.requests.map(r=>`<p>${stamp(r.time)} · ${esc(r.text)}</p>`).join('') || '暂无'}
      <h2>审核记录</h2>${data.review.audit.map(a=>`<p>${stamp(a.time)} · ${esc(a.actor)} · ${esc(a.id)} · ${statuses[a.status]} · ${esc(a.reason)}</p>`).join('') || '暂无'}`:''}`;
    for (const b of $$('[data-act]',$('#market-content'))) b.onclick=()=>{
      const a=b.dataset.act, d=drafts[b.dataset.index];
      if (a==='create') return edit(ctx);
      if (a==='edit') return review ? moderation(ctx,d) : edit(ctx,d);
      const reason = prompt('请填写处理原因（至少 3 个字）：');
      if (!reason) return;
      if (a==='withdraw') return apply({ action:a, id:d.id, reason },'已主动下架。');
      apply({ action:'resolve', ticket:b.dataset.ticket, blocked:a==='block', reason },'举报已处理。');
    };
  }
  return { render };
})();
