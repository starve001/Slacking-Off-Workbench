# -*- coding: utf-8 -*-
"""manifest 门禁、运行态、问询记忆、上传日志、打包排除的离线单测。不访问网络。"""
import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
import zipfile
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import nbformat as nbf  # noqa: E402

import nbkit  # noqa: E402


def _quiet(fn, *a, **k):
    with contextlib.redirect_stdout(io.StringIO()):
        return fn(*a, **k)


def _notebook(path, cells):
    """cells: [(source, kind)]，kind=ok 给一条 execute_result，err 给一条 error。"""
    nb = nbf.v4.new_notebook()
    for src, kind in cells:
        c = nbf.v4.new_code_cell(src)
        if kind == "ok":
            c.outputs = [nbf.v4.new_output("execute_result", data={"text/plain": "2"},
                                           execution_count=1)]
        elif kind == "err":
            c.outputs = [nbf.v4.new_output("error", ename="ValueError", evalue="boom",
                                           traceback=["tb"])]
        nb.cells.append(c)
    nbf.write(nb, path)
    return path


class EnvCase(unittest.TestCase):
    """统一的临时环境：档案 / 运行态 / 日志 / 凭据都重定向到临时目录。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        self.out = os.path.join(self.root, "out")
        os.makedirs(self.out, exist_ok=True)
        self.profile = os.path.join(self.root, "profile.json")
        with open(self.profile, "w", encoding="utf-8") as f:
            json.dump({
                "student": {"id": "1", "name": "测试"},
                "default_course": "k",
                "courses": {"k": {"label": "课", "output_dir": self.out,
                                  "python": sys.executable}},
            }, f, ensure_ascii=False)
        self._env = {k: os.environ.get(k) for k in (
            "NBKIT_PROFILE", "NBKIT_STATE_DIR", "NBKIT_LOG_DIR", "NBKIT_CRED_FILE", "NBKIT_GATE")}
        os.environ["NBKIT_PROFILE"] = self.profile
        os.environ["NBKIT_STATE_DIR"] = os.path.join(self.root, "runs")
        os.environ["NBKIT_LOG_DIR"] = os.path.join(self.root, "logs")
        os.environ["NBKIT_CRED_FILE"] = os.path.join(self.root, "cred.json")
        os.environ.pop("NBKIT_GATE", None)

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def build(self, name="draft.ipynb", kind="ok"):
        return _notebook(os.path.join(self.out, name), [("1+1", kind)])


class AuditGateTests(EnvCase):
    def test_audit_without_record_leaves_no_manifest(self):
        p = self.build()
        _quiet(nbkit.audit, p)
        self.assertFalse(os.path.exists(nbkit.manifest_path("k", "实验一")))

    def test_deliver_blocked_without_audit_pass(self):
        p = self.build()
        with self.assertRaises(RuntimeError) as cm:
            _quiet(nbkit.deliver, p, "实验一", course="k")
        self.assertIn("门禁拒绝", str(cm.exception))

    def test_record_then_deliver_passes(self):
        p = self.build()
        _quiet(nbkit.audit, p, course="k", exp="实验一", record=True)
        m = nbkit.load_manifest("k", "实验一")
        self.assertTrue(m["audit"]["passed"])
        self.assertEqual(len(m["audit"]["source_sha256"]), 64)
        new = _quiet(nbkit.deliver, p, "实验一", course="k")
        self.assertTrue(os.path.exists(new))
        self.assertEqual(os.path.basename(new), "1-测试-实验一.ipynb")
        m = nbkit.load_manifest("k", "实验一")
        self.assertEqual(os.path.abspath(m["delivered"]["path"]), os.path.abspath(new))

    def test_changed_notebook_invalidates_gate(self):
        p = self.build()
        _quiet(nbkit.audit, p, course="k", exp="实验一", record=True)
        _notebook(p, [("1+1", "ok"), ("2+2", "ok")])      # audit 之后又改了文件
        with self.assertRaises(RuntimeError) as cm:
            _quiet(nbkit.deliver, p, "实验一", course="k")
        self.assertIn("sha256", str(cm.exception))

    def test_failed_audit_clears_previous_pass(self):
        good = self.build()
        _quiet(nbkit.audit, good, course="k", exp="实验一", record=True)
        self.assertTrue(nbkit.load_manifest("k", "实验一")["audit"]["passed"])
        bad = self.build("bad.ipynb", kind="err")
        with self.assertRaises(RuntimeError):
            _quiet(nbkit.audit, bad, course="k", exp="实验一", record=True)
        self.assertFalse(nbkit.load_manifest("k", "实验一")["audit"].get("passed"))

    def test_upload_gate_needs_pdf_checked(self):
        p = self.build()
        _quiet(nbkit.audit, p, course="k", exp="实验一", record=True)
        pdf = os.path.join(self.out, "draft.pdf")
        open(pdf, "w").close()
        m = nbkit.load_manifest("k", "实验一")
        m["pdf"] = {"path": pdf, "pages": 1, "checked": False}
        nbkit.save_manifest("k", "实验一", m)
        with self.assertRaises(RuntimeError) as cm:
            nbkit._require_gate("upload", "k", "实验一", notebook=p)
        self.assertIn("第一道门", str(cm.exception))
        _quiet(nbkit.gate_set, "k", "实验一", pdf_checked=True, pdf_path=pdf)
        nbkit._require_gate("upload", "k", "实验一", notebook=p)   # 放行，不抛

    def test_gate_bypass_only_with_env(self):
        p = self.build()
        os.environ["NBKIT_GATE"] = "off"
        with contextlib.redirect_stdout(io.StringIO()):
            nbkit._require_gate("deliver", "k", "实验一", notebook=p)

    def test_fixes_recorded(self):
        p = self.build()
        _quiet(nbkit.audit, p, course="k", exp="实验一", record=True,
               fixes=["已自修复：内核缺少 ipykernel，改用档案解释器"])
        fixes = nbkit.load_manifest("k", "实验一")["fixes"]
        self.assertEqual(len(fixes), 1)
        self.assertIn("已自修复", fixes[0]["note"])


class DeliverMoveTests(EnvCase):
    def test_sibling_pdf_and_html_moved_with_new_stem(self):
        p = self.build()
        for ext in (".pdf", ".html"):
            with open(os.path.join(self.out, "draft" + ext), "w") as f:
                f.write("x")
        _quiet(nbkit.audit, p, course="k", exp="实验一", record=True)
        _quiet(nbkit.deliver, p, "实验一", course="k")
        for ext in (".ipynb", ".pdf", ".html"):
            self.assertTrue(os.path.exists(os.path.join(self.out, "1-测试-实验一" + ext)), ext)
            self.assertFalse(os.path.exists(os.path.join(self.out, "draft" + ext)), ext)
        m = nbkit.load_manifest("k", "实验一")
        self.assertTrue(m["pdf"]["path"].endswith("1-测试-实验一.pdf"))

    def test_existing_target_refused_without_force(self):
        p = self.build()
        _quiet(nbkit.audit, p, course="k", exp="实验一", record=True)
        open(os.path.join(self.out, "1-测试-实验一.ipynb"), "w").close()
        with self.assertRaises(RuntimeError) as cm:
            _quiet(nbkit.deliver, p, "实验一", course="k")
        self.assertIn("--force", str(cm.exception))

    def test_move_safe_falls_back_on_replace_error(self):
        src = os.path.join(self.root, "a.txt")
        dst_dir = os.path.join(self.root, "sub")
        with open(src, "w") as f:
            f.write("hello")
        with mock.patch.object(nbkit.os, "replace", side_effect=OSError("cross-device")):
            with contextlib.redirect_stdout(io.StringIO()):
                nbkit._move_safe(src, os.path.join(dst_dir, "a.txt"))
        self.assertFalse(os.path.exists(src))
        with open(os.path.join(dst_dir, "a.txt")) as f:
            self.assertEqual(f.read(), "hello")


class CredentialMigrationTests(EnvCase):
    def _legacy_profile(self, entry):
        with open(self.profile, "w", encoding="utf-8") as f:
            json.dump({"courses": {"k": {"lms": entry}}}, f, ensure_ascii=False)

    def test_migrates_and_removes_plaintext(self):
        self._legacy_profile({"base": "http://lms", "username": "u", "password": "p"})
        result = _quiet(nbkit.migrate_credentials, self.profile)
        self.assertEqual(result["moved"], ["k"])
        with open(self.profile, encoding="utf-8") as f:
            saved = json.load(f)
        lms = saved["courses"]["k"]["lms"]
        self.assertNotIn("username", lms)
        self.assertNotIn("password", lms)
        self.assertEqual(lms["cred_file"], "lms-credentials.json")
        self.assertEqual(nbkit.load_lms_creds("k"), {"username": "u", "password": "p"})

    def test_idempotent(self):
        self._legacy_profile({"username": "u", "password": "p"})
        _quiet(nbkit.migrate_credentials, self.profile)
        again = _quiet(nbkit.migrate_credentials, self.profile)
        self.assertEqual(again["moved"], [])

    def test_half_credentials_not_migrated(self):
        self._legacy_profile({"username": "only-user"})
        result = _quiet(nbkit.migrate_credentials, self.profile)
        self.assertEqual(result["moved"], [])
        self.assertEqual(result["half"], ["k"])
        self.assertFalse(os.path.exists(os.environ["NBKIT_CRED_FILE"]))


class AsksTests(EnvCase):
    def test_set_then_get_roundtrip(self):
        _quiet(nbkit.asks_set, "k", special_requirements="变量名加拼音",
               data_paths=["/data/a.csv"], upload_url="http://lms/courses/1/assignments/2")
        data = nbkit.asks_get("k")
        self.assertEqual(data["special_requirements"], "变量名加拼音")
        self.assertEqual(data["data_paths"], ["/data/a.csv"])

    def test_empty_and_unknown_keys_ignored(self):
        _quiet(nbkit.asks_set, "k", special_requirements="", nonsense="x")
        data = nbkit.asks_get("k")
        self.assertNotIn("special_requirements", data)
        self.assertNotIn("nonsense", data)

    def test_missing_returns_empty(self):
        self.assertEqual(nbkit.asks_get("nope"), {})


class UploadLogTests(EnvCase):
    def _lines(self):
        with open(nbkit.upload_log_path(), encoding="utf-8") as f:
            return [json.loads(ln) for ln in f if ln.strip()]

    def test_four_events_and_no_credentials(self):
        for event in ("dryrun", "refuse", "submit", "verify"):
            nbkit.log_upload(event, course="k", exp="e", title="t",
                             url="http://user:secret@lms/courses/1/assignments/2",
                             files=[os.path.join(self.root, "a.pdf")],
                             workflow_state="submitted", submitted_at="s", attempt=1,
                             attachments=1, mode="pdf")
        lines = self._lines()
        self.assertEqual([x["event"] for x in lines], ["dryrun", "refuse", "submit", "verify"])
        with open(nbkit.upload_log_path(), encoding="utf-8") as f:
            raw = f.read()
        self.assertNotIn("secret", raw)
        self.assertNotIn("user@", raw)
        self.assertIn("a.pdf", raw)

    def test_unknown_event_rejected(self):
        with self.assertRaises(ValueError):
            nbkit.log_upload("hack", course="k")

    def test_rotation_keeps_one_previous(self):
        old = nbkit.LOG_MAX_LINES
        nbkit.LOG_MAX_LINES = 3
        try:
            for _ in range(5):
                nbkit.log_upload("dryrun", course="k", exp="e")
        finally:
            nbkit.LOG_MAX_LINES = old
        self.assertTrue(os.path.exists(nbkit.upload_log_path() + ".1"))

    def test_clean_logs(self):
        nbkit.log_upload("dryrun", course="k", exp="e")
        _quiet(nbkit.clean_logs, all_files=True)
        self.assertFalse(os.path.exists(nbkit.upload_log_path()))


class FilesChoiceTests(EnvCase):
    def test_no_override_asks_with_prefill_hint(self):
        with self.assertRaises(nbkit.ProfileError) as cm:
            nbkit._files_choice({"course": "k", "upload_files": "pdf"}, None)
        msg = str(cm.exception)
        self.assertIn("先问用户", msg)
        self.assertIn("--files pdf", msg)
        self.assertIn("预填", msg)

    def test_override_used(self):
        mode, source = nbkit._files_choice({"course": "k", "upload_files": "pdf"}, "both")
        self.assertEqual(mode, "both")
        self.assertIn("--files", source)


class PackTests(EnvCase):
    def test_pack_excludes_secrets_state_and_logs(self):
        root = os.path.join(self.root, "skill")
        for rel, body in (
            ("SKILL.md", "x"),
            ("profile.json", "{}"),
            ("lms-credentials.json", "{}"),
            ("runs/k/e.json", "{}"),
            ("logs/upload.jsonl", "{}"),
            ("scripts/nbkit.py", "x"),
        ):
            p = os.path.join(root, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w") as f:
                f.write(body)
        out = os.path.join(self.root, "share.zip")
        with mock.patch.object(nbkit, "SKILL_DIR", root):
            _quiet(nbkit.pack, out)
        with zipfile.ZipFile(out) as z:
            names = z.namelist()
        joined = "\n".join(names)
        self.assertNotIn("profile.json", joined)
        self.assertNotIn("lms-credentials.json", joined)
        self.assertNotIn("/runs/", joined)
        self.assertNotIn("/logs/", joined)
        self.assertTrue(any(n.endswith("SKILL.md") for n in names))
        self.assertTrue(any(n.endswith("nbkit.py") for n in names))


class CoverPartsTests(EnvCase):
    def _docx(self, xml):
        path = os.path.join(self.root, "assets", "表头.docx")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("word/document.xml", xml)
            z.writestr("word/_rels/document.xml.rels", "<Relationships/>")
        return path

    def test_cover_unescapes_and_missing_images_ok(self):
        xml = ("<w:document><w:body>"
               "<w:p><w:r><w:t>实验室：数据 &amp; 智能实验室</w:t></w:r></w:p>"
               "<w:p><w:r><w:t>院    系：计算机学院</w:t></w:r></w:p>"
               "</w:body></w:document>")
        self._docx(xml)
        with mock.patch.object(nbkit, "ASSETS_DIR", os.path.join(self.root, "assets")):
            parts = nbkit._cover_parts()
        self.assertEqual(parts["fixed"]["实验室"], "数据 & 智能实验室")
        self.assertEqual(parts["fixed"]["院系"], "计算机学院")
        self.assertEqual(parts["fixed"]["年级"], "")      # 缺字段兜底为空，不抛
        self.assertEqual(parts["images"], [])             # 没有图片也不炸


class LintTests(EnvCase):
    """代码单元格单行 ≤80 显示列：PDF 页宽折行/截断的硬规范。"""

    def _nb_with(self, *sources):
        path = os.path.join(self.out, "lint.ipynb")
        _notebook(path, [(s, "ok") for s in sources])
        return path

    def test_long_ascii_line_flagged_with_location(self):
        path = self._nb_with("x = " + "1 + " * 30 + "1")
        bad = _quiet(nbkit.lint, path)
        self.assertEqual(len(bad), 1)
        self.assertEqual(bad[0]["cell"], 0)
        self.assertEqual(bad[0]["line"], 1)
        self.assertGreater(bad[0]["width"], 80)

    def test_short_lines_pass(self):
        path = self._nb_with("df = pd.read_csv('./data/a.csv')\ndf.head()")
        self.assertEqual(_quiet(nbkit.lint, path), [])

    def test_chinese_counts_double_width(self):
        # 41 个汉字 = 82 显示列，字符数只有 41：按 len() 会漏判
        path = self._nb_with("# " + "汉" * 41)
        bad = _quiet(nbkit.lint, path)
        self.assertEqual(len(bad), 1)
        self.assertGreaterEqual(bad[0]["width"], 82)

    def test_tab_expands_to_four_columns(self):
        path = self._nb_with("\t" * 21 + "pass")
        self.assertGreaterEqual(_quiet(nbkit.lint, path)[0]["width"], 84)

    def test_max_line_override(self):
        path = self._nb_with("y = " + "2 + " * 20 + "2")
        self.assertEqual(_quiet(nbkit.lint, path, max_len=200), [])
        self.assertTrue(_quiet(nbkit.lint, path, max_len=40))

    def test_markdown_ignored_unless_requested(self):
        path = os.path.join(self.out, "md.ipynb")
        nb = nbf.v4.new_notebook()
        nb.cells = [nbf.v4.new_markdown_cell("## " + "说" * 60)]
        nbf.write(nb, path)
        self.assertEqual(_quiet(nbkit.lint, path), [])
        self.assertTrue(_quiet(nbkit.lint, path, include_md=True))

    def test_audit_reports_but_default_only_warns(self):
        path = self._nb_with("z = " + "3 + " * 25 + "3")
        result = _quiet(nbkit.audit, path)
        self.assertEqual(result["long_lines"], 1)
        self.assertEqual(result["max_code_line"], 80)

    def test_audit_strict_lines_fails_and_clears_record(self):
        ok = self._nb_with("a = 1")
        _quiet(nbkit.audit, ok, course="k", exp="实验一", record=True)
        long_nb = self._nb_with("b = " + "4 + " * 25 + "4")
        with self.assertRaises(RuntimeError) as cm:
            _quiet(nbkit.audit, long_nb, course="k", exp="实验一", record=True,
                   strict_lines=True)
        self.assertIn("显示列", str(cm.exception))
        self.assertFalse(nbkit.load_manifest("k", "实验一")["audit"].get("passed"))

    def test_record_keeps_long_line_count(self):
        path = self._nb_with("c = " + "5 + " * 25 + "5")
        _quiet(nbkit.audit, path, course="k", exp="实验一", record=True)
        m = nbkit.load_manifest("k", "实验一")
        self.assertEqual(m["audit"]["cells"], 1)
        self.assertEqual(m["audit"]["long_lines"], 1)
        self.assertEqual(m["audit"]["max_code_line"], 80)
        # audit 默认只警告不失败，但 pdf/deliver 门禁会拿这个数拒绝
        with self.assertRaises(RuntimeError):
            nbkit._require_gate("deliver", "k", "实验一", notebook=path)

    def test_profile_sets_limit(self):
        self.assertEqual(nbkit.max_code_line(), 80)
        prof = {"tools": {"notebook": {"max_code_line": 100}}}
        self.assertEqual(nbkit.max_code_line(prof), 100)
        self.assertEqual(nbkit.max_code_line({"tools": {"notebook": {"max_code_line": 5}}}), 80)

    def test_cli_returns_nonzero_on_violation(self):
        path = self._nb_with("d = " + "6 + " * 30 + "6")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(nbkit.main(["lint", path]), 1)
            self.assertEqual(nbkit.main(["lint", path, "--max-line", "400"]), 0)

    def test_pdf_gate_blocks_until_long_lines_fixed(self):
        bad = self._nb_with("f = " + "8 + " * 25 + "8")
        _quiet(nbkit.audit, bad, course="k", exp="实验一", record=True)
        with self.assertRaises(RuntimeError) as cm:
            nbkit._require_gate("pdf", "k", "实验一", notebook=bad)
        self.assertIn("显示列", str(cm.exception))
        clean = self._nb_with("f = 1")
        _quiet(nbkit.audit, clean, course="k", exp="实验一", record=True)
        nbkit._require_gate("pdf", "k", "实验一", notebook=clean)   # 改干净后放行

    def test_gate_allows_when_profile_raises_limit(self):
        path = self._nb_with("g = " + "9 + " * 25 + "9")
        _quiet(nbkit.audit, path, course="k", exp="实验一", record=True, max_line=200)
        nbkit._require_gate("pdf", "k", "实验一", notebook=path)

    def test_print_css_never_clips_or_breaks_tokens(self):
        # "不能强行截断"：不许裁剪（overflow hidden），也不许无脑 break-all 拆 token
        css = nbkit.PRINT_CSS
        self.assertIn("pre-wrap", css)
        self.assertNotIn("overflow: hidden", css)
        self.assertNotIn("overflow:hidden", css)
        self.assertNotIn("break-all", css)

    def test_lint_message_forbids_truncating_code(self):
        path = self._nb_with("e = " + "7 + " * 30 + "7")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            nbkit.lint(path)
        out = buf.getvalue()
        self.assertIn("不许删代码", out)
        self.assertIn("括号续行", out)


if __name__ == "__main__":
    unittest.main()
