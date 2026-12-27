# 摸鱼Agent工作台

本地 Web UI + Agent 运行时：把**课程表**与**刷课 / 作业 / 毕设竞赛**四类学生事务放进同一个工作台。
零依赖 Node 后端 + 原生前端，可替换大模型，默认离线 mock；所有自动化都保留人工门禁。

## 快速开始

```bash
cd moyu-agent-workbench
npm start           # 在浏览器中打开 http://127.0.0.1:3080
npm test            # 运行 Node 回归测试（零依赖）
```

首页默认是**本地模拟**，用于测试工作流。点聊天页左上角的模型名称可改用本地 Ollama 或其他已配置的模型。`Ctrl/⌘ + K` 搜索历史会话，`Alt + N` 新建会话。详见[工作台使用说明](moyu-agent-workbench/README.md#页面)。

## 现在能做什么

- **课程表**：7 天 × 节次的周视图，单双周、时间冲突检测、当前/下一节课、连续空闲窗口；支持 ICS 日历导入导出、今日摘要与上课提醒。
- **刷课执行台**：平台识别、进度机、断点续跑、验证码转人工；只推进度、不改成绩、不产证书。
- **作业执行台**：notebook 九步 SOP、占位与隐私检查、结论与输出可追溯。
- **毕设 / 竞赛**：Claim / 证据驱动、数字冻结、引用完整性、独立审计。
- **学习通课程**：本地管理自己录入/导入的课程与作业（截止提醒统计、状态与分数、JSON 导入导出、打开官方课程页）；不接收账号密码/cookie，不登录、不抓取学习通，不自动刷课/答题/提交作业，提交由本人操作。
- **找羊毛**：只读巡查 V2EX 优惠信息、爱Q生活网、什么值得买全部好价；关注关键词命中优先、新鲜度过滤、同款去重、价值打分限额展示。源被验证码/风控拦截时明确报 blocked，绝不把抓取失败说成「没有好价」；不登录、不下单、不领券。
- **可替换模型**：10 个模型预设（混元 / 智谱 / 硅基流动 / 火山方舟 / 通义 / DeepSeek / Kimi / Ollama / 自定义 / mock）。
- **本地安全**：Host 白名单 + Origin 校验 + 会话 token；凭据只存引用，个人课表默认不入库。

## 文档与入口

| 位置 | 内容 |
|---|---|
| [`moyu-agent-workbench/`](moyu-agent-workbench/) | 工作台源码、运行说明、API 与能力边界 |
| [`designs/摸鱼Agent-四版块落地-harness-design-v2.md`](designs/摸鱼Agent-四版块落地-harness-design-v2.md) | 四版块落地架构设计（选型 / 门禁 / evaluator / 来源附录） |
| [ATTRIBUTION.md](ATTRIBUTION.md) | 开源来源、许可、快照日期与 vendoring 状态 |

> **仓库结构**：根目录保留 `jupyter-lab-report` 技能母版，`moyu-agent-workbench/` 是本地 Web 工作台；两者共享门禁与脱敏原则，但入口和运行方式不同。
> 下方保留母版「作业 notebook 工作流」的完整文档——工作台是与其并列的新增目录，不改动母版的 `SKILL.md`、脚本与档案结构。

---

## jupyter-lab-report

用于处理繁琐的实验报告的一个工作流 — 把课程实验课件（PDF / 截图 / md 讲义 + 数据集，或从 LMS 爬取）复刻成
**自己真跑过的 `.ipynb`**，并导出**中文不乱码、带学校封面表头的 A4 PDF**，交付文件名按档案里的规则自动署名；
需要时再把交付物**上传到 LMS 对应作业单元**（默认 dry-run、二次确认、提交后回读校验）。

脚本是纯 CLI + 纯 Python，不依赖任何特定 agent；`nbkit.py pack` 一键打成纯净分享包（自动排除档案、个人成果与缓存）。

Turn course lab handouts (PDF / screenshots / markdown, or crawled LMS pages, plus datasets) into
**your own executed Jupyter notebook** and a **Chinese-safe A4 PDF with the school cover page**,
with a fixed naming convention for submission — and optionally upload the deliverables to the
corresponding LMS assignment after explicit confirmation.

The workflow is machine-independent. Everything that *is* machine-specific — who is submitting,
where the courseware lives, where deliverables go, which Python interpreter runs the notebook,
which browser prints the PDF, the LMS account — lives in a `profile.json`. When a field is missing
the tooling refuses to guess: it prints a standard question list so the agent asks you, then records
the answer.

### Why this exists

Reproducing a lab handout is mostly bookkeeping, and the failure modes are boring but expensive:

- **The notebook was never really run.** `nbconvert --execute` output is the only proof; empty
  output cells get flagged as failures by `audit`.
- **Silent wrong-environment execution.** `nbconvert --execute` resolves a *kernelspec name*, not an
  interpreter. Swapping the Python that launches nbconvert does not swap the kernel. `run` registers
  a temporary kernelspec for the interpreter in your profile, so the notebook really runs there.
- **Chinese text turns into boxes in the PDF.** LaTeX routes drop CJK glyphs; this prints through
  headless Chrome/Edge (Skia PDF) with a print stylesheet instead.
- **The cover page is a template, not a one-off.** `assets/表头.docx` is the cover master: dynamic
  fields (实验名称 / 学生姓名 / 课程名称 / 完成时间) are filled per run, fixed fields
  (实验室 / 院系 / 专业 / 年级) are read straight from the template.
- **Long outputs blow up the PDF.** `trim` truncates text outputs over 60 lines / 2000 chars with an
  omission marker, so pagination stays sane while `show(50)`-style handout outputs survive intact.
- **Long code lines get clipped on A4.** A single line has at most ~86–90 ASCII columns of printable
  width (CJK counts double). Anything longer wraps, and long tokens are cut off at the right edge.
  `lint` enforces ≤80 display columns per code line; `audit` records the over-wide count and
  `pdf` / `deliver` are refused until it is 0 (`--strict-lines` makes audit itself fail). The fix is
  always **rewrapping** (parenthesised continuations, adjacent string literals) — never truncating
  code, cutting strings or inserting ellipses, and the print CSS never clips content.
- **Hard-coded paths rot.** Nothing in `SKILL.md` or `nbkit.py` contains an absolute path or a
  personal identifier.

### Install

```bash
git clone <your-fork-url> && cd jupyter-lab-report
pip install -r requirements.txt
python scripts/nbkit.py doctor
```

`doctor` reports: interpreter, `nbformat` / `nbconvert` / `jupyter_client` / `matplotlib`,
available CJK fonts, a usable headless browser, and profile status.

Then drop the folder into your agent's skills directory (see [Agent integration](#agent-integration))
and fill the profile once. First run asks the initialization items (初始化信息，只问这一次，写进档案):
学号 → 姓名 → 课程名字（同时用作条目 key）→ 输出目录 → Python 解释器 → 备注（可空）→ 水印偏好;
LMS 账号密码单独问、只写凭据文件:

```bash
python scripts/nbkit.py init \
  --student-id 20240001 --student-name "Zhang San" \
  --course "大数据实验" --output-dir ~/work/ml \
  --python "$(which python3)" --note "..." --watermark-mode ask --set-default
python scripts/nbkit.py init --course "大数据实验" --lms-user ... --lms-pass ...
```

**Share with classmates (AI-assisted install):** run `python scripts/nbkit.py pack` and send the
zip. The recipient hands it to their agent — "按 SKILL.md 部署这个技能" — and the agent follows the
部署 section of `SKILL.md`: verify completeness, place the folder in the skills directory, install
dependencies, run `doctor`, then ask the recipient the initialization questions. Everyone
fills their own profile and credential file; never send anyone yours.

### Quickstart

四段式：**准备 → 生产 → 验证 → 交付**。机器门禁串在中间：`audit --record` 是 `pdf` 与 `deliver` 的前提，
人抽查 PDF（`gate set --pdf-checked`）是 `upload` 的前提。

```bash
# 一、准备
python scripts/nbkit.py check "大数据实验"                      # 摊开本次要用的路径
python scripts/nbkit.py asks get --course "大数据实验"           # 上次的特殊要求（预填用）
python scripts/nbkit.py crawl <LMS-url> --course "大数据实验"    # 可选：爬课件（落 输出目录/courseware/）
python scripts/nbkit.py cover "实验四-逻辑回归" --course "大数据实验" --json   # 封面 = 第一个 md 格

# 二、生产
python scripts/nbkit.py build cells.json draft.ipynb --course "大数据实验"
python scripts/nbkit.py lint  draft.ipynb                      # 代码单行 ≤80 显示列（防 PDF 折行）
python scripts/nbkit.py run   draft.ipynb --course "大数据实验" --timeout 900
python scripts/nbkit.py trim  draft.ipynb

# 三、验证
python scripts/nbkit.py audit draft.ipynb --course "大数据实验" --exp "实验四-逻辑回归" --record
python scripts/nbkit.py pdf   draft.ipynb --course "大数据实验" --exp "实验四-逻辑回归"
# 人看 PDF 首页/图页/末页，确认合格后落第一道门
python scripts/nbkit.py gate set --course "大数据实验" --exp "实验四-逻辑回归" --pdf-checked

# 四、交付
python scripts/nbkit.py deliver draft.ipynb "实验四-逻辑回归" --course "大数据实验"
python scripts/nbkit.py upload <assignment-url> --course "大数据实验" \
    --exp "实验四-逻辑回归" --files pdf                # dry-run：只出计划
python scripts/nbkit.py upload --course "大数据实验" \
    --exp "实验四-逻辑回归" --files pdf --yes          # 二次确认后提交（URL 可省）
python scripts/nbkit.py clean --logs                   # 需要时清上传日志
python scripts/nbkit.py pack                           # 打成分享 zip（排除档案/凭据/运行态/日志）
```

`upload` 默认永远是 dry-run：打印作业标题、URL、待传文件、现有提交和按扩展名过滤后的
“上传/跳过”清单；只有 `--yes` 才提交，已有提交还需 `--force`。目标课程/作业只从 URL 解析，
不硬编码课程号。如果文件已经传到 Canvas、只差提交，可用 `--file-id <id>` 恢复，避免重复上传。

门禁被拒时不要绕过：它挡住的是"没真跑过 / 改了没重审 / 没人看过 PDF"这三种交付事故。
迁移旧项目确需跳过时用 `NBKIT_GATE=off`（会打印警告，且不写 manifest）。

`cells.json` is a flat cell list, which keeps the model out of ipynb JSON entirely:

```json
{"cells": [
  {"type": "md",   "source": "<cover HTML from nbkit.py cover>"},
  {"type": "md",   "source": "## 1. Imports"},
  {"type": "code", "source": "import pandas as pd"}
]}
```

### What gets asked, and when

**第一次（初始化，只问这一次）：** 学号、姓名、课程名字（同时用作条目 key）、输出目录、Python 解释器、
备注（可空）、水印偏好 → 写进档案。**LMS 账号密码单独问，写 `lms-credentials.json`，不进档案。**

**每次实验（只问缺的，都不写档案）：** 实验名字（留空自动取课件页标题）、本次特殊要求（预填上次值）、
爬取地址（已给材料就不问）、数据地址（已给数据就不问）、可选作业上传地址（记下来交付段复用）。
日期自动用今天填封面、课件 md 自动落 `输出目录/courseware/`——这些都不问。

**每次上传前（每次都问，档案只作预填）：** 交不交？交哪些（只传 PDF / PDF+ipynb）？
`--files pdf|both` 显式选择；`courses.<k>.upload.files` 只是预填建议，不代替询问。

**报错时：** 先查 `references/troubleshooting.md`，诊断→修→重跑，**最多 3 轮自主修复**；
红线是不造数据、不擅自装包、不猜路径；修不动才带"现象 + 已试过什么"问人。

### The profile

The profile lives inside the skill package at `<skill>/profile.json` (path relative to the skill
directory; `$NBKIT_PROFILE` can point elsewhere as an override). It travels with the skill — when
you copy or upgrade the skill folder, take `profile.json` **and `lms-credentials.json`** along.
**Never hand either to anyone**: to share the skill, run `nbkit.py pack`, which excludes the
profile, the credential file, `runs/`, `logs/` and caches automatically.

| Field | Meaning | Asked if missing |
| --- | --- | --- |
| `student.id`, `student.name` | signature used in deliverable filenames and the cover | yes (first run) |
| `student.name_pinyin` | full-name pinyin, for note requests like variable renaming | on demand |
| `deliver_pattern` | filename template, default `{id}-{name}-{exp}` | no (default) |
| `default_course` | which entry to use when not specified | yes (first run) |
| `courses.<k>` | entry key — same value as the course name, asked once | yes (first run) |
| `courses.<k>.label` | course display name (cover 课程名称 fallback) | no (defaults to the key) |
| `courses.<k>.note` | course-level note (optional) | no |
| `courses.<k>.output_dir` | where ipynb / pdf / `data/` are written; `courseware/` is created under it | yes (first run) |
| `courses.<k>.python` | interpreter that must run the notebook | yes (first run) |
| `courses.<k>.lms.base` | LMS base URL | yes (first crawl/upload) |
| `courses.<k>.lms.cred_file` | reference to the credential file (never the password itself) | written by `init` |
| `courses.<k>.lms.course_id` | LMS course number; set automatically after one single-URL crawl, needed for `--batch` | auto / on demand |
| `courses.<k>.upload.files` | `pdf` / `both`: **prefill suggestion** for "which files to upload" | first upload |
| `courses.<k>.cover.course_name` | cover 课程名称 (falls back to `label`) | no |
| `courses.<k>.kernel`, `display_name` | kernelspec written into the notebook | no (default) |
| `tools.print_pdf.path` | Chrome/Edge binary for headless printing | no (auto-detected) |
| `tools.notebook.max_code_line` | max display columns per code line (40–200), default **80**; CJK counts 2 | no (default) |

Credentials live in `<skill>/lms-credentials.json` (`$NBKIT_CRED_FILE` overrides; chmod 600 on POSIX):

```json
{"courses": {"大数据实验": {"username": "...", "password": "..."}}}
```

Old profiles that still keep `lms.username` / `lms.password` inline: run
`python scripts/nbkit.py migrate-credentials` (idempotent; writes and re-reads the credential file
first, then strips the plaintext; never prints or backs up the secrets).

Copy `profile.example.json` to `profile.json` (in the skill folder) and edit, or use `init` / `set`
(`set` deep-merges, so single fields are one-liners). `deliver` refuses to overwrite an existing
deliverable unless you pass `--force`.

### Runtime state, gates and logs

| Path | What | Tracked? |
| --- | --- | --- |
| `runs/<course>/<exp>.json` | manifest: audit PASS + `source_sha256`, PDF record + `checked`, delivered path, upload URL, `fixes[]` | gitignored, excluded from pack |
| `runs/<course>/last_asks.json` | last per-experiment answers, used only as prefill | gitignored, excluded from pack |
| `logs/upload.jsonl` | upload metadata: `dryrun` / `refuse` / `submit` / `verify`; filenames only, never credentials, cookies or tokens; rotates at 512 KB or 500 lines | gitignored, excluded from pack |

Gates: `deliver` and `pdf` require an audit PASS whose `source_sha256` still matches the notebook;
`upload` additionally requires the human PDF check (`gate set --pdf-checked`). Re-printing a PDF
resets `checked` on purpose.

### Agent integration

`SKILL.md` follows the widely used skill convention (frontmatter `name` + `description`, body of
instructions). The CLI is plain `python scripts/nbkit.py ...`, and the Python API is plain imports —
no agent-specific tool is required, so the same folder works for:

| Agent | Where to put it |
| --- | --- |
| Claude Code | `~/.claude/skills/jupyter-lab-report/` |
| Codex CLI | `~/.codex/skills/jupyter-lab-report/` |
| Qoder | `~/.agents/skills/jupyter-lab-report/` |
| Cursor / anything else | keep the folder anywhere and point a rules file at `SKILL.md` |

Naming: the directory name is the skill's identity — keep it equal to the frontmatter `name`
(default `jupyter-lab-report`) so every agent discovers it reliably; to rename, change both
together. Nothing in the scripts hard-codes the name, so any matched pair works.

Prompting in another language works: the `description` carries both Chinese and English trigger
phrases. The instruction body is Chinese because the workflow (courseware reproduction, student-ID
filename signatures, oral defence) is a Chinese-classroom one; contributions that translate it are
welcome.

### Layout

```
SKILL.md                    the workflow (Chinese), four stages: 准备 → 生产 → 验证 → 交付
README.md                   this file
profile.example.json        template; copy to profile.json (same folder)
lms-credentials.json        LMS username/password per course (gitignored, never packed)
assets/表头.docx             cover master (school logo + fixed fields)
scripts/nbkit.py            CLI + Python API, no personal data, no absolute paths
scripts/lms_client.py       shared LMS client: login / CSRF / form / API / credential file
scripts/crawl_lms.py        LMS crawler (single URL or --batch; course id from profile)
scripts/upload_lms.py       LMS upload client (inspect / preflight / submit / verify)
runs/<course>/              manifest (<exp>.json) + last_asks.json (gitignored, never packed)
logs/upload.jsonl           upload metadata log, no credentials (gitignored, never packed)
tests/test_upload_lms.py    offline unit tests for parsing, filtering and submit gates
tests/test_lms_client.py    offline unit tests for credential file + HTML extraction
tests/test_nbkit_gates.py   offline unit tests for manifest gates, migration, logs, pack
references/
  ask-user-checklist.md     exact questions, in order, plus what not to ask
  troubleshooting.md        known errors: symptom → cause → fix (check first, append new ones)
  pdf-and-fonts.md          why browser printing, CJK fonts, page-break CSS, first gate
  lms-credentials-and-logs.md  credential file, migration, log fields, pack exclusions
  course-branch-example.md  how to document a course that differs from the norm
evals/evals.json            behaviour checks, including the ask-first and gate contracts
```

### Contributing

Two rules keep it portable: (1) no absolute path or personal identifier in any tracked file except
`profile.example.json` placeholders; (2) new environment knowledge goes into the profile or
`references/`, never into `SKILL.md`'s flow.

Licensed under the Apache License, Version 2.0 — see [LICENSE](LICENSE).
