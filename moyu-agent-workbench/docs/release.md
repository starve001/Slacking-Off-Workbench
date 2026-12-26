# 发布构建说明

三种形态，同一套代码：

| 形态 | 命令 | 产物 | 体积量级 | 依赖 |
|---|---|---|---|---|
| 源码 zip | `npm run build:zip` | `dist/moyu-agent-workbench-v<版本>.zip` | ~243KB | 用户本机 Node ≥ 18 |
| 单文件 exe | `npm run build:exe` | `dist/moyu-agent-workbench.exe` | ~56MB（内置 Node 运行时） | 无 |
| 桌面窗口版 | `npm run desktop:build` | `dist-desktop/` NSIS 安装包 + portable | ~80–150MB（内置 Chromium） | 无 |

## 桌面版构建

本地（Windows 或已装 wine 的 Linux/macOS）：

```bash
cd moyu-agent-workbench
npm install
npm run desktop:build
```

Linux 无 wine 时：portable 便携版可交叉构建（已验证，`win.signAndEditExecutable=false` 跳过签名/图标编辑，产物约 74MB）；NSIS 安装包仍会失败（electron-builder 需要 wine 跑 NSIS/rcedit）。推荐用 GitHub Actions 的 windows runner 构建。维护者把下面内容存为仓库 `.github/workflows/desktop-release.yml` 后，推 `v*` tag 即自动构建并上传产物（本文件只是模板，仓库当前未启用）：

```yaml
name: desktop-release
on:
  push:
    tags: ['v*']
  workflow_dispatch:
permissions:
  contents: write
jobs:
  build-windows:
    runs-on: windows-latest
    defaults:
      run:
        working-directory: moyu-agent-workbench
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm install
      - run: npm test
      - run: npm run desktop:build
      - run: npm run build:exe
      - run: npm run build:zip
      - uses: actions/upload-artifact@v4
        with:
          name: moyu-agent-windows
          path: |
            moyu-agent-workbench/dist-desktop/*.exe
            moyu-agent-workbench/dist/*
      # 需要发 Release 时取消下面注释
      # - uses: softprops/action-gh-release@v2
      #   with:
      #     files: |
      #       moyu-agent-workbench/dist-desktop/*.exe
      #       moyu-agent-workbench/dist/*
```

## 说明

- exe 与桌面版均未做代码签名，Windows SmartScreen 首次运行会提示，属正常现象；正式分发建议购买代码签名证书后在 electron-builder `win.certificateFile` / CI secrets 中配置。
- 桌面版数据目录为系统用户数据目录（`%APPDATA%/摸鱼Agent/data`），exe 版为 exe 同目录，zip 版为解压目录；三者数据互不共享，迁移时拷贝 `runs/` 与 `data/`。
- 本地模型（Ollama）不随包分发：用户按 README 自行安装并拉模型，权重体积（数 GB）不进安装包。
