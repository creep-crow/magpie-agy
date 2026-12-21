import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const WINDOWS_RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100];

// Per-path in-process FIFO queue so concurrent async callers serialize without lockfile contention.
const pathQueues = new Map();

let tmpWriteCounter = 0;
let lockTokenCounter = 0;
let quarantineCounter = 0;

export class JsonStoreCorruptionError extends Error {
  constructor(message, { filePath, quarantinePath = null, backupPath = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "JsonStoreCorruptionError";
    this.code = "ERR_JSON_STORE_CORRUPT";
    this.filePath = filePath;
    this.quarantinePath = quarantinePath;
    this.backupPath = backupPath;
  }
}

export function getBackupPath(filePath) {
  return `${filePath}.bak`;
}

export function getLockPath(filePath) {
  return `${path.resolve(filePath)}.lock`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serializeJson(data, { compact = false } = {}) {
  return compact ? JSON.stringify(data) : `${JSON.stringify(data, null, 2)}\n`;
}

function isValidParsedValue(parsed, validate) {
  if (typeof validate === "function") {
    return Boolean(validate(parsed));
  }
  return parsed !== undefined;
}

function formatCorruptTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function buildQuarantinePath(filePath) {
  const ts = formatCorruptTimestamp();
  const base = `${filePath}.${ts}`;
  const candidate = `${base}.corrupt`;
  if (!fs.existsSync(candidate)) {
    return candidate;
  }
  return `${base}.${process.pid}.${++quarantineCounter}.corrupt`;
}

function enqueuePathOperation(resolvedPath, fn) {
  const prev = pathQueues.get(resolvedPath) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  pathQueues.set(resolvedPath, tail);
  tail.finally(() => {
    if (pathQueues.get(resolvedPath) === tail) {
      pathQueues.delete(resolvedPath);
    }
  });
  return next;
}

async function acquireLockFile(lockPath, { staleMs = DEFAULT_LOCK_STALE_MS, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const token = `${process.pid}-${Date.now()}-${++lockTokenCounter}`;
  const lockPayload = JSON.stringify({ pid: process.pid, createdAt: Date.now(), token });
  const deadline = Date.now() + Math.max(100, timeoutMs);

  let attempt = 0;
  while (true) {
    let fh = null;
    try {
      fh = await fsp.open(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      await fh.writeFile(lockPayload, "utf8");
      return token;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      // Check if existing lockfile is stale and can be expired.
      let expired = false;
      try {
        const st = await fsp.stat(lockPath);
        if (Date.now() - st.mtimeMs >= staleMs) {
          await fsp.unlink(lockPath).catch((unlinkErr) => {
            if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
          });
          expired = true;
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") {
          expired = true;
        }
      }
      if (expired) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for JSON store lock "${lockPath}" after ${timeoutMs}ms. ` +
            `If no other process is running, remove the stale lockfile and retry.`
        );
      }
      attempt++;
      const delay = Math.min(50, 8 + attempt * 4) + Math.floor(Math.random() * 8);
      await sleep(delay);
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }
  }
}

async function releaseLockFile(lockPath, token) {
  try {
    const raw = await fsp.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.token && parsed.token !== token) {
      // Lock was expired and re-acquired by another process; do not remove theirs.
      return;
    }
  } catch (err) {
    if (err?.code === "ENOENT") {
      return;
    }
    // If unreadable/corrupt lockfile, remove it only if we held it.
  }
  await fsp.rm(lockPath, { force: true }).catch(() => {});
}

/**
 * Serializes access to `filePath` with an in-process per-path queue and a
 * cross-process atomic lockfile (`O_EXCL`) that expires stale locks.
 */
export function withJsonFileLock(filePath, fn, options = {}) {
  const resolvedPath = path.resolve(filePath);
  const lockPath = getLockPath(resolvedPath);
  return enqueuePathOperation(resolvedPath, async () => {
    const token = await acquireLockFile(lockPath, options);
    try {
      return await fn();
    } finally {
      await releaseLockFile(lockPath, token);
    }
  });
}

async function writeAndSyncTempFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${++tmpWriteCounter}.tmp`;
  let fh = null;
  try {
    fh = await fsp.open(tmpPath, "w", 0o600);
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
  return tmpPath;
}

function writeAndSyncTempFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${++tmpWriteCounter}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "w", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
  return tmpPath;
}

async function atomicRenameWithRetry(tmpPath, targetPath) {
  let lastErr = null;
  const maxAttempts = process.platform === "win32" ? WINDOWS_RENAME_RETRY_DELAYS_MS.length + 1 : 1;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      await fsp.rename(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (
        process.platform === "win32" &&
        WINDOWS_RENAME_RETRY_CODES.has(err?.code) &&
        i < WINDOWS_RENAME_RETRY_DELAYS_MS.length
      ) {
        await sleep(WINDOWS_RENAME_RETRY_DELAYS_MS[i]);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function writeRawAtomic(targetPath, content) {
  const tmpPath = await writeAndSyncTempFile(targetPath, content);
  let renamed = false;
  try {
    await atomicRenameWithRetry(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
    }
  }
}

function writeRawAtomicSync(targetPath, content) {
  const tmpPath = writeAndSyncTempFileSync(targetPath, content);
  let renamed = false;
  try {
    fs.renameSync(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

async function tryReadAndValidateJson(filePath, validate) {
  let raw;
  try {
    raw = await fsp.readFile(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { status: "missing", raw: null, data: null, error: null };
    }
    return { status: "io_error", raw: null, data: null, error: err };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isValidParsedValue(parsed, validate)) {
      return {
        status: "corrupt",
        raw,
        data: null,
        error: new Error(`Invalid JSON schema in "${filePath}".`)
      };
    }
    return { status: "ok", raw, data: parsed, error: null };
  } catch (parseErr) {
    return { status: "corrupt", raw, data: null, error: parseErr };
  }
}

function tryReadAndValidateJsonSync(filePath, validate) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { status: "missing", raw: null, data: null, error: null };
    }
    return { status: "io_error", raw: null, data: null, error: err };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isValidParsedValue(parsed, validate)) {
      return {
        status: "corrupt",
        raw,
        data: null,
        error: new Error(`Invalid JSON schema in "${filePath}".`)
      };
    }
    return { status: "ok", raw, data: parsed, error: null };
  } catch (parseErr) {
    return { status: "corrupt", raw, data: null, error: parseErr };
  }
}

async function quarantineCorruptFile(filePath) {
  const quarantinePath = buildQuarantinePath(filePath);
  await fsp.copyFile(filePath, quarantinePath);
  return quarantinePath;
}

function quarantineCorruptFileSync(filePath) {
  const quarantinePath = buildQuarantinePath(filePath);
  fs.copyFileSync(filePath, quarantinePath);
  return quarantinePath;
}

function buildUnrecoverableError(filePath, quarantinePath, backupPath, primaryError, backupError) {
  const reason = primaryError instanceof Error ? primaryError.message : String(primaryError || "corrupt JSON");
  const backupNote = backupError
    ? ` Sibling backup "${backupPath}" could not be used (${backupError.message}).`
    : ` No valid sibling backup exists at "${backupPath}".`;
  const quarantineNote = quarantinePath
    ? ` Quarantined corrupt copy at "${quarantinePath}".`
    : "";
  return new JsonStoreCorruptionError(
    `Refused to overwrite corrupt JSON store "${filePath}" (${reason}).${backupNote}${quarantineNote} ` +
      `Inspect or repair "${quarantinePath || filePath}", or remove "${filePath}" to reset it.`,
    { filePath, quarantinePath, backupPath, cause: primaryError }
  );
}

/**
 * Atomically writes JSON to `filePath` via a flushed sibling `.tmp` file and rename,
 * preserving the previous valid file in `${filePath}.bak` before replacement and
 * refreshing `${filePath}.bak` with the newly committed snapshot afterward.
 *
 * Pre-commit failures (Phase 1 backup rotation or Phase 2 primary commit) reject so
 * callers know the primary file was not updated and can safely retry. Post-commit
 * backup refresh failures (Phase 3) resolve with `{ committed: true, backupRefreshed: false,
 * backupError }` so already-committed mutations are not reported as normal failures.
 */
export async function writeJsonAtomicWithBackup(
  filePath,
  data,
  { compact = false, validate = null } = {}
) {
  const resolvedPath = path.resolve(filePath);
  const backupPath = getBackupPath(resolvedPath);
  const json = serializeJson(data, { compact });

  // Phase 1: If the existing primary file is valid, rotate it to .bak before replacing primary.
  const existing = await tryReadAndValidateJson(resolvedPath, validate);
  if (existing.status === "ok" && existing.raw !== null) {
    await writeRawAtomic(backupPath, existing.raw);
  }

  // Phase 2: Write to sibling .tmp, flush to disk, and atomically rename into place.
  await writeRawAtomic(resolvedPath, json);

  // Phase 3: Refresh .bak with the newly committed valid payload so recovery is available
  // even after the first write. Because Phase 2 has already committed the primary file,
  // a failure here must not be thrown as a primary commit failure.
  try {
    await writeRawAtomic(backupPath, json);
    return {
      committed: true,
      backupRefreshed: true,
      filePath: resolvedPath,
      backupPath,
      backupError: null
    };
  } catch (backupError) {
    return {
      committed: true,
      backupRefreshed: false,
      filePath: resolvedPath,
      backupPath,
      backupError
    };
  }
}

async function recoverOrThrowInsideLock(resolvedPath, { validate, fallback, restorePrimary = true }) {
  const primary = await tryReadAndValidateJson(resolvedPath, validate);
  if (primary.status === "missing") {
    return { status: "missing", data: typeof fallback === "function" ? fallback() : fallback, quarantinePath: null };
  }
  if (primary.status === "io_error") {
    throw primary.error;
  }
  if (primary.status === "ok") {
    return { status: "ok", data: primary.data, quarantinePath: null };
  }

  // Primary file exists on disk in a corrupt state: quarantine it first.
  const backupPath = getBackupPath(resolvedPath);
  const quarantinePath = await quarantineCorruptFile(resolvedPath);

  const backup = await tryReadAndValidateJson(backupPath, validate);
  if (backup.status === "ok") {
    if (restorePrimary && backup.raw !== null) {
      await writeRawAtomic(resolvedPath, backup.raw);
    }
    return { status: "recovered", data: backup.data, quarantinePath };
  }

  throw buildUnrecoverableError(
    resolvedPath,
    quarantinePath,
    backupPath,
    primary.error,
    backup.status === "missing" ? null : backup.error
  );
}

/**
 * Reads a JSON file, distinguishing missing (`ENOENT`) from corrupt JSON.
 * If corrupt, acquires the per-file lock, quarantines the damaged file to a
 * timestamped `.corrupt` copy, and attempts automatic recovery from `.bak`.
 * Throws `JsonStoreCorruptionError` if corrupt with no valid `.bak`.
 */
export async function readJsonFileWithRecovery(
  filePath,
  { validate = null, fallback = undefined, restorePrimary = true, lockOptions = {} } = {}
) {
  const resolvedPath = path.resolve(filePath);
  const fast = await tryReadAndValidateJson(resolvedPath, validate);
  if (fast.status === "missing") {
    return { status: "missing", data: typeof fallback === "function" ? fallback() : fallback, quarantinePath: null };
  }
  if (fast.status === "io_error") {
    throw fast.error;
  }
  if (fast.status === "ok") {
    return { status: "ok", data: fast.data, quarantinePath: null };
  }

  return withJsonFileLock(
    resolvedPath,
    () => recoverOrThrowInsideLock(resolvedPath, { validate, fallback, restorePrimary }),
    lockOptions
  );
}

/**
 * Synchronous counterpart of `readJsonFileWithRecovery` for hot-path sync config reads.
 */
export function readJsonFileWithRecoverySync(
  filePath,
  { validate = null, fallback = undefined, restorePrimary = true } = {}
) {
  const resolvedPath = path.resolve(filePath);
  const primary = tryReadAndValidateJsonSync(resolvedPath, validate);
  if (primary.status === "missing") {
    return { status: "missing", data: typeof fallback === "function" ? fallback() : fallback, quarantinePath: null };
  }
  if (primary.status === "io_error") {
    throw primary.error;
  }
  if (primary.status === "ok") {
    return { status: "ok", data: primary.data, quarantinePath: null };
  }

  const backupPath = getBackupPath(resolvedPath);
  let quarantinePath = null;
  try {
    quarantinePath = quarantineCorruptFileSync(resolvedPath);
  } catch {
    quarantinePath = null;
  }

  const backup = tryReadAndValidateJsonSync(backupPath, validate);
  if (backup.status === "ok") {
    if (restorePrimary && backup.raw !== null) {
      try {
        writeRawAtomicSync(resolvedPath, backup.raw);
      } catch {
        // If filesystem is read-only, still return the recovered backup data.
      }
    }
    return { status: "recovered", data: backup.data, quarantinePath };
  }

  throw buildUnrecoverableError(
    resolvedPath,
    quarantinePath,
    backupPath,
    primary.error,
    backup.status === "missing" ? null : backup.error
  );
}

/**
 * Serialized read-modify-write helper for JSON stores.
 * Acquires the per-file in-process queue and cross-process lockfile, reads the
 * latest state with corruption quarantine/recovery (failing closed when corrupt
 * without a valid `.bak`), computes the next value via `updater(current, meta)`,
 * and atomically persists it with `.bak` rotation/refresh.
 */
export async function updateJsonFileLocked(
  filePath,
  updater,
  { validate = null, fallback = undefined, compact = false, lockOptions = {} } = {}
) {
  const resolvedPath = path.resolve(filePath);
  return withJsonFileLock(
    resolvedPath,
    async () => {
      const loaded = await recoverOrThrowInsideLock(resolvedPath, {
        validate,
        fallback,
        restorePrimary: false
      });
      const nextValue = await updater(loaded.data, loaded);
      const writeResult = await writeJsonAtomicWithBackup(resolvedPath, nextValue, { compact, validate });
      return {
        data: nextValue,
        status: loaded.status,
        quarantinePath: loaded.quarantinePath,
        committed: writeResult.committed,
        backupRefreshed: writeResult.backupRefreshed,
        backupError: writeResult.backupError
      };
    },
    lockOptions
  );
}

/**
 * Removes a JSON store file and its sibling `.bak` under the per-file lock.
 */
export async function removeJsonFileWithArtifacts(filePath, { lockOptions = {} } = {}) {
  const resolvedPath = path.resolve(filePath);
  return withJsonFileLock(
    resolvedPath,
    async () => {
      await fsp.rm(resolvedPath, { force: true });
      await fsp.rm(getBackupPath(resolvedPath), { force: true });
    },
    lockOptions
  );
}
