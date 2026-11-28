---
name: magpie
description: >-
  Invoke external LLM provider models (Codex, CPA, AI Studio, OpenRouter, etc.)
  connected to the local Magpie gateway (http://127.0.0.1:3425) with low-latency
  keep-alive SSE streaming, batch execution, and multi-model councils while
  keeping Antigravity's native subscription login ToS-compliant.
---

# Magpie Gateway Bridge (`/magpie`)

Orchestrate external provider models on the local Magpie gateway (`http://127.0.0.1:3425` by default) alongside Antigravity's native subscription models.

## Parameter & Compliance Guardrails

- **Direct first-turn invocation**: Call `call_mcp_tool` with `ServerName: "magpie-bridge_gateway"` directly using the schemas in `rules/AGENTS.md` without reading schema JSON files from disk first.
- **ToS guardrail**: Keep Antigravity natively signed in; `magpie-bridge` automatically blocks `agy`/`antigravity` upstream routes.
- **Native defaults preserved**:
  - Leave `reasoningEffort` unset unless the user explicitly asks for a specific level (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`).
  - Leave `serviceTier` unset unless the user explicitly requests `priority` / `ultrafast` fast mode (fast mode consumes 1.5x–2x usage quota).

## Workflows

1. **List Models (`/magpie` or `/magpie models`)**: Call `magpie_list_models` (`{ provider?, search?, refresh? }`). Uses a 0ms Stale-While-Revalidate cache pre-warmed at startup.
2. **Single Query (`magpie_ask`)**: Pass `cwd` + `files: ["path:start-end", "image.png"]` (concurrently read with `mtime` LRU cache) and `model` (`sol`, `astra`, `terra`, `opus`, `sonnet`, `haiku`, `fable`, `flash`).
3. **Concurrent Multi-Task Batch (`magpie_batch`)**: When executing 2–12 independent prompts or per-file analyses, call `magpie_batch` (`{ tasks: [...], cwd }`) in a single turn.
4. **Multi-Model Council (`magpie_council`)**: Run 2–6 external models concurrently on shared zero-copy preloaded `files` (`{ prompt, models, files, cwd }`).
5. **Autonomous External Agent (`magpie_agent_task`)**: Pre-injects the workspace file map + optional `seedFiles` into Turn 0 and executes `read_files_batch` / multi-tool calls in parallel (`Promise.all`).
6. **Health & Settings (`magpie_config`)**: `action: "doctor"` checks gateway ping; `action: "update"` persists `baseUrl`, `apiKey`, `defaultModel`, `defaultReasoningEffort`, or `aliases`.
