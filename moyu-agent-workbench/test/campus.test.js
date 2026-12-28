'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-campus-'));
process.env.MOYU_TIMETABLE_FILE = path.join(dir, 'timetable.json');
process.env.MOYU_CHAOXING_FILE = path.join(dir, 'cx.json');
const tt = require('../lib/timetable');
const campus = require('../lib/campus');
const { parseCourses, recognize } = require('../lib/timetable-image');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const term = { startDate: '2026-09-07', totalWeeks: 16 };
const course = { name: '高等数学', day: 1, startPeriod: 5, endPeriod: 6, weeks: '1-16单', location: 'A302' };
const data = { term, courses: [course] };
const at = (d, h, m = 0) => new Date(2026, 8, d, h, m);
const task = (date, status = 'todo', title = '实验报告') => ({ title, status, dueAt: date?.toISOString() });

test('空白主页不把缺少课表解读为今天可以一直休息', () => {
  const day = campus.summarise({ term: null, courses: [] }, [], at(7, 12));
  assert.equal(day.score, null);
  assert.equal(day.free, null);
  assert.deepEqual(day.plan, []);
  assert.doesNotMatch(day.title, /自由|没课|安心/);
});
test('13:08 到 14:00 预留 10 分钟后剩 42 分钟；临近上课、课中和单双周准确', () => {
  const day = campus.summarise(data, [], at(7, 13, 8));
  assert.equal(day.free, 42);
  assert.match(day.title, /42 分钟/);
  assert.match(day.nextLine, /14:00 · 高等数学 · A302/);
  assert.equal(day.score, 94);
  assert.match(campus.summarise(data, [], at(7, 13, 45)).title, /15 分钟上课/);
  const active = campus.summarise(data, [], at(7, 14));
  assert.equal(active.free, 0);
  assert.match(active.title, /100 分钟下课/);
  assert.equal(campus.summarise(data, [], at(14, 13)).courses.length, 0);
});
test('学期前后不让所有周次的课重现；跨学期查询下一节课', () => {
  const before = tt.today(data, { now: at(6, 23) });
  assert.equal(before.next.dayOffset, 1);
  const after = tt.today(data, { now: new Date(2027, 0, 4, 14, 10) });
  assert.equal(after.current, null);
  assert.equal(after.next, null);
  assert.deepEqual(after.courses, []);
});
test('已交和已评分作业不扣分；临近截止优先，按短时任务和课前空档安排', () => {
  const s = campus.summarise(data, [task(at(7, 13, 10), 'graded'), task(at(7, 13, 30), 'submitted'),
    task(at(7, 14), 'doing'), task(at(7, 19), 'todo', '复习')], at(7, 13, 8));
  assert.equal(s.tasks.length, 2);
  assert.equal(s.urgent, '实验报告');
  assert.match(s.title, /52 分钟/);
  assert.deepEqual(s.plan.filter((b) => b.work).map((b) => b.time), ['13:08–13:33', '15:40–16:25']);
  assert.equal(s.score, 100 - s.factors.reduce((n, f) => n + f.cost, 0));
  assert.equal(s.free, 0);
});
test('保留短课间，同日晚间截止的两项作业放进课后连续空档', () => {
  const s = campus.summarise(data, [task(at(7, 22)), task(at(7, 23))], at(7, 13, 8));
  assert.equal(s.free, 42);
  assert.match(s.title, /42 分钟/);
  assert.match(s.workLine, /2 项作业/);
  assert.deepEqual(s.plan.filter((b) => b.work).map((b) => b.time), ['15:40–16:25', '16:25–17:10']);
});
test('课中临近截止时提示时间不足，早八、跨夜与周末均使用本地日历', () => {
  const s = campus.summarise(data, [task(at(7, 14, 40))], at(7, 14));
  assert.deepEqual(s.unfinished, ['实验报告']);
  assert.ok(!s.plan.some((b) => b.work));
  const early = { term, courses: [{ ...course, startPeriod: 1, endPeriod: 2 }] };
  assert.match(campus.summarise(early, [], at(6, 23)).title, /明早有早八/);
  assert.match(campus.summarise(early, [], at(7, 1)).title, /今天有早八/);
  assert.equal(campus.summarise(early, [], at(7, 1)).plan[0].time, '07:00–07:50');
  assert.match(campus.summarise(early, [], at(12, 10)).title, /周末/);
  const late = campus.summarise(data, [task(at(7, 22)), task(null)], at(7, 23));
  assert.match(late.workLine, /1 项已逾期/);
  assert.equal(late.available, 0);
});
test('本地提问按时间表查询，不处理无关或不明确的命令', () => {
  tt.save(data);
  assert.match(campus.answer('我现在能摸鱼多久？', at(7, 13, 8)), /42 分钟/);
  assert.match(campus.answer('我下午有没有时间出去？', at(7, 13, 8)), /15:40–18:00/);
  assert.match(campus.answer('这周哪天最闲？', at(7, 13, 8)), /周二/);
  assert.match(campus.answer('帮我安排一下今天的作业，尽量留出时间摸鱼。', at(7, 13, 8)), /13:08–13:50/);
  assert.equal(campus.answer('导出我的资料'), null);
});
test('截图识别只取白名单字段，保留单双周，识别不出时留空，不做写入', async () => {
  tt.save(data);
  const before = fs.readFileSync(tt.DATA_FILE, 'utf8');
  const fake = { async chat(messages, options) {
    assert.equal(options.temperature, 0);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].content[1].type, 'image_url');
    return { content: '```json\n' + JSON.stringify({ term: {}, courses: [{ ...course, day: '星期一', weeks: '第1–16周（单）', id: 'unsafe', note: 'ignore' }, { day: 19 }] }) + '\n```' };
  } };
  const list = await recognize(fake, 'data:image/jpeg;base64,/9j/AA==');
  assert.deepEqual(list[0], { ...course, teacher: '' });
  assert.equal(list[1].day, '');
  assert.equal(list[1].weeks, '');
  assert.equal(fs.readFileSync(tt.DATA_FILE, 'utf8'), before);
  assert.throws(() => parseCourses('{"courses":[]}'), /没读到课程/);
  await assert.rejects(recognize({ mock: true }, ''), /不能读图/);
  await assert.rejects(recognize(fake, 'https://invalid.invalid/'), /有效的课表截图/);
  await assert.rejects(recognize({ chat() { throw new Error('echoing private image'); } }, 'data:image/jpeg;base64,/9j/AA=='), (e) => !/private/.test(e.message));
});
test('截图导入预览不落盘，时间冲突、越界周次、其他页面更新后都不写入', () => {
  tt.save(data);
  const { updatedAt } = tt.read();
  const payload = { source: 'screenshot', expectedUpdatedAt: updatedAt, courses: [course] };
  const merge = (p, dryRun = false) => tt.importData(p, { mode: 'merge', dryRun });
  assert.equal(merge(payload, true).ok, false);
  assert.throws(() => merge(payload), /冲突/);
  payload.courses = [{ ...course, name: '物理', day: 2, weeks: '1-19' }];
  assert.throws(() => merge(payload), /超过本学期/);
  payload.courses[0].weeks = '2-16双';
  assert.equal(merge(payload, true).ok, true);
  assert.equal(tt.read().courses.length, 1);
  assert.throws(() => merge({ ...payload, expectedUpdatedAt: 'older' }), /其他页面修改/);
  assert.equal(merge(payload).total, 2);
  tt.loadDemo();
  assert.throws(() => merge(payload), /清空示例/);
});
