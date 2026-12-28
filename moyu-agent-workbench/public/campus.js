'use strict';

// Read-only day sheet shared by the welcome view, sidebar and quick actions.
const Campus = (() => {
  let data, version = 0, panelMode = 'day';
  function mascot() {
    const mood = $('#input').value.trim() ? '#awake' : data?.urgent ? '#rush' : '';
    const image = $('#mascot');
    if (image.getAttribute('src') !== '/nap.svg' + mood) image.setAttribute('src', '/nap.svg' + mood);
  }
  function action(label, fn, cls = 'text-link') {
    const button = el('button', cls, esc(label));
    button.type = 'button';
    button.onclick = fn;
    return button;
  }
  function go(id) {
    $('#campus-panel').close();
    closeSidebar();
    switchSection(id);
  }
  function paint() {
    const summary = $('#campus-summary');
    const score = $('#side-score');
    score.hidden = data?.score == null;
    summary.replaceChildren();
    mascot();
    $('#campus-title').textContent = data && (data.ready || data.tasks.length) ? data.title : '今天想怎么摸鱼？';
    if (!data) {
      summary.append('日程暂时不可用。', action('重新读取', refresh));
      return;
    }
    const d = data;
    score.textContent = `摸鱼指数 ${d.score}`;
    score.title = '查看今日安排和计分依据';
    if (d.demo) summary.appendChild(el('span', 'demo-tag', '示例课表'));
    if (d.ready) {
      const next = action(d.nextLine, () => show('day'), 'summary-link');
      summary.appendChild(next);
    }
    if (d.tasks.length || d.ready) {
      const tasks = action(d.urgent ? `临近截止 · ${d.urgent}` : d.workLine, () => go('chaoxing'), 'summary-link');
      if (d.urgent || d.tasks.some((item) => item.late)) tasks.classList.add('urgent');
      summary.appendChild(tasks);
    }
    if (!d.ready) {
      const line = el('div', 'setup-line');
      line.append(action('导入课表', () => CourseImage.open()), '，看看今天能休息多久');
      summary.append(line);
    }
  }
  async function refresh() {
    const ticket = ++version;
    let result;
    try { result = await get('/api/campus/today'); } catch { result = null; }
    if (version !== ticket) return;
    data = result;
    paint();
    if ($('#campus-panel').open) paintPanel();
  }
  function show(mode) {
    closeSidebar();
    panelMode = mode;
    paintPanel();
    const panel = $('#campus-panel');
    if (!panel.open) panel.showModal();
    panel.scrollTop = 0;
    refresh();
  }
  function paintPanel() {
    const planning = panelMode === 'plan';
    const body = $('#day-body');
    const foot = $('#day-actions');
    const d = data;
    $('#day-title').textContent = planning ? '帮我规划' : '今日安排';
    foot.replaceChildren();
    if (!d) {
      body.textContent = d === null ? '暂时读不到日程，请检查本地服务和课表、作业数据。' : '正在读取今天的日程…';
      if (d === null) foot.append(action('重新读取', refresh, 'btn'));
      return;
    }
    const expanded = !!$('details[open]', body);
    const rows = (items, none) => items.length ? items.join('') : `<p class="day-empty">${esc(none)}</p>`;
    const row = (when, what, cls = '') => `<div class="day-row ${cls}"><span>${esc(when)}</span><div>${esc(what)}</div></div>`;
    const week = d.ready && d.week > 0 ? ` · 第 ${d.week} 周` : '';
    const score = d.score === null ? '' : `
      <details class="score" ${expanded ? 'open' : ''}>
        <summary><span>摸鱼指数</span><strong>${d.score}</strong><small>/ 100</small><span class="score-rule">怎么算的 ${icon('chevron')}</span></summary>
        <progress value="${d.score}" max="100" aria-label="今日摸鱼指数"></progress>
        <div class="factors">${d.factors.map((f) => `<div><span>${esc(f.label)}</span><b>${f.cost ? '−' + f.cost : '0'}</b></div>`).join('')}<small>从 100 分扣起，只参考已录入的课程和作业。分数不代表当前可用分钟数。</small></div>
      </details>`;
    const setup = !d.ready ? '<p class="day-empty">先导入课表并设置学期，摸仔才能算出空闲时间。</p>' : '';
    const courses = d.courses.map((c) => row(c.time, [c.name, c.location].filter(Boolean).join(' · ')));
    const tasks = d.tasks.map((a) => row(a.label, a.title, a.late || (a.minutes !== null && a.minutes <= 120) ? 'urgent' : ''));
    body.innerHTML = `<div class="day-meta">${esc(d.at.slice(0, 10))} · ${esc(d.weekday)}${week}${d.demo ? ' · 示例课表' : ''}</div>` + score + setup
      + (planning && d.ready ? `<h3>从现在到 23:00</h3>${rows(d.plan.map((b) => row(b.time, b.title, b.work ? 'work-block' : 'free-block')), '今天没有可排的时段了。')}
        ${d.unfinished.length ? `<p class="urgent">时间不足：${esc(d.unfinished.join('、'))}。请单独安排。</p>` : ''}` : '')
      + (d.ready ? `<h3>今日课程</h3>${rows(courses, '今天没有课。')}` : '')
      + `<h3>待交作业</h3>${rows(tasks, '没有待交的作业。')}`
      + `<p class="day-basis">${d.ready ? esc(d.basis) : '来自本机课表和「作业清单」，不调用模型。'}</p>`;
    if (!d.ready) {
      foot.append(action('手动录入', () => go('timetable'), 'btn ghost'), action('截图导入课表', () => {
        $('#campus-panel').close(); CourseImage.open();
      }, 'btn'));
    } else {
      foot.append(action('课程表', () => go('timetable'), 'btn ghost'), action('作业清单', () => go('chaoxing'), 'btn ghost'),
        action(planning ? '今日安排' : '帮我规划', () => show(planning ? 'day' : 'plan'), 'btn'));
    }
  }
  function quickActions(box) {
    for (const [glyph, title, fn] of [
      ['today', '今日安排', () => show('day')], ['homework', '作业清单', () => go('chaoxing')], ['plan', '帮我规划', () => show('plan')],
    ]) {
      const button = action(title, fn, 'example');
      button.insertAdjacentHTML('afterbegin', icon(glyph));
      box.append(button);
    }
  }
  function bind() {
    $('#today-line').onclick = () => show('day');
    $('#connect-intro').onclick = () => $('#model-toggle').click();
    setInterval(() => { if (!document.hidden) refresh(); }, 60000);
  }
  return { bind, refresh, quickActions, mascot };
})();
