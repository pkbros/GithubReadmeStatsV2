const { test, describe } = require("node:test");
const assert = require("node:assert");

// resolveStats is tested with injected dependencies, so no MongoDB or
// GitHub access happens here. Make sure the real cache stays disabled.
delete process.env.MONGODB_URI;
const { resolveStats } = require("../services/statsService");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("stale-while-revalidate (resolveStats)", () => {
  test("fresh entry is served without touching GitHub", async () => {
    let fetchCalls = 0;
    const result = await resolveStats("swr-fresh", {
      readEntry: async () => ({ data: { repos: 1 }, isFresh: true, ageHours: 0.1 }),
      fetchStats: async () => {
        fetchCalls++;
        throw new Error("must not be called");
      },
      writeCache: async () => {},
    });

    assert.strictEqual(result.source, "fresh");
    assert.deepStrictEqual(result.data, { repos: 1 });
    assert.strictEqual(fetchCalls, 0);
  });

  test("stale entry is served immediately and refreshed in the background", async () => {
    const gate = deferred();
    let fetchCalls = 0;
    let entry = { data: { repos: 1 }, isFresh: false, ageHours: 7 };

    const deps = {
      readEntry: async () => entry,
      fetchStats: async () => {
        fetchCalls++;
        return gate.promise;
      },
      writeCache: async (_username, data) => {
        entry = { data, isFresh: true, ageHours: 0 };
      },
    };

    // Resolves with the stale data without waiting for the live fetch.
    const first = await resolveStats("swr-stale", deps);
    assert.strictEqual(first.source, "stale");
    assert.deepStrictEqual(first.data, { repos: 1 });
    assert.strictEqual(fetchCalls, 1);

    // Repeated views while the refresh is running reuse the same fetch.
    const again = await resolveStats("swr-stale", deps);
    assert.strictEqual(again.source, "stale");
    assert.strictEqual(fetchCalls, 1);

    // Once the background fetch lands, the next request is fresh.
    gate.resolve({ repos: 2 });
    await flush();
    await flush();

    const third = await resolveStats("swr-stale", deps);
    assert.strictEqual(third.source, "fresh");
    assert.deepStrictEqual(third.data, { repos: 2 });
    assert.strictEqual(fetchCalls, 1);
  });

  test("a failed background refresh backs off instead of retrying every view", async () => {
    let fetchCalls = 0;
    const deps = {
      readEntry: async () => ({ data: { repos: 1 }, isFresh: false, ageHours: 9 }),
      fetchStats: async () => {
        fetchCalls++;
        throw new Error("github is down");
      },
      writeCache: async () => {},
    };

    const first = await resolveStats("swr-failing", deps);
    assert.strictEqual(first.source, "stale");

    await flush();
    await flush();

    const second = await resolveStats("swr-failing", deps);
    assert.strictEqual(second.source, "stale");
    assert.strictEqual(fetchCalls, 1, "cooldown must suppress the retry");
  });

  test("concurrent cache misses share a single live fetch", async () => {
    let fetchCalls = 0;
    const deps = {
      readEntry: async () => null,
      fetchStats: async () => {
        fetchCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return { repos: 42 };
      },
      writeCache: async () => {},
    };

    const results = await Promise.all(
      Array.from({ length: 5 }, () => resolveStats("swr-miss", deps)),
    );

    assert.strictEqual(fetchCalls, 1);
    for (const result of results) {
      assert.strictEqual(result.source, "live");
      assert.deepStrictEqual(result.data, { repos: 42 });
    }
  });

  test("a cache miss with a failing live fetch propagates the error", async () => {
    await assert.rejects(
      () =>
        resolveStats("swr-miss-fails", {
          readEntry: async () => null,
          fetchStats: async () => {
            throw new Error("boom");
          },
          writeCache: async () => {},
        }),
      /boom/,
    );
  });
});
