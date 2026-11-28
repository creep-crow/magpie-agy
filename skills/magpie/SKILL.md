---
name: magpie
disable-model-invocation: true
description: >-
  Manual /magpie command to inspect local Magpie gateway status, list external
  models, or run interactive Magpie workflows. Do not auto-load this skill on
  regular prompts — rules/AGENTS.md already provides direct zero-turn schemas.
---

# Magpie Gateway Bridge (`/magpie`)

The user explicitly invoked `/magpie`. Run `call_mcp_tool` on `ServerName: "magpie-bridge_gateway"` with `ToolName: "magpie_list_models"` (and `magpie_config` `action: "doctor"` if health check was requested), then summarize the available external models and ready-to-use invocation patterns (`magpie_ask`, `magpie_agent_task`, `magpie_swarm`, `magpie_council`, `magpie_batch`).

## Guardrails

- **ToS safety**: Keep Antigravity natively logged in; never route `agy/*` through Magpie.
- **Native defaults & 1x usage**: Omit `reasoningEffort` and `serviceTier` unless explicitly requested by the user.
- **Direct external assignment**: For parallel coding/review tasks assigned to Magpie models (such as `auto/gpt-6.2-astra`), invoke `magpie_swarm` directly in one call instead of wrapping external models inside native AGY `/swarm` Gemini workers.
