# 询问规范：题面、顺序、以及什么不该问

`python scripts/nbkit.py ask <course>` 会按当前档案打印缺的字段清单；
`python scripts/nbkit.py asks get --course <k>` 会打印上次的实验问询（用来预填）。
把它的输出直接转成提问，不要自己另编字段名。

## 交互模型（先记住这个）

**用户给材料 → AI 只问缺的 → AI 自主跑（含报错自修复）→ 人两道确认门。**

所以顺序永远是：先看用户已经给了什么（作业文档 / 数据集 / LMS 网址），给了就不再问；
只问真的缺的那几项，一次问完，不要挤牙膏。

## 第一次：初始化信息（只问这一次，写进档案）

提问前先说明"**这是初始化信息，只问这一次**"。顺序固定：

| # | 字段 | 中文题面 | English |
| --- | --- | --- | --- |
| 1 | `student.id` | 署名编号用什么（学号/工号）？ | What ID goes in the deliverable filename? |
| 2 | `student.name` | 署名姓名用什么？ | What name goes in the filename? |
| 3 | `courses.<k>.label` | 课程名字（封面"课程名称"、档案条目显示名，**同时用作条目 key**），如"大数据实验"？ | Which course/project is this for? |
| 4 | `courses.<k>.output_dir` | 成果（ipynb / pdf / data）交付到哪个目录？ | Where should deliverables be written? |
| 5 | `courses.<k>.python` | 用哪个 Python 解释器跑这个 notebook？ | Which interpreter must run this notebook? |
| 6 | `courses.<k>.note` | 备注（可空；本条目级附注，如"变量名统一加姓名全拼"）？ | Any standing note? |
| 7 | `tools.print_pdf.watermark` | PDF 水印：每次询问 / 一直添加 / 一直不添加？文字用什么（可空，默认"学号 姓名"）？ | Watermark preference? |

提问方式按所在 agent 走：Claude Code 用 AskUserQuestion（把档案里已有的同类路径作为候选项，
标成"档案记录，推荐"）；命令行 / Codex / Cursor 就直接在回复里列这几条，让用户一次答完。

## 初始化凭据（要爬课件 / 要交作业时问，写凭据文件，不进档案）

LMS 账号密码**不写进 profile.json**，只写 `lms-credentials.json`（已 gitignore）。题面：

1. LMS 登录账号？
2. LMS 登录密码？

```bash
python scripts/nbkit.py init --course "大数据实验" --lms-user ... --lms-pass ...
```

只说"已写入凭据文件"，**不回显、不记录到对话**。旧档案里残留明文账号密码时，先跑一次
`python scripts/nbkit.py migrate-credentials`（幂等，不打印内容）。

## 每次实验开始：问缺的几项（都不写档案，落 last_asks.json）

1. **实验名字** —— 这次实验叫什么？留空就自动取爬下来课件页面的标题。
2. **本次作业的特殊要求** —— **先 `asks get` 拿上次的值预填**："还是「变量名加姓名全拼」这套吗？"
   用户改了就更新；说明"没有"也行。每次单独问，不写进档案。
3. **爬取地址** —— 用户已给网址/课件就不用问；没有就不爬，用 `courseware/` 里已有的。
4. **数据地址** —— 已给数据集就不用问；课件点名的数据在哪（绝对路径，可多个）。
5. **作业上传地址（可选）** —— 顺手问一句"这次要交到哪个作业页吗？"给了就 `asks set --upload-url`，
   交付段自动复用，不再问第二遍。

问到后：

```bash
python scripts/nbkit.py asks set --course "大数据实验" \
    --name "实验五-Spark-DataFrame" --special "变量名加姓名全拼" \
    --data /path/a.csv --upload-url http://lms/courses/207/assignments/2311
```

## 每次上传前：问「交不交、交哪些」（不写档案，档案只作预填）

1. 「这份报告要交到 LMS 吗？」
2. 要交 → 「这次交哪些文件：**只传 PDF** / **PDF + ipynb 都传**？」
   （档案 `upload.files` 只用来预填建议，**不能代替这次询问**）

```bash
python scripts/nbkit.py upload <URL> --course <k> --exp "<实验名>" --files pdf     # dry-run
python scripts/nbkit.py upload --course <k> --exp "<实验名>" --files pdf --yes     # 确认后
```

不管选哪种，提交前都要让用户看 dry-run 计划并二次确认；已有提交时展示旧提交并等用户同意再加 `--force`。

## 不该问的

- `deliver_pattern`、`kernel`、`display_name`、`tools.print_pdf.path`：都有默认值或能自动探测。
- 日期（封面"完成时间"自动用今天）、课件 md 放哪（默认 `<output_dir>/courseware/`）。
- 课件里已经写明的东西（实验名、字段含义、步骤顺序）：那是"标准答案"，读课件，不是问用户。
- 数据集缺失之外的替代方案："要不要顺手加一节调参"这种不要问——课件没有就不做。
- 报错细节：先按 `troubleshooting.md` 自查 3 轮，修不动再带着"现象 + 已试过什么"问人。

## 三条红线

1. **不拿同名/相邻目录兜底。** 找不到就是找不到，问；退到"看起来像"的目录会静默交付错版本。
2. **不造数据。** 用户明确同意后才用现有数据集派生，并在 notebook 里注明换了数据源。
3. **档案里目录不存在时先核一句。** 外接盘没插、目录改名、同盘两个近似同名目录，都属"路径过期"，
   用 `os.listdir` 看 repr 而不是改字猜。
