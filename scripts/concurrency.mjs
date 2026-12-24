/**
 * Runs an async worker over `items` with bounded concurrency, preserving input
 * index order in the returned array and optionally stopping new claims when
 * `options.signal` is aborted.
 */
export async function mapWithConcurrency(items, concurrency, worker, options = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const parsedConcurrency = Number(concurrency);
  const normalizedConcurrency =
    Number.isFinite(parsedConcurrency) && parsedConcurrency >= 1 ? Math.floor(parsedConcurrency) : 1;
  const limit = Math.min(items.length, normalizedConcurrency);
  const signal = options?.signal;
  const results = new Array(items.length);
  if (signal?.aborted) return results;

  let nextIndex = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (!signal?.aborted && nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}
