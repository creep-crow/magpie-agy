# Magpie Gateway Bridge

English · [简体中文](README.zh-CN.md) · [Download](https://github.com/creep-crow/magpie-agy/releases/latest)

Use external models from [Antigravity](https://antigravity.google) through a Magpie gateway. Ask about a file, compare two reviews, or split a change between an author and a reviewer. The Swarm Board shows each worker’s progress, messages, verification results and changes before you merge.

Antigravity handles its own sign-in. The bridge runs locally as a stdio MCP server and sends selected tasks to the gateway. The gateway and access to external models are separate requirements.

## Install

You need Antigravity with the `agy` command, Node.js 20 or later, and a running Magpie gateway with at least one external model. Install Git for diffs and isolated worktrees. The plugin includes the board and has no npm runtime dependencies.

```sh
agy plugin install https://github.com/creep-crow/magpie-agy/releases/latest/download/magpie-bridge.zip
```

For a manual install, download `magpie-bridge.zip` and `SHA256SUMS.txt` from the [same release](https://github.com/creep-crow/magpie-agy/releases/latest). Compare the ZIP’s SHA-256 digest with the checksum file. Extract it into an empty folder and run `agy plugin install .` in that folder.

## First review

1. Start Magpie. The bridge looks for it at `http://127.0.0.1:3425` by default. For a different gateway, set the [connection variables](#connection-and-storage) in the environment that starts the plugin.
2. In Antigravity, enter `/magpie` or ask “Which external models are available on my Magpie gateway?” Pick a model ID or alias from the result.
3. Ask “Use Magpie to review README.md for missing setup steps. Cite the relevant lines. Keep the review read-only.”
4. To compare answers, ask two available models to review the same file with `magpie_council`. For work that spans several steps, ask to open **Magpie 蜂群看板** (Swarm Board).

| Task | MCP tool |
| --- | --- |
| Check connectivity, preferences or saved sessions | `magpie_config` |
| List models, providers and aliases | `magpie_list_models` |
| Ask about files, line ranges or supported media | `magpie_ask` |
| Process independent prompts or compare models on the same context | `magpie_batch`, `magpie_council` |
| Work in a project and resume with the returned `agentId` | `magpie_agent_task` |
| Start a group of 1–8 workers and open the board | `magpie_swarm`, `open_magpie_swarm` |
| Read progress, send a message, retry, stop or merge | `magpie_swarm_control` |

The board requires an MCP Apps host. Its interface is in Simplified Chinese. The terminal commands below also work without the board.

## Coordinate workers

Save this read-only example as `swarm-spec.json` in the extracted plugin directory. Replace `sol` and `opus` with models available on your gateway. Here `workspaceRoot` points to the current directory, so the first worker reviews this plugin’s own README.

```json
{
  "title": "Check the installation guide",
  "workspaceRoot": ".",
  "allowWrite": false,
  "allowShell": false,
  "workers": [
    {
      "name": "reader",
      "role": "researcher",
      "model": "sol",
      "seedFiles": ["README.md"],
      "task": "List each installation prerequisite and cite its line in README.md."
    },
    {
      "name": "reviewer",
      "role": "verifier",
      "model": "opus",
      "dependsOn": ["reader"],
      "task": "Compare the prerequisite list with the installation commands in README.md. Report missing steps."
    }
  ]
}
```

Run these commands from the same directory. Use the ID returned by the first command in place of `SWARM_ID`.

```sh
node scripts/mcp-server.mjs --cli swarm --spec swarm-spec.json --background
node scripts/mcp-server.mjs --cli swarm-status --id SWARM_ID
node scripts/mcp-server.mjs --cli swarm-status --id SWARM_ID --board --since 0
```

The second worker waits for the first to finish. Use the board to read the handoff or address a worker with `@name`. If a worker fails while the swarm is still loaded, use `magpie_swarm_control` with `action` set to `retry` and the `swarmId`. The optional `workers` list limits the retry to named failed workers. A saved snapshot alone cannot resume a failed swarm this way.

### Editing and merging

- Enable `allowWrite` for file edits. Shell commands run with your local account’s permissions and can change files independently of the edit tools. Enable `allowShell` only for trusted tasks, or configure scoped `allowedCommands` and `deniedCommands` (longest-prefix precedence, ties deny, built-in high-risk deny defaults `rm`, `sudo`, `git push`, `curl | sh`, `Remove-Item`, and strict compound/substitution guards) via `config.json`, CLI `--allow-cmd`/`--deny-cmd`, MCP parameters, or the Swarm launch UI. A `verifyCommand` such as `npm test` remains default-off when shell is disabled (`allowShell: false` with empty `allowedCommands`) and is evaluated against effective `allowedCommands` / `deniedCommands` rules; a nonzero result marks the worker as failed.
- In a Git project, set `isolatedWorktree` to `true` and keep `autoMergeWorktrees` off for manual review. Dependent workers in isolated worktrees can review changes from their prerequisites before merging into your workspace.
- Review the board’s file list and verification results. Only completed workers are eligible for merge. If a target file has changed since the worker started, edits overlap or local changes conflict, inspect the reported paths before trying again. A failed write triggers a rollback attempt. If restoration is incomplete, keep the reported backups.
- Review or back up any unmerged files before stopping a swarm. Stopping it can remove its temporary worktrees.
- Pass `--max-budget-usd <usd>` on the CLI `agent` command or `maxBudgetUsd` on `magpie_agent_task` and `magpie_swarm` (top-level and per-worker) to enforce hard USD spend caps. When a swarm stops due to a budget cap, isolated git worktrees are preserved for inspection or merge. Because usage settles per API response, parallel in-flight worker calls can overshoot a swarm-wide cap by at most one active request per concurrent worker.

## Terminal reference

From the extracted plugin directory, use `--help` on a command to see its options. The examples assume your gateway offers the aliases shown.

```sh
node scripts/mcp-server.mjs --cli doctor --json
node scripts/mcp-server.mjs --cli models --refresh
node scripts/mcp-server.mjs --cli ask --model sol --file README.md:1-20 "Summarize the prerequisites."
node scripts/mcp-server.mjs --cli council --models sol,opus --file README.md "Compare the installation options."
node scripts/mcp-server.mjs --cli agent --model sol --cwd . --seed README.md "Review the download links."
node scripts/mcp-server.mjs --cli agent --resume AGENT_ID "List only the links that need attention."
node scripts/mcp-server.mjs --cli swarm-list
node scripts/mcp-server.mjs --cli swarm-merge --help
```

## Connection and storage

| Environment variable | Purpose |
| --- | --- |
| `MAGPIE_BASE_URL` | Gateway address. The default is `http://127.0.0.1:3425`. |
| `MAGPIE_API_KEY` | Gateway credential. The local default is `magpie`. Keys are bound to the configured origin, including scheme and port. |
| `MAGPIE_ALLOWED_HOSTS` | Comma-separated hosts or `host:port` entries for non-loopback gateways. Use HTTPS for remote connections. Wildcards do not grant access. |
| `MAGPIE_DEFAULT_MODEL`, `MAGPIE_DEFAULT_EFFORT` | Default model and optional reasoning effort. By default the bridge uses `auto/gpt-6.2-sol` and leaves effort to the model. |
| `MAGPIE_TIMEOUT_MS` | Request timeout in milliseconds. Default 180000, range 5000–600000. |
| `MAGPIE_EXCLUDE_PROVIDERS` | Additional providers to exclude. Antigravity upstreams are excluded by default. |
| `MAGPIE_MAX_CONTEXT_BYTES`, `MAGPIE_MAX_SESSION_HISTORY_BYTES`, `MAGPIE_MAX_AGENT_HISTORY_BYTES` | Size limits for supplied context, session history and agent history. |

The bridge supports `/v1/responses`, `/v1/messages` and `/v1/chat/completions`. Model availability, usage reporting and charges depend on your gateway and provider. Treat estimated costs as a guide and check your provider’s bill.

**Protect project data.** Task prompts, chosen files, project rules, tool results and board messages can reach external providers. Review `AGENTS.md`, `GEMINI.md` and `.agents/rules/` in the target workspace before sending private material. Keep secrets out of prompts and attachments.

The bridge keeps settings, model caches, sessions, worker state and temporary worktrees under `PLUGIN_DATA`. The fallback is `MAGPIE_BRIDGE_DATA_DIR`, then `~/.gemini/cache/magpie-bridge`. Protect this directory and any credentials saved in `config.json`. If a model is missing after changing gateways, check the origin and host allowlist, then run `models --refresh`.

[MIT license](LICENSE)
