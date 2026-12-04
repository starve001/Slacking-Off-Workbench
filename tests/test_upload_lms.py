# -*- coding: utf-8 -*-
"""上传功能的离线单测：解析、过滤、确认闸门；不访问 LMS。"""
import contextlib
import io
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import nbkit  # noqa: E402
import upload_lms as ul  # noqa: E402


def _state(**over):
    base = dict(
        base="http://lms", url="http://lms/courses/1/assignments/2",
        course_id="1", assignment_id="2", title="实验一",
        submission_types=["online_upload"], allowed_extensions=["pdf"],
        due_at=None, lock_at=None, unlock_at=None,
        workflow_state="unsubmitted", submitted_at=None, attempt=None,
        attachments=[], authenticity_token="tok",
        form_action="http://lms/courses/1/assignments/2/submissions",
        form_fields={"submission[eula_agreement_timestamp]": ""},
    )
    base.update(over)
    return ul.AssignmentState(**base)


class ParseTests(unittest.TestCase):
    def test_parse_assignment_url_with_query(self):
        self.assertEqual(
            ul.parse_assignment_url(
                "http://lms/courses/207/assignments/2311?module_item_id=8967"),
            ("207", "2311"),
        )

    def test_parse_assignment_url_rejects_other_paths(self):
        with self.assertRaises(ul.UploadError):
            ul.parse_assignment_url("http://lms/courses/207/modules")

    def test_host_mismatch_rejected_before_login(self):
        with self.assertRaises(ul.UploadError):
            ul.inspect_assignment("http://other/courses/1/assignments/2",
                                  "http://lms", "u", "p")

    def test_csrf_meta(self):
        html = '<meta name="csrf-token" content="abc&amp;123">'
        self.assertEqual(ul._csrf_token(html), "abc&123")

    def test_csrf_hidden_reversed_attrs(self):
        html = '<input value="tok" name="authenticity_token">'
        self.assertEqual(ul._csrf_token(html), "tok")

    def test_form_action(self):
        html = ('<form id="submit_online_upload_form" method="post" '
                'action="/courses/207/assignments/2311/submissions">')
        self.assertEqual(
            ul._form_action(html, "http://lms/courses/207/assignments/2311"),
            "http://lms/courses/207/assignments/2311/submissions",
        )

    def test_form_hidden_fields(self):
        html = (
            '<form id="submit_online_upload_form" action="/x">'
            '<input type="hidden" name="submission[eula_agreement_timestamp]" value="123">'
            '<input type="hidden" name="authenticity_token" value="tok">'
            '<input type="file" name="attachments[-1][uploaded_data]">'
            '</form>'
        )
        fields = ul._form_fields(html)
        self.assertEqual(fields["submission[eula_agreement_timestamp]"], "123")
        self.assertEqual(fields["authenticity_token"], "tok")
        self.assertNotIn("attachments[-1][uploaded_data]", fields)

    def test_allowed_extensions_from_page(self):
        html = 'ENV.SUBMIT_ASSIGNMENT.ALLOWED_EXTENSIONS=["pdf","ipynb"];'
        self.assertEqual(ul._allowed_extensions_from_page(html), ["pdf", "ipynb"])


class FilterTests(unittest.TestCase):
    def test_allowed_extension_filters(self):
        keep, skipped = nbkit._filter_upload_paths(
            ["/x/a.pdf", "/x/b.ipynb"], ["pdf"])
        self.assertEqual(keep, ["/x/a.pdf"])
        self.assertEqual(skipped[0][0], "/x/b.ipynb")

    def test_empty_allowed_means_no_restriction(self):
        paths = ["/x/a.pdf", "/x/b.ipynb"]
        keep, skipped = nbkit._filter_upload_paths(paths, [])
        self.assertEqual(keep, paths)
        self.assertEqual(skipped, [])


class PreferenceTests(unittest.TestCase):
    def test_pdf_preference(self):
        mode, source = nbkit.upload_preference(
            {"course": "c", "upload_files": "pdf"})
        self.assertEqual(mode, "pdf")
        self.assertIn("upload.files", source)

    def test_override_wins(self):
        mode, source = nbkit.upload_preference(
            {"course": "c", "upload_files": "pdf"}, "both")
        self.assertEqual(mode, "both")
        self.assertIn("--files", source)

    def test_missing_asks_three_options(self):
        with self.assertRaises(nbkit.ProfileError) as cm:
            nbkit.upload_preference({"course": "c", "upload_files": None})
        self.assertIn("三选一", str(cm.exception))

    def test_ask_mode_asks_each_time(self):
        with self.assertRaises(nbkit.ProfileError) as cm:
            nbkit.upload_preference({"course": "c", "upload_files": "ask"})
        self.assertIn("先问用户", str(cm.exception))


class ResolvePathTests(unittest.TestCase):
    def test_pdf_and_both_modes(self):
        with tempfile.TemporaryDirectory() as d:
            stem = "1-测试姓名-实验一"
            pdf = os.path.join(d, stem + ".pdf")
            ipynb = os.path.join(d, stem + ".ipynb")
            for p in (pdf, ipynb):
                open(p, "w").close()
            v = {
                "pattern": "{id}-{name}-{exp}",
                "student_id": "1", "student_name": "测试姓名", "output_dir": d,
            }
            self.assertEqual(
                nbkit._resolve_upload_paths(v, "实验一", "pdf", None), [pdf])
            self.assertEqual(
                nbkit._resolve_upload_paths(v, "实验一", "both", None),
                [pdf, ipynb])


class SubmitGateTests(unittest.TestCase):
    class NoPost:
        def post(self, *a, **k):
            raise AssertionError("闸门失效：不应发出 POST")

    def test_existing_submission_requires_force(self):
        state = _state(workflow_state="submitted", submitted_at="2026-01-01T00:00:00Z",
                       attempt=1)
        with self.assertRaises(ul.UploadError) as cm:
            ul.submit_assignment(self.NoPost(), state, ["/x/a.pdf"],
                                 allow_resubmit=False)
        self.assertIn("--force", str(cm.exception))

    def test_non_upload_assignment_refused(self):
        state = _state(submission_types=["external_tool"])
        with self.assertRaises(ul.UploadError) as cm:
            ul.submit_assignment(self.NoPost(), state, ["/x/a.pdf"])
        self.assertIn("不支持在线文件上传", str(cm.exception))


class PreflightTests(unittest.TestCase):
    class Resp:
        status_code = 200
        text = ""
        headers = {}

        def __init__(self, body):
            self._body = body

        def json(self):
            return self._body

    class Session:
        def __init__(self):
            self.posts = 0

        def post(self, url, **kwargs):
            self.posts += 1
            return PreflightTests.Resp({"attachments": [{"id": 9}]})

    def test_preflight_attachments_short_circuits_upload(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "a.pdf")
            open(p, "w").close()
            s = self.Session()
            self.assertEqual(ul._upload_one(s, _state(), p), 9)
            self.assertEqual(s.posts, 1)  # 只发预检，不再上传


class RecentFileTests(unittest.TestCase):
    class Resp:
        status_code = 200

        def __init__(self, files):
            self._files = files

        def json(self):
            return self._files

    class Session:
        def __init__(self, files):
            self._files = files

        def get(self, *a, **k):
            return RecentFileTests.Resp(self._files)

    def test_picks_recent_matching_file_only(self):
        now = datetime.now(timezone.utc)
        old = (now - timedelta(minutes=45)).isoformat().replace("+00:00", "Z")
        new = (now - timedelta(minutes=1)).isoformat().replace("+00:00", "Z")
        files = [
            {"id": 1, "filename": "old__a.pdf", "size": 10, "created_at": old},
            {"id": 2, "filename": "new__a.pdf", "size": 10, "created_at": new},
        ]
        self.assertEqual(
            ul._recent_file_id(self.Session(files), _state(), "a.pdf", 10), 2)

    def test_ignores_size_mismatch(self):
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        files = [{"id": 1, "filename": "a.pdf", "size": 11, "created_at": now}]
        self.assertIsNone(
            ul._recent_file_id(self.Session(files), _state(), "a.pdf", 10))


class VerifyTests(unittest.TestCase):
    def setUp(self):
        self.orig_api = ul._api_json
        self.orig_sleep = ul.time.sleep
        ul.time.sleep = lambda _s: None

    def tearDown(self):
        ul._api_json = self.orig_api
        ul.time.sleep = self.orig_sleep

    def test_resubmission_needs_new_timestamp_or_attempt(self):
        state = _state(workflow_state="submitted",
                       submitted_at="old", attempt=1)
        ul._api_json = lambda *a, **k: {
            "submitted_at": "old", "workflow_state": "submitted", "attempt": 1}
        with self.assertRaises(ul.UploadError):
            ul._verify_submission(object(), state)

    def test_resubmission_accepts_new_attempt(self):
        state = _state(workflow_state="submitted",
                       submitted_at="old", attempt=1)
        ul._api_json = lambda *a, **k: {
            "submitted_at": "old", "workflow_state": "submitted", "attempt": 2}
        self.assertEqual(
            ul._verify_submission(object(), state)["attempt"], 2)


class UploadFlowTests(unittest.TestCase):
    """用假 inspect/submit 验证 nbkit.upload 的双确认闸门；不访问网络。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = tempfile.TemporaryDirectory()
        self._old_state = os.environ.get("NBKIT_STATE_DIR")
        self._old_log = os.environ.get("NBKIT_LOG_DIR")
        os.environ["NBKIT_STATE_DIR"] = self.state.name
        os.environ["NBKIT_LOG_DIR"] = os.path.join(self.state.name, "logs")
        self.stem = "1-测试姓名-实验一"
        self.pdf = os.path.join(self.tmp.name, self.stem + ".pdf")
        open(self.pdf, "w").close()
        # upload 现在有硬门禁（audit PASS + 人抽查过 PDF）：这里按要求造出这两个前提，
        # 用例本身验证的是"确认闸门"，不是门禁本身（门禁在 test_nbkit_gates.py 单独测）。
        draft = os.path.join(self.tmp.name, "draft.ipynb")
        open(draft, "w").close()
        with contextlib.redirect_stdout(io.StringIO()):
            nbkit.record_audit("c", "实验一", draft, {"cells": 1, "images": 0})
            nbkit.gate_set("c", "实验一", pdf_checked=True, pdf_path=self.pdf)
        self.v = {
            "course": "c", "course_label": "课程",
            "student_id": "1", "student_name": "测试姓名",
            "pattern": "{id}-{name}-{exp}", "output_dir": self.tmp.name,
            "upload_files": "pdf",
            "lms": {"base": "http://lms", "username": "u", "password": "p"},
        }
        self.orig_resolve = nbkit.resolve
        self.orig_inspect = ul.inspect_assignment
        self.orig_submit = ul.submit_assignment
        self.orig_submit_ids = ul.submit_uploaded_files
        nbkit.resolve = lambda course=None: self.v
        self.calls = []
        self.id_calls = []

    def tearDown(self):
        nbkit.resolve = self.orig_resolve
        ul.inspect_assignment = self.orig_inspect
        ul.submit_assignment = self.orig_submit
        ul.submit_uploaded_files = self.orig_submit_ids
        if self._old_state is None:
            os.environ.pop("NBKIT_STATE_DIR", None)
        else:
            os.environ["NBKIT_STATE_DIR"] = self._old_state
        if self._old_log is None:
            os.environ.pop("NBKIT_LOG_DIR", None)
        else:
            os.environ["NBKIT_LOG_DIR"] = self._old_log
        self.state.cleanup()
        self.tmp.cleanup()

    def _patch(self, state):
        ul.inspect_assignment = lambda *a, **k: (state, object())
        result = {
            "workflow_state": "submitted", "submitted_at": "2026-01-01T00:00:00Z",
            "attempt": 1, "attachments": [],
        }
        ul.submit_assignment = lambda *a, **k: self.calls.append((a, k)) or result
        ul.submit_uploaded_files = lambda *a, **k: self.id_calls.append((a, k)) or result

    def _run(self, **kwargs):
        with contextlib.redirect_stdout(io.StringIO()):
            return nbkit.upload("http://lms/courses/1/assignments/2", course="c",
                                exp="实验一", files_mode="pdf", **kwargs)

    def test_dry_run_never_calls_submit(self):
        self._patch(_state())
        self._run(yes=False)
        self.assertEqual(self.calls, [])

    def test_yes_without_force_on_existing_never_calls_submit(self):
        self._patch(_state(workflow_state="submitted",
                           submitted_at="2026-01-01T00:00:00Z", attempt=1))
        with self.assertRaises(RuntimeError):
            self._run(yes=True, force=False)
        self.assertEqual(self.calls, [])

    def test_yes_with_force_calls_submit(self):
        self._patch(_state(workflow_state="submitted",
                           submitted_at="2026-01-01T00:00:00Z", attempt=1))
        self._run(yes=True, force=True)
        self.assertEqual(len(self.calls), 1)

    def test_file_id_dry_run_never_submits(self):
        self._patch(_state())
        self._run(file_ids=[601623], yes=False)
        self.assertEqual(self.id_calls, [])

    def test_file_id_yes_submits_existing_id(self):
        self._patch(_state())
        self._run(file_ids=[601623], yes=True)
        self.assertEqual(self.id_calls[0][0][2], [601623])
        self.assertEqual(self.calls, [])


class FileObjectTests(unittest.TestCase):
    class Resp:
        status_code = 201
        headers = {}

        def __init__(self, body=None, text=""):
            self._body = body
            self.text = text

        def json(self):
            if self._body is None:
                raise ValueError
            return self._body

    def test_direct_json_file_object(self):
        up = self.Resp({"id": 42})
        obj = ul._file_object_from_response(object(), _state(), {}, up)
        self.assertEqual(obj, {"id": 42})

    def test_attachments_wrapped_file_object(self):
        up = self.Resp({"attachments": [{"id": 43}]})
        obj = ul._file_object_from_response(object(), _state(), {}, up)
        self.assertEqual(obj, {"id": 43})

    def test_success_url_xml_then_json(self):
        class Session:
            def get(self, url, **kwargs):
                assert "bucket=b" in url or kwargs.get("params", {}).get("bucket") == "b"
                return type("R", (), {
                    "status_code": 200,
                    "json": lambda self: {"id": 7, "filename": "a.pdf"},
                })()

        pre = {"success_url": "http://lms/files/complete",
               "upload_params": {"success_url": "http://lms/files/complete"}}
        up = self.Resp(None, "<PostResponse><Bucket>b</Bucket>"
                             "<Key>k</Key><ETag>e</ETag></PostResponse>")
        obj = ul._file_object_from_response(Session(), _state(), pre, up)
        self.assertEqual(obj["id"], 7)


if __name__ == "__main__":
    unittest.main()
