// test/harness.ts
//
// Shared Turn harness for tests and the offline eval probes: createTurn with
// stubbed model, search and page fetch, an in-memory DB, a traces tmpdir and
// (by default) a pinned clock. No network, no API keys. Both `npm test`
// suites and `eval/cases.ts` drive the real pipeline through this seam.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import type {
  Llm,
  StructuredRequest,
  TurnRequest,
  Usage,
} from "../src/llm.js";
import { createTurn, type RunEvent, type TurnDeps } from "../src/turn.js";

export const NO_USAGE: Usage = { prompt: 0, completion: 0, total: 0 };
export const PINNED_NOW = new Date("2026-11-17T12:00:00.000Z");

export type StubTurnResult = {
  text: string;
  stopReason: "answered" | "budget";
};

/**
 * A model stub: `turn` does what the caller says; `structured` returns the
 * caller's data (or no claims by default, as the ledger expects).
 */
export function stubLlm(
  turn: (request: TurnRequest) => Promise<StubTurnResult>,
  structured?: (request: StructuredRequest) => Promise<unknown> | unknown
): Llm {
  return {
    // Like the real adapters, a stub called with an already-aborted signal
    // rejects instead of doing work nobody is waiting for any more.
    structured: async <T>(request: StructuredRequest) => {
      request.signal?.throwIfAborted();
      return {
        data: (structured
          ? await structured(request)
          : { claims: [] }) as T,
        usage: NO_USAGE,
      };
    },
    turn: async (request: TurnRequest) => {
      request.signal?.throwIfAborted();
      return turn(request);
    },
  };
}

/** A promise that never settles until `signal` aborts, then rejects with its
 * reason — the hung-adapter shape the abort tests need. */
export function untilAborted<T = never>(signal?: AbortSignal | null): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Run a turn without the Tracer narrating every step to the test output. */
export async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const original = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = original;
  }
}

export function harness(overrides: Partial<TurnDeps> = {}) {
  const db = openDb(":memory:");
  const tracesDir = mkdtempSync(join(tmpdir(), "turn-test-"));
  const deps: TurnDeps = {
    llm: stubLlm(async () => ({
      text: "The answer is ready.",
      stopReason: "answered",
    })),
    search: async () => [],
    fetchPages: async () => [],
    db,
    timeZone: "UTC",
    settings: {
      model: "test-model",
      tracesDir,
      maxSteps: 5,
      maxRecheckSearches: 12,
      maxPageFetches: 6,
    },
    now: () => new Date(PINNED_NOW),
    ...overrides,
  };
  return {
    db,
    tracesDir,
    deps,
    runTurn: createTurn(deps),
    /** A fresh Turn over the same DB/settings with some adapters swapped. */
    makeRunTurn(runOverrides: Partial<TurnDeps> = {}) {
      const defined = Object.fromEntries(
        Object.entries(runOverrides).filter(([, v]) => v !== undefined)
      ) as Partial<TurnDeps>;
      return createTurn({ ...deps, ...defined });
    },
    cleanup() {
      db.close();
      rmSync(tracesDir, { recursive: true, force: true });
    },
  };
}

export function collect() {
  const events: RunEvent[] = [];
  return { events, onEvent: (event: RunEvent) => events.push(event) };
}
