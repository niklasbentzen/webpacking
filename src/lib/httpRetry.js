// Helpers for loading many small files (e.g. per-activity route geojson)
// without blasting the server with one request per file at once.

const DEFAULT_RETRIES = 4;
const DEFAULT_BASE_DELAY_MS = 500;

// Fetches a URL, retrying with backoff if the server responds 429. Honors
// a Retry-After header (seconds) when present.
export async function fetchWithRetry(
  url,
  { retries = DEFAULT_RETRIES, baseDelayMs = DEFAULT_BASE_DELAY_MS } = {},
) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.status !== 429 || attempt >= retries) return res;

    const retryAfter = Number(res.headers.get("Retry-After"));
    const delay =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : baseDelayMs * 2 ** attempt;

    await new Promise((resolve) =>
      setTimeout(resolve, delay + Math.random() * 200),
    );
  }
}

// A simple counting semaphore for gating concurrency across call sites that
// don't share a single list to run mapWithConcurrency over (e.g. a bunch of
// independently-mounted <img> elements).
export function createSemaphore(limit) {
  let active = 0;
  const queue = [];

  function runNext() {
    if (active >= limit || queue.length === 0) return;
    active += 1;
    const resolve = queue.shift();
    resolve();
  }

  return {
    acquire() {
      return new Promise((resolve) => {
        queue.push(resolve);
        runNext();
      });
    },
    release() {
      active -= 1;
      runNext();
    },
  };
}

// Like Promise.all(items.map(fn)), but runs at most `limit` calls at once.
export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    for (;;) {
      const i = nextIndex++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );

  return results;
}
