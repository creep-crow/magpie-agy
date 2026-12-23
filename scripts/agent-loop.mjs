import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  getWorkspaceGitDiff,
  outlineWorkspaceFiles,
  runPostEditSyntaxCheck,
  searchWorkspaceText,
} from "./code-intel.mjs";
import { resolveDataDir, resolveRuntimeConfig } from "./config.mjs";
import { loadContextFiles, parseFileSpec } from "./context-loader.mjs";
import {
  enforcePersistedHistoryBudget,
  partitionAndGroupMessages,
  serializedUtf8Bytes,
  truncateUtf8Text,
} from "./history-budget.mjs";
import {
  assertNotTosBlocked,
  fetchMagpieModels,
  getModelInputModalities,
  invokeMagpieRaw,
  resolveModelSelection,
} from "./magpie-client.mjs";
import { createMetadataIndex } from "./metadata-index.mjs";
import {
  assertOptionalCommandList,
  assertVerifyCommandAllowed,
  evaluateShellPolicy,
  formatShellPolicyRefusal,
  resolveShellPolicy,
} from "./shell-policy.mjs";
import { assertOptionalMaxBudgetUsd, createUsageAccumulator, formatUsd } from "./usage-accounting.mjs";
import {
  canonicalizeExistingPath,
  IGNORED_DIRS,
  resolveConfinedPath,
  SENSITIVE_BASENAME_RE,
} from "./workspace-paths.mjs";
import { loadWorkspaceRules } from "./workspace-rules.mjs";

export { canonicalizeExistingPath };

const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_SHELL_OUTPUT_CHARS = 16_000;
const SHELL_OUTPUT_TAIL_MARKER = "... [truncated; showing tail]\n";
const SHELL_KILL_ESCALATION_MS = 250;
const SHELL_FORCE_SETTLE_MS = 1_000;
const DEFAULT_MAX_STEPS = 16;
const MAX_ALLOWED_STEPS = 50;

const COMPACTION_BYTE_THRESHOLD = 180_000;
const COMPACTION_KEEP_RECENT_GROUPS = 6;
const COMPACTION_MAX_SUMMARY_BYTES = 12_000;
const COMPACTION_EXCERPT_CHARS = 220;
const MAX_PERSISTED_DATA_URL_CHARS = 512_000;

const READ_ONLY_BUILTIN_TOOLS = new Set([
  "read_files_batch",
  "read_file",
  "outline_files",
  "search_text",
  "list_files",
  "git_diff",
  "view_image",
]);

let tmpAgentWriteCounter = 0;

export async function writeFileNoFollow(filePath, content) {
  try {
    const st = await fsp.lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link "${filePath}".`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollowFlag;

  let handle;
  try {
    handle = await fsp.open(filePath, flags, 0o666);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new Error(`Refusing to write through symbolic link "${filePath}".`);
    }
    throw err;
  }

  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

export async function walkWorkspaceFiles(rootDir, currentDir, out, maxEntries = 200) {
  if (out.length >= maxEntries) return;
  let entries;
  try {
    entries = await fsp.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= maxEntries) break;
    if (IGNORED_DIRS.has(entry.name)) continue;
    if (SENSITIVE_BASENAME_RE.test(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      await walkWorkspaceFiles(rootDir, full, out, maxEntries);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function createBoundedOutputBuffer(maxChars = MAX_SHELL_OUTPUT_CHARS) {
  const tailBudget = Math.max(0, maxChars - SHELL_OUTPUT_TAIL_MARKER.length);
  let text = "";
  let truncated = false;
  let hasNonWhitespace = false;

  return {
    append(chunk) {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!str) return;
      if (!hasNonWhitespace && /\S/.test(str)) {
        hasNonWhitespace = true;
      }
      if (!truncated) {
        const next = text + str;
        if (next.length <= maxChars) {
          text = next;
          return;
        }
        truncated = true;
        text = tailBudget > 0 ? next.slice(-tailBudget) : "";
        return;
      }
      if (tailBudget <= 0) return;
      if (str.length >= tailBudget) {
        text = str.slice(-tailBudget);
      } else {
        const combined = text + str;
        text = combined.length > tailBudget ? combined.slice(-tailBudget) : combined;
      }
    },
    toString() {
      if (!truncated) return text;
      if (!hasNonWhitespace) return "";
      return `${SHELL_OUTPUT_TAIL_MARKER}${text}`;
    },
  };
}

export function runBoundedShellCommand(command, cwd, timeoutSec = 60, signal = null, options = {}) {
  const effectiveTimeoutMs = Math.max(2, Math.min(180, Number(timeoutSec) || 60)) * 1000;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (signal?.aborted) {
      resolve({
        exitCode: 130,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        stdout: "",
        stderr: "Command cancelled.",
      });
      return;
    }

    if (options && typeof options === "object" && options.shellPolicy) {
      const decision = evaluateShellPolicy(command, options.shellPolicy, {
        purpose: options.purpose || "run_command",
      });
      if (!decision.allowed) {
        resolve({
          exitCode: 126,
          timedOut: false,
          aborted: false,
          policyDenied: true,
          policyDecision: decision,
          durationMs: 0,
          stdout: "",
          stderr: formatShellPolicyRefusal(decision, options.shellPolicy),
        });
        return;
      }
    }

    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        })
      : spawn("sh", ["-lc", command], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });

    const stdoutBuf = createBoundedOutputBuffer(MAX_SHELL_OUTPUT_CHARS);
    const stderrBuf = createBoundedOutputBuffer(MAX_SHELL_OUTPUT_CHARS);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killing = false;
    let escalationTimer = null;
    let fallbackTimer = null;

    child.stdout.on("data", (c) => {
      stdoutBuf.append(c);
    });
    child.stderr.on("data", (c) => {
      stderrBuf.append(c);
    });

    const destroyStreams = () => {
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
    };

    const signalPosixTree = (sig) => {
      const pid = child.pid;
      if (typeof pid !== "number" || pid <= 0) {
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
        return;
      }
      try {
        process.kill(-pid, sig);
      } catch (err) {
        if (err?.code === "ESRCH") {
          return;
        }
        if (err?.code === "EPERM") {
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
          return;
        }
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      }
    };

    const killChild = () => {
      if (settled || killing) return;
      killing = true;

      if (isWin) {
        const pid = child.pid;
        if (typeof pid === "number" && pid > 0) {
          try {
            const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
            killer.on("error", () => {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
              destroyStreams();
            });
            killer.on("close", (code) => {
              if (code !== 0 && !settled) {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // ignore
                }
              }
              destroyStreams();
            });
            killer.unref?.();
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            destroyStreams();
          }
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          destroyStreams();
        }
      } else {
        signalPosixTree("SIGTERM");
        escalationTimer = setTimeout(() => {
          escalationTimer = null;
          if (settled) return;
          signalPosixTree("SIGKILL");
          destroyStreams();
        }, SHELL_KILL_ESCALATION_MS);
        escalationTimer.unref?.();
      }

      fallbackTimer = setTimeout(() => {
        fallbackTimer = null;
        if (settled) return;
        if (!isWin) {
          signalPosixTree("SIGKILL");
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        destroyStreams();
        settle({
          exitCode: aborted ? 130 : timedOut ? 124 : -1,
          timedOut,
          aborted,
          durationMs: Date.now() - startedAt,
          stdout: stdoutBuf.toString().trim(),
          stderr: stderrBuf.toString().trim(),
        });
      }, SHELL_FORCE_SETTLE_MS);
      fallbackTimer.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, effectiveTimeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const settle = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    child.on("error", (err) => {
      settle({
        exitCode: -1,
        timedOut: false,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout: stdoutBuf.toString(),
        stderr: `${stderrBuf.toString()}\nSpawn error: ${err.message}`.trim(),
      });
    });

    child.on("close", (code) => {
      if (killing && !isWin) {
        signalPosixTree("SIGKILL");
      }
      settle({
        exitCode: aborted ? 130 : timedOut ? 124 : (code ?? -1),
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout: stdoutBuf.toString().trim(),
        stderr: stderrBuf.toString().trim(),
      });
    });
  });
}

export function buildAgentToolSpecs(allowWrite, allowShell, extraTools = [], options = {}) {
  const supportsImage = Boolean(options?.supportsImage);

  const specs = [
    {
      type: "function",
      function: {
        name: "read_files_batch",
        description:
          "Read up to 8 workspace files or line slices concurrently in one call (e.g. ['src/a.ts:1-180', 'src/b.ts:20-120']). Prefer this over repeated single read_file calls.",
        parameters: {
          type: "object",
          properties: {
            specs: {
              type: "array",
              items: { type: "string" },
              description: "1-8 relative file paths with optional ':start-end' line ranges.",
            },
          },
          required: ["specs"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a single UTF-8 workspace file with 1-based line numbers (max 300 lines per call).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            startLine: { type: "integer" },
            endLine: { type: "integer" },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "outline_files",
        description:
          "Extract structural symbol & section outlines (exports, classes, methods, functions, types, headings) with exact 1-based line numbers for up to 15 workspace files in one call.",
        parameters: {
          type: "object",
          properties: {
            paths: {
              type: "array",
              items: { type: "string" },
              description: "1-15 relative file paths inside workspaceRoot.",
            },
          },
          required: ["paths"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_text",
        description:
          "Fast workspace text or regex search powered by ripgrep (rg -> git grep -> JS fallback). Supports optional subDir and fileGlob.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            subDir: { type: "string" },
            fileGlob: { type: "string", description: "Optional glob filter such as '*.ts' or 'src/**/*.py'." },
            isRegex: { type: "boolean" },
            caseSensitive: { type: "boolean" },
            maxMatches: { type: "integer" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_files",
        description: "List workspace files under a subdirectory (top-level files are pre-listed in Turn 0).",
        parameters: {
          type: "object",
          properties: {
            subDir: { type: "string" },
            filter: { type: "string" },
            maxEntries: { type: "integer" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "git_diff",
        description:
          "Safe read-only Git status and diff inspection inside workspaceRoot (available even when allowShell=false).",
        parameters: {
          type: "object",
          properties: {
            paths: {
              type: "array",
              items: { type: "string" },
              description: "Optional relative file or directory paths to scope the diff.",
            },
            staged: { type: "boolean", description: "Inspect staged (--cached) diff instead of working tree." },
            statOnly: { type: "boolean", description: "Return compact --stat summary instead of full patch hunks." },
          },
        },
      },
    },
  ];

  if (supportsImage) {
    specs.push({
      type: "function",
      function: {
        name: "view_image",
        description:
          "Inspect 1-4 workspace image files (.png, .jpg, .jpeg, .webp, .gif) inside workspaceRoot using multimodal vision.",
        parameters: {
          type: "object",
          properties: {
            paths: {
              type: "array",
              items: { type: "string" },
              description: "1-4 relative image file paths inside workspaceRoot (.png, .jpg, .jpeg, .webp, .gif).",
            },
          },
          required: ["paths"],
        },
      },
    });
  }

  if (allowWrite) {
    specs.push(
      {
        type: "function",
        function: {
          name: "apply_edits",
          description:
            "Apply multiple exact target->replacement hunks to one file atomically in a single call (runs instant syntax diagnostics automatically). Prefer this over multiple edit_file calls.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "Relative file path inside workspace." },
              hunks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    target: { type: "string" },
                    replacement: { type: "string" },
                    replaceAll: { type: "boolean" },
                  },
                  required: ["target", "replacement"],
                },
              },
            },
            required: ["path", "hunks"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "edit_file",
          description:
            "Replace an exact target snippet in an existing UTF-8 workspace file (runs instant syntax diagnostics automatically).",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              target: { type: "string" },
              replacement: { type: "string" },
              replaceAll: { type: "boolean" },
            },
            required: ["path", "target", "replacement"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "write_file",
          description:
            "Create or overwrite a UTF-8 file inside the workspace (runs instant syntax diagnostics automatically).",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" },
            },
            required: ["path", "content"],
          },
        },
      },
    );
  }

  const canRunCommand = Boolean(options?.shellPolicy ? options.shellPolicy.canRunCommand : allowShell);
  if (canRunCommand) {
    const scopedNote =
      options?.shellPolicy?.mode === "scoped"
        ? ` Restricted by shell policy allowlist (${options.shellPolicy.allowedCommands.join(", ")}).`
        : "";
    specs.push({
      type: "function",
      function: {
        name: "run_command",
        description: `Run a non-interactive build, lint, or test command inside the workspace root (e.g. 'npm test', 'node --check file.js', 'python -m pytest').${scopedNote}`,
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command to execute inside workspaceRoot." },
            subDir: { type: "string", description: "Optional relative subdirectory inside workspaceRoot." },
            timeoutSec: { type: "integer", description: "Command timeout in seconds (default 60, max 180)." },
          },
          required: ["command"],
        },
      },
    });
  }

  if (Array.isArray(extraTools) && extraTools.length > 0) {
    for (const tool of extraTools) {
      if (tool && typeof tool === "object") {
        specs.push(tool);
      }
    }
  }

  return specs;
}

function appendActivatedGlobRules(baseText, touchedRelPaths, workspaceRules, activatedGlobRules) {
  if (!workspaceRules || typeof workspaceRules.matchGlobRules !== "function") {
    return baseText;
  }
  const newlyMatched = [];
  for (const rawRel of touchedRelPaths) {
    if (!rawRel) continue;
    const cleanRel = String(rawRel).replace(/\\/g, "/").replace(/^\.\//, "");
    const hits = workspaceRules.matchGlobRules(cleanRel, activatedGlobRules) || [];
    for (const rule of hits) {
      if (rule?.relPath && rule.body) {
        newlyMatched.push(rule);
        activatedGlobRules.add(rule.relPath);
      }
    }
  }
  if (newlyMatched.length === 0) return baseText;
  const blocks = newlyMatched.map((r) => `[Activated Project Rule: ${r.relPath}]\n${String(r.body).trim()}`);
  return `${baseText}\n\n${blocks.join("\n\n")}`;
}

async function finalizeFileWriteResult(baseMsg, filePath, rel, workspaceRules, activatedGlobRules) {
  let out = baseMsg;
  try {
    const syn = await runPostEditSyntaxCheck(filePath);
    if (syn?.checked) {
      if (syn.ok) {
        out += " [syntax OK]";
      } else {
        out += `\n⚠️ Instant Syntax Diagnostic Failed:\n${String(syn.diagnostic || "").trim()}\nFix this syntax error before finishing.`;
      }
    }
  } catch {
    // Non-fatal if syntax checker binary is unavailable
  }
  return appendActivatedGlobRules(out, [rel], workspaceRules, activatedGlobRules);
}

async function readSingleConfinedSlice(
  rawPath,
  startLineArg,
  endLineArg,
  workspaceRoot,
  tracker,
  workspaceRules,
  activatedGlobRules,
) {
  const filePath = resolveConfinedPath(rawPath, workspaceRoot, { forWrite: false });
  const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
  const raw = await fsp.readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, Number(startLineArg) || 1);
  const end = Math.min(lines.length, Math.min(start + 299, Number(endLineArg) || start + 249));
  tracker.filesRead.add(rel);
  if (start > lines.length) {
    return appendActivatedGlobRules(
      `File ${rel} has only ${lines.length} line(s).`,
      [rel],
      workspaceRules,
      activatedGlobRules,
    );
  }
  const body = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}: ${line}`)
    .join("\n");
  return appendActivatedGlobRules(
    `File: ${rel} (showing lines ${start}-${end} of ${lines.length})\n${body}`,
    [rel],
    workspaceRules,
    activatedGlobRules,
  );
}

async function executeAgentToolCall(
  name,
  args,
  workspaceRoot,
  allowWrite,
  allowShell,
  tracker,
  signal = null,
  toolContext = {},
) {
  const {
    workspaceRules = null,
    activatedGlobRules = new Set(),
    supportsImage = false,
    shellPolicy = null,
  } = toolContext;

  if (name === "read_files_batch") {
    const specs = Array.isArray(args.specs) ? args.specs.slice(0, 8) : [];
    if (specs.length === 0) return "Error: specs must be a non-empty array.";
    const parts = await Promise.all(
      specs.map(async (rawSpec) => {
        try {
          const parsed = parseFileSpec(rawSpec, workspaceRoot);
          return await readSingleConfinedSlice(
            parsed.filePath,
            parsed.startLine || 1,
            parsed.endLine || (parsed.startLine ? parsed.startLine + 249 : 250),
            workspaceRoot,
            tracker,
            workspaceRules,
            activatedGlobRules,
          );
        } catch (err) {
          return `Error reading "${rawSpec}": ${err.message}`;
        }
      }),
    );
    return parts.join("\n\n---\n\n");
  }

  if (name === "read_file") {
    return readSingleConfinedSlice(
      args.path,
      args.startLine,
      args.endLine,
      workspaceRoot,
      tracker,
      workspaceRules,
      activatedGlobRules,
    );
  }

  if (name === "outline_files") {
    const rawPaths = Array.isArray(args.paths)
      ? args.paths.slice(0, 15)
      : typeof args.paths === "string"
        ? [args.paths]
        : [];
    if (rawPaths.length === 0) {
      return "Error: paths must be a non-empty array of 1-15 relative file paths.";
    }
    const confinedRels = [];
    for (const p of rawPaths) {
      const abs = resolveConfinedPath(p, workspaceRoot, { forWrite: false });
      confinedRels.push(path.relative(workspaceRoot, abs).replace(/\\/g, "/"));
    }
    const res = await outlineWorkspaceFiles({
      workspaceRoot,
      paths: confinedRels,
      maxFiles: 15,
    });
    const outlined =
      Array.isArray(res?.filesOutlined) && res.filesOutlined.length > 0 ? res.filesOutlined : confinedRels;
    for (const rel of outlined) {
      tracker.filesRead.add(rel);
    }
    return appendActivatedGlobRules(
      res?.formatted || "No outline extracted.",
      outlined,
      workspaceRules,
      activatedGlobRules,
    );
  }

  if (name === "list_files") {
    const targetDir = resolveConfinedPath(args.subDir || ".", workspaceRoot, { forWrite: false });
    const cap = Math.max(1, Math.min(300, Number(args.maxEntries) || 120));
    const files = [];
    await walkWorkspaceFiles(workspaceRoot, targetDir, files, cap * 2);
    const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
    const filtered = (filter ? files.filter((f) => f.toLowerCase().includes(filter)) : files).slice(0, cap);
    return filtered.length > 0
      ? `Found ${filtered.length} file(s):\n${filtered.join("\n")}`
      : "No matching files found.";
  }

  if (name === "search_text") {
    const query = String(args.query || "");
    if (!query) return "Error: query must not be empty.";
    const targetDir = resolveConfinedPath(args.subDir || ".", workspaceRoot, { forWrite: false });
    const relSubDir = path.relative(workspaceRoot, targetDir).replace(/\\/g, "/") || ".";
    const maxMatches = Math.max(1, Math.min(150, Number(args.maxMatches) || 60));
    const res = await searchWorkspaceText({
      workspaceRoot,
      query,
      subDir: relSubDir,
      isRegex: Boolean(args.isRegex),
      caseSensitive: Boolean(args.caseSensitive),
      fileGlob: typeof args.fileGlob === "string" && args.fileGlob.trim() ? args.fileGlob.trim() : undefined,
      maxMatches,
    });
    if (res?.formatted) return res.formatted;
    return res?.matchCount > 0 ? `${res.matchCount} match(es) found.` : `No matches for "${query}".`;
  }

  if (name === "git_diff") {
    const rawPaths = Array.isArray(args.paths) ? args.paths : typeof args.paths === "string" ? [args.paths] : [];
    const confinedPaths = rawPaths.map((p) => {
      const abs = resolveConfinedPath(p, workspaceRoot, { forWrite: false });
      return path.relative(workspaceRoot, abs).replace(/\\/g, "/") || ".";
    });
    const res = await getWorkspaceGitDiff({
      workspaceRoot,
      paths: confinedPaths,
      staged: Boolean(args.staged),
      statOnly: Boolean(args.statOnly),
    });
    return (
      res?.formatted ||
      (res?.isGitRepo ? "Working tree clean (no changes)." : "Workspace is not inside a Git repository.")
    );
  }

  if (name === "view_image") {
    if (!supportsImage) {
      return "Error: view_image is disabled because the current model does not advertise image input support.";
    }
    const rawPaths = Array.isArray(args.paths)
      ? args.paths.slice(0, 4)
      : typeof args.path === "string"
        ? [args.path]
        : [];
    if (rawPaths.length === 0) {
      return "Error: paths must be a non-empty array of 1-4 workspace image paths.";
    }
    const confinedRels = [];
    for (const rawP of rawPaths) {
      const abs = resolveConfinedPath(rawP, workspaceRoot, { forWrite: false });
      const ext = path.extname(abs).toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(ext)) {
        return `Error: "${rawP}" is not a supported image file (.png, .jpg, .jpeg, .webp, .gif).`;
      }
      let st;
      try {
        st = await fsp.stat(abs);
      } catch (err) {
        return `Error: image file "${rawP}" not found (${err.message}).`;
      }
      if (!st.isFile()) {
        return `Error: "${rawP}" is not a regular file.`;
      }
      const rel = path.relative(workspaceRoot, abs).replace(/\\/g, "/");
      confinedRels.push(rel);
      tracker.filesRead.add(rel);
    }

    const loaded = await loadContextFiles(confinedRels, {
      cwd: workspaceRoot,
      supportsImage: true,
      supportsAudio: false,
    });
    if (!Array.isArray(loaded.multimodalParts) || loaded.multimodalParts.length === 0) {
      return `Error loading image(s): ${(loaded.warnings || []).join("; ") || "no valid image data loaded."}`;
    }

    const headerLines = [
      `Attached image(s): ${confinedRels.join(", ")}`,
      ...(loaded.textBlocks || []),
      ...(loaded.warnings || []).map((w) => `Warning: ${w}`),
    ];
    return [{ type: "text", text: headerLines.join("\n") }, ...loaded.multimodalParts];
  }

  if (name === "apply_edits") {
    if (!allowWrite) return "Error: apply_edits is disabled because allowWrite=false.";
    const filePath = resolveConfinedPath(args.path, workspaceRoot, { forWrite: true });
    const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
    const hunks = Array.isArray(args.hunks) ? args.hunks : [];
    if (hunks.length === 0) return "Error: hunks must be a non-empty array.";
    let content = await fsp.readFile(filePath, "utf8");
    for (let i = 0; i < hunks.length; i++) {
      const target = String(hunks[i]?.target ?? "");
      const replacement = String(hunks[i]?.replacement ?? "");
      if (!target) return `Error: hunk[${i}] target is empty.`;
      const firstIdx = content.indexOf(target);
      if (firstIdx === -1) {
        return `Error: hunk[${i}] target not found in ${rel}. No changes written.`;
      }
      if (!hunks[i]?.replaceAll && content.indexOf(target, firstIdx + target.length) !== -1) {
        return `Error: hunk[${i}] target matched multiple locations in ${rel}. Add context or set replaceAll=true.`;
      }
      content = hunks[i]?.replaceAll
        ? content.split(target).join(replacement)
        : content.slice(0, firstIdx) + replacement + content.slice(firstIdx + target.length);
    }
    await writeFileNoFollow(filePath, content);
    tracker.filesModified.add(rel);
    tracker.dirtySinceVerify = true;
    return finalizeFileWriteResult(
      `Applied ${hunks.length} edit hunk(s) to ${rel} atomically.`,
      filePath,
      rel,
      workspaceRules,
      activatedGlobRules,
    );
  }

  if (name === "write_file") {
    if (!allowWrite) return "Error: write_file is disabled because allowWrite=false.";
    const filePath = resolveConfinedPath(args.path, workspaceRoot, { forWrite: true });
    const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
    const contentStr = String(args.content ?? "");
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await writeFileNoFollow(filePath, contentStr);
    tracker.filesModified.add(rel);
    tracker.dirtySinceVerify = true;
    return finalizeFileWriteResult(
      `Wrote ${Buffer.byteLength(contentStr, "utf8")} bytes to ${rel}.`,
      filePath,
      rel,
      workspaceRules,
      activatedGlobRules,
    );
  }

  if (name === "edit_file") {
    if (!allowWrite) return "Error: edit_file is disabled because allowWrite=false.";
    const filePath = resolveConfinedPath(args.path, workspaceRoot, { forWrite: true });
    const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
    const existing = await fsp.readFile(filePath, "utf8");
    const target = String(args.target ?? "");
    const replacement = String(args.replacement ?? "");
    if (!target) return "Error: target must be non-empty.";
    const firstIdx = existing.indexOf(target);
    if (firstIdx === -1) {
      return `Error: target snippet not found in ${rel}. Read the file first to verify exact whitespace.`;
    }
    if (!args.replaceAll && existing.indexOf(target, firstIdx + target.length) !== -1) {
      return `Error: target snippet matched multiple locations in ${rel}. Provide more context lines or set replaceAll=true.`;
    }
    const updated = args.replaceAll
      ? existing.split(target).join(replacement)
      : existing.slice(0, firstIdx) + replacement + existing.slice(firstIdx + target.length);
    await writeFileNoFollow(filePath, updated);
    tracker.filesModified.add(rel);
    tracker.dirtySinceVerify = true;
    return finalizeFileWriteResult(`Updated ${rel} successfully.`, filePath, rel, workspaceRules, activatedGlobRules);
  }

  if (name === "run_command") {
    const effectivePolicy = shellPolicy || resolveShellPolicy({ allowShell });
    if (!effectivePolicy.canRunCommand) {
      return formatShellPolicyRefusal({ reason: "shell_disabled" }, effectivePolicy);
    }
    const cmd = String(args.command || "").trim();
    if (!cmd) return "Error: command must not be empty.";
    const decision = evaluateShellPolicy(cmd, effectivePolicy, { purpose: "run_command" });
    if (!decision.allowed) {
      return formatShellPolicyRefusal(decision, effectivePolicy);
    }
    const execCwd = args.subDir ? resolveConfinedPath(args.subDir, workspaceRoot, { forWrite: false }) : workspaceRoot;
    const res = await runBoundedShellCommand(cmd, execCwd, args.timeoutSec || 60, signal, {
      shellPolicy: effectivePolicy,
      purpose: "run_command",
    });
    if (res.policyDenied) {
      return res.stderr || formatShellPolicyRefusal(res.policyDecision, effectivePolicy);
    }
    tracker.commandsRun.push({ command: cmd, exitCode: res.exitCode, durationMs: res.durationMs });
    return [
      `Command: ${cmd}`,
      `Exit code: ${res.exitCode}${res.timedOut ? " (TIMED OUT)" : ""}${res.aborted ? " (CANCELLED)" : ""} (${(res.durationMs / 1000).toFixed(2)}s)`,
      res.stdout ? `STDOUT:\n${res.stdout}` : null,
      res.stderr ? `STDERR:\n${res.stderr}` : null,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return `Error: unknown tool "${name}".`;
}

function extractMessageTextPreview(content, maxChars = COMPACTION_EXCERPT_CHARS) {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((p) => {
        if (typeof p === "string") return p;
        if (p?.type === "text" && typeof p.text === "string") return p.text;
        if (p?.type === "image_url") return "[image]";
        if (p?.type === "input_audio") return "[audio]";
        return "";
      })
      .filter(Boolean)
      .join(" ");
  } else if (content != null) {
    text = String(content);
  }
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}...`;
}

function buildCheckpointSummaryText(compactedMessages, compactedBytes, maxSummaryBytes) {
  const header = `[Context Checkpoint: compacted ${compactedMessages.length} earlier message(s) (${compactedBytes} bytes)]`;
  const lines = [header];

  for (const msg of compactedMessages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") {
      if (typeof msg.content === "string" && msg.content.startsWith("[Context Checkpoint:")) {
        const priorPreview = extractMessageTextPreview(msg.content, COMPACTION_EXCERPT_CHARS * 2);
        lines.push(`- [prior-checkpoint] ${priorPreview}`);
      } else {
        const preview = extractMessageTextPreview(msg.content, COMPACTION_EXCERPT_CHARS);
        lines.push(`- [user] ${preview || "(empty)"}`);
      }
      continue;
    }
    if (msg.role === "assistant") {
      const toolNames = Array.isArray(msg.tool_calls)
        ? msg.tool_calls.map((tc) => tc?.function?.name || tc?.name || "tool").filter(Boolean)
        : [];
      const preview = extractMessageTextPreview(msg.content, COMPACTION_EXCERPT_CHARS);
      const parts = [];
      if (preview) parts.push(preview);
      if (toolNames.length > 0) parts.push(`tools: ${toolNames.join(", ")}`);
      lines.push(`- [assistant] ${parts.join(" | ") || "(empty)"}`);
      continue;
    }
    if (msg.role === "tool") {
      const callId = msg.tool_call_id || msg.id || "tool";
      const preview = extractMessageTextPreview(msg.content, COMPACTION_EXCERPT_CHARS);
      lines.push(`- [tool:${callId}] ${preview || "(empty)"}`);
      continue;
    }
    const preview = extractMessageTextPreview(msg.content, COMPACTION_EXCERPT_CHARS);
    lines.push(`- [${msg.role || "message"}] ${preview || "(empty)"}`);
  }

  return truncateUtf8Text(
    lines.join("\n"),
    maxSummaryBytes,
    "\n... [checkpoint summary truncated to stay within context budget]",
  );
}

/**
 * Prefix-preserving append-only checkpoint compaction:
 * Evaluates total serialized UTF-8 byte size across system, user, assistant, and tool
 * messages. While at or below `byteThreshold` (default 180,000 bytes), performs zero
 * modifications so the prompt-cache prefix stays 100% static. When over budget, never
 * mutates any earlier message object's `.content` in-place; instead creates a deterministic
 * local checkpoint summary message covering older user/assistant/tool messages and keeps
 * a recent tail on atomic assistant-tool_calls/tool-result boundaries.
 */
export function compactMessagesIfNeeded(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      compactedCount: 0,
      bytesSaved: 0,
      charsSaved: 0,
      totalBytesBefore: 0,
      totalBytesAfter: 0,
      checkpointCreated: false,
    };
  }

  const rawThreshold = options.byteThreshold ?? options.charThreshold ?? COMPACTION_BYTE_THRESHOLD;
  const byteThreshold =
    Number.isFinite(Number(rawThreshold)) && Number(rawThreshold) > 0
      ? Math.round(Number(rawThreshold))
      : COMPACTION_BYTE_THRESHOLD;
  const keepRecentGroups =
    Number.isFinite(Number(options.keepRecentGroups)) && Number(options.keepRecentGroups) >= 0
      ? Math.round(Number(options.keepRecentGroups))
      : COMPACTION_KEEP_RECENT_GROUPS;
  const maxSummaryBytes = Math.min(
    options.maxSummaryBytes ?? COMPACTION_MAX_SUMMARY_BYTES,
    Math.max(1024, Math.floor(byteThreshold * 0.25)),
  );
  const targetBytes =
    Number.isFinite(Number(options.targetBytes)) && Number(options.targetBytes) > 0
      ? Math.min(byteThreshold, Math.round(Number(options.targetBytes)))
      : Math.floor(byteThreshold * 0.65);

  const rawSerializedBefore = JSON.stringify(messages);
  const charsBefore = rawSerializedBefore.length;
  const totalBytesBefore = Buffer.byteLength(rawSerializedBefore, "utf8");
  if (totalBytesBefore <= byteThreshold) {
    return {
      compactedCount: 0,
      bytesSaved: 0,
      charsSaved: 0,
      totalBytesBefore,
      totalBytesAfter: totalBytesBefore,
      checkpointCreated: false,
    };
  }

  const { systemMessages, groups } = partitionAndGroupMessages(messages, {
    dropOrphanToolGroups: false,
  });
  if (groups.length === 0) {
    return {
      compactedCount: 0,
      bytesSaved: 0,
      charsSaved: 0,
      totalBytesBefore,
      totalBytesAfter: totalBytesBefore,
      checkpointCreated: false,
    };
  }

  const systemBytes = serializedUtf8Bytes(systemMessages);
  const groupBytes = groups.map((g) => serializedUtf8Bytes(g));

  // Keep as many recent atomic groups as fit within targetBytes (up to keepRecentGroups),
  // leaving at least 1 older group to compact whenever possible.
  const keptGroups = [];
  let keptBytes = 0;
  const reserveBytes = systemBytes + Math.min(maxSummaryBytes, 4096);
  const tailLimit = Math.max(0, targetBytes - reserveBytes);

  for (let i = groups.length - 1; i >= 1; i--) {
    if (keptGroups.length >= keepRecentGroups) break;
    const gBytes = groupBytes[i];
    if (keptGroups.length === 0) {
      // Keep the most recent group if it leaves room below byteThreshold
      if (systemBytes + gBytes + 1024 <= byteThreshold) {
        keptGroups.unshift(groups[i]);
        keptBytes += gBytes;
      } else {
        break;
      }
    } else if (keptBytes + gBytes <= tailLimit) {
      keptGroups.unshift(groups[i]);
      keptBytes += gBytes;
    } else {
      break;
    }
  }

  const splitIndex = groups.length - keptGroups.length;
  const compactedGroups = groups.slice(0, splitIndex);
  const compactedMessages = compactedGroups.flat();
  const compactedBytes = compactedGroups.reduce((acc, _, idx) => acc + groupBytes[idx], 0);

  const summaryText = buildCheckpointSummaryText(compactedMessages, compactedBytes, maxSummaryBytes);
  const checkpointMessage = {
    role: "user",
    content: summaryText,
  };

  let keptFlat = keptGroups.flat();
  let nextMessages = [...systemMessages, checkpointMessage, ...keptFlat];

  // If still over byteThreshold and we kept more than 1 group, peel oldest kept groups into checkpoint
  const mutableKeptGroups = [...keptGroups];
  const mutableCompacted = [...compactedMessages];
  let mutableCompactedBytes = compactedBytes;
  while (mutableKeptGroups.length > 0 && serializedUtf8Bytes(nextMessages) > byteThreshold) {
    const moved = mutableKeptGroups.shift();
    mutableCompacted.push(...moved);
    mutableCompactedBytes += serializedUtf8Bytes(moved);
    const updatedSummary = buildCheckpointSummaryText(mutableCompacted, mutableCompactedBytes, maxSummaryBytes);
    checkpointMessage.content = updatedSummary;
    keptFlat = mutableKeptGroups.flat();
    nextMessages = [...systemMessages, checkpointMessage, ...keptFlat];
  }

  messages.splice(0, messages.length, ...nextMessages);

  const rawSerializedAfter = JSON.stringify(messages);
  const charsAfter = rawSerializedAfter.length;
  const totalBytesAfter = Buffer.byteLength(rawSerializedAfter, "utf8");

  return {
    compactedCount: mutableCompacted.length,
    bytesSaved: Math.max(0, totalBytesBefore - totalBytesAfter),
    charsSaved: Math.max(0, charsBefore - charsAfter),
    totalBytesBefore,
    totalBytesAfter,
    checkpointCreated: true,
  };
}

function generateAgentId() {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(3).toString("hex");
  return `ag_${ts}_${rand}`;
}

function sanitizeAgentId(rawId) {
  const cleaned = String(rawId || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 80);
  if (!cleaned) {
    throw new Error("Invalid agentId.");
  }
  return cleaned;
}

function getAgentsDir(env = process.env) {
  return path.join(resolveDataDir(env), "agents");
}

function getAgentFilePath(agentId, env = process.env) {
  return path.join(getAgentsDir(env), `${sanitizeAgentId(agentId)}.json`);
}

function sanitizeMessagesForAgentStorage(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    if (!Array.isArray(m.content)) return { ...m };
    const nextParts = [];
    for (const part of m.content) {
      if (
        part?.type === "image_url" &&
        typeof part?.image_url?.url === "string" &&
        part.image_url.url.length > MAX_PERSISTED_DATA_URL_CHARS
      ) {
        nextParts.push({
          type: "text",
          text: "[Large image data omitted in persisted session; call view_image again if needed]",
        });
      } else {
        nextParts.push(part);
      }
    }
    return { ...m, content: nextParts };
  });
}

async function writeAgentJsonAtomic(filePath, payload) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${++tmpAgentWriteCounter}.tmp`;
  await fsp.writeFile(tmpPath, json, "utf8");
  try {
    await fsp.rename(tmpPath, filePath);
  } catch {
    await fsp.writeFile(filePath, json, "utf8");
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
  }
}

export async function loadSavedAgent(agentId, env = process.env) {
  const filePath = getAgentFilePath(agentId, env);
  try {
    const raw = await fsp.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && Array.isArray(parsed.messages) ? parsed : null;
  } catch {
    return null;
  }
}

function extractAgentSummary(raw, fileName) {
  if (!raw || typeof raw !== "object") return null;
  return {
    agentId: raw.agentId || fileName.slice(0, -5),
    model: raw.model || "unknown",
    provider: raw.provider || "unknown",
    workspaceRoot: raw.workspaceRoot || "",
    allowWrite: raw.allowWrite === true,
    allowShell: raw.allowShell === true,
    turnsExecuted: Number(raw.turnsExecuted || 1),
    messageCount: Array.isArray(raw.messages) ? raw.messages.length : 0,
    filesReadCount: Array.isArray(raw.filesRead) ? raw.filesRead.length : 0,
    filesModifiedCount: Array.isArray(raw.filesModified) ? raw.filesModified.length : 0,
    createdAt: raw.createdAt || null,
    updatedAt: raw.updatedAt || null,
    lastSummary: raw.lastSummary || "",
  };
}

const agentIndex = createMetadataIndex({ extractSummary: extractAgentSummary });

export async function listSavedAgents(env = process.env) {
  const dir = getAgentsDir(env);
  const indexed = await agentIndex.list(dir);
  return indexed
    .map((entry) => ({ ...entry }))
    .sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
}

export async function clearSavedAgent(agentId, env = process.env) {
  const dir = getAgentsDir(env);
  if (agentId === "*" || agentId === "all") {
    try {
      const entries = await fsp.readdir(dir);
      await Promise.all(
        entries
          .filter((name) => name.endsWith(".json") || name.endsWith(".tmp"))
          .map((name) => fsp.rm(path.join(dir, name), { force: true })),
      );
    } catch {
      // directory may not exist yet
    }
    await agentIndex.clear(dir);
    return { cleared: "all" };
  }
  const safeId = sanitizeAgentId(agentId);
  const fileName = `${safeId}.json`;
  await fsp.rm(path.join(dir, fileName), { force: true });
  await agentIndex.remove(dir, fileName);
  return { cleared: safeId };
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    const err = new Error("Aborted");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Validates an optional boolean permission parameter.
 * Returns `undefined` when omitted (preserving inheritance/default semantics),
 * returns the boolean value when valid, and throws a clear Error otherwise.
 */
export function assertOptionalBoolean(value, fieldName, contextLabel = "") {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    const received = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    const prefix = contextLabel ? `${contextLabel}: ` : "";
    throw new Error(`${prefix}'${fieldName}' must be a boolean (received ${received}).`);
  }
  return value;
}

/**
 * Creates a reusable multi-turn Magpie agent actor whose `messages[]` array, workspace rules,
 * native protocol items, and tracker persist across wakeups or resumed sessions.
 */
export async function createMagpieAgentActor(params = {}, env = process.env) {
  const priorSession = params.priorSession && typeof params.priorSession === "object" ? params.priorSession : null;
  const requestedAllowWrite = assertOptionalBoolean(params.allowWrite, "allowWrite");
  const requestedAllowShell = assertOptionalBoolean(params.allowShell, "allowShell");
  const requestedAllowedCommands = assertOptionalCommandList(params.allowedCommands, "allowedCommands");
  const requestedDeniedCommands = assertOptionalCommandList(params.deniedCommands, "deniedCommands");
  const defaultMaxBudgetUsd = assertOptionalMaxBudgetUsd(params.maxBudgetUsd, "maxBudgetUsd") ?? null;
  const allowWrite = requestedAllowWrite !== undefined ? requestedAllowWrite : priorSession?.allowWrite === true;
  const allowShell = requestedAllowShell !== undefined ? requestedAllowShell : priorSession?.allowShell === true;
  const verifyCommand = typeof params.verifyCommand === "string" ? params.verifyCommand.trim() : "";
  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);
  const shellPolicy = resolveShellPolicy({
    allowShell,
    allowedCommands: requestedAllowedCommands,
    deniedCommands: requestedDeniedCommands,
    priorSession,
    config: cfg,
  });
  if (verifyCommand) {
    assertVerifyCommandAllowed(verifyCommand, shellPolicy);
  }
  const requestedModel = params.model || priorSession?.model;
  assertNotTosBlocked(requestedModel, cfg);
  const workspaceRoot = canonicalizeExistingPath(params.workspaceRoot || priorSession?.workspaceRoot || process.cwd());
  const inheritWorkspaceRules =
    params.inheritWorkspaceRules !== undefined
      ? Boolean(params.inheritWorkspaceRules)
      : priorSession?.inheritWorkspaceRules !== false;
  const defaultEndpoint = params.endpoint || priorSession?.endpoint || "auto";
  const defaultMaxSteps = Math.max(1, Math.min(MAX_ALLOWED_STEPS, Number(params.maxSteps) || DEFAULT_MAX_STEPS));
  const extraTools = Array.isArray(params.extraTools) ? params.extraTools : [];
  const toolExecutor = typeof params.toolExecutor === "function" ? params.toolExecutor : null;
  const extraToolNames = new Set(
    extraTools.map((t) => t?.function?.name || t?.name).filter((n) => typeof n === "string" && n.length > 0),
  );

  const hasPriorMessages = Array.isArray(priorSession?.messages) && priorSession.messages.length > 0;
  const prelistedFiles = Array.isArray(params.prelistedFiles) ? [...params.prelistedFiles] : [];
  const shouldWalk = !hasPriorMessages && prelistedFiles.length === 0;

  const filterConfinedSeedSpecs = (rawSpecs) =>
    Array.isArray(rawSpecs)
      ? rawSpecs.filter((spec) => {
          try {
            const parsed = parseFileSpec(spec, workspaceRoot);
            resolveConfinedPath(parsed.filePath, workspaceRoot, { forWrite: false });
            return true;
          } catch {
            return false;
          }
        })
      : [];

  const confinedSeedSpecs = filterConfinedSeedSpecs(params.seedFiles);
  const maxContextBytes =
    Number.isFinite(Number(params.maxContextBytes)) && Number(params.maxContextBytes) > 0
      ? Math.max(2048, Math.round(Number(params.maxContextBytes)))
      : cfg.maxContextBytes;

  const [{ allowedModels }, , initialSeededContext, workspaceRules] = await Promise.all([
    params.preloadedModels
      ? Promise.resolve({ allowedModels: params.preloadedModels })
      : fetchMagpieModels({ config: cfg }),
    shouldWalk ? walkWorkspaceFiles(workspaceRoot, workspaceRoot, prelistedFiles, 100) : Promise.resolve(),
    confinedSeedSpecs.length > 0
      ? loadContextFiles(confinedSeedSpecs, { cwd: workspaceRoot, supportsImage: false, supportsAudio: false })
      : Promise.resolve({ textBlocks: [], textEntries: [] }),
    inheritWorkspaceRules
      ? params.preloadedRules
        ? Promise.resolve(params.preloadedRules)
        : loadWorkspaceRules(workspaceRoot)
      : Promise.resolve(null),
  ]);

  const resolved = resolveModelSelection(requestedModel, allowedModels, cfg);
  if (resolved.meta && resolved.meta.tool_call === false) {
    throw new Error(`Model "${resolved.modelId}" does not advertise tool_call support.`);
  }

  const modalities = getModelInputModalities(resolved.meta);
  const supportsImage = Boolean(modalities.supportsImage);
  const tools = buildAgentToolSpecs(allowWrite, shellPolicy.canRunCommand, extraTools, {
    supportsImage,
    shellPolicy,
  });

  const staticRulesText =
    inheritWorkspaceRules && workspaceRules?.staticRulesText ? String(workspaceRules.staticRulesText).trim() : "";

  const shellPromptLine =
    shellPolicy.mode === "scoped"
      ? `Scoped shell execution enabled via run_command (confined to workspaceRoot; allowedCommands: ${shellPolicy.allowedCommands.join(", ")}${shellPolicy.deniedCommands.length > 0 ? `; deniedCommands: ${shellPolicy.deniedCommands.join(", ")}` : ""}).`
      : shellPolicy.canRunCommand
        ? `Shell verification enabled via run_command (confined to workspaceRoot${shellPolicy.deniedCommands.length > 0 ? `; deniedCommands: ${shellPolicy.deniedCommands.join(", ")}` : ""}).`
        : "";

  const systemPrompt = [
    `You are an autonomous coding & engineering agent running directly on ${resolved.modelId} via Magpie Gateway.`,
    `Workspace root: ${workspaceRoot}`,
    "Efficiency rules: Use search_text (ripgrep) and outline_files before broad reads; batch multiple reads via read_files_batch (or parallel tool calls in one turn); use apply_edits for multi-hunk changes in one file.",
    allowWrite
      ? "Mode: READ-WRITE. Read exact target lines before editing, make clean minimal edits, fix any instant syntax diagnostics immediately, and verify your changes."
      : "Mode: READ-ONLY. Return a concise report with exact file paths and line numbers.",
    shellPromptLine,
    staticRulesText,
    params.system ? String(params.system).trim() : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const messages = hasPriorMessages
    ? priorSession.messages.map((m) => ({ ...m }))
    : [{ role: "system", content: systemPrompt }];

  const activatedGlobRules = new Set(
    Array.isArray(priorSession?.activatedGlobRules) ? priorSession.activatedGlobRules : [],
  );

  const usageAccumulator = createUsageAccumulator(priorSession?.usage);
  const initialUsage = usageAccumulator.getSummary();

  // Backward-compatible seed tracking: missing or malformed metadata on legacy sessions defaults to empty.
  const injectedSeedFiles = new Map();
  if (
    priorSession?.injectedSeedFiles &&
    typeof priorSession.injectedSeedFiles === "object" &&
    !Array.isArray(priorSession.injectedSeedFiles)
  ) {
    for (const [k, v] of Object.entries(priorSession.injectedSeedFiles)) {
      if (typeof k === "string" && k && typeof v === "string" && v) {
        injectedSeedFiles.set(k, v);
      }
    }
  }

  let initialSeedConsumed = false;

  const tracker = {
    filesRead: new Set(Array.isArray(priorSession?.filesRead) ? priorSession.filesRead : []),
    filesModified: new Set(Array.isArray(priorSession?.filesModified) ? priorSession.filesModified : []),
    activatedGlobRules,
    staticRuleFiles: Array.isArray(workspaceRules?.staticRuleFiles) ? [...workspaceRules.staticRuleFiles] : [],
    protocolsUsed: new Set(Array.isArray(priorSession?.protocolsUsed) ? priorSession.protocolsUsed : []),
    commandsRun: [],
    stepLogs: [],
    compactedToolOutputs: 0,
    dirtySinceVerify: false,
    verifyResult: null,
    usageAccumulator,
    totalPromptTokens: initialUsage.promptTokens,
    totalCompletionTokens: initialUsage.completionTokens,
    turnsExecuted: Number(priorSession?.turnsExecuted || 0),
  };

  const syncUsageTotals = () => {
    const summary = tracker.usageAccumulator.getSummary();
    tracker.totalPromptTokens = summary.promptTokens;
    tracker.totalCompletionTokens = summary.completionTokens;
    return summary;
  };

  const recordFailedTurnError = (err) => {
    if (!err || typeof err !== "object") return;
    if (err.failedAttemptUsage && typeof err.failedAttemptUsage === "object") {
      tracker.usageAccumulator.mergeFailedAttemptSummary(err.failedAttemptUsage);
    } else if (Array.isArray(err.failedAttempts) && err.failedAttempts.length > 0) {
      for (const fa of err.failedAttempts) {
        tracker.usageAccumulator.recordFailedAttempt(fa);
      }
    } else if (err.partialUsage) {
      tracker.usageAccumulator.recordFailedAttempt({
        usage: err.partialUsage,
        error: String(err.message || "").slice(0, 200),
      });
    }
    syncUsageTotals();
  };

  let injectedInitialContext = hasPriorMessages;

  const actor = {
    cfg,
    allowedModels,
    resolvedModel: resolved.modelId,
    provider: resolved.meta?.owned_by || resolved.modelId.split("/")[0] || "unknown",
    modelMeta: resolved.meta,
    supportsImage,
    inheritWorkspaceRules,
    endpoint: defaultEndpoint,
    workspaceRoot,
    workspaceRules,
    activatedGlobRules,
    injectedSeedFiles,
    allowWrite,
    allowShell,
    allowedCommands: [...shellPolicy.allowedCommands],
    deniedCommands: [...shellPolicy.deniedCommands],
    shellPolicy,
    maxBudgetUsd: defaultMaxBudgetUsd,
    verifyCommand,
    tools,
    messages,
    tracker,

    getStats() {
      const usageSummary = syncUsageTotals();
      return {
        resolvedModel: resolved.modelId,
        provider: resolved.meta?.owned_by || resolved.modelId.split("/")[0] || "unknown",
        protocolsUsed: Array.from(tracker.protocolsUsed),
        allowWrite,
        allowShell,
        allowedCommands: [...shellPolicy.allowedCommands],
        deniedCommands: [...shellPolicy.deniedCommands],
        stepsExecuted: tracker.stepLogs.length,
        compactedToolOutputs: tracker.compactedToolOutputs,
        filesRead: Array.from(tracker.filesRead),
        filesModified: Array.from(tracker.filesModified),
        staticRuleFiles: [...tracker.staticRuleFiles],
        activatedGlobRules: Array.from(activatedGlobRules),
        commandsRun: [...tracker.commandsRun],
        verifyResult: tracker.verifyResult,
        stepLogs: [...tracker.stepLogs],
        totalPromptTokens: usageSummary.promptTokens,
        totalCompletionTokens: usageSummary.completionTokens,
        usage: usageSummary,
        estimatedCostUsd: usageSummary.estimatedCostUsd,
      };
    },

    async runVerification(customCommand = null, signal = null) {
      const cmd = typeof customCommand === "string" && customCommand.trim() ? customCommand.trim() : verifyCommand;
      if (!cmd) return null;
      assertVerifyCommandAllowed(cmd, shellPolicy);
      const vRes = await runBoundedShellCommand(cmd, workspaceRoot, 90, signal, {
        shellPolicy,
        purpose: "verify",
      });
      tracker.verifyResult = { command: cmd, ...vRes };
      tracker.commandsRun.push({ command: cmd, exitCode: vRes.exitCode, durationMs: vRes.durationMs });
      tracker.dirtySinceVerify = false;
      return tracker.verifyResult;
    },

    async runTurn(userPrompt, turnOptions = {}) {
      const startedAt = Date.now();
      const signal = turnOptions.signal || params.signal || null;
      const shouldStop = () => Boolean(signal?.aborted || turnOptions.shouldStop?.());
      const turnMaxSteps = Math.max(1, Math.min(MAX_ALLOWED_STEPS, Number(turnOptions.maxSteps) || defaultMaxSteps));
      const turnMaxBudgetUsd =
        turnOptions.maxBudgetUsd !== undefined
          ? assertOptionalMaxBudgetUsd(turnOptions.maxBudgetUsd, "maxBudgetUsd")
          : defaultMaxBudgetUsd;
      const turnEndpoint = turnOptions.endpoint || defaultEndpoint || "auto";
      const turnToolExecutor = typeof turnOptions.toolExecutor === "function" ? turnOptions.toolExecutor : toolExecutor;
      const skipAutoVerify =
        typeof turnOptions.skipAutoVerify === "function"
          ? turnOptions.skipAutoVerify
          : () => Boolean(turnOptions.skipAutoVerify);
      const onProgress = typeof turnOptions.onProgress === "function" ? turnOptions.onProgress : null;

      const isBudgetExhausted = (stats = actor.getStats()) =>
        turnMaxBudgetUsd !== null &&
        typeof stats.estimatedCostUsd === "number" &&
        Number.isFinite(stats.estimatedCostUsd) &&
        stats.estimatedCostUsd >= turnMaxBudgetUsd;

      const computeBudgetWarning = (stats) => {
        if (turnMaxBudgetUsd === null) return null;
        const usage = stats?.usage;
        const missingCalls =
          Number(usage?.missingUsageCalls || 0) + Number(usage?.failedAttemptUsage?.missingUsageCalls || 0);
        const unpricedCalls = Number(usage?.unpricedCalls || 0) + Number(usage?.failedAttemptUsage?.unpricedCalls || 0);
        const reportedCalls = Number(usage?.reportedUsageCalls || 0);
        const failedAttempts = Number(usage?.failedAttemptUsage?.attempts || 0);
        const capLabel = formatUsd(turnMaxBudgetUsd) || `$${turnMaxBudgetUsd}`;
        if ((reportedCalls > 0 || missingCalls > 0 || failedAttempts > 0) && stats.estimatedCostUsd === null) {
          return `USD budget cap (${capLabel}) could not be enforced exactly because pricing metadata or usage cost was unavailable for model calls.`;
        }
        if (unpricedCalls > 0 && missingCalls > 0) {
          return `USD budget cap (${capLabel}) only accounts for priced calls: ${unpricedCalls} model call(s) lacked pricing metadata and ${missingCalls} lacked usage metadata.`;
        }
        if (unpricedCalls > 0) {
          return `USD budget cap (${capLabel}) only accounts for priced calls: ${unpricedCalls} model call(s) lacked pricing metadata.`;
        }
        if (missingCalls > 0) {
          return `USD budget cap (${capLabel}) could not be enforced exactly for ${missingCalls} model call(s) with missing usage metadata.`;
        }
        return null;
      };

      if (shouldStop()) {
        const stoppedStats = actor.getStats();
        return {
          ...stoppedStats,
          exhaustedSteps: false,
          exhaustedBudget: false,
          maxBudgetUsd: turnMaxBudgetUsd,
          budgetWarning: computeBudgetWarning(stoppedStats),
          stopped: true,
          finishedViaTool: false,
          latencyMs: 0,
          finalAnswer: "",
        };
      }

      const preTurnStats = actor.getStats();
      if (isBudgetExhausted(preTurnStats)) {
        const spentLabel = formatUsd(preTurnStats.estimatedCostUsd) || `$${preTurnStats.estimatedCostUsd}`;
        const capLabel = formatUsd(turnMaxBudgetUsd) || `$${turnMaxBudgetUsd}`;
        return {
          ...preTurnStats,
          exhaustedSteps: false,
          exhaustedBudget: true,
          maxBudgetUsd: turnMaxBudgetUsd,
          budgetWarning: computeBudgetWarning(preTurnStats),
          stopped: false,
          finishedViaTool: false,
          latencyMs: 0,
          finalAnswer: `USD budget cap reached (${spentLabel} / ${capLabel}) before starting this turn.`,
        };
      }

      const extraTurnSeedSpecs = filterConfinedSeedSpecs(turnOptions.seedFiles);
      const effectiveSeedSpecs =
        extraTurnSeedSpecs.length > 0 ? [...confinedSeedSpecs, ...extraTurnSeedSpecs] : confinedSeedSpecs;

      let activeSeededContext = { textBlocks: [], textEntries: [] };
      if (!initialSeedConsumed && extraTurnSeedSpecs.length === 0) {
        initialSeedConsumed = true;
        activeSeededContext = initialSeededContext;
      } else {
        initialSeedConsumed = true;
        if (effectiveSeedSpecs.length > 0) {
          activeSeededContext = await loadContextFiles(effectiveSeedSpecs, {
            cwd: workspaceRoot,
            supportsImage: false,
            supportsAudio: false,
          });
        }
      }

      const freshSeedBlocks = [];
      const entries = Array.isArray(activeSeededContext?.textEntries) ? activeSeededContext.textEntries : [];
      for (const entry of entries) {
        if (!entry?.key || !entry?.hash) continue;
        if (injectedSeedFiles.get(entry.key) === entry.hash) {
          continue;
        }
        injectedSeedFiles.set(entry.key, entry.hash);
        freshSeedBlocks.push(entry.blockText);
      }

      const sections = [];
      if (!injectedInitialContext) {
        injectedInitialContext = true;
        if (prelistedFiles.length > 0) {
          sections.push(
            `## Pre-Indexed Workspace Files (${prelistedFiles.length}${prelistedFiles.length >= 100 ? "+" : ""})\n` +
              prelistedFiles.join("\n"),
          );
        }
        if (freshSeedBlocks.length > 0) {
          sections.push(`## Pre-Loaded Seed Files\n\n${freshSeedBlocks.join("\n\n")}`);
        }
        sections.push(`## Task\n${String(userPrompt || "").trim()}`);
      } else {
        if (freshSeedBlocks.length > 0) {
          sections.push(`## Additional Seed Files\n\n${freshSeedBlocks.join("\n\n")}`);
        }
        sections.push(String(userPrompt || "").trim());
      }

      messages.push({ role: "user", content: sections.join("\n\n") });
      tracker.turnsExecuted++;

      let finalAnswer = "";
      let exhaustedSteps = true;
      let exhaustedBudget = false;
      let stopped = false;
      let finishedViaTool = false;
      let verifyAttempts = 0;

      for (let step = 1; step <= turnMaxSteps; step++) {
        if (shouldStop()) {
          stopped = true;
          exhaustedSteps = false;
          break;
        }
        if (isBudgetExhausted()) {
          exhaustedBudget = true;
          exhaustedSteps = false;
          break;
        }

        const compaction = compactMessagesIfNeeded(messages, {
          byteThreshold: maxContextBytes,
        });
        if (compaction.compactedCount > 0) {
          tracker.compactedToolOutputs += compaction.compactedCount;
        }

        let turn;
        try {
          turn = await raceWithSignal(
            invokeMagpieRaw({
              config: cfg,
              allowedModels,
              modelId: resolved.modelId,
              modelMeta: resolved.meta,
              messages,
              tools,
              reasoningEffort: params.reasoningEffort,
              serviceTier: params.serviceTier,
              maxTokens: params.maxTokens,
              endpoint: turnEndpoint,
              signal,
            }),
            signal,
          );
        } catch (err) {
          recordFailedTurnError(err);
          onProgress?.(actor.getStats());
          if (err?.name === "AbortError" || shouldStop()) {
            stopped = true;
            exhaustedSteps = false;
            break;
          }
          throw err;
        }

        if (turn.protocolUsed) {
          tracker.protocolsUsed.add(turn.protocolUsed);
        }
        tracker.usageAccumulator.recordCall(turn);
        syncUsageTotals();

        const postCallStats = actor.getStats();
        onProgress?.(postCallStats);

        if (shouldStop()) {
          stopped = true;
          exhaustedSteps = false;
          break;
        }

        if (isBudgetExhausted(postCallStats)) {
          exhaustedBudget = true;
          exhaustedSteps = false;
          if (!turn.toolCalls || turn.toolCalls.length === 0) {
            finalAnswer = turn.content || "";
            if (finalAnswer) {
              if (turn.assistantMessage && typeof turn.assistantMessage === "object") {
                messages.push({
                  ...turn.assistantMessage,
                  role: "assistant",
                  content: finalAnswer,
                });
              } else {
                messages.push({ role: "assistant", content: finalAnswer });
              }
            }
          } else if (typeof turn.content === "string" && turn.content.trim()) {
            finalAnswer = turn.content.trim();
          }
          break;
        }

        if (!turn.toolCalls || turn.toolCalls.length === 0) {
          if (
            !skipAutoVerify() &&
            shellPolicy.canRunCommand &&
            verifyCommand &&
            (tracker.dirtySinceVerify || verifyAttempts === 0) &&
            verifyAttempts < 2 &&
            step < turnMaxSteps
          ) {
            verifyAttempts++;
            const vRes = await actor.runVerification(null, signal);
            onProgress?.(actor.getStats());

            if (shouldStop()) {
              stopped = true;
              exhaustedSteps = false;
              break;
            }

            if (vRes && vRes.exitCode !== 0) {
              if (turn.assistantMessage && typeof turn.assistantMessage === "object") {
                messages.push({
                  ...turn.assistantMessage,
                  role: "assistant",
                  content: turn.content ?? turn.assistantMessage.content ?? "",
                });
              } else {
                messages.push({ role: "assistant", content: turn.content || "" });
              }
              messages.push({
                role: "user",
                content: [
                  `Automated verification failed (exit code ${vRes.exitCode}) for \`${verifyCommand}\`. Fix the issue and re-verify:`,
                  vRes.stdout ? `STDOUT:\n${vRes.stdout}` : null,
                  vRes.stderr ? `STDERR:\n${vRes.stderr}` : null,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              });
              continue;
            }
          }

          finalAnswer = turn.content || "(No text output returned by model.)";
          if (turn.assistantMessage && typeof turn.assistantMessage === "object") {
            messages.push({
              ...turn.assistantMessage,
              role: "assistant",
              content: finalAnswer,
            });
          } else {
            messages.push({ role: "assistant", content: finalAnswer });
          }
          exhaustedSteps = false;
          onProgress?.(actor.getStats());
          break;
        }

        // Preserve full serializable turn.assistantMessage verbatim (including _nativeResponsesItems,
        // _nativeAnthropicBlocks, reasoning_content, signatures, etc.) across multi-step tool turns!
        if (turn.assistantMessage && typeof turn.assistantMessage === "object") {
          messages.push({
            ...turn.assistantMessage,
            role: "assistant",
            tool_calls: turn.assistantMessage.tool_calls || turn.toolCalls,
          });
        } else {
          messages.push({
            role: "assistant",
            content: turn.content ?? null,
            tool_calls: turn.toolCalls,
          });
        }

        const parsedCalls = turn.toolCalls.map((tc, index) => {
          const fnName = tc.function?.name || "unknown";
          let parsedArgs = {};
          try {
            parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch (err) {
            parsedArgs = { __parseError: err.message };
          }
          return { index, tc, fnName, parsedArgs };
        });

        const resultsByIndex = new Array(parsedCalls.length);
        let stopTurnRequested = false;
        let toolFinalAnswer = "";

        const runOneCall = async (item) => {
          const { index, tc, fnName, parsedArgs } = item;
          let toolOutput;
          if (parsedArgs.__parseError) {
            toolOutput = `Error parsing JSON tool arguments: ${parsedArgs.__parseError}`;
          } else if (shouldStop()) {
            toolOutput = "Cancelled: swarm stopped.";
          } else {
            try {
              let handled = false;
              if (turnToolExecutor && extraToolNames.has(fnName)) {
                const customRes = await turnToolExecutor(fnName, parsedArgs, {
                  actor,
                  step,
                  maxSteps: turnMaxSteps,
                  tracker,
                  signal,
                });
                if (customRes !== undefined) {
                  handled = true;
                  if (typeof customRes === "string" || Array.isArray(customRes)) {
                    toolOutput = customRes;
                  } else if (customRes && typeof customRes === "object") {
                    toolOutput = Array.isArray(customRes.output) ? customRes.output : String(customRes.output ?? "");
                    if (customRes.stopTurn) {
                      stopTurnRequested = true;
                      if (typeof customRes.finalAnswer === "string" && customRes.finalAnswer.trim()) {
                        toolFinalAnswer = customRes.finalAnswer.trim();
                      }
                    }
                  } else {
                    toolOutput = String(customRes ?? "");
                  }
                }
              }

              if (!handled) {
                toolOutput = await executeAgentToolCall(
                  fnName,
                  parsedArgs,
                  workspaceRoot,
                  allowWrite,
                  allowShell,
                  tracker,
                  signal,
                  {
                    workspaceRules,
                    activatedGlobRules,
                    supportsImage,
                    shellPolicy,
                  },
                );
              }
            } catch (err) {
              toolOutput = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
            }
          }

          const normalizedContent = Array.isArray(toolOutput) ? toolOutput : String(toolOutput ?? "").slice(0, 24_000);

          let stepSummary = JSON.stringify(parsedArgs).slice(0, 140);
          if (typeof normalizedContent === "string") {
            if (normalizedContent.includes("Instant Syntax Diagnostic Failed")) {
              stepSummary += " -> [syntax FAILED]";
            } else if (normalizedContent.includes("[syntax OK]")) {
              stepSummary += " -> [syntax OK]";
            }
          } else if (Array.isArray(normalizedContent)) {
            stepSummary += ` -> [${normalizedContent.length - 1} image(s)]`;
          }

          resultsByIndex[index] = {
            id: tc.id,
            fnName,
            summary: stepSummary,
            content: normalizedContent,
          };
        };

        const readCalls = parsedCalls.filter(
          (c) => READ_ONLY_BUILTIN_TOOLS.has(c.fnName) && !extraToolNames.has(c.fnName),
        );
        const mutatingWorkspaceCalls = parsedCalls.filter(
          (c) => !READ_ONLY_BUILTIN_TOOLS.has(c.fnName) && !extraToolNames.has(c.fnName),
        );
        const customCalls = parsedCalls.filter((c) => extraToolNames.has(c.fnName));

        if (readCalls.length > 0) {
          await Promise.all(readCalls.map((c) => runOneCall(c)));
        }
        for (const c of mutatingWorkspaceCalls) {
          await runOneCall(c);
        }
        for (const c of customCalls) {
          await runOneCall(c);
        }

        for (const tr of resultsByIndex) {
          tracker.stepLogs.push({ step, tool: tr.fnName, summary: tr.summary });
          messages.push({
            role: "tool",
            tool_call_id: tr.id,
            content: tr.content,
          });
        }

        onProgress?.(actor.getStats());

        if (shouldStop()) {
          stopped = true;
          exhaustedSteps = false;
          break;
        }

        if (stopTurnRequested) {
          finalAnswer = toolFinalAnswer || "Task completed.";
          messages.push({ role: "assistant", content: finalAnswer });
          exhaustedSteps = false;
          finishedViaTool = true;
          break;
        }
      }

      if (!stopped && !exhaustedBudget && exhaustedSteps && !finalAnswer) {
        if (shouldStop()) {
          stopped = true;
        } else if (isBudgetExhausted()) {
          exhaustedBudget = true;
        } else {
          messages.push({
            role: "user",
            content: "Step budget reached. Summarize your findings and actions completed so far concisely.",
          });
          const wrapCompaction = compactMessagesIfNeeded(messages, {
            byteThreshold: maxContextBytes,
          });
          if (wrapCompaction.compactedCount > 0) {
            tracker.compactedToolOutputs += wrapCompaction.compactedCount;
          }
          try {
            const wrapTurn = await raceWithSignal(
              invokeMagpieRaw({
                config: cfg,
                allowedModels,
                modelId: resolved.modelId,
                modelMeta: resolved.meta,
                messages,
                reasoningEffort: params.reasoningEffort,
                serviceTier: params.serviceTier,
                endpoint: turnEndpoint,
                signal,
              }),
              signal,
            );
            if (wrapTurn.protocolUsed) {
              tracker.protocolsUsed.add(wrapTurn.protocolUsed);
            }
            tracker.usageAccumulator.recordCall(wrapTurn);
            syncUsageTotals();
            const postWrapStats = actor.getStats();
            onProgress?.(postWrapStats);
            if (shouldStop()) {
              stopped = true;
            }
            if (isBudgetExhausted(postWrapStats)) {
              exhaustedBudget = true;
            }
            if (!stopped) {
              finalAnswer = wrapTurn.content || "(Step limit reached.)";
              if (wrapTurn.assistantMessage && typeof wrapTurn.assistantMessage === "object") {
                messages.push({
                  ...wrapTurn.assistantMessage,
                  role: "assistant",
                  content: finalAnswer,
                });
              } else {
                messages.push({ role: "assistant", content: finalAnswer });
              }
            }
          } catch (err) {
            recordFailedTurnError(err);
            const postWrapErrStats = actor.getStats();
            onProgress?.(postWrapErrStats);
            if (err?.name === "AbortError" || shouldStop()) {
              stopped = true;
            } else {
              if (isBudgetExhausted(postWrapErrStats)) {
                exhaustedBudget = true;
              }
              finalAnswer = "(Step limit reached.)";
            }
          }
        }
      }

      const finalStats = actor.getStats();
      if (exhaustedBudget && !finalAnswer) {
        const spentLabel = formatUsd(finalStats.estimatedCostUsd) || `$${finalStats.estimatedCostUsd}`;
        const capLabel = formatUsd(turnMaxBudgetUsd) || `$${turnMaxBudgetUsd}`;
        finalAnswer = `USD budget cap reached (${spentLabel} / ${capLabel}). Stopped before starting another model call.`;
      }

      return {
        ...finalStats,
        exhaustedSteps,
        exhaustedBudget,
        maxBudgetUsd: turnMaxBudgetUsd,
        budgetWarning: computeBudgetWarning(finalStats),
        stopped,
        finishedViaTool,
        latencyMs: Date.now() - startedAt,
        finalAnswer,
      };
    },
  };

  return actor;
}

export async function runMagpieAgentTask(params = {}, env = process.env) {
  assertOptionalBoolean(params.allowWrite, "allowWrite");
  assertOptionalBoolean(params.allowShell, "allowShell");
  assertOptionalCommandList(params.allowedCommands, "allowedCommands");
  assertOptionalCommandList(params.deniedCommands, "deniedCommands");
  const validatedMaxBudgetUsd = assertOptionalMaxBudgetUsd(params.maxBudgetUsd, "maxBudgetUsd");
  const resumeRaw = typeof params.resumeAgentId === "string" ? params.resumeAgentId.trim() : "";
  const customAgentRaw = typeof params.agentId === "string" ? params.agentId.trim() : "";

  let priorSession = null;
  let agentId;
  let resumed = false;

  if (resumeRaw) {
    const safeResumeId = sanitizeAgentId(resumeRaw);
    priorSession = await loadSavedAgent(safeResumeId, env);
    if (!priorSession) {
      throw new Error(`Saved Magpie agent session "${safeResumeId}" was not found.`);
    }
    agentId = customAgentRaw ? sanitizeAgentId(customAgentRaw) : safeResumeId;
    resumed = true;
  } else {
    agentId = customAgentRaw ? sanitizeAgentId(customAgentRaw) : generateAgentId();
  }

  const actor = await createMagpieAgentActor(
    {
      ...params,
      priorSession,
    },
    env,
  );

  const res = await actor.runTurn(params.task, {
    maxSteps: params.maxSteps,
    maxBudgetUsd: validatedMaxBudgetUsd,
    endpoint: params.endpoint,
    signal: params.signal,
  });

  if (params.persistSession !== false) {
    const nowIso = new Date().toISOString();
    const maxAgentHistoryBytes =
      Number.isFinite(Number(params.maxHistoryBytes)) && Number(params.maxHistoryBytes) > 0
        ? Math.max(1024, Math.round(Number(params.maxHistoryBytes)))
        : actor.cfg.maxAgentHistoryBytes;
    const persistedPayload = {
      agentId,
      model: actor.resolvedModel,
      provider: actor.provider,
      endpoint: actor.endpoint,
      workspaceRoot: actor.workspaceRoot,
      allowWrite: actor.allowWrite,
      allowShell: actor.allowShell,
      allowedCommands: [...actor.allowedCommands],
      deniedCommands: [...actor.deniedCommands],
      inheritWorkspaceRules: actor.inheritWorkspaceRules,
      createdAt: priorSession?.createdAt || nowIso,
      updatedAt: nowIso,
      turnsExecuted: actor.tracker.turnsExecuted,
      totalStepsExecuted: (Number(priorSession?.totalStepsExecuted) || 0) + res.stepsExecuted,
      filesRead: res.filesRead,
      filesModified: res.filesModified,
      activatedGlobRules: res.activatedGlobRules,
      injectedSeedFiles: Object.fromEntries(actor.injectedSeedFiles),
      protocolsUsed: res.protocolsUsed,
      usage: res.usage,
      estimatedCostUsd: res.estimatedCostUsd ?? null,
      lastSummary: truncateUtf8Text(res.finalAnswer || "", 1200),
      messages: sanitizeMessagesForAgentStorage(actor.messages),
    };
    enforcePersistedHistoryBudget(persistedPayload, maxAgentHistoryBytes);

    const filePath = getAgentFilePath(agentId, env);
    await writeAgentJsonAtomic(filePath, persistedPayload);
    const fileName = path.basename(filePath);
    await agentIndex.upsert(path.dirname(filePath), fileName, extractAgentSummary(persistedPayload, fileName));
  }

  return {
    agentId,
    resumed,
    resolvedModel: res.resolvedModel,
    provider: res.provider,
    protocolsUsed: res.protocolsUsed,
    allowWrite: res.allowWrite,
    allowShell: res.allowShell,
    allowedCommands: res.allowedCommands,
    deniedCommands: res.deniedCommands,
    stepsExecuted: res.stepsExecuted,
    compactedToolOutputs: res.compactedToolOutputs,
    exhaustedSteps: res.exhaustedSteps,
    exhaustedBudget: Boolean(res.exhaustedBudget),
    maxBudgetUsd: res.maxBudgetUsd ?? null,
    budgetWarning: res.budgetWarning ?? null,
    filesRead: res.filesRead,
    filesModified: res.filesModified,
    staticRuleFiles: res.staticRuleFiles,
    activatedGlobRules: res.activatedGlobRules,
    commandsRun: res.commandsRun,
    verifyResult: res.verifyResult,
    stepLogs: res.stepLogs,
    totalPromptTokens: res.totalPromptTokens,
    totalCompletionTokens: res.totalCompletionTokens,
    usage: res.usage,
    estimatedCostUsd: res.estimatedCostUsd ?? null,
    latencyMs: res.latencyMs,
    finalAnswer: res.finalAnswer,
  };
}
