'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const chaoxing = require('../lib/chaoxing');

function makeStore(now = new Date('2026-12-26T12:00:00+08:00')) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moyu-chaoxing-'));
  const file = path.join(dir, 'state.json');
  return { store: chaoxing.createStore({ file, nowFn: () => now }), file, dir };
}

test('chaoxing: 课程与作业 CRUD + 持久化', () => {
  const { store, file } = makeStore();
  const { course } = store.createCourse({
    name: '高等数学', teacher: '张老师', url: 'https://mooc1.chaoxing.com/course/1', note: '',
  });
  assert.ok(course.id.startsWith('cx_course_'));
  const { assignment } = store.createAssignment({
    courseId: course.id, title: '第三章作业', type: '作业',
    dueAt: '2026-12-28T23:59:00+08:00', status: 'todo', maxScore: 100,
  });
  assert.equal(assignment.submittedAt, null);

  const updated = store.updateAssignment(assignment.id, { status: 'submitted' });
  assert.ok(updated.assignment.submittedAt);
  const graded = store.updateAssignment(assignment.id, { status: 'graded', score: 90 });
  assert.equal(graded.assignment.score, 90);

  // 新 store 实例读同一文件，数据仍在
  const reopened = chaoxing.createStore({ file });
  assert.equal(reopened.snapshot().courses.length, 1);
  assert.equal(reopened.snapshot().assignments[0].status, 'graded');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  store.updateCourse(course.id, { teacher: '李老师' });
  assert.equal(store.snapshot().courses[0].teacher, '李老师');
  store.deleteAssignment(assignment.id);
  assert.equal(store.snapshot().assignments.length, 0);
});

test('chaoxing: 校验非法域名/枚举/分数/必填', () => {
  const { store } = makeStore();
  assert.throws(() => store.createCourse({ name: '' }), /必填/);
  assert.throws(() => store.createCourse({ name: 'x', url: 'http://mooc1.chaoxing.com/' }), /只允许 https/);
  assert.throws(() => store.createCourse({ name: 'x', url: 'https://evil-chaoxing.com/' }), /只允许 https/);
  assert.throws(() => store.createCourse({ name: 'x', url: 'https://chaoxing.com.evil.com/' }), /只允许 https/);
  assert.equal(chaoxing.cleanChaoxingUrl('https://chaoxing.com/'), 'https://chaoxing.com/');
  assert.equal(chaoxing.cleanChaoxingUrl(''), '');

  const { course } = store.createCourse({ name: '英语' });
  assert.throws(() => store.createAssignment({ courseId: course.id, title: 'a', type: '考试' }), /作业类型/);
  assert.throws(() => store.createAssignment({ courseId: course.id, title: 'a', status: 'done' }), /作业状态/);
  assert.throws(() => store.createAssignment({ courseId: course.id, title: 'a', dueAt: '明天' }), /合法时间/);
  assert.throws(() => store.createAssignment({ courseId: course.id, title: 'a', score: -1 }), /得分/);
  assert.throws(() => store.createAssignment({ courseId: course.id, title: 'a', score: 120, maxScore: 100 }), /不能超过满分/);
  assert.throws(() => store.createAssignment({ courseId: 'nope', title: 'a' }), /所属课程不存在/);
  assert.throws(() => store.updateCourse('missing', { name: 'x' }), /课程不存在/);
});

test('chaoxing: 凭据字段一律拒绝', () => {
  const { store } = makeStore();
  assert.throws(() => store.createCourse({ name: 'x', password: 'secret' }), /不接受凭据字段/);
  assert.throws(() => store.createCourse({ name: 'x', note: { cookie: 'a=b' } }), /不接受凭据字段/);
  const r = store.importData({
    courses: [
      { ref: 'ok', name: '正常课' },
      { ref: 'bad', name: '带 cookie 的课', cookies: 'SESSION=1' },
    ],
    assignments: [
      { courseId: 'ok', title: '正常作业' },
      { courseId: 'ok', title: '带 token 的作业', token: 'abc' },
    ],
  });
  assert.equal(r.importedCourses, 1);
  assert.equal(r.importedAssignments, 1);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0].error, /凭据/);
  assert.match(r.errors[1].error, /凭据/);
});

test('chaoxing: 汇总统计、排序与每课进度', () => {
  const { store } = makeStore(); // now = 2026-12-26 12:00 +08
  const { course } = store.createCourse({ name: '物理' });
  const mk = (title, dueAt, status, extra = {}) => store.createAssignment({
    courseId: course.id, title, dueAt, status, ...extra,
  });
  mk('已逾期', '2026-12-25T12:00:00+08:00', 'todo');
  mk('24h内', '2026-12-27T10:00:00+08:00', 'doing');
  mk('7天内', '2026-12-31T12:00:00+08:00', 'todo');
  mk('远期', '2027-02-01T12:00:00+08:00', 'todo');
  mk('已交', '2026-12-20T12:00:00+08:00', 'submitted');
  mk('出分1', '2026-12-20T12:00:00+08:00', 'graded', { score: 80, maxScore: 100 });
  mk('出分2', '2026-12-21T12:00:00+08:00', 'graded', { score: 45, maxScore: 50 });

  const snap = store.snapshot();
  assert.equal(snap.summary.pending, 4);
  assert.equal(snap.summary.overdue, 1);
  assert.equal(snap.summary.dueWithin24h, 1);
  assert.equal(snap.summary.dueWithin7d, 2);
  assert.equal(snap.summary.submitted, 1);
  assert.equal(snap.summary.graded, 2);
  assert.equal(snap.summary.avgScoreRate, 85); // (0.8+0.9)/2
  assert.equal(snap.summary.perCourse[0].progressPercent, 43); // 3/7
  // 按截止升序
  const dues = snap.assignments.map((a) => a.dueAt);
  assert.deepEqual(dues, [...dues].sort());
  assert.equal(snap.assignments[0].title, '已交');
});

test('chaoxing: 导入逐条容错 + ref 映射 + 导出可回导', () => {
  const { store } = makeStore();
  const r = store.importData({
    courses: [
      { ref: 'c1', name: '化学', url: 'https://mooc2.chaoxing.com/x' },
      { ref: 'c2', name: '' },
      { id: 'old-id', name: '生物' },
    ],
    assignments: [
      { courseId: 'c1', title: '实验报告', type: '资料', dueAt: '2026-12-30T00:00:00+08:00' },
      { courseId: 'old-id', title: '观察记录' },
      { courseId: 'ghost', title: '无主作业' },
      { courseId: 'c1', title: '坏链接', url: 'https://example.com/' },
    ],
  });
  assert.equal(r.importedCourses, 2);
  assert.equal(r.importedAssignments, 2);
  assert.equal(r.errors.length, 3);
  assert.ok(r.idMap.c1 && r.idMap['old-id']);

  const exported = store.exportData();
  assert.equal(exported.courses.length, 2);
  const { store: store2 } = makeStore();
  const r2 = store2.importData(exported);
  assert.equal(r2.importedCourses, 2);
  assert.equal(r2.importedAssignments, 2);
  assert.equal(r2.errors.length, 0);
});

test('chaoxing: 删除课程级联删除作业并返回数量', () => {
  const { store } = makeStore();
  const { course } = store.createCourse({ name: '历史' });
  const { course: other } = store.createCourse({ name: '地理' });
  store.createAssignment({ courseId: course.id, title: 'a1' });
  store.createAssignment({ courseId: course.id, title: 'a2' });
  store.createAssignment({ courseId: other.id, title: 'b1' });
  const r = store.deleteCourse(course.id);
  assert.equal(r.deletedAssignments, 2);
  assert.equal(r.courses.length, 1);
  assert.equal(r.assignments.length, 1);
  assert.equal(r.assignments[0].title, 'b1');
  assert.throws(() => store.deleteCourse(course.id), /课程不存在/);
});
