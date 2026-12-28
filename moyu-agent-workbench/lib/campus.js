'use strict';

// Campus calculations use the same local clock, period table and week rules as the calendar.
// Only the fields displayed in the UI leave this module. No model is involved.
const timetable = require('./timetable');
const chaoxing = require('./chaoxing');
const TRAVEL = 10;
const WORK = 45;
const MORNING = 7 * 60;
const EVENING = 23 * 60;
const pad = (n) => String(n).padStart(2, '0');
const minute = (date) => date.getHours() * 60 + date.getMinutes();
const clock = (n) => `${pad(Math.floor(n / 60))}:${pad(n % 60)}`;
const fmt = (n) => n < 60 ? `${n} 分钟` : `${Math.floor(n / 60)} 小时` + (n % 60 ? ` ${n % 60} 分钟` : '');

function summarise(data, assignments, now = new Date()) {
  const day = timetable.today(data, { now });
  const start = minute(now);
  const periods = timetable.periodsOf(data);
  const ready = !!data.term && data.courses.length > 0;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const courses = day.courses.map((c) => ({
    name: c.name, location: c.location,
    start: timetable.periodBounds(periods, c.startPeriod).startMin,
    end: timetable.periodBounds(periods, c.endPeriod).endMin,
  })).sort((a, b) => a.start - b.start);
  const pending = chaoxing.sortAssignments(assignments.filter((a) => ['doing', 'todo'].includes(a.status))).map((a) => {
    const due = a.dueAt ? new Date(a.dueAt) : null;
    const minutes = due ? Math.ceil((due - now) / 60000) : null;
    const late = !!due && due < now;
    const today = !!due && !late && due < tomorrow;
    const label = !due ? '未设截止时间' : (late ? '已逾期' : today ? '今天' : `${due.getMonth() + 1}/${due.getDate()}`) + ' ' + clock(minute(due));
    return { title: a.title, today, late, label, minutes, end: today ? minute(due) : EVENING, estimate: a.status === 'doing' ? 25 : WORK };
  });
  const urgent = pending.find((a) => !a.late && a.minutes != null && a.minutes <= 120);
  const late = pending.filter((a) => a.late).length;
  const dueToday = pending.filter((a) => a.today).length;
  const upcoming = pending.filter((a) => !a.late && a.minutes != null && a.minutes <= 1440);
  const priority = [...upcoming, ...pending.filter((a) => a.late)];

  const workload = priority.reduce((n, a) => n + a.estimate, 0);

  // Subtract actual occupied intervals, not a course count. Merge overlaps and never
  // allocate a work block through a class or past the assignment's deadline.
  const gaps = [];
  let cursor = Math.max(start, MORNING);
  for (const c of courses) {
    const end = Math.min(EVENING, c.start - TRAVEL);
    if (cursor < end) gaps.push({ start: cursor, end });
    cursor = Math.max(cursor, c.end);
  }
  if (cursor < EVENING) gaps.push({ start: cursor, end: EVENING });
  const plan = [];
  const unfinished = [];
  for (const item of priority) {
    let remaining = item.estimate;
    const deadline = item.end;
    // Prefer one uninterrupted block to splitting e.g. 45 minutes into 42 + 3.
    // A short break before class stays free if the task fits in a later slot.
    const whole = gaps.find((g) => Math.min(g.end, deadline) - g.start >= remaining);
    for (const gap of whole ? [whole] : gaps) {
      const minutes = Math.min(remaining, Math.min(gap.end, deadline) - gap.start);
      if (minutes <= 0 || (minutes < 10 && minutes < remaining)) continue;
      plan.push({ time: `${clock(gap.start)}–${clock(gap.start + minutes)}`, title: item.title, work: true });
      gap.start += minutes;
      remaining -= minutes;
      if (!remaining) break;
    }
    if (remaining) unfinished.push(item.title);
  }
  const breaks = gaps.filter((g) => g.end > g.start);
  for (const g of breaks) {
    plan.push({ time: `${clock(g.start)}–${clock(g.end)}`, title: '自由安排', work: false });
  }
  plan.sort((a, b) => a.time.localeCompare(b.time));
  const free = breaks[0]?.start === start ? breaks[0].end - start : 0;
  const available = breaks.reduce((sum, g) => sum + g.end - g.start, 0);
  const next = day.next;
  const soon = next?.dayOffset === 0 ? next.startsInMin : null;
  const night = start >= EVENING || start < MORNING;
  const weekend = day.weekday >= 6;
  const nextLine = day.current ? `上课中 · ${day.current.name} · ${day.current.endAt} 下课`
    : next ? [next.dayOffset === 0 ? '下一节' : next.dayOffset === 1 ? '明天' : next.dayName, next.startAt, next.name, next.location].filter(Boolean).join(' · ')
      : '今天没有待上的课';
  const workLine = [late && `${late} 项已逾期`, dueToday && `今天还有 ${dueToday} 项作业截止`].filter(Boolean).join('，')
    || (pending.length ? `${pending.length} 项作业待完成` : '暂无待交作业');
  let title;
  if (urgent) title = urgent.minutes ? `先别摸啦，作业还剩 ${fmt(urgent.minutes)}` : '作业到截止时间啦';
  else if (day.current) title = `还有 ${day.current.remainingMin} 分钟下课`;
  else if (soon !== null && soon <= 15) title = `还有 ${soon} 分钟上课，该出发啦`;
  else if (late) title = `有 ${late} 项作业过期了，先看看吧`;
  else if (night && ready) {
    const early = next && next.dayOffset === (start >= EVENING ? 1 : 0) && next.startAt <= '08:00';
    title = early ? `${start >= EVENING ? '明早' : '今天'}有早八，早点休息吧` : '夜深了，早点休息吧';
  } else if (priority.length && (!free || unfinished.length)) title = `先留 ${fmt(workload)} 给作业吧`;
  else if (!ready) title = '今天想做点什么？';
  else if (day.beforeTerm || day.afterTerm) title = day.beforeTerm ? '还没开学，享受假期吧' : '这学期结束啦，休息一下吧';
  else if ((soon !== null || priority.length) && free > 0) title = `现在可以安心摸鱼 ${fmt(free)}`;
  else if (soon !== null) title = '下一节课快开始啦';
  else if (weekend && !courses.length && !pending.length) title = '周末快乐，今天没有课';
  else if (pending.length) title = '今天没课了，时间由你安排';
  else title = '今天自由啦，做点喜欢的事吧';

  const factors = [
    { label: `今日课程 ${courses.length} 次`, cost: Math.min(30, courses.length * 6) },
    { label: `待交作业 ${pending.length} 项`, cost: Math.min(15, pending.length * 3) },
    { label: `24 小时内截止 ${upcoming.length} 项 · 逾期 ${late} 项`, cost: Math.min(35, upcoming.length * 12 + late * 15) },
    { label: `预计需时 ${fmt(workload)}`, cost: Math.min(20, Math.ceil(workload / 10)) },
  ];
  return {
    ready, demo: !!data.demo, at: day.at, week: day.beforeTerm || day.afterTerm ? null : day.week, weekday: day.weekdayName, title,
    nextLine: ready ? nextLine : '还没有完整课表', workLine, urgent: urgent?.title || '',
    tasks: pending, courses: courses.map((c) => ({ name: c.name, location: c.location, time: `${clock(c.start)}–${clock(c.end)}` })),
    score: ready ? 100 - factors.reduce((sum, f) => sum + f.cost, 0) : null, factors,
    plan: ready ? plan : [], unfinished, free: ready ? free : null, available: ready ? available : null,
    basis: `仅安排本机时间 07:00–23:00，课前留 ${TRAVEL} 分钟。优先安排 24 小时内到期和已逾期的作业，待做估计 ${WORK} 分钟，进行中估计 25 分钟。未计入吃饭、睡眠等其他安排。`,
  };
}

function snapshot(now = new Date()) {
  return summarise(timetable.read(), chaoxing.snapshot().assignments, now);
}

// Deliberately narrow: only explicit, read-only queries in offline mode.
function answer(text, now = new Date()) {
  const what = text.trim().replace(/[。！？?!\s]+$/u, '').replace(/^(?:请|帮我|请帮我|我)?看(?:看|一下)/, '');
  const intent = /^(?:今天|今日)(?:的)?(?:安排|课表|有课吗|有什么课|有哪些课)$|^下(?:一)?节(?:是什么课|有啥课|课是什么|课)$/.test(what) ? 'schedule'
    : /^(?:我)?(?:今天)?下午(?:有空吗|有没有时间出去|有什么安排)$/.test(what) ? 'afternoon'
    : /^(?:我)?这周哪天最(?:闲|空)$/.test(what) ? 'week'
    : /^(?:今天|今日|我的)?(?:作业清单|有什么作业|有哪些作业|待交作业)$/.test(what) ? 'tasks'
      : /^(?:我)?(?:今天|现在)?(?:还能|能|可以)?(?:摸鱼多久|休息多久|玩几个小时游戏|睡一觉来得及吗|摸鱼吗|摸鱼指数)$/.test(what) ? 'break'
        : /^(?:请)?(?:帮我)?(?:规划|安排)(?:一下)?(?:今天|今日)(?:的作业|的时间|的安排|的学习计划)?(?:[，,]尽量留出时间摸鱼)?$/.test(what) ? 'plan' : null;
  if (!intent) return null;
  const data = timetable.read();
  const assignments = chaoxing.snapshot().assignments;
  const s = summarise(data, assignments, now);
  const prefix = s.demo ? '以下基于示例课表。\n' : '';
  if (intent === 'tasks') return [s.workLine, ...s.tasks.map((a) => `- ${a.title} · ${a.label}`)].join('\n');
  if (!s.ready) return `还没有完整课表。请在「课程表」里设置学期并导入课程，或用「截图导入」识别课表。\n${s.workLine}`;
  if (intent === 'afternoon') {
    const slots = s.plan.filter((b) => !b.work && b.time.slice(0, 5) < '18:00' && b.time.slice(6) > '12:00').map((b) => {
      const [from, to] = b.time.split('–');
      return `${from < '12:00' ? '12:00' : from}–${to > '18:00' ? '18:00' : to}`;
    });
    return prefix + (slots.length ? `今天下午空闲：${slots.join('、')}。出门记得留出往返时间。` : '今天下午没有剩余空档了。');
  }
  if (intent === 'week') {
    const days = [summarise(data, [], now)];
    for (let i = 1; i <= 7 - (now.getDay() || 7); ++i) {
      const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, 7);
      days.push(summarise(data, [], at));
    }
    // Same basis for all comparisons: only the remaining class-free time, not
    // hypothetical completion of this week's assignments on every future day.
    const longest = Math.max(...days.map((d) => d.available));
    if (!longest) return prefix + '这周已经没有可安排的时段了。';
    return prefix + `本周剩余时间里，${days.filter((d) => d.available === longest).map((d) => d.weekday).join('、')}最空，共 ${fmt(longest)}。只按 07:00–23:00 的课表和课前预留时间比较，未扣除作业。`;
  }
  if (intent === 'schedule') return prefix + [s.nextLine, ...s.courses.map((c) => `- ${c.time} ${c.name} ${c.location || ''}`), s.workLine].join('\n');
  if (intent === 'break') return prefix + `${s.title}。\n${s.nextLine}，${s.workLine}。\n当前可用 ${fmt(s.free)}，今天剩余可用 ${fmt(s.available)}。摸鱼指数 ${s.score}/100。\n${s.basis}`;
  return prefix + [s.nextLine, ...s.plan.map((b) => `- ${b.time} ${b.title}`), ...s.unfinished.map((name) => `${name}：时间不足，请另行安排。`), s.basis].join('\n');
}

module.exports = { summarise, snapshot, answer };
