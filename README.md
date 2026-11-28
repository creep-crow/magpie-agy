# Magpie Gateway Bridge (`magpie-bridge`)

An official-spec [Google Antigravity](https://antigravity.google) plugin that connects Antigravity to external LLM providers hosted on a local **Magpie** gateway (default `http://127.0.0.1:3425`), while keeping your native Antigravity subscription login completely untouched and ToS-compliant.

> **中文简介**：本插件让 Google Antigravity（AGY）在保持官方账号原生登录、完整使用 AGY 原生订阅模型的前提下，直接将问答、代码审查、多模型并行会审、单路自主编码及多路并发 Swarm 开发任务派发给本地 Magpie 网关接入的第三方供应商模型（如 `codex`、`cpa`、`ai-studio`、OpenRouter 等）。

---

## Architecture & Key Features

### 1. ToS-Safe & Prompt-Isolated by Design
- **Native AGY Authentication Preserved**: Antigravity stays signed in natively to Google; you never need to sign into Antigravity inside Magpie or reroute Antigravity's own traffic.
- **Built-In Upstream Guardrail**: Automatically filters and blocks any upstream route belonging to `agy`, `antigravity`, `google-antigravity`, or `gemini-cli-agy`.
- **Clean Prompt Boundary**: Antigravity's internal system prompt, skills catalog, and conversation history are never forwarded to Magpie—external models receive only the explicit task prompt and attached file context, preserving upstream prompt caching and reducing token overhead.

### 2. Native Model Defaults & Standard 1x Quota
- **Unaltered Reasoning Effort**: Leaves `reasoning_effort` unset unless explicitly requested, respecting each external model's native default reasoning level.
- **Standard 1x Tier by Default**: Never enables paid/high-quota fast tiers (`priority` / `ultrafast`) automatically; `service_tier` is only sent when explicitly specified.

### 3. Direct Coding Agents & Native Parallel Swarm
- **Autonomous Coding Agent (`magpie_agent_task`)**: Runs a multi-step tool-calling loop directly on a tool-capable Magpie model with workspace-confined `read_files_batch`, `search_text`, `apply_edits` (atomic multi-hunk edits), `write_file`, optional `run_command` (`allowShell`), and automatic `verifyCommand` self-healing.
- **Native Parallel Swarm (`magpie_swarm`)**: Dispatches 1–8 named external coding/review/research workers concurrently in a single MCP call with shared workspace file indexing and overlapping-edit detection.
- **Lightweight Background Dispatcher (`magpie-worker`)**: Bundled custom subagent running on `flash_lite` for low-latency non-blocking background delegation.

### 4. Low-Latency Execution Pipeline
- **Zero-Overhead Startup & Routing**: A `SessionStart` hook pre-injects a compact live model snapshot on conversation start; `rules/AGENTS.md` provides inline tool schemas for first-turn invocation; `/magpie` uses `disable-model-invocation: true` so it only loads when invoked explicitly.
- **Pooled Keep-Alive SSE Transport**: Uses native Node.js `http.Agent` connection pooling with `TCP_NODELAY`, incremental SSE streaming with TTFT telemetry, and automatic failover across sibling routes on transient `429`/`5xx` errors before first byte.
- **Multi-Tier Caching**: Startup pre-warming plus L1 memory, Stale-While-Revalidate (SWR), and L2 disk caching for `/v1/models`, alongside concurrent file loading with an `mtime`-keyed LRU slice cache and single-pass shared context preloading for `magpie_council`.

---

## Prerequisites

- **Google Antigravity** (App, CLI, or IDE extension)
- **Node.js** `>= 20` (zero external npm dependencies required)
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

## MCP Tools (`magpie-bridge_gateway`)

| Tool | Purpose |
| :--- | :--- |
| `magpie_swarm` | Spawn 1–8 parallel autonomous coding/review workers directly on Magpie model(s) with file read/edit, optional shell execution, and `verifyCommand` auto-verification. |
| `magpie_agent_task` | Run a single autonomous multi-step coding or research loop on a Magpie model inside `workspaceRoot`. |
| `magpie_ask` | Query any Magpie model with concurrent workspace `files` slices (`path:start-end`), image/audio attachments, multi-turn `sessionId`, and optional `saveToFile`. |
| `magpie_batch` | Execute 2–12 independent prompts or per-file tasks concurrently in a single call. |
| `magpie_council` | Query 2–6 Magpie models in parallel over shared preloaded files for cross-review or architecture comparison. |
| `magpie_list_models` | List available external models, providers, context windows, reasoning levels, optional service tiers, and aliases. |
| `magpie_config` | Run gateway health checks (`doctor`), view or persist configuration (`update`), and list/clear multi-turn sessions. |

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

### In Antigravity Chat

- **Inspect gateway & models**: Type `/magpie` or ask *"列出本地 Magpie 可用的外部模型"*.
- **Single model query with file slices**: *"用 Magpie 的 `sol` 审查 `src/server.ts:1-180` 的并发安全性"*.
- **Multi-model council**: *"让 `sol` 和 `opus` 并行对比这两个模块的设计方案"*.
- **Direct coding & parallel swarm**: *"用 `magpie_swarm` 在 `auto/gpt-6.2-astra` 上并行开发这三个模块，并自动运行对应单测验证"*.
- **Explicit effort or tier override**: *"用 `codex/gpt-6.2-sol`（`reasoningEffort: high`）分析该死锁问题"*.

### Command-Line Mode (`--cli`)

`scripts/mcp-server.mjs` also runs as a standalone CLI (useful in terminal scripts or environments without MCP mounted):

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

# Parallel native swarm from JSON spec
node ./scripts/mcp-server.mjs --cli swarm --spec ./swarm-spec.json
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
2. **Persistent Plugin Config** (`${PLUGIN_DATA}/config.json`)
   - Survives plugin upgrades and can be updated anytime via `magpie_config` (`action: "update"`) or `--cli config --url ... --key ... --default-model ...`.

---

## Repository Layout

```text
.
├── plugin.json              # Antigravity plugin manifest
├── mcp_config.json          # Local stdio MCP server definition
├── hooks.json               # SessionStart live model snapshot hook
├── assets/logo.svg          # Plugin icon
├── rules/AGENTS.md          # Always-on direct routing rules & inline schemas
├── skills/magpie/SKILL.md   # Manual /magpie slash command
├── agents/magpie-worker.md  # flash_lite background dispatcher subagent
└── scripts/
    ├── mcp-server.mjs       # Dual-mode MCP stdio server & --cli entry point
    ├── config.mjs           # Config resolution, persistence, and ToS guardrail
    ├── http-transport.mjs   # Pooled Keep-Alive TCP_NODELAY + SSE transport
    ├── context-loader.mjs   # Concurrent file/multimodal loader & mtime LRU cache
    ├── magpie-client.mjs    # SWR/disk model cache, ask/batch/council engines
    ├── agent-loop.mjs       # Autonomous coding agent loop & shell verification
    ├── swarm-runner.mjs     # Parallel multi-worker Magpie swarm coordinator
    ├── session-hook.mjs     # SessionStart gateway snapshot injector
    └── self-test.mjs        # End-to-end verification suite
```

## Verification

```bash
# Validate plugin manifest and components
agy plugin validate --strict .

# Run end-to-end test suite against local Magpie gateway
node ./scripts/self-test.mjs
```

## License

[MIT](./LICENSE)
