import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { compactMessagesIfNeeded, createMagpieAgentActor, loadSavedAgent, runMagpieAgentTask } from "./agent-loop.mjs";
import { loadContextFiles, preloadContextSpecs, preloadRawContextSpecs } from "./context-loader.mjs";
import {
  enforcePersistedHistoryBudget,
  partitionAndGroupMessages,
  serializedPrettyJsonBytes,
} from "./history-budget.mjs";
import { appendSessionTurn, askMagpieModel, loadSessionHistory, saveSessionHistory } from "./magpie-client.mjs";
import { buildInitialWorkerPrompt } from "./swarm-engine.mjs";

function assertValidToolCallPairing(messages) {
  const seenAssistantCallIds = new Set();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id) seenAssistantCallIds.add(tc.id);
      }
    }
    if (m.role === "tool") {
      assert.ok(
        i > 0 && (messages[i - 1].role === "assistant" || messages[i - 1].role === "tool"),
        `Orphaned tool message at index ${i} (prev role=${messages[i - 1]?.role})`,
      );
      if (m.tool_call_id) {
        assert.ok(
          seenAssistantCallIds.has(m.tool_call_id),
          `Tool result "${m.tool_call_id}" has no preceding assistant tool_call`,
        );
      }
    }
  }
}

async function createMockGatewayServer(handler) {
  const capturedRequests = [];
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-test",
              owned_by: "openai",
              tool_call: true,
              reasoning: false,
            },
          ],
        }),
      );
      return;
    }

    let rawBody = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      rawBody += chunk;
    });
    req.on("end", async () => {
      const parsed = rawBody ? JSON.parse(rawBody) : {};
      capturedRequests.push({ url: req.url, body: parsed });
      const reply = await handler(parsed, capturedRequests.length, req.url);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    capturedRequests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("preloadContextSpecs and preloadRawContextSpecs deduplicate repeated paths and equivalent line ranges while keeping distinct ranges", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-dedupe-spec-"));
  try {
    await fsp.mkdir(path.join(tmpDir, "sub"), { recursive: true });
    await fsp.writeFile(path.join(tmpDir, "alpha.txt"), "line1\nline2\nline3\nline4\nline5\n", "utf8");
    await fsp.writeFile(path.join(tmpDir, "beta.txt"), "beta-content\n", "utf8");

    assert.equal(preloadContextSpecs, preloadRawContextSpecs);

    const loaded = await preloadContextSpecs(
      [
        "alpha.txt",
        "./alpha.txt",
        "sub/../alpha.txt",
        "alpha.txt:1-2",
        "beta.txt:1-1",
        "./beta.txt#L1-L1",
        "beta.txt:1-1",
      ],
      tmpDir,
    );

    // alpha.txt full file appears once (and absorbs alpha.txt:1-2); beta.txt:1-1 appears once
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].kind, "text");
    assert.equal(loaded[0].spec.filePath, path.join(tmpDir, "alpha.txt"));
    assert.equal(loaded[1].kind, "text");
    assert.equal(loaded[1].spec.filePath, path.join(tmpDir, "beta.txt"));

    // Distinct line ranges of the same file are both preserved
    const distinctRanges = await loadContextFiles(["alpha.txt:1-2", "alpha.txt:4-5", "./alpha.txt#L1-L2"], {
      cwd: tmpDir,
    });
    assert.equal(distinctRanges.textBlocks.length, 2);
    assert.equal(distinctRanges.textEntries.length, 2);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("actor.runTurn and resumed runMagpieAgentTask track seed file hashes and inject zero duplicate Additional Seed Files when unchanged", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-seed-track-"));
  const dataDir = path.join(tmpDir, "data");
  const wsDir = path.join(tmpDir, "ws");
  await fsp.mkdir(wsDir, { recursive: true });

  const seedA = path.join(wsDir, "seed-a.txt");
  const seedB = path.join(wsDir, "seed-b.txt");
  await fsp.writeFile(seedA, "SEED_A_V1_UNIQUE_TOKEN\n", "utf8");
  await fsp.writeFile(seedB, "SEED_B_V1_UNIQUE_TOKEN\n", "utf8");

  const gateway = await createMockGatewayServer((_body, callNum) => ({
    id: `cmpl_${callNum}`,
    model: "openai/gpt-test",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: `Reply #${callNum}` },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }));

  try {
    const env = { ...process.env, PLUGIN_DATA: dataDir };

    // 1. Multi-turn actor.runTurn (simulating swarm wakeups)
    const actor = await createMagpieAgentActor(
      {
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        seedFiles: ["seed-a.txt", "./seed-a.txt"],
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );

    await actor.runTurn("Turn 1 prompt");
    const turn1UserMsgs = gateway.capturedRequests[0].body.messages.filter((m) => m.role === "user");
    assert.equal(turn1UserMsgs.length, 1);
    assert.ok(turn1UserMsgs[0].content.includes("## Pre-Loaded Seed Files"));
    assert.equal(
      turn1UserMsgs[0].content.split("SEED_A_V1_UNIQUE_TOKEN").length - 1,
      1,
      "Duplicate seed path must only appear once on turn 1",
    );

    // Turn 2 with unchanged seed file -> zero Additional Seed Files
    await actor.runTurn("Turn 2 wakeup prompt");
    const turn2UserMsgs = gateway.capturedRequests[1].body.messages.filter((m) => m.role === "user");
    assert.equal(turn2UserMsgs.length, 2);
    assert.ok(!turn2UserMsgs[1].content.includes("Additional Seed Files"));
    assert.ok(!turn2UserMsgs[1].content.includes("SEED_A_V1_UNIQUE_TOKEN"));

    // Turn 3 after modifying seedA on disk -> injects only modified seedA
    await new Promise((r) => setTimeout(r, 20));
    await fsp.writeFile(seedA, "SEED_A_V2_MODIFIED_TOKEN\n", "utf8");
    await actor.runTurn("Turn 3 after edit");
    const turn3UserMsgs = gateway.capturedRequests[2].body.messages.filter((m) => m.role === "user");
    assert.equal(turn3UserMsgs.length, 3);
    assert.ok(turn3UserMsgs[2].content.includes("## Additional Seed Files"));
    assert.ok(turn3UserMsgs[2].content.includes("SEED_A_V2_MODIFIED_TOKEN"));

    // 2. Persisted runMagpieAgentTask + resumeAgentId
    const run1 = await runMagpieAgentTask(
      {
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "Initial persisted task",
        seedFiles: ["seed-a.txt"],
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );
    const saved1 = await loadSavedAgent(run1.agentId, env);
    assert.ok(saved1.injectedSeedFiles && Object.keys(saved1.injectedSeedFiles).length === 1);

    // Resume with unchanged seed-a.txt -> zero Additional Seed Files
    await runMagpieAgentTask(
      {
        resumeAgentId: run1.agentId,
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "Resumed turn unchanged",
        seedFiles: ["seed-a.txt"],
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );
    const resumedReqUnchanged = gateway.capturedRequests[gateway.capturedRequests.length - 1].body.messages;
    const lastUserUnchanged = resumedReqUnchanged.filter((m) => m.role === "user").at(-1);
    assert.ok(!lastUserUnchanged.content.includes("Additional Seed Files"));

    // Resume with newly added seed-b.txt alongside unchanged seed-a.txt -> only seed-b.txt injected
    await runMagpieAgentTask(
      {
        resumeAgentId: run1.agentId,
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "Resumed turn with new seed",
        seedFiles: ["seed-a.txt", "seed-b.txt"],
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );
    const resumedReqNewSeed = gateway.capturedRequests[gateway.capturedRequests.length - 1].body.messages;
    const lastUserNewSeed = resumedReqNewSeed.filter((m) => m.role === "user").at(-1);
    assert.ok(lastUserNewSeed.content.includes("## Additional Seed Files"));
    assert.ok(lastUserNewSeed.content.includes("SEED_B_V1_UNIQUE_TOKEN"));
    assert.ok(!lastUserNewSeed.content.includes("SEED_A_V2_MODIFIED_TOKEN"));

    // 3. Backward compatibility: legacy saved agent file without injectedSeedFiles loads cleanly
    const legacyId = "legacy_agent_no_seed_meta";
    const agentsDir = path.join(dataDir, "agents");
    await fsp.mkdir(agentsDir, { recursive: true });
    await fsp.writeFile(
      path.join(agentsDir, `${legacyId}.json`),
      JSON.stringify({
        agentId: legacyId,
        model: "openai/gpt-test",
        workspaceRoot: wsDir,
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "old task" },
          { role: "assistant", content: "old reply" },
        ],
      }),
      "utf8",
    );
    await runMagpieAgentTask(
      {
        resumeAgentId: legacyId,
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "Legacy resume",
        seedFiles: ["seed-b.txt"],
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );
    const legacyReq = gateway.capturedRequests[gateway.capturedRequests.length - 1].body.messages;
    const legacyLastUser = legacyReq.filter((m) => m.role === "user").at(-1);
    assert.ok(legacyLastUser.content.includes("SEED_B_V1_UNIQUE_TOKEN"));
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("buildInitialWorkerPrompt includes each completed upstream summary once and preserves non-done and non-dependency board entries", () => {
  const upstreamA = {
    name: "author",
    role: "author",
    phase: 1,
    status: "done",
    dependsOn: [],
    filesModified: ["src/app.mjs"],
    verifyResult: { command: "npm test", exitCode: 0 },
    worktreePath: null,
    lastSummary: "AUTHOR_UNIQUE_SUMMARY_XYZ",
  };
  const peerB = {
    name: "researcher",
    role: "researcher",
    phase: 1,
    status: "done",
    dependsOn: [],
    filesModified: [],
    verifyResult: null,
    worktreePath: null,
    lastSummary: "RESEARCHER_SUMMARY_ABC",
  };
  const downstream = {
    name: "verifier",
    role: "verifier",
    phase: 2,
    status: "pending",
    dependsOn: ["author"],
    task: "Verify author changes.",
  };

  const runtime = {
    workerMap: new Map([
      ["author", upstreamA],
      ["researcher", peerB],
      ["verifier", downstream],
    ]),
    board: [
      {
        seq: 1,
        timestamp: "2026-01-01T00:00:00.000Z",
        from: "author",
        to: ["@all"],
        kind: "message",
        text: "AUTHOR_PROGRESS_NOTE_KEEP",
      },
      {
        seq: 2,
        timestamp: "2026-01-01T00:01:00.000Z",
        from: "author",
        to: ["@coordinator"],
        kind: "done",
        text: "[done] AUTHOR_UNIQUE_SUMMARY_XYZ",
      },
      {
        seq: 3,
        timestamp: "2026-01-01T00:02:00.000Z",
        from: "researcher",
        to: ["@coordinator"],
        kind: "done",
        text: "[done] RESEARCHER_SUMMARY_ABC",
      },
    ],
  };

  const prompt = buildInitialWorkerPrompt(runtime, downstream);
  assert.equal(
    prompt.split("AUTHOR_UNIQUE_SUMMARY_XYZ").length - 1,
    1,
    "Upstream dependency summary must appear exactly once",
  );
  assert.ok(
    prompt.includes("AUTHOR_PROGRESS_NOTE_KEEP"),
    "Non-done board messages from upstream dependencies must be preserved",
  );
  assert.ok(
    prompt.includes("RESEARCHER_SUMMARY_ABC"),
    "Done board messages from non-dependency workers must be preserved",
  );
});

test("compactMessagesIfNeeded compacts user/assistant/tool messages without in-place mutation and preserves tool pairing", () => {
  // 1. Pure user/assistant history (0 tool messages) triggers checkpoint when over byte budget
  const chatOnly = [
    { role: "system", content: "System prompt" },
    { role: "user", content: `USER_OLD_1 ${"u".repeat(3000)}` },
    { role: "assistant", content: `ASST_OLD_1 ${"a".repeat(3000)}` },
    { role: "user", content: `USER_OLD_2 ${"u".repeat(3000)}` },
    { role: "assistant", content: `ASST_OLD_2 ${"a".repeat(3000)}` },
    { role: "user", content: "USER_RECENT" },
  ];
  const oldUserRef = chatOnly[1];
  const oldUserOrig = oldUserRef.content;

  const res1 = compactMessagesIfNeeded(chatOnly, { byteThreshold: 6000 });
  assert.equal(res1.checkpointCreated, true);
  assert.ok(res1.compactedCount >= 2);
  assert.ok(res1.totalBytesAfter <= 6000);
  assert.equal(oldUserRef.content, oldUserOrig, "Earlier user message object must not be mutated in-place");
  assert.equal(chatOnly[0].role, "system");
  assert.ok(chatOnly[1].content.startsWith("[Context Checkpoint:"));
  assert.equal(chatOnly[chatOnly.length - 1].content, "USER_RECENT");

  // 2. Mixed tool-call history keeps tool-call/tool-result pairs intact and never mutates tool objects
  const withTools = [{ role: "system", content: "sys" }];
  const toolRefs = [];
  for (let i = 0; i < 6; i++) {
    const asst = {
      role: "assistant",
      content: `Calling tool ${i}`,
      tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }],
    };
    const tool = {
      role: "tool",
      tool_call_id: `call_${i}`,
      content: `TOOL_RES_${i}: ${"T".repeat(2500)}`,
    };
    toolRefs.push({ ref: tool, orig: tool.content });
    withTools.push(asst, tool);
  }

  const res2 = compactMessagesIfNeeded(withTools, { byteThreshold: 8000 });
  assert.equal(res2.checkpointCreated, true);
  assert.ok(res2.totalBytesAfter <= 8000);
  assertValidToolCallPairing(withTools);
  for (const { ref, orig } of toolRefs) {
    assert.equal(ref.content, orig, "Earlier tool message object must never be mutated in-place");
  }
});

test("post-loop step-budget wrap-up runs compaction before calling invokeMagpieRaw", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-wrapup-compact-"));
  const wsDir = path.join(tmpDir, "ws");
  const dataDir = path.join(tmpDir, "data");
  await fsp.mkdir(wsDir, { recursive: true });
  await fsp.writeFile(path.join(wsDir, "big.txt"), "B".repeat(5000), "utf8");

  const gateway = await createMockGatewayServer((_body, callNum) => {
    if (callNum === 1) {
      // Step 1 (maxSteps=1): issue a tool call that produces a large tool result
      return {
        id: "cmpl_step1",
        model: "openai/gpt-test",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "Reading big.txt",
              tool_calls: [
                {
                  id: "call_read_big",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "big.txt" }) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      };
    }
    // Call 2: post-loop wrap-up call
    return {
      id: "cmpl_wrap",
      model: "openai/gpt-test",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Wrapped up cleanly." },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
  });

  try {
    const env = { ...process.env, PLUGIN_DATA: dataDir };
    const res = await runMagpieAgentTask(
      {
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "Inspect big.txt",
        maxSteps: 1,
        maxContextBytes: 3500,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );

    assert.equal(res.exhaustedSteps, true);
    assert.equal(res.finalAnswer, "Wrapped up cleanly.");
    assert.equal(gateway.capturedRequests.length, 2);

    const wrapMessages = gateway.capturedRequests[1].body.messages;
    const wrapBytes = Buffer.byteLength(JSON.stringify(wrapMessages), "utf8");
    assert.ok(wrapBytes <= 3500, `Expected wrap-up request <= 3500 bytes, got ${wrapBytes}`);
    assert.ok(
      wrapMessages.some((m) => m.role === "user" && String(m.content).startsWith("[Context Checkpoint:")),
      "Expected wrap-up request to include compacted checkpoint message",
    );
    assertValidToolCallPairing(wrapMessages);
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("saveSessionHistory and runMagpieAgentTask enforce configured total byte limits while preserving tool-call pairing", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-history-cap-"));
  const dataDir = path.join(tmpDir, "data");
  const wsDir = path.join(tmpDir, "ws");
  await fsp.mkdir(wsDir, { recursive: true });
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  // 1. saveSessionHistory with repeated large payloads and tool-call pairs
  const sessionBudget = 4096;
  const sessionMessages = [];
  for (let i = 0; i < 8; i++) {
    sessionMessages.push(
      { role: "user", content: `Prompt ${i}: ${"P".repeat(1200)}` },
      {
        role: "assistant",
        content: `Calling tool ${i}`,
        tool_calls: [{ id: `sess_tc_${i}`, type: "function", function: { name: "search_text", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: `sess_tc_${i}`, content: `Result ${i}: ${"R".repeat(1200)}` },
      { role: "assistant", content: `Final ${i}: ${"F".repeat(800)}` },
    );
  }
  await saveSessionHistory("budget-sess", "openai/gpt-test", sessionMessages, env, {
    maxBytes: sessionBudget,
  });
  const sessFilePath = path.join(dataDir, "sessions", "budget-sess.json");
  const sessStat = await fsp.stat(sessFilePath);
  assert.ok(
    sessStat.size <= sessionBudget,
    `Expected sessions/budget-sess.json <= ${sessionBudget} bytes, got ${sessStat.size}`,
  );
  const loadedSess = await loadSessionHistory("budget-sess", env);
  assertValidToolCallPairing(loadedSess.messages);

  // Also test single giant turn payload truncation
  await saveSessionHistory(
    "giant-sess",
    "openai/gpt-test",
    [
      { role: "user", content: `GIANT_USER_${"X".repeat(20_000)}` },
      { role: "assistant", content: `GIANT_ASST_${"Y".repeat(20_000)}` },
    ],
    env,
    { maxBytes: 2048 },
  );
  const giantStat = await fsp.stat(path.join(dataDir, "sessions", "giant-sess.json"));
  assert.ok(giantStat.size <= 2048, `Expected giant-sess.json <= 2048 bytes, got ${giantStat.size}`);

  // 2. runMagpieAgentTask across repeated resumed turns with large payloads
  const agentBudget = 6144;
  const gateway = await createMockGatewayServer((_body, callNum) => ({
    id: `cmpl_agent_${callNum}`,
    model: "openai/gpt-test",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: `Large reply ${callNum}: ${"Z".repeat(2500)}` },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }));

  try {
    const first = await runMagpieAgentTask(
      {
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: `Turn 1 ${"Q".repeat(2500)}`,
        maxHistoryBytes: agentBudget,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );
    for (let turn = 2; turn <= 4; turn++) {
      await runMagpieAgentTask(
        {
          resumeAgentId: first.agentId,
          model: "openai/gpt-test",
          endpoint: "chat",
          workspaceRoot: wsDir,
          task: `Turn ${turn} ${"Q".repeat(2500)}`,
          maxHistoryBytes: agentBudget,
          configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
        },
        env,
      );
      const agentPath = path.join(dataDir, "agents", `${first.agentId}.json`);
      const agentStat = await fsp.stat(agentPath);
      assert.ok(
        agentStat.size <= agentBudget,
        `Expected agents/${first.agentId}.json <= ${agentBudget} bytes after turn ${turn}, got ${agentStat.size}`,
      );
      const saved = await loadSavedAgent(first.agentId, env);
      assertValidToolCallPairing(saved.messages);
    }
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("enforcePersistedHistoryBudget trims multi-byte optional summaries first, trims optional metadata, and fails explicitly when required fields exceed budget", () => {
  // 1. 1200 Chinese characters in lastSummary (~3600 UTF-8 bytes) + 1 short message under 1024-byte budget
  const payloadWithCjkSummary = {
    agentId: "agent_cjk_1",
    model: "openai/gpt-test",
    provider: "openai",
    endpoint: "chat",
    workspaceRoot: "/tmp/ws",
    lastSummary: "中".repeat(1200),
    messages: [{ role: "user", content: "hi" }],
  };
  const res1 = enforcePersistedHistoryBudget(payloadWithCjkSummary, 1024);
  assert.ok(
    res1.totalBytes <= 1024,
    `Expected totalBytes <= 1024 after trimming multi-byte lastSummary, got ${res1.totalBytes}`,
  );
  assert.equal(serializedPrettyJsonBytes(payloadWithCjkSummary), res1.totalBytes);
  assert.equal(res1.droppedGroups, 0, "Short message must not be dropped when trimming optional summary suffices");
  assert.equal(res1.truncated, true);
  assert.ok(res1.trimmedFields.includes("lastSummary"));
  assert.deepEqual(payloadWithCjkSummary.messages, [{ role: "user", content: "hi" }]);
  assert.ok(payloadWithCjkSummary.lastSummary.length > 0 && payloadWithCjkSummary.lastSummary.length < 1200);
  assert.ok(
    !payloadWithCjkSummary.lastSummary.includes("\uFFFD"),
    "Truncated UTF-8 summary must not contain replacement chars",
  );

  // 2. Oversized optional metadata fields (filesRead, injectedSeedFiles) are trimmed to satisfy budget
  const payloadWithLargeMetadata = {
    agentId: "agent_meta_1",
    model: "openai/gpt-test",
    workspaceRoot: "/tmp/ws",
    filesRead: Array.from({ length: 60 }, (_, i) => `src/module-${i}/implementation-file-${i}.mjs`),
    injectedSeedFiles: Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`/tmp/ws/seed-${i}.txt`, "a".repeat(64)]),
    ),
    lastSummary: "ok",
    messages: [{ role: "user", content: "hi" }],
  };
  const res2 = enforcePersistedHistoryBudget(payloadWithLargeMetadata, 1024);
  assert.ok(res2.totalBytes <= 1024, `Expected totalBytes <= 1024, got ${res2.totalBytes}`);
  assert.equal(serializedPrettyJsonBytes(payloadWithLargeMetadata), res2.totalBytes);
  assert.ok(
    res2.trimmedFields.includes("filesRead") || res2.trimmedFields.includes("injectedSeedFiles"),
    `Expected optional metadata fields to be trimmed, got ${JSON.stringify(res2.trimmedFields)}`,
  );

  // 3. Required fields alone exceeding budget throw an explicit RangeError instead of silently exceeding maxBytes
  const impossiblePayload = {
    agentId: "agent_impossible",
    model: "openai/gpt-test",
    workspaceRoot: `/${"segment/".repeat(200)}`,
    lastSummary: "中".repeat(200),
    messages: [{ role: "user", content: "hi" }],
  };
  assert.throws(
    () => enforcePersistedHistoryBudget(impossiblePayload, 1024),
    (err) => {
      assert.ok(err instanceof RangeError);
      assert.equal(err.code, "ERR_HISTORY_BUDGET_EXCEEDED");
      assert.equal(err.budget, 1024);
      assert.ok(err.totalBytes > 1024);
      return true;
    },
  );
});

test("runMagpieAgentTask enforces on-disk byte budget with 1200-char multi-byte finalAnswer and refuses over-budget required payloads", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-cjk-disk-cap-"));
  const dataDir = path.join(tmpDir, "data");
  const wsDir = path.join(tmpDir, "ws");
  await fsp.mkdir(wsDir, { recursive: true });
  const env = { ...process.env, PLUGIN_DATA: dataDir };

  const cjkAnswer = "摘".repeat(1200); // 1200 CJK chars = 3600 UTF-8 bytes
  const gateway = await createMockGatewayServer((_body, callNum) => ({
    id: `cmpl_cjk_${callNum}`,
    model: "openai/gpt-test",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: cjkAnswer },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }));

  try {
    // 1. Actual on-disk size must stay <= 1024 bytes even with a 1200-CJK-char finalAnswer
    const res = await runMagpieAgentTask(
      {
        model: "openai/gpt-test",
        endpoint: "chat",
        workspaceRoot: wsDir,
        task: "请输出简短中文总结",
        maxHistoryBytes: 1024,
        configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
      },
      env,
    );
    const agentPath = path.join(dataDir, "agents", `${res.agentId}.json`);
    const stat = await fsp.stat(agentPath);
    assert.ok(stat.size <= 1024, `Expected on-disk agents/${res.agentId}.json <= 1024 bytes, got ${stat.size}`);
    const saved = await loadSavedAgent(res.agentId, env);
    assert.ok(saved, "Saved agent JSON must parse cleanly");
    assert.ok(!String(saved.lastSummary || "").includes("\uFFFD"), "Saved lastSummary must be valid UTF-8");
    assertValidToolCallPairing(saved.messages);

    // 2. When required fields alone exceed budget, persistence fails explicitly without writing an over-budget file
    const deepSubDir = path.join(
      wsDir,
      ...Array.from(
        { length: 18 },
        (_, i) => `nested-directory-segment-${String(i).padStart(2, "0")}-abcdef0123456789`,
      ),
    );
    await fsp.mkdir(deepSubDir, { recursive: true });
    const agentsDir = path.join(dataDir, "agents");
    const filesBefore = await fsp.readdir(agentsDir);
    await assert.rejects(
      () =>
        runMagpieAgentTask(
          {
            model: "openai/gpt-test",
            endpoint: "chat",
            workspaceRoot: deepSubDir,
            task: "hi",
            maxHistoryBytes: 1024,
            configOverrides: { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false },
          },
          env,
        ),
      (err) => err instanceof RangeError && err.code === "ERR_HISTORY_BUDGET_EXCEEDED",
    );
    const filesAfter = await fsp.readdir(agentsDir);
    assert.deepEqual(filesAfter, filesBefore, "Over-budget agent payload must not be written to disk");
  } finally {
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("concurrent appendSessionTurn calls serialize under lock, enforce full-payload byte budget, and preserve valid tool-call pairing", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-concurrent-trim-"));
  const dataDir = path.join(tmpDir, "data");
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const sessionsDir = path.join(dataDir, "sessions");

  try {
    // 1. Concurrent appends that fit within budget must retain all turns without lost updates
    await Promise.all([
      appendSessionTurn("fit-sess", "openai/gpt-test", "fit-u1", "fit-a1", env, { maxBytes: 4096 }),
      appendSessionTurn("fit-sess", "openai/gpt-test", "fit-u2", "fit-a2", env, { maxBytes: 4096 }),
      appendSessionTurn("fit-sess", "openai/gpt-test", "fit-u3", "fit-a3", env, { maxBytes: 4096 }),
    ]);
    const fitLoaded = await loadSessionHistory("fit-sess", env);
    assert.equal(fitLoaded.messages.length, 6, "All 3 concurrent turns must be preserved when within budget");
    assert.deepEqual(
      new Set(fitLoaded.messages.map((m) => m.content)),
      new Set(["fit-u1", "fit-a1", "fit-u2", "fit-a2", "fit-u3", "fit-a3"]),
    );

    // 2. Seed a session with tool-call/tool-result history, then fire concurrent appends that exceed budget
    const budget = 2048;
    await saveSessionHistory(
      "trim-sess",
      "openai/gpt-test",
      [
        { role: "user", content: `seed-user: ${"S".repeat(300)}` },
        {
          role: "assistant",
          content: "seed-call",
          tool_calls: [{ id: "tc_seed_1", type: "function", function: { name: "read_file", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "tc_seed_1", content: `seed-tool-result: ${"T".repeat(300)}` },
        { role: "assistant", content: `seed-final: ${"F".repeat(200)}` },
      ],
      env,
      { maxBytes: budget },
    );

    const results = await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        appendSessionTurn(
          "trim-sess",
          "openai/gpt-test",
          `并发提问-${idx}-${"问".repeat(120)}`,
          `并发回答-${idx}-${"答".repeat(120)}`,
          env,
          { maxBytes: budget },
        ),
      ),
    );

    for (const saved of results) {
      assert.equal(saved.backupRefreshed, true);
      assert.equal(saved.backupError, null);
      assert.ok(serializedPrettyJsonBytes(saved) <= budget, `Each locked append result must fit <= ${budget} bytes`);
    }

    const primaryPath = path.join(sessionsDir, "trim-sess.json");
    const backupPath = `${primaryPath}.bak`;
    const [primaryStat, backupStat] = await Promise.all([fsp.stat(primaryPath), fsp.stat(backupPath)]);
    assert.ok(primaryStat.size <= budget, `Expected primary <= ${budget} bytes, got ${primaryStat.size}`);
    assert.ok(backupStat.size <= budget, `Expected backup <= ${budget} bytes, got ${backupStat.size}`);

    const loaded = await loadSessionHistory("trim-sess", env);
    assertValidToolCallPairing(loaded.messages);
    assert.ok(loaded.messages.length >= 2, "Latest turn must remain after concurrent append + trimming");
    assert.ok(
      !loaded.messages.some((m) => String(m.content).includes("\uFFFD")),
      "Trimmed UTF-8 messages must not contain replacement characters",
    );
    assert.ok(
      loaded.messages.some((m) => String(m.content).includes("并发回答-")),
      "Surviving history must contain committed concurrent turns",
    );

    const dirEntries = await fsp.readdir(sessionsDir);
    const stray = dirEntries.filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));
    assert.deepEqual(stray, [], `Expected no stray .tmp/.lock files, found: ${stray.join(", ")}`);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("concurrent askMagpieModel calls with maxSessionHistoryBytes enforce byte budget and preserve post-commit backup refresh failure handling", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-ask-concurrent-trim-"));
  const dataDir = path.join(tmpDir, "data");
  const env = { ...process.env, PLUGIN_DATA: dataDir };
  const sessionsDir = path.join(dataDir, "sessions");
  const budget = 2048;

  const gateway = await createMockGatewayServer(async (body) => {
    const lastUser = body?.messages?.[body.messages.length - 1]?.content || "";
    const tag = String(lastUser).slice(0, 24);
    await new Promise((r) => setTimeout(r, 15));
    return {
      id: `cmpl_${Date.now()}`,
      model: "openai/gpt-test",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: `回复[${tag}]:${"汉".repeat(160)}` },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
  });

  const configOverrides = { baseUrl: gateway.baseUrl, apiKey: "test-key", stream: false };
  const origRename = fsp.rename;

  try {
    // 1. Concurrent askMagpieModel calls on the same session with a tight byte budget
    const [r1, r2, r3] = await Promise.all([
      askMagpieModel(
        {
          model: "openai/gpt-test",
          endpoint: "chat",
          sessionId: "ask-trim-sess",
          prompt: `turn-A ${"A".repeat(220)}`,
          maxSessionHistoryBytes: budget,
          configOverrides,
        },
        env,
      ),
      askMagpieModel(
        {
          model: "openai/gpt-test",
          endpoint: "chat",
          sessionId: "ask-trim-sess",
          prompt: `turn-B ${"B".repeat(220)}`,
          maxSessionHistoryBytes: budget,
          configOverrides,
        },
        env,
      ),
      askMagpieModel(
        {
          model: "openai/gpt-test",
          endpoint: "chat",
          sessionId: "ask-trim-sess",
          prompt: `turn-C ${"C".repeat(220)}`,
          maxSessionHistoryBytes: budget,
          configOverrides,
        },
        env,
      ),
    ]);

    assert.ok(r1.content.includes("turn-A"));
    assert.ok(r2.content.includes("turn-B"));
    assert.ok(r3.content.includes("turn-C"));

    const sessionPath = path.join(sessionsDir, "ask-trim-sess.json");
    const statAfterConcurrent = await fsp.stat(sessionPath);
    assert.ok(
      statAfterConcurrent.size <= budget,
      `Expected ask-trim-sess.json <= ${budget} bytes after concurrent turns, got ${statAfterConcurrent.size}`,
    );

    // 2. Post-commit .bak refresh EIO (Phase 3, after Phase 2 primary commit) during trimmed session append
    //    must not fail the turn and must emit the backup-refresh warning note.
    let primaryCommitted = false;
    let bakFailures = 0;
    fsp.rename = async (src, dst) => {
      const target = String(dst);
      if (target.endsWith("ask-trim-sess.json")) {
        const res = await origRename(src, dst);
        primaryCommitted = true;
        return res;
      }
      if (primaryCommitted && target.endsWith("ask-trim-sess.json.bak") && bakFailures === 0) {
        bakFailures++;
        throw Object.assign(new Error("simulated backup refresh EIO"), { code: "EIO" });
      }
      return origRename(src, dst);
    };

    const r4 = await askMagpieModel(
      {
        model: "openai/gpt-test",
        endpoint: "chat",
        sessionId: "ask-trim-sess",
        prompt: `turn-D-bak-eio ${"D".repeat(260)}`,
        maxSessionHistoryBytes: budget,
        configOverrides,
      },
      env,
    );

    assert.equal(bakFailures, 1);
    assert.ok(r4.content.includes("turn-D-bak-eio"));
    assert.ok(
      r4.notes.some(
        (n) =>
          n.includes('Session "ask-trim-sess" saved, but backup refresh failed') &&
          n.includes("simulated backup refresh EIO"),
      ),
      `Expected backup refresh failure note, got: ${JSON.stringify(r4.notes)}`,
    );

    const statAfterBakEio = await fsp.stat(sessionPath);
    assert.ok(
      statAfterBakEio.size <= budget,
      `Expected primary session <= ${budget} bytes after .bak EIO turn, got ${statAfterBakEio.size}`,
    );
    const loaded = await loadSessionHistory("ask-trim-sess", env);
    assert.ok(
      loaded.messages.some((m) => String(m.content).includes("turn-D-bak-eio")),
      "Primary session file must contain the committed turn even when post-commit .bak refresh failed",
    );
    assertValidToolCallPairing(loaded.messages);

    const dirEntries = await fsp.readdir(sessionsDir);
    const stray = dirEntries.filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));
    assert.deepEqual(stray, [], `Expected no stray .tmp/.lock files, found: ${stray.join(", ")}`);
  } finally {
    fsp.rename = origRename;
    await gateway.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("enforcePersistedHistoryBudget enforces exact pretty-JSON bytes, valid UTF-8, tool pairing, and ERR_HISTORY_BUDGET_EXCEEDED across all trimming steps", () => {
  const assertNoBrokenUtf8 = (text, label) => {
    const str = String(text ?? "");
    assert.ok(!str.includes("\uFFFD"), `${label} must not contain replacement character`);
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
        assert.ok(next >= 0xdc00 && next <= 0xdfff, `${label} must not contain lone high surrogate at ${i}`);
        i++;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), `${label} must not contain lone low surrogate at ${i}`);
      }
    }
  };

  // Step 0: Already within budget (no trimming)
  const smallPayload = {
    agentId: "step0",
    model: "openai/gpt-test",
    lastSummary: "short",
    messages: [{ role: "user", content: "hello" }],
  };
  const res0 = enforcePersistedHistoryBudget(smallPayload, 2048);
  assert.equal(res0.totalBytes, serializedPrettyJsonBytes(smallPayload));
  assert.ok(res0.totalBytes <= 2048);
  assert.equal(res0.droppedGroups, 0);
  assert.equal(res0.truncated, false);
  assert.deepEqual(res0.trimmedFields, []);

  // Step 1 (fitsWithoutSummaries) with emoji surrogate pairs and JSON-escaped chars
  const step1Payload = {
    agentId: "step1",
    model: "openai/gpt-test",
    lastSummary: '🚀"escaped\\line\n中'.repeat(200),
    messages: [{ role: "user", content: "keep me" }],
  };
  const res1 = enforcePersistedHistoryBudget(step1Payload, 1024);
  assert.equal(res1.totalBytes, serializedPrettyJsonBytes(step1Payload));
  assert.ok(res1.totalBytes <= 1024);
  assert.equal(res1.droppedGroups, 0);
  assert.equal(res1.truncated, true);
  assert.deepEqual(res1.trimmedFields, ["lastSummary"]);
  assertNoBrokenUtf8(step1Payload.lastSummary, "step1 lastSummary");

  // Step 2: Drop oldest atomic groups while keeping assistant+tool pairs intact
  const step2Messages = [{ role: "system", content: "sys prompt" }];
  for (let i = 0; i < 12; i++) {
    step2Messages.push(
      { role: "user", content: `user-${i}-${"U".repeat(300)}` },
      {
        role: "assistant",
        content: `call-${i}`,
        tool_calls: [{ id: `tc_${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: `tc_${i}`, content: `result-${i}-${"R".repeat(300)}` },
    );
  }
  const step2Payload = {
    agentId: "step2",
    model: "openai/gpt-test",
    lastSummary: "S".repeat(1500),
    messages: step2Messages,
  };
  const res2 = enforcePersistedHistoryBudget(step2Payload, 4096);
  assert.equal(res2.totalBytes, serializedPrettyJsonBytes(step2Payload));
  assert.ok(res2.totalBytes <= 4096);
  assert.ok(res2.droppedGroups > 0);
  assertValidToolCallPairing(step2Payload.messages);

  // Step 4: Single atomic group with native caches, reasoning_content, array content, and multi-byte tool output
  const step4Payload = {
    agentId: "step4",
    model: "openai/gpt-test",
    lastSummary: "summary",
    messages: [
      {
        role: "assistant",
        content: [
          { type: "text", text: `Assistant text ${"🚀中".repeat(120)}` },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        ],
        reasoning_content: "R".repeat(600),
        _nativeResponsesItems: [{ type: "message", text: "N".repeat(600) }],
        _nativeAnthropicBlocks: [{ type: "text", text: "B".repeat(600) }],
        tool_calls: [{ id: "tc_only", type: "function", function: { name: "run", arguments: "{}" } }],
      },
      {
        role: "tool",
        tool_call_id: "tc_only",
        content: `Tool output: ${'🔥"quote\\slash\n汉'.repeat(400)}`,
      },
    ],
  };
  const res4 = enforcePersistedHistoryBudget(step4Payload, 1024);
  assert.equal(res4.totalBytes, serializedPrettyJsonBytes(step4Payload));
  assert.ok(res4.totalBytes <= 1024);
  assert.equal(res4.droppedGroups, 0);
  assert.equal(res4.truncated, true);
  assertValidToolCallPairing(step4Payload.messages);
  for (const m of step4Payload.messages) {
    assertNoBrokenUtf8(m.content, `step4 ${m.role} content`);
  }

  // Step 5 & Step 6: Oversized system message + optional string, array, and object metadata (with undefined entry)
  const step56Payload = {
    agentId: "step56",
    model: "openai/gpt-test",
    filesRead: Array.from({ length: 40 }, (_, i) => `src/file-${i}.mjs`),
    injectedSeedFiles: {
      "/tmp/a.txt": "a".repeat(80),
      "/tmp/ignored.txt": undefined,
      "/tmp/b.txt": "b".repeat(80),
      "/tmp/c.txt": "c".repeat(80),
    },
    usage: "U".repeat(400),
    messages: [
      { role: "system", content: `System: ${"系".repeat(500)}` },
      { role: "user", content: `User: ${"用".repeat(200)}` },
    ],
  };
  const res56 = enforcePersistedHistoryBudget(step56Payload, 900);
  assert.equal(res56.totalBytes, serializedPrettyJsonBytes(step56Payload));
  assert.ok(res56.totalBytes <= 900);
  assert.equal(res56.truncated, true);
  for (const m of step56Payload.messages) {
    assertNoBrokenUtf8(m.content, `step56 ${m.role} content`);
  }

  // Step 7: Last-resort drops of remaining group and system message
  const step7Payload = {
    agentId: "step7",
    model: "openai/gpt-test",
    workspaceRoot: "/tmp/ws",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ],
  };
  const baseEmptyBytes = serializedPrettyJsonBytes({ ...step7Payload, messages: [] });
  const res7 = enforcePersistedHistoryBudget(step7Payload, baseEmptyBytes + 10);
  assert.equal(res7.totalBytes, serializedPrettyJsonBytes(step7Payload));
  assert.ok(res7.totalBytes <= baseEmptyBytes + 10);
  assert.deepEqual(step7Payload.messages, []);
  assert.equal(res7.droppedGroups, 1);

  // Step 8: Required fields alone exceed budget -> ERR_HISTORY_BUDGET_EXCEEDED
  const step8Payload = {
    agentId: "step8",
    model: "openai/gpt-test",
    workspaceRoot: "/".repeat(600),
    messages: [{ role: "user", content: "hi" }],
  };
  assert.throws(
    () => enforcePersistedHistoryBudget(step8Payload, 256),
    (err) => {
      assert.ok(err instanceof RangeError);
      assert.equal(err.code, "ERR_HISTORY_BUDGET_EXCEEDED");
      assert.equal(err.budget, 256);
      assert.ok(err.totalBytes > 256);
      return true;
    },
  );
});

test("enforcePersistedHistoryBudget scales sub-linearly in serialization work for multi-turn trimming and oversized single-message shrinking", (t) => {
  const measureSerializationWork = (fn) => {
    const originalStringify = JSON.stringify;
    let stringifyCalls = 0;
    let serializedChars = 0;
    JSON.stringify = function (...args) {
      const output = originalStringify.apply(this, args);
      stringifyCalls++;
      if (typeof output === "string") {
        serializedChars += output.length;
      }
      return output;
    };
    const t0 = performance.now();
    try {
      const result = fn();
      return {
        result,
        stringifyCalls,
        serializedChars,
        elapsedMs: performance.now() - t0,
      };
    } finally {
      JSON.stringify = originalStringify;
    }
  };

  const buildTurnPayload = (turns) => {
    const messages = [{ role: "system", content: "You are a helpful coding assistant." }];
    for (let i = 0; i < turns; i++) {
      messages.push({ role: "user", content: `Turn ${i} user prompt: ${"u".repeat(1200)}` });
      messages.push({
        role: "assistant",
        content: `Calling tool for turn ${i}`,
        tool_calls: [
          {
            id: `tc_${i}`,
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ path: `src/file_${i}.mjs` }) },
          },
        ],
      });
      messages.push({ role: "tool", tool_call_id: `tc_${i}`, content: `Tool result ${i}: ${"r".repeat(1200)}` });
    }
    return {
      agentId: `bench_${turns}`,
      model: "openai/gpt-test",
      workspaceRoot: "/tmp/ws",
      lastSummary: "Summary text",
      messages,
    };
  };

  const assertTurnScaling = (
    enforcer,
    { turnsList, smallTurns, largeTurns, budgetBytes, maxCharRatio = 2, maxCallRatio = 2 },
  ) => {
    const metrics = new Map();
    for (const turns of turnsList) {
      const payload = buildTurnPayload(turns);
      const work = measureSerializationWork(() => enforcer(payload, budgetBytes));
      metrics.set(turns, work);

      const exactBytes = serializedPrettyJsonBytes(payload);
      assert.equal(work.result.totalBytes, exactBytes, `Expected exact totalBytes for ${turns} turns`);
      assert.ok(exactBytes <= budgetBytes, `Expected ${turns}-turn payload <= ${budgetBytes} bytes, got ${exactBytes}`);
      assertValidToolCallPairing(payload.messages);
    }

    const smallWork = metrics.get(smallTurns);
    const largeWork = metrics.get(largeTurns);
    assert.ok(smallWork && largeWork, `Missing metrics for ${smallTurns} or ${largeTurns} turns`);

    const charRatio = largeWork.serializedChars / smallWork.serializedChars;
    const callRatio = largeWork.stringifyCalls / smallWork.stringifyCalls;
    assert.ok(
      charRatio <= maxCharRatio,
      `Expected serialized character growth from ${smallTurns} to ${largeTurns} turns <= ${maxCharRatio}x, got ${charRatio.toFixed(2)}x (${smallWork.serializedChars} -> ${largeWork.serializedChars} chars)`,
    );
    assert.ok(
      callRatio <= maxCallRatio,
      `Expected JSON.stringify call growth from ${smallTurns} to ${largeTurns} turns <= ${maxCallRatio}x, got ${callRatio.toFixed(2)}x (${smallWork.stringifyCalls} -> ${largeWork.stringifyCalls} calls)`,
    );
    return metrics;
  };

  const budget256KiB = 256 * 1024;
  // Warm up V8 JIT before collecting benchmark diagnostics
  enforcePersistedHistoryBudget(buildTurnPayload(20), budget256KiB);

  const prodMetrics = assertTurnScaling(enforcePersistedHistoryBudget, {
    turnsList: [50, 100, 200, 400],
    smallTurns: 100,
    largeTurns: 400,
    budgetBytes: budget256KiB,
  });

  // Verify the scaling assertion independently catches a naive repeated full-serialization implementation
  const naiveRepeatedFullSerializeEnforcer = (payload, maxBytes) => {
    const { systemMessages, groups } = partitionAndGroupMessages(payload.messages, { dropOrphanToolGroups: true });
    const kept = groups.slice();
    let droppedGroups = 0;
    payload.messages = [...systemMessages, ...kept.flat()];
    let totalBytes = serializedPrettyJsonBytes(payload);
    while (kept.length > 1 && totalBytes > maxBytes) {
      kept.shift();
      droppedGroups++;
      payload.messages = [...systemMessages, ...kept.flat()];
      totalBytes = serializedPrettyJsonBytes(payload);
    }
    return { totalBytes, droppedGroups, truncated: false, trimmedFields: [] };
  };

  const controlConfig = {
    turnsList: [20, 80],
    smallTurns: 20,
    largeTurns: 80,
    budgetBytes: 32 * 1024,
  };
  assertTurnScaling(enforcePersistedHistoryBudget, controlConfig);
  assert.throws(
    () => assertTurnScaling(naiveRepeatedFullSerializeEnforcer, controlConfig),
    /Expected serialized character growth|Expected JSON\.stringify call growth/,
    "Expected repeated full-serialization implementation to fail scaling assertion",
  );

  // Oversized single-message shrinking to 64 KiB budget: verify O(1) serialization work across 512 KiB -> 2048 KiB
  const budget64KiB = 64 * 1024;
  const singleMetrics = new Map();
  for (const sizeKiB of [512, 2048]) {
    const payload = {
      agentId: `bench_${sizeKiB}k`,
      model: "openai/gpt-test",
      workspaceRoot: "/tmp/ws",
      messages: [{ role: "user", content: "A".repeat(sizeKiB * 1024) }],
    };
    const work = measureSerializationWork(() => enforcePersistedHistoryBudget(payload, budget64KiB));
    singleMetrics.set(sizeKiB, work);

    const exactBytes = serializedPrettyJsonBytes(payload);
    assert.equal(work.result.totalBytes, exactBytes);
    assert.ok(exactBytes <= budget64KiB, `Expected ${sizeKiB} KiB message shrunk <= ${budget64KiB}, got ${exactBytes}`);
    assert.equal(work.result.truncated, true);
  }

  const work512 = singleMetrics.get(512);
  const work2048 = singleMetrics.get(2048);
  assert.ok(
    work2048.serializedChars <= work512.serializedChars * 1.5,
    `Expected 2048 KiB shrink serialization work <= 1.5x of 512 KiB (${work512.serializedChars} -> ${work2048.serializedChars} chars)`,
  );
  assert.ok(
    work2048.stringifyCalls <= work512.stringifyCalls * 1.5,
    `Expected 2048 KiB shrink stringify calls <= 1.5x of 512 KiB (${work512.stringifyCalls} -> ${work2048.stringifyCalls} calls)`,
  );
  assert.ok(
    work2048.serializedChars < 2048 * 1024,
    `Expected 2048 KiB single-message shrink to avoid full-message serialization (< ${2048 * 1024} chars), got ${work2048.serializedChars}`,
  );

  // Emit wall-clock timings as benchmark diagnostics rather than flaky CI timing assertions
  const turnSummary = [50, 100, 200, 400]
    .map((turns) => {
      const m = prodMetrics.get(turns);
      return `${turns}t=${m.elapsedMs.toFixed(2)}ms (${m.stringifyCalls} calls, ${m.serializedChars} chars)`;
    })
    .join(", ");
  t.diagnostic(`multi-turn 256KiB benchmark: ${turnSummary}`);
  t.diagnostic(
    `single-msg 64KiB benchmark: 512KiB=${work512.elapsedMs.toFixed(2)}ms (${work512.stringifyCalls} calls, ${work512.serializedChars} chars), 2048KiB=${work2048.elapsedMs.toFixed(2)}ms (${work2048.stringifyCalls} calls, ${work2048.serializedChars} chars)`,
  );
});
