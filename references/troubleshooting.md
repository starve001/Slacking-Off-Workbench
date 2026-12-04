# 排错速查（只给 agent 看，最小信息量；解决新问题就追加一行）

格式：**报错/现象** ⇒ 根因 ⇒ 解法

- **ipynb 里 print 中文→\ufffd，spark show() 正常** ⇒ 内核 stdout=cp936 被按 utf-8 解码 ⇒ ensure_kernel 的 kernelspec env `PYTHONUTF8=1`/`PYTHONIOENCODING=utf-8` 已内置别删；外部 kernel 自行加同 env
- **createDataFrame(rdd) 抛 "Python worker exited unexpectedly (crashed)"/"Connection reset by peer"；count 过、first/take 崩** ⇒ Windows 上 schema 推断调 rdd.first()，take 语义提前关 socket、大分区还在写 ⇒ 显式传 StructType schema（与推断结果一致）。口诀：count 能过、first/take 崩 = 它
- **run 末尾 ConnectionResetError 但 rc=0** ⇒ kernel 关停时 Spark daemon 被强杀的噪音 ⇒ audit 0 error 就忽略
- **plt.show() 报 FigureCanvasAgg is non-interactive** ⇒ 无窗口 Agg 后端 show 无操作 ⇒ `use('Agg')`+`savefig`+`display(Image(...))`；display 才是 audit 认的 display_data
- **audit"疑似空跑"** ⇒ 结尾 import/赋值不算空，`.show()/.plot()/print/裸表达式` 必须有输出 ⇒ 补 `print(...)` 兜底或去掉 .show()，别改业务代码
- **控制台中文乱码** ⇒ 先 `repr()` 看是否含 `\ufffd` 再判定真坏还是显示问题 ⇒ 真坏才重跑
- **cover --json 没落盘** ⇒ 设计只 print 不写 ⇒ subprocess 捕获 stdout 取 JSON，或直接 `--out file.html`
- **Read PDF 报 pdftoppm is not installed** ⇒ 无 poppler ⇒ `pypdf` extract_text + `page.images` 核对
- **数据导致 worker 崩/行数不对** ⇒ 先纯 Python 体检：`\x00`、utf-8 解码、每行逗号数、最长行、首行表头 ⇒ 表头 filter 掉并在报告注明
- **docx/脚本 EPERM** ⇒ 复制带只读属性 ⇒ `attrib -R` 或 `chmod u+w`
- **PDF 代码行折行** ⇒ 模板 pre-wrap 超页宽 ⇒ 建 cell 时单行 ≤80 字符（括号续行），别靠打印补救
- **createDataFrame(rdd, 显式schema) 后列值整体错位（publish 列变成价格、rating 列变成出版社名）** ⇒ 传显式 schema 时 Row 按**位置**映射而非字段名 ⇒ schema 字段顺序必须与 Row(...) 关键字顺序一致（手册 Row 顺序 id,name,rating,price,publish,url，不是字母序）；不传 schema 的自动推断才按名字对齐
- **spark35 环境 pip install 报 SSLError/SSLZeroReturnError（aliyun 与 pypi.org 都失败）** ⇒ Py3.8 环境 TLS 握手被断 ⇒ 换 HTTP 源：`-i http://mirrors.aliyun.com/pypi/simple/ --trusted-host mirrors.aliyun.com`
- **dir() 输出在 PDF 占 3 页** ⇒ IPython 把长 list pretty 成多行 execute_result，旧 trim 只按行截 stream ⇒ 2026-11-11 已修 trim_outputs：execute_result/display_data 也按 >60 行截断
- **string 列 `rating>9` 在 Spark 3.5 只命中 11 条、2.4 课件命中上千条** ⇒ 3.5 把 string>int 隐式转 int（截断小数，9.x→9 不命中；非 ASCII 空白还使 cast 变 null），2.4 转 double ⇒ SQL 里显式 `cast(rating as double) > 9` 保持手册数值语义；order by 不 cast 则仍是字典序，与课件一致
- **内核/进程画图或 matmul 静默崩（faulthandler 0xc06d007f，栈停在 numpy 调用行）** ⇒ conda 版 numpy 依赖 env 的 libblas.dll，渠道混搭致导出函数缺失（delay-load procedure not found）；纯元素级运算正常、`@`/画图崩是它 ⇒ `pip install --force-reinstall --no-deps numpy==<同版本>` 换自带 OpenBLAS 的 pip wheel（2026-11-11 data-mining 环境实测）
- **nbconvert 执行报 ./data/xxx.csv FileNotFoundError** ⇒ ExecutePreprocessor 的 cwd=notebook 所在目录 ⇒ 先把 draft.ipynb 移进课程 output_dir 再 run，别在技能根目录跑
- **连续画图格后一张图继承前一张的刻度标签（hist 的 x 轴变成类型名）** ⇒ pandas .plot 复用当前 axes ⇒ 每个画图格 display 后加 `plt.close()`（2026-11-11 协同过滤报告实测）
- **upload 报“该作业不支持在线文件上传”** ⇒ 作业 `submission_types` 是 `external_tool` / `online_text_entry` ⇒ 不要走 upload；换文件上传型作业 URL，或到 LMS 手动提交
- **upload 报“已有提交…加 --force”** ⇒ 防覆盖闸门 ⇒ 把旧提交时间/attempt/附件给用户看，确认重交后再加 `--force`；不要为了跳过提示去改代码
- **upload 报“文件预检没有 upload_url”或“拿不到 Canvas file id”** ⇒ `/files/pending` 返回结构或存储回调变了 ⇒ 先不要重试提交；工具会按最近同名同大小文件兜底，仍失败就到 LMS 文件列表查 id，用 `--file-id <id>` 直接提交已上传文件；抓一次预检响应再更新 `_upload_one`
- **upload 报“提交请求已发出，但回读未确认成功”** ⇒ 表单可能已提交、只是异步未落库 ⇒ 先到 LMS 作业页人工确认，不要直接重试，避免重复 attempt
- **upload 跑完只打印计划、没提交** ⇒ 默认 dry-run ⇒ 用户二次确认后加 `--yes`；已有提交还要 `--force`
- **上传计划里 ipynb 被跳过** ⇒ 作业 `allowed_extensions` 只允许 pdf ⇒ 正常，按计划只传 PDF；要传 ipynb 得换作业或问老师
- **上传目标不是想要的单元** ⇒ 目标只由 URL 的 `/courses/<id>/assignments/<id>` 决定，`--course` 只是档案条目 ⇒ 核对 dry-run 打印的 URL 与作业标题
- **deliver / pdf / upload 报"被门禁拒绝：没有 audit PASS 记录"** ⇒ 硬门禁：交付必须建立在真跑过的 notebook 上 ⇒ 先 `run`，再 `audit <nb> --course <k> --exp "<实验名>" --record`；不要用 `NBKIT_GATE=off` 绕（那是迁移旧项目专用，会打印警告）
- **门禁报"源 notebook 在 audit 之后被改过（sha256 不一致）"** ⇒ manifest 绑的是 audit 那一刻的文件指纹 ⇒ 重跑 `audit --record`；改完不重审就想交付，说明门禁在正常工作
- **upload 报"人还没抽查 PDF（第一道门）"** ⇒ 少了人的确认落盘 ⇒ 把 PDF 路径/页数/大小给用户看，确认合格后 `gate set --course <k> --exp "<实验名>" --pdf-checked`；重新出过 PDF 会重置该标记，必须重新看
- **pdf 报"manifest 里没有 PDF 记录"** ⇒ 还没出过 PDF 或实验名对不上 ⇒ 先 `pdf <nb> --exp "<实验名>"`；实验名必须与 `audit --record` 用的完全一致
- **凭据缺失（"凭据文件里没有条目 X"）** ⇒ 账号密码已从 profile 移到 `lms-credentials.json` ⇒ `init --course <k> --lms-user ... --lms-pass ...`；只写文件、不回显、不进档案
- **`grep -i password profile.json` 还能搜到明文** ⇒ 旧档案没迁移 ⇒ `python nbkit.py migrate-credentials`（幂等；先写文件回读校验再清档案，不打印、不备份）
- **迁移提示"只有账号或只有密码，不完整"** ⇒ 半份凭据不搬（搬过去等于谎报"已登记"）⇒ 补全后重跑 `init --lms-user/--lms-pass`
- **`crawl --batch` 报"缺课程号"** ⇒ 批量要 `lms.course_id`，新档案没有 ⇒ 先用单 URL 爬一次（会自动落盘课程号），或 `set courses.<k>.lms.course_id=<号>`
- **爬下来的 md 正文后半段没了** ⇒ 旧版按 `</div>\s*</div>` 正则截正文，遇到嵌套 div 就提前收尾 ⇒ 已修为 div 深度平衡扫描（2026-12-04），仍截断就把页面 HTML 存下来比对，别手改 md
- **上传日志写不了（提示 but 不影响结果）** ⇒ `logs/` 无写权限或路径被占 ⇒ 日志只是元数据，提交结果以 LMS 回读为准；确认目录权限后重跑，或用 `NBKIT_LOG_DIR` 指到可写目录
- **`clean` 提示 unknown** ⇒ 只删本工具生成的临时件与 `--logs` 日志，不给通配符 ⇒ 显式列路径；清日志用 `clean --logs`（`--all` 连目录）
- **audit 打印「超宽行: N」/ `lint` 退出码 1** ⇒ 代码单元格单行超过 80 显示列，A4 PDF 会折行、长 token 还会被右侧裁掉 ⇒ 按 `lint` 列出的 `[cell x 第 y 行]` 改成括号续行（长字符串拆相邻字面量），重建后重跑 `run` + `audit --record`；不要只改输出不改代码
- **中文注释看起来不长却被判超宽** ⇒ 宽度按显示列算：中文/全角算 2 列、tab 算 4 列，不是 `len()` ⇒ 用 `lint` 的列数为准，41 个汉字已经是 82 列
- **lint 说 80 列、audit 却按别的阈值判** ⇒ 阈值优先级：命令行 `--max-line` > 档案 `tools.notebook.max_code_line` > 80 ⇒ 两边用同一个值，别一处 100 一处默认
- **pdf/deliver 报「最后一次 audit 记录里还有 N 行超过 80 显示列」** ⇒ 排版门禁：manifest 存了超宽行数，N>0 就是"PDF 会折行/截断"⇒ `lint` 看清单 → 重构换行（不删内容）→ 重跑 `audit --record`（改过文件，旧 PASS 会失效）→ 再 `pdf`；确有不可拆的长 token 才调大 `tools.notebook.max_code_line` 并重记录
- **交付前想把超宽当失败** ⇒ `audit --strict-lines` ⇒ 超宽会清空 manifest 的 PASS 并抛错，适合严格交付；日常建议先 `lint` 改干净再 `audit --record`

- **为了过 80 列把代码删一行/截字符串/加省略号** ⇒ 那是伪造交付物，不是排版 ⇒ 只许重构换行（括号续行、相邻字面量、长参数一行一个）；`lint`/`audit` 只报告不改文件，改完必须重跑 `run` 且输出与改前一致
- **PDF 里代码右侧仍像被切掉半行** ⇒ 先 `lint` 确认有没有超宽行；若 0 超宽仍如此，是旧 HTML/旧 CSS 缓存 ⇒ 重跑 `pdf`（现模板 `pre` 只有 `pre-wrap`，无 `overflow:hidden`，不会裁字）；`trim` 只截输出、不碰代码



