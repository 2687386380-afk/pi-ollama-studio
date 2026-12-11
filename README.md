# Pi Agent + 本地 Ollama 推理与沙盒调试工作台

一个纯静态、零构建、零外部 CDN 的本地大模型 Agent 调试平台：左侧配置模型与参数、右侧实时看
**思考过程 → 工具调用请求 → 沙盒返回结果 → 最终回答** 的完整 ReAct / Function Calling
时间轴，同时用本地 Canvas 图表监控每一轮推理的 **TTFT、Tokens/s、上下文占用率**，并做
`presence_penalty` 的任务通过率对照实验。

配套一个只用 Python 标准库（`http.server` + `urllib.request`，零第三方依赖）的本地网关 `server.py`。

---

## 目录结构

```
pi-ollama-studio/
├── server.py          本地轻量网关：静态托管 + Ollama 代理 + 离线演示接口
├── index.html         页面骨架（内联 SVG favicon，无任何外部脚本）
├── app.js             沙盒、Agent 主循环、指标采集、本地 Canvas 图表、导出
├── style.css          全部样式（含深色模式契约与轻量工具类）
├── tests/             unittest 套件（test_studio.py）
└── README.md          本文档
```

---

## 环境要求

- Windows 10 / 11（其它平台同样可运行）
- Python 3.8+，任意标准 CPython 均可
- 现代浏览器（Edge / Chrome / Firefox）
- 可选：本机已安装 [Ollama](https://ollama.com/) 并拉取了至少一个支持工具调用的模型

> 不装 Ollama 也能完整使用：页面默认走 `/api/mock/run` 离线演示接口，
> 工具调用流与全部图表都能跑通；Ollama 未启动时顶部会显示离线徽章与演练入口。

---

## 启动步骤

### 1. 进入项目目录

在 **CMD / PowerShell / 资源管理器地址栏** 中打开该目录，或在终端里 `cd` 到项目根目录。

### 2. 启动网关

```bat
python server.py
```

看到下面的输出即表示启动成功：

```
  Pi Agent + 本地 Ollama 推理与沙盒调试工作台
  ------------------------------------------------
  静态页面 : http://127.0.0.1:8090/
  代理接口 : http://127.0.0.1:8090/api/proxy/ollama
  离线演示 : http://127.0.0.1:8090/api/mock/run
  Ollama   : http://127.0.0.1:11434/v1
  默认注入 : presence_penalty=0, num_ctx=65536
  按 Ctrl+C 结束
```

> **不要直接双击 `index.html`**。`file://` 下接口不可用，页面顶部会给出提示。

### 3. 打开页面

浏览器访问 <http://127.0.0.1:8090/>。

### 4.（可选）接上真实 Ollama

```bat
ollama serve
ollama pull qwen3.5:9b
```

然后在页面右上角把模式切到 **本机 Ollama**，点 **连接检测**，状态药丸变成
`Ollama 在线 · N 个模型` 即表示可用；点模型下拉框右侧的 **刷新** 可把本机已安装的模型并入列表。

### 常用启动参数

| 参数 | 说明 | 默认 |
| --- | --- | --- |
| `--port` | 监听端口 | `8090` |
| `--host` | 监听地址 | `127.0.0.1` |
| `--ollama` | Ollama OpenAI 兼容端点根路径 | `http://127.0.0.1:11434/v1` |

端口被占用时换一个即可：

```bat
python server.py --port 8091
```

---

## 功能说明

### 1. 模型与参数配置（左上）

- **本地模型**：预设 `qwen3.5:9b`，也可选「自定义模型名…」手动输入；检测到 Ollama 后会把本机已安装模型并入下拉列表。
- **本机模型快捷预设**：一键套用模型名 + 推荐参数
  （`qwen3.5:9b` → `num_ctx=32768`；`nemotron-cascade:14b` → `num_ctx=16384, temperature=0.6, top_p=0.95`）。
  套用预设时会自动取消「不发送 pp / num_ctx」，让预设参数真正发出去；下拉框、自定义模型名与连接检测逻辑不变。
- **temperature / top_p / presence_penalty / num_ctx**：四个滑块实时生效，并与模型、最大轮次、
  流式开关、System Prompt 一起自动持久化到本机浏览器（`localStorage`，不可用时静默降级）。
- **不发送 pp / num_ctx**：勾选后请求体不再携带这两个字段，由网关自动注入
  `presence_penalty: 0` 与 `num_ctx: 65536`（防崩盘默认值）。
- **最大轮次**：单次任务里 Agent 最多执行几轮工具调用。
- **流式输出**：关闭后走一次性 JSON 返回，此时 TTFT 实际等于整体响应耗时。
- **System Prompt**：可自由编辑，或一键套用 **通用助手 / 代码审查 / 结构化 JSON 输出 / 简洁问答** 预设。

### 2. Agent 工具调用实时沙盒（右侧第一个标签页）

时间轴按轮次展示：

| 气泡 | 含义 |
| --- | --- |
| 紫色 `思考过程 · reasoning` | 模型的 reasoning 流（`reasoning_content`） |
| 琥珀色 `工具调用请求` | 函数名 + JSON 参数 + 执行状态 |
| 绿色 / 红色 `沙盒返回结果` | 虚拟工作区执行工具后的 JSON 结果，可展开全文 |
| 蓝色 `最终回答` | 渲染后的 Markdown 结论 |

可用的沙盒工具：`fs_list`、`fs_read`、`fs_write`、`fs_edit`、`fs_grep`。
模型只能通过它们访问虚拟工作区，无法读写你的真实磁盘。

输入框上方有 4 个一键演示：排查并修复缺陷 / 全文检索 / 写入新文件 / 读取文件。
`Enter` 发送，`Shift + Enter` 换行。

### 3. 典型 Agent 失败诱发测试场景（输入框上方）

点击任意场景卡片会**清空会话、填充测试任务、注入沙盒工具行为**（`state.faults`），
再点「发送」即可复现；「清除注入」恢复默认沙盒行为。离线 Mock 与本机 Ollama 两种模式都生效
（Mock 由 `/api/mock/run` 的 `fail_*` 剧本驱动，Ollama 模式靠注入的工具失败行为诱发）。

| 场景 | Mock 剧本 | 注入的沙盒工具行为 | 观察点 |
| --- | --- | --- | --- |
| 工具调用参数错误 → 重试循环 | `fail_retry_loop` | 严格参数校验 + `fs_read` 恒定参数错误 | 同一工具同一参数反复失败，轮次耗尽仍无进展 |
| 长输出 / 上下文膨胀 → Token 飙升 | `fail_token_spike` | `fs_read` 返回约 13 万字符的超大输出 | prompt Token 逐轮近似翻倍，上下文占用率冲破 `num_ctx` |
| 多步依赖中某一步失败 → 级联失败 | `fail_cascade` | `fs_edit` 为根因失败，其后 `fs_grep` / `fs_write` 级联报错 | 下游不再独立报错，全部归因到上游 |
| 无进展循环 / 死锁 | `fail_deadlock` | `fs_write` 恒定「锁被占用，等待超时」 | 读—写来回空转，状态永不推进 |

### 4. 沙盒虚拟文件系统（左下）

初始包含 4 个测试文件：

```
README.md
src/agent.py          ← 故意留了 dispatch() 未定义的缺陷
src/tools.py
tests/test_agent.py
```

- 点文件标签切换，文本框里可直接编辑，修改即时生效；
- 被改动过的文件标签带 `●` 标记，右侧显示「已被修改」；
- 底部「沙盒变更记录」按时间倒序列出 Agent 与你做的每一次 `list / read / write / edit / grep`；
- 「重置为初始 4 个文件」一键还原。

### 5. 推理性能与参数对照看板（右侧第二个标签页）

顶部 6 张 KPI 卡 + 4 张本地 Canvas 图表（零外部依赖，离线可用）：

| 图表 | 内容 |
| --- | --- |
| 首字延迟 TTFT（每轮） | 柱状图 + 平均值虚线 |
| 生成速率 Tokens/s（每轮） | 折线 + 面积 + 均值标线 |
| 上下文占用 | 左侧仪表盘为占用率，右侧堆叠柱为 prompt / completion tokens |
| presence_penalty 对照 | 通过率柱状图 + 平均 TTFT 折线（双 Y 轴） |

鼠标悬停任一图表可查看该轮明细。

**对照实验**：勾选若干 `presence_penalty` 取值，点「运行对照实验」。程序会在一个
**独立的沙盒副本**上依次跑 6 个基准任务（不污染左侧工作区），按「2 轮内是否出现
匹配的函数调用」判定通过，实时刷新进度条、结果表与对照图。可随时中止。

> Mock 模式下通过率由一个确定性的演示模型给出：每个基准任务按序号占据一个分位数，
> `presence_penalty` 越高阈值越低，于是越靠后的任务越先跑偏，通过率随 pp 单调下降且可复现。
> 这只用于离线演示图表形态；切到本机 Ollama 后即为真实测量。

**导出 Markdown 实验报告**：一键生成并下载 `pi-ollama-report-*.md`，内含运行模式、
模型、参数、System Prompt、每轮指标表、对照实验结果、沙盒文件快照与自动生成的观察结论。

### 6. 会话与调试记录导出（输入框下方）

一键把当前调试对话与耗时 / token / 模型元信息导出：

- **导出 .md**：下载 `pi-ollama-session-*.md`，含对话记录、每轮指标、运行记录与 System Prompt；
- **导出 .json**：下载结构化 `pi-ollama-session-*.json`，便于二次分析；
- **复制到剪贴板**：复制与 `.md` 相同的内容（浏览器不支持剪贴板 API 时自动回退）。

### 7. 导出为 MAS 标准轨迹 JSON（看板底部）

把**最近一次已完成**的运行记录转换成 `mas-traj-sandbox` `docs/DATA_CONTRACT.md` §2 定义的轨迹文件
（`mas-trace-*.json`），字段集合与基线样例完全一致，不增删字段：

- **调用关系**：根节点（`orchestrator`，整次运行）→ 轮次节点（`pi_agent_model`，一次模型推理）
  → 工具节点（`sandbox_tool`，一次沙盒工具调用）。
- **时间**：统一 `+08:00` 毫秒精度；区间自底向上收口，保证子节点完全落在父节点内，
  `duration_ms == end_time - start_time`；实测耗时不足 1 ms 的节点补齐为 1 ms（契约不允许零耗时）。
- **状态**：`success` / `error` / `retry` / `cancelled`；同一工具同一参数的重复调用记为 `retry`，
  轮次节点在其任一工具调用失败时记为 `error`。
- **Token**：轮次节点取 `usage`（缺失时按文本长度估算）；工具节点与根节点不消耗模型 Token，记 0。
- **兜底提示**：导出后会在按钮下方列出本次用到的默认值与口径说明（如 Mock 模式 Token 为估算值、
  补齐过多少个 1 ms 节点、`retry_chain` 分组可能不命中等）。

---

## 接口说明

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/` | 静态页面 |
| `GET` | `/api/health` | 网关自检 + Ollama 连通性与已安装模型列表 |
| `POST` | `/api/proxy/ollama/chat/completions` | 转发到 `http://127.0.0.1:11434/v1/chat/completions`，支持 SSE 流式 |
| `GET` | `/api/proxy/ollama/models` | 转发到 `http://127.0.0.1:11434/v1/models` |
| `POST` | `/api/mock/run` | 离线演示用 OpenAI 兼容接口，支持 SSE 流式 |

### 网关的参数校验与默认注入

转发前先做参数校验：`temperature` / `top_p` / `presence_penalty` / `num_ctx` 必须是数字且落在
合法区间内，`messages` 必须是数组，`stream` 必须是布尔值；不合法直接返回 `400` 与中文说明。

校验通过后，只在字段**缺失或类型非法**时注入默认值：

```json
{
  "presence_penalty": 0,
  "num_ctx": 65536,
  "options": { "num_ctx": 65536 }
}
```

前端显式传入的合法数值一律尊重。`options.num_ctx` 是为了真正生效而补的一份：
Ollama 的 OpenAI 兼容层会忽略顶层的 `num_ctx`。

### `/api/mock/run` 的剧本

无状态设计，服务器根据请求里**已完成的工具调用轮数**决定下一步：

| 场景 | 触发方式 | 行为 |
| --- | --- | --- |
| `debug` | 提示词含 修复 / 排查 / 缺陷 等 | list → read agent.py → read tools.py → edit 修复 → 总结 |
| `read` | 提示词含 读取 / 查看 / 分析 等 | 直接读取目标文件 → 总结 |
| `search` | 提示词含 搜索 / 检索 / grep | grep → read 首个命中文件 → 总结 |
| `write` | 提示词含 新建 / 创建 / 写入 | list → write → 总结 |
| `chat` | 其余 | 不调用工具，直接作答 |
| `benchmark` | 前端对照实验显式指定 | 按 `presence_penalty` 决定是否给出正确的工具调用 |
| `fail_retry_loop` | 失败场景预设 | 每一轮都用错误参数名调用 `fs_read`，永不收敛 |
| `fail_token_spike` | 失败场景预设 | 前 3 轮反复读取同一份超大输出，第 4 轮给出长总结 |
| `fail_cascade` | 失败场景预设 | list → read → edit（根因失败）→ grep → write（级联）→ 失败总结 |
| `fail_deadlock` | 失败场景预设 | 在 `fs_read` 与 `fs_write` 之间来回空转，永不推进 |

`debug` 场景是自适应的：它会读取前端传来的虚拟工作区快照，若 `src/agent.py`
里的 `dispatch(call)` 已被修好，就自动改成复核读取而不是重复编辑。

---

## 常见问题

**Q：页面顶部提示 `file://` 打开？**
A：请通过 `server.py` 启动后访问 `http://127.0.0.1:8090/`。

**Q：状态药丸显示「Ollama 离线 · Mock 演练」？**
A：先执行 `ollama serve`；确认 `http://127.0.0.1:11434/v1/models` 能访问。
端口不是 11434 时用 `--ollama` 指定。未启动时页面顶部会出现离线提示条，
可一键进入离线 Mock 演练模式，全部功能仍可演示。

**Q：切到 Ollama 后报 502？**
A：网关连不上本机 Ollama。检查服务是否启动，以及是否被系统代理劫持了 localhost
（网关已用 `ProxyHandler({})` 强制直连）。

**Q：切到 Ollama 后模型不调用工具，只是一通乱说？**
A：说明当前模型不支持 Function Calling。换用支持 tools 的模型
（如 Qwen3 系列），并确认 `num_ctx` 没有超过该模型实际支持的上限。

**Q：端口 8090 被占用？**
A：`python server.py --port 8091`，记得同步改浏览器地址。

**Q：图表不显示？**
A：图表由 `app.js` 内的 Canvas 绘制，不依赖任何 CDN；只有看板标签页处于隐藏状态时才跳过绘制，
切到看板即可看到。

**Q：TTFT 在关闭流式时偏高？**
A：关闭流式后只能拿到完整响应，TTFT 等于整体耗时，属正常现象。
需要真实的首字延迟请保持流式开启。

---

## 测试

```bat
python -m unittest discover -s tests -v
```

`tests/test_studio.py` 覆盖：HTTP 路由与静态资源（含路径穿越防护）、离线 Mock 响应与 SSE、
参数校验与默认注入、favicon、深色模式 CSS 契约（含对比度）、零外部 CDN、
零不安全 HTML 注入、零硬编码绝对路径、index.html 类名契约。

---

## 安全说明

- 网关默认只监听 `127.0.0.1`，不对外网暴露；确需局域网访问再用 `--host 0.0.0.0`。
- 沙盒工具只操作浏览器内存里的虚拟工作区，**不会读写你的真实磁盘**。
- 静态托管做了路径穿越防护，并限制只返回白名单后缀的文件。
- 前端全程用 `createElement` + `textContent` 构建 DOM，不拼接 HTML 字符串，
  模型输出与文件内容都不会被当作可执行标记解析。
- 页面不加载任何外部脚本 / 样式 / 字体，内联 SVG favicon 也不引用任何外部资源。
