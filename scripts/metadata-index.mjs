import fsp from "node:fs/promises";
import path from "node:path";

const INDEX_VERSION = 2;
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
 * Auxiliary files end with `.tmp`, `.bak`, `.corrupt`, or `.lock` (never `.json`),
 * so they are always ignored while valid record IDs containing `.tmp` (e.g.
 * `foo.tmp.json`) are never falsely excluded.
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

function toFileStatTuple(stat) {
  return [stat.mtimeMs, stat.size, stat.ctimeMs, stat.ino];
}

function isValidFileStatTuple(val) {
  return (
    Array.isArray(val) &&
    val.length === 4 &&
    typeof val[0] === "number" &&
    Number.isFinite(val[0]) &&
    typeof val[1] === "number" &&
    Number.isFinite(val[1]) &&
    typeof val[2] === "number" &&
    Number.isFinite(val[2]) &&
    typeof val[3] === "number" &&
    Number.isFinite(val[3])
  );
}

function fileStatMatches(a, b) {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === 4 &&
    b.length === 4 &&
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3]
  );
}

async function statPathSafe(filePath) {
  try {
    return await fsp.stat(filePath);
  } catch {
    return null;
  }
}

async function collectCandidateStats(
  resolvedDir,
  candidateFiles,
  concurrency = DEFAULT_REBUILD_CONCURRENCY
) {
  const statsByFile = new Map();
  await mapWithConcurrency(candidateFiles, concurrency, async (fileName) => {
    try {
      const st = await fsp.stat(path.join(resolvedDir, fileName));
      if (st && st.isFile()) {
        statsByFile.set(fileName, toFileStatTuple(st));
      }
    } catch {
      // Ignore files that cannot be stat'd (e.g. concurrently removed or inaccessible)
    }
  });
  return statsByFile;
}

function isValidIndexData(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.version !== INDEX_VERSION) return false;
  if (!Number.isInteger(parsed.fileCount) || parsed.fileCount < 0) return false;
  if (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
    return false;
  }
  if (!parsed.fileStats || typeof parsed.fileStats !== "object" || Array.isArray(parsed.fileStats)) {
    return false;
  }
  if (parsed.ignoredFiles !== undefined && !Array.isArray(parsed.ignoredFiles)) {
    return false;
  }
  for (const val of Object.values(parsed.entries)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  }
  for (const statTuple of Object.values(parsed.fileStats)) {
    if (!isValidFileStatTuple(statTuple)) return false;
  }
  if (Array.isArray(parsed.ignoredFiles)) {
    for (const name of parsed.ignoredFiles) {
      if (typeof name !== "string") return false;
    }
  }
  return true;
}

function isIndexInSync(indexData, statsByFile, liveOverrides = null) {
  if (indexData.fileCount !== statsByFile.size) return false;
  const entries = indexData.entries;
  const fileStats = indexData.fileStats;
  const ignoredSet =
    Array.isArray(indexData.ignoredFiles) && indexData.ignoredFiles.length > 0
      ? new Set(indexData.ignoredFiles)
      : null;
  for (const [name, currentStat] of statsByFile.entries()) {
    const hasEntry = Object.hasOwn(entries, name);
    const isIgnored = Boolean(ignoredSet && ignoredSet.has(name));
    if (!hasEntry && !isIgnored) {
      return false;
    }
    if (liveOverrides && liveOverrides.has(name)) {
      continue;
    }
    if (!fileStatMatches(fileStats[name], currentStat)) {
      return false;
    }
  }
  return true;
}

function buildIndexPayload(entries, fileStats, ignoredFiles) {
  const payload = {
    version: INDEX_VERSION,
    fileCount: Object.keys(entries).length + ignoredFiles.length,
    entries,
    fileStats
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
  // resolvedDir -> monotonic mutation version counter
  const dirVersions = new Map();

  function enqueueDirMutation(resolvedDir, fn) {
    const prev = dirQueues.get(resolvedDir) || Promise.resolve();
    const run = async () => {
      try {
        return await fn();
      } finally {
        dirVersions.set(resolvedDir, (dirVersions.get(resolvedDir) || 0) + 1);
      }
    };
    const next = prev.then(run, run);
    const tail = next.catch(() => {});
    dirQueues.set(resolvedDir, tail);
    tail.finally(() => {
      if (dirQueues.get(resolvedDir) === tail) {
        dirQueues.delete(resolvedDir);
      }
    });
    return next;
  }

  async function loadIndexSnapshot(resolvedDir) {
    const indexPath = resolveIndexPath(resolvedDir);
    let stat;
    try {
      stat = await fsp.stat(indexPath);
    } catch {
      cache.delete(resolvedDir);
      return { data: null, statTuple: null };
    }
    const statTuple = toFileStatTuple(stat);
    const cached = cache.get(resolvedDir);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { data: cached.data, statTuple };
    }
    try {
      const raw = await fsp.readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw);
      if (!isValidIndexData(parsed)) {
        cache.delete(resolvedDir);
        return { data: null, statTuple };
      }
      cache.set(resolvedDir, { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed });
      return { data: parsed, statTuple };
    } catch {
      cache.delete(resolvedDir);
      return { data: null, statTuple };
    }
  }

  async function loadCachedOrDiskIndex(resolvedDir) {
    const snapshot = await loadIndexSnapshot(resolvedDir);
    return snapshot.data;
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

  async function scanFilesToIndex(resolvedDir, statsByFile, liveOverrides = null, previousIndex = null) {
    const entries = {};
    const fileStats = {};
    const ignoredFiles = [];
    const prevEntries = previousIndex?.entries || null;
    const prevStats = previousIndex?.fileStats || null;
    const prevIgnored =
      previousIndex && Array.isArray(previousIndex.ignoredFiles) && previousIndex.ignoredFiles.length > 0
        ? new Set(previousIndex.ignoredFiles)
        : null;

    const files = Array.from(statsByFile.keys());
    await mapWithConcurrency(files, concurrency, async (fileName) => {
      const currentStat = statsByFile.get(fileName);
      if (liveOverrides && liveOverrides.has(fileName)) {
        const liveSummary = liveOverrides.get(fileName);
        if (liveSummary && typeof liveSummary === "object") {
          entries[fileName] = liveSummary;
          if (currentStat) {
            fileStats[fileName] = currentStat;
          }
          return;
        }
      }

      // Reuse previous summary or ignored status when file stat signature is unchanged
      if (prevStats && currentStat && fileStatMatches(prevStats[fileName], currentStat)) {
        if (prevEntries && Object.hasOwn(prevEntries, fileName)) {
          entries[fileName] = prevEntries[fileName];
          fileStats[fileName] = currentStat;
          return;
        }
        if (prevIgnored && prevIgnored.has(fileName)) {
          ignoredFiles.push(fileName);
          fileStats[fileName] = currentStat;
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
      if (currentStat) {
        fileStats[fileName] = currentStat;
      }
    });
    return buildIndexPayload(entries, fileStats, ignoredFiles);
  }

  async function list(dir, { liveOverrides = null } = {}) {
    const resolvedDir = path.resolve(dir);
    const versionBefore = dirVersions.get(resolvedDir) || 0;
    const dirStatBefore = await statPathSafe(resolvedDir);
    let dirEntries;
    try {
      dirEntries = await fsp.readdir(resolvedDir);
    } catch {
      cache.delete(resolvedDir);
      return [];
    }

    const candidateFiles = dirEntries.filter(isRecordJsonFile);
    const { data: existing, statTuple: indexStatBefore } = await loadIndexSnapshot(resolvedDir);
    if (candidateFiles.length === 0) {
      if (!existing) {
        cache.delete(resolvedDir);
        return [];
      }
      if (existing.fileCount === 0) {
        return [];
      }
    }

    const statsByFile = await collectCandidateStats(resolvedDir, candidateFiles, concurrency);
    if (existing && isIndexInSync(existing, statsByFile, liveOverrides)) {
      return Object.values(existing.entries);
    }
    if (statsByFile.size === 0 && !existing) {
      cache.delete(resolvedDir);
      return [];
    }

    return enqueueDirMutation(resolvedDir, async () => {
      let current = existing;
      let latestStats = statsByFile;
      let canReusePreLockScan = false;

      if ((dirVersions.get(resolvedDir) || 0) === versionBefore && dirStatBefore !== null) {
        const [dirStatNow, indexStatNow] = await Promise.all([
          statPathSafe(resolvedDir),
          statPathSafe(resolveIndexPath(resolvedDir))
        ]);
        const dirUnchanged = dirStatNow !== null && dirStatNow.mtimeMs === dirStatBefore.mtimeMs;
        const indexUnchanged =
          indexStatBefore === null
            ? indexStatNow === null
            : indexStatNow !== null && fileStatMatches(indexStatBefore, toFileStatTuple(indexStatNow));
        canReusePreLockScan = dirUnchanged && indexUnchanged;
      }

      if (!canReusePreLockScan) {
        let latestDirEntries;
        try {
          latestDirEntries = await fsp.readdir(resolvedDir);
        } catch {
          cache.delete(resolvedDir);
          return [];
        }
        const latestCandidates = latestDirEntries.filter(isRecordJsonFile);
        current = await loadCachedOrDiskIndex(resolvedDir);
        if (latestCandidates.length === 0 && !current) {
          cache.delete(resolvedDir);
          return [];
        }
        latestStats = await collectCandidateStats(resolvedDir, latestCandidates, concurrency);
        if (current && isIndexInSync(current, latestStats, liveOverrides)) {
          return Object.values(current.entries);
        }
        if (latestStats.size === 0 && !current) {
          cache.delete(resolvedDir);
          return [];
        }
      }

      const rebuilt = await scanFilesToIndex(resolvedDir, latestStats, liveOverrides, current);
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
        let fileStat = null;
        try {
          const st = await fsp.stat(path.join(resolvedDir, fileName));
          if (st.isFile()) {
            fileStat = toFileStatTuple(st);
          }
        } catch {
          // Record file may have been removed before upsert executed
        }

        const current = await loadCachedOrDiskIndex(resolvedDir);
        if (current) {
          const nextEntries = { ...current.entries, [fileName]: summary };
          const nextFileStats = { ...current.fileStats };
          if (fileStat) {
            nextFileStats[fileName] = fileStat;
          } else {
            delete nextFileStats[fileName];
          }
          const nextIgnored = Array.isArray(current.ignoredFiles)
            ? current.ignoredFiles.filter((n) => n !== fileName)
            : [];
          const nextData = buildIndexPayload(nextEntries, nextFileStats, nextIgnored);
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
        const statsByFile = await collectCandidateStats(resolvedDir, candidates, concurrency);
        if (fileStat && !statsByFile.has(fileName)) {
          statsByFile.set(fileName, fileStat);
        }
        const overrides = new Map([[fileName, summary]]);
        const rebuilt = await scanFilesToIndex(resolvedDir, statsByFile, overrides, null);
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
        const nextFileStats = { ...current.fileStats };
        delete nextFileStats[fileName];
        const nextIgnored = Array.isArray(current.ignoredFiles)
          ? current.ignoredFiles.filter((n) => n !== fileName)
          : [];
        const nextData = buildIndexPayload(nextEntries, nextFileStats, nextIgnored);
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
