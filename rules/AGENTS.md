# Magpie Gateway Bridge — Direct Assignment & Zero-Overhead Routing

When the user asks to assign, delegate, orchestrate, compare, or run tasks on local **Magpie** external models (`codex/*`, `cpa/*`, `ai-studio/*`, `auto/*`, `GPT-6.2 Sol/Astra`, `GPT-6.1 Terra`, `Claude Opus/Sonnet/Fable/Haiku`):

1. **Zero Read Turns (Never Read Skill or Schema Files)**:
   - Do **NOT** read `skills/magpie/SKILL.md` (it is `/magpie`-only) and do **NOT** read `<appDataDir>/mcp/magpie-bridge_gateway/*.json`.
   - Call `call_mcp_tool` (`ServerName: "magpie-bridge_gateway"`) **immediately on Turn 1** using the aliases and inline schemas below (call `magpie_list_models` only if you need a model not listed here).
2. **Direct Assignment Without AGY Middleman Workers**:
   - **Multi-worker / DAG Swarm on Magpie model(s)**: call **`magpie_swarm`** directly in ONE turn — supports DAG `dependsOn` phases, worker roles (`author`, `verifier`, `researcher`), persistent inter-worker `@mention` communication + verifier rework loops, optional `isolatedWorktree` git branches with `autoMergeWorktrees`, `background` execution, and renders directly in the interactive Magpie Swarm Board MCP App UI. Do **NOT** spawn native `/swarm` Gemini workers just to wrap Magpie calls unless the user explicitly asked for native `/swarm`.
   - **Control & Interactive Swarm Board**: use **`magpie_swarm_control`** (`status`, `board`, `send`, `list`, `stop`, `merge`) to inspect, message, stop, or merge worktrees of persistent swarms; use **`open_magpie_swarm`** to open or focus the interactive Swarm Board in the side pane / sidebar.
   - **Single autonomous coding/debugging task on a Magpie model**: call **`magpie_agent_task`** directly (`allowWrite: true`, `allowShell: true`, `verifyCommand`, `seedFiles`).
   - **Non-blocking background dispatch**: invoke `invoke_subagent(TypeName="magpie-worker")` (runs on `flash_lite` for <1s routing).
3. **ToS Safety & Native Model Defaults (1x Standard Usage)**:
   - Keep Antigravity logged in natively; never route `agy/*` through Magpie.
   - **Omit `reasoningEffort` by default** (preserves each model's native default effort); only pass it if the user explicitly specifies a level.
   - **Omit `serviceTier` by default** (`priority`/`ultrafast` consumes 1.5x–2x usage); only pass it if the user explicitly requests Fast/Ultrafast mode.
4. **Compact File Passing & Batching**:
   - Pass `cwd` + `files: ["src/a.ts:1-120", "ui.png"]` rather than copying files inline.
   - Pack >=2 independent prompts into **ONE** `magpie_batch`; cross-model review into **ONE** `magpie_council`.
   - For shell-only environments without MCP mounted, invoke the installed CLI at `~/.gemini/config/plugins/magpie-bridge/scripts/mcp-server.mjs` (`--cli swarm --spec <file>`, `--cli swarm-status`, `--cli swarm-send`, `--cli swarm-stop`, `--cli agent ...`).

## Built-In Short Aliases

`sol`→`auto/gpt-6.2-sol` | `astra`→`auto/gpt-6.2-astra` | `terra`→`auto/gpt-6.1-terra` | `codex-sol`→`codex/gpt-6.2-sol` | `codex-astra`→`codex/gpt-6.2-astra` | `codex-terra`→`codex/gpt-6.1-terra` | `opus`→`cpa/claude-opus-5-5` | `sonnet`→`cpa/claude-sonnet-5-5` | `haiku`→`cpa/claude-haiku-5-5` | `fable`→`cpa/claude-fable-5-2` | `flash`→`ai-studio/gemini-4-hydrogen`

## Inline Schemas (`ServerName: "magpie-bridge_gateway"`)

- **`magpie_swarm`**: `{ title?: string, workers: [{ name: string, task: string, role?: "author"|"verifier"|"researcher", model?: string, dependsOn?: string[], workspaceRoot?: string, seedFiles?: string[], allowWrite?: boolean, allowShell?: boolean, isolatedWorktree?: boolean, verifyCommand?: string, maxSteps?: 1..30, maxWakeups?: number, reasoningEffort?: string, serviceTier?: string, system?: string }], model?: string, workspaceRoot?: string, allowWrite?: boolean, allowShell?: boolean, isolatedWorktree?: boolean, autoMergeWorktrees?: boolean, verifyCommand?: string, maxSteps?: 1..30, maxBoardMessages?: number, concurrency?: 1..8, background?: boolean, waitTimeoutSec?: number, reasoningEffort?: string, serviceTier?: string, system?: string }`
- **`magpie_swarm_control`**: `{ action: "status"|"board"|"send"|"list"|"stop"|"merge", swarmId?: string, to?: string, kind?: "message"|"handoff"|"review"|"fix_request"|"system", text?: string, sinceSeq?: number }`
- **`open_magpie_swarm`**: `{ swarmId?: string }`
- **`magpie_agent_task`**: `{ task: string, model?: string, workspaceRoot?: string, seedFiles?: string[], allowWrite?: boolean, allowShell?: boolean, verifyCommand?: string, maxSteps?: 1..30, reasoningEffort?: string, serviceTier?: string, system?: string }`
- **`magpie_ask`**: `{ prompt: string, model?: string, system?: string, files?: string[], cwd?: string, reasoningEffort?: "default"|"low"|"medium"|"high"|"xhigh"|"max"|"ultra"|"none", serviceTier?: "default"|"priority"|"ultrafast", sessionId?: string, saveToFile?: string, maxTokens?: number, responseFormat?: "text"|"json" }`
- **`magpie_batch`**: `{ tasks: [{ name?: string, prompt: string, model?: string, files?: string[], reasoningEffort?: string, serviceTier?: string, saveToFile?: string }], defaultModel?: string, system?: string, cwd?: string, concurrency?: 1..8 }`
- **`magpie_council`**: `{ prompt: string, models?: string[], system?: string, files?: string[], cwd?: string, reasoningEffort?: string, serviceTier?: string, maxTokens?: number }`
- **`magpie_list_models`**: `{ provider?: string, search?: string, onlyReasoning?: boolean, refresh?: boolean }`
- **`magpie_config`**: `{ action?: "doctor"|"status"|"update"|"list_sessions"|"clear_session", baseUrl?: string, apiKey?: string, defaultModel?: string, defaultReasoningEffort?: string, timeoutMs?: number, aliases?: object, sessionId?: string }`
