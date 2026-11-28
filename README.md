# Magpie Gateway Bridge (`magpie-bridge`)

An official-spec [Google Antigravity](https://antigravity.google) plugin that connects Antigravity to external LLM providers hosted on a local **Magpie** gateway (default `http://127.0.0.1:3425`), featuring a DAG multi-worker Swarm engine with inter-agent `@mention` messaging, git worktree isolation, and an interactive Antigravity MCP App Swarm Board UI—while keeping your native Antigravity subscription login untouched and ToS-compliant.

> **中文简介**：本插件让 Google Antigravity（AGY）在保持官方账号原生登录、完整使用 AGY 原生订阅模型的前提下，直接将问答、代码审查、多模型并行会审、单路自主编码以及支持 DAG 依赖编排、Worker 间 `@mention` 协作留言板、Git Worktree 隔离合并与交互式 Swarm Board 面板的多路外部模型 Swarm 任务派发给本地 Magpie 网关接入的第三方供应商模型（如 `codex`、`cpa`、`ai-studio` 等）。

---

## Architecture & Key Features

### 1. ToS-Safe & Prompt-Isolated by Design
- **Native AGY Authentication Preserved**: Antigravity stays signed in natively to Google; you never need to sign into Antigravity inside Magpie or reroute Antigravity's own traffic.
- **Built-In Upstream Guardrail**: Automatically filters and blocks any upstream route belonging to `agy`, `antigravity`, `google-antigravity`, or `gemini-cli-agy`.
- **Clean Prompt Boundary**: Antigravity's internal system prompt, skills catalog, and conversation history are never forwarded to Magpie—external models receive only the explicit task prompt, workspace file context, and swarm board transcript, preserving upstream prompt caching and reducing token overhead.

### 2. Native Model Defaults & Standard 1x Quota
- **Unaltered Reasoning Effort**: Leaves `reasoning_effort` unset unless explicitly requested, respecting each external model's native default reasoning level.
- **Standard 1x Tier by Default**: Never enables paid/high-quota fast tiers (`priority` / `ultrafast`) automatically; `service_tier` is only sent when explicitly specified.

### 3. Magpie Swarm Engine & Interactive MCP App UI
- **DAG Phase Orchestration (`magpie_swarm`)**: Orchestrate 1–8 external Magpie workers across topological phases (`dependsOn`), mixing models and roles (`author`, `verifier`, `researcher`) in a single call. Downstream workers automatically launch with upstream summaries and board context once all dependencies finish.
- **Persistent Inter-Worker `@mention` Message Board**: Every worker shares a persisted `#seq` message board with `board_post`, `board_read`, and `finish_task` tools while keeping its own conversation context intact across wakeups—enabling live Verifier → Author fix-request loops without cold restarts.
- **Isolated Git Worktrees & Safe Merge**: Enable `isolatedWorktree: true` to run writable workers in separate temporary git worktrees and branches (`magpie-swarm/<swarmId>/<worker>`). Detect overlapping edits before touching the main workspace and apply conflict-free changes via `autoMergeWorktrees: true` or `magpie_swarm_control` (`action: "merge"`).
- **Interactive Magpie Swarm Board (`open_magpie_swarm`)**: Built on the MCP Apps standard (`ui://magpie/swarm.html`, `text/html;profile=mcp-app`), the self-contained UI opens inline in conversation, from the Antigravity side pane `+` menu, or full-page from the global sidebar. View live DAG phase lanes, click modified files to open them directly in the side pane, filter the `#seq` message board, wake workers with live `@mention` messages, merge worktrees, stop runs, or launch new swarms from the Quick Launch form.
- **Autonomous Coding Agent (`magpie_agent_task`) & Fast Dispatcher (`magpie-worker`)**: Run a single multi-step coding loop directly on any tool-capable Magpie model with `read_files_batch`, `search_text`, atomic `apply_edits`, `write_file`, optional `run_command`, and `verifyCommand` self-healing, or dispatch asynchronously through the bundled `flash_lite` `magpie-worker` subagent.

### 4. Low-Latency Execution Pipeline
- **Zero-Overhead Silent Startup & Routing**: Silent background gateway pre-warming runs automatically inside the MCP server on startup; `rules/AGENTS.md` provides compact aliases and inline tool schemas for Turn-1 invocation with zero visible chat clutter; `/magpie` uses `disable-model-invocation: true` so it only loads when invoked explicitly.
- **Pooled Keep-Alive SSE Transport**: Uses native Node.js `http.Agent` connection pooling with `TCP_NODELAY`, incremental SSE streaming with TTFT telemetry, and automatic failover across sibling routes on transient `429`/`5xx` errors before first byte.
- **Multi-Tier Caching**: Startup pre-warming plus L1 memory, Stale-While-Revalidate (SWR), and L2 disk caching for `/v1/models`, alongside concurrent file loading with an `mtime`-keyed LRU slice cache and single-pass shared context preloading for `magpie_council`.

---

## Prerequisites

- **Google Antigravity** (App, CLI, or IDE extension)
- **Node.js** `>= 20` (zero external runtime npm dependencies)
- **Git** (optional; required only when using `isolatedWorktree` mode)
- A running local **Magpie** gateway (default `http://127.0.0.1:3425`, API key `magpie`) with one or more non-AGY external providers connected

---

## Installation

### Option 1: Install Directly from GitHub (Recommended)

```bash
agy plugin install https://github.com/creep-crow/magpie-agy
```

### Option 2: Install from GitHub Release Archive

```bash
agy plugin install https://github.com/creep-crow/magpie-agy/releases/latest/download/magpie-bridge.zip
```

### Option 3: Local Clone & Validation

```bash
git clone https://github.com/creep-crow/magpie-agy.git
cd magpie-agy
agy plugin validate --strict .
agy plugin install .
```

---

## MCP Tools & Resources (`magpie-bridge_gateway`)

| Tool / Resource | Purpose |
| :--- | :--- |
| `magpie_swarm` | Orchestrate 1–8 external Magpie workers in DAG phases (`dependsOn`) with `author`/`verifier`/`researcher` roles, `@mention` board, optional `isolatedWorktree` + `autoMergeWorktrees`, `background` execution, and inline/pane Swarm UI. |
| `magpie_swarm_control` | Control persistent swarms: `status`, `board` (`sinceSeq`), `send` (`@mention` wakeup), `list`, `stop`, and `merge` (isolated git worktrees). |
| `open_magpie_swarm` | Open or focus the interactive **Magpie Swarm** MCP App UI (`aux_pane` and `global` sidebar entrypoints; all arguments optional). |
| `magpie_agent_task` | Run a single autonomous multi-step coding or research loop on a Magpie model inside `workspaceRoot` with `verifyCommand` self-healing. |
| `magpie_ask` | Query any Magpie model with concurrent workspace `files` slices (`path:start-end`), image/audio attachments, multi-turn `sessionId`, and optional `saveToFile`. |
| `magpie_batch` | Execute 2–12 independent prompts or per-file tasks concurrently in a single call. |
| `magpie_council` | Query 2–6 Magpie models in parallel over shared preloaded files for cross-review or architecture comparison. |
| `magpie_list_models` | List available external models, providers, context windows, reasoning levels, optional service tiers, and aliases. |
| `magpie_config` | Run gateway health checks (`doctor`), view or persist configuration (`update`), and list/clear multi-turn sessions. |
| `ui://magpie/swarm.html` | Self-contained MCP App resource (`text/html;profile=mcp-app`) backing the interactive Swarm Board UI. |

### Built-In Short Aliases

| Alias | Default Target | Alias | Default Target |
| :--- | :--- | :--- | :--- |
| `sol` | `auto/gpt-6.2-sol` | `opus` | `cpa/claude-opus-5-5` |
| `astra` | `auto/gpt-6.2-astra` | `sonnet` | `cpa/claude-sonnet-5-5` |
| `terra` | `auto/gpt-6.1-terra` | `haiku` | `cpa/claude-haiku-5-5` |
| `codex-sol` | `codex/gpt-6.2-sol` | `fable` | `cpa/claude-fable-5-2` |
| `codex-astra` | `codex/gpt-6.2-astra` | `flash` | `ai-studio/gemini-4-hydrogen` |
| `codex-terra` | `codex/gpt-6.1-terra` | | |

---

## Usage

### In Antigravity Chat & UI

- **Open Swarm Board**: Click **Magpie Swarm** in the left sidebar or side pane `+` menu, or ask *"打开 Magpie Swarm 面板"*.
- **Inspect gateway & models**: Type `/magpie` or ask *"列出本地 Magpie 可用的外部模型"*.
- **DAG Swarm with Author + Verifier**: *"用 `magpie_swarm` 开启隔离 worktree：Phase 0 由 `astra` 实现模块并跑单测，Phase 1 由 `opus` 审查并在有问题时 `@author` 要求修复"*.
- **Control a running swarm**: *"给 swarm 里的 `@author` 发送一条补充要求"* or *"合并本次 Magpie Swarm 的 worktree 修改"*.
- **Single model query with file slices**: *"用 Magpie 的 `sol` 审查 `src/server.ts:1-180` 的并发安全性"*.
- **Multi-model council**: *"让 `sol` 和 `opus` 并行对比这两个模块的设计方案"*.
- **Explicit effort or tier override**: *"用 `codex/gpt-6.2-sol`（`reasoningEffort: high`）分析该死锁问题"*.

### Command-Line Mode (`--cli`)

`scripts/mcp-server.mjs` also runs as a standalone CLI for terminal workflows and automation:

```bash
# Gateway connectivity and ToS guardrail check
node ./scripts/mcp-server.mjs --cli doctor

# List available external models (supports --provider / --search / --refresh)
node ./scripts/mcp-server.mjs --cli models

# Single prompt with local file slices
node ./scripts/mcp-server.mjs --cli ask --model sol --file plugin.json "Summarize this manifest"

# Multi-model council
node ./scripts/mcp-server.mjs --cli council --models sol,opus --file README.md "Review clarity"

# Autonomous coding agent with shell verification
node ./scripts/mcp-server.mjs --cli agent --model astra --cwd . --write --shell --verify "npm test" --prompt-file task.txt

# Launch a DAG swarm from JSON spec (optional --background)
node ./scripts/mcp-server.mjs --cli swarm --spec ./swarm-spec.json

# Inspect, read board, message, stop, or merge a persistent swarm
node ./scripts/mcp-server.mjs --cli swarm-status --id <swarmId> --board
node ./scripts/mcp-server.mjs --cli swarm-send --id <swarmId> --to @author --kind fix_request "Add edge-case test"
node ./scripts/mcp-server.mjs --cli swarm-merge --id <swarmId>
node ./scripts/mcp-server.mjs --cli swarm-stop --id <swarmId>
```

---

## Configuration

Configuration is resolved in the following priority order (highest first):

1. **Environment Variables**
   - `MAGPIE_BASE_URL` — Gateway base URL (default: `http://127.0.0.1:3425`)
   - `MAGPIE_API_KEY` — Gateway API key (default: `magpie`)
   - `MAGPIE_DEFAULT_MODEL` — Fallback model ID when omitted (default: `auto/gpt-6.2-sol`)
   - `MAGPIE_DEFAULT_EFFORT` — Optional global effort override (default: unset / model native default)
   - `MAGPIE_TIMEOUT_MS` — Request timeout in milliseconds (`5000`–`600000`, default: `180000`)
   - `MAGPIE_EXCLUDE_PROVIDERS` — Extra comma-separated upstream provider IDs to block
   - `MAGPIE_SWARM_UI_HTML` — Optional custom path for live UI development overrides
2. **Persistent Plugin Config** (`${PLUGIN_DATA}/config.json`)
   - Survives plugin upgrades and can be updated anytime via `magpie_config` (`action: "update"`) or `--cli config --url ... --key ... --default-model ...`.
   - Persistent swarm state and temporary git worktrees are stored under `${PLUGIN_DATA}/swarms/` and `${PLUGIN_DATA}/worktrees/`.

---

## Repository Layout

```text
.
├── plugin.json                # Antigravity plugin manifest
├── mcp_config.json            # Local stdio MCP server definition
├── assets/
│   ├── logo.svg               # Plugin icon
│   └── swarm-ui.html          # Bundled single-file MCP App Swarm Board UI
├── rules/AGENTS.md            # Always-on silent routing rules, aliases & inline schemas
├── skills/magpie/SKILL.md     # Manual /magpie slash command
├── agents/magpie-worker.md    # flash_lite background dispatcher subagent
└── scripts/
    ├── mcp-server.mjs         # Dual-mode MCP stdio server, MCP App resources & --cli
    ├── swarm-engine.mjs       # Persistent DAG swarm scheduler & @mention board actor engine
    ├── worktree-manager.mjs   # Isolated git worktree creation, conflict check & merge
    ├── swarm-runner.mjs       # Compatibility wrapper backed by swarm-engine.mjs
    ├── agent-loop.mjs         # Multi-turn autonomous coding actor loop & shell verification
    ├── magpie-client.mjs      # SWR/disk model cache, ask/batch/council engines
    ├── context-loader.mjs     # Concurrent file/multimodal loader & mtime LRU cache
    ├── http-transport.mjs     # Pooled Keep-Alive TCP_NODELAY + SSE transport
    ├── config.mjs             # Config resolution, persistence, and ToS guardrail
    ├── build-ui.mjs           # Reproducible out-of-tree single-file UI bundler
    └── self-test.mjs          # End-to-end verification suite
```

## Verification

```bash
# Validate plugin manifest and components
agy plugin validate --strict .

# Rebuild the bundled MCP App UI (optional, uses an isolated temp build directory)
node ./scripts/build-ui.mjs

# Run end-to-end verification suite against local Magpie gateway
node ./scripts/self-test.mjs
```

## License

[MIT](./LICENSE)
