'use strict';

// Only local draft state. The server accepts task/goal strings, not file uploads.
const Composer = (() => {
  const refs = new Set();
  const recent = new Set();
  let items = [], token = null, cursor = 0, noticeTimer, speech, composing = false;
  const loop = () => $('#agent-mode').value === 'loop';
  const field = () => $('#input');
  const checked = () => $$('.agent-skill:checked');
  function notice(text) {
    const box = $('#composer-note');
    clearTimeout(noticeTimer);
    box.hidden = false;
    box.textContent = text;
    noticeTimer = setTimeout(() => { box.hidden = true; }, 4000);
  }
  function renderSendButton(mode) {
    const busy = mode === 'busy';
    const btn = $('#send');
    const ready = Boolean(field().value.trim() || (!loop() && $('#real-mode').checked));
    btn.disabled = busy || !ready;
    btn.classList.toggle('busy', busy);
    btn.setAttribute('aria-label', busy ? '运行中' : '发送');
    $('#run-ring').classList.toggle('ready', ready || !!refs.size || !!checked().length);
    $('#run-ring').classList.toggle('busy', busy);
  }
  function refresh() {
    const running = [...monitors].some(m => m.runId === state.currentRun);
    const count = [...monitors].filter(m => m.pending).length;
    $('#approval-info').textContent = count ? `当前会话有 ${count} 项待审批` : '当前会话没有待审批的操作';
    $('#approval-menu').classList.toggle('risk', !!count || (!loop() && $('#auto-approve').checked));
    renderSendButton(state.busy || (running && loop()) ? 'busy' : 'idle');
  }
  function render() {
    const expert = $('#agent-expert'), enabled = loop();
    $('#expert-avatar').innerHTML = icon(({ coder: 'code', researcher: 'search', reviewer: 'shield', writer: 'plan', 'math-modeler': 'chart' })[expert.value] || (expert.value ? 'expert' : 'bot'));
    $('#expert-control').title = enabled ? `选择专家 · ${$('#expert-name').textContent}` : '回复工作流不可选择专家';
    expert.disabled = $('#skills-menu').disabled = !enabled;
    $('#skills-menu').title = enabled ? '预载技能（/）' : '回复工作流不可预载技能';
    const mode = $('#mode-toggle');
    mode.title = `当前模式：${$('#mode-name').textContent}（点击切换）`;
    mode.setAttribute('aria-label', mode.title);
    mode.classList.toggle('active', !enabled);
    $('use', mode).setAttribute('href', '/icons.svg#' + (enabled ? 'bot' : 'chat'));
    const box = $('#draft-tags');
    box.replaceChildren();
    const tag = (kind, label, remove) => {
      const b = el('button', '', `${icon(kind)}<span>${esc(label)}</span>${icon('close')}`);
      b.title = `移除 ${label}`;
      b.setAttribute('aria-label', b.title);
      b.onclick = () => { remove(); render(); field().focus(); };
      box.append(b);
    };
    if (enabled) {
      if (state.marketScene) {
        const name = state.marketScene.name + (Market.sceneReady() ? '' : ' · 已停用');
        tag('grid', name, () => { state.marketScene = null; });
      }
      for (const path of refs) tag('folder', path, () => refs.delete(path));
      for (const c of checked()) tag('bolt', c.dataset.label || c.value, () => { c.checked = false; syncChoices(); });
    }
    if ($('#opt-memory').checked) tag('history', '相关记忆', () => {
      $('#opt-memory').checked = false;
      $('#opt-memory').dispatchEvent(new Event('change', { bubbles: true }));
    });
    box.hidden = !box.childElementCount;
    refresh();
  }
  function hide() {
    $('#suggestions').hidden = true;
    field().removeAttribute('aria-activedescendant');
    items = []; token = null;
  }
  function toLoop() {
    if (!loop()) $('#mode-toggle').click();
  }
  function addPath(value) {
    toLoop();
    if (refs.size >= 10) return notice('最多引用 10 个文件或目录');
    refs.add(value); recent.add(value);
    if (recent.size > 15) recent.delete(recent.values().next().value);
    render();
  }
  function pickSkill(c) {
    if (!c?.isConnected) return;
    toLoop();
    if (!c.checked && checked().length >= 10) return notice('最多预载 10 个技能');
    c.checked = true; syncChoices();
  }
  function clear() {
    hide(); refs.clear();
    stopVoice();
    render();
  }
  function candidates(prefix, query) {
    const match = text => text.toLowerCase().includes(query.toLowerCase());
    if (prefix === '@') {
      const choices = [...recent].reverse().filter(match).map(path => ({ label: path, kind: '最近引用', glyph: 'folder', run: () => addPath(path) }));
      // No workspace index endpoint: never start an agent run to enumerate files.
      choices.push({ label: query ? `引用 ${query}` : '输入相对路径添加文件引用', kind: '文件 / 目录', glyph: 'folder', run() {
        const path = $('#ref-path');
        path.value = query; path.setCustomValidity('');
        $('#path-panel').showModal(); path.focus();
      } });
      if (match('开启记忆上下文')) choices.push({ label: '开启记忆上下文', kind: '记忆', glyph: 'history', run() {
        $('#opt-memory').checked = true;
        $('#opt-memory').dispatchEvent(new Event('change', { bubbles: true }));
      } });
      return choices;
    }
    const commands = [
      ['mode', '切换运行模式', () => $('#mode-toggle').click()],
      ['expert', '选择专家', () => {
        toLoop(); const select = $('#agent-expert'); select.focus();
        try { select.showPicker?.(); } catch (_) { /* 可用方向键选择 */ }
      }],
      ['new', '新建会话', newChat],
      ['clear', '清空当前输入', () => { clear(); field().value = ''; updateDraft(); }],
      ['market', '浏览资源市场', () => switchSection('market')],
    ].filter(([name, label]) => match(`${name} ${label}`)).map(([name, label, run]) => ({ label: '/' + name, kind: label, group: '快捷指令', run }));
    const skills = $$('.agent-skill').filter(c => match(`${c.value} ${c.dataset.label} ${c.parentElement.title}`)).map(c => ({
      label: c.dataset.label || c.value, kind: c.checked ? '已挂载' : '挂载技能', group: '技能 Skill', glyph: 'bolt', run: () => pickSkill(c),
    }));
    return commands.some(c => c.label === '/' + query) ? [...commands, ...skills] : [...skills, ...commands];
  }
  function highlight() {
    const rows = $$('#suggestions [role=option]');
    rows.forEach((b, i) => b.setAttribute('aria-selected', String(i === cursor)));
    const row = rows[cursor];
    field().setAttribute('aria-activedescendant', row.id);
    const box = $('#suggestions');
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop;
    if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight;
  }
  function choose(i) {
    const selected = items[i];
    if (!selected || !token) return;
    field().setRangeText('', token.start, token.end, 'end');
    hide(); updateDraft(); field().focus(); selected.run();
  }
  function suggest() {
    const input = field(), end = input.selectionStart;
    const match = input.value.slice(0, end).match(/(?:^|\s)([@/])([^\s@]*)$/u);
    if (composing || !match || end !== input.selectionEnd || (match[1] === '/' && match[2].includes('/'))) return hide();
    const [_, prefix, query] = match;
    items = candidates(prefix, query);
    if (!items.length) return hide();
    token = { start: end - query.length - 1, end };
    const panel = $('#suggestions');
    panel.replaceChildren();
    items.forEach((item, i) => {
      if (!i || item.group !== items[i - 1].group) panel.append(el('strong', '', item.group || '添加上下文'));
      const row = el('button', '', `${icon(item.glyph || 'diagonal')}<span>${esc(item.label)}</span><small>${esc(item.kind)}</small>`);
      row.id = 'suggest-' + i; row.setAttribute('role', 'option'); row.tabIndex = -1;
      row.onmousedown = e => e.preventDefault();
      row.onclick = () => choose(i);
      panel.append(row);
    });
    cursor = 0; panel.hidden = false; panel.scrollTop = 0;
    panel.style.maxHeight = Math.max(112, Math.min(input.getBoundingClientRect().top - 48, 324)) + 'px';
    highlight();
  }
  function keydown(e) {
    if (e.isComposing || e.keyCode === 229 || composing) return;
    if (token && !e.shiftKey && ['ArrowUp','ArrowDown','Escape','Enter','Tab'].includes(e.key)) {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') return hide();
      if (e.key === 'Enter' || e.key === 'Tab') { if (!e.repeat) choose(cursor); return; }
      cursor = (cursor + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      highlight(); return;
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!e.repeat) send(); }
    if (['ArrowLeft','ArrowRight','Home','End','Tab'].includes(e.key)) hide();
  }
  function stopVoice() {
    if (!speech) return;
    const old = speech; speech = null;
    old.abort(); $('#dictate').setAttribute('aria-pressed', 'false');
  }
  function dictate() {
    if (speech) { speech.stop(); return; }
    const Engine = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Engine) return notice('当前环境暂不支持语音输入');
    const button = $('#dictate');
    try {
      const s = speech = new Engine(); s.lang = 'zh-CN'; s.continuous = true;
      s.onresult = e => {
        if (s !== speech) return;
        for (let i = e.resultIndex; i < e.results.length; i++) {
          if (e.results[i].isFinal) field().value = (field().value + e.results[i][0].transcript).slice(0, field().maxLength);
        }
        updateDraft(); field().focus();
      };
      s.onerror = () => { if (s === speech) notice('无法使用语音输入，请检查麦克风权限和网络'); };
      s.onend = () => { if (s === speech) { speech = null; button.setAttribute('aria-pressed','false'); } };
      s.start(); button.setAttribute('aria-pressed', 'true');
    } catch (_) { speech = null; button.setAttribute('aria-pressed','false'); notice('当前环境暂不支持语音输入'); }
  }
  function bind() {
    const input = field();
    input.addEventListener('compositionstart', () => { composing = true; hide(); });
    input.addEventListener('compositionend', () => { composing = false; suggest(); });
    input.addEventListener('input', suggest);
    input.addEventListener('click', hide);
    // Replacing selected text can dispatch a delayed select event after input.
    // Keep the newly opened suggestions if the cursor is still at the trigger.
    input.addEventListener('select', () => {
      if (token && (input.selectionStart !== token.end || input.selectionEnd !== token.end)) hide();
    });
    for (const event of ['pointerdown','focusin']) document.addEventListener(event, e => {
      if (e.target !== input && !e.target.closest('#suggestions')) hide();
    });
    $('#mode-toggle').onclick = () => {
      $('#agent-mode').value = loop() ? 'workflow' : 'loop';
      $('#agent-mode').dispatchEvent(new Event('change'));
    };
    $('#approval-market').onclick = () => { closeMenu($('#approval-menu')); Market.library(); };
    $('#auto-approve').onchange = refresh;
    $('#ref-menu').onclick = () => {
      closeMenu($('#composer-tools')); input.focus();
      input.setRangeText((/\S$/.test(input.value.slice(0,input.selectionStart)) ? ' ' : '') + '@',input.selectionStart,input.selectionEnd,'end');
      updateDraft(); suggest();
    };
    const path = $('#ref-path');
    path.oninput = () => path.setCustomValidity('');
    $('#path-form').onsubmit = e => {
      e.preventDefault(); const value = path.value.trim().replace(/\\/g,'/');
      if (!value || /^\/|[:\x00-\x1f]|(^|\/)\.\.(\/|$)/.test(value)) {
        path.setCustomValidity('请填写工作区内的相对路径，如 notes/复习.md'); path.reportValidity(); return;
      }
      $('#path-panel').close(); addPath(value); input.focus();
    };
    $('#dictate').onclick = dictate;
    document.addEventListener('visibilitychange', () => { if (document.hidden) stopVoice(); });
    render();
  }
  function openModels(panel) {
    // Anchor to the toolbar on desktop; when opened over another dialog or
    // on a narrow viewport use the centered native sheet instead.
    const button = $('#model-toggle');
    function place() {
      const rect = button.getBoundingClientRect();
      const anchored = rect.width && innerWidth > 670 && rect.top > 320 && !$('dialog[open]:not(#model-panel)');
      panel.classList.toggle('model-popover', Boolean(anchored));
      if (anchored) {
        panel.style.setProperty('--model-right', Math.max(14,innerWidth-rect.right-44) + 'px');
        panel.style.setProperty('--model-bottom', innerHeight-rect.top+9 + 'px');
      }
    }
    place(); panel.showModal();
    window.addEventListener('resize',place);
    panel.addEventListener('close', () => window.removeEventListener('resize',place), { once:true });
    panel.onclick = e => {
      const rect = panel.getBoundingClientRect();
      if (e.target === panel && (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)) panel.close();
    };
  }
  function modelChoices() {
    const list = $('#model-choices'), select = $('#model-select');
    list.replaceChildren();
    for (const model of state.models) {
      const hint = model.id === 'mock' ? '预设回复' : model.local ? '本机' : model.id === 'custom' ? '兼容接口' : model.keyReady ? '密钥就绪' : '未配置密钥';
      const b = el('button','',`<span>${esc(modelLabel(model))}</span><small>${hint}</small>${icon('check')}`);
      b.type = 'button'; b.setAttribute('aria-pressed', String(select.value === model.id));
      b.onclick = () => {
        select.value = model.id;
        select.dispatchEvent(new Event('input',{ bubbles:true }));
        select.dispatchEvent(new Event('change',{ bubbles:true }));
        $('#model-choices [aria-pressed=true]').focus({ preventScroll:true });
      };
      list.append(b);
    }
    $('#model-advanced').hidden = select.value === 'mock';
    $('#model-advanced').open = select.value === 'custom';
  }
  function withRefs(text) { return refs.size && loop() ? [...refs].map(p => '参考文件：' + p).join('\n') + '\n' + text : text; }
  return { bind, render, refresh, clear, stopVoice, withRefs, modelChoices, openModels, keydown, notice };
})();
