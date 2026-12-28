'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const icon = (id) => `<svg class="icon" aria-hidden="true"><use href="/icons.svg#${esc(id)}"/></svg>`;

const state = {
  models: [], model: { preset: 'mock' }, runs: [], currentRun: null, currentThread: null, drawer: null, busy: false,
  activeSection: 'chat', marketScene: null,
  detailCache: {},
  planBusy: false,
  ttWeek: null,
  ttEditing: null,
  dealsType: '全部',
  dealsData: null,
  dealsBusy: false,
  cxData: null,
  cxEditCourse: null,
  cxEditAssignment: null,
};

/**
 * 工具箱版块的导航定义（前端静态定义，保证入口始终存在）。
 * 通用 Agent 对话是默认主视图（id 'chat'），不在此列；
 * 「回复建议」是对话内的回复工作流模式，不再是独立版块入口。
 */
const NAV_SECTIONS = [
  { id: 'timetable', name: '课程表' },
  { id: 'chaoxing', name: '作业清单' },
  { id: 'market', name: '资源市场' },
  { id: 'course_auto', name: '刷课' },
  { id: 'homework', name: '实验报告' },
  { id: 'project_lab', name: '毕设 / 竞赛' },
  { id: 'deals', name: '找羊毛' },
];

/** 拥有方案工作台、没有对话功能的版块 id。 */
const WORKBENCH_IDS = ['course_auto', 'homework', 'project_lab'];

// 会话 token：由后端在首页注入，随每个 API 请求发送，抵御 DNS rebinding / 跨站伪造。
const SESSION_TOKEN = document.querySelector('meta[name="moyu-token"]')?.content || '';
async function api(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {}, SESSION_TOKEN ? { 'X-Moyu-Token': SESSION_TOKEN } : {});
  const r = await fetch(path, { ...opts, headers });
  if (!r.ok) {
    const payload = await r.json().catch(() => ({}));
    const err = new Error(payload.error || 'HTTP ' + r.status);
    err.code = payload.code; err.payload = payload; err.status = r.status;
    throw err;
  }
  return r.json();
}
const get = (p) => api(p);
const post = (p, b) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

// ---------- 平级版块导航与视图切换 ----------
function renderNav() {
  const nav = $('#section-nav');
  const campus = $('#campus-nav');
  campus.replaceChildren($('#today-line'));
  nav.replaceChildren();
  [...NAV_SECTIONS, ...Market.shortcuts()].forEach((s) => {
    const item = el('button', 'nav-item' + (state.activeSection === s.id ? ' active' : ''));
    item.innerHTML = `${icon(s.launch ? 'box' : s.id)}<span>${esc(s.name)}</span>`;
    item.title = s.id === 'chaoxing' ? '学习通课程与本地作业清单' : `打开${s.name}`;
    item.setAttribute('aria-label', `打开${s.name}`);
    if (state.activeSection === s.id) item.setAttribute('aria-current', 'page');
    item.onclick = () => { closeSidebar(); if (s.launch) s.launch(); else switchSection(s.id); };
    (['timetable', 'chaoxing'].includes(s.id) ? campus : nav).appendChild(item);
  });
}

function getSectionById(id) {
  return state.detailCache[id] || NAV_SECTIONS.find((x) => x.id === id) || {};
}

async function getSectionDetail(id) {
  if (state.detailCache[id]) return state.detailCache[id];
  const detail = await get('/api/sections/' + encodeURIComponent(id));
  state.detailCache[id] = detail;
  return detail;
}

/** 从 URL hash 解析版块 id，便于平级版块深链与独立验证。 */
function sectionFromHash() {
  const raw = (location.hash || '').replace(/^#/, '');
  let id = raw.startsWith('section=') ? raw.slice('section='.length) : raw;
  if (id === 'jev_reply') id = 'chat'; // 旧深链兼容：回复建议已并入对话模式切换
  return id === 'chat' || NAV_SECTIONS.some((s) => s.id === id) ? id : null;
}

async function switchSection(id) {
  if (id !== 'chat' && !NAV_SECTIONS.some((s) => s.id === id)) return;
  if (id !== 'chat') Composer.stopVoice();
  state.activeSection = id;
  if (sectionFromHash() !== id) history.replaceState(null, '', '#' + id);
  renderNav();
  renderRuns();
  $('#chat-title').hidden = id !== 'chat';
  $('#market-view').hidden = id !== 'market';
  $('#back-chat').hidden = id === 'chat';
  refreshMonitors();

  const isWorkbench = WORKBENCH_IDS.includes(id);
  const isTimetable = id === 'timetable';
  const isDeals = id === 'deals';
  const isChaoxing = id === 'chaoxing';
  $('#chat-view').hidden = id !== 'chat';
  $('#workbench-view').hidden = !isWorkbench;
  $('#timetable-view').hidden = !isTimetable;
  $('#deals-view').hidden = !isDeals;
  $('#chaoxing-view').hidden = !isChaoxing;
  if (id === 'market') return Market.open();
  if (isTimetable) return renderTimetable();
  if (isDeals) return renderDeals();
  if (isChaoxing) return renderChaoxing();
  if (!isWorkbench) { if (id === 'chat') Campus.refresh(); return; }

  const wb = $('#workbench-view');
  wb.innerHTML = '<div class="wb-loading muted">加载版块方案…</div>';
  try {
    const section = await getSectionDetail(id);
    // 快速连续切换时，丢弃过期响应，避免旧版块覆盖新版块。
    if (state.activeSection !== id) return;
    renderWorkbench(section);
  } catch (e) {
    if (state.activeSection === id) wb.innerHTML = `<div class="warnbox">加载失败：${esc(e.message)}</div>`;
  }
}

// ---------- 方案工作台 ----------
/** 刷课真实执行卡片（P1）：仅在 course_auto 版块注入 */
function courseRunnerHtml() {
  return `
      <section class="wb-card" id="course-runner">
        <h3>刷课执行台 <span class="badge" id="course-mode">检测中…</span></h3>
        <div class="note">边界：<b>只推进度，不改成绩、不产证书</b>；自动答题默认关闭；遇验证码立即暂停转人工。</div>
        <div class="plan-controls" style="margin-top:12px">
          <input id="course-url" class="plan-input" type="text" placeholder="课程页地址（支持超星/智慧树/职教云/智慧职教/中国大学MOOC）" />
          <input id="course-total" class="head-input" type="number" min="1" max="10000" value="10" title="章节总数（演示用）" style="width:88px" aria-label="章节总数" />
          <button class="btn" id="course-create">创建会话</button>
        </div>
        <div id="course-panel" style="display:none">
          <div style="display:flex;justify-content:space-between;align-items:center;margin:10px 0 6px;gap:12px">
            <span class="muted small" id="course-status">—</span>
            <span class="badge" id="course-progress-text">0 / 0</span>
          </div>
          <div class="course-bar"><div class="course-bar-fill" id="course-bar-fill"></div></div>
          <div class="plan-controls" style="margin-top:12px;flex-wrap:wrap">
            <button class="btn ghost" id="course-tick">推进一章</button>
            <button class="btn ghost" id="course-pause">暂停 / 恢复</button>
            <button class="btn ghost" id="course-resume" style="display:none">人工已处理 · 继续</button>
            <button class="btn ghost" id="course-eval">独立核验</button>
          </div>
          <div id="course-result" class="plan-result" style="margin-top:10px"></div>
        </div>
        <div id="course-hint" class="muted small" style="margin-top:10px">当前为离线模拟后端；接入真实浏览器需本地 OCS bridge（见 README）。</div>
      </section>`;
}

/** 竞赛执行台（P3）：证据驱动 Claim + 独立审计 + 两道门禁 */
function projectRunnerHtml() {
  return `
      <section class="wb-card" id="proj-runner">
        <h3>竞赛执行台 <span class="badge" id="proj-mode">证据驱动 · 模拟</span></h3>
        <div class="note">反幻觉：<b>结论须有证据，数字须冻结，引用须有来源；证据不足判 INCONCLUSIVE</b>。生成须授权、提交须采用确认（U2）。</div>
        <div class="plan-controls" style="margin-top:12px;flex-wrap:wrap">
          <input id="proj-topic" class="plan-input" type="text" placeholder="赛题 / 研究主题" />
          <input id="proj-auth" class="head-input" type="text" placeholder="生成前授权 token" style="width:170px" aria-label="生成前授权token" />
          <button class="btn" id="proj-create">立题</button>
        </div>
        <div id="proj-panel" style="display:none">
          <div style="display:flex;justify-content:space-between;align-items:center;margin:10px 0 6px">
            <span class="muted small" id="proj-status">—</span>
            <span class="badge" id="proj-stage">—</span>
          </div>
          <div class="plan-controls" style="margin-top:6px;flex-wrap:wrap">
            <input id="proj-claim" class="plan-input" type="text" placeholder="结论文本（如：模型准确率提升 10%）" />
            <input id="proj-evidence" class="head-input" type="text" placeholder="证据id,逗号分隔" style="width:150px" aria-label="证据id" />
            <label class="auto-approve"><input type="checkbox" id="proj-adopt" /> 生成后已确认采用</label>
            <button class="btn ghost" id="proj-advance">推进阶段</button>
            <button class="btn ghost" id="proj-eval">独立审计</button>
          </div>
          <div id="proj-result" class="plan-result" style="margin-top:10px"></div>
        </div>
        <div class="muted small" style="margin-top:10px">mock 后端证据链为模拟，独立审计最多判 INCONCLUSIVE；方法借鉴 MIT 许可项目，自研实现。</div>
      </section>`;
}
function bindProjectRunner() {
  const runner = $('#proj-runner');
  if (!runner || state.projBound) return;
  state.projBound = true;
  let sid = null;
  const setResult = (html) => { const r = $('#proj-result'); if (r) r.innerHTML = html; };
  const render = (s) => {
    if (!s) return;
    sid = s.sessionId;
    $('#proj-panel').style.display = '';
    $('#proj-status').textContent = ({ running: '进行中', blocked: '门控阻断', done: '已完成' })[s.status] || s.status;
    $('#proj-stage').textContent = s.stage;
  };
  $('#proj-create').onclick = async () => {
    const topic = $('#proj-topic').value.trim();
    const genAuthToken = $('#proj-auth').value.trim();
    if (!topic || !genAuthToken) { setResult('<div class="warnbox">请填赛题与生成前授权 token（U2 门禁）</div>'); return; }
    try { render(await post('/api/project/create', { topic, genAuthToken })); setResult('<div class="muted small">已立题，进入证据驱动流程。</div>'); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#proj-advance').onclick = async () => {
    if (!sid) return setResult('<div class="warnbox">请先立题</div>');
    const claim = $('#proj-claim').value.trim();
    const ev = $('#proj-evidence').value.split(',').map((x) => x.trim()).filter(Boolean);
    const body = {
      sources: ['paperA', 'paperB'], results: ['result-1'],
      claims: claim ? [{ claim, evidence: ev, numbers: ['0.82'] }] : [],
      numbers: [{ value: '0.82', sourceId: 'result-1' }],
      citations: [{ text: '文献A', sourceId: 'src-1' }],
      adopt: $('#proj-adopt').checked,
    };
    try { render(await post('/api/project/' + encodeURIComponent(sid) + '/advance', body)); setResult('<div class="muted small">已推进阶段。</div>'); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#proj-eval').onclick = async () => {
    if (!sid) return setResult('<div class="warnbox">请先立题</div>');
    try {
      const v = await post('/api/project/' + encodeURIComponent(sid) + '/eval', {});
      const badge = v.verdict === 'PASS' ? 'ok' : v.verdict === 'FAIL' ? 'err' : 'warn';
      const claims = (v.claimVerdicts || []).map((c) => `<div class="trace-row"><span class="n">#${c.index}</span><span>${esc(String(c.claim).slice(0, 30))}</span><span class="badge ${c.verdict === 'PASS' ? 'ok' : c.verdict === 'FAIL' ? 'err' : 'warn'}">${c.verdict}</span></div>`).join('');
      setResult(`<div class="note"><span class="badge ${badge}">独立审计: ${esc(v.verdict)}</span></div>${claims}` +
        (v.failures || []).map((f) => `<div class="warnbox">${esc(f)}</div>`).join(''));
    } catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
}

/** 作业执行台（P2）：notebook SOP + 两道询问门禁 */
function homeworkRunnerHtml() {
  return `
      <section class="wb-card" id="hw-runner">
        <h3>作业执行台 <span class="badge" id="hw-mode">母版 SOP · 模拟</span></h3>
        <div class="note">边界：<b>不代写、不伪造数据</b>；骨架生成需「生成前询问」授权，报告交付需「生成后采用」确认；结论须可追溯到单元输出。</div>
        <div class="plan-controls" style="margin-top:12px;flex-wrap:wrap">
          <input id="hw-title" class="plan-input" type="text" placeholder="作业题目" />
          <input id="hw-auth" class="head-input" type="text" placeholder="生成前授权 token" title="U2 生成前询问签发的授权 token" style="width:170px" aria-label="生成前授权token" />
          <button class="btn" id="hw-create">生成骨架</button>
        </div>
        <div id="hw-panel" style="display:none">
          <div style="display:flex;justify-content:space-between;align-items:center;margin:10px 0 6px">
            <span class="muted small" id="hw-status">—</span>
            <span class="badge" id="hw-stage">—</span>
          </div>
          <div class="plan-controls" style="margin-top:6px;flex-wrap:wrap">
            <button class="btn ghost" id="hw-advance">推进 SOP 一步</button>
            <label class="auto-approve"><input type="checkbox" id="hw-adopt" /> 生成后已确认采用</label>
            <button class="btn ghost" id="hw-eval">独立核验</button>
          </div>
          <div id="hw-result" class="plan-result" style="margin-top:10px"></div>
        </div>
        <div id="hw-hint" class="muted small" style="margin-top:10px">mock 后端产物为模拟，独立核验最多判 INCONCLUSIVE。</div>
      </section>`;
}
function bindHomeworkRunner() {
  const runner = $('#hw-runner');
  if (!runner || state.hwBound) return;
  state.hwBound = true;
  let sid = null;
  const setResult = (html) => { const r = $('#hw-result'); if (r) r.innerHTML = html; };
  const render = (s) => {
    if (!s) return;
    sid = s.sessionId;
    $('#hw-panel').style.display = '';
    $('#hw-status').textContent = ({ running: '进行中', blocked: '门禁阻断', done: '已完成' })[s.status] || s.status;
    $('#hw-stage').textContent = s.stage;
  };
  $('#hw-create').onclick = async () => {
    const title = $('#hw-title').value.trim();
    const genAuthToken = $('#hw-auth').value.trim();
    if (!title || !genAuthToken) { setResult('<div class="warnbox">请填题目与生成前授权 token（U2 门禁）</div>'); return; }
    try { render(await post('/api/homework/create', { title, genAuthToken })); setResult('<div class="muted small">骨架已生成，从 check 阶段开始推进。</div>'); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#hw-advance').onclick = async () => {
    if (!sid) return setResult('<div class="warnbox">请先生成骨架</div>');
    const body = { profile: { name: '匿名' }, claims: [{ claim: '示例结论', outputId: 'cell-3-out-1' }], adopt: $('#hw-adopt').checked };
    try { render(await post('/api/homework/' + encodeURIComponent(sid) + '/advance', body)); setResult('<div class="muted small">已推进一步。</div>'); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#hw-eval').onclick = async () => {
    if (!sid) return setResult('<div class="warnbox">请先生成骨架</div>');
    try {
      const v = await post('/api/homework/' + encodeURIComponent(sid) + '/eval', {});
      const badge = v.verdict === 'PASS' ? 'ok' : v.verdict === 'FAIL' ? 'err' : 'warn';
      setResult(`<div class="note"><span class="badge ${badge}">${esc(v.verdict)}</span></div>` +
        (v.failures || []).map((f) => `<div class="warnbox">${esc(f)}</div>`).join(''));
    } catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
}

/** 绑定刷课执行台事件 */
function bindCourseRunner() {
  const runner = $('#course-runner');
  if (!runner || state.courseBound) return;
  state.courseBound = true;
  let sid = null;
  const setResult = (html) => { const r = $('#course-result'); if (r) r.innerHTML = html; };
  const render = (s) => {
    if (!s) return;
    sid = s.sessionId;
    $('#course-panel').style.display = '';
    $('#course-mode').textContent = s.simulated ? '离线模拟' : '真实 bridge';
    $('#course-status').textContent = ({ running: '播放中', paused: '已暂停', done: '已完成', awaiting_human: '待人工处理验证码' })[s.status] || s.status;
    const p = s.progress || { current: 0, total: 0 };
    $('#course-progress-text').textContent = `${p.current} / ${p.total}`;
    $('#course-bar-fill').style.width = (p.total ? Math.round(p.current / p.total * 100) : 0) + '%';
    $('#course-resume').style.display = s.status === 'awaiting_human' ? '' : 'none';
  };
  get('/api/course/meta').then((m) => {
    const hint = $('#course-hint');
    if (hint) hint.textContent = m.defaultBackend === 'bridge'
      ? `真实 bridge 模式 · ${m.platforms.length} 个平台 · 答题默认关`
      : `离线模拟后端 · ${m.platforms.length} 个平台 · 进度为模拟值，独立核验会判 INCONCLUSIVE`;
  }).catch(() => {});
  $('#course-create').onclick = async () => {
    const url = $('#course-url').value.trim();
    const total = Number($('#course-total').value) || 10;
    if (!url) { setResult('<div class="warnbox">请填写课程页地址</div>'); return; }
    try { render(await post('/api/course/create', { url, total })); setResult('<div class="muted small">会话已创建，可推进章节。</div>'); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#course-tick').onclick = async () => {
    if (!sid) return setResult('<div class="warnbox">请先创建会话</div>');
    try { render(await post('/api/course/' + encodeURIComponent(sid) + '/tick', { steps: 1 })); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#course-pause').onclick = async () => {
    if (!sid) return;
    try { render(await post('/api/course/' + encodeURIComponent(sid) + '/pause', {})); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#course-resume').onclick = async () => {
    if (!sid) return;
    try { render(await post('/api/course/' + encodeURIComponent(sid) + '/resume', {})); }
    catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
  $('#course-eval').onclick = async () => {
    if (!sid) return setResult('<div class="warnbox">请先创建会话</div>');
    try {
      const v = await post('/api/course/' + encodeURIComponent(sid) + '/eval', {});
      const badge = v.verdict === 'PASS' ? 'ok' : v.verdict === 'FAIL' ? 'err' : 'warn';
      setResult(`<div class="note"><span class="badge ${badge}">${esc(v.verdict)}</span></div>` +
        (v.failures || []).map((f) => `<div class="warnbox">${esc(f)}</div>`).join(''));
    } catch (e) { setResult(`<div class="warnbox">${esc(e.message)}</div>`); }
  };
}

function renderWorkbench(s) {
  const wb = $('#workbench-view');
  state.courseBound = false; state.hwBound = false; state.projBound = false; // innerHTML 重建后需重新绑定
  const meta = NAV_SECTIONS.find((x) => x.id === s.id) || {};
  const io = s.io || { input: [], output: [], boundary: '' };
  const projects = s.projects || [];
  const statusCls = s.status === 'active' ? ' ok' : '';

  wb.innerHTML = `
    <div class="wb-head">
      <div class="wb-icon">${icon(s.id)}</div>
      <div class="wb-titles">
        <div class="wb-name">${esc(s.name || meta.name || s.id)} <span class="badge">${esc(s.priority || '')}</span> <span class="badge${statusCls}">${esc(s.status || '')}</span></div>
        <div class="wb-sub">方案工作台 · 核心目标 / 典型场景 / 所需能力 / 输入输出 / GitHub 选型 / 执行计划演示</div>
      </div>
    </div>
    <div class="wb-scroll">
      <section class="wb-card">
        <h3>核心目标</h3>
        <p class="wb-goal">${esc(s.goal || '')}</p>
        ${io.boundary ? `<div class="note">边界：${esc(io.boundary)}</div>` : ''}
        ${s.definitionNote ? `<div class="warnbox" style="margin-top:8px">${esc(s.definitionNote)}</div>` : ''}
      </section>
      <div class="wb-grid">
        <section class="wb-card">
          <h3>典型场景</h3>
          <ol class="clean">${(s.scenarios || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ol>
        </section>
        <section class="wb-card">
          <h3>所需能力</h3>
          <div class="tags">${(s.capabilities || []).map((x) => `<span class="tag">${esc(x)}</span>`).join('')}</div>
        </section>
      </div>
      <div class="wb-grid">
        <section class="wb-card">
          <h3>输入</h3>
          <ul class="clean">${(io.input || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
        </section>
        <section class="wb-card">
          <h3>输出</h3>
          <ul class="clean">${(io.output || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
        </section>
      </div>
      ${s.id === 'course_auto' ? courseRunnerHtml() : ''}
      ${s.id === 'homework' ? homeworkRunnerHtml() : ''}
      ${s.id === 'project_lab' ? projectRunnerHtml() : ''}
      <section class="wb-card">
        <h3>GitHub 选型</h3>
        <table class="wb-table">
          <thead><tr><th>角色</th><th>项目 / 选用理由</th><th>快照 / 许可</th></tr></thead>
          <tbody>${projects.map((p) => `<tr>
            <td>${esc(p.role)}</td>
            <td><code>${esc(p.repo)}</code><div class="muted small">${esc(p.why)}</div>${p.verify ? `<div class="muted small">核验：${esc(p.verify)}</div>` : ''}</td>
            <td class="small">${esc(p.stars || '—')}<br>${esc(p.license || '需核对')}</td>
          </tr>`).join('')}</tbody>
        </table>
        <div class="warnbox" style="margin-top:10px">星标数为不同来源快照，请以 GitHub 实时页为准。</div>
      </section>
      <section class="wb-card">
        <h3>生成执行计划 <span class="badge warn">方案演示 · 非真实执行</span></h3>
        <div class="plan-controls">
          <input id="plan-task" class="plan-input" type="text" placeholder="描述本次任务（仅用于生成演示计划）" />
          <button class="btn" id="plan-gen">生成计划</button>
        </div>
        <div id="plan-result" class="plan-result">
          <div class="muted">点击「生成计划」查看模拟命令链与审批门禁；不会执行任何真实操作，也不接触真实凭据。</div>
        </div>
      </section>
    </div>`;

  $('#plan-gen').onclick = generatePlan;
  $('#plan-task').onkeydown = (e) => { if (e.key === 'Enter') generatePlan(); };
  if (s.id === 'course_auto') bindCourseRunner();
  if (s.id === 'homework') bindHomeworkRunner();
  if (s.id === 'project_lab' && typeof bindProjectRunner === 'function') bindProjectRunner();
}

function planHtml(plan) {
  const steps = plan.steps || [];
  return `<div class="plan-meta">${esc(plan.planId)} · ${esc(plan.section)} · ${esc(plan.task)} · 审批门禁：${esc((plan.approvalGates || []).join(', ') || '无')}</div>
    <div class="plan-steps">${steps.map((st) => `<div class="plan-step${st.gate ? ' gate' : ''}">
      <span class="pn">${st.id}</span><code>${esc(st.cmd)}</code><span class="pd">${esc(st.desc)}</span>${st.gate ? '<span class="badge warn">门禁</span>' : ''}
    </div>`).join('')}</div>
    <div class="warnbox">${esc(plan.disclaimer || '方案演示，非真实执行。')}</div>`;
}

async function generatePlan() {
  if (state.planBusy) return;
  const box = $('#plan-result');
  const input = $('#plan-task');
  if (!box) return;
  state.planBusy = true;
  box.innerHTML = '<div class="muted">生成中…</div>';
  const section = getSectionById(state.activeSection);
  const task = (input ? input.value : '').trim();
  try {
    // 所有版块的计划统一由后端 buildPlan 生成（单一事实源）
    const plan = await post('/api/plan', { sectionId: section.id, task });
    box.innerHTML = planHtml(plan);
  } catch (e) {
    box.innerHTML = `<div class="warnbox">生成失败：${esc(e.message)}</div>`;
  } finally {
    state.planBusy = false;
  }
}

// ---------- 课程表（P4） ----------
// 独立周视图：不套"方案工作台"外壳，因为这是真实可用功能，不是方案卡片。
// 数据全部来自 /api/timetable，前端不保存课表副本（单一事实源）。
const TT = { data: null, request: 0, reminder: { started: false } };
const TT_WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const TT_WEEK_MAX = 30;
const TT_REMIND_KEY = 'moyu_tt_remind';
const TT_SENT_KEY = 'moyu_tt_sent';

/** 上课提醒：仅在用户显式开启且已授权通知时生效；本地判断，不上传任何数据。 */
async function ttTickReminders() {
  try { if (localStorage.getItem(TT_REMIND_KEY) !== '1') return; } catch (_) { return; }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  let d;
  try { d = await get('/api/timetable/digest'); } catch (_) { return; }
  const n = d.next;
  // 只提醒今天的下一节；跨天课程交给日历/次日首次打开
  if (!n || n.dayOffset !== 0 || n.startsInMin == null) return;
  let sent = [];
  try { sent = JSON.parse(localStorage.getItem(TT_SENT_KEY) || '[]'); } catch (_) { sent = []; }
  if (!Array.isArray(sent)) sent = [];
  if (!Array.isArray(sent)) sent = [];
  for (const th of [10, 1]) {
    // 轮询 60s，留 2 分钟窗口，避免定时器节流导致错过
    if (n.startsInMin > th || n.startsInMin < th - 2) continue;
    const key = `${n.courseId}|${d.date}|${n.startAt}|${th}`;
    if (sent.includes(key)) continue;
    sent.push(key);
    try { localStorage.setItem(TT_SENT_KEY, JSON.stringify(sent.slice(-50))); } catch (_) {}
    try {
      new Notification(`${n.name} ${th} 分钟后上课`, {
        body: `${n.startAt} · ${n.location || '地点未填'} · 第 ${n.startPeriod}-${n.endPeriod} 节`,
        tag: key,
      });
    } catch (_) {}
  }
}
function ttStartReminderTicker() {
  if (TT.reminder.started) return;
  TT.reminder.started = true;
  ttTickReminders();
  setInterval(ttTickReminders, 60000);
}

function ttHashHue(s) {
  let h = 0;
  for (const ch of String(s || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}
function ttFmtMin(n) {
  n = Math.max(0, Math.round(Number(n) || 0));
  if (n < 60) return `${n} 分钟`;
  const m = n % 60;
  return m ? `${Math.floor(n / 60)} 小时 ${m} 分` : `${Math.floor(n / 60)} 小时`;
}
function ttMonday(now = new Date()) {
  const d = new Date(now);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}
function ttIso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function renderTimetable({ week } = {}) {
  const box = $('#timetable-view');
  if (!box) return;
  const request = ++TT.request;
  if (week !== undefined) state.ttWeek = week;
  const q = new URLSearchParams();
  if (state.ttWeek) q.set('week', String(state.ttWeek));
  box.innerHTML = '<div class="wb-loading muted">加载课表…</div>';
  try {
    const data = await get('/api/timetable' + (q.toString() ? '?' + q.toString() : ''));
    if (request !== TT.request) return;
    TT.data = data;
  } catch (e) {
    if (request !== TT.request) return;
    box.innerHTML = `<div class="warnbox" style="margin:24px">课表加载失败：${esc(e.message)}</div>`;
    return;
  }
  if (state.activeSection !== 'timetable') return;
  if (TT.data.week) state.ttWeek = TT.data.week;
  paintTimetable();
}

function ttBannerHtml(v) {
  const out = [];
  if (!v.term) {
    out.push('<div class="warnbox">还没有设置学期。先填「开学日期（第 1 周周一）」与总周数，或先载入示例课表体验。</div>');
  } else if (v.currentWeek != null && v.currentWeek < 1) {
    out.push(`<div class="note">学期尚未开始（开学 ${esc(v.term.startDate)}），当前预览第 1 周。</div>`);
  } else if (v.currentWeek != null && v.currentWeek > v.term.totalWeeks) {
    out.push(`<div class="note">学期已结课（共 ${v.term.totalWeeks} 周），当前预览学期最后一周的课程安排。</div>`);
  }
  if (v.demo) out.push('<div class="note">当前是<b>示例课表</b>（demo），可随时「清空全部」后录入自己的课。</div>');
  if (v.conflicts && v.conflicts.length) {
    const list = v.conflicts.slice(0, 3).map((c) => `「${esc(c.aName)}」×「${esc(c.bName)}」${TT_WEEKDAYS[c.day - 1]} 第 ${c.sharedWeeks.join(',')} 周`);
    out.push(`<div class="warnbox">检测到 ${v.conflicts.length} 处时间冲突：${list.join('；')}${v.conflicts.length > 3 ? '…' : ''}。请删除或调整冲突课程。</div>`);
  }
  return out.join('');
}

function ttGridHtml(v) {
  const periods = v.periods || [];
  // 全部单元格显式定位：课程块也是显式 span，若空单元格靠自动排布会被课程块挤到错误列。
  let html = '<div class="tt-corner" style="grid-column:1;grid-row:1">节次</div>';
  v.days.forEach((d, di) => {
    const isToday = v.today && Number(v.today.weekday) === d.day && Number(v.week) === Number(v.currentWeek);
    html += `<div class="tt-dayhead${isToday ? ' today' : ''}" style="grid-column:${di + 2};grid-row:1"><b>${esc(d.name)}</b><span>${d.date ? esc(d.date.slice(5)) : '—'}</span></div>`;
  });
  periods.forEach((p, pi) => {
    const row = pi + 2;
    html += `<div class="tt-time" style="grid-column:1;grid-row:${row}"><b>${p.period}</b><span>${esc(p.start)}</span><span>${esc(p.end)}</span></div>`;
    v.days.forEach((d, di) => { html += `<div class="tt-cell" style="grid-column:${di + 2};grid-row:${row}"></div>`; });
  });
  v.days.forEach((d, di) => {
    d.courses.forEach((c) => {
      const span = Number(c.endPeriod) - Number(c.startPeriod) + 1;
      const hue = ttHashHue(c.name);
      const meta = [c.location, `${c.startPeriod}-${c.endPeriod} 节`].filter(Boolean).join(' · ');
      html += `<div class="tt-course${c.conflict ? ' conflict' : ''}" data-id="${esc(c.id)}" style="grid-column:${di + 2};grid-row:${Number(c.startPeriod) + 1} / span ${span};--h:${hue}"
        title="${esc([c.name, c.teacher, c.location, `第 ${c.startPeriod}-${c.endPeriod} 节`, `周次 ${c.weeks}`].filter(Boolean).join(' · '))}">
        <button class="tt-del" data-id="${esc(c.id)}" title="删除这门课">×</button>
        <div class="tt-c-name">${esc(c.name)}</div>
        <div class="tt-c-meta">${esc(meta)}</div>
        <div class="tt-c-weeks">${esc(c.weeks)} 周</div>
      </div>`;
    });
  });
  return html;
}

function ttTodayHtml(t, totalCourses) {
  if (!t) return '<div class="muted">暂无</div>';
  const out = [];
  if (!totalCourses) {
    return '<div class="muted">课表为空：先设置学期并添加课程，或载入示例课表。</div>';
  }
  if (t.current) {
    out.push(`<div class="tt-now-card live">
      <div class="tt-now-top"><span class="badge ok">正在上课</span><span class="muted small">剩余 ${esc(ttFmtMin(t.current.remainingMin))}</span></div>
      <div class="tt-now-name">${esc(t.current.name)}</div>
      <div class="tt-now-meta">${esc([t.current.location, `第 ${t.current.startPeriod}-${t.current.endPeriod} 节`, `${t.current.startAt}-${t.current.endAt}`].filter(Boolean).join(' · '))}</div>
    </div>`);
  }
  if (t.next) {
    const n = t.next;
    const when = n.dayOffset === 0 || n.dayOffset === undefined ? `今天 ${n.startAt}` : `${n.dayName || ''} ${n.startAt}`;
    const inText = n.startsInMin != null ? ` · ${ttFmtMin(n.startsInMin)}后` : '';
    out.push(`<div class="tt-now-card">
      <div class="tt-now-top"><span class="badge">${n.dayOffset > 0 ? '下节课' : '接下来'}</span><span class="muted small">${esc(when)}${esc(inText)}</span></div>
      <div class="tt-now-name">${esc(n.name)}</div>
      <div class="tt-now-meta">${esc([n.location, `第 ${n.startPeriod}-${n.endPeriod} 节`].filter(Boolean).join(' · '))}</div>
    </div>`);
  }
  if (!t.current && !t.next) out.push('<div class="tt-empty-ok">今天没有课了，去摸鱼吧。</div>');
  if (t.courses && t.courses.length) {
    out.push(`<div class="tt-today-list">${t.courses.map((c) => `<div class="tt-today-row">
      <span class="p">${c.startPeriod}-${c.endPeriod}</span>
      <span class="n">${esc(c.name)}</span>
      <span class="l muted small">${esc(c.location || '')}</span>
    </div>`).join('')}</div>`);
  }
  return out.join('');
}

function ttFreeHtml(v) {
  if (!v.stats || !v.stats.courses) return '<div class="muted">课表为空，暂无有意义的空闲窗口。</div>';
  const slots = v.freeSlots || [];
  if (!slots.length) return '<div class="muted">本周没有连续 ≥2 节的空闲（按当前节次表计算）。</div>';
  return `<div class="tt-free-list">${slots.slice(0, 8).map((s) => `<div class="tt-free-row">
      <span class="d">${esc(s.dayName)}</span>
      <span class="p">第 ${s.startPeriod}-${s.endPeriod} 节</span>
      <span class="t muted small">${esc(s.from)}-${esc(s.to)}</span>
      <span class="badge">${s.periods} 节</span>
    </div>`).join('')}</div>
    <div class="muted small" style="margin-top:8px">仅按课表计算，不含通勤、作业与自习安排；${slots.length > 8 ? `共 ${slots.length} 段，仅显示前 8 段。` : ''}</div>`;
}

function paintTimetable() {
  const v = TT.data;
  const box = $('#timetable-view');
  if (!v || !box) return;
  const term = v.term;
  const weekNo = v.week;
  const isOtherWeek = v.currentWeek != null && Number(weekNo) !== Number(v.currentWeek);
  const weekBadge = !term
    ? '未设置学期'
    : `第 ${weekNo} 周${isOtherWeek && v.currentWeek >= 1 ? `（本周第 ${v.currentWeek} 周）` : ''}`;
  const termLine = term
    ? `${esc(term.name || '本学期')} · ${esc(term.startDate)} 开学 · 共 ${term.totalWeeks} 周 · ${v.periods.length} 节/天`
    : '未设置学期 · 先设置开学日期，或载入示例';
  const weeksDefault = term ? `1-${term.totalWeeks}` : '1-16';
  const dayOptions = v.days.map((d) => `<option value="${d.day}">${esc(d.name)}</option>`).join('');
  const periodOptions = v.periods.map((p) => `<option value="${p.period}">第 ${p.period} 节 · ${esc(p.start)}</option>`).join('');

  box.innerHTML = `
    <header class="tt-head">
      <div class="wb-titles">
        <div class="wb-name">课程表 <span class="badge">${esc(weekBadge)}</span>
          <span class="badge">${v.stats.weeklyPeriods} 节 / 本周</span>
          ${!v.stats.courses ? '<span class="badge">空课表</span>'
            : v.conflicts.length ? `<span class="badge err">${v.conflicts.length} 处冲突</span>`
              : '<span class="badge ok">无冲突</span>'}
        </div>
        <div class="wb-sub">${termLine}</div>
      </div>
      <div class="tt-actions">
        <button class="btn ghost" id="tt-image">${icon('scan')}截图导入</button>
        <button class="btn ghost tt-nav" id="tt-prev" title="上一周" ${weekNo <= 1 ? 'disabled' : ''}>‹</button>
        <button class="btn ghost" id="tt-now">本周</button>
        <button class="btn ghost tt-nav" id="tt-next" title="下一周" ${weekNo >= TT_WEEK_MAX ? 'disabled' : ''}>›</button>
      </div>
    </header>
    <div class="tt-scroll">
      <div id="tt-banner">${ttBannerHtml(v)}</div>
      <section class="wb-card tt-card">
        <div class="tt-grid-wrap">
          <div class="tt-grid" style="grid-template-rows:30px repeat(${v.periods.length}, 56px)">${ttGridHtml(v)}</div>
        </div>
        <div class="tt-grid-hint muted small">课时块显示课程名与地点；点右上角 × 删除（需点两次确认）。第 ${weekNo} 周 · 单双周已按周次表达式过滤。</div>
      </section>
      <div class="wb-grid">
        <section class="wb-card">
          <h3>现在 / 下一节</h3>
          ${ttTodayHtml(v.today, v.stats.courses)}
          <div class="tt-remind-row">
            <button class="btn ghost" id="tt-remind">开启上课提醒</button>
            <span class="muted small" id="tt-remind-hint">上课前 10 分钟与 1 分钟各提醒一次；仅本地判断，不上传。</span>
          </div>
        </section>
        <section class="wb-card">
          <h3>摸鱼窗口 <span class="badge">连续 ≥2 节</span></h3>
          ${ttFreeHtml(v)}
        </section>
      </div>

      <section class="wb-card">
        <h3>添加课程</h3>
        <div class="tt-form">
          <label class="tt-field tt-span2">课程名称<input id="tt-name" class="plan-input" type="text" maxlength="60" placeholder="如：高等数学" /></label>
          <label class="tt-field">教师<input id="tt-teacher" class="plan-input" type="text" maxlength="40" placeholder="可选" /></label>
          <label class="tt-field">地点<input id="tt-loc" class="plan-input" type="text" maxlength="40" placeholder="如：教三-201" /></label>
          <label class="tt-field">星期<select id="tt-day" class="plan-input">${dayOptions}</select></label>
          <label class="tt-field">开始节次<select id="tt-start" class="plan-input">${periodOptions}</select></label>
          <label class="tt-field">结束节次<select id="tt-end" class="plan-input">${periodOptions}</select></label>
          <label class="tt-field">周次<input id="tt-weeks" class="plan-input" type="text" value="${esc(weeksDefault)}" placeholder="1-16 / 1-16单 / 2-16双" /></label>
          <div class="tt-form-actions tt-span2">
            <button class="btn" id="tt-add">添加</button>
            <button class="btn ghost" id="tt-cancel-edit" hidden>取消编辑</button>
            <label class="auto-approve"><input type="checkbox" id="tt-force" /> 冲突也强制保存（会标记）</label>
          </div>
        </div>
        <div id="tt-add-result" class="plan-result"></div>
      </section>

      <section class="wb-card">
        <h3>学期设置 <span class="badge">${term ? '已配置' : '待配置'}</span></h3>
        <div class="tt-form">
          <label class="tt-field tt-span2">学期名称<input id="tt-term-name" class="plan-input" type="text" maxlength="40" value="${esc(term ? term.name : '')}" placeholder="如：2026 秋季学期" /></label>
          <label class="tt-field">开学日期（第 1 周周一）<input id="tt-term-start" class="plan-input" type="date" value="${esc(term ? term.startDate : '')}" /></label>
          <label class="tt-field">总周数<input id="tt-term-weeks" class="plan-input" type="number" min="1" max="${TT_WEEK_MAX}" value="${term ? term.totalWeeks : 20}" /></label>
          <div class="tt-form-actions tt-span2">
            <button class="btn" id="tt-term-save">保存学期</button>
            <button class="btn ghost" id="tt-term-monday">以本周周一为第 1 周</button>
          </div>
        </div>
        <div id="tt-term-result" class="plan-result"></div>
      </section>

      <section class="wb-card">
        <h3>批量导入 · 自检 · 数据</h3>
        <div class="note">导入只接受本地 JSON（不登录教务系统、不爬取）。字段：<code>{"term":{...},"courses":[...]}</code>；单双周写在 <code>weeks</code> 里，如 <code>1-16单</code>。</div>
        <textarea id="tt-import-json" class="tt-textarea" rows="7" spellcheck="false" placeholder='{"term":{"name":"2026 秋","startDate":"2026-09-07","totalWeeks":20},"courses":[{"name":"高等数学","teacher":"张老师","location":"教三-201","day":1,"startPeriod":1,"endPeriod":2,"weeks":"1-16"}]}'></textarea>
        <div class="tt-form-actions">
          <button class="btn ghost" id="tt-import-fill">填入当前课表</button>
          <button class="btn ghost" id="tt-import-preview">预览校验</button>
          <button class="btn" id="tt-import-replace">覆盖导入</button>
          <button class="btn ghost" id="tt-import-merge">合并导入</button>
          <button class="btn ghost" id="tt-eval">独立自检</button>
        </div>
        <div id="tt-import-result" class="plan-result"></div>
        <div class="tt-divider"></div>
        <div class="tt-subhead">从日历导入 <span class="badge">.ics · 不登录教务系统</span></div>
        <div class="muted small" style="margin-bottom:8px">在教务系统或手机日历里导出 .ics 后选择文件（或粘贴内容）。按当前作息表把时间换算成节次与周次，只读文件、不需要账号密码。</div>
        <div class="tt-form-actions" style="margin-top:0">
          <input type="file" id="tt-ics-file" class="tt-file" accept=".ics,text/calendar" aria-label="选择 ICS 日历文件" />
          <button class="btn ghost" id="tt-ics-preview">解析预览</button>
          <button class="btn" id="tt-ics-import">合并导入</button>
          <button class="btn ghost" id="tt-ics-export">导出 .ics（含上课提醒）</button>
        </div>
        <textarea id="tt-ics-text" class="tt-textarea" rows="5" spellcheck="false" placeholder="BEGIN:VCALENDAR&#10;VERSION:2.0&#10;...（也可以先选择 .ics 文件，自动填入）"></textarea>
        <div id="tt-ics-result" class="plan-result"></div>
        <div class="tt-form-actions" style="margin-top:14px">
          <button class="btn ghost" id="tt-demo">载入示例课表</button>
          <button class="btn ghost" id="tt-clear">清空全部课程</button>
        </div>
        <div id="tt-data-result" class="plan-result"></div>
      </section>
    </div>`;

  bindTimetable(v);
  Campus.refresh();
}

function ttSetResult(id, html) { const box = $(id); if (box) box.innerHTML = html; }

function bindTimetable(v) {
  const week = v.week;
  const weeksDefault = v.term ? `1-${v.term.totalWeeks}` : '1-16';
  $('#tt-image').onclick = () => CourseImage.open();
  $('#tt-prev').onclick = () => renderTimetable({ week: Math.max(1, week - 1) });
  $('#tt-next').onclick = () => renderTimetable({ week: Math.min(TT_WEEK_MAX, week + 1) });
  $('#tt-now').onclick = () => { state.ttWeek = null; renderTimetable(); };

  // 上课提醒开关：Notification 授权必须由用户手势触发
  const remindBtn = $('#tt-remind');
  const updateRemindUi = () => {
    if (!remindBtn) return;
    const supported = 'Notification' in window;
    const granted = supported && Notification.permission === 'granted';
    const enabled = granted && localStorage.getItem(TT_REMIND_KEY) === '1';
    remindBtn.textContent = !supported ? '浏览器不支持通知'
      : Notification.permission === 'denied' ? '通知已被拒绝'
        : enabled ? '提醒已开启（点击关闭）' : '开启上课提醒';
    remindBtn.classList.toggle('on', enabled);
    const hint = $('#tt-remind-hint');
    if (hint) {
      hint.textContent = !supported ? '当前浏览器不支持系统通知，可导出 .ics 到手机日历提醒。'
        : Notification.permission === 'denied' ? '通知被站点拒绝：在地址栏权限设置里改为「允许」后重试。'
          : enabled ? '已开启：上课前 10 分钟与 1 分钟各提醒一次（需保持页面打开）。'
            : '开启后会在上课前 10 分钟、1 分钟各提醒一次；仅本地判断，不上传。';
    }
  };
  if (remindBtn) {
    remindBtn.onclick = async () => {
      if (!('Notification' in window)) return updateRemindUi();
      if (localStorage.getItem(TT_REMIND_KEY) === '1') {
        localStorage.setItem(TT_REMIND_KEY, '0');
        return updateRemindUi();
      }
      let perm = Notification.permission;
      if (perm !== 'granted') perm = await Notification.requestPermission();
      if (perm === 'granted') {
        localStorage.setItem(TT_REMIND_KEY, '1');
        ttStartReminderTicker();
        ttTickReminders();
      }
      updateRemindUi();
    };
  }
  updateRemindUi();

  const resetTtForm = () => {
    state.ttEditing = null;
    $('#tt-name').value = ''; $('#tt-teacher').value = ''; $('#tt-loc').value = '';
    $('#tt-weeks').value = weeksDefault;
    $('#tt-force').checked = false;
    $('#tt-add').textContent = '添加';
    $('#tt-cancel-edit').hidden = true;
  };
  $('#tt-cancel-edit').onclick = () => { resetTtForm(); ttSetResult('#tt-add-result', '<div class="muted small">已取消编辑。</div>'); };

  // 点击课程块 → 填入表单进入编辑（删除按钮除外）
  $$('.tt-course').forEach((block) => {
    block.onclick = (e) => {
      if (e.target.closest('.tt-del')) return;
      const c = (v.courses || []).find((x) => x.id === block.dataset.id);
      if (!c) return;
      state.ttEditing = c.id;
      $('#tt-name').value = c.name;
      $('#tt-teacher').value = c.teacher || '';
      $('#tt-loc').value = c.location || '';
      $('#tt-day').value = String(c.day);
      $('#tt-start').value = String(c.startPeriod);
      $('#tt-end').value = String(c.endPeriod);
      $('#tt-weeks').value = c.weeks;
      $('#tt-force').checked = false;
      $('#tt-add').textContent = '保存修改';
      $('#tt-cancel-edit').hidden = false;
      ttSetResult('#tt-add-result', `<div class="muted small">正在编辑「${esc(c.name)}」，改完点「保存修改」。</div>`);
      const form = $('.tt-form');
      if (form) form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
  });

  // 删除课程：两段式确认（预览面板常禁用原生 confirm）
  $$('.tt-del').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      if (btn.dataset.confirm !== '1') {
        btn.dataset.confirm = '1'; btn.textContent = '?'; btn.classList.add('confirming');
        setTimeout(() => { if (btn.dataset.confirm === '1') { btn.dataset.confirm = ''; btn.textContent = '×'; btn.classList.remove('confirming'); } }, 2500);
        return;
      }
      try {
        await api('/api/timetable/courses/' + encodeURIComponent(btn.dataset.id), { method: 'DELETE' });
        renderTimetable({ week });
      } catch (err) { ttSetResult('#tt-add-result', `<div class="warnbox">${esc(err.message)}</div>`); }
    };
  });

  $('#tt-add').onclick = async () => {
    const body = {
      name: $('#tt-name').value.trim(),
      teacher: $('#tt-teacher').value.trim(),
      location: $('#tt-loc').value.trim(),
      day: Number($('#tt-day').value),
      startPeriod: Number($('#tt-start').value),
      endPeriod: Number($('#tt-end').value),
      weeks: $('#tt-weeks').value.trim(),
      force: $('#tt-force').checked,
    };
    const editing = state.ttEditing;
    try {
      const r = editing
        ? await api('/api/timetable/courses/' + encodeURIComponent(editing), {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        })
        : await post('/api/timetable/courses', body);
      state.ttEditing = null;
      await renderTimetable({ week });
      ttSetResult('#tt-add-result', `<div class="muted small">${editing ? '已更新' : '已添加'}「${esc(r.course.name)}」。${r.course.conflict ? '（已强制保存，存在冲突，建议调整）' : ''}</div>`);
    } catch (err) {
      const conflicts = err.payload && err.payload.conflicts;
      const detail = conflicts && conflicts.length
        ? '<div class="tt-conflict-list">' + conflicts.map((c) => `<div>· ${esc(c.name)}：${TT_WEEKDAYS[c.day - 1]} 第 ${c.startPeriod}-${c.endPeriod} 节（共享 ${c.sharedWeeks.length} 周）</div>`).join('') + '</div>'
        : '';
      ttSetResult('#tt-add-result', `<div class="warnbox">${esc(err.message)}${detail}</div>`);
    }
  };

  $('#tt-term-save').onclick = async () => {
    const body = {
      name: $('#tt-term-name').value.trim(),
      startDate: $('#tt-term-start').value,
      totalWeeks: Number($('#tt-term-weeks').value),
    };
    try {
      const r = await post('/api/timetable/term', body);
      state.ttWeek = null;
      await renderTimetable();
      const warn = (r.warnings || []).map((w) => `<div class="warnbox">${esc(w)}</div>`).join('');
      ttSetResult('#tt-term-result', `<div class="muted small">学期已保存。</div>${warn}`);
    } catch (err) { ttSetResult('#tt-term-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };
  $('#tt-term-monday').onclick = () => {
    $('#tt-term-start').value = ttIso(ttMonday());
    ttSetResult('#tt-term-result', '<div class="muted small">已填入本周周一；确认后点「保存学期」。</div>');
  };

  const readImport = () => {
    try { return JSON.parse($('#tt-import-json').value || '{}'); }
    catch (err) { ttSetResult('#tt-import-result', `<div class="warnbox">JSON 解析失败：${esc(err.message)}</div>`); return null; }
  };
  $('#tt-import-fill').onclick = () => {
    $('#tt-import-json').value = JSON.stringify({ term: v.term, courses: v.courses }, null, 2);
    ttSetResult('#tt-import-result', '<div class="muted small">已填入当前课表，可编辑后覆盖导入。</div>');
  };
  const showImport = (r) => {
    const errs = (r.errors || []).map((x) => `<div>· ${esc(x)}</div>`).join('');
    if (r.errors && r.errors.length) {
      ttSetResult('#tt-import-result', `<div class="warnbox">校验未通过：${errs}</div>`);
      return;
    }
    const rows = (r.preview || []).slice(0, 200).map((p) => `<div class="trace-row"><span class="n">#${p.index}</span><span>${esc(p.name)}</span><span class="muted small">${TT_WEEKDAYS[p.day - 1]} ${p.startPeriod}-${p.endPeriod} 节 · ${esc(p.weeks)} 周</span></div>`).join('');
    ttSetResult('#tt-import-result', `<div class="note">${r.dryRun ? '预览通过' : `已导入 ${r.imported} 门`}，当前共 ${r.total} 门。</div>${rows}`);
  };
  $('#tt-import-preview').onclick = async () => {
    const body = readImport(); if (!body) return;
    body.dryRun = true;
    try { showImport(await post('/api/timetable/import', body)); }
    catch (err) { ttSetResult('#tt-import-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };
  const doImport = async (mode) => {
    const body = readImport(); if (!body) return;
    body.mode = mode;
    try {
      const r = await post('/api/timetable/import', body);
      state.ttWeek = null;
      await renderTimetable();
      showImport(r);
    } catch (err) { ttSetResult('#tt-import-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };
  $('#tt-import-merge').onclick = () => doImport('merge');
  const replaceBtn = $('#tt-import-replace');
  replaceBtn.onclick = () => {
    if (v.courses.length && replaceBtn.dataset.confirm !== '1') {
      replaceBtn.dataset.confirm = '1'; replaceBtn.textContent = '确认覆盖？';
      setTimeout(() => { if (replaceBtn.dataset.confirm === '1') { replaceBtn.dataset.confirm = ''; replaceBtn.textContent = '覆盖导入'; } }, 3000);
      return;
    }
    replaceBtn.dataset.confirm = ''; replaceBtn.textContent = '覆盖导入';
    doImport('replace');
  };

  // ---------- ICS 日历导入 / 导出 ----------
  const showIcs = (r) => {
    const errs = (r.errors || []).map((x) => `<div>· ${esc(x)}</div>`).join('');
    if (r.errors && r.errors.length) {
      ttSetResult('#tt-ics-result', `<div class="warnbox">未通过：${errs}</div>`);
      return;
    }
    const rows = (r.preview || []).slice(0, 200).map((p) => `<div class="trace-row"><span class="n">#${p.index}</span><span>${esc(p.name)}</span><span class="muted small">${TT_WEEKDAYS[p.day - 1]} ${p.startPeriod}-${p.endPeriod} 节 · ${esc(p.weeks)} 周 · ${esc(p.location || '未填地点')}</span></div>`).join('');
    const warns = (r.warnings || []).slice(0, 6).map((w) => `<div class="muted small">· ${esc(w)}</div>`).join('');
    ttSetResult('#tt-ics-result', `<div class="note">解析到 ${r.parsedEvents} 个日程，${r.dryRun ? `可生成 ${r.preview.length} 门课程（预览，未写入）` : `已导入 ${r.imported} 门，当前共 ${r.total} 门`}。</div>${rows}${warns}`);
  };
  const previewIcs = async () => {
    const text = $('#tt-ics-text').value.trim();
    if (!text) { ttSetResult('#tt-ics-result', '<div class="warnbox">请选择 .ics 文件或粘贴内容</div>'); return; }
    try { showIcs(await post('/api/timetable/import/ics', { ics: text, dryRun: true, mode: 'merge' })); }
    catch (err) { ttSetResult('#tt-ics-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };
  $('#tt-ics-preview').onclick = previewIcs;
  $('#tt-ics-file').onchange = async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try {
      const text = await f.text();
      $('#tt-ics-text').value = text;
      ttSetResult('#tt-ics-result', `<div class="muted small">已读取 ${esc(f.name)}（${text.length} 字符），解析中…</div>`);
      await previewIcs();
    } catch (err) { ttSetResult('#tt-ics-result', `<div class="warnbox">读取文件失败：${esc(err.message)}</div>`); }
  };
  $('#tt-ics-import').onclick = async () => {
    const text = $('#tt-ics-text').value.trim();
    if (!text) { ttSetResult('#tt-ics-result', '<div class="warnbox">请选择 .ics 文件或粘贴内容</div>'); return; }
    try {
      const r = await post('/api/timetable/import/ics', { ics: text, mode: 'merge' });
      state.ttWeek = null;
      await renderTimetable();
      showIcs(r);
    } catch (err) { ttSetResult('#tt-ics-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };
  $('#tt-ics-export').onclick = async () => {
    try {
      const r = await fetch('/api/timetable/export.ics', { headers: SESSION_TOKEN ? { 'X-Moyu-Token': SESSION_TOKEN } : {} });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.error || 'HTTP ' + r.status);
      }
      const blob = await r.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'moyu-timetable.ics';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      ttSetResult('#tt-ics-result', '<div class="muted small">已导出 .ics：可导入手机/电脑日历，含上课前 10 分钟提醒。</div>');
    } catch (err) { ttSetResult('#tt-ics-result', `<div class="warnbox">导出失败：${esc(err.message)}</div>`); }
  };

  $('#tt-eval').onclick = async () => {
    try {
      const r = await post('/api/timetable/eval', {});
      const cls = r.verdict === 'PASS' ? 'ok' : r.verdict === 'FAIL' ? 'err' : 'warn';
      const fails = (r.failures || []).map((f) => `<div class="warnbox">${esc(f)}</div>`).join('');
      ttSetResult('#tt-import-result', `<div class="note"><span class="badge ${cls}">自检 ${esc(r.verdict)}</span> 课程 ${r.stats ? r.stats.courses : '—'} 门 · 冲突 ${r.stats ? r.stats.conflicts : '—'} 处</div>${fails}`);
    } catch (err) { ttSetResult('#tt-import-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };

  const demoBtn = $('#tt-demo');
  demoBtn.onclick = async () => {
    if (v.courses.length && demoBtn.dataset.confirm !== '1') {
      demoBtn.dataset.confirm = '1'; demoBtn.textContent = '确认替换为示例？';
      setTimeout(() => { if (demoBtn.dataset.confirm === '1') { demoBtn.dataset.confirm = ''; demoBtn.textContent = '载入示例课表'; } }, 3000);
      return;
    }
    demoBtn.dataset.confirm = ''; demoBtn.textContent = '载入示例课表';
    try {
      await post('/api/timetable/demo', { replace: true });
      state.ttWeek = null;
      renderTimetable();
    } catch (err) { ttSetResult('#tt-data-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };

  const clearBtn = $('#tt-clear');
  clearBtn.onclick = async () => {
    if (!v.courses.length) { ttSetResult('#tt-data-result', '<div class="muted small">课表已经是空的。</div>'); return; }
    if (clearBtn.dataset.confirm !== '1') {
      clearBtn.dataset.confirm = '1'; clearBtn.textContent = '确认清空？';
      setTimeout(() => { if (clearBtn.dataset.confirm === '1') { clearBtn.dataset.confirm = ''; clearBtn.textContent = '清空全部课程'; } }, 3000);
      return;
    }
    clearBtn.dataset.confirm = ''; clearBtn.textContent = '清空全部课程';
    try {
      const r = await api('/api/timetable/courses', { method: 'DELETE' });
      state.ttWeek = null;
      await renderTimetable();
      ttSetResult('#tt-data-result', `<div class="muted small">已清空 ${r.cleared} 门课程。</div>`);
    } catch (err) { ttSetResult('#tt-data-result', `<div class="warnbox">${esc(err.message)}</div>`); }
  };
}

// ---------- 界面偏好（模式 / 专家 / Skill 持久化，旧数据容错） ----------
const UI_PREFS_KEY = 'moyu.ui.prefs.v1';
function loadUiPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(UI_PREFS_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { mode: 'loop', expert: '', skills: [] };
    return {
      mode: raw.mode === 'workflow' ? 'workflow' : 'loop',
      expert: typeof raw.expert === 'string' ? raw.expert : '',
      skills: Array.isArray(raw.skills) ? raw.skills.filter((x) => typeof x === 'string') : [],
    };
  } catch (_) { return { mode: 'loop', expert: '', skills: [] }; }
}
function saveUiPrefs() {
  try {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify({
      mode: $('#agent-mode')?.value === 'workflow' ? 'workflow' : 'loop',
      expert: $('#agent-expert')?.value || '',
      skills: $$('.agent-skill').filter((c) => c.checked).map((c) => c.value),
    }));
  } catch (_) {}
}

// 新会话与首屏共用一套控件，选择示例只填入草稿，不启动任务。
const EXAMPLES = {
  workflow: [
    { icon: 'timetable', title: '约时间', caption: '回复小组会议邀请', text: '明天下午三点能一起讨论项目分工吗？' },
    { icon: 'chat', title: '日常沟通', caption: '回应同学的邀约', text: '周末要不要一起去图书馆复习？' },
    { icon: 'report', title: '进度反馈', caption: '回复项目进度询问', text: '上次讨论的实验结果整理好了吗？' },
  ],
};
function renderExamples(mode) {
  const box = $('#examples');
  box.replaceChildren();
  const intro = mode === 'loop' && state.model.preset === 'mock';
  $('#connect-intro').hidden = !intro;
  $('#disclaimer').hidden = intro;
  if (mode === 'loop') return Campus.quickActions(box);
  const examples = EXAMPLES[mode];
  for (const example of examples) {
    const b = el('button', 'example', `${icon(example.icon)}${esc(example.title)}`);
    b.type = 'button';
    b.title = example.caption;
    b.setAttribute('aria-description', example.caption);
    b.onclick = () => {
      const input = $('#input');
      input.value = example.text;
      input.dispatchEvent(new Event('input'));
      input.focus();
    };
    box.appendChild(b);
  }
}
const EXPERT_LABELS = { researcher: '调研', coder: '编码', reviewer: '审查', writer: '写作', 'math-modeler': '建模' };
function expertLabel(id) {
  return Object.hasOwn(EXPERT_LABELS, id) ? EXPERT_LABELS[id] : id;
}
function syncChoices(save = true) {
  // A deliberate change to expert or skills exits the desk; never persist a desk as a preference.
  if (save) state.marketScene = null;
  const expert = $('#agent-expert').value;
  $('#expert-name').textContent = $('#agent-expert').selectedOptions[0]?.textContent || '通用 Agent';
  $('#expert-control').classList.toggle('active', Boolean(expert));
  let n = 0;
  for (const c of $$('.agent-skill')) {
    c.closest('.skill-chip').classList.toggle('selected', c.checked);
    if (c.checked) n++;
  }
  $('#skills-count').textContent = String(n);
  $('#skills-count').hidden = !n;
  $('#skills-menu').classList.toggle('active', n > 0);
  syncToolSummary();
  if (save) saveUiPrefs();
}
// 收起工具菜单后仍提示当前启用的专家、技能或高级选项。
function syncToolSummary() {
  const badges = [];
  if ($('#agent-mode').value === 'loop') {
    if ($('#agent-expert').value) badges.push($('#expert-name').textContent);
    if (!$('#skills-count').hidden) badges.push(`${$('#skills-count').textContent} 项技能`);
  }
  if ($('#advanced-toggle').classList.contains('active')) badges.push('高级');
  const text = badges.join(' · ');
  $('#choice-summary').textContent = text;
  const trigger = $('.tool-trigger');
  trigger.title = '添加上下文或附件' + (text ? ' · 已启用：' + text : '');
  Composer.render();
}
function applyModeChrome() {
  const mode = $('#agent-mode').value;
  const loop = mode === 'loop';
  const real = $('#real-mode');
  if (loop) real.checked = false;
  $('#clipboard-control').hidden = $('#opt-planner').closest('label').hidden = loop;
  $('#advanced-toggle').classList.toggle('active', !!$('#advanced-panel label:not([hidden]) input:checked'));
  $('#clipboard-hint').hidden = !real.checked;
  $('#mode-name').textContent = loop ? '通用 Agent' : '回复工作流';
  $('#expert-control').hidden = $('#skills-menu').hidden = false;
  $('#auto-approve-wrap').hidden = loop;
  $('#input').placeholder = real.checked ? '请先复制对方消息，此处可留空…'
    : loop ? '今天帮你做些什么？ @ 添加上下文，/调用技能与指令' : '粘贴对方的消息，起草回复…';
  $('#disclaimer').textContent = real.checked ? '将读取并写回剪贴板，不会自动发送'
    : loop ? '写入文件和运行命令前，都会先请你确认' : '只起草回复，不自动发送。高风险内容交由你处理';
  syncToolSummary();
  renderExamples(mode);
}

// 桌面可折叠，手机用遮罩；隐藏的侧栏和被遮罩的页面不参与键盘导航。
const mobile = window.matchMedia('(max-width: 860px)');
function syncSidebar() {
  const visible = mobile.matches ? document.body.classList.contains('sidebar-open')
    : !document.body.classList.contains('sidebar-collapsed');
  $('#sidebar-toggle').setAttribute('aria-expanded', String(visible));
  $('#sidebar').inert = !visible;
  $('.stage').inert = mobile.matches && visible;
  $('#scrim').hidden = !(mobile.matches && visible);
}
function openSidebar() {
  if (mobile.matches) document.body.classList.add('sidebar-open');
  else document.body.classList.remove('sidebar-collapsed');
  syncSidebar();
  $('#sidebar-close').focus();
}
function closeSidebar() {
  const wasOpen = document.body.classList.contains('sidebar-open');
  document.body.classList.remove('sidebar-open');
  syncSidebar();
  if (wasOpen && mobile.matches) $('#sidebar-toggle').focus();
}
function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const toggle = $('#theme-toggle');
  toggle.title = dark ? '切换至浅色' : '切换至深色';
  toggle.setAttribute('aria-label', toggle.title);
}

// 模型选择与编辑分开：对话框内取消不影响发送，覆盖值不会串到其他服务。
const modelOverrides = new Map();
function modelLabel(m) {
  if (m.id === 'mock') return '本地模拟';
  if (m.id === 'custom') return '自定义模型';
  if (m.local) return '本地 Ollama';
  return m.label.split('（')[0];
}
function updateModelFields() {
  const m = state.models.find((item) => item.id === $('#model-select').value);
  if (!m) return;
  const custom = m.id === 'custom';
  const input = $('#model-id');
  const base = $('#base-url');
  $('#model-field').hidden = m.id === 'mock';
  $('#url-field').hidden = !custom;
  base.disabled = !custom;
  base.required = custom;
  input.required = custom;
  base.value = modelOverrides.get(m.id)?.baseUrl || '';
  input.value = modelOverrides.get(m.id)?.model || '';
  const local = state.localModels || [];
  input.placeholder = custom ? '填写服务端的模型 ID' : (m.local && local.length ? local[0] : m.model);
  $('#model-options').replaceChildren(...(m.local ? local : [m.model, ...m.alt]).filter(Boolean).map((name) => new Option(name, name)));
  let hint = m.keyReady ? '已配置服务端密钥。任务将发送到所选模型服务。' : `服务端未设置 ${m.env}，请配置后重启工作台。`;
  if (m.id === 'mock') {
    const ready = state.models.filter((item) => item.keyReady && item.env && item.id !== 'custom');
    const next = local.length ? `已检测到本机模型 ${local[0]}，选择「本地 Ollama」即可使用。`
      : ready.length ? `已配置密钥：${ready.map(modelLabel).join('、')}。请在上方选择模型服务。`
        : state.localHint ? '未检测到可用的 Ollama 模型或已配置密钥的内置云服务。请先启动本地模型，或在上方选择服务查看配置方法。'
          : '在上方选择模型服务可查看配置方法。';
    hint = '本地模拟按预设规则回复，不调用大模型。' + next;
  } else if (custom) hint = '请填写兼容接口的模型 ID 和地址，不要在地址中填写密钥。';
  else if (m.local) hint = state.localHint || '正在检查本机 Ollama…';
  $('#model-hint').textContent = hint + (m.id === 'mock' ? '' : ' 切换模型或地址不携带旧对话。测试连接会发送简短测试消息，可能消耗少量额度。');
  $('#model-test').hidden = $('#stream-label').hidden = m.id === 'mock';
  $('#model-test-result').textContent = '';
}
function bindModels() {
  const panel = $('#model-panel');
  const select = $('#model-select');
  select.replaceChildren(...state.models.map((m) => new Option(m.id === 'mock'
    ? '本地模拟（预设回复）'
    : modelLabel(m) + (m.id !== 'custom' && !m.keyReady ? ' · 未配置密钥' : ''), m.id)));
  select.onchange = () => { updateModelFields(); Composer.modelChoices(); };
  const draftSpec = () => {
    const m = state.models.find((item) => item.id === select.value);
    const model = $('#model-id').value.trim() || (m.local ? state.localModels?.[0] : undefined);
    const baseUrl = m.id === 'custom' ? $('#base-url').value.trim() : undefined;
    return { preset: m.id, baseUrl, model };
  };
  const testButton = $('#model-test');
  const feedback = $('#model-test-result');
  let testId = 0;
  $('#model-form').oninput = () => { testId++; feedback.textContent = ''; testButton.disabled = false; };
  panel.addEventListener('close', () => { testId++; testButton.disabled = false; });
  testButton.onclick = async () => {
    if (!$('#model-form').reportValidity()) return;
    const seq = ++testId;
    testButton.disabled = true;
    feedback.textContent = '正在发送测试消息…';
    try {
      const result = await post('/api/models/test', draftSpec());
      if (seq === testId) feedback.textContent = `连接成功 · ${result.model} · ${result.ms} ms`;
    } catch (error) { if (seq === testId) feedback.textContent = error.message; }
    finally { if (seq === testId) testButton.disabled = false; }
  };
  $('#model-toggle').onclick = () => {
    select.value = state.model.preset;
    $('#stream-setting').checked = state.stream !== false;
    select.onchange();
    Composer.openModels(panel);
    $('#model-choices [aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
  };
  $('#model-form').onsubmit = (event) => {
    event.preventDefault();
    const m = state.models.find((item) => item.id === select.value);
    const { model, baseUrl } = draftSpec();
    if (m.id === 'custom' && !model) { $('#model-id').focus(); return; }
    state.stream = $('#stream-setting').checked;
    state.model = { preset: m.id, baseUrl, model };
    modelOverrides.set(m.id, state.model);
    $('#mode-pill').textContent = model || modelLabel(m);
    $('#model-toggle').dataset.kind = m.id === 'mock' ? 'mock' : m.local ? 'local' : 'live';
    $('#model-toggle').title = m.id === 'mock' ? '本地预设回复，未调用大模型 · 点击切换模型'
      : `${modelLabel(m)} · ${model || m.model} · 点击配置`;
    renderExamples($('#agent-mode').value);
    panel.close();
  };
  // 本地探测慢或失败都不阻塞首屏，也不会覆盖正在编辑的输入框。
  get('/api/models/local').then((local) => {
    state.localModels = (local.models || []).map((m) => m.name);
    state.localHint = local.available
      ? (state.localModels.length ? `已安装：${state.localModels.join('、')}` : 'Ollama 已运行，尚未安装模型。')
      : '未检测到 Ollama，请先在本机启动服务。';
  }).catch(() => { state.localHint = '无法检测本地模型，请检查 Ollama 服务。'; }).finally(() => {
    if (!panel.open || !['mock', 'ollama'].includes(select.value)) return;
    const draft = $('#model-id').value;
    updateModelFields();
    $('#model-id').value = draft;
  });
}

// ---------- Loop 步骤卡 / 批准卡 ----------
function argsSummary(args) {
  if (!args || typeof args !== 'object' || !Object.keys(args).length) return '';
  let text;
  try { text = JSON.stringify(args); } catch (_) { text = String(args); }
  return text.length > 240 ? text.slice(0, 240) + '…' : text;
}
function stepCardHtml(st) {
  const args = argsSummary(st.args);
  const obs = st.observation ? String(st.observation) : '';
  return `<details class="step-card${st.ok ? '' : ' failed'}">
    <summary><span class="step-no">${esc(st.step)}</span><span class="step-tool">${esc(st.tool)}</span><span class="step-state ${st.ok ? 'ok' : 'err'}">${st.ok ? '完成' : '失败'}</span></summary>
    <div class="step-body">
      ${st.thought ? `<div class="step-row"><span class="step-k">思考</span><span>${esc(st.thought)}</span></div>` : ''}
      ${args ? `<div class="step-row"><span class="step-k">参数</span><code>${esc(args)}</code></div>` : ''}
      ${obs ? `<div class="step-row"><span class="step-k">观察</span><span class="step-obs">${esc(obs.slice(0, 2000))}${obs.length > 2000 ? '…' : ''}</span></div>` : ''}
    </div>
  </details>`;
}
function approvalCardHtml(pa) {
  const args = pa.args && Object.keys(pa.args).length ? JSON.stringify(pa.args, null, 2) : '';
  return `<div class="approval-head"><span class="approval-badge">需要批准</span><span class="approval-tool">${esc(pa.tool)}</span></div>
    ${pa.desc ? `<div class="approval-desc">${esc(pa.desc)}</div>` : ''}
    ${args ? `<div class="approval-args"><pre>${esc(args)}</pre></div>` : ''}
    <div class="approval-meta">步骤 ${esc(pa.step)} · 动作指纹 digest ${esc(String(pa.digest || '').slice(0, 12))}… · 参数变更后批准自动失效</div>`;
}

// ---------- 会话列表与任务观察 ----------
const RUN_STATUS_LABEL = {
  queued: '排队中', running: '运行中', awaiting_approval: '待批准',
  done: '完成', failed: '失败', cancelled: '已取消', corrupt: '记录损坏',
};
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
let runListVersion = 0;
let chatScope = new AbortController();
const monitors = new Set();
function resetChat() {
  chatScope.abort();
  chatScope = new AbortController();
  monitors.clear();
  state.marketScene = null;
  Composer.clear();
  state.currentRun = state.currentThread = null;
  $('#chat-title').textContent = '';
  $('#messages').replaceChildren();
  $('#chat-view').classList.add('empty');
  $('#send-error').hidden = true;
  renderRuns();
}
function newChat() {
  resetChat();
  switchSection('chat');
  closeSidebar();
  $('#input').value = '';
  $('#input').dispatchEvent(new Event('input'));
  $('#input').focus();
  loadRuns();
}
function confirmAgain(btn, label) {
  if (btn.classList.contains('confirming')) {
    btn.resetConfirmation();
    return true;
  }
  const original = [...btn.childNodes];
  const title = btn.title;
  btn.classList.add('confirming');
  btn.textContent = label;
  btn.title = '再次点击确认';
  btn.resetConfirmation = () => {
    clearTimeout(timer);
    btn.classList.remove('confirming');
    btn.replaceChildren(...original);
    delete btn.resetConfirmation;
    btn.title = title;
  };
  const timer = setTimeout(btn.resetConfirmation, 3000);
  return false;
}
async function loadRuns() {
  const version = ++runListVersion;
  try {
    const list = await get('/api/agent/runs');
    if (version !== runListVersion) return;
    state.runs = list;
    renderRuns();
  } catch (error) {
    if (version !== runListVersion) return;
    const retry = el('button', 'side-empty', '会话加载失败，点击重试');
    retry.title = error.message;
    retry.onclick = loadRuns;
    $('#session-list').replaceChildren(retry);
  }
}
function renderRuns() {
  const box = $('#session-list');
  const query = $('#run-search').value.trim().toLowerCase();
  const runs = Replies.group(state.runs, query);
  $('#clear-runs').hidden = !state.runs.length || !!query;
  box.replaceChildren();
  if (!runs.length) {
    box.appendChild(el('div', 'side-empty', query ? '没有匹配的会话' : '暂无历史会话'));
    return;
  }
  for (const r of runs) {
    if (!r.runId) { box.appendChild(el('div', 'muted small', '记录损坏，无法打开')); continue; }
    const selected = state.currentRun === r.runId && state.activeSection === 'chat';
    const item = el('div', 'session-item' + (selected ? ' active' : ''));
    const open = el('button', 'session-open', `<span class="t">${esc(r.task || '未命名任务')}</span>`
      + `<span class="s ${esc(r.status)}">${esc(r.status === 'done' ? (r.items.length > 1 ? r.items.length + ' 轮' : '') : RUN_STATUS_LABEL[r.status] || r.status)}</span>`);
    open.title = `${r.task || '未命名任务'} · ${RUN_STATUS_LABEL[r.status] || r.status} · ${r.runId}`;
    if (selected) open.setAttribute('aria-current', 'true');
    open.onclick = () => openRun(r.runId);
    item.appendChild(open);
    const delBtn = el('button', 'del-run', icon('trash'));
    delBtn.disabled = r.items.some((item) => ['queued', 'running'].includes(item.status));
    delBtn.title = delBtn.disabled ? '请先取消运行，结束后再删除' : '删除此会话';
    delBtn.setAttribute('aria-label', `删除会话 ${r.task || r.runId}`);
    delBtn.onclick = async () => {
      if (!confirmAgain(delBtn, '？')) return;
      delBtn.disabled = true;
      try {
        const target = r.threadId ? 'threads/' + encodeURIComponent(r.threadId) : 'runs/' + encodeURIComponent(r.runId);
        await api('/api/agent/' + target, { method: 'DELETE' });
        if (r.items.some((item) => item.runId === state.currentRun)) resetChat();
        await loadRuns();
      } catch (err) {
        delBtn.disabled = false;
        delBtn.textContent = '!';
        delBtn.title = '删除失败：' + err.message;
      }
    };
    item.appendChild(delBtn);
    box.appendChild(item);
  }
}
function openRun(runId) {
  const selected = Replies.group(state.runs).find((group) => group.runId === runId);
  if (!selected) return;
  resetChat();
  if (state.activeSection !== 'chat') switchSection('chat');
  closeSidebar();
  for (const item of selected.items) showRun(item, item.task || '历史会话', TERMINAL.has(item.status));
  renderRuns();
}
function showRun(item, task, restored = false) {
  const { runId, threadId } = item;
  state.currentRun = runId;
  if (!threadId || state.currentThread !== threadId) $('#chat-title').textContent = task.slice(0, 24);
  state.currentThread = threadId || null;
  $('#chat-view').classList.remove('empty');
  const user = addUserMessage(task, runId);
  const wrap = el('div', 'msg agent');
  wrap.dataset.runId = runId;
  wrap.innerHTML = `<div class="bubble"><div class="label"><img src="/logo.svg" width="26" height="26" alt="" /><strong>摸鱼 Agent</strong></div><div class="run-status waiting"><span class="spinner" aria-hidden="true"></span><span class="run-progress">正在读取进度…</span></div><div class="run-steps"></div><div class="run-actions"></div></div>`;
  $('#messages').appendChild(wrap);
  scrollBottom();
  if (!restored) renderRuns();
  watchRun(runId, wrap, user, restored);
}
function refreshMonitors() {
  for (const monitor of monitors) monitor.refresh();
}
function watchRun(runId, wrap, user, restored) {
  const url = '/api/agent/runs/' + encodeURIComponent(runId);
  const progress = $('.run-progress', wrap);
  const status = $('.run-status', wrap);
  const preview = el('div', 'final-answer reply-preview');
  const stepsBox = $('.run-steps', wrap);
  stepsBox.before(preview);
  const actions = $('.run-actions', wrap);
  let lastSig = '';
  const monitor = new RunMonitor({
    signal: chatScope.signal,
    visible: () => !document.hidden && state.activeSection === 'chat' && wrap.isConnected,
    async read(signal) {
      let st;
      try { st = await api(url + '/state', { signal }); }
      catch (e) { if (e.status !== 404) throw e; }
      // 旧版只有 trace；优先使用状态自带的结果，不重复读取完整记录。
      if (!st || (TERMINAL.has(st.status) && !st.result)) {
        const result = await api(url, { signal });
        return { status: result.status, result };
      }
      return st;
    },
    render(st) {
      if (TERMINAL.has(st.status)) {
        const follow = nearBottom();
        if (st.turn?.question) user.textContent = st.turn.question;
        const result = st.turn?.answer && st.result.redacted
          ? { ...st.result, answer: st.turn.answer, redacted: false } : st.result;
        addAgentMessage(result, wrap, user.textContent);
        if (st.parentRunId && result.usage?.contextTurns === 0 && !result.redacted && result.status === 'done') {
          $('.bubble', wrap).appendChild(el('div', 'reply-note', '未带入上文：模型或地址已更换，或上一轮没有可用的回复缓存。'));
        }
        if (follow) scrollBottom();
        monitors.delete(monitor);
        Composer.refresh();
        if (!restored) loadRuns();
        return true;
      }
      // 没有服务端待批动作时（如强制转人工），不能从计划猜一个可批准的步骤。
      if ((st.preview || '') !== preview.textContent) {
        const follow = nearBottom();
        preview.textContent = st.preview || '';
        if (follow) scrollBottom();
      }
      const pending = st.pendingAction;
      monitor.pending = st.status === 'awaiting_approval';
      Composer.refresh();
      const sig = [st.status, st.loopSteps?.length, pending?.digest, (st.completedStepIds || []).join(',')].join('|');
      if (sig === lastSig) return false;
      lastSig = sig;
      const follow = nearBottom();
      status.classList.toggle('waiting', st.status !== 'awaiting_approval');
      const count = st.mode === 'loop' ? st.loopSteps?.length : st.completedStepIds?.length;
      progress.textContent = `${RUN_STATUS_LABEL[st.status] || st.status} · 已执行 ${count || 0} 步`;
      const summary = state.runs.find((item) => item.runId === runId);
      if (!summary) loadRuns();
      else if (summary.status !== st.status) { summary.status = st.status; renderRuns(); }
      for (const step of (st.loopSteps || []).slice(stepsBox.childElementCount)) {
        stepsBox.insertAdjacentHTML('beforeend', stepCardHtml(step));
      }
      actions.replaceChildren();
      if (st.status === 'awaiting_approval' && !pending) {
        progress.textContent = '需人工处理';
        actions.appendChild(el('div', 'warnbox', esc(st.error?.message || '当前没有可批准的动作。')));
      }
      if (st.status === 'awaiting_approval' && pending) {
        const pa = pending;
        if (st.error?.message) actions.appendChild(el('div', 'warnbox', esc(st.error.message)));
        const card = el('div', 'approval-card', approvalCardHtml(pa));
        card.setAttribute('role', 'alert');
        const row = el('div', 'approval-actions');
        const approveBtn = el('button', 'btn', '批准此动作并续跑');
        approveBtn.setAttribute('aria-label', `批准 ${pa.tool} 并续跑`);
        approveBtn.onclick = () => runAction(async () => {
          const grant = await post('/api/agent/approval', { actions: [{ step: pa.step, tool: pa.tool, args: pa.args }] });
          await post(url + '/resume', { approvalToken: grant.token });
        });
        row.appendChild(approveBtn);
        card.appendChild(row);
        actions.appendChild(card);
      }
      const cancelBtn = el('button', 'btn ghost', '取消运行');
      cancelBtn.onclick = () => runAction(() => post(url + '/cancel', {}));
      actions.appendChild(cancelBtn);
      if (follow) scrollBottom();
      return false;
    },
    onError(error) {
      lastSig = '';
      status.classList.remove('waiting');
      progress.textContent = '状态读取失败：' + error.message;
      const retry = el('button', 'btn ghost', '重新读取');
      retry.onclick = () => monitor.refresh();
      actions.replaceChildren(retry);
    },
  });
  async function runAction(action) {
    const buttons = $$('button', actions);
    buttons.forEach((b) => { b.disabled = true; });
    try {
      await action();
      lastSig = '';
      monitor.refresh();
    } catch (e) {
      progress.textContent = '操作失败：' + e.message;
      buttons.forEach((b) => { b.disabled = false; });
    }
  }
  monitor.runId = runId;
  monitors.add(monitor);
  Composer.refresh();
  monitor.refresh();
}

// ---------- 消息渲染 ----------
function addUserMessage(text, runId) {
  const m = $('#messages');
  const wrap = el('div', 'msg user');
  wrap.dataset.runId = runId;
  wrap.setAttribute('aria-label', '你');
  wrap.appendChild(el('div', 'bubble', esc(text)));
  m.appendChild(wrap);
  return $('.bubble', wrap);
}
function copyReplyButton(text) {
  const button = el('button', 'copy-reply', icon('copy'));
  button.type = 'button';
  button.title = '复制回复';
  button.setAttribute('aria-label', button.title);
  const glyph = $('use', button);
  const feedback = el('span', 'copy-feedback');
  feedback.setAttribute('role', 'status');
  button.appendChild(feedback);
  let reset;
  button.onclick = async () => {
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(text);
      glyph.setAttribute('href', '/icons.svg#check');
      feedback.textContent = '已复制';
    } catch (_) {
      feedback.textContent = '复制失败，请手动选择文字';
    }
    reset = setTimeout(() => {
      glyph.setAttribute('href', '/icons.svg#copy');
      feedback.textContent = '';
    }, 1800);
  };
  return button;
}
function addAgentMessage(r, wrap, question) {
  const answered = r.mode === 'loop' && r.status === 'done' && !r.redacted && !!r.answer;
  const direct = answered && !r.loopSteps?.length;
  const bubble = el('div', direct ? 'bubble direct-reply' : 'bubble');
  // 使用这次运行记录的来源，不根据当前选择倒推历史回复的模型。
  const mock = r.provider?.mode === 'mock' || r.provider?.id === 'mock';
  const provider = state.models.find((m) => m.id === r.provider?.id);
  const source = mock ? (direct ? '本地模拟 · 未调用大模型' : '本地模拟 · 预设回复')
    : [provider ? modelLabel(provider) : r.provider?.id, r.provider?.model].filter(Boolean).join(' · ') || '来源未记录';
  const deciderTag = r.mode !== 'loop' && r.decider?.backend ? ` · 决策：${r.decider.backend}` : '';
  const label = el('div', 'label', '<img src="/logo.svg" width="26" height="26" alt="" /><strong>摸鱼 Agent</strong>');
  const origin = el('span', 'reply-source');
  origin.textContent = source + deciderTag;
  label.appendChild(origin);
  const runCode = el('span', 'run-code');
  runCode.textContent = r.runId;
  const trace = el('div', 'trace');
  trace.appendChild(runCode);
  bubble.appendChild(label);
  if (r.redacted) bubble.appendChild(el('div', 'note', '这条历史记录已脱敏，仅保留任务预览和执行摘要。'));

  if (r.error && r.status !== 'cancelled') {
    const failure = /HTTP 503\b/i.test(r.error.message)
      ? '模型服务暂时不可用（503）。稍后可用「编辑问题」重试，或切换模型。'
      : `执行异常：${r.error.message}`;
    const warning = el('div', 'warnbox', esc(failure));
    if (r.error.code === 'MARKET_DENIED') {
      const review = el('button', 'mk-link', ' 查看资源权限');
      review.onclick = Market.library;
      warning.append(review);
    }
    bubble.appendChild(warning);
  }

  if (r.decision) {
    const d = r.decision;
    const g = el('div', 'decision-grid');
    const dangerCls = Number(d.danger) >= 7 ? 'danger-high' : 'danger-low';
    g.innerHTML = `<div class="d"><div class="k">意图</div><div class="v">${esc(d.intent)}</div></div>
      <div class="d"><div class="k">危险等级</div><div class="v ${dangerCls}">${esc(d.danger)}/9</div></div>
      <div class="d"><div class="k">立即回复</div><div class="v">${d.should_reply_now ? '是' : '否'}</div></div>
      <div class="d"><div class="k">最佳动作</div><div class="v">${esc(d.best_action)}</div></div>`;
    bubble.appendChild(el('div', '', 'Jev 决策：'));
    bubble.appendChild(g);
  }

  if (!r.redacted && r.ranked?.length) {
    bubble.appendChild(el('div', '', '候选回复（已排序）：'));
    const box = el('div', 'drafts');
    r.ranked.forEach((x, i) => box.appendChild(el('div', 'draft', `<span>${i + 1}. ${esc(x.text)}</span><span class="score">${esc(x.score)}</span>`)));
    bubble.appendChild(box);
  }

  if (r.mode === 'loop') {
    if (r.loopSteps?.length) {
      const box = el('div', 'run-steps');
      box.innerHTML = r.loopSteps.map(stepCardHtml).join('');
      // 成功时先读答案，按需展开工具步骤；未完成和报错仍在正文展示。
      (answered ? trace : bubble).appendChild(box);
    }
    if (!r.redacted && r.answer) bubble.appendChild(Replies.render(r.answer));
  }

  if (!r.redacted && r.filled) bubble.appendChild(el('div', 'filled', `✓ 已填入输入框：「${esc(r.filled)}」— 未自动发送`));
  else if (r.decision?.best_action === 'ask_human') bubble.appendChild(el('div', 'warnbox', '⚠ 检测到高危内容，已升级人工处理，不填不发送。'));

  const actions = el('div', 'reply-actions');
  if (r.mode === 'loop' && !r.redacted && r.answer) actions.appendChild(copyReplyButton(r.answer));
  if (r.mode === 'loop' && !r.redacted && question) {
    const edit = el('button', 'edit-question', '编辑问题');
    edit.onclick = () => {
      const input = $('#input');
      if (input.value && input.value !== question && !confirmAgain(edit, '替换草稿？')) return;
      input.value = question;
      input.dispatchEvent(new Event('input'));
      input.focus();
    };
    actions.appendChild(edit);
  }
  if (Number.isInteger(r.usage?.contextTurns)) {
    const tokens = Number.isInteger(r.usage?.tokens) ? ` · ${r.usage.tokens} tokens` : '';
    trace.appendChild(el('div', 'trace-row', `上下文 ${r.usage.contextTurns} 轮${tokens}`));
  }
  if (mock && r.mode === 'loop') {
    const change = el('button', 'change-model', `切换模型${icon('diagonal')}`);
    change.type = 'button';
    change.setAttribute('aria-haspopup', 'dialog');
    change.onclick = () => $('#model-toggle').click();
    actions.appendChild(change);
  }
  const traceTitle = r.loopSteps?.length ? `运行详情 · ${r.loopSteps.length} 步` : '运行详情';
  const traceBtn = el('button', 'trace-btn', `${esc(traceTitle)}${icon('chevron')}`);
  traceBtn.type = 'button';
  traceBtn.setAttribute('aria-expanded', 'false');
  if (mock) trace.appendChild(el('div', 'trace-row', '回复来源：本地预设规则（mock-echo）'));
  (r.trace || []).forEach((t) => trace.appendChild(el('div', 'trace-row', `<span class="n">${esc(t.step)}</span><span class="e">${esc(t.event)}</span><span>${esc(t.tool || t.reason || t.error || '')}</span>`)));
  traceBtn.onclick = () => {
    const open = trace.classList.toggle('open');
    traceBtn.setAttribute('aria-expanded', String(open));
    if (open) trace.scrollIntoView({ block: 'nearest' });
  };
  actions.appendChild(traceBtn);
  bubble.append(actions, trace);
  if (!direct) {
    const status = esc(RUN_STATUS_LABEL[r.status] || r.status);
    const detail = r.mode === 'loop' ? '通用 Agent' + (r.expert ? ' · 专家 ' + esc(expertLabel(r.expert)) : '') : '仅填入，不自动发送';
    (answered ? trace : bubble).appendChild(el('div', 'reply-note', `${status} · ${detail}`));
  }

  wrap.replaceChildren(bubble);
}
function scrollBottom() { const m = $('#messages'); m.scrollTop = m.scrollHeight; }

function nearBottom() {
  const m = $('#messages');
  return m.scrollHeight - m.scrollTop - m.clientHeight < 90;
}

// ---------- 发送 ----------
function setSending(busy) {
  state.busy = busy;
  Composer.refresh();
}
function updateDraft() {
  const input = $('#input');
  Campus.mascot();
  Composer.refresh();
  input.style.height = 'auto';
  if (input.scrollHeight > input.clientHeight) input.style.height = input.scrollHeight + 'px';
  $('#send-error').hidden = true;
}
async function send() {
  if (state.busy || state.activeSection !== 'chat') return;
  const input = $('#input');
  if (!Market.sceneReady()) return Composer.notice('当前工作台已停用，请移除工作台标签或到资源库重新启用。');
  const modeOpts = agentModeOptions();
  const realMode = modeOpts.mode === 'workflow' && $('#real-mode').checked;
  const draft = input.value.trim() || (realMode ? '(从剪贴板读取对方消息)' : '');
  const text = Composer.withRefs(draft);
  if (text.length > 4000) return Composer.notice('包含引用后超过 4000 字，请缩短输入');
  if (!draft) { input.focus(); return; }
  const threaded = modeOpts.mode === 'loop';
  const parentRunId = threaded && state.currentThread ? state.currentRun : null;
  if (parentRunId && [...monitors].some((m) => m.runId === parentRunId)) {
    $('#send-error').textContent = '等上一条回复结束后再发送，或新建会话。';
    $('#send-error').hidden = false;
    return;
  }
  const approve = modeOpts.mode === 'workflow' && $('#auto-approve').checked;
  const request = {
    ...state.model, task: text, ...modeOpts,
    goal: threaded ? text : undefined,
    ...(threaded ? { conversation: true, parentRunId, stream: state.stream !== false } : {}),
    realMode, planner: modeOpts.mode === 'workflow' && $('#opt-planner').checked,
    memory: $('#opt-memory').checked, remember: $('#opt-remember').checked,
  };
  const { signal } = chatScope;
  const original = input.value;
  $('#send-error').hidden = true;
  setSending(true);
  try {
    if (approve) {
      const grant = await post('/api/agent/approval', { steps: [3, 5], task: text, realMode });
      if (signal.aborted) return;
      request.approvalToken = grant.token;
    }
    const target = threaded && state.marketScene
      ? `/api/market/scenes/${encodeURIComponent(state.marketScene.id)}/runs` : '/api/agent/runs';
    const st = await post(target, request);
    // 切换会话不撤销已提交的任务；只刷新历史，绝不覆盖新会话或新草稿。
    if (signal.aborted) { loadRuns(); return; }
    // 新任务比任何尚未完成的列表请求都新。
    runListVersion++;
    if (state.currentRun && !parentRunId) resetChat();
    state.runs.unshift({ runId: st.runId, threadId: st.threadId, task: st.task, status: st.status });
    showRun(st, text);
    if (input.value === original) { input.value = ''; Composer.clear(); updateDraft(); }
  } catch (e) {
    if (!signal.aborted) {
      $('#send-error').textContent = e.status === 401
        ? '页面已过期，消息未发送。请先复制草稿，再刷新页面重新发送。'
        : '消息未发出，已保留草稿。' + e.message;
      $('#send-error').hidden = false;
    }
  } finally {
    setSending(false);
  }
}

// ---------- 抽屉 ----------
async function openDrawer(kind) {
  state.drawer = kind;
  $('#drawer').showModal();
  const titles = { sections: '版块方案', projects: '开源选型', profile: '环境档案', health: '体检' };
  $('#drawer-title').textContent = titles[kind] || '';
  const body = el('div', 'drawer-content', '<div class="muted">加载中…</div>');
  $('#drawer-body').replaceChildren(body);
  try {
    if (kind === 'sections') await drawerSections(body);
    else if (kind === 'projects') await drawerProjects(body);
    else if (kind === 'profile') await drawerProfile(body);
    else if (kind === 'health') await drawerHealth(body);
  } catch (e) { body.innerHTML = `<div class="warnbox">${esc(e.message)}</div>`; }
}

function sectionDetailHtml(d) {
  return `<div class="t">${esc(d.name)} · 详情</div>
    <h2>场景</h2><ul class="clean">${(d.scenarios || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <h2>能力</h2><ul class="clean">${(d.capabilities || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <h2>输入/输出</h2><div class="note">入：${(d.io?.input || []).map(esc).join('、')}<br>出：${(d.io?.output || []).map(esc).join('、')}</div>
    <h2>GitHub 选型</h2><table><tbody>${(d.projects || []).map((p) => `<tr><td>${esc(p.role)}</td><td><code>${esc(p.repo)}</code></td></tr>`).join('')}</tbody></table>`;
}

async function drawerSections(body) {
  // 四个版块（含作业母版）统一由后端 data.sections 提供，单一事实源。
  const sections = await get('/api/sections');
  body.innerHTML = '';
  sections.forEach((s) => {
    const card = el('div', 'd-card');
    card.innerHTML = `<div class="t">${esc(s.icon)} ${esc(s.name)} <span class="badge">${esc(s.priority)}</span></div>
      <div class="goal">${esc(s.goal)}</div>
      <a href="#" data-id="${s.id}">查看六项与选型 →</a>`;
    card.querySelector('a').onclick = async (e) => {
      e.preventDefault();
      const d = await getSectionDetail(s.id);
      const detail = el('div', 'd-card', sectionDetailHtml(d));
      body.prepend(detail);
    };
    body.appendChild(card);
  });
}
async function drawerProjects(body) {
  // 后端 /api/projects/search 已汇总全部版块（含作业母版）的选型，无需前端二次拼接。
  const rows = await get('/api/projects/search');
  const note = await get('/api/meta');
  body.innerHTML = `<div class="warnbox">${esc(note.snapshotNote)}</div>
    <table><thead><tr><th>版块</th><th>角色</th><th>项目</th></tr></thead><tbody>${rows.map((p) => `<tr><td>${esc(p.section)}</td><td>${esc(p.role)}</td><td><code>${esc(p.repo)}</code></td></tr>`).join('')}</tbody></table>`;
}
async function drawerProfile(body) {
  const p = await get('/api/profile');
  body.innerHTML = `<div class="note">凭据字段只存引用 ID / 环境变量名，保存时后端强制清洗明文。</div>
    <pre class="json" id="profile-json">${esc(JSON.stringify(p, null, 2))}</pre>
    <div style="display:flex;gap:6px;margin-top:8px"><button class="btn" id="profile-save">保存</button></div>`;
  $('#profile-save', body).onclick = async () => {
    try {
      const obj = JSON.parse($('#profile-json').textContent);
      const clean = await api('/api/profile', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
      $('#profile-json').textContent = JSON.stringify(clean, null, 2);
      $('#profile-save').textContent = '✓ 已脱敏保存';
    } catch (e) { alert('JSON 解析失败：' + e.message); }
  };
}
async function drawerHealth(body) {
  const h = await get('/api/health');
  body.innerHTML = `<h2>运行时</h2><div class="d-card"><code>${esc(h.engine.runtime)}</code> · ${esc(h.engine.mode)} · <span class="badge ok">OK</span></div>
    <h2>档案检查</h2><div class="d-card"><div>${esc(h.profile.verdict)}</div><div class="muted small">占位字段：${esc(h.profile.placeholders.join(', ') || '无')}</div></div>
    <h2>版块状态</h2><div class="d-card">${h.sections.map((s) => `<div>${esc(s.name)} — ${esc(s.priority)}</div>`).join('')}</div>`;
}

// ---------- 找羊毛（只读巡查） ----------
const DEALS_TYPES = ['全部', '羊毛', 'AI额度', '好价'];
function dealsSafeUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.toString() : '#';
  } catch (_) { return '#'; }
}
function dealsRelTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '时间未知';
  const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (mins < 60) return mins <= 1 ? '刚刚' : `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}
function dealsSourceBadge(s) {
  if (s.status === 'ok') return `<span class="badge ok">${esc(s.name)} · ${s.itemCount} 条${s.cached ? ' · 缓存' : ''}</span>`;
  const label = s.status === 'blocked' ? '被拦截' : '抓取失败';
  return `<span class="badge err" title="${esc(s.error || '')}">${esc(s.name)} · ${label}</span>`;
}
function dealsCardHtml(item) {
  const amount = item.priceText || item.amountText;
  const hits = (item.matchedKeywords || []).map((k) => `<span class="badge ok">关注：${esc(k)}</span>`).join('');
  const tags = (item.tags || []).map((t) => `<span class="badge">${esc(t)}</span>`).join('');
  const dup = item.duplicateCount
    ? `<span class="badge" title="同款已合并：${esc((item.alsoSeenIn || []).join('、'))}">同款合并 ${item.duplicateCount + 1} 条</span>` : '';
  return `<article class="deal-card">
    <div class="deal-top">
      <span class="badge deal-type">${esc(item.type)}</span>
      <span class="muted small">${esc(item.source)} · ${esc(dealsRelTime(item.publishedAt))}</span>
      <span class="deal-score" title="价值分：关注命中 + 价值信号 + 金额量级 + 新鲜度">价值分 ${esc(item.score)}</span>
    </div>
    <a class="deal-title" href="${esc(dealsSafeUrl(item.url))}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>
    ${amount ? `<div class="deal-amount">${esc(amount)}</div>` : ''}
    ${item.summary ? `<p class="deal-summary">${esc(item.summary)}</p>` : ''}
    <div class="deal-tags">${hits}${tags}${dup}</div>
    <a class="deal-open" href="${esc(dealsSafeUrl(item.url))}" target="_blank" rel="noopener noreferrer">打开原帖 ↗</a>
  </article>`;
}
async function renderDeals() {
  const view = $('#deals-view');
  const savedKeywords = (() => { try { return localStorage.getItem('moyu.deals.keywords') || ''; } catch (_) { return ''; } })();
  view.innerHTML = `
    <header class="wb-head">
      <div class="wb-icon">${icon('deals')}</div>
      <div class="wb-titles">
        <div class="wb-name">找羊毛 <span class="badge ok">只读巡查</span></div>
        <div class="wb-sub">V2EX 优惠信息 · 爱Q生活网 · 什么值得买全部好价 —— 不登录、不下单、不领券，动手的是你自己</div>
      </div>
    </header>
    <div class="wb-scroll">
      <section class="wb-card">
        <h3>关注清单</h3>
        <div class="plan-controls deals-controls">
          <input id="deals-keywords" class="plan-input" type="text" maxlength="320"
            placeholder="关注关键词，逗号分隔，如：显卡, 话费, AI额度（命中优先排序）"
            value="${esc(savedKeywords)}" aria-label="关注关键词" />
          <select id="deals-max-age" class="head-input deals-select" aria-label="新鲜度窗口">
            <option value="12">12 小时内</option>
            <option value="24">24 小时内</option>
            <option value="72">72 小时内</option>
            <option value="168" selected>7 天内</option>
          </select>
          <button class="btn" id="deals-refresh">刷新巡查</button>
        </div>
        <div class="deals-filters" id="deals-filters">
          ${DEALS_TYPES.map((t) => `<button class="btn ghost deals-chip${state.dealsType === t ? ' on' : ''}" data-type="${esc(t)}">${esc(t)}</button>`).join('')}
        </div>
        <div id="deals-sources" class="deals-sources"></div>
        <div id="deals-notice"></div>
      </section>
      <div id="deals-list"><div class="wb-loading muted">正在巡查各源…</div></div>
      <div class="muted small deals-foot">
        口径：关注命中优先 → 价值信号打分 → 新鲜度；同款只推一次。源被验证码/风控拦截会明确标注，
        <b>抓取失败不代表没有好价</b>。产品思路参考
        <a href="https://github.com/gyf2026/zhao-yang-mao" target="_blank" rel="noopener noreferrer">gyf2026/zhao-yang-mao</a>（MIT），本板块为原生实现。
      </div>
    </div>`;

  const load = async (refresh) => {
    if (state.dealsBusy) return;
    state.dealsBusy = true;
    const btn = $('#deals-refresh');
    if (btn) { btn.disabled = true; btn.textContent = '巡查中…'; }
    const keywords = $('#deals-keywords').value.trim();
    try { localStorage.setItem('moyu.deals.keywords', keywords); } catch (_) {}
    const qs = new URLSearchParams({
      limit: '30',
      maxAgeHours: $('#deals-max-age').value,
      type: state.dealsType,
    });
    if (keywords) qs.set('keywords', keywords);
    if (refresh) qs.set('refresh', '1');
    try {
      const data = await get('/api/deals?' + qs.toString());
      if (state.activeSection !== 'deals') return;
      state.dealsData = data;
      $('#deals-sources').innerHTML = (data.sourceStatus || []).map(dealsSourceBadge).join('')
        + `<span class="muted small">候选 ${data.candidateCount} 条 · 已过滤 ${data.rejected ? data.rejected.count : 0} 条（过期/同款/低信号等）</span>`;
      $('#deals-notice').innerHTML = data.notice ? `<div class="warnbox" style="margin-top:10px">${esc(data.notice)}</div>` : '';
      const list = $('#deals-list');
      if (!data.selected.length) {
        const anyFailed = (data.sourceStatus || []).some((s) => s.status !== 'ok');
        list.innerHTML = `<div class="wb-card deals-empty">${anyFailed
          ? '本轮没有可展示的条目，且有数据源抓取失败/被拦截 —— 这不代表今天没有好价，稍后点「刷新巡查」再试。'
          : '本轮各源都抓到了，但在当前关注词/类型/新鲜度条件下没有过门槛的条目。可以放宽时间窗口或换个关键词。'}</div>`;
      } else {
        list.innerHTML = `<div class="deals-grid">${data.selected.map(dealsCardHtml).join('')}</div>`;
      }
    } catch (e) {
      if (state.activeSection === 'deals') {
        $('#deals-list').innerHTML = `<div class="warnbox">巡查失败：${esc(e.message)}。这不代表没有好价，请稍后重试。</div>`;
      }
    } finally {
      state.dealsBusy = false;
      const b = $('#deals-refresh');
      if (b) { b.disabled = false; b.textContent = '刷新巡查'; }
    }
  };

  $('#deals-refresh').onclick = () => load(true);
  $('#deals-keywords').onkeydown = (e) => { if (e.key === 'Enter') load(false); };
  $('#deals-max-age').onchange = () => load(false);
  $$('#deals-filters .deals-chip').forEach((chip) => {
    chip.onclick = () => {
      state.dealsType = chip.dataset.type;
      $$('#deals-filters .deals-chip').forEach((c) => c.classList.toggle('on', c === chip));
      load(false);
    };
  });
  await load(false);
}

// ---------- 初始化 ----------

// ---------- 学习通课程（本地管理，不登录不抓取不代交） ----------
const CX_TYPES = ['作业', '测验', '讨论', '资料', '其他'];
const CX_STATUS = { todo: '待做', doing: '进行中', submitted: '已提交', graded: '已出分' };

function cxSafeUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    const host = u.hostname.toLowerCase();
    return u.protocol === 'https:' && (host === 'chaoxing.com' || host.endsWith('.chaoxing.com'))
      ? u.toString() : '';
  } catch (_) { return ''; }
}
function cxDueText(a) {
  if (!a.dueAt) return '未设截止';
  const ms = Date.parse(a.dueAt) - Date.now();
  const when = new Date(a.dueAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (a.status === 'submitted' || a.status === 'graded') return `截止 ${when}`;
  if (ms < 0) return `已逾期 · 截止 ${when}`;
  const h = Math.floor(ms / 3600000);
  if (h < 1) return `剩 ${Math.max(1, Math.floor(ms / 60000))} 分钟 · ${when}`;
  if (h < 48) return `剩 ${h} 小时 · ${when}`;
  return `剩 ${Math.floor(h / 24)} 天 · ${when}`;
}
function cxLocalInputValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function renderChaoxing() {
  const view = $('#chaoxing-view');
  view.innerHTML = '<div class="wb-loading muted">加载学习通课程…</div>';
  let data;
  try {
    data = await get('/api/chaoxing');
  } catch (e) {
    if (state.activeSection === 'chaoxing') view.innerHTML = `<div class="warnbox">加载失败：${esc(e.message)}</div>`;
    return;
  }
  if (state.activeSection !== 'chaoxing') return;
  state.cxData = data;
  Campus.refresh();
  const sum = data.summary || {};
  const courseById = Object.fromEntries((data.courses || []).map((c) => [c.id, c]));
  const progressById = Object.fromEntries((sum.perCourse || []).map((p) => [p.courseId, p]));
  const editCourse = (data.courses || []).find((c) => c.id === state.cxEditCourse) || null;
  const editAssignment = (data.assignments || []).find((a) => a.id === state.cxEditAssignment) || null;

  const stat = (label, value, cls = '') => `<div class="cx-stat ${cls}"><div class="cx-stat-value">${esc(value)}</div><div class="muted small">${esc(label)}</div></div>`;
  const courseCards = (data.courses || []).map((c) => {
    const p = progressById[c.id] || {};
    const url = cxSafeUrl(c.url);
    return `<div class="wb-card cx-card">
      <div class="cx-row"><b>${esc(c.name)}</b><span class="badge">${esc(p.progressPercent ?? 0)}%</span></div>
      <div class="muted small">${esc(c.teacher || '教师未填')} · 共 ${esc(p.total ?? 0)} 项 · 待交 ${esc(p.pending ?? 0)}${p.overdue ? ` · <span class="cx-overdue">逾期 ${esc(p.overdue)}</span>` : ''}</div>
      ${c.note ? `<div class="muted small">${esc(c.note)}</div>` : ''}
      <div class="cx-actions">
        ${url ? `<a class="btn ghost cx-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">打开学习通 ↗</a>` : ''}
        <button class="btn ghost" data-cx-edit-course="${esc(c.id)}">编辑</button>
        <button class="btn ghost" data-cx-del-course="${esc(c.id)}">删除</button>
      </div>
    </div>`;
  }).join('');

  const assignmentCards = (data.assignments || []).map((a) => {
    const url = cxSafeUrl(a.url) || cxSafeUrl(courseById[a.courseId]?.url);
    const overdue = (a.status === 'todo' || a.status === 'doing') && a.dueAt && Date.parse(a.dueAt) < Date.now();
    const scoreText = a.score !== null && a.score !== undefined
      ? `${a.score}${a.maxScore ? ` / ${a.maxScore}` : ''} 分` : '';
    return `<div class="wb-card cx-card">
      <div class="cx-row">
        <span class="badge">${esc(a.type)}</span>
        <span class="badge ${overdue ? 'cx-badge-overdue' : ''}">${esc(CX_STATUS[a.status] || a.status)}</span>
        <span class="muted small cx-due ${overdue ? 'cx-overdue' : ''}">${esc(cxDueText(a))}</span>
      </div>
      <b>${esc(a.title)}</b>
      <div class="muted small">${esc(courseById[a.courseId]?.name || '未知课程')}${scoreText ? ` · ${esc(scoreText)}` : ''}</div>
      ${a.note ? `<div class="muted small">${esc(a.note)}</div>` : ''}
      <div class="cx-actions">
        ${url ? `<a class="btn ghost cx-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">去学习通提交 ↗</a>` : ''}
        ${a.status === 'todo' || a.status === 'doing' ? `<button class="btn ghost" data-cx-submit="${esc(a.id)}">标记已交</button>` : ''}
        <input class="plan-input cx-score" type="number" min="0" step="0.5" placeholder="得分" aria-label="得分" id="cx-score-${esc(a.id)}" value="${a.score ?? ''}" />
        <input class="plan-input cx-score" type="number" min="0" step="0.5" placeholder="满分" aria-label="满分" id="cx-max-${esc(a.id)}" value="${a.maxScore ?? ''}" />
        <button class="btn ghost" data-cx-grade="${esc(a.id)}">录入分数</button>
        <button class="btn ghost" data-cx-edit-assignment="${esc(a.id)}">编辑</button>
        <button class="btn ghost" data-cx-del-assignment="${esc(a.id)}">删除</button>
      </div>
    </div>`;
  }).join('');

  view.innerHTML = `
    <div class="wb-scroll">
      <section class="wb-card">
        <h3>作业清单 <span class="badge">学习通课程 · 本地管理</span></h3>
        <div class="note">只管理你自己录入/导入的课程与作业：<b>不登录、不抓取学习通、不自动刷课/答题/提交</b>，也不保存账号密码或 cookie。提交请本人点「去学习通提交」到官方页面操作。</div>
        <div class="cx-stats">
          ${stat('待交', sum.pending ?? 0)}
          ${stat('已逾期', sum.overdue ?? 0, sum.overdue ? 'cx-stat-bad' : '')}
          ${stat('24 小时内截止', sum.dueWithin24h ?? 0)}
          ${stat('7 天内截止', sum.dueWithin7d ?? 0)}
          ${stat('已提交', sum.submitted ?? 0)}
          ${stat('平均得分率', sum.avgScoreRate === null || sum.avgScoreRate === undefined ? '—' : `${sum.avgScoreRate}%`)}
        </div>
        <div id="cx-msg"></div>
      </section>

      <section class="wb-card">
        <h3>${editCourse ? '编辑课程' : '新增课程'}</h3>
        <div class="plan-controls cx-form">
          <input id="cx-course-name" class="plan-input" maxlength="80" placeholder="课程名称（必填）" value="${esc(editCourse?.name || '')}" />
          <input id="cx-course-teacher" class="plan-input" maxlength="40" placeholder="教师" value="${esc(editCourse?.teacher || '')}" />
          <input id="cx-course-url" class="plan-input" placeholder="学习通课程链接 https://*.chaoxing.com/…" value="${esc(editCourse?.url || '')}" />
          <input id="cx-course-note" class="plan-input" maxlength="500" placeholder="备注" value="${esc(editCourse?.note || '')}" />
          <button class="btn" id="cx-course-save">${editCourse ? '保存课程' : '添加课程'}</button>
          ${editCourse ? '<button class="btn ghost" id="cx-course-cancel">取消编辑</button>' : ''}
        </div>
      </section>

      <section>
        <h3 class="cx-h">我的课程（${esc((data.courses || []).length)}）</h3>
        ${courseCards ? `<div class="cx-grid">${courseCards}</div>` : '<div class="wb-card muted">还没有课程。手动添加、JSON 导入，或先一键填充示例数据看看效果。</div>'}
      </section>

      <section class="wb-card">
        <h3>${editAssignment ? '编辑作业' : '新增作业'}</h3>
        <div class="plan-controls cx-form">
          <select id="cx-a-course" class="head-input" aria-label="所属课程">
            ${(data.courses || []).map((c) => `<option value="${esc(c.id)}" ${editAssignment?.courseId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
          <input id="cx-a-title" class="plan-input" maxlength="120" placeholder="作业标题（必填）" value="${esc(editAssignment?.title || '')}" />
          <select id="cx-a-type" class="head-input" aria-label="类型">
            ${CX_TYPES.map((t) => `<option ${editAssignment?.type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}
          </select>
          <input id="cx-a-due" class="plan-input" type="datetime-local" aria-label="截止时间" value="${esc(cxLocalInputValue(editAssignment?.dueAt))}" />
          <select id="cx-a-status" class="head-input" aria-label="状态">
            ${Object.entries(CX_STATUS).map(([v, label]) => `<option value="${esc(v)}" ${editAssignment?.status === v ? 'selected' : ''}>${esc(label)}</option>`).join('')}
          </select>
          <input id="cx-a-url" class="plan-input" placeholder="作业链接 https://*.chaoxing.com/…（可空）" value="${esc(editAssignment?.url || '')}" />
          <input id="cx-a-note" class="plan-input" maxlength="500" placeholder="备注" value="${esc(editAssignment?.note || '')}" />
          <button class="btn" id="cx-a-save" ${(data.courses || []).length ? '' : 'disabled'}>${editAssignment ? '保存作业' : '添加作业'}</button>
          ${editAssignment ? '<button class="btn ghost" id="cx-a-cancel">取消编辑</button>' : ''}
        </div>
        ${(data.courses || []).length ? '' : '<div class="muted small" style="margin-top:8px">先添加一门课程，才能录入作业。</div>'}
      </section>

      <section>
        <h3 class="cx-h">作业（按截止排序，共 ${esc((data.assignments || []).length)} 项）</h3>
        ${assignmentCards ? `<div class="cx-grid">${assignmentCards}</div>` : '<div class="wb-card muted">暂无作业记录。</div>'}
      </section>

      <section class="wb-card">
        <h3>JSON 导入 / 导出</h3>
        <div class="muted small" style="margin-bottom:8px">格式：{"courses":[{"ref":"c1","name":"课程名","teacher":"","url":"","note":""}],"assignments":[{"courseId":"c1","title":"作业","type":"作业","dueAt":"2026-12-31T23:59:00+08:00","status":"todo"}]}。逐条校验，含 password/cookie/token 等凭据字段的条目会被拒绝。</div>
        <textarea id="cx-io" class="plan-input cx-io" rows="7" placeholder="粘贴要导入的 JSON，或点导出查看当前数据"></textarea>
        <div class="cx-actions" style="margin-top:10px">
          <button class="btn" id="cx-import">导入 JSON</button>
          <button class="btn ghost" id="cx-export">导出 JSON</button>
          <button class="btn ghost" id="cx-example">一键填充示例数据（示例）</button>
        </div>
        <div id="cx-io-msg"></div>
      </section>
    </div>`;

  const msg = (text, bad = false) => {
    const box = $('#cx-msg');
    if (box) box.innerHTML = text ? `<div class="${bad ? 'warnbox' : 'note'}" style="margin-top:10px">${esc(text)}</div>` : '';
  };
  const act = async (fn) => {
    try { await fn(); await renderChaoxing(); }
    catch (e) { msg(e.message, true); }
  };

  $('#cx-course-save').onclick = () => act(async () => {
    const body = {
      name: $('#cx-course-name').value,
      teacher: $('#cx-course-teacher').value,
      url: $('#cx-course-url').value,
      note: $('#cx-course-note').value,
    };
    if (state.cxEditCourse) await api(`/api/chaoxing/courses/${encodeURIComponent(state.cxEditCourse)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    else await post('/api/chaoxing/courses', body);
    state.cxEditCourse = null;
  });
  const courseCancel = $('#cx-course-cancel');
  if (courseCancel) courseCancel.onclick = () => { state.cxEditCourse = null; renderChaoxing(); };

  const aSave = $('#cx-a-save');
  if (aSave) aSave.onclick = () => act(async () => {
    const dueRaw = $('#cx-a-due').value;
    const body = {
      courseId: $('#cx-a-course').value,
      title: $('#cx-a-title').value,
      type: $('#cx-a-type').value,
      dueAt: dueRaw ? new Date(dueRaw).toISOString() : null,
      status: $('#cx-a-status').value,
      url: $('#cx-a-url').value,
      note: $('#cx-a-note').value,
    };
    if (state.cxEditAssignment) await api(`/api/chaoxing/assignments/${encodeURIComponent(state.cxEditAssignment)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    else await post('/api/chaoxing/assignments', body);
    state.cxEditAssignment = null;
  });
  const aCancel = $('#cx-a-cancel');
  if (aCancel) aCancel.onclick = () => { state.cxEditAssignment = null; renderChaoxing(); };

  $$('[data-cx-edit-course]').forEach((b) => { b.onclick = () => { state.cxEditCourse = b.dataset.cxEditCourse; renderChaoxing(); }; });
  $$('[data-cx-edit-assignment]').forEach((b) => { b.onclick = () => { state.cxEditAssignment = b.dataset.cxEditAssignment; renderChaoxing(); }; });
  $$('[data-cx-del-course]').forEach((b) => {
    b.onclick = () => {
      const c = courseById[b.dataset.cxDelCourse];
      if (!confirm(`删除课程「${c?.name || ''}」？其下作业会一并删除。`)) return;
      act(() => api(`/api/chaoxing/courses/${encodeURIComponent(b.dataset.cxDelCourse)}`, { method: 'DELETE' }));
    };
  });
  $$('[data-cx-del-assignment]').forEach((b) => {
    b.onclick = () => {
      if (!confirm('删除这条作业记录？')) return;
      act(() => api(`/api/chaoxing/assignments/${encodeURIComponent(b.dataset.cxDelAssignment)}`, { method: 'DELETE' }));
    };
  });
  $$('[data-cx-submit]').forEach((b) => {
    b.onclick = () => act(() => api(`/api/chaoxing/assignments/${encodeURIComponent(b.dataset.cxSubmit)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'submitted' }),
    }));
  });
  $$('[data-cx-grade]').forEach((b) => {
    b.onclick = () => act(async () => {
      const id = b.dataset.cxGrade;
      const score = document.getElementById(`cx-score-${id}`)?.value;
      const maxScore = document.getElementById(`cx-max-${id}`)?.value;
      await api(`/api/chaoxing/assignments/${encodeURIComponent(id)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'graded', score: score === '' ? null : Number(score), maxScore: maxScore === '' ? null : Number(maxScore) }),
      });
    });
  });

  $('#cx-import').onclick = async () => {
    const ioMsg = $('#cx-io-msg');
    let parsed;
    try { parsed = JSON.parse($('#cx-io').value); }
    catch (e) { ioMsg.innerHTML = `<div class="warnbox" style="margin-top:10px">JSON 解析失败：${esc(e.message)}</div>`; return; }
    try {
      const r = await post('/api/chaoxing/import', parsed);
      const errText = (r.errors || []).map((x) => `${x.kind}[${x.index}]: ${x.error}`).join('；');
      await renderChaoxing();
      const box = $('#cx-io-msg');
      if (box) box.innerHTML = `<div class="${errText ? 'warnbox' : 'note'}" style="margin-top:10px">导入课程 ${esc(r.importedCourses)} 门、作业 ${esc(r.importedAssignments)} 项${errText ? `；未导入：${esc(errText)}` : ''}</div>`;
    } catch (e) {
      ioMsg.innerHTML = `<div class="warnbox" style="margin-top:10px">${esc(e.message)}</div>`;
    }
  };
  $('#cx-export').onclick = async () => {
    try {
      const r = await get('/api/chaoxing/export');
      $('#cx-io').value = JSON.stringify(r, null, 2);
      const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'chaoxing-courses-export.json';
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) { msg(e.message, true); }
  };
  $('#cx-example').onclick = () => act(async () => {
    const inDays = (d) => new Date(Date.now() + d * 86400000).toISOString();
    await post('/api/chaoxing/import', {
      courses: [{ ref: 'demo1', name: '示例·高等数学', teacher: '示例教师', url: 'https://mooc1.chaoxing.com/', note: '示例数据，可删除' }],
      assignments: [
        { courseId: 'demo1', title: '示例·第三章课后作业', type: '作业', dueAt: inDays(2), status: 'todo', maxScore: 100 },
        { courseId: 'demo1', title: '示例·阶段测验', type: '测验', dueAt: inDays(6), status: 'doing', maxScore: 100 },
        { courseId: 'demo1', title: '示例·已出分作业', type: '作业', dueAt: inDays(-3), status: 'graded', score: 88, maxScore: 100 },
      ],
    });
  });
}

// ---------- 通用 agent 注册表（专家下拉 / skill 多选） ----------
async function loadAgentRegistry() {
  const expertSel = $('#agent-expert');
  const skillsBox = $('#agent-skills-list');
  try {
    const [experts, skills] = await Promise.all([
      get('/api/agent/experts'), get('/api/agent/skills'),
    ]);
    const prefs = loadUiPrefs();
    if (expertSel) {
      expertSel.innerHTML = '<option value="">通用 Agent</option>'
        + (experts.experts || []).map((e) =>
          `<option value="${esc(e.name)}" data-market="${!!e.market}" title="${esc(e.description)}">${esc(e.label || expertLabel(e.name))}</option>`).join('');
      if (prefs.expert && [...expertSel.options].some((o) => o.value === prefs.expert)) {
        expertSel.value = prefs.expert;
      }
    }
    if (skillsBox) {
      skillsBox.innerHTML = (skills.skills || []).length
        ? skills.skills.map((sk) =>
          `<label class="skill-chip" title="${esc(sk.description)}"><input type="checkbox" class="agent-skill" data-market="${!!sk.market}" data-label="${esc(sk.label || sk.name)}" value="${esc(sk.name)}"${prefs.skills.includes(sk.name) ? ' checked' : ''} /><span>${esc(sk.label || sk.name)}</span></label>`).join('')
        : '<span class="muted small">暂无 skill（把 SKILL.md 放进 skills/ 目录）</span>';
      $$('.agent-skill').forEach((c) => c.onchange = () => {
        if ($$('.agent-skill:checked').length > 10) { c.checked = false; Composer.notice('最多预载 10 个技能'); }
        syncChoices();
      });
      syncChoices(false);
    }
    return true;
  } catch (e) {
    if (skillsBox) skillsBox.textContent = '注册表加载失败：' + e.message;
  }
}
function agentModeOptions() {
  const mode = $('#agent-mode')?.value === 'loop' ? 'loop' : 'workflow';
  if (mode !== 'loop') return { mode };
  return {
    mode,
    expert: $('#agent-expert')?.value || undefined,
    skills: $$('.agent-skill').filter((c) => c.checked).map((c) => c.value),
  };
}

// ---------- 长期记忆面板（列表 / 添加 / 删除） ----------
const MEMORY_KIND_LABEL = { preference: '偏好', fact: '事实', lesson: '经验' };
async function loadMemory() {
  const box = $('#memory-list');
  if (!box) return;
  try {
    const { items } = await get('/api/agent/memory?limit=50');
    box.innerHTML = '';
    if (!items.length) { box.appendChild(el('div', 'muted small', '暂无记忆，添加一条偏好试试')); return; }
    items.forEach((m) => {
      const row = el('div', 'memory-item');
      row.innerHTML = `<span class="badge">${esc(MEMORY_KIND_LABEL[m.kind] || m.kind)}</span>`
        + `<span class="memory-text">${esc(m.text)}</span>`
        + (m.tags?.length ? `<span class="muted small">${esc(m.tags.join(','))}</span>` : '')
        + `<button class="del-run" title="删除此记忆" data-id="${esc(m.id)}">×</button>`;
      row.querySelector('.del-run').onclick = async () => {
        try { await api('/api/agent/memory/' + encodeURIComponent(m.id), { method: 'DELETE' }); loadMemory(); } catch (_) {}
      };
      box.appendChild(row);
    });
  } catch (e) {
    box.innerHTML = `<div class="muted small">记忆加载失败：${esc(e.message)}</div>`;
  }
}
function bindMemoryPanel() {
  const btn = $('#memory-add-btn');
  if (!btn) return;
  btn.onclick = async () => {
    const text = $('#memory-text').value.trim();
    if (!text) return;
    btn.disabled = true;
    try {
      await post('/api/agent/memory', {
        kind: $('#memory-kind').value,
        text,
        tags: $('#memory-tags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      });
      $('#memory-text').value = ''; $('#memory-tags').value = '';
      loadMemory();
    } catch (e) { alert('添加记忆失败：' + e.message); }
    btn.disabled = false;
  };
}

// 原生 details 提供键盘开合；点击空白、移出焦点或 Esc 时收起。
function closeMenu(menu) {
  menu.open = false;
  $('summary', menu).focus({ preventScroll: true });
}
function bindMenus() {
  const closeOutside = (event) => {
    for (const menu of $$('.menu[open]')) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  };
  document.addEventListener('pointerdown', closeOutside);
  document.addEventListener('focusin', closeOutside);
}
function bindNavigation() {
  bindMenus();
  syncSidebar();
  mobile.addEventListener('change', closeSidebar);
  $('#sidebar-toggle').onclick = openSidebar;
  $('#sidebar-close').onclick = () => {
    if (mobile.matches) return closeSidebar();
    document.body.classList.add('sidebar-collapsed');
    syncSidebar();
    $('#sidebar-toggle').focus();
  };
  $('#scrim').onclick = closeSidebar;
  const tools = $('#tools-toggle');
  function expandTools(expanded) {
    tools.setAttribute('aria-expanded', String(expanded));
    $('#section-nav').hidden = !expanded;
  }
  try { expandTools(localStorage.getItem('moyu.tools') !== 'closed'); } catch (_) {}
  tools.onclick = () => {
    expandTools($('#section-nav').hidden);
    try { localStorage.setItem('moyu.tools', $('#section-nav').hidden ? 'closed' : 'open'); } catch (_) {}
  };
  Campus.bind();
  $('#back-chat').onclick = () => switchSection('chat');
  $('#new-chat').onclick = $('#quick-chat').onclick = newChat;
  $('#run-search').oninput = () => {
    $('#clear-runs').resetConfirmation?.();
    renderRuns();
  };
  if (/Mac/.test(navigator.platform)) $('#search-key').textContent = '⌘ K';
  setTheme(document.documentElement.dataset.theme === 'dark');
  $('#theme-toggle').onclick = () => {
    setTheme(document.documentElement.dataset.theme !== 'dark');
    try { localStorage.setItem('moyu.theme', document.documentElement.dataset.theme); } catch (_) {}
  };
  $$('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
  $$('.foot-btn').forEach((b) => { b.onclick = () => { closeMenu(b.closest('.menu')); openDrawer(b.dataset.drawer); }; });
  $('#drawer').onclose = () => { state.drawer = null; };
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.repeat || $('dialog[open]')) return;
    if (e.key === 'Escape') {
      const menu = $('.menu[open]');
      if (menu) closeMenu(menu);
      else closeSidebar();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openSidebar();
      $('#run-search').focus();
      $('#run-search').select();
    }
    if (e.altKey && !e.ctrlKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newChat();
    }
  });
  window.addEventListener('hashchange', () => {
    const id = sectionFromHash() || 'chat';
    if (id !== state.activeSection) switchSection(id);
  });
  const clearBtn = $('#clear-runs');
  clearBtn.title = '清空历史记录（保留运行中的任务）';
  clearBtn.onclick = async () => {
    if (!state.runs.length || !confirmAgain(clearBtn, '确认清空？')) return;
    clearBtn.disabled = true;
    try {
      await api('/api/agent/runs', { method: 'DELETE' });
      resetChat();
      await loadRuns();
    } catch (e) {
      clearBtn.title = e.message;
      clearBtn.textContent = '清空失败';
      setTimeout(() => { clearBtn.textContent = '清空'; }, 2000);
    } finally { clearBtn.disabled = false; }
  };
}
function bindComposer() {
  bindMemoryPanel();
  $('#agent-mode').value = loadUiPrefs().mode;
  applyModeChrome();
  $('#agent-mode').onchange = () => { state.marketScene = null; applyModeChrome(); saveUiPrefs(); $('#input').focus(); };
  const tools = $('#composer-tools');
  $('#agent-expert').onchange = () => { syncChoices(); if (tools.open) closeMenu(tools); };
  $('#skills-menu').onclick = () => { closeMenu(tools); $('#skill-panel').showModal(); };
  $('#advanced-toggle').onclick = () => {
    closeMenu(tools);
    $('#advanced-panel').showModal();
    loadMemory();
  };
  const realToggle = $('#real-mode');
  realToggle.onchange = async () => {
    if (realToggle.checked) {
      const cap = await get('/api/desktop').catch(() => ({}));
      if (!cap.clipboardRead) {
        realToggle.checked = false;
        alert('当前环境剪贴板桥接不可用（仅支持 Windows）');
      }
    }
    applyModeChrome();
  };
  document.addEventListener('change', (e) => {
    if (e.target.closest('#advanced-panel')) {
      $('#advanced-toggle').classList.toggle('active', !!$('#advanced-panel label:not([hidden]) input:checked'));
      syncToolSummary();
    }
  });
  $('#send').onclick = send;
  $('#input').oninput = updateDraft;
  $('#input').onkeydown = Composer.keydown;
  Composer.bind();
}
async function boot() {
  bindNavigation();
  bindComposer();
  CourseImage.bind();
  Market.bind();
  switchSection(sectionFromHash() || 'chat');
  loadAgentRegistry();
  loadRuns();
  ttStartReminderTicker();
  document.addEventListener('visibilitychange', () => {
    refreshMonitors();
    if (!document.hidden) { Campus.refresh(); ttTickReminders(); }
  });
  // 首屏独立资源并发加载。历史或本地模型探测失败不影响其他工具。
  get('/api/meta').then((meta) => { $('#ver').textContent = meta.version; })
    .catch(() => { $('.version').hidden = true; });
  try {
    state.models = await get('/api/models');
    bindModels();
  } catch (e) {
    $('#mode-pill').textContent = '模型加载失败';
    $('#model-toggle').title = e.message + ' · 点击重试';
    $('#model-toggle').dataset.kind = 'error';
    $('#model-toggle').onclick = () => location.reload();
  }
}
boot();
