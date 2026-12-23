import fsp from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

export class CliUsageError extends Error {
  constructor(message, command = null) {
    super(message);
    this.name = "CliUsageError";
    this.exitCode = 2;
    this.command = command;
  }
}

function parseNonNegativeInt(raw, flagName) {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliUsageError(`Invalid value for ${flagName}: "${raw}". Expected a non-negative integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new CliUsageError(`Invalid value for ${flagName}: "${raw}". Expected a non-negative integer.`);
  }
  return value;
}

function parsePositiveInt(raw, flagName) {
  const trimmed = String(raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliUsageError(`Invalid value for ${flagName}: "${raw}". Expected a positive integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CliUsageError(`Invalid value for ${flagName}: "${raw}". Expected a positive integer (>= 1).`);
  }
  return value;
}

function parsePositiveNumber(raw, flagName) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new CliUsageError(`Invalid value for ${flagName}: "${raw}". Expected a positive USD number (e.g. 1.5).`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    throw new CliUsageError(`Invalid value for ${flagName}: "${raw}". Expected a positive USD number (> 0).`);
  }
  return value;
}

export const GLOBAL_OPTIONS = [
  {
    name: "json",
    type: "boolean",
    description: "Emit structured JSON output on stdout for scripts and CI pipelines.",
  },
  {
    name: "help",
    short: "h",
    type: "boolean",
    description: "Show usage help for this command and exit.",
  },
];

export const CLI_COMMANDS = [
  {
    name: "doctor",
    summary: "Check gateway connectivity, latency, and ToS guardrail status.",
    positionals: null,
    options: [],
  },
  {
    name: "models",
    summary: "List external models available on the Magpie gateway.",
    positionals: null,
    options: [
      {
        name: "provider",
        type: "string",
        placeholder: "<name>",
        description: "Filter models by upstream provider name.",
      },
      {
        name: "search",
        type: "string",
        placeholder: "<kw>",
        description: "Filter models by keyword in ID, display name, or provider.",
      },
      {
        name: "refresh",
        type: "boolean",
        description: "Bypass cache and force a live /v1/models fetch.",
      },
    ],
  },
  {
    name: "ask",
    summary: "Send a single prompt (with optional file slices or session) to a Magpie model.",
    positionals: {
      name: "<prompt>",
      multiple: true,
      optional: true,
      description: "Prompt text (optional when --prompt-file is used). Use -- before prompts starting with '-'.",
    },
    options: [
      {
        name: "model",
        short: "m",
        type: "string",
        placeholder: "<id>",
        description: "Target model ID or short alias.",
      },
      {
        name: "effort",
        short: "e",
        type: "string",
        placeholder: "<lvl>",
        description: "Explicit reasoning effort override (omit for model default).",
      },
      {
        name: "tier",
        type: "string",
        placeholder: "<priority|ultrafast>",
        description: "Explicit service tier override (omit for standard 1x tier).",
      },
      {
        name: "file",
        short: "f",
        type: "string",
        multiple: true,
        placeholder: "<path>",
        description: "Workspace file or slice (path:start-end); repeatable.",
      },
      {
        name: "cwd",
        type: "string",
        placeholder: "<dir>",
        description: "Base directory for resolving relative file paths.",
      },
      {
        name: "session",
        type: "string",
        placeholder: "<id>",
        description: "Multi-turn session ID to continue or create.",
      },
      {
        name: "out",
        type: "string",
        placeholder: "<path>",
        description: "Save full model response to a file path.",
      },
      {
        name: "prompt-file",
        type: "string",
        placeholder: "<path>",
        description: "Read the prompt text from a file.",
      },
    ],
  },
  {
    name: "council",
    summary: "Query multiple Magpie models in parallel over shared context.",
    positionals: {
      name: "<prompt>",
      multiple: true,
      optional: false,
      description: "Prompt text. Use -- before prompts starting with '-'.",
    },
    options: [
      {
        name: "models",
        short: "m",
        type: "string",
        placeholder: "<m1,m2,...>",
        description: "Comma-separated list of model IDs or aliases.",
      },
      {
        name: "effort",
        short: "e",
        type: "string",
        placeholder: "<lvl>",
        description: "Explicit reasoning effort override.",
      },
      {
        name: "tier",
        type: "string",
        placeholder: "<priority|ultrafast>",
        description: "Explicit service tier override.",
      },
      {
        name: "file",
        short: "f",
        type: "string",
        multiple: true,
        placeholder: "<path>",
        description: "Shared workspace file or slice; repeatable.",
      },
      {
        name: "cwd",
        type: "string",
        placeholder: "<dir>",
        description: "Base directory for resolving relative file paths.",
      },
    ],
  },
  {
    name: "agent",
    summary: "Run or resume an autonomous Magpie coding/research subagent.",
    positionals: {
      name: "<task>",
      multiple: true,
      optional: true,
      description: "Task instructions (optional when --prompt-file is used). Use -- before text starting with '-'.",
    },
    options: [
      {
        name: "resume",
        short: "r",
        type: "string",
        placeholder: "<agentId>",
        description: "Resume a previously saved subagent session.",
      },
      {
        name: "agent-id",
        type: "string",
        placeholder: "<id>",
        description: "Assign a custom persistent agentId.",
      },
      {
        name: "model",
        short: "m",
        type: "string",
        placeholder: "<id>",
        description: "Target model ID or short alias.",
      },
      {
        name: "endpoint",
        type: "string",
        placeholder: "<auto|chat|responses|messages>",
        description: "Wire protocol endpoint selection.",
      },
      {
        name: "cwd",
        type: "string",
        placeholder: "<dir>",
        description: "Workspace root directory for the agent.",
      },
      {
        name: "seed",
        type: "string",
        multiple: true,
        placeholder: "<path>",
        description: "Seed workspace file to preload into context; repeatable.",
      },
      {
        name: "write",
        type: "boolean",
        description: "Grant file write/edit permissions to the agent.",
      },
      {
        name: "shell",
        type: "boolean",
        description: "Grant shell command execution permissions to the agent.",
      },
      {
        name: "allow-cmd",
        type: "string",
        multiple: true,
        placeholder: "<prefix>",
        description: "Allow a shell command prefix for run_command (scoped policy); repeatable.",
      },
      {
        name: "deny-cmd",
        type: "string",
        multiple: true,
        placeholder: "<prefix>",
        description: "Deny a shell command prefix (longest-prefix precedence); repeatable.",
      },
      {
        name: "no-rules",
        type: "boolean",
        description: "Disable automatic inheritance of workspace AGENTS.md / GEMINI.md / .agents/rules.",
      },
      {
        name: "verify",
        type: "string",
        placeholder: "<cmd>",
        description: "Verification command to run for self-healing checks.",
      },
      {
        name: "max-steps",
        type: "string",
        placeholder: "<n>",
        validate: (v) => parsePositiveInt(v, "--max-steps"),
        description: "Maximum tool-calling steps per turn (positive integer).",
      },
      {
        name: "max-budget-usd",
        type: "string",
        placeholder: "<usd>",
        validate: (v) => parsePositiveNumber(v, "--max-budget-usd"),
        description: "Hard USD spend cap for this agent run (positive number).",
      },
      {
        name: "effort",
        short: "e",
        type: "string",
        placeholder: "<lvl>",
        description: "Explicit reasoning effort override.",
      },
      {
        name: "tier",
        type: "string",
        placeholder: "<priority|ultrafast>",
        description: "Explicit service tier override.",
      },
      {
        name: "prompt-file",
        type: "string",
        placeholder: "<path>",
        description: "Read the task prompt from a file.",
      },
    ],
  },
  {
    name: "agent-list",
    aliases: ["agents"],
    summary: "List saved resumable Magpie subagent sessions.",
    positionals: null,
    options: [],
  },
  {
    name: "swarm",
    summary: "Launch a multi-worker DAG swarm from a JSON spec file.",
    positionals: null,
    options: [
      {
        name: "spec",
        short: "s",
        type: "string",
        required: true,
        placeholder: "<swarm-spec.json>",
        description: "Path to the JSON swarm specification file.",
      },
      {
        name: "background",
        aliases: ["bg"],
        type: "boolean",
        description: "Start the swarm asynchronously in the background.",
      },
    ],
  },
  {
    name: "swarm-status",
    summary: "Inspect swarm status or read inter-worker board messages.",
    positionals: {
      name: "[swarmId]",
      multiple: false,
      optional: true,
      description: "Optional swarm ID (defaults to the most recent swarm).",
    },
    options: [
      {
        name: "id",
        aliases: ["swarm"],
        type: "string",
        placeholder: "<swarmId>",
        description: "Target swarm ID.",
      },
      {
        name: "board",
        type: "boolean",
        description: "Display board messages instead of swarm summary.",
      },
      {
        name: "since",
        type: "string",
        placeholder: "<seq>",
        validate: (v) => parseNonNegativeInt(v, "--since"),
        description: "Only show board messages with sequence number > seq.",
      },
    ],
  },
  {
    name: "swarm-send",
    summary: "Post an @mention message to a swarm board to guide or wake workers.",
    positionals: {
      name: "<text>",
      multiple: true,
      optional: true,
      description: "Message body (optional when --text is used). Use -- before text starting with '-'.",
    },
    options: [
      {
        name: "id",
        aliases: ["swarm"],
        type: "string",
        placeholder: "<swarmId>",
        description: "Target swarm ID.",
      },
      {
        name: "to",
        type: "string",
        placeholder: "<@target>",
        description: "Recipient mention(s) (default: @all).",
      },
      {
        name: "kind",
        type: "string",
        placeholder: "<message|fix_request|review|handoff|system>",
        description: "Message kind (default: message).",
      },
      {
        name: "text",
        type: "string",
        placeholder: "<text>",
        description: "Explicit message text.",
      },
    ],
  },
  {
    name: "swarm-retry",
    summary: "Retry failed workers in a live failed swarm without re-running completed workers.",
    positionals: {
      name: "[swarmId]",
      multiple: false,
      optional: true,
      description: "Optional swarm ID (defaults to the most recent swarm).",
    },
    options: [
      {
        name: "id",
        aliases: ["swarm"],
        type: "string",
        placeholder: "<swarmId>",
        description: "Target swarm ID.",
      },
      {
        name: "workers",
        aliases: ["worker"],
        type: "string",
        multiple: true,
        placeholder: "<name[,name...]>",
        description: "Optional failed worker name(s) to retry (repeatable or comma-separated).",
      },
      {
        name: "text",
        type: "string",
        placeholder: "<note>",
        description: "Optional board note to attach when retrying failed workers.",
      },
    ],
  },
  {
    name: "swarm-stop",
    summary: "Request cancellation of a running swarm.",
    positionals: {
      name: "[swarmId]",
      multiple: false,
      optional: true,
      description: "Optional swarm ID.",
    },
    options: [
      {
        name: "id",
        aliases: ["swarm"],
        type: "string",
        placeholder: "<swarmId>",
        description: "Target swarm ID.",
      },
      {
        name: "keep-worktrees",
        type: "boolean",
        description: "Preserve unmerged isolated git worktrees when stopping.",
      },
    ],
  },
  {
    name: "swarm-list",
    summary: "List persisted Magpie swarms.",
    positionals: null,
    options: [],
  },
  {
    name: "swarm-merge",
    summary: "Merge completed isolated git worktrees for a swarm with conflict checks.",
    positionals: {
      name: "[swarmId]",
      multiple: false,
      optional: true,
      description: "Optional swarm ID.",
    },
    options: [
      {
        name: "id",
        aliases: ["swarm"],
        type: "string",
        placeholder: "<swarmId>",
        description: "Target swarm ID.",
      },
    ],
  },
  {
    name: "config",
    summary: "Inspect or update gateway configuration and manage saved subagents.",
    positionals: null,
    options: [
      {
        name: "url",
        type: "string",
        placeholder: "<url>",
        description: "Persist a new Magpie gateway base URL.",
      },
      {
        name: "key",
        type: "string",
        placeholder: "<key>",
        description: "Persist a new Magpie gateway API key.",
      },
      {
        name: "default-model",
        type: "string",
        placeholder: "<id>",
        description: "Persist a new default external model ID.",
      },
      {
        name: "default-effort",
        type: "string",
        placeholder: "<lvl|default>",
        description: "Persist a default reasoning effort (or 'default' to clear).",
      },
      {
        name: "list-agents",
        type: "boolean",
        description: "List saved resumable subagent sessions.",
      },
      {
        name: "clear-agent",
        type: "string",
        placeholder: "<agentId>",
        description: "Delete a saved resumable subagent session.",
      },
    ],
  },
];

const COMMAND_MAP = new Map();
for (const def of CLI_COMMANDS) {
  COMMAND_MAP.set(def.name, def);
  for (const alias of def.aliases || []) {
    COMMAND_MAP.set(alias, def);
  }
}

export function getCommandDef(name) {
  return COMMAND_MAP.get(String(name || "").trim()) || null;
}

function formatOptionInline(opt) {
  const names = [`--${opt.name}`];
  if (opt.short) names.push(`-${opt.short}`);
  for (const alias of opt.aliases || []) {
    names.push(`--${alias}`);
  }
  const flagPart = names.length > 1 ? names[0] : names[0];
  const valuePart = opt.type === "string" ? ` ${opt.placeholder || "<value>"}` : "";
  const repeatable = opt.multiple ? "..." : "";
  return opt.required ? `${flagPart}${valuePart}${repeatable}` : `[${flagPart}${valuePart}]${repeatable}`;
}

function formatOptionDetailLabel(opt) {
  const parts = [`--${opt.name}`];
  if (opt.short) parts.push(`-${opt.short}`);
  for (const alias of opt.aliases || []) {
    parts.push(`--${alias}`);
  }
  const valuePart = opt.type === "string" ? ` ${opt.placeholder || "<value>"}` : "";
  return `${parts.join(", ")}${valuePart}`;
}

function formatCommandSynopsis(def) {
  const parts = [`node scripts/mcp-server.mjs --cli ${def.name}`];
  for (const opt of def.options) {
    parts.push(formatOptionInline(opt));
  }
  parts.push("[--json]");
  if (def.positionals) {
    parts.push(def.positionals.name);
  }
  return parts.join(" ");
}

export function renderTopLevelHelp(version) {
  const lines = [
    `magpie-bridge CLI v${version} (Magpie Swarm DAG + @mention board + MCP App UI + coding agent)`,
    "",
    "Usage:",
    "  node scripts/mcp-server.mjs --cli <command> [options] [-- <positionals...>]",
    "  node scripts/mcp-server.mjs --cli <command> --help",
    "",
    "Commands:",
  ];
  for (const def of CLI_COMMANDS) {
    lines.push(`  ${formatCommandSynopsis(def)}`);
  }
  lines.push("");
  lines.push("Global Options:");
  for (const opt of GLOBAL_OPTIONS) {
    const label = formatOptionDetailLabel(opt).padEnd(28);
    lines.push(`  ${label} ${opt.description}`);
  }
  lines.push("");
  lines.push("Notes:");
  lines.push("  Use `--` to stop option parsing when a prompt or message starts with `-`.");
  lines.push("");
  return lines.join("\n");
}

export function renderSubcommandHelp(def, version) {
  const lines = [
    `magpie-bridge CLI v${version} — ${def.name}`,
    "",
    def.summary,
    "",
    "Usage:",
    `  ${formatCommandSynopsis(def)}`,
  ];
  if (def.aliases?.length) {
    lines.push(`  Aliases: ${def.aliases.join(", ")}`);
  }
  if (def.positionals) {
    lines.push("");
    lines.push("Positionals:");
    lines.push(`  ${def.positionals.name.padEnd(28)} ${def.positionals.description}`);
  }
  lines.push("");
  lines.push("Options:");
  const allOptions = [...def.options, ...GLOBAL_OPTIONS];
  for (const opt of allOptions) {
    const label = formatOptionDetailLabel(opt).padEnd(32);
    const suffix = opt.multiple ? " (repeatable)" : opt.required ? " (required)" : "";
    lines.push(`  ${label} ${opt.description}${suffix}`);
  }
  lines.push("");
  return lines.join("\n");
}

function buildParseArgsConfig(def) {
  const options = {};
  for (const opt of [...def.options, ...GLOBAL_OPTIONS]) {
    const entry = { type: opt.type };
    if (opt.short) entry.short = opt.short;
    if (opt.multiple) entry.multiple = true;
    options[opt.name] = entry;
    for (const alias of opt.aliases || []) {
      const aliasEntry = { type: opt.type };
      if (opt.multiple) aliasEntry.multiple = true;
      options[alias] = aliasEntry;
    }
  }
  return options;
}

export function parseCliCommand(argv, version = "0.0.0") {
  const rawArgv = Array.isArray(argv) ? argv : [];
  const sub = rawArgv[0];

  if (!sub || sub === "--help" || sub === "-h") {
    return { kind: "help", command: "help", text: renderTopLevelHelp(version) };
  }

  if (sub === "help") {
    const target = rawArgv[1];
    if (!target || target === "--help" || target === "-h") {
      return { kind: "help", command: "help", text: renderTopLevelHelp(version) };
    }
    const targetDef = getCommandDef(target);
    if (!targetDef) {
      throw new CliUsageError(`Unknown CLI subcommand "${target}". Run with --cli help.`);
    }
    return { kind: "help", command: targetDef.name, text: renderSubcommandHelp(targetDef, version) };
  }

  const def = getCommandDef(sub);
  if (!def) {
    throw new CliUsageError(`Unknown CLI subcommand "${sub}". Run with --cli help.`);
  }

  const parseOptions = buildParseArgsConfig(def);
  let parsed;
  try {
    parsed = parseArgs({
      args: rawArgv.slice(1),
      options: parseOptions,
      allowPositionals: Boolean(def.positionals),
      strict: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliUsageError(
      `${msg}\nRun \`node scripts/mcp-server.mjs --cli ${def.name} --help\` for usage.`,
      def.name,
    );
  }

  if (parsed.values.help) {
    return { kind: "help", command: def.name, text: renderSubcommandHelp(def, version) };
  }

  if (def.positionals && !def.positionals.multiple && parsed.positionals.length > 1) {
    throw new CliUsageError(
      `Unexpected positional argument "${parsed.positionals[1]}" for --cli ${def.name}.\nRun \`node scripts/mcp-server.mjs --cli ${def.name} --help\` for usage.`,
      def.name,
    );
  }

  const resolved = {};
  for (const opt of [...def.options, ...GLOBAL_OPTIONS]) {
    if (opt.multiple) {
      const merged = [];
      if (Array.isArray(parsed.values[opt.name])) merged.push(...parsed.values[opt.name]);
      for (const alias of opt.aliases || []) {
        if (Array.isArray(parsed.values[alias])) merged.push(...parsed.values[alias]);
      }
      resolved[opt.name] = merged;
      continue;
    }

    let val = parsed.values[opt.name];
    for (const alias of opt.aliases || []) {
      const aliasVal = parsed.values[alias];
      if (opt.type === "boolean") {
        val = Boolean(val || aliasVal);
      } else if (val === undefined && aliasVal !== undefined) {
        val = aliasVal;
      }
    }

    if (opt.required) {
      if (val === undefined || (typeof val === "string" && !val.trim())) {
        throw new CliUsageError(
          `--${opt.name} ${opt.placeholder || "<value>"} is required for --cli ${def.name}.\nRun \`node scripts/mcp-server.mjs --cli ${def.name} --help\` for usage.`,
          def.name,
        );
      }
    }

    if (val !== undefined && typeof opt.validate === "function") {
      val = opt.validate(val);
    }

    resolved[opt.name] = val;
  }

  return {
    kind: "command",
    command: def.name,
    options: resolved,
    positionals: parsed.positionals,
    json: Boolean(resolved.json),
  };
}

async function resolveToolInvocation(parsed) {
  const { command, options: opts, positionals } = parsed;

  if (command === "doctor") {
    return { toolName: "magpie_config", toolArgs: { action: "doctor" } };
  }

  if (command === "models") {
    return {
      toolName: "magpie_list_models",
      toolArgs: {
        provider: opts.provider,
        search: opts.search,
        refresh: Boolean(opts.refresh),
      },
    };
  }

  if (command === "swarm") {
    const specContent = JSON.parse(await fsp.readFile(path.resolve(opts.spec), "utf8"));
    if (opts.background) specContent.background = true;
    return { toolName: "magpie_swarm", toolArgs: specContent };
  }

  if (command === "swarm-status") {
    return {
      toolName: "magpie_swarm_control",
      toolArgs: {
        action: opts.board ? "board" : "status",
        swarmId: opts.id ?? positionals[0],
        sinceSeq: opts.since,
      },
    };
  }

  if (command === "swarm-send") {
    const text = opts.text !== undefined ? opts.text : positionals.join(" ");
    return {
      toolName: "magpie_swarm_control",
      toolArgs: {
        action: "send",
        swarmId: opts.id,
        to: opts.to ?? "@all",
        kind: opts.kind ?? "message",
        text,
      },
    };
  }

  if (command === "swarm-retry") {
    const workerList = [];
    if (Array.isArray(opts.workers)) {
      for (const entry of opts.workers) {
        for (const part of String(entry || "").split(",")) {
          const clean = part.trim();
          if (clean) workerList.push(clean);
        }
      }
    }
    const toolArgs = {
      action: "retry",
      swarmId: opts.id ?? positionals[0],
    };
    if (workerList.length > 0) toolArgs.workers = workerList;
    if (opts.text !== undefined) toolArgs.text = opts.text;
    return {
      toolName: "magpie_swarm_control",
      toolArgs,
    };
  }

  if (command === "swarm-stop") {
    const toolArgs = {
      action: "stop",
      swarmId: opts.id ?? positionals[0],
    };
    if (opts["keep-worktrees"]) {
      toolArgs.cleanupWorktrees = false;
    }
    return {
      toolName: "magpie_swarm_control",
      toolArgs,
    };
  }

  if (command === "swarm-list") {
    return {
      toolName: "magpie_swarm_control",
      toolArgs: { action: "list" },
    };
  }

  if (command === "swarm-merge") {
    return {
      toolName: "magpie_swarm_control",
      toolArgs: {
        action: "merge",
        swarmId: opts.id ?? positionals[0],
      },
    };
  }

  if (command === "ask") {
    const promptText = opts["prompt-file"]
      ? await fsp.readFile(path.resolve(opts["prompt-file"]), "utf8")
      : positionals.join(" ");
    return {
      toolName: "magpie_ask",
      toolArgs: {
        model: opts.model,
        reasoningEffort: opts.effort,
        serviceTier: opts.tier,
        files: opts.file,
        cwd: opts.cwd,
        sessionId: opts.session,
        saveToFile: opts.out,
        prompt: promptText,
      },
    };
  }

  if (command === "council") {
    return {
      toolName: "magpie_council",
      toolArgs: {
        models: opts.models,
        reasoningEffort: opts.effort,
        serviceTier: opts.tier,
        files: opts.file,
        cwd: opts.cwd,
        prompt: positionals.join(" "),
      },
    };
  }

  if (command === "agent") {
    const resumeAgentId = opts.resume;
    const taskText = opts["prompt-file"]
      ? await fsp.readFile(path.resolve(opts["prompt-file"]), "utf8")
      : positionals.join(" ");
    return {
      toolName: "magpie_agent_task",
      toolArgs: {
        agentId: opts["agent-id"],
        resumeAgentId,
        model: opts.model,
        endpoint: opts.endpoint,
        inheritWorkspaceRules: opts["no-rules"] ? false : undefined,
        workspaceRoot: opts.cwd,
        seedFiles: opts.seed,
        allowWrite: opts.write ? true : resumeAgentId ? undefined : false,
        allowShell: opts.shell ? true : resumeAgentId ? undefined : false,
        allowedCommands: opts["allow-cmd"],
        deniedCommands: opts["deny-cmd"],
        verifyCommand: opts.verify,
        maxSteps: opts["max-steps"],
        maxBudgetUsd: opts["max-budget-usd"],
        reasoningEffort: opts.effort,
        serviceTier: opts.tier,
        task: taskText,
      },
    };
  }

  if (command === "agent-list") {
    return {
      toolName: "magpie_config",
      toolArgs: { action: "list_agents" },
    };
  }

  if (command === "config") {
    if (opts["clear-agent"]) {
      return {
        toolName: "magpie_config",
        toolArgs: {
          action: "clear_agent",
          agentId: opts["clear-agent"],
        },
      };
    }
    if (opts["list-agents"]) {
      return {
        toolName: "magpie_config",
        toolArgs: { action: "list_agents" },
      };
    }
    const hasMutation =
      opts.url !== undefined ||
      opts.key !== undefined ||
      opts["default-model"] !== undefined ||
      opts["default-effort"] !== undefined;
    return {
      toolName: "magpie_config",
      toolArgs: {
        action: hasMutation ? "update" : "status",
        baseUrl: opts.url,
        apiKey: opts.key,
        defaultModel: opts["default-model"],
        defaultReasoningEffort: opts["default-effort"],
      },
    };
  }

  throw new CliUsageError(`Unknown CLI subcommand "${command}". Run with --cli help.`);
}

export async function runCli(
  argv,
  { server, version = "0.0.0", extractToolText, stdout = process.stdout, stderr = process.stderr },
) {
  let parsed;
  try {
    parsed = parseCliCommand(argv, version);
  } catch (err) {
    if (err instanceof CliUsageError) {
      stderr.write(`Error: ${err.message}\n`);
      return 2;
    }
    throw err;
  }

  if (parsed.kind === "help") {
    stdout.write(parsed.text);
    return 0;
  }

  try {
    const { toolName, toolArgs } = await resolveToolInvocation(parsed);
    const result = await server.handleToolCall(toolName, toolArgs, { cliMode: true });
    const text = extractToolText(result);
    const failed = Boolean(result?.isError || result?.structuredContent?.ok === false);

    if (parsed.json) {
      const payload = {
        ok: !failed,
        command: parsed.command,
        data: result && typeof result === "object" && "structuredContent" in result ? result.structuredContent : null,
        text,
      };
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stdout.write(`${text}\n`);
    }

    return failed ? 1 : 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      stdout.write(`${JSON.stringify({ ok: false, command: parsed.command, error: message }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${message}\n`);
    }
    return 1;
  }
}
