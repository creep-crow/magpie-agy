# Magpie Gateway Bridge (`magpie-bridge`)

**Language**: English | [简体中文](./README.zh-CN.md)

An official-spec [Google Antigravity](https://antigravity.google) plugin that connects Antigravity to external LLM providers hosted on a local **Magpie** gateway (default `http://127.0.0.1:3425`). It delivers a DAG multi-worker Swarm engine with a shared `@mention` message board, isolated Git worktrees with conflict-checked merging, an interactive Simplified Chinese **`Magpie 蜂群看板`** MCP App UI, and low-latency streaming—while keeping your native Antigravity subscription login untouched and ToS-compliant.

> **中文简介**：本插件让 Google Antigravity（AGY）在保持官方账号原生登录、完整使用 AGY 原生订阅模型的前提下，无缝将单次问答、多文件并发批处理、多模型并行会审、单路自主编码，以及支持 DAG 阶段依赖编排、Worker 间 `@mention` 实时协作返工、Git Worktree 隔离合并与交互式中文 **`Magpie 蜂群看板`** 的多路外部模型蜂群任务，直接派发给本地 Magpie 网关接入的第三方供应商模型（如 `codex`、`cpa`、`ai-studio` 等）。

---

## Architecture

```mermaid
flowchart LR
  subgraph AGY["Google Antigravity (Native Auth Preserved)"]
    direction TB
    CHAT["AGY Chat / Sidebar / Side Pane"]
    RULES["rules/AGENTS.md (Zero-Turn Inline Schemas)"]
    DISP["magpie-worker (flash_lite Background Dispatcher)"]
    UI["Magpie 蜂群看板 (MCP App UI)"]
  end

  subgraph BRIDGE["magpie-bridge_gateway (Local Stdio MCP Server)"]
    direction TB
    SWARM["DAG Swarm Engine (dependsOn + Author/Verifier Rework)"]
    BOARD["Shared @mention Board (#seq Persisted State)"]
    WT["Git Worktree Manager (Isolation + Conflict-Checked Merge)"]
    PIPE["Keep-Alive TCP_NODELAY SSE + SWR/Disk + mtime LRU Cache"]
  end

  subgraph LOCAL["Local Magpie Gateway (http://127.0.0.1:3425)"]
    direction TB
    GUARD["Built-In ToS Guardrail (Blocks agy/* Upstreams)"]
  end

  subgraph EXT["External LLM Providers"]
    direction TB
    CODEX["codex (GPT-6.2 Sol / Astra / Terra)"]
    CPA["cpa (Claude Opus / Sonnet / Fable / Haiku)"]
    AISTUDIO["ai-studio (Gemini Flash / Hydrogen)"]
  end

  CHAT --> RULES
  CHAT --> DISP
  CHAT <--> UI
  RULES --> BRIDGE
  DISP --> BRIDGE
  UI <--> SWARM
  SWARM <--> BOARD
  SWARM <--> WT
  SWARM --> PIPE
  PIPE -->|"Task Prompt + Workspace Slices Only (No AGY System Prompt)"| GUARD
  GUARD --> CODEX
  GUARD --> CPA
  GUARD --> AISTUDIO
```

---

## Key Features

### 1. ToS-Safe & Clean Prompt Boundary
- **Native AGY Authentication Preserved**: Antigravity stays signed in natively to Google; you never sign into Antigravity inside Magpie or reroute Antigravity's own traffic.
- **Built-In Upstream Guardrail**: Automatically filters and blocks any upstream provider belonging to `agy`, `antigravity`, `google-antigravity`, or `gemini-cli-agy` (extensible via `MAGPIE_EXCLUDE_PROVIDERS`).
- **Strict Prompt Isolation**: Antigravity's internal system prompt, skills catalog, and chat history are never sent to Magpie. External models receive only the explicit task prompt, workspace file slices, and swarm board transcript—reducing token overhead and maximizing upstream prompt cache hits.

### 2. Native Model Defaults & Standard `1x` Usage Tier
- **Unaltered Reasoning Effort**: Leaves `reasoning_effort` unset by default, respecting each external model's native reasoning behavior unless explicitly requested.
- **Standard `1x` Usage Tier by Default**: Never auto-enables paid or high-quota fast tiers (`priority` / `ultrafast`). `service_tier` is sent only when you explicitly specify it.

### 3. DAG Swarm Engine, Shared `@mention` Board & Rework Loops
- **Topological DAG Phases (`magpie_swarm`)**: Orchestrate 1–8 external Magpie workers across dependency phases (`dependsOn`), mixing models and roles (`author`, `verifier`, `researcher`) in a single tool call. Downstream workers launch automatically with upstream summaries and board context once all dependencies complete.
- **Persistent Inter-Agent `@mention` Board**: Workers collaborate through a persisted `#seq` message board using `board_post`, `board_read`, and `finish_task` while retaining warm conversation histories across wakeups—enabling live `verifier` → `author` `fix_request` rework loops without cold restarts.
- **Autonomous Coding Agent (`magpie_agent_task`)**: Run a focused multi-step coding or investigation loop on any tool-capable Magpie model with `read_files_batch`, `search_text`, atomic `apply_edits`, `write_file`, workspace-confined `run_command`, and `verifyCommand` self-healing.

### 4. Isolated Git Worktrees & Safe Merge
- **Per-Worker Branch Isolation**: Set `isolatedWorktree: true` to run writable workers in dedicated temporary Git worktrees (`magpie-swarm/<swarmId>/<worker>`) stored under `${PLUGIN_DATA}/worktrees/`, leaving your active working directory clean during parallel edits.
- **Conflict-Checked Merging**: Automatically detects overlapping file modifications across workers before touching the main workspace. Merge conflict-free changes automatically (`autoMergeWorktrees: true`), on demand via `magpie_swarm_control` (`action: "merge"`), via `--cli swarm-merge`, or with one click in **`Magpie 蜂群看板`**.

### 5. Interactive Simplified Chinese **`Magpie 蜂群看板`** MCP App UI
- **Native Antigravity Surfaces**: Built on the MCP Apps standard (`ui://magpie/swarm.html`, `text/html;profile=mcp-app`), **`Magpie 蜂群看板`** renders inline in chat, opens from the side pane `+` menu (`aux_pane`), and launches full-page from the global sidebar (`global`).
- **Live Observability & Control**: Real-time background status polling, DAG phase lanes with per-worker token/step/verification telemetry, clickable modified-file preview chips that open files directly in the Antigravity side pane, filterable `#seq` board feed with live `@mention` composer, one-click worktree merge, stop control, summary export to chat, and a built-in Quick Launch (`快速启动蜂群` / `+ 新建蜂群`) drawer.

### 6. Low-Latency Execution Pipeline
- **Pooled Keep-Alive SSE Transport**: Native Node.js `http.Agent` connection pooling with `TCP_NODELAY`, incremental SSE streaming with TTFT telemetry, and automatic pre-first-byte sibling route failover on transient `429`/`5xx` responses.
- **Multi-Tier Caching & File Slicing**: Silent background gateway pre-warming on MCP startup; L1 memory, Stale-While-Revalidate (SWR), and L2 disk caching for `/v1/models`; concurrent workspace file loading with an `mtime`-keyed LRU slice cache; and single-pass shared context preloading for `magpie_council`.
- **Zero-Turn Routing & Fast Background Dispatch**: `rules/AGENTS.md` embeds compact aliases and inline tool schemas so Antigravity invokes `magpie-bridge_gateway` directly on Turn 1 without extra file reads (`/magpie` uses `disable-model-invocation: true`). For non-blocking background runs, the bundled `magpie-worker` subagent runs on `flash_lite` for sub-second dispatch.

---

## Prerequisites

- **Google Antigravity** (Desktop App, CLI, or IDE extension)
- **Node.js** `>= 20` (zero external runtime npm dependencies)
- **Git** (optional; required only when using `isolatedWorktree` mode)
- A running local **Magpie** gateway (default `http://127.0.0.1:3425`, API key `magpie`) with one or more non-AGY external providers configured

---

## Installation

### Option 1: Install Directly from GitHub (Recommended)

```bash
agy plugin install https://github.com/creep-crow/magpie-agy
```

### Option 2: Install from the Latest GitHub Release Archive

```bash
agy plugin install https://github.com/creep-crow/magpie-agy/releases/latest/download/magpie-bridge.zip
```

### Option 3: Local Clone & Strict Validation

```bash
git clone https://github.com/creep-crow/magpie-agy.git
cd magpie-agy
agy plugin validate --strict .
agy plugin install .
```

---

## Everyday Usage Guide

> **Tip — One-Time MCP Permission Grant**: Add `mcp(magpie-bridge_gateway/*)` to your Antigravity tool allowlist / auto-approve rules once so multi-step Swarm launches, status polling, `@mention` messages, and worktree merges execute smoothly without repetitive confirmation prompts.

### 1. Open **`Magpie 蜂群看板`** (Swarm Board UI)
- Click **`Magpie 蜂群看板`** in Antigravity's left global sidebar or the side pane `+` menu.
- Or ask directly in chat:
  - **中文**：`打开 Magpie 蜂群看板，查看最近的蜂群任务状态`
  - **English**: `Open the Magpie Swarm Board UI and show recent swarm runs.`

### 2. Single Autonomous Coding Agent (`magpie_agent_task`)
- **中文**：`用 Magpie 的 astra 在当前工作区实现 JWT 刷新令牌轮换逻辑，允许写文件并运行 npm test 自检修复。`
- **English**: `Use Magpie astra as an autonomous coding agent in this workspace to implement JWT refresh-token rotation with write access and verify using "npm test".`

### 3. Multi-Phase DAG Swarm + Verifier Rework Loop + Isolated Worktrees (`magpie_swarm` & `magpie_swarm_control`)
- **中文**：`用 magpie_swarm 开启隔离 Git Worktree：Phase 0 由 astra（author）重构 src/cache.ts 并跑单测；Phase 1 由 opus（verifier，依赖 author）审查边界条件并在发现问题时 @author 发起 fix_request 返工，全部通过后等我确认再合并 worktree。`
- **English**: `Launch a magpie_swarm with isolated Git worktrees: Phase 0 author (astra) refactors src/cache.ts and runs unit tests; Phase 1 verifier (opus, dependsOn author) reviews edge cases and @mentions @author with fix_request on any defect.`
- **Live board follow-ups / 实时干预与合并**：
  - **中文**：`给当前蜂群里的 @author 发一条消息：补充空数组输入测试` / `检查冲突并合并本次 Magpie 蜂群的 worktree 修改`
  - **English**: `Send a message to @author in the active swarm to add an empty-array edge-case test.` / `Merge the completed worktrees for the latest Magpie swarm.`

### 4. Multi-Model Council (`magpie_council`)
- **中文**：`让 Magpie 上的 sol 和 opus 并行审查 src/auth.ts:1-220 的并发与安全隐患，并对比两者建议。`
- **English**: `Run a Magpie council with sol and opus over src/auth.ts:1-220 to compare concurrency and security findings.`

### 5. Concurrent Batch & File-Slice Query (`magpie_batch` & `magpie_ask`)
- **中文**：`用 magpie_batch 并发让 sonnet 总结 docs/api.md、docs/auth.md 和 docs/deploy.md 的核心变更。`
- **English**: `Use magpie_batch with sonnet to concurrently summarize docs/api.md, docs/auth.md, and docs/deploy.md.`
- **中文（单次文件切片问答）**：`用 Magpie 的 sol 解释 scripts/swarm-engine.mjs:140-260 的 DAG 拓扑分层逻辑。`
- **English (single slice query)**: `Ask Magpie sol to explain the DAG topological phasing in scripts/swarm-engine.mjs:140-260.`

### 6. Explicit Effort or Service Tier Override
By default, native model reasoning effort and standard `1x` quota are preserved. Override explicitly only when needed:
- **中文**：`用 codex/gpt-6.2-sol（reasoningEffort: high）深度分析这个偶发死锁。`
- **English**: `Analyze this intermittent deadlock with codex/gpt-6.2-sol at reasoningEffort: "high".`
- **中文（显式 Fast 档位）**：`用 astra（serviceTier: priority）快速生成该模块的单元测试草稿。`

### 7. Inspect Gateway & Models (`/magpie`)
- Type `/magpie` in chat, or ask `列出本地 Magpie 网关可用的所有外部模型与健康状态`.

---

## MCP Tools & Resources (`magpie-bridge_gateway`)

### Model-Visible Tools (9)

| Tool | Purpose |
| :--- | :--- |
| `magpie_swarm` | Orchestrate 1–8 external Magpie workers in DAG phases (`dependsOn`) with `author`/`verifier`/`researcher` roles, persistent `@mention` board, optional `isolatedWorktree` + `autoMergeWorktrees`, `verifyCommand`, `background` execution, and inline/pane **`Magpie 蜂群看板`** rendering. |
| `magpie_swarm_control` | Control persistent swarms: `status`, `board` (`sinceSeq`), `send` (`@mention` wakeup with `message`/`handoff`/`review`/`fix_request`/`system`), `list`, `stop`, and `merge` (conflict-checked worktree merge). |
| `open_magpie_swarm` | Open or focus the interactive **`Magpie 蜂群看板`** MCP App UI (`aux_pane` and `global` sidebar entrypoints; `swarmId` optional). |
| `magpie_agent_task` | Run a single autonomous multi-step coding or research loop on a Magpie model inside `workspaceRoot` with `seedFiles`, `allowWrite`, `allowShell`, and `verifyCommand` self-healing. |
| `magpie_ask` | Query any Magpie model with concurrent workspace `files` slices (`path:start-end`), image/audio attachments, multi-turn `sessionId`, `responseFormat`, and optional `saveToFile`. |
| `magpie_batch` | Execute 2–12 independent prompts or per-file tasks concurrently in a single call. |
| `magpie_council` | Query 2–6 Magpie models in parallel over shared preloaded files for cross-review or architecture comparison. |
| `magpie_list_models` | List available external models, providers, context windows, reasoning levels, optional service tiers, and aliases (0 ms SWR cache, optional `refresh`). |
| `magpie_config` | Run gateway health & ToS guardrail checks (`doctor`), inspect (`status`) or persist configuration (`update`), and manage multi-turn sessions (`list_sessions`, `clear_session`). |

### MCP App UI Resource & App-Only Tools (6)

- **Resource**: `ui://magpie/swarm.html` (`text/html;profile=mcp-app`, title: **`Magpie 蜂群看板`**) — self-contained single-file HTML bundle powering the inline, `aux_pane`, and `global` sidebar views.
- **App-Only Tools (`visibility: ["app"]`)**: Hidden from LLM tool selection to keep model context clean and invoked exclusively by the **`Magpie 蜂群看板`** iframe:
  - `magpie_ui_list_swarms` — Fetch recorded swarms and live gateway model summary.
  - `magpie_ui_get_swarm` — Poll the latest `SwarmSnapshot` for a specific `swarmId`.
  - `magpie_ui_post_message` — Post a live `@mention` message or `fix_request` from the UI composer.
  - `magpie_ui_stop_swarm` — Stop a running swarm from the toolbar.
  - `magpie_ui_merge_worktrees` — Execute conflict-checked worktree merging from the UI.
  - `magpie_ui_start_swarm` — Launch a new background DAG swarm from the Quick Launch form.

---

## Built-In Short Aliases

| Alias | Default Target | Alias | Default Target |
| :--- | :--- | :--- | :--- |
| `sol` | `auto/gpt-6.2-sol` | `opus` | `cpa/claude-opus-5-5` |
| `astra` | `auto/gpt-6.2-astra` | `sonnet` | `cpa/claude-sonnet-5-5` |
| `terra` | `auto/gpt-6.1-terra` | `haiku` | `cpa/claude-haiku-5-5` |
| `codex-sol` | `codex/gpt-6.2-sol` | `fable` | `cpa/claude-fable-5-2` |
| `codex-astra` | `codex/gpt-6.2-astra` | `flash` | `ai-studio/gemini-4-hydrogen` |
| `codex-terra` | `codex/gpt-6.1-terra` | | |

Custom aliases can be added or overridden persistently via `magpie_config` (`action: "update"`, `aliases: { ... }`).

---

## Swarm JSON Spec Example

Save a spec file such as `swarm-spec.json` to launch a multi-phase DAG swarm with isolated Git worktrees and an automated `author` ↔ `verifier` rework loop:

```json
{
  "title": "Auth Refresh Token Implementation & Verification",
  "workspaceRoot": ".",
  "allowWrite": true,
  "allowShell": true,
  "isolatedWorktree": true,
  "autoMergeWorktrees": false,
  "verifyCommand": "npm test",
  "maxSteps": 16,
  "workers": [
    {
      "name": "author",
      "role": "author",
      "model": "astra",
      "seedFiles": ["src/auth/token.ts", "tests/auth.test.ts"],
      "task": "Implement rotating refresh tokens in src/auth/token.ts with unit tests in tests/auth.test.ts. When tests pass, post a concise handoff to @verifier and call finish_task."
    },
    {
      "name": "verifier",
      "role": "verifier",
      "model": "opus",
      "dependsOn": ["author"],
      "allowWrite": false,
      "allowShell": true,
      "maxWakeups": 4,
      "task": "Review @author's diff and run tests. If any security or edge-case defect exists, send a concrete fix_request to @author via board_post. Once verified clean, post approval and call finish_task."
    }
  ]
}
```

Launch from the terminal (add `--background` to return immediately with the `swarmId`):

```bash
node ./scripts/mcp-server.mjs --cli swarm --spec ./swarm-spec.json
```

---

## CLI Reference (`--cli`)

`scripts/mcp-server.mjs` also serves as a standalone CLI for shell workflows, CI scripts, and non-MCP environments:

```bash
# 1. Gateway connectivity, latency, and ToS guardrail check
node ./scripts/mcp-server.mjs --cli doctor

# 2. List external models (supports --provider, --search, --refresh)
node ./scripts/mcp-server.mjs --cli models --provider codex --refresh

# 3. Single prompt with file slices (optional --effort, --tier, --cwd, --session, --out, --prompt-file)
node ./scripts/mcp-server.mjs --cli ask --model sol --file plugin.json "Summarize this manifest"

# 4. Multi-model council over shared files
node ./scripts/mcp-server.mjs --cli council --models sol,opus --file README.md "Review clarity and accuracy"

# 5. Autonomous coding agent with workspace edits & verification command
node ./scripts/mcp-server.mjs --cli agent --model astra --cwd . --seed src/app.ts --write --shell --verify "npm test" --prompt-file task.txt

# 6. Launch a DAG swarm from JSON spec (add --background for async execution)
node ./scripts/mcp-server.mjs --cli swarm --spec ./swarm-spec.json --background

# 7. List all persisted swarms
node ./scripts/mcp-server.mjs --cli swarm-list

# 8. Inspect swarm status or read board messages (supports --board and --since <seq>)
node ./scripts/mcp-server.mjs --cli swarm-status --id <swarmId>
node ./scripts/mcp-server.mjs --cli swarm-status --id <swarmId> --board --since 0

# 9. Post an @mention message to wake a worker (--kind: message|fix_request|review|handoff|system)
node ./scripts/mcp-server.mjs --cli swarm-send --id <swarmId> --to @author --kind fix_request "Add edge-case test"

# 10. Stop a running swarm
node ./scripts/mcp-server.mjs --cli swarm-stop --id <swarmId>

# 11. Merge completed isolated git worktrees (with conflict checks)
node ./scripts/mcp-server.mjs --cli swarm-merge --id <swarmId>

# 12. View or persist gateway configuration
node ./scripts/mcp-server.mjs --cli config
node ./scripts/mcp-server.mjs --cli config --url http://127.0.0.1:3425 --key magpie --default-model auto/gpt-6.2-sol --default-effort default
```

---

## Configuration Priority

Settings are resolved in the following order (highest priority first):

1. **Per-Call Arguments / CLI Flags** (`model`, `reasoningEffort`, `serviceTier`, `workspaceRoot`, etc.)
2. **Environment Variables**
   - `MAGPIE_BASE_URL` — Gateway base URL (default: `http://127.0.0.1:3425`)
   - `MAGPIE_API_KEY` — Gateway API key (default: `magpie`)
   - `MAGPIE_DEFAULT_MODEL` — Fallback model ID when omitted (default: `auto/gpt-6.2-sol`)
   - `MAGPIE_DEFAULT_EFFORT` — Optional global reasoning effort override (default: unset / model native default)
   - `MAGPIE_TIMEOUT_MS` — Request timeout in milliseconds (`5000`–`600000`, default: `180000`)
   - `MAGPIE_EXCLUDE_PROVIDERS` — Extra comma-separated upstream provider IDs to block
   - `MAGPIE_SWARM_UI_HTML` — Custom HTML path for live MCP App UI development overrides
   - `MAGPIE_BRIDGE_DATA_DIR` — Custom data directory override when `PLUGIN_DATA` is unset
3. **Persistent Plugin Config** (`${PLUGIN_DATA}/config.json`, fallback `~/.gemini/cache/magpie-bridge/config.json`)
   - Survives plugin upgrades and can be updated via `magpie_config` (`action: "update"`) or `--cli config`.
   - Persistent runtime state is stored cleanly under `${PLUGIN_DATA}/`:
     - `config.json` — Saved gateway URL, API key, default model, and custom aliases
     - `models-cache.json` — L2 disk cache for `/v1/models`
     - `sessions/` — Multi-turn `magpie_ask` conversation histories
     - `swarms/` — Persisted DAG swarm snapshots and `#seq` board logs
     - `worktrees/` — Temporary per-worker Git worktrees for `isolatedWorktree` runs
4. **Built-In Defaults** (`http://127.0.0.1:3425`, API key `magpie`, model `auto/gpt-6.2-sol`, native reasoning effort, standard `1x` tier)

---

## Rebuilding the MCP App UI

The bundled UI at `assets/swarm-ui.html` is pre-built and ready out of the box. To customize or rebuild **`Magpie 蜂群看板`**:

```bash
# Reproducible out-of-tree single-file build (reuses temp cache in os.tmpdir())
node ./scripts/build-ui.mjs

# Clean temp cache and rebuild from scratch
node ./scripts/build-ui.mjs --clean
```

`build-ui.mjs` installs `@modelcontextprotocol/ext-apps` and `esbuild` inside an isolated temporary directory (`os.tmpdir()/magpie-agy-ui-build`) and outputs the single-file bundle directly to `assets/swarm-ui.html`, keeping the plugin repository completely free of `node_modules` and `package.json`. During UI iteration, set `MAGPIE_SWARM_UI_HTML` to test an alternate HTML file without restarting your workflow.

---

## Repository Layout

```text
.
├── plugin.json                # Antigravity plugin manifest
├── mcp_config.json            # Local stdio MCP server definition (magpie-bridge_gateway)
├── LICENSE                    # MIT License
├── README.md                  # English documentation
├── README.zh-CN.md            # Simplified Chinese documentation (简体中文文档)
├── assets/
│   ├── logo.svg               # Plugin icon
│   └── swarm-ui.html          # Pre-built single-file MCP App UI (Magpie 蜂群看板)
├── rules/
│   └── AGENTS.md              # Always-on silent routing rules, aliases & inline schemas
├── skills/
│   └── magpie/
│       └── SKILL.md           # Manual /magpie slash command (disable-model-invocation: true)
├── agents/
│   └── magpie-worker.md       # flash_lite background dispatcher subagent
└── scripts/
    ├── mcp-server.mjs         # Dual-mode stdio MCP server, MCP App resources & --cli
    ├── swarm-engine.mjs       # Persistent DAG scheduler & @mention message board engine
    ├── worktree-manager.mjs   # Isolated Git worktree creation, conflict detection & merge
    ├── swarm-runner.mjs       # Compatibility wrapper backed by swarm-engine.mjs
    ├── agent-loop.mjs         # Multi-turn autonomous coding actor loop & shell verification
    ├── magpie-client.mjs      # SWR/disk model cache, ask/batch/council engines
    ├── context-loader.mjs     # Concurrent file/multimodal loader & mtime LRU slice cache
    ├── http-transport.mjs     # Pooled Keep-Alive TCP_NODELAY + SSE transport with failover
    ├── config.mjs             # Config priority resolution, persistence & ToS guardrail
    ├── build-ui.mjs           # Reproducible out-of-tree single-file UI bundler
    └── self-test.mjs          # End-to-end verification suite
```

---

## Verification

```bash
# Strict Antigravity plugin validation (0 errors, 0 warnings)
agy plugin validate --strict .

# Rebuild and verify the single-file MCP App UI bundle
node ./scripts/build-ui.mjs

# Run end-to-end verification suite (DAG, @mention rework, worktrees, UI & gateway checks)
node ./scripts/self-test.mjs
```

---

## License

[MIT](./LICENSE)
