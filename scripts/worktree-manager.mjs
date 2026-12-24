import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mapWithConcurrency } from "./concurrency.mjs";
import { canonicalizeExistingPath, isSameOrInside } from "./workspace-paths.mjs";

const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_WORKTREE_CONCURRENCY = 6;
const GIT_ADD_BATCH_SIZE = 100;
const SNAPSHOT_GIT_AUTHOR_ARGS = ["-c", "user.name=Magpie Swarm", "-c", "user.email=magpie-swarm@local"];
const DEFAULT_PREVIEW_MAX_BYTES = 48 * 1024;
const MIN_PREVIEW_MAX_BYTES = 1024;
const MAX_PREVIEW_MAX_BYTES = 128 * 1024;
const DEFAULT_PREVIEW_MAX_LINES = 500;
const MIN_PREVIEW_MAX_LINES = 20;
const MAX_PREVIEW_MAX_LINES = 2000;
const BINARY_PROBE_BYTES = 8192;

function createWorktreeAbortError(message = "Worktree operation aborted.") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createWorktreeAbortError();
  }
}

async function resolveCommonMainBaseCommit(repoRoot, commits, fallback) {
  const unique = [];
  const seen = new Set();
  for (const commit of commits || []) {
    const trimmed = typeof commit === "string" ? commit.trim() : "";
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  if (unique.length === 0) return fallback;
  if (unique.length === 1) return unique[0];
  try {
    const { stdout } = await runGit(["merge-base", "--octopus", ...unique], repoRoot);
    const resolved = stdout.trim();
    if (resolved) return resolved;
  } catch {
    // Fall back to pairwise merge-base reduction
  }
  let current = unique[0];
  for (let i = 1; i < unique.length; i++) {
    try {
      const { stdout } = await runGit(["merge-base", current, unique[i]], repoRoot);
      const next = stdout.trim();
      if (!next) return fallback;
      current = next;
    } catch {
      return fallback;
    }
  }
  return current || fallback;
}

function buildAncestorMap(entries) {
  const byName = new Map();
  for (const entry of entries || []) {
    if (entry?.name) {
      byName.set(entry.name, Array.isArray(entry.dependsOn) ? entry.dependsOn : []);
    }
  }

  const ancestors = new Map();
  function resolve(name, visiting) {
    if (ancestors.has(name)) return ancestors.get(name);
    const set = new Set();
    if (visiting.has(name)) return set;
    visiting.add(name);
    for (const dep of byName.get(name) || []) {
      if (!dep || dep === name) continue;
      set.add(dep);
      if (byName.has(dep)) {
        for (const trans of resolve(dep, visiting)) {
          set.add(trans);
        }
      }
    }
    visiting.delete(name);
    ancestors.set(name, set);
    return set;
  }

  for (const name of byName.keys()) {
    resolve(name, new Set());
  }
  return ancestors;
}

function findMaximalWorkers(workerNames, ancestorMap) {
  const unique = [];
  const seen = new Set();
  for (const name of workerNames || []) {
    if (name && !seen.has(name)) {
      seen.add(name);
      unique.push(name);
    }
  }
  if (unique.length <= 1) return unique;
  return unique.filter(
    (candidate) => !unique.some((other) => other !== candidate && ancestorMap.get(other)?.has(candidate)),
  );
}

function topologicalSortEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length <= 1) return [...list];

  const byName = new Map();
  const orderIndex = new Map();
  for (let i = 0; i < list.length; i++) {
    byName.set(list[i].name, list[i]);
    orderIndex.set(list[i].name, i);
  }

  const inDegree = new Map();
  const dependents = new Map();
  for (const entry of list) {
    inDegree.set(entry.name, 0);
    dependents.set(entry.name, []);
  }

  for (const entry of list) {
    const seenDeps = new Set();
    for (const dep of Array.isArray(entry.dependsOn) ? entry.dependsOn : []) {
      if (!byName.has(dep) || dep === entry.name || seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      inDegree.set(entry.name, inDegree.get(entry.name) + 1);
      dependents.get(dep).push(entry.name);
    }
  }

  const ready = [];
  for (const entry of list) {
    if (inDegree.get(entry.name) === 0) {
      ready.push(entry.name);
    }
  }

  const sorted = [];
  while (ready.length > 0) {
    // Keep deterministic original input ordering among ready nodes
    ready.sort((a, b) => orderIndex.get(a) - orderIndex.get(b));
    const currentName = ready.shift();
    sorted.push(byName.get(currentName));
    for (const childName of dependents.get(currentName) || []) {
      const nextDeg = inDegree.get(childName) - 1;
      inDegree.set(childName, nextDeg);
      if (nextDeg === 0) {
        ready.push(childName);
      }
    }
  }

  // Defensive fallback if any cyclic/unvisited entries remained
  if (sorted.length < list.length) {
    const included = new Set(sorted.map((e) => e.name));
    for (const entry of list) {
      if (!included.has(entry.name)) {
        sorted.push(entry);
      }
    }
  }

  return sorted;
}

async function stagePathsInBatches(worktreePath, relPaths) {
  for (let i = 0; i < relPaths.length; i += GIT_ADD_BATCH_SIZE) {
    const batch = relPaths.slice(i, i + GIT_ADD_BATCH_SIZE);
    if (batch.length > 0) {
      await runGit(["add", "-A", "--", ...batch], worktreePath);
    }
  }
}

async function hasStagedChanges(worktreePath) {
  try {
    await runGit(["diff", "--cached", "--quiet"], worktreePath);
    return false;
  } catch (err) {
    if (err && err.exitCode === 1) return true;
    throw err;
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

function getWorktreeOpPath(op) {
  return normalizePosixRel(op?.rel ?? op?.file ?? "");
}

function getPathDepth(relPath) {
  const normalized = normalizePosixRel(relPath);
  if (!normalized) return 0;
  return normalized.split("/").filter(Boolean).length;
}

function compareWorktreeOperations(a, b) {
  const aDeleted = a?.action === "deleted";
  const bDeleted = b?.action === "deleted";
  if (aDeleted !== bDeleted) {
    return aDeleted ? -1 : 1;
  }
  const aPath = getWorktreeOpPath(a);
  const bPath = getWorktreeOpPath(b);
  if (aDeleted) {
    const depthDiff = getPathDepth(bPath) - getPathDepth(aPath);
    if (depthDiff !== 0) return depthDiff;
  }
  return aPath.localeCompare(bPath);
}

async function pruneEmptyParentDirs(startDir, rootDir, { onDirRemoved } = {}) {
  const removedDirs = [];
  let dir = startDir;
  while (dir && dir !== rootDir && isSameOrInside(dir, rootDir)) {
    let mode;
    try {
      const st = await fsp.lstat(dir);
      if (!st.isDirectory()) break;
      mode = st.mode & 0o7777;
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
        continue;
      }
      break;
    }
    try {
      await fsp.rmdir(dir);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
        continue;
      }
      break;
    }
    const dirEntry = { path: dir, mode };
    removedDirs.unshift(dirEntry);
    if (typeof onDirRemoved === "function") {
      onDirRemoved(dirEntry);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return removedDirs;
}

async function removeEmptyDirectoryTree(targetPath, rootDir, { onDirRemoved } = {}) {
  if (!targetPath || targetPath === rootDir || !isSameOrInside(targetPath, rootDir)) {
    const err = new Error(`Refusing to remove directory outside root boundary: ${targetPath}`);
    err.code = "EPERM";
    throw err;
  }

  const dirsDeepestFirst = [];
  async function collectEmptyDirs(dirPath) {
    if (!isSameOrInside(dirPath, rootDir) || dirPath === rootDir) {
      const err = new Error(`Refusing to inspect directory outside root boundary: ${dirPath}`);
      err.code = "EPERM";
      throw err;
    }
    const st = await fsp.lstat(dirPath);
    if (!st.isDirectory()) {
      const err = new Error(`Directory not empty: non-directory entry at ${dirPath}`);
      err.code = "ENOTEMPTY";
      throw err;
    }
    const entries = await fsp.readdir(dirPath);
    for (const entry of entries) {
      const childPath = path.join(dirPath, entry);
      const childStat = await fsp.lstat(childPath);
      if (!childStat.isDirectory()) {
        const err = new Error(`Directory not empty: ${dirPath} contains ${entry}`);
        err.code = "ENOTEMPTY";
        throw err;
      }
      await collectEmptyDirs(childPath);
    }
    dirsDeepestFirst.push({ path: dirPath, mode: st.mode & 0o7777 });
  }

  await collectEmptyDirs(targetPath);

  const removedDirs = [];
  for (const dirEntry of dirsDeepestFirst) {
    await fsp.rmdir(dirEntry.path);
    removedDirs.unshift(dirEntry);
    if (typeof onDirRemoved === "function") {
      onDirRemoved(dirEntry);
    }
  }

  return removedDirs;
}

async function createDirsShallowestFirst(dirs) {
  for (const dir of dirs || []) {
    await fsp.mkdir(dir.path, { recursive: true });
  }
}

async function restoreDirModesDeepestFirst(dirs) {
  for (let i = (dirs?.length || 0) - 1; i >= 0; i--) {
    const dir = dirs[i];
    if (typeof dir?.mode === "number") {
      await fsp.chmod(dir.path, dir.mode).catch(() => {});
    }
  }
}

/**
 * Validates that a POSIX relative path stays strictly inside `canonicalRoot` without traversing
 * or targeting any symbolic link (including dangling symlinks and symlinked parent directories).
 */
async function validateConfinedWorktreePath(canonicalRoot, relPath, { requireRegularFile = false } = {}) {
  const normalized = normalizePosixRel(relPath);
  const segments = normalized ? normalized.split("/").filter(Boolean) : [];
  if (segments.length === 0 || segments.includes(".") || segments.includes("..") || segments.includes(".git")) {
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
    isFile: Boolean(targetStat?.isFile()),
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
          ...(options.env || {}),
        },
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
      },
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
    absWorktree,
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
        resolvedBaseCommit: null,
      };
    }
    try {
      const { stdout: verifiedBaseOut } = await runGit(
        ["rev-parse", "--verify", `${trimmedBaseCommit}^{commit}`],
        absWorktree,
      );
      resolvedBaseCommit = verifiedBaseOut.trim();
      const { stdout: headOut } = await runGit(["rev-parse", "HEAD"], absWorktree);
      const currentHead = headOut.trim();
      if (!resolvedBaseCommit || !currentHead) {
        return {
          changes: new Map(),
          blocked: [{ file: "*", reason: "unresolved-base-commit" }],
          resolvedBaseCommit: null,
        };
      }
      if (currentHead !== resolvedBaseCommit) {
        const { stdout: diffOut } = await runGit(
          ["-c", "core.quotepath=false", "diff", "--name-status", "-z", resolvedBaseCommit],
          absWorktree,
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
        resolvedBaseCommit: null,
      };
    }
  } else if (requireBaseCommit) {
    return {
      changes: new Map(),
      blocked: [{ file: "*", reason: "unresolved-base-commit" }],
      resolvedBaseCommit: null,
    };
  }

  // Verify existence consistency and canonical confinement against worktree disk state
  const entries = Array.from(effectiveChanges.entries());
  const checked = await mapWithConcurrency(entries, DEFAULT_WORKTREE_CONCURRENCY, async ([rel, action]) => {
    const check = await validateConfinedWorktreePath(absWorktree, rel, {
      requireRegularFile: action !== "deleted",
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
 * Commits all verified confined additions, edits, and deletions in an isolated worker worktree
 * onto its `magpie-swarm/*` branch as a snapshot commit so downstream DAG workers can branch
 * from it without touching the main repository working tree.
 */
export async function snapshotWorkerWorktree({
  worktreePath,
  baseCommit = null,
  workerName = "worker",
  signal = null,
}) {
  throwIfAborted(signal);
  if (!worktreePath) {
    throw new Error("snapshotWorkerWorktree requires worktreePath.");
  }
  const absWorktree = canonicalizeExistingPath(worktreePath);
  await fsp.access(absWorktree);
  throwIfAborted(signal);

  const { stdout: initialPorcelain } = await runGit(
    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
    absWorktree,
  );
  throwIfAborted(signal);
  const initialChanges = parsePorcelainZ(initialPorcelain);
  const blocked = [];

  if (initialChanges.size > 0) {
    // Reset index to HEAD first so no unverified symlink/outside path can remain staged
    await runGit(["reset", "-q", "HEAD"], absWorktree);
    throwIfAborted(signal);

    const { stdout: resetPorcelain } = await runGit(
      ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
      absWorktree,
    );
    throwIfAborted(signal);
    const workingChanges = parsePorcelainZ(resetPorcelain);
    const entries = Array.from(workingChanges.entries());

    const checked = await mapWithConcurrency(entries, DEFAULT_WORKTREE_CONCURRENCY, async ([rel, action]) => {
      const check = await validateConfinedWorktreePath(absWorktree, rel, {
        requireRegularFile: action !== "deleted",
      });
      if (!check.ok) {
        if (check.reason === "symlink-blocked" || check.reason === "path-outside-repo") {
          return { kind: "blocked", rel, reason: check.reason };
        }
        if (check.reason === "missing") {
          return { kind: "stage", rel };
        }
        return null;
      }
      return { kind: "stage", rel };
    });
    throwIfAborted(signal);

    const pathsToStage = [];
    for (const item of checked) {
      if (!item) continue;
      if (item.kind === "blocked") {
        blocked.push({ file: item.rel, reason: item.reason });
      } else {
        pathsToStage.push(item.rel);
      }
    }

    if (pathsToStage.length > 0) {
      pathsToStage.sort((a, b) => a.localeCompare(b));
      await stagePathsInBatches(absWorktree, pathsToStage);
      throwIfAborted(signal);
      if (await hasStagedChanges(absWorktree)) {
        throwIfAborted(signal);
        const safeLabel = sanitizeSegment(workerName, "worker");
        await runGit(
          [
            ...SNAPSHOT_GIT_AUTHOR_ARGS,
            "commit",
            "-m",
            `magpie-swarm snapshot: ${safeLabel}`,
            "--no-verify",
            "--no-gpg-sign",
          ],
          absWorktree,
        );
      }
    }
  }

  throwIfAborted(signal);
  const { stdout: headOut } = await runGit(["rev-parse", "HEAD"], absWorktree);
  const snapshotCommit = headOut.trim();
  const { changes, blocked: netBlocked } = await collectWorktreeChanges(absWorktree, baseCommit);
  const modifiedFiles = Array.from(changes.keys()).sort((a, b) => a.localeCompare(b));

  const seenBlocked = new Set(blocked.map((b) => `${b.file}:${b.reason}`));
  for (const item of netBlocked) {
    const key = `${item.file}:${item.reason}`;
    if (!seenBlocked.has(key)) {
      seenBlocked.add(key);
      blocked.push(item);
    }
  }

  return {
    snapshotCommit,
    baseCommit: baseCommit || snapshotCommit,
    modifiedFiles,
    blocked,
  };
}

function createStagingConflictError(workerName, conflicts) {
  const summary = conflicts
    .map((c) => `${c.file} (${c.reason}${c.workers?.length ? `: ${c.workers.join(", ")}` : ""})`)
    .join("; ");
  const err = new Error(
    `Cannot stage upstream worktrees for worker "${workerName}": conflicting upstream edits on ${summary}`,
  );
  err.code = "WORKTREE_STAGING_CONFLICT";
  err.conflicts = conflicts;
  return err;
}

/**
 * Creates an isolated git worktree under `${dataDir}/worktrees/${swarmId}/${workerName}`
 * on branch `magpie-swarm/${swarmId}/${workerName}`.
 *
 * When `upstreamWorktrees` is provided, roots the new worktree on the upstream snapshot commit
 * (single frontier ancestor) or builds a combined base commit across multiple upstream snapshots,
 * failing with a structured `WORKTREE_STAGING_CONFLICT` error if independent upstream workers
 * edited the same file.
 */
export async function createWorkerWorktree({
  swarmId,
  workerName,
  workspaceRoot,
  dataDir,
  baseCommit: requestedBaseCommit = null,
  mainBaseCommit: requestedMainBaseCommit = null,
  upstreamWorktrees = [],
  seedFromWorkspaceFiles = [],
  signal = null,
}) {
  throwIfAborted(signal);
  if (!swarmId) throw new Error("createWorkerWorktree requires swarmId.");
  if (!workerName) throw new Error("createWorkerWorktree requires workerName.");
  if (!dataDir) throw new Error("createWorkerWorktree requires dataDir.");

  const gitInfo = await detectGitRepo(workspaceRoot);
  if (!gitInfo.isGitRepo || !gitInfo.repoRoot) {
    throw new Error(`Cannot create isolated worktree: "${workspaceRoot}" is not inside a Git repository.`);
  }
  throwIfAborted(signal);

  let repoHead;
  try {
    const { stdout } = await runGit(["rev-parse", "HEAD"], gitInfo.repoRoot);
    repoHead = stdout.trim();
  } catch {
    throw new Error(
      `Cannot create isolated worktree: Git repository "${gitInfo.repoRoot}" has no commits yet (unborn HEAD).`,
    );
  }

  const validUpstreams = (Array.isArray(upstreamWorktrees) ? upstreamWorktrees : []).filter(
    (u) => u?.name && u.worktreePath,
  );

  // Plan upstream staging BEFORE creating/modifying any worktree so conflicts fail cleanly
  let startCommit = requestedBaseCommit || repoHead;
  let effectiveMainBaseCommit = requestedMainBaseCommit || requestedBaseCommit || repoHead;
  let fanInPlan = null;

  if (validUpstreams.length > 0) {
    const orderedUpstreams = topologicalSortEntries(validUpstreams);
    const ancestorMap = buildAncestorMap(orderedUpstreams);
    const frontier = findMaximalWorkers(
      orderedUpstreams.map((u) => u.name),
      ancestorMap,
    );

    const resolveUpstreamMainBase = async (u, fallbackCommit) => {
      if (u?.mainBaseCommit) return u.mainBaseCommit;
      const candidate = u?.baseCommit || u?.snapshotCommit || fallbackCommit;
      if (candidate && candidate !== repoHead) {
        try {
          const { stdout } = await runGit(["merge-base", repoHead, candidate], gitInfo.repoRoot);
          const merged = stdout.trim();
          if (merged) return merged;
        } catch {
          // ignore
        }
      }
      return candidate || fallbackCommit;
    };

    if (frontier.length === 1) {
      const parent = orderedUpstreams.find((u) => u.name === frontier[0]);
      if (parent?.snapshotCommit) {
        startCommit = parent.snapshotCommit;
      } else if (parent?.worktreePath) {
        const { stdout: parentHead } = await runGit(["rev-parse", "HEAD"], parent.worktreePath);
        startCommit = parentHead.trim() || parent.baseCommit || repoHead;
      }
      if (!requestedMainBaseCommit) {
        const upstreamMainBases = await mapWithConcurrency(orderedUpstreams, DEFAULT_WORKTREE_CONCURRENCY, (u) =>
          resolveUpstreamMainBase(u, repoHead),
        );
        effectiveMainBaseCommit = await resolveCommonMainBaseCommit(gitInfo.repoRoot, upstreamMainBases, repoHead);
      }
    } else if (frontier.length > 1) {
      const collected = await mapWithConcurrency(orderedUpstreams, DEFAULT_WORKTREE_CONCURRENCY, async (u) => {
        const absWt = canonicalizeExistingPath(u.worktreePath);
        const { changes, blocked } = await collectWorktreeChanges(absWt, u.baseCommit || repoHead);
        const mainBase = await resolveUpstreamMainBase(u, repoHead);
        return {
          name: u.name,
          worktreePath: absWt,
          mainBaseCommit: mainBase,
          changes,
          blocked,
        };
      });
      throwIfAborted(signal);

      const byName = new Map(collected.map((c) => [c.name, c]));
      const fileToUpstreams = new Map();
      for (const entry of collected) {
        for (const rel of entry.changes.keys()) {
          if (!fileToUpstreams.has(rel)) fileToUpstreams.set(rel, []);
          fileToUpstreams.get(rel).push(entry.name);
        }
      }

      const conflicts = [];
      const winningFiles = [];
      for (const [rel, touchingNames] of fileToUpstreams.entries()) {
        const maximal = findMaximalWorkers(touchingNames, ancestorMap);
        if (maximal.length > 1) {
          conflicts.push({
            file: rel,
            reason: "worker-overlap",
            workers: maximal,
          });
        } else if (maximal.length === 1) {
          const winnerName = maximal[0];
          const winnerEntry = byName.get(winnerName);
          winningFiles.push({
            file: rel,
            action: winnerEntry.changes.get(rel),
            winnerName,
            winnerWorktreePath: winnerEntry.worktreePath,
          });
        }
      }

      for (const entry of collected) {
        for (const blockedItem of entry.blocked || []) {
          conflicts.push({
            file: blockedItem.file,
            reason: blockedItem.reason,
            workers: [entry.name],
          });
        }
      }

      if (conflicts.length > 0) {
        conflicts.sort(
          (a, b) =>
            a.file.localeCompare(b.file) ||
            String(a.reason || "").localeCompare(String(b.reason || "")) ||
            (a.workers || []).join(",").localeCompare((b.workers || []).join(",")),
        );
        throw createStagingConflictError(workerName, conflicts);
      }

      const commonMainBase = await resolveCommonMainBaseCommit(
        gitInfo.repoRoot,
        collected.map((c) => c.mainBaseCommit),
        repoHead,
      );
      effectiveMainBaseCommit = requestedMainBaseCommit || commonMainBase;
      startCommit = commonMainBase;
      fanInPlan = winningFiles;
    }
  }

  throwIfAborted(signal);

  const safeSwarmId = sanitizeSegment(swarmId, "swarm");
  const safeWorkerName = sanitizeSegment(workerName, "worker");
  const worktreeDir = path.join(path.resolve(dataDir), "worktrees", safeSwarmId, safeWorkerName);
  const branch = `magpie-swarm/${safeSwarmId}/${safeWorkerName}`;

  await fsp.mkdir(path.dirname(worktreeDir), { recursive: true });
  throwIfAborted(signal);

  // Clean up any stale leftover worktree/branch from an aborted prior run
  if (fs.existsSync(worktreeDir)) {
    await runGit(["worktree", "remove", "--force", worktreeDir], gitInfo.repoRoot).catch(() => {});
    await fsp.rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
  }
  await runGit(["worktree", "prune"], gitInfo.repoRoot).catch(() => {});
  await runGit(["branch", "-D", branch], gitInfo.repoRoot).catch(() => {});
  throwIfAborted(signal);

  await runGit(["worktree", "add", "-b", branch, worktreeDir, startCommit], gitInfo.repoRoot);

  const canonicalWorktree = canonicalizeExistingPath(worktreeDir);
  let effectiveBaseCommit = startCommit;

  if (fanInPlan && fanInPlan.length > 0) {
    try {
      throwIfAborted(signal);
      const appliedPaths = new Set();
      const stagingConflicts = [];

      fanInPlan.sort(compareWorktreeOperations);

      for (const item of fanInPlan) {
        throwIfAborted(signal);
        const destCheck = await validateConfinedWorktreePath(canonicalWorktree, item.file, {
          requireRegularFile: false,
        });
        if (!destCheck.ok) {
          stagingConflicts.push({
            file: item.file,
            reason: destCheck.reason,
            workers: [item.winnerName],
          });
          continue;
        }

        if (item.action === "deleted") {
          await fsp.rm(destCheck.absPath, { force: true });
          await pruneEmptyParentDirs(path.dirname(destCheck.absPath), canonicalWorktree);
          appliedPaths.add(item.file);
        } else {
          const srcCheck = await validateConfinedWorktreePath(item.winnerWorktreePath, item.file, {
            requireRegularFile: true,
          });
          if (!srcCheck.ok) {
            stagingConflicts.push({
              file: item.file,
              reason: srcCheck.reason,
              workers: [item.winnerName],
            });
            continue;
          }
          try {
            const destStat = await fsp.lstat(destCheck.absPath);
            if (destStat.isDirectory()) {
              await removeEmptyDirectoryTree(destCheck.absPath, canonicalWorktree);
            }
          } catch (err) {
            if (err?.code !== "ENOENT") {
              throw err;
            }
          }
          await fsp.mkdir(path.dirname(destCheck.absPath), { recursive: true });
          await fsp.copyFile(srcCheck.absPath, destCheck.absPath);
          appliedPaths.add(item.file);
        }
      }

      if (stagingConflicts.length > 0) {
        throw createStagingConflictError(workerName, stagingConflicts);
      }

      throwIfAborted(signal);

      // Stage only paths that actually differ from startCommit and were in appliedPaths
      const { stdout: stagedStatusOut } = await runGit(
        ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
        canonicalWorktree,
      );
      const statusPaths = Array.from(parsePorcelainZ(stagedStatusOut).keys())
        .filter((rel) => appliedPaths.has(rel))
        .sort((a, b) => a.localeCompare(b));

      if (statusPaths.length > 0) {
        await stagePathsInBatches(canonicalWorktree, statusPaths);
        throwIfAborted(signal);
        if (await hasStagedChanges(canonicalWorktree)) {
          throwIfAborted(signal);
          await runGit(
            [
              ...SNAPSHOT_GIT_AUTHOR_ARGS,
              "commit",
              "-m",
              `magpie-swarm staged base: ${safeWorkerName}`,
              "--no-verify",
              "--no-gpg-sign",
            ],
            canonicalWorktree,
          );
          const { stdout: combinedHead } = await runGit(["rev-parse", "HEAD"], canonicalWorktree);
          effectiveBaseCommit = combinedHead.trim() || startCommit;
        }
      }
    } catch (err) {
      // Roll back the partially staged worktree and branch cleanly on failure or abort
      await runGit(["worktree", "remove", "--force", canonicalWorktree], gitInfo.repoRoot).catch(() => {});
      await fsp.rm(canonicalWorktree, { recursive: true, force: true }).catch(() => {});
      await runGit(["worktree", "prune"], gitInfo.repoRoot).catch(() => {});
      await runGit(["branch", "-D", branch], gitInfo.repoRoot).catch(() => {});
      throw err;
    }
  } else if (signal?.aborted) {
    await runGit(["worktree", "remove", "--force", canonicalWorktree], gitInfo.repoRoot).catch(() => {});
    await fsp.rm(canonicalWorktree, { recursive: true, force: true }).catch(() => {});
    await runGit(["worktree", "prune"], gitInfo.repoRoot).catch(() => {});
    await runGit(["branch", "-D", branch], gitInfo.repoRoot).catch(() => {});
    throw createWorktreeAbortError();
  }

  const seededPaths = new Set();
  const normalizedSeedFiles = Array.from(
    new Set(
      (Array.isArray(seedFromWorkspaceFiles) ? seedFromWorkspaceFiles : [])
        .map((p) => normalizePosixRel(p))
        .filter(Boolean),
    ),
  ).sort((a, b) => a.localeCompare(b));

  if (normalizedSeedFiles.length > 0) {
    try {
      throwIfAborted(signal);
      for (const rel of normalizedSeedFiles) {
        throwIfAborted(signal);
        const srcCheck = await validateConfinedWorktreePath(gitInfo.repoRoot, rel, {
          requireRegularFile: false,
        });
        const destCheck = await validateConfinedWorktreePath(canonicalWorktree, rel, {
          requireRegularFile: false,
        });
        if (!srcCheck.ok || !destCheck.ok) {
          continue;
        }
        if (srcCheck.exists && srcCheck.isFile) {
          await fsp.mkdir(path.dirname(destCheck.absPath), { recursive: true });
          await fsp.copyFile(srcCheck.absPath, destCheck.absPath);
          seededPaths.add(rel);
        } else if (!srcCheck.exists) {
          if (destCheck.exists) {
            await fsp.rm(destCheck.absPath, { force: true });
          }
          seededPaths.add(rel);
        }
      }

      if (seededPaths.size > 0) {
        throwIfAborted(signal);
        const { stdout: seedStatusOut } = await runGit(
          ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
          canonicalWorktree,
        );
        const seedStatusPaths = Array.from(parsePorcelainZ(seedStatusOut).keys())
          .filter((rel) => seededPaths.has(rel))
          .sort((a, b) => a.localeCompare(b));

        if (seedStatusPaths.length > 0) {
          await stagePathsInBatches(canonicalWorktree, seedStatusPaths);
          throwIfAborted(signal);
          if (await hasStagedChanges(canonicalWorktree)) {
            throwIfAborted(signal);
            await runGit(
              [
                ...SNAPSHOT_GIT_AUTHOR_ARGS,
                "commit",
                "-m",
                `magpie-swarm reopened base: ${safeWorkerName}`,
                "--no-verify",
                "--no-gpg-sign",
              ],
              canonicalWorktree,
            );
            const { stdout: reopenedHead } = await runGit(["rev-parse", "HEAD"], canonicalWorktree);
            effectiveBaseCommit = reopenedHead.trim() || effectiveBaseCommit;
          }
        }
      }
    } catch (err) {
      await runGit(["worktree", "remove", "--force", canonicalWorktree], gitInfo.repoRoot).catch(() => {});
      await fsp.rm(canonicalWorktree, { recursive: true, force: true }).catch(() => {});
      await runGit(["worktree", "prune"], gitInfo.repoRoot).catch(() => {});
      await runGit(["branch", "-D", branch], gitInfo.repoRoot).catch(() => {});
      throw err;
    }
  }

  const effectiveWorkdir = gitInfo.relSubPath
    ? path.join(canonicalWorktree, ...gitInfo.relSubPath.split("/"))
    : canonicalWorktree;

  return {
    worktreePath: canonicalWorktree,
    branch,
    baseCommit: effectiveBaseCommit,
    mainBaseCommit: effectiveMainBaseCommit,
    repoRoot: gitInfo.repoRoot,
    effectiveWorkdir,
    seededFiles: Array.from(seededPaths).sort((a, b) => a.localeCompare(b)),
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
      absWorktree,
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

function clampPreviewLimit(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function truncateDiffText(rawText, maxBytes, maxLines) {
  const text = String(rawText || "");
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = text ? text.split("\n") : [];
  const totalLines = lines.length;

  if (totalBytes <= maxBytes && totalLines <= maxLines) {
    return {
      patch: text,
      truncated: false,
      truncationReason: null,
      totalBytes,
      totalLines,
      patchBytes: totalBytes,
    };
  }

  const kept = [];
  let usedBytes = 0;
  let reason = null;
  for (let i = 0; i < lines.length; i++) {
    if (kept.length >= maxLines) {
      reason = "max-lines";
      break;
    }
    const line = lines[i];
    const lineBytes = Buffer.byteLength(kept.length > 0 ? `\n${line}` : line, "utf8");
    if (usedBytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        // Keep at least a bounded prefix of the first line
        const prefix = Buffer.from(line, "utf8")
          .subarray(0, Math.max(64, maxBytes - 64))
          .toString("utf8");
        kept.push(prefix);
        usedBytes = Buffer.byteLength(prefix, "utf8");
      }
      reason = "max-bytes";
      break;
    }
    kept.push(line);
    usedBytes += lineBytes;
  }

  const notice = `\n... [diff truncated (${reason || "limit"}): showing ${kept.length}/${totalLines} lines, ${usedBytes}/${totalBytes} bytes]`;
  const patch = kept.join("\n") + notice;
  return {
    patch,
    truncated: true,
    truncationReason: reason || "limit",
    totalBytes,
    totalLines,
    patchBytes: Buffer.byteLength(patch, "utf8"),
  };
}

async function buildUntrackedFileDiff(absWorktree, rel, maxBytes, maxLines) {
  const check = await validateConfinedWorktreePath(absWorktree, rel, { requireRegularFile: true });
  if (!check.ok) {
    return {
      binary: false,
      patch: `Unable to preview untracked file "${rel}" (${check.reason}).`,
      truncated: false,
      truncationReason: null,
      totalBytes: 0,
      totalLines: 0,
      patchBytes: 0,
    };
  }

  let st;
  try {
    st = await fsp.stat(check.absPath);
  } catch {
    return {
      binary: false,
      patch: `Unable to stat untracked file "${rel}".`,
      truncated: false,
      truncationReason: null,
      totalBytes: 0,
      totalLines: 0,
      patchBytes: 0,
    };
  }

  const totalFileBytes = st.size || 0;
  // Read slightly more than maxBytes so we can detect binary + accurately mark truncation without reading huge files
  const readCap = Math.min(totalFileBytes, Math.max(maxBytes + 4096, BINARY_PROBE_BYTES));
  let buf = Buffer.alloc(0);
  if (readCap > 0) {
    const fh = await fsp.open(check.absPath, "r");
    try {
      buf = Buffer.alloc(readCap);
      const { bytesRead } = await fh.read(buf, 0, readCap, 0);
      buf = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }

  if (isBinaryBuffer(buf)) {
    const notice = `Binary file ${rel} added (${totalFileBytes} bytes; preview omitted).`;
    return {
      binary: true,
      patch: notice,
      truncated: false,
      truncationReason: null,
      totalBytes: totalFileBytes,
      totalLines: 0,
      patchBytes: Buffer.byteLength(notice, "utf8"),
    };
  }

  if (totalFileBytes === 0) {
    const emptyPatch = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +0,0 @@\n(empty file added)`;
    return {
      binary: false,
      patch: emptyPatch,
      truncated: false,
      truncationReason: null,
      totalBytes: 0,
      totalLines: 0,
      patchBytes: Buffer.byteLength(emptyPatch, "utf8"),
    };
  }

  const content = buf.toString("utf8");
  const rawLines = content.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const header = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${rawLines.length} @@`;
  const body = rawLines.map((l) => `+${l}`).join("\n");
  const fullPatch = `${header}\n${body}`;
  const res = truncateDiffText(fullPatch, maxBytes, maxLines);
  if (totalFileBytes > readCap && !res.truncated) {
    const notice = `\n... [diff truncated (max-bytes): file size ${totalFileBytes} bytes exceeds preview read limit]`;
    res.patch += notice;
    res.truncated = true;
    res.truncationReason = "max-bytes";
    res.totalBytes = totalFileBytes;
    res.patchBytes = Buffer.byteLength(res.patch, "utf8");
  } else if (totalFileBytes > readCap) {
    res.totalBytes = totalFileBytes;
  }
  return {
    binary: false,
    ...res,
  };
}

async function buildWorkerFileDiff(entry, rel, action, maxBytes, maxLines) {
  const diffRef = entry.baseCommit || "HEAD";
  let stdout = "";
  try {
    const res = await runGit(
      ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-color", diffRef, "--", rel],
      entry.worktreePath,
    );
    stdout = res.stdout || "";
  } catch {
    stdout = "";
  }

  if (!stdout.trim()) {
    if (action === "added") {
      return buildUntrackedFileDiff(entry.worktreePath, rel, maxBytes, maxLines);
    }
    if (action === "deleted") {
      const notice = `--- a/${rel}\n+++ /dev/null\n(file deleted)`;
      return {
        binary: false,
        patch: notice,
        truncated: false,
        truncationReason: null,
        totalBytes: Buffer.byteLength(notice, "utf8"),
        totalLines: 3,
        patchBytes: Buffer.byteLength(notice, "utf8"),
      };
    }
    return {
      binary: false,
      patch: "",
      truncated: false,
      truncationReason: null,
      totalBytes: 0,
      totalLines: 0,
      patchBytes: 0,
    };
  }

  if (/^Binary files .+ differ$/m.test(stdout) || /^GIT binary patch$/m.test(stdout)) {
    const notice = `Binary file ${rel} ${action === "added" ? "added" : action === "deleted" ? "deleted" : "modified"} (preview omitted).`;
    return {
      binary: true,
      patch: notice,
      truncated: false,
      truncationReason: null,
      totalBytes: Buffer.byteLength(stdout, "utf8"),
      totalLines: 0,
      patchBytes: Buffer.byteLength(notice, "utf8"),
    };
  }

  const trimmed = truncateDiffText(stdout.trimEnd(), maxBytes, maxLines);
  return {
    binary: false,
    ...trimmed,
  };
}

async function doesMainFileMatchSeededBase(repoRoot, baseCommit, rel) {
  if (!baseCommit || !rel) return false;
  const destCheck = await validateConfinedWorktreePath(repoRoot, rel, { requireRegularFile: false });
  if (!destCheck.ok) return false;

  let baseBlobHash = null;
  try {
    const { stdout } = await runGit(["rev-parse", "--verify", `${baseCommit}:${rel}`], repoRoot);
    baseBlobHash = stdout.trim() || null;
  } catch {
    baseBlobHash = null;
  }

  if (!destCheck.exists) {
    return baseBlobHash === null;
  }
  if (!destCheck.isFile || baseBlobHash === null) {
    return false;
  }

  try {
    const { stdout } = await runGit(["hash-object", "--", destCheck.absPath], repoRoot);
    return stdout.trim() === baseBlobHash;
  } catch {
    return false;
  }
}

/**
 * Runs read-only preflight analysis across worker worktrees: collects changes, resolves
 * DAG ancestor-descendant edits, and checks for worker-overlap, dirty-main, main-advanced,
 * symlink/path confinement, and unresolved-base-commit conflicts without mutating repoRoot.
 */
async function analyzeSwarmWorktrees({ workspaceRoot, workers = [] }) {
  const gitInfo = await detectGitRepo(workspaceRoot);
  if (!gitInfo.isGitRepo || !gitInfo.repoRoot) {
    throw new Error(`Cannot inspect worktrees: "${workspaceRoot}" is not inside a Git repository.`);
  }
  const repoRoot = gitInfo.repoRoot;

  // 1. Detect dirty files and HEAD in main repo working tree BEFORE touching anything
  const mainStatusRes = await runGit(
    ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "-z"],
    repoRoot,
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
        repoRoot,
      ).then(({ stdout }) => parseDiffNameOnlyZ(stdout));
      mainAdvancedCache.set(baseCommit, promise);
    }
    return mainAdvancedCache.get(baseCommit);
  };

  // 2. Collect changes per worker worktree (bounded concurrency, deterministic input order)
  const rawWorkers = Array.isArray(workers) ? workers : [];
  const collected = await mapWithConcurrency(rawWorkers, DEFAULT_WORKTREE_CONCURRENCY, async (w) => {
    if (!w?.worktreePath) return null;
    const absWt = canonicalizeExistingPath(w.worktreePath);
    try {
      await fsp.access(absWt);
    } catch {
      return null;
    }
    const workerName = String(w.name || path.basename(absWt));
    let effectiveBaseCommit = typeof w.baseCommit === "string" && w.baseCommit.trim() ? w.baseCommit.trim() : null;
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
      requireBaseCommit: true,
    });

    const dependsOn = Array.isArray(w.dependsOn) ? [...w.dependsOn] : [];

    // Resolve the original main baseline commit separately from the staged worktree start commit
    // so main-advanced drift checks compare main's original baseline against current mainHead
    // without falsely flagging upstream staged changes as main drift.
    let resolvedMainBaseCommit = null;
    const requestedMainBaseCommit =
      typeof w.mainBaseCommit === "string" && w.mainBaseCommit.trim() ? w.mainBaseCommit.trim() : null;
    if (requestedMainBaseCommit) {
      if (!requestedMainBaseCommit.startsWith("-")) {
        try {
          const { stdout: verifiedMainBaseOut } = await runGit(
            ["rev-parse", "--verify", `${requestedMainBaseCommit}^{commit}`],
            repoRoot,
          );
          resolvedMainBaseCommit = verifiedMainBaseOut.trim() || null;
        } catch {
          resolvedMainBaseCommit = null;
        }
      }
      if (!resolvedMainBaseCommit) {
        return {
          name: workerName,
          worktreePath: absWt,
          branch: w.branch || null,
          baseCommit: resolvedBaseCommit,
          mainBaseCommit: null,
          dependsOn,
          changes: new Map(),
          blocked: [{ file: "*", reason: "unresolved-base-commit" }],
          mainAdvancedFiles: new Set(),
        };
      }
    } else if (resolvedBaseCommit) {
      if (dependsOn.length > 0 && mainHead && resolvedBaseCommit !== mainHead) {
        try {
          const { stdout: mergeBaseOut } = await runGit(["merge-base", mainHead, resolvedBaseCommit], repoRoot);
          resolvedMainBaseCommit = mergeBaseOut.trim() || null;
        } catch {
          resolvedMainBaseCommit = null;
        }
        if (!resolvedMainBaseCommit) {
          return {
            name: workerName,
            worktreePath: absWt,
            branch: w.branch || null,
            baseCommit: resolvedBaseCommit,
            mainBaseCommit: null,
            dependsOn,
            changes: new Map(),
            blocked: [{ file: "*", reason: "unresolved-base-commit" }],
            mainAdvancedFiles: new Set(),
          };
        }
      } else {
        resolvedMainBaseCommit = resolvedBaseCommit;
      }
    }

    let mainAdvancedFiles = new Set();
    if (resolvedMainBaseCommit && mainHead && mainHead !== resolvedMainBaseCommit) {
      try {
        mainAdvancedFiles = await getMainAdvancedFiles(resolvedMainBaseCommit);
      } catch {
        return {
          name: workerName,
          worktreePath: absWt,
          branch: w.branch || null,
          baseCommit: null,
          mainBaseCommit: null,
          dependsOn,
          changes: new Map(),
          blocked: [{ file: "*", reason: "unresolved-base-commit" }],
          mainAdvancedFiles: new Set(),
        };
      }
    }
    const seededFiles = new Set(
      (Array.isArray(w.seededFiles) ? w.seededFiles : []).map((p) => normalizePosixRel(p)).filter(Boolean),
    );
    return {
      name: workerName,
      worktreePath: absWt,
      branch: w.branch || null,
      baseCommit: resolvedBaseCommit,
      mainBaseCommit: resolvedMainBaseCommit,
      dependsOn,
      seededFiles,
      changes,
      blocked,
      mainAdvancedFiles,
    };
  });

  const workerEntries = topologicalSortEntries(collected.filter(Boolean));
  const workerEntryByName = new Map(workerEntries.map((entry) => [entry.name, entry]));
  const ancestorMap = buildAncestorMap(workerEntries);
  const fileToWorkers = new Map();

  for (const entry of workerEntries) {
    for (const rel of entry.changes.keys()) {
      if (!fileToWorkers.has(rel)) fileToWorkers.set(rel, []);
      fileToWorkers.get(rel).push(entry.name);
    }
  }

  // 3. Filter final per-file versions by DAG dependencies, then preflight ALL conflicts and
  //    confinement checks upfront before mutating repoRoot.
  //    DAG ancestor-descendant edits resolve in topological order so downstream edits supersede
  //    upstream ancestor versions without triggering false `worker-overlap` conflicts.
  const overlapConflicts = [];
  const dirtyMainConflicts = [];
  const mainAdvancedConflicts = [];
  const confinementConflicts = [];
  const singleWorkerCandidates = [];

  for (const [rel, touchingWorkers] of fileToWorkers.entries()) {
    const maximalWorkers = findMaximalWorkers(touchingWorkers, ancestorMap);
    if (maximalWorkers.length > 1) {
      overlapConflicts.push({
        file: rel,
        reason: "worker-overlap",
        workers: maximalWorkers,
      });
    } else if (maximalWorkers.length === 1) {
      const winnerEntry = workerEntryByName.get(maximalWorkers[0]);
      const isSeededFile = Boolean(winnerEntry?.seededFiles?.has(rel));
      if (isSeededFile) {
        const matchesSeededBase = await doesMainFileMatchSeededBase(repoRoot, winnerEntry.baseCommit, rel);
        if (!matchesSeededBase) {
          dirtyMainConflicts.push({
            file: rel,
            reason: "dirty-main",
            workers: maximalWorkers,
          });
          continue;
        }
      } else if (mainDirtyFiles.has(rel)) {
        dirtyMainConflicts.push({
          file: rel,
          reason: "dirty-main",
          workers: maximalWorkers,
        });
        continue;
      }

      const hasMainAdvanced = touchingWorkers.some((name) => workerEntryByName.get(name)?.mainAdvancedFiles?.has(rel));
      singleWorkerCandidates.push({
        rel,
        entry: winnerEntry,
        action: winnerEntry.changes.get(rel),
        hasMainAdvanced,
      });
    }
  }

  const candidateChecks = await mapWithConcurrency(
    singleWorkerCandidates,
    DEFAULT_WORKTREE_CONCURRENCY,
    async ({ rel, entry, action, hasMainAdvanced }) => {
      const destCheck = await validateConfinedWorktreePath(repoRoot, rel, {
        requireRegularFile: false,
      });
      if (!destCheck.ok) {
        return {
          kind: "confinement",
          conflict: { file: rel, reason: destCheck.reason, workers: [entry.name] },
        };
      }

      let srcPath = null;
      if (action !== "deleted") {
        const srcCheck = await validateConfinedWorktreePath(entry.worktreePath, rel, {
          requireRegularFile: true,
        });
        if (!srcCheck.ok) {
          return {
            kind: "confinement",
            conflict: { file: rel, reason: srcCheck.reason, workers: [entry.name] },
          };
        }
        srcPath = srcCheck.absPath;
      }

      if (hasMainAdvanced) {
        return {
          kind: "main-advanced",
          conflict: { file: rel, reason: "main-advanced", workers: [entry.name] },
        };
      }

      return {
        kind: "apply",
        rel,
        action,
        workerName: entry.name,
        srcPath,
        destPath: destCheck.absPath,
      };
    },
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
        workers: [entry.name],
      });
    }
  }

  const conflicts = [...overlapConflicts, ...dirtyMainConflicts, ...mainAdvancedConflicts, ...confinementConflicts];
  return {
    repoRoot,
    mainHead,
    workerEntries,
    conflicts,
    plannedOperations,
  };
}

/**
 * Read-only dry-run preview of isolated worker worktrees. Reuses all merge preflight checks
 * and returns per-worker `diffStat`, preflight `conflicts`, file lists, and bounded unified diffs
 * against each worker's `baseCommit` (including untracked files) without mutating `repoRoot`.
 */
export async function previewSwarmWorktrees({
  workspaceRoot,
  workers = [],
  file = null,
  maxBytes = DEFAULT_PREVIEW_MAX_BYTES,
  maxLines = DEFAULT_PREVIEW_MAX_LINES,
  preflightOnly = false,
}) {
  const effectiveMaxBytes = clampPreviewLimit(
    maxBytes,
    DEFAULT_PREVIEW_MAX_BYTES,
    MIN_PREVIEW_MAX_BYTES,
    MAX_PREVIEW_MAX_BYTES,
  );
  const effectiveMaxLines = clampPreviewLimit(
    maxLines,
    DEFAULT_PREVIEW_MAX_LINES,
    MIN_PREVIEW_MAX_LINES,
    MAX_PREVIEW_MAX_LINES,
  );
  const targetFile = typeof file === "string" && file.trim() ? normalizePosixRel(file.trim()) : null;

  const { repoRoot, mainHead, workerEntries, conflicts } = await analyzeSwarmWorktrees({
    workspaceRoot,
    workers,
  });

  if (preflightOnly) {
    let totalFiles = 0;
    const previewWorkers = workerEntries.map((entry) => {
      const workerConflicts = conflicts.filter((c) => Array.isArray(c.workers) && c.workers.includes(entry.name));
      totalFiles += entry.changes.size;
      return {
        name: entry.name,
        branch: entry.branch,
        worktreePath: entry.worktreePath,
        baseCommit: entry.baseCommit,
        mainBaseCommit: entry.mainBaseCommit,
        dependsOn: [...(entry.dependsOn || [])],
        diffStat: "",
        conflicts: workerConflicts,
        files: [],
        truncated: false,
      };
    });

    return {
      ok: conflicts.length === 0,
      preflightOnly: true,
      repoRoot,
      mainHead,
      conflicts,
      workers: previewWorkers,
      totalFiles,
      truncated: false,
      maxBytes: effectiveMaxBytes,
      maxLines: effectiveMaxLines,
    };
  }

  // Compute diffStat per worker in parallel (read-only)
  const summaries = await mapWithConcurrency(workerEntries, DEFAULT_WORKTREE_CONCURRENCY, async (entry) => {
    try {
      const sum = await getWorktreeSummary(entry.worktreePath, entry.baseCommit);
      return sum.diffStat || "";
    } catch {
      return "";
    }
  });

  let remainingBytes = effectiveMaxBytes;
  let totalFiles = 0;
  let anyTruncated = false;
  const previewWorkers = [];

  for (let i = 0; i < workerEntries.length; i++) {
    const entry = workerEntries[i];
    const diffStat = summaries[i] || "";
    const workerConflicts = conflicts.filter((c) => Array.isArray(c.workers) && c.workers.includes(entry.name));
    const sortedPaths = Array.from(entry.changes.keys()).sort((a, b) => a.localeCompare(b));
    totalFiles += sortedPaths.length;

    const files = [];
    let workerTruncated = false;

    for (const rel of sortedPaths) {
      const status = entry.changes.get(rel) || "modified";
      const fileConflicts = workerConflicts.filter((c) => c.file === rel || c.file === "*");
      const matchesFilter = !targetFile || rel === targetFile;

      if (!matchesFilter) {
        files.push({
          path: rel,
          status,
          binary: false,
          patch: null,
          truncated: false,
          omitted: true,
          totalBytes: 0,
          totalLines: 0,
          conflicts: fileConflicts,
        });
        continue;
      }

      if (remainingBytes < 256) {
        workerTruncated = true;
        anyTruncated = true;
        files.push({
          path: rel,
          status,
          binary: false,
          patch: null,
          truncated: true,
          omitted: true,
          truncationReason: "budget-exhausted",
          totalBytes: 0,
          totalLines: 0,
          conflicts: fileConflicts,
        });
        continue;
      }

      const diffRes = await buildWorkerFileDiff(entry, rel, status, remainingBytes, effectiveMaxLines);
      remainingBytes = Math.max(0, remainingBytes - (diffRes.patchBytes || 0));
      if (diffRes.truncated) {
        workerTruncated = true;
        anyTruncated = true;
      }
      files.push({
        path: rel,
        status,
        binary: Boolean(diffRes.binary),
        patch: diffRes.patch,
        truncated: Boolean(diffRes.truncated),
        omitted: false,
        ...(diffRes.truncationReason ? { truncationReason: diffRes.truncationReason } : {}),
        totalBytes: diffRes.totalBytes || 0,
        totalLines: diffRes.totalLines || 0,
        conflicts: fileConflicts,
      });
    }

    previewWorkers.push({
      name: entry.name,
      branch: entry.branch,
      worktreePath: entry.worktreePath,
      baseCommit: entry.baseCommit,
      mainBaseCommit: entry.mainBaseCommit,
      dependsOn: [...(entry.dependsOn || [])],
      diffStat,
      conflicts: workerConflicts,
      files,
      truncated: workerTruncated,
    });
  }

  return {
    ok: conflicts.length === 0,
    repoRoot,
    mainHead,
    conflicts,
    workers: previewWorkers,
    totalFiles,
    truncated: anyTruncated,
    maxBytes: effectiveMaxBytes,
    maxLines: effectiveMaxLines,
    ...(targetFile ? { file: targetFile } : {}),
  };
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
  const { repoRoot, workerEntries, conflicts, plannedOperations } = await analyzeSwarmWorktrees({
    workspaceRoot,
    workers,
  });

  // 4. Atomic all-or-nothing gate: abort without mutating repoRoot if any preflight conflict exists
  if (conflicts.length > 0) {
    return {
      ok: false,
      mergedWorkers: [],
      conflicts,
      filesApplied: [],
      appliedFilesByWorker: {},
    };
  }

  // 5. Apply all validated operations into repoRoot with transactional rollback on mid-apply I/O failure
  plannedOperations.sort(compareWorktreeOperations);
  const filesApplied = [];
  const appliedFilesByWorker = {};
  for (const entry of workerEntries) {
    appliedFilesByWorker[entry.name] = [];
  }
  const rollbackEntries = [];
  let backupDir = null;
  let backupCounter = 0;
  let stagingDir = null;
  let stageCounter = 0;
  let preserveBackupDir = false;

  try {
    for (const op of plannedOperations) {
      let stagedSrcPath = null;
      if (op.action !== "deleted") {
        // Stage source bytes BEFORE inspecting/mutating destPath or registering rollback
        // so a missing/vanished source fails before touching repoRoot.
        if (!stagingDir) {
          stagingDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-merge-stage-"));
        }
        stagedSrcPath = path.join(stagingDir, `stage-${stageCounter++}`);
        await fsp.copyFile(op.srcPath, stagedSrcPath);
      }

      let destStat = null;
      try {
        destStat = await fsp.lstat(op.destPath);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }

      let prior = null;
      let rollbackRegistered = false;
      if (destStat) {
        if (destStat.isFile()) {
          if (!backupDir) {
            backupDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-merge-backup-"));
          }
          const backupPath = path.join(backupDir, `bak-${backupCounter++}`);
          await fsp.copyFile(op.destPath, backupPath);
          prior = {
            existed: true,
            fileWritten: false,
            rel: op.rel,
            destPath: op.destPath,
            backupPath,
            mode: destStat.mode,
            removedDirs: [],
          };
        } else if (destStat.isDirectory() && op.action !== "deleted") {
          const removedDirs = [];
          prior = {
            existed: true,
            wasDirectory: true,
            fileWritten: false,
            rel: op.rel,
            destPath: op.destPath,
            removedDirs,
          };
          await removeEmptyDirectoryTree(op.destPath, repoRoot, {
            onDirRemoved(dirEntry) {
              removedDirs.unshift(dirEntry);
              if (!rollbackRegistered) {
                rollbackEntries.push(prior);
                rollbackRegistered = true;
              }
            },
          });
        } else {
          prior = { existed: true, skipRestore: true, rel: op.rel, destPath: op.destPath };
        }
      } else {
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
        prior = {
          existed: false,
          fileWritten: false,
          skipRestore: op.action === "deleted",
          rel: op.rel,
          destPath: op.destPath,
          createdDirs,
          removedDirs: [],
        };
      }

      if (op.action === "deleted") {
        await fsp.rm(op.destPath, { force: true });
        if (!prior.skipRestore && !rollbackRegistered) {
          rollbackEntries.push(prior);
          rollbackRegistered = true;
        }
        await pruneEmptyParentDirs(path.dirname(op.destPath), repoRoot, {
          onDirRemoved(dirEntry) {
            if (prior.removedDirs) {
              prior.removedDirs.unshift(dirEntry);
              if (!rollbackRegistered) {
                rollbackEntries.push(prior);
                rollbackRegistered = true;
              }
            }
          },
        });
      } else {
        if (prior.createdDirs?.length > 0) {
          await fsp.mkdir(path.dirname(op.destPath), { recursive: true });
          if (!prior.skipRestore && !rollbackRegistered) {
            rollbackEntries.push(prior);
            rollbackRegistered = true;
          }
        }

        const overwriteExisting = prior.existed && !prior.wasDirectory;
        try {
          if (overwriteExisting) {
            await fsp.copyFile(stagedSrcPath, op.destPath);
          } else {
            await fsp.copyFile(stagedSrcPath, op.destPath, fs.constants.COPYFILE_EXCL);
          }
        } catch (copyErr) {
          // If an existing regular file may have been partially truncated mid-write,
          // ensure rollback restores its backup; open-time errors never modified destPath.
          const openTimeCodes = new Set(["EACCES", "EPERM", "EISDIR", "ENOENT", "EEXIST", "ENOTDIR", "EROFS"]);
          if (
            overwriteExisting &&
            !prior.skipRestore &&
            !rollbackRegistered &&
            !(copyErr && openTimeCodes.has(copyErr.code))
          ) {
            rollbackEntries.push(prior);
            rollbackRegistered = true;
          }
          throw copyErr;
        } finally {
          await fsp.rm(stagedSrcPath, { force: true }).catch(() => {});
        }

        prior.fileWritten = true;
        if (!prior.skipRestore && !rollbackRegistered) {
          rollbackEntries.push(prior);
          rollbackRegistered = true;
        }
      }
      filesApplied.push(op.rel);
      if (op.workerName) {
        if (!appliedFilesByWorker[op.workerName]) {
          appliedFilesByWorker[op.workerName] = [];
        }
        appliedFilesByWorker[op.workerName].push(op.rel);
      }
    }
  } catch (applyErr) {
    const rollbackFailures = [];
    for (let i = rollbackEntries.length - 1; i >= 0; i--) {
      const entry = rollbackEntries[i];
      try {
        if (entry.wasDirectory) {
          if (entry.fileWritten) {
            try {
              const currentStat = await fsp.lstat(entry.destPath);
              if (!currentStat.isDirectory()) {
                await fsp.rm(entry.destPath, { force: true });
              }
            } catch (statErr) {
              if (statErr?.code !== "ENOENT") {
                throw statErr;
              }
            }
          }
          await createDirsShallowestFirst(entry.removedDirs);
          await restoreDirModesDeepestFirst(entry.removedDirs);
        } else if (entry.existed) {
          await createDirsShallowestFirst(entry.removedDirs);
          await fsp.mkdir(path.dirname(entry.destPath), { recursive: true });
          await fsp.copyFile(entry.backupPath, entry.destPath);
          await fsp.chmod(entry.destPath, entry.mode).catch(() => {});
          await fsp.rm(entry.backupPath, { force: true }).catch(() => {});
          await restoreDirModesDeepestFirst(entry.removedDirs);
        } else {
          if (entry.fileWritten) {
            await fsp.rm(entry.destPath, { force: true });
          }
          for (const dir of entry.createdDirs) {
            await fsp.rmdir(dir).catch(() => {});
          }
          if (entry.removedDirs?.length) {
            await createDirsShallowestFirst(entry.removedDirs);
            await restoreDirModesDeepestFirst(entry.removedDirs);
          }
        }
      } catch (rollbackErr) {
        if (entry.existed && entry.backupPath) {
          preserveBackupDir = true;
        }
        rollbackFailures.push({
          file: entry.rel,
          destPath: entry.destPath,
          backupPath: entry.existed && entry.backupPath ? entry.backupPath : null,
          error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        });
      }
    }
    if (rollbackFailures.length > 0) {
      const failedSummary = rollbackFailures
        .map((f) =>
          f.backupPath
            ? `${f.file} (dest: ${f.destPath}, backup: ${f.backupPath}, error: ${f.error})`
            : `${f.file} (dest: ${f.destPath}, error: ${f.error})`,
        )
        .join("; ");
      const backupNote =
        preserveBackupDir && backupDir ? ` Preserved backups for manual recovery in: ${backupDir}.` : "";
      const rollbackError = new Error(
        `${applyErr instanceof Error ? applyErr.message : String(applyErr)}; rollback failed for ${rollbackFailures.length} path(s): ${failedSummary}.${backupNote}`,
        { cause: applyErr },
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
    if (stagingDir) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    if (backupDir && !preserveBackupDir) {
      await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  filesApplied.sort((a, b) => a.localeCompare(b));

  return {
    ok: true,
    mergedWorkers: workerEntries.map((entry) => entry.name),
    conflicts: [],
    filesApplied,
    appliedFilesByWorker,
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

  const perWorktreeResults = await mapWithConcurrency(rawWorktrees, DEFAULT_WORKTREE_CONCURRENCY, async (raw) => {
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
          if (detected?.startsWith("magpie-swarm/")) {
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
      branch && gitInfo.isGitRepo && String(branch).startsWith("magpie-swarm/") ? String(branch) : null;

    return { removedPath, errorMsg, parentDir, validBranch };
  });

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
