'use strict';

const Replies = (() => {
  // Input is newest first. Titles use the first question, status the latest run.
  function group(runs, query = '') {
    const byId = new Map();
    for (const r of runs) {
      const key = r.threadId || r.runId || r.file;
      if (!byId.has(key)) byId.set(key, { ...r, items: [] });
      const group = byId.get(key);
      group.items.push(r);
      group.task = r.task;
    }
    const groups = [...byId.values()];
    for (const g of groups) g.items.reverse();
    return groups.filter((g) => !query || g.items.some((r) => `${r.task || ''} ${r.runId || ''}`.toLowerCase().includes(query)));
  }

  // A deliberately small Markdown subset. Build nodes, never insert model HTML,
  // generate remote image requests, or activate links in untrusted replies.
  function inline(node, text) {
    let at = 0;
    for (const match of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
      node.append(text.slice(at, match.index));
      const tag = document.createElement(match[1] ? 'code' : 'strong');
      tag.textContent = match[1] || match[2];
      node.append(tag);
      at = match.index + match[0].length;
    }
    node.append(text.slice(at));
  }
  function codeBlock(text, language) {
    const block = el('section', 'reply-code');
    const head = el('div', 'code-heading');
    const copy = copyReplyButton(text);
    copy.title = '复制代码';
    copy.setAttribute('aria-label', copy.title);
    head.append(language || '代码', copy);
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    if (/^(?:js|jsx|javascript|ts|typescript|py|python|java|c|cpp|go)$/i.test(language) && text.length < 24000) {
      const words = /\b(?:class|def|async|await|function|const|let|var|new|from|import|export|for|while|in|if|else|elif|try|except|return|yield|break|continue|true|false|True|False|null|None|public|static|void|int)\b/g;
      let cursor = 0;
      for (const m of text.matchAll(words)) {
        code.append(text.slice(cursor, m.index), el('span', 'syntax-word', m[0]));
        cursor = m.index + m[0].length;
      }
      code.append(text.slice(cursor));
    } else code.textContent = text;
    pre.append(code);
    block.append(head, pre);
    return block;
  }
  function render(text) {
    const out = el('div', 'final-answer rich-reply');
    const lines = String(text).split(/\r?\n/);
    let list = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = /^\s*```([^`]*)$/.exec(line);
      const heading = /^#{1,6}\s+(.+)/.exec(line);
      const bullet = /^\s*([-*+]|\d+\.)\s+(.+)/.exec(line);
      if (!bullet) list = null;
      if (fence) {
        const source = [];
        while (++i < lines.length && !/^\s*```\s*$/.test(lines[i])) source.push(lines[i]);
        out.append(codeBlock(source.join('\n'), fence[1].trim().slice(0, 48)));
      } else if (bullet) {
        const type = /\d/.test(bullet[1]) ? 'ol' : 'ul';
        if (!list || list.localName !== type) {
          list = document.createElement(type);
          if (type === 'ol') list.start = parseInt(bullet[1], 10);
          out.append(list);
        }
        const item = document.createElement('li');
        inline(item, bullet[2]);
        list.append(item);
      } else if (line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*\|\s*[:|\s-]+$/.test(lines[i + 1] || '')) {
        const box = el('div', 'reply-table');
        const table = document.createElement('table');
        const row = (s, tag) => {
          const tr = table.insertRow();
          for (const cell of s.trim().replace(/^\||\|$/g, '').split('|')) {
            const field = document.createElement(tag);
            inline(field, cell.trim());
            tr.append(field);
          }
        };
        row(line, 'th'); i++;
        while (lines[i + 1]?.includes('|')) row(lines[++i], 'td');
        box.append(table); out.append(box);
      } else if (line.trim()) {
        const quote = /^>\s?/.test(line);
        const node = document.createElement(heading ? 'h3' : quote ? 'blockquote' : 'p');
        inline(node, heading ? heading[1] : line.replace(/^>\s?/, ''));
        out.append(node);
      }
    }
    return out;
  }
  return { render, group };
})();
if (typeof module !== 'undefined') module.exports = Replies;
