# Magpie Gateway Bridge (`magpie-bridge`)

**语言**：[English](./README.md) | 简体中文

一款符合官方规范的 [Google Antigravity](https://antigravity.google) 插件，用于在保持 Antigravity 原生 Google 账号登录且严格遵守服务条款（ToS）的前提下，将外部大模型任务无缝派发至本地 **Magpie** 网关（默认 `http://127.0.0.1:3425`）。内置原生线路协议路由（`/v1/responses`、`/v1/messages`、`/v1/chat/completions`）、支持项目规则继承与代码情报工具的可续跑自主编码子代理、支持阶段依赖调度的 DAG 多 Worker 蜂群引擎、持久化共享 `@mention` 留言板、带冲突检测的独立 Git Worktree 隔离合并机制，以及交互式简体中文 **`Magpie 蜂群看板`** MCP App 界面。

---

## 架构总览

```mermaid
flowchart LR
  subgraph AGY["Google Antigravity（保留原生官方登录）"]
    direction TB
    CHAT["AGY 对话 / 全局侧边栏 / 侧边面板"]
    RULES["rules/AGENTS.md（零回合内联工具 Schema）"]
    DISP["magpie-worker（flash_lite 后台派发代理）"]
    UI["Magpie 蜂群看板（MCP App 交互界面）"]
  end

  subgraph BRIDGE["magpie-bridge_gateway（本地 Stdio MCP 服务）"]
    direction TB
    AGENT["可续跑自主编码代理（项目规则继承 + 代码情报 + 视觉查看）"]
    SWARM["DAG 蜂群引擎（dependsOn 阶段调度 + Author/Verifier 返工闭环）"]
    BOARD["共享 @mention 留言板（#seq 持久化消息日志）"]
    WT["Git Worktree 管理器（分支隔离 + 冲突检测合并）"]
    PROTO["原生线路协议驱动（/v1/responses + /v1/messages + /v1/chat）"]
  end

  subgraph LOCAL["本地 Magpie 网关（http://127.0.0.1:3425）"]
    direction TB
    GUARD["内置 ToS 防护栏（自动拦截 agy/* 上游）"]
  end

  subgraph EXT["外部大模型供应商"]
    direction TB
    CODEX["codex（GPT-6.2 Sol / Astra / Terra）"]
    CPA["cpa（Claude Opus / Sonnet / Fable / Haiku）"]
    AISTUDIO["ai-studio（Gemini Flash / Hydrogen）"]
  end

  CHAT --> RULES
  CHAT --> DISP
  CHAT <--> UI
  RULES --> BRIDGE
  DISP --> BRIDGE
  UI <--> SWARM
  SWARM --> AGENT
  SWARM <--> BOARD
  SWARM <--> WT
  AGENT --> PROTO
  PROTO -->|"仅发送任务提示词、项目规则与工作区切片（不含 AGY 系统提示词）"| GUARD
  GUARD --> CODEX
  GUARD --> CPA
  GUARD --> AISTUDIO
```

---

## 核心特性

### 1. ToS 安全与严格的提示词隔离
- **保留原生 AGY 认证**：Antigravity 始终使用你自己的官方 Google 账号原生登录并正常使用订阅额度，无需在 Magpie 中登录 Antigravity，也绝不劫持或中转 Antigravity 自身流量。
- **内置上游供应商防护栏**：自动过滤并禁止调用任何属于 `agy`、`antigravity`、`google-antigravity` 或 `gemini-cli-agy` 的上游供应商（可通过 `MAGPIE_EXCLUDE_PROVIDERS` 追加屏蔽列表）。
- **严格的提示词边界隔离**：绝不向 Magpie 泄露 Antigravity 的内部系统提示词、技能目录或对话上下文。外部模型仅接收显式传入的任务提示词、项目本地规则、工作区文件切片以及蜂群留言板记录，大幅降低 Token 开销并最大化上游提示词缓存命中率。

### 2. 原生线路协议直连、模型默认参数与标准 `1x` 用量保障
- **自动原生协议路由（`endpoint: "auto"`）**：根据目标模型能力自动匹配最优原生流式协议——对 Codex 系列模型使用 OpenAI `/v1/responses` SSE（在多步工具调用间完整保留加密推理上下文），对 Claude 系列模型使用 Anthropic `/v1/messages` SSE（完整保留思维链签名并自动挂载渐进式提示词缓存断点），其余模型走 `/v1/chat/completions` SSE，并在不支持原生端点时无感自动回退。
- **不篡改推理强度**：在全部三种协议下默认均不主动覆盖推理强度，充分尊重各外部模型自身的原生默认推理行为，仅在你显式指定时才下发。
- **默认标准 `1x` 用量档位**：绝不自动开启高消耗或付费加速档位（`priority` / `ultrafast`）。仅当你显式声明 `serviceTier` 时，才会向下游传递 `service_tier` 字段。

### 3. 全能力对齐的可续跑自主编码子代理（`magpie_agent_task`）
- **工作区项目规则与 Glob 规则自动继承**：自动扫描并继承工作区根目录的 `AGENTS.md`、`GEMINI.md` 以及 `.agents/rules/*.md`——`always_on` 规则固定注入静态系统提示词前缀以命中提示词缓存；带 `globs` 匹配条件的规则则在子代理首次读取、大纲提取或修改匹配文件时按需动态注入一次 `[Activated Project Rule]`。
- **代码情报工具集与编辑后即时语法诊断**：内置优先调用 `ripgrep` 的高速 `search_text`（`rg` → `git grep` → JS 并行回退，支持 `fileGlob`）、多语言符号结构大纲提取 `outline_files`（单次最多提取 15 个文件的函数/类/接口/标题及精确行号范围）、只读安全的 `git_diff`（即使 `allowShell: false` 也可随时检视变更），以及在 `apply_edits`、`edit_file`、`write_file` 写入后立即执行的毫秒级语法自检（`node --check`、`JSON.parse`、`py_compile`），第一时间在工具返回结果中拦截语法错误。
- **循环内多模态视觉检视（`view_image`）**：当目标模型支持视觉输入时，子代理可在工具循环中直接调用 `view_image` 加载 1–4 张工作区图片（`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`），用于核对 UI 截图、架构图或渲染图表。
- **持久化 `agentId` 多轮热续跑与智能上下文压缩**：单回合最高支持 50 步工具调用，每次执行自动将完整上下文持久化至 `${PLUGIN_DATA}/agents/<agentId>.json`，支持通过 `resumeAgentId`（或 CLI `--resume <agentId>`）在原会话上下文上无缝追加后续任务；仅当序列化消息总长度超过 180K 字符且工具消息达到 8 条以上时，才对较早的超长工具输出做滑动摘要压缩，确保常规回合前缀 100% 静态以保护提示词缓存。

### 4. DAG 多阶段蜂群引擎、共享 `@mention` 留言板与独立 Git Worktree
- **拓扑分层 DAG 调度（`magpie_swarm`）**：单次工具调用即可编排 1–8 个外部 Magpie Worker，按 `dependsOn` 依赖自动划分执行阶段，灵活混用不同模型与角色（`author`、`verifier`、`researcher`）。上游全部完成后，下游 Worker 将携带前置产出摘要与留言板上下文自动启动。
- **持久化 Agent 间 `@mention` 留言板**：各 Worker 通过持久化 `#seq` 留言板调用 `board_post`、`board_read` 和 `finish_task` 协同工作，并在多次唤醒间保留热对话上下文——无需冷启动即可实现 `verifier` → `author` 的实时 `fix_request` 打回返工闭环。
- **按 Worker 独立分支隔离与安全合并**：开启 `isolatedWorktree: true` 后，每个可写 Worker 都会在独立临时 Git Worktree（`magpie-swarm/<swarmId>/<worker>`）中并行修改代码，合并前自动检测文件重叠与主工作区脏文件冲突，支持自动合并（`autoMergeWorktrees: true`）、按需合并（`magpie_swarm_control` `action: "merge"` / `--cli swarm-merge`）或在 **`Magpie 蜂群看板`** 中一键合并。

### 5. 交互式简体中文 **`Magpie 蜂群看板`**（MCP App UI）
- **原生 Antigravity 多入口承载**：基于 MCP Apps 标准（`ui://magpie/swarm.html`，`text/html;profile=mcp-app`）构建，**`Magpie 蜂群看板`** 支持在对话流内嵌渲染、从侧边面板 `+` 菜单打开（`aux_pane`），以及从全局左侧导航栏全页启动（`global`）。
- **实时可观测与交互控制**：提供后台状态轮询、DAG 阶段泳道与各 Worker 的 Token / 步数 / 校验状态遥测、可点击并在 Antigravity 侧边面板直接预览的修改文件标签、支持筛选与实时 `@mention` 发信的 `#seq` 留言板时间线、一键 Worktree 合并、停止任务、将总结回传至对话，以及内置的 **`快速启动蜂群`** / **`+ 新建蜂群`** 抽屉表单。

### 6. 低延迟执行管线
- **连接池 Keep-Alive 与流式容错**：采用原生 Node.js `http.Agent` 连接池与 `TCP_NODELAY`、带首字延迟（TTFT）遥测的增量 SSE 流式传输，以及在首字节返回前遇到瞬态 `429`/`5xx` 时的同级路由自动故障转移。
- **多级缓存与文件切片加载**：MCP 启动后在后台静默预热网关连接；`/v1/models` 采用 L1 内存 + 过期异步刷新（SWR）+ L2 磁盘三级缓存；工作区文件支持并发加载与基于 `mtime` 的 LRU 切片缓存；`magpie_council` 采用单次共享上下文预加载以消除重复 I/O。
- **零回合直达路由与极速后台派发**：`rules/AGENTS.md` 内嵌紧凑别名与内联工具 Schema，使 Antigravity 在第 1 回合即可直接调用 `magpie-bridge_gateway` 而无需额外读取说明文件（`/magpie` 命令配置了 `disable-model-invocation: true`）。需要非阻塞后台执行时，内置的 `magpie-worker` 子代理运行在 `flash_lite` 上，实现亚秒级调度派发。

---

## 环境要求

- **Google Antigravity**（桌面端应用、CLI 或 IDE 扩展）
- **Node.js** `>= 20`（运行时零外部 npm 依赖）
- **Git**（可选，供 `git_diff` 工具及 `isolatedWorktree` 隔离模式使用）
- 已启动并运行的本地 **Magpie** 网关（默认地址 `http://127.0.0.1:3425`，API Key 为 `magpie`），且已配置至少一个非 AGY 外部模型供应商

---

## 安装方式

### 方式一：直接从 GitHub 安装（推荐）

```bash
agy plugin install https://github.com/creep-crow/magpie-agy
```

### 方式二：从最新 GitHub Release 压缩包安装

```bash
agy plugin install https://github.com/creep-crow/magpie-agy/releases/latest/download/magpie-bridge.zip
```

### 方式三：本地克隆并执行严格校验

```bash
git clone https://github.com/creep-crow/magpie-agy.git
cd magpie-agy
agy plugin validate --strict .
agy plugin install .
```

---

## 日常使用指南

> **首次使用建议 — 一次性授权 MCP 工具**：建议将 `mcp(magpie-bridge_gateway/*)` 添加到 Antigravity 的工具自动放行规则中，这样后续多阶段蜂群启动、状态轮询、`@mention` 协作指令、子代理多轮续跑与 Worktree 合并即可顺畅完成，无需反复点击确认弹窗。

### 1. 打开 **`Magpie 蜂群看板`**
- 直接点击 Antigravity 左侧全局导航栏中的 **`Magpie 蜂群看板`**，或在右侧面板的 `+` 菜单中打开。
- 也可以在对话中直接说：
  - `打开 Magpie 蜂群看板，查看最近的蜂群任务状态`

### 2. 可续跑自主编码代理与多模态检视（`magpie_agent_task` + `resumeAgentId`）
- **首次编码与测试自愈**：
  - `用 Magpie 的 astra 在当前工作区实现 JWT 刷新令牌轮换逻辑，允许写文件并运行 npm test 自检修复。`
- **基于 `resumeAgentId` 热上下文续跑与图片检视**：
  - `基于刚才返回的 agentId 继续任务（resumeAgentId）：调用 view_image 检查 artifacts/login-preview.png 截图，并补全并发刷新竞态测试。`

### 3. 多阶段 DAG 蜂群 + Verifier 打回返工 + 独立 Git Worktree（`magpie_swarm` 与 `magpie_swarm_control`)
- `用 magpie_swarm 开启隔离 Git Worktree：Phase 0 由 astra（author）重构 src/cache.ts 并跑单测；Phase 1 由 opus（verifier，依赖 author）审查边界条件并在发现问题时 @author 发起 fix_request 返工，全部通过后等我确认再合并 worktree。`
- **实时留言板干预与合并**：
  - `给当前蜂群里的 @author 发一条消息：补充空数组输入测试`
  - `检查冲突并合并本次 Magpie 蜂群的 worktree 修改`

### 4. 多模型并行会审（`magpie_council`）
- `让 Magpie 上的 sol 和 opus 并行审查 src/auth.ts:1-220 的并发与安全隐患，并对比两者建议。`

### 5. 并发批处理与文件切片问答（`magpie_batch` 与 `magpie_ask`）
- **多文件并发批处理**：`用 magpie_batch 并发让 sonnet 总结 docs/api.md、docs/auth.md 和 docs/deploy.md 的核心变更。`
- **单次文件切片精准问答**：`用 Magpie 的 sol 解释 scripts/swarm-engine.mjs:140-260 的 DAG 拓扑分层逻辑。`

### 6. 显式指定推理强度或服务档位
默认保留模型原生推理强度与标准 `1x` 额度，仅在确有需要时显式指定：
- **显式高推理强度**：`用 codex/gpt-6.2-sol（reasoningEffort: high）深度分析这个偶发死锁。`
- **显式高速档位**：`用 astra（serviceTier: priority）快速生成该模块的单元测试草稿。`

### 7. 检查网关健康与可用模型（`/magpie`）
- 在对话中输入 `/magpie`，或直接问：`列出本地 Magpie 网关可用的所有外部模型与健康状态`。

---

## MCP 工具与资源清单（`magpie-bridge_gateway`）

### 模型可见工具（9 个）

| 工具名 | 功能说明 |
| :--- | :--- |
| `magpie_swarm` | 按 DAG 阶段（`dependsOn`）编排 1–8 个外部 Magpie Worker，支持 `author`/`verifier`/`researcher` 角色、原生线路协议、工作区规则继承、持久化 `@mention` 留言板、可选 `isolatedWorktree` 与 `autoMergeWorktrees`、`verifyCommand` 自动校验、`background` 后台运行，以及内嵌/侧边面板渲染 **`Magpie 蜂群看板`**。 |
| `magpie_swarm_control` | 控制持久化蜂群任务：支持 `status`（查状态）、`board`（按 `sinceSeq` 读留言板）、`send`（通过 `@mention` 唤醒 Worker，支持 `message`/`handoff`/`review`/`fix_request`/`system`）、`list`（列举记录）、`stop`（停止运行）与 `merge`（冲突检测并合并 Worktree）。 |
| `open_magpie_swarm` | 打开或聚焦交互式 **`Magpie 蜂群看板`** MCP App 界面（提供 `aux_pane` 侧边面板与 `global` 全局侧边栏入口；`swarmId` 参数可选）。 |
| `magpie_agent_task` | 在指定 `workspaceRoot` 内执行或续跑（`agentId` / `resumeAgentId`，最高 50 步并带智能上下文压缩）单路自主编码/调研子代理，支持自动继承 `AGENTS.md`/`GEMINI.md`/`.agents/rules`、原生 `/v1/responses` 与 `/v1/messages` 连续多轮调用、`rg` 搜索、`outline_files` 大纲提取、`git_diff`、`view_image` 多模态看图、写入后即时语法诊断及 `verifyCommand` 自检修复。 |
| `magpie_ask` | 调用任意 Magpie 模型进行单次或续聊问答，支持并发传入工作区文件切片（`path:start-end`）、图片/音频多模态附件、原生 `endpoint` 协议选择、多轮 `sessionId`、`responseFormat` 及可选 `saveToFile`。 |
| `magpie_batch` | 单次调用并发执行 2–12 个相互独立的提示词或分文件处理任务。 |
| `magpie_council` | 基于同一份预加载共享文件上下文，并行向 2–6 个 Magpie 模型提问，用于交叉评审、方案对比或架构会审。 |
| `magpie_list_models` | 列出所有可用外部模型、供应商、上下文窗口、推理档位、可选服务档位与短别名（0 ms SWR 内存缓存，支持 `refresh` 强制刷新）。 |
| `magpie_config` | 执行网关连通性与 ToS 防护自检（`doctor`）、查看（`status`）或持久化更新非连接类偏好配置（`update`），以及管理多轮会话（`list_sessions`、`clear_session`）与已保存的子代理会话（`list_agents`、`clear_agent`）。网关连接信息（`baseUrl` / `apiKey`）请通过 `--cli config` 或环境变量维护。 |

### MCP App UI 资源与 UI 专属工具（6 个）

- **UI 资源**：`ui://magpie/swarm.html`（MIME 类型 `text/html;profile=mcp-app`，标题：**`Magpie 蜂群看板`**）——单文件自包含 HTML 包，同时驱动对话内嵌、侧边面板（`aux_pane`）和全局侧边栏（`global`）三种视图。
- **UI 专属工具（`visibility: ["app"]`）**：对大模型工具选择隐藏以保持模型上下文整洁，仅供 **`Magpie 蜂群看板`** iframe 内部直接调用：
  - `magpie_ui_list_swarms` —— 获取已记录的蜂群列表与实时网关模型概览。
  - `magpie_ui_get_swarm` —— 轮询指定 `swarmId` 的最新 `SwarmSnapshot` 快照。
  - `magpie_ui_post_message` —— 通过看板输入框发送实时 `@mention` 消息或 `fix_request`。
  - `magpie_ui_stop_swarm` —— 从工具栏一键停止运行中的蜂群。
  - `magpie_ui_merge_worktrees` —— 从看板界面执行带冲突检测的 Worktree 合并。
  - `magpie_ui_start_swarm` —— 从快速启动抽屉表单拉起新的后台 DAG 蜂群任务。

---

## 内置短别名表

| 短别名 | 默认映射目标 | 短别名 | 默认映射目标 |
| :--- | :--- | :--- | :--- |
| `sol` | `auto/gpt-6.2-sol` | `opus` | `cpa/claude-opus-5-5` |
| `astra` | `auto/gpt-6.2-astra` | `sonnet` | `cpa/claude-sonnet-5-5` |
| `terra` | `auto/gpt-6.1-terra` | `haiku` | `cpa/claude-haiku-5-5` |
| `codex-sol` | `codex/gpt-6.2-sol` | `fable` | `cpa/claude-fable-5-2` |
| `codex-astra` | `codex/gpt-6.2-astra` | `flash` | `ai-studio/gemini-4-hydrogen` |
| `codex-terra` | `codex/gpt-6.1-terra` | | |

如需添加或覆盖自定义别名，可通过 `magpie_config`（`action: "update"`, `aliases: { ... }`）持久化保存。

---

## Swarm JSON 配置示例

将以下配置保存为 `swarm-spec.json`，即可启动一个带独立 Git Worktree 隔离和 `author` ↔ `verifier` 自动返工闭环的多阶段 DAG 蜂群任务：

```json
{
  "title": "刷新令牌轮换实现与安全验收",
  "workspaceRoot": ".",
  "allowWrite": true,
  "allowShell": true,
  "isolatedWorktree": true,
  "autoMergeWorktrees": false,
  "verifyCommand": "npm test",
  "maxSteps": 20,
  "workers": [
    {
      "name": "author",
      "role": "author",
      "model": "astra",
      "seedFiles": ["src/auth/token.ts", "tests/auth.test.ts"],
      "task": "在 src/auth/token.ts 中实现刷新令牌轮换逻辑，并在 tests/auth.test.ts 中补全单元测试。测试通过后向 @verifier 发送简明交接说明并调用 finish_task。"
    },
    {
      "name": "verifier",
      "role": "verifier",
      "model": "opus",
      "dependsOn": ["author"],
      "allowWrite": false,
      "allowShell": true,
      "maxWakeups": 4,
      "task": "审查 @author 的改动并运行测试。如发现任何安全隐患或边界缺陷，通过 board_post 向 @author 发送具体的 fix_request 返工请求；确认无误后发布验收结论并调用 finish_task。"
    }
  ]
}
```

通过终端直接启动（附加 `--background` 可立即返回 `swarmId` 并在后台执行）：

```bash
node ./scripts/mcp-server.mjs --cli swarm --spec ./swarm-spec.json
```

---

## CLI 全命令参考（`--cli`）

`scripts/mcp-server.mjs` 同时支持独立的命令行模式，便于在终端脚本、CI 流水线或非 MCP 环境下直接调用。所有子命令均支持 `--help`（`-h`）查看参数说明、`--json` 在 stdout 输出结构化 JSON，以及使用 `--` 传递以 `-` 开头的位置参数：

```bash
# 1. 检测网关连通性、延迟及 ToS 防护栏状态（网关不可达时退出码为 1；支持 --json）
node ./scripts/mcp-server.mjs --cli doctor
node ./scripts/mcp-server.mjs --cli doctor --json

# 2. 列出可用外部模型（支持 --provider、--search、--refresh）
node ./scripts/mcp-server.mjs --cli models --provider codex --refresh

# 3. 单次问答与文件切片（支持 --effort、--tier、--cwd、--session、--out、--prompt-file）
node ./scripts/mcp-server.mjs --cli ask --model sol --file plugin.json "总结该插件清单的核心配置"

# 4. 多模型并行会审同一组共享文件
node ./scripts/mcp-server.mjs --cli council --models sol,opus --file README.zh-CN.md "审查文档清晰度与准确性"

# 5. 可续跑自主编码代理（自动保存并返回 agentId，支持 --resume、--endpoint、--max-steps）
node ./scripts/mcp-server.mjs --cli agent --model astra --cwd . --seed src/app.ts --write --shell --verify "npm test" --prompt-file task.txt
node ./scripts/mcp-server.mjs --cli agent --resume <agentId> "补充空负载边界条件的单元测试"
node ./scripts/mcp-server.mjs --cli agent-list

# 6. 从 JSON 规格文件启动 DAG 蜂群（追加 --background 启用异步后台运行）
node ./scripts/mcp-server.mjs --cli swarm --spec ./swarm-spec.json --background

# 7. 查看所有已持久化的蜂群任务列表
node ./scripts/mcp-server.mjs --cli swarm-list

# 8. 查询蜂群实时状态或读取留言板消息（支持 --board 与 --since <seq>）
node ./scripts/mcp-server.mjs --cli swarm-status --id <swarmId>
node ./scripts/mcp-server.mjs --cli swarm-status --id <swarmId> --board --since 0

# 9. 向指定 Worker 发送 @mention 消息并将其唤醒（--kind: message|fix_request|review|handoff|system）
node ./scripts/mcp-server.mjs --cli swarm-send --id <swarmId> --to @author --kind fix_request "补充空输入边界测试"

# 10. 停止正在运行的蜂群任务
node ./scripts/mcp-server.mjs --cli swarm-stop --id <swarmId>

# 11. 对已完成的隔离 Git Worktree 执行冲突检测并合并
node ./scripts/mcp-server.mjs --cli swarm-merge --id <swarmId>

# 12. 查看或持久化修改网关配置及管理已保存子代理会话
node ./scripts/mcp-server.mjs --cli config
node ./scripts/mcp-server.mjs --cli config --list-agents
node ./scripts/mcp-server.mjs --cli config --clear-agent <agentId>
node ./scripts/mcp-server.mjs --cli config --url http://127.0.0.1:3425 --key magpie --default-model auto/gpt-6.2-sol --default-effort default
```

---

## 配置优先级

配置按以下顺序依次解析（排在前面的优先级更高）：

1. **单次调用参数 / CLI 选项**（`model`、`endpoint`、`reasoningEffort`、`serviceTier`、`workspaceRoot` 等）
2. **环境变量**
   - `MAGPIE_BASE_URL` —— 网关地址（默认：`http://127.0.0.1:3425`；连接远程非回环网关时还需配置 `MAGPIE_ALLOWED_HOSTS`）
   - `MAGPIE_API_KEY` —— 网关 API Key（回环主机默认：`magpie`；与 `MAGPIE_BASE_URL` 或默认回环来源绑定，不跨源发送）
   - `MAGPIE_ALLOWED_HOSTS` —— 连接远程网关时必须显式配置的非回环主机白名单（逗号分隔，支持 `host` 或 `host:port`；默认仅放行 `127.0.0.1`、`::1`、`localhost`，忽略通配符 `*`）
   - `MAGPIE_DEFAULT_MODEL` —— 未指定模型时的默认回退目标（默认：`auto/gpt-6.2-sol`）
   - `MAGPIE_DEFAULT_EFFORT` —— 可选全局默认推理强度覆盖（默认：不设置，沿用模型原生默认值）
   - `MAGPIE_TIMEOUT_MS` —— 请求超时时间，单位毫秒（范围 `5000`–`600000`，默认：`180000`）
   - `MAGPIE_EXCLUDE_PROVIDERS` —— 额外屏蔽的上游供应商 ID 列表（逗号分隔）
   - `MAGPIE_SWARM_UI_HTML` —— 开发调试 MCP App UI 时指定的本地自定义 HTML 文件路径
   - `MAGPIE_BRIDGE_DATA_DIR` —— 当未设置 `PLUGIN_DATA` 时的自定义数据目录路径
3. **持久化插件配置**（`${PLUGIN_DATA}/config.json`，回退路径 `~/.gemini/cache/magpie-bridge/config.json`）
   - 跨插件版本升级保留。默认模型、推理强度、超时、自定义别名等偏好可通过 `magpie_config`（`action: "update"`）或 `--cli config` 修改；网关连接信息（`baseUrl` 与 `apiKey`）仅支持通过 `--cli config`（`--url` / `--key`）或环境变量（`MAGPIE_BASE_URL` / `MAGPIE_API_KEY`）维护。
   - 所有运行时状态统一收纳在 `${PLUGIN_DATA}/` 目录下：
     - `config.json` —— 已保存的网关 URL、API Key、默认模型及自定义别名
     - `models-cache.json` —— `/v1/models` 的 L2 磁盘缓存
     - `sessions/` —— `magpie_ask` 多轮对话历史记录
     - `agents/` —— `magpie_agent_task` 可续跑子代理会话快照（`resumeAgentId`）
     - `swarms/` —— 持久化的 DAG 蜂群状态快照与 `#seq` 留言板日志
     - `worktrees/` —— `isolatedWorktree` 模式下为各 Worker 创建的临时 Git Worktree
4. **内置默认值**（`http://127.0.0.1:3425`、API Key `magpie`、默认模型 `auto/gpt-6.2-sol`、`endpoint: "auto"`、原生推理强度、标准 `1x` 档位）

---

## 重建 MCP App UI

仓库中已附带预构建完成的 `assets/swarm-ui.html`，开箱即用。如需二次定制或重新打包 **`Magpie 蜂群看板`**：

```bash
# 可复现的源码外单文件构建（复用 os.tmpdir() 中的临时构建缓存）
node ./scripts/build-ui.mjs

# 清空临时构建缓存并从头完整重建
node ./scripts/build-ui.mjs --clean
```

`build-ui.mjs` 会在独立的系统临时目录（`os.tmpdir()/magpie-agy-ui-build`）中安装 `@modelcontextprotocol/ext-apps` 与 `esbuild`，并将单文件产物直接输出到 `assets/swarm-ui.html`，从而保持插件仓库内完全不含 `node_modules` 和 `package.json`。调试 UI 时可设置 `MAGPIE_SWARM_UI_HTML` 指向测试 HTML 文件以快速预览。

---

## 目录结构

```text
.
├── plugin.json                # Antigravity 插件清单
├── mcp_config.json            # 本地 Stdio MCP 服务配置（magpie-bridge_gateway）
├── LICENSE                    # MIT 开源许可证
├── README.md                  # 英文产品文档
├── README.zh-CN.md            # 简体中文产品文档
├── assets/
│   ├── logo.svg               # 插件图标
│   └── swarm-ui.html          # 预构建单文件 MCP App UI（Magpie 蜂群看板）
├── rules/
│   └── AGENTS.md              # 常驻静默路由规则、别名映射与内联工具 Schema
├── skills/
│   └── magpie/
│       └── SKILL.md           # 手动触发的 /magpie 斜杠命令（disable-model-invocation: true）
├── agents/
│   └── magpie-worker.md       # 基于 flash_lite 的后台派发子代理
└── scripts/
    ├── mcp-server.mjs         # 双模 Stdio MCP 服务、MCP App 资源与 --cli 入口
    ├── cli.mjs                # 声明式独立 --cli 参数解析、帮助渲染与 --json 输出模块
    ├── swarm-engine.mjs       # 持久化 DAG 调度与 @mention 留言板核心引擎
    ├── worktree-manager.mjs   # 独立 Git Worktree 创建、冲突检测与安全合并
    ├── swarm-runner.mjs       # [已弃用] 兼容封装层（底层由 swarm-engine.mjs 驱动）
    ├── swarm-runner.test.mjs  # swarm-runner.mjs 兼容入口导出与返回结构的离线单元测试
    ├── agent-loop.mjs         # 可续跑自主编码循环、多模态看图与智能上下文压缩
    ├── workspace-rules.mjs    # 工作区 AGENTS.md / GEMINI.md 与 glob 规则加载器
    ├── code-intel.mjs         # Ripgrep 搜索、多语言符号大纲、git_diff 与即时语法自检
    ├── native-protocols.mjs   # OpenAI /v1/responses 与 Anthropic /v1/messages 原生流驱动
    ├── magpie-client.mjs      # 原生协议自动路由、SWR/磁盘模型缓存及 ask/batch/council
    ├── context-loader.mjs     # 并发文件/多模态加载与 mtime LRU 切片缓存
    ├── http-transport.mjs     # 连接池 Keep-Alive TCP_NODELAY 与带容错的 SSE 传输层
    ├── config.mjs             # 配置优先级解析、持久化存储与 ToS 防护栏
    ├── build-ui.mjs           # 源码外可复现单文件 UI 打包脚本
    └── self-test.mjs          # 端到端自动化验证套件
```

> **弃用提示（`scripts/swarm-runner.mjs`）**：`scripts/swarm-runner.mjs` 目前仅作为薄兼容封装保留并已**标注弃用**（计划在后续破坏性变更版本中移除）。仓库内部已直接使用 `scripts/swarm-engine.mjs`，外部调用方请尽快从 `runMagpieSwarm` 迁移至 `startMagpieSwarm`：
>
> ```js
> // 迁移前（已弃用）
> import { runMagpieSwarm } from "./scripts/swarm-runner.mjs";
> const { swarmId, results, succeeded, totalWorkers } = await runMagpieSwarm(params);
>
> // 迁移后（推荐）
> import { startMagpieSwarm } from "./scripts/swarm-engine.mjs";
> const { swarmId, snapshot, timedOutWaiting } = await startMagpieSwarm({
>   ...params,
>   background: false
> });
> const succeeded = (snapshot.workers || []).filter((w) => w.status === "done").length;
> ```

---

## 校验与自测

```bash
# Antigravity 插件严格规范校验（0 错误、0 警告）
agy plugin validate --strict .

# 重建并验证单文件 MCP App UI 产物
node ./scripts/build-ui.mjs

# 运行 swarm-runner.mjs 兼容入口离线单元测试
node --test ./scripts/swarm-runner.test.mjs

# 运行端到端验证套件（原生协议、规则继承、代码情报、多模态看图、多轮续跑、DAG 与 Worktree）
node ./scripts/self-test.mjs
```

---

## 开源许可

[MIT](./LICENSE)
