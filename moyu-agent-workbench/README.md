# 摸鱼Agent工作台

面向大学生的**本地校园助手与 AI 工作台**。课程表、作业清单和今日规划可离线使用。接入模型后，可连续提问、引用工作区资料、让专家和技能协作；文件写入、命令和 MCP 调用仍需审批。先试试[本机资源市场](docs/market.md)里的「实验报告工作台」或「考前冲刺台」。

形态为「本地 Web UI + 后端运行时」，零依赖：
- ✅ 零依赖（Node 内置 http，不需要 `npm install`）
- ✅ 前端原生 HTML/CSS/JS，无构建步骤
- ✅ **学习通课程**：本地课程/作业管理（待交/逾期/24h 内统计、状态与分数、JSON 导入导出）；不登录、不抓取、不代交
- ✅ **找羊毛**：只读巡查好价/羊毛/AI 额度（V2EX 优惠信息官方 API、爱Q生活网公开列表、什么值得买全部好价），关注关键词命中优先、新鲜度过滤、同款去重、价值打分排序；不登录、不下单、不领券
- ✅ **课程表**：周视图、单双周、当前/下节课、冲突检测、连续空闲窗口、ICS 日历导入导出、今日摘要与上课提醒（纯本地，不登录教务系统）
- ✅ 可替换大模型：10 个预设（腾讯混元 Hy4/智谱/硅基流动/火山方舟/通义/DeepSeek/Kimi/Ollama/自定义/mock）
- ✅ **通用 Agent 模式**：ReAct 工具循环（`fs.list/read/search/write/edit`、`shell.run`、`web.fetch`、**`browser.*` 浏览器自动化**）+ skill 注册表（仓库根与 `skills/` 下的 SKILL.md）+ 专家子 agent（researcher/coder/reviewer/writer/math-modeler，白名单强制、深度上限 2）；副作用步逐个审批，批准后断点续跑
- ✅ jev 场景闭环：决策→起草→排序→fill-only 填入→审计，含工具契约、动作级审批、安全重试、异步 run/resume、planner/verifier/预算/低置信升级/长期记忆（agent framework v3）
- ✅ 真实桌面模式：剪贴板读写（Windows），读对方消息 → 写回复到剪贴板，fill-only
- ✅ **桌面窗口版**：Electron 壳（`desktop/main.js`，devDependency；内嵌服务、单实例、窗口状态记忆），`npm run desktop:dev` 开发运行、`npm run desktop:build` 打 Windows 安装包/便携版
- ❌ 不自动发送消息、不碰支付、不接真实聊天软件；屏幕读取因安全策略禁用
- ❌ 不登录教务系统、不爬取、不代抢课；课程表数据只存本机
- 模型 API key 只从服务端环境变量读取；MCP 令牌由用户在连接面板单独填写，保存在本机服务进程内存

## 下载与运行（压缩包 / exe）

官方发布包下载地址：[GitHub Releases](https://github.com/starve001/Slacking-Off-Workbench/releases/latest)（在 Assets 中下载对应版本的 ZIP 或 EXE，并可用 `SHA256SUMS.txt` 核对完整性）。

发布版本号见 [package.json](package.json)，开发中功能和发布记录见仓库根 [CHANGELOG.md](../CHANGELOG.md)。

- **Windows exe（免安装）**：下载 `moyu-agent-workbench.exe` 双击运行，会自动打开浏览器到 http://127.0.0.1:3080 。数据（`runs/`、`data/`）保存在 **exe 同目录**，删 exe 前先备份该目录。exe 未做代码签名，首次运行 Windows SmartScreen 可能提示「已保护你的电脑」，点「更多信息 → 仍要运行」即可；介意的话用下面的压缩包源码版。`MOYU_NO_OPEN=1` 可关自动打开浏览器，`MOYU_DATA_DIR=<目录>` 可改数据目录，`MOYU_PORT` 改端口。
- **压缩包（源码版）**：解压 `moyu-agent-workbench-v<版本>.zip`，Windows 双击 `start.bat`，macOS/Linux 执行 `./start.sh`（需 Node.js 18+），浏览器打开 http://127.0.0.1:3080 。
- 自己打包：`npm run build:exe`（@yao-pkg/pkg，node22-win-x64，产物 `dist/`）与 `npm run build:zip`（零依赖自写 zip）。

## 桌面窗口版（Electron）

```bash
cd moyu-agent-workbench
npm install          # 只装 devDependencies（electron + electron-builder），运行时仍零依赖
npm run desktop:dev  # 开发运行桌面窗口
npm run desktop:build # 打 Windows 包（NSIS 安装包 + portable 便携版，产物 dist-desktop/）
```

桌面壳内嵌启动本地服务（随机回环端口），窗口加载本地 UI；单实例锁、窗口大小/位置记忆、外部链接用系统浏览器打开、`contextIsolation` 开/`nodeIntegration` 关。数据存在系统用户数据目录（`userData/data`，agent 工作区 `userData/workspace`），与 exe/zip 形态互不影响。体积说明：Electron 内置 Chromium，安装包约 80–150MB——这是桌面窗口的固有成本；介意体积用 exe（约 56MB）或 zip 源码版。在 Linux 上 portable 便携版可直接交叉构建（约 74MB，已验证）；NSIS 安装包需要 wine 或 Windows，无 wine 时用 GitHub Actions windows runner 构建，workflow 模板见 `docs/release.md`。

## 浏览器自动化（browser.* 工具）

通用 Agent 可通过 CDP 驱动本机已装的 Chrome/Edge/Chromium（零依赖，不下载浏览器内核）：

| 工具 | 说明 | 审批 |
|---|---|---|
| `browser.open` | 打开网页（SSRF 防护：拒绝私网/loopback/凭据 URL） | 否 |
| `browser.snapshot` | 标题/URL/可见文本/可交互元素清单（带编号） | 否 |
| `browser.click` | 按编号或 selector 点击 | **是** |
| `browser.type` | 向输入框填文本（**密码字段拒绝代填**） | **是** |
| `browser.screenshot` | 截图存数据目录 `screenshots/` | 否 |
| `browser.close` | 关闭 agent 浏览器会话 | 否 |

不提供 `browser.eval`（任意 JS 执行面太宽）。浏览器用独立 profile（数据目录 `browser-profile/`），不读你日常浏览器的 cookie/历史。默认 headless，`MOYU_BROWSER_HEADLESS=0` 可看窗口；找不到浏览器时用 `MOYU_BROWSER_PATH=<路径>` 指定；本地开发站点需显式 `MOYU_BROWSER_ALLOW_LOCAL=1` 才放行 loopback。CDP 传输用 Node 内置 WebSocket，**需要 Node ≥ 22**（Node 18/20 调用 browser 工具会明确报错提示升级，其余功能不受影响）。

## 本地 / 离线模型（Ollama）

模型下拉选「本地 Ollama（离线）」即可用本机模型，无 key、数据不出本机：

```bash
# 1) 安装 Ollama：https://ollama.com/download
# 2) 拉一个模型（示例）
ollama pull qwen2.5:7b        # 通用/中文
ollama pull deepseek-r1:7b    # 推理
# 3) 刷新工作台，模型下拉会标注已装模型；模型ID 留空自动用第一个已装模型
```

`GET /api/models/local` 探测可用性与已装列表，未安装时前端给出安装提示。本地模型质量/速度取决于本机硬件与模型大小（7B 量化约 4–5GB 磁盘，这也是某些 agent 安装包上 GB 的主因——模型权重不在本项目包内，按需自装）。长期记忆可选向量检索：`MOYU_EMBED_MODEL=nomic-embed-text`（先 `ollama pull nomic-embed-text`）后记忆检索走本地向量 + 关键词融合，向量服务不可用时静默回退关键词。

## 运行（源码）

要求 Node.js ≥ 18（本机为 v22）：

```bash
cd moyu-agent-workbench
npm start
# 打开 http://127.0.0.1:3080
```

自定义端口：`MOYU_PORT=3081 node server.js`

运行回归测试（零依赖，Node 内置 test runner，含单测和 HTTP 集成测试）：

```bash
npm test
npm run eval   # 任务级 eval（15 例，mock 离线跑完整 run；不进 npm test）
```

测试在独立端口拉起真实 server 子进程，覆盖访问控制、审批凭证、方案数据与计划生成，结束后自动清理，无需手动启动服务。

## 校园首页

- **今日安排**：在「我的校园」或新会话快捷入口查看今天的课程、未交作业与摸鱼指数。点「怎么算的」看课程数、待交量、截止压力、预计工作量四项扣分。没有完整课表时不显示分数，也不会宣称全天有空。首页每分钟重算，回到前台或修改数据后刷新。
- **帮我规划**：仅按本机 07:00–23:00 计算；每节课前留 10 分钟，优先安排 24 小时内到期、再安排已逾期的作业。待做按 45 分钟、进行中按 25 分钟估算。时间不够会单列提示。未计入临时活动、通勤差异和吃饭等安排，不会自动写日历。
- **本地提问**：在「本地模拟」里试试「我现在能摸鱼多久？」「这周哪天最闲？」「我下午有没有时间出去？」「帮我规划今天」。这是有限的本地问法，切换真实模型后不会自动把课表和作业发给模型。
- **截图读课表**：点「课程表 → 截图导入」，或在聊天页粘贴/拖入 PNG、JPEG、WebP 截图。原图上限 16 MB，浏览器在本机缩放、重编码后预览。选用支持图片输入的兼容模型，核对界面上的目标地址，主动点「开始识别」才发送，可能消耗额度。工作台不保存截图；服务方的数据政策另计。没有视觉模型仍可用手工、JSON 或 ICS 录入。
- **识别后核对**：模型不直接写课表。在可编辑表单中与原图对照，补齐空白、纠正节次和单双周；首次导入须填写开学日期及总周数。只支持合并，冲突、超出总周数或其他页面改动课表时不写入。示例课表须先清除示例课程。人工核对仍是必要步骤。

## 页面

- **发送**：首页快捷按钮打开相应日程或工具，回复工作流的示例只填入草稿。按一次 `Enter` 或点击发送按钮即可提交，`Shift + Enter` 换行。创建失败时保留输入，不会自动重试。
- **会话**：`Ctrl + K`（macOS `⌘ + K`）按任务标题预览或编号搜索，`Alt + N` 新建会话。切换会话只停止观察，已提交的任务仍在后台运行，打开历史可以继续查看、批准或取消。关闭页面不会保存未发送的草稿。
- **连续问答**：通用 Agent 使用本地进程内问答缓存（每轮 30 分钟，最多 100 条）。仅将同一会话、相同模型 ID 和服务地址的最近 8 轮有效问答作为背景，总计最多 16,000 个字符。不会继承审批、原始工具记录或其他会话内容。进程重启、缓存过期或删除历史后，不使用脱敏摘要冒充上下文。长期记忆仍是独立选项。
- **回复展示**：支持逐步预览兼容服务流出的 `final.answer` 正文；最终用结构化结果替换。支持标题、列表、引用、粗体、表格、代码块等基础 Markdown，不执行回复中的 HTML。「编辑问题」回填草稿，不修改历史；「运行详情」按服务返回情况显示 Token 数量和带入轮数。模型设置可关闭流式输出；「测试连接」发送一条短消息，可能消耗少量额度，不验证读图能力。
- **本地模拟**：默认由内置的 `mock-echo` 按规则回复，不是大模型。问候、身份问题和未识别的请求不会触发工具。可试「查看工作区」「有哪些可用技能」或「写一个演示文件」。工具会在本机实际执行，写文件需确认。
- **模型**：点击输入框右下角的「本地模拟」、首页「接入大模型」或消息下方「切换模型」。自定义服务需填写模型 ID 与接口地址。点击「应用」生效，取消不会更改当前选择。模型配置只在当前页面生效，刷新恢复本地模拟；主题、模式、专家和技能偏好单独保存在浏览器中。
- **工具栏**：从左至右依次是 `＋`（引用、课表截图、高级运行选项）、圆圈感叹号（审批与资源权限）、专家、运行模式、技能；右边是状态圆环、模型、语音和发送。麦克风依赖浏览器语音识别，可能使用在线服务，不支持时可继续打字。点击回复下方的复制图标可复制正文；展开「运行详情」可查看任务编号、工具步骤和执行记录。
- **添加上下文**：行首或空白后输入 `@`，选最近引用、输入工作区相对路径，或开启相关记忆。每个文件或目录只以 `参考文件：notes/复习.md` 的形式加入问题；不会自动上传文件。点击标签可移除。识别课表请用 `＋` 中的截图入口。
- **技能与指令**：输入 `/` 后继续输入名称筛选，方向键选择，`Enter` 或 `Tab` 确定，`Esc` 退出。`/mode` 切换模式、`/expert` 选择专家、`/new` 新建会话、`/clear` 清空输入和文件引用、`/market` 打开资源市场。候选面板打开时，回车先选中候选，不会发出消息。
- **导航**：左上角可收起或展开侧栏。「工具箱」可单独折叠，任意工具页可通过「返回对话」回到原会话。侧栏底部「工作台设置」里可查看环境档案、系统体检、版块方案和开源选型。右上角可切换浅色与深色。

| 页面 | 内容 |
|---|---|
| 新会话 | 任务输入框与快捷示例，切换模式后示例随之变化 |
| **作业清单（学习通课程）** | 汇总卡（待交/逾期/24h/平均得分率）、课程与作业增删改、标记已交/录入分数、JSON 导入导出、示例数据；只打开官方链接，提交本人操作 |
| **找羊毛** | 关注关键词（localStorage 保存）、类型筛选（全部/羊毛/AI额度/好价）、来源状态与失败提示、价值分卡片、打开原帖；只读巡查，不下单不领券 |
| **课程表** | 七天周视图（节次 × 星期）、单双周过滤、当前/下节课、连续空闲窗口、课程增删改、学期设置、截图识别预览、JSON/ICS 导入、导出日历、上课提醒、独立自检 |
| 刷课 / 作业 / 毕设竞赛 | 各版块六项 + 与模板复用关系 + GitHub 选型表 |
| 会话 / 计划 | 选版块 → 生成模拟命令链 → 审批门禁（gate）演示 |
| **通用 Agent（默认界面）** | 打开即 Agent 对话：输入框工具栏切换模式（通用 Agent / 回复工作流）、选专家、预载 skill；每步以可折叠步骤卡呈现思考/参数/观察，最终答案突出显示；副作用步弹批准卡（动作 + 参数 + digest）批准后续跑；模式/专家/skill 选择持久化；窄屏侧栏可折叠 |
| 工具箱 | 侧栏分组：资源市场 / 刷课 / 实验报告 / 毕设竞赛 / 找羊毛；课程表与作业清单在「我的校园」 |
| **[资源市场](docs/market.md)** | `#market`：发现、我的资源库、创作者中心。仅分发本机目录中的声明式资源；安装不等于启用，扩权后需重新确认。 |
| **真实桌面模式** | 切到「回复工作流」，在「＋ → 高级运行选项」里勾选剪贴板桥接：先复制对方消息 → 点发送 → 工具读剪贴板 → 决策起草 → **回复写入剪贴板**，用户自行粘贴；不自动发送 |
| 开源选型 | 查看各版块的候选项目与角色 |
| 环境档案 | 查看本地档案 `data/profile.local.json`（gitignored）（保存时后端强制脱敏清洗） |
| 体检 | 模拟 `doctor`，检测 `REPLACE-*` 占位档案并判 DEGRADED |

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/meta` `/api/sections` `/api/sections/:id` | 方案元数据与版块详情 |
| GET | `/api/kernel` `/api/harness` `/api/roadmap` `/api/questions` | 共享内核 / harness / 路线 / 待确认 |
| GET | `/api/health` | 体检（占位档案检测） |
| GET/PUT | `/api/profile` | 读取 / 写回脱敏档案 |
| POST | `/api/plan` | `{sectionId, task}` → 模拟计划与审批 gate |
| GET/POST | `/api/market` | 获取本机目录与授权状态；修改须携带当前 `rev` 与 `action`，版本冲突返回 409，审核操作另需本机审核角色 |
| POST | `/api/market/scenes/:id/runs` | 仅显式启动工作台使用。与普通异步任务相同的请求体，校验已启用场景与专家、技能是否一致；查询、审批和取消沿用原任务接口 |
| GET | `/api/campus/today` | 本地课程、作业、摸鱼指数与时间规划，`?at=ISO` 可用于演示 |
| POST | `/api/timetable/recognize` | `{preset,model,baseUrl?,image}`，图片为本机重编码的 JPEG data URL。只返回待核对课程，合并时使用 `/api/timetable/import`，`source: "screenshot"`、`mode: "merge"` 及 `expectedUpdatedAt` |
| POST | `/api/models/test` | 发送固定测试消息，返回模型名与耗时 |
| DELETE | `/api/agent/threads/:id` | 删除整组问答与短期缓存，仍有运行中任务时拒绝 |
| GET | `/api/models` `/api/tools` | 模型预设（含 key 就绪状态）/ 工具注册表 |
| DELETE | `/api/agent/runs/:id` `/api/agent/runs` | 删除单条 / 清空历史（保留运行中的任务）。单删排队中或正在执行的任务返回 `409 RUN_BUSY`，应先取消并等待终态 |
| POST | `/api/agent/run` | `{preset, task, approvalToken, mode?, goal?, expert?, skills?, planner?, memory?, remember?, budget?, ...}` → 同步兼容入口，落盘轨迹 |
| POST | `/api/agent/runs` | 通用 Agent 可传 `conversation:true`、`parentRunId` 及 `stream:true`，按 `threadId` 分组。异步创建 run，202 返回状态；进度走 state 轮询或 SSE。前端在后台标签和工具页暂停轮询，待批时降低频率 |
| GET | `/api/agent/runs/:id/state` / `/events` | 状态机快照 / SSE 事件流（回放 trace + 增量） |
| POST | `/api/agent/runs/:id/resume` / `/cancel` | 批准待批动作后从拦截步续跑 / 取消运行 |
| POST | `/api/agent/approval` | `{actions:[{step,tool,args}]}` 或旧 `{steps,task,realMode}` → 一次性 token，绑定动作 digest |
| GET/POST/DELETE | `/api/agent/memory[/:id]` | 长期记忆增删查（`?q=` 关键词检索、`?kind=` 过滤）；本地 `runs/memory.json` |
| GET | `/api/agent/memory/meta` | 记忆库存储/容量/TTL 说明 |
| GET | `/api/agent/tools` | 全部工具契约（jev+工作区+skill+专家统一注册表） |
| GET | `/api/agent/experts` | 专家注册表（白名单/是否需审批/配置错误） |
| GET | `/api/agent/skills` | skill 注册表（名称/描述/资源/扫描来源） |
| GET | `/api/agent/runs` `/api/agent/runs/:id` | 按开始时间倒序的历史摘要 / 单次轨迹 |
| GET | `/api/projects/search?q=` | 全部开源选型，可过滤 |
| GET | `/api/timetable/meta` | 星期/节次/周次语法/边界说明 |
| GET | `/api/timetable?week=` | 指定周视图 + 今日 + 冲突 + 空闲窗口（`?at=` 可注入时钟） |
| GET | `/api/timetable/today` | 当前课 / 下一节 / 今日空闲 |
| GET | `/api/timetable/digest` | 今日摘要（侧栏 + 提醒器用；`?at=` 可注入时钟） |
| POST | `/api/timetable/term` | `{name,startDate,totalWeeks,periods?}` 设置学期 |
| POST | `/api/timetable/courses` | 添加课程，冲突返回 409（`force:true` 可强制） |
| PUT/DELETE | `/api/timetable/courses/:id` | 修改 / 删除单门课程 |
| DELETE | `/api/timetable/courses` | 清空全部课程 |
| POST | `/api/timetable/import` | `{term,courses,mode,dryRun}` 批量导入（预校验不写盘） |
| POST | `/api/timetable/import/ics` | `{ics,mode,dryRun}` 导入 .ics（需先设学期；事务式） |
| GET | `/api/timetable/export.ics` | 导出 `text/calendar`（含 10 分钟提醒） |
| POST | `/api/timetable/demo` | 载入示例课表（demo=true，可清空） |
| POST | `/api/timetable/eval` | 独立自检（PASS/FAIL/INCONCLUSIVE） |
| GET | `/api/chaoxing/meta` | 学习通课程模块边界、类型/状态枚举、导入格式 |
| GET | `/api/chaoxing` | 课程 + 作业（按截止排序）+ summary 汇总 |
| POST/PUT/DELETE | `/api/chaoxing/courses[/:id]` | 课程增删改（删除级联其作业并返回数量） |
| POST/PUT/DELETE | `/api/chaoxing/assignments[/:id]` | 作业增删改（状态/分数/截止） |
| POST | `/api/chaoxing/import` | JSON 导入，逐条校验容错；凭据字段整条拒绝 |
| GET | `/api/chaoxing/export` | 导出全部课程与作业 JSON |
| GET | `/api/deals/meta` | 找羊毛数据源、只读边界、失败口径、参数说明 |
| GET | `/api/deals?keywords=&limit=&maxAgeHours=&type=&refresh=1` | 只读巡查：selected 精选 + rejected 过滤统计 + sourceStatus 各源状态（ok/blocked/error） |
| GET | `/api/course/meta` `/api/course/sessions` | 刷课平台清单/后端信息、会话列表 |
| POST | `/api/course/create` | `{url,total,sessionId}` → 识别平台并创建会话（答题不可开启） |
| POST | `/api/course/{id}/tick\|pause\|resume\|eval` | 推进章节 / 断点暂停恢复 / 验证码后恢复 / 独立核验 |
| DELETE | `/api/course/{id}` | 删除刷课会话 |
| GET | `/api/homework/meta` `/api/homework/sessions` `/api/homework/{id}` | 作业 SOP 说明 / 会话列表 / 单会话 |
| POST | `/api/homework/create` | `{title,genAuthToken}` → 生成 notebook 骨架（需 U2 生成前授权） |
| POST | `/api/homework/{id}/advance\|eval` | 推进 SOP 一步（deliver 需 adopt=true）/ 独立核验 |
| DELETE | `/api/homework/{id}` | 删除作业会话 |
| GET | `/api/project/meta` `/api/project/sessions` `/api/project/{id}` | 竞赛方法说明 / 会话列表 / 单会话 |
| POST | `/api/project/create` | `{topic,genAuthToken}` → 立题（需 U2 生成前授权） |
| POST | `/api/project/{id}/advance\|eval` | 推进阶段（write 需 adopt=true）/ 独立审计 |
| DELETE | `/api/project/{id}` | 删除竞赛会话 |

## 学习通课程（本地管理）

从「我的校园 → 作业清单」进入。只管理你自己录入或 JSON 导入的课程与作业信息：待交/逾期/24 小时内/7 天内统计、每门课进度、平均得分率、标记已交、录入分数、导入导出与示例数据。

- **边界**：不接收/保存学习通账号密码或 cookies，不登录、不抓取学习通，不自动刷课、不自动答题、不自动提交作业。导入 JSON 中出现 password/cookie/token 等凭据字段的条目会被整条拒绝。课程/作业链接只允许 `https://chaoxing.com` 或其子域名，点击后由你本人在官方页面操作提交。
- **数据**：`runs/chaoxing/state.json`（gitignored，原子写、0600），可用 `MOYU_CHAOXING_FILE` 覆盖。删除课程会级联删除其作业并返回删除数。
- **导入格式**：`{"courses":[{"ref":"c1","name":"课程名","teacher":"","url":"","note":""}],"assignments":[{"courseId":"c1","title":"作业","type":"作业","dueAt":"2026-12-31T23:59:00+08:00","status":"todo","maxScore":100}]}`，逐条校验、逐条报错，不整批失败。

## 找羊毛（只读巡查）

左侧导航「找羊毛」与课程表等版块平级。产品思路参考 [gyf2026/zhao-yang-mao](https://github.com/gyf2026/zhao-yang-mao)（MIT 许可）：关注清单命中优先、新鲜度闸门、同款只推一次、价值打分排序、限额展示；本板块为原生 Node 独立实现，未复制其脚本代码。

- **数据源（固定白名单，API 不接受任意 URL，防 SSRF）**：V2EX 优惠信息节点官方公开 API、爱Q生活网公开活动列表、什么值得买「全部好价」公开列表。每个源独立超时（8s）、限响应大小（1.5MB）、失败隔离；重定向只允许跳到本源白名单域名。
- **筛选与打分**：关注关键词（逗号分隔，最多 10 个，保存在浏览器 localStorage）命中硬优先；价值信号（免费/立减/红包/话费/AI 额度/历史低价/错价/大额金额等）+ 金额量级 + 新鲜度衰减打分；标题归一化去重（同款合并并标注来源）；默认展示 20 条、7 天内（V2EX 优惠节点是天级更新），可调 `limit`（1-50）/ `maxAgeHours`（1-720）/ `type`（全部/羊毛/AI额度/好价）。原始抓取结果缓存 5 分钟，`refresh=1` 强制重抓。
- **失败口径**：源被验证码/风控拦截报 `blocked`，抓取/解析失败报 `error`，并在页面与 API `notice` 中明确提示结果不完整——**绝不把「没抓到」说成「没有好价」**。什么值得买对机房/频繁访问容易弹验证码，此时该源显示「被拦截」，其余源照常返回。
- **只读边界**：不登录、不保存 cookie、不下单、不领券、不填任何表单；外部链接只在新标签打开原帖，是否参与由你自己决定。爱Q列表日期只精确到天，新鲜度按当天中午估算。

## 切换模型（live 模式）

前端只选预设，key 在服务端设置（前端传的 apiKey 会被忽略）：

```bash
export HUNYUAN_API_KEY=你的key   # 腾讯混元 Hy4 / 混元
export ZHIPU_API_KEY=你的key     # 智谱 glm-4-flash 永久免费
# 或 SILICONFLOW_API_KEY / ARK_API_KEY / DASHSCOPE_API_KEY / DEEPSEEK_API_KEY / MOONSHOT_API_KEY
node server.js
```

混元 Hy4 说明：`hy4` 预设走 `https://api.hunyuan.cloud.tencent.com/v1`，默认模型 `hunyuan-turbo`；Hy4 正式版需在腾讯云 TokenHub 开通、key 在 TokenHub 控制台创建。前端「模型 ID」框可填 `hunyuan-pro` / `hunyuan-lite` / `hy4` 覆盖默认值。**确切 model id 以 TokenHub 控制台为准**（文档未公开 Hy4 正式 model id，需实测确认）。

不设 key 时选 live 预设会返回 400 并提示缺哪个环境变量；mock 预设离线可跑。详见 `docs/自动执行方案.md`。

## P0：真实决策内核 + 两道询问门禁

### Agent 框架 v2（工具契约 / 异步状态机）

- **工具契约**：`lib/jev-tools.js` 每个工具声明 `kind/risk/sideEffect/idempotent/requiresApproval/timeoutMs/inputSchema/output`；引擎读元数据做门禁、参数校验（执行前、不可重试）、重试与超时，不再硬编码工具名集合。`GET /api/tools` 返回契约元数据。
- **取消**：`agent.run/startRun` 支持 `AbortSignal`，透传到模型/决策 fetch；超时真正 abort 底层请求。取消后状态 `cancelled`。
- **异步 run**：`POST /api/agent/runs` 立即 202，后台执行；状态机 `queued/running/awaiting_approval/done/failed/cancelled` 落盘 `runs/<id>.state.json`（原子写、0600）。`GET .../state` 轮询、`GET .../events` SSE（回放+增量，断开清理监听）、`POST .../cancel` 取消。
- **Resume**：gate 拦截保存 plan/ctx/已完成步/trace；批准待批动作（digest）后 `POST .../resume` 从拦截步继续，不重跑已完成步。恢复状态含 ctx 原文（snapshot/drafts），仅本地 0600 + TTL 清理；终态后 ctx 原文抹除。
- **落盘脱敏**：`runs/<id>.trace.json` 中 drafts/ranked/filled 默认 `[redacted]`（`MOYU_AUDIT_FULL=1` 才落明文）；`run()` 返回值与进程内 `state.result` 保留完整内容供前端展示，重启后读到的是脱敏版。每步 trace 含 `durationMs`，record 含 `startedAt/finishedAt/budget`。
- **后续路线（v2 时）**：planner/verifier/预算、长期记忆、任务级 eval——已在 v3 落地，见下。

### Agent 框架 v3（planner / verifier / 预算 / 记忆 / eval）

三阶段全部完成。v3 能力均为**显式选项**，不传时行为与 v2 一致（默认固定安全链）：

- **Planner**（`lib/planner.js`）：`planner:true` 时模型从工具契约中选工具组计划，输出结构化 JSON `{steps, rationale}`；服务端硬校验（工具存在、args 合 schema、步数 ≤ 预算、需审批的副作用步自动 gate，步骤 id 服务端重编）。规划失败直接 `failed`、不降级 mock；`plannerFallback:'default'` 才回退默认计划并标注 `planSource:'planner_fallback_default'`。每步结果摘要进 `ctx.observations`（脱敏）；`replanOnFailure:true` 时非副作用、非决策步失败可重规划剩余计划一次，新计划副作用步 digest 变化自然触发 gate 重新批准。决策步失败永不重规划绕过（禁降级红线）。
- **Verifier**（`lib/verifier.js`）：计划执行前静态校验（顺序依赖：fill 须在 draft/rank 后、rank 须在 draft 后、audit 应在最后、需审批步必须 gate）；planner 计划与 `verify:true` 时强制，默认/自定义计划只记录 warnings。执行后结果校验（decision 合法、drafts 非空、filled 与候选一致、高危无 filled）写入 `record.verification`，不通过 `failed`（高危 filled 转 `awaiting_approval`）。
- **预算**：`budget:{maxSteps, maxDurationMs, maxModelCalls}`，引擎包装 `provider.chat` 计数（planner/decider/draft/修复全计入；anyjev 不走 chat 不计数），超限 `failed` + `BUDGET_EXCEEDED`，`record.usage` 记录 stepsExecuted/modelCalls/repairAttempts/durationMs。
- **结构化输出修复**（`lib/structured.js`）：decider/draft/planner 解析失败时把错误与原文片段回喂模型修复一次，仍失败报错/转人工；mock provider 不触发。`repairAttempts` 进 decision 与 usage。
- **低置信升级**：决策 `confidence` 低于阈值（默认 0.5，`confidenceThreshold` 可配，0 关闭）标记 `needsHuman`，后续副作用步强制 gate 再次确认——初始 run 携带的批准不算复核，resume 批准该动作 digest 后才续跑。规则层高危检测与模型结果取更保守者（danger 取大、任一 ask_human 即 ask_human）。
- **长期记忆**（`lib/memory.js`）：`runs/memory.json`（gitignored、0600、原子写），条目 `{kind: preference|fact|lesson, text, tags, uses, lastUsedAt}`，容量上限（默认 500）+ TTL（默认 180 天）清理。`memory:true` 时按任务/标签关键词检索 top-k 注入 planner 与 draft 上下文；`remember:true` 时终态沉淀一条脱敏 lesson（只含状态/意图/错误码，不含原文）。前端输入框「＋ → 高级运行选项」面板内有记忆面板（列表/添加/删除）与 planner/记忆开关。API：`GET/POST/DELETE /api/agent/memory[/:id]`。
- **任务级 eval**（`eval/cases.json` + `eval/run.js`）：15 例（正常草稿、高危转人工、低置信升级、工具失败不降级、审批 digest 不符、预算超限、planner 非法/正常、记忆注入、结构化修复、loop 基础/skill/专家/写 gate 续跑），mock/fake provider 离线跑完整 run 并断言，`npm run eval` 输出通过率；不进 `npm test`，CI 可单独加一步。

### 通用 Agent（loop / skill / 专家 / 工作区工具）

`mode:'loop'` 时进入通用 agent（前端默认即 loop；API 不传 `mode` 时仍默认 `workflow`，保持 jev 固定链兼容）：

```
目标 goal ─▶ loop（lib/loop.js）：模型每轮输出 {action:{tool,args}} 或 {final:{answer}}
              │ observation 回喂；结构化修复一次 + 非法输出自纠一轮
              ├─ 工具注册表（lib/registry.js）：jev + 工作区 + skill + 专家统一契约
              ├─ 工作区工具（lib/workspace-tools.js）：fs.list/read/search（只读）
              │    fs.write/edit、shell.run（副作用，digest gate 逐个批准）
              │    web.fetch（https + SSRF 防护）
              ├─ skill（lib/skills.js）：skill.list / skill.<name> 注入指令文本
              ├─ 专家（lib/experts.js）：expert.<name> 子 loop，白名单强制
              └─ 记忆/预算/取消/异步 resume/trace 脱敏与 workflow 共用同一引擎
```

- **工作区 jail**：默认仓库根，`MOYU_WORKSPACE_DIR` 可改。路径 realpath 校验防符号链接逃逸；密钥类文件（`.env*`、`*.pem/*.key`、`id_rsa*`、`credentials*`、`*secret*`、`.ssh/.aws/.gnupg`、`lms-credentials.json`、`profile.local.json`）拒绝读/写；`.git` 拒绝写入。`shell.run` 不是沙箱——批准即以本机用户权限执行，故危险模式（`rm -rf /`、格式化、关机、fork bomb、下载脚本直跑等）硬拒绝，子进程环境剥离 `*_KEY/*_TOKEN/*_SECRET` 等变量，超时与输出截断。`web.fetch` 仅 https，DNS 解析后全部 IP 须为公网，重定向逐跳复检，大小/超时上限。
- **Skill**：扫描仓库根 `SKILL.md`（如 jupyter-lab-report）、`skills/*/SKILL.md`（内置 deep-research 示例）、`MOYU_SKILLS_DIR`（冒号分隔多目录）。`skill.<name>` 只返回包裹来源标注的指令文本（截断 12000 字符）+ 资源清单，**不执行 skill 内脚本**——脚本只能经 `shell.run` 且需审批；skill 文本视为不可信指令来源，与系统/用户指令冲突时以后者为准。`opts.skills` 可预载进 system prompt。
- **专家**：内置 researcher（只读调研）/ coder / reviewer / writer / math-modeler（数学建模），各带角色 prompt 与工具白名单；`data/experts.local.json`（gitignored）可新增/覆盖，引用未知工具的条目跳过并报告。白名单含副作用工具的专家，`expert.<name>` 委派本身需审批（digest 绑定 task/context），子 run 内写入在委派范围内执行并回摘要；只读专家免审批。嵌套深度上限 2，depth=2 不再提供 `expert.*`。子 run 的模型调用计入父预算，signal 透传；专家可声明 `modelPreset`，服务端按预设重建 provider（key 仍只从环境变量）。
- **使用示例**：

  ```bash
  # 前端：打开即通用 Agent 对话，工具栏可选专家与预载 skill，输入目标发送；
  # 写入/命令步会弹批准卡等你批准具体动作，批准后自动续跑。
  # API（先 GET / 取 token）：
  curl -X POST localhost:3080/api/agent/runs -H "X-Moyu-Token: $TOKEN" \
    -H 'Content-Type: application/json' \
    -d '{"preset":"mock","mode":"loop","goal":"看看工作区结构并汇总","skills":["deep-research"]}'
  curl localhost:3080/api/agent/tools -H "X-Moyu-Token: $TOKEN"
  # 进程内：
  node -e "const a=require('./lib/agent'),{makeProvider}=require('./lib/models');\
    a.run(makeProvider({preset:'mock'}),{mode:'loop',goal:'请委派专家调研工作区'})\
     .then(r=>console.log(r.status,r.answer))"
  ```

落地设计见 `../designs/摸鱼Agent-四版块落地-harness-design-v2.md`。P0 已完成：

- **可插拔决策器**（`lib/decider.js`）：`GET /api/decider` 查看当前后端。默认 `mock`（离线闭环，保证回归）；三种后端 `mock` / `llm` / `anyjev`，由 `config/decider.json` 或环境变量 `MOYU_DECIDER_BACKEND` 配置。**前端不能改后端**（安全判断不受客户端影响）。
- **AnyJev 本地决策服务**（可选）：`tools_python/anyjev_server.py`，需 Python 3.10+。启用步骤：
  ```bash
  cd tools_python
  python -m venv .venv && source .venv/bin/activate   # Windows: .venv/Scripts/activate
  pip install -r requirements.lock
  python anyjev_server.py --port 11436                # 首次运行会下载 Qwen3-8B
  # 另开终端：MOYU_DECIDER_BACKEND=anyjev node ../server.js
  ```
  服务不可用时**失败转人工、绝不静默降级为 mock**（mock 高危判断靠关键词会漏判）。模型 id `Qwen/Qwen3-8B` 为能力余量选择，作者自报的 0.730 分数属 1.7B、本项目不引用其背书。
- **回复工作流（U2）**：聊天框直接提交任务，不再重复确认生成。回复只填入输入框，由用户决定是否对外发送（fill-only）。`lib/agent.js` 提供 `askHooks.beforeGenerate` / `afterGenerate` 服务端钩子，未采用则草稿作废、禁止填入，全程写 trace。
- P0 阶段测试 10 项（全项目最终 **128 项**全绿；测试用独立 runs 目录隔离，不污染真实数据）。

## P1：刷课执行台（OCS 能力底座）

落地设计同见 `../designs/摸鱼Agent-四版块落地-harness-design-v2.md`。P1 已完成（**离线闭环**）：

- **能力底座**：OCS 助手（ocsjs/ocsjs, MIT）支持的 5 个平台（超星学习通/智慧树/职教云/智慧职教/中国大学MOOC）。本工作台**不 vendored OCS 源码**，只定义适配契约。
- **进度机**（`lib/course.js`）：创建会话 → 推进章节 → 断点暂停/恢复 → 验证码转人工（`awaiting_human` → 人工处理 → `resume`）。前端"刷课"版块内有执行台卡片。
- **U1 边界硬编码**：只推进度、不改成绩、不产证书；验证码/2FA 立即暂停。
- **K4 自动答题（用户决定不保守处理）**：默认关闭，但**允许显式开启**——须携带 U2 生成前询问签发的一次性 `answerAuthToken`，无 token 返回 `AUTO_ANSWER_AUTH_REQUIRED`（403）。开启后每次答题副作用记入轨迹，学术诚信责任由用户显式确认承担。
- **独立核验**（`lib/eval/course.eval.js`）：以平台真实进度为 oracle，三态 PASS/FAIL/INCONCLUSIVE（借鉴 MathModelingAgent 证据驱动）。**离线 mock 后端最多判 INCONCLUSIVE**——不把模拟进度当真实完成，这是"工具回执≠业务事实"的落实。
- **可插拔 bridge**：默认 `mock`；接入真实浏览器需本地 OCS bridge（监听 `:11437`，提供 `/tick`、`/progress`），设 `MOYU_COURSE_BACKEND=bridge`。bridge 不可用时**拒绝启动**，不伪造进度。用 `MOYU_COURSE_STATE_DIR` 可改会话存储目录。
- 全量测试最终 **128 项**（core 18 + http 24 + p0 10 + p1 15 + p2 12 + p3 12 + p4 22 + p5 15）全绿。

> **诚实说明**：离线 mock 下进度是模拟值，仅验证流程与边界；真实刷课需你自己部署 OCS/bridge 并在目标平台授权。本项目不提供、不内置任何绕过平台验证的能力。

## P2：作业执行台（母版 SOP）

- **流程**（`lib/homework.js`）：`doctor→check→cover→build→run→audit→deliver→clean→pack` 九步状态机，前端作业版块可逐步推进。
- **反占位/脱敏**：check 阶段拒绝 `REPLACE-*` 与疑似真实姓名/学号/路径（可注入泄漏样例测试）；不通过则流程 blocked。
- **结论—输出追溯**：audit 阶段每条结论必须绑定 notebook 单元输出 id，否则 blocked。
- **U2 门禁**：骨架生成需生成前授权 token（`genAuthToken`）；报告交付需生成后"采用"确认（`adopt=true`）。
- **独立核验**（`lib/eval/homework.eval.js`）：三态 PASS/FAIL/INCONCLUSIVE；mock 产物最多 INCONCLUSIVE。

## P3：竞赛执行台（证据驱动 + 独立审计）

- **方法**：借鉴 MIT 许可的 `yohanchen1/MathModelingAgent`（Claim/Obligation/Evidence + 独立 audit）与 `handsomeZR/mathmodel-skill`（10 阶段），**自研实现、不 vendored、不使用禁商用的 jihe520/MathModelAgent**。
- **反幻觉门控**（`lib/project.js`）：每条结论登记 Claim 并绑定证据；**数字冻结**（每个数字须有来源产物 id）、**引用完整性**（每条 cite 须有 sourceId）；证据不足判 **INCONCLUSIVE**，绝不强行 PASS。
- **U2 门禁**：检索/写作需生成前授权；论文交付需生成后采用确认。
- **独立审计**（`lib/eval/project.eval.js`）：独立上下文逐条裁决 Claim，三态输出；mock 证据链最多 INCONCLUSIVE。

> **诚实说明**：P2/P3 目前是离线 mock（流程、门禁、反幻觉规则可验证），产物为模拟。真实执行需你自己部署 bridge 对接 jupyter/检索/编译环境。

## P4：课程表（本地学期时间底座）

课程表是**真实功能模块**，不是方案卡片：它把「什么时候上课、什么时候连续空闲」变成可查询的本地事实，供刷课 / 作业等版块判断排期。

- **周视图**（`public/app.js`）：7 天 × 12 节的网格，课程块按节次跨行着色；单双周按周次表达式过滤；上一周 / 本周 / 下一周切换。
- **能力层**（`lib/timetable.js`）：
  - 学期：`startDate`（第 1 周周一）+ `totalWeeks` + 可选自定义作息（节次时间表）；
  - 周次语法：`1-16` / `1-16单` / `2-16双` / `1,3,5-9`，解析失败**明确报错不猜**；
  - 冲突：同一天 + 节次重叠 + 周次有交集 → 默认拒绝写入（HTTP 409），`force:true` 可强制并标记 `conflict`；
  - 今日：当前课（含剩余分钟）/ 下一节（含倒计时，可跨天）；
  - 空闲窗口：按节次表计算连续空闲段（默认 ≥2 节），用于「摸鱼窗口」。
- **独立自检**（`lib/eval/timetable.eval.js`）：重新解析落盘数据，检查结构、重复 id、冲突、周次越界；三态 `PASS` / `FAIL` / `INCONCLUSIVE`。空课表或未设学期判 **INCONCLUSIVE**，不把「没数据」当「没问题」。
- **批量导入**：JSON `{term, courses}`，`dryRun` 预校验不写盘；有任一错误则整体拒绝（事务式）。
- **ICS 日历通道**（`lib/ics.js`）：导入教务系统/手机日历导出的 `.ics`（WEEKLY 重复规则、COUNT/UNTIL/INTERVAL/BYDAY、行折叠、±10 分钟节次容差），日期按学期换算成周次；导出 `.ics` 可导入手机日历并带**上课前 10 分钟提醒**。**只读文件，不需要账号密码**；不支持的规则（DAILY/MONTHLY、全天事件、EXDATE）明确给出 warning 而不是猜。
- **课程编辑**：点课程块回填表单 →「保存修改」（PUT），不必删除重建。
- **今日摘要与上课提醒**：`digest()` 统一生成文案（侧栏显示「第 N 周 · 今天 X 节 · 下一节 14:00 体育」）；课程表内可开启浏览器通知，**上课前 10 分钟与 1 分钟各提醒一次**，已提醒课次记在 `localStorage`（`moyu_tt_sent`）去重，不会重复打扰。需保持页面打开；不申请定位/麦克风等权限，课表数据不出本机。通知被拒绝时会提示改用导出的 `.ics` 到手机日历。
- **数据位置**：`data/timetable.json`（个人数据，已加入 `.gitignore`），可用 `MOYU_TIMETABLE_FILE` 覆盖；测试用独立临时文件，互不污染。
- **边界（硬编码）**：不登录教务系统、不爬取、不代抢课、不修改学校数据；不提供「自动排课」——课表是事实输入，排期决策仍归用户。

> 示例课表（`POST /api/timetable/demo`）明确标记 `demo=true`，前端提示「示例数据」，可一键清空。

## 目录

```
moyu-agent-workbench/
  server.js               # 零依赖后端 + API（含 /api/agent/*）
  lib/data.js             # v0.2 方案结构化数据
  lib/profile.js          # 档案读写 + 脱敏清洗 + 占位检测
  lib/models.js           # 可替换大模型适配层（10 预设含 mock，OpenAI 兼容）
  lib/agent.js            # agent 执行引擎 v3（契约门禁/digest 审批/异步状态机/planner/预算/升级）
  lib/planner.js          # planner：模型选工具组计划 + 硬校验 + 失败重规划
  lib/verifier.js         # 计划静态校验 + 结果校验
  lib/memory.js           # 本地长期记忆（preference/fact/lesson，关键词检索）
  lib/structured.js       # 结构化输出解析 + 一次修复
  eval/cases.json         # 任务级 eval 用例集（npm run eval）
  eval/run.js             # eval runner（mock 离线断言通过率）
  lib/registry.js         # 统一工具注册表（jev+工作区+skill+专家+MCP）
  lib/market*.js          # 本机目录、权限与依赖、审核、运行时和本机连接器
  public/composer.*       # 一体化输入框交互与样式
  public/market*          # 发现、资源管理、创作与审核
  docs/market.md          # 本机市场使用说明
  lib/loop.js             # 通用 agent loop（ReAct 工具循环）
  lib/workspace-tools.js  # fs/shell/web 工具（jail/密钥拒绝/SSRF 防护）
  lib/skills.js           # skill 发现与 skill.<name> 工具（只注入指令）
  lib/experts.js          # 专家子 agent（白名单/深度上限/委派审批）
  skills/deep-research/   # 内置示例 skill
  lib/jev-tools.js        # jev 回复场景工具集 + 契约校验器（fill-only）
  lib/decider.js          # 可插拔决策器（mock/llm/anyjev）
  lib/course.js           # 刷课能力层（平台识别/进度机/断点/验证码/边界）
  lib/homework.js         # 作业能力层（notebook SOP/脱敏/追溯）
  lib/project.js          # 竞赛能力层（证据驱动/数字冻结/引用完整性）
  lib/timetable.js        # 课程表能力层（学期/周次/冲突/今日/空闲窗口/导入）
  lib/ics.js              # iCalendar 解析与生成（教务系统/日历 .ics 通道）
  lib/eval/course.eval.js # 刷课独立核验（三态/权威进度）
  lib/eval/homework.eval.js # 作业独立核验
  lib/eval/project.eval.js  # 竞赛独立审计（Claim 三态）
  lib/eval/timetable.eval.js # 课程表独立自检（结构/冲突/周次越界）
  config/decider.json     # 决策后端配置
  config/sections/*.yaml  # 版块声明式流程
  tools_python/           # 可选 Python 工具（AnyJev 决策服务）
  public/index.html       # 前端外壳
  public/app.js           # 前端视图与交互（含自动执行面板）
  public/style.css        # 深色主题样式
  data/profile.example.json # 占位模板（入库）；运行时档案为 gitignored 的 profile.local.json
  data/timetable.json     # 个人课表（首次添加课程时生成；默认 gitignore，不提交）
  runs/                   # 运行轨迹与审计日志（默认脱敏 + 保留期清理）
  test/core.test.js       # 核心逻辑单测（extractJson/清洗/门禁/脱敏）
  test/agent-v2.test.js   # agent v2（契约/digest/重试/取消/异步/resume/SSE）
  test/agent-v3.test.js   # agent v3（planner/verifier/预算/修复/低置信/记忆/重规划）
  test/agent-loop.test.js # 通用 agent（loop/jail/gate/skill/专家/SSRF/预算/取消/HTTP）
  test/http.test.js       # HTTP 集成测试（访问控制/审批凭证/方案数据）
  test/p0.test.js         # P0 专项（决策器/两道询问门禁）
  test/p1.test.js         # P1 专项（平台识别/进度机/验证码/核验三态）
  test/p2.test.js         # P2 专项（SOP/脱敏/追溯/U2门禁/核验三态）
  test/p3.test.js         # P3 专项（证据驱动/数字冻结/引用/独立审计）
  test/p4.test.js         # P4 专项（周次解析/冲突/今日/空闲窗口/导入/自检）
  test/p5.test.js         # P5 专项（ICS 解析/重复规则/节次映射/导出回环/事务性）
  docs/方案-v0.2.md        # 三版块方案
  docs/自动执行方案.md      # 模型替换/接口适配/能力范围/异常处理/验收标准
  README.md
```

## 安全说明

### 本地 API 访问控制（防 DNS rebinding / 跨站伪造）
- 默认启用三重防护：**Host 白名单**（仅 `127.0.0.1`/`localhost`/`::1`）、**同源 Origin 校验**（写操作）、**会话 token**（首页注入 `X-Moyu-Token`，所有 API 必带）。恶意网页借 DNS rebinding 指向本地也无法读取对话/触发执行。
- 调试/集成时可设 `MOYU_ALLOW_INSECURE=1 node server.js` 关闭上述校验，启动日志会给出醒目警告。**切勿在联网环境使用此开关。**
- 第三方脚本调用 API 需先 `GET /` 提取 `<meta name="moyu-token">`，并在每次请求带 `X-Moyu-Token` 头。

### 执行引擎安全下限（服务端强制，前端不可绕过）
- **审批绑定动作**：`POST /api/agent/approval` 接受 `actions:[{step,tool,args}]`（服务端计算 `sha256(tool+规范化args)` digest）或旧 `steps`（按默认计划生成 digest）；签发**一次性、60 秒有效、绑定会话**的 token。run 时参数与批准动作不一致（digest 不匹配）会被 gate 拦截。裸 `approvals` 只供进程内 `agent.run` 测试/CLI 使用，HTTP API 不接受。
- **高危强拦**：决策为 `ask_human`（转账/验证码/密码等）时，服务端拒绝一切写入（填入/写剪贴板），即使持有有效审批凭证。
- **副作用工具强制 gate**：即便自定义 plan 把 `jev.fill`/`desktop.writeClipboard` 标为 `gate:false`，服务端也会改回 gate 并要求审批。
- **决策工具禁降级**：决策模型调用失败不再静默转 mock（mock 高危判断仅靠关键词会漏判），而是失败转人工。
- **通用 agent 边界**：工作区路径 jail + 密钥文件拒绝 + `.git` 禁写；`shell.run` 非沙箱，危险模式硬拒绝且环境剥离密钥变量，批准前请看清命令；`web.fetch` 做 SSRF 防护（https only、私网/loopback 拒绝、重定向复检）；skill 指令为不可信文本，不自动执行其脚本；专家白名单强制、嵌套深度 ≤2，含副作用白名单的委派本身需审批。loop 的 answer/每步 thought/observation 落盘默认脱敏，awaiting_approval 的恢复状态含历史原文（本地 0600 + TTL，终态抹除）。
- **不降级**：非决策工具失败也不再降级为 mock——失败即 `failed` 并保留 trace，避免模拟结果冒充 live。重试仅限幂等工具 + 可重试错误（网络/超时/429/5xx）；副作用工具绝不自动重试。

### 数据单一事实源
- 四个版块（含作业母版）的方案数据统一由后端 `lib/data.js` 提供，前端不再硬编码 `HOMEWORK_SECTION`。
- 所有版块的演示计划统一由后端 `/api/plan` 生成，删除了前端同构的 `buildDemoPlan`，杜绝双份逻辑漂移。作业版块计划使用 notebook 命令链，毕设竞赛使用 ommw 命令链。

### 隐私与数据保留
- 凭据字段采用**正向白名单**，只允许 `{ref, env, encrypted:true}`，任何未知字段（含 `token`/`apiKey` 等）保存时一律丢弃，杜绝明文夹带。
- 审计与轨迹**默认脱敏**：对话原文只存 SHA-256 指纹，不落明文；需要完整内容做本地调试时显式设 `MOYU_AUDIT_FULL=1`（自带风险）。侧栏标题仅保留前 24 字预览。
- 运行记录有保留期与上限：默认 7 天 / 最多 100 个 run，可用 `MOYU_RUN_TTL_DAYS`、`MOYU_RUN_MAX` 调整（设为 0 关闭）。
- **课表属个人数据**：含作息、教室与教师，`data/timetable.json` 默认被 `.gitignore` 忽略；课表管理和规划在本机计算。点击「开始识别」会把所选截图发给指定视觉模型，先裁去隐私。
- `data/profile.example.json` 是可分享的占位模板；运行时档案 `data/profile.local.json` 已被 gitignore，不应提交；`pack` 语义上不带出凭据引用清单。
- 本机市场数据在 `data/market.local.json`，未提交的创作草稿在当前浏览器。外部模型、语音识别、网页工具和优惠数据源可能联网；自备 MCP 服务也可能向第三方转发查询。请先核对数据范围与费用。
