import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { canonicalizeExistingPath, resolveConfinedPath } from "./workspace-paths.mjs";

const IMAGE_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const AUDIO_FORMAT_BY_EXT = {
  ".wav": "wav",
  ".mp3": "mp3",
};

const MAX_TEXT_FILE_BYTES = 256 * 1024; // 256 KiB per text slice/file
const MAX_TOTAL_TEXT_BYTES = 768 * 1024; // 768 KiB total inline text attachments
const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MiB per image/audio file
const MAX_LRU_FILES = 64;

// Mtime+size keyed LRU cache of parsed text lines / base64 media so Council & follow-ups do 0 redundant disk I/O
const fileEntryCache = new Map();

function getCachedFileEntry(filePath, mtimeMs, size) {
  const hit = fileEntryCache.get(filePath);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
    // Refresh LRU order
    fileEntryCache.delete(filePath);
    fileEntryCache.set(filePath, hit);
    return hit;
  }
  return null;
}

function setCachedFileEntry(filePath, entry) {
  if (fileEntryCache.has(filePath)) fileEntryCache.delete(filePath);
  fileEntryCache.set(filePath, entry);
  while (fileEntryCache.size > MAX_LRU_FILES) {
    const oldestKey = fileEntryCache.keys().next().value;
    fileEntryCache.delete(oldestKey);
  }
}

export function parseFileSpec(rawSpec, baseCwd = process.cwd()) {
  const trimmed = String(rawSpec || "").trim();
  if (!trimmed) {
    throw new Error("Empty file specification in 'files'.");
  }

  let filePart = trimmed;
  let startLine = null;
  let endLine = null;

  const hashMatch = /^(.*)#L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
  if (hashMatch) {
    filePart = hashMatch[1];
    startLine = Number(hashMatch[2]);
    endLine = hashMatch[3] ? Number(hashMatch[3]) : startLine;
  } else {
    const colonMatch = /^(.+?):(\d+)(?:-(\d+))?$/.exec(trimmed);
    if (colonMatch && colonMatch[1].length > 1) {
      filePart = colonMatch[1];
      startLine = Number(colonMatch[2]);
      endLine = colonMatch[3] ? Number(colonMatch[3]) : startLine;
    }
  }

  if (!filePart.trim()) {
    throw new Error(`Empty file path in "${trimmed}".`);
  }

  if (startLine !== null && (startLine < 1 || endLine < startLine)) {
    throw new Error(`Invalid line range in "${trimmed}" (start=${startLine}, end=${endLine}).`);
  }

  const canonicalRoot = canonicalizeExistingPath(baseCwd);
  const resolvedPath = resolveConfinedPath(filePart, canonicalRoot, {
    forWrite: false,
    checkAllSegments: true,
    rejectEmpty: true,
  });

  return {
    raw: trimmed,
    filePath: resolvedPath,
    displayPath: filePart,
    startLine,
    endLine,
  };
}

function isProbablyBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function computeSeedKey(spec) {
  return spec.startLine !== null ? `${spec.filePath}#L${spec.startLine}-L${spec.endLine}` : spec.filePath;
}

function sha256Hex(text) {
  return crypto
    .createHash("sha256")
    .update(String(text ?? ""), "utf8")
    .digest("hex");
}

async function readParsedSpec(spec) {
  let stat;
  try {
    stat = await fsp.stat(spec.filePath);
  } catch (err) {
    return { kind: "warning", warning: `Skipped missing/unreadable file "${spec.raw}": ${err.message}` };
  }
  if (!stat.isFile()) {
    return { kind: "warning", warning: `Skipped "${spec.raw}": not a regular file.` };
  }

  const ext = path.extname(spec.filePath).toLowerCase();

  if (IMAGE_MIME_BY_EXT[ext]) {
    if (stat.size > MAX_MEDIA_BYTES) {
      return {
        kind: "warning",
        warning: `Skipped image "${spec.raw}" (${stat.size} bytes > ${MAX_MEDIA_BYTES} byte limit).`,
      };
    }
    let cached = getCachedFileEntry(spec.filePath, stat.mtimeMs, stat.size);
    if (!cached) {
      const buf = await fsp.readFile(spec.filePath);
      const mime = IMAGE_MIME_BY_EXT[ext];
      cached = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        type: "image",
        mime,
        dataUrl: `data:${mime};base64,${buf.toString("base64")}`,
      };
      setCachedFileEntry(spec.filePath, cached);
    }
    return {
      kind: "image",
      spec,
      size: stat.size,
      mime: cached.mime,
      dataUrl: cached.dataUrl,
    };
  }

  if (AUDIO_FORMAT_BY_EXT[ext]) {
    if (stat.size > MAX_MEDIA_BYTES) {
      return {
        kind: "warning",
        warning: `Skipped audio "${spec.raw}" (${stat.size} bytes > ${MAX_MEDIA_BYTES} byte limit).`,
      };
    }
    let cached = getCachedFileEntry(spec.filePath, stat.mtimeMs, stat.size);
    if (!cached) {
      const buf = await fsp.readFile(spec.filePath);
      const format = AUDIO_FORMAT_BY_EXT[ext];
      cached = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        type: "audio",
        format,
        base64: buf.toString("base64"),
      };
      setCachedFileEntry(spec.filePath, cached);
    }
    return {
      kind: "audio",
      spec,
      size: stat.size,
      format: cached.format,
      base64: cached.base64,
    };
  }

  let cached = getCachedFileEntry(spec.filePath, stat.mtimeMs, stat.size);
  if (!cached) {
    const rawBuf = await fsp.readFile(spec.filePath);
    if (isProbablyBinaryBuffer(rawBuf)) {
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, type: "binary" };
    } else {
      cached = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        type: "text",
        ext,
        lines: rawBuf.toString("utf8").split(/\r?\n/),
      };
    }
    setCachedFileEntry(spec.filePath, cached);
  }

  if (cached.type === "binary") {
    return { kind: "warning", warning: `Skipped binary file "${spec.raw}".` };
  }

  const allLines = cached.lines;
  const sliceStart = spec.startLine ? Math.min(spec.startLine, allLines.length) : 1;
  const sliceEnd = spec.endLine ? Math.min(spec.endLine, allLines.length) : allLines.length;
  const selectedLines = allLines.slice(sliceStart - 1, sliceEnd);

  let numbered = selectedLines.map((line, idx) => `${sliceStart + idx}: ${line}`).join("\n");
  let truncatedNote = "";
  if (Buffer.byteLength(numbered, "utf8") > MAX_TEXT_FILE_BYTES) {
    numbered = Buffer.from(numbered, "utf8").subarray(0, MAX_TEXT_FILE_BYTES).toString("utf8");
    truncatedNote = "\n... [truncated at 256 KiB per-file limit]";
  }

  const rangeLabel =
    spec.startLine !== null
      ? ` (lines ${sliceStart}-${sliceEnd} of ${allLines.length})`
      : ` (${allLines.length} lines)`;
  const lang = ext.replace(/^\./, "") || "text";
  const blockText = `### File: ${spec.displayPath}${rangeLabel}\n\`\`\`${lang}\n${numbered}${truncatedNote}\n\`\`\``;
  const contentHash = sha256Hex(`${numbered}${truncatedNote}`);

  return {
    kind: "text",
    spec,
    seedKey: computeSeedKey(spec),
    contentHash,
    blockText,
    blockBytes: Buffer.byteLength(numbered, "utf8"),
  };
}

/**
 * Reads all requested workspace files concurrently (with mtime+size LRU caching)
 * after deduplicating repeated specifications by canonical resolved path and line range,
 * so multi-model councils and agent seeds do 0 redundant disk I/O or duplicate prompt blocks.
 */
export async function preloadRawContextSpecs(fileSpecs = [], cwd = process.cwd()) {
  if (!Array.isArray(fileSpecs) || fileSpecs.length === 0) return [];
  const canonicalRoot = canonicalizeExistingPath(cwd);

  const uniqueSpecs = [];
  const seenKeys = new Set();
  const seenFullFiles = new Set();

  for (const rawSpec of fileSpecs) {
    const spec = parseFileSpec(rawSpec, canonicalRoot);
    const key = computeSeedKey(spec);
    if (seenKeys.has(key)) {
      continue;
    }
    if (spec.startLine !== null && seenFullFiles.has(spec.filePath)) {
      continue;
    }
    seenKeys.add(key);
    if (spec.startLine === null) {
      seenFullFiles.add(spec.filePath);
    }
    uniqueSpecs.push(spec);
  }

  return Promise.all(uniqueSpecs.map((spec) => readParsedSpec(spec)));
}

export const preloadContextSpecs = preloadRawContextSpecs;

/**
 * Projects preloaded context entries onto a specific model's modality capabilities.
 */
export function materializeContextForModel(preloadedItems, options = {}) {
  const supportsImage = options.supportsImage !== false;
  const supportsAudio = Boolean(options.supportsAudio);

  const textBlocks = [];
  const textEntries = [];
  const multimodalParts = [];
  const warnings = [];
  let totalTextBytes = 0;

  for (const item of preloadedItems) {
    if (item.kind === "warning") {
      warnings.push(item.warning);
      continue;
    }
    if (item.kind === "image") {
      if (!supportsImage) {
        warnings.push(
          `Skipped image "${item.spec.raw}" because the selected model does not advertise image input support.`,
        );
        continue;
      }
      multimodalParts.push({
        type: "image_url",
        image_url: { url: item.dataUrl },
      });
      textBlocks.push(`[Attached image: ${item.spec.displayPath} (${item.mime}, ${item.size} bytes)]`);
      continue;
    }
    if (item.kind === "audio") {
      if (!supportsAudio) {
        warnings.push(
          `Skipped audio "${item.spec.raw}" because the selected model does not advertise audio input support.`,
        );
        continue;
      }
      multimodalParts.push({
        type: "input_audio",
        input_audio: { data: item.base64, format: item.format },
      });
      textBlocks.push(`[Attached audio: ${item.spec.displayPath} (${item.format}, ${item.size} bytes)]`);
      continue;
    }
    if (item.kind === "text") {
      if (totalTextBytes + item.blockBytes > MAX_TOTAL_TEXT_BYTES) {
        warnings.push(`Skipped "${item.spec.raw}" because total attached text exceeded 768 KiB.`);
        continue;
      }
      totalTextBytes += item.blockBytes;
      textBlocks.push(item.blockText);
      textEntries.push({
        key: item.seedKey || computeSeedKey(item.spec),
        filePath: item.spec.filePath,
        displayPath: item.spec.displayPath,
        startLine: item.spec.startLine,
        endLine: item.spec.endLine,
        hash: item.contentHash || sha256Hex(item.blockText),
        blockText: item.blockText,
        blockBytes: item.blockBytes,
      });
    }
  }

  return {
    textBlocks,
    textEntries,
    multimodalParts,
    warnings,
    totalTextBytes,
  };
}

export async function loadContextFiles(fileSpecs = [], options = {}) {
  const preloaded = await preloadRawContextSpecs(fileSpecs, options.cwd || process.cwd());
  return materializeContextForModel(preloaded, options);
}

export function buildUserMessageContent(promptText, loadedContext) {
  const sections = [];
  if (loadedContext.textBlocks.length > 0) {
    sections.push(`## Attached Workspace Context\n\n${loadedContext.textBlocks.join("\n\n")}`);
  }
  if (loadedContext.warnings.length > 0) {
    sections.push(`## Context Loader Notes\n${loadedContext.warnings.map((w) => `- ${w}`).join("\n")}`);
  }
  sections.push(String(promptText || "").trim());
  const combinedText = sections.filter(Boolean).join("\n\n");

  if (loadedContext.multimodalParts.length === 0) {
    return combinedText;
  }

  return [{ type: "text", text: combinedText }, ...loadedContext.multimodalParts];
}
