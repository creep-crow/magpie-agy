---
name: magpie
disable-model-invocation: true
description: >-
  Manual /magpie command to inspect local Magpie gateway status, list external
  models, open the Magpie 蜂群看板 (Swarm Board) UI, or run interactive Magpie
  workflows. Do not auto-load this skill on regular prompts — rules/AGENTS.md
  already provides direct zero-turn schemas.
---

# Magpie Gateway Bridge (`/magpie`)

The user explicitly invoked `/magpie`. Run `call_mcp_tool` on `ServerName: "magpie-bridge_gateway"` with `ToolName: "magpie_list_models"` (and `magpie_config` `action: "doctor"` if a health check was requested, or `open_magpie_swarm` if the user wants the interactive **`Magpie 蜂群看板`** UI), then summarize the available external models and ready-to-use workflows:

- **`magpie_swarm`** — DAG multi-worker swarms (`dependsOn` phases, `author`/`verifier`/`researcher` roles, persistent inter-worker `@mention` board & rework loops, optional `isolatedWorktree` + `autoMergeWorktrees`, `background` execution, native `/v1/responses` & `/v1/messages` wire protocols, and workspace rules inheritance).
- **`magpie_swarm_control`** — Inspect (`status`), read (`board`), message/wake (`send`), `list`, `stop`, or `merge` isolated Git worktrees of persistent swarms.
- **`open_magpie_swarm`** — Open or focus the interactive Simplified Chinese **`Magpie 蜂群看板`** MCP App UI in the side pane (`aux_pane`) or global sidebar (`global`).
- **`magpie_agent_task`** — Resumable autonomous coding/research agent (`agentId` / `resumeAgentId`, up to 50 steps with smart context compaction, workspace `AGENTS.md`/`GEMINI.md`/`.agents/rules` + glob rule activation, `rg` search, `outline_files`, `git_diff`, `view_image`, instant post-edit syntax checks, and `verifyCommand` self-healing).
- **`magpie_ask` / `magpie_batch` / `magpie_council`** — Single-shot Q&A with file slices, concurrent prompt batching, and parallel multi-model review.
- **`magpie_list_models` / `magpie_config`** — List external models, run gateway health & ToS checks (`doctor`), persist configuration (`update`), or manage multi-turn sessions and saved subagents (`list_agents`, `clear_agent`).

## Guardrails

- **ToS safety**: Keep Antigravity natively logged in; never route `agy/*` through Magpie.
- **Standard 1x AGY & upstream quota**: Run on Antigravity's default agent and built-in `self` subagent (`Model="flash_lite"` when background dispatch is needed) without `--agent` or custom plugin agents; omit `reasoningEffort` and `serviceTier` unless explicitly requested by the user.
- **Direct external assignment**: For parallel or DAG-phased coding/review tasks assigned to Magpie models (such as `auto/gpt-6.2-astra` or `cpa/claude-opus-5-5`), invoke `magpie_swarm` directly in one call instead of wrapping external models inside native AGY `/swarm` Gemini workers.
