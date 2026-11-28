# Magpie Gateway Bridge — Direct Assignment & Zero-Overhead Routing

When the user asks to assign, delegate, compare, or run tasks on local **Magpie** external models (`codex/*`, `cpa/*`, `ai-studio/*`, `auto/*`, `GPT-6.2 Sol/Astra`, `GPT-6.1 Terra`, `Claude Opus/Sonnet/Fable/Haiku`, or aliases `sol`, `astra`, `terra`, `opus`, `sonnet`, `haiku`, `fable`, `flash`):

1. **Zero Read Turns (Never Read Skill or Schema Files)**:
   - Do **NOT** read `skills/magpie/SKILL.md` (it is `/magpie`-only) and do **NOT** read `<appDataDir>/mcp/magpie-bridge_gateway/*.json`.
   - Use the live model list from `[magpie-bridge snapshot]` (injected at `SessionStart`) and call `call_mcp_tool` (`ServerName: "magpie-bridge_gateway"`) **immediately on Turn 1**.
2. **Direct Assignment Without AGY Middleman Workers**:
   - **Single autonomous coding/debugging task on a Magpie model**: call `magpie_agent_task` directly (`allowWrite: true`, `allowShell: true`, `verifyCommand`, `seedFiles`). The Magpie model directly reads files, applies multi-hunk edits, runs builds/tests, and self-heals failures.
   - **Multi-worker parallel assignment on Magpie model(s)** (e.g., running Phase 0 tasks in parallel on `auto/gpt-6.2-astra`): call **`magpie_swarm`** directly in ONE turn — it spawns 1–8 native Magpie coding agents concurrently with zero AGY Gemini middleman overhead. Do **NOT** spawn native `/swarm` Gemini workers just to shell out to `--cli`, unless the user explicitly requested the native `/swarm` UI board.
   - **Non-blocking background dispatch**: invoke `invoke_subagent(TypeName="magpie-worker")` (runs on `flash_lite` for <1s routing).
3. **ToS Safety & Native Model Defaults (1x Standard Usage)**:
   - Keep Antigravity logged in natively; never route `agy/*` through Magpie.
   - **Omit `reasoningEffort` by default** (preserves each model's native default effort); only pass it if the user explicitly specifies a level.
   - **Omit `serviceTier` by default** (`priority`/`ultrafast` consumes 1.5x–2x usage); only pass it if the user explicitly requests Fast/Ultrafast mode.
4. **Compact File Passing & Batching**:
   - Pass `cwd` + `files: ["src/a.ts:1-120", "ui.png"]` rather than copying files inline.
   - Pack >=2 independent prompts into **ONE** `magpie_batch`; cross-model review into **ONE** `magpie_council`.
   - Inside `/swarm` workers without MCP, use the CLI path from `[magpie-bridge snapshot]` (`node "<cli>" --cli agent --model <id> --cwd <dir> --write --shell --verify "<cmd>" --prompt-file <file>`).

## Inline Schemas (`ServerName: "magpie-bridge_gateway"`)

- **`magpie_swarm`**: `{ workers: [{ name: string, task: string, model?: string, seedFiles?: string[], allowWrite?: boolean, allowShell?: boolean, verifyCommand?: string, maxSteps?: 1..30, reasoningEffort?: string, serviceTier?: string }], model?: string, workspaceRoot?: string, allowWrite?: boolean, allowShell?: boolean, verifyCommand?: string, maxSteps?: 1..30, concurrency?: 1..8, reasoningEffort?: string, serviceTier?: string, system?: string }`
- **`magpie_agent_task`**: `{ task: string, model?: string, workspaceRoot?: string, seedFiles?: string[], allowWrite?: boolean, allowShell?: boolean, verifyCommand?: string, maxSteps?: 1..30, reasoningEffort?: string, serviceTier?: string, system?: string }`
- **`magpie_ask`**: `{ prompt: string, model?: string, system?: string, files?: string[], cwd?: string, reasoningEffort?: "default"|"low"|"medium"|"high"|"xhigh"|"max"|"ultra"|"none", serviceTier?: "default"|"priority"|"ultrafast", sessionId?: string, saveToFile?: string, maxTokens?: number, responseFormat?: "text"|"json" }`
- **`magpie_batch`**: `{ tasks: [{ name?: string, prompt: string, model?: string, files?: string[], reasoningEffort?: string, serviceTier?: string, saveToFile?: string }], defaultModel?: string, system?: string, cwd?: string, concurrency?: 1..8 }`
- **`magpie_council`**: `{ prompt: string, models?: string[], system?: string, files?: string[], cwd?: string, reasoningEffort?: string, serviceTier?: string, maxTokens?: number }`
- **`magpie_list_models`**: `{ provider?: string, search?: string, onlyReasoning?: boolean, refresh?: boolean }`
- **`magpie_config`**: `{ action?: "doctor"|"status"|"update"|"list_sessions"|"clear_session", baseUrl?: string, apiKey?: string, defaultModel?: string, defaultReasoningEffort?: string, timeoutMs?: number, aliases?: object, sessionId?: string }`
