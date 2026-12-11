#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""pi-ollama-studio 单元测试。

覆盖：HTTP 路由与静态资源、离线 Mock 响应、参数校验、favicon、深色模式 CSS 契约、
零外部 CDN、零不安全 HTML 注入、零硬编码绝对路径。

运行：python -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import os
import re
import sys
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.client import HTTPConnection

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server as gateway  # noqa: E402

INDEX_HTML = os.path.join(ROOT, "index.html")
APP_JS = os.path.join(ROOT, "app.js")
STYLE_CSS = os.path.join(ROOT, "style.css")
SERVER_PY = os.path.join(ROOT, "server.py")

SVG_NAMESPACE = "http://www.w3.org/2000/svg"
CDN_HOSTS = (
    "cdn.tailwindcss.com",
    "cdn.jsdelivr.net",
    "unpkg.com",
    "cdnjs.cloudflare.com",
    "googleapis.com",
    "gstatic.com",
)


def read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def hex_to_rgb(value: str):
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def relative_luminance(rgb) -> float:
    def channel(c: int) -> float:
        v = c / 255.0
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4

    r, g, b = (channel(c) for c in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(fg: str, bg: str) -> float:
    l1 = relative_luminance(hex_to_rgb(fg))
    l2 = relative_luminance(hex_to_rgb(bg))
    lighter, darker = max(l1, l2), min(l1, l2)
    return (lighter + 0.05) / (darker + 0.05)


def resolve_color(css: str, value: str) -> str:
    """把 var(--name) 解析成 :root 里的真实色值。"""
    match = re.fullmatch(r"var\(\s*(--[\w-]+)\s*\)", value.strip())
    if not match:
        return value.strip()
    prop = re.search(r"%s\s*:\s*(#[0-9a-fA-F]{6})" % re.escape(match.group(1)), css)
    if not prop:
        raise AssertionError("CSS 变量 %s 未定义" % match.group(1))
    return prop.group(1)


def rule_body(css: str, selector: str) -> str:
    match = re.search(r"(?m)^%s\s*\{([^}]*)\}" % re.escape(selector), css)
    if not match:
        raise AssertionError("style.css 缺少规则 %s" % selector)
    return match.group(1)


def declared_color(css: str, body: str, prop: str) -> str:
    match = re.search(r"(?<![\w-])%s\s*:\s*([^;]+);" % re.escape(prop), body)
    if not match:
        raise AssertionError("规则体缺少 %s 声明：%s" % (prop, body))
    return resolve_color(css, match.group(1))


# --------------------------------------------------------------------------- #
# HTTP 网关
# --------------------------------------------------------------------------- #

class GatewayTestCase(unittest.TestCase):
    """起一个真实的网关实例；Ollama 指向必然不可达的端口以稳定复现离线场景。"""

    @classmethod
    def setUpClass(cls):
        cls._saved_base = gateway.OLLAMA_BASE
        gateway.OLLAMA_BASE = "http://127.0.0.1:9/v1"
        cls.httpd = gateway.GatewayServer(("127.0.0.1", 0), gateway.Gateway)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        cls.thread.join(timeout=5)
        gateway.OLLAMA_BASE = cls._saved_base

    def call(self, method: str, path: str, body=None, raw: bytes = None, ctype="application/json"):
        if raw is not None:
            data = raw
        elif body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        else:
            data = None
        headers = {"Content-Type": ctype} if data is not None else {}
        req = urllib.request.Request(
            "http://127.0.0.1:%d%s" % (self.port, path), data=data, method=method, headers=headers
        )
        try:
            with self.opener.open(req, timeout=15) as resp:
                return resp.status, resp.headers.get("Content-Type", ""), resp.read()
        except urllib.error.HTTPError as exc:
            try:
                return exc.code, exc.headers.get("Content-Type", ""), exc.read()
            finally:
                exc.close()

    def raw_get(self, path: str):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request("GET", path)
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            conn.close()


class TestRoutingAndStatic(GatewayTestCase):
    def test_index_page(self):
        status, ctype, body = self.call("GET", "/")
        text = body.decode("utf-8")
        self.assertEqual(status, 200)
        self.assertIn("text/html", ctype)
        self.assertIn('<div id="app"', text)
        self.assertIn('src="app.js"', text)
        self.assertIn('href="style.css"', text)

    def test_static_assets(self):
        status, ctype, body = self.call("GET", "/style.css")
        self.assertEqual(status, 200)
        self.assertIn("text/css", ctype)
        self.assertIn(b".timeline", body)

        status, ctype, body = self.call("GET", "/app.js")
        self.assertEqual(status, 200)
        self.assertIn("javascript", ctype)
        self.assertIn(b"runTurn", body)

    def test_unknown_static_file_is_404(self):
        status, ctype, body = self.call("GET", "/nope.txt")
        self.assertEqual(status, 404)
        self.assertIn("application/json", ctype)
        self.assertIn("not found", json.loads(body)["error"]["message"])

    def test_source_file_is_not_served(self):
        status, _, _ = self.call("GET", "/server.py")
        self.assertEqual(status, 403)

    def test_path_traversal_is_blocked(self):
        for path in ("/../server.py", "/..%2fserver.py", "/../../etc/passwd", "/./../server.py"):
            status, _ = self.raw_get(path)
            self.assertIn(status, (403, 404), "路径穿越未拦截：%s -> %s" % (path, status))

    def test_health_reports_offline_ollama(self):
        status, ctype, body = self.call("GET", "/api/health")
        info = json.loads(body)
        self.assertEqual(status, 200)
        self.assertIn("application/json", ctype)
        self.assertTrue(info["ok"])
        self.assertEqual(info["defaults"]["presence_penalty"], 0)
        self.assertEqual(info["defaults"]["num_ctx"], 65536)
        self.assertFalse(info["ollama"]["reachable"])

    def test_options_preflight(self):
        status, _, body = self.call("OPTIONS", "/api/health")
        self.assertEqual(status, 204)
        self.assertEqual(body, b"")

    def test_unknown_post_route(self):
        status, _, body = self.call("POST", "/api/nope", body={})
        self.assertEqual(status, 404)
        self.assertIn("not found", json.loads(body)["error"]["message"])

    def test_proxy_requires_subpath(self):
        status, _, body = self.call("GET", "/api/proxy/ollama")
        self.assertEqual(status, 400)
        self.assertIn("子路径", json.loads(body)["error"]["message"])

    def test_proxy_reports_offline_ollama(self):
        status, _, body = self.call("GET", "/api/proxy/ollama/models")
        self.assertEqual(status, 502)
        self.assertIn("Ollama", json.loads(body)["error"]["message"])


class TestMockEndpoint(GatewayTestCase):
    def mock(self, **payload):
        return self.call("POST", "/api/mock/run", body=payload)

    def test_offline_mock_returns_tool_call(self):
        status, ctype, body = self.mock(
            messages=[{"role": "user", "content": "排查 src/agent.py 的缺陷并修复它"}],
            stream=False,
        )
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertIn("application/json", ctype)
        message = data["choices"][0]["message"]
        self.assertEqual(data["choices"][0]["finish_reason"], "tool_calls")
        self.assertEqual(message["tool_calls"][0]["function"]["name"], "fs_list")
        self.assertTrue(message["reasoning_content"])
        usage = data["usage"]
        self.assertEqual(usage["total_tokens"], usage["prompt_tokens"] + usage["completion_tokens"])

    def test_offline_mock_final_answer_without_tools(self):
        status, _, body = self.mock(
            messages=[
                {"role": "user", "content": "读取 src/agent.py"},
                {"role": "assistant", "tool_calls": [{"function": {"name": "fs_read", "arguments": "{}"}}]},
                {"role": "tool", "name": "fs_read", "content": '{"ok": true}'},
            ],
            stream=False,
        )
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(data["choices"][0]["finish_reason"], "stop")
        self.assertIsNone(data["choices"][0]["message"].get("tool_calls"))
        self.assertIn("处理结论", data["choices"][0]["message"]["content"])

    def test_offline_mock_sse_stream(self):
        status, ctype, body = self.mock(
            messages=[{"role": "user", "content": "读取 src/tools.py 并说明它的作用"}],
            stream=True,
            mock={"scenario": "auto", "latency_scale": 0.02},
        )
        text = body.decode("utf-8")
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", ctype)
        self.assertIn("data: [DONE]", text)
        self.assertIn("reasoning_content", text)
        self.assertIn("tool_calls", text)

    def test_failure_scenario_script(self):
        status, _, body = self.mock(
            messages=[{"role": "user", "content": "读取 src/agent.py"}],
            stream=False,
            mock={"scenario": "fail_retry_loop"},
        )
        message = json.loads(body)["choices"][0]["message"]
        call = message["tool_calls"][0]["function"]
        self.assertEqual(status, 200)
        self.assertEqual(call["name"], "fs_read")
        self.assertIn("file_path", json.loads(call["arguments"]))

    def test_invalid_json_body(self):
        status, _, body = self.call("POST", "/api/mock/run", raw=b"{not json")
        self.assertEqual(status, 400)
        self.assertIn("invalid JSON", json.loads(body)["error"]["message"])

    def test_non_object_body(self):
        status, _, body = self.call("POST", "/api/mock/run", raw=b"[1, 2, 3]")
        self.assertEqual(status, 400)
        self.assertIn("JSON object", json.loads(body)["error"]["message"])

    def test_parameter_validation_rejects_bad_type(self):
        status, _, body = self.mock(messages=[], temperature="hot")
        self.assertEqual(status, 400)
        self.assertIn("参数校验失败", json.loads(body)["error"]["message"])

    def test_parameter_validation_rejects_out_of_range(self):
        status, _, body = self.mock(messages=[], top_p=1.5)
        self.assertEqual(status, 400)
        self.assertIn("top_p", json.loads(body)["error"]["message"])

    def test_parameter_validation_on_proxy(self):
        status, _, body = self.call(
            "POST", "/api/proxy/ollama/chat/completions",
            body={"messages": [], "num_ctx": 0},
        )
        self.assertEqual(status, 400)
        self.assertIn("num_ctx", json.loads(body)["error"]["message"])


# --------------------------------------------------------------------------- #
# Mock 引擎与参数注入（纯函数）
# --------------------------------------------------------------------------- #

class TestMockEngine(unittest.TestCase):
    def test_classify(self):
        self.assertEqual(gateway._classify("排查 src/agent.py 的缺陷"), "debug")
        self.assertEqual(gateway._classify("检索所有包含 def 的行"), "search")
        self.assertEqual(gateway._classify("新建 NOTES.md"), "write")
        self.assertEqual(gateway._classify("读取 src/tools.py"), "read")
        self.assertEqual(gateway._classify("你好"), "chat")

    def test_debug_plan_is_deterministic_and_progresses(self):
        messages = [{"role": "user", "content": "排查 src/agent.py 的缺陷并修复它"}]
        first = gateway.build_plan(messages, {})
        again = gateway.build_plan(messages, {})
        self.assertEqual(first["id"], again["id"])
        self.assertEqual(first["seed"], again["seed"])
        self.assertEqual(first["tool_calls"][0]["name"], "fs_list")

        messages.append({"role": "assistant", "tool_calls": [{"function": {"name": "fs_list", "arguments": "{}"}}]})
        second = gateway.build_plan(messages, {})
        self.assertEqual(second["tool_calls"][0]["name"], "fs_read")
        self.assertEqual(json.loads(json.dumps(second["tool_calls"][0]["args"]))["path"], "src/agent.py")

    def test_debug_plan_skips_edit_when_bug_already_fixed(self):
        messages = [{"role": "user", "content": "排查缺陷"}]
        for _ in range(3):
            messages.append({"role": "assistant", "tool_calls": [{"function": {"name": "fs_read", "arguments": "{}"}}]})
        plan = gateway.build_plan(messages, {"mock": {"fs": {"src/agent.py": "result = execute_tool(call)"}}})
        self.assertEqual(plan["tool_calls"][0]["name"], "fs_read")

    def test_usage_tokens_are_consistent(self):
        plan = gateway.build_plan([{"role": "user", "content": "读取 src/tools.py"}], {})
        usage = plan["usage"]
        self.assertEqual(usage["total_tokens"], usage["prompt_tokens"] + usage["completion_tokens"])
        self.assertGreater(usage["prompt_tokens"], 0)
        self.assertGreater(usage["completion_tokens"], 0)

    def test_benchmark_pass_rate_drops_with_penalty(self):
        def rate(pp):
            passed = 0
            for index in range(6):
                plan = gateway.build_plan(
                    [{"role": "user", "content": "task"}],
                    {
                        "presence_penalty": pp,
                        "mock": {
                            "scenario": "benchmark",
                            "task": {"id": "t%d" % index, "goal": "g", "expect": {"tool": "fs_read", "args": {"path": "a.py"}}, "index": index, "total": 6},
                        },
                    },
                )
                if plan["tool_calls"] and plan["tool_calls"][0]["name"] == "fs_read":
                    args = plan["tool_calls"][0]["args"]
                    if args.get("path") == "a.py":
                        passed += 1
            return passed

        self.assertGreaterEqual(rate(0), rate(1.2))
        self.assertEqual(rate(0), 6)


class TestParamInjection(unittest.TestCase):
    def test_defaults_injected_when_missing(self):
        payload = gateway.inject_defaults({"messages": []})
        self.assertEqual(payload["presence_penalty"], 0)
        self.assertEqual(payload["num_ctx"], 65536)
        self.assertEqual(payload["options"]["num_ctx"], 65536)

    def test_valid_values_are_respected(self):
        payload = gateway.inject_defaults({"presence_penalty": 0.6, "num_ctx": 8192})
        self.assertEqual(payload["presence_penalty"], 0.6)
        self.assertEqual(payload["num_ctx"], 8192)
        self.assertEqual(payload["options"]["num_ctx"], 8192)

    def test_illegal_values_fall_back(self):
        payload = gateway.inject_defaults({"presence_penalty": "x", "num_ctx": -1, "options": "nope"})
        self.assertEqual(payload["presence_penalty"], 0)
        self.assertEqual(payload["num_ctx"], 65536)
        self.assertEqual(payload["options"]["num_ctx"], 65536)

    def test_validate_payload_accepts_frontend_shape(self):
        gateway.validate_payload({
            "model": "qwen3.5:9b",
            "messages": [{"role": "user", "content": "hi"}],
            "temperature": 0.6,
            "top_p": 0.9,
            "presence_penalty": 0,
            "num_ctx": 65536,
            "stream": True,
        })

    def test_validate_payload_rejects_bad_values(self):
        for payload in (
            {"temperature": "hot"},
            {"temperature": 9},
            {"top_p": -1},
            {"presence_penalty": None},
            {"num_ctx": 0},
            {"messages": "nope"},
            {"stream": "yes"},
        ):
            with self.assertRaises(ValueError, msg="未拒绝非法参数：%r" % payload):
                gateway.validate_payload(payload)


# --------------------------------------------------------------------------- #
# 前端静态契约
# --------------------------------------------------------------------------- #

class TestFavicon(unittest.TestCase):
    def setUp(self):
        html = read(INDEX_HTML)
        matches = re.findall(
            r'<link\s+rel="icon"\s+type="image/svg\+xml"\s+href="([^"]+)"\s*/?>', html
        )
        self.assertEqual(len(matches), 1, "index.html 必须有且只有一条内联 SVG favicon")
        self.href = matches[0]
        self.svg = urllib.parse.unquote(self.href.split(",", 1)[1])

    def test_is_inline_svg_data_uri(self):
        self.assertTrue(self.href.startswith("data:image/svg+xml,"))
        self.assertTrue(self.svg.startswith("<svg"))
        self.assertTrue(self.svg.rstrip().endswith("</svg>"))
        self.assertIn("viewBox", self.svg)

    def test_emerald_plate_with_ink_terminal(self):
        lowered = self.svg.lower()
        self.assertIn("#10b981", lowered, "缺少翠绿圆角底")
        self.assertIn("#06101f", lowered, "缺少深墨黑终端面板")
        self.assertIn("<rect", lowered)
        self.assertIn("<circle", lowered, "缺少 AI 核心节点")

    def test_no_external_resource(self):
        urls = re.findall(r"https?://[^\s'\"<>)]+", self.svg)
        self.assertEqual(urls, [SVG_NAMESPACE], "favicon 只允许 SVG 命名空间标识，不允许任何外部资源")
        for token in ("<image", "<use", "url(", "@import", "<script", "href="):
            self.assertNotIn(token, self.svg)

    def test_no_encoded_url_evasion(self):
        raw = self.href.lower()
        for token in ("%68%74%74%70", "http%3a", "https%3a", "&#104;", "&#x68;", "\\x68"):
            self.assertNotIn(token, raw, "favicon 中出现了编码规避的 URL")


class TestDarkModeContract(unittest.TestCase):
    def setUp(self):
        self.css = read(STYLE_CSS)
        self.html = read(INDEX_HTML)

    def test_color_scheme_declared(self):
        self.assertIn("color-scheme: dark", self.css)
        self.assertIn('<meta name="color-scheme" content="dark"', self.html)

    def test_form_controls_are_dark(self):
        for selector in ("input, select, textarea, button", "select, option, optgroup", "option:checked"):
            self.assertIn(selector, self.css)
        self.assertIn("::placeholder", self.css)
        self.assertIn("accent-color", self.css)

    def test_disabled_states(self):
        self.assertIn("button:disabled", self.css)
        self.assertIn("input:disabled", self.css)
        self.assertIn(".btn:disabled", self.css)
        self.assertIn(".input:disabled", self.css)

    def test_scrollbars(self):
        self.assertIn("::-webkit-scrollbar", self.css)
        self.assertIn("scrollbar-color", self.css)

    def test_code_block_contrast(self):
        pre = rule_body(self.css, ".md-pre")
        bg = declared_color(self.css, pre, "background")
        code = rule_body(self.css, ".md-pre code")
        fg = declared_color(self.css, code, "color")
        self.assertGreaterEqual(contrast_ratio(fg, bg), 4.5, "代码块前景/背景对比度不足")

    def test_placeholder_and_hint_contrast(self):
        field_bg = declared_color(self.css, rule_body(self.css, ".input"), "background")
        dim = resolve_color(self.css, "var(--dim)")
        self.assertGreaterEqual(contrast_ratio(dim, field_bg), 4.5, "占位符/次要文字对比度不足")

        panel = resolve_color(self.css, "var(--panel)")
        self.assertGreaterEqual(contrast_ratio(dim, panel), 4.5, "卡片内次要文字对比度不足")


class TestNoExternalCdn(unittest.TestCase):
    def test_no_remote_resource_references(self):
        patterns = (
            r'src\s*=\s*["\']\s*(?:https?:)?//',
            r'href\s*=\s*["\']\s*(?:https?:)?//',
            r'url\(\s*["\']?\s*(?:https?:)?//',
            r"@import",
        )
        for path in (INDEX_HTML, APP_JS, STYLE_CSS):
            text = read(path)
            for pattern in patterns:
                self.assertIsNone(
                    re.search(pattern, text),
                    "%s 引用了外部资源：%s" % (os.path.basename(path), pattern),
                )

    def test_no_known_cdn_hosts(self):
        for path in (INDEX_HTML, APP_JS, STYLE_CSS):
            text = read(path).lower()
            for host in CDN_HOSTS:
                self.assertNotIn(host, text, "%s 出现了 CDN 主机 %s" % (os.path.basename(path), host))

    def test_scripts_are_local(self):
        html = read(INDEX_HTML)
        sources = re.findall(r'<script[^>]*\bsrc="([^"]+)"', html)
        self.assertTrue(sources, "index.html 应当加载本地 app.js")
        for src in sources:
            self.assertFalse(src.startswith(("http:", "https:", "//")), "脚本必须来自本地：%s" % src)

    def test_no_inline_event_handlers(self):
        html = read(INDEX_HTML)
        self.assertIsNone(
            re.search(r"\son(?:click|change|input|load|error|submit|keydown|keyup|mouseover)\s*=", html),
            "index.html 不允许内联事件处理器",
        )


class TestNoUnsafeHtmlInjection(unittest.TestCase):
    def test_app_js_has_no_html_injection_apis(self):
        js = read(APP_JS)
        for token in (
            "innerHTML",
            "outerHTML",
            "insertAdjacentHTML",
            "document.write",
            "eval(",
            "new Function(",
        ):
            self.assertNotIn(token, js, "app.js 出现了不安全的 HTML 注入 API：%s" % token)

    def test_app_js_builds_dom_with_text_content(self):
        js = read(APP_JS)
        self.assertIn("createElement", js)
        self.assertIn("textContent", js)
        self.assertIn("replaceChildren", js)


class TestNoHardcodedAbsolutePaths(unittest.TestCase):
    PATTERNS = (r"\b[A-Za-z]:[\\/]", r"/Users/", r"/home/", r"\\\\msys64")

    def test_sources_have_no_absolute_paths(self):
        for path in (INDEX_HTML, APP_JS, STYLE_CSS, SERVER_PY):
            text = read(path)
            for pattern in self.PATTERNS:
                self.assertIsNone(
                    re.search(pattern, text),
                    "%s 含硬编码绝对路径（%s）" % (os.path.basename(path), pattern),
                )


class TestMarkupClassContract(unittest.TestCase):
    def test_every_index_class_is_defined_in_css(self):
        html = read(INDEX_HTML)
        css = read(STYLE_CSS)
        defined = set(re.findall(r"\.([A-Za-z][\w-]*)", css))
        used = set()
        for attr in re.findall(r'class="([^"]+)"', html):
            used.update(attr.split())
        missing = sorted(used - defined)
        self.assertEqual(missing, [], "index.html 使用了 style.css 未定义的类：%s" % missing)

    def test_required_ids_exist(self):
        html = read(INDEX_HTML)
        js = read(APP_JS)
        required = [
            "timeline", "composer-input", "btn-send", "btn-stop", "btn-clear",
            "prompt-presets", "sys-prompt", "model-select", "model-custom", "model-presets",
            "temp", "topp", "pp", "numctx", "use-gateway-defaults", "max-rounds", "stream-toggle",
            "vfs-tabs", "vfs-editor", "vfs-log", "vfs-path", "vfs-status", "btn-vfs-reset",
            "failure-presets", "failure-active", "btn-clear-scenario",
            "offline-bar", "offline-text", "btn-offline-mock", "btn-offline-retry", "conn-pill",
            "btn-export-session-md", "btn-export-session-json", "btn-copy-session",
            "rounds-table", "sweep-table", "bench-list", "trace-export-notes",
        ]
        for element_id in required:
            self.assertIn('id="%s"' % element_id, html, "index.html 缺少 #%s" % element_id)
            self.assertIn("#%s" % element_id, js, "app.js 未引用 #%s" % element_id)

    def test_chart_canvases_are_wired(self):
        html = read(INDEX_HTML)
        js = read(APP_JS)
        for chart in ("ttft", "tps", "ctx", "pp"):
            self.assertIn('id="chart-%s"' % chart, html, "index.html 缺少 #chart-%s" % chart)
            self.assertIn("drawChart('%s'" % chart, js, "app.js 未绘制图表 %s" % chart)
        self.assertIn("#chart-${id}", js)


if __name__ == "__main__":
    unittest.main(verbosity=2)
