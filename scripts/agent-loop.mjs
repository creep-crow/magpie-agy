import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveRuntimeConfig } from "./config.mjs";
import { loadContextFiles, parseFileSpec } from "./context-loader.mjs";
import {
  fetchMagpieModels,
  invokeMagpieRaw,
  resolveModelSelection
} from "./magpie-client.mjs";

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
const MAX_SHELL_OUTPUT_CHARS = 16_000;
const READ_ONLY_BUILTIN_TOOLS = new Set(["read_files_batch", "read_file", "search_text", "list_files"]);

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

function isSameOrInside(candidateAbs, rootAbs) {
  const ci = process.platform === "win32" || process.platform === "darwin";
  const c = ci ? candidateAbs.toLowerCase() : candidateAbs;
  const r = ci ? rootAbs.toLowerCase() : rootAbs;
  const rel = path.relative(r, c);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveConfinedPath(rawRelOrAbs, workspaceRoot, forWrite = false) {
  const raw = String(rawRelOrAbs || ".").trim();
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
  if (SENSITIVE_BASENAME_RE.test(base)) {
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

export function runBoundedShellCommand(command, cwd, timeoutSec = 60, signal = null) {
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
        stderr: "Command cancelled."
      });
      return;
    }

    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        })
      : spawn("sh", ["-lc", command], {
          cwd,
          stdio: ["ignore", "pipe", "pipe"]
        });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;

    const appendBounded = (prev, chunk) => {
      if (prev.length >= MAX_SHELL_OUTPUT_CHARS) return prev;
      const next = prev + chunk.toString("utf8");
      return next.length > MAX_SHELL_OUTPUT_CHARS
        ? next.slice(0, MAX_SHELL_OUTPUT_CHARS) + "\n... [output truncated]"
        : next;
    };

    child.stdout.on("data", (c) => {
      stdout = appendBounded(stdout, c);
    });
    child.stderr.on("data", (c) => {
      stderr = appendBounded(stderr, c);
    });

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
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
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    child.on("error", (err) => {
      cleanup();
      resolve({
        exitCode: -1,
        timedOut: false,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr: `${stderr}\nSpawn error: ${err.message}`.trim()
      });
    });

    child.on("close", (code) => {
      cleanup();
      resolve({
        exitCode: aborted ? 130 : timedOut ? 124 : (code ?? -1),
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });
}

export function buildAgentToolSpecs(allowWrite, allowShell, extraTools = []) {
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
              description: "1-8 relative file paths with optional ':start-end' line ranges."
            }
          },
          required: ["specs"]
        }
      }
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
            endLine: { type: "integer" }
          },
          required: ["path"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "search_text",
        description: "Search UTF-8 workspace files concurrently for a text substring or regex.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            subDir: { type: "string" },
            isRegex: { type: "boolean" },
            caseSensitive: { type: "boolean" },
            maxMatches: { type: "integer" }
          },
          required: ["query"]
        }
      }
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
            maxEntries: { type: "integer" }
          }
        }
      }
    }
  ];

  if (allowWrite) {
    specs.push(
      {
        type: "function",
        function: {
          name: "apply_edits",
          description:
            "Apply multiple exact target->replacement hunks to one file atomically in a single call. Prefer this over multiple edit_file calls.",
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
                    replaceAll: { type: "boolean" }
                  },
                  required: ["target", "replacement"]
                }
              }
            },
            required: ["path", "hunks"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "edit_file",
          description: "Replace an exact target snippet in an existing UTF-8 workspace file.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              target: { type: "string" },
              replacement: { type: "string" },
              replaceAll: { type: "boolean" }
            },
            required: ["path", "target", "replacement"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "write_file",
          description: "Create or overwrite a UTF-8 file inside the workspace.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: "string" }
            },
            required: ["path", "content"]
          }
        }
      }
    );
  }

  if (allowShell) {
    specs.push({
      type: "function",
      function: {
        name: "run_command",
        description:
          "Run a non-interactive build, lint, or test command inside the workspace root (e.g. 'npm test', 'node --check file.js', 'python -m pytest').",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command to execute inside workspaceRoot." },
            subDir: { type: "string", description: "Optional relative subdirectory inside workspaceRoot." },
            timeoutSec: { type: "integer", description: "Command timeout in seconds (default 60, max 180)." }
          },
          required: ["command"]
        }
      }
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

async function readSingleConfinedSlice(rawPath, startLineArg, endLineArg, workspaceRoot, tracker) {
  const filePath = resolveConfinedPath(rawPath, workspaceRoot, false);
  const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
  const raw = await fsp.readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, Number(startLineArg) || 1);
  const end = Math.min(lines.length, Math.min(start + 299, Number(endLineArg) || start + 249));
  tracker.filesRead.add(rel);
  if (start > lines.length) {
    return `File ${rel} has only ${lines.length} line(s).`;
  }
  const body = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}: ${line}`)
    .join("\n");
  return `File: ${rel} (showing lines ${start}-${end} of ${lines.length})\n${body}`;
}

async function executeAgentToolCall(name, args, workspaceRoot, allowWrite, allowShell, tracker, signal = null) {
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
            tracker
          );
        } catch (err) {
          return `Error reading "${rawSpec}": ${err.message}`;
        }
      })
    );
    return parts.join("\n\n---\n\n");
  }

  if (name === "read_file") {
    return readSingleConfinedSlice(args.path, args.startLine, args.endLine, workspaceRoot, tracker);
  }

  if (name === "list_files") {
    const targetDir = resolveConfinedPath(args.subDir || ".", workspaceRoot, false);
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
    const targetDir = resolveConfinedPath(args.subDir || ".", workspaceRoot, false);
    const maxMatches = Math.max(1, Math.min(120, Number(args.maxMatches) || 50));
    const files = [];
    await walkWorkspaceFiles(workspaceRoot, targetDir, files, 500);

    let matcher;
    if (args.isRegex) {
      matcher = new RegExp(query, args.caseSensitive ? "" : "i");
    } else {
      const needle = args.caseSensitive ? query : query.toLowerCase();
      matcher = {
        test: (line) => (args.caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle))
      };
    }

    const hits = [];
    for (let offset = 0; offset < files.length && hits.length < maxMatches; offset += 24) {
      const slice = files.slice(offset, offset + 24);
      const batchHits = await Promise.all(
        slice.map(async (rel) => {
          const abs = path.join(workspaceRoot, rel);
          try {
            const stat = await fsp.stat(abs);
            if (stat.size > 512 * 1024) return [];
            const text = await fsp.readFile(abs, "utf8");
            if (text.includes("\0")) return [];
            const local = [];
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (matcher.test(lines[i])) {
                local.push(`${rel}:${i + 1}: ${lines[i].slice(0, 220)}`);
                if (local.length >= 25) break;
              }
            }
            return local;
          } catch {
            return [];
          }
        })
      );
      for (const arr of batchHits) {
        for (const h of arr) {
          hits.push(h);
          if (hits.length >= maxMatches) break;
        }
        if (hits.length >= maxMatches) break;
      }
    }
    return hits.length > 0 ? hits.join("\n") : `No matches for "${query}".`;
  }

  if (name === "apply_edits") {
    if (!allowWrite) return "Error: apply_edits is disabled because allowWrite=false.";
    const filePath = resolveConfinedPath(args.path, workspaceRoot, true);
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
    await fsp.writeFile(filePath, content, "utf8");
    tracker.filesModified.add(rel);
    tracker.dirtySinceVerify = true;
    return `Applied ${hunks.length} edit hunk(s) to ${rel} atomically.`;
  }

  if (name === "write_file") {
    if (!allowWrite) return "Error: write_file is disabled because allowWrite=false.";
    const filePath = resolveConfinedPath(args.path, workspaceRoot, true);
    const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, String(args.content ?? ""), "utf8");
    tracker.filesModified.add(rel);
    tracker.dirtySinceVerify = true;
    return `Wrote ${Buffer.byteLength(String(args.content ?? ""), "utf8")} bytes to ${rel}.`;
  }

  if (name === "edit_file") {
    if (!allowWrite) return "Error: edit_file is disabled because allowWrite=false.";
    const filePath = resolveConfinedPath(args.path, workspaceRoot, true);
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
    await fsp.writeFile(filePath, updated, "utf8");
    tracker.filesModified.add(rel);
    tracker.dirtySinceVerify = true;
    return `Updated ${rel} successfully.`;
  }

  if (name === "run_command") {
    if (!allowShell) return "Error: run_command is disabled because allowShell=false.";
    const cmd = String(args.command || "").trim();
    if (!cmd) return "Error: command must not be empty.";
    const execCwd = args.subDir
      ? resolveConfinedPath(args.subDir, workspaceRoot, false)
      : workspaceRoot;
    const res = await runBoundedShellCommand(cmd, execCwd, args.timeoutSec || 60, signal);
    tracker.commandsRun.push({ command: cmd, exitCode: res.exitCode, durationMs: res.durationMs });
    return [
      `Command: ${cmd}`,
      `Exit code: ${res.exitCode}${res.timedOut ? " (TIMED OUT)" : ""}${res.aborted ? " (CANCELLED)" : ""} (${(res.durationMs / 1000).toFixed(2)}s)`,
      res.stdout ? `STDOUT:\n${res.stdout}` : null,
      res.stderr ? `STDERR:\n${res.stderr}` : null
    ]
      .filter(Boolean)
      .join("\n");
  }

  return `Error: unknown tool "${name}".`;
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
      }
    );
  });
}

/**
 * Creates a reusable multi-turn Magpie agent actor whose `messages[]` array and tracker
 * persist across wakeups (keeping upstream prompt caches hot), with optional extraTools
 * and toolExecutor hooks for swarm board/workflow integration.
 */
export async function createMagpieAgentActor(params = {}, env = process.env) {
  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);
  const workspaceRoot = canonicalizeExistingPath(params.workspaceRoot || process.cwd());
  const allowWrite = Boolean(params.allowWrite);
  const allowShell = Boolean(params.allowShell);
  const verifyCommand = typeof params.verifyCommand === "string" ? params.verifyCommand.trim() : "";
  const defaultMaxSteps = Math.max(1, Math.min(30, Number(params.maxSteps) || 12));
  const extraTools = Array.isArray(params.extraTools) ? params.extraTools : [];
  const toolExecutor = typeof params.toolExecutor === "function" ? params.toolExecutor : null;
  const extraToolNames = new Set(
    extraTools
      .map((t) => t?.function?.name || t?.name)
      .filter((n) => typeof n === "string" && n.length > 0)
  );

  const prelistedFiles = Array.isArray(params.prelistedFiles) ? [...params.prelistedFiles] : [];
  const shouldWalk = prelistedFiles.length === 0;

  const confinedSeedSpecs = Array.isArray(params.seedFiles)
    ? params.seedFiles.filter((spec) => {
        try {
          const parsed = parseFileSpec(spec, workspaceRoot);
          resolveConfinedPath(parsed.filePath, workspaceRoot, false);
          return true;
        } catch {
          return false;
        }
      })
    : [];

  const [{ allowedModels }, , seededContext] = await Promise.all([
    params.preloadedModels
      ? Promise.resolve({ allowedModels: params.preloadedModels })
      : fetchMagpieModels({ config: cfg }),
    shouldWalk ? walkWorkspaceFiles(workspaceRoot, workspaceRoot, prelistedFiles, 100) : Promise.resolve(),
    confinedSeedSpecs.length > 0
      ? loadContextFiles(confinedSeedSpecs, { cwd: workspaceRoot, supportsImage: false, supportsAudio: false })
      : Promise.resolve({ textBlocks: [] })
  ]);

  const resolved = resolveModelSelection(params.model, allowedModels, cfg);
  if (resolved.meta && resolved.meta.tool_call === false) {
    throw new Error(`Model "${resolved.modelId}" does not advertise tool_call support.`);
  }

  const tools = buildAgentToolSpecs(allowWrite, allowShell, extraTools);
  const systemPrompt = [
    `You are an autonomous coding & engineering agent running directly on ${resolved.modelId} via Magpie Gateway.`,
    `Workspace root: ${workspaceRoot}`,
    "Efficiency rules: Batch multiple reads via read_files_batch (or emit parallel tool calls in one turn); use apply_edits for multi-hunk changes in one file.",
    allowWrite
      ? "Mode: READ-WRITE. Read exact target lines before editing, make clean minimal edits, and verify your changes."
      : "Mode: READ-ONLY. Return a concise report with exact file paths and line numbers.",
    allowShell ? "Shell verification enabled via run_command (confined to workspaceRoot)." : "",
    params.system ? String(params.system).trim() : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  const messages = [{ role: "system", content: systemPrompt }];

  const tracker = {
    filesRead: new Set(),
    filesModified: new Set(),
    commandsRun: [],
    stepLogs: [],
    dirtySinceVerify: false,
    verifyResult: null,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    turnsExecuted: 0
  };

  let injectedInitialContext = false;

  const actor = {
    cfg,
    allowedModels,
    resolvedModel: resolved.modelId,
    provider: resolved.meta?.owned_by || resolved.modelId.split("/")[0] || "unknown",
    modelMeta: resolved.meta,
    workspaceRoot,
    allowWrite,
    allowShell,
    verifyCommand,
    tools,
    messages,
    tracker,

    getStats() {
      return {
        resolvedModel: resolved.modelId,
        provider: resolved.meta?.owned_by || resolved.modelId.split("/")[0] || "unknown",
        allowWrite,
        allowShell,
        stepsExecuted: tracker.stepLogs.length,
        filesRead: Array.from(tracker.filesRead),
        filesModified: Array.from(tracker.filesModified),
        commandsRun: [...tracker.commandsRun],
        verifyResult: tracker.verifyResult,
        stepLogs: [...tracker.stepLogs],
        totalPromptTokens: tracker.totalPromptTokens,
        totalCompletionTokens: tracker.totalCompletionTokens
      };
    },

    async runVerification(customCommand = null, signal = null) {
      const cmd = typeof customCommand === "string" && customCommand.trim()
        ? customCommand.trim()
        : verifyCommand;
      if (!cmd) return null;
      const vRes = await runBoundedShellCommand(cmd, workspaceRoot, 90, signal);
      tracker.verifyResult = { command: cmd, ...vRes };
      tracker.commandsRun.push({ command: cmd, exitCode: vRes.exitCode, durationMs: vRes.durationMs });
      tracker.dirtySinceVerify = false;
      return tracker.verifyResult;
    },

    async runTurn(userPrompt, turnOptions = {}) {
      const startedAt = Date.now();
      const signal = turnOptions.signal || params.signal || null;
      const shouldStop = () => Boolean(signal?.aborted || turnOptions.shouldStop?.());
      const turnMaxSteps = Math.max(1, Math.min(30, Number(turnOptions.maxSteps) || defaultMaxSteps));
      const turnToolExecutor =
        typeof turnOptions.toolExecutor === "function" ? turnOptions.toolExecutor : toolExecutor;
      const skipAutoVerify =
        typeof turnOptions.skipAutoVerify === "function"
          ? turnOptions.skipAutoVerify
          : () => Boolean(turnOptions.skipAutoVerify);
      const onProgress = typeof turnOptions.onProgress === "function" ? turnOptions.onProgress : null;

      if (shouldStop()) {
        return {
          ...actor.getStats(),
          exhaustedSteps: false,
          stopped: true,
          finishedViaTool: false,
          latencyMs: 0,
          finalAnswer: ""
        };
      }

      const sections = [];
      if (!injectedInitialContext) {
        injectedInitialContext = true;
        if (prelistedFiles.length > 0) {
          sections.push(
            `## Pre-Indexed Workspace Files (${prelistedFiles.length}${prelistedFiles.length >= 100 ? "+" : ""})\n` +
              prelistedFiles.join("\n")
          );
        }
        if (seededContext.textBlocks.length > 0) {
          sections.push("## Pre-Loaded Seed Files\n\n" + seededContext.textBlocks.join("\n\n"));
        }
        sections.push("## Task\n" + String(userPrompt || "").trim());
      } else {
        sections.push(String(userPrompt || "").trim());
      }

      messages.push({ role: "user", content: sections.join("\n\n") });
      tracker.turnsExecuted++;

      let finalAnswer = "";
      let exhaustedSteps = true;
      let stopped = false;
      let finishedViaTool = false;
      let verifyAttempts = 0;

      for (let step = 1; step <= turnMaxSteps; step++) {
        if (shouldStop()) {
          stopped = true;
          exhaustedSteps = false;
          break;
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
              endpoint: "chat"
            }),
            signal
          );
        } catch (err) {
          if (err?.name === "AbortError" || shouldStop()) {
            stopped = true;
            exhaustedSteps = false;
            break;
          }
          throw err;
        }

        tracker.totalPromptTokens += Number(turn.usage?.prompt_tokens || 0);
        tracker.totalCompletionTokens += Number(turn.usage?.completion_tokens || 0);

        if (shouldStop()) {
          stopped = true;
          exhaustedSteps = false;
          break;
        }

        if (!turn.toolCalls || turn.toolCalls.length === 0) {
          // Auto-run verifyCommand once edits were made and give the model a self-heal turn on failure
          if (
            !skipAutoVerify() &&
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
              messages.push({ role: "assistant", content: turn.content || "" });
              messages.push({
                role: "user",
                content: [
                  `Automated verification failed (exit code ${vRes.exitCode}) for \`${verifyCommand}\`. Fix the issue and re-verify:`,
                  vRes.stdout ? `STDOUT:\n${vRes.stdout}` : null,
                  vRes.stderr ? `STDERR:\n${vRes.stderr}` : null
                ]
                  .filter(Boolean)
                  .join("\n\n")
              });
              continue;
            }
          }

          finalAnswer = turn.content || "(No text output returned by model.)";
          messages.push({ role: "assistant", content: finalAnswer });
          exhaustedSteps = false;
          onProgress?.(actor.getStats());
          break;
        }

        messages.push({
          role: "assistant",
          content: turn.assistantMessage?.content ?? null,
          tool_calls: turn.toolCalls
        });

        // Parse tool calls preserving original indices so tool_call_id response order matches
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
                  signal
                });
                if (customRes !== undefined) {
                  handled = true;
                  if (typeof customRes === "string") {
                    toolOutput = customRes;
                  } else if (customRes && typeof customRes === "object") {
                    toolOutput = String(customRes.output ?? "");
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
                  signal
                );
              }
            } catch (err) {
              toolOutput = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
            }
          }

          resultsByIndex[index] = {
            id: tc.id,
            fnName,
            summary: JSON.stringify(parsedArgs).slice(0, 140),
            content: String(toolOutput ?? "").slice(0, 24_000)
          };
        };

        // Run read-only workspace tools in parallel, then mutating workspace tools sequentially,
        // then custom/extra lifecycle tools (e.g. board_post, finish_task) sequentially so writes
        // always complete before board notifications and verifyCommand checks!
        const readCalls = parsedCalls.filter(
          (c) => READ_ONLY_BUILTIN_TOOLS.has(c.fnName) && !extraToolNames.has(c.fnName)
        );
        const mutatingWorkspaceCalls = parsedCalls.filter(
          (c) => !READ_ONLY_BUILTIN_TOOLS.has(c.fnName) && !extraToolNames.has(c.fnName)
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
            content: tr.content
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
          // Close the tool turn cleanly with an assistant text message so future wakeup
          // user messages maintain strict role alternation across OpenAI/Claude/Gemini proxies.
          messages.push({ role: "assistant", content: finalAnswer });
          exhaustedSteps = false;
          finishedViaTool = true;
          break;
        }
      }

      if (!stopped && exhaustedSteps && !finalAnswer) {
        messages.push({
          role: "user",
          content: "Step budget reached. Summarize your findings and actions completed so far concisely."
        });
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
              endpoint: "chat"
            }),
            signal
          );
          tracker.totalPromptTokens += Number(wrapTurn.usage?.prompt_tokens || 0);
          tracker.totalCompletionTokens += Number(wrapTurn.usage?.completion_tokens || 0);
          finalAnswer = wrapTurn.content || "(Step limit reached.)";
          messages.push({ role: "assistant", content: finalAnswer });
        } catch (err) {
          if (err?.name === "AbortError" || shouldStop()) {
            stopped = true;
          } else {
            finalAnswer = "(Step limit reached.)";
          }
        }
        onProgress?.(actor.getStats());
      }

      return {
        ...actor.getStats(),
        exhaustedSteps,
        stopped,
        finishedViaTool,
        latencyMs: Date.now() - startedAt,
        finalAnswer
      };
    }
  };

  return actor;
}

export async function runMagpieAgentTask(params = {}, env = process.env) {
  const actor = await createMagpieAgentActor(params, env);
  const res = await actor.runTurn(params.task, {
    maxSteps: params.maxSteps,
    signal: params.signal
  });

  return {
    resolvedModel: res.resolvedModel,
    provider: res.provider,
    allowWrite: res.allowWrite,
    allowShell: res.allowShell,
    stepsExecuted: res.stepsExecuted,
    exhaustedSteps: res.exhaustedSteps,
    filesRead: res.filesRead,
    filesModified: res.filesModified,
    commandsRun: res.commandsRun,
    verifyResult: res.verifyResult,
    stepLogs: res.stepLogs,
    totalPromptTokens: res.totalPromptTokens,
    totalCompletionTokens: res.totalCompletionTokens,
    latencyMs: res.latencyMs,
    finalAnswer: res.finalAnswer
  };
}
