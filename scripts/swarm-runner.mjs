import { resolveRuntimeConfig } from "./config.mjs";
import { fetchMagpieModels } from "./magpie-client.mjs";
import {
  canonicalizeExistingPath,
  runMagpieAgentTask,
  walkWorkspaceFiles
} from "./agent-loop.mjs";

/**
 * Executes 1..8 autonomous Magpie coding/research/review workers IN PARALLEL
 * directly against the Magpie gateway — eliminating the slow double-hop of
 * spawning native Antigravity Swarm Gemini workers that shell out to CLI.
 */
export async function runMagpieSwarm(params = {}, env = process.env) {
  const workers = Array.isArray(params.workers) ? params.workers.slice(0, 8) : [];
  if (workers.length === 0) {
    throw new Error("'workers' must be a non-empty array of worker specs.");
  }

  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);
  const workspaceRoot = canonicalizeExistingPath(params.workspaceRoot || process.cwd());
  const concurrency = Math.max(1, Math.min(8, Number(params.concurrency) || workers.length));
  const startedAt = Date.now();

  // Pre-fetch model list and workspace file map ONCE and share across every worker!
  const sharedFileMap = [];
  const [{ allowedModels }] = await Promise.all([
    fetchMagpieModels({ config: cfg }),
    walkWorkspaceFiles(workspaceRoot, workspaceRoot, sharedFileMap, 100)
  ]);

  const results = new Array(workers.length);
  let cursor = 0;

  async function runNext() {
    while (true) {
      const idx = cursor++;
      if (idx >= workers.length) return;
      const spec = workers[idx] || {};
      const name = String(spec.name || `worker-${idx + 1}`).trim();
      try {
        const res = await runMagpieAgentTask(
          {
            task: spec.task,
            model: spec.model || params.model,
            workspaceRoot: spec.workspaceRoot || workspaceRoot,
            seedFiles: Array.isArray(spec.seedFiles) ? spec.seedFiles : [],
            allowWrite: spec.allowWrite ?? params.allowWrite ?? false,
            allowShell: spec.allowShell ?? params.allowShell ?? false,
            verifyCommand: spec.verifyCommand ?? params.verifyCommand,
            maxSteps: spec.maxSteps ?? params.maxSteps ?? 12,
            reasoningEffort: spec.reasoningEffort ?? params.reasoningEffort,
            serviceTier: spec.serviceTier ?? params.serviceTier,
            system: [params.system, spec.system].filter(Boolean).join("\n\n"),
            prelistedFiles: sharedFileMap,
            preloadedModels: allowedModels
          },
          env
        );
        results[idx] = { ok: true, name, ...res };
      } catch (err) {
        results[idx] = {
          ok: false,
          name,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, workers.length) }, () => runNext()));

  // Detect any overlapping file edits across parallel workers
  const fileEditors = new Map();
  for (const r of results) {
    if (!r?.ok || !Array.isArray(r.filesModified)) continue;
    for (const f of r.filesModified) {
      if (!fileEditors.has(f)) fileEditors.set(f, []);
      fileEditors.get(f).push(r.name);
    }
  }
  const overlappingFiles = [];
  for (const [file, names] of fileEditors.entries()) {
    if (names.length > 1) overlappingFiles.push({ file, workers: names });
  }

  return {
    wallTimeMs: Date.now() - startedAt,
    totalWorkers: workers.length,
    succeeded: results.filter((r) => r?.ok).length,
    overlappingFiles,
    results
  };
}
