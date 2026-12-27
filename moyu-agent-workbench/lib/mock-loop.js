'use strict';

// 离线演示只响应明确的演示指令。普通聊天和无法识别的请求直接结束，
// 不拿用户的问题猜工具，也不把工具返回的原始 JSON 当作答案。
const reply = (answer) => ({ final: { answer } });
const use = (thought, tool, args = {}) => ({ thought, action: { tool, args } });

function conversation(text) {
  text = text.replace(/^请问[，,\s]*/, '');
  if (/^(?:你好|您好|嗨|哈[啰喽]|早上好|早安|中午好|下午好|晚上好)[啊呀哇嘛吗]*$/u.test(text)) {
    return '你好！有什么我可以帮你的吗？';
  }
  if (/^(?:hi|hello|hey)(?: there)?$/i.test(text)) return 'Hello! How can I help?';
  if (/^(?:你)?在(?:吗|么|不在|嘛|不)$/.test(text)) return '在呢，你说。';
  if (/^(?:谢谢你?|多谢|辛苦了|感谢你?|thanks?)[啊呀啦哈]*$/i.test(text)) return '不客气！';
  if (/^(?:再见|拜拜|晚安|bye)$/i.test(text)) return text === '晚安' ? '晚安，早点休息！' : '下次见！';
  if (/你是谁|你叫什么|什么模型|哪个模型|谁(?:在)?回[复覆]|谁(?:给我)?回的|谁生成|你是(?:不是)?(?:ai|大模型)|who are you/i.test(text)) {
    return '我是摸鱼 Agent。这条回复来自工作台的本地模拟程序（mock-echo），是预设的文字，没有调用大模型。';
  }
  if (/^(?:帮助|help|你(?:都)?(?:能|会|可以)(?:帮我)?做?什么|怎么用|你有什么功能)$/i.test(text)) {
    return '你可以试试「查看工作区」或「有哪些可用技能」。也可以说「写一个演示文件」，我会先请你确认。\n想自由聊天、写作或分析项目，请点「切换模型」。';
  }
  if (/(?:切换|设置|配置|接入|更换).{0,5}模型/.test(text)) {
    return '点「切换模型」，选择本机已安装的 Ollama 模型或已配置的模型服务，再点「应用」。切换后需要重新发送问题。';
  }
  return '本地模拟只能按预设规则回复，暂时答不了这个问题。请点「切换模型」接入大模型，或试试「查看工作区」。';
}

function listWorkspace(data) {
  if (!Array.isArray(data?.entries)) return '工作区列表不完整，无法汇总。请展开工具步骤查看详情。';
  if (!data.entries.length) return '已查看工作区，根目录是空的。';
  const names = data.entries.slice(0, 12).map((item) => item.name + (item.type === 'dir' ? '/' : ''));
  const more = data.truncated || data.entries.length > names.length;
  return `已查看工作区，根目录${more ? '的前 12 项' : '里有'}：\n${names.join('、')}`;
}

function mockLoopTurn(goal, last, isExpert) {
  const text = goal.trim().replace(/[\s!！?？。~～.，,👋]+$/gu, '')
    .replace(/^(?:你好[啊呀]?|您好|嗨|hello|hi)[，,！!\s]+/i, '')
    .replace(/^(?:麻烦你?|请(?!问))?(?:你?帮我)?\s*/, '');
  const loadSkill = /^(?:使用|用|加载|调用)\s*(?:skill\b|技能|[a-z0-9_-]+\s*技能)/i.test(text);
  if (last.startsWith('observation')) {
    const match = /^observation（([\w.-]+)）：([\s\S]+)$/.exec(last);
    if (!match) return reply('这次操作没有成功。请展开工具步骤查看原因。');
    const [, tool, raw] = match;
    // 指令正文可能超过观察上限；成功时只展示工具名，不展开文件内容。
    if (tool.startsWith('skill.') && tool !== 'skill.list') {
      return reply(`已加载技能「${tool.slice(6)}」的说明。模拟模式不会继续执行其中的任务。`);
    }
    let data;
    try { data = JSON.parse(raw); } catch (_) { /* 过长的观察可能被截断。 */ }
    if (tool === 'fs.list') return reply(listWorkspace(data));
    if (tool === 'fs.write' && data?.path) return reply(`已写入演示文件 ${data.path}。`);
    if (tool === 'expert.researcher' && data?.status === 'done' && data.answer) {
      return reply(`调研专家：${data.answer}`);
    }
    if (tool === 'skill.list' && Array.isArray(data?.skills)) {
      const names = data.skills.map((s) => s.name);
      if (!names.length) return reply('目前没有找到可用技能。');
      if (!loadSkill) return reply(`可用技能：\n${names.join('、')}`);
      const requested = text.match(/^(?:用|使用|加载|调用)\s*([a-z0-9_-]+)\s*技能/i)?.[1];
      const name = requested && requested.toLowerCase() !== 'skill' ? requested : names[0];
      if (!names.includes(name)) return reply(`未找到技能「${name}」。可用技能：${names.join('、')}。`);
      return use('加载技能说明', 'skill.' + name, { task: goal });
    }
    return reply('没有得到可用的结果。请展开工具步骤查看详情。');
  }

  if (!isExpert && /^(?:委派|让|找)?(?:调研)?专家(?:调研|查看|看看)(?:工作区|项目)(?:结构|目录)?$/.test(text)) {
    return use('委派给调研专家', 'expert.researcher', { task: '查看工作区' });
  }
  const listCommand = /^(?:查看|看看|看一下|列出|列一下|显示|浏览)(?:当前)?(?:工作区|项目|目录|文件)(?:的)?(?:目录|文件|结构|内容|列表|目录结构|文件列表)?$/;
  const listQuestion = /^(?:看看|看一下)?(?:工作区|目录|项目)(?:里|下)?有(?:哪些|什么)(?:文件|目录)?$/;
  if (listCommand.test(text) || listQuestion.test(text) || /^(?:ls|fs\.list)$/i.test(text)) {
    return use('查看工作区根目录', 'fs.list', { path: '.' });
  }
  if (loadSkill || /^(?:列出|查看|看看|有哪些|你有哪些|显示)?(?:可用的?)?(?:技能|skills?)(?:列表|清单)?$|^skill\.list$/i.test(text)) {
    return use('查看可用技能', 'skill.list');
  }
  if (/^(?:写入?|创建|新建)(?:一个|个)?(?:演示|示例|测试)?文件$|^write (?:a )?(?:demo )?file$/i.test(text)) {
    return use('写入演示文件（需审批）', 'fs.write', {
      path: 'agent-loop-demo.txt', content: '由通用 agent loop 写入。\n目标：' + goal + '\n',
    });
  }
  return reply(conversation(text));
}

module.exports = { mockLoopTurn };
