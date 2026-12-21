import fs from "node:fs";
import path from "node:path";

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "dist",
  "build",
  ".cache"
]);

export const SENSITIVE_BASENAME_RE = /^\.env(?:\..+)?$/i;

const MAX_SYMLINK_HOPS = 40;
const PATH_SPLIT_RE = process.platform === "win32" ? /[\\/]+/ : /\/+/;

function splitPathSegments(rawPath) {
  return rawPath ? rawPath.split(PATH_SPLIT_RE).filter(Boolean) : [];
}

export function canonicalizeExistingPath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(abs)
      : fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function resolvePathWithSymlinks(targetPath, rawLabel, maxHops = MAX_SYMLINK_HOPS) {
  const absPath = path.resolve(targetPath);
  const parsed = path.parse(absPath);
  let current = parsed.root;
  const rest = absPath.slice(parsed.root.length);
  const queue = splitPathSegments(rest);
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      current = path.dirname(current);
      continue;
    }

    const next = path.join(current, seg);
    let st;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        current = next;
        continue;
      }
      if (err?.code === "ELOOP") {
        throw new Error(`Symlink loop detected while resolving "${rawLabel}".`);
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > maxHops) {
        throw new Error(
          `Symlink loop detected while resolving "${rawLabel}" (exceeded ${maxHops} hops).`
        );
      }
      const linkTarget = fs.readlinkSync(next);
      if (path.isAbsolute(linkTarget)) {
        const targetParsed = path.parse(linkTarget);
        current = targetParsed.root;
        const targetRest = linkTarget.slice(targetParsed.root.length);
        const targetSegs = splitPathSegments(targetRest);
        queue.unshift(...targetSegs);
      } else {
        const targetSegs = splitPathSegments(linkTarget);
        queue.unshift(...targetSegs);
      }
      continue;
    }

    current = next;
  }

  return current;
}

export function isSameOrInside(candidateAbs, rootAbs) {
  const ci = process.platform === "win32" || process.platform === "darwin";
  const c = ci ? candidateAbs.toLowerCase() : candidateAbs;
  const r = ci ? rootAbs.toLowerCase() : rootAbs;
  const rel = path.relative(r, c);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function isSensitiveRelPath(relOrAbs) {
  const segments = String(relOrAbs || "").split(/[\\/]/);
  for (const seg of segments) {
    if (seg && SENSITIVE_BASENAME_RE.test(seg)) return true;
  }
  return false;
}

export function stripOptionalLineSpec(rawSpec) {
  const cleaned = String(rawSpec || "").trim();
  const hashMatch = /^(.*)#L\d+(?:-L?\d+)?$/i.exec(cleaned);
  if (hashMatch) return hashMatch[1];
  const colonMatch = /^(.+?):\d+(?:-\d+)?$/.exec(cleaned);
  if (colonMatch && colonMatch[1].length > 1) return colonMatch[1];
  return cleaned;
}

export function resolveConfinedPath(
  rawRelOrAbs,
  workspaceRoot,
  {
    forWrite = false,
    stripLineSpec = false,
    checkAllSegments = false,
    rejectEmpty = false
  } = {}
) {
  const raw = stripLineSpec
    ? stripOptionalLineSpec(rawRelOrAbs || ".")
    : String(rawRelOrAbs || ".").trim();
  if (rejectEmpty && !raw) {
    throw new Error("Path must not be empty.");
  }
  const canonicalRoot = canonicalizeExistingPath(workspaceRoot);
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(canonicalRoot, raw);
  const effectivePath = resolvePathWithSymlinks(resolved, raw);

  if (!isSameOrInside(effectivePath, canonicalRoot)) {
    throw new Error(`Path "${raw}" escapes workspace boundary (${canonicalRoot}).`);
  }

  const base = path.basename(effectivePath);
  const isSensitive = checkAllSegments
    ? isSensitiveRelPath(path.relative(canonicalRoot, effectivePath)) || SENSITIVE_BASENAME_RE.test(base)
    : SENSITIVE_BASENAME_RE.test(base);
  if (isSensitive) {
    throw new Error(`Access to "${base}" is restricted in autonomous agent mode.`);
  }

  if (forWrite) {
    const relSegments = splitPathSegments(path.relative(canonicalRoot, effectivePath));
    if (relSegments.includes(".git")) {
      throw new Error("Writing inside .git directory is forbidden.");
    }
  }

  return effectivePath;
}
