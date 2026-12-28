'use strict';

// A local preview comes first. The only request carrying pixels is the explicit
// recognition action. The normal timetable merge API receives editable fields only.
const CourseImage = (() => {
  const dialog = () => $('#image-panel');
  let image = '', expectedUpdatedAt, reader, saving = false, timer, epoch = 0, check = 0, approved = null;
  const status = (text, bad = false) => {
    $('#image-status').textContent = text;
    $('#image-status').classList.toggle('urgent', bad);
  };
  function target() {
    const service = state.models.find((m) => m.id === state.model.preset);
    const mock = !service || service.id === 'mock';
    const name = service && (state.model.model || service.model);
    const endpoint = service?.id === 'custom' ? state.model.baseUrl : service?.baseUrl;
    $('#image-model').textContent = mock ? '选择视觉模型' : `更换模型 · ${name}`;
    $('#image-notice').textContent = mock ? '本地模拟不能读图，可选用本机视觉模型或手动录入。'
      : `点击「开始识别」才会把截图发往 ${endpoint}。请使用支持图片的模型，可能消耗额度。工作台不保存图片。`;
    $('#image-read').disabled = !image || mock || !!reader;
  }
  function review(on) {
    dialog().classList.toggle('reviewing', on);
    $('#image-review').hidden = $('#image-save').hidden = $('#image-back').hidden = !on;
    $('#image-choose').hidden = $('#image-read').hidden = $('#image-manual').hidden = on;
    $('#image-courses').replaceChildren();
    $('#image-save').disabled = true;
    approved = null;
    ++check;
    clearTimeout(timer);
    status('');
    target();
  }
  function open(file) {
    if (reader || saving || (dialog().open && !$('#image-review').hidden)) return;
    if (!dialog().open) {
      review(false);
      dialog().showModal();
    }
    if (file) selectFile(file);
  }
  async function selectFile(file) {
    if (!file || reader || saving) return;
    const version = ++epoch;
    image = '';
    $('#image-preview').hidden = true;
    $('#image-drop span').hidden = false;
    target();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 16 * 1024 * 1024) {
      return status('请选择不超过 16 MB 的 PNG、JPG 或 WebP 截图。', true);
    }
    status('正在本机处理图片…');
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
      if (version !== epoch) return;
      // Re-encode locally; strip metadata and keep grid labels legible.
      const canvas = document.createElement('canvas');
      const ratio = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.round(bitmap.width * ratio);
      canvas.height = Math.round(bitmap.height * ratio);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const result = canvas.toDataURL('image/jpeg', .91);
      if (!result.startsWith('data:image/jpeg') || result.length > 4000000) return status('图片过大，请只截取课表部分。', true);
      image = result;
      $('#image-preview').src = image;
      $('#image-preview').hidden = false;
      $('#image-drop span').hidden = true;
      status('图片仅在本机预览，点击图片可以更换。');
      target();
    } catch { if (version === epoch) status('这张图片无法打开，请重新截图。', true); }
    finally { bitmap?.close(); }
  }
  function addRow(course = {}) {
    const row = el('div', 'image-course');
    const field = (key, name, attrs = '') => `<label>${name}<input class="plan-input" name="${key}" value="${esc(course[key])}" ${attrs} /></label>`;
    row.innerHTML = field('name', '课程名称', 'maxlength="60" required')
      + `<label>星期<select name="day" class="plan-input" required><option value="">选星期</option>${TT_WEEKDAYS.map((day, i) => `<option value="${i + 1}">${day}</option>`).join('')}</select></label>`
      + field('startPeriod', '开始节次', 'type="number" min="1" max="20" required')
      + field('endPeriod', '结束节次', 'type="number" min="1" max="20" required')
      + field('weeks', '周次', 'maxlength="80" placeholder="如 1-16单" required')
      + field('location', '教室', 'maxlength="40"') + field('teacher', '老师', 'maxlength="40"')
      + `<button class="icon-btn" type="button" aria-label="移除这门课程" title="移除这门课程">${icon('trash')}</button>`;
    $('select', row).value = course.day || '';
    $('button', row).onclick = () => { row.remove(); validate(); };
    $('#image-courses').append(row);
    return row;
  }
  function validate() {
    const seq = ++check;
    clearTimeout(timer);
    approved = null;
    $('#image-save').disabled = true;
    const rows = $$('.image-course');
    const courses = rows.map((row) => Object.fromEntries($$('input,select', row).map((i) => [i.name, i.value.trim()])));
    if (!courses.length) return status('至少要有一门课程。');
    const body = { courses, mode: 'merge', source: 'screenshot', expectedUpdatedAt };
    if (!$('#image-term').hidden) {
      const startDate = $('#image-start').value;
      if (!startDate || !$('#image-weeks').checkValidity()) return status('请填写开学日期和总周数。');
      if (new Date(startDate + 'T12:00:00').getDay() !== 1) return status('请选择第一周的周一。', true);
      body.term = { startDate, totalWeeks: Number($('#image-weeks').value) };
    }
    if ($('#image-courses :invalid')) return status('请补全课程名称、星期、节次和周次。');
    status('正在检查节次和时间冲突…');
    timer = setTimeout(async () => {
      try {
        const result = await post('/api/timetable/import', { ...body, dryRun: true });
        if (seq !== check) return;
        if (!result.ok) return status(result.errors.join('\n'), true);
        approved = body;
        $('#image-save').disabled = false;
        status(`共 ${courses.length} 门课程，未发现时间冲突。核对后再导入。`);
      } catch (error) { if (seq === check) status(error.message, true); }
    }, 280);
  }
  async function read() {
    if (reader || !image || $('#image-read').disabled) return;
    const controller = new AbortController();
    reader = controller;
    $('#image-drop').disabled = $('#image-model').disabled = $('#image-read').disabled = true;
    status('正在识别，请稍候…');
    try {
      const timetable = await api('/api/timetable', { signal: controller.signal });
      if (timetable.demo) return status('当前是示例课表。为避免混入示例课程，请先到课程表清空示例、核对学期，再导入截图。', true);
      expectedUpdatedAt = timetable.updatedAt;
      const { courses } = await api('/api/timetable/recognize', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ ...state.model, image }),
      });
      if (controller.signal.aborted) return;
      review(true);
      $('#image-reference').src = image;
      $('#image-term').hidden = !!timetable.term;
      $('#image-start').value = '';
      $('#image-weeks').value = 16;
      courses.forEach(addRow);
      validate();
      dialog().scrollTop = 0;
    } catch (error) { if (!controller.signal.aborted) status(error.message, true); }
    finally {
      if (reader === controller) {
        reader = null;
        $('#image-drop').disabled = $('#image-model').disabled = false;
        target();
      }
    }
  }
  async function save() {
    if (!approved || saving) return;
    saving = true;
    $('#image-review').inert = true;
    $$('button', dialog()).forEach((b) => { b.disabled = true; });
    try {
      const result = await post('/api/timetable/import', approved);
      dialog().close();
      state.ttWeek = null;
      await switchSection('timetable');
      $('#tt-banner')?.prepend(el('div', 'note', `截图已导入 ${result.imported} 门课程。`));
    } catch (error) { status(error.message, true); }
    finally {
      saving = false;
      $('#image-review').inert = false;
      $$('button', dialog()).forEach((b) => { b.disabled = false; });
      target();
    }
  }
  function bind() {
    const panel = dialog();
    $('#image-menu').onclick = () => { closeMenu($('#composer-tools')); open(); };
    $('#image-model').onclick = () => $('#model-toggle').click();
    $('#model-panel').addEventListener('close', () => { if (panel.open) target(); });
    $('#image-drop').onclick = () => $('#image-file').click();
    $('#image-file').onchange = (event) => { selectFile(event.target.files[0]); event.target.value = ''; };
    $('#image-read').onclick = read;
    $('#image-save').onclick = save;
    $('#image-add').onclick = () => { const row = addRow(); validate(); $('input', row).focus(); };
    $('#image-back').onclick = () => {
      review(false);
      $('#image-reference').removeAttribute('src');
      $('#image-review details').open = false;
      $('#image-file').click();
    };
    $('#image-review').oninput = validate;
    $('#image-manual').onclick = async () => {
      panel.close();
      await switchSection('timetable');
      $(TT.data?.term ? '#tt-name' : '#tt-term-start')?.focus();
    };
    panel.oncancel = (e) => { if (saving) e.preventDefault(); };
    panel.onclose = () => {
      ++epoch; ++check;
      clearTimeout(timer);
      reader?.abort();
      reader = approved = null;
      $('#image-model').disabled = $('#image-drop').disabled = false;
      image = '';
      $('#image-courses').replaceChildren();
      $('#image-preview').removeAttribute('src');
      $('#image-reference').removeAttribute('src');
      $('#image-preview').hidden = true;
      $('#image-drop span').hidden = false;
      $('#image-review details').open = false;
    };
    const accepts = () => !$('dialog[open]:not(#image-panel)') && (panel.open || ['chat', 'timetable'].includes(state.activeSection));
    document.addEventListener('paste', (e) => {
      const file = e.clipboardData?.files?.[0];
      if (!accepts() || !file?.type.startsWith('image/')) return;
      e.preventDefault(); open(file);
    });
    document.addEventListener('dragover', (e) => {
      if (accepts() && e.dataTransfer.types.includes('Files')) e.preventDefault();
    });
    document.addEventListener('drop', (e) => {
      const file = e.dataTransfer.files[0];
      if (!accepts() || !file) return;
      e.preventDefault(); open(file);
    });
  }
  return { open, bind };
})();
