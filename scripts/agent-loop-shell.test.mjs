import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runBoundedShellCommand } from "./agent-loop.mjs";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

async function waitForPidFile(pidFile, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = (await fsp.readFile(pidFile, "utf8")).trim();
      const pid = Number(raw);
      if (Number.isInteger(pid) && pid > 0) {
        return pid;
      }
    } catch {
      // file not written yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for PID file: ${pidFile}`);
}

async function waitForPidExit(pid, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

function quotePowerShellArg(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function quotePosixArg(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

async function buildGrandchildCommand(
  tmpDir,
  pidFile,
  { ignoreSigterm = false, sleepMs = 30_000 } = {}
) {
  const escapedPidFile = JSON.stringify(pidFile);
  const childScript = [
    'const fs = require("node:fs");',
    ignoreSigterm ? 'process.on("SIGTERM", () => {});' : "",
    `fs.writeFileSync(${escapedPidFile}, String(process.pid), "utf8");`,
    'process.stdout.write("grandchild-ready\\n");',
    `setTimeout(() => {}, ${sleepMs});`
  ]
    .filter(Boolean)
    .join("\n");

  const scriptFile = path.join(tmpDir, "grandchild.cjs");
  await fsp.writeFile(scriptFile, `${childScript}\n`, "utf8");

  if (process.platform === "win32") {
    return `& ${quotePowerShellArg(process.execPath)} ${quotePowerShellArg(scriptFile)}`;
  }
  return `${quotePosixArg(process.execPath)} ${quotePosixArg(scriptFile)} & wait`;
}

test("runBoundedShellCommand terminates full process tree on abort without hanging", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-shell-abort-"));
  const pidFile = path.join(tmpDir, "grandchild.pid");
  const controller = new AbortController();
  let grandchildPid = null;

  try {
    const cmd = await buildGrandchildCommand(tmpDir, pidFile, { sleepMs: 30_000 });
    const runPromise = runBoundedShellCommand(cmd, tmpDir, 30, controller.signal);

    grandchildPid = await waitForPidFile(pidFile);
    assert.equal(isPidAlive(grandchildPid), true, "grandchild process should be running before abort");

    const abortAt = Date.now();
    controller.abort();
    const res = await runPromise;
    const resolveAfterAbortMs = Date.now() - abortAt;

    assert.equal(res.aborted, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 130);
    assert.ok(
      resolveAfterAbortMs < 5_000,
      `expected prompt resolution after abort, took ${resolveAfterAbortMs}ms`
    );

    const exited = await waitForPidExit(grandchildPid, 2_000);
    assert.equal(exited, true, `grandchild PID ${grandchildPid} should be terminated after abort`);
  } finally {
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runBoundedShellCommand escalates to SIGKILL when grandchild ignores SIGTERM", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-shell-sigterm-"));
  const pidFile = path.join(tmpDir, "grandchild.pid");
  const controller = new AbortController();
  let grandchildPid = null;

  try {
    const cmd = await buildGrandchildCommand(tmpDir, pidFile, {
      ignoreSigterm: true,
      sleepMs: 30_000
    });
    const runPromise = runBoundedShellCommand(cmd, tmpDir, 30, controller.signal);

    grandchildPid = await waitForPidFile(pidFile);
    assert.equal(isPidAlive(grandchildPid), true, "grandchild process should be running before abort");

    const abortAt = Date.now();
    controller.abort();
    const res = await runPromise;
    const resolveAfterAbortMs = Date.now() - abortAt;

    assert.equal(res.aborted, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.exitCode, 130);
    assert.ok(
      resolveAfterAbortMs < 5_000,
      `expected prompt escalation resolution after abort, took ${resolveAfterAbortMs}ms`
    );

    const exited = await waitForPidExit(grandchildPid, 2_000);
    assert.equal(exited, true, `grandchild PID ${grandchildPid} ignoring SIGTERM should be SIGKILLed`);
  } finally {
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runBoundedShellCommand terminates full process tree on timeout without hanging", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-shell-timeout-"));
  const pidFile = path.join(tmpDir, "grandchild.pid");
  let grandchildPid = null;

  try {
    const cmd = await buildGrandchildCommand(tmpDir, pidFile, { sleepMs: 30_000 });
    const runPromise = runBoundedShellCommand(cmd, tmpDir, 2);

    grandchildPid = await waitForPidFile(pidFile);
    assert.equal(isPidAlive(grandchildPid), true, "grandchild process should be running before timeout");

    const res = await runPromise;

    assert.equal(res.timedOut, true);
    assert.equal(res.aborted, false);
    assert.equal(res.exitCode, 124);
    assert.ok(
      res.durationMs < 8_000,
      `expected prompt resolution after 2s timeout, took ${res.durationMs}ms`
    );

    const exited = await waitForPidExit(grandchildPid, 2_000);
    assert.equal(exited, true, `grandchild PID ${grandchildPid} should be terminated after timeout`);
  } finally {
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("runBoundedShellCommand captures full stdout and stderr for normal piped commands", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-shell-normal-"));
  try {
    const producerFile = path.join(tmpDir, "producer.cjs");
    const consumerFile = path.join(tmpDir, "consumer.cjs");
    await fsp.writeFile(
      producerFile,
      [
        'process.stdout.write("alpha\\nbeta\\n");',
        'process.stderr.write("err-line-1\\n");'
      ].join("\n") + "\n",
      "utf8"
    );
    await fsp.writeFile(
      consumerFile,
      [
        'const fs = require("node:fs");',
        'const input = fs.readFileSync(0, "utf8");',
        "process.stdout.write(input.toUpperCase());",
        'process.stderr.write("err-line-2\\n");'
      ].join("\n") + "\n",
      "utf8"
    );

    const cmd =
      process.platform === "win32"
        ? `& ${quotePowerShellArg(process.execPath)} ${quotePowerShellArg(producerFile)} | & ${quotePowerShellArg(process.execPath)} ${quotePowerShellArg(consumerFile)}`
        : `${quotePosixArg(process.execPath)} ${quotePosixArg(producerFile)} | ${quotePosixArg(process.execPath)} ${quotePosixArg(consumerFile)}`;

    const res = await runBoundedShellCommand(cmd, tmpDir, 15);

    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.aborted, false);
    assert.equal(res.stdout.replace(/\r\n/g, "\n"), "ALPHA\nBETA");
    assert.match(res.stderr, /err-line-1/);
    assert.match(res.stderr, /err-line-2/);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
