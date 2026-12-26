'use strict';

/**
 * 学习通课程（本地管理）
 *
 * 边界（硬性）：只管理用户自己录入/导入的课程与作业信息。
 * 不接收/保存学习通账号密码或 cookies，不登录、不抓取学习通，
 * 不自动刷课、不自动答题、不自动提交作业。课程/作业链接仅供用户
 * 本人点击打开官方页面操作。
 *
 * 数据落在 runs/chaoxing/state.json（gitignored），可用
 * MOYU_CHAOXING_FILE 覆盖（测试用临时目录）。原子写 + 0600。
 */

const fs = require('fs');
const path = require('path');
const { dataPath } = require('./paths');
const crypto = require('crypto');

const TYPES = ['作业', '测验', '讨论', '资料', '其他'];
const STATUSES = ['todo', 'doing', 'submitted', 'graded'];
const STATUS_LABELS = { todo: '待做', doing: '进行中', submitted: '已提交', graded: '已出分' };
const LIMITS = { courses: 200, assignments: 2000, importEach: 500 };
const FORBIDDEN_KEYS = new Set([
  'cookie', 'cookies', 'token', 'accesstoken', 'refreshtoken', 'password', 'passwd',
  'pwd', 'authorization', 'session', 'sessionid', 'credential', 'credentials',
  'secret', 'apikey', 'account', 'username', 'loginname',
]);
const COURSE_FIELDS = new Set(['name', 'teacher', 'url', 'note']);
const ASSIGNMENT_FIELDS = new Set([
  'courseId', 'title', 'type', 'dueAt', 'status', 'score', 'maxScore', 'url', 'note',
]);

class ChaoxingError extends Error {
  constructor(message, statusCode = 400, code = 'CHAOXING_INVALID') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function defaultFile() {
  return process.env.MOYU_CHAOXING_FILE
    ? path.resolve(process.env.MOYU_CHAOXING_FILE)
    : dataPath('runs', 'chaoxing', 'state.json');
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function findForbiddenKey(value, trail = '') {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenKey(value[i], `${trail}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const [key, v] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (FORBIDDEN_KEYS.has(normalized)) return trail ? `${trail}.${key}` : key;
    const hit = findForbiddenKey(v, trail ? `${trail}.${key}` : key);
    if (hit) return hit;
  }
  return null;
}

function assertNoForbidden(input) {
  const hit = findForbiddenKey(input);
  if (hit) {
    throw new ChaoxingError(
      `不接受凭据字段「${hit}」：本模块不保存账号、密码、cookie 或 token，请删除该字段后重试`,
    );
  }
}

function cleanText(value, { field, required = false, max }) {
  if (value === undefined || value === null) {
    if (required) throw new ChaoxingError(`${field}必填`);
    return '';
  }
  if (typeof value !== 'string') throw new ChaoxingError(`${field}必须是字符串`);
  const text = value.trim();
  if (required && !text) throw new ChaoxingError(`${field}必填`);
  if (text.length > max) throw new ChaoxingError(`${field}不能超过 ${max} 个字符`);
  return text;
}

/** 链接只允许 https 且域名为 chaoxing.com 或其子域名；空允许。 */
function cleanChaoxingUrl(value, field = '链接') {
  const text = cleanText(value, { field, max: 2048 });
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch (_) { throw new ChaoxingError(`${field}不是合法 URL`); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || (host !== 'chaoxing.com' && !host.endsWith('.chaoxing.com'))) {
    throw new ChaoxingError(`${field}只允许 https://*.chaoxing.com 官方链接`);
  }
  if (url.username || url.password) throw new ChaoxingError(`${field}不能包含账号密码`);
  return url.toString();
}

function cleanIsoOrNull(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ChaoxingError(`${field}必须是 ISO 时间字符串`);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ChaoxingError(`${field}不是合法时间`);
  return d.toISOString();
}

function cleanScore(value, field, { positive = false } = {}) {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 10000 || (positive && n <= 0)) {
    throw new ChaoxingError(positive ? `${field}必须是 0 到 10000 之间的正数` : `${field}必须是 0 到 10000 之间的数值`);
  }
  return Math.round(n * 100) / 100;
}

function assertKnownFields(input, allowed, extraAllowed = []) {
  const extra = new Set(extraAllowed);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key) && !extra.has(key)) throw new ChaoxingError(`未知字段「${key}」`);
  }
}

function validateCourseInput(input, { partial = false, extraAllowed = [] } = {}) {
  if (!isPlainObject(input)) throw new ChaoxingError('课程必须是对象');
  assertNoForbidden(input);
  assertKnownFields(input, COURSE_FIELDS, extraAllowed);
  const out = {};
  if (!partial || 'name' in input) out.name = cleanText(input.name, { field: '课程名称', required: true, max: 80 });
  if (!partial || 'teacher' in input) out.teacher = cleanText(input.teacher, { field: '教师', max: 40 });
  if (!partial || 'url' in input) out.url = cleanChaoxingUrl(input.url, '课程链接');
  if (!partial || 'note' in input) out.note = cleanText(input.note, { field: '课程备注', max: 500 });
  return out;
}

function validateAssignmentInput(input, { partial = false, extraAllowed = [] } = {}) {
  if (!isPlainObject(input)) throw new ChaoxingError('作业必须是对象');
  assertNoForbidden(input);
  assertKnownFields(input, ASSIGNMENT_FIELDS, extraAllowed);
  const out = {};
  if (!partial || 'courseId' in input) {
    out.courseId = cleanText(input.courseId, { field: '所属课程', required: true, max: 100 });
  }
  if (!partial || 'title' in input) out.title = cleanText(input.title, { field: '作业标题', required: true, max: 120 });
  if (!partial || 'type' in input) {
    const type = input.type === undefined || input.type === '' ? '作业' : input.type;
    if (!TYPES.includes(type)) throw new ChaoxingError(`作业类型只能是：${TYPES.join('、')}`);
    out.type = type;
  }
  if (!partial || 'dueAt' in input) out.dueAt = cleanIsoOrNull(input.dueAt, '截止时间');
  if (!partial || 'status' in input) {
    const status = input.status === undefined || input.status === '' ? 'todo' : input.status;
    if (!STATUSES.includes(status)) throw new ChaoxingError(`作业状态只能是：${STATUSES.join('、')}`);
    out.status = status;
  }
  if (!partial || 'score' in input) out.score = cleanScore(input.score, '得分');
  if (!partial || 'maxScore' in input) out.maxScore = cleanScore(input.maxScore, '满分', { positive: true });
  if (!partial || 'url' in input) out.url = cleanChaoxingUrl(input.url, '作业链接');
  if (!partial || 'note' in input) out.note = cleanText(input.note, { field: '作业备注', max: 500 });
  return out;
}

function assertScorePair(a) {
  if (a.score !== null && a.maxScore !== null && a.score > a.maxScore) {
    throw new ChaoxingError('得分不能超过满分');
  }
}

function emptyState() {
  return { version: 1, courses: [], assignments: [] };
}

function sortAssignments(list) {
  return [...list].sort((a, b) => {
    const ad = a.dueAt ? Date.parse(a.dueAt) : Number.POSITIVE_INFINITY;
    const bd = b.dueAt ? Date.parse(b.dueAt) : Number.POSITIVE_INFINITY;
    if (ad !== bd) return ad - bd;
    return String(a.createdAt).localeCompare(String(b.createdAt));
  });
}

function summarize(state, now = new Date()) {
  const t = now.getTime();
  const day = 24 * 60 * 60 * 1000;
  const pending = state.assignments.filter((a) => a.status === 'todo' || a.status === 'doing');
  const dueMs = (a) => (a.dueAt ? Date.parse(a.dueAt) : null);
  const gradedWithScore = state.assignments.filter(
    (a) => a.score !== null && a.maxScore !== null && a.maxScore > 0,
  );
  const avgScoreRate = gradedWithScore.length
    ? Math.round((gradedWithScore.reduce((s, a) => s + a.score / a.maxScore, 0) / gradedWithScore.length) * 1000) / 10
    : null;
  const perCourse = state.courses.map((c) => {
    const list = state.assignments.filter((a) => a.courseId === c.id);
    const done = list.filter((a) => a.status === 'submitted' || a.status === 'graded').length;
    return {
      courseId: c.id,
      total: list.length,
      pending: list.filter((a) => a.status === 'todo' || a.status === 'doing').length,
      submitted: list.filter((a) => a.status === 'submitted').length,
      graded: list.filter((a) => a.status === 'graded').length,
      overdue: list.filter((a) => (a.status === 'todo' || a.status === 'doing') && dueMs(a) !== null && dueMs(a) < t).length,
      progressPercent: list.length ? Math.round((done / list.length) * 100) : 0,
    };
  });
  return {
    courseCount: state.courses.length,
    assignmentCount: state.assignments.length,
    pending: pending.length,
    overdue: pending.filter((a) => dueMs(a) !== null && dueMs(a) < t).length,
    dueWithin24h: pending.filter((a) => dueMs(a) !== null && dueMs(a) >= t && dueMs(a) <= t + day).length,
    dueWithin7d: pending.filter((a) => dueMs(a) !== null && dueMs(a) >= t && dueMs(a) <= t + 7 * day).length,
    submitted: state.assignments.filter((a) => a.status === 'submitted').length,
    graded: state.assignments.filter((a) => a.status === 'graded').length,
    avgScoreRate,
    perCourse,
  };
}

function createStore({ file = defaultFile(), nowFn = () => new Date() } = {}) {
  const stateFile = path.resolve(file);
  const nowIso = () => nowFn().toISOString();
  const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

  function read() {
    if (!fs.existsSync(stateFile)) return emptyState();
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch (e) {
      throw new ChaoxingError(`学习通本地数据文件损坏：${e.message}`, 500, 'CHAOXING_CORRUPT');
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.courses) || !Array.isArray(parsed.assignments)) {
      throw new ChaoxingError('学习通本地数据文件格式不正确', 500, 'CHAOXING_CORRUPT');
    }
    return { version: 1, courses: parsed.courses, assignments: parsed.assignments };
  }

  function write(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, stateFile);
    try { fs.chmodSync(stateFile, 0o600); } catch (_) { /* Windows 等平台忽略 */ }
  }

  function snapshot(state = read()) {
    return {
      courses: state.courses,
      assignments: sortAssignments(state.assignments),
      summary: summarize(state, nowFn()),
    };
  }

  function createCourse(input) {
    const clean = validateCourseInput(input);
    const state = read();
    if (state.courses.length >= LIMITS.courses) throw new ChaoxingError(`课程数量已达上限 ${LIMITS.courses}`, 413);
    const ts = nowIso();
    const course = { id: newId('cx_course'), ...clean, createdAt: ts, updatedAt: ts };
    state.courses.push(course);
    write(state);
    return { course, ...snapshot(state) };
  }

  function updateCourse(id, input) {
    const clean = validateCourseInput(input, { partial: true });
    const state = read();
    const course = state.courses.find((c) => c.id === id);
    if (!course) throw new ChaoxingError('课程不存在', 404, 'CHAOXING_NOT_FOUND');
    Object.assign(course, clean, { updatedAt: nowIso() });
    write(state);
    return { course, ...snapshot(state) };
  }

  /** 删除课程时级联删除其作业，并返回删除的作业数。 */
  function deleteCourse(id) {
    const state = read();
    const idx = state.courses.findIndex((c) => c.id === id);
    if (idx < 0) throw new ChaoxingError('课程不存在', 404, 'CHAOXING_NOT_FOUND');
    const [removed] = state.courses.splice(idx, 1);
    const before = state.assignments.length;
    state.assignments = state.assignments.filter((a) => a.courseId !== id);
    write(state);
    return { deleted: true, course: removed, deletedAssignments: before - state.assignments.length, ...snapshot(state) };
  }

  function applyStatusTimes(assignment, previousStatus) {
    if (assignment.status === 'submitted' || assignment.status === 'graded') {
      if (!assignment.submittedAt || (previousStatus !== 'submitted' && previousStatus !== 'graded')) {
        assignment.submittedAt = assignment.submittedAt || nowIso();
      }
    } else {
      assignment.submittedAt = null;
    }
  }

  function createAssignment(input) {
    const clean = validateAssignmentInput(input);
    assertScorePair(clean);
    const state = read();
    if (!state.courses.some((c) => c.id === clean.courseId)) throw new ChaoxingError('所属课程不存在');
    if (state.assignments.length >= LIMITS.assignments) throw new ChaoxingError(`作业数量已达上限 ${LIMITS.assignments}`, 413);
    const ts = nowIso();
    const assignment = {
      id: newId('cx_assignment'), ...clean,
      submittedAt: null, createdAt: ts, updatedAt: ts,
    };
    applyStatusTimes(assignment, null);
    state.assignments.push(assignment);
    write(state);
    return { assignment, ...snapshot(state) };
  }

  function updateAssignment(id, input) {
    const clean = validateAssignmentInput(input, { partial: true });
    const state = read();
    const assignment = state.assignments.find((a) => a.id === id);
    if (!assignment) throw new ChaoxingError('作业不存在', 404, 'CHAOXING_NOT_FOUND');
    if (clean.courseId && !state.courses.some((c) => c.id === clean.courseId)) {
      throw new ChaoxingError('所属课程不存在');
    }
    const previousStatus = assignment.status;
    Object.assign(assignment, clean, { updatedAt: nowIso() });
    assertScorePair(assignment);
    applyStatusTimes(assignment, previousStatus);
    write(state);
    return { assignment, ...snapshot(state) };
  }

  function deleteAssignment(id) {
    const state = read();
    const idx = state.assignments.findIndex((a) => a.id === id);
    if (idx < 0) throw new ChaoxingError('作业不存在', 404, 'CHAOXING_NOT_FOUND');
    const [removed] = state.assignments.splice(idx, 1);
    write(state);
    return { deleted: true, assignment: removed, ...snapshot(state) };
  }

  /**
   * 导入用户粘贴的 JSON：{courses:[...], assignments:[...]}。
   * 逐条校验、逐条报错，不整批失败；含凭据字段的条目整条拒绝。
   * 课程可用 id 或 ref 作为临时引用，作业 courseId 填该引用即可，
   * 服务端会映射为新生成的 id；也可直接引用已有课程 id。
   */
  function importData(input) {
    if (!isPlainObject(input)) throw new ChaoxingError('导入内容必须是 {courses:[], assignments:[]} 对象');
    assertNoForbidden({ ...input, courses: undefined, assignments: undefined });
    const coursesIn = input.courses === undefined ? [] : input.courses;
    const assignmentsIn = input.assignments === undefined ? [] : input.assignments;
    if (!Array.isArray(coursesIn) || !Array.isArray(assignmentsIn)) {
      throw new ChaoxingError('courses 与 assignments 必须是数组');
    }
    if (coursesIn.length > LIMITS.importEach || assignmentsIn.length > LIMITS.importEach) {
      throw new ChaoxingError(`单次导入课程/作业各不能超过 ${LIMITS.importEach} 条`, 413);
    }
    const state = read();
    const errors = [];
    const idMap = {};
    let importedCourses = 0;
    let importedAssignments = 0;

    coursesIn.forEach((raw, index) => {
      try {
        const clean = validateCourseInput(raw, { extraAllowed: ['id', 'ref', 'createdAt', 'updatedAt'] });
        if (state.courses.length >= LIMITS.courses) throw new ChaoxingError(`课程数量已达上限 ${LIMITS.courses}`);
        const ts = nowIso();
        const course = { id: newId('cx_course'), ...clean, createdAt: ts, updatedAt: ts };
        state.courses.push(course);
        importedCourses += 1;
        for (const ref of [raw.id, raw.ref]) {
          if (typeof ref === 'string' && ref) idMap[ref] = course.id;
        }
      } catch (e) {
        errors.push({ kind: 'course', index, error: e.message });
      }
    });

    assignmentsIn.forEach((raw, index) => {
      try {
        const clean = validateAssignmentInput(raw, {
          extraAllowed: ['id', 'createdAt', 'updatedAt', 'submittedAt'],
        });
        clean.courseId = idMap[clean.courseId] || clean.courseId;
        assertScorePair(clean);
        if (!state.courses.some((c) => c.id === clean.courseId)) {
          throw new ChaoxingError('所属课程不存在（courseId 需引用本次导入的课程 id/ref 或已有课程 id）');
        }
        if (state.assignments.length >= LIMITS.assignments) throw new ChaoxingError(`作业数量已达上限 ${LIMITS.assignments}`);
        const ts = nowIso();
        const assignment = {
          id: newId('cx_assignment'), ...clean,
          submittedAt: cleanIsoOrNull(raw.submittedAt, '提交时间'),
          createdAt: ts, updatedAt: ts,
        };
        applyStatusTimes(assignment, null);
        state.assignments.push(assignment);
        importedAssignments += 1;
      } catch (e) {
        errors.push({ kind: 'assignment', index, error: e.message });
      }
    });

    if (importedCourses || importedAssignments) write(state);
    return { importedCourses, importedAssignments, errors, idMap, ...snapshot(state) };
  }

  function exportData() {
    const state = read();
    return {
      version: 1,
      exportedAt: nowIso(),
      courses: state.courses,
      assignments: sortAssignments(state.assignments),
    };
  }

  return {
    file: stateFile,
    read,
    snapshot,
    createCourse,
    updateCourse,
    deleteCourse,
    createAssignment,
    updateAssignment,
    deleteAssignment,
    importData,
    exportData,
  };
}

const defaultStore = createStore();

function describe() {
  return {
    name: '学习通课程',
    boundary: '本地管理用户自己录入/导入的课程与作业；不接收账号密码或 cookies，不登录、不抓取学习通，不自动刷课/答题/提交作业。提交请本人打开学习通官方页面操作。',
    storage: 'runs/chaoxing/state.json（gitignored，可用 MOYU_CHAOXING_FILE 覆盖）',
    types: TYPES,
    statuses: STATUSES,
    statusLabels: STATUS_LABELS,
    urlRule: '课程/作业链接只允许 https://chaoxing.com 或其子域名，空允许',
    deleteCourse: '级联删除该课程下的作业，并返回 deletedAssignments',
    importFormat: {
      courses: [{ ref: 'c1', name: '课程名', teacher: '教师', url: 'https://mooc1.chaoxing.com/...', note: '' }],
      assignments: [{ courseId: 'c1', title: '作业标题', type: '作业', dueAt: '2026-12-31T23:59:00+08:00', status: 'todo', score: null, maxScore: 100, url: '', note: '' }],
    },
  };
}

module.exports = {
  TYPES,
  STATUSES,
  STATUS_LABELS,
  ChaoxingError,
  createStore,
  describe,
  summarize,
  sortAssignments,
  validateCourseInput,
  validateAssignmentInput,
  cleanChaoxingUrl,
  // 默认单例（server.js 使用）
  snapshot: () => defaultStore.snapshot(),
  createCourse: (input) => defaultStore.createCourse(input),
  updateCourse: (id, input) => defaultStore.updateCourse(id, input),
  deleteCourse: (id) => defaultStore.deleteCourse(id),
  createAssignment: (input) => defaultStore.createAssignment(input),
  updateAssignment: (id, input) => defaultStore.updateAssignment(id, input),
  deleteAssignment: (id) => defaultStore.deleteAssignment(id),
  importData: (input) => defaultStore.importData(input),
  exportData: () => defaultStore.exportData(),
};
