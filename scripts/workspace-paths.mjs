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
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceRoot, raw);

  let probe = resolved;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = canonicalizeExistingPath(probe);
  const tail = path.relative(probe, resolved);
  const effectivePath = tail ? path.join(realProbe, tail) : realProbe;

  if (!isSameOrInside(effectivePath, workspaceRoot)) {
    throw new Error(`Path "${raw}" escapes workspace boundary (${workspaceRoot}).`);
  }

  const base = path.basename(effectivePath);
  const isSensitive = checkAllSegments
    ? isSensitiveRelPath(path.relative(workspaceRoot, effectivePath)) || SENSITIVE_BASENAME_RE.test(base)
    : SENSITIVE_BASENAME_RE.test(base);
  if (isSensitive) {
    throw new Error(`Access to "${base}" is restricted in autonomous agent mode.`);
  }

  if (forWrite) {
    const relSegments = path.relative(workspaceRoot, effectivePath).split(/[\\/]/);
    if (relSegments.includes(".git")) {
      throw new Error("Writing inside .git directory is forbidden.");
    }
  }

  return effectivePath;
}
