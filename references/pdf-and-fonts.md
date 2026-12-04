# 出 PDF：为什么走浏览器，以及中文/分页的坑

## 链路

`ipynb --(nbconvert lab 模板 + 注入打印 CSS)--> html --(无头 Chrome/Edge --print-to-pdf)--> A4 PDF`

- **不走 LaTeX**：notebook 里的中文标题、注释、图题过 xelatex 容易丢字形或整段消失，
  而浏览器链路出的是 Skia PDF，字体交给系统解析，中文和图都稳。
- **必须传绝对路径**：无头模式的 `--print-to-pdf` 按浏览器自己的 cwd 解析相对路径，
  Windows 上会报 `0x5 拒绝访问`，其他平台会写到意料之外的目录。
- `--virtual-time-budget=20000` 给 matplotlib 的 `<img>` 和表格渲染留时间，否则偶发空白图。
- 打印 CSS 里两条最关键：`.jp-Cell { page-break-inside: avoid }`（单元格不被从中间切开）、
  `h2, h3 { page-break-after: avoid }`（标题不落页尾变孤儿）。

## 代码行宽（硬规范：单行 ≤ 80 显示列）

**为什么有这条**：A4 正文区约 17cm，lab 模板的代码字号是等宽 8.5–9pt，一行大约放得下
86–90 个 ASCII 字符；中文是全角，占两倍宽。超过这个宽度的行，`pre` 会按 `pre-wrap` 折行，
长 token（URL、长变量名、连续运算）没有可断点，就会**溢出页面右侧被裁掉**——PDF 上看起来
像"代码被截断"、半行消失的人为事故。

**规范**：代码单元格的每一行 ≤ **80 显示列**，按显示宽度算而不是 `len()`：

- 中文、全角标点、全角字母（East Asian Width 为 W/F）算 **2 列**；
- tab 算 **4 列**；
- 行尾空白不计。

**怎么查**：

```bash
python scripts/nbkit.py lint draft.ipynb            # 逐条列出 [cell 3 第 12 行] 96 列，有超宽退出码 1
python scripts/nbkit.py lint draft.ipynb --max-line 72
python scripts/nbkit.py audit draft.ipynb --strict-lines   # 把超宽当失败，适合严格交付
```

`lint` 只读不改文件，静态检查，改完 `cells.json` 重建前跑最省事。阈值默认 80，可用档案
`tools.notebook.max_code_line`（40–200）长期覆盖；`audit` 默认只警告并报 `超宽行: N`，
但这个数会写进 manifest——**N>0 时 `pdf` 与 `deliver` 直接被门禁拒绝**，改成 0 并重跑
`audit --record` 才放行。`audit --strict-lines` 则让 audit 自己就失败，适合严格交付。

**怎么改**（都在 Python 语法内，不改语义）：

```python
# 1) 函数调用：一参一行，收尾括号单独一行
df = pd.read_csv(
    "./data/telco-churn.csv",
    encoding="utf-8",
)

# 2) 长表达式：外面套一对括号，随便断行
score = (
    (tp * 2 + tn)
    / (tp + tn + fp + fn)
)

# 3) 长字符串：拆成相邻字面量（隐式拼接，不产生多余换行）
msg = (
    "这段结论比较长，拆成相邻字面量即可，"
    "打印与 PDF 都不会被页宽截断。"
)
```

不要用反斜杠续行（缩进一乱就报错）；不要把一行拆成两句语句（会改变执行结果）。

**不允许"强行截断"**：为了过检查而删代码、把字符串截一半、加 `…`/`# 省略`、把两条语句糊成一行，
都属于伪造交付物。`lint` / `audit` 只报告不改文件；改的必须是人（或 agent）对源码的**换行与缩进**，
改完重跑 `run`，输出与改前一致才算对。

打印链路也不裁剪内容：CSS 里没有 `overflow: hidden`，超宽行只会断行、不丢字；`overflow-wrap:
anywhere` 仅在实在放不下时允许在 token 内断（兜底，正常 0 超宽行走不到）。`trim` 截的是**输出**
（长 `dir()` 之类，留省略标记），从不碰代码。

**例外**：几乎没有。确实无法在 80 列内表达的单个长 token（如 base64 串、超长 URL），
做法是分段赋给变量再拼接（`url = base + "/api/v1/" + tail`），仍保持每行 ≤80；
课件原文的长注释也一样拆行，不删字。若某行实在无法拆分，在汇报里说明理由，不要默默留着。

## 中文与字体

- notebook 里画图前必须设中文字体，否则**图里的**中文是方框（PDF 正文正常，图是栅格化后的）。
- 别照抄别家机器的字体名。用 `python scripts/nbkit.py fonts` 看本机 matplotlib 能解析哪些中文字体，
  `fonts --cell` 直接输出可粘贴的三行 rcParams。
- Linux 容器里通常什么都没有：装 `fonts-noto-cjk`（Debian/Ubuntu）或 `google-noto-sans-cjk-ttc-fonts`
  （Fedora），再重跑 `fonts`。
- 表格右侧列被截、带横向滚动条：这是 `df.head()` 宽表在 A4 上的正常表现，课件原 PDF 也这样，不用修。
  真要全列可见，就把那一格改成 `df.to_string()` 或转置。

## 水印

- 配置 `tools.print_pdf.watermark {mode, text}`：每次询问 ask / 一直添加 always / 一直不添加 never，
  初始化问一次落盘；`pdf --watermark [文字]` / `--no-watermark` 单次覆盖，文字留空默认"学号 姓名"。
- 实现是在中间 HTML 注入一层 `position:fixed` 满屏 div + 内联 SVG 平铺斜排文字：Chrome 打印时
  fixed 元素每页重复 → 每页水印；内联 SVG 属正文内容，不受"打印背景"开关影响。
- 抽查若发现水印不是每页都在（个别浏览器版本 fixed 重复有怪癖），兜底：pypdf 把水印页逐页 overlay。

## 抽查

出完 PDF 用读文件工具看**首页、含图页、末页**（多数 agent 支持指定页码区间）：
中文有没有方框、图有没有被切一半、结论页数字对不对、加水印时水印是否每页可见。`pdf` 命令会顺带报页数和 KB 数，
汇报时直接用（没装 pypdf 就只报 KB）。

**这是第一道确认门**。用户确认合格后必须落盘，否则 `upload` 的机器门禁会拒绝：

```bash
python scripts/nbkit.py gate set --course <k> --exp "<实验名>" --pdf-checked
python scripts/nbkit.py gate show --course <k> --exp "<实验名>"     # 复核 audit / PDF / 抽查 / 交付状态
```

注意：重新跑一次 `pdf`（或改 notebook 后重出）会把 `checked` 重置为未抽查——这是有意的，
新的 PDF 没人看过就不能交。

## 换引擎

档案里 `tools.print_pdf.path` 指哪个浏览器就用哪个；Chrome 与 Edge 的无头参数一致。
只有 WebKit 系（GNOME Web 等）参数不同，需要改 `to_pdf()` 里的命令行，暂不在支持范围。
