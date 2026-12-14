import test from "node:test";
import assert from "node:assert/strict";
import { createSearch, rankByFreshness } from "../src/search.js";
import type { SearchResult } from "../src/search.js";

function result(url: string, publishedAt?: string): SearchResult {
  return { title: url, url, content: "text", publishedAt };
}

test("rankByFreshness puts dated results first, newest first", () => {
  const ranked = rankByFreshness([
    result("https://old.test", "2023-01-01"),
    result("https://undated.test"),
    result("https://new.test", "2026-11-01"),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.url),
    ["https://new.test", "https://old.test", "https://undated.test"]
  );
});

test("rankByFreshness keeps ties stable and treats bad dates as undated", () => {
  const ranked = rankByFreshness([
    result("https://a.test", "not-a-date"),
    result("https://b.test", "2026-05-01"),
    result("https://c.test", "2026-05-01"),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.url),
    ["https://b.test", "https://c.test", "https://a.test"]
  );
});

test("createSearch requests and maps published_date", async () => {
  const original = globalThis.fetch;
  let body: Record<string, unknown> = {};
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return {
      ok: true,
      json: async () => ({
        results: [
          {
            title: "Pricing",
            url: "https://p.test",
            content: "$20",
            published_date: "2026-10-01",
          },
        ],
      }),
    } as Response;
  };
  try {
    const search = createSearch("tvly-test");
    const results = await search("ChatGPT Plus price");
    assert.equal(body.include_published_date, true);
    assert.equal(results[0].publishedAt, "2026-10-01");
  } finally {
    globalThis.fetch = original;
  }
});

// S5/F4: search throws on failure (HTTP, timeout, caller abort) — it never
// hides a failure behind [].
test("createSearch passes a composed signal to fetch and caller abort rejects", async () => {
  const original = globalThis.fetch;
  let fetchSignal: AbortSignal | undefined;
  globalThis.fetch = async (_url, init) => {
    fetchSignal = init?.signal ?? undefined;
    const signal = fetchSignal;
    assert.ok(signal, "search must hand fetch a signal");
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    const controller = new AbortController();
    const search = createSearch("tvly-test", { timeoutMs: 60_000 });
    const call = search("ChatGPT Plus price", controller.signal);
    // The stub runs synchronously up to the hang, so the signal is captured.
    assert.ok(fetchSignal);
    assert.notEqual(fetchSignal, controller.signal, "fetch gets the composed signal");
    controller.abort();
    await assert.rejects(
      call,
      (err: unknown) => err instanceof Error && err.name === "AbortError"
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("createSearch timeout cuts off a hung fetch without a caller abort", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const signal = init?.signal;
    assert.ok(signal, "search must hand fetch a signal");
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  try {
    const search = createSearch("tvly-test", { timeoutMs: 20 });
    await assert.rejects(
      search("ChatGPT Plus price"),
      (err: unknown) => err instanceof Error && err.name === "TimeoutError"
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("createSearch throws on an HTTP failure instead of returning []", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    ({ ok: false, status: 500, text: async () => "boom" }) as Response;
  try {
    await assert.rejects(createSearch("tvly-test")("q"), /Tavily 500: boom/);
  } finally {
    globalThis.fetch = original;
  }
});
