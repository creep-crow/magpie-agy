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

async function walkWorkspaceFiles(rootDir, currentDir, out, maxEntries = 200) {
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

function buildAgentToolSpecs(allowWrite) {
  const specs = [
    {
      type: "function",
      function: {
        name: "read_files_batch",
        description:
          "Read up to 6 workspace files or line slices concurrently in one call (e.g. ['src/a.ts:1-150', 'src/b.ts:20-90']). Prefer this over repeated single read_file calls.",
        parameters: {
          type: "object",
          properties: {
            specs: {
              type: "array",
              items: { type: "string" },
              description: "1-6 relative file paths with optional ':start-end' line ranges."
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
        description: "Read a single UTF-8 workspace file with 1-based line numbers (max 250 lines per call).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "File path relative to workspace root." },
            startLine: { type: "integer", description: "1-based start line (default 1)." },
            endLine: { type: "integer", description: "1-based inclusive end line (default startLine + 199)." }
          },
          required: ["path"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "search_text",
        description: "Search UTF-8 workspace files concurrently for a text substring or regular expression.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Substring or regex pattern to search for." },
            subDir: { type: "string", description: "Optional relative subdirectory to narrow search." },
            isRegex: { type: "boolean", description: "Treat query as regular expression (default false)." },
            caseSensitive: { type: "boolean", description: "Case-sensitive match (default false)." },
            maxMatches: { type: "integer", description: "Max matching lines to return (default 50, max 120)." }
          },
          required: ["query"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "list_files",
        description: "List workspace files under a subdirectory (note: top-level files are already pre-listed in your prompt).",
        parameters: {
          type: "object",
          properties: {
            subDir: { type: "string", description: "Relative subdirectory inside workspace (default '.')." },
            filter: { type: "string", description: "Optional case-insensitive filename/path substring filter." },
            maxEntries: { type: "integer", description: "Max files to list (1-300, default 120)." }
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
          name: "write_file",
          description: "Create or overwrite a UTF-8 file inside the workspace.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "Relative path inside workspace." },
              content: { type: "string", description: "Full UTF-8 file content." }
            },
            required: ["path", "content"]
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
              path: { type: "string", description: "Relative path inside workspace." },
              target: { type: "string", description: "Exact existing text to replace." },
              replacement: { type: "string", description: "Replacement text." },
              replaceAll: { type: "boolean", description: "Replace all occurrences instead of requiring unique match." }
            },
            required: ["path", "target", "replacement"]
          }
        }
      }
    );
  }

  return specs;
}

async function readSingleConfinedSlice(rawPath, startLineArg, endLineArg, workspaceRoot, tracker) {
  const filePath = resolveConfinedPath(rawPath, workspaceRoot, false);
  const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
  const raw = await fsp.readFile(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, Number(startLineArg) || 1);
  const end = Math.min(lines.length, Math.min(start + 249, Number(endLineArg) || start + 199));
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

async function executeAgentToolCall(name, args, workspaceRoot, allowWrite, tracker) {
  if (name === "read_files_batch") {
    const specs = Array.isArray(args.specs) ? args.specs.slice(0, 6) : [];
    if (specs.length === 0) return "Error: specs must be a non-empty array.";
    const parts = await Promise.all(
      specs.map(async (rawSpec) => {
        try {
          const parsed = parseFileSpec(rawSpec, workspaceRoot);
          return await readSingleConfinedSlice(
            parsed.filePath,
            parsed.startLine || 1,
            parsed.endLine || (parsed.startLine ? parsed.startLine + 199 : 200),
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

    // Read candidate files in parallel batches of 24 for faster search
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

  if (name === "write_file") {
    if (!allowWrite) return "Error: write_file is disabled because allowWrite=false.";
    const filePath = resolveConfinedPath(args.path, workspaceRoot, true);
    const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, String(args.content ?? ""), "utf8");
    tracker.filesModified.add(rel);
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
    return `Updated ${rel} successfully.`;
  }

  return `Error: unknown tool "${name}".`;
}

export async function runMagpieAgentTask(params = {}, env = process.env) {
  const cfg = resolveRuntimeConfig(params.configOverrides || {}, env);
  const workspaceRoot = canonicalizeExistingPath(params.workspaceRoot || process.cwd());
  const allowWrite = Boolean(params.allowWrite);
  const maxSteps = Math.max(1, Math.min(20, Number(params.maxSteps) || 8));

  // Preload model list, initial workspace file map (eliminates Turn-1 list_files!), and optional seedFiles concurrently
  const prelistedFiles = [];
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
    fetchMagpieModels({ config: cfg }),
    walkWorkspaceFiles(workspaceRoot, workspaceRoot, prelistedFiles, 90),
    confinedSeedSpecs.length > 0
      ? loadContextFiles(confinedSeedSpecs, { cwd: workspaceRoot, supportsImage: false, supportsAudio: false })
      : Promise.resolve({ textBlocks: [] })
  ]);

  const resolved = resolveModelSelection(params.model, allowedModels, cfg);
  if (resolved.meta && resolved.meta.tool_call === false) {
    throw new Error(`Model "${resolved.modelId}" does not advertise tool_call support.`);
  }

  const tools = buildAgentToolSpecs(allowWrite);
  const systemPrompt = [
    `You are a fast, autonomous coding & research sub-worker running on ${resolved.modelId} via Magpie Gateway.`,
    `Workspace root: ${workspaceRoot}`,
    "Latency rule: Batch multiple file reads in a single turn using read_files_batch (or emit multiple tool calls in one turn) instead of reading files one-by-one.",
    allowWrite
      ? "Mode: READ-WRITE. Read target lines first, apply minimal clean edits, and summarize modified files."
      : "Mode: READ-ONLY. Return a concise report with exact file paths and line numbers.",
    params.system ? String(params.system).trim() : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  const initialSections = [];
  if (prelistedFiles.length > 0) {
    initialSections.push(
      `## Pre-Indexed Workspace Files (${prelistedFiles.length}${prelistedFiles.length >= 90 ? "+" : ""})\n` +
        prelistedFiles.join("\n")
    );
  }
  if (seededContext.textBlocks.length > 0) {
    initialSections.push("## Pre-Loaded Seed Files\n\n" + seededContext.textBlocks.join("\n\n"));
  }
  initialSections.push("## Task\n" + String(params.task || "").trim());

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: initialSections.join("\n\n") }
  ];

  const tracker = {
    filesRead: new Set(),
    filesModified: new Set(),
    stepLogs: [],
    totalPromptTokens: 0,
    totalCompletionTokens: 0
  };

  const startedAt = Date.now();
  let finalAnswer = "";
  let exhaustedSteps = true;

  for (let step = 1; step <= maxSteps; step++) {
    const turn = await invokeMagpieRaw({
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
    });

    tracker.totalPromptTokens += Number(turn.usage?.prompt_tokens || 0);
    tracker.totalCompletionTokens += Number(turn.usage?.completion_tokens || 0);

    if (!turn.toolCalls || turn.toolCalls.length === 0) {
      finalAnswer = turn.content || "(No text output returned by model.)";
      exhaustedSteps = false;
      break;
    }

    messages.push({
      role: "assistant",
      content: turn.assistantMessage?.content ?? null,
      tool_calls: turn.toolCalls
    });

    // Execute ALL tool_calls emitted in this turn CONCURRENTLY!
    const toolResults = await Promise.all(
      turn.toolCalls.map(async (tc) => {
        const fnName = tc.function?.name || "unknown";
        let parsedArgs = {};
        try {
          parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch (err) {
          parsedArgs = { __parseError: err.message };
        }

        let toolOutput;
        if (parsedArgs.__parseError) {
          toolOutput = `Error parsing JSON tool arguments: ${parsedArgs.__parseError}`;
        } else {
          try {
            toolOutput = await executeAgentToolCall(fnName, parsedArgs, workspaceRoot, allowWrite, tracker);
          } catch (err) {
            toolOutput = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
          }
        }

        return {
          id: tc.id,
          fnName,
          summary: JSON.stringify(parsedArgs).slice(0, 140),
          content: String(toolOutput).slice(0, 24_000)
        };
      })
    );

    for (const tr of toolResults) {
      tracker.stepLogs.push({ step, tool: tr.fnName, summary: tr.summary });
      messages.push({
        role: "tool",
        tool_call_id: tr.id,
        content: tr.content
      });
    }
  }

  if (exhaustedSteps && !finalAnswer) {
    messages.push({
      role: "user",
      content: "Step budget reached. Summarize your findings and actions completed so far concisely."
    });
    const wrapTurn = await invokeMagpieRaw({
      config: cfg,
      allowedModels,
      modelId: resolved.modelId,
      modelMeta: resolved.meta,
      messages,
      reasoningEffort: params.reasoningEffort,
      serviceTier: params.serviceTier,
      endpoint: "chat"
    });
    finalAnswer = wrapTurn.content || "(Step limit reached.)";
  }

  return {
    resolvedModel: resolved.modelId,
    provider: resolved.meta?.owned_by || resolved.modelId.split("/")[0] || "unknown",
    allowWrite,
    stepsExecuted: tracker.stepLogs.length,
    exhaustedSteps,
    filesRead: Array.from(tracker.filesRead),
    filesModified: Array.from(tracker.filesModified),
    stepLogs: tracker.stepLogs,
    totalPromptTokens: tracker.totalPromptTokens,
    totalCompletionTokens: tracker.totalCompletionTokens,
    latencyMs: Date.now() - startedAt,
    finalAnswer
  };
}
