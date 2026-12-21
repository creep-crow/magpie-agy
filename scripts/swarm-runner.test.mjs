import assert from "node:assert/strict";
import test from "node:test";
import * as swarmEngine from "./swarm-engine.mjs";
import * as swarmRunner from "./swarm-runner.mjs";
import { runMagpieSwarm } from "./swarm-runner.mjs";

test("swarm-runner.mjs re-exports all six swarm-engine lifecycle functions", () => {
  const expectedExports = [
    ["getMagpieSwarmSnapshot", swarmRunner.getMagpieSwarmSnapshot, swarmEngine.getMagpieSwarmSnapshot],
    ["listMagpieSwarms", swarmRunner.listMagpieSwarms, swarmEngine.listMagpieSwarms],
    ["mergeMagpieSwarmWorktrees", swarmRunner.mergeMagpieSwarmWorktrees, swarmEngine.mergeMagpieSwarmWorktrees],
    ["postToMagpieSwarm", swarmRunner.postToMagpieSwarm, swarmEngine.postToMagpieSwarm],
    ["startMagpieSwarm", swarmRunner.startMagpieSwarm, swarmEngine.startMagpieSwarm],
    ["stopMagpieSwarm", swarmRunner.stopMagpieSwarm, swarmEngine.stopMagpieSwarm],
  ];

  for (const [name, runnerFn, engineFn] of expectedExports) {
    assert.equal(typeof runnerFn, "function", `Expected ${name} to be exported as a function`);
    assert.strictEqual(runnerFn, engineFn, `Expected swarm-runner.${name} to strictly re-export swarm-engine.${name}`);
  }
  assert.equal(typeof swarmRunner.runMagpieSwarm, "function");
});

test("runMagpieSwarm forces background: false, forwards params/env, emits DeprecationWarning once, and preserves legacy return shape", async () => {
  const warnings = [];
  const onWarning = (warning) => {
    if (warning?.code === "DEP_MAGPIE_SWARM_RUNNER") {
      warnings.push(warning);
    }
  };
  process.on("warning", onWarning);

  try {
    const calls = [];
    const fakeSnapshot = {
      swarmId: "swarm_compat_1",
      status: "completed",
      wallTimeMs: 4321,
      overlappingFiles: ["src/shared.js"],
      workers: [
        {
          name: "coder",
          role: "author",
          phase: 0,
          dependsOn: [],
          status: "done",
          model: "openai/gpt-5",
          stepsExecuted: 3,
          wakeups: 1,
          filesRead: ["src/a.js"],
          filesModified: ["src/shared.js"],
          verifyResult: { ok: true, exitCode: 0 },
          tokens: { prompt: 120, completion: 45 },
          lastSummary: "Implemented feature A.",
        },
        {
          name: "reviewer",
          role: "verifier",
          phase: 1,
          dependsOn: ["coder"],
          status: "error",
          model: "anthropic/claude-opus-4",
          stepsExecuted: 2,
          wakeups: 1,
          filesRead: ["src/shared.js"],
          filesModified: [],
          verifyResult: { ok: false, exitCode: 1 },
          tokens: { prompt: 80, completion: 20 },
          lastSummary: "Tests failed.",
          error: "Verification command failed.",
        },
        {
          name: "stopped-worker",
          role: "researcher",
          phase: 1,
          dependsOn: [],
          status: "stopped",
          model: "local-alias-without-slash",
          stepsExecuted: 0,
          wakeups: 0,
          filesRead: [],
          filesModified: [],
          verifyResult: null,
          lastSummary: "",
        },
      ],
    };

    const fakeEnv = { MAGPIE_TEST_FLAG: "1" };
    const fakeStart = async (receivedParams, receivedEnv) => {
      calls.push({ receivedParams, receivedEnv });
      return {
        swarmId: fakeSnapshot.swarmId,
        snapshot: fakeSnapshot,
        timedOutWaiting: 0,
      };
    };

    const res = await runMagpieSwarm(
      { title: "Compat Test", background: true, workers: [{ name: "coder", task: "do work" }] },
      fakeEnv,
      { startSwarm: fakeStart },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].receivedParams.background, false, "runMagpieSwarm must override background to false");
    assert.equal(calls[0].receivedParams.title, "Compat Test");
    assert.strictEqual(calls[0].receivedEnv, fakeEnv);

    assert.equal(res.swarmId, "swarm_compat_1");
    assert.strictEqual(res.snapshot, fakeSnapshot);
    assert.equal(res.timedOutWaiting, false);
    assert.equal(res.wallTimeMs, 4321);
    assert.equal(res.totalWorkers, 3);
    assert.equal(res.succeeded, 1);
    assert.deepEqual(res.overlappingFiles, ["src/shared.js"]);
    assert.equal(res.results.length, 3);

    // Succeeded worker
    assert.deepEqual(res.results[0], {
      ok: true,
      name: "coder",
      role: "author",
      phase: 0,
      dependsOn: [],
      status: "done",
      resolvedModel: "openai/gpt-5",
      provider: "openai",
      stepsExecuted: 3,
      wakeups: 1,
      filesRead: ["src/a.js"],
      filesModified: ["src/shared.js"],
      verifyResult: { ok: true, exitCode: 0 },
      totalPromptTokens: 120,
      totalCompletionTokens: 45,
      latencyMs: 4321,
      finalAnswer: "Implemented feature A.",
    });
    assert.equal("error" in res.results[0], false);

    // Failed worker with explicit error
    assert.deepEqual(res.results[1], {
      ok: false,
      name: "reviewer",
      role: "verifier",
      phase: 1,
      dependsOn: ["coder"],
      status: "error",
      resolvedModel: "anthropic/claude-opus-4",
      provider: "anthropic",
      stepsExecuted: 2,
      wakeups: 1,
      filesRead: ["src/shared.js"],
      filesModified: [],
      verifyResult: { ok: false, exitCode: 1 },
      totalPromptTokens: 80,
      totalCompletionTokens: 20,
      latencyMs: 4321,
      finalAnswer: "Tests failed.",
      error: "Verification command failed.",
    });

    // Non-done worker without explicit error or tokens, and model without provider prefix
    assert.deepEqual(res.results[2], {
      ok: false,
      name: "stopped-worker",
      role: "researcher",
      phase: 1,
      dependsOn: [],
      status: "stopped",
      resolvedModel: "local-alias-without-slash",
      provider: "unknown",
      stepsExecuted: 0,
      wakeups: 0,
      filesRead: [],
      filesModified: [],
      verifyResult: null,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      latencyMs: 4321,
      finalAnswer: "",
      error: 'Worker ended with status "stopped".',
    });

    // Second invocation should not emit a duplicate warning, and handles timedOutWaiting truthy + empty workers
    const res2 = await runMagpieSwarm({ workers: [] }, fakeEnv, {
      startSwarm: async () => ({
        swarmId: "swarm_compat_2",
        snapshot: { swarmId: "swarm_compat_2", wallTimeMs: 10 },
        timedOutWaiting: true,
      }),
    });
    assert.equal(res2.timedOutWaiting, true);
    assert.equal(res2.totalWorkers, 0);
    assert.equal(res2.succeeded, 0);
    assert.deepEqual(res2.overlappingFiles, []);
    assert.deepEqual(res2.results, []);

    // Allow process warning event loop turn to flush
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(warnings.length, 1, "Expected exactly one DEP_MAGPIE_SWARM_RUNNER deprecation warning");
    assert.equal(warnings[0].name, "DeprecationWarning");
  } finally {
    process.off("warning", onWarning);
  }
});
