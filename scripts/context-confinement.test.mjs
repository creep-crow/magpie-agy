import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseFileSpec, preloadRawContextSpecs } from "./context-loader.mjs";
import {
  askMagpieModel,
  runMagpieBatch,
  runMagpieCouncil
} from "./magpie-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.join(__dirname, "mcp-server.mjs");

async function createConfinementFixture(prefix = "magpie-confine-test-") {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const workspaceDir = path.join(rootDir, "workspace");
  const outsideDir = path.join(rootDir, "outside-dir");
  const dataDir = path.join(rootDir, "plugin-data");

  await fsp.mkdir(path.join(workspaceDir, "src"), { recursive: true });
  await fsp.mkdir(path.join(workspaceDir, "sub"), { recursive: true });
  await fsp.mkdir(path.join(workspaceDir, ".git"), { recursive: true });
  await fsp.mkdir(outsideDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const insideFile = path.join(workspaceDir, "src", "hello.js");
  await fsp.writeFile(insideFile, "line1\nline2\nline3\nline4\n", "utf8");
  await fsp.writeFile(
    path.join(workspaceDir, ".env"),
    "TEST_KEY=CANARY_DOTENV_MARKER_42\n",
    "utf8"
  );
  await fsp.writeFile(
    path.join(workspaceDir, ".env.local"),
    "LOCAL_KEY=CANARY_DOTENV_LOCAL_42\n",
    "utf8"
  );
  await fsp.writeFile(
    path.join(workspaceDir, "sub", ".env"),
    "NESTED_KEY=CANARY_NESTED_DOTENV_42\n",
    "utf8"
  );
  await fsp.writeFile(
    path.join(workspaceDir, ".git", "config"),
    "[core]\n\trepositoryformatversion = 0\n",
    "utf8"
  );

  const outsideCanaryFile = path.join(rootDir, "outside-canary.txt");
  await fsp.writeFile(outsideCanaryFile, "CANARY_OUTSIDE_READ_42\n", "utf8");

  const symlinkFile = path.join(workspaceDir, "escape-file.txt");
  const symlinkDir = path.join(workspaceDir, "escape-dir");
  await fsp.symlink(outsideCanaryFile, symlinkFile);
  await fsp.symlink(outsideDir, symlinkDir);

  return {
    rootDir,
    workspaceDir,
    outsideDir,
    dataDir,
    insideFile,
    outsideCanaryFile,
    symlinkFile,
    symlinkDir,
    async cleanup() {
      await fsp.rm(rootDir, { recursive: true, force: true });
    }
  };
}

async function startMockGateway() {
  const chatRequests = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "openai/gpt-test", owned_by: "openai" },
            { id: "anthropic/claude-test", owned_by: "anthropic" }
          ]
        })
      );
      return;
    }

    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        chatRequests.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-confine-mock",
            object: "chat.completion",
            model: "openai/gpt-test",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "MOCK_MODEL_OUTPUT"
                },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 12, completion_tokens: 4 }
          })
        );
      });
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    chatRequests,
    async close() {
      server.close();
      server.closeAllConnections?.();
    }
  };
}

function startMcpClient(cwd, envOverrides = {}) {
  const child = spawn(process.execPath, [MCP_SERVER_PATH], {
    cwd,
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });

  let buf = "";
  let nextId = 1;
  const pending = new Map();
  let stderrLog = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrLog += chunk;
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === "roots/list" && msg.id !== undefined) {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              roots: [{ uri: `file://${cwd.replace(/\\/g, "/")}`, name: "workspace" }]
            }
          }) + "\n"
        );
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });

  child.on("exit", (code) => {
    for (const { reject } of pending.values()) {
      reject(new Error(`MCP server exited unexpectedly (code ${code}). Stderr:\n${stderrLog}`));
    }
    pending.clear();
  });

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once("exit", resolve);
      });
    }
  };
}

test("parseFileSpec and preloadRawContextSpecs allow confined paths with line ranges and block traversal, symlinks, and .env", async () => {
  const fixture = await createConfinementFixture();
  try {
    // Valid relative path with colon line range
    const colonSpec = parseFileSpec("src/hello.js:2-3", fixture.workspaceDir);
    assert.equal(colonSpec.startLine, 2);
    assert.equal(colonSpec.endLine, 3);
    assert.equal(colonSpec.displayPath, "src/hello.js");

    // Valid absolute path inside cwd with #L line range
    const hashSpec = parseFileSpec(`${fixture.insideFile}#L1-L2`, fixture.workspaceDir);
    assert.equal(hashSpec.startLine, 1);
    assert.equal(hashSpec.endLine, 2);

    const loaded = await preloadRawContextSpecs(
      ["src/hello.js:2-3", `${fixture.insideFile}#L1-L2`],
      fixture.workspaceDir
    );
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].kind, "text");
    assert.match(loaded[0].blockText, /2: line2\n3: line3/);
    assert.equal(loaded[1].kind, "text");
    assert.match(loaded[1].blockText, /1: line1\n2: line2/);

    // Traversal, outside absolute, escaping symlink, and sensitive .env files must all be rejected
    await assert.rejects(
      () => preloadRawContextSpecs(["../outside-canary.txt"], fixture.workspaceDir),
      /escapes workspace boundary/
    );
    await assert.rejects(
      () => preloadRawContextSpecs([fixture.outsideCanaryFile], fixture.workspaceDir),
      /escapes workspace boundary/
    );
    await assert.rejects(
      () => preloadRawContextSpecs(["escape-file.txt"], fixture.workspaceDir),
      /escapes workspace boundary/
    );
    await assert.rejects(
      () => preloadRawContextSpecs(["escape-dir/anything.txt"], fixture.workspaceDir),
      /escapes workspace boundary/
    );
    await assert.rejects(
      () => preloadRawContextSpecs([".env"], fixture.workspaceDir),
      /restricted/
    );
    await assert.rejects(
      () => preloadRawContextSpecs([".env.local"], fixture.workspaceDir),
      /restricted/
    );
    await assert.rejects(
      () => preloadRawContextSpecs(["sub/.env"], fixture.workspaceDir),
      /restricted/
    );
    assert.throws(
      () => parseFileSpec("#L10-L20", fixture.workspaceDir),
      /Empty file path/
    );
  } finally {
    await fixture.cleanup();
  }
});

test("askMagpieModel confines files and saveToFile and fails fast before issuing upstream LLM requests", async () => {
  const fixture = await createConfinementFixture();
  const gateway = await startMockGateway();
  const env = { PLUGIN_DATA: fixture.dataDir };
  const configOverrides = {
    baseUrl: gateway.baseUrl,
    apiKey: "test-key",
    timeoutMs: 5000,
    stream: false
  };

  try {
    // Valid in-workspace files + saveToFile succeeds
    const okRes = await askMagpieModel(
      {
        prompt: "Summarize",
        model: "openai/gpt-test",
        endpoint: "chat",
        cwd: fixture.workspaceDir,
        files: ["src/hello.js:1-2"],
        saveToFile: "out/result.txt",
        configOverrides
      },
      env
    );
    assert.equal(okRes.content, "MOCK_MODEL_OUTPUT");
    assert.equal(gateway.chatRequests.length, 1);
    assert.match(gateway.chatRequests[0], /1: line1/);
    const written = await fsp.readFile(path.join(fixture.workspaceDir, "out", "result.txt"), "utf8");
    assert.equal(written, "MOCK_MODEL_OUTPUT");

    const countBeforeRejections = gateway.chatRequests.length;
    const outsideWriteTarget = path.join(fixture.rootDir, "outside-write.txt");

    // Reject unconfined / sensitive saveToFile paths without calling /v1/chat/completions
    const badSaveTargets = [
      { saveToFile: "../outside-write.txt", pattern: /escapes workspace boundary/ },
      { saveToFile: outsideWriteTarget, pattern: /escapes workspace boundary/ },
      { saveToFile: "escape-dir/written.txt", pattern: /escapes workspace boundary/ },
      { saveToFile: ".env.generated", pattern: /restricted/ },
      { saveToFile: ".git/hooks/pre-commit", pattern: /\.git directory is forbidden/ }
    ];

    for (const { saveToFile, pattern } of badSaveTargets) {
      await assert.rejects(
        () =>
          askMagpieModel(
            {
              prompt: "Should fail fast",
              model: "openai/gpt-test",
              endpoint: "chat",
              cwd: fixture.workspaceDir,
              saveToFile,
              configOverrides
            },
            env
          ),
        pattern
      );
    }

    // Reject unconfined / sensitive files without calling /v1/chat/completions
    const badFileSpecs = [
      { files: ["../outside-canary.txt"], pattern: /escapes workspace boundary/ },
      { files: [fixture.outsideCanaryFile], pattern: /escapes workspace boundary/ },
      { files: ["escape-file.txt"], pattern: /escapes workspace boundary/ },
      { files: [".env"], pattern: /restricted/ }
    ];

    for (const { files, pattern } of badFileSpecs) {
      await assert.rejects(
        () =>
          askMagpieModel(
            {
              prompt: "Should fail fast",
              model: "openai/gpt-test",
              endpoint: "chat",
              cwd: fixture.workspaceDir,
              files,
              configOverrides
            },
            env
          ),
        pattern
      );
    }

    assert.equal(gateway.chatRequests.length, countBeforeRejections);
    assert.equal(fs.existsSync(outsideWriteTarget), false);
    assert.equal(fs.existsSync(path.join(fixture.outsideDir, "written.txt")), false);
    assert.equal(fs.existsSync(path.join(fixture.workspaceDir, ".git", "hooks", "pre-commit")), false);
  } finally {
    await gateway.close();
    await fixture.cleanup();
  }
});

test("runMagpieBatch and runMagpieCouncil enforce workspace confinement for files and saveToFile", async () => {
  const fixture = await createConfinementFixture();
  const gateway = await startMockGateway();
  const env = {
    PLUGIN_DATA: fixture.dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
    MAGPIE_STREAM: "false"
  };

  try {
    const outsideWrite = path.join(fixture.rootDir, "batch-outside.txt");
    const batch = await runMagpieBatch(
      {
        cwd: fixture.workspaceDir,
        defaultModel: "openai/gpt-test",
        endpoint: "chat",
        tasks: [
          {
            name: "valid-task",
            prompt: "OK",
            files: ["src/hello.js:1-1"],
            saveToFile: "out/batch-ok.txt"
          },
          {
            name: "traversal-read",
            prompt: "Bad read",
            files: ["../outside-canary.txt"]
          },
          {
            name: "symlink-read",
            prompt: "Bad symlink",
            files: ["escape-file.txt"]
          },
          {
            name: "dotenv-read",
            prompt: "Bad env",
            files: [".env"]
          },
          {
            name: "outside-write",
            prompt: "Bad write",
            saveToFile: outsideWrite
          },
          {
            name: "git-write",
            prompt: "Bad git write",
            saveToFile: ".git/pwned"
          }
        ]
      },
      env
    );

    assert.equal(batch.totalTasks, 6);
    assert.equal(batch.succeeded, 1);
    assert.equal(batch.results[0].ok, true);
    assert.equal(batch.results[1].ok, false);
    assert.match(batch.results[1].error, /escapes workspace boundary/);
    assert.equal(batch.results[2].ok, false);
    assert.match(batch.results[2].error, /escapes workspace boundary/);
    assert.equal(batch.results[3].ok, false);
    assert.match(batch.results[3].error, /restricted/);
    assert.equal(batch.results[4].ok, false);
    assert.match(batch.results[4].error, /escapes workspace boundary/);
    assert.equal(batch.results[5].ok, false);
    assert.match(batch.results[5].error, /\.git directory is forbidden/);

    assert.equal(gateway.chatRequests.length, 1);
    assert.equal(fs.existsSync(outsideWrite), false);
    assert.equal(fs.existsSync(path.join(fixture.workspaceDir, ".git", "pwned")), false);
    assert.equal(
      await fsp.readFile(path.join(fixture.workspaceDir, "out", "batch-ok.txt"), "utf8"),
      "MOCK_MODEL_OUTPUT"
    );

    // runMagpieCouncil rejects unconfined/sensitive files before calling /v1/chat/completions
    const countBeforeCouncil = gateway.chatRequests.length;
    for (const [badFile, pattern] of [
      ["../outside-canary.txt", /escapes workspace boundary/],
      [fixture.outsideCanaryFile, /escapes workspace boundary/],
      ["escape-file.txt", /escapes workspace boundary/],
      [".env", /restricted/]
    ]) {
      await assert.rejects(
        () =>
          runMagpieCouncil(
            {
              prompt: "Council check",
              models: ["openai/gpt-test", "anthropic/claude-test"],
              endpoint: "chat",
              cwd: fixture.workspaceDir,
              files: [badFile],
              configOverrides: {
                baseUrl: gateway.baseUrl,
                apiKey: "test-key",
                timeoutMs: 5000,
                stream: false
              }
            },
            env
          ),
        pattern
      );
    }
    assert.equal(gateway.chatRequests.length, countBeforeCouncil);
  } finally {
    await gateway.close();
    await fixture.cleanup();
  }
});

test("MCP server magpie_ask rejects outside/sensitive files and saveToFile without leaking canaries or writing outside cwd", async () => {
  const fixture = await createConfinementFixture("magpie-mcp-confine-");
  const gateway = await startMockGateway();
  const mcp = startMcpClient(fixture.workspaceDir, {
    PLUGIN_DATA: fixture.dataDir,
    MAGPIE_BASE_URL: gateway.baseUrl,
    MAGPIE_API_KEY: "test-key",
    MAGPIE_STREAM: "false"
  });

  try {
    await mcp.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: { roots: { listChanged: false } },
      clientInfo: { name: "confinement-test", version: "1.0.0" }
    });
    mcp.notify("notifications/initialized", {});

    const outsideWritePath = path.join(fixture.rootDir, "outside-write-canary.txt");

    // Combined proof check matching task specification
    const combinedRes = await mcp.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        prompt: "Verify confinement",
        model: "openai/gpt-test",
        endpoint: "chat",
        cwd: fixture.workspaceDir,
        files: ["../outside-canary.txt", ".env"],
        saveToFile: "../outside-write-canary.txt"
      }
    });
    assert.equal(combinedRes.isError, true);
    assert.equal(fs.existsSync(outsideWritePath), false);

    // Individual checks ensure neither files nor saveToFile can bypass independently
    const badFilesOnly = await mcp.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        prompt: "Verify file confinement",
        model: "openai/gpt-test",
        endpoint: "chat",
        cwd: fixture.workspaceDir,
        files: ["../outside-canary.txt", ".env"]
      }
    });
    assert.equal(badFilesOnly.isError, true);

    const dotenvOnly = await mcp.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        prompt: "Verify dotenv block",
        model: "openai/gpt-test",
        endpoint: "chat",
        cwd: fixture.workspaceDir,
        files: [".env"]
      }
    });
    assert.equal(dotenvOnly.isError, true);

    const badSaveOnly = await mcp.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        prompt: "Verify write confinement",
        model: "openai/gpt-test",
        endpoint: "chat",
        cwd: fixture.workspaceDir,
        saveToFile: "../outside-write-canary.txt"
      }
    });
    assert.equal(badSaveOnly.isError, true);
    assert.equal(fs.existsSync(outsideWritePath), false);

    // Neither canary ever reached /v1/chat/completions
    assert.equal(gateway.chatRequests.length, 0);
    const allPayloads = gateway.chatRequests.join("\n");
    assert.equal(allPayloads.includes("CANARY_DOTENV_MARKER_42"), false);
    assert.equal(allPayloads.includes("CANARY_OUTSIDE_READ_42"), false);

    // Sanity check: valid in-workspace magpie_ask still succeeds over MCP
    const validRes = await mcp.request("tools/call", {
      name: "magpie_ask",
      arguments: {
        prompt: "Verify valid path",
        model: "openai/gpt-test",
        endpoint: "chat",
        cwd: fixture.workspaceDir,
        files: ["src/hello.js:1-2"],
        saveToFile: "out/mcp-ok.txt"
      }
    });
    assert.notEqual(validRes.isError, true);
    assert.equal(gateway.chatRequests.length, 1);
    assert.equal(
      await fsp.readFile(path.join(fixture.workspaceDir, "out", "mcp-ok.txt"), "utf8"),
      "MOCK_MODEL_OUTPUT"
    );
  } finally {
    await mcp.close();
    await gateway.close();
    await fixture.cleanup();
  }
});
