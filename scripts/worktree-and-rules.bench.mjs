import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  cleanupSwarmWorktrees,
  createWorkerWorktree,
  mergeSwarmWorktrees
} from "./worktree-manager.mjs";
import { loadWorkspaceRules } from "./workspace-rules.mjs";

function runGitSync(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function initTempGitRepo(prefix) {
  const repoDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), `${prefix}data-`));
  runGitSync(["init"], repoDir);
  runGitSync(["config", "user.email", "bench@magpie.local"], repoDir);
  runGitSync(["config", "user.name", "Magpie Bench"], repoDir);
  runGitSync(["config", "core.autocrlf", "false"], repoDir);
  return { repoDir, dataDir };
}

async function benchWorktrees(workerCount, runs = 3) {
  const mergeTimes = [];
  const cleanupTimes = [];

  for (let run = 0; run < runs; run++) {
    const { repoDir, dataDir } = await initTempGitRepo(`magpie-bench-wt${workerCount}-`);
    try {
      await fsp.mkdir(path.join(repoDir, "src"), { recursive: true });
      for (let i = 0; i < workerCount; i++) {
        await fsp.writeFile(path.join(repoDir, "src", `file-${i}.js`), `export const v = ${i};\n`, "utf8");
      }
      runGitSync(["add", "."], repoDir);
      runGitSync(["commit", "-m", "initial"], repoDir);

      const workers = [];
      for (let i = 0; i < workerCount; i++) {
        const wt = await createWorkerWorktree({
          swarmId: `bench-${workerCount}-${run}`,
          workerName: `worker-${i}`,
          workspaceRoot: repoDir,
          dataDir
        });
        await fsp.writeFile(
          path.join(wt.worktreePath, "src", `file-${i}.js`),
          `export const v = ${i + 100};\n`,
          "utf8"
        );
        await fsp.writeFile(
          path.join(wt.worktreePath, "src", `added-${i}.js`),
          `export const a = ${i};\n`,
          "utf8"
        );
        workers.push({
          name: `worker-${i}`,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseCommit: wt.baseCommit
        });
      }

      const tMerge0 = performance.now();
      const mergeRes = await mergeSwarmWorktrees({ workspaceRoot: repoDir, workers });
      mergeTimes.push(performance.now() - tMerge0);
      if (!mergeRes.ok) {
        throw new Error(`Unexpected merge conflicts: ${JSON.stringify(mergeRes.conflicts)}`);
      }

      const tClean0 = performance.now();
      const cleanRes = await cleanupSwarmWorktrees({ workspaceRoot: repoDir, worktrees: workers });
      cleanupTimes.push(performance.now() - tClean0);
      if (cleanRes.errors.length > 0) {
        throw new Error(`Unexpected cleanup errors: ${JSON.stringify(cleanRes.errors)}`);
      }
    } finally {
      await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    workerCount,
    mergeMedianMs: median(mergeTimes),
    cleanupMedianMs: median(cleanupTimes)
  };
}

async function benchRulePreload(workerCount = 8, runs = 3) {
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-bench-rules-"));
  try {
    await fsp.mkdir(path.join(rootDir, ".agents", "rules"), { recursive: true });
    await fsp.writeFile(path.join(rootDir, "AGENTS.md"), "# Workspace Rules\nAlways write tests.\n", "utf8");
    for (let i = 0; i < 6; i++) {
      await fsp.writeFile(
        path.join(rootDir, ".agents", "rules", `rule-${i}.md`),
        `---\ntrigger: glob\nglobs: "src/**/*.js"\ndescription: Rule ${i}\n---\nRule body ${i}\n`,
        "utf8"
      );
    }

    const singleTimes = [];
    const repeatedTimes = [];
    for (let run = 0; run < runs; run++) {
      const tSingle0 = performance.now();
      await loadWorkspaceRules(rootDir);
      singleTimes.push(performance.now() - tSingle0);

      const tRep0 = performance.now();
      for (let i = 0; i < workerCount; i++) {
        await loadWorkspaceRules(rootDir);
      }
      repeatedTimes.push(performance.now() - tRep0);
    }

    return {
      workerCount,
      singleMedianMs: median(singleTimes),
      repeatedMedianMs: median(repeatedTimes)
    };
  } finally {
    await fsp.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const runs = Math.max(1, Number(process.argv[2]) || 3);
  const wt4 = await benchWorktrees(4, runs);
  const wt8 = await benchWorktrees(8, runs);
  const rules8 = await benchRulePreload(8, runs);

  console.log(`Worktree & Rule Preload Benchmark (${runs}-run median, ${process.platform}):`);
  console.log(`- 4 worktrees mergeSwarmWorktrees:   ${wt4.mergeMedianMs.toFixed(2)} ms`);
  console.log(`- 4 worktrees cleanupSwarmWorktrees: ${wt4.cleanupMedianMs.toFixed(2)} ms`);
  console.log(`- 8 worktrees mergeSwarmWorktrees:   ${wt8.mergeMedianMs.toFixed(2)} ms`);
  console.log(`- 8 worktrees cleanupSwarmWorktrees: ${wt8.cleanupMedianMs.toFixed(2)} ms`);
  console.log(
    `- 8 workers loadWorkspaceRules:      1x=${rules8.singleMedianMs.toFixed(2)} ms vs 8x=${rules8.repeatedMedianMs.toFixed(2)} ms`
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
