<p align="center">
  <img src="moyu-agent-workbench/public/nap.svg" width="120" alt="摸仔趴在课本上打盹">
</p>

<h1 align="center">摸鱼 Agent 工作台</h1>

<p align="center">
  <strong>摸鱼 Agent —— 认真处理琐事，理直气壮摸鱼。</strong><br>
  <strong>Less busywork. More free time.</strong>
</p>

<p align="center">
  <a href="https://github.com/starve001/Slacking-Off-Workbench/actions/workflows/ci.yml"><img src="https://img.shields.io/badge/version-v0.5.0-6f42c1" alt="version"></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 18">
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey" alt="platform">
</p>

<p align="center">
  <a href="README.en.md">English</a> ·
  <a href="moyu-agent-workbench/README.md">使用与 API 说明</a> ·
  <a href="moyu-agent-workbench/docs/market.md">资源市场文档</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="SECURITY.md">安全与隐私</a>
</p>

专为**中国大学生**设计的本地优先（local-first）开源 AI 校园助手，版本 **v0.5.0**（资源市场与聊天体验升级）。它把每周课表、作业截止时间和 AI 对话工作台放在一起，帮助你在学业与休息之间安排时间。课程表、今日安排与摸鱼指数在本机计算，不配置大模型也能使用；界面语言为简体中文。

![校园首页、摸鱼指数、今日规划和截止提醒演示（示例课表与作业）](assets/campus-demo.gif)

## 五大核心特色

1. **AI 多轮对话**
   - 简洁的一体化圆角输入框（ChatGPT / WorkBuddy 风格），支持多轮上下文记忆、流式输出、Markdown 渲染与代码高亮/复制。
   - `@` 引用工作区相对路径或记忆，`/` 挂载技能与快捷指令（如 `/market`），支持专家 Agent 选择、模型选择与连接测试、浏览器语音输入和运行状态指示。
   - `Enter` 直接发送（不弹重复生成确认），`Shift + Enter` 换行；模型服务返回 503 时给出友好提示。适配移动端与深浅色主题。文件写入、命令和 MCP 调用仍需审批。
2. **智能校园首页**
   - 根据本机课表、当前时间与作业截止时间动态生成首页，展示今日安排、空闲窗口与学习/休息规划（避开课程并预留课前通勤），提供作业截止提醒。
   - 侧边栏收拢为「我的校园」与「工具箱」，内置小黑猫「摸仔」品牌标志。
3. **摸鱼指数**
   - 基于可用空闲与待办压力计算今日摸鱼指数，并展示计算与扣分依据（点击「今日安排」即可查看）。全部由本机规则计算，不把课表上传到模型服务。
4. **课表截图导入**
   - 支持选择、拖拽或粘贴课表截图；选择视觉模型后点击「开始识别」才会把图片发给所选服务商。
   - 识别结果先进入可编辑预览，核对星期、节次与单双周并通过课程冲突检测后再合并。也可手动添加课程或导入/导出 ICS 日历。
5. **统一资源市场（本机版）**
   - 管理四类资源：**Agent 智能专家、Skill 技能、工作台场景组合、MCP 外部连接器**；内置 9 项校园预置资源。
   - 支持发现、搜索、分类与筛选、资源详情与权限查看、「我的资源库」与「创作者中心」；实现**安装与启用分离**、依赖关系管理、停用与卸载、版本升级与重新授权、高风险权限单独确认、Agent 运行权限隔离。
   - MCP 仅连接自备的本机回环服务，按工具开关并逐次审批，令牌只保存在本机服务进程内存。创作者可保存草稿、提交审核、更新或下架；审核与举报处理仅由本机审核员执行。
   - **说明：v0.5.0 的资源市场仅是本机版市场，发布、审核、评价和举报均在本机生效，尚未上线公共在线市场或云端分发服务。** 详见[资源市场使用文档](moyu-agent-workbench/docs/market.md)。

## 产品界面截图

以下截图均使用内置示例课表与作业数据，不含个人真实信息：

| 智能校园首页（浅色主题） | 一体化输入框（深色主题） |
| :---: | :---: |
| ![智能校园首页](assets/campus-home.png) | ![一体化聊天输入框](assets/chat-composer.png) |
| **统一资源市场（本机版）** | **移动端适配** |
| ![本机资源市场](assets/marketplace.png) | ![移动端界面](assets/mobile-preview.png) |

## 三分钟快速上手

如需直接下载已打包软件包（ZIP 运行包或 Windows EXE），请前往 [**GitHub Releases 发布页**](https://github.com/starve001/Slacking-Off-Workbench/releases/latest) 下载最新版本资产。

**环境要求**：Node.js **18 或以上**（浏览器自动化部分能力需 Node 22+）。Web 版运行零依赖，不需要先执行 `npm install`。

```bash
git clone https://github.com/starve001/Slacking-Off-Workbench.git
cd Slacking-Off-Workbench/moyu-agent-workbench
npm start
```

1. **打开工作台**：浏览器访问 `http://127.0.0.1:3080`。
   - 使用打包运行包时：解压 `moyu-agent-workbench-v0.5.0.zip` 后，Windows 直接双击 `start.bat`（macOS/Linux 执行 `./start.sh`）。本地执行 `npm run build:zip` 可生成该压缩包。
2. **录入课表与作业**：在「我的校园 → 课程表」设置第一周周一，手动添加课程或导入 ICS；也可在聊天页粘贴课表截图并选择视觉模型识别，核对合并后再在「作业清单」添加作业与截止时间。
3. **看规划与体验对话**：回到首页查看摸鱼指数、「今日安排」和「帮我规划」；默认是离线的「本地模拟」，点输入框右下角的模型名称可切换模型并测试连接。输入 `/market` 打开资源市场，试试安装「实验报告工作台」（安装依赖 → 查看权限并启用 → 点「去使用」，确认示例后由你按 `Enter` 发送）。

键盘速查：`@` 添加引用，`/` 打开技能与快捷指令，`↑`/`↓` 选择，`Enter` 或 `Tab` 确定，`Esc` 收起，`Shift + Enter` 换行，`Ctrl/⌘ + K` 搜索会话，`Alt + N` 新建会话。`@` 引用的是工作区相对路径，不是直接上传文件。

## 模型配置说明

默认使用 `mock`（本地模拟）离线预设，不联网、不消耗任何 API Key。接入真实模型有两种方式：

- **本机 Ollama（离线、免 Key）**：安装 Ollama 后执行 `ollama pull qwen2.5:7b` 并启动 Ollama，再在模型选择器中选择「本地 Ollama」，点「测试连接」通过后应用。
- **云端 OpenAI 兼容服务**：API Key **只从启动服务端进程时的环境变量读取**，不写入配置文件、不进日志、不保存在浏览器中。在运行 `npm start` 的同一终端先设置对应环境变量：

  | 预设服务商 | 环境变量名 | 默认模型示例 |
  | --- | --- | --- |
  | 腾讯混元 Hy4 / 混元 | `HUNYUAN_API_KEY` | `hunyuan-turbo` |
  | 智谱 GLM | `ZHIPU_API_KEY` | `glm-4-flash` |
  | 硅基流动 | `SILICONFLOW_API_KEY` | `Qwen/Qwen2.5-7B-Instruct` |
  | 火山方舟 / 豆包 | `ARK_API_KEY` | `doubao-seed-1-6-lite-251015` |
  | 阿里云百炼 / 通义千问 | `DASHSCOPE_API_KEY` | `qwen-plus` |
  | DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-chat` |
  | Moonshot / Kimi | `MOONSHOT_API_KEY` | `kimi-k2.5` |
  | 自定义 OpenAI 兼容端点 | `CUSTOM_API_KEY` | 自行填写模型名 |

  Windows PowerShell 示例（仅对当前终端会话生效）：

  ```powershell
  $env:ZHIPU_API_KEY = "在这里填入你的 Key"
  npm start
  ```

  模型 ID 与免费额度以各服务商控制台为准（火山方舟等需先在控制台开通对应模型）。自定义远程端点默认不附带 Key，以防凭据外泄。设置环境变量后重启服务并在模型选择器中点击「测试连接」；切换模型或服务地址不会带入旧问答上下文。

## 项目目录结构

```text
Slacking-Off-Workbench/
├── moyu-agent-workbench/        # 核心应用（零运行时依赖的 Node.js 服务 + 原生前端）
│   ├── server.js                # 本地 HTTP/SSE 服务与审批门（默认 127.0.0.1:3080）
│   ├── lib/                     # Agent 循环、多轮对话、流式输出、模型适配、市场、课表与规划
│   ├── public/                  # 前端页面、小黑猫 Logo（nap.svg）、输入框、首页与市场脚本样式
│   ├── config/  skills/  data/  # 配置、内置技能与示例档案（不含个人 local 数据）
│   ├── docs/market.md           # 本机资源市场详细文档
│   ├── scripts/build-zip.js     # 零依赖 ZIP 打包脚本（生成 start.bat / start.sh）
│   ├── test/  eval/             # Node 单元/集成测试与任务级 Agent 评估
│   ├── desktop/                 # Electron 桌面壳（可选 devDependency）
│   └── package.json             # 应用版本与 npm 脚本
├── assets/                      # README 演示 GIF 与产品截图（均使用示例数据）
├── references/                  # 独立的实验报告 notebook 工作流说明（非 Web 工作台入口）
├── scripts/  tests/             # 根仓库 Python 工具（notebook/LMS）与 pytest 测试
├── designs/  evals/  examples/  # 落地架构设计文档、评测数据与示例
├── SKILL.md                     # 仓库根实验报告技能母版（Agent 技能注册来源之一）
├── ATTRIBUTION.md               # 开源参考与来源声明
├── SECURITY.md  LICENSE         # 安全策略与 Apache-2.0 许可证
├── README.md  README.en.md      # 中英文项目首页
└── CHANGELOG.md                 # 历史版本更新日志
```

## 更多校园与工具能力

- **学习通课程**：本地管理自己录入/导入的课程与作业（截止统计、状态与分数、JSON 导入导出、打开官方课程页）；不接收账号密码/cookie，不登录、不抓取学习通，不自动刷课、答题或提交作业。
- **刷课执行台**：平台识别、进度机、断点续跑、验证码转人工；只推进度、不改成绩、不产证书。
- **作业执行台**：notebook 九步 SOP、占位与隐私检查、结论与输出可追溯（独立 notebook 工作流说明见 [`references/jupyter-lab-report.md`](references/jupyter-lab-report.md)，也可注册根 `SKILL.md` 技能）。
- **毕设 / 竞赛**：Claim / 证据驱动、数字冻结、引用完整性与独立审计。
- **找羊毛**：只读巡查 V2EX 优惠信息、爱Q生活网、什么值得买；关注关键词优先、新鲜度过滤、同款去重与价值打分。源被验证码/风控拦截时明确报 `blocked`，不登录、不下单、不领券。
- **桌面窗口（可选）**：提供 Electron 壳（`npm run desktop:dev` / `npm run desktop:build`，需先 `npm install` 安装开发依赖；Web 版运行时不需要）。

## 隐私与安全说明

- **本地回环优先**：默认仅监听 `127.0.0.1`，具备 Host 白名单、Origin 校验、会话 token 与 CSP 等安全响应头。请勿将服务直接暴露到公网。
- **凭据不落盘**：模型 API Key 仅从服务端环境变量读取；MCP 令牌只保存在本机服务进程内存，不写入市场记录。自定义文件路径、工作区路径受沙箱边界保护，密钥文件拒读拒写，`.git` 禁写。
- **副作用需审批**：写文件、运行命令、MCP 工具调用与高风险权限申请均需人工批准，并按动作参数摘要绑定审批。
- **个人数据隔离**：个人档案、课表、市场记录与运行轨迹（如 `profile.json`、`data/timetable.json`、`*.local.json`、`runs/`、`browser-profile/`、`.env*`）均已在 `.gitignore` 中排除，不应提交到仓库。
- **截图隐私提醒**：课表截图识别只有在点击「开始识别」后才会发送至所选模型服务商；发送前请裁剪学号、姓名等个人信息。漏洞与隐私问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 后续开发路线图（规划）

以下为后续探索方向，**不是 v0.5.0 已交付的能力承诺**：

- 群通知与作业截图提取待办（经确认后写入作业清单）。
- 课程资料复习与错题回顾工作台。
- 桌面系统通知与上课提醒增强。
- 本地数据备份与恢复导出。
- 更远期的跨设备同步或社区资源分发方案评估（当前资源市场保持纯本机）。

## 开源许可证与来源声明

本项目基于 [Apache License 2.0](LICENSE) 开源。开源项目的选型参考、适配器契约与来源归属见 [ATTRIBUTION.md](ATTRIBUTION.md)；仓库根 notebook 工作流源自 Apache-2.0 许可的实验报告技能母版（[CHANGELOG.md](CHANGELOG.md) 记录各版本演进）。
