"""
爬取 LMS 实验操作手册并保存为 Markdown。

用法:
    # 单 URL（课程号从 URL 解析，不硬编码）
    python crawl_lms.py <URL>
    python crawl_lms.py http://10.30.0.135/courses/194/assignments/2179?module_item_id=8601

    # 批量（作业号范围 + module_item_id 范围，课程号取自档案 lms.course_id）
    python crawl_lms.py --batch <start_assign> <end_assign> <start_module> <end_module>
    python crawl_lms.py --batch 2181 2184 8603 8606

环境变量（由 nbkit.py crawl 注入；也可手动设置，不设置则交互输入）:
    LMS_USERNAME   登录账号
    LMS_PASSWORD   登录密码
    LMS_BASE       LMS 地址，默认 http://10.30.0.135
    LMS_COURSE_ID  批量模式的课程号（单 URL 爬过一次后 nbkit 会自动落盘到档案）

登录 / CSRF / URL 解析统一来自 lms_client.py，与 upload_lms.py 共用一份事实源。
"""

import os
import re
import sys
from html import unescape

import requests

from lms_client import (  # noqa: F401  (login 按旧名 re-export)
    DEFAULT_LMS_BASE,
    UploadError,
    login,
    make_session,
    parse_assignment_url,
)

BASE = os.environ.get("LMS_BASE", DEFAULT_LMS_BASE)


def html_to_markdown(html: str) -> str:
    """将 user_content 区域的 HTML 转为 Markdown。

    提取用 div 深度平衡扫描：旧实现靠 `</div>\\s*</div>` 正则，遇到课件里嵌套表格/列表就
    提前截断，正文后半段整段丢失。取不到 user_content 时按 description → #content → body 逐级兜底。
    """
    content = _extract_user_content(html)

    # ---- 第一步: 标记代码块区域，避免内部标签被误处理 ----
    content = re.sub(r'<pre[^>]*>', '\n```\n', content)
    content = re.sub(r'</pre>', '\n```\n', content)
    content = re.sub(r'<code[^>]*>', '`', content)
    content = re.sub(r'</code>', '`', content)

    # ---- 第二步: 块级元素 ----
    content = re.sub(r'<h3[^>]*>', '\n### ', content)
    content = re.sub(r'</h3>', '\n', content)
    content = re.sub(r'<h2[^>]*>', '\n## ', content)
    content = re.sub(r'</h2>', '\n', content)
    content = re.sub(r'<h1[^>]*>', '\n# ', content)
    content = re.sub(r'</h1>', '\n', content)

    content = re.sub(r'<p[^>]*>', '\n', content)
    content = re.sub(r'</p>', '\n', content)
    content = re.sub(r'<br\s*/?>', '\n', content)

    # 列表
    content = re.sub(r'<li[^>]*>', '\n- ', content)
    content = re.sub(r'</li>', '', content)
    content = re.sub(r'<ul[^>]*>', '\n', content)
    content = re.sub(r'</ul>', '\n', content)
    content = re.sub(r'<ol[^>]*>', '\n', content)
    content = re.sub(r'</ol>', '\n', content)

    # 表格：按行/格摊平，避免整张表粘成一行
    content = re.sub(r'<tr[^>]*>', '\n', content)
    content = re.sub(r'</t[dh]>', ' | ', content)

    # ---- 第三步: 行内元素 ----
    content = re.sub(r'<strong[^>]*>', '**', content)
    content = re.sub(r'</strong>', '**', content)
    content = re.sub(r'<b[^>]*>', '**', content)
    content = re.sub(r'</b>', '**', content)
    content = re.sub(r'<em[^>]*>', '*', content)
    content = re.sub(r'</em>', '*', content)

    # 移除 span / div 标签
    content = re.sub(r'<span[^>]*>', '', content)
    content = re.sub(r'</span>', '', content)
    content = re.sub(r'<div[^>]*>', '', content)
    content = re.sub(r'</div>', '', content)

    # 移除剩余 HTML 标签
    content = re.sub(r'<[^>]+>', '', content)

    # ---- 第四步: 解码实体 & 清洗 ----
    content = unescape(content)
    content = content.replace('\u00a0', '')    # &nbsp; → 直接删除
    content = content.replace('\u200b', '')    # 零宽空格
    lines = content.split('\n')
    cleaned = []
    for line in lines:
        s = line.strip()
        cleaned.append(s)
    content = '\n'.join(cleaned)
    content = re.sub(r'\n{3,}', '\n\n', content)
    content = re.sub(r'([^\n])\n```', r'\1\n\n```', content)
    content = re.sub(r'```\n([^\n`])', r'```\n\n\1', content)
    content = content.strip()

    # ---- 第五步: 修复代码块格式 ----
    content = _fix_code_blocks(content)

    return content + '\n'


def _extract_user_content(html: str) -> str:
    """按 div 深度平衡取出 user_content 内部 HTML；取不到逐级兜底。"""
    html = html or ""
    open_re = re.compile(
        r'<div[^>]*class=["\'][^"\']*user_content[^"\']*["\'][^>]*>', re.I)
    m = open_re.search(html)
    if not m:
        # 兜底 1：description 区域（老版 Canvas 没有 user_content）
        m = re.search(r'<div[^>]*class=["\'][^"\']*description[^"\']*["\'][^>]*>', html, re.I)
    if not m:
        # 兜底 2：#content 容器
        m = re.search(r'<div[^>]*id=["\']content["\'][^>]*>', html, re.I)
    if not m:
        # 兜底 3：整页 body，至少不空手而归
        body = re.search(r'<body[^>]*>(.*)</body>', html, re.I | re.S)
        if body:
            return body.group(1)
        raise ValueError("未找到 user_content 区域（也没有 description / #content / body）")

    return _balanced_div(html, m.end())


def _balanced_div(html: str, start: int) -> str:
    """从 start 起扫描 div 开合，返回深度归零前的内容（不含最外层闭合标签）。"""
    depth = 1
    pos = start
    tag_re = re.compile(r'<div\b[^>]*>|</div\s*>', re.I)
    while depth > 0:
        m = tag_re.search(html, pos)
        if not m:
            return html[start:]           # 页面被截断：给到末尾，总比丢正文好
        depth += -1 if m.group(0).lower().startswith("</") else 1
        if depth == 0:
            return html[start:m.start()]
        pos = m.end()
    return html[start:]


def _detect_lang(code: str) -> str:
    """根据代码内容猜测语言。"""
    java_kw = [
        'public class', 'import java', 'package ',
        'HBaseConfiguration', 'NamespaceDescriptor',
        'ConnectionFactory', 'HTableDescriptor', 'IOException',
    ]
    xml_kw = ['<dependency>', '<groupId>', '</dependency>']
    bash_kw = ['cd /', 'hdfs ', './start', 'namenode', '/hbase/']

    if any(kw in code for kw in java_kw):
        return 'java'
    if any(kw in code for kw in xml_kw):
        return 'xml'
    if any(kw in code for kw in bash_kw):
        return 'bash'
    return ''


def _fix_code_blocks(text: str) -> str:
    """修复 HTML 转换后残留的冗余反引号，并添加语言标注。"""
    lines = text.split('\n')
    result = []
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        if stripped == '```' and i + 1 < len(lines):
            peek = i + 1
            has_wrapping = False
            while peek < len(lines) and lines[peek].strip() != '```':
                if lines[peek].strip().startswith('`'):
                    has_wrapping = True
                    break
                peek += 1

            if has_wrapping:
                code_lines = []
                i += 1
                while i < len(lines) and lines[i].strip() != '```':
                    s = lines[i]
                    stripped_s = s.strip()
                    if stripped_s.startswith('`'):
                        idx = s.find('`')
                        s = s[:idx] + s[idx + 1:]
                    if s.strip().endswith('`') and len(s.strip()) > 1:
                        idx = s.rfind('`')
                        s = s[:idx] + s[idx + 1:]
                    code_lines.append(s)
                    i += 1

                lang = _detect_lang('\n'.join(code_lines))
                result.append(f'```{lang}')
                result.extend(code_lines)
                result.append('```')
                i += 1
                continue

        result.append(line)
        i += 1

    return '\n'.join(result)


def extract_title(html: str) -> str:
    """从 HTML 提取页面标题。"""
    m = re.search(r'<title>([^<]+)</title>', html)
    if m:
        title = unescape(m.group(1)).strip()
        title = re.sub(r'\s*[：:]\s*LMS\s*$', '', title)
        return title
    return "实验手册"


def crawl_single_url(session: requests.Session, url: str) -> None:
    """爬取单个 URL 并保存为 Markdown（复用已登录的 session）。"""
    try:
        print(f"\n[抓取] 正在处理: {url}")
        resp = session.get(url, timeout=60)
        resp.raise_for_status()
        resp.encoding = 'utf-8'

        html = resp.text
        title = extract_title(html)
        print(f"[抓取] 标题: {title}")

        print(f"[转换] 正在转换为 Markdown...")
        md = html_to_markdown(html)

        # 生成安全文件名
        safe_name = re.sub(r'[\\/:*?"<>|]', '-', title)
        filename = f"{safe_name}.md"

        with open(filename, 'w', encoding='utf-8') as f:
            f.write(md)

        print(f"[保存] 已保存到: {filename}")
        print(f"[统计] 字符数: {len(md)}, 行数: {md.count(chr(10)) + 1}")
    except Exception as e:
        print(f"[错误] 处理 {url} 失败: {str(e)}")


def generate_batch_urls(start_assign: int, end_assign: int, start_module: int, end_module: int,
                        base: str | None = None, course_id: str | None = None) -> list:
    """根据范围生成批量 URL 列表；课程号来自档案，不再硬编码 194。"""
    base = (base or BASE).rstrip("/")
    cid = str(course_id or os.environ.get("LMS_COURSE_ID") or "").strip()
    if not cid.isdigit():
        raise ValueError(
            "批量模式缺课程号：档案 courses.<k>.lms.course_id 没记录。\n"
            "先用单 URL 爬一次（nbkit 会自动把课程号落盘），或 "
            "python nbkit.py set courses.<k>.lms.course_id=<课程号>"
        )
    urls = []
    assign_count = end_assign - start_assign + 1
    module_count = end_module - start_module + 1
    if assign_count != module_count or assign_count <= 0:
        raise ValueError("assignments范围和module_item_id范围的数量不匹配，或范围无效")

    for i in range(assign_count):
        assign_id = start_assign + i
        module_id = start_module + i
        urls.append(f"{base}/courses/{cid}/assignments/{assign_id}?module_item_id={module_id}")
    return urls


def main():
    """主函数：处理命令行参数，支持单 URL/批量模式。"""
    target_url = None
    batch = False
    if len(sys.argv) == 2 and not sys.argv[1].startswith("--"):
        target_url = sys.argv[1]
    elif len(sys.argv) == 6 and sys.argv[1] == "--batch":
        batch = True
    else:
        print(__doc__)
        sys.exit(1)

    course_id = os.environ.get("LMS_COURSE_ID", "").strip()
    if target_url:
        course_id, _aid = parse_assignment_url(target_url)
    if not course_id.isdigit():
        print(f"[错误] {('批量模式' if batch else '单 URL 模式')}缺课程号："
              "档案 courses.<k>.lms.course_id 没记录。\n"
              "先用单 URL 爬一次（nbkit 会自动把课程号落盘），或 "
              "python nbkit.py set courses.<k>.lms.course_id=<课程号>")
        sys.exit(1)

    user = os.environ.get("LMS_USERNAME") or input("账号: ").strip()
    pwd = os.environ.get("LMS_PASSWORD") or input("密码: ").strip()
    if not user or not pwd:
        print("账号密码不能为空")
        sys.exit(1)

    session = make_session()
    print("[登录] 正在登录...")
    try:
        login(session, os.environ.get("LMS_BASE", DEFAULT_LMS_BASE), user, pwd, course_id)
    except UploadError as e:
        print(f"[登录] 失败：{e}")
        sys.exit(1)
    print("[登录] 登录成功！")

    if target_url:
        crawl_single_url(session, target_url)
    else:
        try:
            start_assign = int(sys.argv[2])
            end_assign = int(sys.argv[3])
            start_module = int(sys.argv[4])
            end_module = int(sys.argv[5])
        except ValueError:
            print("批量模式参数必须为整数！")
            print(__doc__)
            sys.exit(1)

        try:
            urls = generate_batch_urls(start_assign, end_assign, start_module, end_module,
                                       course_id=course_id)
            print(f"\n[批量] 生成 {len(urls)} 个URL待爬取:")
            for idx, url in enumerate(urls, 1):
                print(f"       {idx}. {url}")
        except ValueError as e:
            print(f"[批量] 生成URL失败: {e}")
            sys.exit(1)

        print("\n[批量] 开始批量爬取...")
        for url in urls:
            crawl_single_url(session, url)
        print("\n[批量] 所有URL处理完成！")


if __name__ == "__main__":
    main()
