---
name: magpie
disable-model-invocation: true
description: >-
  Manual /magpie command to inspect local Magpie gateway status, list external
  models, open the Swarm Board UI, or run interactive Magpie workflows. Do not
  auto-load this skill on regular prompts — rules/AGENTS.md already provides
  direct zero-turn schemas.
---

# Magpie Gateway Bridge (`/magpie`)

The user explicitly invoked `/magpie`. Run `call_mcp_tool` on `ServerName: "magpie-bridge_gateway"` with `ToolName: "magpie_list_models"` (and `magpie_config` `action: "doctor"` if a health check was requested, or `open_magpie_swarm` if the user wants the interactive Swarm Board UI), then summarize the available external models and ready-to-use workflows:

- **`magpie_swarm`** — DAG multi-worker swarms (`dependsOn` phases, `author`/`verifier`/`researcher` roles, inter-worker `@mention` board, optional `isolatedWorktree` + `autoMergeWorktrees`, `background` execution).
- **`magpie_swarm_control`** — Inspect (`status`), read (`board`), message/wake (`send`), `list`, `stop`, or `merge` isolated worktrees of persistent swarms.
- **`open_magpie_swarm`** — Open the interactive Magpie Swarm Board UI in the side pane or sidebar.
- **`magpie_agent_task`** — Single autonomous coding/research agent with file read/edit, optional shell execution, and `verifyCommand` self-healing.
- **`magpie_ask` / `magpie_batch` / `magpie_council`** — Single-shot Q&A, concurrent prompt batching, and parallel multi-model review.

## Guardrails

- **ToS safety**: Keep Antigravity natively logged in; never route `agy/*` through Magpie.
- **Native defaults & 1x usage**: Omit `reasoningEffort` and `serviceTier` unless explicitly requested by the user.
- **Direct external assignment**: For parallel or DAG-phased coding/review tasks assigned to Magpie models (such as `auto/gpt-6.2-astra` or `cpa/claude-opus-5-5`), invoke `magpie_swarm` directly in one call instead of wrapping external models inside native AGY `/swarm` Gemini workers.
