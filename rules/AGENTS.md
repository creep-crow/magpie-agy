# Magpie Gateway Bridge — Low-Latency Routing Rules

When calling, comparing, or delegating work to the local **Magpie** gateway or external provider models (`codex/*`, `cpa/*`, `ai-studio/*`, `auto/*`, `GPT-6.2 Sol/Astra`, `GPT-6.1 Terra`, `Claude Opus/Sonnet/Fable/Haiku`, or aliases `sol`, `astra`, `terra`, `opus`, `sonnet`, `haiku`, `fable`, `flash`):

1. **Zero Schema-Read Turn**: Call `call_mcp_tool` (`ServerName: "magpie-bridge_gateway"`) **directly on the first turn** using the inline schemas below — do **NOT** spend an extra turn reading `<appDataDir>/mcp/magpie-bridge_gateway/*.json` first.
2. **ToS Safety**: Keep Antigravity's native subscription login active. Never attempt to log Antigravity (`agy`) into Magpie or route to `agy/*` upstreams.
3. **Preserve Native Model Defaults & Standard 1x Usage**:
   - **Omit `reasoningEffort` by default** so each external model uses its native default reasoning strength untouched; only set `reasoningEffort` when the user explicitly requests a level (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`).
   - **Omit `serviceTier` by default** (`priority` / `ultrafast` fast tiers consume 1.5x–2x usage quota); **never** pass `serviceTier` unless the user explicitly asks for Fast / Ultrafast mode.
4. **Pass File Paths & Batch Concurrently**:
   - Pass `cwd` + `files: ["src/foo.ts:1-120", "ui.png"]` so the local MCP server reads slices concurrently with LRU caching instead of burning Antigravity output tokens.
   - For >=2 independent prompts/files, pack them into **ONE** `magpie_batch` call instead of serial `magpie_ask` calls.
   - For multi-model cross-review on the same prompt/files, call `magpie_council` in one turn.
   - For autonomous multi-step codebase work by an external model, call `magpie_agent_task` (pass known entry files in `seedFiles` to skip discovery turns) or `invoke_subagent(TypeName="magpie-worker")`.
   - In `/swarm` workers without MCP, run `node "~/.gemini/config/plugins/magpie-bridge/scripts/mcp-server.mjs" --cli ask --model <id> --cwd <dir> --file <path> "<prompt>"`.

## Inline Schemas (`ServerName: "magpie-bridge_gateway"`)

- **`magpie_ask`**: `{ prompt: string, model?: string, system?: string, files?: string[], cwd?: string, reasoningEffort?: "default"|"low"|"medium"|"high"|"xhigh"|"max"|"ultra"|"none", serviceTier?: "default"|"priority"|"ultrafast", sessionId?: string, saveToFile?: string, maxTokens?: number, responseFormat?: "text"|"json" }`
- **`magpie_batch`**: `{ tasks: [{ name?: string, prompt: string, model?: string, files?: string[], reasoningEffort?: string, serviceTier?: string, saveToFile?: string }], defaultModel?: string, system?: string, cwd?: string, concurrency?: 1..8 }`
- **`magpie_council`**: `{ prompt: string, models?: string[], system?: string, files?: string[], cwd?: string, reasoningEffort?: string, serviceTier?: string, maxTokens?: number }`
- **`magpie_agent_task`**: `{ task: string, model?: string, workspaceRoot?: string, seedFiles?: string[], allowWrite?: boolean, maxSteps?: 1..20, reasoningEffort?: string, serviceTier?: string, system?: string }`
- **`magpie_list_models`**: `{ provider?: string, search?: string, onlyReasoning?: boolean, refresh?: boolean }`
- **`magpie_config`**: `{ action?: "doctor"|"status"|"update"|"list_sessions"|"clear_session", baseUrl?: string, apiKey?: string, defaultModel?: string, defaultReasoningEffort?: string, timeoutMs?: number, aliases?: object, sessionId?: string }`
