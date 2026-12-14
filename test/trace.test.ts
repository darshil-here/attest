// The trace is the run's evidence. These tests write to a temporary directory
// and read the rendered files back, so column drift and verdict changes fail
// here instead of surprising a reader after a run.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { Tracer, type TracerOptions } from "../src/trace.js";
import type { GroundResult } from "../src/critic.js";
import type { RecheckReport } from "../src/recheck.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trace-test-"));
}

const START = {
  model: "gpt-test",
  command: "ask",
  promptVersion: "abc12345",
  systemPrompt: "You are a research assistant.",
  sessionId: "local",
  timeZone: "Asia/Kolkata",
};

const SILENT: TracerOptions = { log: () => {} };

function recheckReport(overrides: Partial<RecheckReport> = {}): RecheckReport {
  return {
    answer: "",
    answerKind: "fallback",
    stopReason: "answered",
    intent: { date: "2026-11-03", phrase: "still correct" },
    queries: [],
    claimsChecked: 0,
    failedSearches: 0,
    writeBack: { inserted: 0, superseded: 0, verifications: 0 },
    usedSearch: false,
    fresh: [],
    sources: [],
    guard: { rewritten: [] },
    llmCalls: [],
    errors: {},
    ...overrides,
  };
}

const EXTRACT_CALL = {
  label: "extract",
  step: null,
  ms: 120,
  usage: { prompt: 100, completion: 20, total: 120 },
};

test("calibration rewrites render in the trace", () => {
  const dir = tempDir();
  try {
    const tracer = new Tracer("test", dir, SILENT);
    tracer.calibration({ rewritten: ["The plan is permanent."] });
    const path = tracer.flush();
    const text = readFileSync(path, "utf8");
    assert.match(text, /## Calibration/);
    assert.match(text, /calibration_rewrites: 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("critic and scope phases render in the trace", () => {
  const dir = tempDir();
  try {
    const tracer = new Tracer("test", dir, SILENT);
    const ground: GroundResult = {
      answer: "revised",
      statements: 3,
      dropped: 1,
      droppedClaims: ["10 branches"],
      checked: [
        {
          text: "Neon has 10 branches",
          url: "https://neon.test/pricing",
          quote: "Free: 10 branches per project.",
          supported: false,
        },
        {
          text: "Neon includes 1 GB of storage",
          url: "https://neon.test/pricing",
          quote: "Free: 1 GB of storage.",
          supported: true,
        },
      ],
      note: "No publication date was visible in the retrieved sources.",
      usage: { prompt: 1, completion: 1, total: 2 },
    };
    tracer.critic(ground);
    tracer.scope({ removed: ["the 27.x line is Alpha."] });
    const path = tracer.flush();
    const text = readFileSync(path, "utf8");
    assert.match(text, /## Grounding critic/);
    assert.match(text, /## Scope/);
    assert.match(text, /critic_statements: 3/);
    assert.match(text, /critic_dropped_claims: 1/);
    assert.match(text, /10 branches/);
    assert.match(text, /### Statements/);
    assert.match(text, /Free: 10 branches per project\./);
    assert.match(text, /\| no \|/);
    assert.match(text, /scope_removed: 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a finished run renders its phases and an ok verdict", () => {
  const dir = tempDir();
  try {
    const logged: string[] = [];
    const tracer = new Tracer("What is the latest stable release?", dir, {
      log: (...args: unknown[]) => logged.push(format(...args)),
    });
    tracer.runStart(START);

    tracer.log("searching for %s", "node");
    assert.deepEqual(logged, ["searching for node"]);

    tracer.llmCall(EXTRACT_CALL);
    tracer.toolCall({
      step: 0,
      name: "web_search",
      args: { query: "node release" },
      ms: 40,
      results: [
        { title: "Node", url: "https://nodejs.org", content: "v26 stable" },
      ],
    });
    tracer.recheck(
      recheckReport({
        queries: ["node release"],
        claimsChecked: 1,
        usedSearch: true,
        writeBack: { inserted: 0, superseded: 0, verifications: 1 },
        fresh: [
          {
            claimId: 1,
            value: "v26",
            url: "https://nodejs.org",
            quote: "v26 is the latest LTS",
            status: "unchanged",
          },
        ],
        sources: [
          {
            title: "Node downloads",
            url: "https://nodejs.org",
            content: "v26 is the latest LTS",
          },
        ],
        answerKind: "fallback",
      })
    );
    tracer.final({
      steps: 2,
      content: "v26 is stable.",
      answerKind: "model",
      totalMs: 500,
      stopReason: "answered",
    });

    const path = tracer.flush();
    assert.match(path, /\.md$/);

    const markdown = readFileSync(path, "utf8");
    assert.match(markdown, /searching for node/);
    assert.match(markdown, /\| extract \|/);
    assert.match(markdown, /## Re-check/);
    assert.match(markdown, /### Re-check sources/);
    assert.match(markdown, /Answer kind: fallback/);
    assert.match(markdown, /answer_kind: model/);
    assert.match(markdown, /verdict: ok/);

    const events = readFileSync(path.replace(/\.md$/, ".jsonl"), "utf8");
    assert.match(events, /"type":"run_start"/);
    assert.match(events, /"type":"recheck"/);
    assert.match(events, /"sources":\[/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unverified rewrites render in the trace", () => {
  const dir = tempDir();
  try {
    const tracer = new Tracer("Has pricing changed?", dir, SILENT);
    tracer.recheck(
      recheckReport({
        intent: { date: "2026-11-10", phrase: "changed since" },
        queries: ["Postgres hosting price"],
        claimsChecked: 1,
        writeBack: { inserted: 0, superseded: 0, verifications: 1 },
        guard: { rewritten: ["The current price is still $19/month."] },
      })
    );

    const path = tracer.flush();
    const text = readFileSync(path, "utf8");
    assert.match(text, /recheck_rewrites: 1/);
    assert.match(text, /## Unverified claims/);
    assert.match(text, /current price is still \$19\/month/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an exhausted loop and a thrown error change the verdict", () => {
  const dir = tempDir();
  try {
    const tracer = new Tracer("Search forever", dir, SILENT);
    tracer.runStart(START);

    const budget = new Tracer("Search until the budget runs out", dir, SILENT);
    budget.runStart(START);
    budget.final({ steps: 1, content: "", totalMs: 10, stopReason: "budget" });
    const budgetMarkdown = readFileSync(budget.flush(), "utf8");

    assert.match(budgetMarkdown, /verdict: incomplete/);
    assert.match(budgetMarkdown, /## Incomplete/);

    tracer.error({ message: "Tavily 500" });
    tracer.final({
      steps: 1,
      content: "partial",
      totalMs: 10,
      stopReason: "answered",
    });
    const errorMarkdown = readFileSync(tracer.flush(), "utf8");

    assert.match(errorMarkdown, /verdict: error/);
    assert.match(errorMarkdown, /Tavily 500/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two same-question traces in the same second flush to distinct intact files", () => {
  const dir = tempDir();
  try {
    const first = new Tracer("What is the latest stable release?", dir, SILENT);
    const second = new Tracer("What is the latest stable release?", dir, SILENT);
    first.runStart({ ...START, sessionId: "session-a" });
    second.runStart({ ...START, sessionId: "session-b" });
    first.log("first answer");
    second.log("second answer");
    first.final({
      steps: 1,
      content: "first answer",
      answerKind: "model",
      totalMs: 10,
      stopReason: "answered",
    });
    second.final({
      steps: 1,
      content: "second answer",
      answerKind: "model",
      totalMs: 10,
      stopReason: "answered",
    });

    const firstPath = first.flush();
    const secondPath = second.flush();

    assert.notEqual(firstPath, secondPath);
    assert.match(readFileSync(firstPath, "utf8"), /first answer/);
    assert.doesNotMatch(readFileSync(firstPath, "utf8"), /second answer/);
    assert.match(readFileSync(secondPath, "utf8"), /second answer/);
    assert.doesNotMatch(readFileSync(secondPath, "utf8"), /first answer/);
    assert.match(
      readFileSync(firstPath.replace(/\.md$/, ".jsonl"), "utf8"),
      /"sessionId":"session-a"/
    );
    assert.match(
      readFileSync(secondPath.replace(/\.md$/, ".jsonl"), "utf8"),
      /"sessionId":"session-b"/
    );
    assert.equal(readdirSync(dir).filter((f) => f.endsWith(".md")).length, 2);
    assert.equal(readdirSync(dir).filter((f) => f.endsWith(".jsonl")).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an injected log sink receives logs without touching console", () => {
  const dir = tempDir();
  try {
    const sinkCalls: unknown[][] = [];
    const consoleCalls: unknown[][] = [];
    const tracer = new Tracer("test", dir, {
      log: (...args: unknown[]) => sinkCalls.push(args),
    });

    const original = console.log;
    console.log = (...args: unknown[]) => consoleCalls.push(args);
    try {
      tracer.log("hello %s", "world");
    } finally {
      console.log = original;
    }

    assert.deepEqual(sinkCalls, [["hello %s", "world"]]);
    assert.deepEqual(consoleCalls, []);
    assert.match(readFileSync(tracer.flush(), "utf8"), /hello world/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recheck fresh fields quote, notableChange and valueNotInSources reach the JSONL trace", () => {
  const dir = tempDir();
  try {
    const tracer = new Tracer("Has pricing changed?", dir, SILENT);
    tracer.recheck(
      recheckReport({
        claimsChecked: 1,
        fresh: [
          {
            claimId: 1,
            value: "$25",
            url: "https://example.test/pricing",
            quote: "Starter Suite | $25 user/month",
            status: "not_found",
            notableChange: {
              description: "Starter Suite repriced",
              url: "https://example.test/pricing",
              quote: "Starter Suite | $25 user/month",
              date: "2026-11-01",
            },
            valueNotInSources: true,
          },
        ],
      })
    );

    const events = readFileSync(
      tracer.flush().replace(/\.md$/, ".jsonl"),
      "utf8"
    );
    assert.match(events, /"quote":"Starter Suite \| \$25 user\/month"/);
    assert.match(events, /"notableChange":\{"description":"Starter Suite repriced"/);
    assert.match(events, /"valueNotInSources":true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
