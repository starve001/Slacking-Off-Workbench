#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""nbkit —— 把课程实验课件复刻成本人 notebook 并出中文 PDF 的固定动作。

设计约束：本文件不含任何个人信息与机器路径。"谁交付、课件在哪、成果放哪、用哪个解释器、
用什么打印 PDF" 全部来自环境档案 profile.json，查找顺序见 profile_path()；LMS 账号密码只在
lms-credentials.json（档案里仅存引用），不要写回 profile。
档案缺字段时函数抛 ProfileError 并附标准题面——照题面问用户，不要猜路径。

两种用法，任选：

  # A) 命令行（推荐，任何 agent / shell 都能驱动，不需要 import）
  python nbkit.py doctor
  python nbkit.py init --student-id 20240001 --student-name Zhang San \\
      --course ml-lab --output-dir ~/work/ml --python "$(which python3)" --set-default
  python nbkit.py init --course ml-lab --lms-user ... --lms-pass ...   # 凭据只写凭据文件
  python nbkit.py check ml-lab
  python nbkit.py asks get --course ml-lab                  # 上次问询（预填）
  python nbkit.py crawl http://10.30.0.135/courses/194/assignments/2179 --course ml-lab
  python nbkit.py cover "实验四-逻辑回归" --course ml-lab --json     # 封面，作为首个 md 单元格
  python nbkit.py build cells.json draft.ipynb --course ml-lab
  python nbkit.py run draft.ipynb --course ml-lab
  python nbkit.py lint draft.ipynb                          # 代码行 ≤80 显示列（防 PDF 折行）
  python nbkit.py trim draft.ipynb
  python nbkit.py audit draft.ipynb --course ml-lab --exp "实验四-逻辑回归" --record   # 门禁依据
  python nbkit.py pdf "draft.ipynb" --course ml-lab --exp "实验四-逻辑回归"
  python nbkit.py gate set --course ml-lab --exp "实验四-逻辑回归" --pdf-checked       # 第一道门
  python nbkit.py deliver draft.ipynb "实验四-逻辑回归" --course ml-lab
  python nbkit.py upload http://lms/courses/207/assignments/2311 --course ml-lab \\
      --exp "实验四-逻辑回归" --files pdf                     # 默认 dry-run
  python nbkit.py upload --course ml-lab --exp "实验四-逻辑回归" --files pdf --yes     # 二次确认后
  python nbkit.py migrate-credentials                       # 旧档案明文凭据 → 引用式（幂等）

  # B) Python API（在构建脚本里）
  import nbkit
  nbkit.preflight("ml-lab")
  cells = [nbkit.MD("## 一、导包"), nbkit.CODE("import pandas as pd")]
  out = nbkit.deliver(nbkit.build(cells, "draft.ipynb", course="ml-lab"), "实验四", course="ml-lab")
  nbkit.to_pdf(out, course="ml-lab")

cells.json 格式：[{"type": "md"|"code", "source": "..."}]，或 {"cells": [...]} 同结构。
"""
from __future__ import annotations

import argparse
import base64
import datetime
import html as _html
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

# Windows 控制台默认 GBK，会破坏 --json 这类管道输出；统一按 UTF-8 输出，交给调用方解码
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(SKILL_DIR, "scripts")
ASSETS_DIR = os.path.join(SKILL_DIR, "assets")
PROFILE_FILE = os.path.join(SKILL_DIR, "profile.json")   # 档案就在技能包内，相对技能目录
EXAMPLE_PROFILE = os.path.join(SKILL_DIR, "profile.example.json")
CRED_FILE = os.path.join(SKILL_DIR, "lms-credentials.json")  # 凭据只在引用文件里，不进 profile
CRED_NAME = "lms-credentials.json"                            # 档案里记录的相对引用名
DEFAULT_PATTERN = "{id}-{name}-{exp}"
DEFAULT_LMS_BASE = "http://10.30.0.135"
# notebook 排版硬规范：代码单元格单行不超过 80 显示列（中文/全角算 2 列）。
# 超了会在 A4 PDF 里被页宽折行、甚至右侧截断；上限可用档案
# tools.notebook.max_code_line 覆盖，或命令行 --max-line。
DEFAULT_MAX_CODE_LINE = 80

# 运行态根目录：manifest（runs/）与上传元数据日志（logs/）都不放输出目录，避免混进交付物。
# $NBKIT_STATE_DIR / $NBKIT_LOG_DIR 可重定向（测试与多档案并行时用）。
RUNS_DIRNAME = "runs"
LOGS_DIRNAME = "logs"

# 标准提问清单：顺序即询问顺序，一次问全，不要挤牙膏式追问。
# 只列"必须人给"的字段；有默认值或能自动探测的（文件名模板、kernelspec、浏览器）不进清单。
# 第一次（初始化）只问一次并写进档案：学号 → 姓名 → 课程名字 → 输出目录 → Python 解释器
#   → 备注（可空）→ 水印偏好（ask/always/never）；LMS 账号密码另写凭据文件，不进档案。
# 每次实验开始时另问 4 项（不写档案，见 SKILL.md「准备」段）：实验名字（可空，自动取
#   课件页标题）、本次特殊要求（可空，预填上次值）、爬取地址（可空）、数据地址（可空）。
GLOBAL_ASK = [
    ("student.id", "署名第一段（学号，交付文件名用）"),
    ("student.name", "署名第二段（姓名，也用于封面）"),
    ("tools.print_pdf.watermark.mode",
     "PDF 水印偏好：每次询问 ask / 一直添加 always / 一直不添加 never（水印文字可一并给，留空默认\"学号 姓名\"）"),
]
# 条目 key 与课程名字同一值（init 时 --course 同时定 key 与 label），label 不再单问；
# resolve() 对缺 label 的旧档案回退用 key，不拦路。
# 注意：LMS 账号密码不在档案里（只存凭据文件引用），所以不在这里问；要爬取/上传时
#   由 _require_lms_credentials 抛题面，用 init --lms-user/--lms-pass 落盘。
COURSE_ASK = [
    ("output_dir", "成果输出目录（绝对路径，ipynb / pdf / data 都落这里）"),
    ("python", "执行 notebook 的 Python 解释器（绝对路径）"),
]
# 真正跑不动才拦；LMS 账号密码只在要爬取时才拦（见 crawl()）
HARD_MISSING = ("student.id", "student.name", "output_dir")


class ProfileError(RuntimeError):
    """档案缺字段。异常文本就是给用户的提问清单。"""


# --------------------------------------------------------------------------- 档案

def profile_path() -> str:
    """档案位置：$NBKIT_PROFILE 覆盖 > <技能目录>/profile.json。
    档案随技能包走（相对技能目录），拷贝/升级技能包时记得连 profile.json 一起带走。"""
    env = os.environ.get("NBKIT_PROFILE")
    if env:
        return os.path.abspath(os.path.expanduser(env))
    return PROFILE_FILE


def load_profile(path: str | None = None) -> dict:
    p = path or profile_path()
    if not os.path.exists(p):
        return {}
    with io.open(p, encoding="utf-8") as f:
        return json.load(f)


def _merge(dst: dict, src: dict) -> dict:
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            _merge(dst[k], v)
        else:
            dst[k] = v
    return dst


def save_profile(updates: dict, path: str | None = None) -> str:
    """把问到的值深合并写回档案。同一个字段下次只复述确认，不再重复问。"""
    p = path or profile_path()
    prof = load_profile(p)
    _merge(prof, updates)
    return _write_profile(prof, p)


def _write_profile(prof: dict, path: str | None = None) -> str:
    """整份写回（含删除字段的迁移场景，不能只靠深合并）。"""
    p = path or profile_path()
    prof["updated_at"] = __import__("datetime").date.today().isoformat()
    os.makedirs(os.path.dirname(p) or ".", exist_ok=True)
    with io.open(p, "w", encoding="utf-8") as f:
        json.dump(prof, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"profile updated -> {p}")
    return p


def _dig(prof: dict, dotted: str):
    cur = prof
    for key in dotted.split("."):
        if not isinstance(cur, dict) or key not in cur:
            return None
        cur = cur[key]
    return cur


def course_key(prof: dict | None = None, course: str | None = None) -> tuple[str, dict]:
    prof = prof if prof is not None else load_profile()
    courses = prof.get("courses", {}) or {}
    key = course or prof.get("default_course") or (list(courses)[0] if len(courses) == 1 else None)
    if not key:
        raise ProfileError("档案里没有 default_course，也没传 course：先问用户这是哪门课/哪个项目。")
    data = courses.get(key)
    if data is None:
        have = ", ".join(courses) or "（还没有任何条目）"
        raise ProfileError(
            f"档案里没有 '{key}'，已有：{have}。\n"
            f"问用户这条目的信息后落盘：\n"
            f"  python nbkit.py init --course {key} --label 课程名字 --lms-user ... --lms-pass ... "
            f"--output-dir ... --python ...\n"
            f"  或 nbkit.save_profile({{'courses': {{'{key}': {{...}}}}}})"
        )
    return key, data


def _lms():
    """按需导入 lms_client（它依赖 requests）：不爬取/不上传的流程不必强制装 requests。"""
    if SCRIPTS_DIR not in sys.path:
        sys.path.insert(0, SCRIPTS_DIR)
    import lms_client
    return lms_client


def cred_file_path() -> str:
    """凭据文件位置：$NBKIT_CRED_FILE > <skill>/lms-credentials.json。"""
    env = os.environ.get("NBKIT_CRED_FILE")
    if env:
        return os.path.abspath(os.path.expanduser(env))
    return CRED_FILE


def load_lms_creds(course: str, required: bool = False) -> dict:
    """从凭据文件取该条目账号密码；缺 requests/文件不存在时按"未登记"处理，不拦核心流程。"""
    try:
        return _lms().load_credentials(course, required=required)
    except ImportError:
        return {"username": "", "password": ""}
    except RuntimeError:
        if required:
            raise
        return {"username": "", "password": ""}


def _course_key_or_default(course: str | None = None) -> str:
    """门禁/问询这类需要具体条目名的命令用：没传就取 default_course。"""
    return course_key(load_profile(), course)[0]


def resolve(course: str | None = None, prof: dict | None = None) -> dict:
    """把档案摊平成一次交付要用的参数；HARD_MISSING 缺了就抛，附标准题面。"""
    prof = prof if prof is not None else load_profile()
    key, c = course_key(prof, course)
    lms = c.get("lms") or {}
    creds = load_lms_creds(key, required=False)
    vals = {
        "course": key,
        "course_label": c.get("label", key),
        "student_id": _dig(prof, "student.id"),
        "student_name": _dig(prof, "student.name"),
        "student_pinyin": _dig(prof, "student.name_pinyin"),
        "pattern": _dig(prof, "deliver_pattern") or DEFAULT_PATTERN,
        "output_dir": c.get("output_dir"),
        "python": c.get("python") or sys.executable,
        "kernel": c.get("kernel", "python3"),
        "browser": c.get("browser") or _dig(prof, "tools.print_pdf.path"),
        "note": c.get("note"),
        "cover_course_name": _dig(c, "cover.course_name") or c.get("label") or key,
        "upload_files": _dig(c, "upload.files"),
        "lms": {
            "base": lms.get("base") or DEFAULT_LMS_BASE,
            # 账号密码来自凭据文件；档案里只有 lms.cred_file 引用与 lms.course_id
            "username": creds.get("username"),
            "password": creds.get("password"),
            "cred_file": lms.get("cred_file") or cred_file_path(),
            "course_id": str(lms.get("course_id") or ""),
        },
    }
    keys = {"student.id": "student_id", "student.name": "student_name", "output_dir": "output_dir"}
    missing = [f for f in HARD_MISSING if not vals.get(keys[f])]
    if missing:
        raise ProfileError(ask_text(course, prof, missing))
    return vals


def missing_fields(course: str | None = None, prof: dict | None = None) -> list[tuple[str, str]]:
    prof = prof if prof is not None else load_profile()
    out = [(d, label) for d, label in GLOBAL_ASK if not _dig(prof, d)]
    key = course or prof.get("default_course")
    courses = prof.get("courses", {}) or {}
    if not key and len(courses) == 1:
        key = list(courses)[0]
    if not key:
        if not courses:
            return [("default_course", "课程名字（封面\"课程名称\"、档案条目显示名，同时用作档案条目 key），如\"大数据实验\"")] + out
        return [("default_course", "本次做哪门课（档案已有：" + "、".join(courses) + "，选一个）")] + out
    c = courses.get(key) or {}   # 条目还没登记时，逐条问，不要只回问条目名
    for field, label in COURSE_ASK:
        if not _dig(c, field):
            out.append((f"courses.{key}.{field}", label))
    return out


def ask_text(course: str | None = None, prof: dict | None = None, only: list[str] | None = None) -> str:
    """现成的提问文案：直接拿去向用户提问，不要自己编字段名，更不要猜路径。"""
    miss = [(d, t) for d, t in missing_fields(course, prof) if only is None or d in only]
    if not miss:
        return "档案完整，无需提问。"
    lines = ["—— 初始化信息（只问这一次，之后写进档案，以后不再重复问）——",
             f"档案 {profile_path()} 缺失以下字段，逐项向用户确认（已有同类路径作为候选项，不要替他决定）："]
    for i, (dotted, label) in enumerate(miss, 1):
        lines.append(f"  {i}. {label}  [字段 {dotted}]")
    lines.append("问到后落盘：python nbkit.py set 字段=值；未确认的目录不要拿同名/相邻目录兜底。")
    lines.append("LMS 账号密码不写档案：要爬取/上传时另用 "
                 "init --course <k> --lms-user ... --lms-pass ... 写进凭据文件。")
    return "\n".join(lines)


def preflight(course: str | None = None, prof: dict | None = None) -> str:
    """执行前摊开本次要用的每一项，并检查目录是否真的存在。这一步不能跳——路径写错往往在成果落盘后才发现。"""
    prof = prof if prof is not None else load_profile()
    miss = missing_fields(course, prof)
    if miss:
        raise ProfileError(ask_text(course, prof))
    v = resolve(course, prof)
    lms = v["lms"]
    wm = watermark_setting(prof)
    cw_dir = os.path.join(v["output_dir"], "courseware")
    report = [
        f"档案     {profile_path()}",
        f"署名     {v['student_id']}-{v['student_name']}  (文件名模板 {v['pattern']})",
        f"条目     {v['course']} / {v['course_label']}",
        f"输出目录 {v['output_dir']}  [{'存在' if os.path.isdir(v['output_dir']) else '待创建'}]",
        f"课件目录 {cw_dir}（默认，爬下来直接落这里）",
        f"解释器   {v['python']}  [{'存在' if os.path.exists(v['python']) else '不存在'}]",
        f"LMS      {lms['base']}  "
        f"[{'凭据已登记' if lms['username'] and lms['password'] else '凭据未登记，爬取/上传前先问'}]",
        f"凭据文件 {lms['cred_file']}  [{'存在' if os.path.exists(lms['cred_file']) else '待创建（init 时写）'}]",
        f"课程号   {lms['course_id'] or '（未记录，单 URL 爬过会自动落盘）'}",
        f"封面课程 {v['cover_course_name']}",
        f"PDF 引擎 {v['browser'] or '（档案未记录，打印时自动探测 Chrome/Edge）'}",
        f"水印     {wm['mode']}" + (f" 文字={wm['text']}" if wm["text"] else "（文字默认学号 姓名）"),
        f"上传偏好 {v['upload_files'] or '未设置（第一次 upload 时问）'}",
    ]
    print("\n".join(report))
    return "\n".join(report)


# --------------------------------------------------------------------------- 环境与体检

def find_browser() -> str | None:
    """PATH 上的 chrome/msedge/chromium，再看各平台标准安装位。"""
    for exe in ("chrome", "msedge", "chromium", "chromium-browser", "google-chrome"):
        hit = shutil.which(exe)
        if hit:
            return hit
    candidates = [
        r"C:/Program Files/Google/Chrome/Application/chrome.exe",
        r"C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
        r"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        r"C:/Program Files/Microsoft/Edge/Application/msedge.exe",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/microsoft-edge",
        "/usr/bin/chromium",
    ]
    return next((c for c in candidates if os.path.exists(c)), None)


def cjk_fonts() -> list[str]:
    """列出本机 matplotlib 能用的中文字体。没有中文字体时 PDF 里的图会全是方框。"""
    try:
        from matplotlib import font_manager
    except Exception:
        return []
    wanted = ("SimHei", "Microsoft YaHei", "微软雅黑", "Noto Sans CJK", "Source Han Sans",
              "WenQuanYi", "PingFang SC", "Heiti SC", "Songti SC", "SimSun", "FangSong", "KaiTi")
    found = []
    for f in font_manager.fontManager.ttflist:
        name = f.name
        if any(w.lower() in name.lower() for w in wanted) and name not in found:
            found.append(name)
    return found


def font_cell(family: str | None = None) -> str:
    """返回一段可直接放进 notebook 的代码：设置中文字体。不传 family 就自动挑。"""
    fam = family or (cjk_fonts() or ["SimHei"])[0]
    return (f"import matplotlib.pyplot as plt\n"
            f"plt.rcParams['font.sans-serif'] = ['{fam}']\n"
            f"plt.rcParams['axes.unicode_minus'] = False")


# --------------------------------------------------------------------------- 封面

COVER_TEMPLATE = "表头.docx"   # assets/ 下的封面模板，固定字段（院系/专业/年级…）以它为准


def _cover_parts() -> dict:
    """从封面模板 docx 拆出：按文档顺序的图片 data-url 列表、固定字段值。"""
    path = os.path.join(ASSETS_DIR, COVER_TEMPLATE)
    if not os.path.exists(path):
        raise ProfileError(f"assets/ 里没有封面模板 {COVER_TEMPLATE}。问用户模板 docx 在哪，放进去再跑。")
    with zipfile.ZipFile(path) as z:
        xml = z.read("word/document.xml").decode("utf-8")
        rels = z.read("word/_rels/document.xml.rels").decode("utf-8")
        relmap = dict(re.findall(r'Id="(rId\d+)"[^>]*Target="([^"]+)"', rels))
        images = []
        for m in re.finditer(r"<w:drawing>.*?</w:drawing>", xml, re.DOTALL):
            emb = re.search(r'r:embed="(rId\d+)"', m.group(0))
            if not emb or emb.group(1) not in relmap:
                continue
            target = relmap[emb.group(1)]
            if "media" not in target:
                continue
            data = z.read("word/" + target.lstrip("/"))
            mime = "image/png" if target.lower().endswith(".png") else "image/jpeg"
            images.append("data:%s;base64,%s" % (mime, base64.b64encode(data).decode()))
        paras = re.findall(r"<w:p[ >].*?</w:p>|<w:p/>", xml, re.DOTALL)

        def para_text(p: str) -> str:
            # docx 里 & 写成 &amp;，取出来先反转义，否则封面会显示 "&amp;"
            return _html.unescape("".join(re.findall(r"<w:t[^>]*>([^<]*)</w:t>", p)))

        fixed = {}
        for label in ("实验室", "院系", "专业", "年级", "学生姓名", "课程名称", "完成时间"):
            hit = ""
            for p in paras:
                t = para_text(p)
                if label.replace(" ", "") in t.replace(" ", ""):
                    hit = t.split("：", 1)[-1].strip() if "：" in t else ""
                    if hit:
                        break
            # 兜底：模板里没有这一行（或值恰好为空）时留空串，不抛错、不猜值
            fixed[label] = hit
    return {"images": images, "fixed": fixed}


def render_cover(exp_name: str, course: str | None = None, date: str | None = None,
                 out_path: str | None = None) -> str:
    """把 assets/表头.docx 复刻成一张 A4 封面 HTML（图片 base64 内嵌，可整段放进首个 md 单元格）。

    动态字段：实验名称（exp_name）、学生姓名（档案 student.name，没有就沿用模板里的）、
    课程名称（档案 cover.course_name 或 label）、完成时间（date，默认今天）。
    固定字段（实验室/院系/专业/年级）直接沿用模板里的值——要改去改模板 docx。
    """
    parts = _cover_parts()
    fixed = parts.get("fixed", {})
    v = resolve(course)
    date = date or datetime.date.today().isoformat()
    if "年" not in date:
        d = datetime.date.fromisoformat(str(date)[:10])
        date = f"{d.year}年{d.month}月{d.day}日"
    name = v["student_name"] or fixed.get("学生姓名", "")
    course_name = v["cover_course_name"] or fixed.get("课程名称", "")
    rows = [
        ("学生姓名", name),
        ("课程名称", course_name),
        ("实 验 室", fixed.get("实验室", "")),
        ("院    系", fixed.get("院系", "")),
        ("专    业", fixed.get("专业", "")),
        ("年    级", fixed.get("年级", "")),
        ("完成时间", date),
    ]
    imgs = parts.get("images", [])
    seal, banner = (imgs[0], imgs[1]) if len(imgs) >= 2 else ("", "")
    field_rows = "".join(
        f'<div class="frow"><span class="flabel">{label}：</span>'
        f'<span class="fval">{val or "&nbsp;"}</span></div>'
        for label, val in rows
    )
    html = (
        '<div class="cover">\n'
        '<div class="cover-head">'
        f'<img class="seal" src="{seal}"/><img class="banner" src="{banner}"/></div>\n'
        '<div class="cover-title">实 验 报 告</div>\n'
        f'<div class="exp-line"><span class="flabel">实验名称：</span>'
        f'<span class="fval">{exp_name or "&nbsp;"}</span></div>\n'
        f"{field_rows}\n"
        "</div>\n"
        "<style>\n"
        '.cover { font-family: "SimSun","Microsoft YaHei",sans-serif; color: #000; '
        "page-break-after: always; break-after: page; }\n"
        ".cover-head { text-align: center; margin: 8mm 0 12mm; }\n"
        ".cover-head img { display: inline-block; vertical-align: middle; margin: 0 2mm; }\n"
        ".cover-head .seal { width: 0.6in; height: 0.7in; }\n"
        ".cover-head .banner { width: 5.0in; height: 0.9in; }\n"
        ".cover-title { text-align: center; font-size: 26pt; font-weight: bold; "
        "letter-spacing: 0.5em; margin: 16mm 0 12mm; }\n"
        ".exp-line { display: flex; align-items: baseline; font-size: 16pt; margin: 4mm 0 8mm; }\n"
        ".frow { display: flex; align-items: baseline; font-size: 14pt; margin: 6mm 0; }\n"
        ".flabel { flex: 0 0 30mm; white-space: nowrap; }\n"
        ".fval { flex: 1; max-width: 96mm; text-align: center; "
        "border-bottom: 1px solid #000; padding: 0 2mm 1.5mm; }\n"
        "</style>\n"
    )
    if out_path:
        with io.open(out_path, "w", encoding="utf-8") as f:
            f.write(html)
        print(f"cover -> {out_path}")
    return html


def ensure_kernel(python: str, base_name: str = "python3") -> tuple[str, str]:
    """为目标解释器造一个临时 kernelspec，返回 (kernel_name, JUPYTER_PATH)。

    为什么需要：nbconvert --execute 是按 kernelspec 名找内核的，只换跑 nbconvert 的 python
    并不会换掉 notebook 真正用的解释器——多环境机器上这会静默跑在另一个环境里。
    JUPYTER_PATH 必须是 kernels 目录的父目录，少一层就报 NoSuchKernel。
    """
    chk = subprocess.run([python, "-c", "import ipykernel"], capture_output=True, text=True)
    if chk.returncode != 0:
        raise RuntimeError(
            f"{python} 里没有 ipykernel，无法用它执行 notebook。\n"
            f"先问用户是否允许安装：{python} -m pip install ipykernel\n"
            f"或显式指定已有内核：execute(..., kernel='python3')"
        )
    import hashlib

    abspath = os.path.abspath(python)
    tag = re.sub(r"\W+", "", os.path.basename(abspath)) + hashlib.md5(abspath.encode()).hexdigest()[:8]
    name = f"nbkit-{tag}"
    jupyter_path = os.path.join(tempfile.gettempdir(), "nbkit-kernels")
    spec = os.path.join(jupyter_path, "kernels", name)
    os.makedirs(spec, exist_ok=True)
    with io.open(os.path.join(spec, "kernel.json"), "w", encoding="utf-8") as f:
        json.dump({
            "argv": [abspath, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
            "display_name": f"nbkit ({os.path.basename(abspath)})",
            "language": "python",
            # Windows 内核 stdout 默认 GBK，中文 print 会被存成乱码；强制 UTF-8
            "env": {"PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"},
        }, f, indent=2)
    return name, jupyter_path


def doctor() -> str:
    """一次性报出环境是否够跑：依赖、中文字体、浏览器、档案状态。"""
    lines = [f"python     {sys.executable}  ({sys.version.split()[0]})", f"platform   {sys.platform}"]
    for mod in ("nbformat", "nbconvert", "jupyter_client", "matplotlib", "requests"):
        try:
            __import__(mod)
            lines.append(f"依赖       OK  {mod}")
        except Exception as e:
            lines.append(f"依赖       缺  {mod}  ({type(e).__name__}: {e})")
    fonts = cjk_fonts()
    lines.append(f"中文字体   {', '.join(fonts) if fonts else '没找到 —— 图里的中文会变方框，先装一个或指定 family'}")
    br = find_browser()
    lines.append(f"PDF 引擎   {br or '没找到 Chrome/Edge —— 出 PDF 前问用户装哪个'}")
    p = profile_path()
    lines.append(f"档案       {p}  [{'已存在' if os.path.exists(p) else '不存在，首次 check 会逐项询问'}]")
    lines.append(f"凭据文件   {cred_file_path()}  [{'存在（引用式）' if os.path.exists(cred_file_path()) else '不存在，要爬取/上传时用 init --lms-user/--lms-pass 写'}]")
    if os.path.exists(p):
        try:
            prof = load_profile(p)
            miss = missing_fields(prof=prof)
            lines.append(f"档案字段   {'完整' if not miss else '待补：' + ', '.join(d for d, _ in miss)}")
            plain = [k for k, c in (prof.get("courses") or {}).items()
                     if _dig(c or {}, "lms.username") or _dig(c or {}, "lms.password")]
            if plain:
                lines.append(f"安全       发现 {len(plain)} 个条目仍把 LMS 账号明文放在档案里："
                             + "、".join(plain) + " → 跑 python nbkit.py migrate-credentials 迁移到凭据文件")
        except Exception as e:
            lines.append(f"档案       解析失败：{e}")
    print("\n".join(lines))
    return "\n".join(lines)


# --------------------------------------------------------------------------- 运行态 manifest 与门禁

def runs_root() -> str:
    """manifest 根目录：$NBKIT_STATE_DIR > <skill>/runs（不进输出目录，pack 排除，gitignore）。"""
    env = os.environ.get("NBKIT_STATE_DIR")
    if env:
        return os.path.abspath(os.path.expanduser(env))
    return os.path.join(SKILL_DIR, RUNS_DIRNAME)


def manifest_path(course: str, exp: str) -> str:
    return os.path.join(runs_root(), _safe(course), _safe(exp) + ".json")


def load_manifest(course: str, exp: str) -> dict:
    p = manifest_path(course, exp)
    if not os.path.exists(p):
        return {"course": course, "exp": exp, "audit": {}, "pdf": {}, "fixes": []}
    try:
        with io.open(p, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {"course": course, "exp": exp, "audit": {}, "pdf": {}, "fixes": []}
    data.setdefault("audit", {})
    data.setdefault("pdf", {})
    data.setdefault("fixes", [])
    return data


def save_manifest(course: str, exp: str, data: dict) -> str:
    p = manifest_path(course, exp)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    data["course"] = course
    data["exp"] = exp
    data["updatedAt"] = datetime.datetime.now().isoformat(timespec="seconds")
    tmp = p + ".tmp"
    with io.open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, p)
    return p


def _sha256_file(path: str) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def record_audit(course: str, exp: str, notebook: str, result: dict,
                 fixes: list[str] | None = None) -> str:
    """audit PASS 落 manifest，绑定源文件 sha256（换文件即失效，防"审的是另一个文件"）。"""
    m = load_manifest(course, exp)
    m["audit"] = {
        "passed": True,
        "source": os.path.abspath(notebook),
        "source_sha256": _sha256_file(notebook),
        "cells": result.get("cells"),
        "images": result.get("images"),
        # 排版硬规范：超宽行数随 PASS 一起存，pdf/deliver 的门禁据此拒绝（0 才放行）
        "long_lines": int(result.get("long_lines") or 0),
        "max_code_line": int(result.get("max_code_line") or DEFAULT_MAX_CODE_LINE),
        "at": datetime.datetime.now().isoformat(timespec="seconds"),
    }
    for note in (fixes or []):
        if note:
            m["fixes"].append({"at": datetime.datetime.now().isoformat(timespec="seconds"),
                               "note": note})
    p = save_manifest(course, exp, m)
    print(f"audit recorded -> {p}")
    return p


def clear_audit(course: str, exp: str, why: str = "") -> None:
    """FAIL / 重跑前清掉旧 PASS——上一次的绿灯不能证明这一次的文件。"""
    m = load_manifest(course, exp)
    if not m.get("audit"):
        return
    m["audit"] = {}
    if why:
        m["auditClearedBecause"] = why
    save_manifest(course, exp, m)
    print(f"audit 记录已清空（{why or '重跑'}）：{manifest_path(course, exp)}")


def gate_bypassed() -> bool:
    """逃生口：仅用于迁移旧项目，正常流程不该用。"""
    return os.environ.get("NBKIT_GATE", "").strip().lower() in ("off", "0", "false", "no")


def _require_gate(stage: str, course: str, exp: str, notebook: str | None = None) -> dict:
    """硬门禁：deliver / pdf / upload 必须建立在"audit PASS + 源文件未变"之上。

    upload 还额外要求人抽查过 PDF（第一道门 gate set --pdf-checked）。
    """
    if gate_bypassed():
        print(f"警告：NBKIT_GATE=off，{stage} 跳过门禁校验（迁移旧项目专用）")
        return load_manifest(course, exp)
    m = load_manifest(course, exp)
    audit = m.get("audit") or {}
    if not audit.get("passed"):
        raise RuntimeError(
            f"{stage} 被门禁拒绝：「{exp}」没有 audit PASS 记录。\n"
            f"先真跑并记录：python nbkit.py run <draft.ipynb> --course {course}\n"
            f"  python nbkit.py audit <draft.ipynb> --course {course} --exp \"{exp}\" --record\n"
            f"manifest：{manifest_path(course, exp)}"
        )
    if notebook and os.path.exists(notebook):
        cur = _sha256_file(notebook)
        if audit.get("source_sha256") and cur != audit["source_sha256"]:
            raise RuntimeError(
                f"{stage} 被门禁拒绝：源 notebook 在 audit 之后被改过（sha256 不一致）。\n"
                f"重跑 audit --record 再继续：python nbkit.py audit <draft.ipynb> "
                f"--course {course} --exp \"{exp}\" --record"
            )
    # 排版硬规范：最后一次 audit 记录里还有超宽行，就不许出 PDF / 交付（PDF 会折行、长 token 被裁）
    long_n = int(audit.get("long_lines") or 0)
    if long_n > 0 and stage in ("pdf", "deliver"):
        limit = audit.get("max_code_line") or DEFAULT_MAX_CODE_LINE
        raise RuntimeError(
            f"{stage} 被门禁拒绝：最后一次 audit 记录里还有 {long_n} 行超过 {limit} 显示列，"
            "生成的 PDF 会折行、长 token 会被裁掉。\n"
            f"先看清单：python nbkit.py lint <draft.ipynb>\n"
            "按 cell/行号**重构换行**（括号续行、相邻字面量，不删内容）后重跑：\n"
            f"  run（如需）→ audit --course {course} --exp \"{exp}\" --record → {stage}\n"
            "确有不可拆的长 token：调大档案 tools.notebook.max_code_line（40–200），"
            f"再 audit --record 一次。manifest：{manifest_path(course, exp)}"
        )
    if stage == "upload":
        pdf = m.get("pdf") or {}
        if not pdf.get("path"):
            raise RuntimeError(
                "upload 被门禁拒绝：manifest 里没有 PDF 记录。先出 PDF：\n"
                f"  python nbkit.py pdf <notebook> --course {course} --exp \"{exp}\""
            )
        if not pdf.get("checked"):
            raise RuntimeError(
                "upload 被门禁拒绝：人还没抽查 PDF（第一道门）。\n"
                "把 PDF 路径/页数/大小与 audit 摘要给用户看一眼，确认合格后落盘：\n"
                f"  python nbkit.py gate set --course {course} --exp \"{exp}\" --pdf-checked"
            )
    return m


def asks_path(course: str) -> str:
    """每次实验的问询记忆：runs/<course>/last_asks.json（特殊要求等下次预填）。"""
    return os.path.join(runs_root(), _safe(course), "last_asks.json")


ASK_KEYS = ("experiment_name", "special_requirements", "crawl_url", "data_paths", "upload_url")


def asks_get(course: str) -> dict:
    p = asks_path(course)
    if not os.path.exists(p):
        return {}
    try:
        with io.open(p, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def asks_set(course: str, **fields) -> dict:
    """只接受 ASK_KEYS 里的键；空值不写入（"没有"= 不预填）。"""
    data = asks_get(course)
    changed = {}
    for k, v in fields.items():
        if k not in ASK_KEYS or v in (None, "", []):
            continue
        data[k] = v
        changed[k] = v
    data["updatedAt"] = datetime.datetime.now().isoformat(timespec="seconds")
    p = asks_path(course)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with io.open(p, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"asks updated -> {p}")
    for k, v in changed.items():
        print(f"  {k} = {v}")
    return data


def asks_show(course: str) -> dict:
    data = asks_get(course)
    if not data:
        print(f"（没有问询记忆：{asks_path(course)}）\n"
              "第一次做这门课的实验时正常问用户；问到后用 asks set 落盘，下次预填。")
        return {}
    print(f"上次问询 {asks_path(course)}")
    for k in ASK_KEYS:
        if data.get(k):
            print(f"  {k} = {data[k]}")
    print("（预填用：把上次的「特殊要求」等复述给用户确认，不要直接当本次答案）")
    return data


def _find_exp_for_path(course: str, path: str) -> str | None:
    """pdf 没显式给 --exp 时，按 manifest 里记录的交付/PDF 路径反查实验名。"""
    root = os.path.join(runs_root(), _safe(course))
    if not os.path.isdir(root):
        return None
    target = os.path.normcase(os.path.abspath(path))
    for fn in os.listdir(root):
        if not fn.endswith(".json"):
            continue
        try:
            with io.open(os.path.join(root, fn), encoding="utf-8") as f:
                m = json.load(f)
        except (OSError, ValueError):
            continue
        for p in ((m.get("delivered") or {}).get("path"), (m.get("pdf") or {}).get("path"),
                  (m.get("audit") or {}).get("source")):
            if p and os.path.normcase(os.path.abspath(p)) == target:
                return m.get("exp")
    return None


def gate_set(course: str, exp: str, pdf_checked: bool | None = None,
             pdf_path: str | None = None, upload_url: str | None = None,
             fix: str | None = None) -> dict:
    """人确认结果落盘：第一道门 --pdf-checked；也可记录上传地址与自修复说明。"""
    m = load_manifest(course, exp)
    if pdf_checked is True:
        pdf = m.setdefault("pdf", {})
        if not pdf.get("path") and pdf_path:
            pdf["path"] = os.path.abspath(pdf_path)
        if not pdf.get("path"):
            raise RuntimeError(
                f"「{exp}」还没有 PDF 记录，不能标记为已抽查。\n"
                f"先跑 pdf --exp \"{exp}\"，或用 --pdf-path 指到实际文件。"
            )
        pdf["checked"] = True
        pdf["checkedAt"] = datetime.datetime.now().isoformat(timespec="seconds")
    elif pdf_checked is False:
        m.setdefault("pdf", {})["checked"] = False
    if pdf_path:
        m.setdefault("pdf", {})["path"] = os.path.abspath(pdf_path)
    if upload_url:
        m["upload_url"] = upload_url
    if fix:
        m["fixes"].append({"at": datetime.datetime.now().isoformat(timespec="seconds"),
                           "note": fix})
    p = save_manifest(course, exp, m)
    print(f"gate updated -> {p}")
    return m


def gate_show(course: str, exp: str) -> dict:
    m = load_manifest(course, exp)
    audit, pdf = m.get("audit") or {}, m.get("pdf") or {}
    lines = [
        f"manifest {manifest_path(course, exp)}",
        f"条目     {course} / {exp}",
        f"audit    {'PASS' if audit.get('passed') else '未通过'}"
        + (f"  {audit.get('at')}  sha256={str(audit.get('source_sha256'))[:12]}…" if audit.get("passed") else ""),
        f"PDF      {pdf.get('path') or '（无记录）'}"
        + (f"  {pdf.get('pages')} 页" if pdf.get("pages") else "")
        + ("  [人已抽查]" if pdf.get("checked") else "  [未抽查]"),
        f"交付     {(m.get('delivered') or {}).get('path') or '（未交付）'}",
        f"上传     {m.get('upload_url') or '（未记录）'}",
        f"自修复   {len(m.get('fixes') or [])} 条",
    ]
    for f in (m.get("fixes") or []):
        lines.append(f"         - {f.get('note')}")
    print("\n".join(lines))
    return m



def MD(text: str):
    return ("md", text.strip())


def CODE(text: str):
    return ("code", text.strip())


def build(cells, out_path: str, kernel: str | None = None, display_name: str | None = None,
          course: str | None = None) -> str:
    """cells: [(kind, source)] 或 cells.json 读出来的 list[dict]。内核名默认取档案该条目配置。"""
    import nbformat as nbf

    if kernel is None:
        prof = load_profile()
        if course or prof.get("default_course") or len(prof.get("courses", {}) or {}) == 1:
            key = course_key(prof, course)[0]
            kernel = _dig(prof, f"courses.{key}.kernel") or "python3"
            display_name = display_name or _dig(prof, f"courses.{key}.display_name") or kernel
        else:
            kernel, display_name = "python3", "Python 3"
    nb = nbf.v4.new_notebook()
    nb.metadata.update({
        "kernelspec": {"display_name": display_name or kernel, "language": "python", "name": kernel},
        "language_info": {"name": "python"},
    })
    norm = [(c["type"], c["source"]) if isinstance(c, dict) else c for c in cells]
    nb.cells = [
        nbf.v4.new_markdown_cell(s) if k in ("md", "markdown") else nbf.v4.new_code_cell(s)
        for k, s in norm
    ]
    os.makedirs(os.path.dirname(os.path.abspath(out_path)) or ".", exist_ok=True)
    nbf.write(nb, out_path)
    md = sum(1 for k, _ in norm if k in ("md", "markdown"))
    print(f"built {out_path}: {len(norm)} cells ({md} md / {len(norm) - md} code)")
    return out_path


def execute(path: str, timeout: int = 600, python: str | None = None, course: str | None = None,
            kernel: str | None = None) -> str:
    """就地执行，把输出写回 ipynb。没跑过的 notebook 不算交付。

    解释器优先级：显式 python > 档案该条目的 python > 当前进程。
    除非显式传 kernel，否则为该解释器临时注册内核，保证"跑的就是档案里那个环境"。
    """
    py = python or (resolve(course)["python"] if course else sys.executable)
    args = [py, "-m", "nbconvert", "--to", "notebook", "--execute", "--inplace",
            path, f"--ExecutePreprocessor.timeout={timeout}"]
    env = dict(os.environ)
    if kernel:
        args.append(f"--ExecutePreprocessor.kernel_name={kernel}")
    else:
        kn, jp = ensure_kernel(py)
        args.append(f"--ExecutePreprocessor.kernel_name={kn}")
        env["JUPYTER_PATH"] = jp + os.pathsep + env.get("JUPYTER_PATH", "")
    print(f"execute {path}  python={py}  kernel={kernel or 'nbkit 临时内核'}")

    r = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace",
                       timeout=timeout + 120, env=env)
    tail = [ln for ln in (r.stdout + r.stderr).splitlines() if "NbConvertApp" in ln or "Error" in ln]
    print("\n".join(tail[-4:]) or f"nbconvert rc={r.returncode}")
    if r.returncode != 0:
        raise RuntimeError(f"执行失败：{path}\n{(r.stderr or '')[-1500:]}")
    return path


def _display_width(line: str) -> int:
    """按终端/打印的显示列算宽度：全角与宽字符（中文、全角标点）算 2 列，tab 算 4 列。"""
    import unicodedata
    width = 0
    for ch in line.expandtabs(4):
        width += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return width


def max_code_line(prof: dict | None = None) -> int:
    """单行上限：档案 tools.notebook.max_code_line（40–200 才认），否则默认 80。"""
    try:
        n = int(_dig(prof if prof is not None else load_profile(),
                     "tools.notebook.max_code_line"))
        return n if 40 <= n <= 200 else DEFAULT_MAX_CODE_LINE
    except (ProfileError, OSError, TypeError, ValueError):
        return DEFAULT_MAX_CODE_LINE


def scan_long_lines(path: str, max_len: int | None = None,
                    include_md: bool = False) -> list[dict]:
    """找代码单元格里超宽的行（PDF 页宽折行的根因）。返回结构化结果，不打印。"""
    import nbformat as nbf

    limit = max_len or max_code_line()
    nb = nbf.read(path, as_version=4)
    bad: list[dict] = []
    for i, c in enumerate(nb.cells):
        if c.cell_type == "markdown" and not include_md:
            continue
        if c.cell_type not in ("code", "markdown"):
            continue
        for ln, line in enumerate((c.source or "").splitlines(), 1):
            if not line.strip():
                continue
            width = _display_width(line)
            if width > limit:
                bad.append({"cell": i, "line": ln, "width": width,
                            "text": line.strip()})
    return bad


def lint(path: str, max_len: int | None = None, include_md: bool = False) -> list[dict]:
    """检查代码单元格单行宽度；超宽逐条列出，供 agent 改成括号续行后重跑。

    规范：单行 ≤ 80 显示列（中文算 2 列）。超了转 A4 PDF 会被页宽折行，
    长表达式还会右侧截断——不是"能跑就行"，是交付质量的一部分。
    只读不改文件：改法只有"重构换行"，**绝不允许**删代码、截字符串、加省略号来凑宽度；
    打印 CSS 也不裁剪内容（超宽行只会断行，不会丢字）。
    """
    limit = max_len or max_code_line()
    bad = scan_long_lines(path, limit, include_md)
    if not bad:
        print(f"排版 ok：没有超过 {limit} 显示列的行")
        return []
    print(f"排版：{len(bad)} 行超过 {limit} 显示列（PDF 会被页宽折行/截断）：")
    for f in bad:
        snippet = f["text"]
        if _display_width(snippet) > 60:
            snippet = snippet[:30] + "…"
        print(f"  [cell {f['cell']} 第 {f['line']} 行] {f['width']} 列  {snippet}")
    print("改法：用括号续行（Python 隐式拼接）、长字符串拆成相邻字面量、长参数一行一个。")
    print("只许重构换行，不许删代码/截断字符串/加省略号：内容必须一字不少，执行结果必须不变。")
    return bad


def audit(path: str, wide: int = 200, strict: bool = True, course: str | None = None,
          exp: str | None = None, record: bool = False,
          fixes: list[str] | None = None, strict_lines: bool = False,
          max_line: int | None = None) -> dict:
    """打印每个代码单元格的结论性输出供人和课件对数；有 error 直接抛，疑似空跑给警告。

    对数看什么：样本数、缺失值数、指标值、分类报告——逐项和课件的 Out[n] 比。
    排版硬规范：代码单元格单行 ≤ 80 显示列；超宽默认只警告（列出 cell/行号），
    --strict-lines 时按失败处理，与报错/空跑同等对待。
    --record 把 PASS 写进 runs/<course>/<exp>.json（deliver/pdf/upload 的机器门禁依据）；
    FAIL 会先清空旧 PASS 再抛错，避免上一次的绿灯替这一次背书。
    """
    import nbformat as nbf

    if record and not (course and exp):
        raise RuntimeError("--record 需要同时给 --course 与 --exp（manifest 按课程+实验名归档）。")

    limit = max_line or max_code_line()
    nb = nbf.read(path, as_version=4)
    imgs, errs, empty, md = 0, [], [], 0
    for i, c in enumerate(nb.cells):
        if c.cell_type != "code":
            md += 1
            continue
        src = (c.source or "").strip()
        outs = c.get("outputs", [])
        for o in outs:
            t = o.get("output_type")
            if t == "stream":
                print(f"[{i}] OUT:", o["text"].strip()[:wide].replace("\n", " | "))
            elif t == "execute_result":
                print(f"[{i}] RES:", str(o["data"].get("text/plain", "")).strip()[:wide].replace("\n", " | "))
            elif t == "display_data" and "image/png" in o.get("data", {}):
                imgs += 1
                print(f"[{i}] <图 {imgs}>")
            elif t == "error":
                errs.append(f"[{i}] {o['ename']}: {o['evalue']}")
        if not outs and _expects_output(src):
            empty.append(i)
    long_lines = scan_long_lines(path, limit)
    print(f"cells: {len(nb.cells)} ({md} md / {len(nb.cells) - md} code)  图: {imgs}  "
          f"error: {len(errs)}  超宽行: {len(long_lines)}")
    if empty:
        print(f"疑似空跑（表达式单元格没有任何输出，多半是没真执行）：单元格 {empty}")
    if long_lines:
        warn = "（按硬规范计为失败）" if strict_lines else "（建议先改再交付）"
        print(f"排版：{len(long_lines)} 行超过 {limit} 显示列{warn}：")
        for f in long_lines[:8]:
            print(f"  [cell {f['cell']} 第 {f['line']} 行] {f['width']} 列")
        if len(long_lines) > 8:
            print(f"  …还有 {len(long_lines) - 8} 行，跑 lint 看全部")
        print("  改法：重构换行（括号续行/相邻字面量），不要删内容、截字符串或加省略号。")

    result = {"errors": errs, "images": imgs, "empty_output_cells": empty,
              "cells": len(nb.cells), "long_lines": len(long_lines),
              "max_code_line": limit}
    passed = not errs and not (empty and strict) and not (strict_lines and long_lines)
    if record:
        if passed:
            record_audit(course, exp, path, result, fixes)
        else:
            clear_audit(course, exp, "本次 audit 未通过")
    if errs:
        raise RuntimeError("notebook 里有报错单元格：\n" + "\n".join(errs))
    if empty and strict:
        raise RuntimeError("有单元格没产出输出，先确认 execute 是否真的跑过（空输出的 notebook 不能交）")
    if strict_lines and long_lines:
        raise RuntimeError(
            f"有 {len(long_lines)} 行超过 {limit} 显示列（PDF 会折行/截断）："
            + ", ".join(f"cell {f['cell']} 行 {f['line']}" for f in long_lines[:6])
            + "\n跑 lint <notebook> 看全部，用括号续行重构换行后重跑 run + audit --record。"
            "\n注意：只改换行与缩进，不删代码、不截字符串、不加省略号——执行结果必须一字不差。"
        )
    print("audit ok: 0 error")
    return result


def trim_outputs(path: str, max_lines: int = 60, max_chars: int = 2000) -> dict:
    """截断过长的单元格输出（dir()、整表 print 这类），避免 PDF 翻页爆炸。

    只动输出文本，不碰代码；中间省略处留一行标记。audit 之后、deliver/pdf 之前跑。
    """
    import nbformat as nbf

    nb = nbf.read(path, as_version=4)
    cut = 0
    for i, c in enumerate(nb.cells):
        if c.cell_type != "code":
            continue
        for o in c.get("outputs", []):
            t = o.get("output_type")
            if t == "stream":
                text = o.get("text", "") or ""
                lines = text.splitlines()
                if len(lines) > max_lines:
                    o["text"] = "\n".join(lines[:max_lines]) + (
                        f"\n…（输出过长，省略 {len(lines) - max_lines} 行）\n")
                    cut += 1
            elif t in ("execute_result", "display_data"):
                data = o.get("data", {})
                tp = data.get("text/plain", "")
                if isinstance(tp, list):
                    tp = "".join(tp)
                if isinstance(tp, str):
                    lines = tp.splitlines()
                    if len(lines) > max_lines:
                        tp = "\n".join(lines[:max_lines]) + (
                            f"\n…（输出过长，省略 {len(lines) - max_lines} 行）")
                        cut += 1
                    if len(tp) > max_chars:
                        tp = tp[:max_chars] + (
                            f"\n…（输出过长，省略 {len(tp) - max_chars} 字符）")
                        cut += 1
                    data["text/plain"] = tp
    nbf.write(nb, path)
    print(f"trim {path}: 截断 {cut} 处（> {max_lines} 行 / > {max_chars} 字符）")
    return {"cut": cut}


def _expects_output(src: str) -> bool:
    """最后一行是裸表达式 / head / plot / describe 这类，执行后应该有输出。"""
    if not src:
        return False
    last = [ln for ln in src.splitlines() if ln.strip() and not ln.strip().startswith("#")][-1]
    if re.match(r"^\s*(import |from |%|!|@)", last):
        return False
    if re.search(r"=\s*[^=]", last) and not last.lstrip().startswith(("df[", "plt.")):
        return False
    if re.search(r"\.(head|tail|info|describe|shape|value_counts|plot|show|display|hist|bar|"
                 r"corr|count|sum|mean|median|max|min|std|unique|nunique|to_string|to_frame|"
                 r"heatmap|boxplot|scatter)\b", last):
        return True
    if re.match(r"^\s*(print|display)\s*\(", last):
        return True
    return bool(re.match(r"^[A-Za-z_][\w.\[\]'\"]*$", last.strip()))


def _move_safe(src: str, dst: str) -> str:
    """os.replace 失败（跨盘/文件被占）时回退 copy2 + 删除，并校验大小，绝不半途而废。"""
    os.makedirs(os.path.dirname(os.path.abspath(dst)) or ".", exist_ok=True)
    try:
        os.replace(src, dst)
        return dst
    except OSError as e:
        print(f"提示：直接搬移失败（{type(e).__name__}），改用复制+删除（跨盘/占用常见）")
    size = os.path.getsize(src)
    shutil.copy2(src, dst)
    if os.path.getsize(dst) != size:
        raise RuntimeError(f"搬移校验失败：{dst} 大小 {os.path.getsize(dst)} != 源 {size}，源文件保留未删。")
    os.remove(src)
    return dst


def deliver(path: str, exp_name: str, course: str | None = None, dest_dir: str | None = None,
            student_id: str | None = None, student_name: str | None = None, pattern: str | None = None,
            force: bool = False) -> str:
    """按档案 deliver_pattern 重命名并落到该条目的 output_dir。

    门禁：必须已有 audit PASS 且源 notebook 未被改过（manifest 的 sha256 比对）。
    同 stem 的 .pdf / .html 兄弟文件一并搬走并改名——验证段先出 PDF、交付段再命名的前提。
    实验名取课件文件名，不要自己发挥。显式参数只用于本次覆盖，长期值请写回档案。
    """
    v = resolve(course)
    _require_gate("deliver", v["course"], exp_name, notebook=path)
    sid = student_id or v["student_id"]
    name = student_name or v["student_name"]
    dest = os.path.expanduser(dest_dir or v["output_dir"])
    stem = _safe((pattern or v["pattern"]).format(id=sid, name=name, exp=exp_name))
    os.makedirs(dest, exist_ok=True)
    new = os.path.join(dest, stem + ".ipynb")
    if os.path.abspath(new) == os.path.abspath(path):
        print(f"已在目标位置 -> {new}")
        _record_delivered(v["course"], exp_name, new)
        return new

    base = os.path.splitext(os.path.abspath(path))[0]
    moves: list[tuple[str, str]] = []
    for ext in (".ipynb", ".pdf", ".html"):
        src = base + ext
        if os.path.exists(src):
            moves.append((src, os.path.join(dest, stem + ext)))
    if not moves:
        moves = [(path, new)]

    conflicts = [dst for src, dst in moves
                 if os.path.abspath(src) != os.path.abspath(dst) and os.path.exists(dst)]
    if conflicts and not force:
        raise RuntimeError(
            "目标已存在，不覆盖：\n  " + "\n  ".join(conflicts)
            + "\n确认要替换就加 --force，或换实验名。"
        )
    for src, dst in moves:
        if os.path.abspath(src) == os.path.abspath(dst):
            continue
        _move_safe(src, dst)
        print(f"moved -> {dst}")
    _record_delivered(v["course"], exp_name, new,
                      pdf_path=os.path.join(dest, stem + ".pdf"))
    return new


def _record_delivered(course: str, exp: str, path: str, pdf_path: str | None = None) -> None:
    m = load_manifest(course, exp)
    m["delivered"] = {"path": os.path.abspath(path),
                      "at": datetime.datetime.now().isoformat(timespec="seconds")}
    audit = m.get("audit") or {}
    # 内容没变（只是改名搬运），把 source 指到新位置，避免 manifest 里留一个已不存在的路径
    if audit.get("passed") and audit.get("source"):
        audit["source"] = os.path.abspath(path)
        m["audit"] = audit
    if pdf_path and os.path.exists(pdf_path):
        pdf = m.setdefault("pdf", {})
        if pdf.get("path") and os.path.abspath(pdf["path"]) != os.path.abspath(pdf_path):
            print(f"提示：PDF 随交付一起改名 -> {pdf_path}（manifest 已同步）")
        pdf["path"] = os.path.abspath(pdf_path)
    save_manifest(course, exp, m)


def _safe(name: str) -> str:
    return re.sub(r'[<>:"/\\|?*]', "-", name).strip()


PRINT_CSS = """
<style>
@page { size: A4; margin: 14mm 12mm; }
html, body { background: #fff; }
.jp-Notebook { padding: 0; max-width: 100%; }
h1 { font-size: 22px; margin: 6px 0 12px; }
h2 { font-size: 18px; margin: 22px 0 8px; border-bottom: 2px solid #e0e0e0; padding-bottom: 4px; }
h3 { font-size: 15px; margin: 16px 0 6px; }
p, li { font-size: 13px; line-height: 1.75; }
.jp-RenderedHTMLCommon p { margin: 6px 0; }
.jp-InputArea-editor, .jp-OutputArea pre, .jp-RenderedText { font-size: 11.5px !important; line-height: 1.5; }
/* 代码/输出按原样换行显示：不做 overflow 裁剪，不丢字。
   overflow-wrap:anywhere 只是"实在放不下时允许在 token 内断行"的兜底；
   正常交付要求源码单行 ≤80 显示列，走不到这个兜底。 */
pre { white-space: pre-wrap !important; overflow-wrap: anywhere; }
.jp-Cell { page-break-inside: avoid; break-inside: avoid; margin-bottom: 10px; }
h2, h3 { page-break-after: avoid; }
img { max-width: 100%; }
.jp-RenderedHTMLCommon table, .jp-RenderedHTMLCommon tbody tr td { font-size: 11.5px; }
</style>
"""


def watermark_setting(prof: dict | None = None) -> dict:
    """水印配置 tools.print_pdf.watermark {mode, text}；缺字段 mode=ask（初始化问一次落盘）。"""
    prof = prof if prof is not None else load_profile()
    wm = _dig(prof, "tools.print_pdf.watermark") or {}
    mode = str(wm.get("mode") or "ask").lower()
    if mode not in ("ask", "always", "never"):
        mode = "ask"
    return {"mode": mode, "text": wm.get("text") or ""}


def _wm_default_text(prof: dict) -> str:
    sid, name = _dig(prof, "student.id"), _dig(prof, "student.name")
    return " ".join(x for x in (sid, name) if x) or "水印"


def watermark_html(text: str, opacity: float = 0.1) -> str:
    """打印水印层：position:fixed 满屏 div + 内联 SVG 平铺斜排文字。

    Chrome 打印时 fixed 元素每页重复 → 封面到末页全带水印；内联 SVG 属正文内容
    （和图一样），不受"是否打印背景"开关影响。自定义文字做 XML 转义。
    """
    import html as _html
    tile_w = max(240, len(text) * 18 + 60)
    return (
        '<style>.nbkit-wm { position: fixed; top: 0; left: 0; width: 100%; height: 100%; '
        f'z-index: 9999; pointer-events: none; opacity: {opacity}; }}</style>\n'
        '<div class="nbkit-wm" aria-hidden="true">\n'
        '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">\n'
        f'<defs><pattern id="nbkit-wm-p" width="{tile_w}" height="200" patternUnits="userSpaceOnUse" '
        'patternTransform="rotate(-30)">\n'
        '<text x="10" y="100" font-size="18" fill="#000" font-family="SimSun, Microsoft YaHei, sans-serif">'
        f'{_html.escape(text)}</text>\n'
        '</pattern></defs>\n'
        '<rect width="100%" height="100%" fill="url(#nbkit-wm-p)"/>\n'
        '</svg>\n</div>\n'
    )


def to_pdf(ipynb_path: str, course: str | None = None, browser: str | None = None,
           keep_html: bool = False, watermark: str | None = None, no_watermark: bool = False,
           exp: str | None = None) -> str:
    """ipynb -> lab 模板 HTML（注入打印 CSS 与可选水印）-> 无头浏览器打印 A4。

    不走 LaTeX：notebook 里的中文标题/注释过 LaTeX 容易丢字形，浏览器链路出的是 Skia/PDF，中文和图都稳。
    浏览器优先级：显式 browser > 档案 > 自动探测（Chrome/Edge 任一）。
    水印优先级：no_watermark > watermark 文字 > 档案 mode（always 加 / never 不加 /
    ask 需显式旗标，否则提醒并不加）。文字留空默认"学号 姓名"。
    门禁：必须已有 audit PASS（--exp 或按 manifest 路径反查）；出完把 PDF 记录写回 manifest，
    checked 重置为 False——重新出过的 PDF 必须重新由人抽查。
    """
    from nbconvert import HTMLExporter

    prof = load_profile()
    v = resolve(course)
    exp = exp or _find_exp_for_path(v["course"], ipynb_path)
    if not exp:
        raise RuntimeError(
            "pdf 需要实验名来做门禁与归档：加 --exp \"<实验名>\"（与 audit --record 时一致）。\n"
            f"manifest 目录：{os.path.join(runs_root(), _safe(v['course']))}"
        )
    _require_gate("pdf", v["course"], exp, notebook=ipynb_path)

    br = browser or v["browser"] or find_browser()
    if not br or not os.path.exists(br):
        raise ProfileError(f"没找到可用的无头浏览器（试了：{br or '档案未记录且自动探测失败'}）。\n"
                           "问用户本机 Chrome/Edge 装在哪，再 python nbkit.py set tools.print_pdf.path=...")
    if not _dig(prof, "tools.print_pdf.path"):
        print(f"提示：档案未记录浏览器，本次用 {br}；落盘 python nbkit.py set tools.print_pdf.path={br}")

    wm = watermark_setting(prof)
    if no_watermark:
        wm_text = None
    elif watermark is not None:
        wm_text = watermark.strip() or _wm_default_text(prof)
    elif wm["mode"] == "always":
        wm_text = wm["text"] or _wm_default_text(prof)
    elif wm["mode"] == "never":
        wm_text = None
    else:
        wm_text = None
        print("提示：档案水印 mode=ask 且未显式给 --watermark/--no-watermark，本次不加；"
              "需要就问用户后带 --watermark [文字] 重跑。")

    # 必须绝对路径：无头模式的 --print-to-pdf 按浏览器自己的 cwd 解析相对路径，Windows 上会报 0x5 拒绝访问
    base = os.path.abspath(ipynb_path).rsplit(".", 1)[0]
    html, pdf = base + ".html", base + ".pdf"
    body, _ = HTMLExporter(template_name="lab").from_filename(ipynb_path)
    assert "</head>" in body, "HTML 模板结构变了，检查 nbconvert 版本"
    body = body.replace("</head>", PRINT_CSS + "</head>", 1)
    if wm_text:
        assert "</body>" in body, "HTML 模板结构变了，检查 nbconvert 版本"
        body = body.replace("</body>", watermark_html(wm_text) + "</body>", 1)
        print(f"水印：{wm_text}")
    io.open(html, "w", encoding="utf-8").write(body)

    r = subprocess.run(
        [br, "--headless=new", "--disable-gpu", "--no-sandbox", "--no-pdf-header-footer",
         "--virtual-time-budget=20000", "--run-all-compositor-stages-before-draw",
         f"--print-to-pdf={pdf}", "file:///" + os.path.abspath(html).replace("\\", "/")],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300,
    )
    if r.returncode != 0 or not os.path.exists(pdf):
        raise RuntimeError(f"{br} 打印失败 rc={r.returncode}\n{(r.stderr or '')[-500:]}")
    if not keep_html:
        os.remove(html)
    pages = _page_count(pdf)
    print(f"{pdf}: {os.path.getsize(pdf) // 1024} KB" + (f", {pages} 页" if pages else ""))

    m = load_manifest(v["course"], exp)
    m["pdf"] = {
        "path": os.path.abspath(pdf),
        "pages": pages,
        "size": os.path.getsize(pdf),
        "sha256": _sha256_file(pdf),
        "at": datetime.datetime.now().isoformat(timespec="seconds"),
        "checked": False,      # 新出的 PDF 必须重新由人抽查（第一道门）
    }
    save_manifest(v["course"], exp, m)
    print(f"提示：PDF 已记录，人抽查封面/图表/末页确认合格后落盘门禁：\n"
          f"  python nbkit.py gate set --course {v['course']} --exp \"{exp}\" --pdf-checked")
    return pdf


def _page_count(pdf: str):
    for mod in ("pypdf", "PyPDF2"):
        try:
            m = __import__(mod)
            return len(m.PdfReader(pdf).pages)
        except Exception:
            continue
    return None


def cleanup(*paths: str) -> None:
    """临时件收干净：构建脚本、中间 HTML 删掉，交付目录只留 .ipynb + .pdf + data/。"""
    for p in paths:
        if p and os.path.exists(p):
            os.remove(p)
            print("removed", p)


# --------------------------------------------------------------------------- 爬取 LMS

def crawl(args: list[str], course: str | None = None, out_dir: str | None = None) -> list[str]:
    """调用 scripts/crawl_lms.py 爬 LMS 课件页，md 落到 out_dir。

    base 来自档案 lms.base，账号密码来自凭据文件；缺了就抛标准题面，问完落盘再跑。
    返回本次新爬下来的 md 文件列表——文件名就是页面标题，标题就是实验名。
    """
    script = os.path.join(SCRIPTS_DIR, "crawl_lms.py")
    v = resolve(course)
    lms = v["lms"]
    _require_lms_credentials(v, "爬取 LMS 课件")
    out = out_dir or os.path.join(v["output_dir"], "courseware")
    out = os.path.abspath(os.path.expanduser(out))
    os.makedirs(out, exist_ok=True)
    env = dict(os.environ)
    env["LMS_USERNAME"] = lms["username"] or ""
    env["LMS_PASSWORD"] = lms["password"] or ""
    env["LMS_BASE"] = lms["base"] or DEFAULT_LMS_BASE
    env["LMS_COURSE_ID"] = lms.get("course_id") or ""
    before = set(os.listdir(out))
    print(f"crawl: {lms['base']}  ->  {out}")
    r = subprocess.run([sys.executable, script, *args], cwd=out, env=env,
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.stdout:
        print(r.stdout[-3000:])
    if r.returncode != 0:
        raise RuntimeError(f"爬取失败 rc={r.returncode}\n{(r.stderr or '')[-1500:]}")
    # 单 URL 爬过一次就把课程号落盘，批量模式（--batch）才能自己拼 URL。
    cid = _course_id_from_args(args)
    if cid and str(v["lms"].get("course_id") or "") != cid:
        save_profile({"courses": {v["course"]: {"lms": {"course_id": cid}}}})
    new = sorted(f for f in os.listdir(out) if f.endswith(".md") and f not in before)
    for f in new:
        print(f"crawled -> {os.path.join(out, f)}")
    return [os.path.join(out, f) for f in new]


def _course_id_from_args(args: list[str]) -> str:
    """从 crawl 参数里的单 URL 解析课程号；批量模式拿不到就返回空。"""
    for a in args:
        if a.startswith("--") or not a.strip():
            continue
        m = re.search(r"/courses/(\d+)/assignments/\d+", a)
        if m:
            return m.group(1)
    return ""


# --------------------------------------------------------------------------- 凭据迁移

def migrate_credentials(path: str | None = None) -> dict:
    """把档案里明文的 lms.username/password 搬进凭据文件，档案只留 cred_file 引用。

    幂等：再次运行没有可搬项就什么都不改。先写文件并回读校验，成功后才清档案，
    不打印任何凭据、不留明文备份。
    """
    p = path or profile_path()
    prof = load_profile(p)
    courses = prof.get("courses") or {}
    moved, half, already = [], [], []
    for key, c in courses.items():
        lms = (c or {}).get("lms") or {}
        user, pwd = lms.get("username"), lms.get("password")
        if not (user or pwd):
            if lms.get("cred_file"):
                already.append(key)
            continue
        if not (user and pwd):
            half.append(key)          # 只有一半：不搬，等补全后再迁（半份凭据搬过去等于谎报"已登记"）
            continue
        _lms().save_credentials(key, user, pwd)
        moved.append(key)

    if moved:
        for key in moved:
            lms = prof["courses"][key].setdefault("lms", {})
            lms.pop("username", None)
            lms.pop("password", None)
            lms["cred_file"] = CRED_NAME
        _write_profile(prof, p)

    if moved:
        print(f"migrated {len(moved)} -> {cred_file_path()}：{'、'.join(moved)}")
        print("档案里的明文账号密码已删除，只保留 lms.cred_file 引用；内容未打印、未备份。")
    else:
        print("没有需要迁移的明文凭据（幂等：已是引用式 或 档案里没有账号密码）。")
    if half:
        print("跳过（只有账号或只有密码，不完整）：" + "、".join(half)
              + "\n补全后重跑：init --course <k> --lms-user ... --lms-pass ...")
    if already:
        print("已是引用式：" + "、".join(already))
    return {"moved": moved, "half": half, "already": already}


# --------------------------------------------------------------------------- 上传日志

LOG_MAX_BYTES = 512 * 1024
LOG_MAX_LINES = 500
LOG_EVENTS = ("dryrun", "refuse", "submit", "verify")
LOG_FIELDS = ("course", "exp", "url", "title", "files", "mode", "has_submission",
              "reason", "workflow_state", "submitted_at", "attempt", "attachments")


def logs_root() -> str:
    env = os.environ.get("NBKIT_LOG_DIR")
    if env:
        return os.path.abspath(os.path.expanduser(env))
    return os.path.join(SKILL_DIR, LOGS_DIRNAME)


def upload_log_path() -> str:
    return os.path.join(logs_root(), "upload.jsonl")


def _rotate_log(path: str) -> None:
    """超过 512KB 或 500 行就滚一份 .1（只留一代，够回溯本次操作）。"""
    if not os.path.exists(path):
        return
    too_big = os.path.getsize(path) > LOG_MAX_BYTES
    too_many = False
    if not too_big:
        try:
            with io.open(path, encoding="utf-8") as f:
                too_many = sum(1 for _ in f) >= LOG_MAX_LINES
        except OSError:
            return
    if too_big or too_many:
        try:
            os.replace(path, path + ".1")
        except OSError:
            pass


def _strip_userinfo(url: str) -> str:
    """日志里的 URL 去掉 user:pass@，避免任何形式的凭据落盘。"""
    try:
        parts = __import__("urllib.parse", fromlist=["urlsplit"]).urlsplit(url)
    except Exception:
        return url
    if parts.username or parts.password:
        netloc = parts.hostname or ""
        if parts.port:
            netloc += f":{parts.port}"
        return parts._replace(netloc=netloc).geturl()
    return url


def log_upload(event: str, **fields) -> None:
    """写一条上传元数据日志：白名单字段、只记文件名、绝不写凭据/cookie/token。"""
    if event not in LOG_EVENTS:
        raise ValueError(f"未知上传日志事件：{event}")
    rec = {"at": datetime.datetime.now().isoformat(timespec="seconds"), "event": event}
    for k in LOG_FIELDS:
        if k not in fields:
            continue
        v = fields[k]
        if v in (None, "", []):
            continue
        if k == "files":
            v = [os.path.basename(str(x)) for x in v]
        elif k == "url":
            v = _strip_userinfo(str(v))
        elif k == "attachments":
            v = int(v)
        rec[k] = v
    p = upload_log_path()
    try:
        os.makedirs(os.path.dirname(p) or ".", exist_ok=True)
        _rotate_log(p)
        with io.open(p, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError as e:
        print(f"提示：上传日志写不了（{e}），不影响本次结果。")


def clean_logs(all_files: bool = False) -> None:
    """清上传日志：默认删 upload.jsonl 与 .1；--all 连整个 logs/ 目录一起清。"""
    removed = 0
    for name in ("upload.jsonl", "upload.jsonl.1"):
        p = os.path.join(logs_root(), name)
        if os.path.exists(p):
            os.remove(p)
            removed += 1
            print("removed", p)
    if all_files and os.path.isdir(logs_root()):
        for fn in os.listdir(logs_root()):
            fp = os.path.join(logs_root(), fn)
            if os.path.isfile(fp):
                os.remove(fp)
                removed += 1
                print("removed", fp)
        try:
            os.rmdir(logs_root())
            print("removed", logs_root())
        except OSError:
            pass
    print(f"logs cleaned：{removed} 个文件")



# --------------------------------------------------------------------------- 上传 LMS

def _require_lms_credentials(v: dict, purpose: str) -> None:
    """要访问 LMS 前校验凭据；缺了抛标准题面（凭据只进凭据文件，档案只留引用）。"""
    lms = v["lms"]
    if lms.get("username") and lms.get("password"):
        return
    key = v["course"]
    missing = [label for ok, label in (
        (lms.get("username"), "LMS 登录账号"),
        (lms.get("password"), "LMS 登录密码"),
    ) if not ok]
    raise ProfileError(
        f"要{purpose}，但凭据文件里没有条目 '{key}'，逐项问用户：\n"
        "  1. LMS 登录账号\n"
        "  2. LMS 登录密码\n"
        "问到后落盘（只写凭据文件，不打印、不进档案）：\n"
        f"  python nbkit.py init --course {key} --lms-user ... --lms-pass ...\n"
        f"缺：{'、'.join(missing)}\n"
        f"凭据文件 {lms.get('cred_file') or cred_file_path()}"
    )


def upload_preference(v: dict, override: str | None = None) -> tuple[str, str]:
    """返回 (本次文件偏好, 来源)。缺档案或 ask 模式都抛题面，不替用户猜。

    现行流程由 _files_choice() 调用：**每次上传都必须问**，这里只负责校验显式选择；
    档案 upload.files 仅作预填值。下面 ask / 缺档案两个分支保留给旧档案（files=ask 或没有该字段）
    直接调用本函数时的题面，CLI 正常路径不会走到。
    """
    mode = (override or v.get("upload_files") or "").strip().lower()
    source = "本次 --files" if override else f"档案 courses.{v['course']}.upload.files"
    if mode in ("pdf", "both"):
        return mode, source
    key = v["course"]
    if mode == "ask":
        raise ProfileError(
            f"档案 courses.{key}.upload.files = ask：这次上传前先问用户传什么。\n"
            f"  1. 只传 PDF（推荐）\n"
            f"  2. PDF + ipynb 都传\n"
            f"问完用 --files pdf|both 传本次选择；想改成固定偏好：\n"
            f"  python nbkit.py set courses.{key}.upload.files=pdf|both"
        )
    if mode:
        raise ProfileError(
            f"courses.{key}.upload.files 的值 '{mode}' 无效，只接受 pdf / both / ask。"
        )
    raise ProfileError(
        f"第一次上传，档案还没记录 courses.{key}.upload.files。问用户三选一：\n"
        f"  1. 默认只传 PDF（推荐） -> python nbkit.py set courses.{key}.upload.files=pdf\n"
        f"  2. 都传（PDF + ipynb） -> python nbkit.py set courses.{key}.upload.files=both\n"
        f"  3. 每次询问 -> python nbkit.py set courses.{key}.upload.files=ask\n"
        f"本次也可直接用 --files pdf|both 临时指定。"
    )


def _resolve_upload_paths(v: dict, exp: str | None, mode: str,
                          explicit: list[str] | None) -> list[str]:
    """显式 --file 优先；否则按 deliver_pattern + 实验名找 output_dir 里的交付物。"""
    if explicit:
        paths: list[str] = []
        for p in explicit:
            full = os.path.normpath(os.path.abspath(os.path.expanduser(p)))
            if full not in paths:
                paths.append(full)
    else:
        if not exp:
            raise RuntimeError(
                "没有文件可传：给 --exp 实验名（按档案 deliver_pattern 找交付物），"
                "或用 --file 显式指定文件。"
            )
        stem = _safe(v["pattern"].format(
            id=v["student_id"], name=v["student_name"], exp=exp))
        pdf = os.path.normpath(os.path.join(v["output_dir"], stem + ".pdf"))
        ipynb = os.path.normpath(os.path.join(v["output_dir"], stem + ".ipynb"))
        paths = [pdf] if mode == "pdf" else [pdf, ipynb]

    missing = [p for p in paths if not os.path.isfile(p)]
    if missing:
        raise RuntimeError(
            "找不到要上传的文件：\n  " + "\n  ".join(missing)
            + "\n先跑 pdf/deliver 生成交付物，或用 --file 指定实际路径。"
        )
    return paths


def _filter_upload_paths(paths: list[str], allowed: list[str]) -> tuple[list[str], list[tuple[str, str]]]:
    """按作业允许扩展名过滤；返回 (要传的, [(被跳过的, 原因)])。"""
    allowed_set = {str(x).lower().lstrip(".") for x in (allowed or []) if str(x).strip()}
    if not allowed_set:
        return paths, []
    keep: list[str] = []
    skipped: list[tuple[str, str]] = []
    for path in paths:
        ext = os.path.splitext(path)[1].lower().lstrip(".")
        if ext and ext in allowed_set:
            keep.append(path)
        else:
            skipped.append((path, f"作业只允许：{', '.join(sorted(allowed_set))}"))
    return keep, skipped


def _human_size(n: int) -> str:
    if n < 1024:
        return f"{n} B"
    if n < 1024 * 1024:
        return f"{n / 1024:.1f} KB"
    return f"{n / 1024 / 1024:.2f} MB"


def _open_local(path: str) -> None:
    """用系统默认程序打开供人工检查；打不开只提示，不阻塞流程。"""
    try:
        if os.name == "nt":
            os.startfile(path)  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", path])
        else:
            subprocess.Popen(["xdg-open", path])
        print(f"opened -> {path}")
    except Exception as e:
        print(f"提示：自动打开失败（{e}）；请手动打开 {path}")


def _fmt_submission(state) -> str:
    if not state.has_submission:
        return "未提交"
    text = f"{state.workflow_state} @ {state.submitted_at or '时间未知'}"
    if state.attempt is not None:
        text += f"（attempt {state.attempt}）"
    return text


def _print_upload_plan(v: dict, state, keep: list[str], skipped: list[tuple[str, str]],
                       mode: str, mode_source: str, yes: bool, force: bool) -> None:
    print("上传计划" + ("（DRY RUN，不会上传/提交）" if not yes else "（--yes 已给，将提交）"))
    print(f"档案     {v['course']} / {v['course_label']}")
    print(f"LMS      {v['lms']['base']}")
    print(f"目标     {state.url}")
    print(f"作业     {state.title}  [course {state.course_id} / assignment {state.assignment_id}]")
    types = ", ".join(state.submission_types) or "未知"
    exts = ", ".join(state.allowed_extensions) or "不限"
    print(f"类型     {types}；允许扩展名：{exts}")
    if state.due_at or state.lock_at or state.unlock_at:
        print(f"时间     截止 {state.due_at or '无'}；锁定 {state.lock_at or '无'}；"
              f"解锁 {state.unlock_at or '无'}")
    print(f"现有提交 {_fmt_submission(state)}")
    for a in state.attachments:
        name = a.get("filename") or a.get("display_name") or "（未命名附件）"
        size = a.get("size")
        suffix = f"（{_human_size(int(size))}）" if isinstance(size, int) else ""
        print(f"           - {name}{suffix}")
    print(f"文件偏好 {mode}（{mode_source}）")
    for path in keep:
        print(f"  [上传] {path}  {_human_size(os.path.getsize(path))}")
    for path, why in skipped:
        print(f"  [跳过] {path}  {why}")
    if state.has_submission and not force:
        print("注意     已有提交；未加 --force，--yes 也不会提交。")
    elif state.has_submission and force:
        print("注意     已有提交；--force 已给，确认后将重新提交（新 attempt）。")
    if skipped:
        print("注意     被跳过的文件不会上传；确认计划后再执行。")


def _print_file_id_plan(v: dict, state, file_ids: list[int],
                        yes: bool, force: bool) -> None:
    print("上传计划" + ("（DRY RUN，不会提交）" if not yes else "（--yes 已给，将提交）"))
    print(f"档案     {v['course']} / {v['course_label']}")
    print(f"LMS      {v['lms']['base']}")
    print(f"目标     {state.url}")
    print(f"作业     {state.title}  [course {state.course_id} / assignment {state.assignment_id}]")
    types = ", ".join(state.submission_types) or "未知"
    exts = ", ".join(state.allowed_extensions) or "不限"
    print(f"类型     {types}；允许扩展名：{exts}")
    print(f"现有提交 {_fmt_submission(state)}")
    for a in state.attachments:
        name = a.get("filename") or a.get("display_name") or "（未命名附件）"
        size = a.get("size")
        suffix = f"（{_human_size(int(size))}）" if isinstance(size, int) else ""
        print(f"           - {name}{suffix}")
    print("文件      已上传到 Canvas 的 file id：" + ", ".join(str(i) for i in file_ids))
    if state.has_submission and not force:
        print("注意     已有提交；未加 --force，--yes 也不会提交。")
    elif state.has_submission and force:
        print("注意     已有提交；--force 已给，确认后将重新提交（新 attempt）。")


def _print_upload_result(state, result: dict, expected_count: int) -> None:
    print("提交成功")
    print(f"  作业     {state.title}")
    print(f"  状态     {result.get('workflow_state')}；时间 {result.get('submitted_at')}；"
          f"attempt {result.get('attempt')}")
    attachments = result.get("attachments") or []
    for a in attachments:
        name = a.get("filename") or a.get("display_name") or "（未命名附件）"
        size = a.get("size")
        suffix = f"（{_human_size(int(size))}）" if isinstance(size, int) else ""
        print(f"  - {name}{suffix}")
    if len(attachments) < expected_count:
        print(f"  注意     回读附件数 {len(attachments)} 少于提交数 {expected_count}，"
              "请到 LMS 作业页确认。")


def _files_choice(v: dict, override: str | None) -> tuple[str, str]:
    """每次上传都按用户本次回答显式指定传哪些文件；档案里的 upload.files 只作预填默认值。"""
    if override:
        return upload_preference(v, override)
    key = v["course"]
    default = (v.get("upload_files") or "").strip().lower()
    hint = f"（档案预填默认：{default}，可直接采用）" if default in ("pdf", "both") else ""
    raise ProfileError(
        "上传前先问用户：这次提交哪些文件？" + hint + "\n"
        "  1. 只传 PDF -> --files pdf\n"
        "  2. PDF + ipynb 都传 -> --files both\n"
        "本次必须用 --files 明确选择（档案只作预填默认值，不代替询问）。\n"
        f"想改预填：python nbkit.py set courses.{key}.upload.files=pdf|both"
    )


def _resolve_upload_url(v: dict, url: str | None, exp: str) -> str:
    """URL 取值链：显式参数 > manifest 记录 > 上次问询记忆 > 报错。"""
    if url:
        return url
    recorded = (load_manifest(v["course"], exp).get("upload_url") or "").strip()
    if recorded:
        print(f"提示：URL 取自 manifest（{v['course']} / {exp}）")
        return recorded
    remembered = (asks_get(v["course"]).get("upload_url") or "").strip()
    if remembered:
        print("提示：URL 取自上次问询记忆（last_asks.json）")
        return remembered
    raise RuntimeError(
        "没给上传地址，manifest 和问询记忆里也没有。\n"
        "要么直接传 assignment URL，要么先记下来：\n"
        f"  python nbkit.py asks set --course {v['course']} --upload-url <URL>"
    )


def upload(url: str | None = None, course: str | None = None, exp: str | None = None,
           files_mode: str | None = None, file_paths: list[str] | None = None,
           file_ids: list[int] | None = None, open_pdf: bool = False,
           yes: bool = False, force: bool = False,
           comment: str | None = None) -> dict | None:
    """把交付物上传到 LMS 作业：默认 dry-run，--yes 才真正提交。

    URL 可省略（manifest → 上次问询记忆）；--course 只决定档案条目、输出目录与凭据。
    门禁：audit PASS + 人抽查过 PDF。已有提交必须 --force。
    --file-id 用于恢复：文件已经在 Canvas 上，只差提交。
    """
    v = resolve(course)
    _require_lms_credentials(v, "上传作业")
    exp_name = exp or next((e for e in (_find_exp_for_path(v["course"], p) for p in (file_paths or [])) if e), None)
    if not exp_name:
        raise RuntimeError(
            "upload 需要 --exp \"<实验名>\"（与 audit --record / deliver 用的名字一致）："
            "门禁要靠它找到 manifest。"
        )
    url = _resolve_upload_url(v, url, exp_name)
    _m = load_manifest(v["course"], exp_name)
    _delivered = (_m.get("delivered") or {}).get("path")
    _require_gate("upload", v["course"], exp_name,
                  notebook=_delivered if _delivered and os.path.exists(_delivered) else None)
    if file_ids and file_paths:
        raise RuntimeError("--file 和 --file-id 不要同时给：要么上传本地文件，要么提交已上传的 id。")

    if file_ids:
        mode, mode_source = "file-id", "本次 --file-id"
        paths: list[str] = []
    else:
        mode, mode_source = _files_choice(v, files_mode)
        paths = _resolve_upload_paths(v, exp_name, mode, file_paths)

    if open_pdf:
        for path in paths:
            if path.lower().endswith(".pdf"):
                _open_local(path)

    if SCRIPTS_DIR not in sys.path:
        sys.path.insert(0, SCRIPTS_DIR)
    try:
        import upload_lms as ul
    except ImportError as e:
        raise RuntimeError(
            "上传功能需要 requests：python -m pip install -r requirements.txt"
        ) from e

    state, session = ul.inspect_assignment(
        url, v["lms"]["base"], v["lms"]["username"], v["lms"]["password"])
    base_log = dict(course=v["course"], exp=exp_name, url=url, title=state.title,
                    has_submission=bool(state.has_submission))
    if not state.accepts_upload:
        types = ", ".join(state.submission_types) or "未知"
        log_upload("refuse", reason=f"not_online_upload({types})", **base_log)
        raise RuntimeError(
            f"该作业不支持在线文件上传（submission_types={types}）。\n"
            "external_tool / online_text_entry 这类作业不要走 upload。"
        )
    # 记住目标地址：dry-run 之后第二次调用可以省掉 URL（manifest 优先）
    _m["upload_url"] = url
    save_manifest(v["course"], exp_name, _m)

    if file_ids:
        _print_file_id_plan(v, state, file_ids, yes, force)
        if not yes:
            log_upload("dryrun", mode=mode, files=[f"file-id:{i}" for i in file_ids], **base_log)
            print("DRY RUN：未提交。人工确认后加 --yes 执行；已有提交还需 --force。")
            return None
        if state.has_submission and not force:
            log_upload("refuse", mode=mode, reason="existing_submission", **base_log)
            raise RuntimeError(
                "该作业已有提交；确认要重新提交后加 --force（建议同时看一眼上面的旧提交信息）。"
            )
        result = ul.submit_uploaded_files(
            session, state, file_ids, comment=comment or "",
            allow_resubmit=bool(state.has_submission and force))
        _after_submit(v, exp_name, url, state, result, mode, len(file_ids), base_log,
                      [f"file-id:{i}" for i in file_ids])
        return result

    keep, skipped = _filter_upload_paths(paths, state.allowed_extensions)
    if not keep:
        why = "\n".join(f"  {p}  ({reason})" for p, reason in skipped)
        log_upload("refuse", mode=mode, reason="filtered_all_extensions",
                   files=[os.path.basename(p) for p, _ in skipped], **base_log)
        raise RuntimeError(
            "要上传的文件都不在作业允许的扩展名内，已中止。\n" + why
        )

    _print_upload_plan(v, state, keep, skipped, mode, mode_source, yes, force)
    if not yes:
        log_upload("dryrun", mode=mode, files=keep, **base_log)
        print("DRY RUN：未上传、未提交。人工确认后加 --yes 执行；已有提交还需 --force。")
        return None
    if state.has_submission and not force:
        log_upload("refuse", mode=mode, reason="existing_submission", files=keep, **base_log)
        raise RuntimeError(
            "该作业已有提交；确认要重新提交后加 --force（建议同时看一眼上面的旧提交信息）。"
        )

    result = ul.submit_assignment(
        session, state, keep, comment=comment or "",
        allow_resubmit=bool(state.has_submission and force))
    _after_submit(v, exp_name, url, state, result, mode, len(keep), base_log, keep)
    return result


def _after_submit(v: dict, exp: str, url: str, state, result: dict, mode: str,
                  expected_count: int, base_log: dict, files: list[str]) -> None:
    """提交成功后的统一收尾：打印结果、记录 manifest/问询记忆、写 submit+verify 日志。"""
    _print_upload_result(state, result, expected_count)
    log_upload("submit", mode=mode, files=files,
               attempt=result.get("attempt"), submitted_at=result.get("submitted_at"), **base_log)
    log_upload("verify", workflow_state=result.get("workflow_state"),
               submitted_at=result.get("submitted_at"), attempt=result.get("attempt"),
               attachments=len(result.get("attachments") or []), **base_log)
    m = load_manifest(v["course"], exp)
    m["upload_url"] = url
    m["submitted"] = {
        "at": datetime.datetime.now().isoformat(timespec="seconds"),
        "workflow_state": result.get("workflow_state"),
        "submitted_at": result.get("submitted_at"),
        "attempt": result.get("attempt"),
        "attachments": len(result.get("attachments") or []),
    }
    save_manifest(v["course"], exp, m)
    asks_set(v["course"], upload_url=url)


# --------------------------------------------------------------------------- 打包分享

PACK_SKIP_DIRS = {"__pycache__", ".git", "output", RUNS_DIRNAME, LOGS_DIRNAME}  # 个人成果/运行态/日志不进包
PACK_SKIP_FILES = {"profile.json", "data.txt", CRED_NAME}  # 档案与凭据文件绝不进包


def pack(out: str | None = None) -> str:
    """把技能目录打成纯净分享 zip：排除 profile.json（真实凭据）/ output/（个人成果）/ __pycache__ / *.pyc / *.zip。"""
    import zipfile
    root = SKILL_DIR
    name = os.path.basename(root) or "jupyter-lab-report"
    out = os.path.abspath(out or os.path.join(os.path.dirname(root), name + "-share.zip"))
    if out.startswith(os.path.abspath(root) + os.sep):
        raise ValueError("zip 别放进技能目录内，会把自己打进去；放外面或 --out 指定")
    n = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in PACK_SKIP_DIRS]
            for fn in filenames:
                if fn in PACK_SKIP_FILES or fn.endswith((".pyc", ".zip")):
                    continue
                full = os.path.join(dirpath, fn)
                z.write(full, os.path.join(name, os.path.relpath(full, root)))
                n += 1
    print(f"pack -> {out}（{n} 个文件；已排除 profile.json / lms-credentials.json / output/ / "
          f"{RUNS_DIRNAME}/ / {LOGS_DIRNAME}/ / 缓存）")
    return out


# --------------------------------------------------------------------------- 命令行

def _kv_to_dict(pairs: list[str]) -> dict:
    updates: dict = {}
    for kv in pairs:
        dotted, _, val = kv.partition("=")
        cur = updates
        keys = dotted.split(".")
        for k in keys[:-1]:
            cur = cur.setdefault(k, {})
        cur[keys[-1]] = val
    return updates


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="nbkit", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("path", help="打印档案路径")
    sub.add_parser("profile", help="打印档案内容")
    sub.add_parser("doctor", help="体检：依赖/中文字体/浏览器/档案")

    p = sub.add_parser("init", help="一次性写入署名与某个课程/项目条目")
    p.add_argument("--student-id")
    p.add_argument("--student-name")
    p.add_argument("--pattern", help="文件名模板，默认 {id}-{name}-{exp}")
    p.add_argument("--course", help="课程名字（同时用作档案条目 key）")
    p.add_argument("--label", help="课程名字（封面课程名称、条目显示名；缺省等同 --course）")
    p.add_argument("--lms-base", help="LMS 地址，默认 http://10.30.0.135")
    p.add_argument("--lms-user", help="LMS 登录账号（写凭据文件，不进档案）")
    p.add_argument("--lms-pass", help="LMS 登录密码（写凭据文件，不进档案）")
    p.add_argument("--lms-course-id", help="LMS 课程号（批量爬取用；单 URL 爬过一次会自动落盘）")
    p.add_argument("--output-dir")
    p.add_argument("--python", dest="py")
    p.add_argument("--browser")
    p.add_argument("--note", help="备注（可空，本次/本条目附注）")
    p.add_argument("--watermark-mode", choices=["ask", "always", "never"],
                   help="PDF 水印：每次询问 ask / 一直添加 always / 一直不添加 never（初始化问一次落盘）")
    p.add_argument("--watermark-text", help="自定义水印文字，留空默认\"学号 姓名\"")
    p.add_argument("--set-default", action="store_true", help="把该条目设为 default_course")

    p = sub.add_parser("set", help="set 字段=值，深合并落盘")
    p.add_argument("pairs", nargs="+")

    p = sub.add_parser("ask", help="打印缺失字段的标准题面")
    p.add_argument("course", nargs="?")

    p = sub.add_parser("migrate-credentials",
                       help="把档案里明文的 LMS 账号密码搬进凭据文件（幂等，不打印内容）")
    p.add_argument("--profile", help="指定档案路径（默认 profile_path()）")

    p = sub.add_parser("check", help="preflight：摊开并校验本次要用的路径")
    p.add_argument("course", nargs="?")

    p = sub.add_parser("build", help="cells.json -> ipynb")
    p.add_argument("cells_json")
    p.add_argument("out")
    p.add_argument("--course")
    p.add_argument("--kernel")

    p = sub.add_parser("run", help="就地执行 notebook")
    p.add_argument("notebook")
    p.add_argument("--course")
    p.add_argument("--python", dest="py")
    p.add_argument("--kernel")
    p.add_argument("--timeout", type=int, default=600)

    p = sub.add_parser("audit", help="打印单元格输出摘要，报错/空跑即失败")
    p.add_argument("notebook")
    p.add_argument("--wide", type=int, default=200)
    p.add_argument("--lenient", action="store_true", help="空输出只警告不报错")
    p.add_argument("--course")
    p.add_argument("--exp", help="实验名；与 --record 一起写 manifest")
    p.add_argument("--record", action="store_true", help="PASS 写进 manifest（deliver/pdf/upload 的门禁依据）")
    p.add_argument("--fix", action="append", default=[], help="本次自修复说明，可重复；记录进 manifest fixes")
    p.add_argument("--max-line", type=int,
                   help="代码行宽上限（显示列）；缺省取档案 tools.notebook.max_code_line，再缺省 80")
    p.add_argument("--strict-lines", action="store_true",
                   help="超宽行按失败处理（默认只列出警告）")

    p = sub.add_parser("trim", help="截断过长输出，避免 PDF 分页爆炸（audit 之后跑）")
    p.add_argument("notebook")

    p = sub.add_parser("lint", help="检查代码单元格单行宽度（默认 ≤80 显示列，防 PDF 折行截断）")
    p.add_argument("notebook")
    p.add_argument("--max-line", type=int,
                   help="显示列上限；缺省取档案 tools.notebook.max_code_line，再缺省 80")
    p.add_argument("--md", action="store_true", help="连 markdown 单元格一起查")

    p = sub.add_parser("deliver", help="按档案模板重命名并搬进输出目录")
    p.add_argument("notebook")
    p.add_argument("exp_name")
    p.add_argument("--course")
    p.add_argument("--dest")
    p.add_argument("--force", action="store_true")

    p = sub.add_parser("pdf", help="ipynb -> A4 PDF")
    p.add_argument("notebook")
    p.add_argument("--course")
    p.add_argument("--exp", help="实验名（写 manifest PDF 记录；不给就按 manifest 路径反查）")
    p.add_argument("--browser")
    p.add_argument("--keep-html", action="store_true")
    p.add_argument("--watermark", nargs="?", const="", default=None,
                   help="本次加水印，覆盖档案（可跟自定义文字；裸旗标用默认\"学号 姓名\"）")
    p.add_argument("--no-watermark", action="store_true", help="本次不加水印，覆盖档案")

    p = sub.add_parser("fonts", help="列出可用中文字体")
    p.add_argument("--cell", action="store_true", help="直接输出可粘贴的设置代码")
    p.add_argument("--family")

    p = sub.add_parser("clean", help="删除临时件（--logs 清上传日志）")
    p.add_argument("paths", nargs="*")
    p.add_argument("--logs", action="store_true", help="清 logs/upload.jsonl[.1]")
    p.add_argument("--all", action="store_true", help="清整个 logs/ 目录（配合 --logs）")

    p = sub.add_parser("cover", help="assets/表头.docx -> A4 封面 HTML（作为 notebook 首个 md 单元格）")
    p.add_argument("exp_name", help="实验名称（封面要填）")
    p.add_argument("--course")
    p.add_argument("--date", help="完成时间，默认今天（YYYY-MM-DD 或 含'年'的原样用）")
    p.add_argument("--out", help="写到文件；不给就打印到 stdout")
    p.add_argument("--json", action="store_true", help="输出 cells.json 可直接用的单元格对象")

    p = sub.add_parser("crawl", help="爬 LMS 课件页成 md（账号密码与 base 来自档案）")
    p.add_argument("target", help="单个 assignment URL，或 '--batch' 走批量")
    p.add_argument("nums", nargs="*", help="--batch 时的 4 个整数：start_assign end_assign start_module end_module")
    p.add_argument("--course")
    p.add_argument("--out", help="md 落哪个目录（默认 输出目录/courseware）")

    p = sub.add_parser("upload", help="把交付物上传到 LMS 作业（默认 dry-run，--yes 才提交）")
    p.add_argument("url", nargs="?", help="LMS assignment URL；省略则取 manifest / 上次问询记忆")
    p.add_argument("--course", help="档案条目（决定输出目录/凭据/文件偏好，不决定上传目标）")
    p.add_argument("--exp", help="实验名；按 deliver_pattern 找 output_dir 下的 .pdf/.ipynb")
    p.add_argument("--files", dest="files_mode", choices=["pdf", "both"],
                   help="本次文件偏好，覆盖档案；档案没记录时也可临时指定")
    p.add_argument("--file", dest="file_paths", action="append", default=[],
                   help="显式指定要上传的文件，可重复；给了就不再按 --exp 推断")
    p.add_argument("--file-id", dest="file_ids", action="append", type=int, default=[],
                   help="已上传到 Canvas 的 file id，可重复；用于只差提交的恢复场景")
    p.add_argument("--open", dest="open_pdf", action="store_true",
                   help="用系统默认程序打开待传 PDF 供人工检查")
    p.add_argument("--yes", action="store_true", help="真正执行上传与提交；默认只 dry-run")
    p.add_argument("--force", action="store_true", help="已有提交时允许重新提交")
    p.add_argument("--comment", help="提交备注，默认空")

    p = sub.add_parser("pack", help="打成纯净分享 zip（排除 profile.json / 缓存），发给别人用")
    p.add_argument("--out", help="zip 输出路径，默认技能目录旁 jupyter-lab-report-share.zip")

    p = sub.add_parser("asks", help="每次实验的问询记忆：get 看上次 / set 落盘本次回答")
    p.add_argument("action", choices=["get", "set"])
    p.add_argument("--course")
    p.add_argument("--name", dest="experiment_name", help="实验名（可空：取课件页标题）")
    p.add_argument("--special", dest="special_requirements", help="本次特殊要求（下次预填）")
    p.add_argument("--crawl", dest="crawl_url", help="本次爬取地址")
    p.add_argument("--data", dest="data_paths", action="append", default=[], help="数据地址，可重复")
    p.add_argument("--upload-url", dest="upload_url", help="作业上传地址（下次 upload 可省 URL）")

    p = sub.add_parser("gate", help="manifest 门禁：show 看状态 / set 落盘人的确认")
    p.add_argument("action", choices=["show", "set"])
    p.add_argument("--course")
    p.add_argument("--exp", required=True, help="实验名（与 audit --record 一致）")
    p.add_argument("--pdf-checked", dest="pdf_checked", action="store_true",
                   help="第一道门：人已抽查 PDF 合格")
    p.add_argument("--pdf-unchecked", dest="pdf_unchecked", action="store_true",
                   help="撤销抽查标记（重出 PDF 后）")
    p.add_argument("--pdf-path", dest="pdf_path", help="指到实际 PDF 文件")
    p.add_argument("--upload-url", dest="upload_url", help="记录本次上传的作业地址")
    p.add_argument("--fix", help="追加一条自修复说明")

    a = ap.parse_args(argv)
    try:
        if a.cmd == "path":
            print(profile_path())
        elif a.cmd == "profile":
            print(f"# {profile_path()}")
            print(json.dumps(load_profile(), ensure_ascii=False, indent=2))
        elif a.cmd == "doctor":
            doctor()
        elif a.cmd == "ask":
            print(ask_text(a.course))
        elif a.cmd == "migrate-credentials":
            migrate_credentials(a.profile)
        elif a.cmd == "check":
            preflight(a.course)
        elif a.cmd == "set":
            save_profile(_kv_to_dict(a.pairs))
        elif a.cmd == "init":
            updates: dict = {}
            if a.student_id:
                updates.setdefault("student", {})["id"] = a.student_id
            if a.student_name:
                updates.setdefault("student", {})["name"] = a.student_name
            if a.pattern:
                updates["deliver_pattern"] = a.pattern
            if a.browser:
                updates.setdefault("tools", {}).setdefault("print_pdf", {})["path"] = a.browser
            if a.watermark_mode or a.watermark_text is not None:
                wm: dict = {}
                if a.watermark_mode:
                    wm["mode"] = a.watermark_mode
                if a.watermark_text is not None:
                    wm["text"] = a.watermark_text
                updates.setdefault("tools", {}).setdefault("print_pdf", {})["watermark"] = wm
            if a.course:
                entry: dict = {}
                # key 与课程名字同一值：--course 就是课程名字；--label 仅在两者确实不同时用
                entry["label"] = a.label or a.course
                lms_entry: dict = {}
                if a.lms_base:
                    lms_entry["base"] = a.lms_base
                if a.lms_course_id:
                    lms_entry["course_id"] = str(a.lms_course_id)
                if a.lms_user or a.lms_pass:
                    # 凭据只写凭据文件；档案里只留一个相对引用，泄漏档案 ≠ 泄漏账号
                    _lms().save_credentials(a.course, a.lms_user or "", a.lms_pass or "")
                    print(f"凭据已写入 -> {cred_file_path()}（内容不打印；档案只留 cred_file 引用）")
                    lms_entry["cred_file"] = CRED_NAME
                if lms_entry:
                    entry["lms"] = lms_entry
                if a.output_dir:
                    entry["output_dir"] = os.path.abspath(os.path.expanduser(a.output_dir))
                if a.py:
                    entry["python"] = os.path.abspath(os.path.expanduser(a.py))
                if a.note:
                    entry["note"] = a.note
                updates["courses"] = {a.course: entry}
                if a.set_default:
                    updates["default_course"] = a.course
            if not updates:
                print("没给任何参数，什么都没写。看 nbkit.py init -h")
            save_profile(updates)
        elif a.cmd == "build":
            with io.open(a.cells_json, encoding="utf-8") as f:
                data = json.load(f)
            build(data["cells"] if isinstance(data, dict) else data, a.out, course=a.course, kernel=a.kernel)
        elif a.cmd == "run":
            execute(a.notebook, timeout=a.timeout, python=a.py, course=a.course, kernel=a.kernel)
        elif a.cmd == "audit":
            course = a.course
            if a.record:
                course = _course_key_or_default(course)
            audit(a.notebook, wide=a.wide, strict=not a.lenient,
                  course=course, exp=a.exp, record=a.record, fixes=a.fix,
                  strict_lines=a.strict_lines, max_line=a.max_line)
        elif a.cmd == "lint":
            bad = lint(a.notebook, max_len=a.max_line, include_md=a.md)
            if bad:
                return 1
        elif a.cmd == "asks":
            key = _course_key_or_default(a.course)
            if a.action == "get":
                asks_show(key)
            else:
                asks_set(key, experiment_name=a.experiment_name,
                         special_requirements=a.special_requirements,
                         crawl_url=a.crawl_url, data_paths=a.data_paths,
                         upload_url=a.upload_url)
        elif a.cmd == "gate":
            key = _course_key_or_default(a.course)
            if a.action == "show":
                gate_show(key, a.exp)
            else:
                gate_set(key, a.exp,
                         pdf_checked=True if a.pdf_checked else (False if a.pdf_unchecked else None),
                         pdf_path=a.pdf_path, upload_url=a.upload_url, fix=a.fix)
        elif a.cmd == "trim":
            trim_outputs(a.notebook)
        elif a.cmd == "deliver":
            deliver(a.notebook, a.exp_name, course=a.course, dest_dir=a.dest, force=a.force)
        elif a.cmd == "pdf":
            to_pdf(a.notebook, course=a.course, browser=a.browser, keep_html=a.keep_html,
                   watermark=a.watermark, no_watermark=a.no_watermark, exp=a.exp)
        elif a.cmd == "fonts":
            if a.cell:
                print(font_cell(a.family))
            else:
                print("\n".join(cjk_fonts()) or "没找到中文字体")
        elif a.cmd == "clean":
            if a.logs or a.all:
                clean_logs(all_files=a.all)
            if a.paths:
                cleanup(*a.paths)
        elif a.cmd == "cover":
            html = render_cover(a.exp_name, course=a.course, date=a.date)
            if a.json:
                print(json.dumps({"type": "md", "source": html}, ensure_ascii=False))
            elif a.out:
                with io.open(a.out, "w", encoding="utf-8") as f:
                    f.write(html)
                print(f"cover -> {a.out}")
            else:
                print(html)
        elif a.cmd == "crawl":
            if a.target == "--batch":
                if len(a.nums) != 4 or not all(n.isdigit() for n in a.nums):
                    print("批量模式要 4 个整数：--batch start_assign end_assign start_module end_module")
                    return 2
                args = ["--batch"] + a.nums
            else:
                args = [a.target] + a.nums
            crawl(args, course=a.course, out_dir=a.out)
        elif a.cmd == "upload":
            upload(a.url, course=a.course, exp=a.exp, files_mode=a.files_mode,
                   file_paths=a.file_paths, file_ids=a.file_ids,
                   open_pdf=a.open_pdf, yes=a.yes, force=a.force,
                   comment=a.comment)
        elif a.cmd == "pack":
            pack(a.out)
    except ProfileError as e:
        print(e, file=sys.stderr)
        return 1
    except (RuntimeError, AssertionError) as e:
        print(f"失败：{e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
