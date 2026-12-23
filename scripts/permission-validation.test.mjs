import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertOptionalBoolean, createMagpieAgentActor, listSavedAgents, runMagpieAgentTask } from "./agent-loop.mjs";
import { MagpieMcpServer } from "./mcp-server.mjs";
import { listMagpieSwarms, startMagpieSwarm } from "./swarm-engine.mjs";

const INVALID_BOOLEANS = [
  { label: 'string "false"', value: "false" },
  { label: 'string "true"', value: "true" },
  { label: "empty string", value: "" },
  { label: "number 1", value: 1 },
  { label: "number 0", value: 0 },
  { label: "null", value: null },
  { label: "plain object", value: {} },
  { label: "array", value: [] },
];

const PRELOADED_MODELS = [{ id: "openai/gpt-5", owned_by: "openai", tool_call: true }];

async function withIsolatedDataDir(fn) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-perm-val-"));
  const env = {
    ...process.env,
    PLUGIN_DATA: tmpDir,
    // Deliberately unreachable gateway so any accidental network/task execution fails loudly
    MAGPIE_BASE_URL: "http://127.0.0.1:1/v1",
  };
  try {
    return await fn({ tmpDir, env });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

test("assertOptionalBoolean accepts undefined and real booleans, rejects non-booleans", () => {
  assert.strictEqual(assertOptionalBoolean(undefined, "allowShell"), undefined);
  assert.strictEqual(assertOptionalBoolean(true, "allowShell"), true);
  assert.strictEqual(assertOptionalBoolean(false, "allowShell"), false);

  for (const { label, value } of INVALID_BOOLEANS) {
    assert.throws(
      () => assertOptionalBoolean(value, "allowShell"),
      (err) => err instanceof Error && /'allowShell' must be a boolean/i.test(err.message),
      `Expected assertOptionalBoolean to reject ${label}`,
    );
    assert.throws(
      () => assertOptionalBoolean(value, "allowWrite", 'Worker "w1"'),
      (err) => err instanceof Error && /Worker "w1": 'allowWrite' must be a boolean/i.test(err.message),
      `Expected assertOptionalBoolean with worker context to reject ${label}`,
    );
  }
});

test("createMagpieAgentActor and runMagpieAgentTask reject non-boolean allowShell/allowWrite before creating tasks", async () => {
  await withIsolatedDataDir(async ({ tmpDir, env }) => {
    for (const field of ["allowShell", "allowWrite"]) {
      for (const { label, value } of INVALID_BOOLEANS) {
        await assert.rejects(
          () =>
            createMagpieAgentActor(
              {
                workspaceRoot: tmpDir,
                [field]: value,
                verifyCommand: field === "allowShell" ? "echo should-not-run" : undefined,
                preloadedModels: PRELOADED_MODELS,
                preloadedRules: null,
                prelistedFiles: [],
              },
              env,
            ),
          (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
          `createMagpieAgentActor must reject ${field}=${label}`,
        );

        // Also test resume path (priorSession / resumeAgentId)
        await assert.rejects(
          () =>
            createMagpieAgentActor(
              {
                workspaceRoot: tmpDir,
                priorSession: { allowWrite: false, allowShell: false, workspaceRoot: tmpDir, messages: [] },
                [field]: value,
                preloadedModels: PRELOADED_MODELS,
                preloadedRules: null,
                prelistedFiles: [],
              },
              env,
            ),
          (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
          `createMagpieAgentActor (resume) must reject ${field}=${label}`,
        );

        await assert.rejects(
          () =>
            runMagpieAgentTask(
              {
                task: "Inspect workspace",
                resumeAgentId: "nonexistent-agent-id",
                workspaceRoot: tmpDir,
                [field]: value,
              },
              env,
            ),
          (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
          `runMagpieAgentTask (resume) must reject ${field}=${label} before loading session`,
        );
      }
    }

    assert.deepEqual(await listSavedAgents(env), [], "No agent sessions should be created on validation failure");
  });
});

test("createMagpieAgentActor preserves default and priorSession inheritance when permission params are omitted", async () => {
  await withIsolatedDataDir(async ({ tmpDir, env }) => {
    const baseParams = {
      workspaceRoot: tmpDir,
      preloadedModels: PRELOADED_MODELS,
      preloadedRules: null,
      prelistedFiles: [],
    };

    // Fresh actor with omitted permissions defaults to false
    const freshActor = await createMagpieAgentActor(baseParams, env);
    assert.strictEqual(freshActor.allowWrite, false);
    assert.strictEqual(freshActor.allowShell, false);

    // Resumed actor with omitted permissions inherits priorSession booleans
    const inheritedTrueActor = await createMagpieAgentActor(
      {
        ...baseParams,
        priorSession: { allowWrite: true, allowShell: true, workspaceRoot: tmpDir, messages: [] },
        verifyCommand: "echo ok",
      },
      env,
    );
    assert.strictEqual(inheritedTrueActor.allowWrite, true);
    assert.strictEqual(inheritedTrueActor.allowShell, true);

    // Resumed actor with priorSession allowShell=false and empty allowedCommands rejects verifyCommand when allowShell is omitted
    await assert.rejects(
      () =>
        createMagpieAgentActor(
          {
            ...baseParams,
            priorSession: { allowWrite: false, allowShell: false, workspaceRoot: tmpDir, messages: [] },
            verifyCommand: "echo nope",
          },
          env,
        ),
      /'verifyCommand' requires 'allowShell: true'/i,
    );

    // Resumed actor with priorSession allowShell=true rejects verifyCommand explicitly denied by deniedCommands
    await assert.rejects(
      () =>
        createMagpieAgentActor(
          {
            ...baseParams,
            priorSession: { allowWrite: false, allowShell: true, workspaceRoot: tmpDir, messages: [] },
            deniedCommands: ["echo"],
            verifyCommand: "echo nope",
          },
          env,
        ),
      /blocked by shell policy/i,
    );

    // Resumed actor with explicit boolean overrides priorSession
    const downgradedActor = await createMagpieAgentActor(
      {
        ...baseParams,
        priorSession: { allowWrite: true, allowShell: true, workspaceRoot: tmpDir, messages: [] },
        allowWrite: false,
        allowShell: false,
      },
      env,
    );
    assert.strictEqual(downgradedActor.allowWrite, false);
    assert.strictEqual(downgradedActor.allowShell, false);

    // Corrupted non-boolean string in priorSession must NOT escalate to true
    const corruptedPriorActor = await createMagpieAgentActor(
      {
        ...baseParams,
        priorSession: { allowWrite: "false", allowShell: "false", workspaceRoot: tmpDir, messages: [] },
      },
      env,
    );
    assert.strictEqual(corruptedPriorActor.allowWrite, false);
    assert.strictEqual(corruptedPriorActor.allowShell, false);
  });
});

test("startMagpieSwarm rejects non-boolean top-level and worker allowShell/allowWrite before creating swarms", async () => {
  await withIsolatedDataDir(async ({ tmpDir, env }) => {
    for (const field of ["allowShell", "allowWrite"]) {
      for (const { label, value } of INVALID_BOOLEANS) {
        // Top-level invalid permission
        await assert.rejects(
          () =>
            startMagpieSwarm(
              {
                workspaceRoot: tmpDir,
                [field]: value,
                verifyCommand: field === "allowShell" ? "echo should-not-run" : undefined,
                workers: [{ name: "w1", task: "Check repo" }],
              },
              env,
            ),
          (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
          `startMagpieSwarm must reject top-level ${field}=${label}`,
        );

        // Worker-level invalid permission
        await assert.rejects(
          () =>
            startMagpieSwarm(
              {
                workspaceRoot: tmpDir,
                allowWrite: false,
                allowShell: false,
                workers: [
                  {
                    name: "worker-alpha",
                    task: "Check repo",
                    [field]: value,
                    verifyCommand: field === "allowShell" ? "echo should-not-run" : undefined,
                  },
                ],
              },
              env,
            ),
          (err) =>
            err instanceof Error &&
            /Worker "worker-alpha"/i.test(err.message) &&
            new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
          `startMagpieSwarm must reject worker-level ${field}=${label}`,
        );
      }
    }

    assert.deepEqual(await listMagpieSwarms(env), [], "No swarms should be created on validation failure");
  });
});

test("MCP entry points reject non-boolean allowShell/allowWrite at top-level, worker, and resume paths before task creation", async () => {
  await withIsolatedDataDir(async ({ tmpDir, env }) => {
    const prevPluginData = process.env.PLUGIN_DATA;
    const prevBaseUrl = process.env.MAGPIE_BASE_URL;
    process.env.PLUGIN_DATA = env.PLUGIN_DATA;
    process.env.MAGPIE_BASE_URL = env.MAGPIE_BASE_URL;

    try {
      const server = new MagpieMcpServer();

      for (const field of ["allowShell", "allowWrite"]) {
        for (const { label, value } of INVALID_BOOLEANS) {
          // 1. magpie_agent_task (fresh)
          await assert.rejects(
            () =>
              server.handleToolCall("magpie_agent_task", {
                task: "Inspect files",
                workspaceRoot: tmpDir,
                [field]: value,
                verifyCommand: field === "allowShell" ? "echo nope" : undefined,
              }),
            (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
            `magpie_agent_task must reject ${field}=${label}`,
          );

          // 2. magpie_agent_task (resume)
          await assert.rejects(
            () =>
              server.handleToolCall("magpie_agent_task", {
                task: "Resume inspection",
                resumeAgentId: "missing-session",
                [field]: value,
              }),
            (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
            `magpie_agent_task (resume) must reject ${field}=${label}`,
          );

          // 3. magpie_swarm (top-level)
          await assert.rejects(
            () =>
              server.handleToolCall("magpie_swarm", {
                workspaceRoot: tmpDir,
                [field]: value,
                verifyCommand: field === "allowShell" ? "echo nope" : undefined,
                workers: [{ name: "w1", task: "Inspect" }],
              }),
            (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
            `magpie_swarm must reject top-level ${field}=${label}`,
          );

          // 4. magpie_swarm (worker-level)
          await assert.rejects(
            () =>
              server.handleToolCall("magpie_swarm", {
                workspaceRoot: tmpDir,
                allowWrite: false,
                allowShell: false,
                workers: [
                  {
                    name: "worker-beta",
                    task: "Inspect",
                    [field]: value,
                    verifyCommand: field === "allowShell" ? "echo nope" : undefined,
                  },
                ],
              }),
            (err) =>
              err instanceof Error &&
              /Worker "worker-beta"/i.test(err.message) &&
              new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
            `magpie_swarm must reject worker-level ${field}=${label}`,
          );

          // 5. magpie_ui_start_swarm (top-level)
          await assert.rejects(
            () =>
              server.handleToolCall("magpie_ui_start_swarm", {
                workspaceRoot: tmpDir,
                [field]: value,
                workers: [{ name: "w1", task: "Inspect" }],
              }),
            (err) => err instanceof Error && new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
            `magpie_ui_start_swarm must reject top-level ${field}=${label}`,
          );

          // 6. magpie_ui_start_swarm (worker-level)
          await assert.rejects(
            () =>
              server.handleToolCall("magpie_ui_start_swarm", {
                workspaceRoot: tmpDir,
                workers: [{ name: "worker-gamma", task: "Inspect", [field]: value }],
              }),
            (err) =>
              err instanceof Error &&
              /Worker "worker-gamma"/i.test(err.message) &&
              new RegExp(`'${field}' must be a boolean`, "i").test(err.message),
            `magpie_ui_start_swarm must reject worker-level ${field}=${label}`,
          );
        }
      }

      assert.deepEqual(await listSavedAgents(env), [], "MCP validation failures must not create saved agents");
      assert.deepEqual(await listMagpieSwarms(env), [], "MCP validation failures must not create swarms");
    } finally {
      if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPluginData;
      if (prevBaseUrl === undefined) delete process.env.MAGPIE_BASE_URL;
      else process.env.MAGPIE_BASE_URL = prevBaseUrl;
    }
  });
});

test("startMagpieSwarm preserves worker permission inheritance, enforces verifyCommand policy, and validates allowedCommands/deniedCommands", async () => {
  await withIsolatedDataDir(async ({ tmpDir, env }) => {
    // Omitted worker.allowShell inherits top-level allowShell=false (default when omitted) -> rejects worker verifyCommand
    await assert.rejects(
      () =>
        startMagpieSwarm(
          {
            workspaceRoot: tmpDir,
            workers: [{ name: "w-inherit-default", task: "Inspect", verifyCommand: "echo nope" }],
          },
          env,
        ),
      /Worker "w-inherit-default" specifies 'verifyCommand' but 'allowShell' is false/i,
    );

    // Explicit worker.allowShell=false overrides top-level allowShell=true -> rejects worker verifyCommand
    await assert.rejects(
      () =>
        startMagpieSwarm(
          {
            workspaceRoot: tmpDir,
            allowShell: true,
            workers: [{ name: "w-override-false", task: "Inspect", allowShell: false, verifyCommand: "echo nope" }],
          },
          env,
        ),
      /Worker "w-override-false" specifies 'verifyCommand' but 'allowShell' is false/i,
    );

    // Top-level verifyCommand with omitted allowShell defaults to allowShell=false -> rejects
    await assert.rejects(
      () =>
        startMagpieSwarm(
          {
            workspaceRoot: tmpDir,
            verifyCommand: "echo nope",
            workers: [{ name: "w1", task: "Inspect" }],
          },
          env,
        ),
      /'verifyCommand' requires 'allowShell: true'/i,
    );

    // Explicitly denied verifyCommand is rejected even when allowShell=true
    await assert.rejects(
      () =>
        startMagpieSwarm(
          {
            workspaceRoot: tmpDir,
            allowShell: true,
            deniedCommands: ["echo"],
            verifyCommand: "echo nope",
            workers: [{ name: "w1", task: "Inspect" }],
          },
          env,
        ),
      /blocked by shell policy/i,
    );

    for (const field of ["allowedCommands", "deniedCommands"]) {
      for (const bad of ["npm test", 123, null, {}, [123]]) {
        await assert.rejects(
          () =>
            startMagpieSwarm(
              {
                workspaceRoot: tmpDir,
                [field]: bad,
                workers: [{ name: "w1", task: "Inspect" }],
              },
              env,
            ),
          (err) => err instanceof Error && new RegExp(`'${field}`, "i").test(err.message),
          `startMagpieSwarm must reject invalid top-level ${field}`,
        );

        await assert.rejects(
          () =>
            startMagpieSwarm(
              {
                workspaceRoot: tmpDir,
                workers: [{ name: "w-bad-policy", task: "Inspect", [field]: bad }],
              },
              env,
            ),
          (err) =>
            err instanceof Error &&
            /Worker "w-bad-policy"/i.test(err.message) &&
            new RegExp(`'${field}`, "i").test(err.message),
          `startMagpieSwarm must reject invalid worker-level ${field}`,
        );
      }
    }

    assert.deepEqual(await listMagpieSwarms(env), [], "No swarms should be created on validation failure");
  });
});
