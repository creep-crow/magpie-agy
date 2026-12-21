import {
  getMagpieSwarmSnapshot,
  listMagpieSwarms,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  startMagpieSwarm,
  stopMagpieSwarm
} from "./swarm-engine.mjs";

/**
 * @deprecated Import lifecycle helpers directly from `./swarm-engine.mjs` instead.
 * This compatibility wrapper will be removed in a future breaking release.
 */
export {
  getMagpieSwarmSnapshot,
  listMagpieSwarms,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  startMagpieSwarm,
  stopMagpieSwarm
};

let deprecationWarned = false;

function emitDeprecationWarning() {
  if (deprecationWarned) return;
  deprecationWarned = true;
  process.emitWarning(
    "`scripts/swarm-runner.mjs` (`runMagpieSwarm`) is deprecated and will be removed in a future breaking release. Import `startMagpieSwarm` directly from `./scripts/swarm-engine.mjs` instead.",
    {
      type: "DeprecationWarning",
      code: "DEP_MAGPIE_SWARM_RUNNER"
    }
  );
}

/**
 * @deprecated Use `startMagpieSwarm` from `./swarm-engine.mjs` directly.
 *
 * Migration example:
 * ```js
 * // Before (deprecated):
 * import { runMagpieSwarm } from "./scripts/swarm-runner.mjs";
 * const { swarmId, results, succeeded, totalWorkers } = await runMagpieSwarm(params);
 *
 * // After (recommended):
 * import { startMagpieSwarm } from "./scripts/swarm-engine.mjs";
 * const { swarmId, snapshot, timedOutWaiting } = await startMagpieSwarm({
 *   ...params,
 *   background: false
 * });
 * const succeeded = (snapshot.workers || []).filter((w) => w.status === "done").length;
 * ```
 *
 * Backward-compatible Magpie Swarm entrypoint backed by the persistent DAG & actor-model
 * `swarm-engine.mjs`. Executes 1..12 autonomous Magpie coding/research/verifier workers
 * directly against the Magpie gateway with shared board communication & optional worktree isolation.
 */
export async function runMagpieSwarm(params = {}, env = process.env, options = {}) {
  emitDeprecationWarning();
  const startSwarm = typeof options?.startSwarm === "function" ? options.startSwarm : startMagpieSwarm;

  const { swarmId, snapshot, timedOutWaiting } = await startSwarm(
    {
      ...params,
      background: false
    },
    env
  );

  const results = (snapshot.workers || []).map((w) => {
    const ok = w.status === "done";
    const provider =
      typeof w.model === "string" && w.model.includes("/")
        ? w.model.split("/")[0]
        : "unknown";
    const base = {
      ok,
      name: w.name,
      role: w.role,
      phase: w.phase,
      dependsOn: w.dependsOn,
      status: w.status,
      resolvedModel: w.model,
      provider,
      stepsExecuted: w.stepsExecuted,
      wakeups: w.wakeups,
      filesRead: w.filesRead,
      filesModified: w.filesModified,
      verifyResult: w.verifyResult,
      totalPromptTokens: w.tokens?.prompt || 0,
      totalCompletionTokens: w.tokens?.completion || 0,
      latencyMs: snapshot.wallTimeMs,
      finalAnswer: w.lastSummary || ""
    };
    if (!ok) {
      return {
        ...base,
        error: w.error || `Worker ended with status "${w.status}".`
      };
    }
    return base;
  });

  return {
    swarmId,
    snapshot,
    timedOutWaiting: Boolean(timedOutWaiting),
    wallTimeMs: snapshot.wallTimeMs,
    totalWorkers: results.length,
    succeeded: results.filter((r) => r.ok).length,
    overlappingFiles: snapshot.overlappingFiles || [],
    results
  };
}
