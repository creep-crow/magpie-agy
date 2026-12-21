import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalizeExistingPath, isSameOrInside } from "./workspace-paths.mjs";

const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_WORKTREE_CONCURRENCY = 6;

async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(list.length, Number(concurrency) || DEFAULT_WORKTREE_CONCURRENCY));
  const results = new Array(list.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < list.length) {
      const idx = nextIndex++;
      results[idx] = await fn(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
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

/**
 * Validates that a POSIX relative path stays strictly inside `canonicalRoot` without traversing
 * or targeting any symbolic link (including dangling symlinks and symlinked parent directories).
 */
async function validateConfinedWorktreePath(canonicalRoot, relPath, { requireRegularFile = false } = {}) {
  const normalized = normalizePosixRel(relPath);
  const segments = normalized ? normalized.split("/").filter(Boolean) : [];
  if (
    segments.length === 0 ||
    segments.includes(".") ||
    segments.includes("..") ||
    segments.includes(".git")
  ) {
    return { ok: false, reason: "path-outside-repo", absPath: canonicalRoot };
  }

  const absPath = path.join(canonicalRoot, ...segments);
  if (!isSameOrInside(absPath, canonicalRoot)) {
    return { ok: false, reason: "path-outside-repo", absPath };
  }

  let current = canonicalRoot;
  let deepestExisting = canonicalRoot;
  let targetStat = null;

  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1;
    current = path.join(current, segments[i]);
    try {
      const st = await fsp.lstat(current);
      if (st.isSymbolicLink()) {
        return { ok: false, reason: "symlink-blocked", absPath };
      }
      deepestExisting = current;
      if (isLast) {
        targetStat = st;
      }
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        break;
      }
      return { ok: false, reason: "path-outside-repo", absPath };
    }
  }

  let realDeepest;
  try {
    realDeepest = await fsp.realpath(deepestExisting);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, reason: "path-outside-repo", absPath };
    }
    realDeepest = canonicalizeExistingPath(deepestExisting);
  }

  const tail = path.relative(deepestExisting, absPath);
  const effectivePath = tail ? path.join(realDeepest, tail) : realDeepest;
  if (!isSameOrInside(effectivePath, canonicalRoot)) {
    return { ok: false, reason: "path-outside-repo", absPath };
  }

  if (requireRegularFile) {
    if (!targetStat) {
      return { ok: false, reason: "missing", absPath };
    }
    if (!targetStat.isFile()) {
      return { ok: false, reason: "not-regular-file", absPath };
    }
  }

  return {
    ok: true,
    absPath,
    canonicalPath: effectivePath,
    exists: Boolean(targetStat),
    isFile: Boolean(targetStat && targetStat.isFile())
  };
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
  const absWorkspace = canonicalizeExistingPath(workspaceRoot || process.cwd());
  try {
    const { stdout } = await runGit(["rev-parse", "--show-toplevel"], absWorkspace);
    const rawTop = stdout.trim();
    if (!rawTop) {
      return { isGitRepo: false, repoRoot: null, relSubPath: "" };
    }
    const repoRoot = canonicalizeExistingPath(rawTop);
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
 * Parses `git -c core.quotepath=false diff --name-only --no-renames -z <base> <head>` output.
 */
function parseDiffNameOnlyZ(stdout) {
  const files = new Set();
  if (!stdout) return files;
  for (const entry of stdout.split("\0")) {
    const filePath = normalizePosixRel(entry);
    if (!filePath || filePath === ".git" || filePath.startsWith(".git/")) continue;
    files.add(filePath);
  }
  return files;
}

/**
 * Collects all added/modified/deleted files in a worktree, covering both uncommitted/untracked
 * changes (via `git status --porcelain`) and any commits made ahead of baseCommit.
 */
async function collectWorktreeChanges(worktreePath, baseCommit = null, { requireBaseCommit = false } = {}) {
  const absWorktree = canonicalizeExistingPath(worktreePath);
  const { stdout: porcelainOut } = await runGit(
    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
    absWorktree
  );
  const statusChanges = parsePorcelainZ(porcelainOut);

  let effectiveChanges = statusChanges;
  let resolvedBaseCommit = null;
  const trimmedBaseCommit = typeof baseCommit === "string" ? baseCommit.trim() : "";

  if (trimmedBaseCommit) {
    if (trimmedBaseCommit.startsWith("-")) {
      return {
        changes: new Map(),
        blocked: [{ file: "*", reason: "unresolved-base-commit" }],
        resolvedBaseCommit: null
      };
    }
    try {
      const { stdout: verifiedBaseOut } = await runGit(
        ["rev-parse", "--verify", `${trimmedBaseCommit}^{commit}`],
        absWorktree
      );
      resolvedBaseCommit = verifiedBaseOut.trim();
      const { stdout: headOut } = await runGit(["rev-parse", "HEAD"], absWorktree);
      const currentHead = headOut.trim();
      if (!resolvedBaseCommit || !currentHead) {
        return {
          changes: new Map(),
          blocked: [{ file: "*", reason: "unresolved-base-commit" }],
          resolvedBaseCommit: null
        };
      }
      if (currentHead !== resolvedBaseCommit) {
        const { stdout: diffOut } = await runGit(
          ["-c", "core.quotepath=false", "diff", "--name-status", "-z", resolvedBaseCommit],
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
      return {
        changes: new Map(),
        blocked: [{ file: "*", reason: "unresolved-base-commit" }],
        resolvedBaseCommit: null
      };
    }
  } else if (requireBaseCommit) {
    return {
      changes: new Map(),
      blocked: [{ file: "*", reason: "unresolved-base-commit" }],
      resolvedBaseCommit: null
    };
  }

  // Verify existence consistency and canonical confinement against worktree disk state
  const entries = Array.from(effectiveChanges.entries());
  const checked = await mapWithConcurrency(entries, DEFAULT_WORKTREE_CONCURRENCY, async ([rel, action]) => {
    const check = await validateConfinedWorktreePath(absWorktree, rel, {
      requireRegularFile: action !== "deleted"
    });
    if (!check.ok) {
      if (check.reason === "symlink-blocked" || check.reason === "path-outside-repo") {
        return { kind: "blocked", rel, reason: check.reason };
      }
      if (check.reason === "missing") {
        return { kind: "change", rel, action: "deleted" };
      }
      return null;
    }
    return { kind: "change", rel, action: action === "deleted" ? "deleted" : action };
  });

  const changes = new Map();
  const blocked = [];
  for (const item of checked) {
    if (!item) continue;
    if (item.kind === "blocked") {
      blocked.push({ file: item.rel, reason: item.reason });
    } else {
      changes.set(item.rel, item.action);
    }
  }
  return { changes, blocked, resolvedBaseCommit };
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

  const canonicalWorktree = canonicalizeExistingPath(worktreeDir);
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
  const absWorktree = canonicalizeExistingPath(worktreePath);
  if (!fs.existsSync(absWorktree)) {
    return { modifiedFiles: [], diffStat: "" };
  }

  const { changes } = await collectWorktreeChanges(absWorktree, baseCommit);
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
 * cross-worker overlaps, dirty main working tree conflicts, HEAD drift since each worker's
 * resolved baseCommit, and path/symlink confinement BEFORE modifying workspaceRoot.
 * Applies changes atomically (all-or-nothing): when any preflight conflict exists, zero files
 * are written to repoRoot and `{ ok: false, mergedWorkers: [], conflicts, filesApplied: [] }`
 * is returned; if an I/O error occurs mid-apply, all previously written/deleted files and
 * newly created directories are rolled back before rethrowing.
 */
export async function mergeSwarmWorktrees({ workspaceRoot, workers = [] }) {
  const gitInfo = await detectGitRepo(workspaceRoot);
  if (!gitInfo.isGitRepo || !gitInfo.repoRoot) {
    throw new Error(
      `Cannot merge worktrees: "${workspaceRoot}" is not inside a Git repository.`
    );
  }
  const repoRoot = gitInfo.repoRoot;

  // 1. Detect dirty files and HEAD in main repo working tree BEFORE touching anything
  const mainStatusRes = await runGit(
    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
    repoRoot
  );
  const mainDirtyFiles = new Set(parsePorcelainZ(mainStatusRes.stdout).keys());

  let mainHead = null;
  try {
    const { stdout: mainHeadOut } = await runGit(["rev-parse", "HEAD"], repoRoot);
    mainHead = mainHeadOut.trim() || null;
  } catch {
    mainHead = null;
  }

  const mainAdvancedCache = new Map();
  const getMainAdvancedFiles = (baseCommit) => {
    if (!mainHead || !baseCommit || mainHead === baseCommit) {
      return Promise.resolve(new Set());
    }
    if (!mainAdvancedCache.has(baseCommit)) {
      const promise = runGit(
        ["-c", "core.quotepath=false", "diff", "--name-only", "--no-renames", "-z", baseCommit, mainHead, "--"],
        repoRoot
      ).then(({ stdout }) => parseDiffNameOnlyZ(stdout));
      mainAdvancedCache.set(baseCommit, promise);
    }
    return mainAdvancedCache.get(baseCommit);
  };

  // 2. Collect changes per worker worktree (bounded concurrency, deterministic input order)
  const rawWorkers = Array.isArray(workers) ? workers : [];
  const collected = await mapWithConcurrency(rawWorkers, DEFAULT_WORKTREE_CONCURRENCY, async (w) => {
    if (!w || !w.worktreePath) return null;
    const absWt = canonicalizeExistingPath(w.worktreePath);
    try {
      await fsp.access(absWt);
    } catch {
      return null;
    }
    const workerName = String(w.name || path.basename(absWt));
    let effectiveBaseCommit =
      typeof w.baseCommit === "string" && w.baseCommit.trim() ? w.baseCommit.trim() : null;
    if (!effectiveBaseCommit) {
      try {
        const { stdout: workerHeadOut } = await runGit(["rev-parse", "HEAD"], absWt);
        const workerHead = workerHeadOut.trim();
        if (workerHead) {
          const { stdout: mergeBaseOut } = await runGit(["merge-base", "HEAD", workerHead], repoRoot);
          effectiveBaseCommit = mergeBaseOut.trim() || null;
        }
      } catch {
        effectiveBaseCommit = null;
      }
    }

    const { changes, blocked, resolvedBaseCommit } = await collectWorktreeChanges(absWt, effectiveBaseCommit, {
      requireBaseCommit: true
    });

    let mainAdvancedFiles = new Set();
    if (resolvedBaseCommit && mainHead && mainHead !== resolvedBaseCommit) {
      try {
        mainAdvancedFiles = await getMainAdvancedFiles(resolvedBaseCommit);
      } catch {
        return {
          name: workerName,
          worktreePath: absWt,
          branch: w.branch || null,
          baseCommit: null,
          changes: new Map(),
          blocked: [{ file: "*", reason: "unresolved-base-commit" }],
          mainAdvancedFiles: new Set()
        };
      }
    }
    return {
      name: workerName,
      worktreePath: absWt,
      branch: w.branch || null,
      baseCommit: resolvedBaseCommit,
      changes,
      blocked,
      mainAdvancedFiles
    };
  });

  const workerEntries = [];
  const fileToEntries = new Map();

  for (const entry of collected) {
    if (!entry) continue;
    workerEntries.push(entry);
    for (const rel of entry.changes.keys()) {
      if (!fileToEntries.has(rel)) fileToEntries.set(rel, []);
      fileToEntries.get(rel).push(entry);
    }
  }

  // 3. Preflight ALL conflicts and confinement checks upfront before mutating repoRoot
  const overlapConflicts = [];
  const dirtyMainConflicts = [];
  const mainAdvancedConflicts = [];
  const confinementConflicts = [];
  const singleWorkerCandidates = [];

  for (const [rel, touchingEntries] of fileToEntries.entries()) {
    const touchingWorkers = touchingEntries.map((e) => e.name);
    if (touchingEntries.length > 1) {
      overlapConflicts.push({
        file: rel,
        reason: "worker-overlap",
        workers: touchingWorkers
      });
    } else if (mainDirtyFiles.has(rel)) {
      dirtyMainConflicts.push({
        file: rel,
        reason: "dirty-main",
        workers: touchingWorkers
      });
    } else {
      const entry = touchingEntries[0];
      singleWorkerCandidates.push({
        rel,
        entry,
        action: entry.changes.get(rel)
      });
    }
  }

  const candidateChecks = await mapWithConcurrency(
    singleWorkerCandidates,
    DEFAULT_WORKTREE_CONCURRENCY,
    async ({ rel, entry, action }) => {
      const destCheck = await validateConfinedWorktreePath(repoRoot, rel, {
        requireRegularFile: false
      });
      if (!destCheck.ok) {
        return {
          kind: "confinement",
          conflict: { file: rel, reason: destCheck.reason, workers: [entry.name] }
        };
      }

      let srcPath = null;
      if (action !== "deleted") {
        const srcCheck = await validateConfinedWorktreePath(entry.worktreePath, rel, {
          requireRegularFile: true
        });
        if (!srcCheck.ok) {
          return {
            kind: "confinement",
            conflict: { file: rel, reason: srcCheck.reason, workers: [entry.name] }
          };
        }
        srcPath = srcCheck.absPath;
      }

      if (entry.mainAdvancedFiles && entry.mainAdvancedFiles.has(rel)) {
        return {
          kind: "main-advanced",
          conflict: { file: rel, reason: "main-advanced", workers: [entry.name] }
        };
      }

      return {
        kind: "apply",
        rel,
        action,
        srcPath,
        destPath: destCheck.absPath
      };
    }
  );

  const plannedOperations = [];
  for (const res of candidateChecks) {
    if (res.kind === "main-advanced") {
      mainAdvancedConflicts.push(res.conflict);
    } else if (res.kind === "confinement") {
      confinementConflicts.push(res.conflict);
    } else if (res.kind === "apply") {
      plannedOperations.push(res);
    }
  }

  for (const entry of workerEntries) {
    for (const blockedItem of entry.blocked || []) {
      confinementConflicts.push({
        file: blockedItem.file,
        reason: blockedItem.reason,
        workers: [entry.name]
      });
    }
  }

  const conflicts = [
    ...overlapConflicts,
    ...dirtyMainConflicts,
    ...mainAdvancedConflicts,
    ...confinementConflicts
  ];

  // 4. Atomic all-or-nothing gate: abort without mutating repoRoot if any preflight conflict exists
  if (conflicts.length > 0) {
    return {
      ok: false,
      mergedWorkers: [],
      conflicts,
      filesApplied: []
    };
  }

  // 5. Apply all validated operations into repoRoot with transactional rollback on mid-apply I/O failure
  plannedOperations.sort((a, b) => a.rel.localeCompare(b.rel));
  const filesApplied = [];
  const rollbackEntries = [];
  let backupDir = null;
  let backupCounter = 0;
  let preserveBackupDir = false;

  try {
    for (const op of plannedOperations) {
      let prior = null;
      try {
        const st = await fsp.lstat(op.destPath);
        if (st.isFile()) {
          if (!backupDir) {
            backupDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-merge-backup-"));
          }
          const backupPath = path.join(backupDir, `bak-${backupCounter++}`);
          await fsp.copyFile(op.destPath, backupPath);
          prior = { existed: true, rel: op.rel, destPath: op.destPath, backupPath, mode: st.mode };
        } else {
          prior = { existed: true, skipRestore: true, rel: op.rel, destPath: op.destPath };
        }
      } catch (err) {
        if (err && err.code === "ENOENT") {
          const createdDirs = [];
          if (op.action !== "deleted") {
            let dir = path.dirname(op.destPath);
            while (dir && dir !== repoRoot && isSameOrInside(dir, repoRoot)) {
              try {
                await fsp.access(dir);
                break;
              } catch {
                createdDirs.push(dir);
                const parent = path.dirname(dir);
                if (parent === dir) break;
                dir = parent;
              }
            }
          }
          prior = { existed: false, rel: op.rel, destPath: op.destPath, createdDirs };
        } else {
          throw err;
        }
      }

      if (!prior.skipRestore) {
        rollbackEntries.push(prior);
      }

      if (op.action === "deleted") {
        await fsp.rm(op.destPath, { force: true });
      } else {
        await fsp.mkdir(path.dirname(op.destPath), { recursive: true });
        await fsp.copyFile(op.srcPath, op.destPath);
      }
      filesApplied.push(op.rel);
    }
  } catch (applyErr) {
    const rollbackFailures = [];
    for (let i = rollbackEntries.length - 1; i >= 0; i--) {
      const entry = rollbackEntries[i];
      try {
        if (entry.existed) {
          await fsp.mkdir(path.dirname(entry.destPath), { recursive: true });
          await fsp.copyFile(entry.backupPath, entry.destPath);
          await fsp.chmod(entry.destPath, entry.mode).catch(() => {});
          await fsp.rm(entry.backupPath, { force: true }).catch(() => {});
        } else {
          await fsp.rm(entry.destPath, { force: true });
          for (const dir of entry.createdDirs) {
            await fsp.rmdir(dir).catch(() => {});
          }
        }
      } catch (rollbackErr) {
        if (entry.existed && entry.backupPath) {
          preserveBackupDir = true;
        }
        rollbackFailures.push({
          file: entry.rel,
          destPath: entry.destPath,
          backupPath: entry.existed ? entry.backupPath : null,
          error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
        });
      }
    }
    if (rollbackFailures.length > 0) {
      const failedSummary = rollbackFailures
        .map((f) =>
          f.backupPath
            ? `${f.file} (dest: ${f.destPath}, backup: ${f.backupPath}, error: ${f.error})`
            : `${f.file} (dest: ${f.destPath}, error: ${f.error})`
        )
        .join("; ");
      const backupNote =
        preserveBackupDir && backupDir
          ? ` Preserved backups for manual recovery in: ${backupDir}.`
          : "";
      const rollbackError = new Error(
        `${applyErr instanceof Error ? applyErr.message : String(applyErr)}; rollback failed for ${rollbackFailures.length} path(s): ${failedSummary}.${backupNote}`,
        { cause: applyErr }
      );
      if (applyErr && typeof applyErr === "object" && "code" in applyErr) {
        rollbackError.code = applyErr.code;
      }
      rollbackError.rollbackFailures = rollbackFailures;
      rollbackError.backupDir = preserveBackupDir ? backupDir : null;
      throw rollbackError;
    }
    throw applyErr;
  } finally {
    if (backupDir && !preserveBackupDir) {
      await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    ok: true,
    mergedWorkers: workerEntries.map((entry) => entry.name),
    conflicts: [],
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
  const repoRoot = gitInfo.repoRoot || canonicalizeExistingPath(workspaceRoot || process.cwd());
  const removed = [];
  const errors = [];
  const parentDirs = new Set();
  const rawWorktrees = Array.isArray(worktrees) ? worktrees : [];

  const perWorktreeResults = await mapWithConcurrency(
    rawWorktrees,
    DEFAULT_WORKTREE_CONCURRENCY,
    async (raw) => {
      const wtPath = typeof raw === "string" ? raw : raw?.worktreePath;
      let branch = typeof raw === "string" ? null : raw?.branch;
      let removedPath = null;
      let errorMsg = null;
      let parentDir = null;

      if (wtPath) {
        const absWt = path.resolve(wtPath);
        parentDir = path.dirname(absWt);
        let wtExists = false;
        try {
          await fsp.access(absWt);
          wtExists = true;
        } catch {
          wtExists = false;
        }

        if (!branch && gitInfo.isGitRepo && wtExists) {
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
          await fsp.rm(absWt, { recursive: true, force: true });
          removedPath = absWt;
        } catch (err) {
          errorMsg = `Failed to remove worktree ${absWt}: ${err.message}`;
        }
      }

      const validBranch =
        branch && gitInfo.isGitRepo && String(branch).startsWith("magpie-swarm/")
          ? String(branch)
          : null;

      return { removedPath, errorMsg, parentDir, validBranch };
    }
  );

  const branchesToDelete = [];
  const seenBranches = new Set();
  for (const res of perWorktreeResults) {
    if (res.parentDir) parentDirs.add(res.parentDir);
    if (res.removedPath) removed.push(res.removedPath);
    if (res.errorMsg) errors.push(res.errorMsg);
    if (res.validBranch && !seenBranches.has(res.validBranch)) {
      seenBranches.add(res.validBranch);
      branchesToDelete.push(res.validBranch);
    }
  }

  if (gitInfo.isGitRepo) {
    await runGit(["worktree", "prune"], repoRoot).catch(() => {});
  }

  if (gitInfo.isGitRepo && branchesToDelete.length > 0) {
    try {
      await runGit(["branch", "-D", ...branchesToDelete], repoRoot);
    } catch {
      for (const b of branchesToDelete) {
        await runGit(["branch", "-D", b], repoRoot).catch(() => {});
      }
    }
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
