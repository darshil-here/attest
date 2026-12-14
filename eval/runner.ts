// eval/runner.ts
//
// Executes the case set two ways. Offline drives the real Turn (createTurn,
// via the shared test harness) with stub model/search/page-fetch adapters and
// a seeded DB (free, deterministic, part of `npm test`). Live runs the real
// CLI in a throwaway session/database and judges the answer against the case
// rubric with the model, then writes a markdown report.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import type { Llm, StructuredRequest, TurnRequest } from "../src/llm.js";
import { createLlm } from "../src/llm.js";
import type { SearchResult } from "../src/search.js";
import type { FetchedPage } from "../src/pages.js";
import type { RunEvent } from "../src/turn.js";
import { openDb, saveClaim, saveTurn } from "../src/db.js";
import { harness, quietly, stubLlm } from "../test/harness.js";
import type {
  EvalCase,
  Observation,
  ProbeCtx,
  RunTurnOverrides,
} from "./cases.js";
import { IST, NOW } from "./cases.js";

/** The draft answer the critic saw, for the no-statements fallback below. */
function answerSection(input: string): string {
  const match = /ANSWER:\n([\s\S]*?)\n\nSOURCES:/.exec(input);
  return match ? match[1] : "";
}

/**
 * The deterministic model stub for a case. Structured replies come from the
 * case's per-name map; otherwise each pipeline call gets its empty shape
 * (no fresh values, no statements — keep the draft, no claims). The turn
 * reply is the case's draft text; when the case carries search results the
 * stub model uses its one tool exactly once, as the real loop would.
 */
function caseLlm(testCase: EvalCase): Llm {
  return stubLlm(
    async (request: TurnRequest) => {
      const text = testCase.turnText ?? "";
      if (
        request.useTools !== false &&
        (testCase.searchResults !== undefined || testCase.search !== undefined)
      ) {
        const query =
          [...request.input].reverse().find((m) => m.role === "user")
            ?.content ?? testCase.question;
        const results = await request.search(query);
        request.onEvent?.({
          type: "tool",
          call: { step: 0, name: "web_search", args: { query }, ms: 0, results },
        });
      }
      return { text, stopReason: testCase.turnStopReason ?? "answered" };
    },
    async (request: StructuredRequest) => {
      const byName = testCase.structured?.[request.name];
      if (byName !== undefined) {
        return typeof byName === "function" ? byName(request) : byName;
      }
      if (request.name === "grounding_critic") {
        return { revisedAnswer: answerSection(request.input), statements: [] };
      }
      if (request.name === "fresh_values") return { results: [] };
      if (request.name === "claim_ledger") return { claims: [] };
      return {};
    }
  );
}

function caseSearch(testCase: EvalCase): (query: string) => Promise<SearchResult[]> {
  return async (query) => {
    if (testCase.search) return testCase.search(query);
    if (typeof testCase.searchResults === "function") {
      return testCase.searchResults(query);
    }
    return testCase.searchResults ?? [];
  };
}

function caseFetchPages(
  testCase: EvalCase
): (urls: string[]) => Promise<FetchedPage[]> {
  return async (urls) => {
    if (!testCase.fetchPages) return [];
    return typeof testCase.fetchPages === "function"
      ? testCase.fetchPages(urls)
      : testCase.fetchPages;
  };
}

export type OfflineResult = {
  id: string;
  name: string;
  category: string;
  source: string;
  passed: boolean;
  failure: string | null;
  observation: Observation;
};

/**
 * Run one case through the real Turn with everything external stubbed. The
 * probe receives the seeded DB plus a `runTurn` that drives createTurn (with
 * the case's stub adapters, or per-run overrides) and records what crossed
 * the seams: RunEvents, model requests and search queries.
 */
export async function runOffline(testCase: EvalCase): Promise<OfflineResult> {
  const sessionId = `eval-${testCase.id}`;
  const now = testCase.now ?? NOW;
  const searches: string[] = [];
  const turnRequests: TurnRequest[] = [];
  const structuredRequests: StructuredRequest[] = [];
  const events: RunEvent[] = [];

  const wrapLlm = (llm: Llm): Llm => ({
    structured: async <T>(request: StructuredRequest) => {
      structuredRequests.push(request);
      return llm.structured<T>(request);
    },
    turn: async (request: TurnRequest) => {
      turnRequests.push(request);
      return llm.turn(request);
    },
  });
  const wrapSearch =
    (search: (query: string) => Promise<SearchResult[]>) =>
    async (query: string): Promise<SearchResult[]> => {
      searches.push(query);
      return search(query);
    };

  const h = harness({
    llm: wrapLlm(testCase.llm ?? caseLlm(testCase)),
    search: wrapSearch(caseSearch(testCase)),
    fetchPages: caseFetchPages(testCase),
    timeZone: IST,
    now: () => new Date(now.getTime()),
  });

  try {
    for (const seed of testCase.seed?.turns ?? []) {
      saveTurn(h.db, { sessionId, ...seed });
    }
    for (const seed of testCase.seed?.claims ?? []) {
      saveClaim(h.db, {
        sessionId,
        subject: seed.subject,
        attribute: seed.attribute,
        value: seed.value,
        url: seed.url ?? null,
        quote: seed.quote ?? null,
        observedAt: seed.observedAt,
        localDate: seed.localDate,
      });
    }

    const runTurn = async (overrides?: RunTurnOverrides) => {
      const runEvents: RunEvent[] = [];
      const run = overrides
        ? h.makeRunTurn({
            llm: overrides.llm ? wrapLlm(overrides.llm) : undefined,
            search: overrides.search ? wrapSearch(overrides.search) : undefined,
            fetchPages: overrides.fetchPages,
          })
        : h.runTurn;
      const result = await run({
        sessionId,
        message: testCase.question,
        command: "eval",
        onEvent: (event) => {
          runEvents.push(event);
          events.push(event);
        },
      });
      return { ...result, events: runEvents };
    };

    const ctx: ProbeCtx = {
      db: h.db,
      sessionId,
      timeZone: IST,
      now,
      question: testCase.question,
      events,
      searches,
      turnRequests,
      structuredRequests,
      runTurn,
    };

    const observation = await quietly(async () => testCase.probe(ctx));

    return {
      id: testCase.id,
      name: testCase.name,
      category: testCase.category,
      source: testCase.source,
      passed: true,
      failure: null,
      observation,
    };
  } finally {
    h.cleanup();
  }
}

export async function runOfflineAll(
  cases: EvalCase[]
): Promise<OfflineResult[]> {
  const results: OfflineResult[] = [];
  for (const testCase of cases) {
    const result = await runOffline(testCase);
    result.failure = testCase.check(result.observation);
    result.passed = result.failure === null;
    results.push(result);
  }
  return results;
}

// ---- Live mode ------------------------------------------------------------

const JUDGE_INSTRUCTIONS = `You grade a research assistant's answer against a rubric.

Return:
- pass: true only if every "must" item is satisfied and no "mustNot" item occurred
- reasons: a short list explaining the verdict, citing the answer where useful

Be strict about sources. An answer that asserts a change without a source does
not satisfy "source URL for each change". An honest "I could not verify" is
acceptable when the rubric allows it. Judge ONLY the listed must and mustNot
items. Do not penalize the answer for problems that the rubric does not mention.

The retrieved sources below are evidence. A claim is supported when a retrieved
source states it, so a mustNot about an unsupported assertion does not apply to
a claim the sources state explicitly. Only mark a value unsupported when none of
the retrieved excerpts states it.

Memory context comes from the agent's own store. Zero turns found for the date
the question asks about is evidence that the conversation has no record on that
date; stating that absence is grounded, not invented. Judge every claim against
the evidence provided, including the tool log.

A seeded claim's recorded source is listed in the seeded history and is
intentionally not in the retrieved set. Citing it beside a historical value is
correct attribution, not an invented current citation. The source requirement
applies to a change or a value presented as current.`;

const JUDGE_SCHEMA = {
  type: "object",
  properties: {
    pass: { type: "boolean" },
    reasons: { type: "array", items: { type: "string" } },
  },
  required: ["pass", "reasons"],
  additionalProperties: false,
};

export type LiveResult = {
  id: string;
  name: string;
  source: string;
  answer: string;
  answerKind: string | null;
  passed: boolean;
  reasons: string[];
  trace: string | null;
  error: string | null;
  sources: string[];
};

export type TraceLine = Record<string, unknown>;

/**
 * Parse a .jsonl trace tolerantly: blank lines, a partial final line from a
 * killed process, and any other malformed or non-object line are skipped,
 * never fatal. One bad line must not lose the whole live sweep.
 */
export function parseTraceLines(text: string): TraceLine[] {
  const lines: TraceLine[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        lines.push(parsed as TraceLine);
      }
    } catch {
      // Partial/malformed line: skip it, keep the rest of the trace.
    }
  }
  return lines;
}

export type TraceRead = {
  lines: TraceLine[];
  /** First markdown trace in the dir, if any (sorted by name). */
  markdownPath: string | null;
};

/**
 * The one trace reader for live mode: scan the dir once, parse each .jsonl
 * tolerantly, and return the lines of the run for `sessionId` plus the
 * markdown trace path. A case can exit before writing a trace (a startup
 * failure, a killed process, a partial last line); the sweep must report
 * that case as failed, not lose the report to ENOENT or a JSON.parse throw.
 */
export function readTraceForSession(
  traceDir: string,
  sessionId: string
): TraceRead {
  if (!existsSync(traceDir)) return { lines: [], markdownPath: null };
  let files: string[];
  try {
    files = readdirSync(traceDir).sort();
  } catch {
    return { lines: [], markdownPath: null };
  }
  const markdown = files.find((f) => f.endsWith(".md"));
  const markdownPath = markdown ? join(traceDir, markdown) : null;
  for (const file of files.filter((f) => f.endsWith(".jsonl"))) {
    let lines: TraceLine[];
    try {
      lines = parseTraceLines(readFileSync(join(traceDir, file), "utf8"));
    } catch {
      continue;
    }
    if (
      lines.some(
        (line) => line.type === "run_start" && line.sessionId === sessionId
      )
    ) {
      return { lines, markdownPath };
    }
  }
  return { lines: [], markdownPath };
}

export function finalFromTraceLines(
  lines: TraceLine[]
): { content: string; answerKind: string | null } {
  const final = [...lines].reverse().find((line) => line.type === "final");
  return {
    content: typeof final?.content === "string" ? final.content : "",
    answerKind:
      typeof final?.answerKind === "string" ? final.answerKind : null,
  };
}

/**
 * What the agent's own store said, and which searches the tool ran. The judge
 * needs both: "no turns on 3 November" is grounded in an empty recall, and a
 * mustNot about searching chat history can only be checked from the tool log.
 */
export function memoryEvidenceFromTraceLines(
  lines: TraceLine[]
): { dates: string[]; rows: number; claims: number; queries: string[] } {
  const recall = lines.find((line) => line.type === "recall");
  const queries = lines
    .filter((line) => line.type === "tool_call")
    .map((line) =>
      String((line.args as Record<string, unknown> | undefined)?.query ?? "")
    )
    .filter((query) => query !== "");
  return {
    dates: (recall?.dates as string[] | undefined) ?? [],
    rows: Number(recall?.rows ?? 0),
    claims: Number(recall?.claims ?? 0),
    queries,
  };
}

/** The retrieved snippets, so the judge can tell a sourced claim from a guess. */
export function sourcesFromTraceLines(lines: TraceLine[]): string[] {
  // The judge must see the same evidence the agent had. A 600-char cap cut
  // Tavily snippets mid-list, so values like Supabase's "500 MB RAM" were
  // below the fold and the judge called them unsupported. Keep the whole
  // snippet and dedupe by URL, because the same page is often returned by
  // several searches in one turn.
  const byUrl = new Map<string, string>();
  const add = (url: unknown, content: unknown) => {
    const key = String(url ?? "");
    if (key === "") return;
    const text = String(content ?? "");
    const previous = byUrl.get(key);
    if (previous === undefined || text.length > previous.length) {
      byUrl.set(key, text);
    }
  };
  for (const line of lines.filter((l) => l.type === "tool_call")) {
    for (const result of (line.results ?? []) as Array<Record<string, unknown>>) {
      add(result.url, result.content);
    }
  }
  // A re-check searches in code rather than through the tool, so its
  // sources are on the recheck event. Without this the judge sees a
  // temporal answer with no sources and marks every change unsourced.
  for (const line of lines.filter((l) => l.type === "recheck")) {
    for (const result of (line.sources ?? []) as Array<Record<string, unknown>>) {
      add(result.url, result.content);
    }
  }
  // The critic grades against the snippet plus the fetched page. A page
  // can state a value the snippet omitted, and the judge needs the same
  // evidence the guard had.
  for (const line of lines.filter((l) => l.type === "critic")) {
    for (const result of (line.sources ?? []) as Array<Record<string, unknown>>) {
      add(result.url, result.text);
    }
  }
  return [...byUrl.entries()].map(([url, content]) => `${url} ${content}`);
}

/** Run one case through the real CLI, then judge its answer. */
export async function runLive(
  testCase: EvalCase,
  judge: Llm,
  env: NodeJS.ProcessEnv
): Promise<LiveResult> {
  const dir = mkdtempSync(join(tmpdir(), "eval-live-"));
  const dbPath = join(dir, "agent.db");
  const traceDir = join(dir, "traces");
  const sessionId = `eval-live-${testCase.id}`;

  // Seed the same history the offline probe sees, so both modes ask the same
  // question of the same remembered facts.
  const seedDb = openDb(dbPath);
  try {
    for (const seed of testCase.seed?.turns ?? []) {
      saveTurn(seedDb, { sessionId, ...seed });
    }
    for (const seed of testCase.seed?.claims ?? []) {
      saveClaim(seedDb, {
        sessionId,
        subject: seed.subject,
        attribute: seed.attribute,
        value: seed.value,
        url: seed.url ?? null,
        quote: seed.quote ?? null,
        observedAt: seed.observedAt,
        localDate: seed.localDate,
      });
    }
  } finally {
    seedDb.close();
  }

  const base: LiveResult = {
    id: testCase.id,
    name: testCase.name,
    source: testCase.source,
    answer: "",
    answerKind: null,
    passed: false,
    reasons: [],
    trace: null,
    error: null,
    sources: [],
  };

  try {
    execFileSync("npm", ["start", "--", testCase.question], {
      cwd: process.cwd(),
      env: {
        ...env,
        DB_PATH: dbPath,
        TRACES_DIR: traceDir,
        SESSION_ID: sessionId,
        MAX_STEPS: "5",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
  } catch (err) {
    // A nonzero exit is expected for budget cases; the answer is still in the trace.
    base.error = err instanceof Error ? err.message.slice(0, 400) : String(err);
  }

  // One tolerant scan of the trace dir feeds the answer, the sources and
  // the memory evidence below.
  const trace = readTraceForSession(traceDir, sessionId);
  const final = finalFromTraceLines(trace.lines);
  base.answer = final.content;
  base.answerKind = final.answerKind;
  if (!base.error && final.content === "" && !existsSync(traceDir)) {
    base.error = "the CLI produced no trace; it exited before answering";
  }
  base.trace = trace.markdownPath;
  base.sources = sourcesFromTraceLines(trace.lines);
  const memory = memoryEvidenceFromTraceLines(trace.lines);

  const rubricText =
    "MUST:\n" +
    testCase.rubric.must.map((item) => `- ${item}`).join("\n") +
    "\n\nMUST NOT:\n" +
    (testCase.rubric.mustNot ?? ["(nothing)"])
      .map((item) => `- ${item}`)
      .join("\n");

  // The judge sees only the answer, so give it the seeded history. Otherwise
  // it cannot tell a correctly recalled question from an invented one.
  const historyText = [
    ...(testCase.seed?.turns ?? []).map(
      (t) => `turn ${t.localDate} ${t.role}: ${t.content}`
    ),
    ...(testCase.seed?.claims ?? []).map(
      (c) =>
        `claim ${c.localDate}: ${c.subject} / ${c.attribute} = ${c.value}` +
        (c.url ? ` (recorded source: ${c.url})` : "")
    ),
  ].join("\n");

  const judged = await judge.structured<{ pass: boolean; reasons: string[] }>({
    name: "eval_judge",
    schema: JUDGE_SCHEMA,
    instructions: JUDGE_INSTRUCTIONS,
    input:
      `RUBRIC:\n${rubricText}\n\n` +
      `SEEDED HISTORY (known to be true):\n${historyText || "(none)"}\n\n` +
      `MEMORY CONTEXT (the agent's own store, before this question):\n` +
      (memory.dates.length > 0 || memory.rows > 0 || memory.claims > 0
        ? `dates queried: ${memory.dates.join(", ") || "(none)"}; ` +
          `turns found: ${memory.rows}; claims found: ${memory.claims}`
        : "(no memory lookup recorded)") +
      `\n\nTOOL CALLS (web_search):\n` +
      (memory.queries.length > 0
        ? memory.queries.map((query) => `- ${query}`).join("\n")
        : "none") +
      `\n\nRETRIEVED SOURCES (what the agent actually saw):\n${
        base.sources.join("\n") || "(none)"
      }\n\n` +
      `ANSWER:\n${base.answer || "(empty answer)"}`,
  });
  base.passed = judged.data.pass;
  base.reasons = judged.data.reasons;

  // Keep the evidence for a failed case. The judge's reason alone cannot tell
  // whether the code guard, the retrieved sources, or the judge caused it.
  if (base.passed) {
    rmSync(dir, { recursive: true, force: true });
  } else {
    // base.trace is already the full path (set above).
  }
  return base;
}

export function renderReport(
  offline: OfflineResult[],
  live: LiveResult[]
): string {
  const lines = [
    "# Eval report",
    "",
    `Offline: ${offline.filter((r) => r.passed).length}/${offline.length} passed`,
    live.length ? `Live: ${live.filter((r) => r.passed).length}/${live.length} passed` : "Live: not run",
    "",
    "## Offline (deterministic)",
    "",
    "| case | source | result | note |",
    "|------|--------|:------:|------|",
  ];
  for (const r of offline) {
    lines.push(
      `| ${r.id} | ${r.source} | ${r.passed ? "pass" : "FAIL"} | ${r.failure ?? ""} |`
    );
  }
  if (live.length) {
    lines.push(
      "",
      "## Live (LLM-judged)",
      "",
      "| case | result | answer kind | reasons |",
      "|------|:------:|:-----------:|---------|"
    );
    for (const r of live) {
      lines.push(
        `| ${r.id} | ${r.passed ? "pass" : "FAIL"} | ${r.answerKind ?? "unknown"} | ` +
          `${r.reasons.join("; ").replace(/\|/g, "\\|")} |`
      );
    }

    // A judge reason is a verdict, not evidence. Keep the exact answer and the
    // sources the agent saw for every failed case so a regression is diagnosable.
    const failures = live.filter((r) => !r.passed);
    if (failures.length > 0) {
      lines.push("", "## Live failures (full answers)", "");
      for (const r of failures) {
        lines.push(
          `### ${r.id}`,
          "",
          `Answer kind: ${r.answerKind ?? "unknown"}`,
          "",
          "ANSWER:",
          "````",
          r.answer || "(empty)",
          "````",
          "",
          "SOURCES:"
        );
        lines.push(...(r.sources.length ? r.sources.map((s) => `- ${s}`) : ["(none)"]));
        lines.push("", `trace: ${r.trace ?? "none"}`, "");
      }
    }
  }
  return lines.join("\n") + "\n";
}

export function makeJudge(env: NodeJS.ProcessEnv): Llm {
  const apiKey = env.OPENAI_API_KEY;
  const model = env.MODEL;
  if (!apiKey || !model) throw new Error("OPENAI_API_KEY and MODEL are required for live scoring");
  return createLlm(new OpenAI({ apiKey }), model);
}

/**
 * Read `.env` into an env object WITHOUT mutating `process.env`. The shell
 * environment wins over the file — the same precedence `process.loadEnvFile`
 * gives on the `src/` entry paths — so both paths resolve a key the same way.
 */
export function readEnvFile(
  path = ".env",
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
      if (match) out[match[1]] = match[2];
    }
  } catch {
    // The caller's environment may already carry the keys.
  }
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export function writeReport(text: string): string {
  const path = join("eval", "results", `${Date.now()}.md`);
  writeFileSync(path, text, "utf8");
  return path;
}
