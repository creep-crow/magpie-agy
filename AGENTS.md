# Repository Verification Guide (`magpie-agy`)

This file documents local verification, UI rebuild, and live testing commands for contributors and coding agents.

> Note: Runtime Antigravity MCP tool routing rules live in `rules/AGENTS.md`. Do not modify or weaken `rules/AGENTS.md` when updating repository tooling or documentation.

## Repository Constraints

- **Node.js `>= 20`** with zero external runtime dependencies.
- **No root `package.json`, `package-lock.json`, or `node_modules`**: `scripts/build-ui.mjs` installs pinned build dependencies inside `os.tmpdir()/magpie-agy-ui-build` and fails if any of those files exist at the repository root.

## Local CI Verification Commands (Offline)

These commands match `.github/workflows/ci.yml` and require no running local Magpie gateway:

1. **Install and run pre-commit hooks (includes strict Biome lint/format, JSON/YAML/whitespace hygiene, `node --check`, and Swarm UI drift check)**:
   ```bash
   # Install Git pre-commit hook once per clone
   pre-commit install

   # Run all hooks across the entire repository (mirrors CI)
   pre-commit run --all-files

   # Or without a global pre-commit install via uv
   uvx pre-commit run --all-files
   ```

2. **Syntax check all runtime ESM scripts (`scripts/*.mjs`)**:
   ```bash
   for file in scripts/*.mjs; do
     echo "Checking $file"
     node --check "$file"
   done
   ```

3. **Validate JSON manifests (`plugin.json` and `mcp_config.json`)**:
   ```bash
   node -e '
     const fs = require("node:fs");
     for (const file of ["plugin.json", "mcp_config.json"]) {
       JSON.parse(fs.readFileSync(file, "utf8"));
       console.log(`Valid JSON: ${file}`);
     }
   '
   ```

4. **Run offline self-test suite** (MCP initialization, 15 tool schemas, `ui://magpie/swarm.html`, offline `open_magpie_swarm` / `magpie_ui_list_swarms` structure, ToS `agy/*` blocking, context compaction, post-edit syntax check, and `loadWorkspaceRules`):
   ```bash
   node scripts/self-test.mjs --offline
   ```

5. **Run Node.js unit test suites** (offline `node:test` suites in `scripts/*.test.mjs`):
   ```bash
   node --test scripts/*.test.mjs
   ```

6. **Verify Swarm UI bundle has no drift** (builds in memory with pinned dependencies and compares byte-for-byte against `assets/swarm-ui.html` without writing to disk):
   ```bash
   node scripts/build-ui.mjs --check
   ```

## Rebuilding `assets/swarm-ui.html`

Whenever you edit the UI source in `scripts/build-ui.mjs`, regenerate the committed single-file bundle:

```bash
# Rebuild using the pinned temp cache in os.tmpdir()/magpie-agy-ui-build
node scripts/build-ui.mjs

# Wipe the temp cache and reinstall pinned build dependencies before rebuilding
node scripts/build-ui.mjs --clean
```

## Full Live Integration Suite

When a local Magpie gateway is running (default `http://127.0.0.1:3425`), run all 8 end-to-end steps (including live gateway checks, native `/v1/responses` and `/v1/messages` loops, multimodal vision, DAG swarms, and isolated git worktree merges):

```bash
node scripts/self-test.mjs
```
