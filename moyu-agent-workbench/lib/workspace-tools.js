'use strict';

/**
 * 通用 agent 工作区工具（fs / shell / web），全部带契约元数据，
 * 与 jev 工具一起进入统一注册表（lib/registry.js）。
 *
 * 安全模型：
 *  - 路径 jail：所有 fs/shell 路径必须落在工作区根内（默认仓库根，
 *    MOYU_WORKSPACE_DIR 可覆盖；ctx.workspaceDir 可注入，测试用）。
 *    realpath 解析后校验，符号链接逃逸一律拒绝。
 *  - 密钥类文件（.env*、*.pem/*.key、id_rsa*、credentials*、*secret*、
 *    .ssh/.aws/.gnupg 目录、lms-credentials.json、profile.local.json）
 *    拒绝读取与写入；.git 目录拒绝写入。
 *  - fs.write / fs.edit / shell.run 为副作用工具，requiresApproval，
 *    由引擎的 digest gate 把关；shell 不是沙箱，批准即以本机用户权限执行，
 *    因此危险模式（删根目录、格式化、关机、fork bomb 等）硬拒绝，
 *    且子进程环境剥离 *_KEY/*_TOKEN/*_SECRET 等变量。
 *  - web.fetch：https only、DNS 解析后校验全部 IP 非私网/loopback/
 *    link-local/保留段、重定向逐跳复检、超时与大小上限（SSRF 防护）。
 */

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const { spawn } = require('child_process');

const { REPO_ROOT, DATA_ROOT, IS_PACKAGED } = require('./paths');
// 源码模式默认仓库根；打包模式快照只读，默认 exe 所在目录（可写）
const DEFAULT_ROOT = IS_PACKAGED ? DATA_ROOT : REPO_ROOT;
const MAX_READ_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 24000;
const MAX_WRITE_CHARS = 200000;
const MAX_FETCH_BYTES = 512 * 1024;

function workspaceRoot(ctx) {
  const raw = (ctx && ctx.workspaceDir) || process.env.MOYU_WORKSPACE_DIR || DEFAULT_ROOT;
  return fs.realpathSync(path.resolve(raw));
}

class WorkspaceError extends Error {
  constructor(message, code) { super(message); this.code = code || 'WORKSPACE_DENIED'; this.retryable = false; }
}

const SECRET_BASENAME = /^(\.env(\..*)?|id_(rsa|ed25519|ecdsa|dsa)(\..*)?|.*\.(pem|key|p12|pfx)|credentials.*|.*secret.*|lms-credentials\.json|profile\.local\.json|market\.local\.json(?:\..*)?)$/i;
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg']);

function isSecretPath(rel) {
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.some((p) => SECRET_DIRS.has(p))) return true;
  return SECRET_BASENAME.test(parts[parts.length - 1] || '');
}

/**
 * 把用户路径解析到 jail 内绝对路径。
 * 相对路径以工作区根为基准；绝对路径必须已在根内。
 * 目标存在时 realpath 校验；不存在（写新文件）时校验父目录 realpath。
 */
function resolveInJail(ctx, input, { forWrite = false } = {}) {
  const root = workspaceRoot(ctx);
  const raw = String(input == null || input === '' ? '.' : input);
  const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.join(root, raw);
  let real;
  if (fs.existsSync(abs)) {
    real = fs.realpathSync(abs);
  } else {
    // 向上找存在的祖先做 realpath，再拼剩余部分（防符号链接父目录逃逸）。
    let ancestor = abs;
    const rest = [];
    while (!fs.existsSync(ancestor)) {
      rest.unshift(path.basename(ancestor));
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    real = path.join(fs.realpathSync(ancestor), ...rest);
  }
  const rel = path.relative(root, real);
  if (rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) {
    throw new WorkspaceError(`路径逃逸工作区 jail：${raw}`, 'PATH_JAIL_ESCAPE');
  }
  if (isSecretPath(rel || '.')) {
    throw new WorkspaceError(`密钥类文件拒绝访问：${rel}`, 'SECRET_PATH_DENIED');
  }
  if (forWrite && (rel === '.git' || rel.startsWith('.git' + path.sep))) {
    throw new WorkspaceError('.git 目录拒绝写入', 'GIT_WRITE_DENIED');
  }
  return { root, abs: real, rel: rel || '.' };
}

function truncate(text, max = MAX_TEXT_CHARS) {
  const s = String(text == null ? '' : text);
  return s.length > max ? s.slice(0, max) + `\n…[截断，共 ${s.length} 字符]` : s;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'runs', '__pycache__']);

// ---------- shell 危险模式硬拒绝 ----------
const DANGEROUS_SHELL = [
  { re: /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME|\/\*|~\/?\*?)(\s|$|;|&|\|)/, why: '递归删除根目录/家目录' },
  { re: /\bmkfs(\.| )/i, why: '格式化文件系统' },
  { re: /\b(shutdown|reboot|poweroff|halt)\b/, why: '关机/重启' },
  { re: /\bdd\b[^|;]*\bof=\/dev\//, why: 'dd 写设备' },
  { re: />\s*\/dev\/(sd|nvme|hd)/, why: '重定向写磁盘设备' },
  { re: /:\(\)\s*\{\s*:\|:&\s*\}\s*;/, why: 'fork bomb' },
  { re: /\bchmod\s+(-R\s+)?777\s+\//, why: '根目录全开权限' },
  { re: /\b(curl|wget)\b[^|;]*\|\s*(sh|bash|zsh)\b/, why: '下载脚本直接执行' },
  { re: /\bformat\s+[a-z]:/i, why: '格式化磁盘（Windows）' },
  { re: /\bdel\s+\/[sq]\b[^|;]*[a-z]:\\/i, why: '递归删除磁盘（Windows）' },
];

function assertShellSafe(command) {
  for (const d of DANGEROUS_SHELL) {
    if (d.re.test(command)) {
      throw new WorkspaceError(`危险命令硬拒绝（${d.why}）：${command.slice(0, 120)}`, 'SHELL_DANGEROUS');
    }
  }
}

function cleanEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIAL|API_KEY|AUTH)/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

// ---------- web.fetch SSRF 防护 ----------
function isPrivateIp(ip) {
  const s = String(ip || '').toLowerCase();
  if (s.includes(':')) {
    // IPv6：loopback / link-local / unique-local / unspecified / v4-mapped 私网
    if (s === '::1' || s === '::') return true;
    if (/^fe[89ab]/.test(s)) return true;
    if (/^f[cd]/.test(s)) return true;
    const mapped = s.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    return false;
  }
  const parts = s.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // 组播/保留
  return false;
}

async function assertPublicHttpsUrl(rawUrl, lookupImpl) {
  let url;
  try { url = new URL(String(rawUrl || '')); } catch (_) {
    throw new WorkspaceError('web.fetch URL 不合法', 'WEB_URL_INVALID');
  }
  if (url.protocol !== 'https:') {
    throw new WorkspaceError('web.fetch 只允许 https', 'WEB_HTTPS_ONLY');
  }
  if (url.username || url.password) {
    throw new WorkspaceError('web.fetch URL 不能包含凭据', 'WEB_URL_INVALID');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new WorkspaceError(`web.fetch 拒绝本地主机名：${host}`, 'WEB_SSRF_DENIED');
  }
  // 字面 IP 直接判定；域名解析后全部地址都必须公网。
  if (/^[\d.]+$/.test(host) || host.includes(':')) {
    if (isPrivateIp(host)) throw new WorkspaceError(`web.fetch 拒绝私网/loopback 地址：${host}`, 'WEB_SSRF_DENIED');
    return url;
  }
  const lookup = lookupImpl || ((h) => dns.promises.lookup(h, { all: true }));
  let records;
  try { records = await lookup(host); } catch (e) {
    throw new WorkspaceError(`web.fetch DNS 解析失败：${host}（${e.message}）`, 'WEB_DNS_FAILED');
  }
  const addrs = (Array.isArray(records) ? records : [records]).map((r) => r.address || r);
  if (!addrs.length || addrs.some((a) => isPrivateIp(a))) {
    throw new WorkspaceError(`web.fetch 拒绝解析到私网的域名：${host}`, 'WEB_SSRF_DENIED');
  }
  return url;
}

const STR = (maxLength) => ({ type: 'string', maxLength });
const PATH_ARG = { type: 'string', maxLength: 1000 };

const tools = {
  'fs.list': {
    name: 'fs.list', kind: 'workspace', source: 'workspace',
    desc: '列出工作区目录内容（路径 jail 在工作区根内）',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { path: PATH_ARG, depth: { type: 'integer', minimum: 1, maximum: 4 } },
    },
    output: '{path, entries:[{name,type,size?}]}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 10000,
    async run(provider, args, ctx) {
      const { abs, rel } = resolveInJail(ctx, args.path || '.');
      const depth = Math.max(1, Math.min(Number(args.depth) || 1, 4));
      const entries = [];
      const walk = (dir, prefix, d) => {
        for (const name of fs.readdirSync(dir).sort()) {
          if (entries.length >= 500) return;
          const full = path.join(dir, name);
          let st;
          try { st = fs.lstatSync(full); } catch (_) { continue; }
          const relName = prefix ? prefix + '/' + name : name;
          const type = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file';
          entries.push(type === 'file' ? { name: relName, type, size: st.size } : { name: relName, type });
          if (type === 'dir' && d < depth && !SKIP_DIRS.has(name)) walk(full, relName, d + 1);
        }
      };
      const st = fs.statSync(abs);
      if (!st.isDirectory()) throw new WorkspaceError(`不是目录：${rel}`, 'NOT_A_DIRECTORY');
      walk(abs, '', 1);
      return { path: rel, entries, truncated: entries.length >= 500 };
    },
  },
  'fs.read': {
    name: 'fs.read', kind: 'workspace', source: 'workspace',
    desc: '读取工作区文本文件（可指定行号范围；密钥类文件拒绝）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['path'],
      properties: {
        path: PATH_ARG,
        startLine: { type: 'integer', minimum: 1, maximum: 1000000 },
        endLine: { type: 'integer', minimum: 1, maximum: 1000000 },
      },
    },
    output: '{path, content（带行号）, totalLines, truncated}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 10000,
    async run(provider, args, ctx) {
      const { abs, rel } = resolveInJail(ctx, args.path);
      const st = fs.statSync(abs);
      if (!st.isFile()) throw new WorkspaceError(`不是文件：${rel}`, 'NOT_A_FILE');
      if (st.size > MAX_READ_BYTES) {
        throw new WorkspaceError(`文件过大（${st.size} 字节 > ${MAX_READ_BYTES}），请用行号范围或搜索定位`, 'FILE_TOO_LARGE');
      }
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) throw new WorkspaceError(`疑似二进制文件，拒绝读取：${rel}`, 'BINARY_FILE');
      const lines = buf.toString('utf8').split('\n');
      const start = Math.max(1, Number(args.startLine) || 1);
      const end = Math.min(lines.length, Number(args.endLine) || lines.length);
      const slice = lines.slice(start - 1, end)
        .map((line, i) => `${start + i}\t${line}`).join('\n');
      return {
        path: rel, content: truncate(slice), totalLines: lines.length,
        startLine: start, endLine: end, truncated: slice.length > MAX_TEXT_CHARS,
      };
    },
  },
  'fs.search': {
    name: 'fs.search', kind: 'workspace', source: 'workspace',
    desc: '在工作区文本文件中搜索字符串（跳过 .git/node_modules/runs 与密钥文件）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: {
        query: STR(200), path: PATH_ARG,
        maxResults: { type: 'integer', minimum: 1, maximum: 100 },
      },
    },
    output: '{query, matches:[{path,line,text}], truncated}',
    risk: 'read', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 20000,
    async run(provider, args, ctx) {
      const { abs, rel } = resolveInJail(ctx, args.path || '.');
      const query = String(args.query || '');
      if (!query) throw new WorkspaceError('query 不能为空', 'QUERY_EMPTY');
      const maxResults = Math.max(1, Math.min(Number(args.maxResults) || 50, 100));
      const needle = query.toLowerCase();
      const matches = [];
      let filesScanned = 0;
      const scanFile = (full, relName) => {
        if (matches.length >= maxResults || filesScanned >= 2000) return;
        let st;
        try { st = fs.statSync(full); } catch (_) { return; }
        if (!st.isFile() || st.size > MAX_READ_BYTES) return;
        filesScanned++;
        let text;
        try { text = fs.readFileSync(full, 'utf8'); } catch (_) { return; }
        if (text.includes('\0')) return;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            matches.push({ path: relName, line: i + 1, text: lines[i].slice(0, 300) });
          }
        }
      };
      const walk = (dir, prefix) => {
        for (const name of fs.readdirSync(dir).sort()) {
          if (matches.length >= maxResults || filesScanned >= 2000) return;
          if (SKIP_DIRS.has(name)) continue;
          const full = path.join(dir, name);
          const relName = prefix && prefix !== '.' ? prefix + '/' + name : name;
          let st;
          try { st = fs.lstatSync(full); } catch (_) { continue; }
          if (st.isDirectory()) walk(full, relName);
          else if (st.isFile() && !isSecretPath(relName)) scanFile(full, relName);
        }
      };
      const st = fs.statSync(abs);
      if (st.isDirectory()) walk(abs, rel);
      else scanFile(abs, rel);
      return { query, matches, filesScanned, truncated: matches.length >= maxResults };
    },
  },
  'fs.write': {
    name: 'fs.write', kind: 'workspace', source: 'workspace',
    desc: '写入/覆盖工作区文本文件（副作用，需审批；.git 与密钥文件拒绝）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['path', 'content'],
      properties: { path: PATH_ARG, content: STR(MAX_WRITE_CHARS) },
    },
    output: '{path, bytes, created}',
    risk: 'write', sideEffect: true, idempotent: false, requiresApproval: true, timeoutMs: 10000,
    async run(provider, args, ctx) {
      const { abs, rel } = resolveInJail(ctx, args.path, { forWrite: true });
      const created = !fs.existsSync(abs);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      // mkdir 后复检父目录 realpath（防竞态符号链接）。
      resolveInJail(ctx, path.dirname(rel === '.' ? '.' : rel), { forWrite: true });
      const tmp = abs + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, String(args.content ?? ''), 'utf8');
      fs.renameSync(tmp, abs);
      return { path: rel, bytes: Buffer.byteLength(String(args.content ?? ''), 'utf8'), created };
    },
  },
  'fs.edit': {
    name: 'fs.edit', kind: 'workspace', source: 'workspace',
    desc: '精确替换文件中的唯一片段（oldText 必须恰好出现一次；副作用，需审批）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['path', 'oldText', 'newText'],
      properties: { path: PATH_ARG, oldText: STR(50000), newText: STR(50000) },
    },
    output: '{path, replaced:true}',
    risk: 'write', sideEffect: true, idempotent: false, requiresApproval: true, timeoutMs: 10000,
    async run(provider, args, ctx) {
      const { abs, rel } = resolveInJail(ctx, args.path, { forWrite: true });
      const text = fs.readFileSync(abs, 'utf8');
      const oldText = String(args.oldText ?? '');
      if (!oldText) throw new WorkspaceError('oldText 不能为空', 'EDIT_EMPTY');
      const count = text.split(oldText).length - 1;
      if (count === 0) throw new WorkspaceError('oldText 未找到，未修改', 'EDIT_NOT_FOUND');
      if (count > 1) throw new WorkspaceError(`oldText 出现 ${count} 次不唯一，未修改；请带更多上下文`, 'EDIT_AMBIGUOUS');
      const tmp = abs + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, text.replace(oldText, String(args.newText ?? '')), 'utf8');
      fs.renameSync(tmp, abs);
      return { path: rel, replaced: true };
    },
  },
  'shell.run': {
    name: 'shell.run', kind: 'workspace', source: 'workspace',
    desc: '在工作区内执行 shell 命令（副作用，需审批；危险模式硬拒绝；非沙箱）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['command'],
      properties: {
        command: STR(4000), cwd: PATH_ARG,
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
      },
    },
    output: '{exitCode, stdout, stderr, timedOut}',
    risk: 'external', sideEffect: true, idempotent: false, requiresApproval: true, timeoutMs: 130000,
    async run(provider, args, ctx, { signal } = {}) {
      const command = String(args.command || '');
      assertShellSafe(command);
      const { abs: cwd, rel } = resolveInJail(ctx, args.cwd || '.');
      if (!fs.statSync(cwd).isDirectory()) throw new WorkspaceError(`cwd 不是目录：${rel}`, 'NOT_A_DIRECTORY');
      const timeoutMs = Math.max(1000, Math.min(Number(args.timeoutMs) || 30000, 120000));
      return new Promise((resolve, reject) => {
        const child = spawn(command, {
          shell: true, cwd, env: cleanEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = ''; let stderr = ''; let timedOut = false; let settled = false;
        const cap = (s, chunk) => (s.length > MAX_TEXT_CHARS ? s : s + chunk.toString('utf8'));
        child.stdout.on('data', (c) => { stdout = cap(stdout, c); });
        child.stderr.on('data', (c) => { stderr = cap(stderr, c); });
        const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
        const onAbort = () => child.kill('SIGKILL');
        if (signal) {
          if (signal.aborted) child.kill('SIGKILL');
          else signal.addEventListener('abort', onAbort, { once: true });
        }
        child.on('error', (e) => {
          if (settled) return; settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(e);
        });
        child.on('close', (code) => {
          if (settled) return; settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (signal && signal.aborted && !timedOut) {
            const e = new Error('运行已取消'); e.code = 'CANCELLED'; e.retryable = false;
            reject(e); return;
          }
          resolve({
            exitCode: code, timedOut, cwd: rel,
            stdout: truncate(stdout), stderr: truncate(stderr),
          });
        });
      });
    },
  },
  'web.fetch': {
    name: 'web.fetch', kind: 'workspace', source: 'workspace',
    desc: '抓取 https 网页文本（SSRF 防护：拒绝私网/loopback，重定向逐跳复检）',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['url'],
      properties: { url: STR(2000), maxChars: { type: 'integer', minimum: 500, maximum: 50000 } },
    },
    output: '{url, status, contentType, text}',
    risk: 'external', sideEffect: false, idempotent: true, requiresApproval: false, timeoutMs: 30000,
    async run(provider, args, ctx, { signal } = {}) {
      const fetchImpl = (ctx && ctx.fetchImpl) || globalThis.fetch;
      const lookupImpl = ctx && ctx.lookupImpl;
      let url = await assertPublicHttpsUrl(args.url, lookupImpl);
      const maxChars = Math.max(500, Math.min(Number(args.maxChars) || 12000, 50000));
      for (let hop = 0; hop <= 3; hop++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 20000);
        const onAbort = () => ctrl.abort();
        if (signal) {
          if (signal.aborted) ctrl.abort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
        let resp;
        try {
          resp = await fetchImpl(url.toString(), {
            redirect: 'manual', signal: ctrl.signal,
            headers: { 'User-Agent': 'moyu-agent-workbench/0.2 (+local agent web.fetch)' },
          });
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
        }
        if ([301, 302, 303, 307, 308].includes(resp.status)) {
          const loc = resp.headers.get('location');
          if (!loc || hop === 3) throw new WorkspaceError('web.fetch 重定向次数超限或缺少 Location', 'WEB_REDIRECT');
          url = await assertPublicHttpsUrl(new URL(loc, url).toString(), lookupImpl);
          continue;
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.length > MAX_FETCH_BYTES) {
          throw new WorkspaceError(`web.fetch 响应过大（${buf.length} > ${MAX_FETCH_BYTES}）`, 'WEB_TOO_LARGE');
        }
        let text = buf.toString('utf8');
        const contentType = resp.headers.get('content-type') || '';
        if (/html/i.test(contentType)) {
          text = text
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/\s+/g, ' ').trim();
        }
        return {
          url: url.toString(), status: resp.status, contentType,
          text: truncate(text, maxChars),
        };
      }
      throw new WorkspaceError('web.fetch 重定向次数超限', 'WEB_REDIRECT');
    },
  },
};

module.exports = {
  tools, workspaceRoot, resolveInJail, assertShellSafe, assertPublicHttpsUrl,
  isPrivateIp, isSecretPath, WorkspaceError,
};
