import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_FILE = path.join(REPO_ROOT, "scripts", "mcp-server.mjs");

function buildInitializeFrame() {
  const body = Buffer.from(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    }),
    "utf8",
  );
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]);
}

test("mcp-server.mjs starts CLI and stdio MCP server through symlinked directory and file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-symlink-test-"));
  try {
    const dirLink = path.join(tmp, "plugin-link");
    fs.symlinkSync(REPO_ROOT, dirLink);
    const dirLinkedEntry = path.join(dirLink, "scripts", "mcp-server.mjs");

    const fileLink = path.join(tmp, "mcp-server-link.mjs");
    fs.symlinkSync(ENTRY_FILE, fileLink);

    const frame = buildInitializeFrame();

    for (const entryPath of [dirLinkedEntry, fileLink]) {
      const cliRes = spawnSync(process.execPath, [entryPath, "--cli", "help"], {
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(cliRes.status, 0);
      assert.match(cliRes.stdout, /magpie-bridge CLI v/);

      const mcpRes = spawnSync(process.execPath, [entryPath], {
        input: frame,
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(mcpRes.status, 0);
      assert.match(mcpRes.stdout, /"serverInfo":\{"name":"magpie-bridge"/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mcp-server.mjs skips startup when imported programmatically without a script path", () => {
  const entryUrl = pathToFileURL(ENTRY_FILE).href;
  const res = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { MagpieMcpServer } from ${JSON.stringify(entryUrl)}; console.log(typeof MagpieMcpServer);`,
    ],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.equal(res.status, 0);
  assert.equal(res.stdout.trim(), "function");
});
