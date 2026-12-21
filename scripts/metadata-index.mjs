import fsp from "node:fs/promises";
import path from "node:path";

const INDEX_VERSION = 1;
const DEFAULT_REBUILD_CONCURRENCY = 32;

let tmpWriteCounter = 0;

/**
 * Resolves the metadata index file path outside the record directory so no
 * valid record filename (e.g. `index.json`) can ever collide with the index.
 */
export function getMetadataIndexPath(dir) {
  const resolvedDir = path.resolve(dir);
  const parentDir = path.dirname(resolvedDir);
  const baseName = path.basename(resolvedDir) || "root";
  return path.join(parentDir, `.${baseName}-index.json`);
}

/**
 * Returns true if `name` is an individual record JSON file.
 * Atomic temp files end with `.tmp` (never `.json`), so valid record IDs
 * containing `.tmp` (e.g. `foo.tmp.json`) are never falsely excluded.
 */
export function isRecordJsonFile(name) {
  return typeof name === "string" && name.endsWith(".json");
}

/**
 * Atomically writes JSON to `filePath` via a sibling temp file and rename.
 * Cleans up the temp file on any error or Windows rename fallback.
 */
export async function writeJsonAtomic(filePath, data, { compact = false } = {}) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const json = compact ? JSON.stringify(data) : `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${++tmpWriteCounter}.tmp`;
  let renamed = false;
  try {
    await fsp.writeFile(tmpPath, json, "utf8");
    try {
      await fsp.rename(tmpPath, filePath);
      renamed = true;
    } catch {
      // Windows fallback when target is briefly locked by reader
      await fsp.writeFile(filePath, json, "utf8");
    }
  } finally {
    if (!renamed) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
    }
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function isValidIndexData(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.version !== INDEX_VERSION) return false;
  if (!Number.isInteger(parsed.fileCount) || parsed.fileCount < 0) return false;
  if (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
    return false;
  }
  if (parsed.ignoredFiles !== undefined && !Array.isArray(parsed.ignoredFiles)) {
    return false;
  }
  for (const val of Object.values(parsed.entries)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  }
  return true;
}

function isIndexInSync(indexData, candidateFiles) {
  if (indexData.fileCount !== candidateFiles.length) return false;
  const entries = indexData.entries;
  const ignoredSet =
    Array.isArray(indexData.ignoredFiles) && indexData.ignoredFiles.length > 0
      ? new Set(indexData.ignoredFiles)
      : null;
  for (let i = 0; i < candidateFiles.length; i++) {
    const name = candidateFiles[i];
    if (!Object.hasOwn(entries, name) && !(ignoredSet && ignoredSet.has(name))) {
      return false;
    }
  }
  return true;
}

function buildIndexPayload(entries, ignoredFiles) {
  const payload = {
    version: INDEX_VERSION,
    fileCount: Object.keys(entries).length + ignoredFiles.length,
    entries
  };
  if (ignoredFiles.length > 0) {
    payload.ignoredFiles = ignoredFiles;
  }
  return payload;
}

/**
 * Creates a per-directory atomic metadata index manager backed by an external index file.
 */
export function createMetadataIndex({
  extractSummary,
  concurrency = DEFAULT_REBUILD_CONCURRENCY,
  resolveIndexPath = getMetadataIndexPath
}) {
  // resolvedDir -> { mtimeMs, size, data }
  const cache = new Map();
  // resolvedDir -> Promise chain for serialized mutations
  const dirQueues = new Map();

  function enqueueDirMutation(resolvedDir, fn) {
    const prev = dirQueues.get(resolvedDir) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    dirQueues.set(resolvedDir, tail);
    tail.finally(() => {
      if (dirQueues.get(resolvedDir) === tail) {
        dirQueues.delete(resolvedDir);
      }
    });
    return next;
  }

  async function loadCachedOrDiskIndex(resolvedDir) {
    const indexPath = resolveIndexPath(resolvedDir);
    let stat;
    try {
      stat = await fsp.stat(indexPath);
    } catch {
      cache.delete(resolvedDir);
      return null;
    }
    const cached = cache.get(resolvedDir);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data;
    }
    try {
      const raw = await fsp.readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw);
      if (!isValidIndexData(parsed)) {
        cache.delete(resolvedDir);
        return null;
      }
      cache.set(resolvedDir, { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed });
      return parsed;
    } catch {
      cache.delete(resolvedDir);
      return null;
    }
  }

  async function persistIndex(resolvedDir, data) {
    const indexPath = resolveIndexPath(resolvedDir);
    await writeJsonAtomic(indexPath, data, { compact: true });
    try {
      const stat = await fsp.stat(indexPath);
      cache.set(resolvedDir, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    } catch {
      cache.delete(resolvedDir);
    }
  }

  async function scanFilesToIndex(resolvedDir, candidateFiles, liveOverrides = null) {
    const entries = {};
    const ignoredFiles = [];
    await mapWithConcurrency(candidateFiles, concurrency, async (fileName) => {
      if (liveOverrides && liveOverrides.has(fileName)) {
        const liveSummary = liveOverrides.get(fileName);
        if (liveSummary && typeof liveSummary === "object") {
          entries[fileName] = liveSummary;
          return;
        }
      }
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(resolvedDir, fileName), "utf8"));
        const summary = extractSummary(raw, fileName);
        if (summary && typeof summary === "object") {
          entries[fileName] = summary;
        } else {
          ignoredFiles.push(fileName);
        }
      } catch {
        ignoredFiles.push(fileName);
      }
    });
    return buildIndexPayload(entries, ignoredFiles);
  }

  async function list(dir, { liveOverrides = null } = {}) {
    const resolvedDir = path.resolve(dir);
    let dirEntries;
    try {
      dirEntries = await fsp.readdir(resolvedDir);
    } catch {
      cache.delete(resolvedDir);
      return [];
    }

    const candidateFiles = dirEntries.filter(isRecordJsonFile);
    const existing = await loadCachedOrDiskIndex(resolvedDir);
    if (existing && isIndexInSync(existing, candidateFiles)) {
      return Object.values(existing.entries);
    }
    if (candidateFiles.length === 0 && !existing) {
      cache.delete(resolvedDir);
      return [];
    }

    return enqueueDirMutation(resolvedDir, async () => {
      let latestDirEntries;
      try {
        latestDirEntries = await fsp.readdir(resolvedDir);
      } catch {
        cache.delete(resolvedDir);
        return [];
      }
      const latestCandidates = latestDirEntries.filter(isRecordJsonFile);
      const current = await loadCachedOrDiskIndex(resolvedDir);
      if (current && isIndexInSync(current, latestCandidates)) {
        return Object.values(current.entries);
      }
      if (latestCandidates.length === 0 && !current) {
        cache.delete(resolvedDir);
        return [];
      }

      const rebuilt = await scanFilesToIndex(resolvedDir, latestCandidates, liveOverrides);
      try {
        await persistIndex(resolvedDir, rebuilt);
      } catch {
        cache.delete(resolvedDir);
      }
      return Object.values(rebuilt.entries);
    });
  }

  async function upsert(dir, fileName, summary) {
    if (!summary || typeof summary !== "object") return;
    const resolvedDir = path.resolve(dir);
    return enqueueDirMutation(resolvedDir, async () => {
      try {
        const current = await loadCachedOrDiskIndex(resolvedDir);
        if (current) {
          const nextEntries = { ...current.entries, [fileName]: summary };
          const nextIgnored = Array.isArray(current.ignoredFiles)
            ? current.ignoredFiles.filter((n) => n !== fileName)
            : [];
          const nextData = buildIndexPayload(nextEntries, nextIgnored);
          await persistIndex(resolvedDir, nextData);
          return;
        }

        // Index missing or corrupt: rebuild from directory while using `summary` for `fileName`
        let dirEntries = [];
        try {
          dirEntries = await fsp.readdir(resolvedDir);
        } catch {
          dirEntries = [fileName];
        }
        const candidates = dirEntries.filter(isRecordJsonFile);
        if (!candidates.includes(fileName)) {
          candidates.push(fileName);
        }
        const overrides = new Map([[fileName, summary]]);
        const rebuilt = await scanFilesToIndex(resolvedDir, candidates, overrides);
        await persistIndex(resolvedDir, rebuilt);
      } catch {
        // Non-fatal index update failure: evict cache so next list self-heals
        cache.delete(resolvedDir);
      }
    });
  }

  async function remove(dir, fileName) {
    const resolvedDir = path.resolve(dir);
    return enqueueDirMutation(resolvedDir, async () => {
      try {
        const current = await loadCachedOrDiskIndex(resolvedDir);
        if (!current) {
          cache.delete(resolvedDir);
          return;
        }
        const nextEntries = { ...current.entries };
        delete nextEntries[fileName];
        const nextIgnored = Array.isArray(current.ignoredFiles)
          ? current.ignoredFiles.filter((n) => n !== fileName)
          : [];
        const nextData = buildIndexPayload(nextEntries, nextIgnored);
        await persistIndex(resolvedDir, nextData);
      } catch {
        cache.delete(resolvedDir);
      }
    });
  }

  async function clear(dir) {
    const resolvedDir = path.resolve(dir);
    return enqueueDirMutation(resolvedDir, async () => {
      cache.delete(resolvedDir);
      await fsp.rm(resolveIndexPath(resolvedDir), { force: true }).catch(() => {});
    });
  }

  function invalidateCache(dir) {
    if (dir) {
      cache.delete(path.resolve(dir));
    } else {
      cache.clear();
    }
  }

  return {
    list,
    upsert,
    remove,
    clear,
    invalidateCache
  };
}
