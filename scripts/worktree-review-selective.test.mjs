import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MagpieMcpServer } from "./mcp-server.mjs";
import {
  discardMagpieSwarmWorktrees,
  getMagpieSwarmSnapshot,
  mergeMagpieSwarmWorktrees,
  postToMagpieSwarm,
  previewMagpieSwarmWorktrees,
  retryFailedWorkers,
  startMagpieSwarm,
} from "./swarm-engine.mjs";
import { createWorkerWorktree, getWorktreeSummary, previewSwarmWorktrees } from "./worktree-manager.mjs";

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function initTempGitRepo(prefix = "magpie-wt-review-") {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  await fsp.mkdir(repoDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  runGit(["init"], repoDir);
  runGit(["config", "user.email", "test@magpie.local"], repoDir);
  runGit(["config", "user.name", "Magpie Test"], repoDir);
  runGit(["config", "core.autocrlf", "false"], repoDir);
  await fsp.writeFile(path.join(repoDir, "README.md"), "# test\nline 2\n", "utf8");
  await fsp.writeFile(path.join(repoDir, "old.txt"), "to be deleted\n", "utf8");
  runGit(["add", "."], repoDir);
  runGit(["commit", "-m", "init"], repoDir);
  const baseCommit = runGit(["rev-parse", "HEAD"], repoDir).trim();

  return { tmpRoot, repoDir, dataDir, baseCommit };
}

async function seedPersistedSwarm({
  dataDir,
  swarmId,
  repoDir,
  baseCommit,
  status = "done",
  ownerPid = null,
  workers,
}) {
  const swarmsDir = path.join(dataDir, "swarms");
  await fsp.mkdir(swarmsDir, { recursive: true });
  const now = new Date().toISOString();
  const payload = {
    swarmId,
    title: "Worktree Review Test Swarm",
    objective: "Test selective merge and diff review",
    status,
    ownerPid,
    mode: "worktree",
    workspaceRoot: repoDir,
    worktreesCleanedUp: false,
    worktreeCleanupErrors: [],
    worktreeMergeSummary: null,
    worktreeBaseCommit: baseCommit,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    endedAt: now,
    workers,
    board: [],
    events: [],
    usage: { totalTokens: 0, promptTokens: 0, completionTokens: 0 },
  };
  await fsp.writeFile(path.join(swarmsDir, `${swarmId}.json`), JSON.stringify(payload, null, 2), "utf8");
  return payload;
}

test("previewSwarmWorktrees returns tracked, untracked, deleted, binary notices, truncation, and never mutates repoRoot", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-preview-");
  try {
    const wtAlpha = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: "swarm-prev",
      workerName: "alpha",
      dataDir,
      baseCommit,
    });
    const wtBeta = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: "swarm-prev",
      workerName: "beta",
      dataDir,
      baseCommit,
    });

    // Alpha: tracked modification, untracked text file, deleted file, untracked binary file
    await fsp.writeFile(path.join(wtAlpha.worktreePath, "README.md"), "# test\nline 2\nalpha edit\n", "utf8");
    await fsp.writeFile(path.join(wtAlpha.worktreePath, "new-alpha.txt"), "hello from alpha\nsecond line\n", "utf8");
    await fsp.unlink(path.join(wtAlpha.worktreePath, "old.txt"));
    await fsp.writeFile(path.join(wtAlpha.worktreePath, "logo.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));

    // Beta: large file to trigger byte/line cap + overlapping edit to README.md
    const bigLines = Array.from({ length: 120 }, (_, i) => `beta line ${i + 1}: ${"x".repeat(60)}`).join("\n");
    await fsp.writeFile(path.join(wtBeta.worktreePath, "README.md"), "# test\nline 2\nbeta conflict\n", "utf8");
    await fsp.writeFile(path.join(wtBeta.worktreePath, "big.txt"), `${bigLines}\n`, "utf8");

    const headBefore = runGit(["rev-parse", "HEAD"], repoDir).trim();
    const statusBefore = runGit(["status", "--porcelain"], repoDir);

    const preview = await previewSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        { name: "alpha", worktreePath: wtAlpha.worktreePath, baseCommit },
        { name: "beta", worktreePath: wtBeta.worktreePath, baseCommit },
      ],
      maxBytes: 4096,
    });

    assert.equal(preview.repoRoot, repoDir);
    assert.equal(preview.workers.length, 2);
    assert.equal(preview.truncated, true);

    // Overlapping README.md must surface as a preflight conflict
    assert.ok(preview.conflicts.some((c) => c.file === "README.md" && c.reason === "worker-overlap"));

    const alphaEntry = preview.workers.find((w) => w.name === "alpha");
    assert.ok(alphaEntry);
    assert.ok(alphaEntry.diffStat.length > 0);
    const alphaByPath = new Map(alphaEntry.files.map((f) => [f.path, f]));
    assert.match(alphaByPath.get("README.md").patch, /\+alpha edit/);
    assert.match(alphaByPath.get("new-alpha.txt").patch, /\+hello from alpha/);
    assert.match(alphaByPath.get("old.txt").patch, /-to be deleted/);
    assert.equal(alphaByPath.get("logo.bin").binary, true);
    assert.match(alphaByPath.get("logo.bin").patch, /Binary file/i);
    assert.ok(alphaEntry.conflicts.some((c) => c.file === "README.md" && c.reason === "worker-overlap"));

    const betaEntry = preview.workers.find((w) => w.name === "beta");
    assert.ok(betaEntry);
    assert.equal(betaEntry.truncated, true);
    const bigFile = betaEntry.files.find((f) => f.path === "big.txt");
    assert.ok(bigFile);
    assert.equal(bigFile.truncated, true);

    // Single-file filter returns patch only for the matching file
    const filtered = await previewSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [{ name: "alpha", worktreePath: wtAlpha.worktreePath, baseCommit }],
      file: "new-alpha.txt",
    });
    assert.equal(filtered.workers.length, 1);
    const filteredNew = filtered.workers[0].files.find((f) => f.path === "new-alpha.txt");
    const filteredReadme = filtered.workers[0].files.find((f) => f.path === "README.md");
    assert.match(filteredNew.patch, /\+hello from alpha/);
    assert.equal(filteredReadme.omitted, true);
    assert.equal(filteredReadme.patch, null);

    // Read-only guarantee: repoRoot HEAD, working tree, and worktrees are untouched
    assert.equal(runGit(["rev-parse", "HEAD"], repoDir).trim(), headBefore);
    assert.equal(runGit(["status", "--porcelain"], repoDir), statusBefore);
    assert.equal(fs.existsSync(wtAlpha.worktreePath), true);
    assert.equal(fs.existsSync(wtBeta.worktreePath), true);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("selective merge enforces DAG dependencies, preserves unselected worktrees, and supports sequential merge", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-sel-merge-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    const swarmId = "swarm-sel-dag";
    const wtApi = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "api",
      dataDir,
      baseCommit,
    });
    const wtUi = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "ui",
      dataDir,
      baseCommit,
    });
    const wtDocs = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "docs",
      dataDir,
      baseCommit,
    });

    await fsp.writeFile(path.join(wtApi.worktreePath, "api.js"), "export const api = 1;\n", "utf8");
    await fsp.writeFile(path.join(wtUi.worktreePath, "ui.js"), "export const ui = 2;\n", "utf8");
    await fsp.writeFile(path.join(wtDocs.worktreePath, "docs.md"), "# Docs\n", "utf8");

    const apiSummary = await getWorktreeSummary(wtApi.worktreePath, baseCommit);
    const uiSummary = await getWorktreeSummary(wtUi.worktreePath, baseCommit);
    const docsSummary = await getWorktreeSummary(wtDocs.worktreePath, baseCommit);

    await seedPersistedSwarm({
      dataDir,
      swarmId,
      repoDir,
      baseCommit,
      workers: [
        {
          name: "api",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtApi.worktreePath,
          worktreeBranch: wtApi.branch,
          filesTouched: apiSummary.changedFiles,
          diffStat: apiSummary.diffStat,
        },
        {
          name: "ui",
          status: "done",
          dependsOn: ["api"],
          isolatedWorktree: true,
          worktreePath: wtUi.worktreePath,
          worktreeBranch: wtUi.branch,
          filesTouched: uiSummary.changedFiles,
          diffStat: uiSummary.diffStat,
        },
        {
          name: "docs",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtDocs.worktreePath,
          worktreeBranch: wtDocs.branch,
          filesTouched: docsSummary.changedFiles,
          diffStat: docsSummary.diffStat,
        },
      ],
    });

    // Persisted snapshot includes diffStat
    const snapBefore = await getMagpieSwarmSnapshot(swarmId, env);
    assert.ok(snapBefore);
    assert.ok(snapBefore.workers.find((w) => w.name === "api")?.diffStat);

    // 1. Selecting downstream "ui" without unmerged dependency "api" must fail with unmerged-dependency
    const { mergeResult: blocked } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["ui"] });
    assert.equal(blocked.ok, false);
    assert.ok(
      blocked.conflicts.some(
        (c) => c.reason === "unmerged-dependency" && Array.isArray(c.workers) && c.workers.includes("ui"),
      ),
    );
    assert.equal(fs.existsSync(path.join(repoDir, "ui.js")), false);
    assert.equal(fs.existsSync(wtUi.worktreePath), true);

    // 2. Selecting only "api" merges api.js and cleans up api worktree while preserving ui and docs
    const { mergeResult: mergeApi } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["api"] });
    assert.equal(mergeApi.ok, true);
    assert.deepEqual(mergeApi.mergedWorkers, ["api"]);
    assert.equal(fs.existsSync(path.join(repoDir, "api.js")), true);
    assert.equal(fs.existsSync(path.join(repoDir, "ui.js")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "docs.md")), false);
    assert.equal(fs.existsSync(wtApi.worktreePath), false);
    assert.equal(fs.existsSync(wtUi.worktreePath), true);
    assert.equal(fs.existsSync(wtDocs.worktreePath), true);

    const snapAfterApi = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterApi.worktreesCleanedUp, false);
    assert.equal(snapAfterApi.workers.find((w) => w.name === "api")?.worktreePath, null);
    assert.equal(snapAfterApi.workers.find((w) => w.name === "ui")?.worktreePath, wtUi.worktreePath);

    // 3. Now that "api" is merged, merging "ui" succeeds sequentially while still preserving "docs"
    const { mergeResult: mergeUi } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["ui"] });
    assert.equal(mergeUi.ok, true);
    assert.deepEqual(mergeUi.mergedWorkers, ["ui"]);
    assert.equal(fs.existsSync(path.join(repoDir, "ui.js")), true);
    assert.equal(fs.existsSync(wtUi.worktreePath), false);
    assert.equal(fs.existsSync(wtDocs.worktreePath), true);

    const snapAfterUi = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapAfterUi.worktreesCleanedUp, false);

    // 4. Merging final worker "docs" marks worktreesCleanedUp=true and records cumulative mergedWorkers
    const { mergeResult: mergeDocs } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["docs"] });
    assert.equal(mergeDocs.ok, true);
    assert.equal(fs.existsSync(path.join(repoDir, "docs.md")), true);
    assert.equal(fs.existsSync(wtDocs.worktreePath), false);

    const snapFinal = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snapFinal.worktreesCleanedUp, true);
    assert.deepEqual(snapFinal.worktreeMergeSummary.mergedWorkers.sort(), ["api", "docs", "ui"]);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("discardMagpieSwarmWorktrees supports selective and full discard without altering swarm terminal status", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-discard-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    const swarmId = "swarm-discard-1";
    const wtA = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "alpha",
      dataDir,
      baseCommit,
    });
    const wtB = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "beta",
      dataDir,
      baseCommit,
    });

    await fsp.writeFile(path.join(wtA.worktreePath, "a.txt"), "alpha\n", "utf8");
    await fsp.writeFile(path.join(wtB.worktreePath, "b.txt"), "beta\n", "utf8");

    await seedPersistedSwarm({
      dataDir,
      swarmId,
      repoDir,
      baseCommit,
      status: "done",
      workers: [
        {
          name: "alpha",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtA.worktreePath,
          worktreeBranch: wtA.branch,
          filesTouched: ["a.txt"],
          diffStat: "1 file changed, 1 insertion(+)",
        },
        {
          name: "beta",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtB.worktreePath,
          worktreeBranch: wtB.branch,
          filesTouched: ["b.txt"],
          diffStat: "1 file changed, 1 insertion(+)",
        },
      ],
    });

    // Selective discard of alpha only
    const { discardResult: res1 } = await discardMagpieSwarmWorktrees(swarmId, env, { workers: ["alpha"] });
    assert.equal(res1.ok, true);
    assert.deepEqual(res1.discardedWorkers, ["alpha"]);
    assert.deepEqual(res1.remainingWorkers, ["beta"]);
    assert.equal(fs.existsSync(wtA.worktreePath), false);
    assert.equal(fs.existsSync(wtB.worktreePath), true);
    assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false);

    const snap1 = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snap1.status, "done");
    assert.equal(snap1.worktreesCleanedUp, false);
    assert.equal(snap1.workers.find((w) => w.name === "alpha")?.worktreePath, null);
    assert.equal(snap1.workers.find((w) => w.name === "beta")?.worktreePath, wtB.worktreePath);

    // Full discard of remaining worktrees
    const { discardResult: res2 } = await discardMagpieSwarmWorktrees(swarmId, env);
    assert.equal(res2.ok, true);
    assert.deepEqual(res2.discardedWorkers, ["beta"]);
    assert.deepEqual(res2.remainingWorkers, []);
    assert.equal(fs.existsSync(wtB.worktreePath), false);

    const snap2 = await getMagpieSwarmSnapshot(swarmId, env);
    assert.equal(snap2.status, "done");
    assert.equal(snap2.worktreesCleanedUp, true);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP tools expose diff preview, selective merge, and selective discard via control and UI tools", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-mcp-wt-");
  const prevDataDir = process.env.MAGPIE_BRIDGE_DATA_DIR;
  process.env.MAGPIE_BRIDGE_DATA_DIR = dataDir;
  try {
    const swarmId = "swarm-mcp-review";
    const wtOne = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "one",
      dataDir,
      baseCommit,
    });
    const wtTwo = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "two",
      dataDir,
      baseCommit,
    });

    await fsp.writeFile(path.join(wtOne.worktreePath, "one.txt"), "worker one\n", "utf8");
    await fsp.writeFile(path.join(wtTwo.worktreePath, "two.txt"), "worker two\n", "utf8");

    await seedPersistedSwarm({
      dataDir,
      swarmId,
      repoDir,
      baseCommit,
      status: "done",
      workers: [
        {
          name: "one",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtOne.worktreePath,
          worktreeBranch: wtOne.branch,
          filesTouched: ["one.txt"],
          diffStat: "1 file changed, 1 insertion(+)",
        },
        {
          name: "two",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtTwo.worktreePath,
          worktreeBranch: wtTwo.branch,
          filesTouched: ["two.txt"],
          diffStat: "1 file changed, 1 insertion(+)",
        },
      ],
    });

    const server = new MagpieMcpServer({
      workspaceDir: repoDir,
      env: { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir },
    });

    // 1. magpie_swarm_control action="diff"
    const diffControl = await server.handleToolCall("magpie_swarm_control", {
      swarmId,
      action: "diff",
      workers: ["one"],
    });
    assert.equal(diffControl.isError, undefined);
    assert.equal(diffControl.structuredContent.diffPreview.workers.length, 1);
    assert.equal(diffControl.structuredContent.diffPreview.workers[0].name, "one");
    assert.match(diffControl.structuredContent.diffPreview.workers[0].files[0].patch, /\+worker one/);

    // 2. magpie_ui_preview_worktree_diff
    const diffUi = await server.handleToolCall("magpie_ui_preview_worktree_diff", {
      swarmId,
      workers: ["two"],
      file: "two.txt",
    });
    assert.equal(diffUi.isError, undefined);
    assert.equal(diffUi.structuredContent.diffPreview.workers.length, 1);
    assert.match(diffUi.structuredContent.diffPreview.workers[0].files[0].patch, /\+worker two/);

    // 3. magpie_ui_merge_worktrees with workers=["one"]
    const mergeUi = await server.handleToolCall("magpie_ui_merge_worktrees", {
      swarmId,
      workers: ["one"],
    });
    assert.equal(mergeUi.isError, undefined);
    assert.equal(mergeUi.structuredContent.mergeResult.ok, true);
    assert.deepEqual(mergeUi.structuredContent.mergeResult.mergedWorkers, ["one"]);
    assert.equal(fs.existsSync(path.join(repoDir, "one.txt")), true);
    assert.equal(fs.existsSync(path.join(repoDir, "two.txt")), false);

    // 4. magpie_ui_discard_worktrees with workers=["two"]
    const discardUi = await server.handleToolCall("magpie_ui_discard_worktrees", {
      swarmId,
      workers: ["two"],
    });
    assert.equal(discardUi.isError, undefined);
    assert.equal(discardUi.structuredContent.discardResult.ok, true);
    assert.deepEqual(discardUi.structuredContent.discardResult.discardedWorkers, ["two"]);
    assert.equal(fs.existsSync(wtTwo.worktreePath), false);
    assert.equal(fs.existsSync(path.join(repoDir, "two.txt")), false);

    // 5. previewMagpieSwarmWorktrees works cleanly when all worktrees are already gone
    const { diffPreview: emptyPreview } = await previewMagpieSwarmWorktrees(swarmId, {
      ...process.env,
      MAGPIE_BRIDGE_DATA_DIR: dataDir,
    });
    assert.equal(emptyPreview.workers.length, 0);
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.MAGPIE_BRIDGE_DATA_DIR;
    } else {
      process.env.MAGPIE_BRIDGE_DATA_DIR = prevDataDir;
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("empty and invalid workers filters are rejected at both engine and MCP layers and leave worktrees intact", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-empty-filter-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  const prevDataDir = process.env.MAGPIE_BRIDGE_DATA_DIR;
  process.env.MAGPIE_BRIDGE_DATA_DIR = dataDir;
  try {
    const swarmId = "swarm-empty-filter";
    const wtA = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "alpha",
      dataDir,
      baseCommit,
    });
    const wtB = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "beta",
      dataDir,
      baseCommit,
    });

    await fsp.writeFile(path.join(wtA.worktreePath, "a.txt"), "alpha\n", "utf8");
    await fsp.writeFile(path.join(wtB.worktreePath, "b.txt"), "beta\n", "utf8");

    await seedPersistedSwarm({
      dataDir,
      swarmId,
      repoDir,
      baseCommit,
      status: "completed",
      workers: [
        {
          name: "alpha",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtA.worktreePath,
          branch: wtA.branch,
          baseCommit,
        },
        {
          name: "beta",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtB.worktreePath,
          branch: wtB.branch,
          baseCommit,
        },
      ],
    });

    const invalidEngineSelections = [[], [""], ["  ", "@"], ["alpha", ""], ["alpha", 42], null, 123, "alpha"];
    for (const badWorkers of invalidEngineSelections) {
      await assert.rejects(() => mergeMagpieSwarmWorktrees(swarmId, env, { workers: badWorkers }), /'workers'/);
      await assert.rejects(() => discardMagpieSwarmWorktrees(swarmId, env, { workers: badWorkers }), /'workers'/);
      await assert.rejects(() => previewMagpieSwarmWorktrees(swarmId, env, { workers: badWorkers }), /'workers'/);
    }

    const server = new MagpieMcpServer({ workspaceDir: repoDir, env });
    const invalidMcpSelections = [[], [""], ["  ", "@"], ["alpha", ""], null, "", "[]", 123];
    for (const badWorkers of invalidMcpSelections) {
      for (const action of ["diff", "merge", "discard"]) {
        await assert.rejects(
          () =>
            server.handleToolCall("magpie_swarm_control", {
              swarmId,
              action,
              workers: badWorkers,
            }),
          /'workers'/,
          `control action=${action} should reject workers=${JSON.stringify(badWorkers)}`,
        );
      }
      for (const toolName of [
        "magpie_ui_preview_worktree_diff",
        "magpie_ui_merge_worktrees",
        "magpie_ui_discard_worktrees",
      ]) {
        await assert.rejects(
          () =>
            server.handleToolCall(toolName, {
              swarmId,
              workers: badWorkers,
            }),
          /'workers'/,
          `${toolName} should reject workers=${JSON.stringify(badWorkers)}`,
        );
      }
    }

    // All worktrees and repoRoot must remain completely untouched
    assert.equal(fs.existsSync(wtA.worktreePath), true);
    assert.equal(fs.existsSync(wtB.worktreePath), true);
    assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "b.txt")), false);

    // Omitting `workers` still targets all workers
    const omittedMerge = await server.handleToolCall("magpie_ui_merge_worktrees", { swarmId });
    assert.equal(omittedMerge.isError, undefined);
    assert.equal(omittedMerge.structuredContent.mergeResult.ok, true);
    assert.deepEqual(omittedMerge.structuredContent.mergeResult.mergedWorkers.sort(), ["alpha", "beta"]);
    assert.equal(fs.existsSync(path.join(repoDir, "a.txt")), true);
    assert.equal(fs.existsSync(path.join(repoDir, "b.txt")), true);
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.MAGPIE_BRIDGE_DATA_DIR;
    } else {
      process.env.MAGPIE_BRIDGE_DATA_DIR = prevDataDir;
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("running swarms including foreign-process snapshots reject merge and discard and leave worktrees intact", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-running-guard-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  const prevDataDir = process.env.MAGPIE_BRIDGE_DATA_DIR;
  process.env.MAGPIE_BRIDGE_DATA_DIR = dataDir;
  const foreignProc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  try {
    assert.ok(Number.isInteger(foreignProc.pid) && foreignProc.pid > 0 && foreignProc.pid !== process.pid);
    const swarmId = "swarm-running-foreign";
    const wtDone = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "alpha",
      dataDir,
      baseCommit,
    });
    const wtWorking = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "beta",
      dataDir,
      baseCommit,
    });

    await fsp.writeFile(path.join(wtDone.worktreePath, "alpha.txt"), "done edit\n", "utf8");
    await fsp.writeFile(path.join(wtWorking.worktreePath, "beta.txt"), "in-progress edit\n", "utf8");

    // Note: `isRunningTurn` is intentionally absent, matching real persisted snapshots on disk
    await seedPersistedSwarm({
      dataDir,
      swarmId,
      repoDir,
      baseCommit,
      status: "running",
      ownerPid: foreignProc.pid,
      workers: [
        {
          name: "alpha",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtDone.worktreePath,
          branch: wtDone.branch,
          baseCommit,
        },
        {
          name: "beta",
          status: "working",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtWorking.worktreePath,
          branch: wtWorking.branch,
          baseCommit,
        },
      ],
    });

    // Engine rejects both unfiltered and selective merge/discard on running foreign-owned swarm
    await assert.rejects(() => mergeMagpieSwarmWorktrees(swarmId, env), /still running/i);
    await assert.rejects(() => mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["alpha"] }), /still running/i);
    await assert.rejects(() => discardMagpieSwarmWorktrees(swarmId, env), /still running/i);
    await assert.rejects(() => discardMagpieSwarmWorktrees(swarmId, env, { workers: ["alpha"] }), /still running/i);

    // MCP tools also reject
    const server = new MagpieMcpServer({ workspaceDir: repoDir, env });
    await assert.rejects(
      () => server.handleToolCall("magpie_ui_merge_worktrees", { swarmId, workers: ["alpha"] }),
      new RegExp(`still running.*PID ${foreignProc.pid}`, "i"),
    );
    await assert.rejects(
      () => server.handleToolCall("magpie_ui_discard_worktrees", { swarmId, workers: ["alpha"] }),
      new RegExp(`still running.*PID ${foreignProc.pid}`, "i"),
    );

    // Read-only preview is still allowed
    const { diffPreview } = await previewMagpieSwarmWorktrees(swarmId, env);
    assert.equal(diffPreview.workers.length, 2);

    // Worktrees and repoRoot remain intact
    assert.equal(fs.existsSync(wtDone.worktreePath), true);
    assert.equal(fs.existsSync(wtWorking.worktreePath), true);
    assert.equal(fs.existsSync(path.join(repoDir, "alpha.txt")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "beta.txt")), false);
  } finally {
    try {
      foreignProc.kill("SIGKILL");
    } catch {
      // ignore
    }
    if (prevDataDir === undefined) {
      delete process.env.MAGPIE_BRIDGE_DATA_DIR;
    } else {
      process.env.MAGPIE_BRIDGE_DATA_DIR = prevDataDir;
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("discarded or missing DAG ancestor blocks dependent worker in filtered and unfiltered preview and merge", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-discarded-anc-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  try {
    // Part A: Discarded ancestor blocks both unfiltered and selective merge/preview
    const swarmId = "swarm-discarded-parent";
    const wtApi = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "api",
      dataDir,
      baseCommit,
    });
    const wtUi = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "ui",
      dataDir,
      baseCommit,
    });
    const wtDocs = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "docs",
      dataDir,
      baseCommit,
    });

    await fsp.writeFile(path.join(wtApi.worktreePath, "api.js"), "export const api = 1;\n", "utf8");
    await fsp.writeFile(path.join(wtUi.worktreePath, "ui.js"), "export const ui = 2;\n", "utf8");
    await fsp.writeFile(path.join(wtDocs.worktreePath, "docs.md"), "# Docs\n", "utf8");

    await seedPersistedSwarm({
      dataDir,
      swarmId,
      repoDir,
      baseCommit,
      status: "completed",
      workers: [
        {
          name: "api",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtApi.worktreePath,
          branch: wtApi.branch,
          baseCommit,
        },
        {
          name: "ui",
          status: "done",
          dependsOn: ["api"],
          isolatedWorktree: true,
          worktreePath: wtUi.worktreePath,
          branch: wtUi.branch,
          baseCommit,
        },
        {
          name: "docs",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtDocs.worktreePath,
          branch: wtDocs.branch,
          baseCommit,
        },
      ],
    });

    // Discard upstream parent "api"
    const { discardResult } = await discardMagpieSwarmWorktrees(swarmId, env, { workers: ["api"] });
    assert.equal(discardResult.ok, true);
    assert.equal(fs.existsSync(wtApi.worktreePath), false);

    // Unfiltered preview must report unmerged-dependency for "ui"
    const { diffPreview: unfilteredPreview } = await previewMagpieSwarmWorktrees(swarmId, env);
    assert.equal(unfilteredPreview.ok, false);
    assert.ok(
      unfilteredPreview.conflicts.some(
        (c) => c.reason === "unmerged-dependency" && c.workers.includes("ui") && c.missingDependencies.includes("api"),
      ),
    );

    // Filtered preview for "ui" must also report unmerged-dependency
    const { diffPreview: filteredPreview } = await previewMagpieSwarmWorktrees(swarmId, env, { workers: ["ui"] });
    assert.equal(filteredPreview.ok, false);
    assert.ok(
      filteredPreview.conflicts.some(
        (c) => c.reason === "unmerged-dependency" && c.workers.includes("ui") && c.missingDependencies.includes("api"),
      ),
    );

    // Unfiltered merge must abort atomically and leave ui + docs worktrees and repoRoot intact
    const { mergeResult: unfilteredMerge } = await mergeMagpieSwarmWorktrees(swarmId, env);
    assert.equal(unfilteredMerge.ok, false);
    assert.ok(
      unfilteredMerge.conflicts.some(
        (c) => c.reason === "unmerged-dependency" && c.workers.includes("ui") && c.missingDependencies.includes("api"),
      ),
    );
    assert.equal(fs.existsSync(path.join(repoDir, "ui.js")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "docs.md")), false);
    assert.equal(fs.existsSync(wtUi.worktreePath), true);
    assert.equal(fs.existsSync(wtDocs.worktreePath), true);

    // Selective merge of "ui" must also abort and leave ui worktree intact
    const { mergeResult: selectiveUiMerge } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["ui"] });
    assert.equal(selectiveUiMerge.ok, false);
    assert.equal(fs.existsSync(path.join(repoDir, "ui.js")), false);
    assert.equal(fs.existsSync(wtUi.worktreePath), true);

    // Independent worker "docs" can still be selectively merged while "ui" stays intact
    const { mergeResult: selectiveDocsMerge } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["docs"] });
    assert.equal(selectiveDocsMerge.ok, true);
    assert.equal(fs.existsSync(path.join(repoDir, "docs.md")), true);
    assert.equal(fs.existsSync(wtDocs.worktreePath), false);
    assert.equal(fs.existsSync(wtUi.worktreePath), true);

    // Part B: Missing (externally deleted) ancestor worktree also blocks dependent worker
    const swarmIdMissing = "swarm-missing-parent";
    const wtP = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: swarmIdMissing,
      workerName: "parent",
      dataDir,
      baseCommit,
    });
    const wtC = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: swarmIdMissing,
      workerName: "child",
      dataDir,
      baseCommit,
    });
    await fsp.writeFile(path.join(wtC.worktreePath, "child.js"), "export const child = 1;\n", "utf8");
    await seedPersistedSwarm({
      dataDir,
      swarmId: swarmIdMissing,
      repoDir,
      baseCommit,
      status: "completed",
      workers: [
        {
          name: "parent",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtP.worktreePath,
          branch: wtP.branch,
          baseCommit,
        },
        {
          name: "child",
          status: "done",
          dependsOn: ["parent"],
          isolatedWorktree: true,
          worktreePath: wtC.worktreePath,
          branch: wtC.branch,
          baseCommit,
        },
      ],
    });
    // Externally remove parent worktree path without merging it
    await fsp.rm(wtP.worktreePath, { recursive: true, force: true });

    const { diffPreview: missingPreview } = await previewMagpieSwarmWorktrees(swarmIdMissing, env);
    assert.equal(missingPreview.ok, false);
    assert.ok(
      missingPreview.conflicts.some(
        (c) =>
          c.reason === "unmerged-dependency" && c.workers.includes("child") && c.missingDependencies.includes("parent"),
      ),
    );
    const { mergeResult: missingMerge } = await mergeMagpieSwarmWorktrees(swarmIdMissing, env);
    assert.equal(missingMerge.ok, false);
    assert.equal(fs.existsSync(path.join(repoDir, "child.js")), false);
    assert.equal(fs.existsSync(wtC.worktreePath), true);

    // Part C: Successfully merged ancestor remains recognized even after an unrelated failed merge
    const swarmIdSeq = "swarm-merged-survives-fail";
    const wtBase = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: swarmIdSeq,
      workerName: "base",
      dataDir,
      baseCommit,
    });
    const wtDep = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: swarmIdSeq,
      workerName: "dep",
      dataDir,
      baseCommit,
    });
    const wtOther = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId: swarmIdSeq,
      workerName: "other",
      dataDir,
      baseCommit,
    });
    await fsp.writeFile(path.join(wtBase.worktreePath, "base.js"), "export const b = 1;\n", "utf8");
    await fsp.writeFile(path.join(wtDep.worktreePath, "dep.js"), "export const d = 2;\n", "utf8");
    await fsp.writeFile(path.join(wtOther.worktreePath, "README.md"), "# conflicting edit\n", "utf8");
    await seedPersistedSwarm({
      dataDir,
      swarmId: swarmIdSeq,
      repoDir,
      baseCommit,
      status: "completed",
      workers: [
        {
          name: "base",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtBase.worktreePath,
          branch: wtBase.branch,
          baseCommit,
        },
        {
          name: "dep",
          status: "done",
          dependsOn: ["base"],
          isolatedWorktree: true,
          worktreePath: wtDep.worktreePath,
          branch: wtDep.branch,
          baseCommit,
        },
        {
          name: "other",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtOther.worktreePath,
          branch: wtOther.branch,
          baseCommit,
        },
      ],
    });

    const { mergeResult: baseMerged } = await mergeMagpieSwarmWorktrees(swarmIdSeq, env, { workers: ["base"] });
    assert.equal(baseMerged.ok, true);

    // Dirty README.md in repoDir so merging "other" fails and overwrites worktreeMergeSummary with ok=false
    await fsp.writeFile(path.join(repoDir, "README.md"), "# dirty main\n", "utf8");
    const { mergeResult: otherFailed } = await mergeMagpieSwarmWorktrees(swarmIdSeq, env, { workers: ["other"] });
    assert.equal(otherFailed.ok, false);

    // Restore clean README.md, then verify "dep" STILL sees "base" as successfully merged and merges cleanly!
    runGit(["checkout", "--", "README.md"], repoDir);
    const { diffPreview: depPreview } = await previewMagpieSwarmWorktrees(swarmIdSeq, env, { workers: ["dep"] });
    assert.equal(depPreview.ok, true);
    const { mergeResult: depMerged } = await mergeMagpieSwarmWorktrees(swarmIdSeq, env, { workers: ["dep"] });
    assert.equal(depMerged.ok, true);
    assert.equal(fs.existsSync(path.join(repoDir, "dep.js")), true);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

const LIVE_TEST_MODEL_ID = "openai/mock-worktree-retry-model";

async function waitForSwarmStatus(swarmId, env, targetStatuses, timeoutMs = 15_000) {
  const targets = new Set(Array.isArray(targetStatuses) ? targetStatuses : [targetStatuses]);
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  while (Date.now() < deadline) {
    lastSnap = await getMagpieSwarmSnapshot(swarmId, env);
    if (lastSnap && targets.has(lastSnap.status)) {
      return lastSnap;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(
    `Timed out waiting for swarm "${swarmId}" status in [${Array.from(targets).join(", ")}] (last=${lastSnap?.status || "null"})`,
  );
}

function extractLiveWorkerName(body) {
  const texts = [];
  if (typeof body?.instructions === "string") texts.push(body.instructions);
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (typeof m?.content === "string") texts.push(m.content);
    }
  }
  const combined = texts.join("\n");
  const match = combined.match(/You are worker @([a-zA-Z0-9._-]+)/);
  return match ? match[1] : "unknown";
}

async function createLiveMockGateway(onCompletion) {
  const callsByWorker = new Map();
  const server = http.createServer((req, res) => {
    if (req.url?.includes("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: LIVE_TEST_MODEL_ID,
              owned_by: "openai",
              display_name: "Mock Worktree Retry Model",
              tool_call: true,
            },
          ],
        }),
      );
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const workerName = extractLiveWorkerName(body);
      const callNumber = (callsByWorker.get(workerName) || 0) + 1;
      callsByWorker.set(workerName, callNumber);
      try {
        const outcome = await onCompletion({ workerName, callNumber, body });
        if (outcome?.statusCode && outcome.statusCode >= 400) {
          res.writeHead(outcome.statusCode, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: outcome.errorMessage || "Simulated failure" } }));
          return;
        }
        const message = outcome?.toolCalls
          ? { role: "assistant", content: outcome.content || "", tool_calls: outcome.toolCalls }
          : { role: "assistant", content: typeof outcome === "string" ? outcome : outcome?.content || "Done." };
        const finishReason = outcome?.toolCalls ? "tool_calls" : "stop";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message, finish_reason: finishReason }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        );
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getCalls: (name) => callsByWorker.get(name) || 0,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

test("live swarm: discarding a failed isolated worker worktree invalidates stale actor and retry provisions a fresh isolated workspace", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-live-discard-retry-");
  const env = { ...process.env, PLUGIN_DATA: dataDir, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  let worktreeCreateCount = 0;

  const gateway = await createLiveMockGateway(({ workerName, callNumber }) => {
    if (workerName === "flaky") {
      // Attempt 1: write a draft file inside the isolated worktree, then fail on step 2
      if (callNumber === 1) {
        return {
          toolCalls: [
            {
              id: "call_draft_1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "draft.txt", content: "discarded draft\n" }),
              },
            },
          ],
        };
      }
      if (callNumber === 2) {
        return { statusCode: 500, errorMessage: "Simulated gateway failure after worktree creation" };
      }
      // Attempt 2 (after discard + retry): write recovered.txt into the freshly provisioned worktree and finish
      if (callNumber === 3) {
        return {
          toolCalls: [
            {
              id: "call_recover_1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "recovered.txt", content: "recovered in fresh worktree\n" }),
              },
            },
          ],
        };
      }
      return {
        toolCalls: [
          {
            id: "call_finish_1",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: "Recovered in fresh isolated worktree." }),
            },
          },
        ],
      };
    }
    return "Completed normally.";
  });

  try {
    const { swarmId, snapshot: failedSnap } = await startMagpieSwarm(
      {
        title: "Live Discard Then Retry Isolated Worker",
        model: LIVE_TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          {
            name: "flaky",
            role: "author",
            task: "Write output file and finish.",
            allowWrite: true,
            isolatedWorktree: true,
          },
        ],
        _createWorkerWorktree: async (args) => {
          worktreeCreateCount++;
          return createWorkerWorktree(args);
        },
      },
      env,
    );

    assert.equal(failedSnap.status, "failed");
    assert.equal(failedSnap.canRetryLive, true);
    assert.equal(worktreeCreateCount, 1);
    const failedWorker = failedSnap.workers.find((w) => w.name === "flaky");
    assert.equal(failedWorker.status, "failed");
    assert.ok(failedWorker.worktreePath && fs.existsSync(failedWorker.worktreePath));
    assert.equal(fs.existsSync(path.join(failedWorker.worktreePath, "draft.txt")), true);
    assert.equal(fs.existsSync(path.join(repoDir, "draft.txt")), false);

    // Discard the failed worker's worktree on the live swarm
    const { snapshot: discardedSnap, discardResult } = await discardMagpieSwarmWorktrees(swarmId, env, {
      workers: ["flaky"],
    });
    assert.equal(discardResult.ok, true);
    assert.deepEqual(discardResult.discardedWorkers, ["flaky"]);
    assert.equal(fs.existsSync(failedWorker.worktreePath), false);
    assert.equal(discardedSnap.status, "failed");
    assert.equal(discardedSnap.canRetryLive, true);
    assert.equal(discardedSnap.worktreesCleanedUp, true);
    const discardedWorker = discardedSnap.workers.find((w) => w.name === "flaky");
    assert.equal(discardedWorker.worktreePath, null);
    assert.equal(discardedWorker.branch, null);
    assert.equal(discardedWorker.baseCommit, null);
    assert.equal(discardedWorker.worktreeDiscarded, true);

    // Retry the failed worker from the board on the live runtime
    await retryFailedWorkers(swarmId, { workers: ["flaky"], text: "Retry in a fresh worktree." }, env);
    const completedSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);

    assert.equal(completedSnap.status, "completed");
    assert.equal(worktreeCreateCount, 2, "Retry after discard must provision a fresh isolated worktree");
    assert.equal(completedSnap.worktreesCleanedUp, false);
    const recoveredWorker = completedSnap.workers.find((w) => w.name === "flaky");
    assert.equal(recoveredWorker.status, "done");
    assert.equal(recoveredWorker.worktreeDiscarded, false);
    assert.ok(recoveredWorker.worktreePath && fs.existsSync(recoveredWorker.worktreePath));
    assert.ok(recoveredWorker.branch);
    assert.ok(recoveredWorker.baseCommit);
    assert.equal(fs.existsSync(path.join(recoveredWorker.worktreePath, "recovered.txt")), true);
    assert.equal(
      fs.existsSync(path.join(recoveredWorker.worktreePath, "draft.txt")),
      false,
      "Fresh worktree must not contain files from the discarded worktree",
    );
    assert.equal(
      fs.existsSync(path.join(repoDir, "recovered.txt")),
      false,
      "Isolated retry must not write directly to repoRoot before merge",
    );

    // Preview and merge the freshly provisioned worktree cleanly into repoRoot
    const { diffPreview } = await previewMagpieSwarmWorktrees(swarmId, env, { workers: ["flaky"] });
    assert.equal(diffPreview.ok, true);
    assert.equal(diffPreview.workers.length, 1);
    assert.ok(diffPreview.workers[0].files.some((f) => f.path === "recovered.txt"));

    const { mergeResult } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["flaky"] });
    assert.equal(mergeResult.ok, true);
    assert.deepEqual(mergeResult.mergedWorkers, ["flaky"]);
    assert.equal(await fsp.readFile(path.join(repoDir, "recovered.txt"), "utf8"), "recovered in fresh worktree\n");
    assert.equal(fs.existsSync(path.join(repoDir, "draft.txt")), false);
  } finally {
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("live swarm: follow-up board wakeup after discarding a done isolated worker provisions a fresh worktree", async () => {
  const { tmpRoot, repoDir, dataDir } = await initTempGitRepo("magpie-live-discard-wakeup-");
  const env = { ...process.env, PLUGIN_DATA: dataDir, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  let worktreeCreateCount = 0;

  const gateway = await createLiveMockGateway(({ callNumber }) => {
    if (callNumber === 1) {
      return {
        toolCalls: [
          {
            id: "call_v1",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: "v1.txt", content: "first attempt\n" }),
            },
          },
        ],
      };
    }
    if (callNumber === 2) {
      return {
        toolCalls: [
          {
            id: "call_done_1",
            type: "function",
            function: {
              name: "finish_task",
              arguments: JSON.stringify({ summary: "Created v1.txt." }),
            },
          },
        ],
      };
    }
    if (callNumber === 3) {
      return {
        toolCalls: [
          {
            id: "call_v2",
            type: "function",
            function: {
              name: "write_file",
              arguments: JSON.stringify({ path: "v2.txt", content: "follow-up after discard\n" }),
            },
          },
        ],
      };
    }
    return {
      toolCalls: [
        {
          id: "call_done_2",
          type: "function",
          function: {
            name: "finish_task",
            arguments: JSON.stringify({ summary: "Created v2.txt in fresh worktree." }),
          },
        },
      ],
    };
  });

  try {
    const { swarmId, snapshot: doneSnap } = await startMagpieSwarm(
      {
        title: "Live Discard Then Wakeup Isolated Worker",
        model: LIVE_TEST_MODEL_ID,
        endpoint: "chat",
        workspaceRoot: repoDir,
        allowWrite: true,
        isolatedWorktree: true,
        background: false,
        inheritWorkspaceRules: false,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key" },
        workers: [
          {
            name: "builder",
            role: "author",
            task: "Write output file and finish.",
            allowWrite: true,
            isolatedWorktree: true,
          },
        ],
        _createWorkerWorktree: async (args) => {
          worktreeCreateCount++;
          return createWorkerWorktree(args);
        },
      },
      env,
    );

    assert.equal(doneSnap.status, "completed");
    assert.equal(worktreeCreateCount, 1);

    // Discard builder's worktree
    const { discardResult } = await discardMagpieSwarmWorktrees(swarmId, env, { workers: ["builder"] });
    assert.equal(discardResult.ok, true);

    // Send follow-up wakeup to @builder
    await postToMagpieSwarm(swarmId, { to: ["@builder"], text: "Please implement v2.txt instead." }, env);
    const reopenedSnap = await waitForSwarmStatus(swarmId, env, ["completed", "failed"]);

    assert.equal(reopenedSnap.status, "completed");
    assert.equal(worktreeCreateCount, 2, "Wakeup after discard must provision a fresh isolated worktree");
    const builder = reopenedSnap.workers.find((w) => w.name === "builder");
    assert.equal(builder.status, "done");
    assert.equal(builder.worktreeDiscarded, false);
    assert.ok(builder.worktreePath && fs.existsSync(builder.worktreePath));
    assert.equal(fs.existsSync(path.join(builder.worktreePath, "v2.txt")), true);
    assert.equal(fs.existsSync(path.join(builder.worktreePath, "v1.txt")), false);

    const { mergeResult } = await mergeMagpieSwarmWorktrees(swarmId, env, { workers: ["builder"] });
    assert.equal(mergeResult.ok, true);
    assert.equal(await fsp.readFile(path.join(repoDir, "v2.txt"), "utf8"), "follow-up after discard\n");
    assert.equal(fs.existsSync(path.join(repoDir, "v1.txt")), false);
  } finally {
    await gateway.close();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("preflightOnly computes overlap and DAG dependency conflicts without generating file patches", async () => {
  const { tmpRoot, repoDir, dataDir, baseCommit } = await initTempGitRepo("magpie-preflight-only-");
  const env = { ...process.env, MAGPIE_BRIDGE_DATA_DIR: dataDir };
  const prevDataDir = process.env.MAGPIE_BRIDGE_DATA_DIR;
  process.env.MAGPIE_BRIDGE_DATA_DIR = dataDir;
  try {
    const swarmId = "swarm-preflight-only";
    const wtCore = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "core",
      dataDir,
      baseCommit,
    });
    const wtAuth = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "auth",
      dataDir,
      baseCommit,
    });
    const wtApi = await createWorkerWorktree({
      workspaceRoot: repoDir,
      swarmId,
      workerName: "api",
      dataDir,
      baseCommit,
    });

    await fsp.writeFile(path.join(wtCore.worktreePath, "core.js"), "export const core = true;\n", "utf8");
    await fsp.writeFile(path.join(wtAuth.worktreePath, "auth.js"), "export const auth = true;\n", "utf8");
    await fsp.writeFile(path.join(wtAuth.worktreePath, "routes.js"), "export const routes = 'auth';\n", "utf8");
    await fsp.writeFile(path.join(wtApi.worktreePath, "routes.js"), "export const routes = 'api';\n", "utf8");

    await seedPersistedSwarm({
      dataDir,
      swarmId,
      repoDir,
      baseCommit,
      status: "completed",
      workers: [
        {
          name: "core",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtCore.worktreePath,
          branch: wtCore.branch,
          baseCommit,
        },
        {
          name: "auth",
          status: "done",
          dependsOn: ["core"],
          isolatedWorktree: true,
          worktreePath: wtAuth.worktreePath,
          branch: wtAuth.branch,
          baseCommit,
        },
        {
          name: "api",
          status: "done",
          dependsOn: [],
          isolatedWorktree: true,
          worktreePath: wtApi.worktreePath,
          branch: wtApi.branch,
          baseCommit,
        },
      ],
    });

    // 1. Direct worktree-manager preflightOnly skips diffStat and file patches while detecting worker-overlap
    const mgrPf = await previewSwarmWorktrees({
      workspaceRoot: repoDir,
      workers: [
        { name: "auth", worktreePath: wtAuth.worktreePath, baseCommit },
        { name: "api", worktreePath: wtApi.worktreePath, baseCommit },
      ],
      preflightOnly: true,
    });
    assert.equal(mgrPf.preflightOnly, true);
    assert.equal(mgrPf.ok, false);
    assert.equal(mgrPf.truncated, false);
    assert.ok(mgrPf.conflicts.some((c) => c.reason === "worker-overlap" && c.file === "routes.js"));
    for (const w of mgrPf.workers) {
      assert.equal(w.diffStat, "");
      assert.deepEqual(w.files, []);
    }

    // 2. Engine previewMagpieSwarmWorktrees with preflightOnly detects both overlap and unmerged-dependency
    const { diffPreview: pfBothConflicts } = await previewMagpieSwarmWorktrees(swarmId, env, {
      workers: ["auth", "api"],
      preflightOnly: true,
    });
    assert.equal(pfBothConflicts.preflightOnly, true);
    assert.equal(pfBothConflicts.ok, false);
    assert.ok(pfBothConflicts.conflicts.some((c) => c.reason === "worker-overlap" && c.file === "routes.js"));
    assert.ok(
      pfBothConflicts.conflicts.some(
        (c) =>
          c.reason === "unmerged-dependency" && c.workers.includes("auth") && c.missingDependencies.includes("core"),
      ),
    );
    for (const w of pfBothConflicts.workers) {
      assert.deepEqual(w.files, []);
    }

    // 3. MCP tool magpie_ui_preview_worktree_diff with preflightOnly clears conflicts for clean subset ["core", "auth"]
    const server = new MagpieMcpServer({ workspaceDir: repoDir, env });
    const pfClean = await server.handleToolCall("magpie_ui_preview_worktree_diff", {
      swarmId,
      workers: ["core", "auth"],
      preflightOnly: true,
    });
    assert.equal(pfClean.isError, undefined);
    assert.equal(pfClean.structuredContent.diffPreview.preflightOnly, true);
    assert.equal(pfClean.structuredContent.diffPreview.ok, true);
    assert.deepEqual(pfClean.structuredContent.diffPreview.conflicts, []);
    assert.equal(pfClean.structuredContent.diffPreview.workers.length, 2);
    for (const w of pfClean.structuredContent.diffPreview.workers) {
      assert.deepEqual(w.files, []);
      assert.equal(w.diffStat, "");
    }

    // 4. Full preview without preflightOnly still returns patches and diffStat
    const fullPreview = await server.handleToolCall("magpie_ui_preview_worktree_diff", {
      swarmId,
      workers: ["core"],
    });
    assert.equal(fullPreview.isError, undefined);
    assert.equal(fullPreview.structuredContent.diffPreview.preflightOnly, undefined);
    assert.equal(fullPreview.structuredContent.diffPreview.workers[0].files.length, 1);
    assert.match(fullPreview.structuredContent.diffPreview.workers[0].files[0].patch, /\+export const core = true;/);
  } finally {
    if (prevDataDir === undefined) {
      delete process.env.MAGPIE_BRIDGE_DATA_DIR;
    } else {
      process.env.MAGPIE_BRIDGE_DATA_DIR = prevDataDir;
    }
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});
