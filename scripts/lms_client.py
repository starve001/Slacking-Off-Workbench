#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""LMS（Canvas 白标）共享客户端：登录、CSRF、表单解析、API 读取、凭据读取。

为什么单独一层：爬课件（crawl_lms.py）与交作业（upload_lms.py）打的是同一个站点、
同一套登录与 CSRF 逻辑。以前两边各写一份，改一处漏一处；现在只有这里一份事实源，
两个脚本 import 后继续用自己的名字（re-export），调用方无感。

约束：
- 本文件不含个人信息与机器路径；账号密码来自凭据文件（见 load_credentials）。
- 只做只读读取与登录，提交动作留在 upload_lms.py，便于"注册 ≠ 授权"的边界。
- 错误消息可直接给用户看，但不含凭据、cookie、CSRF。

凭据文件：<skill>/lms-credentials.json（$NBKIT_CRED_FILE 可覆盖）
    {"courses": {"<条目 key>": {"username": "...", "password": "..."}}}
"""
from __future__ import annotations

import html as _html
import io
import json
import os
import re
import stat
from urllib.parse import urljoin, urlparse

import requests

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0.0.0 Safari/537.36"
)

ASSIGNMENT_RE = re.compile(r"/courses/(\d+)/assignments/(\d+)")
LOGIN_PATH = "/login/lms"
DEFAULT_LMS_BASE = "http://10.30.0.135"
CRED_ENV = "NBKIT_CRED_FILE"
CRED_NAME = "lms-credentials.json"


class UploadError(RuntimeError):
    """LMS 交互中的可预期错误；消息直接给用户看，不含凭据。"""


# --------------------------------------------------------------------------- 路径

def skill_dir() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def cred_path(path: str | None = None) -> str:
    """凭据文件位置：显式参数 > $NBKIT_CRED_FILE > <skill>/lms-credentials.json。"""
    if path:
        return os.path.abspath(os.path.expanduser(path))
    env = os.environ.get(CRED_ENV)
    if env:
        return os.path.abspath(os.path.expanduser(env))
    return os.path.join(skill_dir(), CRED_NAME)


def _chmod_600(path: str) -> None:
    """POSIX 上收紧权限；Windows 没有等价位，静默跳过。"""
    try:
        if os.name == "posix":
            os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    except OSError:
        pass


# --------------------------------------------------------------------------- 凭据

def _read_cred_file(path: str | None = None) -> dict:
    p = cred_path(path)
    if not os.path.exists(p):
        return {}
    try:
        with io.open(p, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        raise UploadError(f"凭据文件读不了（{p}）：{e}\n修好或删掉它，再用 init 重新写。") from e
    return data if isinstance(data, dict) else {}


def load_credentials(course: str, path: str | None = None, required: bool = True) -> dict:
    """取某条目在凭据文件里的 {username, password}。

    凭据只在文件里，profile 只保存 lms.cred_file 引用——分享/profile 泄漏不再等于账号泄漏。
    """
    data = _read_cred_file(path)
    entry = ((data.get("courses") or {}).get(course) or {})
    user = str(entry.get("username") or "")
    pwd = str(entry.get("password") or "")
    if user and pwd:
        return {"username": user, "password": pwd}
    if not required:
        return {"username": user, "password": pwd}
    missing = [label for ok, label in ((user, "LMS 登录账号"), (pwd, "LMS 登录密码")) if not ok]
    raise UploadError(
        "LMS 凭据缺失（凭据文件只有引用，不放在档案里）。逐项问用户后落盘：\n"
        f"  {cred_path(path)}\n"
        "  python nbkit.py init --course "
        f"{course} --lms-user ... --lms-pass ...\n"
        f"缺：{'、'.join(missing)}  条目 courses.{course}\n"
        "init 只写凭据文件，不打印、不落档案。"
    )


def save_credentials(course: str, username: str, password: str,
                     path: str | None = None) -> str:
    """写入/更新某条目凭据，写完回读校验（迁移与 init 共用）。"""
    p = cred_path(path)
    data = _read_cred_file(p)
    courses = data.get("courses")
    if not isinstance(courses, dict):
        courses = {}
    entry = dict(courses.get(course) or {})
    if username:
        entry["username"] = username
    if password:
        entry["password"] = password
    courses[course] = entry
    data["courses"] = courses
    os.makedirs(os.path.dirname(p) or ".", exist_ok=True)
    tmp = p + ".tmp"
    with io.open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, p)
    _chmod_600(p)
    readback = load_credentials(course, path=p, required=False)
    if readback.get("username") != entry.get("username") or (
            readback.get("password") != entry.get("password")):
        raise UploadError(f"凭据写入后回读不一致：{p}\n检查文件权限/磁盘，不要继续用旧凭据。")
    return p


def has_credentials(course: str, path: str | None = None) -> bool:
    try:
        c = load_credentials(course, path=path, required=False)
    except UploadError:
        return False
    return bool(c.get("username") and c.get("password"))


# --------------------------------------------------------------------------- 会话

def make_session() -> requests.Session:
    s = requests.Session()
    s.headers.update({"User-Agent": UA})
    return s


def norm_base(base: str) -> str:
    base = (base or "").strip().rstrip("/")
    if not base:
        raise UploadError("档案没有 LMS 地址（courses.<k>.lms.base）。")
    return base


# 兼容旧名：两个脚本与历史测试都用带下划线的私有名，这里留别名，改名不断调用方。
_norm_base = norm_base


def parse_assignment_url(url: str) -> tuple[str, str]:
    """从 assignment URL 解析 (course_id, assignment_id)，不依赖课程号硬编码。"""
    m = ASSIGNMENT_RE.search(url or "")
    if not m:
        raise UploadError(
            "URL 里找不到 /courses/<课程号>/assignments/<作业号>。\n"
            f"收到：{url or '（空）'}\n"
            "请传完整的 LMS assignment URL。"
        )
    return m.group(1), m.group(2)


def csrf_token(page_html: str) -> str | None:
    """取 authenticity_token：meta 与 hidden input 各两种属性顺序，能容忍换行与单双引号。"""
    patterns = (
        r'<meta[^>]+name=["\']csrf-token["\'][^>]*content=["\']([^"\']+)',
        r'<meta[^>]+content=["\']([^"\']+)["\'][^>]*name=["\']csrf-token["\']',
        r'name=["\']authenticity_token["\'][^>]*value=["\']([^"\']+)',
        r'value=["\']([^"\']+)["\'][^>]*name=["\']authenticity_token["\']',
        # 属性里夹了别的属性（data-* / id）时上面的贪婪匹配偶尔漏，补一条宽松兜底
        r'<input[^>]*authenticity_token[^>]*>',
    )
    for pat in patterns:
        m = re.search(pat, page_html or "", re.I | re.S)
        if not m:
            continue
        if pat.endswith(">"):
            tag = m.group(0)
            v = re.search(r'value=["\']([^"\']*)["\']', tag, re.I)
            if v:
                return _html.unescape(v.group(1))
            continue
        return _html.unescape(m.group(1))
    return None


def form_action(page_html: str, fallback: str) -> str:
    """取在线文件提交表单的 action；取不到就用 Canvas 默认路径。"""
    m = re.search(
        r'<form[^>]*id=["\']submit_online_upload_form["\'][^>]*>',
        page_html or "",
        re.I | re.S,
    )
    if m:
        a = re.search(r'action=["\']([^"\']+)', m.group(0), re.I)
        if a:
            return urljoin(fallback, _html.unescape(a.group(1)))
    return fallback


def form_fields(page_html: str) -> dict:
    """取提交表单里的 hidden 字段（含 eula/pledge 等），提交时原样带上。"""
    m = re.search(
        r'<form[^>]*id=["\']submit_online_upload_form["\'][^>]*>(.*?)</form>',
        page_html or "",
        re.I | re.S,
    )
    if not m:
        return {}
    fields: dict = {}
    for tag in re.findall(r"<input\b[^>]*>", m.group(1), re.I | re.S):
        attrs = dict(re.findall(
            r'([\w:\-]+)\s*=\s*["\']([^"\']*)["\']', tag, re.S))
        if attrs.get("type", "").lower() == "hidden" and attrs.get("name"):
            fields[_html.unescape(attrs["name"])] = _html.unescape(attrs.get("value", ""))
    return fields


def api_json(session: requests.Session, base: str, path: str) -> dict:
    url = urljoin(base + "/", path.lstrip("/"))
    try:
        r = session.get(url, timeout=30, headers={"Accept": "application/json"})
    except requests.RequestException as e:
        raise UploadError(f"访问 LMS API 失败：{url}\n{e}") from e
    if r.status_code in (401, 403):
        raise UploadError(
            "LMS API 返回 401/403：登录态无效或账号无权访问该课程。\n"
            "检查凭据文件里该条目的账号密码，必要时在浏览器确认账号能打开作业页。"
        )
    if r.status_code >= 400:
        raise UploadError(f"LMS API {r.status_code}：{url}\n{r.text[:300]}")
    try:
        data = r.json()
    except ValueError as e:
        raise UploadError(f"LMS API 返回的不是 JSON：{url}") from e
    if not isinstance(data, dict):
        raise UploadError(f"LMS API 返回结构异常：{url}")
    return data


def logged_in(session: requests.Session, base: str) -> bool:
    try:
        r = session.get(f"{base}/api/v1/users/self", timeout=20,
                        headers={"Accept": "application/json"})
        if r.status_code != 200:
            return False
        data = r.json()
        return isinstance(data, dict) and bool(data.get("id"))
    except (requests.RequestException, ValueError):
        return False


def login(session: requests.Session, base: str, username: str, password: str,
          course_id: str) -> None:
    """用凭据登录。CSRF 从 URL 对应课程页取，不硬编码任何课程号。"""
    if not username or not password:
        raise UploadError("LMS 凭据缺失：凭据文件里该条目没有账号或密码。")
    try:
        page = session.get(f"{base}/courses/{course_id}", timeout=30, allow_redirects=True)
        page.raise_for_status()
    except requests.RequestException as e:
        raise UploadError(f"打不开 LMS 课程页：{base}/courses/{course_id}\n{e}") from e

    token = csrf_token(page.text)
    if token:
        try:
            resp = session.post(
                f"{base}{LOGIN_PATH}",
                data={
                    "utf8": "✓",
                    "authenticity_token": token,
                    "redirect_to_ssl": "1",
                    "pseudonym_session[unique_id]": username,
                    "pseudonym_session[password]": password,
                    "pseudonym_session[remember_me]": "0",
                },
                timeout=30,
                allow_redirects=True,
            )
            resp.raise_for_status()
        except requests.RequestException as e:
            raise UploadError(f"登录请求失败：{base}{LOGIN_PATH}\n{e}") from e

    if not logged_in(session, base):
        raise UploadError(
            "LMS 登录失败：账号或密码不对，或登录页结构变了。\n"
            "先核对凭据文件里该条目的账号密码（init --lms-user/--lms-pass 重写）；"
            "不要在命令里手写密码。"
        )


# 兼容别名：upload_lms / crawl_lms 与历史测试按带下划线名字引用
_csrf_token = csrf_token
_form_action = form_action
_form_fields = form_fields
_api_json = api_json
_logged_in = logged_in
