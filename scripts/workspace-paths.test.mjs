import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runMagpieAgentTask, writeFileNoFollow } from "./agent-loop.mjs";
import { canonicalizeExistingPath, resolveConfinedPath } from "./workspace-paths.mjs";

async function withTempDirs(fn) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-workspace-paths-"));
  const workspaceDir = path.join(base, "workspace");
  const outsideDir = path.join(base, "outside");
  await fsp.mkdir(workspaceDir, { recursive: true });
  await fsp.mkdir(outsideDir, { recursive: true });
  try {
    await fn({
      base: canonicalizeExistingPath(base),
      workspaceDir: canonicalizeExistingPath(workspaceDir),
      outsideDir: canonicalizeExistingPath(outsideDir)
    });
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
}

test("resolveConfinedPath allows normal files, new files, and in-workspace symlinks", async () => {
  await withTempDirs(async ({ workspaceDir }) => {
    const subDir = path.join(workspaceDir, "src");
    await fsp.mkdir(subDir, { recursive: true });
    const realFile = path.join(subDir, "app.js");
    await fsp.writeFile(realFile, "export const ok = true;\n", "utf8");

    const insideLink = path.join(workspaceDir, "app-link.js");
    fs.symlinkSync(path.join("src", "app.js"), insideLink);

    const danglingInsideLink = path.join(workspaceDir, "future-link.js");
    fs.symlinkSync(path.join("src", "future.js"), danglingInsideLink);

    assert.equal(resolveConfinedPath("src/app.js", workspaceDir, { forWrite: true }), realFile);
    assert.equal(
      resolveConfinedPath("src/new-file.js", workspaceDir, { forWrite: true }),
      path.join(subDir, "new-file.js")
    );
    assert.equal(resolveConfinedPath("app-link.js", workspaceDir, { forWrite: true }), realFile);
    assert.equal(
      resolveConfinedPath("future-link.js", workspaceDir, { forWrite: true }),
      path.join(subDir, "future.js")
    );
  });
});

test("resolveConfinedPath rejects dangling symlinks escaping workspaceRoot (absolute, relative, and directory)", async () => {
  await withTempDirs(async ({ workspaceDir, outsideDir }) => {
    const absTarget = path.join(outsideDir, "canary.txt");
    fs.symlinkSync(absTarget, path.join(workspaceDir, "abs-dangling.txt"));

    const subDir = path.join(workspaceDir, "nested");
    await fsp.mkdir(subDir, { recursive: true });
    fs.symlinkSync("../../outside/rel-canary.txt", path.join(subDir, "rel-dangling.txt"));

    const outsideSubDir = path.join(outsideDir, "nonexistent-dir");
    fs.symlinkSync(outsideSubDir, path.join(workspaceDir, "dir-link"));

    assert.throws(
      () => resolveConfinedPath("abs-dangling.txt", workspaceDir, { forWrite: true }),
      /escapes workspace boundary/
    );
    assert.throws(
      () => resolveConfinedPath("abs-dangling.txt", workspaceDir, { forWrite: false }),
      /escapes workspace boundary/
    );
    assert.throws(
      () => resolveConfinedPath("nested/rel-dangling.txt", workspaceDir, { forWrite: true }),
      /escapes workspace boundary/
    );
    assert.throws(
      () => resolveConfinedPath("dir-link/deep/file.txt", workspaceDir, { forWrite: true }),
      /escapes workspace boundary/
    );
  });
});

test("resolveConfinedPath rejects dangling symlinks to .env and .git/hooks/pre-commit", async () => {
  await withTempDirs(async ({ workspaceDir }) => {
    await fsp.mkdir(path.join(workspaceDir, ".git", "hooks"), { recursive: true });

    fs.symlinkSync(".env", path.join(workspaceDir, "env-link.txt"));
    fs.symlinkSync(".env.local", path.join(workspaceDir, "env-local-link.txt"));
    fs.symlinkSync(
      path.join(".git", "hooks", "pre-commit"),
      path.join(workspaceDir, "hook-link.sh")
    );

    assert.throws(
      () => resolveConfinedPath("env-link.txt", workspaceDir, { forWrite: true }),
      /restricted in autonomous agent mode/
    );
    assert.throws(
      () => resolveConfinedPath("env-local-link.txt", workspaceDir, { forWrite: false }),
      /restricted in autonomous agent mode/
    );
    assert.throws(
      () => resolveConfinedPath("hook-link.sh", workspaceDir, { forWrite: true }),
      /Writing inside \.git directory is forbidden/
    );
  });
});

test("resolveConfinedPath handles multi-hop chains and rejects symlink loops", async () => {
  await withTempDirs(async ({ workspaceDir, outsideDir }) => {
    // Multi-hop escaping chain: hop1 -> hop2 -> outside/hop-target.txt
    fs.symlinkSync(path.join(outsideDir, "hop-target.txt"), path.join(workspaceDir, "hop2"));
    fs.symlinkSync("hop2", path.join(workspaceDir, "hop1"));

    assert.throws(
      () => resolveConfinedPath("hop1", workspaceDir, { forWrite: true }),
      /escapes workspace boundary/
    );

    // Multi-hop in-workspace chain: ok1 -> ok2 -> final.txt
    fs.symlinkSync("final.txt", path.join(workspaceDir, "ok2"));
    fs.symlinkSync("ok2", path.join(workspaceDir, "ok1"));
    assert.equal(
      resolveConfinedPath("ok1", workspaceDir, { forWrite: true }),
      path.join(workspaceDir, "final.txt")
    );

    // 2-node symlink loop: loopA -> loopB -> loopA
    fs.symlinkSync("loopB", path.join(workspaceDir, "loopA"));
    fs.symlinkSync("loopA", path.join(workspaceDir, "loopB"));
    assert.throws(
      () => resolveConfinedPath("loopA", workspaceDir, { forWrite: true }),
      /Symlink loop detected/
    );

    // Self-loop: selfLoop -> selfLoop
    fs.symlinkSync("selfLoop", path.join(workspaceDir, "selfLoop"));
    assert.throws(
      () => resolveConfinedPath("selfLoop", workspaceDir, { forWrite: false }),
      /Symlink loop detected/
    );
  });
});

test("resolveConfinedPath handles symlinked workspaceRoot (e.g. macOS /var -> /private/var)", async () => {
  await withTempDirs(async ({ base, workspaceDir }) => {
    const symlinkedRoot = path.join(base, "workspace-alias");
    fs.symlinkSync(workspaceDir, symlinkedRoot);

    const expected = path.join(workspaceDir, "hello.txt");
    assert.equal(resolveConfinedPath("hello.txt", symlinkedRoot, { forWrite: true }), expected);
    assert.equal(
      resolveConfinedPath(path.join(symlinkedRoot, "hello.txt"), symlinkedRoot, { forWrite: true }),
      expected
    );
  });
});

test(
  "resolveConfinedPath distinguishes literal backslash filenames from nested paths on POSIX",
  { skip: process.platform === "win32" },
  async () => {
    await withTempDirs(async ({ workspaceDir, outsideDir }) => {
      const backslashFile = path.join(workspaceDir, "dir\\file.txt");
      const nestedDir = path.join(workspaceDir, "dir");
      const nestedFile = path.join(nestedDir, "file.txt");

      await fsp.mkdir(nestedDir, { recursive: true });
      await fsp.writeFile(backslashFile, "literal-backslash\n", "utf8");
      await fsp.writeFile(nestedFile, "nested-path\n", "utf8");

      const resolvedBackslash = resolveConfinedPath("dir\\file.txt", workspaceDir, { forWrite: true });
      const resolvedNested = resolveConfinedPath("dir/file.txt", workspaceDir, { forWrite: true });

      assert.equal(resolvedBackslash, backslashFile);
      assert.equal(resolvedNested, nestedFile);
      assert.notEqual(resolvedBackslash, resolvedNested);
      assert.equal(await fsp.readFile(resolvedBackslash, "utf8"), "literal-backslash\n");
      assert.equal(await fsp.readFile(resolvedNested, "utf8"), "nested-path\n");

      // Relative and absolute symlinks targeting each distinct file
      fs.symlinkSync("dir\\file.txt", path.join(workspaceDir, "rel-link-backslash"));
      fs.symlinkSync("dir/file.txt", path.join(workspaceDir, "rel-link-nested"));
      fs.symlinkSync(backslashFile, path.join(workspaceDir, "abs-link-backslash"));

      assert.equal(
        resolveConfinedPath("rel-link-backslash", workspaceDir, { forWrite: true }),
        backslashFile
      );
      assert.equal(
        resolveConfinedPath("rel-link-nested", workspaceDir, { forWrite: true }),
        nestedFile
      );
      assert.equal(
        resolveConfinedPath("abs-link-backslash", workspaceDir, { forWrite: true }),
        backslashFile
      );

      // Symlink whose own filename contains a backslash must not be confused with a safe nested file
      const escapeDir = path.join(workspaceDir, "escape");
      const safeNested = path.join(escapeDir, "link.txt");
      await fsp.mkdir(escapeDir, { recursive: true });
      await fsp.writeFile(safeNested, "safe\n", "utf8");
      fs.symlinkSync(
        path.join(outsideDir, "escaped.txt"),
        path.join(workspaceDir, "escape\\link.txt")
      );

      assert.equal(resolveConfinedPath("escape/link.txt", workspaceDir, { forWrite: true }), safeNested);
      assert.throws(
        () => resolveConfinedPath("escape\\link.txt", workspaceDir, { forWrite: true }),
        /escapes workspace boundary/
      );
    });
  }
);

test("writeFileNoFollow writes regular files and refuses symlinks without creating targets", async () => {
  await withTempDirs(async ({ workspaceDir, outsideDir }) => {
    const regularFile = path.join(workspaceDir, "regular.txt");
    await writeFileNoFollow(regularFile, "v1\n");
    assert.equal(await fsp.readFile(regularFile, "utf8"), "v1\n");
    await writeFileNoFollow(regularFile, "v2\n");
    assert.equal(await fsp.readFile(regularFile, "utf8"), "v2\n");

    const danglingTarget = path.join(outsideDir, "should-not-exist.txt");
    const danglingLink = path.join(workspaceDir, "dangling-link.txt");
    fs.symlinkSync(danglingTarget, danglingLink);

    await assert.rejects(
      () => writeFileNoFollow(danglingLink, "pwned\n"),
      /Refusing to write through symbolic link/
    );
    assert.equal(fs.existsSync(danglingTarget), false);

    const existingTarget = path.join(outsideDir, "existing.txt");
    await fsp.writeFile(existingTarget, "original\n", "utf8");
    const liveLink = path.join(workspaceDir, "live-link.txt");
    fs.symlinkSync(existingTarget, liveLink);

    await assert.rejects(
      () => writeFileNoFollow(liveLink, "overwritten\n"),
      /Refusing to write through symbolic link/
    );
    assert.equal(await fsp.readFile(existingTarget, "utf8"), "original\n");
  });
});

test("agent write_file rejects dangling outside, .env, .git, and loop symlinks while allowing in-workspace writes", async () => {
  await withTempDirs(async ({ base, workspaceDir, outsideDir }) => {
    await fsp.mkdir(path.join(workspaceDir, ".git", "hooks"), { recursive: true });

    const canaryTarget = path.join(outsideDir, "canary.txt");
    fs.symlinkSync(canaryTarget, path.join(workspaceDir, "canary-link.txt"));

    const envTarget = path.join(workspaceDir, ".env");
    fs.symlinkSync(".env", path.join(workspaceDir, "env-link.txt"));

    const hookTarget = path.join(workspaceDir, ".git", "hooks", "pre-commit");
    fs.symlinkSync(".git/hooks/pre-commit", path.join(workspaceDir, "hook-link.sh"));

    fs.symlinkSync("loop-b", path.join(workspaceDir, "loop-a"));
    fs.symlinkSync("loop-a", path.join(workspaceDir, "loop-b"));

    fs.symlinkSync("safe-target.txt", path.join(workspaceDir, "safe-link.txt"));

    let turn = 0;
    const toolResultsSeen = [];

    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (req.url === "/v1/models" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "openai/mock-coder" }] }));
        return;
      }

      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        const body = JSON.parse(rawBody || "{}");
        for (const msg of body.messages || []) {
          if (msg.role === "tool" && !toolResultsSeen.some((r) => r.id === msg.tool_call_id)) {
            toolResultsSeen.push({ id: msg.tool_call_id, content: String(msg.content || "") });
          }
        }
        turn += 1;
        res.writeHead(200, { "Content-Type": "application/json" });

        if (turn === 1) {
          res.end(
            JSON.stringify({
              id: "chatcmpl-1",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_outside",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "canary-link.txt",
                            content: "CANARY_OUTSIDE_WRITE_MARKER\n"
                          })
                        }
                      },
                      {
                        id: "call_env",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "env-link.txt",
                            content: "SECRET=1\n"
                          })
                        }
                      },
                      {
                        id: "call_git",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "hook-link.sh",
                            content: "#!/bin/sh\necho pwned\n"
                          })
                        }
                      },
                      {
                        id: "call_loop",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "loop-a",
                            content: "loop\n"
                          })
                        }
                      },
                      {
                        id: "call_safe",
                        type: "function",
                        function: {
                          name: "write_file",
                          arguments: JSON.stringify({
                            path: "safe-link.txt",
                            content: "SAFE_IN_WORKSPACE\n"
                          })
                        }
                      }
                    ]
                  }
                }
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
            })
          );
          return;
        }

        res.end(
          JSON.stringify({
            id: "chatcmpl-2",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: "Done testing writes." }
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          })
        );
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const dataDir = path.join(base, "plugin-data");
    await fsp.mkdir(dataDir, { recursive: true });

    try {
      await runMagpieAgentTask(
        {
          task: "Attempt symlink writes",
          model: "openai/mock-coder",
          endpoint: "chat",
          workspaceRoot: workspaceDir,
          allowWrite: true,
          allowShell: false,
          inheritWorkspaceRules: false,
          maxSteps: 4,
          configOverrides: {
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "test-key"
          }
        },
        { ...process.env, PLUGIN_DATA: dataDir }
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }

    assert.equal(fs.existsSync(canaryTarget), false, "Outside canary target must not be created");
    assert.equal(fs.existsSync(envTarget), false, ".env target must not be created");
    assert.equal(fs.existsSync(hookTarget), false, ".git hook target must not be created");
    assert.equal(
      await fsp.readFile(path.join(workspaceDir, "safe-target.txt"), "utf8"),
      "SAFE_IN_WORKSPACE\n",
      "Valid in-workspace symlink target should be written"
    );

    const byId = Object.fromEntries(toolResultsSeen.map((r) => [r.id, r.content]));
    assert.match(byId.call_outside || "", /escapes workspace boundary/);
    assert.match(byId.call_env || "", /restricted in autonomous agent mode/);
    assert.match(byId.call_git || "", /Writing inside \.git directory is forbidden/);
    assert.match(byId.call_loop || "", /Symlink loop detected/);
    assert.match(byId.call_safe || "", /Wrote \d+ bytes to safe-target\.txt/);
  });
});
