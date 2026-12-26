# 更新日志

## v0.3.0（2026-12-26）

从「固定工作流工作台」升级为通用 AI Agent 产品（对标 MathModel / Claude / Qoder / DeepSeek harness 的形态），一晚 11 个 PR 合并，Node 测试 212 项、任务级 eval 14/14。

### 通用 Agent
- ReAct 工具调用循环：模型逐轮输出动作、观察回喂、结构化修复与自纠，非法输出明确失败不降级。
- Skill 注册表：自动发现仓库根 `SKILL.md`（jupyter-lab-report）、`skills/*/SKILL.md` 与 `MOYU_SKILLS_DIR`；只返回指令文本，不直接执行 skill 脚本（脚本须经审批的 `shell.run`）。内置 deep-research 示例 skill。
- 专家子 Agent：researcher / coder / reviewer / writer / math-modeler，工具白名单、深度上限 2、子运行计入父预算，可用 `data/experts.local.json` 自定义。
- 工作区工具：`fs.list/read/search/write/edit`、`shell.run`、`web.fetch`，路径牢笼、密钥文件拒读拒写、`.git` 禁写、危险命令硬拒绝、SSRF 防护（https + DNS 全 IP 公网校验 + 重定向复检）。

### Agent 框架
- 工具契约注册表：每个工具声明 schema / 风险 / 副作用 / 幂等 / 是否需审批 / 超时，执行前硬校验。
- 审批绑定动作摘要（工具名 + 参数哈希），参数变更须重新审批；HTTP 只认服务端一次性 token。
- 安全重试：仅幂等工具 + 可重试错误；副作用工具永不自动重试；失败不再降级 mock。
- AbortSignal 全链路取消，超时真正中止底层请求。
- 异步运行：创建即返回 runId、状态机持久化、SSE 事件、取消、审批门处续跑（不重跑已完成步骤）。
- Planner 从工具契约组装计划并硬校验，失败可重规划一次；Verifier 静态 + 结果双重检查。
- 预算：步数 / 时长 / 模型调用次数，超限明确失败并记录消耗。
- 结构化输出修复一轮；低置信决策升级人工确认；规则层与模型层取更保守结论。
- 本地记忆库：偏好 / 事实 / 经验教训，关键词检索，可选 Ollama 向量检索融合；终态自动沉淀脱敏教训。
- Trace 持久化默认脱敏；任务级 eval 集（`npm run eval`）。

### 界面
- Agent 优先：打开即通用 Agent 模式，模式 / 专家 / Skill 控件进输入框工具栏，课程表 / 找羊毛 / 学习通降为侧栏工具箱。
- 循环步骤折叠卡、最终答复高亮、醒目的审批卡；去掉大面积渐变与光晕，紫色仅作强调。
- 响应式：窄屏侧栏抽屉、工具栏换行；无障碍标签与焦点状态。

### 新板块
- 找羊毛：V2EX 优惠、爱Q生活网、什么值得买三源只读巡查，关注关键词优先、同款去重、价值打分，源被拦截时明确标注不装作没好价。不下单、不领券。
- 学习通课程：本地课程 / 作业管理，截止提醒、状态与成绩跟踪、JSON 导入导出、官方链接跳转。不存账号密码 / cookie，不登录抓取，不自动答题提交。

### 桌面与本地模型
- Electron 桌面壳（devDependency，运行时仍零依赖）：单实例、窗口状态记忆、外部链接走系统浏览器；electron-builder 配置 Windows NSIS + portable，附 GitHub Actions 构建模板。
- 浏览器自动化：CDP 零依赖驱动本机 Chrome / Edge，`browser.open/snapshot/click/type/screenshot/close`；导航 SSRF 防护、点击输入需审批、密码字段拒绝代填、不提供任意 JS 执行。需 Node ≥22。
- Ollama 本地模型：固定回环预设、已装模型自动发现、前端下拉标注、可选 embedding 记忆检索。不打包模型权重。

### 打包与工程
- `build:exe`（Windows x64 单文件服务 exe）、`build:zip`（零依赖源码包）；可写数据目录与只读程序资源分离（`MOYU_DATA_DIR`）。
- 安全加固：内置模型预设固定官方端点防 key 外泄、自定义端点校验、IPv6 localhost Host 解析、静态文件路径边界与软链逃逸、请求体上限、CSP 等安全头、运行档案移出版本库。
- 新增 `package.json`、GitHub Actions CI（Node 18/20/22 + Python 3.10/3.11/3.12）、`SECURITY.md`、`CONTRIBUTING.md`。
- CI 修复：测试进程内启动日志污染旧版 Node test runner 回传通道、Chrome 清理等待进程组退出、真实浏览器冒烟 CI 默认跳过。

## v0.2.0 及更早

- 摸鱼 Agent 工作台原型：课程表、回复建议四段式工作流（快照 → 决策 → 草稿 → 排序 → 填充 → 审计）、模型预设、审批门与本地安全控制；fill-only，只填输入框不自动发送。
- 仓库根 `jupyter-lab-report` skill：实验指导书转可执行 notebook、中文安全 A4 PDF、可选 LMS 上传（dry-run + 确认门）。
