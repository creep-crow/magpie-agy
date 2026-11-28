import {
  getMagpieSwarmSnapshot,
  listMagpieSwarms,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  startMagpieSwarm,
  stopMagpieSwarm
} from "./swarm-engine.mjs";

export {
  getMagpieSwarmSnapshot,
  listMagpieSwarms,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  startMagpieSwarm,
  stopMagpieSwarm
};

/**
 * Backward-compatible Magpie Swarm entrypoint backed by the persistent DAG & actor-model
 * `swarm-engine.mjs`. Executes 1..12 autonomous Magpie coding/research/verifier workers
 * directly against the Magpie gateway with shared board communication & optional worktree isolation.
 */
export async function runMagpieSwarm(params = {}, env = process.env) {
  const { swarmId, snapshot, timedOutWaiting } = await startMagpieSwarm(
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
    if (!ok) {
      return {
        ok: false,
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
        finalAnswer: w.lastSummary || "",
        error: w.error || `Worker ended with status "${w.status}".`
      };
    }
    return {
      ok: true,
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
