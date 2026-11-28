import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const IGNORED_DIRS = new Set([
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

const SENSITIVE_BASENAME_RE = /^\.env(?:\..+)?$/i;
const MAX_SEARCH_LINE_CHARS = 240;
const MAX_OUTLINE_TOTAL_BYTES = 16 * 1024; // ~16 KiB total outline budget
const MAX_GIT_DIFF_BYTES = 20 * 1024; // 20 KiB total git diff budget
const SUBPROCESS_MAX_BUFFER = 8 * 1024 * 1024;
const SYNTAX_CHECK_TIMEOUT_MS = 1400; // <1500ms budget

// Process-level cached binary availability checks
let cachedRgAvailablePromise = null;
let cachedPythonCommandPromise = null;

function canonicalizeExistingPath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(abs)
      : fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrInside(candidateAbs, rootAbs) {
  const ci = process.platform === "win32" || process.platform === "darwin";
  const c = ci ? candidateAbs.toLowerCase() : candidateAbs;
  const r = ci ? rootAbs.toLowerCase() : rootAbs;
  const rel = path.relative(r, c);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isSensitiveRelPath(relOrAbs) {
  const segments = String(relOrAbs || "").split(/[\\/]/);
  for (const seg of segments) {
    if (seg && SENSITIVE_BASENAME_RE.test(seg)) return true;
  }
  return false;
}

function stripOptionalLineSpec(rawSpec) {
  let cleaned = String(rawSpec || "").trim();
  const hashMatch = /^(.*)#L\d+(?:-L?\d+)?$/i.exec(cleaned);
  if (hashMatch) return hashMatch[1];
  const colonMatch = /^(.+?):\d+(?:-\d+)?$/.exec(cleaned);
  if (colonMatch && colonMatch[1].length > 1) return colonMatch[1];
  return cleaned;
}

function resolveConfinedPath(rawRelOrAbs, workspaceRoot) {
  const raw = stripOptionalLineSpec(rawRelOrAbs || ".");
  if (!raw) {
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

  const relFromRoot = path.relative(workspaceRoot, effectivePath);
  if (isSensitiveRelPath(relFromRoot) || SENSITIVE_BASENAME_RE.test(path.basename(effectivePath))) {
    throw new Error(`Access to "${path.basename(effectivePath)}" is restricted in autonomous agent mode.`);
  }

  return effectivePath;
}

function toPosixRel(workspaceRoot, targetAbs) {
  const rel = path.relative(workspaceRoot, targetAbs).replace(/\\/g, "/");
  return rel || ".";
}

function truncateUtf8OnLineBoundary(text, maxBytes, suffix) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) return "";

  const lines = text.split(/\r?\n/);
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const add = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (used + add > budget) {
      if (kept.length === 0) {
        kept.push(Buffer.from(line, "utf8").subarray(0, budget).toString("utf8"));
      }
      break;
    }
    kept.push(line);
    used += add;
  }
  return `${kept.join("\n")}${suffix}`;
}

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd: options.cwd,
        windowsHide: true,
        timeout: options.timeoutMs || 10_000,
        maxBuffer: options.maxBuffer || SUBPROCESS_MAX_BUFFER,
        encoding: "utf8",
        env: options.env || process.env
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({
            exitCode: 0,
            spawnError: null,
            timedOut: false,
            stdout: stdout || "",
            stderr: stderr || ""
          });
          return;
        }
        const isSpawnMissing = err.code === "ENOENT" || err.code === "EACCES";
        const timedOut = Boolean(err.killed && err.signal);
        resolve({
          exitCode: typeof err.code === "number" ? err.code : -1,
          spawnError: isSpawnMissing ? err : typeof err.code === "string" ? err : null,
          timedOut,
          stdout: stdout || "",
          stderr: stderr || err.message || ""
        });
      }
    );
    // Close piped stdin immediately so CLI tools like `rg` never block waiting on stdin in non-TTY/MCP mode
    child.stdin?.end();
  });
}

// ---------------------------------------------------------------------------
// Self-contained Glob Helper (for fileGlob filtering across git-grep & JS)
// ---------------------------------------------------------------------------

function splitFileGlobs(rawGlob) {
  if (!rawGlob) return [];
  const text = String(rawGlob).trim();
  if (!text) return [];
  const parts = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      const t = cur.trim().replace(/^['"]|['"]$/g, "");
      if (t) parts.push(t);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim().replace(/^['"]|['"]$/g, "");
  if (tail) parts.push(tail);
  return parts;
}

function expandGlobBraces(pattern, max = 32) {
  let open = -1;
  let close = -1;
  let depth = 0;
  let hasComma = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "{") {
      if (depth === 0) open = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    } else if (ch === "," && depth === 1) {
      hasComma = true;
    }
  }
  if (open === -1 || close === -1 || !hasComma) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const inner = pattern.slice(open + 1, close);
  const opts = [];
  let start = 0;
  let d = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "{") d++;
    else if (inner[i] === "}") d--;
    else if (inner[i] === "," && d === 0) {
      opts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  opts.push(inner.slice(start));
  const out = [];
  for (const o of opts) {
    for (const sub of expandGlobBraces(`${prefix}${o}${suffix}`, max)) {
      out.push(sub);
      if (out.length >= max) return out;
    }
  }
  return out;
}

function compileFileGlobPredicate(rawFileGlob) {
  const globs = splitFileGlobs(rawFileGlob);
  if (globs.length === 0) return null;

  const regexes = [];
  for (const raw of globs) {
    for (const exp of expandGlobBraces(raw)) {
      let pat = exp.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
      if (!pat) continue;
      // Like `rg --glob *.mjs`, a pattern with no `/` matches against basename OR path
      const matchBasenameToo = !pat.includes("/");
      if (matchBasenameToo) {
        pat = `**/${pat}`;
      }

      let src = "^";
      let i = 0;
      while (i < pat.length) {
        if (i === 0 && pat.startsWith("**/")) {
          src += "(?:.+/)?";
          i += 3;
          continue;
        }
        if (pat.startsWith("/**/", i)) {
          src += "(?:/.+/|/)";
          i += 4;
          continue;
        }
        if (pat.slice(i) === "/**") {
          src += "(?:/.*)?";
          i += 3;
          continue;
        }
        const ch = pat[i];
        if (ch === "*") {
          if (pat[i + 1] === "*") {
            src += ".*";
            i += 2;
          } else {
            src += "[^/]*";
            i++;
          }
        } else if (ch === "?") {
          src += "[^/]";
          i++;
        } else if (/[.+^$()|\\{}[\]]/.test(ch)) {
          src += `\\${ch}`;
          i++;
        } else {
          src += ch;
          i++;
        }
      }
      src += "$";
      regexes.push(new RegExp(src, process.platform === "win32" ? "i" : ""));
    }
  }

  if (regexes.length === 0) return null;
  return (relPosix) => regexes.some((re) => re.test(relPosix));
}

// ---------------------------------------------------------------------------
// 1. searchWorkspaceText (rg -> git-grep -> parallel JS fallback)
// ---------------------------------------------------------------------------

async function isRgAvailable() {
  if (!cachedRgAvailablePromise) {
    cachedRgAvailablePromise = execFileAsync("rg", ["--version"], { timeoutMs: 2500 }).then(
      (res) => res.exitCode === 0 && !res.spawnError
    );
  }
  return cachedRgAvailablePromise;
}

async function isInsideGitWorkTree(cwd) {
  const res = await execFileAsync(
    "git",
    ["rev-parse", "--is-inside-work-tree"],
    {
      cwd,
      timeoutMs: 3000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
    }
  );
  return res.exitCode === 0 && res.stdout.trim() === "true";
}

function parseColonSearchLines(stdout, maxMatches, fileGlobMatch = null) {
  const hits = [];
  let truncated = false;
  if (!stdout) return { hits, truncated };

  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine) continue;
    // Match `<path>:<lineNum>:<content>` (safe because cwd is workspaceRoot so paths are relative)
    const m = /^(.+?):(\d+):(.*)$/.exec(rawLine);
    if (!m) continue;
    const relPath = m[1].replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!relPath || isSensitiveRelPath(relPath)) continue;
    if (fileGlobMatch && !fileGlobMatch(relPath)) continue;

    const lineNum = m[2];
    const body = m[3].length > MAX_SEARCH_LINE_CHARS ? `${m[3].slice(0, MAX_SEARCH_LINE_CHARS)}...` : m[3];
    if (hits.length >= maxMatches) {
      truncated = true;
      break;
    }
    hits.push(`${relPath}:${lineNum}: ${body}`);
  }
  return { hits, truncated };
}

async function walkSearchableFiles(rootDir, currentDir, out, maxFiles = 2500) {
  if (out.length >= maxFiles) return;
  let stat;
  try {
    stat = await fsp.stat(currentDir);
  } catch {
    return;
  }
  if (stat.isFile()) {
    const rel = path.relative(rootDir, currentDir).replace(/\\/g, "/");
    if (rel && !isSensitiveRelPath(rel)) out.push(rel);
    return;
  }

  let entries;
  try {
    entries = await fsp.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    if (IGNORED_DIRS.has(entry.name)) continue;
    if (SENSITIVE_BASENAME_RE.test(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkSearchableFiles(rootDir, full, out, maxFiles);
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
}

function formatSearchHits(hits, truncated, query, maxMatches) {
  if (hits.length === 0) {
    return `No matches for "${query}".`;
  }
  const suffix = truncated
    ? `\n... [showing first ${maxMatches} matches — narrow query, subDir, or fileGlob]`
    : "";
  return `${hits.join("\n")}${suffix}`;
}

export async function searchWorkspaceText({
  workspaceRoot,
  query,
  subDir = ".",
  isRegex = false,
  caseSensitive = false,
  fileGlob,
  maxMatches = 60,
  _forceEngine = null
} = {}) {
  const absWorkspace = canonicalizeExistingPath(workspaceRoot || process.cwd());
  const targetAbs = resolveConfinedPath(subDir || ".", absWorkspace);
  const queryStr = String(query ?? "");
  const cap = Math.max(1, Math.min(200, Number(maxMatches) || 60));

  if (!queryStr) {
    return { engine: "js", formatted: "Error: query must not be empty.", matchCount: 0 };
  }

  if (!fs.existsSync(targetAbs)) {
    throw new Error(`Search path "${subDir}" does not exist inside workspace.`);
  }

  // Validate regex syntax upfront in JS so errors are deterministic across all engines
  if (isRegex) {
    try {
      new RegExp(queryStr, caseSensitive ? "" : "i");
    } catch (err) {
      throw new Error(`Invalid regular expression "${queryStr}": ${err.message}`);
    }
  }

  const relSubDir = toPosixRel(absWorkspace, targetAbs);
  const globsList = splitFileGlobs(fileGlob);
  const fileGlobMatch = compileFileGlobPredicate(fileGlob);

  // Engine 1: ripgrep (`rg`)
  const allowRg = !_forceEngine || _forceEngine === "rg";
  if (allowRg && (await isRgAvailable())) {
    const rgArgs = [
      "--line-number",
      "--no-heading",
      "--color",
      "never",
      "--max-columns",
      String(MAX_SEARCH_LINE_CHARS),
      "--max-columns-preview",
      "--path-separator",
      "/",
      "--glob",
      "!.git/**",
      "--glob",
      "!.env",
      "--glob",
      "!.env.*"
    ];
    if (!isRegex) rgArgs.push("--fixed-strings");
    rgArgs.push(caseSensitive ? "--case-sensitive" : "--ignore-case");
    for (const g of globsList) {
      rgArgs.push("--glob", g);
    }
    rgArgs.push("-e", queryStr, "--", relSubDir === "." ? "." : relSubDir);

    const res = await execFileAsync("rg", rgArgs, { cwd: absWorkspace, timeoutMs: 10_000 });
    if (!res.spawnError && !res.timedOut && (res.exitCode === 0 || res.exitCode === 1)) {
      const { hits, truncated } = parseColonSearchLines(res.stdout, cap, null);
      return {
        engine: "rg",
        formatted: formatSearchHits(hits, truncated, queryStr, cap),
        matchCount: hits.length
      };
    }
  }

  // Engine 2: `git grep -n -I` (if inside a git repository)
  const allowGitGrep = !_forceEngine || _forceEngine === "git-grep";
  if (allowGitGrep && _forceEngine !== "js" && (await isInsideGitWorkTree(absWorkspace))) {
    const gitArgs = [
      "--no-pager",
      "-c",
      "core.quotepath=false",
      "grep",
      "-n",
      "-I",
      "--untracked",
      "--no-color",
      isRegex ? "-E" : "-F"
    ];
    if (!caseSensitive) gitArgs.push("-i");
    gitArgs.push("-e", queryStr, "--");
    gitArgs.push(relSubDir === "." ? "." : relSubDir);

    const res = await execFileAsync("git", gitArgs, {
      cwd: absWorkspace,
      timeoutMs: 10_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
    });
    if (!res.spawnError && !res.timedOut && (res.exitCode === 0 || res.exitCode === 1)) {
      const { hits, truncated } = parseColonSearchLines(res.stdout, cap, fileGlobMatch);
      return {
        engine: "git-grep",
        formatted: formatSearchHits(hits, truncated, queryStr, cap),
        matchCount: hits.length
      };
    }
  }

  // Engine 3: Fast parallel pure-JS workspace file search
  const allFiles = [];
  await walkSearchableFiles(absWorkspace, targetAbs, allFiles, 2500);
  const candidateFiles = fileGlobMatch ? allFiles.filter((f) => fileGlobMatch(f)) : allFiles;

  let testLine;
  if (isRegex) {
    const re = new RegExp(queryStr, caseSensitive ? "" : "i");
    testLine = (line) => re.test(line);
  } else if (caseSensitive) {
    testLine = (line) => line.includes(queryStr);
  } else {
    const lowerNeedle = queryStr.toLowerCase();
    testLine = (line) => line.toLowerCase().includes(lowerNeedle);
  }

  const hits = [];
  let truncated = false;

  for (let offset = 0; offset < candidateFiles.length; offset += 32) {
    if (hits.length >= cap) {
      truncated = true;
      break;
    }
    const batch = candidateFiles.slice(offset, offset + 32);
    const batchResults = await Promise.all(
      batch.map(async (rel) => {
        const abs = path.join(absWorkspace, ...rel.split("/"));
        try {
          const st = await fsp.stat(abs);
          if (!st.isFile() || st.size > 1024 * 1024) return [];
          const text = await fsp.readFile(abs, "utf8");
          if (text.includes("\0")) return [];
          const fileHits = [];
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (testLine(lines[i])) {
              const preview =
                lines[i].length > MAX_SEARCH_LINE_CHARS
                  ? `${lines[i].slice(0, MAX_SEARCH_LINE_CHARS)}...`
                  : lines[i];
              fileHits.push(`${rel}:${i + 1}: ${preview}`);
              if (fileHits.length >= 40) break;
            }
          }
          return fileHits;
        } catch {
          return [];
        }
      })
    );

    for (const fileHits of batchResults) {
      for (const h of fileHits) {
        if (hits.length >= cap) {
          truncated = true;
          break;
        }
        hits.push(h);
      }
      if (truncated) break;
    }
  }

  return {
    engine: "js",
    formatted: formatSearchHits(hits, truncated, queryStr, cap),
    matchCount: hits.length
  };
}

// ---------------------------------------------------------------------------
// 2. outlineWorkspaceFiles (Multi-language AST-free exact line-range outliner)
// ---------------------------------------------------------------------------

function formatLineSpan(startLine, endLine) {
  if (!endLine || endLine <= startLine) return `L${startLine}`;
  return `${startLine}-${endLine}`;
}

/**
 * Single-pass comment/string/regex-stripping brace scanner for C-family & JS/TS/Rust/Go/CSS languages.
 * Produces per-line `cleanLines` (comments & string interiors blanked to spaces) plus brace events
 * so block end lines (`startLine-endLine`) are exact even when strings/comments/regexes contain `{` or `}`.
 */
function analyzeBraceStructuredLines(lines, langMode = "js") {
  const count = lines.length;
  const cleanLines = new Array(count);
  const lineStartDepth = new Int32Array(count);
  const lineEvents = new Array(count); // Array of Array<{ ch: '{'|'}'|';', depthBefore: number }>
  const startedInCommentOrString = new Uint8Array(count);

  let depth = 0;
  let inBlockComment = false;
  let inTemplateQuote = false; // JS/Go multiline backtick

  const allowBacktickMultiline = langMode === "js" || langMode === "go";
  const allowRegexLiterals = langMode === "js";
  const charLiteralOnlySingleQuote =
    langMode === "rust" || langMode === "c" || langMode === "java" || langMode === "go";

  for (let idx = 0; idx < count; idx++) {
    const raw = lines[idx];
    lineStartDepth[idx] = depth;
    startedInCommentOrString[idx] = inBlockComment || inTemplateQuote ? 1 : 0;

    const events = [];
    let clean = "";
    let i = 0;
    let prevSigChar = "";

    while (i < raw.length) {
      const ch = raw[i];
      const next = raw[i + 1];

      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          clean += "  ";
          i += 2;
        } else {
          clean += " ";
          i++;
        }
        continue;
      }

      if (inTemplateQuote) {
        if (ch === "\\" && langMode === "js") {
          clean += "  ";
          i += 2;
          continue;
        }
        if (ch === "`") {
          inTemplateQuote = false;
          clean += "`";
          prevSigChar = "`";
          i++;
          continue;
        }
        clean += " ";
        i++;
        continue;
      }

      // Line comment (`//...`)
      if (ch === "/" && next === "/") {
        clean += " ".repeat(raw.length - i);
        break;
      }

      // Block comment (`/* ... */`)
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        clean += "  ";
        i += 2;
        continue;
      }

      // Rust/C preprocessor `#` comment not stripped because C `#include` & Rust `#[attr]` matter

      // Double-quoted string literal
      if (ch === '"') {
        clean += '"';
        i++;
        while (i < raw.length) {
          if (raw[i] === "\\") {
            clean += "  ";
            i += 2;
            continue;
          }
          if (raw[i] === '"') {
            clean += '"';
            i++;
            break;
          }
          clean += " ";
          i++;
        }
        prevSigChar = '"';
        continue;
      }

      // Single-quoted literal (full string in JS/CSS; char literal only in Rust/C/Java/Go so Rust `'a` lifetimes work!)
      if (ch === "'") {
        if (charLiteralOnlySingleQuote) {
          if (raw[i + 1] === "\\" && raw[i + 3] === "'") {
            clean += "'  '";
            i += 4;
            prevSigChar = "'";
            continue;
          }
          if (raw[i + 1] && raw[i + 2] === "'") {
            clean += "' '";
            i += 3;
            prevSigChar = "'";
            continue;
          }
          clean += "'";
          prevSigChar = "'";
          i++;
          continue;
        }

        clean += "'";
        i++;
        while (i < raw.length) {
          if (raw[i] === "\\") {
            clean += "  ";
            i += 2;
            continue;
          }
          if (raw[i] === "'") {
            clean += "'";
            i++;
            break;
          }
          clean += " ";
          i++;
        }
        prevSigChar = "'";
        continue;
      }

      // Backtick template/raw string
      if (ch === "`" && allowBacktickMultiline) {
        inTemplateQuote = true;
        clean += "`";
        i++;
        continue;
      }

      // Same-line JS/TS regex literal `/.../`
      if (
        ch === "/" &&
        allowRegexLiterals &&
        (prevSigChar === "" || /[=([{,;:!&|?+\-~^%*]/.test(prevSigChar))
      ) {
        let j = i + 1;
        let inCharClass = false;
        let foundEnd = -1;
        while (j < raw.length) {
          const rc = raw[j];
          if (rc === "\\") {
            j += 2;
            continue;
          }
          if (rc === "[") inCharClass = true;
          else if (rc === "]") inCharClass = false;
          else if (rc === "/" && !inCharClass) {
            foundEnd = j;
            break;
          }
          j++;
        }
        if (foundEnd > i + 1) {
          let endWithFlags = foundEnd + 1;
          while (endWithFlags < raw.length && /[a-z]/i.test(raw[endWithFlags])) {
            endWithFlags++;
          }
          clean += "/" + " ".repeat(endWithFlags - i - 1);
          prevSigChar = "/";
          i = endWithFlags;
          continue;
        }
      }

      if (ch === "{") {
        events.push({ ch: "{", depthBefore: depth });
        depth++;
      } else if (ch === "}") {
        const before = depth;
        depth = Math.max(0, depth - 1);
        events.push({ ch: "}", depthBefore: before });
      } else if (ch === ";") {
        events.push({ ch: ";", depthBefore: depth });
      }

      clean += ch;
      if (!/\s/.test(ch)) prevSigChar = ch;
      i++;
    }

    cleanLines[idx] = clean;
    lineEvents[idx] = events;
  }

  /**
   * Finds the exact 1-based closing line of a block or statement starting at `startIdx` (0-based).
   */
  function findDeclarationEndLine(startIdx, maxHeaderLookahead = 14) {
    const baseDepth = lineStartDepth[startIdx];
    let targetCloseDepth = -1;
    const headerLimit = Math.min(count - 1, startIdx + maxHeaderLookahead);

    for (let idx = startIdx; idx < count; idx++) {
      const evs = lineEvents[idx];
      for (const ev of evs) {
        if (targetCloseDepth === -1) {
          if (ev.ch === "{" && ev.depthBefore >= baseDepth) {
            targetCloseDepth = ev.depthBefore + 1;
          } else if (ev.ch === ";" && ev.depthBefore === baseDepth) {
            return idx + 1;
          }
        } else if (ev.ch === "}" && ev.depthBefore === targetCloseDepth) {
          return idx + 1;
        }
      }
      if (targetCloseDepth === -1 && idx >= headerLimit) {
        return startIdx + 1;
      }
    }
    return targetCloseDepth !== -1 ? count : startIdx + 1;
  }

  return {
    cleanLines,
    lineStartDepth,
    startedInCommentOrString,
    findDeclarationEndLine
  };
}

function compactSignature(rawLine, maxLen = 96) {
  const trimmed = rawLine
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\s*\{[\s\S]*$/, "")
    .replace(/;$/, "")
    .trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 3)}...` : trimmed;
}

const JS_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "throw",
  "new",
  "delete",
  "typeof",
  "await",
  "yield",
  "super",
  "import"
]);

function outlineJsTsLines(lines, lineOffset = 0) {
  const items = [];
  const { cleanLines, lineStartDepth, startedInCommentOrString, findDeclarationEndLine } =
    analyzeBraceStructuredLines(lines, "js");

  let importFirstLine = 0;
  let importLastLine = 0;
  const importModules = [];

  const activeContainers = []; // Stack of { endLine, bodyDepth }

  for (let i = 0; i < lines.length; i++) {
    if (startedInCommentOrString[i]) continue;
    const lineNo = i + 1 + lineOffset;
    const depth = lineStartDepth[i];
    const clean = cleanLines[i].trim();
    const rawTrimmed = lines[i].trim();
    if (!clean) continue;

    while (activeContainers.length > 0 && i + 1 > activeContainers[activeContainers.length - 1].endLine) {
      activeContainers.pop();
    }

    // Track top-level ES imports / CJS top-level requires
    if (depth === 0 && /^import\s/.test(clean) && !/^import\s*\(/.test(clean)) {
      if (!importFirstLine) importFirstLine = lineNo;
      let endImp = i + 1;
      if (!clean.includes(";") && !rawTrimmed.includes("from ") && !/^import\s+["']/.test(rawTrimmed)) {
        for (let k = i + 1; k < Math.min(lines.length, i + 15); k++) {
          endImp = k + 1;
          if (lines[k].includes("from ") || lines[k].includes(";")) break;
        }
      }
      importLastLine = Math.max(importLastLine, endImp + lineOffset);
      const specBlock = lines.slice(i, endImp).join(" ");
      const fromMatch = /from\s+["']([^"']+)["']/.exec(specBlock) || /^import\s+["']([^"']+)["']/.exec(specBlock);
      if (fromMatch && importModules.length < 6) {
        importModules.push(fromMatch[1]);
      }
      continue;
    }

    const inClass =
      activeContainers.length > 0 &&
      activeContainers[activeContainers.length - 1].kind === "class" &&
      depth === activeContainers[activeContainers.length - 1].bodyDepth;

    if (inClass) {
      const methodMatch =
        /^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(\*?\s*[A-Za-z_$#][A-Za-z0-9_$]*|\[[^\]]+\])\s*(?:<[^>]*>)?\s*\(/.exec(
          clean
        );
      if (methodMatch) {
        const mName = methodMatch[1].replace(/\s+/g, "");
        if (!JS_CONTROL_KEYWORDS.has(mName)) {
          const endLocal = findDeclarationEndLine(i);
          items.push(
            `  ${formatLineSpan(lineNo, endLocal + lineOffset)}  .${compactSignature(rawTrimmed, 84)}`
          );
        }
      }
      continue;
    }

    if (depth > 1) continue;

    // Re-exports: `export { ... } from ...` or `export * from ...`
    if (/^export\s+(?:type\s+)?(?:\*|\{)/.test(clean)) {
      const endLocal = findDeclarationEndLine(i, 10);
      items.push(`${formatLineSpan(lineNo, endLocal + lineOffset)}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    // Class declaration
    const classMatch = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
      clean
    );
    if (classMatch) {
      const endLocal = findDeclarationEndLine(i);
      items.push(`${formatLineSpan(lineNo, endLocal + lineOffset)}  ${compactSignature(rawTrimmed)}`);
      activeContainers.push({ kind: "class", endLine: endLocal, bodyDepth: depth + 1 });
      continue;
    }

    // Interface / Enum / Namespace declaration (TS)
    const tsBlockMatch =
      /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:const\s+)?(interface|enum|namespace|module)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
        clean
      );
    if (tsBlockMatch) {
      const endLocal = findDeclarationEndLine(i);
      items.push(`${formatLineSpan(lineNo, endLocal + lineOffset)}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    // Type alias (TS)
    const typeMatch = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(clean);
    if (typeMatch) {
      const endLocal = findDeclarationEndLine(i, 12);
      items.push(`${formatLineSpan(lineNo, endLocal + lineOffset)}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    // Function declaration
    const fnMatch =
      /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)?\s*(?:<|\()/.exec(
        clean
      );
    if (fnMatch) {
      const endLocal = findDeclarationEndLine(i);
      items.push(`${formatLineSpan(lineNo, endLocal + lineOffset)}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    // Top-level const/let/var arrow functions, function expressions, or exported constants
    const varMatch = /^(export\s+)?(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(.*)$/.exec(
      clean
    );
    if (varMatch) {
      const isExported = Boolean(varMatch[1]);
      const rhs = varMatch[4];
      const headerWindow = cleanLines
        .slice(i, Math.min(lines.length, i + 4))
        .join(" ")
        .trim();
      const isArrowOrFn =
        /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*|<[^>]+>\s*\([^)]*\))\s*(?::[^=]+)?=>/.test(rhs) ||
        /^(?:async\s+)?function\b/.test(rhs) ||
        /=>\s*\{?/.test(headerWindow.slice(headerWindow.indexOf("=") + 1));

      if (isArrowOrFn || isExported) {
        const endLocal = findDeclarationEndLine(i);
        const label = isArrowOrFn
          ? `${isExported ? "export " : ""}${varMatch[2]} ${varMatch[3]} = ${rhs.startsWith("async") ? "async " : ""}(...) =>`
          : `${isExported ? "export " : ""}${varMatch[2]} ${varMatch[3]}`;
        items.push(`${formatLineSpan(lineNo, endLocal + lineOffset)}  ${label}`);
      }
      continue;
    }

    // `export default ...` or `module.exports = ...`
    if (/^export\s+default\b/.test(clean) || /^module\.exports\b/.test(clean)) {
      const endLocal = findDeclarationEndLine(i);
      items.push(`${formatLineSpan(lineNo, endLocal + lineOffset)}  ${compactSignature(rawTrimmed)}`);
    }
  }

  if (importFirstLine > 0) {
    const modPreview =
      importModules.length > 0
        ? ` (${importModules.slice(0, 5).join(", ")}${importModules.length > 5 ? ", ..." : ""})`
        : "";
    items.unshift(`${formatLineSpan(importFirstLine, importLastLine)}  imports${modPreview}`);
  }

  return items;
}

function measureIndent(line) {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") cols++;
    else if (line[i] === "\t") cols += 4;
    else break;
  }
  return cols;
}

function outlinePythonLines(lines) {
  const items = [];
  const count = lines.length;
  const startedInTripleString = new Uint8Array(count);

  let tripleDelim = null;
  for (let i = 0; i < count; i++) {
    startedInTripleString[i] = tripleDelim ? 1 : 0;
    const line = lines[i];
    let j = 0;
    while (j < line.length) {
      if (tripleDelim) {
        const idx = line.indexOf(tripleDelim, j);
        if (idx === -1) break;
        tripleDelim = null;
        j = idx + 3;
        continue;
      }
      const ch = line[j];
      if (ch === "#") break;
      if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
        const d = line.slice(j, j + 3);
        const closeIdx = line.indexOf(d, j + 3);
        if (closeIdx === -1) {
          tripleDelim = d;
          break;
        }
        j = closeIdx + 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        j++;
        while (j < line.length) {
          if (line[j] === "\\") {
            j += 2;
            continue;
          }
          if (line[j] === q) {
            j++;
            break;
          }
          j++;
        }
        continue;
      }
      j++;
    }
  }

  let firstImport = 0;
  let lastImport = 0;
  const decls = [];

  for (let i = 0; i < count; i++) {
    if (startedInTripleString[i]) continue;
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = measureIndent(raw);
    if (indent === 0 && /^(?:import|from)\s+[A-Za-z0-9_.]/.test(trimmed)) {
      if (!firstImport) firstImport = i + 1;
      lastImport = i + 1;
      continue;
    }

    const m = /^(class|(?:async\s+)?def)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\(|:)/.exec(trimmed);
    if (m) {
      decls.push({
        lineIdx: i,
        indent,
        kind: m[1],
        name: m[2],
        sig: compactSignature(trimmed.replace(/:\s*(?:#.*)?$/, ""), 88)
      });
    }
  }

  for (let dIdx = 0; dIdx < decls.length; dIdx++) {
    const decl = decls[dIdx];
    const startIdx = decl.lineIdx;
    const baseIndent = decl.indent;

    // Advance past multi-line parameter list `def foo(\n  a,\n  b\n) -> int:`
    let parenDepth = 0;
    let bodyStartIdx = startIdx;
    for (let k = startIdx; k < Math.min(count, startIdx + 25); k++) {
      const stripComment = lines[k].replace(/#.*$/, "");
      for (const ch of stripComment) {
        if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
        else if (ch === ")" || ch === "]" || ch === "}") parenDepth = Math.max(0, parenDepth - 1);
      }
      bodyStartIdx = k;
      if (parenDepth === 0 && stripComment.trimEnd().endsWith(":")) {
        break;
      }
    }

    let lastBodyLine = bodyStartIdx + 1;
    for (let k = bodyStartIdx + 1; k < count; k++) {
      if (startedInTripleString[k]) {
        lastBodyLine = k + 1;
        continue;
      }
      const trimmed = lines[k].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const ind = measureIndent(lines[k]);
      if (ind <= baseIndent && !trimmed.startsWith(")") && !trimmed.startsWith("]")) {
        break;
      }
      lastBodyLine = k + 1;
    }

    const prefix = baseIndent > 0 ? "  " : "";
    items.push(`${prefix}${formatLineSpan(startIdx + 1, lastBodyLine)}  ${decl.sig}`);
  }

  if (firstImport > 0) {
    items.unshift(`${formatLineSpan(firstImport, lastImport)}  imports`);
  }

  return items;
}

function outlineGoLines(lines) {
  const items = [];
  const { cleanLines, lineStartDepth, startedInCommentOrString, findDeclarationEndLine } =
    analyzeBraceStructuredLines(lines, "go");

  for (let i = 0; i < lines.length; i++) {
    if (startedInCommentOrString[i] || lineStartDepth[i] !== 0) continue;
    const clean = cleanLines[i].trim();
    const rawTrimmed = lines[i].trim();
    if (!clean) continue;

    if (/^package\s+\w+/.test(clean)) {
      items.push(`L${i + 1}  ${compactSignature(rawTrimmed)}`);
      continue;
    }
    if (/^import\b/.test(clean)) {
      let endIdx = i;
      if (clean.includes("(") && !clean.includes(")")) {
        for (let k = i + 1; k < lines.length; k++) {
          endIdx = k;
          if (cleanLines[k].includes(")")) break;
        }
      }
      items.push(`${formatLineSpan(i + 1, endIdx + 1)}  imports`);
      i = endIdx;
      continue;
    }
    if (/^(?:func|type)\s+/.test(clean)) {
      const endLine = findDeclarationEndLine(i);
      items.push(`${formatLineSpan(i + 1, endLine)}  ${compactSignature(rawTrimmed)}`);
      continue;
    }
    if (/^(?:const|var)\s+/.test(clean)) {
      let endLine = i + 1;
      if (clean.includes("(") && !clean.includes(")")) {
        for (let k = i + 1; k < lines.length; k++) {
          endLine = k + 1;
          if (cleanLines[k].includes(")")) break;
        }
      }
      items.push(`${formatLineSpan(i + 1, endLine)}  ${compactSignature(rawTrimmed)}`);
    }
  }
  return items;
}

function outlineRustLines(lines) {
  const items = [];
  const { cleanLines, lineStartDepth, startedInCommentOrString, findDeclarationEndLine } =
    analyzeBraceStructuredLines(lines, "rust");

  for (let i = 0; i < lines.length; i++) {
    if (startedInCommentOrString[i]) continue;
    const depth = lineStartDepth[i];
    if (depth > 1) continue;
    const clean = cleanLines[i].trim();
    const rawTrimmed = lines[i].trim();
    if (!clean || clean.startsWith("#")) continue;

    if (depth === 1) {
      if (/^(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+[A-Za-z_][A-Za-z0-9_]*/.test(clean)) {
        const endLine = findDeclarationEndLine(i);
        items.push(`  ${formatLineSpan(i + 1, endLine)}  ${compactSignature(rawTrimmed, 84)}`);
      }
      continue;
    }

    if (
      /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*(?:fn|struct|enum|trait|impl|mod|type|const|static)\b/.test(
        clean
      ) ||
      /^macro_rules!\s+[A-Za-z_][A-Za-z0-9_]*/.test(clean)
    ) {
      const endLine = findDeclarationEndLine(i);
      items.push(`${formatLineSpan(i + 1, endLine)}  ${compactSignature(rawTrimmed)}`);
    }
  }
  return items;
}

function outlineJavaOrCppLines(lines, ext) {
  const items = [];
  const isCpp = ext !== ".java";
  const { cleanLines, lineStartDepth, startedInCommentOrString, findDeclarationEndLine } =
    analyzeBraceStructuredLines(lines, isCpp ? "c" : "java");

  let firstInc = 0;
  let lastInc = 0;

  for (let i = 0; i < lines.length; i++) {
    if (startedInCommentOrString[i]) continue;
    const depth = lineStartDepth[i];
    if (depth > 2) continue;
    const clean = cleanLines[i].trim();
    const rawTrimmed = lines[i].trim();
    if (!clean) continue;

    if (depth === 0 && ((isCpp && /^#\s*include\b/.test(clean)) || (!isCpp && /^import\s+/.test(clean)))) {
      if (!firstInc) firstInc = i + 1;
      lastInc = i + 1;
      continue;
    }

    if (depth === 0 && !isCpp && /^package\s+/.test(clean)) {
      items.push(`L${i + 1}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    if (/^(?:template\s*<[^>]*>\s*)?(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed)\s+)*(?:class|struct|interface|enum|record|namespace)\s+[A-Za-z_][A-Za-z0-9_]*/.test(clean)) {
      const endLine = findDeclarationEndLine(i);
      const pad = depth > 0 ? "  " : "";
      items.push(`${pad}${formatLineSpan(i + 1, endLine)}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    if (isCpp && depth <= 1 && /^(?:typedef|using)\s+/.test(clean)) {
      const endLine = findDeclarationEndLine(i, 6);
      items.push(`${formatLineSpan(i + 1, endLine)}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    // Function / method signature at top-level (C/C++) or class body depth (Java/C++)
    if (
      !clean.startsWith("#") &&
      !clean.startsWith("@") &&
      !/^(?:if|for|while|switch|catch|return|else|do|case|public:|private:|protected:)\b/.test(clean) &&
      /[A-Za-z_~][A-Za-z0-9_:~]*\s*\([^;]*\)\s*(?:const|noexcept|override|final|throws\s+[^{;]+)?\s*(?:\{|;|$)/.test(
        clean
      ) &&
      !/=/.test(clean.split("(")[0])
    ) {
      const endLine = findDeclarationEndLine(i, 8);
      const pad = depth > 0 ? "  " : "";
      items.push(`${pad}${formatLineSpan(i + 1, endLine)}  ${compactSignature(rawTrimmed, 88)}`);
      if (endLine > i + 1 && (depth > 0 || isCpp)) {
        // Jump past function body when scanning top-level C/C++ functions or class methods
        i = endLine - 1;
      }
    }
  }

  if (firstInc > 0) {
    items.unshift(`${formatLineSpan(firstInc, lastInc)}  ${isCpp ? "#includes" : "imports"}`);
  }
  return items;
}

function outlineCssLines(lines, lineOffset = 0) {
  const items = [];
  const { cleanLines, lineStartDepth, startedInCommentOrString, findDeclarationEndLine } =
    analyzeBraceStructuredLines(lines, "css");

  for (let i = 0; i < lines.length; i++) {
    if (startedInCommentOrString[i]) continue;
    const depth = lineStartDepth[i];
    if (depth > 1) continue;
    const clean = cleanLines[i].trim();
    const rawTrimmed = lines[i].trim();
    if (!clean || clean.startsWith("}")) continue;

    if (depth === 0 && /^@import\b/.test(clean)) {
      items.push(`L${i + 1 + lineOffset}  ${compactSignature(rawTrimmed)}`);
      continue;
    }

    if (clean.includes("{") || (i + 1 < lines.length && cleanLines[i + 1]?.includes("{"))) {
      const endLocal = findDeclarationEndLine(i, 4);
      const pad = depth === 1 ? "  " : "";
      items.push(
        `${pad}${formatLineSpan(i + 1 + lineOffset, endLocal + lineOffset)}  ${compactSignature(rawTrimmed, 84)}`
      );
      if (depth === 0 && !/^@(?:media|supports|layer|container)\b/.test(clean)) {
        i = Math.max(i, endLocal - 1);
      } else if (depth === 1) {
        i = Math.max(i, endLocal - 1);
      }
    }
  }
  return items;
}

function outlineVueOrSvelteLines(lines) {
  const items = [];
  const sectionRe = /^<(template|script|style)\b([^>]*)>/i;

  for (let i = 0; i < lines.length; i++) {
    const m = sectionRe.exec(lines[i].trim());
    if (!m) continue;
    const tag = m[1].toLowerCase();
    const attrs = m[2].trim();
    const closeRe = new RegExp(`^</${tag}\\s*>`, "i");
    let endIdx = i;
    for (let k = i + 1; k < lines.length; k++) {
      if (closeRe.test(lines[k].trim())) {
        endIdx = k;
        break;
      }
    }
    items.push(`${formatLineSpan(i + 1, endIdx + 1)}  <${tag}${attrs ? ` ${attrs}` : ""}>`);

    if (endIdx > i + 1) {
      const innerLines = lines.slice(i + 1, endIdx);
      if (tag === "script") {
        for (const sub of outlineJsTsLines(innerLines, i + 1)) {
          items.push(`  ${sub}`);
        }
      } else if (tag === "style") {
        for (const sub of outlineCssLines(innerLines, i + 1).slice(0, 20)) {
          items.push(`  ${sub}`);
        }
      }
    }
    i = endIdx;
  }
  return items;
}

function outlineMarkdownLines(lines) {
  const headings = [];
  let fenceMarker = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!fenceMarker) {
        fenceMarker = { ch, len: fenceMatch[1].length };
      } else if (fenceMarker.ch === ch && fenceMatch[1].length >= fenceMarker.len) {
        fenceMarker = null;
      }
      continue;
    }
    if (fenceMarker) continue;

    const hMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (hMatch) {
      headings.push({
        level: hMatch[1].length,
        hashes: hMatch[1],
        title: hMatch[2].trim(),
        startLine: i + 1
      });
    }
  }

  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let next = idx + 1; next < headings.length; next++) {
      if (headings[next].level <= h.level) {
        endLine = Math.max(h.startLine, headings[next].startLine - 1);
        break;
      }
    }
    const indent = "  ".repeat(Math.max(0, h.level - 1));
    return `${indent}${formatLineSpan(h.startLine, endLine)}  ${h.hashes} ${h.title}`;
  });
}

function summarizeJsonValueAt(raw, valueStartIdx) {
  let i = valueStartIdx;
  while (i < raw.length && /\s/.test(raw[i])) i++;
  const ch = raw[i];
  if (ch === "{") return "object";
  if (ch === "[") return "array";
  if (ch === '"') {
    let end = i + 1;
    while (end < raw.length) {
      if (raw[end] === "\\") {
        end += 2;
        continue;
      }
      if (raw[end] === '"') break;
      end++;
    }
    const str = raw.slice(i + 1, end);
    return JSON.stringify(str.length > 36 ? `${str.slice(0, 33)}...` : str);
  }
  const primMatch = /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(raw.slice(i, i + 32));
  return primMatch ? primMatch[1] : "";
}

function outlineJsonContent(rawText, totalLines) {
  const items = [];
  let depth = 0;
  let lineNo = 1;
  let rootKind = null;
  let arrayCount = 0;
  const pendingKeyStack = []; // Track top-level key spans

  let i = 0;
  while (i < rawText.length) {
    const ch = rawText[i];
    if (ch === "\n") {
      lineNo++;
      i++;
      continue;
    }
    if (ch === '"') {
      const keyStartLine = lineNo;
      let j = i + 1;
      let strVal = "";
      while (j < rawText.length) {
        if (rawText[j] === "\\") {
          strVal += rawText.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (rawText[j] === "\n") lineNo++;
        if (rawText[j] === '"') break;
        if (strVal.length < 80) strVal += rawText[j];
        j++;
      }
      let k = j + 1;
      let extraNewlines = 0;
      while (k < rawText.length && /\s/.test(rawText[k])) {
        if (rawText[k] === "\n") extraNewlines++;
        k++;
      }
      if (depth === 1 && rootKind === "object" && rawText[k] === ":") {
        lineNo += extraNewlines;
        const valPreview = summarizeJsonValueAt(rawText, k + 1);
        pendingKeyStack.push({
          key: strVal,
          startLine: keyStartLine,
          endLine: keyStartLine,
          valPreview
        });
        i = k + 1;
        continue;
      }
      i = j + 1;
      continue;
    }

    if (ch === "{" || ch === "[") {
      if (depth === 0) rootKind = ch === "{" ? "object" : "array";
      if (depth === 1 && rootKind === "array") arrayCount++;
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
      if (depth === 1 && rootKind === "object" && pendingKeyStack.length > 0) {
        pendingKeyStack[pendingKeyStack.length - 1].endLine = lineNo;
      }
      if (depth === 0 && pendingKeyStack.length > 0) {
        pendingKeyStack[pendingKeyStack.length - 1].endLine = Math.max(
          pendingKeyStack[pendingKeyStack.length - 1].startLine,
          pendingKeyStack[pendingKeyStack.length - 1].endLine
        );
      }
    } else if (ch === "," && depth === 1) {
      if (rootKind === "object" && pendingKeyStack.length > 0) {
        pendingKeyStack[pendingKeyStack.length - 1].endLine = lineNo;
      } else if (rootKind === "array") {
        arrayCount++;
      }
    }
    i++;
  }

  if (rootKind === "object") {
    for (const entry of pendingKeyStack) {
      const span = formatLineSpan(entry.startLine, entry.endLine);
      items.push(`${span}  "${entry.key}": ${entry.valPreview}`);
    }
  } else if (rootKind === "array") {
    items.push(`${formatLineSpan(1, totalLines)}  [root JSON array]`);
  }
  return items;
}

function outlineSingleFileContent(ext, rawText, lines) {
  switch (ext) {
    case ".js":
    case ".mjs":
    case ".cjs":
    case ".ts":
    case ".tsx":
    case ".jsx":
      return outlineJsTsLines(lines);
    case ".py":
      return outlinePythonLines(lines);
    case ".go":
      return outlineGoLines(lines);
    case ".rs":
      return outlineRustLines(lines);
    case ".java":
    case ".c":
    case ".cpp":
    case ".cc":
    case ".cxx":
    case ".h":
    case ".hpp":
    case ".hh":
      return outlineJavaOrCppLines(lines, ext);
    case ".vue":
    case ".svelte":
      return outlineVueOrSvelteLines(lines);
    case ".css":
    case ".scss":
      return outlineCssLines(lines);
    case ".md":
    case ".mdx":
      return outlineMarkdownLines(lines);
    case ".json":
      return outlineJsonContent(rawText, lines.length);
    default: {
      // Clean structural fallback for YAML/TOML/Shell/HTML
      const fallback = [];
      for (let i = 0; i < lines.length && fallback.length < 40; i++) {
        const t = lines[i].trim();
        if (!t || t.startsWith("#")) continue;
        if (/^\[[^\]]+\]$/.test(t) || /^[A-Za-z0-9_.-]+\s*:/.test(lines[i])) {
          fallback.push(`L${i + 1}  ${compactSignature(t, 80)}`);
        }
      }
      return fallback;
    }
  }
}

export async function outlineWorkspaceFiles({ workspaceRoot, paths = [], maxFiles = 15 } = {}) {
  const absWorkspace = canonicalizeExistingPath(workspaceRoot || process.cwd());
  const inputPaths = Array.isArray(paths) ? paths : [];
  const cap = Math.max(1, Math.min(30, Number(maxFiles) || 15));

  if (inputPaths.length === 0) {
    return { formatted: "Error: paths must be a non-empty array.", filesOutlined: [] };
  }

  const slice = inputPaths.slice(0, cap);

  // Enforce strict workspace confinement & .env* refusal upfront on every requested path
  const resolvedTargets = slice.map((rawPath) => {
    const abs = resolveConfinedPath(rawPath, absWorkspace);
    const rel = toPosixRel(absWorkspace, abs);
    return { rawPath, abs, rel };
  });

  const sections = [];
  const filesOutlined = [];

  await Promise.all(
    resolvedTargets.map(async (target, idx) => {
      let stat;
      try {
        stat = await fsp.stat(target.abs);
      } catch {
        sections[idx] = `### ${target.rel} (file not found)`;
        return;
      }
      if (!stat.isFile()) {
        sections[idx] = `### ${target.rel} (not a regular file)`;
        return;
      }
      if (stat.size > 2 * 1024 * 1024) {
        sections[idx] = `### ${target.rel} (skipped: ${stat.size} bytes > 2 MiB outline limit)`;
        return;
      }

      const rawText = await fsp.readFile(target.abs, "utf8");
      if (rawText.includes("\0")) {
        sections[idx] = `### ${target.rel} (binary file)`;
        return;
      }

      const lines = rawText.split(/\r?\n/);
      const ext = path.extname(target.abs).toLowerCase();
      const items = outlineSingleFileContent(ext, rawText, lines);
      filesOutlined.push(target.rel);

      const header = `### ${target.rel} (${lines.length} lines)`;
      const body =
        items.length > 0
          ? items.slice(0, 120).join("\n") +
            (items.length > 120 ? `\n... [${items.length - 120} more symbols omitted]` : "")
          : "(no top-level symbols detected)";
      sections[idx] = `${header}\n${body}`;
    })
  );

  // Keep filesOutlined in deterministic request order
  const outlinedSet = new Set(filesOutlined);
  const orderedOutlined = resolvedTargets
    .map((t) => t.rel)
    .filter((rel, idx, arr) => outlinedSet.has(rel) && arr.indexOf(rel) === idx);

  const combined = sections.filter(Boolean).join("\n\n");
  const formatted = truncateUtf8OnLineBoundary(
    combined,
    MAX_OUTLINE_TOTAL_BYTES,
    "\n... [outline capped at 16 KiB]"
  );

  return {
    formatted,
    filesOutlined: orderedOutlined
  };
}

// ---------------------------------------------------------------------------
// 3. getWorkspaceGitDiff (Read-only git status + diff, 10s timeout, 20 KiB cap)
// ---------------------------------------------------------------------------

function filterSensitiveStatusLines(statusOut) {
  if (!statusOut) return "";
  return statusOut
    .split(/\r?\n/)
    .filter((line) => {
      if (!line.trim()) return false;
      const filePart = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
      return !isSensitiveRelPath(filePart);
    })
    .join("\n");
}

function filterSensitiveDiffBlocks(diffOut) {
  if (!diffOut) return "";
  const blocks = diffOut.split(/(?=^diff --git )/m);
  return blocks
    .filter((block) => {
      const m = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(block);
      if (!m) return true;
      return !isSensitiveRelPath(m[1]) && !isSensitiveRelPath(m[2]);
    })
    .join("")
    .trimEnd();
}

export async function getWorkspaceGitDiff({
  workspaceRoot,
  paths = [],
  staged = false,
  statOnly = false
} = {}) {
  const absWorkspace = canonicalizeExistingPath(workspaceRoot || process.cwd());
  const rawPaths = Array.isArray(paths) ? paths : [];

  // Confine every requested path inside workspaceRoot (refuses ../ and .env*)
  const confinedRelPaths = rawPaths.map((p) => {
    const abs = resolveConfinedPath(p, absWorkspace);
    return toPosixRel(absWorkspace, abs);
  });

  if (!(await isInsideGitWorkTree(absWorkspace))) {
    return {
      isGitRepo: false,
      formatted: "Workspace is not inside a Git repository."
    };
  }

  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_OPTIONAL_LOCKS: "0"
  };

  const pathArgs = confinedRelPaths.length > 0 ? confinedRelPaths : ["."];

  const statusArgs = [
    "--no-pager",
    "-c",
    "core.quotepath=false",
    "status",
    "--short",
    "--",
    ...pathArgs
  ];

  const diffArgs = [
    "--no-pager",
    "-c",
    "core.quotepath=false",
    "diff",
    "--no-color",
    "--no-ext-diff"
  ];
  if (staged) diffArgs.push("--cached");
  if (statOnly) diffArgs.push("--stat");
  diffArgs.push("--", ...pathArgs);

  const [statusRes, diffRes] = await Promise.all([
    execFileAsync("git", statusArgs, { cwd: absWorkspace, timeoutMs: 10_000, env: gitEnv }),
    execFileAsync("git", diffArgs, { cwd: absWorkspace, timeoutMs: 10_000, env: gitEnv })
  ]);

  if (statusRes.timedOut || diffRes.timedOut) {
    return {
      isGitRepo: true,
      formatted: "Error: git diff timed out after 10s."
    };
  }

  const cleanStatus = filterSensitiveStatusLines(statusRes.stdout);
  const cleanDiff = statOnly ? diffRes.stdout.trimEnd() : filterSensitiveDiffBlocks(diffRes.stdout);
  const modeLabel = `${staged ? "staged" : "unstaged"}${statOnly ? ", --stat" : ""}`;

  const combined = [
    "### Git Status (`git status --short`)",
    cleanStatus || "(clean working tree)",
    "",
    `### Git Diff (${modeLabel})`,
    cleanDiff || `(no ${staged ? "staged" : "unstaged"} changes)`
  ].join("\n");

  return {
    isGitRepo: true,
    formatted: truncateUtf8OnLineBoundary(
      combined,
      MAX_GIT_DIFF_BYTES,
      "\n... [git diff truncated at 20 KiB]"
    )
  };
}

// ---------------------------------------------------------------------------
// 4. runPostEditSyntaxCheck (<1500ms instant compiler/parser check)
// ---------------------------------------------------------------------------

async function resolvePythonCommand() {
  if (!cachedPythonCommandPromise) {
    cachedPythonCommandPromise = (async () => {
      const candidates = process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"];
      for (const bin of candidates) {
        const res = await execFileAsync(bin, ["-B", "-c", "pass"], {
          timeoutMs: 1200,
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }
        });
        if (
          res.exitCode === 0 &&
          !res.spawnError &&
          !res.timedOut &&
          !/Microsoft Store/i.test(res.stderr)
        ) {
          return bin;
        }
      }
      return null;
    })();
  }
  return cachedPythonCommandPromise;
}

function findJsonErrorOffset(text) {
  let i = 0;
  const len = text.length;
  const skipWs = () => {
    while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) {
      i++;
    }
  };
  const parseString = () => {
    i++; // opening `"`
    while (i < len) {
      const ch = text[i];
      if (ch === '"') {
        i++;
        return;
      }
      if (ch === "\\") {
        i++;
        if (i >= len) throw i;
        if (text[i] === "u") {
          for (let h = 1; h <= 4; h++) {
            if (!/[0-9a-fA-F]/.test(text[i + h] || "")) throw i;
          }
          i += 5;
          continue;
        }
        if (!/["\\/bfnrt]/.test(text[i])) throw i;
        i++;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) throw i;
      i++;
    }
    throw i;
  };
  const parseNumber = () => {
    if (text[i] === "-") i++;
    if (i >= len) throw i;
    if (text[i] === "0") {
      i++;
    } else if (text[i] >= "1" && text[i] <= "9") {
      while (i < len && text[i] >= "0" && text[i] <= "9") i++;
    } else {
      throw i;
    }
    if (text[i] === ".") {
      i++;
      if (i >= len || text[i] < "0" || text[i] > "9") throw i;
      while (i < len && text[i] >= "0" && text[i] <= "9") i++;
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (i >= len || text[i] < "0" || text[i] > "9") throw i;
      while (i < len && text[i] >= "0" && text[i] <= "9") i++;
    }
  };
  const parseValue = () => {
    skipWs();
    if (i >= len) throw i;
    const ch = text[i];
    if (ch === '"') return parseString();
    if (ch === "{") {
      i++;
      skipWs();
      if (text[i] === "}") {
        i++;
        return;
      }
      while (true) {
        skipWs();
        if (text[i] !== '"') throw i;
        parseString();
        skipWs();
        if (text[i] !== ":") throw i;
        i++;
        parseValue();
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return;
        }
        throw i;
      }
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (text[i] === "]") {
        i++;
        return;
      }
      while (true) {
        parseValue();
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return;
        }
        throw i;
      }
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) return parseNumber();
    if (text.startsWith("true", i)) {
      i += 4;
      return;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return;
    }
    throw i;
  };

  try {
    parseValue();
    skipWs();
    if (i < len) return i;
    return null;
  } catch (errPos) {
    return typeof errPos === "number" ? errPos : null;
  }
}

function formatJsonSyntaxError(rawText, err) {
  const cleanText = rawText.replace(/^\uFEFF/, "");
  const msg = err instanceof Error ? err.message : String(err);
  const posMatch = /position\s+(\d+)/i.exec(msg);
  const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(msg);

  let line = lineColMatch ? Number(lineColMatch[1]) : null;
  let col = lineColMatch ? Number(lineColMatch[2]) : null;

  if (line === null || col === null) {
    const detectedPos = posMatch ? Number(posMatch[1]) : findJsonErrorOffset(cleanText);
    if (detectedPos !== null && Number.isFinite(detectedPos)) {
      const pos = Math.max(0, Math.min(cleanText.length, detectedPos));
      line = 1;
      let lastNewline = -1;
      for (let i = 0; i < pos; i++) {
        if (cleanText[i] === "\n") {
          line++;
          lastNewline = i;
        }
      }
      col = pos - lastNewline;
    }
  }

  if (line !== null && col !== null) {
    const lines = cleanText.split(/\r?\n/);
    const snippet = lines[line - 1] !== undefined ? lines[line - 1].slice(0, 160) : "";
    const locSuffix = lineColMatch ? "" : ` (line ${line}, column ${col})`;
    return snippet
      ? `JSON SyntaxError: ${msg}${locSuffix}\n  ${line} | ${snippet}`
      : `JSON SyntaxError: ${msg}${locSuffix}`;
  }

  return `JSON SyntaxError: ${msg}`;
}

function cleanSubprocessDiagnostic(rawErr) {
  const lines = String(rawErr || "")
    .trim()
    .split(/\r?\n/)
    .filter((l) => !/^Node\.js v\d+\./.test(l.trim()));
  const joined = lines.join("\n").trim();
  return joined.length > 1200 ? `${joined.slice(0, 1200)}\n... [diagnostic truncated]` : joined;
}

export async function runPostEditSyntaxCheck(absFilePath) {
  if (!absFilePath || typeof absFilePath !== "string") {
    return { checked: false, ok: true, diagnostic: "" };
  }

  const resolvedFile = path.resolve(absFilePath);
  const ext = path.extname(resolvedFile).toLowerCase();

  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const res = await execFileAsync(process.execPath, ["--check", resolvedFile], {
      timeoutMs: SYNTAX_CHECK_TIMEOUT_MS
    });
    if (res.spawnError || res.timedOut) {
      return { checked: false, ok: true, diagnostic: "" };
    }
    if (res.exitCode === 0) {
      return { checked: true, ok: true, diagnostic: "" };
    }
    return {
      checked: true,
      ok: false,
      diagnostic: cleanSubprocessDiagnostic(res.stderr || res.stdout || "JavaScript syntax error.")
    };
  }

  if (ext === ".json") {
    let rawText;
    try {
      rawText = await fsp.readFile(resolvedFile, "utf8");
    } catch {
      return { checked: false, ok: true, diagnostic: "" };
    }
    try {
      JSON.parse(rawText.replace(/^\uFEFF/, ""));
      return { checked: true, ok: true, diagnostic: "" };
    } catch (err) {
      return {
        checked: true,
        ok: false,
        diagnostic: formatJsonSyntaxError(rawText, err)
      };
    }
  }

  if (ext === ".py") {
    const pyCmd = await resolvePythonCommand();
    if (!pyCmd) {
      return { checked: false, ok: true, diagnostic: "" };
    }
    const pyCacheDir = path.join(os.tmpdir(), "magpie-pycache");
    const res = await execFileAsync(pyCmd, ["-B", "-m", "py_compile", resolvedFile], {
      cwd: os.tmpdir(),
      timeoutMs: SYNTAX_CHECK_TIMEOUT_MS,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONPYCACHEPREFIX: pyCacheDir
      }
    });
    if (res.spawnError || res.timedOut) {
      return { checked: false, ok: true, diagnostic: "" };
    }
    if (res.exitCode === 0) {
      return { checked: true, ok: true, diagnostic: "" };
    }
    return {
      checked: true,
      ok: false,
      diagnostic: cleanSubprocessDiagnostic(res.stderr || res.stdout || "Python syntax error.")
    };
  }

  return { checked: false, ok: true, diagnostic: "" };
}
