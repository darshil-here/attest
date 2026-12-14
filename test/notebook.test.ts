// notebook.test.ts
//
// The notebook is retrieval logic, so it gets tests rather than trust. No
// model, no network: seed a temp sqlite file and read what would be injected.
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { openDb, saveClaim, saveTurn } from "../src/db.js";
import { buildNotebook, NOTEBOOK_MAX_BYTES, withRecalledQuestion } from "../src/notebook.js";

const PATH = "data/notebook-test.db";
const IST = "Asia/Kolkata";
const NOW = new Date("2026-11-17T06:00:00Z");

function freshDb() {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(PATH + suffix, { force: true });
  return openDb(PATH);
}

function seed(
  db: ReturnType<typeof freshDb>,
  date: string,
  content: string,
  role: "user" | "assistant" = "user"
) {
  saveTurn(db, {
    sessionId: "s",
    role,
    content,
    createdAt: `${date}T05:00:00.000Z`,
    localDate: date,
  });
}

test("the notebook injects open claims after turns", () => {
  const db = freshDb();
  seed(db, "2026-11-16", "an earlier question");
  saveClaim(db, {
    sessionId: "s",
    subject: "Node.js",
    attribute: "latest stable version",
    value: "v26.13.1",
    url: "https://nodejs.org/en/download",
    quote: "v26.13.1",
    observedAt: "2026-11-17T05:00:00.000Z",
    localDate: "2026-11-17",
  });

  const notebook = buildNotebook(
    { db, sessionId: "s", timeZone: IST },
    "what do we know about Node?",
    NOW
  );

  assert.equal(notebook.claims, 1);
  assert.match(notebook.text, /Current beliefs/);
  assert.match(notebook.text, /Node\.js \/ latest stable version = v26\.13\.1/);
  assert.ok(
    notebook.text.indexOf("an earlier question") <
      notebook.text.indexOf("Current beliefs"),
    "claims must come after turns"
  );
  db.close();
});

test("no claims means no beliefs block", () => {
  const db = freshDb();
  const notebook = buildNotebook(
    { db, sessionId: "s", timeZone: IST },
    "hello",
    NOW
  );
  assert.equal(notebook.claims, 0);
  assert.doesNotMatch(notebook.text, /Current beliefs/);
  db.close();
});

test("past the claim cap, the newest beliefs reach the notebook, not the oldest", () => {
  const db = freshDb();
  // 15 open claims, oldest first. The notebook caps beliefs at 12, so the
  // three oldest must be the ones left out — loading-then-slicing the
  // ascending ledger instead kept belief-00..belief-11 and dropped the newest.
  for (let i = 0; i < 15; i++) {
    const n = String(i).padStart(2, "0");
    saveClaim(db, {
      sessionId: "s",
      subject: `Subject ${n}`,
      attribute: "field",
      value: `belief-${n}`,
      url: null,
      quote: null,
      observedAt: "2026-11-17T05:00:00.000Z",
      localDate: "2026-11-17",
    });
  }

  const notebook = buildNotebook(
    { db, sessionId: "s", timeZone: IST },
    "what do we know?",
    NOW
  );

  assert.equal(notebook.claims, 12);
  assert.match(notebook.text, /belief-14/); // newest survives
  assert.match(notebook.text, /belief-03/); // oldest of the newest 12
  assert.doesNotMatch(notebook.text, /belief-02/);
  assert.doesNotMatch(notebook.text, /belief-00/);
  // Presentation stays chronological: the oldest kept belief precedes the newest.
  assert.ok(
    notebook.text.indexOf("belief-03") < notebook.text.indexOf("belief-14"),
    "kept beliefs must be presented oldest first"
  );
  db.close();
});

test("claims survive the budget while old turns are dropped", () => {
  const db = freshDb();
  for (let i = 0; i < 30; i++) {
    seed(db, "2026-11-16", `turn ${i} ${"x".repeat(700)}`);
  }
  saveClaim(db, {
    sessionId: "s",
    subject: "A",
    attribute: "price",
    value: "$10",
    url: null,
    quote: null,
    observedAt: "2026-11-17T05:00:00.000Z",
    localDate: "2026-11-17",
  });

  const notebook = buildNotebook(
    { db, sessionId: "s", timeZone: IST },
    "what do we know?",
    NOW
  );

  assert.ok(notebook.bytes <= NOTEBOOK_MAX_BYTES);
  assert.equal(notebook.truncated, true);
  assert.match(notebook.text, /Current beliefs/);
  assert.match(notebook.text, /A \/ price = \$10/);
  db.close();
});

test("a named date fetches that date only", () => {
  const db = freshDb();
  seed(db, "2026-11-03", "Which Postgres host should I use?");
  seed(db, "2026-11-16", "What is the latest Node version?");

  const notebook = buildNotebook({ db, sessionId: "s", timeZone: IST }, "what did I ask on 3 November?", NOW);

  assert.equal(notebook.mode, "dates");
  assert.deepEqual(notebook.dates, ["2026-11-03"]);
  assert.equal(notebook.rows, 1);
  assert.match(notebook.text, /Postgres host/);
  assert.doesNotMatch(notebook.text, /Node version/);
  db.close();
});

test("a weekday in a domain does not flip the notebook into date mode", () => {
  const db = freshDb();
  seed(db, "2026-11-16", "earlier question");
  const ctx = { db, sessionId: "s", timeZone: IST };

  const domain = buildNotebook(ctx, "compare Monday.com and ClickUp pricing", NOW);
  assert.equal(domain.mode, "recent");
  assert.deepEqual(domain.dates, []);
  assert.match(domain.text, /earlier question/);

  const dated = buildNotebook(ctx, "what did I ask on Monday?", NOW);
  assert.equal(dated.mode, "dates");
  assert.deepEqual(dated.dates, ["2026-11-16"]);

  db.close();
});

test("a date with nothing says so, in words the model can repeat", () => {
  const db = freshDb();
  seed(db, "2026-11-03", "Which Postgres host should I use?");

  const notebook = buildNotebook({ db, sessionId: "s", timeZone: IST }, "what did I ask on 4 November?", NOW);

  assert.equal(notebook.rows, 0);
  assert.match(notebook.text, /No turns on 2026-11-04/);
  db.close();
});

test("no date falls back to recent turns, oldest first", () => {
  const db = freshDb();
  seed(db, "2026-11-16", "first question");
  seed(db, "2026-11-17", "second question");

  const notebook = buildNotebook({ db, sessionId: "s", timeZone: IST }, "summarise what we discussed", NOW);

  assert.equal(notebook.mode, "recent");
  assert.ok(
    notebook.text.indexOf("first question") < notebook.text.indexOf("second question")
  );
  db.close();
});

test("an empty notebook still says there is no history", () => {
  const db = freshDb();
  const notebook = buildNotebook({ db, sessionId: "s", timeZone: IST }, "what did I ask earlier?", NOW);
  assert.match(notebook.text, /No earlier turns\./);
  db.close();
});

test("sessions do not read each other's turns", () => {
  const db = freshDb();
  seed(db, "2026-11-17", "secret from another session");
  const notebook = buildNotebook({ db, sessionId: "other", timeZone: IST }, "what did I ask earlier?", NOW);
  assert.doesNotMatch(notebook.text, /secret/);
  db.close();
});

test("the notebook respects its byte budget and says what it dropped", () => {
  const db = freshDb();
  for (let i = 0; i < 40; i++) {
    seed(db, "2026-11-16", `question ${i} ${"x".repeat(600)}`, "user");
    seed(db, "2026-11-16", `answer ${i} ${"y".repeat(600)}`, "assistant");
  }

  const notebook = buildNotebook({ db, sessionId: "s", timeZone: IST }, "what did I ask yesterday?", NOW);

  assert.ok(
    notebook.bytes <= NOTEBOOK_MAX_BYTES,
    `${notebook.bytes} bytes exceeds ${NOTEBOOK_MAX_BYTES}`
  );
  assert.equal(notebook.truncated, true);
  assert.match(notebook.text, /omitted to fit the notebook budget/);
  // The question that opened the thread is the anchor a recall answer quotes,
  // so it survives even though it is the oldest turn. The newest turn survives
  // too; an early answer is what gets dropped.
  assert.match(notebook.text, /question 0 /);
  assert.match(notebook.text, /answer 39/);
  assert.doesNotMatch(notebook.text, /answer 0 /);
  db.close();
});

test("a single huge turn is clipped, not allowed to eat the budget", () => {
  const db = freshDb();
  seed(db, "2026-11-17", "z".repeat(50_000));

  const notebook = buildNotebook({ db, sessionId: "s", timeZone: IST }, "what did I ask earlier?", NOW);

  assert.ok(notebook.bytes <= NOTEBOOK_MAX_BYTES);
  assert.equal(notebook.truncated, false);
  db.close();
});

test("a recall answer names the earlier question, quoted from the store", () => {
  const db = freshDb();
  seed(db, "2026-11-03", "Which Postgres host should I use?");
  const ctx = { db, sessionId: "s", timeZone: IST };

  const answer = withRecalledQuestion(
    ctx,
    "2026-11-03",
    "What did I ask you on 3 November? Is your answer still correct today?",
    "Neon was recorded on 2026-11-03 but is not confirmed as current."
  );

  assert.match(answer, /You asked: “Which Postgres host should I use\?”/);
  assert.match(answer, /not confirmed as current/);
  db.close();
});

test("a non-recall question is not prefixed", () => {
  const db = freshDb();
  seed(db, "2026-11-03", "Which Postgres host should I use?");
  const ctx = { db, sessionId: "s", timeZone: IST };

  const answer = withRecalledQuestion(
    ctx,
    "2026-11-03",
    "Has Postgres pricing changed since 3 November?",
    "Neon is unchanged."
  );

  assert.equal(answer, "Neon is unchanged.");
  db.close();
});
