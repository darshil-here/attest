// The Turn module tested through its interface: createTurn with stubbed
// model, search and page fetch, an in-memory DB and a pinned clock. No
// network, no API keys. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type OpenAI from "openai";
import { appendTurn, openClaims, recentTurns } from "../src/db.js";
import { createLlm, type Llm, type StructuredRequest, type TurnRequest } from "../src/llm.js";
import { Tracer } from "../src/trace.js";
import { createTurn } from "../src/turn.js";
import { NO_USAGE, collect, harness, quietly, stubLlm, untilAborted } from "./harness.js";

test("a normal answered turn emits delta before done and records both rows", async () => {
  const h = harness();
  try {
    const { events, onEvent } = collect();
    const result = await quietly(() =>
      h.runTurn({ sessionId: "s", message: "Say the answer.", onEvent, command: "test" })
    );

    assert.equal(result.answer, "The answer is ready.");
    assert.equal(result.stopReason, "answered");
    assert.equal(result.answerKind, "model");

    const deltaAt = events.findIndex((e) => e.type === "delta");
    const doneAt = events.findIndex((e) => e.type === "done");
    assert.ok(deltaAt >= 0, "no delta event");
    assert.ok(doneAt > deltaAt, "done must follow delta");
    const delta = events[deltaAt];
    assert.ok(delta.type === "delta" && delta.text === "The answer is ready.");
    const done = events[doneAt];
    assert.ok(
      done.type === "done" && done.stopReason === "answered" && done.answerKind === "model"
    );

    const rows = recentTurns(h.db, "s", 10);
    assert.deepEqual(
      rows.map((r) => [r.role, r.content]),
      [
        ["user", "Say the answer."],
        ["assistant", "The answer is ready."],
      ]
    );
  } finally {
    h.cleanup();
  }
});

test("a budget stop answers with the fallback text and records no assistant row", async () => {
  const h = harness({
    llm: stubLlm(async () => ({ text: "", stopReason: "budget" })),
  });
  try {
    const { events, onEvent } = collect();
    const result = await quietly(() =>
      h.runTurn({ sessionId: "s", message: "Search forever.", onEvent, command: "test" })
    );

    assert.equal(result.stopReason, "budget");
    assert.equal(result.answerKind, "fallback");
    assert.equal(
      result.answer,
      "I stopped after 5 steps without an answer. " +
        "Searches run: none. " +
        "Narrow the question or ask for one part at a time."
    );

    const delta = events.find((e) => e.type === "delta");
    const done = events.find((e) => e.type === "done");
    assert.ok(delta?.type === "delta" && delta.text === result.answer, "no delta event");
    assert.ok(
      done?.type === "done" && done.stopReason === "budget" && done.answerKind === "fallback",
      "no done event with budget/fallback"
    );
    assert.ok(
      events.indexOf(delta) < events.indexOf(done),
      "delta must arrive before done"
    );

    const rows = recentTurns(h.db, "s", 10);
    assert.deepEqual(
      rows.map((r) => r.role),
      ["user"],
      "a fallback answer is shown but must not become conversation"
    );
  } finally {
    h.cleanup();
  }
});

test("an answered turn with empty text falls back instead of showing nothing", async () => {
  const h = harness({
    llm: stubLlm(async () => ({ text: "", stopReason: "answered" })),
  });
  try {
    const { events, onEvent } = collect();
    const result = await quietly(() =>
      h.runTurn({ sessionId: "s", message: "Say something.", onEvent, command: "test" })
    );

    assert.equal(result.stopReason, "budget");
    assert.equal(result.answerKind, "fallback");
    assert.equal(
      result.answer,
      "I stopped after 5 steps without an answer. " +
        "Searches run: none. " +
        "Narrow the question or ask for one part at a time."
    );

    const delta = events.find((e) => e.type === "delta");
    const done = events.find((e) => e.type === "done");
    assert.ok(delta?.type === "delta" && delta.text === result.answer, "no delta event");
    assert.ok(
      done?.type === "done" && done.stopReason === "budget" && done.answerKind === "fallback",
      "no done event with budget/fallback"
    );
    assert.ok(
      events.indexOf(delta) < events.indexOf(done),
      "delta must arrive before done"
    );

    const rows = recentTurns(h.db, "s", 10);
    assert.deepEqual(
      rows.map((r) => r.role),
      ["user"],
      "a fallback answer is shown but must not become conversation"
    );
  } finally {
    h.cleanup();
  }
});

test("a re-check naming a date with no recorded facts skips to the ordinary path", async () => {
  let turnCalls = 0;
  const h = harness({
    llm: stubLlm(async () => {
      turnCalls++;
      return { text: "There is no record for that date.", stopReason: "answered" };
    }),
  });
  try {
    const { events, onEvent } = collect();
    const result = await quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Is your answer from 3 November still correct?",
        onEvent,
        command: "test",
      })
    );

    const skipped = events.find(
      (e) =>
        e.type === "status" &&
        e.stage === "recheck" &&
        /No facts recorded on 2026-11-03/.test(e.text)
    );
    assert.ok(skipped, "expected a re-check skipped status event");
    assert.equal(turnCalls, 1, "the ordinary model path should answer");
    assert.equal(result.answer, "There is no record for that date.");
    assert.equal(result.stopReason, "answered");
  } finally {
    h.cleanup();
  }
});

test("the notebook handed to the model does not contain the current message", async () => {
  let captured: TurnRequest | undefined;
  const h = harness({
    llm: stubLlm(async (request) => {
      captured = request;
      return { text: "Tokyo is nine hours ahead of UTC.", stopReason: "answered" };
    }),
  });
  try {
    const ctx = { db: h.db, sessionId: "s", timeZone: "UTC" };
    const earlier = new Date("2026-11-16T12:00:00.000Z");
    appendTurn(ctx, "user", "earlier question about trains", earlier);
    appendTurn(ctx, "assistant", "earlier answer about trains", earlier);

    await quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "What is the current time in Tokyo?",
        command: "test",
      })
    );

    assert.ok(captured, "the model was never called");
    const developer = captured.input.find((m) => m.role === "developer");
    const user = captured.input.find((m) => m.role === "user");
    assert.ok(developer, "no notebook developer message");
    assert.match(developer.content, /earlier question about trains/);
    assert.doesNotMatch(
      developer.content,
      /current time in Tokyo/,
      "notebook must be built before the current message is appended"
    );
    assert.equal(user?.content, "What is the current time in Tokyo?");
  } finally {
    h.cleanup();
  }
});

test("the flushed trace final content equals the returned answer", async () => {
  const h = harness();
  try {
    // An explicit tracer factory, pointed at this test's tmpdir.
    const runTurn = createTurn({
      ...h.deps,
      createTracer: (question) => new Tracer(question, h.tracesDir, { log: () => {} }),
    });
    const result = await quietly(() =>
      runTurn({ sessionId: "s", message: "Say the answer.", command: "test" })
    );

    const files = readdirSync(h.tracesDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1, "expected exactly one trace file");
    const lines = readFileSync(join(h.tracesDir, files[0]), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const final = lines.find((line) => line.type === "final");
    assert.ok(final, "no final event in the trace");
    assert.equal(final.content, result.answer);
  } finally {
    h.cleanup();
  }
});

test("a canonical citation variant attaches the fetched page to its tracked dated source", async () => {
  // Search returned a tracked variant; the answer cites the clean canonical
  // URL and the page fetch returns that clean URL. The fetched text (which
  // carries the visible date and the only copy of the quote) must still
  // attach to the tracked source.
  const tracked = {
    title: "Supabase Pricing",
    url: "https://supabase.com/pricing?ref=scrimba.com",
    content: "Pricing plans for projects.",
    publishedAt: null,
  };
  const pageText =
    "Published 3 November 2026. The Pro plan includes daily backups on every project.";
  let criticSources = "";
  const llm: Llm = {
    structured: async <T>(request: StructuredRequest) => {
      if (request.name === "grounding_critic") {
        criticSources = request.input.slice(request.input.indexOf("SOURCES:"));
        return {
          data: {
            revisedAnswer:
              "The Pro plan includes daily backups on every project [https://supabase.com/pricing]",
            statements: [
              {
                text: "The Pro plan includes daily backups on every project.",
                url: "https://supabase.com/pricing",
                quote: "The Pro plan includes daily backups on every project.",
              },
            ],
          } as T,
          usage: NO_USAGE,
        };
      }
      return { data: { claims: [] } as T, usage: NO_USAGE };
    },
    turn: async (request) => {
      request.onEvent?.({
        type: "tool",
        call: {
          step: 0,
          name: "web_search",
          args: { query: "supabase pricing backups" },
          ms: 0,
          results: [tracked],
        },
      });
      return {
        text: "The Pro plan includes daily backups on every project [https://supabase.com/pricing]",
        stopReason: "answered",
      };
    },
  };
  const h = harness({
    llm,
    fetchPages: async () => [{ url: "https://supabase.com/pricing", text: pageText }],
  });
  try {
    const result = await quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Does the Pro plan include daily backups?",
        command: "test",
      })
    );

    // The quote only exists in the fetched page text, so the claim survives
    // grounding only if that text was attached to the tracked source.
    assert.match(result.answer, /daily backups on every project/);
    assert.match(result.answer, /supabase\.com\/pricing\?ref=scrimba\.com/);
    assert.doesNotMatch(result.answer, /I could not verify/);
    assert.doesNotMatch(
      result.answer,
      /No publication date was visible on the cited page/
    );
    // The critic graded against the fetched page, date and all.
    assert.match(criticSources, /Published 3 November 2026/);
  } finally {
    h.cleanup();
  }
});

test("S7b: a fact only in fetched page text reaches the ledger under the tracked URL", async () => {
  const tracked = {
    title: "Supabase Pricing",
    url: "https://supabase.com/pricing?ref=scrimba.com",
    content: "Pricing plans for projects.",
    publishedAt: null,
  };
  const pageText =
    "The Pro plan includes 20 GB of storage on every project.";
  let ledgerInput = "";
  const llm: Llm = {
    structured: async <T>(request: StructuredRequest) => {
      if (request.name === "grounding_critic") {
        return {
          data: {
            revisedAnswer:
              "The Pro plan includes 20 GB of storage on every project [https://supabase.com/pricing]",
            statements: [
              {
                text: "The Pro plan includes 20 GB of storage on every project.",
                url: "https://supabase.com/pricing",
                quote: "The Pro plan includes 20 GB of storage on every project.",
              },
            ],
          } as T,
          usage: NO_USAGE,
        };
      }
      if (request.name === "claim_ledger") {
        ledgerInput = request.input;
        return {
          data: {
            claims: [
              {
                subject: "Supabase Pro plan",
                attribute: "storage quota",
                value: "20 GB",
                url: "https://supabase.com/pricing",
                quote:
                  "The Pro plan includes 20 GB of storage on every project.",
              },
            ],
          } as T,
          usage: NO_USAGE,
        };
      }
      return { data: { claims: [] } as T, usage: NO_USAGE };
    },
    turn: async (request) => {
      request.onEvent?.({
        type: "tool",
        call: {
          step: 0,
          name: "web_search",
          args: { query: "supabase pricing storage" },
          ms: 0,
          results: [tracked],
        },
      });
      return {
        text: "The Pro plan includes 20 GB of storage on every project [https://supabase.com/pricing]",
        stopReason: "answered",
      };
    },
  };
  const h = harness({
    llm,
    fetchPages: async () => [{ url: "https://supabase.com/pricing", text: pageText }],
  });
  try {
    await quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "How much storage does the Pro plan include?",
        command: "test",
      })
    );

    // The fact exists only in the fetched page: the extractor must have
    // been shown that text in its SOURCES block (not just the snippet —
    // the answer also states it), and the recorded claim carries the
    // resolved tracked URL (D3 verbatim verification passes).
    const ledgerSources = ledgerInput.slice(ledgerInput.indexOf("SOURCES:"));
    assert.match(ledgerSources, /20 GB of storage on every project/);
    const open = openClaims(h.db, "s");
    assert.equal(open.length, 1);
    assert.equal(open[0].value, "20 GB");
    assert.equal(open[0].url, tracked.url);
    assert.equal(
      open[0].quote,
      "The Pro plan includes 20 GB of storage on every project."
    );
  } finally {
    h.cleanup();
  }
});

test("S7b: calibration does not rewrite a longevity claim only the fetched page supports", async () => {
  const tracked = {
    title: "Neon Pricing",
    url: "https://neon.com/pricing",
    content: "Neon offers 10 GB of storage.",
    publishedAt: null,
  };
  const pageText = "Neon's free plan is permanent with no time limit.";
  const llm: Llm = {
    structured: async <T>(request: StructuredRequest) => {
      if (request.name === "grounding_critic") {
        return {
          data: {
            revisedAnswer:
              "Neon's free plan is permanent with no time limit. Neon offers 10 GB of storage.",
            statements: [
              {
                text: "Neon's free plan is permanent with no time limit.",
                url: tracked.url,
                quote: "Neon's free plan is permanent with no time limit.",
              },
              {
                text: "Neon offers 10 GB of storage.",
                url: tracked.url,
                quote: "Neon offers 10 GB of storage.",
              },
            ],
          } as T,
          usage: NO_USAGE,
        };
      }
      return { data: { claims: [] } as T, usage: NO_USAGE };
    },
    turn: async (request) => {
      request.onEvent?.({
        type: "tool",
        call: {
          step: 0,
          name: "web_search",
          args: { query: "neon free tier expiry" },
          ms: 0,
          results: [tracked],
        },
      });
      return {
        text: "Neon's free plan is permanent with no time limit. Neon offers 10 GB of storage.",
        stopReason: "answered",
      };
    },
  };
  const h = harness({
    llm,
    fetchPages: async () => [{ url: tracked.url, text: pageText }],
  });
  try {
    const result = await quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Does Neon's free tier expire?",
        command: "test",
      })
    );

    assert.match(result.answer, /permanent with no time limit/);
    assert.doesNotMatch(result.answer, /sources do not state/i);
  } finally {
    h.cleanup();
  }
});

test("S7b fast path: ledger verifies against snippets only and drops unverifiable claims (D3)", async () => {
  let fetched = false;
  const source = {
    title: "Neon Pricing",
    url: "https://neon.com/pricing",
    content: "Neon offers 10 GB of storage.",
    publishedAt: null,
  };
  const llm: Llm = {
    structured: async <T>(request: StructuredRequest) => {
      if (request.name === "claim_ledger") {
        return {
          data: {
            claims: [
              {
                subject: "Neon",
                attribute: "storage quota",
                value: "10 GB",
                url: source.url,
                quote: "Neon offers 10 GB of storage.",
              },
              {
                subject: "Neon",
                attribute: "compute quota",
                value: "20 GB",
                url: source.url,
                // Not in the snippet, and the fast path fetched no page to
                // verify it against: dropped per D3.
                quote: "Neon offers 20 GB of storage.",
              },
            ],
          } as T,
          usage: NO_USAGE,
        };
      }
      return { data: { claims: [] } as T, usage: NO_USAGE };
    },
    turn: async (request) => {
      request.onEvent?.({
        type: "tool",
        call: {
          step: 0,
          name: "web_search",
          args: { query: "neon storage" },
          ms: 0,
          results: [source],
        },
      });
      // No number, citation or table: the fast path, no grounding fetch.
      return { text: "Neon storage is generous.", stopReason: "answered" };
    },
  };
  const h = harness({
    llm,
    fetchPages: async () => {
      fetched = true;
      return [];
    },
  });
  try {
    await quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Tell me about Neon storage.",
        command: "test",
      })
    );

    assert.equal(fetched, false, "the fast path must not fetch pages");
    const open = openClaims(h.db, "s");
    assert.equal(open.length, 1);
    assert.equal(open[0].attribute, "storage quota");
    assert.equal(open[0].value, "10 GB");
  } finally {
    h.cleanup();
  }
});

test("canonical variants of one search result are deduped once, at the Turn seam", async () => {
  let ledgerSources = "";
  const llm: Llm = {
    structured: async <T>(request: StructuredRequest) => {
      if (request.name === "claim_ledger") ledgerSources = request.input;
      return { data: { claims: [] } as T, usage: NO_USAGE };
    },
    turn: async (request) => {
      request.onEvent?.({
        type: "tool",
        call: {
          step: 0,
          name: "web_search",
          args: { query: "supabase pricing" },
          ms: 0,
          results: [
            {
              title: "Supabase Pricing",
              url: "https://supabase.com/pricing?ref=scrimba.com",
              content: "unique tracked snippet marker",
              publishedAt: null,
            },
            {
              title: "Supabase Pricing",
              url: "https://supabase.com/pricing",
              content: "unique clean snippet marker",
              publishedAt: null,
            },
          ],
        },
      });
      return { text: "The pricing page is clear and helpful.", stopReason: "answered" };
    },
  };
  const h = harness({ llm });
  try {
    await quietly(() =>
      h.runTurn({ sessionId: "s", message: "What does the pricing page show?", command: "test" })
    );

    // The ledger is the Turn's downstream view of the deduped source set:
    // the first (tracked) variant wins and the clean duplicate is gone.
    assert.match(ledgerSources, /unique tracked snippet marker/);
    assert.doesNotMatch(ledgerSources, /unique clean snippet marker/);
  } finally {
    h.cleanup();
  }
});

test("the fast path adds no false date note when the retrieved source is dated", async () => {
  const llm = stubLlm(async (request) => {
    request.onEvent?.({
      type: "tool",
      call: {
        step: 0,
        name: "web_search",
        args: { query: "supabase pricing" },
        ms: 0,
        results: [
          {
            title: "Supabase Pricing",
            url: "https://supabase.com/pricing?ref=scrimba.com",
            content: "Published 3 November 2026. Pricing plans for projects.",
            publishedAt: null,
          },
        ],
      },
    });
    return { text: "The pricing page is clear and helpful.", stopReason: "answered" };
  });
  const h = harness({ llm });
  try {
    const result = await quietly(() =>
      h.runTurn({ sessionId: "s", message: "What does the pricing page show?", command: "test" })
    );

    assert.equal(result.answer, "The pricing page is clear and helpful.");
    assert.doesNotMatch(
      result.answer,
      /No publication date was visible on the cited page/
    );
    assert.doesNotMatch(result.answer, /No publication date was visible/);
  } finally {
    h.cleanup();
  }
});

test("deps defaults: wall-clock now and the default tracer both work", async () => {
  const h = harness({ now: undefined });
  try {
    const before = new Date().toISOString().slice(0, 10);
    const result = await quietly(() =>
      h.runTurn({ sessionId: "s", message: "Say the answer.", command: "test" })
    );
    const after = new Date().toISOString().slice(0, 10);

    assert.equal(result.answer, "The answer is ready.");
    const rows = recentTurns(h.db, "s", 10);
    assert.equal(rows.length, 2);
    assert.ok(
      [before, after].includes(rows[0].localDate),
      `user row dated ${rows[0].localDate}, expected today (${before})`
    );
    const files = readdirSync(h.tracesDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1, "the default tracer should write under tracesDir");
  } finally {
    h.cleanup();
  }
});

test("a trace flush failure does not reject or alter the turn result", async () => {
  const h = harness();
  try {
    // A traces dir under a regular file: mkdir in flush() always throws.
    const blocker = join(h.tracesDir, "blocker");
    writeFileSync(blocker, "not a directory");
    const sinkLines: string[] = [];
    const runTurn = createTurn({
      ...h.deps,
      createTracer: (question) =>
        new Tracer(question, join(blocker, "traces"), {
          log: (...args: unknown[]) => sinkLines.push(args.map(String).join(" ")),
        }),
    });
    const { events, onEvent } = collect();

    const result = await runTurn({
      sessionId: "s",
      message: "Say the answer.",
      onEvent,
      command: "test",
    });

    assert.equal(result.answer, "The answer is ready.");
    assert.equal(result.stopReason, "answered");
    assert.equal(result.answerKind, "model");

    const deltaAt = events.findIndex((e) => e.type === "delta");
    const warnAt = events.findIndex(
      (e) => e.type === "status" && e.stage === "trace" && e.level === "warn"
    );
    const doneAt = events.findIndex((e) => e.type === "done");
    assert.ok(deltaAt >= 0, "no delta event");
    assert.ok(warnAt > deltaAt, "flush warning should follow the delta");
    assert.ok(doneAt > warnAt, "done must still follow the flush warning");
    const warn = events[warnAt];
    assert.ok(warn.type === "status" && /Trace flush failed/.test(warn.text));
    assert.match(sinkLines.join("\n"), /Trace flush failed/);
  } finally {
    h.cleanup();
  }
});

test("a trace flush failure does not mask the turn's own error", async () => {
  const h = harness({
    llm: stubLlm(async () => {
      throw new Error("model exploded");
    }),
  });
  try {
    const blocker = join(h.tracesDir, "blocker");
    writeFileSync(blocker, "not a directory");
    const runTurn = createTurn({
      ...h.deps,
      createTracer: (question) =>
        new Tracer(question, join(blocker, "traces"), { log: () => {} }),
    });

    await assert.rejects(
      () =>
        runTurn({ sessionId: "s", message: "Boom?", command: "test" }),
      /model exploded/
    );
  } finally {
    h.cleanup();
  }
});

// --- S5 / F4: abort threading -------------------------------------------------
// The aborted outcome follows the existing checkpoint contract: the Turn
// rejects with the signal's AbortError, emits no `done`, and writes nothing
// past the user row that is appended before any phase runs.

const isAbortError = (err: unknown): boolean =>
  err instanceof Error && err.name === "AbortError";

const SOURCE = {
  title: "Neon Pricing",
  url: "https://neon.com/pricing",
  content: "Neon offers 10 GB of storage.",
  publishedAt: null,
};

function startedGate() {
  let mark!: () => void;
  const started = new Promise<void>((resolve) => (mark = resolve));
  return { mark, started };
}

test("abort during an in-flight search settles promptly with no done and no writes", async () => {
  const gate = startedGate();
  let searchSignal: AbortSignal | undefined;
  const h = harness({
    llm: stubLlm(async (request) => {
      await request.search("neon pricing");
      return { text: "unreachable", stopReason: "answered" as const };
    }),
    search: async (_query, signal) => {
      searchSignal = signal;
      gate.mark();
      return untilAborted(signal);
    },
  });
  try {
    const controller = new AbortController();
    const { events, onEvent } = collect();
    const running = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Neon pricing?",
        onEvent,
        command: "test",
        signal: controller.signal,
      })
    );
    await gate.started;
    assert.equal(searchSignal, controller.signal, "Turn must thread its signal to search");
    const abortedAt = performance.now();
    controller.abort();
    await assert.rejects(running, isAbortError);
    assert.ok(
      performance.now() - abortedAt < 1_000,
      "aborted turn must settle promptly, not wait out the round-trip"
    );

    assert.ok(!events.some((e) => e.type === "done"), "aborted turn must not emit done");
    assert.ok(!events.some((e) => e.type === "delta"), "aborted turn must not emit delta");
    assert.deepEqual(recentTurns(h.db, "s", 10).map((r) => r.role), ["user"]);
    assert.equal(openClaims(h.db, "s").length, 0);
  } finally {
    h.cleanup();
  }
});

test("abort during page fetch settles before the critic runs", async () => {
  const gate = startedGate();
  let criticCalls = 0;
  const llm = stubLlm(
    async (request) => {
      request.onEvent?.({
        type: "tool",
        call: { step: 0, name: "web_search", args: { query: "neon" }, ms: 0, results: [SOURCE] },
      });
      // A number forces the grounding path (rule-out below).
      return { text: "Neon offers 10 GB of storage.", stopReason: "answered" as const };
    },
    async (request) => {
      if (request.name === "grounding_critic") criticCalls++;
      return {};
    }
  );
  const h = harness({
    llm,
    fetchPages: async (_urls, signal) => {
      gate.mark();
      return untilAborted(signal);
    },
  });
  try {
    const controller = new AbortController();
    const { events, onEvent } = collect();
    const running = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "How much storage?",
        onEvent,
        command: "test",
        signal: controller.signal,
      })
    );
    await gate.started;
    controller.abort();
    await assert.rejects(running, isAbortError);

    assert.equal(criticCalls, 0, "critic must not run after an aborted fetch");
    assert.ok(!events.some((e) => e.type === "done" || e.type === "delta"));
    assert.deepEqual(recentTurns(h.db, "s", 10).map((r) => r.role), ["user"]);
    assert.equal(openClaims(h.db, "s").length, 0);
  } finally {
    h.cleanup();
  }
});

test("abort during the grounding critic (structured) rejects instead of using the original answer", async () => {
  const gate = startedGate();
  const llm = stubLlm(
    async (request) => {
      request.onEvent?.({
        type: "tool",
        call: { step: 0, name: "web_search", args: { query: "neon" }, ms: 0, results: [SOURCE] },
      });
      return { text: "Neon offers 10 GB of storage.", stopReason: "answered" as const };
    },
    async (request) => {
      if (request.name === "grounding_critic") {
        gate.mark();
        return untilAborted(request.signal);
      }
      return { claims: [] };
    }
  );
  const h = harness({ llm });
  try {
    const controller = new AbortController();
    const { events, onEvent } = collect();
    const running = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "How much storage?",
        onEvent,
        command: "test",
        signal: controller.signal,
      })
    );
    await gate.started;
    controller.abort();
    await assert.rejects(running, isAbortError);

    assert.ok(!events.some((e) => e.type === "done" || e.type === "delta"));
    assert.deepEqual(recentTurns(h.db, "s", 10).map((r) => r.role), ["user"]);
    assert.equal(openClaims(h.db, "s").length, 0);
  } finally {
    h.cleanup();
  }
});

test("abort after delta discards the turn: no ledger claims, no assistant row (D2)", async () => {
  const llm = stubLlm(
    async (request) => {
      request.onEvent?.({
        type: "tool",
        call: { step: 0, name: "web_search", args: { query: "neon" }, ms: 0, results: [SOURCE] },
      });
      return { text: "The answer is ready.", stopReason: "answered" as const };
    },
    async (request) => {
      if (request.name === "claim_ledger") return untilAborted(request.signal);
      return {};
    }
  );
  const h = harness({ llm });
  try {
    const controller = new AbortController();
    const { events, onEvent: collectEvent } = collect();
    const onEvent = (event: Parameters<typeof collectEvent>[0]) => {
      collectEvent(event);
      // The user pressed Stop the moment the answer streamed, while claim
      // extraction (the ledger write) was still to run.
      if (event.type === "delta") controller.abort();
    };
    const running = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Say the answer.",
        onEvent,
        command: "test",
        signal: controller.signal,
      })
    );
    await assert.rejects(running, isAbortError);

    assert.ok(events.some((e) => e.type === "delta"), "delta was already streamed");
    assert.ok(!events.some((e) => e.type === "done"), "aborted turn must not emit done");
    // D2: nothing durable. Only the user row the Turn wrote up front remains.
    assert.deepEqual(recentTurns(h.db, "s", 10).map((r) => r.role), ["user"]);
    assert.equal(openClaims(h.db, "s").length, 0, "aborted turn recorded ledger claims");
  } finally {
    h.cleanup();
  }
});

// --- S5 / D1: search failures inside the model loop, through the real Turn ---

function fakeModel(responses: unknown[]) {
  const requests: Array<Record<string, unknown>> = [];
  let next = 0;
  const client = {
    responses: {
      create: async (request: Record<string, unknown>) => {
        requests.push(request);
        const response = responses[next++];
        if (!response) throw new Error("the loop asked for one response too many");
        return response;
      },
    },
  } as unknown as OpenAI;
  return { llm: createLlm(client, "test-model"), requests };
}

const fnCall = (id: string, query: string) => ({
  output: [
    {
      type: "function_call",
      name: "web_search",
      call_id: id,
      arguments: JSON.stringify({ query }),
    },
  ],
  output_text: "",
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});
const msg = (text: string) => ({
  output: [{ type: "message" }],
  output_text: text,
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});

test("search throws once then succeeds: the model sees a tool error and the Turn answers (D1)", async () => {
  const { llm, requests } = fakeModel([
    fnCall("call_1", "neon pricing"),
    fnCall("call_2", "neon free tier"),
    msg("Recovered answer."),
  ]);
  let searches = 0;
  const h = harness({
    llm,
    search: async () => {
      searches++;
      if (searches === 1) throw new Error("tavily down");
      return [];
    },
  });
  try {
    const result = await quietly(() =>
      h.runTurn({ sessionId: "s", message: "Neon free tier?", command: "test" })
    );

    assert.equal(result.answer, "Recovered answer.");
    assert.equal(result.stopReason, "answered");
    assert.equal(searches, 2);
    const secondInput = requests[1].input as Array<Record<string, unknown>>;
    const toolOutput = secondInput.find(
      (item) => item.type === "function_call_output" && item.call_id === "call_1"
    ) as { output: string } | undefined;
    assert.ok(toolOutput, "the failed search never reached the model");
    assert.match(toolOutput.output, /tavily down/);
  } finally {
    h.cleanup();
  }
});

test("search always throws: the existing budget fallback shows and the Turn does not throw (D1)", async () => {
  const { llm } = fakeModel([
    fnCall("call_1", "q1"),
    fnCall("call_2", "q2"),
    fnCall("call_3", "q3"),
    fnCall("call_4", "q4"),
    fnCall("call_5", "q5"),
  ]);
  const h = harness({
    llm,
    search: async () => {
      throw new Error("tavily down");
    },
  });
  try {
    const { events, onEvent } = collect();
    const result = await quietly(() =>
      h.runTurn({ sessionId: "s", message: "Search forever.", onEvent, command: "test" })
    );

    assert.equal(result.stopReason, "budget");
    assert.equal(result.answerKind, "fallback");
    assert.match(result.answer, /^I stopped after 5 steps/);
    assert.match(result.answer, /Searches run: q1 \| q2/);
    const done = events.find((e) => e.type === "done");
    assert.ok(done?.type === "done" && done.stopReason === "budget");
    assert.deepEqual(recentTurns(h.db, "s", 10).map((r) => r.role), ["user"]);
  } finally {
    h.cleanup();
  }
});

// --- S10 / F11: per-session serialization in the Turn interface ----------------

test("concurrent same-session turns serialize: the second observes the first's row and ledger", async () => {
  const firstStarted = startedGate();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  const log: string[] = [];
  const notebooks: string[] = [];
  let modelCalls = 0;
  let claimCalls = 0;
  const texts = ["First answer.", "Second answer.", "Third answer."];
  // Both values the ledger stub reports are stated here, so each claim's
  // verbatim quote verifies under D3 (S7b).
  const serialSource = {
    ...SOURCE,
    content: "Neon offers 10 GB of storage. Neon now offers 20 GB of storage.",
  };
  const llm = stubLlm(
    async (request) => {
      const n = ++modelCalls;
      notebooks.push(
        request.input.find((m) => m.role === "developer")?.content ?? ""
      );
      log.push(`model start ${n}`);
      if (n === 1) {
        firstStarted.mark();
        await firstGate;
      }
      request.onEvent?.({
        type: "tool",
        call: { step: 0, name: "web_search", args: { query: "neon" }, ms: 0, results: [serialSource] },
      });
      log.push(`model end ${n}`);
      return { text: texts[n - 1], stopReason: "answered" as const };
    },
    async (request) => {
      if (request.name !== "claim_ledger") return {};
      const n = ++claimCalls;
      log.push(`claims start ${n}`);
      log.push(`claims end ${n}`);
      return {
        claims: [
          {
            subject: "Neon",
            attribute: "storage quota",
            value: n === 1 ? "10 GB" : "20 GB",
            url: SOURCE.url,
            quote:
              n === 1
                ? "Neon offers 10 GB of storage."
                : "Neon now offers 20 GB of storage.",
          },
        ],
      };
    }
  );
  const h = harness({ llm });
  try {
    const firstEvents = collect();
    const first = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "How much Neon storage?",
        onEvent: firstEvents.onEvent,
        command: "test",
      })
    );
    await firstStarted.started;

    const secondEvents = collect();
    const second = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "How much Neon storage now?",
        onEvent: secondEvents.onEvent,
        command: "test",
      })
    );
    // Synchronously after the call: the second turn has announced its wait
    // but has not reached the model — it is queued behind the first.
    assert.deepEqual(log, ["model start 1"]);
    assert.deepEqual(secondEvents.events[0], {
      type: "status",
      stage: "queue",
      text: "Finishing the previous message first",
      level: "info",
    });

    releaseFirst();
    await Promise.all([first, second]);

    // The whole first turn — model, ledger, conclude — finished before the
    // second started, so the ledger supersede chain cannot race.
    assert.deepEqual(log, [
      "model start 1",
      "model end 1",
      "claims start 1",
      "claims end 1",
      "model start 2",
      "model end 2",
      "claims start 2",
      "claims end 2",
    ]);
    assert.match(notebooks[1], /How much Neon storage\?/, "second notebook missed the first question");
    assert.match(notebooks[1], /First answer\./, "second notebook missed the first answer");
    assert.deepEqual(
      recentTurns(h.db, "s", 10).map((r) => r.role),
      ["user", "assistant", "user", "assistant"]
    );
    const open = openClaims(h.db, "s");
    assert.equal(open.length, 1, "the second value should supersede the first");
    assert.equal(open[0].value, "20 GB");
    assert.ok(
      !firstEvents.events.some((e) => e.type === "status" && e.stage === "queue"),
      "the turn that went first must not report a wait"
    );

    // A turn started after the queue drained waits for nobody: the settled
    // tail was cleaned up, so no spurious queue status.
    const thirdEvents = collect();
    await quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "And now?",
        onEvent: thirdEvents.onEvent,
        command: "test",
      })
    );
    assert.ok(
      !thirdEvents.events.some((e) => e.type === "status" && e.stage === "queue"),
      "a sequential follow-up turn must not report a queue wait"
    );
  } finally {
    h.cleanup();
  }
});

test("different-session turns still overlap", async () => {
  const firstStarted = startedGate();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  const log: string[] = [];
  let modelCalls = 0;
  const h = harness({
    llm: stubLlm(async () => {
      const n = ++modelCalls;
      log.push(`model start ${n}`);
      if (n === 1) {
        firstStarted.mark();
        await firstGate;
      }
      log.push(`model end ${n}`);
      return { text: `Answer ${n}.`, stopReason: "answered" as const };
    }),
  });
  try {
    const first = quietly(() =>
      h.runTurn({ sessionId: "a", message: "One?", command: "test" })
    );
    await firstStarted.started;

    const secondEvents = collect();
    let secondSettled = false;
    const second = quietly(() =>
      h.runTurn({
        sessionId: "b",
        message: "Two?",
        onEvent: secondEvents.onEvent,
        command: "test",
      })
    ).then((result) => {
      secondSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(secondSettled, true, "session b must finish while session a is gated");
    assert.deepEqual(log, ["model start 1", "model start 2", "model end 2"]);
    assert.ok(
      !secondEvents.events.some((e) => e.type === "status" && e.stage === "queue"),
      "a different session must not wait"
    );

    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(log, ["model start 1", "model start 2", "model end 2", "model end 1"]);
  } finally {
    h.cleanup();
  }
});

test("aborting the first same-session turn releases the queued second", async () => {
  const gate = startedGate();
  let modelCalls = 0;
  const h = harness({
    llm: stubLlm(async (request) => {
      modelCalls++;
      if (modelCalls === 1) {
        gate.mark();
        return untilAborted(request.signal);
      }
      return { text: "Second answer.", stopReason: "answered" as const };
    }),
  });
  try {
    const controller = new AbortController();
    const firstEvents = collect();
    const first = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "First?",
        onEvent: firstEvents.onEvent,
        command: "test",
        signal: controller.signal,
      })
    );
    await gate.started;

    const secondEvents = collect();
    const second = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Second?",
        onEvent: secondEvents.onEvent,
        command: "test",
      })
    );
    assert.equal(modelCalls, 1, "the second turn started before the first settled");

    controller.abort();
    await assert.rejects(first, isAbortError);
    const result = await second;

    assert.equal(result.answer, "Second answer.");
    assert.equal(modelCalls, 2);
    assert.ok(!firstEvents.events.some((e) => e.type === "done"));
    assert.ok(
      secondEvents.events.some((e) => e.type === "status" && e.stage === "queue"),
      "the released turn should have reported its wait"
    );
    assert.deepEqual(
      recentTurns(h.db, "s", 10).map((r) => r.role),
      ["user", "user", "assistant"],
      "the aborted turn left only its user row; the second turn completed"
    );
  } finally {
    h.cleanup();
  }
});

test("a failing first same-session turn releases the queued second", async () => {
  const gate = startedGate();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  let modelCalls = 0;
  const h = harness({
    llm: stubLlm(async () => {
      modelCalls++;
      if (modelCalls === 1) {
        gate.mark();
        await firstGate;
        throw new Error("model exploded");
      }
      return { text: "Second answer.", stopReason: "answered" as const };
    }),
  });
  try {
    const first = quietly(() =>
      h.runTurn({ sessionId: "s", message: "First?", command: "test" })
    );
    await gate.started;
    const second = quietly(() =>
      h.runTurn({ sessionId: "s", message: "Second?", command: "test" })
    );
    assert.equal(modelCalls, 1, "the second turn started before the first settled");

    releaseFirst();
    await assert.rejects(first, /model exploded/);
    const result = await second;

    assert.equal(result.answer, "Second answer.");
    assert.deepEqual(
      recentTurns(h.db, "s", 10).map((r) => r.role),
      ["user", "user", "assistant"]
    );
  } finally {
    h.cleanup();
  }
});

test("aborting a queued turn neither runs it nor breaks the chain behind it", async () => {
  const gate = startedGate();
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  let modelCalls = 0;
  const h = harness({
    llm: stubLlm(async () => {
      modelCalls++;
      if (modelCalls === 1) {
        gate.mark();
        await firstGate;
        return { text: "First answer.", stopReason: "answered" as const };
      }
      return { text: "Third answer.", stopReason: "answered" as const };
    }),
  });
  try {
    const first = quietly(() =>
      h.runTurn({ sessionId: "s", message: "First?", command: "test" })
    );
    await gate.started;

    const controller = new AbortController();
    let secondSettled = false;
    const second = quietly(() =>
      h.runTurn({
        sessionId: "s",
        message: "Second?",
        command: "test",
        signal: controller.signal,
      })
    ).then(
      (result) => {
        secondSettled = true;
        return result;
      },
      (err: unknown) => {
        secondSettled = true;
        throw err;
      }
    );
    const third = quietly(() =>
      h.runTurn({ sessionId: "s", message: "Third?", command: "test" })
    );

    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 25));
    // The queued abort is only noticed once the first turn settles (see the
    // queue in createTurn); until then the third turn is still chained
    // behind the first, so nothing can overtake it.
    assert.equal(secondSettled, false);
    assert.equal(modelCalls, 1);

    releaseFirst();
    await assert.rejects(second, isAbortError);
    const thirdResult = await third;
    await first;

    assert.equal(thirdResult.answer, "Third answer.");
    assert.equal(modelCalls, 2, "the aborted queued turn must never reach the model");
    assert.deepEqual(
      recentTurns(h.db, "s", 10).map((r) => r.role),
      ["user", "assistant", "user", "assistant"],
      "the aborted queued turn wrote no rows; first and third completed in order"
    );
  } finally {
    h.cleanup();
  }
});
