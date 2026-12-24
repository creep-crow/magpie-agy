import assert from "node:assert/strict";
import test from "node:test";
import { mapWithConcurrency } from "./concurrency.mjs";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("mapWithConcurrency returns empty array for empty or non-array inputs", async () => {
  let calls = 0;
  const worker = async (item) => {
    calls += 1;
    return item;
  };

  assert.deepEqual(await mapWithConcurrency([], 4, worker), []);
  assert.deepEqual(await mapWithConcurrency(null, 4, worker), []);
  assert.deepEqual(await mapWithConcurrency(undefined, 4, worker), []);
  assert.deepEqual(await mapWithConcurrency("abc", 4, worker), []);
  assert.deepEqual(await mapWithConcurrency(42, 4, worker), []);
  assert.deepEqual(await mapWithConcurrency({ length: 2 }, 4, worker), []);
  assert.equal(calls, 0);
});

test("mapWithConcurrency preserves input index order and passes (item, index)", async () => {
  const items = ["a", "b", "c", "d", "e"];
  const delays = [40, 5, 30, 10, 1];
  const results = await mapWithConcurrency(items, 3, async (item, index) => {
    await delay(delays[index]);
    return `${index}:${item}`;
  });

  assert.deepEqual(results, ["0:a", "1:b", "2:c", "3:d", "4:e"]);
});

test("mapWithConcurrency enforces maximum active workers", async () => {
  let active = 0;
  let maxActive = 0;

  const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(15);
    active -= 1;
    return item * 2;
  });

  assert.equal(maxActive, 3);
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
});

test("mapWithConcurrency caps active workers to items.length when concurrency is larger", async () => {
  let active = 0;
  let maxActive = 0;

  const results = await mapWithConcurrency(["x", "y"], 10, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(15);
    active -= 1;
    return item.toUpperCase();
  });

  assert.equal(maxActive, 2);
  assert.deepEqual(results, ["X", "Y"]);
});

test("mapWithConcurrency falls back safely to 1 for invalid or non-positive concurrency limits", async () => {
  const invalidLimits = [0, -1, -100, Number.NaN, undefined, null, "invalid", Number.POSITIVE_INFINITY, 0.5];

  for (const badLimit of invalidLimits) {
    let active = 0;
    let maxActive = 0;
    const results = await mapWithConcurrency([1, 2, 3], badLimit, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(5);
      active -= 1;
      return item + 10;
    });
    assert.equal(maxActive, 1, `expected maxActive=1 for concurrency=${String(badLimit)}`);
    assert.deepEqual(results, [11, 12, 13]);
  }
});

test("mapWithConcurrency floors positive finite fractional concurrency values", async () => {
  let active = 0;
  let maxActive = 0;

  const results = await mapWithConcurrency([1, 2, 3, 4, 5], 2.9, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await delay(15);
    active -= 1;
    return item;
  });

  assert.equal(maxActive, 2);
  assert.deepEqual(results, [1, 2, 3, 4, 5]);
});

test("mapWithConcurrency propagates worker errors", async () => {
  await assert.rejects(
    () =>
      mapWithConcurrency([1, 2, 3, 4], 2, async (item) => {
        if (item === 3) {
          throw new Error("boom-3");
        }
        await delay(5);
        return item;
      }),
    /boom-3/,
  );
});

test("mapWithConcurrency stops claiming new items when AbortSignal aborts", async () => {
  const controller = new AbortController();
  const started = [];

  const results = await mapWithConcurrency(
    [0, 1, 2, 3, 4, 5],
    2,
    async (item) => {
      started.push(item);
      await delay(10);
      if (item === 1) {
        controller.abort();
      }
      return item * 10;
    },
    { signal: controller.signal },
  );

  assert.equal(controller.signal.aborted, true);
  assert.ok(started.length < 6, `expected early exit before all items started, got ${started.length}`);
  assert.equal(results[0], 0);
  assert.equal(results[1], 10);
  assert.equal(results[5], undefined);
});

test("mapWithConcurrency does not invoke worker when AbortSignal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();

  let calls = 0;
  const results = await mapWithConcurrency(
    [1, 2, 3],
    2,
    async (item) => {
      calls += 1;
      return item;
    },
    { signal: controller.signal },
  );

  assert.equal(calls, 0);
  assert.equal(results.length, 3);
  assert.equal(results[0], undefined);
});
