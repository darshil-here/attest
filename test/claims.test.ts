// The ledger's reconcile logic and the extraction sanitizer are pure given a
// DB and a stubbed model. No network, no API key. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import {
  claimsBySubject,
  claimsForDate,
  openClaim,
  openClaims,
  openDb,
  saveClaim,
  saveVerification,
  verificationsForClaim,
} from "../src/db.js";
import {
  extractClaims,
  recordClaims,
  type ExtractedClaim,
} from "../src/claims.js";
import type { Llm, StructuredRequest, Usage } from "../src/llm.js";
import type { EnrichedSource, SearchResult } from "../src/search.js";
import Database from "better-sqlite3";
import { attributeKey, claimKey, subjectKey } from "../src/concepts.js";

const PATH = "data/claims-test.db";
const IST = "Asia/Kolkata";
const NOW = new Date("2026-11-16T19:00:00Z"); // 00:30 on 17 Nov in IST
const NO_USAGE: Usage = { prompt: 0, completion: 0, total: 0 };

function freshDb() {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(PATH + suffix, { force: true });
  return openDb(PATH);
}

function claim(
  subject: string,
  attribute: string,
  value: string
): ExtractedClaim {
  return { subject, attribute, value, url: "https://example.com/pricing", quote: "quoted" };
}

function stubLlm(data: unknown): Llm {
  return {
    // The real method is generic; a fake answers every request with one payload.
    structured: async <T>() => ({ data: data as T, usage: NO_USAGE }),
    turn: async () => {
      throw new Error("claim extraction does not run a tool loop");
    },
  };
}

// --- record / reconcile -----------------------------------------------------

test("a verification records a check in the user's timezone", () => {
  const db = freshDb();
  const c = recordClaims(
    db, "s", [claim("Neon free tier", "storage", "10 GB")], NOW, IST
  ).claims[0];
  const v = saveVerification(db, {
    sessionId: "s",
    claimId: c.id,
    checkedAt: NOW.toISOString(),
    localDate: "2026-11-17",
    result: "unchanged",
    newValue: null,
    url: null,
  });
  assert.equal(v.result, "unchanged");
  assert.equal(verificationsForClaim(db, "s", c.id).length, 1);
  db.close();
});

test("new claims are recorded with observed/valid dates in the user's timezone", () => {
  const db = freshDb();
  const result = recordClaims(
    db,
    "s",
    [claim("Neon free tier", "storage", "10 GB")],
    NOW,
    IST
  );

  assert.equal(result.inserted, 1);
  assert.equal(result.superseded, 0);
  assert.equal(result.unchanged, 0);
  const saved = result.claims[0];
  assert.equal(saved.observedAt, NOW.toISOString());
  assert.equal(saved.localDate, "2026-11-17"); // not 16 — the UTC date
  assert.equal(saved.validFrom, saved.localDate);
  assert.equal(saved.validUntil, null);
  db.close();
});

test("an identical re-observation is a no-op (idempotent)", () => {
  const db = freshDb();
  const first = recordClaims(db, "s", [claim("Neon free tier", "storage", "10 GB")], NOW, IST);
  const again = recordClaims(db, "s", [claim("Neon free tier", "storage", "10 GB")], NOW, IST);

  assert.equal(first.inserted, 1);
  assert.equal(again.inserted, 0);
  assert.equal(again.unchanged, 1);
  assert.equal(again.claims[0].id, first.claims[0].id); // no new row
  assert.equal(openClaims(db, "s").length, 1);
  db.close();
});

test("a changed value closes the old row and links it to the new one", () => {
  const db = freshDb();
  recordClaims(db, "s", [claim("Neon free tier", "storage", "10 GB")], NOW, IST);
  const later = new Date("2026-11-18T06:00:00Z");
  const second = recordClaims(db, "s", [claim("Neon free tier", "storage", "512 MB")], later, IST);

  assert.equal(second.inserted, 1);
  assert.equal(second.superseded, 1);

  const fresh = second.claims[0];
  const old = claimsBySubject(db, "s", "Neon free tier")[0];
  assert.equal(old.validUntil, "2026-11-18");
  assert.equal(old.supersededBy, fresh.id);
  assert.equal(fresh.validFrom, "2026-11-18");
  assert.equal(fresh.validUntil, null);
  assert.equal(openClaim(db, "s", "Neon free tier", "storage")?.value, "512 MB");
  db.close();
});

test("the version chain is readable oldest-first by subject", () => {
  const db = freshDb();
  recordClaims(db, "s", [claim("ChatGPT Plus", "price", "$20/month")], NOW, IST);
  recordClaims(
    db,
    "s",
    [claim("ChatGPT Plus", "price", "$25/month")],
    new Date("2026-11-18T06:00:00Z"),
    IST
  );

  const chain = claimsBySubject(db, "s", "ChatGPT Plus");
  assert.deepEqual(
    chain.map((c) => c.value),
    ["$20/month", "$25/month"]
  );
  assert.equal(openClaims(db, "s").length, 1); // only the new value is current
  db.close();
});

test("same subject, different attribute are separate claims", () => {
  const db = freshDb();
  recordClaims(
    db,
    "s",
    [
      claim("Neon free tier", "storage", "10 GB"),
      claim("Neon free tier", "compute", "100 CU-hours"),
    ],
    NOW,
    IST
  );
  assert.equal(openClaims(db, "s").length, 2);
  assert.equal(openClaim(db, "s", "Neon free tier", "storage")?.value, "10 GB");
  assert.equal(
    openClaim(db, "s", "Neon free tier", "compute")?.value,
    "100 CU-hours"
  );
  db.close();
});

test("openClaims with a limit returns the newest beliefs first, bounded in SQL", () => {
  const db = freshDb();
  recordClaims(
    db,
    "s",
    [
      claim("Subject 0", "field", "value-0"),
      claim("Subject 1", "field", "value-1"),
      claim("Subject 2", "field", "value-2"),
      claim("Subject 3", "field", "value-3"),
      claim("Subject 4", "field", "value-4"),
    ],
    NOW,
    IST
  );

  // Bounded at the seam: only the two newest, newest first — not the two
  // oldest of a whole-ledger load.
  assert.deepEqual(
    openClaims(db, "s", 2).map((c) => c.value),
    ["value-4", "value-3"]
  );
  // Unbounded keeps the legacy no-limit behaviour, now newest first.
  assert.deepEqual(
    openClaims(db, "s").map((c) => c.value),
    ["value-4", "value-3", "value-2", "value-1", "value-0"]
  );
  db.close();
});

test("claims are queried by local date and scoped to a session", () => {
  const db = freshDb();
  recordClaims(db, "s1", [claim("Neon free tier", "storage", "10 GB")], NOW, IST);
  recordClaims(db, "other", [claim("Secret tool", "price", "$9")], NOW, IST);

  assert.equal(claimsForDate(db, "s1", "2026-11-17").length, 1);
  assert.equal(claimsForDate(db, "s1", "2026-11-16").length, 0); // UTC date, wrong
  assert.equal(claimsForDate(db, "other", "2026-11-17").length, 1);
  assert.equal(openClaim(db, "other", "Neon free tier", "storage"), null);
  db.close();
});

// --- claim identity keys (S12/F6) ---------------------------------------------

test("case/punctuation variants of subject+attribute supersede, not parallel (S12)", () => {
  const db = freshDb();
  recordClaims(db, "s", [claim("Postgres hosting", "agreed price", "$19/month")], NOW, IST);
  const second = recordClaims(
    db,
    "s",
    [claim("POSTGRES HOSTING", "Agreed price.", "$29/month")],
    new Date("2026-11-18T06:00:00Z"),
    IST
  );

  assert.equal(second.inserted, 1);
  assert.equal(second.superseded, 1);
  assert.equal(second.unchanged, 0);
  // One open belief for the key, whichever spelling a lookup uses.
  assert.equal(openClaims(db, "s").length, 1);
  assert.equal(openClaim(db, "s", "postgres hosting", "agreed price")?.value, "$29/month");
  assert.equal(openClaim(db, "s", "POSTGRES HOSTING", "AGREED PRICE.")?.value, "$29/month");
  // The chain is readable under either spelling of the subject.
  assert.deepEqual(
    claimsBySubject(db, "s", "postgres HOSTING").map((c) => c.value),
    ["$19/month", "$29/month"]
  );
  db.close();
});

test("genuinely different attributes stay distinct under variant spellings (S12 boundary)", () => {
  const db = freshDb();
  recordClaims(db, "s", [claim("Neon free tier", "storage", "10 GB")], NOW, IST);
  const second = recordClaims(
    db,
    "s",
    [claim("NEON FREE TIER", "price", "$0")],
    NOW,
    IST
  );

  assert.equal(second.superseded, 0);
  assert.equal(openClaims(db, "s").length, 2);
  assert.equal(openClaim(db, "s", "neon free tier", "STORAGE")?.value, "10 GB");
  assert.equal(openClaim(db, "s", "neon free tier", "price.")?.value, "$0");
  db.close();
});

test("a value differing only in case/whitespace is unchanged, not a supersede (S12)", () => {
  const db = freshDb();
  const first = recordClaims(db, "s", [claim("Neon free tier", "storage", "10 GB")], NOW, IST);
  const again = recordClaims(db, "s", [claim("Neon free tier", "storage", "10  gb")], NOW, IST);

  assert.equal(again.unchanged, 1);
  assert.equal(again.inserted, 0);
  assert.equal(again.superseded, 0);
  assert.equal(again.claims[0].id, first.claims[0].id);
  assert.equal(openClaims(db, "s").length, 1);
  db.close();
});

// --- pre-v4 parallel duplicates (S12 follow-up) -------------------------------
// Rows written under exact-string keying can leave two open claims with
// different values under one claim_key. Reconciling that key must close
// every stale parallel, or it stays "current" in openClaims/notebook forever.

function seedParallelOpens(db: ReturnType<typeof freshDb>) {
  const older = saveClaim(db, {
    sessionId: "s",
    subject: "Postgres hosting",
    attribute: "agreed price",
    value: "$19/month",
    url: null,
    quote: null,
    observedAt: NOW.toISOString(),
    localDate: "2026-11-17",
  });
  const newer = saveClaim(db, {
    sessionId: "s",
    subject: "POSTGRES HOSTING",
    attribute: "Agreed price.",
    value: "$29/month",
    url: null,
    quote: null,
    observedAt: NOW.toISOString(),
    localDate: "2026-11-17",
  });
  assert.equal(older.claimKey, newer.claimKey);
  assert.equal(openClaims(db, "s").length, 2); // parallel opens before reconcile
  return { older, newer };
}

test("recording a new value closes every parallel open for the key (S12 follow-up)", () => {
  const db = freshDb();
  const { older, newer } = seedParallelOpens(db);

  const later = new Date("2026-11-18T06:00:00Z");
  const result = recordClaims(
    db,
    "s",
    [claim("postgres hosting", "agreed price", "$25/month")],
    later,
    IST
  );

  assert.equal(result.inserted, 1);
  // `superseded` counts extracted claims reconciled, not rows closed: two
  // rows closed here, one extracted claim superseded.
  assert.equal(result.superseded, 1);
  const fresh = result.claims[0];
  const chain = claimsBySubject(db, "s", "Postgres hosting");
  assert.equal(chain.length, 3);
  for (const stale of [older, newer]) {
    const row = chain.find((c) => c.id === stale.id);
    assert.equal(row?.validUntil, "2026-11-18");
    assert.equal(row?.supersededBy, fresh.id);
  }
  // One current belief per key again.
  assert.equal(openClaims(db, "s").length, 1);
  assert.equal(openClaim(db, "s", "Postgres hosting", "agreed price")?.value, "$25/month");
  db.close();
});

test("the unchanged path closes stale parallel opens onto the survivor (S12 follow-up)", () => {
  const db = freshDb();
  const { older, newer } = seedParallelOpens(db);
  // openClaim resolves to the newest parallel ($29); re-observing it is a
  // no-op for the survivor but must still retire the stale $19 row.
  const result = recordClaims(
    db,
    "s",
    [claim("Postgres hosting", "agreed price", "$29/month")],
    new Date("2026-11-18T06:00:00Z"),
    IST
  );

  assert.equal(result.unchanged, 1);
  assert.equal(result.inserted, 0);
  assert.equal(result.superseded, 0);
  assert.equal(result.claims[0].id, newer.id); // survivor is the newest row

  const chain = claimsBySubject(db, "s", "POSTGRES HOSTING.");
  const staleRow = chain.find((c) => c.id === older.id);
  const survivorRow = chain.find((c) => c.id === newer.id);
  assert.equal(staleRow?.validUntil, "2026-11-18");
  assert.equal(staleRow?.supersededBy, newer.id);
  assert.equal(survivorRow?.validUntil, null);
  assert.equal(survivorRow?.supersededBy, null);
  assert.equal(openClaims(db, "s").length, 1);
  assert.equal(openClaim(db, "s", "postgres hosting", "AGREED PRICE.")?.value, "$29/month");
  db.close();
});

test("claimsForDate returns only the latest belief per key after a same-day supersede (S12)", () => {
  const db = freshDb();
  // Both observations land on 2026-11-17 in IST (NOW is 00:30 IST that day).
  recordClaims(
    db,
    "s",
    [
      claim("Postgres hosting", "agreed price", "$19/month"),
      claim("Neon free tier", "storage", "10 GB"),
    ],
    NOW,
    IST
  );
  recordClaims(
    db,
    "s",
    [claim("POSTGRES HOSTING", "Agreed price.", "$29/month")],
    new Date("2026-11-16T20:00:00Z"), // 01:30 IST, still 17 November
    IST
  );

  const thatDay = claimsForDate(db, "s", "2026-11-17");
  // One row per key: the superseded $19 row is history, not a second belief
  // for the re-check to compare.
  assert.equal(thatDay.length, 2);
  assert.equal(openClaim(db, "s", "Postgres hosting", "agreed price")?.value, "$29/month");
  const postgres = thatDay.find((c) => subjectKey(c.subject) === subjectKey("Postgres hosting"));
  assert.equal(postgres?.value, "$29/month");
  assert.equal(thatDay.some((c) => c.value === "$19/month"), false);
  db.close();
});

test("claimsForDate keeps each day's own latest belief (S12)", () => {
  const db = freshDb();
  recordClaims(db, "s", [claim("Postgres hosting", "agreed price", "$19/month")], NOW, IST);
  recordClaims(
    db,
    "s",
    [claim("POSTGRES HOSTING", "agreed price", "$29/month")],
    new Date("2026-11-18T06:00:00Z"),
    IST
  );

  assert.deepEqual(
    claimsForDate(db, "s", "2026-11-17").map((c) => c.value),
    ["$19/month"]
  );
  assert.deepEqual(
    claimsForDate(db, "s", "2026-11-18").map((c) => c.value),
    ["$29/month"]
  );
  db.close();
});

// The pre-v4 shape (migrations 1–3 as originally shipped, no key columns).
const LEGACY_SCHEMA = `
  CREATE TABLE turns (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT    NOT NULL,
    role       TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
    content    TEXT    NOT NULL,
    created_at TEXT    NOT NULL,
    local_date TEXT    NOT NULL
  );
  CREATE TABLE claims (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT    NOT NULL,
    subject       TEXT    NOT NULL,
    attribute     TEXT    NOT NULL,
    value         TEXT    NOT NULL,
    url           TEXT,
    quote         TEXT,
    observed_at   TEXT    NOT NULL,
    local_date    TEXT    NOT NULL,
    valid_from    TEXT    NOT NULL,
    valid_until   TEXT,
    superseded_by INTEGER REFERENCES claims(id)
  );
  CREATE TABLE verifications (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL,
    claim_id    INTEGER NOT NULL REFERENCES claims(id),
    checked_at  TEXT NOT NULL,
    local_date  TEXT NOT NULL,
    result      TEXT NOT NULL CHECK (result IN ('changed','unchanged','not_found')),
    new_value   TEXT,
    url         TEXT
  );
`;

test("a pre-v4 database opens under v4 with claim keys backfilled (S12 migration)", () => {
  const path = "data/claims-migration-test.db";
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });

  const legacy = new Database(path);
  legacy.exec(LEGACY_SCHEMA);
  legacy.pragma("user_version = 3");
  legacy
    .prepare(
      `INSERT INTO claims
         (session_id, subject, attribute, value, url, quote, observed_at, local_date, valid_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      "s",
      "Neon Free Tier",
      "Storage",
      "10 GB",
      null,
      null,
      "2026-11-16T19:00:00.000Z",
      "2026-11-17",
      "2026-11-17"
    );
  legacy.close();

  const db = openDb(path);
  assert.equal(db.pragma("user_version", { simple: true }), 4);

  // Backfilled keys are the same claimKey a normalised lookup computes.
  const found = openClaim(db, "s", "neon free tier", "storage.");
  assert.equal(found?.value, "10 GB");
  assert.equal(found?.subjectKey, subjectKey("Neon Free Tier"));
  assert.equal(found?.attributeKey, attributeKey("Storage"));
  assert.equal(found?.claimKey, claimKey("Neon Free Tier", "Storage"));

  // A variant-spelling recording supersedes the backfilled row.
  const second = recordClaims(
    db,
    "s",
    [claim("NEON FREE TIER", "storage", "512 MB")],
    new Date("2026-11-18T06:00:00Z"),
    IST
  );
  assert.equal(second.inserted, 1);
  assert.equal(second.superseded, 1);
  assert.equal(openClaims(db, "s").length, 1);
  assert.equal(openClaim(db, "s", "Neon Free Tier", "Storage")?.value, "512 MB");
  db.close();
});

test("a fresh database is created directly at v4 with key columns (S12)", () => {
  const path = "data/claims-fresh-v4-test.db";
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  const db = openDb(path);

  assert.equal(db.pragma("user_version", { simple: true }), 4);
  const columns = (
    db.pragma("table_info(claims)") as Array<{ name: string }>
  ).map((c) => c.name);
  for (const column of ["subject_key", "attribute_key", "claim_key"]) {
    assert.ok(columns.includes(column), `fresh claims table missing ${column}`);
  }

  recordClaims(db, "s", [claim("Postgres hosting", "agreed price", "$19/month")], NOW, IST);
  assert.equal(openClaim(db, "s", "POSTGRES HOSTING.", "Agreed Price")?.value, "$19/month");
  db.close();
});

// --- extraction sanitizer (stubbed model, still no network) -----------------

const SOURCES: SearchResult[] = [
  { title: "Neon", url: "https://neon.com/pricing", content: "10 GB storage free" },
];

test("extraction drops invented URLs, empty fields and duplicates", async () => {
  const { claims: extracted } = await extractClaims(
    stubLlm({
      claims: [
        {
          subject: "Neon free tier",
          attribute: "storage",
          value: "10 GB",
          url: "https://neon.com/pricing", // allowed
          quote: "10 GB storage free",
        },
        {
          subject: "Invented",
          attribute: "price",
          value: "$1",
          url: "https://not-a-retrieved-source.com", // invented -> dropped URL
          quote: "made up",
        },
        { subject: "  ", attribute: "x", value: "y", url: null, quote: null }, // empty -> dropped
        {
          subject: "Neon free tier",
          attribute: "storage",
          value: "10 GB",
          url: "https://neon.com/pricing",
          quote: "10 GB storage free",
        }, // duplicate -> dropped
      ],
    }),
    "Neon gives 10 GB free.",
    SOURCES
  );

  // D3: the invented-URL claim has no retrieved source to verify its quote
  // or numeric value against, so it is dropped outright — not recorded
  // with a nulled URL.
  assert.equal(extracted.length, 1);
  assert.deepEqual(
    extracted.map((c) => c.subject),
    ["Neon free tier"]
  );
  assert.equal(extracted[0].url, "https://neon.com/pricing");
});

test("extraction dedupes case/punctuation variants of the same claim (S12)", async () => {
  const { claims: extracted } = await extractClaims(
    stubLlm({
      claims: [
        {
          subject: "Neon free tier",
          attribute: "storage",
          value: "10 GB",
          url: "https://neon.com/pricing",
          quote: "10 GB storage free",
        },
        {
          subject: "NEON FREE TIER",
          attribute: "Storage.",
          value: "10 GB",
          url: "https://neon.com/pricing",
          quote: "10 GB storage free",
        },
      ],
    }),
    "Neon gives 10 GB free.",
    SOURCES
  );

  // Same claimKey + normalised value: the variant is a duplicate, so the
  // first spelling wins and only one claim reaches the ledger.
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].subject, "Neon free tier");
});

test("D3: a claim whose quote is not verbatim in the evidence text is dropped", async () => {
  const { claims: extracted } = await extractClaims(
    stubLlm({
      claims: [
        {
          subject: "Neon free tier",
          attribute: "storage",
          value: "10 GB",
          url: "https://neon.com/pricing",
          quote: "Neon gives you ten gigabytes of storage for free",
        },
      ],
    }),
    "Neon gives 10 GB free.",
    SOURCES
  );

  assert.deepEqual(extracted, [], "unverified quote must not be recorded (D3)");
});

test("D3: a claim with no quote is dropped, not recorded with quote null", async () => {
  const { claims: extracted } = await extractClaims(
    stubLlm({
      claims: [
        {
          subject: "Neon free tier",
          attribute: "storage",
          value: "10 GB",
          url: "https://neon.com/pricing",
          quote: null,
        },
      ],
    }),
    "Neon gives 10 GB free.",
    SOURCES
  );

  assert.deepEqual(extracted, []);
});

test("D3: a numeric value not stated by the quote/source is dropped", async () => {
  const { claims: extracted } = await extractClaims(
    stubLlm({
      claims: [
        {
          subject: "Neon free tier",
          attribute: "storage",
          value: "99 GB",
          url: "https://neon.com/pricing",
          // Verbatim in the source, but it states 10 GB, not 99 GB.
          quote: "10 GB storage free",
        },
      ],
    }),
    "Neon gives 99 GB free.",
    SOURCES
  );

  assert.deepEqual(extracted, []);
});

test("a claim quoted verbatim from fetched page text is kept, under the tracked URL", async () => {
  const sources: EnrichedSource[] = [
    {
      title: "Neon",
      url: "https://neon.com/pricing?ref=tracked",
      content: "Pricing plans for projects.",
      pageText: "The free tier includes 10 GB of storage for every project.",
      publishedAt: null,
    },
  ];
  let capturedInput = "";
  const capturing: Llm = {
    structured: async <T>(request: StructuredRequest) => {
      capturedInput = request.input;
      return {
        data: {
          claims: [
            {
              subject: "Neon free tier",
              attribute: "storage",
              // The clean canonical URL resolves to the tracked variant.
              value: "10 GB",
              url: "https://neon.com/pricing",
              quote:
                "The free tier includes 10 GB of storage for every project.",
            },
          ],
        } as T,
        usage: NO_USAGE,
      };
    },
    turn: async () => {
      throw new Error("claim extraction does not run a tool loop");
    },
  };

  const { claims: extracted } = await extractClaims(
    capturing,
    "The free tier includes 10 GB of storage.",
    sources,
    "How much storage does the Neon free tier include?"
  );

  // The extractor must see the fetched page, not just the snippet.
  assert.match(capturedInput, /10 GB of storage for every project/);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].url, "https://neon.com/pricing?ref=tracked");
  assert.equal(extracted[0].value, "10 GB");
});

test("extraction returns empty for a model that finds no claims", async () => {
  const { claims: extracted } = await extractClaims(
    stubLlm({ claims: [] }),
    "I don't know.",
    SOURCES
  );
  assert.deepEqual(extracted, []);
});

test("attribute uses the question's concept, not a sibling from the answer", async () => {
  const sources = [
    {
      title: "Node releases",
      url: "https://nodejs.org/en/about/previous-releases",
      content: "v26.13.1 Latest LTS",
    },
  ];
  const { claims: extracted } = await extractClaims(
    stubLlm({
      claims: [
        {
          subject: "Node.js",
          attribute: "latest LTS release",
          value: "v26.13.1",
          url: sources[0].url,
          quote: "v26.13.1 Latest LTS",
        },
      ],
    }),
    "v26.13.1 is the latest LTS.",
    sources,
    "What is the latest stable Node.js version?"
  );

  assert.equal(extracted[0].attribute, "latest stable release");
});

test("extraction is given the user's question so attributes stay grounded", async () => {
  let captured: StructuredRequest | undefined;
  const capturing: Llm = {
    structured: async <T>(request: StructuredRequest) => {
      captured = request;
      return { data: { claims: [] } as T, usage: NO_USAGE };
    },
    turn: async () => {
      throw new Error("claim extraction does not run a tool loop");
    },
  };

  await extractClaims(
    capturing,
    "v26.13.1 is the latest LTS.",
    SOURCES,
    "What is the latest stable Node.js version?"
  );

  assert.ok(captured);
  assert.match(captured.input, /latest stable Node\.js version/);
  assert.match(captured.input, /v26\.13\.1 is the latest LTS/);
  assert.match(captured.input, /neon\.com\/pricing/);
});
