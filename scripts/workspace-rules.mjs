import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_MAX_FILE_BYTES = 24 * 1024; // 24 KiB per rule file
const DEFAULT_MAX_TOTAL_STATIC_BYTES = 48 * 1024; // 48 KiB total static rules
const SENSITIVE_BASENAME_RE = /^\.env(?:\..+)?$/i;
const RULE_DIR_CANDIDATES = [
  ".agents/rules",
  ".agent/rules",
  "_agents/rules",
  "_agent/rules"
];
const ROOT_RULE_FILENAMES = ["GEMINI.md", "AGENTS.md"];
const VALID_TRIGGERS = new Set(["always_on", "glob", "model_decision", "manual"]);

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

function normalizeRealKey(realPath) {
  return process.platform === "win32" || process.platform === "darwin"
    ? realPath.toLowerCase()
    : realPath;
}

function isSameOrInside(candidateAbs, rootAbs) {
  const ci = process.platform === "win32" || process.platform === "darwin";
  const c = ci ? candidateAbs.toLowerCase() : candidateAbs;
  const r = ci ? rootAbs.toLowerCase() : rootAbs;
  const rel = path.relative(r, c);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizePosixRelPath(rawPath, workspaceRoot = null) {
  let cleaned = String(rawPath || "").trim();
  if (!cleaned) return "";

  // Strip optional line specifiers (:10-20 or #L10-L20) if passed from file specs
  const hashIdx = cleaned.indexOf("#L");
  if (hashIdx > 0) cleaned = cleaned.slice(0, hashIdx);
  const colonMatch = /^(.+?):(\d+)(?:-\d+)?$/.exec(cleaned);
  if (colonMatch && colonMatch[1].length > 1) {
    cleaned = colonMatch[1];
  }

  if (workspaceRoot && path.isAbsolute(cleaned)) {
    const absWorkspace = path.resolve(workspaceRoot);
    const absTarget = path.resolve(cleaned);
    if (isSameOrInside(absTarget, absWorkspace)) {
      cleaned = path.relative(absWorkspace, absTarget);
    }
  }

  return cleaned
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function stripSurroundingQuotes(raw) {
  const s = String(raw || "").trim();
  if (s.length >= 2) {
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

/**
 * Splits a comma-separated glob list while preserving commas inside `{a,b}` brace groups
 * and quoted segments.
 */
export function splitGlobPatterns(rawGlobs) {
  if (Array.isArray(rawGlobs)) {
    const out = [];
    for (const entry of rawGlobs) {
      out.push(...splitGlobPatterns(entry));
    }
    return out;
  }

  const text = stripSurroundingQuotes(rawGlobs);
  if (!text) return [];

  // Handle inline YAML array syntax: ["**/*.ts", "src/**/*.py"]
  if (text.startsWith("[") && text.endsWith("]")) {
    return splitGlobPatterns(text.slice(1, -1));
  }

  const parts = [];
  let current = "";
  let braceDepth = 0;
  let quoteChar = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoteChar) {
      if (ch === "\\" && i + 1 < text.length) {
        current += ch + text[++i];
        continue;
      }
      if (ch === quoteChar) {
        quoteChar = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      current += ch;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth--;
      current += ch;
      continue;
    }
    if (ch === "," && braceDepth === 0) {
      const trimmed = stripSurroundingQuotes(current);
      if (trimmed) parts.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }

  const tail = stripSurroundingQuotes(current);
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Expands `{a,b}` brace groups (including nested or sequential groups) up to 64 variants.
 */
function expandBraces(pattern, maxVariants = 64) {
  let openIdx = -1;
  let depth = 0;
  let closeIdx = -1;
  const topCommas = [];

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) openIdx = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    } else if (ch === "," && depth === 1) {
      topCommas.push(i);
    }
  }

  if (openIdx === -1 || closeIdx === -1 || topCommas.length === 0) {
    return [pattern];
  }

  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const inner = pattern.slice(openIdx + 1, closeIdx);

  const options = [];
  let start = 0;
  let innerDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "{") innerDepth++;
    else if (ch === "}") innerDepth--;
    else if (ch === "," && innerDepth === 0) {
      options.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  options.push(inner.slice(start));

  const expanded = [];
  for (const opt of options) {
    const combined = `${prefix}${opt}${suffix}`;
    for (const sub of expandBraces(combined, maxVariants)) {
      expanded.push(sub);
      if (expanded.length >= maxVariants) return expanded;
    }
  }
  return expanded;
}

function escapeRegexChar(ch) {
  return /[.+^$()|\\{}]/.test(ch) ? `\\${ch}` : ch;
}

function singleBraceFreeGlobToRegexSource(rawGlob, options = {}) {
  let pat = String(rawGlob || "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");

  if (!pat) return null;
  if (pat === "**") return "^.*$";

  if (options.matchBasename && !pat.includes("/")) {
    pat = `**/${pat}`;
  }

  let regex = "^";
  let i = 0;

  while (i < pat.length) {
    // Leading `**/` matches zero or more leading directories (including root files!)
    if (i === 0 && pat.startsWith("**/")) {
      regex += "(?:.+/)?";
      i += 3;
      continue;
    }

    // Middle `/**/` matches `/` or `/any/nested/dirs/`
    if (pat.startsWith("/**/", i)) {
      regex += "(?:/.+/|/)";
      i += 4;
      continue;
    }

    // Trailing `/**` matches everything inside the directory
    if (pat.slice(i) === "/**") {
      regex += "(?:/.*)?";
      i += 3;
      continue;
    }

    const ch = pat[i];

    if (ch === "\\") {
      if (i + 1 < pat.length) {
        regex += escapeRegexChar(pat[i + 1]);
        i += 2;
      } else {
        regex += "\\\\";
        i++;
      }
      continue;
    }

    if (ch === "*") {
      if (pat[i + 1] === "*") {
        regex += ".*";
        i += 2;
      } else {
        regex += "[^/]*";
        i++;
      }
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      i++;
      continue;
    }

    if (ch === "[") {
      const closeBracket = pat.indexOf("]", i + 1);
      if (closeBracket > i + 1) {
        let cls = pat.slice(i + 1, closeBracket);
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
        cls = cls.replace(/\\/g, "\\\\");
        regex += `[${cls}]`;
        i = closeBracket + 1;
        continue;
      }
      regex += "\\[";
      i++;
      continue;
    }

    regex += escapeRegexChar(ch);
    i++;
  }

  regex += "$";
  return regex;
}

/**
 * Compiles an array or comma-separated string of glob patterns into a fast `(relPath) => boolean` predicate.
 */
export function compileGlobMatcher(globs, options = {}) {
  const patterns = splitGlobPatterns(globs);
  const regexes = [];
  const flags = options.caseInsensitive ? "i" : "";

  for (const rawPat of patterns) {
    for (const expanded of expandBraces(rawPat)) {
      const src = singleBraceFreeGlobToRegexSource(expanded, options);
      if (src) {
        regexes.push(new RegExp(src, flags));
      }
    }
  }

  return function matchesGlob(targetRelPath) {
    const normalized = normalizePosixRelPath(targetRelPath);
    if (!normalized || regexes.length === 0) return false;
    for (const re of regexes) {
      if (re.test(normalized)) return true;
    }
    return false;
  };
}

/**
 * Parses optional YAML frontmatter (`trigger`, `globs`, `description`) from a Markdown rule file.
 * Files without valid YAML frontmatter default to `trigger: "always_on"`.
 */
export function parseRuleFrontmatter(rawMarkdown) {
  const cleanText = String(rawMarkdown || "").replace(/^\uFEFF/, "");
  const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(cleanText);

  if (!fmMatch) {
    return {
      hasFrontmatter: false,
      trigger: "always_on",
      globs: [],
      description: "",
      body: cleanText.trim()
    };
  }

  const yamlBlock = fmMatch[1];
  const restBody = cleanText.slice(fmMatch[0].length);
  const lines = yamlBlock.split(/\r?\n/);

  const fields = Object.create(null);
  let activeKey = null;
  let sawKeyValue = false;
  let invalidYamlShape = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (/^-\s+/.test(trimmed) && activeKey) {
      const itemVal = stripSurroundingQuotes(trimmed.replace(/^-\s+/, ""));
      if (!Array.isArray(fields[activeKey])) {
        fields[activeKey] = fields[activeKey] ? [fields[activeKey]] : [];
      }
      if (itemVal) fields[activeKey].push(itemVal);
      continue;
    }

    const kvMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(rawLine);
    if (!kvMatch) {
      // Continuation line for folded/literal block scalar (`>-`, `|`, etc.)
      if (activeKey && /^\s+/.test(rawLine)) {
        const prev = typeof fields[activeKey] === "string" ? fields[activeKey] : "";
        fields[activeKey] = prev ? `${prev} ${trimmed}` : trimmed;
        continue;
      }
      invalidYamlShape = true;
      break;
    }

    sawKeyValue = true;
    const key = kvMatch[1].toLowerCase();
    const rawVal = kvMatch[2].trim();
    activeKey = key;

    if (rawVal === "" || rawVal === "|" || rawVal === "|-" || rawVal === ">" || rawVal === ">-") {
      fields[key] = "";
    } else {
      fields[key] = stripSurroundingQuotes(rawVal);
    }
  }

  // Guard against Markdown files that begin with a `---` horizontal rule instead of YAML frontmatter
  if (invalidYamlShape || (!sawKeyValue && yamlBlock.trim().length > 0)) {
    return {
      hasFrontmatter: false,
      trigger: "always_on",
      globs: [],
      description: "",
      body: cleanText.trim()
    };
  }

  const rawGlobs = fields.globs ?? fields.glob ?? "";
  const globs = splitGlobPatterns(rawGlobs);
  const description = typeof fields.description === "string" ? fields.description.trim() : "";

  let rawTrigger = typeof fields.trigger === "string" ? fields.trigger.trim().toLowerCase() : "";
  if (rawTrigger === "always" || rawTrigger === "always-on") rawTrigger = "always_on";
  if (rawTrigger === "model-decision") rawTrigger = "model_decision";

  let trigger;
  if (VALID_TRIGGERS.has(rawTrigger)) {
    trigger = rawTrigger;
  } else if (!rawTrigger && globs.length > 0) {
    trigger = "glob";
  } else if (fields.alwaysapply === "true") {
    trigger = "always_on";
  } else {
    trigger = "always_on";
  }

  return {
    hasFrontmatter: true,
    trigger,
    globs,
    description,
    body: restBody.trim()
  };
}

function truncateUtf8OnLineBoundary(text, maxBytes, suffix = "\n... [rule truncated at 24 KiB]") {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return text;

  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const targetBytes = Math.max(0, maxBytes - suffixBytes);
  if (targetBytes === 0) return "";

  const lines = text.split(/\r?\n/);
  const kept = [];
  let usedBytes = 0;

  for (const line of lines) {
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > targetBytes) {
      if (kept.length === 0) {
        kept.push(Buffer.from(line, "utf8").subarray(0, targetBytes).toString("utf8"));
      }
      break;
    }
    kept.push(line);
    usedBytes += lineBytes;
  }

  return `${kept.join("\n")}${suffix}`;
}

async function collectMarkdownFilesRecursive(dirAbs, out, depth = 0, maxDepth = 4) {
  if (depth > maxDepth || out.length >= 120) return;
  let entries;
  try {
    entries = await fsp.readdir(dirAbs, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= 120) break;
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (SENSITIVE_BASENAME_RE.test(entry.name)) continue;

    const fullPath = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      await collectMarkdownFilesRecursive(fullPath, out, depth + 1, maxDepth);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      if (entry.name.toLowerCase().endsWith(".md")) {
        out.push(fullPath);
      }
    }
  }
}

function getInstalledMagpiePluginDir(homeDir = os.homedir()) {
  if (!homeDir) return null;
  return path.resolve(homeDir, ".gemini", "config", "plugins", "magpie-bridge");
}

/**
 * Scans `workspaceRoot` for project rule files (`GEMINI.md`, `AGENTS.md`, and `*.md` inside
 * `.agents/rules/`, `.agent/rules/`, `_agents/rules/`, `_agent/rules/`), deduplicates by
 * canonical `realpath`, parses optional YAML frontmatter, caps per-file size at 24 KiB and
 * total static (`always_on`) rules at 48 KiB, and returns static rules + once-per-session
 * glob rule matcher.
 */
export async function loadWorkspaceRules(workspaceRoot, options = {}) {
  const rawWorkspace = path.resolve(workspaceRoot || process.cwd());
  const realWorkspace = canonicalizePath(rawWorkspace);
  const maxFileBytes = Math.max(1024, Number(options.maxFileBytes) || DEFAULT_MAX_FILE_BYTES);
  const maxTotalStaticBytes = Math.max(
    2048,
    Number(options.maxTotalStaticBytes) || DEFAULT_MAX_TOTAL_STATIC_BYTES
  );

  // Skip our own plugin's internal `rules/AGENTS.md` ONLY if `workspaceRoot` is inside
  // `~/.gemini/config/plugins/magpie-bridge`
  const installedPluginDir = getInstalledMagpiePluginDir(options.homeDir || os.homedir());
  const workspaceInsideInstalledPlugin = Boolean(
    installedPluginDir &&
      (isSameOrInside(rawWorkspace, installedPluginDir) ||
        (fs.existsSync(installedPluginDir) &&
          isSameOrInside(realWorkspace, canonicalizePath(installedPluginDir))))
  );
  const internalPluginAgentsKey =
    workspaceInsideInstalledPlugin && installedPluginDir
      ? normalizeRealKey(canonicalizePath(path.join(installedPluginDir, "rules", "AGENTS.md")))
      : null;

  const candidateFiles = [];

  // 1. Root GEMINI.md and AGENTS.md (preserving exact on-disk filename casing via readdir when possible)
  let rootEntries = null;
  try {
    rootEntries = await fsp.readdir(realWorkspace, { withFileTypes: true });
  } catch {
    rootEntries = null;
  }

  if (rootEntries) {
    for (const targetName of ROOT_RULE_FILENAMES) {
      const match = rootEntries.find(
        (e) =>
          (e.isFile() || e.isSymbolicLink()) &&
          (e.name === targetName || e.name.toLowerCase() === targetName.toLowerCase())
      );
      if (match) {
        candidateFiles.push({
          absPath: path.join(realWorkspace, match.name),
          isRootDoc: true
        });
      }
    }
  }

  // 2. `.agents/rules/`, `.agent/rules/`, `_agents/rules/`, `_agent/rules/`
  for (const relRuleDir of RULE_DIR_CANDIDATES) {
    const dirAbs = path.join(realWorkspace, ...relRuleDir.split("/"));
    const mdFiles = [];
    await collectMarkdownFilesRecursive(dirAbs, mdFiles);
    for (const fileAbs of mdFiles) {
      candidateFiles.push({ absPath: fileAbs, isRootDoc: false });
    }
  }

  const seenRealPaths = new Set();
  const staticBlocks = [];
  const staticRuleFiles = [];
  const globRules = [];
  const compiledGlobMatchers = [];

  const headerLine = "## Project Rules & Conventions\n\n";
  let usedStaticBytes = Buffer.byteLength(headerLine, "utf8");

  for (const candidate of candidateFiles) {
    const realFile = canonicalizePath(candidate.absPath);
    const realKey = normalizeRealKey(realFile);

    if (seenRealPaths.has(realKey)) continue;
    seenRealPaths.add(realKey);

    if (internalPluginAgentsKey && realKey === internalPluginAgentsKey) {
      continue;
    }

    // Confine symlink targets inside workspaceRoot and refuse .env* files
    if (!isSameOrInside(realFile, realWorkspace)) continue;
    if (SENSITIVE_BASENAME_RE.test(path.basename(realFile))) continue;

    let stat;
    try {
      stat = await fsp.stat(realFile);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0) continue;

    let rawContent;
    try {
      if (stat.size > maxFileBytes * 3) {
        const fh = await fsp.open(realFile, "r");
        try {
          const buf = Buffer.alloc(maxFileBytes * 2);
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          rawContent = buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          await fh.close();
        }
      } else {
        rawContent = await fsp.readFile(realFile, "utf8");
      }
    } catch {
      continue;
    }

    if (rawContent.includes("\0")) continue;

    const parsed = parseRuleFrontmatter(rawContent);
    if (!parsed.body) continue;

    const cappedBody = truncateUtf8OnLineBoundary(parsed.body, maxFileBytes);
    if (!cappedBody) continue;

    const relPath = normalizePosixRelPath(path.relative(realWorkspace, candidate.absPath));
    if (!relPath) continue;

    if (parsed.trigger === "glob") {
      if (parsed.globs.length === 0) continue;
      const ruleObj = {
        relPath,
        globs: parsed.globs,
        description: parsed.description,
        body: cappedBody
      };
      globRules.push(ruleObj);
      compiledGlobMatchers.push({
        rule: ruleObj,
        matches: compileGlobMatcher(parsed.globs)
      });
      continue;
    }

    if (parsed.trigger === "always_on") {
      const descSuffix = parsed.description ? ` — ${parsed.description}` : "";
      const sectionHeader = `### Rule: ${relPath}${descSuffix}\n`;
      const separator = staticBlocks.length > 0 ? "\n\n" : "";
      const overheadBytes = Buffer.byteLength(separator + sectionHeader, "utf8");
      const remainingBudget = maxTotalStaticBytes - usedStaticBytes - overheadBytes;

      if (remainingBudget <= 128) {
        break;
      }

      const fittedBody = truncateUtf8OnLineBoundary(
        cappedBody,
        remainingBudget,
        "\n... [static rules capped at 48 KiB]"
      );
      if (!fittedBody) break;

      const block = `${sectionHeader}${fittedBody}`;
      staticBlocks.push(block);
      staticRuleFiles.push(relPath);
      usedStaticBytes += Buffer.byteLength(separator + block, "utf8");
    }
  }

  const staticRulesText =
    staticBlocks.length > 0 ? `${headerLine}${staticBlocks.join("\n\n")}` : "";

  function matchGlobRules(targetRelPath, activatedSet = new Set()) {
    const normalizedTarget = normalizePosixRelPath(targetRelPath, realWorkspace);
    if (!normalizedTarget || compiledGlobMatchers.length === 0) return [];

    const newlyMatched = [];
    for (const entry of compiledGlobMatchers) {
      const { rule, matches } = entry;
      if (activatedSet && activatedSet.has(rule.relPath)) continue;
      if (matches(normalizedTarget)) {
        if (activatedSet) activatedSet.add(rule.relPath);
        newlyMatched.push({
          relPath: rule.relPath,
          body: rule.body
        });
      }
    }
    return newlyMatched;
  }

  return {
    staticRulesText,
    staticRuleFiles,
    globRules,
    matchGlobRules
  };
}
