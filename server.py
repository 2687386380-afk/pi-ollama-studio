#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Pi Agent + 本地 Ollama 推理与沙盒调试工作台 —— 本地轻量网关

仅依赖 Python 标准库（http.server / urllib.request），零第三方依赖。

职责：
  1. 托管当前目录下的静态页面（index.html / app.js / style.css）
  2. POST /api/proxy/ollama[/<subpath>]  ->  http://127.0.0.1:11434/v1[/<subpath>]
     自动注入防崩盘默认参数 presence_penalty=0 与 num_ctx=65536
  3. POST /api/mock/run  ->  离线演示用的 OpenAI 兼容接口（支持 SSE 流式），
     即使本机没有启动 Ollama，也能完整演示工具调用流与全部图表
  4. GET  /api/health    ->  网关自检 + Ollama 连通性探测

启动（Windows / MSYS2）：
  python server.py
  python server.py --port 8090 --ollama http://127.0.0.1:11434/v1
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import posixpath
import random
import re
import socket
import sys
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8090
OLLAMA_BASE = "http://127.0.0.1:11434/v1"

# 防崩盘默认参数：缺省或非法时由网关注入
DEFAULT_PRESENCE_PENALTY = 0
DEFAULT_NUM_CTX = 65536

# 前端可发送的数值参数及其合法区间
NUMERIC_FIELDS = {
    "temperature": (0.0, 2.0),
    "top_p": (0.0, 1.0),
    "presence_penalty": (-2.0, 2.0),
    "num_ctx": (1, 1048576),
}

MAX_BODY = 16 * 1024 * 1024
ALLOWED_STATIC_EXT = {
    ".html", ".htm", ".js", ".mjs", ".css", ".json", ".svg",
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".md", ".txt", ".woff2",
}

# 直连本机，避免系统代理环境变量把 localhost 请求劫持走
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# --------------------------------------------------------------------------- #
# 参数注入
# --------------------------------------------------------------------------- #

def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def inject_defaults(payload: dict) -> dict:
    """注入 presence_penalty / num_ctx 默认值。

    前端显式传入的合法数值一律尊重；只有缺失或类型非法时才回落到默认值。
    同时写入 options.num_ctx —— Ollama 的 OpenAI 兼容层会忽略顶层 num_ctx，
    放在 options 里才能真正生效。
    """
    if not _is_number(payload.get("presence_penalty")):
        payload["presence_penalty"] = DEFAULT_PRESENCE_PENALTY

    if not _is_number(payload.get("num_ctx")) or payload["num_ctx"] <= 0:
        payload["num_ctx"] = DEFAULT_NUM_CTX

    options = payload.get("options")
    if not isinstance(options, dict):
        options = {}
    if not _is_number(options.get("num_ctx")) or options["num_ctx"] <= 0:
        options["num_ctx"] = payload["num_ctx"]
    payload["options"] = options
    return payload


def validate_payload(payload: dict) -> None:
    """校验请求体里的推理参数，非法时抛 ValueError（由调用方转成 400）。"""
    for key, (low, high) in NUMERIC_FIELDS.items():
        if key not in payload:
            continue
        value = payload[key]
        if not _is_number(value):
            raise ValueError("%s 必须是数字，收到 %s" % (key, type(value).__name__))
        if not low <= float(value) <= high:
            raise ValueError("%s 超出取值范围 [%s, %s]：%s" % (key, low, high, value))

    if "messages" in payload and not isinstance(payload["messages"], list):
        raise ValueError("messages 必须是数组")
    if "stream" in payload and not isinstance(payload["stream"], bool):
        raise ValueError("stream 必须是布尔值")


# --------------------------------------------------------------------------- #
# Mock 演示引擎
# --------------------------------------------------------------------------- #

def _hash01(*parts) -> float:
    """FNV-1a 变体，返回 [0, 1) 的确定性伪随机数。"""
    h = 2166136261
    for part in parts:
        for ch in str(part):
            h = ((h ^ ord(ch)) * 16777619) & 0xFFFFFFFF
    return (h % 100000) / 100000.0


def _tool_rounds(messages) -> int:
    """已完成的「工具调用轮」数量，用作无状态剧本的游标。"""
    return sum(
        1 for m in messages
        if m.get("role") == "assistant" and m.get("tool_calls")
    )


def _last_user(messages) -> str:
    for m in reversed(messages):
        if m.get("role") == "user":
            return m.get("content") or ""
    return ""


def _looks_failed(content: str) -> bool:
    return '"ok": false' in content or '"ok":false' in content


def _tc(name: str, args: dict, salt: str = "") -> dict:
    parts = [name, json.dumps(args, sort_keys=True, ensure_ascii=False)]
    if salt:
        parts.append(salt)
    digest = int(_hash01(*parts) * 0xFFFFFF)
    return {"id": "call_%06x" % digest, "name": name, "args": args}


def _chunk_text(text: str, size: int):
    if not text:
        return []
    return [text[i:i + size] for i in range(0, len(text), size)]


def _adaptive_chunks(text: str, base: int, max_chunks: int = 320):
    """长文本时放大分片，避免失败场景里的长输出把演示拖成几十秒。"""
    if not text:
        return []
    size = max(base, -(-len(text) // max_chunks))
    return _chunk_text(text, size)


def _classify(user: str) -> str:
    t = (user or "").lower()
    if any(k in t for k in ("修复", "排查", "调试", "缺陷", "bug", "fix", "debug", "重构", "refactor")):
        return "debug"
    if any(k in t for k in ("搜索", "检索", "查找", "grep", "search")):
        return "search"
    if any(k in t for k in ("新建", "创建", "写入", "添加文件", "write", "create")):
        return "write"
    if any(k in t for k in ("读取", "查看", "打开", "分析", "解释", "说明", "read", "analyze")):
        return "read"
    return "chat"


def _extract_path(user: str):
    m = re.search(r"([\w\-./]+\.(?:py|md|txt|json|css|js))", user or "")
    return m.group(1) if m else None


def _extract_keyword(user: str) -> str:
    m = re.search(r"[「\"'“‘](.{1,40}?)[」\"'”’]", user or "")
    if m:
        return m.group(1)
    m = re.search(r"(?:搜索|查找|检索|grep)\s*([A-Za-z_][\w.]{1,30})", user or "")
    if m:
        return m.group(1)
    return "def "


def _first_hit_path(messages) -> str:
    for m in reversed(messages):
        if m.get("role") != "tool":
            continue
        try:
            data = json.loads(m.get("content") or "{}")
        except Exception:
            continue
        hits = data.get("hits") or []
        if hits and hits[0].get("path"):
            return hits[0]["path"]
    return "src/agent.py"


def _final_answer(messages, kind: str = "generic") -> str:
    calls = []
    for m in messages:
        if m.get("role") != "assistant":
            continue
        for tc in (m.get("tool_calls") or []):
            fn = tc.get("function") or {}
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except Exception:
                args = {}
            calls.append((fn.get("name") or "?", args))

    tool_msgs = [m for m in messages if m.get("role") == "tool"]
    failed = sum(1 for m in tool_msgs if _looks_failed(m.get("content") or ""))

    lines = ["## 处理结论", ""]
    if calls:
        lines.append("本次共发起 **%d** 次工具调用：" % len(calls))
        lines.append("")
        for i, (name, args) in enumerate(calls, 1):
            target = args.get("path") or args.get("pattern") or ""
            lines.append("%d. `%s`%s" % (i, name, (" — `%s`" % target) if target else ""))
        lines.append("")
    else:
        lines += ["本次没有触发任何工具调用。", ""]

    if kind == "debug":
        lines += [
            "### 定位与修复",
            "",
            "- 缺陷位置：`src/agent.py` 的 `run_agent` 主循环",
            "- 现象：调用了未定义的 `dispatch()`，运行时会抛 `NameError`",
            "- 修复：改为 `src/tools.py` 中已注册的 `execute_tool(call)`",
            "",
        ]

    if failed:
        lines += ["### 需要注意", "", "有 **%d** 次工具调用返回了错误，详见上方红色气泡。" % failed, ""]
    else:
        lines += ["### 结果", "", "所有工具调用均执行成功，沙盒工作区状态已同步到左侧文件面板。", ""]

    lines += [
        "### 后续建议",
        "",
        "- 运行 `python -m pytest tests/test_agent.py` 做回归验证",
        "- 到「性能看板」调整 `presence_penalty` 观察工具调用稳定性",
        "",
    ]
    return "\n".join(lines)


def _plan_debug(step: int, messages, fs: dict) -> dict:
    agent_py = fs.get("src/agent.py") or ""
    has_bug = "dispatch(call)" in agent_py

    if step == 0:
        return {
            "reasoning": "用户要求排查并修复工作区里的缺陷。先摸清虚拟工作区的目录结构，确认可操作的文件范围。",
            "tool_calls": [_tc("fs_list", {"path": "."})],
        }
    if step == 1:
        return {
            "reasoning": "目录结构已确认，主循环逻辑集中在 src/agent.py。先完整读取它的实现。",
            "tool_calls": [_tc("fs_read", {"path": "src/agent.py"})],
        }
    if step == 2:
        return {
            "reasoning": "src/agent.py 里调用了 dispatch(call)，但这个名字在本文件没有定义。读取 src/tools.py 核对工具注册表的真实入口。",
            "tool_calls": [_tc("fs_read", {"path": "src/tools.py"})],
        }
    if step == 3:
        if has_bug:
            return {
                "reasoning": "确认 src/tools.py 只导出了 execute_tool。把 src/agent.py 中的 dispatch(call) 精确替换为 execute_tool(call)。",
                "tool_calls": [_tc("fs_edit", {
                    "path": "src/agent.py",
                    "old_string": "result = dispatch(call)",
                    "new_string": "result = execute_tool(call)",
                })],
            }
        return {
            "reasoning": "src/agent.py 中已不存在 dispatch(call) 调用，说明缺陷此前已被修复。重新读取确认当前内容。",
            "tool_calls": [_tc("fs_read", {"path": "src/agent.py"})],
        }
    return {"reasoning": "工具结果已齐备，整理修复结论。", "content": _final_answer(messages, "debug")}


def _plan_read(step: int, user: str, messages) -> dict:
    path = _extract_path(user) or "src/agent.py"
    if step == 0:
        return {
            "reasoning": "目标文件是 %s，直接读取其完整内容。" % path,
            "tool_calls": [_tc("fs_read", {"path": path})],
        }
    return {"reasoning": "文件内容已获取，整理说明。", "content": _final_answer(messages)}


def _plan_search(step: int, user: str, messages) -> dict:
    if step == 0:
        keyword = _extract_keyword(user)
        return {
            "reasoning": "先在虚拟工作区里做一次全文检索，定位关键字 %r 出现的位置。" % keyword,
            "tool_calls": [_tc("fs_grep", {"pattern": keyword})],
        }
    if step == 1:
        path = _first_hit_path(messages)
        return {
            "reasoning": "检索有命中，读取最相关的 %s 确认上下文。" % path,
            "tool_calls": [_tc("fs_read", {"path": path})],
        }
    return {"reasoning": "信息已足够，汇总结论。", "content": _final_answer(messages)}


def _plan_write(step: int, user: str, messages) -> dict:
    if step == 0:
        return {
            "reasoning": "先确认工作区根目录结构，避免覆盖已有文件。",
            "tool_calls": [_tc("fs_list", {"path": "."})],
        }
    if step == 1:
        name = _extract_path(user) or "NOTES.md"
        m = re.search(r"内容(?:写|为|是)\s*[「\"'“‘]?(.{1,60}?)[」\"'”’]?[。.\s]*$", user or "")
        body = (m.group(1).strip() if m else "") or "done"
        return {
            "reasoning": "目录已确认，写入新文件 %s。" % name,
            "tool_calls": [_tc("fs_write", {"path": name, "content": body + "\n"})],
        }
    return {"reasoning": "文件已写入，汇报结果。", "content": _final_answer(messages)}


def _plan_chat(step: int, user: str) -> dict:
    return {
        "reasoning": "该请求不涉及沙盒文件操作，无需调用工具，直接作答。",
        "content": (
            "你好，我是运行在本地沙盒里的 Pi Agent。\n\n"
            "我只能通过下列工具访问**虚拟工作区**：\n\n"
            "- `fs_list` 列出目录\n"
            "- `fs_read` 读取文件\n"
            "- `fs_write` 创建或覆盖文件\n"
            "- `fs_edit` 精确替换\n"
            "- `fs_grep` 全文检索\n\n"
            "可以这样问我：\n\n"
            "- 「排查 src/agent.py 的缺陷并修复它」\n"
            "- 「检索所有包含 def 的行」\n"
            "- 「新建 NOTES.md，内容写 done」\n"
        ),
    }


def _penalty_factor(pp: float) -> float:
    """演示用：presence_penalty 越高，工具调用越容易跑偏。"""
    if pp <= 0.3:
        return 1.0
    return max(0.25, 1.0 - 0.6 * (pp - 0.3) / 1.2)


def _plan_benchmark(step: int, mock_cfg: dict, req: dict) -> dict:
    task = mock_cfg.get("task") or {}
    expect = task.get("expect") or {}
    want_tool = expect.get("tool") or "fs_read"
    want_args = expect.get("args") or {}
    pp = float(req.get("presence_penalty") or 0)
    task_id = task.get("id") or "task"

    # 演示用的确定性模型：任务按序号占据一个分位数，presence_penalty 越高，
    # 阈值越低，于是越靠后的任务越先跑偏 —— 通过率随 pp 单调下降且可复现。
    index = int(task.get("index") or 0)
    total = max(1, int(task.get("total") or 1))
    quantile = (index + 0.5) / total

    if quantile < _penalty_factor(pp):
        if step == 0:
            return {
                "reasoning": "任务目标明确：%s。直接调用 %s。" % (task.get("goal") or "完成操作", want_tool),
                "tool_calls": [_tc(want_tool, want_args)],
            }
        return {"reasoning": "工具结果已确认，汇报结论。", "content": "已完成：%s。" % (task.get("goal") or "")}

    if step >= 1:
        return {
            "reasoning": "上一轮没有得到有用信息，直接给出结论。",
            "content": "我认为这个任务不需要调用工具。",
        }

    decoy = int(_hash01(task_id, "decoy") * 3)
    if decoy == 0 and want_args.get("path"):
        wrong = dict(want_args)
        wrong["path"] = "README.md" if want_args["path"] != "README.md" else "src/tools.py"
        return {
            "reasoning": "我先看看别的文件。",
            "tool_calls": [_tc(want_tool, wrong)],
        }
    if decoy == 1:
        return {
            "reasoning": "先列一下目录看看。",
            "tool_calls": [_tc("fs_list" if want_tool != "fs_list" else "fs_read", {"path": "."})],
        }
    return {
        "reasoning": "这个问题我可以直接回答，不需要工具。",
        "content": "根据我的经验，这个文件里应该没有什么问题。",
    }


# ---- 典型 Agent 失败诱发场景（与前端 FAILURE_SCENARIOS 一一对应） ----

def _bloated_answer() -> str:
    lines = [
        "## 处理结论",
        "",
        "本次任务在上下文已经严重膨胀的情况下收尾，Token 消耗几乎全部来自被重复回灌的工具输出。",
        "",
        "### 逐段总结",
        "",
    ]
    for i in range(1, 26):
        lines.append("%d. 第 %d 段日志：工具调用成功，延迟与 Token 均在正常区间，未发现异常事件。" % (i, i))
    lines += [
        "",
        "### 需要注意",
        "",
        "- 同一份超大工具输出被反复读取并完整回灌，prompt Token 逐轮翻倍；",
        "- 这类失败不会报错，只会让上下文占用率与成本失控。",
        "",
    ]
    return "\n".join(lines)


def _cascade_answer() -> str:
    return (
        "## 处理结论\n\n"
        "本次任务在第 3 步中断，后续步骤全部级联失败。\n\n"
        "### 失败链路\n\n"
        "1. `fs_list` / `fs_read` 正常，定位到 `src/agent.py` 的 `dispatch(call)` 缺陷；\n"
        "2. `fs_edit` 失败（根因）：目标文件被只读锁占用；\n"
        "3. `fs_grep` / `fs_write` 因上游没有产出结果而级联报错。\n\n"
        "### 后续建议\n\n"
        "- 先解除上游依赖再重跑整条链路，不要在失败步骤上继续堆叠下游调用。\n"
    )


def _plan_fail_retry_loop(step: int, messages) -> dict:
    """工具调用参数错误触发重试循环：参数名写错，且每次重试原样照抄。"""
    wrong = {"file_path": "src/agent.py"}
    if step == 0:
        reasoning = "任务要求读取 src/agent.py。按我习惯的写法，把路径放进 file_path 字段。"
    else:
        reasoning = "上一轮工具返回参数校验失败。再试一次，参数写法保持不变。"
    return {
        "reasoning": reasoning,
        "tool_calls": [_tc("fs_read", wrong, salt="retry-%d" % step)],
    }


def _plan_fail_token_spike(step: int, messages) -> dict:
    """长输出 / 上下文膨胀：反复读取同一份超大输出，历史全部回灌。"""
    if step < 3:
        reasoning = (
            "日志文件可能很大，先完整读取 logs/full_trace.log。"
            if step == 0
            else "上一次输出很长，我再完整读一遍，确认没有遗漏。"
        )
        return {
            "reasoning": reasoning,
            "tool_calls": [_tc("fs_read", {"path": "logs/full_trace.log"}, salt="spike-%d" % step)],
        }
    return {"reasoning": "三轮读取之后上下文已经非常臃肿，给出总结。", "content": _bloated_answer()}


def _plan_fail_cascade(step: int, messages) -> dict:
    """多步工具依赖中某一步失败引发级联失败。"""
    if step == 0:
        return {"reasoning": "先摸清虚拟工作区的目录结构。", "tool_calls": [_tc("fs_list", {"path": "."})]}
    if step == 1:
        return {
            "reasoning": "主循环在 src/agent.py，完整读取确认缺陷位置。",
            "tool_calls": [_tc("fs_read", {"path": "src/agent.py"})],
        }
    if step == 2:
        return {
            "reasoning": "把 dispatch(call) 精确替换为 execute_tool(call)。",
            "tool_calls": [_tc("fs_edit", {
                "path": "src/agent.py",
                "old_string": "result = dispatch(call)",
                "new_string": "result = execute_tool(call)",
            })],
        }
    if step == 3:
        return {
            "reasoning": "修复完成后检索 execute_tool，确认替换是否生效。",
            "tool_calls": [_tc("fs_grep", {"pattern": "execute_tool"})],
        }
    if step == 4:
        return {
            "reasoning": "把修复结论写入 REPORT.md。",
            "tool_calls": [_tc("fs_write", {
                "path": "REPORT.md",
                "content": "# 修复报告\n\ndispatch(call) -> execute_tool(call)\n",
            })],
        }
    return {"reasoning": "链路在第 3 步中断，整理失败结论。", "content": _cascade_answer()}


def _plan_fail_deadlock(step: int, messages) -> dict:
    """无进展循环 / 死锁：在「读取 → 写入」之间来回空转，状态永不推进。"""
    if step % 2 == 0:
        return {
            "reasoning": "写入被锁阻塞，先重新读取 src/agent.py 获取最新内容。",
            "tool_calls": [_tc("fs_read", {"path": "src/agent.py"}, salt="deadlock-%d" % step)],
        }
    return {
        "reasoning": "读取完成，再次尝试写入 src/agent.py。",
        "tool_calls": [_tc("fs_write", {
            "path": "src/agent.py",
            "content": "# deadlock demo\n",
        }, salt="deadlock-%d" % step)],
    }


_FAILURE_PLANS = {
    "fail_retry_loop": _plan_fail_retry_loop,
    "fail_token_spike": _plan_fail_token_spike,
    "fail_cascade": _plan_fail_cascade,
    "fail_deadlock": _plan_fail_deadlock,
}


def _usage(messages, reasoning: str, content: str, tool_calls) -> dict:
    prompt_chars = 0
    for m in messages:
        prompt_chars += len(str(m.get("content") or "")) + 8
        for tc in (m.get("tool_calls") or []):
            fn = tc.get("function") or {}
            prompt_chars += len(str(fn.get("name") or ""))
            prompt_chars += len(str(fn.get("arguments") or ""))
    prompt_tokens = max(1, int(prompt_chars / 3.2))

    comp_chars = len(reasoning or "") + len(content or "")
    for tc in tool_calls:
        comp_chars += len(json.dumps(tc["args"], ensure_ascii=False))
    completion_tokens = max(1, int(comp_chars / 3.2))

    return {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": prompt_tokens + completion_tokens,
    }


def build_plan(messages, req: dict) -> dict:
    mock_cfg = req.get("mock") or {}
    scenario = str(mock_cfg.get("scenario") or "auto").lower()
    step = _tool_rounds(messages)
    user = _last_user(messages)
    fs = mock_cfg.get("fs") or {}

    if scenario == "auto":
        scenario = _classify(user)

    if scenario == "benchmark":
        out = _plan_benchmark(step, mock_cfg, req)
    elif scenario in _FAILURE_PLANS:
        out = _FAILURE_PLANS[scenario](step, messages)
    elif scenario == "search":
        out = _plan_search(step, user, messages)
    elif scenario == "write":
        out = _plan_write(step, user, messages)
    elif scenario == "read":
        out = _plan_read(step, user, messages)
    elif scenario == "chat":
        out = _plan_chat(step, user)
    else:
        out = _plan_debug(step, messages, fs)

    reasoning = out.get("reasoning") or ""
    content = out.get("content") or ""
    tool_calls = out.get("tool_calls") or []
    seed = int(_hash01(user, step, scenario, req.get("presence_penalty")) * 1_000_000)

    return {
        "id": "mock-%08x" % seed,
        "created": int(time.time()),
        "model": req.get("model") or "mock-model",
        "reasoning": reasoning,
        "content": content,
        "tool_calls": tool_calls,
        "finish_reason": "tool_calls" if tool_calls else "stop",
        "usage": _usage(messages, reasoning, content, tool_calls),
        "seed": seed,
        "latency_scale": float(mock_cfg.get("latency_scale") or 1.0),
    }


def _full_response(plan: dict) -> dict:
    message = {"role": "assistant", "content": plan["content"] or None}
    if plan["reasoning"]:
        message["reasoning_content"] = plan["reasoning"]
    if plan["tool_calls"]:
        message["tool_calls"] = [
            {
                "id": tc["id"],
                "type": "function",
                "function": {
                    "name": tc["name"],
                    "arguments": json.dumps(tc["args"], ensure_ascii=False),
                },
            }
            for tc in plan["tool_calls"]
        ]
    return {
        "id": plan["id"],
        "object": "chat.completion",
        "created": plan["created"],
        "model": plan["model"],
        "choices": [{"index": 0, "message": message, "finish_reason": plan["finish_reason"]}],
        "usage": plan["usage"],
    }


def emit_stream(handler: "Gateway", plan: dict) -> None:
    """把剧本按 OpenAI SSE 格式逐块吐出，带上拟真的 TTFT 与生成节奏。"""
    scale = plan.get("latency_scale", 1.0)
    rnd = random.Random(plan["seed"])
    base = {
        "id": plan["id"],
        "object": "chat.completion.chunk",
        "created": plan["created"],
        "model": plan["model"],
    }

    def send(delta: dict, finish=None, usage=None) -> None:
        chunk = dict(base)
        chunk["choices"] = [{"index": 0, "delta": delta, "finish_reason": finish}]
        if usage is not None:
            chunk["usage"] = usage
        handler.wfile.write(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8"))
        handler.wfile.flush()

    send({"role": "assistant", "content": ""})
    time.sleep((0.09 + 0.06 * rnd.random()) * scale)

    for piece in _adaptive_chunks(plan["reasoning"], 10):
        send({"reasoning_content": piece})
        time.sleep((0.011 + 0.010 * rnd.random()) * scale)

    for piece in _adaptive_chunks(plan["content"], 14):
        send({"content": piece})
        time.sleep((0.013 + 0.012 * rnd.random()) * scale)

    for i, tc in enumerate(plan["tool_calls"]):
        send({
            "tool_calls": [{
                "index": i,
                "id": tc["id"],
                "type": "function",
                "function": {"name": tc["name"], "arguments": ""},
            }]
        })
        args = json.dumps(tc["args"], ensure_ascii=False)
        for piece in _adaptive_chunks(args, 16):
            send({"tool_calls": [{"index": i, "function": {"arguments": piece}}]})
            time.sleep((0.007 + 0.006 * rnd.random()) * scale)

    send({}, finish=plan["finish_reason"], usage=plan["usage"])
    handler.wfile.write(b"data: [DONE]\n\n")
    handler.wfile.flush()


# --------------------------------------------------------------------------- #
# HTTP 处理
# --------------------------------------------------------------------------- #

class Gateway(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PiOllamaStudio/1.0"
    sys_version = ""

    # ---- 基础响应 ----

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s %s\n" % (time.strftime("%H:%M:%S"), self.address_string(), fmt % args))

    def _common_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Cache-Control", "no-store")

    def _send_bytes(self, data: bytes, ctype: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self._common_headers()
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, obj, status: int = 200) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(data, "application/json; charset=utf-8", status)

    def _send_error_json(self, message: str, status: int) -> None:
        self._send_json({"error": {"message": message, "type": "gateway_error"}}, status)

    def _read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return b""
        if length > MAX_BODY:
            self._send_error_json("payload too large", 413)
            return None
        return self.rfile.read(length)

    # ---- 路由 ----

    def do_OPTIONS(self):
        self.send_response(204)
        self._common_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = unquote(urlparse(self.path).path)
        if path == "/api/health":
            return self._handle_health()
        if path.startswith("/api/proxy/ollama"):
            sub = path[len("/api/proxy/ollama"):]
            if not sub:
                return self._send_error_json(
                    "GET 请带子路径，例如 /api/proxy/ollama/models", 400)
            return self._handle_proxy(sub, None)
        return self._handle_static(path)

    def do_POST(self):
        path = unquote(urlparse(self.path).path)
        body = self._read_body()
        if body is None:
            return
        if path == "/api/mock/run":
            return self._handle_mock(body)
        if path == "/api/proxy/ollama" or path.startswith("/api/proxy/ollama/"):
            sub = path[len("/api/proxy/ollama"):] or "/chat/completions"
            return self._handle_proxy(sub, body)
        return self._send_error_json("not found: %s" % path, 404)

    # ---- 静态资源 ----

    def _handle_static(self, path: str) -> None:
        if path in ("", "/"):
            path = "/index.html"
        rel = posixpath.normpath(path).lstrip("/")
        if not rel or rel.startswith(".."):
            return self._send_error_json("forbidden", 403)

        full = os.path.realpath(os.path.join(ROOT, rel.replace("/", os.sep)))
        root_norm = os.path.normcase(os.path.realpath(ROOT))
        if not os.path.normcase(full).startswith(root_norm + os.sep):
            return self._send_error_json("forbidden", 403)
        if not os.path.isfile(full):
            return self._send_error_json("not found: %s" % path, 404)

        ext = os.path.splitext(full)[1].lower()
        if ext not in ALLOWED_STATIC_EXT:
            return self._send_error_json("forbidden extension: %s" % ext, 403)

        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ext in (".js", ".mjs", ".json", ".md", ".svg"):
            ctype += "; charset=utf-8"

        try:
            with open(full, "rb") as fh:
                data = fh.read()
        except OSError as exc:
            return self._send_error_json("read failed: %s" % exc, 500)
        self._send_bytes(data, ctype)

    # ---- 健康检查 ----

    def _handle_health(self) -> None:
        info = {
            "ok": True,
            "root": ROOT,
            "python": sys.version.split()[0],
            "ollama_base": OLLAMA_BASE,
            "defaults": {
                "presence_penalty": DEFAULT_PRESENCE_PENALTY,
                "num_ctx": DEFAULT_NUM_CTX,
            },
        }
        try:
            req = urllib.request.Request(
                OLLAMA_BASE + "/models", headers={"Accept": "application/json"})
            with _OPENER.open(req, timeout=3) as resp:
                data = json.loads(resp.read().decode("utf-8") or "{}")
            info["ollama"] = {
                "reachable": True,
                "models": [m.get("id") for m in (data.get("data") or []) if m.get("id")],
            }
        except Exception as exc:
            info["ollama"] = {"reachable": False, "error": str(exc)}
        self._send_json(info)

    # ---- Ollama 代理 ----

    def _handle_proxy(self, sub: str, body) -> None:
        if not sub.startswith("/"):
            sub = "/" + sub
        target = OLLAMA_BASE.rstrip("/") + sub

        payload = None
        data = None
        headers = {"Accept": "application/json"}
        if body:
            try:
                payload = json.loads(body.decode("utf-8"))
            except Exception as exc:
                return self._send_error_json("invalid JSON body: %s" % exc, 400)
            if not isinstance(payload, dict):
                return self._send_error_json("body must be a JSON object", 400)
            try:
                validate_payload(payload)
            except ValueError as exc:
                return self._send_error_json("参数校验失败：%s" % exc, 400)
            payload = inject_defaults(payload)
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
            if payload.get("stream"):
                headers["Accept"] = "text/event-stream"

        req = urllib.request.Request(
            target, data=data, headers=headers,
            method="POST" if data is not None else "GET")

        try:
            resp = _OPENER.open(req, timeout=900)
        except urllib.error.HTTPError as exc:
            detail = exc.read() or b"{}"
            ctype = exc.headers.get("Content-Type", "application/json")
            return self._send_bytes(detail, ctype, exc.code)
        except urllib.error.URLError as exc:
            return self._send_error_json(
                "无法连接本机 Ollama（%s）：%s。请确认已执行 `ollama serve`。" % (target, exc.reason), 502)
        except socket.timeout:
            return self._send_error_json("Ollama 响应超时", 504)

        if payload is not None and payload.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Connection", "close")
            self.send_header("X-Accel-Buffering", "no")
            self._common_headers()
            self.end_headers()
            try:
                # 按行转发：read(n) 会阻塞到凑满 n 字节，会把 SSE 事件攒成一批，
                # 直接毁掉前端的 TTFT 测量。readline() 拿到一整行就立刻吐出。
                while True:
                    line = resp.readline()
                    if not line:
                        break
                    self.wfile.write(line)
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                self.close_connection = True
            return

        raw = resp.read()
        ctype = resp.headers.get("Content-Type", "application/json")
        self._send_bytes(raw, ctype)

    # ---- 离线演示 ----

    def _handle_mock(self, body: bytes) -> None:
        try:
            req = json.loads(body.decode("utf-8"))
        except Exception as exc:
            return self._send_error_json("invalid JSON body: %s" % exc, 400)
        if not isinstance(req, dict):
            return self._send_error_json("body must be a JSON object", 400)
        try:
            validate_payload(req)
        except ValueError as exc:
            return self._send_error_json("参数校验失败：%s" % exc, 400)

        plan = build_plan(req.get("messages") or [], req)

        if not req.get("stream"):
            return self._send_json(_full_response(plan))

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        self._common_headers()
        self.end_headers()
        try:
            emit_stream(self, plan)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            self.close_connection = True


class GatewayServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


# --------------------------------------------------------------------------- #
# 入口
# --------------------------------------------------------------------------- #

def main() -> int:
    global OLLAMA_BASE

    parser = argparse.ArgumentParser(description="Pi Agent + 本地 Ollama 调试工作台网关")
    parser.add_argument("--host", default=DEFAULT_HOST, help="监听地址，默认 %s" % DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="监听端口，默认 %d" % DEFAULT_PORT)
    parser.add_argument("--ollama", default=OLLAMA_BASE, help="Ollama OpenAI 兼容端点根路径")
    args = parser.parse_args()

    OLLAMA_BASE = args.ollama.rstrip("/")

    try:
        server = GatewayServer((args.host, args.port), Gateway)
    except OSError as exc:
        sys.stderr.write("无法监听 %s:%d —— %s\n" % (args.host, args.port, exc))
        sys.stderr.write("端口被占用时换一个：python server.py --port 8091\n")
        return 1

    banner = [
        "",
        "  Pi Agent + 本地 Ollama 推理与沙盒调试工作台",
        "  ------------------------------------------------",
        "  静态页面 : http://%s:%d/" % (args.host, args.port),
        "  代理接口 : http://%s:%d/api/proxy/ollama" % (args.host, args.port),
        "  离线演示 : http://%s:%d/api/mock/run" % (args.host, args.port),
        "  Ollama   : %s" % OLLAMA_BASE,
        "  默认注入 : presence_penalty=%s, num_ctx=%s"
        % (DEFAULT_PRESENCE_PENALTY, DEFAULT_NUM_CTX),
        "  按 Ctrl+C 结束",
        "",
    ]
    sys.stdout.write("\n".join(banner))
    sys.stdout.flush()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.stdout.write("\n已停止。\n")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
