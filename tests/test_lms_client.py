# -*- coding: utf-8 -*-
"""共享 LMS 客户端的离线单测：凭据文件、URL/CSRF/表单解析、课件 HTML 提取。不访问网络。"""
import json
import os
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import crawl_lms  # noqa: E402
import lms_client as lc  # noqa: E402


class CredFileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cred = os.path.join(self.tmp.name, "cred.json")
        self._old = os.environ.get(lc.CRED_ENV)
        os.environ[lc.CRED_ENV] = self.cred

    def tearDown(self):
        if self._old is None:
            os.environ.pop(lc.CRED_ENV, None)
        else:
            os.environ[lc.CRED_ENV] = self._old
        self.tmp.cleanup()

    def test_env_overrides_path(self):
        self.assertEqual(os.path.abspath(lc.cred_path()), os.path.abspath(self.cred))

    def test_save_then_load_roundtrip(self):
        lc.save_credentials("课A", "u1", "p1")
        self.assertEqual(lc.load_credentials("课A"), {"username": "u1", "password": "p1"})
        with open(self.cred, encoding="utf-8") as f:
            data = json.load(f)
        self.assertEqual(data["courses"]["课A"]["username"], "u1")

    def test_partial_update_keeps_other_field(self):
        lc.save_credentials("课A", "u1", "p1")
        lc.save_credentials("课A", "", "p2")
        self.assertEqual(lc.load_credentials("课A"), {"username": "u1", "password": "p2"})

    def test_missing_raises_question_with_course(self):
        with self.assertRaises(lc.UploadError) as cm:
            lc.load_credentials("课B")
        msg = str(cm.exception)
        self.assertIn("课B", msg)
        self.assertIn("init --course 课B", msg)

    def test_missing_optional_returns_empty(self):
        self.assertEqual(lc.load_credentials("课B", required=False),
                         {"username": "", "password": ""})

    def test_has_credentials(self):
        lc.save_credentials("课A", "u", "p")
        self.assertTrue(lc.has_credentials("课A"))
        self.assertFalse(lc.has_credentials("课B"))


class ParseTests(unittest.TestCase):
    def test_url_with_query(self):
        self.assertEqual(
            lc.parse_assignment_url("http://lms/courses/194/assignments/2179?module_item_id=8601"),
            ("194", "2179"))

    def test_non_assignment_url_rejected(self):
        with self.assertRaises(lc.UploadError):
            lc.parse_assignment_url("http://lms/courses/194/modules")

    def test_csrf_meta_reversed_attrs(self):
        html = '<meta content="tok&amp;1" name="csrf-token">'
        self.assertEqual(lc.csrf_token(html), "tok&1")

    def test_csrf_hidden_with_extra_attrs(self):
        html = ('<input id="x" data-a="1" value="secret" type="hidden" '
                'name="authenticity_token" class="y">')
        self.assertEqual(lc.csrf_token(html), "secret")

    def test_csrf_missing_returns_none(self):
        self.assertIsNone(lc.csrf_token("<html></html>"))

    def test_form_fields_only_hidden(self):
        html = ('<form id="submit_online_upload_form" action="/x">'
                '<input type="hidden" name="a" value="1">'
                '<input type="file" name="f">'
                '</form>')
        self.assertEqual(lc.form_fields(html), {"a": "1"})

    def test_form_action_fallback(self):
        self.assertEqual(lc.form_action("<html></html>", "http://x/y"), "http://x/y")


class CrawlHtmlTests(unittest.TestCase):
    def test_nested_div_not_truncated(self):
        html = ('<div class="description user_content">'
                '<p>第一段</p><div class="inner"><p>嵌套里的正文</p></div>'
                '<p>末尾段</p></div></div>')
        md = crawl_lms.html_to_markdown(html)
        self.assertIn("第一段", md)
        self.assertIn("嵌套里的正文", md)
        self.assertIn("末尾段", md)

    def test_fallback_to_description_without_user_content(self):
        html = '<div class="description"><p>只有 description</p></div>'
        self.assertIn("只有 description", crawl_lms.html_to_markdown(html))

    def test_fallback_to_body(self):
        html = "<html><body><p>整页兜底</p></body></html>"
        self.assertIn("整页兜底", crawl_lms.html_to_markdown(html))

    def test_pre_block_becomes_fenced_code(self):
        html = ('<div class="user_content"><pre><code>public class A {}</code></pre></div>')
        md = crawl_lms.html_to_markdown(html)
        self.assertIn("```java", md)
        self.assertIn("public class A {}", md)

    def test_extract_title_strips_lms_suffix(self):
        self.assertEqual(crawl_lms.extract_title("<title>实验五：LMS</title>"), "实验五")


class BatchUrlTests(unittest.TestCase):
    def test_batch_uses_course_id(self):
        urls = crawl_lms.generate_batch_urls(10, 11, 20, 21, base="http://lms",
                                            course_id="207")
        self.assertEqual(urls[0], "http://lms/courses/207/assignments/10?module_item_id=20")
        self.assertEqual(len(urls), 2)

    def test_batch_without_course_id_asks_for_it(self):
        os.environ.pop("LMS_COURSE_ID", None)
        with self.assertRaises(ValueError) as cm:
            crawl_lms.generate_batch_urls(1, 2, 1, 2, base="http://lms")
        self.assertIn("course_id", str(cm.exception))


if __name__ == "__main__":
    unittest.main()
