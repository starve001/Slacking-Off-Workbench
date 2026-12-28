'use strict';

/**
 * 零依赖 zip 打包（zlib deflate + CRC32，手写 local header / central directory）。
 * 产物：dist/moyu-agent-workbench-v<version>.zip，内含
 *   moyu-agent-workbench/（运行文件）+ SKILL.md（仓库根）+ start.bat/start.sh + README
 * 排除：runs/、*.local.json、data/timetable.json、dist/、node_modules/、test/、顶层 eval/。lib/eval/ 是服务启动依赖，必须保留。
 * 用法：node scripts/build-zip.js [输出路径]
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..'); // moyu-agent-workbench
const REPO = path.join(ROOT, '..');
const pkg = require(path.join(ROOT, 'package.json'));

// ---- CRC32 ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- 收集文件 ----
const EXCLUDE_DIRS = new Set(['runs', 'dist', 'dist-desktop', 'node_modules', 'test', 'screenshots', 'browser-profile', 'logs', '__pycache__', '.git']);
function excluded(rel) {
  const parts = rel.split('/');
  if (parts[0] === 'eval') return true;
  if (parts.some((p) => EXCLUDE_DIRS.has(p) || p.startsWith('.tmp-') || p.startsWith('.env'))) return true;
  if (/\.local\.json(\..*)?$/.test(rel)) return true;
  if (parts[0] === 'data' && parts.length > 1 && rel !== 'data/profile.example.json') return true;
  if (/^(?:credentials.*|secrets?\..*|lms-credentials\.json|.*\.(?:pem|key|p12|pfx))$/i.test(parts.at(-1))) return true;
  if (/\.(log|png)$/.test(rel)) return true;
  return false;
}
function collect(dir, prefix, out) {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (excluded(rel)) continue;
    const st = fs.lstatSync(full);
    if (st.isDirectory()) collect(full, rel, out);
    else if (st.isFile()) out.push({ full, rel });
  }
}

const START_BAT = '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0moyu-agent-workbench" || exit /b 1\r\nwhere node >nul 2>nul || (echo 需要 Node.js 18+，请先安装 https://nodejs.org & pause & exit /b 1)\r\nset MOYU_OPEN=1\r\nnode server.js\r\npause\r\n';
const START_SH = '#!/bin/sh\ncd "$(dirname "$0")/moyu-agent-workbench" || exit 1\ncommand -v node >/dev/null || { echo "需要 Node.js 18+，请先安装 https://nodejs.org"; exit 1; }\nMOYU_OPEN=1 node server.js\n';

function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = e.data;
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const body = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(((e.mode || 0o100644) << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

function main() {
  const files = [];
  collect(ROOT, '', files);
  const entries = files.map((f) => ({
    name: `moyu-agent-workbench/${f.rel}`,
    data: fs.readFileSync(f.full),
  }));
  for (const name of ['SKILL.md', 'LICENSE', 'ATTRIBUTION.md', 'CHANGELOG.md']) {
    const file = path.join(REPO, name);
    if (fs.existsSync(file)) entries.push({ name, data: fs.readFileSync(file) });
  }
  entries.push({ name: 'start.bat', data: Buffer.from(START_BAT, 'utf8') });
  entries.push({ name: 'start.sh', data: Buffer.from(START_SH, 'utf8'), mode: 0o100755 });
  entries.push({
    name: '使用说明.txt',
    data: Buffer.from(
      `摸鱼 Agent 工作台 v${pkg.version}\n\n`
      + '运行：Windows 双击 start.bat；macOS/Linux 执行 ./start.sh（需 Node.js 18+）。\n'
      + '浏览器打开 http://127.0.0.1:3080 。数据保存在 moyu-agent-workbench/runs 与 data 目录。\n'
      + '默认本地模拟，使用预设回复。点输入框右下角的模型名进行设置。\n'
      + '输入 @ 引用工作区相对路径；输入 / 选择技能或快捷指令。/market 打开「工具箱 → 资源市场」。\n'
      + '本机市场：安装后查看权限并启用，再点「去使用」。发布和审核仅在本机生效。详见 moyu-agent-workbench/docs/market.md。\n'
      + '按 Enter 直接发送，Shift + Enter 换行。写文件、运行命令和 MCP 调用仍需批准。Ctrl/⌘ + K 搜索会话，Alt + N 新建会话。\n'
      + '校园日程在本机计算。截图导入需选择视觉模型，点击开始识别才会发送图片；核对后再合并。\n', 'utf8'),
  });
  const out = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(ROOT, 'dist', `moyu-agent-workbench-v${pkg.version}.zip`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const zip = buildZip(entries);
  fs.writeFileSync(out, zip);
  console.log(`zip: ${out} (${entries.length} 个文件, ${(zip.length / 1024).toFixed(1)} KiB)`);
}

if (require.main === module) main();
module.exports = { buildZip, crc32 };
