'use strict';

/**
 * Electron 桌面壳：内嵌启动本地服务（server.start，随机端口），
 * BrowserWindow 加载 http://127.0.0.1:<port>。
 *
 * 安全：contextIsolation 开、nodeIntegration 关、sandbox 开；
 * 外部链接一律系统浏览器打开；窗口内导航只允许本地服务地址。
 * 数据目录：app.getPath('userData')/data（MOYU_DATA_DIR 注入，
 * 必须在 require server 之前设置）；agent 工作区默认 userData/workspace。
 *
 * Electron 是 devDependency：源码/zip/exe 形态不依赖它，零运行时依赖不变。
 */

const fs = require('fs');
const path = require('path');

let electron;
try {
  electron = require('electron');
} catch (_) {
  console.error('[桌面版] 未安装 electron。请先在 moyu-agent-workbench 执行 npm install（devDependencies），再 npm run desktop:dev');
  process.exit(1);
}
const { app, BrowserWindow, shell, Tray, Menu, nativeImage, dialog } = electron;

// 单实例锁：重复双击只聚焦已有窗口。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
    if (Number.isFinite(s.width) && Number.isFinite(s.height)) return s;
  } catch (_) { /* 首次启动 */ }
  return { width: 1280, height: 860 };
}

function saveWindowState(win) {
  try {
    const b = win.getBounds();
    fs.writeFileSync(windowStateFile(), JSON.stringify({ ...b, maximized: win.isMaximized() }));
  } catch (_) { /* 状态记忆失败不影响使用 */ }
}

async function main() {
  await app.whenReady();

  const userData = app.getPath('userData');
  const dataDir = path.join(userData, 'data');
  const workspaceDir = path.join(userData, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  process.env.MOYU_DATA_DIR = process.env.MOYU_DATA_DIR || dataDir;
  process.env.MOYU_WORKSPACE_DIR = process.env.MOYU_WORKSPACE_DIR || workspaceDir;
  process.env.MOYU_NO_OPEN = '1'; // 桌面壳自己开窗，不再弹系统浏览器

  let service;
  try {
    // 必须在设置 MOYU_DATA_DIR 后再 require（paths.js 在加载时定 DATA_ROOT）。
    service = await require('../server').start({ port: 0, host: '127.0.0.1', open: false });
  } catch (e) {
    dialog.showErrorBox('摸鱼 Agent 启动失败', String(e && e.message || e));
    app.quit();
    return;
  }
  const localOrigin = new URL(service.url).origin;

  const state = loadWindowState();
  const win = new BrowserWindow({
    width: state.width, height: state.height,
    x: state.x, y: state.y,
    minWidth: 900, minHeight: 600,
    title: '摸鱼 Agent',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (state.maximized) win.maximize();
  win.on('close', () => saveWindowState(win));

  // 外部链接 → 系统浏览器；窗口内只允许本地服务。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(localOrigin)) {
      event.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });

  app.on('second-instance', () => {
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  // 托盘（可选）：有图标才建，失败不影响主窗口。
  try {
    const iconPath = path.join(__dirname, 'icon.png');
    if (fs.existsSync(iconPath)) {
      const tray = new Tray(nativeImage.createFromPath(iconPath));
      tray.setToolTip('摸鱼 Agent');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '打开摸鱼 Agent', click: () => { win.show(); win.focus(); } },
        { type: 'separator' },
        { label: '退出', click: () => app.quit() },
      ]));
      tray.on('click', () => { win.show(); win.focus(); });
    }
  } catch (_) { /* 托盘可选 */ }

  await win.loadURL(service.url);

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    try { service.server.close(); } catch (_) { /* 已关闭 */ }
  });
}
