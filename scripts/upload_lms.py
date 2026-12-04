#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""LMS 作业文件上传（Canvas 白标）——纯 requests，不依赖浏览器。

设计约束：
- 本文件不含个人信息与机器路径；LMS 地址来自 profile，账号密码来自凭据文件。
- 只处理 online_upload 作业；external_tool / online_text_entry 等直接拒绝。
- inspect_assignment() 只读，不会产生提交；submit_assignment() 才会上传并提交。
- 上传链路按作业页 JS 实际使用的流程：/files/pending 预检 -> upload_url 上传 ->
  作业提交表单 -> 回读 /api/v1/.../submissions/self 校验。
- 登录 / CSRF / 表单 / API 读取统一来自 lms_client.py（与 crawl_lms.py 共用一份），
  这里按旧名字 re-export，保持调用方与历史测试不变。

调用方：scripts/nbkit.py upload（档案与文件偏好由 nbkit 处理）。
"""
from __future__ import annotations

import html as _html
import json
import mimetypes
import os
import re
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from urllib.parse import urljoin, urlparse

import requests

from lms_client import (  # noqa: F401  (re-export：调用方仍可用旧名)
    ASSIGNMENT_RE,
    LOGIN_PATH,
    UA,
    UploadError,
    _api_json,
    _csrf_token,
    _form_action,
    _form_fields,
    _logged_in,
    _norm_base,
    login,
    make_session,
    parse_assignment_url,
)


@dataclass
class AssignmentState:
    """一次作业的只读快照，够 dry-run 与提交两用。"""

    base: str
    url: str
    course_id: str
    assignment_id: str
    title: str
    submission_types: list[str]
    allowed_extensions: list[str]
    due_at: str | None
    lock_at: str | None
    unlock_at: str | None
    workflow_state: str
    submitted_at: str | None
    attempt: int | None
    attachments: list[dict]
    authenticity_token: str
    form_action: str
    form_fields: dict

    @property
    def has_submission(self) -> bool:
        """已有提交返回 True；Canvas 未提交时 workflow_state=unsubmitted。"""
        return bool(self.submitted_at) or self.workflow_state not in ("", "unsubmitted", None)

    @property
    def accepts_upload(self) -> bool:
        """是否支持在线文件上传。"""
        return "online_upload" in (self.submission_types or [])


def _allowed_extensions_from_page(page_html: str) -> list[str] | None:
    """作业页 ENV.SUBMIT_ASSIGNMENT.ALLOWED_EXTENSIONS 兜底解析。"""
    m = re.search(
        r"ALLOWED_EXTENSIONS\s*=\s*(\[[^\]]*\])",
        page_html or "",
        re.S,
    )
    if not m:
        return None
    return re.findall(r'["\']([^"\']+)["\']', m.group(1))


def _title_from_page(page_html: str) -> str:
    m = re.search(r"<title>([^<]+)</title>", page_html or "", re.I | re.S)
    if not m:
        return ""
    title = _html.unescape(m.group(1)).strip()
    return re.sub(r"\s*[：:]\s*LMS\s*$", "", title, flags=re.I)


def fetch_state(session: requests.Session, base: str, url: str) -> AssignmentState:
    """读取作业页与 API，返回只读快照；不产生任何修改。"""
    cid, aid = parse_assignment_url(url)
    try:
        page = session.get(url, timeout=30, allow_redirects=True)
        page.raise_for_status()
    except requests.RequestException as e:
        raise UploadError(f"打不开作业页：{url}\n{e}") from e
    if "/login" in page.url:
        raise UploadError("作业页跳到了登录页：登录态失效或账号无权访问该课程。")

    assignment = _api_json(session, base, f"/api/v1/courses/{cid}/assignments/{aid}")
    try:
        submission = _api_json(
            session, base,
            f"/api/v1/courses/{cid}/assignments/{aid}/submissions/self",
        )
    except UploadError as e:
        # 从未提交过时个别 Canvas 版本给 404；按未提交处理，其余错误照抛。
        if "404" not in str(e):
            raise
        submission = {}

    submission_types = assignment.get("submission_types") or []
    if isinstance(submission_types, str):
        submission_types = [submission_types]
    if not submission_types and _form_action(page.text, ""):
        submission_types = ["online_upload"]

    allowed = assignment.get("allowed_extensions")
    if isinstance(allowed, str):
        allowed = [x.strip() for x in allowed.split(",") if x.strip()]
    if allowed is None:
        allowed = _allowed_extensions_from_page(page.text)
    allowed = [str(x).lower().lstrip(".") for x in (allowed or []) if str(x).strip()]

    form_action = _form_action(
        page.text,
        f"{base}/courses/{cid}/assignments/{aid}/submissions",
    )
    fields = _form_fields(page.text)
    # 优先用提交表单自己的 hidden token；meta 只作兜底。
    token = fields.get("authenticity_token") or _csrf_token(page.text)
    if not token:
        raise UploadError(
            "作业页里找不到 authenticity_token / csrf-token，提交表单结构可能变了。\n"
            "先不要重试提交，检查 LMS 页面或更新 upload_lms.py 的解析。"
        )

    return AssignmentState(
        base=base,
        url=url,
        course_id=cid,
        assignment_id=aid,
        title=(assignment.get("name") or _title_from_page(page.text) or "（未命名作业）").strip(),
        submission_types=[str(x) for x in submission_types],
        allowed_extensions=allowed,
        due_at=assignment.get("due_at"),
        lock_at=assignment.get("lock_at"),
        unlock_at=assignment.get("unlock_at"),
        workflow_state=str(submission.get("workflow_state") or "unsubmitted"),
        submitted_at=submission.get("submitted_at"),
        attempt=submission.get("attempt"),
        attachments=submission.get("attachments") or [],
        authenticity_token=token,
        form_action=form_action,
        form_fields=fields,
    )


def inspect_assignment(url: str, base: str, username: str, password: str) -> tuple[AssignmentState, requests.Session]:
    """只读检查：登录 + 读取作业页/API，返回 (状态, 已登录 session)。"""
    base = _norm_base(base)
    if urlparse(url).netloc and urlparse(base).netloc and urlparse(url).netloc != urlparse(base).netloc:
        raise UploadError(
            "assignment URL 的域名与档案 LMS 地址不一致：\n"
            f"  URL  {urlparse(url).netloc}\n"
            f"  档案 {urlparse(base).netloc}\n"
            "先核对 URL；换 LMS 环境要改 courses.<k>.lms.base，不要拿别的站的 URL 配本档案凭据。"
        )
    cid, _aid = parse_assignment_url(url)
    session = make_session()
    login(session, base, username, password, cid)
    state = fetch_state(session, base, url)
    return state, session


def _content_type(path: str) -> str:
    return mimetypes.guess_type(os.path.basename(path))[0] or "application/octet-stream"


def _xml_field(text: str, name: str) -> str | None:
    """从 S3 PostResponse 里取 Bucket/Key/ETag；带命名空间也能取。"""
    m = re.search(rf"<(?:\w+:)?{name}[^>]*>(.*?)</(?:\w+:)?{name}>",
                  text or "", re.I | re.S)
    return _html.unescape(m.group(1)).strip() if m else None


def _file_object_from_response(session: requests.Session, state: AssignmentState,
                               pre: dict, up: requests.Response) -> dict | None:
    """按 Canvas 的 completeUpload 逻辑取文件对象：直传 JSON / success_url / location。"""
    try:
        body = up.json()
    except ValueError:
        body = None
    if isinstance(body, dict):
        if body.get("id"):
            return body
        for key in ("file", "attachment", "data"):
            val = body.get(key)
            if isinstance(val, dict) and val.get("id"):
                return val
            if isinstance(val, list) and val and isinstance(val[0], dict) and val[0].get("id"):
                return val[0]
        for att in (body.get("attachments") or []):
            if isinstance(att, dict) and att.get("id"):
                return att
    if isinstance(body, list) and body and isinstance(body[0], dict):
        return body[0]

    params = pre.get("upload_params") or {}
    success_url = pre.get("success_url") or params.get("success_url")
    target = None
    query: dict = {}
    if success_url:
        target = urljoin(state.base + "/", success_url)
        bucket = _xml_field(up.text, "Bucket")
        key = _xml_field(up.text, "Key")
        etag = _xml_field(up.text, "ETag")
        query = {k: v for k, v in (("bucket", bucket), ("key", key), ("etag", etag)) if v}
    elif up.status_code == 201 and isinstance(body, dict) and body.get("location"):
        target = urljoin(state.base + "/", body["location"])

    if target:
        try:
            r = session.get(target, params=query, timeout=60,
                            headers={"Accept": "application/json"})
        except requests.RequestException as e:
            raise UploadError(f"上传完成但取回文件信息失败：{target}\n{e}") from e
        if r.status_code >= 400:
            raise UploadError(
                f"上传完成但取回文件信息失败（HTTP {r.status_code}）：{target}\n{r.text[:300]}"
            )
        try:
            data = r.json()
        except ValueError as e:
            raise UploadError(f"取回文件信息不是 JSON：{target}") from e
        if isinstance(data, dict):
            return data
        if isinstance(data, list) and data and isinstance(data[0], dict):
            return data[0]
    return None


def _recent_file_id(session: requests.Session, state: AssignmentState,
                    filename: str, size: int, within_minutes: int = 10) -> int | None:
    """上传响应没带 id 时，按最近创建的同名同大小文件兜底。

    只认 within_minutes 内创建的文件，避免误取上一次提交留下的同名附件。
    """
    try:
        r = session.get(
            f"{state.base}/api/v1/users/self/files",
            params={"per_page": 20, "sort": "created_at", "order": "desc"},
            timeout=30,
            headers={"Accept": "application/json"},
        )
    except requests.RequestException:
        return None
    if r.status_code != 200:
        return None
    try:
        data = r.json()
    except ValueError:
        return None
    files = data if isinstance(data, list) else (
        data.get("files") if isinstance(data, dict) else [])
    now = datetime.now(timezone.utc)
    best: tuple[datetime, int] | None = None
    for f in files or []:
        if not isinstance(f, dict):
            continue
        name = str(f.get("filename") or f.get("display_name") or "")
        if filename not in name or f.get("size") != size:
            continue
        created = str(f.get("created_at") or "")
        try:
            dt = datetime.fromisoformat(created.replace("Z", "+00:00"))
        except ValueError:
            continue
        if now - dt > timedelta(minutes=within_minutes):
            continue
        fid = f.get("id")
        if not isinstance(fid, int):
            continue
        if best is None or dt > best[0]:
            best = (dt, fid)
    return best[1] if best else None


def _upload_one(session: requests.Session, state: AssignmentState, path: str) -> int:
    """预检 + 上传单个文件，返回 Canvas file id。"""
    filename = os.path.basename(path)
    size = os.path.getsize(path)
    ctype = _content_type(path)
    preflight_data = {
        "name": filename,
        "on_duplicate": "rename",
        "no_redirect": "true",
        "attachment[folder_id]": "",
        "attachment[intent]": "submit",
        "attachment[asset_string]": f"assignment_{state.assignment_id}",
        "attachment[filename]": filename,
        "attachment[size]": str(size),
        "attachment[context_code]": f"course_{state.course_id}",
        "attachment[on_duplicate]": "rename",
        "attachment[content_type]": ctype,
        "authenticity_token": state.authenticity_token,
    }
    headers = {
        "Accept": "application/json",
        "X-CSRF-Token": state.authenticity_token,
        "X-Requested-With": "XMLHttpRequest",
        "Referer": state.url,
    }
    try:
        r = session.post(
            f"{state.base}/files/pending",
            data=preflight_data,
            headers=headers,
            timeout=60,
        )
    except requests.RequestException as e:
        raise UploadError(f"文件预检请求失败：{filename}\n{e}") from e
    if r.status_code >= 400:
        raise UploadError(
            f"文件预检失败（HTTP {r.status_code}）：{filename}\n{r.text[:400]}"
        )
    try:
        pre = r.json()
    except ValueError as e:
        raise UploadError(
            f"文件预检返回的不是 JSON：{filename}\n{r.text[:400]}"
        ) from e
    if not isinstance(pre, dict):
        raise UploadError(
            f"文件预检返回结构异常：{filename}\n{r.text[:400]}"
        )

    # Canvas 的 completeUpload 会先把 attachments[0] 当成预检结果；已有文件对象时无需再传。
    attachments = pre.get("attachments") or []
    if attachments and isinstance(attachments[0], dict):
        pre = attachments[0]
    if pre.get("id") and not pre.get("upload_url"):
        try:
            return int(pre["id"])
        except (TypeError, ValueError) as e:
            raise UploadError(f"Canvas file id 不是整数：{pre.get('id')!r}") from e

    upload_url = pre.get("upload_url")
    if not upload_url:
        raise UploadError(
            f"文件预检没有返回 upload_url：{filename}\n"
            f"返回字段：{', '.join(sorted(pre)) or '（空）'}"
        )
    upload_url = urljoin(state.base + "/", upload_url)
    params = pre.get("upload_params") or {}
    file_field = pre.get("file_param") or "file"

    same_origin = urlparse(upload_url).netloc in ("", urlparse(state.base).netloc)
    poster = session if same_origin else requests
    try:
        with open(path, "rb") as fh:
            up = poster.post(
                upload_url,
                data={k: str(v) for k, v in params.items()},
                files={file_field: (filename, fh, ctype)},
                timeout=300,
            )
    except requests.RequestException as e:
        raise UploadError(f"文件上传失败：{filename}\n{e}") from e
    if up.status_code >= 400:
        raise UploadError(
            f"文件上传失败（HTTP {up.status_code}）：{filename}\n{up.text[:400]}"
        )

    file_obj = _file_object_from_response(session, state, pre, up)
    file_id = (file_obj or {}).get("id") or pre.get("id") or (pre.get("file") or {}).get("id")
    if not file_id:
        for resp in [up, *getattr(up, "history", [])]:
            m = re.search(r"/files/(\d+)", resp.headers.get("Location", "") or "")
            if m:
                file_id = m.group(1)
                break
    if not file_id:
        m = re.search(r"/files/(\d+)", up.url or "")
        if m:
            file_id = m.group(1)
    if not file_id:
        file_id = _recent_file_id(session, state, filename, size)
        if file_id:
            print(f"提示：上传响应未带 file id，按最近同名文件兜底 -> {file_id}")
    if not file_id:
        raise UploadError(
            f"文件已上传但拿不到 Canvas file id：{filename}\n"
            "提交会用到这个 id，先不要重试；到 LMS 文件列表确认 id，"
            "或检查 /files/pending 的返回结构。"
        )
    try:
        return int(file_id)
    except (TypeError, ValueError) as e:
        raise UploadError(f"Canvas file id 不是整数：{file_id!r}") from e


def _verify_submission(session: requests.Session, state: AssignmentState) -> dict:
    """提交后回读；最多等 5 秒，避免把异步处理误判为失败。

    重交时必须看到 submitted_at 变化或 attempt 增加，否则旧的提交会让校验假阳性。
    """
    prev_at = state.submitted_at
    prev_attempt = state.attempt
    last: dict = {}
    for attempt in range(5):
        last = _api_json(
            session, state.base,
            f"/api/v1/courses/{state.course_id}/assignments/{state.assignment_id}/submissions/self",
        )
        submitted_at = last.get("submitted_at")
        new_attempt = last.get("attempt")
        state_ok = last.get("workflow_state") not in (None, "", "unsubmitted")
        if submitted_at and state_ok:
            if not prev_at:
                return last
            if submitted_at != prev_at:
                return last
            if (isinstance(new_attempt, int) and isinstance(prev_attempt, int)
                    and new_attempt > prev_attempt):
                return last
        if attempt < 4:
            time.sleep(1)
    raise UploadError(
        "提交请求已发出，但回读未确认成功（没有看到新的 submitted_at 或 attempt）。\n"
        "先到 LMS 作业页人工确认状态，不要直接重试，避免重复提交。\n"
        f"当前状态：{json.dumps(last, ensure_ascii=False)[:500]}"
    )


def _post_submission(session: requests.Session, state: AssignmentState,
                     file_ids: list[int], comment: str = "") -> dict:
    """用已取得的 Canvas file id 提交作业表单，并回读校验。"""
    data = dict(state.form_fields)
    data.update({
        "utf8": "✓",
        "authenticity_token": state.authenticity_token,
        "submission[submission_type]": "online_upload",
        "submission[attachment_ids]": ",".join(str(i) for i in file_ids),
        "submission[comment]": comment or "",
    })
    try:
        r = session.post(
            state.form_action,
            data=data,
            timeout=60,
            allow_redirects=True,
            headers={
                "Referer": state.url,
                "X-CSRF-Token": state.authenticity_token,
                "X-Requested-With": "XMLHttpRequest",
            },
        )
    except requests.RequestException as e:
        raise UploadError(
            "提交请求发送失败；文件可能已上传但作业未提交。\n"
            f"先到 LMS 作业页确认，再决定是否重试。\n{e}"
        ) from e
    if r.status_code >= 400:
        raise UploadError(
            f"提交表单返回 HTTP {r.status_code}；先到 LMS 作业页确认，不要直接重试。\n"
            f"{r.text[:400]}"
        )

    return _verify_submission(session, state)


def _check_submittable(state: AssignmentState, allow_resubmit: bool) -> None:
    if not state.accepts_upload:
        types = ", ".join(state.submission_types) or "未知"
        raise UploadError(
            f"该作业不支持在线文件上传（submission_types={types}）。\n"
            "external_tool / online_text_entry 这类作业不要走本命令。"
        )
    if state.has_submission and not allow_resubmit:
        raise UploadError(
            f"该作业已有提交（{state.workflow_state} @ {state.submitted_at}，attempt {state.attempt}）。\n"
            "确认要重新提交后加 --force。"
        )


def submit_assignment(session: requests.Session, state: AssignmentState,
                      paths: list[str], comment: str = "",
                      allow_resubmit: bool = False) -> dict:
    """上传文件并提交作业；调用前必须已完成用户确认。"""
    _check_submittable(state, allow_resubmit)
    if not paths:
        raise UploadError("没有可上传的文件。")

    file_ids: list[int] = []
    for path in paths:
        print(f"上传 {os.path.basename(path)} ...")
        file_ids.append(_upload_one(session, state, path))
    return _post_submission(session, state, file_ids, comment)


def submit_uploaded_files(session: requests.Session, state: AssignmentState,
                          file_ids: list[int], comment: str = "",
                          allow_resubmit: bool = False) -> dict:
    """提交已经上传到 Canvas 的文件 id（不再上传本地文件）。"""
    _check_submittable(state, allow_resubmit)
    if not file_ids:
        raise UploadError("没有可提交的 Canvas file id。")
    return _post_submission(session, state, file_ids, comment)
