---
name: jupyter-lab-report
description: 把课程实验课件（PDF / 截图 / md 讲义 + 数据集，或从 LMS 爬取）复刻成本人可提交的 .ipynb 并出中文 A4 PDF（含学校封面表头）的一条龙，分「准备 → 生产 → 验证 → 交付」四段：材料先行只问缺项、爬 LMS 课件页、读课件、找数据、markdown 章节与代码块交替建 notebook、nbconvert 真跑自检、报错自主修复（≤3 轮）、audit 落 manifest 硬门禁、无头浏览器打印 PDF、人在第一道门抽查 PDF、按档案命名交付、第二道门确认后上传到 LMS 作业单元（默认 dry-run、提交后回读校验）。署名与各类目录不写死在流程里，统一由 profile.json 提供，LMS 凭据单独存 lms-credentials.json；缺字段必须先询问用户。Use when the user hands over course lab courseware/PDF and asks to 复刻该 pdf 的流程 / 创建一个 NNNN.ipynb / 调用合适的 csv / 重命名为学号-姓名-实验名称 / 把 ipynb 生成为 pdf / 按这份课件做实验报告 / 爬取 LMS 课件 / 加实验报告封面 / 把报告上传到 LMS 作业, or in English: reproduce a Jupyter notebook from lab handouts (or a crawled LMS page), export a Chinese PDF with a school cover, and upload the finished files to the LMS assignment after confirmation.
---

# jupyter-lab-report — 课件 → ipynb → PDF → 提交

流程与机器无关；「谁交付、课件在哪、成果放哪、用哪个解释器、用什么打印 PDF、LMS 账号」全部来自
环境档案 `profile.json` 与凭据文件 `lms-credentials.json`。交付物固定三件：**真跑过的** `.ipynb` +
同名 A4 `.pdf`（第一页是学校封面）+ notebook 依赖的 `data/`。中间 HTML、构建脚本是临时件，出完 PDF 就删。

**该不该开这个技能**：输入是"课件/讲义/LMS 实验手册"、输出是"我自己的 notebook 报告"，就是它。
纯数据分析、随手画图（不交报告）不算；要交 md + 终端截图的走终端截图类技能。

所有命令都在本技能目录下执行（`<skill>` 指本 SKILL.md 所在目录），脚本是纯 CLI，任何 agent 都能驱动。

## 四段总览

| 段 | 谁做什么 | 产出 | 人的位置 |
|---|---|---|---|
| **一、准备** | 用户给材料（作业文档/数据/网址）；AI **只问缺的**（实验名、特殊要求、地址） | 档案 + 凭据 + 本次问询落盘 | 答问 |
| **二、生产** | 爬/读课件 → 建 notebook → **行宽自检** → 真跑 → 对数；**报错自主修复 ≤3 轮** | `draft.ipynb` + audit PASS 记录（manifest） | 不用管，错了会自己查 |
| **三、验证** | `audit --record` 落门禁 → 出 PDF → 汇总摘要 | `runs/<course>/<exp>.json` + PDF | **第一道门**：抽查 PDF「是否合格」→ `gate set --pdf-checked` |
| **四、交付** | 命名搬移 → dry-run → `--yes` 提交 → 回读校验 → 清临时件 | 交付目录三件套 + LMS 提交记录 | **第二道门**：确认「是否提交、提交哪些」 |

分工原则：**代码尽量多做 → Agent 做关键验证 → 人只做最终确认**。

```bash
python <skill>/scripts/nbkit.py doctor      # 第一次用先体检：依赖 / 中文字体 / 浏览器 / 档案 / 凭据
python <skill>/scripts/nbkit.py check       # 摊开本次要用的路径
```

## 部署（刚拿到技能包时先做这节；已装好直接进第一段）

1. **验完整**：`SKILL.md`、`scripts/nbkit.py`、`scripts/lms_client.py`、`scripts/crawl_lms.py`、
   `scripts/upload_lms.py`、`assets/表头.docx`、`references/`、`requirements.txt`、`profile.example.json`
   缺一不可。缺件就让对方跑 `python scripts/nbkit.py pack` 重发完整 zip。
2. **放对位置**：整个目录放进当前 agent 的技能目录（Qoder `~/.agents/skills/`、
   Claude Code `~/.claude/skills/`、Codex `~/.codex/skills/`）。目录名即技能名，与 frontmatter 的
   `name` 保持一致（默认 `jupyter-lab-report`）。
3. **装依赖 + 体检**：`python -m pip install -r <skill>/requirements.txt`，再跑 `doctor`，按输出补齐
   中文字体 / 浏览器缺项。
4. **建档**：进第一段问初始化信息。**不要向对方要源机器的 profile.json 或 lms-credentials.json**——
   署名、目录、LMS 账号每人一份。

---

## 一、准备：材料先行，只问缺的

### 1.1 用户给什么就先用什么

用户开任务时可能已经附带：**作业文档**（PDF / 截图 / md）、**数据集**、**LMS 网址**（课件页 / 作业页）。
有什么用什么——给了材料就不要重复问地址，给了网址就不要让用户再传文件。只在缺的时候问。

### 1.2 每次实验：问缺的几项（都不写进档案，落 `runs/<course>/last_asks.json`）

| # | 问什么 | 说明 |
|---|---|---|
| 1 | **实验名字** | 留空就自动取爬下来的课件页标题；不要自己编 |
| 2 | **本次特殊要求** | 可写"没有"；**先 `asks get` 取上次值预填**，问"还是上次那套吗" |
| 3 | **爬取地址** | 有材料就不问；没有就不爬，用输出目录 `courseware/` 里已有的 |
| 4 | **数据地址** | 有材料就不问；课件点名的数据集放哪（绝对路径，可多个） |
| 5 | **作业上传地址**（可选） | 给了就记下来（`asks set --upload-url`），交付段自动复用，不再问 |
| 6 | **水印**（仅档案 `mode=ask` 时） | 这次加不加水印、什么文字；always/never 不问 |

```bash
python <skill>/scripts/nbkit.py asks get --course ml-lab     # 看上次问了什么（预填用）
python <skill>/scripts/nbkit.py asks set --course ml-lab \
    --special "变量名加姓名全拼" --upload-url http://lms/courses/207/assignments/2311
```

### 1.3 第一次：初始化档案（只问这一次）

开头说明**"这是初始化信息，只问这一次"**，按顺序一次问全：

| # | 字段 | 题面 | 必填 |
|---|---|---|---|
| 1 | `student.id` | 署名编号（学号，交付文件名用） | 是 |
| 2 | `student.name` | 姓名（文件名与封面用） | 是 |
| 3 | `courses.<k>.label` | 课程名字（封面"课程名称"、条目显示名，**同时用作 key**） | 是 |
| 4 | `courses.<k>.output_dir` | 成果输出目录（ipynb / pdf / data） | 是 |
| 5 | `courses.<k>.python` | 执行 notebook 的 Python 解释器 | 是 |
| 6 | `courses.<k>.note` | 备注（可空） | 否 |
| 7 | `tools.print_pdf.watermark.mode` | 水印偏好 `ask`/`always`/`never`（文字一并问） | 是 |
| 8 | LMS 账号 + 密码 | 爬课件/交作业用；**写凭据文件，不进档案** | 要爬/要交时 |

```bash
python <skill>/scripts/nbkit.py init --student-id 20240001 --student-name "Zhang San" \
    --course "大数据实验" --output-dir ~/work/ml --python "$(which python3)" \
    --note "..." --watermark-mode ask --set-default
# LMS 账号密码单独写（只落 lms-credentials.json，不打印、不进档案）
python <skill>/scripts/nbkit.py init --course "大数据实验" --lms-user ... --lms-pass ...
```

**不要问的**：日期（自动用今天填封面）、课件 md 放哪（默认 `<output_dir>/courseware/`）、
`deliver_pattern`/`kernel`/浏览器路径（有默认值或自动探测）。

三条红线：不拿同名/相邻目录当兜底；不自己造数据；`check` 报"目录不存在"时先跟用户核一句再用。

---

## 二、生产：爬 → 建 → 跑 → 对数

### 2.1 爬课件（给了地址才做）

```bash
python <skill>/scripts/nbkit.py crawl http://10.30.0.135/courses/194/assignments/2179 --course ml-lab
python <skill>/scripts/nbkit.py crawl --batch 2181 2184 8603 8606 --course ml-lab
```

- 课程号：单 URL 从 URL 解析并自动落盘 `courses.<k>.lms.course_id`；`--batch` 直接用这个值拼 URL。
- md 落 `<output_dir>/courseware/`；**md 文件名 = 页面标题 = 实验名**，deliver 与封面直接用。
- 爬完先读 md 确认内容全（标题、步骤、代码块都在）；缺页/截断再补爬或问用户。

### 2.2 封面（第一个单元格）

```bash
python <skill>/scripts/nbkit.py cover "<实验名>" --course ml-lab --json   # 输出 cells.json 可用的单元格
```

输出**作为 notebook 的第一个 md 单元格**。封面来自 `assets/表头.docx` 的复刻：动态填实验名称、
学生姓名（档案）、课程名称（`cover.course_name` 或 label）、完成时间（今天）；实验室/院系/专业/年级
沿用模板——**要改去改模板 docx，不要写死在脚本里**。

### 2.3 三要素齐了才动手

| 要素 | 从哪拿 | 说明 |
|---|---|---|
| 课件 | 爬下来的 md / 本次课件目录 | 决定单元格序列，是唯一的"标准答案" |
| 数据 | 第 1 段问到的数据地址 | 按课件里的相对路径（如 `./data/xxx.csv`）找；找到后**拷进 `<output_dir>/data/`** |
| 课程归属 | `default_course` / 用户话里的课程名 | 用户只说"复刻课件流程"时先确认是哪门课 |

数据按文件名找不到，**问一句实际路径**，不要造数据、不要拿别的数据集凑。课件里的内网地址本机不可达
时先问；同意后才就地取材派生，并在报告里注明换了数据源。

### 2.4 读课件：把单元格序列抄准

- md 讲义直接读文本；课件 PDF 大多是**渲染出来的 notebook 导出**，`In [n]:` / `Out[n]:` 就是单元格边界，
  逐页看图（单次 ≤20 页）。
- 两类坑：**讲义型 PDF 常是纯图片、没有文字层**（只能看渲染图）；**代码行会被页宽截断**，被截的部分
  靠上下文补全，补不出来就问，别猜一个值塞进报告。
- 课件里 `import` 了但正文没用到的库，**保持不用**。复刻流程 ≠ 补全流程。

### 2.5 建 notebook：封面 + markdown 章节 + 代码块交替

不要把所有代码堆进几个大单元格——notebook 要转 PDF 交上去，读起来得像一份报告。
写成 `cells.json` 用 `build` 生成，别手搓 ipynb JSON：

```json
{"cells": [
  {"type": "md",   "source": "<第 2.2 节生成的封面 HTML>"},
  {"type": "md",   "source": "## 一、导包"},
  {"type": "code", "source": "import pandas as pd"},
  {"type": "code", "source": "df = pd.read_csv('./data/churn.csv')\ndf"}
]}
```

```bash
python <skill>/scripts/nbkit.py build cells.json draft.ipynb --course ml-lab
python <skill>/scripts/nbkit.py fonts --cell          # 中文字体设置代码，粘进导包那一格
```

排版约定（决定 PDF 好不好看）：

- 章节用中文数字编号（`## 一、`、`### 3.1`），标题沿用课件小标题。
- **硬规范：代码单元格单行 ≤ 80 显示列**（中文/全角标点算 2 列，tab 算 4 列）。超了转 A4
  PDF 会被页宽折行，长表达式还会**右侧截断**，报告直接不合格。第 2.6 节用 `lint` 查、
  `audit` 会复核；不合格就先改再往下走。
- **只许重构换行，不许强行截断**：不删代码、不把长字符串截一半、不加 `…`/`# 省略`、不合并成
  一行糊过去。内容和执行结果必须一字不差——打印链路本身不裁剪（超宽行只会断行），但断行已经
  破坏排版，所以要改的是源码，不是输出。
- 改法：用**括号续行**（Python 隐式拼接），别用反斜杠；长字符串拆成相邻字面量、
  长参数每行一个、链式调用在 `.` 前断行。例：

  ```python
  df = pd.read_csv(
      "./data/telco-churn.csv",
      dtype={"customerID": "string"},
  )
  label = (
      "这段说明很长，拆成相邻字面量就不会超过页宽，"
      "打印时也不会被截断。"
  )
  ```
- **markdown 别写大段描述**：每格不超过两句、尽量一行大白话，只说这步做什么。注释只给关键代码加一句
  功能描述；**不写**"等价于…""手册为内网路径、本地用 data/""某 API 已移除"这类适配说明。
- **课件里每段代码上方的中文注释原样保留**。
- 课件 `print(...)` 的地方保留 `print`；裸表达式（`df.head()`）**别加 print**。
- 画图前必设中文字体（用 `fonts --cell` 的输出），否则图题全是方框。
- 结尾自己加一节 `## 结果分析`：3 条左右，讲清指标怎么看、和业务怎么对上。
- **备注与本次特殊要求**在这里落实（变量改名、加小节等），做完在汇报里提一句"备注已落实：…"。

### 2.6 行宽自检 + 执行 + 截断长输出

```bash
python <skill>/scripts/nbkit.py lint draft.ipynb              # 单行 ≤80 显示列
python <skill>/scripts/nbkit.py run draft.ipynb --course ml-lab --timeout 900
python <skill>/scripts/nbkit.py trim draft.ipynb
```

`lint` 是静态检查，**跑之前先跑**（改了 `cells.json` 重建比跑完再改便宜）：逐条列出
`[cell 3 第 12 行] 96 列`，有超宽行时退出码 1。它**只报告、不改文件**；改法只有重构换行
（删内容/截字符串/加省略号一律不行）。列出 `--max-line N` 可临时换阈值；
阈值默认 80，档案 `tools.notebook.max_code_line` 可长期覆盖（40–200 才认）。

`run` 会为档案里那个解释器临时注册内核再执行——只换跑 nbconvert 的 python 并不会换 notebook 用的
内核，多环境机器上这会静默跑错环境。`trim` 只截输出不碰代码：超过 60 行的文本输出中间省略留标记，
`show(50)` 这类课件点名的短输出原样保留。

### 2.7 报错自处理：先自查，最多 3 轮，红线不破

跑挂/audit 报错时**不要立刻回来问人**，按这个循环自己修：

1. 查 `references/troubleshooting.md`——本技能自带排错记忆（现象 → 根因 → 解法），先命中已知问题。
2. 没命中就**诊断 → 修 → 重跑**，每轮只改一处，最多 **3 轮**。
3. 修复成功后在汇报里记一句「已自修复：…」，并用 `audit --record --fix "…"` 落进 manifest。
4. 3 轮还修不动，或触到下面红线，才停下来问人（说清现象、已试过什么）。

**红线（自主修复也不能碰）**：不造数据/不伪造输出；不擅自 `pip install`（先问）；不猜路径
（找不到就问）；不为了过 audit 去改业务代码语义；不跳过 audit 直接出 PDF。

---

## 三、验证：机器门禁 + 第一道门

### 3.1 audit 对数并记录门禁

```bash
python <skill>/scripts/nbkit.py audit draft.ipynb --course ml-lab --exp "实验四-逻辑回归" --record
```

- 打印每个代码单元格的结论性输出、图片数、报错；"表达式单元格没有任何输出"直接判失败——
  **空输出的 notebook 不算交付**。
- 同一行还会复核**排版硬规范**（单行 ≤80 显示列）：默认只列出 `超宽行: N` 与 cell/行号，
  加 `--strict-lines` 则 audit 本身按失败处理。**只要记录里 N>0，`pdf` 与 `deliver` 就会被门禁拒绝**，
  所以交付前必须是 0 超宽行；对着列表改完记得重跑 `run` 与 `audit --record`（改过文件，
  旧 PASS 会因 sha256 不一致失效）。
- `--record` 把 PASS 写进 `runs/<course>/<exp>.json`（绑定源文件 sha256）；FAIL 会先清空旧记录再抛错。
- 拿输出和课件的 `Out[n]` 逐项比：样本数、缺失值数、准确率、分类报告。**总数对得上、个别指标差在
  小数点后两位**通常是随机种子下的行差异；核对总样本与正类样本数一致即可，别为此反推凑数的 `random_state`。
- 结论段数字一律按**实测值**写，抄课件数字会在答辩时对不上。

### 3.2 出 PDF（门禁会校验 audit 记录、sha256 与行宽）

```bash
python <skill>/scripts/nbkit.py pdf draft.ipynb --course ml-lab --exp "实验四-逻辑回归"
```

门禁三连：audit PASS、源文件 sha256 未变、**最后一次 audit 记录里 0 行超宽**。第三条是为了
"保证 PDF 不被页宽截断"——有超宽行就先去 `lint` 改行、重跑 `audit --record`，再来出 PDF。

PDF 走无头浏览器而不是 LaTeX：notebook 里的中文过 LaTeX 容易丢字形；浏览器链路出的是 Skia/PDF，
中文、封面和图都稳。Chrome 优先，档案没记录时自动探测 Chrome/Edge。

水印按档案 `tools.print_pdf.watermark`：`always` 一直加、`never` 一直不加、`ask` 每次显式传
`--watermark [文字]` / `--no-watermark`（裸 `--watermark` 用默认"学号 姓名"）。

出完会打印 PDF 路径、页数、KB 数，并提示"人抽查后落门禁"。

### 3.3 第一道门：人抽查 PDF「是否合格」

把摘要给用户，让他看 PDF 的**封面页、图表页、末页**：封面字段齐全、中文没变方框、图没被切一半、
加水印时每页可见不遮正文。直接把绝对路径给他（或 `upload --open` 时由工具打开待传 PDF）。

用户说合格后落盘（这是后面 upload 的机器门禁依据）：

```bash
python <skill>/scripts/nbkit.py gate set --course ml-lab --exp "实验四-逻辑回归" --pdf-checked
python <skill>/scripts/nbkit.py gate show --course ml-lab --exp "实验四-逻辑回归"   # 复核状态
```

不合格就改 notebook 重跑 `run → audit --record → pdf`（重新出的 PDF 会重置抽查标记，必须重新看）。

`df.head()` 这类宽表打印时带横向滚动条、右侧列被截，与课件原 PDF 一致，不用修。

---

## 四、交付：命名 → 第二道门 → 提交 → 收尾

### 4.1 命名并搬进输出目录

```bash
python <skill>/scripts/nbkit.py deliver draft.ipynb "实验四-逻辑回归" --course ml-lab
```

- 实验名取课件文件名/爬虫页面标题，别自己发挥；`deliver` 用档案 `deliver_pattern` 拼名
  （默认 `{id}-{name}-{exp}`）。目标已存在时**不覆盖**，要替换显式加 `--force`。
- 同名的 `.pdf` / `.html` 兄弟文件会**一起搬走并改名**（验证段先出 PDF、这里再命名的前提）；
  跨盘时自动回退复制+删除并校验大小。
- 门禁：必须已有 audit PASS 且源 notebook 未被改过。

### 4.2 第二道门：问「是否提交、提交哪些文件」

**每次上传都要问**，不要拿档案的旧值直接提交：

1. 展示交付物（绝对路径、页数、大小、audit 摘要 → `gate show` 一并给出）。
2. 问：「要不要交到 LMS？这次交哪些：只传 PDF / PDF+ipynb 都传？」（档案 `upload.files` 只作预填建议）
3. 用户确认后才继续；不交就到此为止。

### 4.3 dry-run → 第二次确认 → `--yes` → 回读

```bash
# 第一次：只出计划（默认 dry-run）
python <skill>/scripts/nbkit.py upload "http://10.30.0.135/courses/207/assignments/2311" \
    --course "大数据实验" --exp "实验一-Spark-WordCount实验" --files pdf
# 用户看过计划并确认后：
python <skill>/scripts/nbkit.py upload --course "大数据实验" --exp "实验一-Spark-WordCount实验" \
    --files pdf --yes          # URL 可省：manifest / 上次问询记忆里已有
```

- **目标只看 URL**：从 `/courses/<课程号>/assignments/<作业号>` 解析，不硬编码；`--course` 只决定档案
  条目、输出目录和凭据。dry-run 里核对作业标题，防止传错单元。
- **只支持 `online_upload` 作业**；`external_tool` / `online_text_entry` 直接拒绝。
- **扩展名白名单**：计划里列出"上传/跳过"及原因；全被过滤就中止，不静默丢文件。
- **已有提交**：展示 submitted_at / attempt / 附件；不加 `--force` 不重交。
- **恢复**：上传成功但拿不到 file id 时按"最近同名同大小文件"兜底；仍不行就到 LMS 文件列表确认 id，
  用 `--file-id <id>` 直接提交已上传文件。
- 提交后回读 `/api/v1/courses/<c>/assignments/<a>/submissions/self` 校验 workflow_state、submitted_at、
  attempt、附件；**LMS 才是事实源**。本地只写不含凭据的元数据日志（`logs/upload.jsonl`，
  dryrun / refuse / submit / verify 四类事件，只记文件名，不记账号、cookie、token）。
- 不打印密码、cookie、CSRF；失败时区分"提交前失败可安全重试"和"提交后校验失败先回读，不要直接重试"。

### 4.4 收尾

```bash
python <skill>/scripts/nbkit.py clean cells.json draft.html   # 临时件
python <skill>/scripts/nbkit.py clean --logs                  # 需要时清上传日志（--all 清整个 logs/）
```

交付目录最后只留：`.ipynb` + `.pdf` + `data/` + `courseware/`。

---

## 五、汇报模板

1. 一句结论 + 成果清单（`.ipynb` / `.pdf` / `data/`，绝对路径，附页数和大小）。
2. 复刻到什么程度：单元格数、markdown/代码配比、执行 0 报错、图几张、封面已含。
3. 与课件的差异**只说一处**：数字为什么不同、或哪一步被页宽截断。
4. 本次备注是否落实（可空就没这条）；水印添加情况（一句）。
5. 自修复（有就一句）：「已自修复：… 共 N 轮」。
6. 上传情况（只在本次上传时）：作业标题、提交时间、attempt、附件名；dry-run 没提交就说"计划已出、未提交"。
7. 结尾给选项：要不要换目录、改实验名、加调参那一节。

别写成事故报告，也别把同一个数据差异解释两遍。

## 附：移植与排错

- **一键分享包**：`python <skill>/scripts/nbkit.py pack` 在技能目录旁出 `jupyter-lab-report-share.zip`，
  自动排除 `profile.json`、`lms-credentials.json`、`output/`、`runs/`、`logs/` 与缓存。
- **换机器**：`doctor` 一次看全依赖 / 中文字体 / 浏览器 / 档案 / 凭据文件。
- **换 agent**：脚本是纯 CLI + 纯 Python API，不依赖任何 agent 专有工具；SKILL.md 用的是
  Claude Code / Qoder 的 skill 约定，Codex / Cursor 直接放技能目录或指向本文件。
- **封面怎么改**：改 `assets/表头.docx`，`cover` 命令读它复刻；docx 里的学生姓名/课程名称/完成时间
  会被参数覆盖，实验室/院系/专业/年级以 docx 为准。
- **凭据与日志**：见 `references/lms-credentials-and-logs.md`（凭据文件格式、迁移、日志字段与轮转、
  子进程环境变量契约、pack 排除清单）。
- **环境变量**：`NBKIT_PROFILE`（档案路径）、`NBKIT_CRED_FILE`（凭据路径）、`NBKIT_STATE_DIR`（manifest 根）、
  `NBKIT_LOG_DIR`（日志根）、`NBKIT_GATE=off`（**仅迁移旧项目**时跳过门禁，会打印警告）。
- **课件形态不是 notebook 导出**（终端截图 / 纯文字步骤）见 `references/course-branch-example.md`；
  询问话术见 `references/ask-user-checklist.md`；打印与字体细节见 `references/pdf-and-fonts.md`。
- **依赖**：`pip install -r requirements.txt`（nbformat / nbconvert / jupyter-client / ipykernel / requests；
  matplotlib 与 pypdf 可选）。
