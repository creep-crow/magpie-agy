import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_TOS_BLOCKED_PROVIDERS } from "./config.mjs";
import { clearModelCache, fetchMagpieModels, invokeMagpieRaw } from "./magpie-client.mjs";

function sha256Hex(value) {
  return crypto
    .createHash("sha256")
    .update(String(value ?? ""), "utf8")
    .digest("hex");
}

async function startMockGateway(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function waitForFile(filePath, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await fsp.readFile(filePath, "utf8");
    } catch {
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

function makeConfig(overrides = {}) {
  return {
    baseUrl: "http://127.0.0.1:3425",
    apiKey: "default-key",
    defaultModel: "codex/gpt-6.2-sol",
    defaultReasoningEffort: "",
    stream: false,
    autoFallback: false,
    timeoutMs: 5000,
    tosBlockedProviders: ["agy", "antigravity"],
    aliases: {},
    modelsCachePath: "",
    ...overrides,
  };
}

test("sequential fetchMagpieModels isolates in-memory cache by apiKey and preserves pricing metadata", async (t) => {
  clearModelCache();
  let requestCount = 0;
  const authHeadersSeen = [];

  const gw = await startMockGateway((req, res) => {
    requestCount++;
    const auth = req.headers.authorization || "";
    authHeadersSeen.push(auth);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (auth === "Bearer secret-key-alpha") {
      res.end(
        JSON.stringify({
          data: [
            { id: "codex/alpha-model", owned_by: "codex", pricing: { prompt: 0.001, completion: 0.002 } },
            { id: "agy/internal", owned_by: "agy" },
          ],
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        data: [{ id: "cpa/beta-model", owned_by: "cpa", pricing: { prompt: 0.005, completion: 0.01 } }],
      }),
    );
  });
  t.after(() => gw.close());

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-cache-apikey-"));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const cachePath = path.join(tmpDir, "models-cache.json");

  const cfgA = makeConfig({ baseUrl: gw.baseUrl, apiKey: "secret-key-alpha", modelsCachePath: cachePath });
  const cfgB = makeConfig({ baseUrl: gw.baseUrl, apiKey: "secret-key-beta", modelsCachePath: cachePath });

  const resA1 = await fetchMagpieModels({ config: cfgA });
  assert.equal(resA1.cached, false);
  assert.deepEqual(
    resA1.allowedModels.map((m) => m.id),
    ["codex/alpha-model"],
  );
  assert.deepEqual(
    resA1.blockedModels.map((m) => m.id),
    ["agy/internal"],
  );
  assert.equal(resA1.allowedModels[0].pricing.prompt, 0.001);

  // Different apiKey on same baseUrl must NOT reuse cfgA's cache entry
  const resB1 = await fetchMagpieModels({ config: cfgB });
  assert.equal(resB1.cached, false);
  assert.deepEqual(
    resB1.allowedModels.map((m) => m.id),
    ["cpa/beta-model"],
  );
  assert.equal(resB1.allowedModels[0].pricing.prompt, 0.005);
  assert.equal(requestCount, 2);

  // Repeated calls for both keys hit memory-fresh with their own isolated catalogs
  const resA2 = await fetchMagpieModels({ config: cfgA });
  const resB2 = await fetchMagpieModels({ config: cfgB });
  assert.equal(resA2.cached, true);
  assert.equal(resA2.cacheMode, "memory-fresh");
  assert.deepEqual(
    resA2.allowedModels.map((m) => m.id),
    ["codex/alpha-model"],
  );
  assert.equal(resB2.cached, true);
  assert.equal(resB2.cacheMode, "memory-fresh");
  assert.deepEqual(
    resB2.allowedModels.map((m) => m.id),
    ["cpa/beta-model"],
  );
  assert.equal(requestCount, 2);
  assert.deepEqual(authHeadersSeen, ["Bearer secret-key-alpha", "Bearer secret-key-beta"]);
});

test("sequential fetchMagpieModels isolates by tosBlockedProviders and canonicalizes equivalent policies", async (t) => {
  clearModelCache();
  let requestCount = 0;

  const gw = await startMockGateway((_req, res) => {
    requestCount++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "codex/gpt-6.2-sol", owned_by: "codex" },
          { id: "cpa/claude-opus-5-5", owned_by: "cpa" },
          { id: "agy/native-model", owned_by: "agy" },
        ],
      }),
    );
  });
  t.after(() => gw.close());

  const cfgDefault = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: "shared-key",
    tosBlockedProviders: ["agy"],
  });
  const cfgStrict = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: "shared-key",
    tosBlockedProviders: ["agy", "cpa"],
  });
  const cfgStrictEquivalent = makeConfig({
    baseUrl: `${gw.baseUrl}/v1/`,
    apiKey: "shared-key",
    tosBlockedProviders: [" CPA ", "AGY", "cpa"],
  });

  const res1 = await fetchMagpieModels({ config: cfgDefault });
  assert.equal(res1.cached, false);
  assert.deepEqual(
    res1.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol", "cpa/claude-opus-5-5"],
  );
  assert.deepEqual(
    res1.blockedModels.map((m) => m.id),
    ["agy/native-model"],
  );

  const res2 = await fetchMagpieModels({ config: cfgStrict });
  assert.equal(res2.cached, false);
  assert.deepEqual(
    res2.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    res2.blockedModels.map((m) => m.id),
    ["cpa/claude-opus-5-5", "agy/native-model"],
  );
  assert.equal(requestCount, 2);

  // Equivalent policy (different casing, order, duplicates, and trailing /v1/) hits memory-fresh
  const res3 = await fetchMagpieModels({ config: cfgStrictEquivalent });
  assert.equal(res3.cached, true);
  assert.equal(res3.cacheMode, "memory-fresh");
  assert.deepEqual(
    res3.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.equal(requestCount, 2);
});

test("in-memory modelCache is bounded and evicts oldest entries", async (t) => {
  clearModelCache();
  let requestCount = 0;

  const gw = await startMockGateway((req, res) => {
    requestCount++;
    const key = String(req.headers.authorization || "").replace(/^Bearer\s+/, "");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: `codex/model-${key}`, owned_by: "codex" }] }));
  });
  t.after(() => gw.close());

  // Populate 65 distinct keys (MAX_MODEL_CACHE_ENTRIES is 64)
  for (let i = 0; i < 65; i++) {
    const cfg = makeConfig({ baseUrl: gw.baseUrl, apiKey: `key-${i}` });
    const res = await fetchMagpieModels({ config: cfg });
    assert.equal(res.cached, false);
    assert.equal(res.allowedModels[0].id, `codex/model-key-${i}`);
  }
  assert.equal(requestCount, 65);

  // Most recent key (key-64) should still be cached
  const latestRes = await fetchMagpieModels({
    config: makeConfig({ baseUrl: gw.baseUrl, apiKey: "key-64" }),
  });
  assert.equal(latestRes.cached, true);
  assert.equal(latestRes.cacheMode, "memory-fresh");
  assert.equal(requestCount, 65);

  // Oldest key (key-0) should have been evicted and require a network fetch
  const oldestRes = await fetchMagpieModels({
    config: makeConfig({ baseUrl: gw.baseUrl, apiKey: "key-0" }),
  });
  assert.equal(oldestRes.cached, false);
  assert.equal(requestCount, 66);
});

test("concurrent fetchMagpieModels coalesces identical callers and isolates distinct baseUrl, apiKey, and tosBlockedProviders", async (t) => {
  clearModelCache();
  let gw1Requests = 0;
  let gw2Requests = 0;

  const makeDelayedHandler = (counterFn, prefix) => (req, res) => {
    counterFn();
    const auth = req.headers.authorization || "";
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: `codex/${prefix}-${auth.replace(/^Bearer\s+/, "")}`, owned_by: "codex" },
            { id: `cpa/${prefix}-shared`, owned_by: "cpa" },
          ],
        }),
      );
    }, 60);
  };

  const gw1 = await startMockGateway(
    makeDelayedHandler(() => {
      gw1Requests++;
    }, "gw1"),
  );
  const gw2 = await startMockGateway(
    makeDelayedHandler(() => {
      gw2Requests++;
    }, "gw2"),
  );
  t.after(() => Promise.all([gw1.close(), gw2.close()]));

  // 1. Identical concurrent calls share ONE fetch
  const cfgSame = makeConfig({ baseUrl: gw1.baseUrl, apiKey: "same-key", tosBlockedProviders: ["agy"] });
  const [same1, same2, same3] = await Promise.all([
    fetchMagpieModels({ config: cfgSame }),
    fetchMagpieModels({ config: cfgSame }),
    fetchMagpieModels({ config: { ...cfgSame, tosBlockedProviders: ["AGY"] } }),
  ]);
  assert.equal(gw1Requests, 1);
  assert.deepEqual(same1.allowedModels, same2.allowedModels);
  assert.deepEqual(same1.allowedModels, same3.allowedModels);

  // 2. Concurrent calls differing in baseUrl, apiKey, or tosBlockedProviders execute independently
  clearModelCache();
  gw1Requests = 0;
  gw2Requests = 0;

  const cfgGw1KeyA = makeConfig({ baseUrl: gw1.baseUrl, apiKey: "key-a", tosBlockedProviders: ["agy"] });
  const cfgGw1KeyB = makeConfig({ baseUrl: gw1.baseUrl, apiKey: "key-b", tosBlockedProviders: ["agy"] });
  const cfgGw1KeyAStrict = makeConfig({ baseUrl: gw1.baseUrl, apiKey: "key-a", tosBlockedProviders: ["agy", "cpa"] });
  const cfgGw2KeyA = makeConfig({ baseUrl: gw2.baseUrl, apiKey: "key-a", tosBlockedProviders: ["agy"] });

  const [r1, r2, r3, r4] = await Promise.all([
    fetchMagpieModels({ config: cfgGw1KeyA }),
    fetchMagpieModels({ config: cfgGw1KeyB }),
    fetchMagpieModels({ config: cfgGw1KeyAStrict }),
    fetchMagpieModels({ config: cfgGw2KeyA }),
  ]);

  assert.equal(gw1Requests, 3);
  assert.equal(gw2Requests, 1);
  assert.deepEqual(
    r1.allowedModels.map((m) => m.id),
    ["codex/gw1-key-a", "cpa/gw1-shared"],
  );
  assert.deepEqual(
    r2.allowedModels.map((m) => m.id),
    ["codex/gw1-key-b", "cpa/gw1-shared"],
  );
  assert.deepEqual(
    r3.allowedModels.map((m) => m.id),
    ["codex/gw1-key-a"],
  );
  assert.deepEqual(
    r3.blockedModels.map((m) => m.id),
    ["cpa/gw1-shared"],
  );
  assert.deepEqual(
    r4.allowedModels.map((m) => m.id),
    ["codex/gw2-key-a", "cpa/gw2-shared"],
  );
});

test("disk cache validates baseUrl and SHA-256 apiKeyFingerprint, re-partitions on reload, and never persists raw apiKey", async (t) => {
  clearModelCache();
  let requestCount = 0;
  const secretKeyA = "sk-super-secret-alpha-9999";
  const secretKeyB = "sk-super-secret-beta-8888";

  const gw = await startMockGateway((req, res) => {
    requestCount++;
    const auth = req.headers.authorization || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    if (auth === `Bearer ${secretKeyA}`) {
      res.end(
        JSON.stringify({
          data: [
            { id: "codex/from-key-a", owned_by: "codex" },
            { id: "cpa/from-key-a", owned_by: "cpa" },
          ],
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        data: [{ id: "codex/from-key-b", owned_by: "codex" }],
      }),
    );
  });
  t.after(() => gw.close());

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "magpie-disk-cache-"));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const cachePath = path.join(tmpDir, "models-cache.json");

  const cfgA = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: secretKeyA,
    tosBlockedProviders: ["agy"],
    modelsCachePath: cachePath,
  });

  // Populate disk cache with key A
  const initial = await fetchMagpieModels({ config: cfgA });
  assert.equal(initial.cached, false);
  assert.equal(requestCount, 1);

  const rawDiskText = await waitForFile(cachePath);
  // Plaintext secret must never appear on disk
  assert.equal(rawDiskText.includes(secretKeyA), false);
  const parsedDisk = JSON.parse(rawDiskText);
  assert.equal(parsedDisk.baseUrl, gw.baseUrl);
  assert.equal(parsedDisk.apiKeyFingerprint, sha256Hex(secretKeyA));

  // Simulate cold start with same key A + stricter tosBlockedProviders -> loads from disk & re-partitions
  clearModelCache();
  const coldSameKeyStricter = await fetchMagpieModels({
    config: makeConfig({
      baseUrl: gw.baseUrl,
      apiKey: secretKeyA,
      tosBlockedProviders: ["agy", "cpa"],
      modelsCachePath: cachePath,
    }),
  });
  assert.equal(coldSameKeyStricter.cached, true);
  assert.equal(requestCount, 1);
  assert.deepEqual(
    coldSameKeyStricter.allowedModels.map((m) => m.id),
    ["codex/from-key-a"],
  );
  assert.deepEqual(
    coldSameKeyStricter.blockedModels.map((m) => m.id),
    ["cpa/from-key-a"],
  );

  // Simulate cold start with DIFFERENT key B against SAME baseUrl -> must reject disk cache and fetch
  clearModelCache();
  const coldDiffKey = await fetchMagpieModels({
    config: makeConfig({
      baseUrl: gw.baseUrl,
      apiKey: secretKeyB,
      tosBlockedProviders: ["agy"],
      modelsCachePath: cachePath,
    }),
  });
  assert.equal(coldDiffKey.cached, false);
  assert.equal(requestCount, 2);
  assert.deepEqual(
    coldDiffKey.allowedModels.map((m) => m.id),
    ["codex/from-key-b"],
  );

  // Legacy disk cache (missing apiKeyFingerprint) must be rejected
  clearModelCache();
  await fsp.writeFile(
    cachePath,
    JSON.stringify({
      baseUrl: gw.baseUrl,
      savedAt: Date.now(),
      data: [{ id: "codex/legacy-stale", owned_by: "codex" }],
    }),
    "utf8",
  );
  const afterLegacy = await fetchMagpieModels({ config: cfgA });
  assert.equal(afterLegacy.cached, false);
  assert.equal(requestCount, 3);
  assert.deepEqual(
    afterLegacy.allowedModels.map((m) => m.id),
    ["codex/from-key-a", "cpa/from-key-a"],
  );
});

test("invokeMagpieRaw fallback metadata lookup uses caller-isolated modelCache entry", async (t) => {
  clearModelCache();

  const gw = await startMockGateway((req, res) => {
    if (req.url === "/v1/models") {
      const auth = req.headers.authorization || "";
      res.writeHead(200, { "Content-Type": "application/json" });
      const promptRate = auth === "Bearer key-cheap" ? 0.0001 : 0.01;
      res.end(
        JSON.stringify({
          data: [
            {
              id: "codex/shared-model",
              owned_by: "codex",
              native_endpoints: ["/v1/chat/completions"],
              pricing: { prompt: promptRate, completion: promptRate },
            },
          ],
        }),
      );
      return;
    }

    // /v1/chat/completions
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        model: "codex/shared-model",
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 1000, completion_tokens: 0 },
      }),
    );
  });
  t.after(() => gw.close());

  const cfgCheap = makeConfig({ baseUrl: gw.baseUrl, apiKey: "key-cheap" });
  const cfgExpensive = makeConfig({ baseUrl: gw.baseUrl, apiKey: "key-expensive" });

  await fetchMagpieModels({ config: cfgCheap });
  await fetchMagpieModels({ config: cfgExpensive });

  const cheapRes = await invokeMagpieRaw({
    config: cfgCheap,
    modelId: "codex/shared-model",
    messages: [{ role: "user", content: "hi" }],
    endpoint: "chat",
  });
  const expensiveRes = await invokeMagpieRaw({
    config: cfgExpensive,
    modelId: "codex/shared-model",
    messages: [{ role: "user", content: "hi" }],
    endpoint: "chat",
  });

  assert.equal(cheapRes.estimatedCostUsd, 0.1);
  assert.equal(expensiveRes.estimatedCostUsd, 10);
});

test("cold and warm cache return identical models in both call orders for whitespace/case-variant tosBlockedProviders", async (t) => {
  let requestCount = 0;
  const gw = await startMockGateway((_req, res) => {
    requestCount++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "codex/gpt-6.2-sol", owned_by: "codex" },
          { id: "cpa/claude-opus-5-5", owned_by: "cpa" },
          { id: "agy/native-model", owned_by: "agy" },
        ],
      }),
    );
  });
  t.after(() => gw.close());

  const paddedUppercaseCfg = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: "norm-order-key",
    tosBlockedProviders: [" CPA ", " AGY ", "cpa"],
  });
  const canonicalLowercaseCfg = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: "norm-order-key",
    tosBlockedProviders: ["agy", "cpa"],
  });

  // Order 1: cold padded uppercase -> warm canonical lowercase -> cold canonical lowercase
  clearModelCache();
  requestCount = 0;
  const order1Cold = await fetchMagpieModels({ config: paddedUppercaseCfg });
  assert.equal(order1Cold.cached, false);
  assert.deepEqual(
    order1Cold.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    order1Cold.blockedModels.map((m) => m.id),
    ["cpa/claude-opus-5-5", "agy/native-model"],
  );
  assert.equal(requestCount, 1);

  const order1Warm = await fetchMagpieModels({ config: canonicalLowercaseCfg });
  assert.equal(order1Warm.cached, true);
  assert.equal(order1Warm.cacheMode, "memory-fresh");
  assert.deepEqual(
    order1Warm.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    order1Warm.blockedModels.map((m) => m.id),
    ["cpa/claude-opus-5-5", "agy/native-model"],
  );
  assert.equal(requestCount, 1);

  clearModelCache();
  const order1FreshCanonical = await fetchMagpieModels({ config: canonicalLowercaseCfg });
  assert.equal(order1FreshCanonical.cached, false);
  assert.deepEqual(
    order1FreshCanonical.allowedModels.map((m) => m.id),
    order1Warm.allowedModels.map((m) => m.id),
  );
  assert.deepEqual(
    order1FreshCanonical.blockedModels.map((m) => m.id),
    order1Warm.blockedModels.map((m) => m.id),
  );
  assert.equal(requestCount, 2);

  // Order 2: cold canonical lowercase -> warm padded uppercase -> cold padded uppercase
  clearModelCache();
  requestCount = 0;
  const order2Cold = await fetchMagpieModels({ config: canonicalLowercaseCfg });
  assert.equal(order2Cold.cached, false);
  assert.deepEqual(
    order2Cold.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    order2Cold.blockedModels.map((m) => m.id),
    ["cpa/claude-opus-5-5", "agy/native-model"],
  );
  assert.equal(requestCount, 1);

  const order2Warm = await fetchMagpieModels({ config: paddedUppercaseCfg });
  assert.equal(order2Warm.cached, true);
  assert.equal(order2Warm.cacheMode, "memory-fresh");
  assert.deepEqual(
    order2Warm.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    order2Warm.blockedModels.map((m) => m.id),
    ["cpa/claude-opus-5-5", "agy/native-model"],
  );
  assert.equal(requestCount, 1);

  clearModelCache();
  const order2FreshPadded = await fetchMagpieModels({ config: paddedUppercaseCfg });
  assert.equal(order2FreshPadded.cached, false);
  assert.deepEqual(
    order2FreshPadded.allowedModels.map((m) => m.id),
    order2Warm.allowedModels.map((m) => m.id),
  );
  assert.deepEqual(
    order2FreshPadded.blockedModels.map((m) => m.id),
    order2Warm.blockedModels.map((m) => m.id),
  );
  assert.equal(requestCount, 2);
});

test("omitted tosBlockedProviders uses DEFAULT_TOS_BLOCKED_PROVIDERS consistently and never collides with explicit empty list", async (t) => {
  let requestCount = 0;
  const gw = await startMockGateway((_req, res) => {
    requestCount++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { id: "codex/gpt-6.2-sol", owned_by: "codex" },
          { id: "agy/native-model", owned_by: "agy" },
        ],
      }),
    );
  });
  t.after(() => gw.close());

  const omittedCfg = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: "default-policy-key",
    tosBlockedProviders: undefined,
  });
  const explicitDefaultCfg = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: "default-policy-key",
    tosBlockedProviders: [...DEFAULT_TOS_BLOCKED_PROVIDERS],
  });
  const emptyCfg = makeConfig({
    baseUrl: gw.baseUrl,
    apiKey: "default-policy-key",
    tosBlockedProviders: [],
  });

  // Order 1: omitted -> explicit empty -> explicit default
  clearModelCache();
  requestCount = 0;
  const omittedRes1 = await fetchMagpieModels({ config: omittedCfg });
  assert.equal(omittedRes1.cached, false);
  assert.deepEqual(
    omittedRes1.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    omittedRes1.blockedModels.map((m) => m.id),
    ["agy/native-model"],
  );
  assert.equal(requestCount, 1);

  const emptyRes1 = await fetchMagpieModels({ config: emptyCfg });
  assert.equal(emptyRes1.cached, false);
  assert.deepEqual(
    emptyRes1.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol", "agy/native-model"],
  );
  assert.deepEqual(
    emptyRes1.blockedModels.map((m) => m.id),
    [],
  );
  assert.equal(requestCount, 2);

  const explicitDefaultRes1 = await fetchMagpieModels({ config: explicitDefaultCfg });
  assert.equal(explicitDefaultRes1.cached, true);
  assert.equal(explicitDefaultRes1.cacheMode, "memory-fresh");
  assert.deepEqual(
    explicitDefaultRes1.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    explicitDefaultRes1.blockedModels.map((m) => m.id),
    ["agy/native-model"],
  );
  assert.equal(requestCount, 2);

  // Order 2: explicit empty -> omitted
  clearModelCache();
  requestCount = 0;
  const emptyRes2 = await fetchMagpieModels({ config: emptyCfg });
  assert.equal(emptyRes2.cached, false);
  assert.deepEqual(
    emptyRes2.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol", "agy/native-model"],
  );
  assert.deepEqual(
    emptyRes2.blockedModels.map((m) => m.id),
    [],
  );
  assert.equal(requestCount, 1);

  const omittedRes2 = await fetchMagpieModels({ config: omittedCfg });
  assert.equal(omittedRes2.cached, false);
  assert.deepEqual(
    omittedRes2.allowedModels.map((m) => m.id),
    ["codex/gpt-6.2-sol"],
  );
  assert.deepEqual(
    omittedRes2.blockedModels.map((m) => m.id),
    ["agy/native-model"],
  );
  assert.equal(requestCount, 2);
});
