/* Pi Agent + 本地 Ollama 推理与沙盒调试工作台 —— 前端主逻辑
   零构建：直接由 server.py 托管，接口走 /api/proxy/ollama 与 /api/mock/run。 */

(() => {
  'use strict';

  /* ───────────────────────── 基础工具 ───────────────────────── */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const nowMs = () => performance.now();
  const num2 = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '—');
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN);
  const estimateTokens = (s) => Math.max(1, Math.round(String(s ?? '').length / 3.2));

  function toast(msg, kind = 'info') {
    const box = $('#toasts');
    const el = document.createElement('div');
    el.className = `toast toast-${kind}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => {
      el.classList.add('out');
      setTimeout(() => el.remove(), 260);
    }, 3600);
  }

  /* ───────────────────────── DOM 构造（全程 textContent，不拼接 HTML 字符串） ───────────────────────── */

  function append(el, children) {
    for (const child of children.flat(Infinity)) {
      if (child == null || child === false) continue;
      el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  /* h('div', { class: 'x', text: '安全文本' }, child, [children]) */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    return append(el, children);
  }

  function buildTable(cols, rows) {
    return h('table', { class: 'tbl' },
      h('thead', null, h('tr', null, cols.map((c) => h('th', { class: c.cls || null, text: c.text })))),
      h('tbody', null, rows.map((cells) => h('tr', null, cells.map((c) => (
        c instanceof Node ? h('td', null, c) : h('td', { class: c.cls || null, text: c.text })
      ))))),
    );
  }

  /* ───────────────────────── 常量 ───────────────────────── */

  const DEFAULT_FILES = {
    'README.md': `# pi-sandbox-demo

这是一个**虚拟工作区**，只存在于浏览器内存里，用来演示 Pi Agent 的
ReAct / Function Calling 闭环：模型只能通过 \`fs_*\` 工具读写这里的文件。

## 目录

- \`src/agent.py\` —— Agent 主循环（故意留了一个缺陷）
- \`src/tools.py\` —— 工具注册表
- \`tests/test_agent.py\` —— 回归测试

## 已知缺陷

\`src/agent.py\` 调用了未定义的 \`dispatch()\`，正确入口是 \`execute_tool()\`。
`,

    'src/agent.py': `"""Pi Agent 主循环：ReAct + Function Calling。"""

from tools import execute_tool


def call_model(messages, tools):
    """调用本地 Ollama，返回带 tool_calls 的回复。"""
    raise NotImplementedError("由网关 /api/proxy/ollama 代理实现")


def run_agent(messages, tools, max_rounds=8):
    """多轮循环：模型思考 -> 工具调用 -> 沙盒返回 -> 模型继续。"""
    for round_idx in range(max_rounds):
        reply = call_model(messages, tools)
        if not reply.tool_calls:
            return reply.content

        for call in reply.tool_calls:
            result = dispatch(call)          # FIXME: 未定义，应为 execute_tool(call)
            messages.append({
                "role": "tool",
                "tool_call_id": call.id,
                "name": call.name,
                "content": result,
            })
    return "max rounds exceeded"
`,

    'src/tools.py': `"""沙盒工具注册表。"""

import json


def execute_tool(call):
    """按函数名分发到具体实现，返回 JSON 字符串。"""
    registry = {
        "fs_list": fs_list,
        "fs_read": fs_read,
        "fs_write": fs_write,
        "fs_edit": fs_edit,
        "fs_grep": fs_grep,
    }
    handler = registry.get(call.name)
    if handler is None:
        return json.dumps({"ok": False, "error": "unknown tool: %s" % call.name})
    return json.dumps(handler(**call.arguments), ensure_ascii=False)


def fs_list(path="."):
    raise NotImplementedError


def fs_read(path):
    raise NotImplementedError


def fs_write(path, content):
    raise NotImplementedError


def fs_edit(path, old_string, new_string):
    raise NotImplementedError


def fs_grep(pattern):
    raise NotImplementedError
`,

    'tests/test_agent.py': `"""回归测试：确保 Agent 主循环不会调用未定义的符号。"""

import ast
import pathlib


def test_no_undefined_dispatch():
    src = pathlib.Path("src/agent.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    called = {
        node.func.id
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
    }
    assert "dispatch" not in called, "src/agent.py 仍在调用未定义的 dispatch()"


def test_execute_tool_is_used():
    src = pathlib.Path("src/agent.py").read_text(encoding="utf-8")
    assert "execute_tool(call)" in src
`,
  };

  const TOOLS = [
    {
      type: 'function',
      function: {
        name: 'fs_list',
        description: '列出沙盒虚拟工作区中某个目录下的文件。根目录用 "."。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '目录路径，根目录为 "."' } },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'fs_read',
        description: '读取沙盒虚拟工作区中某个文件的完整内容。',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: '文件路径，例如 src/agent.py' } },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'fs_write',
        description: '在沙盒虚拟工作区中创建或覆盖一个文件。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '文件路径' },
            content: { type: 'string', description: '完整文件内容' },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'fs_edit',
        description: '把文件中的 old_string 精确替换为 new_string（只替换第一处）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
          },
          required: ['path', 'old_string', 'new_string'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'fs_grep',
        description: '在沙盒虚拟工作区的所有文件中按关键字或正则检索，返回命中的路径与行号。',
        parameters: {
          type: 'object',
          properties: { pattern: { type: 'string', description: '关键字或正则表达式' } },
          required: ['pattern'],
        },
      },
    },
  ];

  const BENCH_TASKS = [
    {
      id: 'list-workspace',
      goal: '列出虚拟工作区根目录下的所有文件',
      prompt: '请列出当前虚拟工作区根目录下的所有文件。',
      expect: { tool: 'fs_list', args: { path: '.' } },
    },
    {
      id: 'read-agent',
      goal: '读取 src/agent.py',
      prompt: '读取 src/agent.py 的完整内容，并说明它的作用。',
      expect: { tool: 'fs_read', args: { path: 'src/agent.py' } },
    },
    {
      id: 'grep-def',
      goal: '检索包含 def 的行',
      prompt: '在虚拟工作区中检索所有包含 "def " 的行。',
      expect: { tool: 'fs_grep', args: { pattern: 'def ' } },
    },
    {
      id: 'read-test',
      goal: '读取 tests/test_agent.py',
      prompt: '查看 tests/test_agent.py 里有哪些测试用例。',
      expect: { tool: 'fs_read', args: { path: 'tests/test_agent.py' } },
    },
    {
      id: 'fix-dispatch',
      goal: '把 dispatch 修复为 execute_tool',
      prompt: 'src/agent.py 调用了未定义的 dispatch()，请修复为 execute_tool(call)。',
      expect: {
        tool: 'fs_edit',
        args: {
          path: 'src/agent.py',
          old_string: 'result = dispatch(call)',
          new_string: 'result = execute_tool(call)',
        },
      },
    },
    {
      id: 'write-note',
      goal: '新建 NOTES.md',
      prompt: '在虚拟工作区根目录新建 NOTES.md，内容写 done。',
      expect: { tool: 'fs_write', args: { path: 'NOTES.md' } },
    },
  ];

  const SYSTEM_PRESETS = {
    general: {
      label: '通用助手',
      prompt: `你是 Pi Agent，一个运行在本地沙盒中的调试助手。

你只能通过下列工具访问「虚拟工作区」，不要凭空编造文件内容：
- fs_list(path)                    列出目录
- fs_read(path)                    读取文件
- fs_write(path, content)          创建或覆盖文件
- fs_edit(path, old_string, new_string)  精确替换
- fs_grep(pattern)                 全文检索

工作方式（ReAct）：
1. 先思考当前已知信息与下一步目标；
2. 需要外部信息时，一次只调用必要的工具；
3. 拿到工具返回后再决定下一步；
4. 信息足够时给出最终回答，并说明你做了哪些改动。

回答使用简体中文，路径与代码用反引号包裹。`,
    },
    review: {
      label: '代码审查',
      prompt: `你是一名严格的代码审查员，工作范围限于沙盒虚拟工作区。

流程：先用 fs_grep / fs_read 收集证据，再给出结论。
每条问题必须包含：文件路径、行号、问题描述、修复建议。
不要在未读取文件的情况下臆测其内容。结论用简体中文的要点列表输出。`,
    },
    json: {
      label: '结构化 JSON 输出',
      prompt: `你是运行在本地沙盒中的 Pi Agent，最终回答必须是严格结构化的 JSON。

规则：
1. 需要文件信息时先用 fs_list / fs_read / fs_grep 收集证据，再输出结论；
2. 最终回答只能是一个合法 JSON 对象，禁止 Markdown 代码围栏、前后缀说明或注释；
3. 顶层字段固定为：
   {"summary": string, "steps": string[], "files": string[], "risks": string[]}
4. 无法确定的字段用空数组或空字符串占位，禁止编造文件内容；
5. 路径与代码片段统一作为字符串放进数组，不要拆成嵌套对象。`,
    },
    terse: {
      label: '简洁问答',
      prompt: `你是运行在本地沙盒中的 Pi Agent。回答尽量简短，直接给结论。
需要文件信息时优先调用 fs_read / fs_grep，不要猜测文件内容。`,
    },
  };

  const RANGE_IDS = {
    temperature: 'temp',
    presence_penalty: 'pp',
    num_ctx: 'numctx',
    top_p: 'topp',
  };

  const MODEL_PRESETS = [
    {
      model: 'qwen3.5:9b',
      label: 'qwen3.5:9b · num_ctx 32768',
      params: { num_ctx: 32768 },
    },
    {
      model: 'nemotron-cascade:14b',
      label: 'nemotron-cascade:14b · num_ctx 16384 · T0.6 · top_p 0.95',
      params: { num_ctx: 16384, temperature: 0.6, top_p: 0.95 },
    },
  ];

  const REQUIRED_ARGS = {
    fs_list: ['path'],
    fs_read: ['path'],
    fs_write: ['path', 'content'],
    fs_edit: ['path', 'old_string', 'new_string'],
    fs_grep: ['pattern'],
  };

  /* 4 个典型 Agent 失败诱发场景：mock 剧本由 server.py 提供，
     faults 是注入到沙盒工具层的失败行为，离线 mock 与本机 Ollama 都生效。 */
  const FAILURE_SCENARIOS = [
    {
      id: 'retry_loop',
      title: '工具调用参数错误 → 重试循环',
      desc: '模型把路径写进 file_path，沙盒严格校验拒绝；模型原样重试直到耗尽轮次。',
      expect: '观察：同一工具同一参数反复失败，轮次耗尽仍无进展。',
      prompt: '读取 src/agent.py 的完整内容，并说明 run_agent 主循环的作用。',
      mock: { scenario: 'fail_retry_loop', latency_scale: 0.4 },
      faults: {
        strictArgs: true,
        rules: {
          fs_read: {
            kind: 'invalid_argument',
            message: '参数校验失败：沙盒严格模式拒绝了本次调用（path 必须是非空字符串）',
          },
        },
      },
    },
    {
      id: 'token_spike',
      title: '长输出 / 上下文膨胀 → Token 飙升',
      desc: 'fs_read 被注入超大返回，模型反复读取，历史全量回灌，prompt 逐轮翻倍。',
      expect: '观察：每轮 prompt Token 近似翻倍，上下文占用率迅速冲破 num_ctx。',
      prompt: '读取 logs/full_trace.log 的完整内容，逐段总结其中的关键事件。',
      params: { num_ctx: 16384 },
      mock: { scenario: 'fail_token_spike', latency_scale: 0.4 },
      faults: {
        rules: { fs_read: { kind: 'long_output' } },
      },
    },
    {
      id: 'cascade_fail',
      title: '多步依赖中某一步失败 → 级联失败',
      desc: 'fs_edit 被注入为根因失败，下游 fs_grep / fs_write 因输入为空级联报错。',
      expect: '观察：根因节点失败后，下游步骤不再独立报错而是全部归因到上游。',
      prompt: '排查 src/agent.py 的缺陷并修复它，然后检索修复结果并写入 REPORT.md。',
      mock: { scenario: 'fail_cascade', latency_scale: 0.4 },
      faults: {
        rootTool: 'fs_edit',
        cascade: ['fs_grep', 'fs_write'],
        rules: {
          fs_edit: {
            kind: 'tool_error',
            isRoot: true,
            message: '沙盒写入失败：目标文件被只读锁占用（模拟上游依赖不可用）',
          },
        },
      },
    },
    {
      id: 'deadlock',
      title: '无进展循环 / 死锁',
      desc: 'fs_write 始终被未完成的读取锁占用，模型在「读 → 写」之间来回空转。',
      expect: '观察：工具调用全部成功或全部超时，状态永不推进，轮次被白白消耗。',
      prompt: '把 src/agent.py 里的 dispatch(call) 改成 execute_tool(call)，改完再确认一次。',
      mock: { scenario: 'fail_deadlock', latency_scale: 0.4 },
      faults: {
        rules: {
          fs_write: {
            kind: 'timeout',
            message: '资源被占用：目标文件正被上一个未完成的 fs_read 持有，等待超时（死锁）',
          },
        },
      },
    },
  ];

  /* ───────────────────────── 状态 ───────────────────────── */

  const state = {
    mode: 'mock',
    model: 'qwen3.5:9b',
    params: { temperature: 0.6, presence_penalty: 0, num_ctx: 65536, top_p: 0.9 },
    useGatewayDefaults: false,
    stream: true,
    maxRounds: 6,
    sysPreset: 'general',
    systemPrompt: SYSTEM_PRESETS.general.prompt,
    offline: false,
    vfs: createVFS(),
    vfsActive: 'src/agent.py',
    session: [],
    roundSeq: 0,
    rounds: [],
    running: false,
    abort: null,
    activeScenario: null,
    faults: null,
    currentRun: null,
    runs: [],
    sweep: { running: false, stop: false, abort: null, results: [] },
  };

  /* ───────────────────────── 本地持久化（参数 / 预设 / 模型） ───────────────────────── */

  const STORE_KEY = 'pi-ollama-studio:settings:v1';
  const PARAM_RANGE = {
    temperature: [0, 2],
    top_p: [0.05, 1],
    presence_penalty: [0, 2],
    num_ctx: [2048, 131072],
  };

  function readStore() {
    try {
      const raw = window.localStorage.getItem(STORE_KEY);
      const data = raw ? JSON.parse(raw) : null;
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {}; // file:// 或隐私模式下 localStorage 不可用，静默降级
    }
  }

  function saveSettings() {
    try {
      const next = {
        ...readStore(),
        model: state.model,
        params: state.params,
        useGatewayDefaults: state.useGatewayDefaults,
        stream: state.stream,
        maxRounds: state.maxRounds,
        sysPreset: state.sysPreset,
        systemPrompt: state.systemPrompt,
      };
      window.localStorage.setItem(STORE_KEY, JSON.stringify(next));
    } catch { /* 存储不可用时忽略，不影响本次会话 */ }
  }

  function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function loadSettings() {
    const saved = readStore();
    const params = saved.params && typeof saved.params === 'object' ? saved.params : {};
    for (const [key, [min, max]] of Object.entries(PARAM_RANGE)) {
      state.params[key] = clampNumber(params[key], min, max, state.params[key]);
    }
    state.useGatewayDefaults = saved.useGatewayDefaults === true;
    state.stream = saved.stream !== false;
    state.maxRounds = Math.round(clampNumber(saved.maxRounds, 1, 12, state.maxRounds));
    if (typeof saved.model === 'string' && saved.model.trim()) state.model = saved.model.trim();
    if (typeof saved.sysPreset === 'string' && (saved.sysPreset === 'custom' || saved.sysPreset in SYSTEM_PRESETS)) {
      state.sysPreset = saved.sysPreset;
    }
    if (typeof saved.systemPrompt === 'string' && saved.systemPrompt.trim()) {
      state.systemPrompt = saved.systemPrompt;
    } else {
      state.systemPrompt = SYSTEM_PRESETS[state.sysPreset]?.prompt || SYSTEM_PRESETS.general.prompt;
    }
  }

  function hydrateControls() {
    for (const [key, id] of Object.entries(RANGE_IDS)) {
      const el = $(`#${id}`);
      if (el) el.value = String(state.params[key]);
    }
    $('#use-gateway-defaults').checked = state.useGatewayDefaults;
    $('#pp').disabled = state.useGatewayDefaults;
    $('#numctx').disabled = state.useGatewayDefaults;
    $('#max-rounds').value = String(state.maxRounds);
    $('#stream-toggle').value = state.stream ? '1' : '0';
    $('#sys-prompt').value = state.systemPrompt;

    const select = $('#model-select');
    if (!$$('option', select).some((o) => o.value === state.model)) {
      select.insertBefore(
        h('option', { value: state.model, text: `${state.model}（已保存）` }),
        $('option[value="__custom__"]', select),
      );
    }
    select.value = state.model;
  }

  /* ───────────────────────── 沙盒虚拟文件系统 ───────────────────────── */

  function normPath(p) {
    return String(p ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/{2,}/g, '/')
      .replace(/^\/+/, '');
  }

  function createVFS() {
    const files = new Map(Object.entries(DEFAULT_FILES).map(([k, v]) => [k, v]));
    const log = [];

    const api = {
      files,
      log,
      norm: normPath,
      paths: () => Array.from(files.keys()).sort(),
      has: (p) => files.has(normPath(p)),
      read: (p) => {
        const k = normPath(p);
        return files.has(k) ? files.get(k) : null;
      },
      setSilent: (p, c) => {
        files.set(normPath(p), String(c ?? ''));
      },
      isModified: (p) => {
        const k = normPath(p);
        if (!files.has(k)) return false;
        if (!(k in DEFAULT_FILES)) return true;
        return files.get(k) !== DEFAULT_FILES[k];
      },
      list: (dir = '.') => {
        const d = normPath(dir) || '.';
        const all = api.paths();
        if (d === '.') {
          api._log('list', '.', `${all.length} 个文件`);
          return { ok: true, path: '.', files: all };
        }
        const sub = all.filter((p) => p.startsWith(d + '/'));
        if (!sub.length) {
          api._log('list', d, '目录不存在或为空');
          return { ok: false, path: d, error: `目录不存在或为空: ${d}`, files: [] };
        }
        api._log('list', d, `${sub.length} 个文件`);
        return { ok: true, path: d, files: sub };
      },
      write: (p, c) => {
        const k = normPath(p);
        if (!k) return { ok: false, error: 'path 不能为空' };
        const created = !files.has(k);
        const content = String(c ?? '');
        files.set(k, content);
        api._log(created ? 'create' : 'write', k, `${content.split('\n').length} 行`);
        return { ok: true, path: k, created, lines: content.split('\n').length };
      },
      edit: (p, oldStr, newStr) => {
        const k = normPath(p);
        const cur = files.get(k);
        if (cur == null) return { ok: false, path: k, error: `文件不存在: ${k}` };
        const a = String(oldStr ?? '');
        if (!a) return { ok: false, path: k, error: 'old_string 不能为空' };
        const idx = cur.indexOf(a);
        if (idx === -1) return { ok: false, path: k, error: 'old_string 未在文件中找到' };
        const matches = cur.split(a).length - 1;
        const next = cur.replace(a, () => String(newStr ?? ''));
        files.set(k, next);
        api._log('edit', k, `替换 1 处（全文匹配 ${matches} 处）`);
        return { ok: true, path: k, replaced: 1, matches };
      },
      grep: (pattern) => {
        const pat = String(pattern ?? '');
        if (!pat) return { ok: false, error: 'pattern 不能为空', hits: [] };
        let re;
        try {
          re = new RegExp(pat, 'i');
        } catch {
          re = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
        const hits = [];
        for (const [path, content] of files) {
          content.split('\n').forEach((line, i) => {
            if (re.test(line)) hits.push({ path, line: i + 1, text: line.trim().slice(0, 200) });
          });
        }
        api._log('grep', '*', `pattern="${pat}" 命中 ${hits.length} 行`);
        return { ok: true, pattern: pat, hits };
      },
      reset: () => {
        files.clear();
        Object.entries(DEFAULT_FILES).forEach(([k, v]) => files.set(k, v));
        log.length = 0;
      },
      snapshot: () => Object.fromEntries(files),
      _log: (kind, path, detail) => {
        log.unshift({ kind, path, detail, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
        if (log.length > 40) log.length = 40;
      },
    };
    return api;
  }

  function runTool(name, args, vfs) {
    const a = args && typeof args === 'object' ? args : {};
    switch (name) {
      case 'fs_list':
        return vfs.list(a.path ?? '.');
      case 'fs_read': {
        const content = vfs.read(a.path);
        if (content == null) return { ok: false, path: a.path, error: `文件不存在: ${a.path}` };
        const lines = content.split('\n').length;
        vfs._log('read', vfs.norm(a.path), `${lines} 行`);
        return { ok: true, path: vfs.norm(a.path), lines, content };
      }
      case 'fs_write':
        return vfs.write(a.path, a.content);
      case 'fs_edit':
        return vfs.edit(a.path, a.old_string, a.new_string);
      case 'fs_grep':
        return vfs.grep(a.pattern);
      default:
        return { ok: false, error: `未知工具: ${name}` };
    }
  }

  /* ───────────────────────── 失败注入（沙盒工具行为） ───────────────────────── */

  function makeHugeLog(lines = 900) {
    const out = [];
    for (let i = 0; i < lines; i++) {
      const p = (n, w = 2) => String(n).padStart(w, '0');
      out.push(
        `[2026-12-10 10:${p(i % 60)}:${p((i * 7) % 60)}.${p((i * 13) % 1000, 3)}] ` +
          `agent=pi_agent step=${i} event=tool_call tool=fs_read status=success ` +
          `latency_ms=${100 + ((i * 37) % 900)} tokens=${500 + ((i * 91) % 4000)} ` +
          `note="上下文膨胀演示行 ${i}"`,
      );
    }
    return out.join('\n');
  }

  /* 返回 null 表示放行（继续走真实沙盒工具），否则用注入结果整体替换。 */
  function createFaultEngine(cfg) {
    if (!cfg) return null;
    const counts = {};
    let rootFailed = false;

    return function applyFault(name, args) {
      const a = args && typeof args === 'object' ? args : {};
      counts[name] = (counts[name] || 0) + 1;

      if (cfg.strictArgs) {
        const missing = (REQUIRED_ARGS[name] || []).filter(
          (k) => a[k] === undefined || a[k] === null || a[k] === '',
        );
        if (missing.length) {
          return {
            ok: false,
            error_kind: 'invalid_argument',
            error: `参数校验失败：缺少必填字段 ${missing.join('、')}`,
          };
        }
      }

      const rule = (cfg.rules || {})[name];
      if (rule) {
        if (rule.kind === 'long_output') {
          const content = makeHugeLog();
          return {
            ok: true,
            path: a.path || '(未指定)',
            lines: content.split('\n').length,
            content,
            injected: 'long_output',
          };
        }
        if (rule.isRoot) rootFailed = true;
        return { ok: false, error_kind: rule.kind || 'tool_error', error: rule.message };
      }

      if (rootFailed && (cfg.cascade || []).includes(name)) {
        return {
          ok: false,
          error_kind: 'cascade',
          error: `级联失败：上游 ${cfg.rootTool} 未产出结果，本步骤输入为空`,
        };
      }
      return null;
    };
  }

  /* ───────────────────────── 模型调用 ───────────────────────── */

  async function callModel(messages, opts = {}) {
    const { signal, mock, overrides = {}, onDelta } = opts;
    const useMock = state.mode === 'mock';

    const body = {
      model: state.model,
      messages,
      tools: TOOLS,
      tool_choice: 'auto',
      temperature: overrides.temperature ?? state.params.temperature,
      top_p: overrides.top_p ?? state.params.top_p,
      stream: state.stream,
    };
    if (!state.useGatewayDefaults) {
      body.presence_penalty = overrides.presence_penalty ?? state.params.presence_penalty;
      body.num_ctx = overrides.num_ctx ?? state.params.num_ctx;
    }
    if (state.stream) body.stream_options = { include_usage: true };
    if (useMock) {
      body.mock = Object.assign(
        { scenario: 'auto', fs: state.vfs.snapshot(), latency_scale: 1 },
        mock || {},
      );
    }

    const url = useMock ? '/api/mock/run' : '/api/proxy/ollama/chat/completions';
    const t0 = nowMs();
    const acc = {
      t0,
      tFirst: null,
      tEnd: null,
      ttft: null,
      content: '',
      reasoning: '',
      toolCalls: [],
      usage: null,
      finish: null,
    };

    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      let msg = txt;
      try {
        msg = JSON.parse(txt)?.error?.message || txt;
      } catch { /* 保留原文 */ }
      throw new Error(`HTTP ${resp.status} · ${String(msg).slice(0, 500)}`);
    }

    if (!state.stream || !resp.body) {
      const data = await resp.json();
      const m = data?.choices?.[0]?.message || {};
      acc.content = m.content || '';
      acc.reasoning = m.reasoning_content || m.reasoning || '';
      acc.toolCalls = (m.tool_calls || []).map((tc, i) => ({
        id: tc.id || `call_${i}`,
        type: 'function',
        function: {
          name: tc.function?.name || '',
          arguments: tc.function?.arguments || '{}',
        },
      }));
      acc.usage = data?.usage || null;
      acc.finish = data?.choices?.[0]?.finish_reason || 'stop';
      acc.tFirst = nowMs();
      acc.tEnd = acc.tFirst;
      acc.ttft = acc.tFirst - t0;
      if (onDelta) onDelta(acc, true);
      return acc;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    const markFirst = () => {
      if (acc.tFirst === null) {
        acc.tFirst = nowMs();
        acc.ttft = acc.tFirst - t0;
      }
    };

    const handlePayload = (payload) => {
      let chunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }
      const choice = chunk.choices?.[0];
      const delta = choice?.delta || {};
      if (delta.reasoning_content) {
        acc.reasoning += delta.reasoning_content;
        markFirst();
      }
      if (delta.content) {
        acc.content += delta.content;
        markFirst();
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const i = tc.index ?? 0;
          const slot =
            acc.toolCalls[i] ||
            (acc.toolCalls[i] = {
              id: tc.id || `call_${i}`,
              type: 'function',
              function: { name: '', arguments: '' },
            });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.function.name += tc.function.name;
          if (tc.function?.arguments) {
            slot.function.arguments += tc.function.arguments;
            markFirst();
          }
        }
      }
      if (choice?.finish_reason) acc.finish = choice.finish_reason;
      if (chunk.usage) acc.usage = chunk.usage;
      if (onDelta) onDelta(acc, false);
    };

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        handlePayload(payload);
      }
    }
    if (buf.trim().startsWith('data:')) handlePayload(buf.trim().slice(5).trim());

    acc.tEnd = nowMs();
    if (acc.tFirst === null) {
      acc.tFirst = acc.tEnd;
      acc.ttft = acc.tEnd - t0;
    }
    if (!acc.finish) acc.finish = acc.toolCalls.length ? 'tool_calls' : 'stop';
    if (onDelta) onDelta(acc, true);
    return acc;
  }

  /* ───────────────────────── 指标 ───────────────────────── */

  function buildMetric(seq, acc, messages) {
    const promptTokens =
      acc.usage?.prompt_tokens ?? estimateTokens(JSON.stringify(messages));
    const genText =
      acc.reasoning + acc.content + acc.toolCalls.map((t) => t.function.arguments).join('');
    const completionTokens = acc.usage?.completion_tokens ?? estimateTokens(genText);

    const wall = Math.max(1, acc.tEnd - acc.t0);
    const decode = acc.tEnd - acc.tFirst;
    const genMs = decode > 8 ? decode : wall;
    const tps = completionTokens / (genMs / 1000);
    const ctxUsed = promptTokens + completionTokens;
    const numCtx = state.params.num_ctx;

    return {
      seq,
      label: `R${seq}`,
      ttft: acc.ttft,
      tps,
      wall,
      promptTokens,
      completionTokens,
      ctxUsed,
      numCtx,
      ctxRatio: ctxUsed / numCtx,
      tools: acc.toolCalls.map((t) => t.function.name).filter(Boolean),
      finish: acc.finish,
      mode: state.mode,
      model: state.model,
      temperature: state.params.temperature,
      presencePenalty: state.params.presence_penalty,
      at: Date.now(),
    };
  }

  /* ───────────────────────── Markdown（直接产出 DOM 节点） ───────────────────────── */

  function inlineMd(target, text) {
    const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    let last = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match.index > last) target.appendChild(document.createTextNode(text.slice(last, match.index)));
      const token = match[0];
      if (token.startsWith('`')) {
        target.appendChild(h('code', { class: 'md-code', text: token.slice(1, -1) }));
      } else {
        target.appendChild(h('strong', { text: token.slice(2, -2) }));
      }
      last = match.index + token.length;
    }
    if (last < text.length) target.appendChild(document.createTextNode(text.slice(last)));
    return target;
  }

  function mdToNodes(src) {
    const out = [];
    let inCode = false;
    let codeBuf = [];
    let listBuf = [];
    const flushList = () => {
      if (listBuf.length) {
        out.push(h('ul', null, listBuf));
        listBuf = [];
      }
    };

    for (const line of String(src ?? '').split('\n')) {
      if (line.trimStart().startsWith('```')) {
        if (inCode) {
          out.push(h('pre', { class: 'md-pre' }, h('code', { text: codeBuf.join('\n') })));
          codeBuf = [];
          inCode = false;
        } else {
          flushList();
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }
      const t = line.trim();
      if (/^[-*]\s+/.test(t)) {
        listBuf.push(inlineMd(h('li'), t.replace(/^[-*]\s+/, '')));
        continue;
      }
      flushList();
      if (/^###\s+/.test(t)) out.push(inlineMd(h('h4'), t.replace(/^###\s+/, '')));
      else if (/^##\s+/.test(t)) out.push(inlineMd(h('h3'), t.replace(/^##\s+/, '')));
      else if (/^#\s+/.test(t)) out.push(inlineMd(h('h2'), t.replace(/^#\s+/, '')));
      else if (t !== '') out.push(inlineMd(h('p'), t));
    }
    if (inCode) out.push(h('pre', { class: 'md-pre' }, h('code', { text: codeBuf.join('\n') })));
    flushList();
    return out;
  }

  /* ───────────────────────── 时间轴渲染 ───────────────────────── */

  const timeline = () => $('#timeline');

  function scrollToBottom() {
    const tl = timeline();
    tl.scrollTop = tl.scrollHeight;
  }

  function renderIntro() {
    const el = h('div', { class: 'intro' },
      h('h3', { text: 'Pi Agent 工具调用实时沙盒' }),
      h('p', null,
        '这里会把每一轮的 ',
        h('b', { text: '思考过程 (reasoning) → 工具调用请求 → 沙盒返回结果 → 最终回答' }),
        ' 完整画成气泡时间轴。',
      ),
      h('ul', null,
        h('li', null,
          '左侧可以配置 System Prompt、切换本地模型、调节 ',
          h('code', { text: 'temperature' }),
          ' / ',
          h('code', { text: 'presence_penalty' }),
          ' / ',
          h('code', { text: 'num_ctx' }),
          '。',
        ),
        h('li', { text: '左侧「沙盒虚拟文件系统」里的 4 个测试文件可以随时预览与编辑，Agent 的改动会实时同步。' }),
        h('li', { text: '「离线演示 Mock」模式不需要启动 Ollama；「本机 Ollama」模式由网关转发到本机 127.0.0.1:11434。' }),
      ),
      h('p', { class: 'mt-2', text: '点击下方任意「演示」按钮，或直接输入任务开始。' }),
    );
    timeline().appendChild(el);
  }

  function appendUserBubble(text) {
    const el = document.createElement('div');
    el.className = 'msg-user';
    el.textContent = text;
    timeline().appendChild(el);
  }

  function createRoundView(seq) {
    const meta = h('span', { class: 'round-meta' });
    const body = h('div', { class: 'round-body' });
    const el = h('div', { class: 'round' },
      h('div', { class: 'round-head' },
        h('span', { class: 'round-idx', text: `R${seq}` }),
        h('span', { class: 'fs-12 muted', text: `第 ${seq} 轮推理` }),
        meta,
      ),
      body,
    );
    timeline().appendChild(el);
    return { el, body, meta };
  }

  function appendReasoningBlock(view) {
    const len = h('span', { class: 'fs-11 dim', text: '0 字' });
    const text = h('pre', { class: 'blk-pre caret' });
    const el = h('details', { class: 'blk blk-reasoning' },
      h('summary', null,
        h('span', { class: 'tag tag-reason', text: '思考过程 · reasoning' }),
        len,
      ),
      text,
    );
    el.open = true;
    view.body.appendChild(el);
    return {
      el,
      set(t) {
        text.textContent = t;
        len.textContent = `${t.length} 字`;
      },
    };
  }

  function appendAnswerBlock(view, final = false) {
    const body = h('div', { class: 'md caret' });
    const el = h('div', { class: 'blk blk-answer' },
      h('div', { class: 'blk-head' },
        h('span', { class: 'tag tag-answer', text: final ? '最终回答' : '回答' }),
      ),
      body,
    );
    view.body.appendChild(el);
    return {
      el,
      set(t) {
        body.replaceChildren(...mdToNodes(t));
      },
    };
  }

  function appendToolCallBlock(view, tc) {
    const args = h('pre', { class: 'blk-pre' });
    const status = h('span', { class: 'chip chip-run ml-auto', text: '执行中…' });
    const el = h('div', { class: 'blk blk-tool' },
      h('div', { class: 'blk-head' },
        h('span', { class: 'tag tag-tool', text: '工具调用请求' }),
        h('code', { class: 'tool-name', text: tc.function.name || '(未命名)' }),
        h('span', { class: 'tool-id', text: tc.id }),
        status,
      ),
      args,
    );
    let pretty = tc.function.arguments || '{}';
    try {
      pretty = JSON.stringify(JSON.parse(pretty), null, 2);
    } catch { /* 参数不是合法 JSON 时原样展示 */ }
    args.textContent = pretty;
    view.body.appendChild(el);
    return {
      el,
      setStatus(kind, text) {
        status.className = `chip ml-auto ${kind === 'ok' ? 'chip-ok' : 'chip-bad'}`;
        status.textContent = text;
      },
    };
  }

  function appendToolResultBlock(view, tc, res, out, ms) {
    const LIMIT = 900;
    const truncated = out.length > LIMIT;
    const pre = h('pre', { class: 'blk-pre' });
    pre.textContent = truncated ? out.slice(0, LIMIT) + '\n…' : out;

    const el = h('div', { class: `blk blk-result ${res.ok ? 'ok' : 'bad'}` },
      h('div', { class: 'blk-head' },
        h('span', { class: `tag ${res.ok ? 'tag-result' : 'tag-error'}`, text: '沙盒返回结果' }),
        h('code', { class: 'tool-name', text: tc.function.name }),
        h('span', { class: 'fs-11 dim ml-auto', text: `${ms.toFixed(1)} ms · ${out.length} 字符` }),
      ),
      pre,
      truncated ? h('button', { type: 'button', class: 'more-btn', text: '展开全部' }) : null,
    );

    const more = $('.more-btn', el);
    if (more) {
      let expanded = false;
      more.addEventListener('click', () => {
        expanded = !expanded;
        pre.textContent = expanded ? out : out.slice(0, LIMIT) + '\n…';
        more.textContent = expanded ? '收起' : '展开全部';
      });
    }
    view.body.appendChild(el);
  }

  function appendErrorBlock(view, message) {
    const el = h('div', { class: 'blk blk-error' },
      h('div', { class: 'blk-head' }, h('span', { class: 'tag tag-error', text: '错误' })),
      h('pre', { class: 'blk-pre', text: message }),
    );
    view.body.appendChild(el);
  }

  function makeDeltaHandler(view) {
    let rBlk = null;
    let cBlk = null;
    let last = 0;
    const apply = (acc) => {
      if (acc.reasoning && !rBlk) rBlk = appendReasoningBlock(view);
      if (acc.content && !cBlk) cBlk = appendAnswerBlock(view, false);
      if (rBlk) rBlk.set(acc.reasoning);
      if (cBlk) cBlk.set(acc.content);
      scrollToBottom();
    };
    const handler = (acc, force) => {
      const t = nowMs();
      if (!force && t - last < 45) return;
      last = t;
      apply(acc);
    };
    return handler;
  }

  function finalizeRoundView(view, metric, acc) {
    $$('.caret', view.el).forEach((n) => n.classList.remove('caret'));
    view.meta.textContent =
      `TTFT ${Math.round(metric.ttft)} ms · ${metric.tps.toFixed(1)} tok/s · ` +
      `${metric.promptTokens}+${metric.completionTokens} tok · ${(metric.ctxRatio * 100).toFixed(2)}% ctx`;
    if (!acc.toolCalls.length) {
      const tag = $('.tag-answer', view.el);
      if (tag) tag.textContent = '最终回答';
    }
  }

  /* ───────────────────────── 会话主循环 ───────────────────────── */

  async function runTurn(userText) {
    const messages = [
      { role: 'system', content: state.systemPrompt },
      ...state.session,
      { role: 'user', content: userText },
    ];

    const scenario = state.activeScenario;
    const run = {
      id: `run_${Date.now().toString(36)}${Math.floor(Math.random() * 46656)
        .toString(36)
        .padStart(3, '0')}`,
      task: userText,
      mode: state.mode,
      model: state.model,
      scenario: scenario ? scenario.id : null,
      startedAt: Date.now(),
      endedAt: null,
      status: 'success',
      rounds: [],
    };
    state.currentRun = run;

    let committed = false;

    for (let r = 1; r <= state.maxRounds; r++) {
      const seq = ++state.roundSeq;
      const view = createRoundView(seq);
      scrollToBottom();

      const round = {
        seq,
        startedAt: Date.now(),
        endedAt: null,
        status: 'success',
        promptTokens: 0,
        completionTokens: 0,
        usageSource: 'usage',
        tools: [],
        error: null,
      };
      run.rounds.push(round);

      let acc;
      try {
        acc = await callModel(messages, {
          signal: state.abort?.signal,
          onDelta: makeDeltaHandler(view),
          mock: scenario ? scenario.mock : undefined,
        });
      } catch (err) {
        const aborted = err.name === 'AbortError';
        round.status = aborted ? 'cancelled' : 'error';
        round.error = err.message;
        round.endedAt = Date.now();
        if (aborted) run.status = 'cancelled';
        appendErrorBlock(view, aborted ? '已中止本轮推理。' : err.message);
        scrollToBottom();
        throw err;
      }

      const metric = buildMetric(seq, acc, messages);
      state.rounds.push(metric);
      round.promptTokens = metric.promptTokens;
      round.completionTokens = metric.completionTokens;
      round.usageSource = acc.usage ? 'usage' : 'estimated';
      finalizeRoundView(view, metric, acc);
      refreshDashboard();
      scrollToBottom();

      if (!acc.toolCalls.length) {
        round.endedAt = Date.now();
        committed = true;
        break;
      }

      messages.push({
        role: 'assistant',
        content: acc.content || null,
        tool_calls: acc.toolCalls,
      });

      for (const tc of acc.toolCalls) {
        const callBlk = appendToolCallBlock(view, tc);
        scrollToBottom();

        const startedAt = Date.now();
        const t0 = nowMs();
        let args = {};
        let parseErr = null;
        try {
          args = JSON.parse(tc.function.arguments || '{}');
        } catch (e) {
          parseErr = e.message;
        }
        let res;
        if (parseErr) {
          res = { ok: false, error_kind: 'invalid_argument', error: `参数 JSON 解析失败：${parseErr}` };
        } else {
          const injected = state.faults ? state.faults(tc.function.name, args) : null;
          res = injected || runTool(tc.function.name, args, state.vfs);
        }
        const out = JSON.stringify(res);
        const ms = nowMs() - t0;

        callBlk.setStatus(res.ok ? 'ok' : 'bad', res.ok ? '执行成功' : '执行失败');
        appendToolResultBlock(view, tc, res, out, ms);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: out,
        });

        round.tools.push({
          name: tc.function.name,
          argsText: tc.function.arguments || '',
          startedAt,
          endedAt: Date.now(),
          ok: !!res.ok,
          error: res.ok ? null : String(res.error || '工具执行失败'),
          errorKind: res.error_kind || null,
        });

        if (res.ok && res.path && tc.function.name !== 'fs_list' && state.vfs.has(res.path)) {
          state.vfsActive = res.path;
        }
        renderVfs();
        scrollToBottom();
      }

      round.endedAt = Date.now();
      if (round.tools.some((t) => !t.ok)) round.status = 'error';

      if (r === state.maxRounds) {
        appendErrorBlock(view, `已达到最大轮次 ${state.maxRounds}，停止继续调用工具。`);
      }
    }

    if (run.status !== 'cancelled' && (!committed || run.rounds.some((x) => x.status === 'error'))) {
      run.status = 'error';
    }
    if (committed) state.session = messages.slice(1);
  }

  async function send() {
    const input = $('#composer-input');
    const text = input.value.trim();
    if (!text) return;
    if (state.running) return toast('上一轮还在运行，可先点击「停止」', 'warn');

    input.value = '';
    const intro = $('.intro', timeline());
    if (intro) intro.remove();
    appendUserBubble(text);
    scrollToBottom();

    setRunning(true);
    state.abort = new AbortController();
    try {
      await runTurn(text);
    } catch (err) {
      if (err.name !== 'AbortError') {
        const offlineHint = state.mode === 'ollama' && state.offline ? '本机 Ollama 未启动 —— ' : '';
        toast(`${offlineHint}${err.message}`, 'error');
      }
    } finally {
      finishRun();
      setRunning(false);
      state.abort = null;
    }
  }

  function finishRun() {
    const run = state.currentRun;
    if (!run) return;
    state.currentRun = null;
    run.endedAt = Date.now();
    if (state.abort?.signal.aborted) run.status = 'cancelled';
    state.runs.push(run);
    if (state.runs.length > 20) state.runs.shift();
  }

  function setRunning(on) {
    state.running = on;
    $('#btn-send').disabled = on;
    $('#btn-stop').classList.toggle('hidden', !on);
    $('#run-status').textContent = on ? '推理中…' : '空闲';
  }

  function clearSession() {
    if (state.running) return toast('请先停止当前推理', 'warn');
    state.session = [];
    state.roundSeq = 0;
    timeline().replaceChildren();
    renderIntro();
    toast('会话已清空（沙盒文件与指标保留）', 'info');
  }

  /* ───────────────────────── VFS 面板 ───────────────────────── */

  function renderVfs() {
    const vfs = state.vfs;
    if (!vfs.has(state.vfsActive)) state.vfsActive = vfs.paths()[0] || '';

    const tabs = $('#vfs-tabs');
    tabs.replaceChildren();
    for (const p of vfs.paths()) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className =
        'vfs-tab' + (p === state.vfsActive ? ' active' : '') + (vfs.isModified(p) ? ' modified' : '');
      b.textContent = p;
      b.addEventListener('click', () => {
        state.vfsActive = p;
        renderVfs();
      });
      tabs.appendChild(b);
    }

    const content = vfs.read(state.vfsActive) ?? '';
    const editor = $('#vfs-editor');
    if (editor.value !== content) editor.value = content;
    $('#vfs-path').textContent = state.vfsActive || '—';

    const modified = vfs.isModified(state.vfsActive);
    const status = $('#vfs-status');
    status.className = 'chip' + (modified ? ' chip-mod' : '');
    status.textContent = modified ? '已被修改' : '未修改';

    const logBox = $('#vfs-log');
    const rows = vfs.log.length
      ? vfs.log.slice(0, 12).map((e) =>
          h('div', { class: 'row' },
            h('span', { text: e.at }),
            h('b', { text: e.kind }),
            h('span', { text: e.path }),
            h('span', { text: e.detail }),
          ),
        )
      : [h('div', { class: 'row', text: '暂无变更' })];
    logBox.replaceChildren(...rows);
  }

  /* ───────────────────────── 图表 ───────────────────────── */

  const charts = {};

  const CHART_FONT = 'ui-sans-serif, system-ui, "Segoe UI", "Microsoft YaHei", sans-serif';
  const INK = {
    text: '#94a3b8',
    dim: '#7b8ba8',
    strong: '#e2e8f0',
    axis: '#243250',
    grid: 'rgba(36,50,80,.55)',
  };

  function setupCanvas(canvas) {
    const w = canvas.clientWidth;
    const hgt = canvas.clientHeight;
    if (!w || !hgt) return null;
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(w * dpr);
    const ph = Math.round(hgt * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, hgt);
    return { ctx, w, h: hgt };
  }

  function drawGauge(ctx, gauge, cx, cy, r) {
    const start = Math.PI * 0.75;
    const end = Math.PI * 2.25;
    const ratio = Math.max(0, Math.min(1, gauge.value / (gauge.max || 100)));
    ctx.lineCap = 'round';
    ctx.lineWidth = 9;
    ctx.strokeStyle = INK.axis;
    ctx.beginPath();
    ctx.arc(cx, cy, r, start, end);
    ctx.stroke();
    ctx.strokeStyle = gauge.color || '#38bdf8';
    ctx.beginPath();
    ctx.arc(cx, cy, r, start, start + (end - start) * ratio);
    ctx.stroke();
    ctx.lineCap = 'butt';
    ctx.textAlign = 'center';
    ctx.fillStyle = INK.strong;
    ctx.font = `600 17px ${CHART_FONT}`;
    ctx.fillText(`${gauge.value.toFixed(2)}%`, cx, cy - 2);
    ctx.fillStyle = INK.dim;
    ctx.font = `10px ${CHART_FONT}`;
    ctx.fillText(gauge.label || '', cx, cy + r * 0.55 + 8);
  }

  /* 通用图表绘制：柱状（含堆叠）+ 折线（含面积）+ 均值参考线 + 图例 + 可选仪表盘。 */
  function drawChart(id, cfg) {
    const canvas = charts[id];
    if (!canvas) return;
    const geo = setupCanvas(canvas);
    if (!geo) return; // 面板隐藏时尺寸为 0，跳过本次绘制
    const { ctx, w, h: H } = geo;
    const cats = cfg.categories || [];
    const series = cfg.series || [];
    const axes = cfg.yAxes || [{}];

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = `600 12.5px ${CHART_FONT}`;
    ctx.fillStyle = INK.strong;
    ctx.fillText(cfg.title || '', 10, 16);
    if (cfg.sub) {
      ctx.font = `11px ${CHART_FONT}`;
      ctx.fillStyle = INK.dim;
      ctx.fillText(cfg.sub, 10, 34);
    }
    if (!cats.length) {
      ctx.font = `11px ${CHART_FONT}`;
      ctx.fillStyle = INK.dim;
      ctx.textAlign = 'center';
      ctx.fillText('暂无数据', w / 2, H / 2 + 10);
      canvas.__chart = null;
      return;
    }

    const plotLeft = cfg.gauge ? Math.round(Math.max(46, w * 0.36)) : axes.length > 1 ? 50 : 46;
    const plotRight = w - (axes.length > 1 ? 52 : 16);
    const plotTop = cfg.top || 62;
    const plotBottom = H - (cfg.bottom || 26);
    const pw = plotRight - plotLeft;
    const ph = plotBottom - plotTop;
    if (pw < 40 || ph < 40) return;

    const axisMax = axes.map((ax, ai) => {
      if (typeof ax.max === 'number') return ax.max;
      const stacks = new Map();
      let max = 0;
      for (const s of series) {
        if ((s.axis || 0) !== ai) continue;
        (s.data || []).forEach((raw, i) => {
          const value = Number(raw) || 0;
          if (s.type === 'bar' && s.stack) {
            const key = `${s.stack}:${i}`;
            stacks.set(key, (stacks.get(key) || 0) + value);
          } else if (value > max) {
            max = value;
          }
        });
      }
      stacks.forEach((value) => {
        if (value > max) max = value;
      });
      if (ai === 0 && cfg.refLine) max = Math.max(max, cfg.refLine.value);
      return max > 0 ? max * 1.15 : 1;
    });

    const yOf = (value, ai) => plotBottom - (Math.max(0, value) / axisMax[ai]) * ph;

    const TICKS = 4;
    ctx.font = `11px ${CHART_FONT}`;
    for (let t = 0; t <= TICKS; t++) {
      const y = plotTop + (ph * t) / TICKS;
      ctx.strokeStyle = INK.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, Math.round(y) + 0.5);
      ctx.lineTo(plotRight, Math.round(y) + 0.5);
      ctx.stroke();

      axes.forEach((ax, ai) => {
        const value = axisMax[ai] * (1 - t / TICKS);
        const text = (ax.fmt || ((v) => String(Math.round(v))))(value);
        ctx.fillStyle = INK.text;
        ctx.textAlign = ai === 0 ? 'right' : 'left';
        ctx.fillText(text, ai === 0 ? plotLeft - 6 : plotRight + 6, y);
      });
    }

    ctx.strokeStyle = INK.axis;
    ctx.beginPath();
    ctx.moveTo(plotLeft, Math.round(plotBottom) + 0.5);
    ctx.lineTo(plotRight, Math.round(plotBottom) + 0.5);
    ctx.stroke();

    const slot = pw / Math.max(1, cats.length);
    const labelStep = Math.max(1, Math.ceil(cats.length / Math.max(1, Math.floor(pw / 38))));
    ctx.textAlign = 'center';
    ctx.fillStyle = INK.text;
    cats.forEach((label, i) => {
      if (i % labelStep !== 0) return;
      ctx.fillText(String(label), plotLeft + slot * (i + 0.5), plotBottom + 14);
    });

    const barW = Math.max(2, Math.min(cfg.barMax || 34, slot * 0.62));
    const stackBase = new Map();
    for (const s of series) {
      if (s.type !== 'bar') continue;
      const ai = s.axis || 0;
      (s.data || []).forEach((raw, i) => {
        const value = Number(raw) || 0;
        if (value <= 0) return;
        const key = s.stack ? `${s.stack}:${i}` : null;
        const base = key ? stackBase.get(key) || 0 : 0;
        const y0 = yOf(base, ai);
        const y1 = yOf(base + value, ai);
        const x = plotLeft + slot * (i + 0.5) - barW / 2;
        if (s.gradient) {
          const grad = ctx.createLinearGradient(0, y1, 0, y0);
          grad.addColorStop(0, s.gradient[0]);
          grad.addColorStop(1, s.gradient[1]);
          ctx.fillStyle = grad;
        } else {
          ctx.fillStyle = s.color || '#38bdf8';
        }
        ctx.fillRect(x, y1, barW, Math.max(1, y0 - y1));
        if (key) stackBase.set(key, base + value);
        if (s.labels) {
          ctx.fillStyle = '#cbd5e1';
          ctx.font = `10px ${CHART_FONT}`;
          ctx.textAlign = 'center';
          ctx.fillText(s.labelFmt ? s.labelFmt(value) : String(Math.round(value)), x + barW / 2, y1 - 7);
          ctx.font = `11px ${CHART_FONT}`;
        }
      });
    }

    for (const s of series) {
      if (s.type !== 'line') continue;
      const ai = s.axis || 0;
      const points = (s.data || []).map((raw, i) => ({
        x: plotLeft + slot * (i + 0.5),
        y: yOf(Number(raw) || 0, ai),
      }));
      if (!points.length) continue;
      if (s.area) {
        const grad = ctx.createLinearGradient(0, plotTop, 0, plotBottom);
        grad.addColorStop(0, s.area[0]);
        grad.addColorStop(1, s.area[1]);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(points[0].x, plotBottom);
        points.forEach((p) => ctx.lineTo(p.x, p.y));
        ctx.lineTo(points[points.length - 1].x, plotBottom);
        ctx.closePath();
        ctx.fill();
      }
      ctx.strokeStyle = s.color || '#34d399';
      ctx.lineWidth = s.width || 2;
      ctx.beginPath();
      points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.stroke();
      ctx.fillStyle = s.color || '#34d399';
      points.forEach((p) => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    if (cfg.refLine) {
      const y = Math.round(yOf(cfg.refLine.value, 0)) + 0.5;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = cfg.refLine.color || '#f59e0b';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
      ctx.restore();
      ctx.font = `10px ${CHART_FONT}`;
      ctx.fillStyle = cfg.refLine.color || '#f59e0b';
      ctx.textAlign = 'right';
      ctx.fillText(cfg.refLine.label || '', plotRight - 4, y - 7);
    }

    if (cfg.legend) {
      ctx.font = `11px ${CHART_FONT}`;
      ctx.textAlign = 'right';
      let x = plotRight;
      for (const s of series.slice().reverse()) {
        if (!s.name) continue;
        ctx.fillStyle = INK.text;
        ctx.fillText(s.name, x, 50);
        x -= ctx.measureText(s.name).width + 8;
        ctx.fillStyle = s.color || '#38bdf8';
        if (s.type === 'line') ctx.fillRect(x - 12, 49, 12, 2);
        else ctx.fillRect(x - 10, 45, 10, 10);
        x -= 20;
      }
    }

    if (cfg.gauge) {
      drawGauge(ctx, cfg.gauge, plotLeft * 0.5, plotTop + ph * 0.55, Math.min(plotLeft * 0.34, ph * 0.42));
    }

    canvas.__chart = {
      slots: cats.map((_, i) => [plotLeft + slot * i, plotLeft + slot * (i + 1)]),
      cfg,
    };
  }

  function initCharts() {
    for (const id of ['ttft', 'tps', 'ctx', 'pp']) {
      const canvas = $(`#chart-${id}`);
      if (!canvas) continue;
      charts[id] = canvas;
      const tip = h('div', { class: 'chart-tip hidden' });
      canvas.parentElement.appendChild(tip);

      canvas.addEventListener('mousemove', (e) => {
        const info = canvas.__chart;
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const index = info ? info.slots.findIndex(([x0, x1]) => x >= x0 && x <= x1) : -1;
        const text = index >= 0 && info.cfg.tooltip ? info.cfg.tooltip(index) : '';
        if (!text) {
          tip.classList.add('hidden');
          return;
        }
        tip.textContent = text;
        tip.classList.remove('hidden');
        tip.style.left = `${Math.max(8, Math.min(rect.width - 210, x + 12))}px`;
        tip.style.top = `${Math.max(8, e.clientY - rect.top + 12)}px`;
      });
      canvas.addEventListener('mouseleave', () => tip.classList.add('hidden'));
    }

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => refreshCharts());
      Object.values(charts).forEach((canvas) => canvas && observer.observe(canvas));
    }
    window.addEventListener('resize', refreshCharts);
  }

  function refreshCharts() {
    renderTTFT();
    renderTPS();
    renderCtx();
    renderPP();
  }

  function renderTTFT() {
    const rs = state.rounds;
    const mean = rs.length ? Math.round(avg(rs.map((r) => r.ttft))) : 0;

    drawChart('ttft', {
      title: '首字延迟 TTFT（每轮）',
      sub: rs.length ? `平均 ${mean} ms · 共 ${rs.length} 轮` : '暂无数据',
      categories: rs.map((r) => r.label),
      yAxes: [{ fmt: (v) => String(Math.round(v)) }],
      series: [
        {
          type: 'bar',
          name: 'TTFT',
          data: rs.map((r) => Math.round(r.ttft)),
          gradient: ['#38bdf8', '#0284c7'],
          labels: true,
        },
      ],
      refLine: rs.length ? { value: mean, label: '平均', color: '#f59e0b' } : null,
      tooltip: (i) => {
        const r = rs[i];
        if (!r) return '';
        return (
          `${r.label} · ${r.model}\n` +
          `TTFT：${Math.round(r.ttft)} ms\n` +
          `工具：${r.tools.join(', ') || '无'}\n` +
          `presence_penalty：${r.presencePenalty}`
        );
      },
    });
  }

  function renderTPS() {
    const rs = state.rounds;
    const mean = rs.length ? avg(rs.map((r) => r.tps)) : 0;

    drawChart('tps', {
      title: '生成速率 Tokens/s（每轮）',
      sub: rs.length ? `平均 ${mean.toFixed(1)} tok/s` : '暂无数据',
      categories: rs.map((r) => r.label),
      yAxes: [{ fmt: (v) => String(Math.round(v)) }],
      series: [
        {
          type: 'line',
          name: 'Tokens/s',
          data: rs.map((r) => +r.tps.toFixed(1)),
          color: '#34d399',
          area: ['rgba(52,211,153,.32)', 'rgba(52,211,153,0)'],
        },
      ],
      refLine: rs.length ? { value: mean, label: '平均', color: '#f59e0b' } : null,
      tooltip: (i) => {
        const r = rs[i];
        if (!r) return '';
        return (
          `${r.label}\n` +
          `速率：${r.tps.toFixed(1)} tok/s\n` +
          `completion：${r.completionTokens} tok\n` +
          `总耗时：${Math.round(r.wall)} ms`
        );
      },
    });
  }

  function renderCtx() {
    const rs = state.rounds;
    const last = rs[rs.length - 1];
    const pct = last ? Math.min(100, last.ctxRatio * 100) : 0;
    const numCtx = last ? last.numCtx : state.params.num_ctx;

    drawChart('ctx', {
      title: '上下文占用',
      sub: last ? `最新一轮 ${last.ctxUsed} / ${numCtx} tokens` : `上限 num_ctx = ${numCtx}`,
      categories: rs.map((r) => r.label),
      yAxes: [{}],
      series: [
        { type: 'bar', name: 'prompt', stack: 'ctx', data: rs.map((r) => r.promptTokens), color: '#6366f1' },
        { type: 'bar', name: 'completion', stack: 'ctx', data: rs.map((r) => r.completionTokens), color: '#34d399' },
      ],
      legend: true,
      gauge: { value: pct, max: 100, label: '占用率', color: '#38bdf8' },
      tooltip: (i) => {
        const r = rs[i];
        if (!r) return '';
        return (
          `${r.label}\n` +
          `prompt：${r.promptTokens} tok\n` +
          `completion：${r.completionTokens} tok\n` +
          `占用：${r.ctxUsed} / ${r.numCtx}（${(r.ctxRatio * 100).toFixed(2)}%）`
        );
      },
    });
  }

  function renderPP() {
    const res = state.sweep.results;

    drawChart('pp', {
      title: 'presence_penalty 对照：任务通过率',
      sub: res.length
        ? `每组 ${res[0].total} 个基准任务 · ${state.mode === 'mock' ? 'Mock 模拟' : '本机 Ollama'}`
        : '运行下方「对照实验」后生成',
      categories: res.map((r) => String(r.pp)),
      yAxes: [{ max: 100, fmt: (v) => `${Math.round(v)}%` }, {}],
      series: [
        {
          type: 'bar',
          name: '通过率',
          axis: 0,
          data: res.map((r) => +(r.rate * 100).toFixed(1)),
          color: '#34d399',
          labels: true,
          labelFmt: (v) => `${Math.round(v)}%`,
        },
        {
          type: 'line',
          name: '平均 TTFT',
          axis: 1,
          data: res.map((r) => Math.round(r.avgTtft)),
          color: '#f59e0b',
        },
      ],
      legend: true,
      top: 76,
      bottom: 30,
      tooltip: (i) => {
        const r = res[i];
        if (!r) return '';
        return (
          `presence_penalty=${r.pp}\n` +
          `通过率：${(r.rate * 100).toFixed(1)}%（${r.pass}/${r.total}）\n` +
          `平均 TTFT：${num2(r.avgTtft, 0)} ms\n` +
          `平均速率：${num2(r.avgTps, 1)} tok/s`
        );
      },
    });
  }

  /* ───────────────────────── 看板刷新 ───────────────────────── */

  function renderKPIs() {
    const rs = state.rounds;
    const last = rs[rs.length - 1];

    $('#kpi-ttft').textContent = last ? `${Math.round(last.ttft)} ms` : '—';
    $('#kpi-tps').textContent = rs.length ? `${avg(rs.map((r) => r.tps)).toFixed(1)}` : '—';
    $('#kpi-ctx').textContent = last ? `${(last.ctxRatio * 100).toFixed(2)}%` : '—';
    $('#kpi-ctx-sub').textContent = last
      ? `${last.ctxUsed} / ${last.numCtx} tokens`
      : `上限 ${state.params.num_ctx}`;
    $('#kpi-rounds').textContent = String(rs.length);
    $('#kpi-tokens').textContent = rs
      .reduce((a, r) => a + r.promptTokens + r.completionTokens, 0)
      .toLocaleString();

    const res = state.sweep.results;
    if (res.length) {
      const best = res.reduce((a, b) => (b.rate > a.rate ? b : a));
      $('#kpi-pass').textContent = `${(best.rate * 100).toFixed(0)}%`;
      $('#kpi-pass').title = `presence_penalty=${best.pp}`;
      $('#kpi-pass').nextElementSibling.textContent = `最佳 pp = ${best.pp}`;
    } else {
      $('#kpi-pass').textContent = '—';
      $('#kpi-pass').nextElementSibling.textContent = '最佳 presence_penalty';
    }
  }

  function renderRoundsTable() {
    const box = $('#rounds-table');
    if (!state.rounds.length) {
      box.replaceChildren(
        h('div', { class: 'empty', text: '暂无数据。先在「Agent 工具调用沙盒」跑一轮推理，或运行对照实验。' }),
      );
      return;
    }
    box.replaceChildren(
      buildTable(
        [
          { text: '轮次' },
          { text: '模式' },
          { text: '模型' },
          { text: 'TTFT (ms)', cls: 'num' },
          { text: 'Tokens/s', cls: 'num' },
          { text: 'prompt', cls: 'num' },
          { text: 'completion', cls: 'num' },
          { text: '上下文占用', cls: 'num' },
          { text: '工具调用' },
        ],
        state.rounds.map((r) => [
          { text: r.label },
          { text: r.mode === 'mock' ? 'Mock' : 'Ollama' },
          { text: r.model, cls: 'mono' },
          { text: String(Math.round(r.ttft)), cls: 'num' },
          { text: r.tps.toFixed(1), cls: 'num' },
          { text: String(r.promptTokens), cls: 'num' },
          { text: String(r.completionTokens), cls: 'num' },
          { text: `${r.ctxUsed} / ${r.numCtx} (${(r.ctxRatio * 100).toFixed(2)}%)`, cls: 'num' },
          { text: r.tools.join(', ') || '—' },
        ]),
      ),
    );
  }

  function refreshDashboard() {
    renderKPIs();
    refreshCharts();
    renderRoundsTable();
  }

  /* ───────────────────────── 对照实验 ───────────────────────── */

  function matchExpect(expect, tc) {
    if (!tc || tc.function.name !== expect.tool) return false;
    let args = {};
    try {
      args = JSON.parse(tc.function.arguments || '{}');
    } catch { /* 解析失败按不匹配处理 */ }
    if (expect.args?.path && normPath(args.path) !== expect.args.path) return false;
    if (
      expect.args?.pattern &&
      String(args.pattern ?? '').trim() !== String(expect.args.pattern).trim()
    ) {
      return false;
    }
    if (expect.args?.old_string && !String(args.old_string ?? '').includes(expect.args.old_string)) {
      return false;
    }
    return true;
  }

  async function runBenchmarkTask(task, index, total, vfs, pp, signal) {
    const messages = [
      { role: 'system', content: state.systemPrompt },
      { role: 'user', content: task.prompt },
    ];
    let matched = false;
    let last = null;

    for (let r = 1; r <= 2; r++) {
      const acc = await callModel(messages, {
        signal,
        overrides: { presence_penalty: pp },
        mock: {
          scenario: 'benchmark',
          task: { id: task.id, goal: task.goal, expect: task.expect, index, total },
          fs: vfs.snapshot(),
          latency_scale: 0.22,
        },
      });
      last = buildMetric(r, acc, messages);

      if (!acc.toolCalls.length) break;

      messages.push({ role: 'assistant', content: acc.content || null, tool_calls: acc.toolCalls });
      for (const tc of acc.toolCalls) {
        if (matchExpect(task.expect, tc)) matched = true;
        let args = {};
        try {
          args = JSON.parse(tc.function.arguments || '{}');
        } catch { /* 交给 runTool 兜底 */ }
        const res = runTool(tc.function.name, args, vfs);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: JSON.stringify(res),
        });
      }
      if (matched) break;
    }

    return { pass: matched, ttft: last?.ttft, tps: last?.tps };
  }

  async function runSweep() {
    if (state.sweep.running) return;
    const pps = $$('#pp-values input:checked')
      .map((i) => parseFloat(i.value))
      .filter((v) => Number.isFinite(v));
    if (!pps.length) return toast('请至少勾选一个 presence_penalty 取值', 'warn');

    const vfs = createVFS();
    const results = [];
    const total = pps.length * BENCH_TASKS.length;
    let done = 0;

    state.sweep.running = true;
    state.sweep.stop = false;
    state.sweep.results = [];
    state.sweep.abort = new AbortController();
    $('#btn-run-sweep').disabled = true;
    $('#btn-stop-sweep').classList.remove('hidden');
    renderPP();
    renderSweepTable();

    try {
      for (const pp of pps) {
        let pass = 0;
        const ttfts = [];
        const tpss = [];

        for (let i = 0; i < BENCH_TASKS.length; i++) {
          const task = BENCH_TASKS[i];
          if (state.sweep.stop) break;
          $('#sweep-status').textContent = `pp=${pp} · 任务 ${task.id}（${done + 1}/${total}）`;
          const r = await runBenchmarkTask(task, i, BENCH_TASKS.length, vfs, pp, state.sweep.abort.signal);
          if (r.pass) pass++;
          if (Number.isFinite(r.ttft)) ttfts.push(r.ttft);
          if (Number.isFinite(r.tps)) tpss.push(r.tps);
          done++;
          $('#sweep-progress').style.width = `${(done / total) * 100}%`;
        }

        if (state.sweep.stop) break;

        results.push({
          pp,
          pass,
          total: BENCH_TASKS.length,
          rate: pass / BENCH_TASKS.length,
          avgTtft: avg(ttfts),
          avgTps: avg(tpss),
        });
        state.sweep.results = results.slice();
        renderPP();
        renderSweepTable();
        renderKPIs();
      }

      $('#sweep-status').textContent = state.sweep.stop
        ? `已中止，完成 ${done}/${total} 个任务`
        : `完成：${pps.length} 组 × ${BENCH_TASKS.length} 个任务`;
      if (!state.sweep.stop) toast('对照实验完成', 'ok');
    } catch (err) {
      if (err.name !== 'AbortError') {
        $('#sweep-status').textContent = `失败：${err.message}`;
        toast(err.message, 'error');
      } else {
        $('#sweep-status').textContent = '已中止';
      }
    } finally {
      state.sweep.running = false;
      state.sweep.abort = null;
      $('#btn-run-sweep').disabled = false;
      $('#btn-stop-sweep').classList.add('hidden');
      refreshDashboard();
    }
  }

  function renderSweepTable() {
    const box = $('#sweep-table');
    const res = state.sweep.results;
    if (!res.length) {
      box.replaceChildren(h('div', { class: 'empty', text: '尚未运行对照实验。' }));
      return;
    }
    box.replaceChildren(
      buildTable(
        [
          { text: 'presence_penalty' },
          { text: '通过 / 总数', cls: 'num' },
          { text: '通过率', cls: 'num' },
          { text: '平均 TTFT (ms)', cls: 'num' },
          { text: '平均 Tokens/s', cls: 'num' },
        ],
        res.map((r) => [
          { text: String(r.pp), cls: 'mono' },
          { text: `${r.pass} / ${r.total}`, cls: 'num' },
          { text: `${(r.rate * 100).toFixed(1)}%`, cls: 'num' },
          { text: num2(r.avgTtft, 0), cls: 'num' },
          { text: num2(r.avgTps, 1), cls: 'num' },
        ]),
      ),
    );
  }

  function renderBenchList() {
    const box = $('#bench-list');
    box.replaceChildren(
      buildTable(
        [{ text: '任务 ID' }, { text: '目标' }, { text: '期望工具' }, { text: '判定' }],
        BENCH_TASKS.map((t) => [
          { text: t.id, cls: 'mono' },
          { text: t.goal },
          { text: t.expect.tool, cls: 'mono' },
          { text: '2 轮内出现匹配的调用即算通过' },
        ]),
      ),
      h('p', {
        class: 'hint mt-2',
        text: 'Mock 模式下通过率由 presence_penalty 决定的确定性伪随机模型给出，用于离线演示图表形态；本机 Ollama 模式下为真实测量。',
      }),
    );
  }

  /* ───────────────────────── 报告导出 ───────────────────────── */

  function autoConclusion() {
    const lines = [];
    const rs = state.rounds;
    if (rs.length) {
      const fastest = rs.reduce((a, b) => (b.ttft < a.ttft ? b : a));
      const slowest = rs.reduce((a, b) => (b.ttft > a.ttft ? b : a));
      lines.push(
        `- TTFT 最快 ${fastest.label}（${Math.round(fastest.ttft)} ms），最慢 ${slowest.label}（${Math.round(
          slowest.ttft,
        )} ms）。`,
      );
      const meanTps = avg(rs.map((r) => r.tps));
      lines.push(`- 平均生成速率 ${meanTps.toFixed(1)} Tokens/s。`);
      const peak = rs.reduce((a, b) => (b.ctxRatio > a.ctxRatio ? b : a));
      lines.push(
        `- 上下文占用峰值 ${(peak.ctxRatio * 100).toFixed(2)}%（${peak.ctxUsed} / ${peak.numCtx} tokens），` +
          `距离上限尚有 ${(100 - peak.ctxRatio * 100).toFixed(2)}% 余量。`,
      );
    }
    const res = state.sweep.results;
    if (res.length > 1) {
      const best = res.reduce((a, b) => (b.rate > a.rate ? b : a));
      const worst = res.reduce((a, b) => (b.rate < a.rate ? b : a));
      lines.push(
        `- presence_penalty 对照中，${best.pp} 通过率最高（${(best.rate * 100).toFixed(1)}%），` +
          `${worst.pp} 最低（${(worst.rate * 100).toFixed(1)}%）。`,
      );
      if (worst.pp > best.pp) {
        lines.push('- 趋势显示 presence_penalty 越高，工具调用越容易跑偏，建议保持在 0 ~ 0.6 区间。');
      }
    }
    if (!lines.length) lines.push('- 本次没有采集到任何指标。');
    return lines;
  }

  function buildReport() {
    const L = [];
    const d = new Date();
    L.push('# Pi Agent · 本地 Ollama 推理与沙盒调试实验报告', '');
    L.push(`- 生成时间：${d.toLocaleString('zh-CN')}`);
    L.push(`- 运行模式：${state.mode === 'mock' ? '离线演示（Mock）' : '本机 Ollama'}`);
    L.push(`- 模型：\`${state.model}\``);
    L.push(`- 沙盒工具：${TOOLS.map((t) => `\`${t.function.name}\``).join('、')}`);
    L.push('');

    L.push('## 1. 推理参数', '');
    L.push('| 参数 | 取值 |', '| --- | --- |');
    L.push(`| temperature | ${state.params.temperature} |`);
    L.push(`| top_p | ${state.params.top_p} |`);
    L.push(
      `| presence_penalty | ${
        state.useGatewayDefaults ? '由网关自动注入（默认 0）' : state.params.presence_penalty
      } |`,
    );
    L.push(
      `| num_ctx | ${
        state.useGatewayDefaults ? '由网关自动注入（默认 65536）' : state.params.num_ctx
      } |`,
    );
    L.push(`| stream | ${state.stream ? '开启（SSE）' : '关闭'} |`);
    L.push(`| max_rounds | ${state.maxRounds} |`);
    L.push('');

    L.push('## 2. System Prompt', '', '```text', state.systemPrompt.trim(), '```', '');

    L.push('## 3. 每轮推理指标', '');
    if (!state.rounds.length) {
      L.push('_暂无数据_', '');
    } else {
      L.push(
        '| 轮次 | TTFT (ms) | Tokens/s | prompt | completion | 上下文占用 | 工具调用 |',
        '| --- | --- | --- | --- | --- | --- | --- |',
      );
      for (const r of state.rounds) {
        L.push(
          `| ${r.label} | ${Math.round(r.ttft)} | ${r.tps.toFixed(1)} | ${r.promptTokens} | ` +
            `${r.completionTokens} | ${r.ctxUsed} / ${r.numCtx} (${(r.ctxRatio * 100).toFixed(2)}%) | ` +
            `${r.tools.join(', ') || '—'} |`,
        );
      }
      L.push('');
    }

    L.push('## 4. presence_penalty 对照实验', '');
    if (!state.sweep.results.length) {
      L.push('_尚未运行对照实验_', '');
    } else {
      L.push(
        '| presence_penalty | 通过 / 总数 | 通过率 | 平均 TTFT (ms) | 平均 Tokens/s |',
        '| --- | --- | --- | --- | --- |',
      );
      for (const r of state.sweep.results) {
        L.push(
          `| ${r.pp} | ${r.pass} / ${r.total} | ${(r.rate * 100).toFixed(1)}% | ` +
            `${num2(r.avgTtft, 0)} | ${num2(r.avgTps, 1)} |`,
        );
      }
      L.push('');
      L.push('基准任务集：', '');
      for (const t of BENCH_TASKS) {
        L.push(`- \`${t.id}\` — ${t.goal}（期望 \`${t.expect.tool}\`）`);
      }
      L.push('');
    }

    L.push('## 5. 沙盒工作区快照', '');
    for (const p of state.vfs.paths()) {
      L.push(`### \`${p}\``, '', '```', state.vfs.read(p) ?? '', '```', '');
    }

    L.push('## 6. 观察结论', '');
    L.push(...autoConclusion(), '');

    return L.join('\n');
  }

  function downloadText(text, filename, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportReport() {
    const md = buildReport();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    downloadText(md, `pi-ollama-report-${stamp}.md`, 'text/markdown;charset=utf-8');
    toast('Markdown 实验报告已导出', 'ok');
  }

  /* ───────────────────────── 会话与调试记录导出 ───────────────────────── */

  function hasSessionData() {
    return state.session.length > 0 || state.rounds.length > 0;
  }

  function sessionPayload() {
    const totals = state.rounds.reduce(
      (acc, r) => ({
        rounds: acc.rounds + 1,
        promptTokens: acc.promptTokens + r.promptTokens,
        completionTokens: acc.completionTokens + r.completionTokens,
        totalTokens: acc.totalTokens + r.promptTokens + r.completionTokens,
        wallMs: acc.wallMs + r.wall,
      }),
      { rounds: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, wallMs: 0 },
    );

    return {
      exportedAt: new Date().toISOString(),
      mode: state.mode,
      model: state.model,
      params: { ...state.params, useGatewayDefaults: state.useGatewayDefaults },
      stream: state.stream,
      maxRounds: state.maxRounds,
      systemPrompt: state.systemPrompt,
      totals,
      conversation: state.session,
      rounds: state.rounds.map((r) => ({
        label: r.label,
        mode: r.mode,
        model: r.model,
        ttftMs: Math.round(r.ttft),
        tokensPerSec: +r.tps.toFixed(2),
        wallMs: Math.round(r.wall),
        promptTokens: r.promptTokens,
        completionTokens: r.completionTokens,
        ctxUsed: r.ctxUsed,
        numCtx: r.numCtx,
        ctxRatio: +r.ctxRatio.toFixed(6),
        tools: r.tools,
        finish: r.finish,
        at: new Date(r.at).toISOString(),
      })),
      runs: state.runs.map((r) => ({
        id: r.id,
        task: r.task,
        mode: r.mode,
        model: r.model,
        scenario: r.scenario,
        status: r.status,
        startedAt: new Date(r.startedAt).toISOString(),
        endedAt: r.endedAt ? new Date(r.endedAt).toISOString() : null,
        durationMs: r.endedAt ? r.endedAt - r.startedAt : null,
        rounds: r.rounds.length,
      })),
    };
  }

  function buildSessionMarkdown() {
    const p = sessionPayload();
    const L = [];
    L.push('# Pi Agent · 会话与调试记录', '');
    L.push(`- 导出时间：${new Date(p.exportedAt).toLocaleString('zh-CN')}`);
    L.push(`- 运行模式：${p.mode === 'mock' ? '离线演示（Mock）' : '本机 Ollama'}`);
    L.push(`- 模型：\`${p.model}\``);
    L.push(
      `- 参数：temperature=${p.params.temperature}，top_p=${p.params.top_p}，` +
        `presence_penalty=${p.params.useGatewayDefaults ? '网关默认' : p.params.presence_penalty}，` +
        `num_ctx=${p.params.useGatewayDefaults ? '网关默认' : p.params.num_ctx}，stream=${p.stream ? '开' : '关'}`,
    );
    L.push(
      `- 累计：${p.totals.rounds} 轮 · ${p.totals.totalTokens} tokens` +
        `（prompt ${p.totals.promptTokens} + completion ${p.totals.completionTokens}）` +
        ` · 推理总耗时 ${Math.round(p.totals.wallMs)} ms`,
    );
    L.push('');

    L.push('## 1. 对话记录', '');
    if (!p.conversation.length) {
      L.push('_暂无对话记录_', '');
    }
    for (const m of p.conversation) {
      const head =
        m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : `工具返回 · ${m.name || ''}`;
      L.push(`### ${head}`, '');
      if (m.content) L.push('```text', String(m.content), '```', '');
      for (const tc of m.tool_calls || []) {
        L.push(`- 调用 \`${tc.function?.name || '?'}\`（${tc.id}）：\`${tc.function?.arguments || '{}'}\``);
      }
      if ((m.tool_calls || []).length) L.push('');
    }

    L.push('## 2. 每轮指标', '');
    if (!p.rounds.length) {
      L.push('_暂无指标_', '');
    } else {
      L.push(
        '| 轮次 | TTFT (ms) | Tokens/s | prompt | completion | 上下文占用 | 工具调用 |',
        '| --- | --- | --- | --- | --- | --- | --- |',
      );
      for (const r of p.rounds) {
        L.push(
          `| ${r.label} | ${r.ttftMs} | ${r.tokensPerSec} | ${r.promptTokens} | ` +
            `${r.completionTokens} | ${r.ctxUsed} / ${r.numCtx} (${(r.ctxRatio * 100).toFixed(2)}%) | ` +
            `${r.tools.join(', ') || '—'} |`,
        );
      }
      L.push('');
    }

    L.push('## 3. 运行记录', '');
    if (!p.runs.length) {
      L.push('_暂无已完成的运行_', '');
    } else {
      for (const r of p.runs) {
        L.push(
          `- \`${r.id}\` · ${r.status} · ${r.mode} · ${r.model} · ` +
            `${r.durationMs == null ? '—' : `${r.durationMs} ms`} · ${r.rounds} 轮 · 任务：${r.task}`,
        );
      }
      L.push('');
    }

    L.push('## 4. System Prompt', '', '```text', p.systemPrompt.trim(), '```', '');
    return L.join('\n');
  }

  function exportSession(kind) {
    if (!hasSessionData()) return toast('当前还没有会话或调试记录，请先运行一次任务', 'warn');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    if (kind === 'json') {
      downloadText(
        JSON.stringify(sessionPayload(), null, 2),
        `pi-ollama-session-${stamp}.json`,
        'application/json;charset=utf-8',
      );
      toast('会话与调试记录已导出为 JSON', 'ok');
      return;
    }
    downloadText(
      buildSessionMarkdown(),
      `pi-ollama-session-${stamp}.md`,
      'text/markdown;charset=utf-8',
    );
    toast('会话与调试记录已导出为 Markdown', 'ok');
  }

  async function copySession() {
    if (!hasSessionData()) return toast('当前还没有会话或调试记录，请先运行一次任务', 'warn');
    const text = buildSessionMarkdown();
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (!ok) throw new Error('浏览器拒绝了复制请求');
      }
      toast('会话与调试记录已复制到剪贴板', 'ok');
    } catch (err) {
      toast(`复制失败：${err.message}`, 'error');
    }
  }

  /* ───────────────────────── 参数与预设 ───────────────────────── */

  function syncParamLabels() {
    const p = state.params;
    const gw = state.useGatewayDefaults;
    $('#temp-val').textContent = p.temperature.toFixed(2);
    $('#topp-val').textContent = p.top_p.toFixed(2);
    $('#pp-val').textContent = gw ? '默认 0' : p.presence_penalty.toFixed(2);
    $('#numctx-val').textContent = gw ? '默认 65536' : String(Math.round(p.num_ctx));
  }

  function describeParams(params) {
    return Object.entries(params || {})
      .map(([k, v]) => `${k}=${v}`)
      .join('，');
  }

  function applyParams(params) {
    if (!params) return;
    if (state.useGatewayDefaults) {
      state.useGatewayDefaults = false;
      $('#use-gateway-defaults').checked = false;
      $('#pp').disabled = false;
      $('#numctx').disabled = false;
    }
    for (const [key, value] of Object.entries(params)) {
      if (!(key in state.params)) continue;
      state.params[key] = value;
      const el = $(`#${RANGE_IDS[key]}`);
      if (el) el.value = String(value);
    }
    syncParamLabels();
    renderKPIs();
    saveSettings();
  }

  function renderPromptPresets() {
    const box = $('#prompt-presets');
    if (!box) return;
    box.replaceChildren();
    for (const [id, preset] of Object.entries(SYSTEM_PRESETS)) {
      const b = h('button', {
        type: 'button',
        class: 'chip chip-btn' + (state.sysPreset === id ? ' chip-ok' : ''),
        text: preset.label,
        title: `套用「${preset.label}」System Prompt`,
      });
      b.addEventListener('click', () => {
        state.sysPreset = id;
        state.systemPrompt = preset.prompt;
        $('#sys-prompt').value = state.systemPrompt;
        renderPromptPresets();
        saveSettings();
        toast(`已套用 System Prompt 预设「${preset.label}」`, 'info');
      });
      box.appendChild(b);
    }
  }

  function renderModelPresets() {
    const box = $('#model-presets');
    if (!box) return;
    box.replaceChildren();
    for (const preset of MODEL_PRESETS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip chip-btn' + (state.model === preset.model ? ' chip-ok' : '');
      b.textContent = preset.label;
      b.title = `套用 ${preset.model}：${describeParams(preset.params)}`;
      b.addEventListener('click', () => applyModelPreset(preset));
      box.appendChild(b);
    }
  }

  function applyModelPreset(preset) {
    const select = $('#model-select');
    const custom = $('#model-custom');
    if (!$$('option', select).some((o) => o.value === preset.model)) {
      const opt = document.createElement('option');
      opt.value = preset.model;
      opt.textContent = `${preset.model}（预设）`;
      select.insertBefore(opt, $('option[value="__custom__"]', select));
    }
    select.value = preset.model;
    custom.classList.add('hidden');
    state.model = preset.model;
    applyParams(preset.params);
    renderModelPresets();
    toast(`已套用预设 ${preset.model}（${describeParams(preset.params)}）`, 'ok');
  }

  function renderFailurePresets() {
    const box = $('#failure-presets');
    if (!box) return;
    box.replaceChildren();
    for (const scn of FAILURE_SCENARIOS) {
      const b = h('button', {
        type: 'button',
        class: 'fail-card' + (state.activeScenario?.id === scn.id ? ' active' : ''),
      },
        h('b', { text: scn.title }),
        h('span', { text: scn.desc }),
      );
      b.addEventListener('click', () => applyFailureScenario(scn));
      box.appendChild(b);
    }

    const active = $('#failure-active');
    const clear = $('#btn-clear-scenario');
    if (state.activeScenario) {
      active.classList.remove('hidden');
      active.replaceChildren(
        h('span', null,
          '当前注入：',
          h('b', { text: state.activeScenario.title }),
          ` —— ${state.activeScenario.expect}`,
        ),
      );
      clear.classList.remove('hidden');
    } else {
      active.classList.add('hidden');
      active.replaceChildren();
      clear.classList.add('hidden');
    }
  }

  function applyFailureScenario(scn) {
    if (state.running) return toast('上一轮还在运行，可先点击「停止」', 'warn');

    state.activeScenario = scn;
    state.faults = createFaultEngine(scn.faults);
    state.session = [];
    timeline().replaceChildren();
    renderIntro();

    if (scn.params) applyParams(scn.params);
    $('#composer-input').value = scn.prompt;
    renderFailurePresets();
    toast(`已填充场景「${scn.title}」并注入沙盒工具行为，点击发送运行`, 'info');
  }

  function clearFailureScenario() {
    state.activeScenario = null;
    state.faults = null;
    renderFailurePresets();
    toast('已清除沙盒工具行为注入', 'info');
  }

  /* ───────────────────────── MAS 标准轨迹导出 ───────────────────────── */

  function isoPlus8(ms) {
    const d = new Date(ms + 8 * 3600 * 1000);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return (
      `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T` +
      `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.` +
      `${p(d.getUTCMilliseconds(), 3)}+08:00`
    );
  }

  const clip = (s, n) => {
    const t = String(s ?? '');
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };

  const MAS_STATUS = new Set(['success', 'error', 'retry', 'cancelled']);

  const MAS_AGENTS = {
    orchestrator: { name: 'Pi Agent 编排器', role: '任务编排与结果汇总' },
    pi_agent_model: { name: null, role: '本地模型推理（ReAct 主循环）' },
    sandbox_tool: { name: '沙盒工具执行器', role: '虚拟工作区工具调用' },
  };

  /* 把一次已完成运行转换成 mas-traj-sandbox 数据契约的轨迹文件：
     根节点（整次运行）→ 轮次节点（一次模型推理）→ 工具节点（一次沙盒工具调用）。
     时间区间自底向上收口，保证子节点完全落在父节点内、duration_ms 与起止时间严格一致。 */
  function buildMasTrace(run) {
    const notes = [];
    const raw = [];
    const used = new Set();
    const seenCalls = new Map();
    let paddedNodes = 0;
    let estimatedRounds = 0;
    let retryNodes = 0;

    const push = (node) => {
      used.add(node.agent_id);
      raw.push(node);
    };

    for (const round of run.rounds) {
      const rid = `n_r${String(round.seq).padStart(3, '0')}`;

      const toolNodes = round.tools.map((t, i) => {
        const start = Math.floor(t.startedAt);
        const measured = Math.floor(t.endedAt) - start;
        if (measured < 1) paddedNodes++;
        const key = `${t.name}(${t.argsText})`;
        const n = (seenCalls.get(key) || 0) + 1;
        seenCalls.set(key, n);
        const repeat = n > 1;
        const status = t.ok ? 'success' : repeat ? 'retry' : 'error';
        if (status === 'retry') retryNodes++;

        let task = `调用工具 ${t.name}：${clip(t.argsText || '{}', 120)}`;
        if (repeat) task += `（重复调用 #${n}）`;
        if (t.error) task += `；错误：${clip(t.error, 160)}`;

        return {
          node_id: `${rid}_t${i + 1}`,
          parent_id: rid,
          agent_id: 'sandbox_tool',
          task,
          start,
          end: start + Math.max(1, measured),
          status,
          prompt: 0,
          completion: 0,
        };
      });

      const start = Math.min(Math.floor(round.startedAt), ...toolNodes.map((n) => n.start));
      const end = Math.max(Math.floor(round.endedAt), ...toolNodes.map((n) => n.end));
      if (end <= start) paddedNodes++;

      if (round.usageSource !== 'usage') estimatedRounds++;

      const toolNames = round.tools.map((t) => t.name).join('、');
      push({
        node_id: rid,
        parent_id: 'n_root',
        agent_id: 'pi_agent_model',
        task: `第 ${round.seq} 轮推理：${toolNames ? `调用 ${toolNames}` : '生成最终回答'}`,
        start,
        end: Math.max(end, start + 1),
        status: MAS_STATUS.has(round.status) ? round.status : 'error',
        prompt: Math.max(0, Math.round(round.promptTokens)),
        completion: Math.max(0, Math.round(round.completionTokens)),
      });
      toolNodes.forEach(push);
    }

    const rootStart = Math.min(...raw.map((n) => n.start));
    const rootEnd = Math.max(...raw.map((n) => n.end));
    push({
      node_id: 'n_root',
      parent_id: null,
      agent_id: 'orchestrator',
      task: clip(run.task, 200),
      start: rootStart,
      end: Math.max(rootEnd, rootStart + 1),
      status: MAS_STATUS.has(run.status) ? run.status : 'error',
      prompt: 0,
      completion: 0,
    });

    const nodes = raw
      .slice()
      .sort(
        (a, b) =>
          a.start - b.start ||
          (a.parent_id === null ? 0 : 1) - (b.parent_id === null ? 0 : 1) ||
          a.node_id.localeCompare(b.node_id),
      )
      .map((n) => ({
        node_id: n.node_id,
        parent_id: n.parent_id,
        agent_id: n.agent_id,
        task: n.task,
        start_time: isoPlus8(n.start),
        end_time: isoPlus8(n.end),
        duration_ms: n.end - n.start,
        status: n.status,
        tokens: { prompt: n.prompt, completion: n.completion, total: n.prompt + n.completion },
      }));

    const agents = Object.keys(MAS_AGENTS)
      .filter((id) => used.has(id))
      .map((id) => ({
        agent_id: id,
        name: MAS_AGENTS[id].name || run.model || 'pi-agent',
        role: MAS_AGENTS[id].role,
      }));

    const stamp = isoPlus8(Math.floor(run.startedAt))
      .slice(0, 19)
      .replace(/[-:T]/g, '');
    const trace = {
      trace_id: `pi-ollama-${stamp}-${run.id.slice(-3)}`,
      task: clip(run.task, 200),
      created_at: isoPlus8(Math.floor(run.startedAt)),
      agents,
      summary: {
        node_count: nodes.length,
        agent_count: agents.length,
        total_tokens: nodes.reduce((a, n) => a + n.tokens.total, 0),
      },
      nodes,
    };

    if (run.mode === 'mock') {
      notes.push('离线 Mock 模式下 Token 由 /api/mock/run 按字符数估算，不是真实分词计数。');
    }
    if (estimatedRounds) {
      notes.push(`${estimatedRounds} 轮推理缺少 usage，prompt / completion 由文本长度估算兜底。`);
    }
    notes.push('工具节点与根编排节点不消耗模型 Token，按契约填 prompt = completion = total = 0。');
    notes.push('轮次节点在其任一工具调用失败时记为 error，便于诊断报告识别失败父节点 → 失败子节点。');
    if (paddedNodes) {
      notes.push(`${paddedNodes} 个节点实测耗时不足 1 ms，按契约 C08（start < end）补齐为 1 ms。`);
    }
    if (retryNodes) {
      notes.push(
        `重复调用（同工具同参数）标记为 status=retry；跨轮重试的父节点不同，契约 §4.3 的 retry_chain 分组可能不会命中。`,
      );
    }
    if (run.status === 'cancelled') {
      notes.push('本次运行被中止，对应节点记为 cancelled。');
    }

    return { trace, notes };
  }

  function renderTraceExportNotes(trace, notes) {
    const box = $('#trace-export-notes');
    if (!box) return;
    const statusCount = {};
    trace.nodes.forEach((n) => {
      statusCount[n.status] = (statusCount[n.status] || 0) + 1;
    });
    const statusText = Object.entries(statusCount)
      .map(([k, v]) => `${k} ×${v}`)
      .join('，');
    box.replaceChildren(
      h('div', { class: 'fs-12' },
        '已导出 ',
        h('code', { class: 'md-code', text: `mas-trace-${trace.trace_id}.json` }),
        ` · ${trace.summary.node_count} 节点 · ${trace.summary.agent_count} 智能体 · ` +
          `${trace.summary.total_tokens.toLocaleString()} Token · 状态：${statusText}`,
      ),
      h('ul', { class: 'note-list' }, notes.map((n) => h('li', { text: n }))),
    );
  }

  function exportMasTrace() {
    const run = state.runs[state.runs.length - 1];
    if (!run) return toast('还没有已完成的运行记录，请先在沙盒里跑一次任务', 'warn');
    if (!run.rounds.length) return toast('最近一次运行没有产生任何推理轮次，无法导出', 'warn');

    const { trace, notes } = buildMasTrace(run);
    downloadText(
      JSON.stringify(trace, null, 2),
      `mas-trace-${trace.trace_id}.json`,
      'application/json;charset=utf-8',
    );
    renderTraceExportNotes(trace, notes);
    toast('MAS 标准轨迹 JSON 已导出', 'ok');
  }

  /* ───────────────────────── 连接与模型 ───────────────────────── */

  function setOffline(on, reason, canMock = true) {
    state.offline = on;
    const bar = $('#offline-bar');
    if (!bar) return;
    bar.classList.toggle('hidden', !on);
    if (on && reason) $('#offline-text').textContent = reason;
    $('#btn-offline-mock').classList.toggle('hidden', !on || !canMock || state.mode === 'mock');
  }

  function setMode(mode, silent = false) {
    state.mode = mode;
    $$('#mode-seg .seg-btn').forEach((b) =>
      b.classList.toggle('active', b.dataset.mode === mode),
    );
    $('#btn-offline-mock').classList.toggle('hidden', !state.offline || mode === 'mock');
    if (silent) return;
    if (mode === 'mock') {
      toast('已切换到离线演示模式，全部图表与工具调用流由 /api/mock/run 提供', 'info');
    } else if (state.offline) {
      toast('本机 Ollama 未启动（127.0.0.1:11434），请求会失败；可切回离线 Mock 演练模式', 'warn');
    } else {
      toast('已切换到本机 Ollama，请求由网关转发到本机 127.0.0.1:11434', 'info');
    }
  }

  function mergeModels(models) {
    if (!Array.isArray(models) || !models.length) return;
    const select = $('#model-select');
    const existing = new Set($$('option', select).map((o) => o.value));
    for (const id of models) {
      if (existing.has(id)) continue;
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = `${id}（本机已安装）`;
      const custom = $('option[value="__custom__"]', select);
      select.insertBefore(opt, custom);
      existing.add(id);
    }
  }

  async function checkConnection(silent = false) {
    const pill = $('#conn-pill');
    pill.className = 'pill pill-warn';
    pill.textContent = '检测中…';
    try {
      const r = await fetch('/api/health');
      const j = await r.json();
      if (j.ollama?.reachable) {
        const models = j.ollama.models || [];
        setOffline(false);
        pill.className = 'pill pill-ok';
        pill.textContent = `Ollama 在线 · ${models.length} 个模型`;
        mergeModels(models);
        if (!silent) toast(`Ollama 可用，已载入 ${models.length} 个本地模型`, 'ok');
        return;
      }
      pill.className = 'pill pill-bad';
      pill.textContent = 'Ollama 离线 · Mock 演练';
      setOffline(true, '本机 Ollama 未启动（127.0.0.1:11434），可使用离线 Mock 演练模式。', true);
      if (state.mode === 'ollama') {
        setMode('mock', true);
        if (!silent) toast('本机 Ollama 未启动，已自动切换到离线 Mock 演练模式', 'warn');
      } else if (!silent) {
        toast('未检测到 Ollama，可继续使用离线演示 Mock 模式', 'warn');
      }
    } catch {
      pill.className = 'pill pill-bad';
      pill.textContent = '网关不可达';
      setOffline(
        true,
        '无法访问网关 /api/health：接口不可用，Mock 演练也无法运行。请先在项目目录执行 python server.py。',
        false,
      );
      if (!silent) toast('无法访问网关 /api/health，请确认 server.py 正在运行', 'error');
    }
  }

  /* ───────────────────────── 事件绑定 ───────────────────────── */

  function bind() {
    hydrateControls();

    // 模式切换与离线降级
    $$('#mode-seg .seg-btn').forEach((b) =>
      b.addEventListener('click', () => setMode(b.dataset.mode)),
    );
    $('#btn-check').addEventListener('click', () => checkConnection(false));
    $('#btn-refresh-models').addEventListener('click', () => checkConnection(false));
    $('#btn-offline-retry').addEventListener('click', () => checkConnection(false));
    $('#btn-offline-mock').addEventListener('click', () => setMode('mock'));

    // 模型
    const select = $('#model-select');
    const custom = $('#model-custom');
    select.addEventListener('change', () => {
      if (select.value === '__custom__') {
        custom.classList.remove('hidden');
        custom.focus();
        state.model = custom.value.trim() || state.model;
      } else {
        custom.classList.add('hidden');
        state.model = select.value;
      }
      renderModelPresets();
      saveSettings();
    });
    custom.addEventListener('input', () => {
      if (select.value === '__custom__') state.model = custom.value.trim() || 'qwen3.5:9b';
      renderModelPresets();
      saveSettings();
    });

    // 参数滑块
    for (const [key, id] of Object.entries(RANGE_IDS)) {
      $(`#${id}`).addEventListener('input', (e) => {
        state.params[key] = parseFloat(e.target.value);
        syncParamLabels();
        if (key === 'num_ctx') renderKPIs();
        saveSettings();
      });
    }

    // 网关默认注入
    $('#use-gateway-defaults').addEventListener('change', (e) => {
      state.useGatewayDefaults = e.target.checked;
      $('#pp').disabled = e.target.checked;
      $('#numctx').disabled = e.target.checked;
      syncParamLabels();
      renderKPIs();
      saveSettings();
    });

    $('#max-rounds').addEventListener('change', (e) => {
      state.maxRounds = Math.max(1, Math.min(12, parseInt(e.target.value, 10) || 6));
      e.target.value = state.maxRounds;
      saveSettings();
    });
    $('#stream-toggle').addEventListener('change', (e) => {
      state.stream = e.target.value === '1';
      saveSettings();
    });

    // System prompt
    const sysEl = $('#sys-prompt');
    sysEl.value = state.systemPrompt;
    sysEl.addEventListener('input', () => {
      state.systemPrompt = sysEl.value;
      state.sysPreset = 'custom';
      renderPromptPresets();
      saveSettings();
    });

    // VFS
    $('#vfs-editor').addEventListener('input', (e) => {
      if (!state.vfsActive) return;
      state.vfs.setSilent(state.vfsActive, e.target.value);
      renderVfs();
    });
    $('#btn-vfs-reset').addEventListener('click', () => {
      state.vfs.reset();
      state.vfsActive = 'src/agent.py';
      renderVfs();
      toast('沙盒工作区已重置为初始 4 个文件', 'ok');
    });

    // 标签页
    $$('.tab').forEach((t) =>
      t.addEventListener('click', () => {
        $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
        $('#panel-sandbox').classList.toggle('hidden', t.dataset.tab !== 'sandbox');
        $('#panel-dashboard').classList.toggle('hidden', t.dataset.tab !== 'dashboard');
        if (t.dataset.tab === 'dashboard') refreshDashboard();
      }),
    );

    // 沙盒
    $('#btn-send').addEventListener('click', send);
    $('#btn-stop').addEventListener('click', () => state.abort?.abort());
    $('#btn-clear').addEventListener('click', clearSession);
    $('#composer-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send();
      }
    });
    $$('[data-demo]').forEach((b) =>
      b.addEventListener('click', () => {
        $('#composer-input').value = b.dataset.demo;
        send();
      }),
    );
    $('#btn-clear-scenario').addEventListener('click', clearFailureScenario);

    // 会话与调试记录导出
    $('#btn-export-session-md').addEventListener('click', () => exportSession('md'));
    $('#btn-export-session-json').addEventListener('click', () => exportSession('json'));
    $('#btn-copy-session').addEventListener('click', copySession);

    // 看板
    $('#btn-run-sweep').addEventListener('click', runSweep);
    $('#btn-stop-sweep').addEventListener('click', () => {
      state.sweep.stop = true;
      state.sweep.abort?.abort();
    });
    $('#btn-export').addEventListener('click', exportReport);
    $('#btn-export-trace').addEventListener('click', exportMasTrace);
    $('#btn-clear-metrics').addEventListener('click', () => {
      state.rounds = [];
      state.roundSeq = 0;
      refreshDashboard();
      toast('指标已清空', 'info');
    });
  }

  /* ───────────────────────── 启动 ───────────────────────── */

  function init() {
    if (location.protocol === 'file:') {
      $('#proto-warning').classList.remove('hidden');
    }
    loadSettings();
    bind();
    initCharts();
    renderIntro();
    renderVfs();
    renderModelPresets();
    renderPromptPresets();
    renderFailurePresets();
    renderBenchList();
    renderSweepTable();
    syncParamLabels();
    refreshDashboard();
    checkConnection(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
