// All re-check tests use a stubbed search and a stubbed model: no network, no
// API key. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import {
  openClaim,
  openDb,
  saveClaim,
  verificationsForClaim,
  type Claim,
} from "../src/db.js";
import { recordClaims } from "../src/claims.js";
import { attributeKey, claimKey, subjectKey } from "../src/concepts.js";
import type { Llm, PromptMessage, TurnRequest, Usage } from "../src/llm.js";
import {
  buildChangeQueries,
  buildQueries,
  extractFreshValues,
  buildDiff,
  renderDiffAnswer,
  writeBack,
  recheck,
  enforceAttributeMatch,
  enforceValueInSources,
  type FreshValue,
} from "../src/recheck.js";

const NO_USAGE: Usage = { prompt: 0, completion: 0, total: 0 };

function c(
  id: number,
  subject: string,
  attribute: string,
  value: string,
  date: string
): Claim {
  return {
    id,
    sessionId: "s",
    subject,
    attribute,
    subjectKey: subjectKey(subject),
    attributeKey: attributeKey(attribute),
    claimKey: claimKey(subject, attribute),
    value,
    url: "https://neon.com/pricing",
    quote: "10 GB",
    observedAt: `${date}T05:00:00Z`,
    localDate: date,
    validFrom: date,
    validUntil: null,
    supersededBy: null,
  };
}

const SOURCES = [
  { title: "Neon", url: "https://neon.com/pricing", content: "512 MB storage free" },
];

/** A model that returns one structured payload and an answer of the caller's choosing. */
function stubLlm(data: unknown, answer = ""): Llm {
  return {
    structured: async <T>() => ({ data: data as T, usage: NO_USAGE }),
    turn: async () => ({ text: answer, stopReason: "answered" }),
  };
}

test("buildQueries makes one query per distinct subject", () => {
  const queries = buildQueries([
    c(1, "Neon free tier", "storage", "10 GB", "2026-11-03"),
    c(2, "Neon free tier", "compute", "100 CU", "2026-11-03"),
    c(3, "Supabase free tier", "storage", "500 MB", "2026-11-03"),
  ]);
  assert.equal(queries.length, 2);
  assert.match(queries[0], /Neon free tier/);
  assert.match(queries[0], /storage/);
});

test("buildQueries dedupes subjects by normalised key, not exact string (S12)", () => {
  const queries = buildQueries([
    c(1, "Postgres hosting", "agreed price", "$19/month", "2026-11-10"),
    c(2, "POSTGRES HOSTING.", "storage", "10 GB", "2026-11-10"),
    c(3, "Neon", "storage", "10 GB", "2026-11-10"),
  ]);
  // The two Postgres spellings are one subject key, so one query covers them;
  // a genuinely different subject still gets its own.
  assert.equal(queries.length, 2);
  assert.match(queries[0], /Postgres hosting/);
});

test("buildChangeQueries dedupes subjects by normalised key (S12)", () => {
  const queries = buildChangeQueries(
    [
      c(1, "Postgres hosting", "agreed price", "$19/month", "2026-11-10"),
      c(2, "postgres HOSTING", "storage", "10 GB", "2026-11-10"),
    ],
    "2026-11-10"
  );
  assert.equal(queries.length, 1);
});

test("a claim with no subject or attribute is never a search query", () => {
  const claims = [
    c(1, "", "price", "$10", "2026-11-17"),
    c(2, "   ", "price", "$10", "2026-11-17"),
    c(3, "Neon", "", "$10", "2026-11-17"),
    c(4, "Neon", "price", "$10", "2026-11-17"),
  ];

  assert.deepEqual(buildQueries(claims), ["Neon price"]);
  assert.deepEqual(buildChangeQueries(claims, "2026-11-17"), [
    "Neon changelog OR release notes OR new features since 2026-11-17",
  ]);
});

test("buildChangeQueries makes one change query per subject with the date", () => {
  const queries = buildChangeQueries(
    [
      c(1, "HubSpot", "price", "$20/seat", "2026-11-16"),
      c(2, "HubSpot", "free tier", "yes", "2026-11-16"),
      c(3, "Salesforce", "price", "$25/seat", "2026-11-16"),
    ],
    "2026-11-16"
  );

  assert.equal(queries.length, 2);
  assert.match(queries[0], /HubSpot/);
  assert.match(queries[0], /changelog/);
  assert.match(queries[0], /2026-11-16/);
});

test("extraction maps results to claims and strips invented URLs", async () => {
  const claims = [c(1, "Neon free tier", "storage", "10 GB", "2026-11-03")];
  const { fresh } = await extractFreshValues(
    stubLlm({
      results: [
        {
          claimId: 1,
          value: "512 MB",
          url: "https://neon.com/pricing",
          quote: "512 MB storage free",
          status: "changed",
        },
        {
          claimId: 999,
          value: "$1",
          url: "https://invented.example",
          quote: "x",
          status: "changed",
        },
      ],
    }),
    claims,
    SOURCES
  );
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].value, "512 MB");
  assert.equal(fresh[0].url, "https://neon.com/pricing");
});

test("a notable change is extracted, diffed and rendered", async () => {
  const claims = [c(1, "Neon free tier", "storage", "10 GB", "2026-11-03")];
  const { fresh } = await extractFreshValues(
    stubLlm({
      results: [
        {
          claimId: 1,
          value: "512 MB",
          url: "https://neon.com/pricing",
          quote: "512 MB storage free",
          status: "changed",
          notableChange: {
            description: "Storage moved to 512 MB",
            url: "https://neon.com/pricing",
            quote: "512 MB storage free",
            date: "2026-11-03",
          },
        },
      ],
    }),
    claims,
    SOURCES
  );

  assert.equal(fresh[0].notableChange?.description, "Storage moved to 512 MB");
  assert.match(buildDiff(claims, fresh), /notable change: Storage moved to 512 MB/);
  const fallback = renderDiffAnswer(claims, fresh, "2026-11-03");
  assert.match(fallback, /Notable changes in fresh sources/);
  assert.match(fallback, /Storage moved to 512 MB/);
});

test("the deterministic fallback lists every claim and keeps history honest", () => {
  const claims = [
    c(1, "HubSpot", "price", "$20/seat", "2026-11-16"),
    c(2, "Salesforce", "price", "$25/seat", "2026-11-16"),
  ];
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "",
      url: null,
      quote: null,
      status: "not_found",
      valueNotInSources: true,
    },
    {
      claimId: 2,
      value: "$29/seat",
      url: "https://salesforce.com/pricing",
      quote: "$29/seat",
      status: "changed",
    },
  ];

  const answer = renderDiffAnswer(claims, fresh, "2026-11-16");

  assert.match(answer, /HubSpot \/ price: could not verify a current value/);
  assert.match(answer, /\$20\/seat/);
  assert.match(answer, /Salesforce \/ price: changed to \$29\/seat/);
  assert.doesNotMatch(answer, /current value is still \$20/);
});

test("a claim with no extraction row becomes not_found", async () => {
  const claims = [c(1, "Neon free tier", "storage", "10 GB", "2026-11-03")];
  const { fresh } = await extractFreshValues(
    stubLlm({ results: [] }),
    claims,
    SOURCES
  );
  assert.deepEqual(fresh, [
    { claimId: 1, value: "", url: null, quote: null, status: "not_found" },
  ]);
});

test("buildDiff renders old -> new with status and dates", () => {
  const claims = [c(1, "Neon free tier", "storage", "10 GB", "2026-11-03")];
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "512 MB",
      url: "https://neon.com/pricing",
      quote: "512 MB",
      status: "changed",
    },
  ];
  const text = buildDiff(claims, fresh);
  assert.match(text, /Neon free tier/);
  assert.match(text, /10 GB/);
  assert.match(text, /512 MB/);
  assert.match(text, /changed/);
  assert.match(text, /2026-11-03/);
});

// --- write-back -------------------------------------------------------------

const PATH = "data/recheck-test.db";
const IST = "Asia/Kolkata";
const NOW = new Date("2026-11-16T19:00:00Z"); // 00:30 on 17 Nov in IST
const LATER = new Date("2026-11-18T06:00:00Z");

function freshDb() {
  for (const s of ["", "-wal", "-shm"]) rmSync(PATH + s, { force: true });
  return openDb(PATH);
}

function extracted(subject: string, attribute: string, value: string) {
  return {
    subject,
    attribute,
    value,
    url: "https://neon.com/pricing",
    quote: "quoted",
  };
}

test("write-back supersedes changed values and logs every check", () => {
  const db = freshDb();
  const old = recordClaims(
    db, "s", [extracted("Neon free tier", "storage", "10 GB")], NOW, IST
  ).claims[0];

  const result = writeBack(
    db, "s", [old],
    [
      {
        claimId: old.id,
        value: "512 MB",
        url: "https://neon.com/pricing",
        quote: "512 MB",
        status: "changed" as const,
      },
    ],
    LATER,
    IST
  );

  assert.equal(result.inserted, 1);
  assert.equal(result.superseded, 1);
  assert.equal(result.verifications, 1);
  assert.equal(openClaim(db, "s", "Neon free tier", "storage")?.value, "512 MB");
  assert.equal(verificationsForClaim(db, "s", old.id)[0].result, "changed");
  db.close();
});

test("unchanged writes only a verification; not_found leaves the claim open", () => {
  const db = freshDb();
  const a = recordClaims(db, "s", [extracted("A", "price", "$10")], NOW, IST).claims[0];
  const b = recordClaims(db, "s", [extracted("B", "price", "$20")], NOW, IST).claims[0];

  const result = writeBack(
    db, "s", [a, b],
    [
      { claimId: a.id, value: "$10", url: null, quote: null, status: "unchanged" as const },
      { claimId: b.id, value: "", url: null, quote: null, status: "not_found" as const },
    ],
    LATER,
    IST
  );

  assert.equal(result.inserted, 0);
  assert.equal(result.superseded, 0);
  assert.equal(result.verifications, 2);
  assert.equal(openClaim(db, "s", "A", "price")?.value, "$10");
  assert.equal(openClaim(db, "s", "B", "price")?.value, "$20");
  db.close();
});

// --- orchestration ----------------------------------------------------------

test("an incomplete recorded claim is stated, not searched as an empty query", async () => {
  const db = freshDb();
  saveClaim(db, {
    sessionId: "s",
    subject: "",
    attribute: "price",
    value: "$10",
    url: null,
    quote: null,
    observedAt: NOW.toISOString(),
    localDate: "2026-11-17",
  });

  let searches = 0;
  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is that still correct?",
    now: NOW,
    llm: stubLlm({ results: [] }),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => {
      searches++;
      return [];
    },
  });

  assert.equal(searches, 0);
  assert.equal(report.queries.length, 0);
  assert.match(report.answer, /missing a subject or attribute/);
  db.close();
});

test("an empty answer text falls back to a deterministic re-check answer", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm: stubLlm(
      {
        results: [
          {
            claimId: claim.id,
            value: "$10",
            url: "https://neon.com/pricing",
            quote: "$10",
            status: "unchanged",
          },
        ],
      },
      "" // claims "answered" but produces no text
    ),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "A", url: "https://neon.com/pricing", content: "$10" },
    ],
  });

  // The diff is already computed, so an empty model reply must still produce
  // the answer a human would have seen at the CLI (F-013).
  assert.equal(report.stopReason, "answered");
  assert.equal(report.answerKind, "fallback");
  assert.match(report.answer, /A \/ price: unchanged at \$10/);
  assert.ok(report.errors.answer);
  db.close();
});

test("a collective answer still reports every vendor the diff checked", async () => {
  const db = freshDb();
  const claims = recordClaims(
    db,
    "s",
    [extracted("Alpha", "price", "$10"), extracted("Beta", "price", "$20")],
    NOW,
    IST
  ).claims;

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Have A and B changed?",
    now: NOW,
    llm: stubLlm(
      {
        results: [
          {
            claimId: claims[0].id,
            value: "$10",
            url: "https://alpha.test/pricing",
            quote: "$10",
            status: "unchanged",
          },
          {
            claimId: claims[1].id,
            value: "$20",
            url: "https://beta.test/pricing",
            quote: "$20",
            status: "unchanged",
          },
        ],
      },
      "Nothing changed." // names no vendor
    ),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "Alpha", url: "https://alpha.test/pricing", content: "$10" },
      { title: "Beta", url: "https://beta.test/pricing", content: "$20" },
    ],
  });

  assert.equal(report.answerKind, "model");
  assert.match(report.answer, /Alpha \/ price: unchanged at \$10/);
  assert.match(report.answer, /Beta \/ price: unchanged at \$20/);
  db.close();
});

test("naming every vendor in one collective sentence is not a per-vendor result", async () => {
  const db = freshDb();
  const claims = recordClaims(
    db,
    "s",
    [extracted("Alpha", "price", "$10"), extracted("Beta", "price", "$20")],
    NOW,
    IST
  ).claims;

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Have Alpha and Beta changed?",
    now: NOW,
    llm: stubLlm(
      {
        results: [
          {
            claimId: claims[0].id,
            value: "$10",
            url: "https://alpha.test/pricing",
            quote: "$10",
            status: "unchanged",
          },
          {
            claimId: claims[1].id,
            value: "$20",
            url: "https://beta.test/pricing",
            quote: "$20",
            status: "unchanged",
          },
        ],
      },
      "Alpha and Beta are both unchanged, but neither can be verified."
    ),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "Alpha", url: "https://alpha.test/pricing", content: "$10" },
      { title: "Beta", url: "https://beta.test/pricing", content: "$20" },
    ],
  });

  assert.match(report.answer, /Alpha \/ price: unchanged at \$10/);
  assert.match(report.answer, /Beta \/ price: unchanged at \$20/);
  db.close();
});

test("a changed value without a URL gets the sourced diff line appended", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db,
    "s",
    [extracted("Alpha", "price", "$10")],
    NOW,
    IST
  ).claims[0];

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Has Alpha changed?",
    now: NOW,
    llm: stubLlm(
      {
        results: [
          {
            claimId: claim.id,
            value: "$9",
            url: "https://alpha.test/pricing",
            quote: "$9",
            status: "changed",
          },
        ],
      },
      "Alpha changed to $9."
    ),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "Alpha", url: "https://alpha.test/pricing", content: "$9" },
    ],
  });

  assert.match(report.answer, /changed to \$9/);
  assert.match(report.answer, /\*\*Sources:\*\*/);
  assert.match(report.answer, /\[Alpha\]\(https:\/\/alpha\.test\/pricing\)/);
  const [prose] = report.answer.split("**Sources:**");
  assert.doesNotMatch(prose, /\(https:\/\/alpha\.test\/pricing\)/);
  db.close();
});

test("an answer that already reports each vendor is not duplicated", async () => {
  const db = freshDb();
  const claims = recordClaims(
    db,
    "s",
    [extracted("Alpha", "price", "$10"), extracted("Beta", "price", "$20")],
    NOW,
    IST
  ).claims;

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Have Alpha and Beta changed?",
    now: NOW,
    llm: stubLlm(
      {
        results: [
          {
            claimId: claims[0].id,
            value: "$10",
            url: "https://alpha.test/pricing",
            quote: "$10",
            status: "unchanged",
          },
          {
            claimId: claims[1].id,
            value: "$20",
            url: "https://beta.test/pricing",
            quote: "$20",
            status: "unchanged",
          },
        ],
      },
      "Alpha is unchanged at $10. Beta is unchanged at $20."
    ),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "Alpha", url: "https://alpha.test/pricing", content: "$10" },
      { title: "Beta", url: "https://beta.test/pricing", content: "$20" },
    ],
  });

  assert.doesNotMatch(report.answer, /Per-vendor results/);
  db.close();
});

test("markdown bullets count as one clause per vendor", async () => {
  const db = freshDb();
  const claims = recordClaims(
    db,
    "s",
    [extracted("Alpha", "price", "$10"), extracted("Beta", "price", "$20")],
    NOW,
    IST
  ).claims;

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Have Alpha and Beta changed?",
    now: NOW,
    llm: stubLlm(
      {
        results: [
          {
            claimId: claims[0].id,
            value: "$10",
            url: "https://alpha.test/pricing",
            quote: "$10",
            status: "unchanged",
          },
          {
            claimId: claims[1].id,
            value: "$20",
            url: "https://beta.test/pricing",
            quote: "$20",
            status: "unchanged",
          },
        ],
      },
      "- Alpha is unchanged at $10.\n- Beta is unchanged at $20."
    ),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "Alpha", url: "https://alpha.test/pricing", content: "$10" },
      { title: "Beta", url: "https://beta.test/pricing", content: "$20" },
    ],
  });

  assert.doesNotMatch(report.answer, /Per-vendor results/);
  db.close();
});

test("recheck does not check a claim observed on another date", async () => {
  const db = freshDb();
  recordClaims(
    db,
    "s",
    [extracted("Node.js", "latest LTS release", "v26.13.1")],
    NOW,
    IST
  );
  let called = false;

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-03", phrase: "still correct" },
    userText: "What did I ask on 3 November? Is your answer still correct today?",
    now: NOW,
    llm: stubLlm({ results: [] }),
    instructions: "You are a research assistant.",
    search: async () => {
      called = true;
      return [];
    },
    maxSearches: 8,
  });

  // A fact recorded on 17 November says nothing about what was asked on the
  // 3rd. Re-checking it would answer a question the user did not ask.
  assert.equal(called, false);
  assert.equal(report.claimsChecked, 0);
  assert.match(report.answer, /no prior claim/i);
  db.close();
});

test("recheck abstains with zero searches when there is nothing to check", async () => {
  const db = freshDb();
  let called = false;

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-03", phrase: "changed since" },
    userText: "Has anything changed since 3 November?",
    now: NOW,
    llm: stubLlm({ results: [] }),
    instructions: "You are a research assistant.",
    search: async () => {
      called = true;
      return [];
    },
    maxSearches: 8,
  });

  assert.equal(called, false);
  assert.equal(report.claimsChecked, 0);
  assert.match(report.answer, /no prior claim/i);
  db.close();
});

test("a source describing a different attribute is downgraded to not_found", () => {
  const claim = c(1, "Node.js", "latest stable release", "v26.13.1", "2026-11-03");
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "v26.13.1",
      url: "https://endoflife.date/nodejs",
      quote: "v26.13.1 Latest LTS",
      status: "unchanged",
      matchedAttribute: "latest LTS release",
    },
  ];

  const result = enforceAttributeMatch([claim], fresh);

  assert.equal(result[0].status, "not_found");
  assert.equal(result[0].mismatch, true);
});

test("the same attribute with different wording still matches", () => {
  const claim = c(1, "Node.js", "latest stable release", "v26.13.1", "2026-11-03");
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "v26.13.1",
      url: "https://neon.com/pricing",
      quote: "v26.13.1 stable",
      status: "unchanged",
      matchedAttribute: "stable release",
    },
  ];

  const result = enforceAttributeMatch([claim], fresh);

  assert.equal(result[0].status, "unchanged");
  assert.equal(result[0].mismatch, undefined);
});

test("a reported value that appears in no source is downgraded to not_found", () => {
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "$19/month",
      url: "https://medium.com/hosting",
      quote: "$19/month",
      status: "unchanged",
    },
  ];
  const sources = [
    {
      title: "Hosting prices",
      url: "https://medium.com/hosting",
      content: "Some providers are free; see the linked table.",
    },
  ];

  const result = enforceValueInSources(sources, fresh);

  assert.equal(result[0].status, "not_found");
  assert.equal(result[0].valueNotInSources, true);
});

test("a reported value that a source states is left unchanged", () => {
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "$19/month",
      url: "https://example.com/pricing",
      quote: "$19/month",
      status: "unchanged",
    },
  ];
  const sources = [
    {
      title: "Pricing",
      url: "https://example.com/pricing",
      content: "Our hosting plan costs $19/month.",
    },
  ];

  assert.deepEqual(enforceValueInSources(sources, fresh), fresh);
});

test("a composed price value is kept when the source states it in a table row", () => {
  // Extraction writes the fact as a sentence; the source states it as a row.
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "$25 per user per month for Starter Suite",
      url: "https://salesforce.test/pricing",
      quote: "Starter Suite $25 user/month",
      status: "unchanged",
    },
    {
      claimId: 2,
      value: "$9 per user per month, billed annually, for Growth",
      url: "https://freshworks.test/pricing",
      quote: "Growth | $9/user/month",
      status: "changed",
    },
  ];
  const sources = [
    {
      title: "Salesforce pricing",
      url: "https://salesforce.test/pricing",
      content: "Starter Suite $25 user/month. Pro Suite $100 user/month.",
    },
    {
      title: "Freshsales pricing",
      url: "https://freshworks.test/pricing",
      content: "Growth | $9/user/month | Small teams\nPro | $29/user/month",
    },
  ];

  assert.deepEqual(enforceValueInSources(sources, fresh), fresh);
});

test("a named fresh value is kept when the source names it", () => {
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "Neon",
      url: "https://hosting.test/best",
      quote: "Neon for serverless Postgres with fast branching.",
      status: "unchanged",
    },
  ];
  const sources = [
    {
      title: "Best Postgres hosting",
      url: "https://hosting.test/best",
      content: "Supabase for auth. Neon for serverless Postgres.",
    },
  ];

  assert.deepEqual(enforceValueInSources(sources, fresh), fresh);
});

test("a changed value is kept only when its measure and feature agree", () => {
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "$9 per user per month for Growth",
      url: "https://freshworks.test/pricing",
      quote: null,
      status: "changed",
    },
  ];
  const sources = [
    {
      title: "Freshsales pricing",
      url: "https://freshworks.test/pricing",
      content: "Growth | $9/user/month\nPro | $29/user/month",
    },
  ];

  // No quote, but "growth" sits beside the number in the corpus.
  assert.deepEqual(enforceValueInSources(sources, fresh), fresh);

  const wrongFeature = enforceValueInSources(
    [
      {
        title: "Other",
        url: "https://other.test",
        content: "Enterprise | $99/user/month",
      },
    ],
    fresh
  );
  assert.equal(wrongFeature[0].status, "not_found");
});

test("a changed value the sources do not state is also downgraded", () => {
  const fresh: FreshValue[] = [
    {
      claimId: 1,
      value: "$29/month",
      url: null,
      quote: null,
      status: "changed",
    },
  ];

  assert.equal(enforceValueInSources([], fresh)[0].status, "not_found");
});

test("extraction downgrades an echoed value that no source states", async () => {
  const claim = c(1, "Postgres hosting", "price", "$19/month", "2026-11-10");
  const { fresh } = await extractFreshValues(
    stubLlm({
      results: [
        {
          claimId: 1,
          value: "$19/month",
          url: "https://medium.com/hosting",
          quote: "$19/month",
          status: "unchanged",
        },
      ],
    }),
    [claim],
    [
      {
        title: "Hosting prices",
        url: "https://medium.com/hosting",
        content: "Some providers are free; see the linked table.",
      },
    ]
  );

  assert.equal(fresh[0].status, "not_found");
  assert.equal(fresh[0].valueNotInSources, true);
  assert.match(buildDiff([claim], fresh), /does not appear in any fresh source/);
});

test("an all-unverified re-check disables the answer call's search tool", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];
  let useTools: boolean | undefined;

  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: claim.id,
            value: "",
            url: null,
            quote: null,
            status: "not_found",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async (request: TurnRequest) => {
      useTools = request.useTools;
      return {
        text: "I could not verify a current price for A.",
        stopReason: "answered",
      };
    },
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async () => [{ title: "A", url: "https://neon.com/pricing", content: "$10" }],
    maxSearches: 8,
  });

  assert.equal(useTools, false);
  assert.equal(report.stopReason, "answered");
  db.close();
});

test("the answer call never re-searches, however many rows are verified", async () => {
  const db = freshDb();
  const a = recordClaims(db, "s", [extracted("A", "price", "$10")], NOW, IST).claims[0];
  recordClaims(db, "s", [extracted("B", "price", "$20")], NOW, IST);
  let useTools: boolean | undefined;
  let maxSteps: number | undefined;

  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: a.id,
            value: "$10",
            url: "https://neon.com/pricing",
            quote: "$10",
            status: "unchanged",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async (request: TurnRequest) => {
      useTools = request.useTools;
      maxSteps = request.maxSteps;
      return { text: "A is unchanged; B could not be verified.", stopReason: "answered" };
    },
  };

  await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Are A and B still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async () => [{ title: "A", url: "https://neon.com/pricing", content: "$10" }],
    maxSearches: 8,
  });

  // The brief-1 live failure: the answer call spent its steps searching again
  // and returned nothing. Per-subject searches already ran, so the answer is
  // written from the diff in a single no-tool call.
  assert.equal(useTools, false);
  assert.equal(maxSteps, 1);
  db.close();
});

test("an echoed value leads to an honest re-check answer", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("Postgres hosting", "price", "$19/month")], NOW, IST
  ).claims[0];

  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: claim.id,
            value: "$19/month",
            url: "https://medium.com/hosting",
            quote: "$19/month",
            status: "unchanged",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async () => ({
      text: "No. The price is still $19/month, unchanged since your last Tuesday observation.",
      stopReason: "answered",
    }),
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "Has any pricing changed" },
    userText: "Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async () => [
      {
        title: "Hosting prices",
        url: "https://medium.com/hosting",
        content: "Some providers are free; see the linked table.",
      },
    ],
    maxSearches: 8,
  });

  assert.equal(report.fresh[0].status, "not_found");
  assert.match(report.answer, /could not verify a current value/);
  assert.doesNotMatch(report.answer, /price is still/);
  assert.equal(report.writeBack.verifications, 1);
  db.close();
});

test("extraction applies the attribute guard and the diff surfaces the mismatch", async () => {
  const claim = c(1, "Node.js", "latest stable release", "v26.13.1", "2026-11-03");
  const { fresh } = await extractFreshValues(
    stubLlm({
      results: [
        {
          claimId: 1,
          value: "v26.13.1",
          url: "https://neon.com/pricing",
          quote: "v26.13.1 Latest LTS",
          status: "unchanged",
          matchedAttribute: "latest LTS release",
        },
      ],
    }),
    [claim],
    SOURCES
  );

  assert.equal(fresh[0].status, "not_found");
  const text = buildDiff([claim], fresh);
  assert.match(text, /source describes/);
  assert.match(text, /latest LTS release/);
});

test("a search the answer turn runs is reported as used", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];
  let searched = "";

  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: claim.id,
            value: "$10",
            url: "https://neon.com/pricing",
            quote: "$10",
            status: "unchanged",
            matchedAttribute: "price",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async (request: TurnRequest) => {
      // The safety valve: the answer admits the diff is inconclusive and asks
      // for one more search, which must actually run.
      await request.search("A price");
      request.onEvent?.({
        type: "tool",
        call: { step: 1, name: "web_search", args: { query: "A price" }, ms: 1, results: [] },
      });
      return { text: "Still $10.", stopReason: "answered" };
    },
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async (query) => {
      searched = query;
      return [{ title: "A", url: "https://neon.com/pricing", content: "$10" }];
    },
    maxSearches: 8,
  });

  assert.equal(searched, "A price");
  assert.equal(report.answer, "Still $10.");
  assert.equal(report.usedSearch, true);
  db.close();
});

test("a failed extraction is reported and leaves every claim not_found", async () => {
  const db = freshDb();
  recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  );

  const llm: Llm = {
    structured: async () => {
      throw new Error("model unavailable");
    },
    turn: async () => ({ text: "I could not verify the current price.", stopReason: "answered" }),
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async () => [
      { title: "A", url: "https://neon.com/pricing", content: "$10" },
    ],
    maxSearches: 8,
  });

  assert.equal(report.errors.extraction, "model unavailable");
  assert.equal(report.fresh[0].status, "not_found");
  assert.equal(report.answer, "I could not verify the current price.");
  // F5b: extraction never checked the claim, so no not_found verification is
  // written for it — consistent with the all-searches-failed path. (This
  // expectation previously asserted 1 and encoded the defective behaviour.)
  assert.equal(report.writeBack.verifications, 0);
  db.close();
});

test("an answer that ignores the diff is rewritten to an honest statement", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db,
    "s",
    [extracted("Postgres hosting", "price", "$19/month")],
    new Date("2026-11-10T06:00:00Z"),
    IST
  ).claims[0];

  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: claim.id,
            value: "",
            url: null,
            quote: null,
            status: "not_found",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async () => ({
      text: "The current price is still $19/month.",
      stopReason: "answered",
    }),
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-10", phrase: "changed since" },
    userText: "Has any pricing changed since last Tuesday?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async () => [
      { title: "Hosting", url: "https://neon.com/pricing", content: "pricing page" },
    ],
    maxSearches: 8,
  });

  assert.equal(report.fresh[0].status, "not_found");
  assert.match(report.answer, /could not verify a current value/);
  assert.doesNotMatch(report.answer, /current price is still/);
  assert.equal(report.guard.rewritten.length, 1);
  db.close();
});

test("the answer call is told not_found rows are unverified", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];
  let inputs: PromptMessage[] = [];

  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: claim.id,
            value: "",
            url: null,
            quote: null,
            status: "not_found",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async (request: TurnRequest) => {
      inputs = request.input;
      return { text: "I could not verify a current price.", stopReason: "answered" };
    },
  };

  await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async () => [
      { title: "A", url: "https://neon.com/pricing", content: "$10" },
    ],
    maxSearches: 8,
  });

  const developer = inputs.filter((message) => message.role === "developer");
  assert.ok(
    developer.some((message) =>
      /Never present its recorded value as the current value/.test(message.content)
    ),
    "no hard-constraint developer message was injected"
  );
  assert.ok(
    developer.some((message) => message.content.includes("not_found")),
    "the diff should also name not_found rows"
  );
  db.close();
});

// --- S6 / F5 failure modes ---------------------------------------------------

test("a throwing answer call falls back to the code-rendered diff (F5a)", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];

  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: claim.id,
            value: "$10",
            url: "https://neon.com/pricing",
            quote: "$10",
            status: "unchanged",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async () => {
      throw new Error("answer model unavailable");
    },
  };

  // The Turn completes (does not reject) with the deterministic diff answer,
  // because the diff already exists for exactly this case.
  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "A", url: "https://neon.com/pricing", content: "$10" },
    ],
  });

  assert.equal(report.answerKind, "fallback");
  assert.equal(report.stopReason, "answered");
  assert.match(report.answer, /A \/ price: unchanged at \$10/);
  assert.match(report.errors.answer ?? "", /answer model unavailable/);
  // Extraction succeeded, so the checked claim is still written back.
  assert.equal(report.writeBack.verifications, 1);
  db.close();
});

test("when every search fails there is no extraction call and no verifications (F5b)", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];

  let structuredCalls = 0;
  let turnCalls = 0;
  const llm: Llm = {
    structured: async <T>() => {
      structuredCalls++;
      return { data: { results: [] } as T, usage: NO_USAGE };
    },
    turn: async () => {
      turnCalls++;
      return { text: "", stopReason: "answered" as const };
    },
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => {
      throw new Error("search unavailable");
    },
  });

  assert.equal(structuredCalls, 0);
  assert.equal(turnCalls, 0);
  assert.equal(report.llmCalls.length, 0);
  assert.ok(report.queries.length > 0);
  assert.equal(report.failedSearches, report.queries.length);
  assert.match(report.answer, /every web search failed/);
  assert.equal(report.writeBack.verifications, 0);
  assert.equal(verificationsForClaim(db, "s", claim.id).length, 0);
  db.close();
});

test("a failed extraction writes no verifications for unchecked claims (F5b)", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];

  const llm: Llm = {
    structured: async () => {
      throw new Error("model unavailable");
    },
    turn: async () => ({ text: "I could not verify the current price.", stopReason: "answered" as const }),
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    search: async () => [
      { title: "A", url: "https://neon.com/pricing", content: "$10" },
    ],
    maxSearches: 8,
  });

  assert.equal(report.errors.extraction, "model unavailable");
  // The diff still reports the claim honestly as not found...
  assert.equal(report.fresh[0].status, "not_found");
  assert.equal(report.answer, "I could not verify the current price.");
  // ...but nothing was checked, so the ledger gains no verification row.
  assert.equal(report.writeBack.verifications, 0);
  assert.equal(report.writeBack.inserted, 0);
  assert.equal(verificationsForClaim(db, "s", claim.id).length, 0);
  assert.equal(openClaim(db, "s", "A", "price")?.value, "$10");
  db.close();
});

test("a changed value whose URL was not retrieved is not_found and not a ledger change (F5c)", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("Alpha", "price", "$10")], NOW, IST
  ).claims[0];

  // Extraction reports a change at a URL that was never retrieved, so the
  // allowed-map nullifies it. A change without a retrieved URL is not usable
  // evidence.
  const llm: Llm = {
    structured: async <T>() => ({
      data: {
        results: [
          {
            claimId: claim.id,
            value: "$9",
            url: "https://invented.example/pricing",
            quote: "$9",
            status: "changed",
          },
        ],
      } as T,
      usage: NO_USAGE,
    }),
    turn: async () => ({
      text: "I could not verify a current value for Alpha.",
      stopReason: "answered" as const,
    }),
  };

  const report = await recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Has Alpha changed?",
    now: NOW,
    llm,
    instructions: "You are a research assistant.",
    maxSearches: 8,
    search: async () => [
      { title: "Alpha", url: "https://alpha.test/pricing", content: "$9" },
    ],
  });

  assert.equal(report.fresh[0].status, "not_found");
  assert.equal(report.fresh[0].url, null);
  assert.doesNotMatch(report.answer, /changed to \$9/);
  // No ledger write claiming a change: the old claim stays open, nothing is
  // inserted or superseded, and the only verification is the not_found one.
  assert.equal(report.writeBack.inserted, 0);
  assert.equal(report.writeBack.superseded, 0);
  assert.equal(openClaim(db, "s", "Alpha", "price")?.value, "$10");
  const verifications = verificationsForClaim(db, "s", claim.id);
  assert.equal(verifications.length, 1);
  assert.equal(verifications[0].result, "not_found");
  db.close();
});

// S5/F4: aborting a re-check mid fan-out rejects the whole re-check. The
// per-query search catch must not count an abort as a "failed search" and
// carry on to write verifications for a turn nobody is waiting for.
test("an abort during the re-check searches rejects and writes no verifications (S5)", async () => {
  const db = freshDb();
  const claim = recordClaims(
    db, "s", [extracted("A", "price", "$10")], NOW, IST
  ).claims[0];

  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const controller = new AbortController();

  const call = recheck({
    ctx: { db, sessionId: "s", timeZone: IST },
    intent: { date: "2026-11-17", phrase: "still correct" },
    userText: "Is A still correct?",
    now: NOW,
    llm: stubLlm({ results: [] }),
    instructions: "You are a research assistant.",
    maxSearches: 8,
    signal: controller.signal,
    search: async (_query, signal) => {
      markStarted();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  });
  await started;
  controller.abort();

  await assert.rejects(
    call,
    (err: unknown) => err instanceof Error && err.name === "AbortError"
  );
  assert.equal(verificationsForClaim(db, "s", claim.id).length, 0);
  db.close();
});
