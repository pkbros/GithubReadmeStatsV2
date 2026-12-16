const { fetchGithubStats } = require("./github");
const { getCacheEntry, setCachedStats } = require("./cache");

// Stale-while-revalidate orchestration for GitHub stats.
//
// Why: a live GitHub fetch takes ~1-3s. When a card is requested from a
// GitHub README, the image is fetched by GitHub's Camo proxy, which has a
// short timeout. Blocking on a live fetch just because the cache passed its
// TTL meant Camo timed out and the profile showed a broken image until the
// next refresh. Instead:
//   fresh  -> serve cached data (fast)
//   stale  -> serve the stale data immediately, refresh in the background;
//             the next request (once Camo's short max-age elapses) is fresh
//   miss   -> nothing to serve, so fetch live (deduped across concurrent
//             requests) and cache the result before responding
//
// Background refreshes are best-effort: on Cloud Run the container CPU may be
// throttled once the response is sent, so a refresh can be delayed or lost
// there. That is safe — the stale entry stays in MongoDB and the next request
// simply triggers another attempt.

const REFRESH_FAILURE_COOLDOWN_MS = 60_000;

// One in-flight live fetch per username, shared by blocking misses and
// background refreshes alike (no thundering herd against the GitHub API).
const inFlightFetches = new Map();

// After a failed background refresh, wait before trying again so a GitHub
// outage / rate limit is not retried on every single view.
const lastFailedAttemptAt = new Map();

function normalizeUsername(username) {
  return String(username ?? "").toLowerCase();
}

/**
 * Fetches stats live and writes them to the cache, deduplicated per username:
 * concurrent callers for the same user share the same promise. Dependencies
 * are injectable for tests.
 */
function fetchAndCache(username, deps = {}) {
  const key = normalizeUsername(username);
  const existing = inFlightFetches.get(key);
  if (existing) return existing;

  const fetcher = deps.fetchStats || fetchGithubStats;
  const writer = deps.writeCache || setCachedStats;

  const promise = (async () => {
    const data = await fetcher(username);
    await writer(username, data);
    return data;
  })();

  inFlightFetches.set(key, promise);
  const cleanup = () => {
    if (inFlightFetches.get(key) === promise) inFlightFetches.delete(key);
  };
  promise.then(cleanup, cleanup);

  return promise;
}

/**
 * Refreshes a stale entry in the background. Never awaited by request
 * handlers; failures are logged and suppressed for a cooldown period.
 * Returns the in-flight promise (or null when skipped by the cooldown).
 */
function refreshInBackground(username, deps = {}) {
  const key = normalizeUsername(username);

  if (inFlightFetches.has(key)) return inFlightFetches.get(key);

  const lastFailedAt = lastFailedAttemptAt.get(key);
  if (
    lastFailedAt &&
    Date.now() - lastFailedAt < REFRESH_FAILURE_COOLDOWN_MS
  ) {
    console.log(
      `Skipping background refresh for user: ${key} (previous refresh failed recently)`,
    );
    return null;
  }

  console.log(`Background refresh started for user: ${key}`);
  const promise = fetchAndCache(username, deps);
  promise.then(
    () => {
      lastFailedAttemptAt.delete(key);
      console.log(`Background refresh complete for user: ${key}`);
    },
    (error) => {
      lastFailedAttemptAt.set(key, Date.now());
      console.error(
        `Background refresh failed for user: ${key}:`,
        error.message,
      );
    },
  );

  return promise;
}

/**
 * Resolves stats for a username using stale-while-revalidate.
 * Returns { data, source } where source is "fresh" | "stale" | "live".
 * Only a cache miss can throw (live fetch failure with nothing cached).
 */
async function resolveStats(username, deps = {}) {
  const reader = deps.readEntry || getCacheEntry;
  const entry = await reader(username);

  if (entry && entry.data) {
    if (entry.isFresh) {
      console.log(
        `Cache HIT for user: ${normalizeUsername(username)} (Age: ${entry.ageHours.toFixed(2)}h)`,
      );
      return { data: entry.data, source: "fresh" };
    }

    console.log(
      `Cache STALE for user: ${normalizeUsername(username)} (Age: ${entry.ageHours.toFixed(2)}h). Serving stale, refreshing in background...`,
    );
    refreshInBackground(username, deps);
    return { data: entry.data, source: "stale" };
  }

  console.log(`Cache MISS for user: ${username}. Fetching live...`);
  const data = await fetchAndCache(username, deps);
  return { data, source: "live" };
}

module.exports = {
  resolveStats,
  fetchAndCache,
  refreshInBackground,
  REFRESH_FAILURE_COOLDOWN_MS,
};
