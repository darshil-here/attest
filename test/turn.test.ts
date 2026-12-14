// The Turn module tested through its interface: createTurn with stubbed
// model, search and page fetch, an in-memory DB and a pinned clock. No
// network, no API keys. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendTurn, recentTurns } from "../src/db.js";
import type { Llm, StructuredRequest, TurnRequest } from "../src/llm.js";
import { Tracer } from "../src/trace.js";
import { createTurn } from "../src/turn.js";
import { NO_USAGE, collect, harness, quietly, stubLlm } from "./harness.js";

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
