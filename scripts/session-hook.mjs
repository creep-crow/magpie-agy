#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRuntimeConfig } from "./config.mjs";
import { fetchMagpieModels } from "./magpie-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = path.join(__dirname, "mcp-server.mjs");

function flushAndExit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => {
    process.exit(0);
  });
  const guard = setTimeout(() => process.exit(0), 50);
  guard.unref();
}

async function main() {
  const cfg = resolveRuntimeConfig();
  let timer;
  try {
    const { allowedModels } = await Promise.race([
      fetchMagpieModels({ config: cfg }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), 1200);
        timer.unref();
      })
    ]);
    clearTimeout(timer);

    if (!Array.isArray(allowedModels) || allowedModels.length === 0) {
      flushAndExit({});
      return;
    }

    const byGroup = new Map();
    for (const m of allowedModels) {
      const prefix = m.id.includes("/") ? m.id.split("/")[0] : (m.owned_by || "other");
      const shortName = m.id.includes("/") ? m.id.split("/").slice(1).join("/") : m.id;
      if (!byGroup.has(prefix)) byGroup.set(prefix, []);
      byGroup.get(prefix).push(shortName);
    }

    const groupSummary = Array.from(byGroup.entries())
      .map(([prefix, names]) => `${prefix}/[${names.join(",")}]`)
      .join(" | ");

    const msg = [
      `[magpie-bridge snapshot] Local Magpie (${cfg.baseUrl}) ready with ${allowedModels.length} external models (native default effort, 1x tier): ${groupSummary}`,
      `Direct MCP tools on server "magpie-bridge_gateway": magpie_ask, magpie_batch, magpie_council, magpie_agent_task (supports allowWrite+allowShell+verifyCommand), magpie_swarm (direct parallel external coding workers without AGY Swarm overhead). CLI path: ${CLI_SCRIPT}`
    ].join("\n");

    flushAndExit({ injectSteps: [{ userMessage: msg }] });
  } catch {
    clearTimeout(timer);
    flushAndExit({});
  }
}

main().catch(() => {
  flushAndExit({});
});
