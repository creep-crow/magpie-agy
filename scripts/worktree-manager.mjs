import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const GIT_MAX_BUFFER = 10 * 1024 * 1024;

function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(abs)
      : fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function sanitizeSegment(raw, fallback = "item") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 60);
  return cleaned || fallback;
}

function normalizePosixRel(relPath) {
  return String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function isSameOrInside(candidateAbs, rootAbs) {
  const ci = process.platform === "win32" || process.platform === "darwin";
  const c = ci ? candidateAbs.toLowerCase() : candidateAbs;
  const r = ci ? rootAbs.toLowerCase() : rootAbs;
  const rel = path.relative(r, c);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function runGit(args, cwd, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        windowsHide: true,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          ...(options.env || {})
        }
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || stdout || err.message || "").trim();
          const wrapped = new Error(`git ${args.join(" ")} failed: ${detail}`);
          wrapped.exitCode = typeof err.code === "number" ? err.code : 1;
          wrapped.stdout = stdout || "";
          wrapped.stderr = stderr || "";
          reject(wrapped);
          return;
        }
        resolve({ stdout: stdout || "", stderr: stderr || "" });
      }
    );
  });
}

/**
 * Detect whether workspaceRoot lies inside a Git repository via `git rev-parse --show-toplevel`.
 */
export async function detectGitRepo(workspaceRoot) {
  const absWorkspace = canonicalizePath(workspaceRoot || process.cwd());
  try {
    const { stdout } = await runGit(["rev-parse", "--show-toplevel"], absWorkspace);
    const rawTop = stdout.trim();
    if (!rawTop) {
      return { isGitRepo: false, repoRoot: null, relSubPath: "" };
    }
    const repoRoot = canonicalizePath(rawTop);
    const relSubPath = normalizePosixRel(path.relative(repoRoot, absWorkspace));
    return { isGitRepo: true, repoRoot, relSubPath };
  } catch {
    return { isGitRepo: false, repoRoot: null, relSubPath: "" };
  }
}

/**
 * Parses `git -c core.quotepath=false status --porcelain=v1 -uall -z` output into a Map<relPath, action>.
 * action is one of: "added" | "modified" | "deleted".
 */
function parsePorcelainZ(stdout) {
  const changes = new Map();
  if (!stdout) return changes;
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = normalizePosixRel(entry.slice(3));
    if (!filePath || filePath === ".git" || filePath.startsWith(".git/")) continue;

    const x = xy[0];
    const y = xy[1];

    if (x === "R" || y === "R") {
      const origPath = normalizePosixRel(tokens[++i] || "");
      if (origPath) changes.set(origPath, "deleted");
      changes.set(filePath, "added");
      continue;
    }
    if (x === "C" || y === "C") {
      // Skip original path token
      i++;
      changes.set(filePath, "added");
      continue;
    }
    if (xy === "??") {
      changes.set(filePath, "added");
      continue;
    }
    if (xy === "AD") {
      // Staged new file then deleted in working tree -> net no-op
      continue;
    }
    if (x === "D" || y === "D") {
      changes.set(filePath, "deleted");
      continue;
    }
    if (x === "A") {
      changes.set(filePath, "added");
      continue;
    }
    changes.set(filePath, "modified");
  }
  return changes;
}

/**
 * Parses `git -c core.quotepath=false diff --name-status -z <baseCommit>` output.
 */
function parseDiffNameStatusZ(stdout) {
  const changes = new Map();
  if (!stdout) return changes;
  const tokens = stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;
    if (status.startsWith("R")) {
      const oldPath = normalizePosixRel(tokens[i++] || "");
      const newPath = normalizePosixRel(tokens[i++] || "");
      if (oldPath) changes.set(oldPath, "deleted");
      if (newPath) changes.set(newPath, "added");
    } else if (status.startsWith("C")) {
      i++; // skip oldPath
      const newPath = normalizePosixRel(tokens[i++] || "");
      if (newPath) changes.set(newPath, "added");
    } else {
      const filePath = normalizePosixRel(tokens[i++] || "");
      if (!filePath || filePath === ".git" || filePath.startsWith(".git/")) continue;
      if (status === "D") changes.set(filePath, "deleted");
      else if (status === "A") changes.set(filePath, "added");
      else changes.set(filePath, "modified");
    }
  }
  return changes;
}

/**
 * Collects all added/modified/deleted files in a worktree, covering both uncommitted/untracked
 * changes (via `git status --porcelain`) and any commits made ahead of baseCommit.
 */
async function collectWorktreeChanges(worktreePath, baseCommit = null) {
  const absWorktree = canonicalizePath(worktreePath);
  const { stdout: porcelainOut } = await runGit(
    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
    absWorktree
  );
  const statusChanges = parsePorcelainZ(porcelainOut);

  let effectiveChanges = statusChanges;
  if (baseCommit) {
    try {
      const { stdout: headOut } = await runGit(["rev-parse", "HEAD"], absWorktree);
      const currentHead = headOut.trim();
      if (currentHead && currentHead !== baseCommit) {
        const { stdout: diffOut } = await runGit(
          ["-c", "core.quotepath=false", "diff", "--name-status", "-z", baseCommit],
          absWorktree
        );
        const diffChanges = parseDiffNameStatusZ(diffOut);
        // Merge untracked files from statusChanges into net diff against baseCommit
        for (const [rel, action] of statusChanges.entries()) {
          if (!diffChanges.has(rel) && action === "added") {
            diffChanges.set(rel, "added");
          }
        }
        effectiveChanges = diffChanges;
      }
    } catch {
      // Fallback to statusChanges
    }
  }

  // Verify existence consistency against worktree disk state
  const normalized = new Map();
  for (const [rel, action] of effectiveChanges.entries()) {
    const absFile = path.join(absWorktree, ...rel.split("/"));
    if (!isSameOrInside(absFile, absWorktree)) continue;
    if (action === "deleted") {
      normalized.set(rel, "deleted");
    } else if (fs.existsSync(absFile)) {
      const st = fs.lstatSync(absFile);
      if (st.isFile() || st.isSymbolicLink()) {
        normalized.set(rel, action);
      }
    } else {
      normalized.set(rel, "deleted");
    }
  }
  return normalized;
}

/**
 * Creates an isolated git worktree under `${dataDir}/worktrees/${swarmId}/${workerName}`
 * on branch `magpie-swarm/${swarmId}/${workerName}`.
 */
export async function createWorkerWorktree({ swarmId, workerName, workspaceRoot, dataDir }) {
  if (!swarmId) throw new Error("createWorkerWorktree requires swarmId.");
  if (!workerName) throw new Error("createWorkerWorktree requires workerName.");
  if (!dataDir) throw new Error("createWorkerWorktree requires dataDir.");

  const gitInfo = await detectGitRepo(workspaceRoot);
  if (!gitInfo.isGitRepo || !gitInfo.repoRoot) {
    throw new Error(
      `Cannot create isolated worktree: "${workspaceRoot}" is not inside a Git repository.`
    );
  }

  let baseCommit;
  try {
    const { stdout } = await runGit(["rev-parse", "HEAD"], gitInfo.repoRoot);
    baseCommit = stdout.trim();
  } catch {
    throw new Error(
      `Cannot create isolated worktree: Git repository "${gitInfo.repoRoot}" has no commits yet (unborn HEAD).`
    );
  }

  const safeSwarmId = sanitizeSegment(swarmId, "swarm");
  const safeWorkerName = sanitizeSegment(workerName, "worker");
  const worktreeDir = path.join(path.resolve(dataDir), "worktrees", safeSwarmId, safeWorkerName);
  const branch = `magpie-swarm/${safeSwarmId}/${safeWorkerName}`;

  await fsp.mkdir(path.dirname(worktreeDir), { recursive: true });

  // Clean up any stale leftover worktree/branch from an aborted prior run
  if (fs.existsSync(worktreeDir)) {
    await runGit(["worktree", "remove", "--force", worktreeDir], gitInfo.repoRoot).catch(() => {});
    await fsp.rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
  }
  await runGit(["worktree", "prune"], gitInfo.repoRoot).catch(() => {});
  await runGit(["branch", "-D", branch], gitInfo.repoRoot).catch(() => {});

  await runGit(["worktree", "add", "-b", branch, worktreeDir, baseCommit], gitInfo.repoRoot);

  const canonicalWorktree = canonicalizePath(worktreeDir);
  const effectiveWorkdir = gitInfo.relSubPath
    ? path.join(canonicalWorktree, ...gitInfo.relSubPath.split("/"))
    : canonicalWorktree;

  return {
    worktreePath: canonicalWorktree,
    branch,
    baseCommit,
    repoRoot: gitInfo.repoRoot,
    effectiveWorkdir
  };
}

/**
 * Returns a summary of modified/added/deleted/untracked files and git diff --stat in a worktree.
 */
export async function getWorktreeSummary(worktreePath, baseCommit = null) {
  const absWorktree = canonicalizePath(worktreePath);
  if (!fs.existsSync(absWorktree)) {
    return { modifiedFiles: [], diffStat: "" };
  }

  const changes = await collectWorktreeChanges(absWorktree, baseCommit);
  const modifiedFiles = Array.from(changes.keys()).sort((a, b) => a.localeCompare(b));

  let diffStat = "";
  try {
    const diffArgs = baseCommit ? ["diff", "--stat", baseCommit] : ["diff", "--stat", "HEAD"];
    const { stdout } = await runGit(diffArgs, absWorktree);
    diffStat = stdout.trim();
  } catch {
    try {
      const { stdout } = await runGit(["diff", "--stat"], absWorktree);
      diffStat = stdout.trim();
    } catch {
      diffStat = "";
    }
  }

  // Note untracked files that `git diff --stat` does not list
  const untracked = [];
  try {
    const { stdout } = await runGit(
      ["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "-z"],
      absWorktree
    );
    for (const entry of stdout.split("\0")) {
      const rel = normalizePosixRel(entry);
      if (rel) untracked.push(rel);
    }
  } catch {
    // ignore
  }

  if (untracked.length > 0) {
    const untrackedLine = `Untracked (${untracked.length}): ${untracked.join(", ")}`;
    diffStat = diffStat ? `${diffStat}\n${untrackedLine}` : untrackedLine;
  }

  return { modifiedFiles, diffStat };
}

/**
 * Inspects all worker worktrees for modified/added/deleted/untracked files, checks for
 * cross-worker overlaps and dirty main working tree conflicts BEFORE modifying workspaceRoot,
 * cleanly applies non-conflicting file edits/additions/deletions into workspaceRoot, and reports:
 *   { ok, mergedWorkers, conflicts, filesApplied }
 */
export async function mergeSwarmWorktrees({ workspaceRoot, workers = [] }) {
  const gitInfo = await detectGitRepo(workspaceRoot);
  if (!gitInfo.isGitRepo || !gitInfo.repoRoot) {
    throw new Error(
      `Cannot merge worktrees: "${workspaceRoot}" is not inside a Git repository.`
    );
  }
  const repoRoot = gitInfo.repoRoot;

  // 1. Detect dirty files in main repo working tree BEFORE touching anything
  const mainStatusRes = await runGit(
    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
    repoRoot
  );
  const mainDirtyFiles = new Set(parsePorcelainZ(mainStatusRes.stdout).keys());

  // 2. Collect changes per worker worktree
  const workerEntries = [];
  const fileToWorkers = new Map();

  for (const w of Array.isArray(workers) ? workers : []) {
    if (!w || !w.worktreePath) continue;
    const absWt = canonicalizePath(w.worktreePath);
    if (!fs.existsSync(absWt)) continue;
    const workerName = String(w.name || path.basename(absWt));
    const changes = await collectWorktreeChanges(absWt, w.baseCommit || null);
    workerEntries.push({
      name: workerName,
      worktreePath: absWt,
      branch: w.branch || null,
      changes
    });
    for (const rel of changes.keys()) {
      if (!fileToWorkers.has(rel)) fileToWorkers.set(rel, []);
      fileToWorkers.get(rel).push(workerName);
    }
  }

  // 3. Detect ALL conflicts upfront before modifying workspaceRoot
  const conflicts = [];
  const conflictedFiles = new Set();

  for (const [rel, touchingWorkers] of fileToWorkers.entries()) {
    if (touchingWorkers.length > 1) {
      conflictedFiles.add(rel);
      conflicts.push({
        file: rel,
        reason: "worker-overlap",
        workers: touchingWorkers
      });
    } else if (mainDirtyFiles.has(rel)) {
      conflictedFiles.add(rel);
      conflicts.push({
        file: rel,
        reason: "dirty-main",
        workers: touchingWorkers
      });
    }
  }

  // 4. Cleanly apply all non-conflicting file edits/additions/deletions into repoRoot
  const filesApplied = [];
  const mergedWorkers = [];

  for (const entry of workerEntries) {
    let workerHadConflict = false;
    for (const [rel, action] of entry.changes.entries()) {
      if (conflictedFiles.has(rel)) {
        workerHadConflict = true;
        continue;
      }

      const destAbs = path.join(repoRoot, ...rel.split("/"));
      if (!isSameOrInside(destAbs, repoRoot)) {
        workerHadConflict = true;
        conflicts.push({
          file: rel,
          reason: "path-outside-repo",
          workers: [entry.name]
        });
        continue;
      }

      if (action === "deleted") {
        await fsp.rm(destAbs, { force: true });
      } else {
        const srcAbs = path.join(entry.worktreePath, ...rel.split("/"));
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        await fsp.copyFile(srcAbs, destAbs);
      }
      filesApplied.push(rel);
    }

    if (!workerHadConflict) {
      mergedWorkers.push(entry.name);
    }
  }

  filesApplied.sort((a, b) => a.localeCompare(b));

  return {
    ok: conflicts.length === 0,
    mergedWorkers,
    conflicts,
    filesApplied
  };
}

export function getWorkerWorktreeBranch(swarmId, workerName) {
  const safeSwarmId = sanitizeSegment(swarmId, "swarm");
  const safeWorkerName = sanitizeSegment(workerName, "worker");
  return `magpie-swarm/${safeSwarmId}/${safeWorkerName}`;
}

/**
 * Safely removes temporary git worktrees (`git worktree remove --force`) and
 * deletes their temporary `magpie-swarm/*` branches (`git branch -D`).
 */
export async function cleanupSwarmWorktrees({ workspaceRoot, worktrees = [] }) {
  const gitInfo = await detectGitRepo(workspaceRoot);
  const repoRoot = gitInfo.repoRoot || canonicalizePath(workspaceRoot || process.cwd());
  const removed = [];
  const errors = [];
  const parentDirs = new Set();

  for (const raw of Array.isArray(worktrees) ? worktrees : []) {
    const wtPath = typeof raw === "string" ? raw : raw?.worktreePath;
    let branch = typeof raw === "string" ? null : raw?.branch;

    if (wtPath) {
      const absWt = path.resolve(wtPath);
      parentDirs.add(path.dirname(absWt));
      if (!branch && gitInfo.isGitRepo && fs.existsSync(absWt)) {
        try {
          const { stdout } = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], absWt);
          const detected = stdout.trim();
          if (detected && detected.startsWith("magpie-swarm/")) {
            branch = detected;
          }
        } catch {
          // ignore
        }
      }
      try {
        if (gitInfo.isGitRepo) {
          await runGit(["worktree", "remove", "--force", absWt], repoRoot).catch(() => {});
        }
        if (fs.existsSync(absWt)) {
          await fsp.rm(absWt, { recursive: true, force: true });
        }
        removed.push(absWt);
      } catch (err) {
        errors.push(`Failed to remove worktree ${absWt}: ${err.message}`);
      }
    }

    if (branch && gitInfo.isGitRepo && String(branch).startsWith("magpie-swarm/")) {
      await runGit(["branch", "-D", String(branch)], repoRoot).catch(() => {});
    }
  }

  if (gitInfo.isGitRepo) {
    await runGit(["worktree", "prune"], repoRoot).catch(() => {});
  }

  // Remove now-empty swarm parent worktree directory if empty
  for (const dir of parentDirs) {
    try {
      const entries = await fsp.readdir(dir);
      if (entries.length === 0) {
        await fsp.rmdir(dir);
      }
    } catch {
      // ignore
    }
  }

  return { removed, errors };
}
