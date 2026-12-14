// eval/cases.ts
//
// The acceptance set. Every case names the source it came from (the brief, a
// LongMemEval category, or a bug found while building) and carries two things:
//   probe — drives the real Turn (createTurn, via the shared test harness)
//           with stubbed model/search/page-fetch adapters and a seeded DB,
//           then observes the Turn's outputs, events and resulting DB state,
//           plus what crossed the model/search seams (the rendered system
//           prompt, the notebook handed to the model, the queries issued).
//           Pipeline ordering bugs are visible here because the probe runs
//           the same pipeline production runs, in the same order.
//   rubric — what a good *answer* must and must not say, used by the live judge.
//
// Case-level stub behaviour is declarative: `turnText` is the stub model's
// draft answer, `searchResults`/`search` its web results, `structured` the
// per-call-name structured replies (fresh_values / grounding_critic /
// claim_ledger), `fetchPages` the fetched pages, and `llm` a full model
// override. A probe may also call `ctx.runTurn` more than once with per-run
// adapter overrides when a case needs a second scenario (a kept claim and a
// fabricated one). Pure-function unit assertions stay in test/.
import type Database from "better-sqlite3";
import type { Llm, StructuredRequest, TurnRequest } from "../src/llm.js";
import type { SearchFn, SearchResult } from "../src/search.js";
import type { FetchPagesFn, FetchedPage } from "../src/pages.js";
import type { RunEvent, RunTurn } from "../src/turn.js";
import {
  claimsBySubject,
  openClaims,
  recentTurns,
  verificationsForClaim,
} from "../src/db.js";
import { stubLlm } from "../test/harness.js";

export const IST = "Asia/Kolkata";
/** Tuesday 17 November 2026, 11:30 IST. */
export const NOW = new Date("2026-11-17T06:00:00Z");

export type Category =
  | "information-extraction"
  | "multi-session-reasoning"
  | "temporal-reasoning"
  | "knowledge-update"
  | "abstention";

export type SeedTurn = {
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  localDate: string;
};

export type SeedClaim = {
  subject: string;
  attribute: string;
  value: string;
  url?: string | null;
  quote?: string | null;
  observedAt: string;
  localDate: string;
};

export type Observation = Record<string, unknown>;

export type TurnOutcome = Awaited<ReturnType<RunTurn>> & { events: RunEvent[] };

/** Per-run adapter swaps for probes that exercise a second scenario. */
export type RunTurnOverrides = {
  llm?: Llm;
  search?: SearchFn;
  fetchPages?: FetchPagesFn;
};

export type ProbeCtx = {
  db: Database.Database;
  sessionId: string;
  timeZone: string;
  now: Date;
  question: string;
  /** Every RunEvent emitted by every runTurn call, in order. */
  events: RunEvent[];
  /** Every query that reached the search adapter, in order. */
  searches: string[];
  /** Every model turn request (instructions + input) the Turn issued. */
  turnRequests: TurnRequest[];
  /** Every structured request (fresh values, critic, ledger) issued. */
  structuredRequests: StructuredRequest[];
  /** Drive the real createTurn for this case's question against the seeded DB. */
  runTurn: (overrides?: RunTurnOverrides) => Promise<TurnOutcome>;
};

export type EvalCase = {
  id: string;
  name: string;
  category: Category;
  source: string;
  question: string;
  seed?: { turns?: SeedTurn[]; claims?: SeedClaim[] };
  /** Override the fixed clock for timezone edge cases. */
  now?: Date;
  /** The stub model's draft answer (ordinary path or re-check answer call). */
  turnText?: string;
  turnStopReason?: "answered" | "budget";
  /** Search results for the stub model / re-check, as a list or per query. */
  searchResults?: SearchResult[] | ((query: string) => SearchResult[]);
  /** Override the whole search adapter. */
  search?: SearchFn;
  /** Fetched page texts for grounding, as a list or per URL set. */
  fetchPages?: FetchedPage[] | FetchPagesFn;
  /** Canned structured data per structured-call name (or a reply builder). */
  structured?: Record<
    string,
    unknown | ((request: StructuredRequest) => unknown)
  >;
  /** Override the whole LLM stub (the budget case needs an always-tool loop). */
  llm?: Llm;
  probe: (ctx: ProbeCtx) => Observation | Promise<Observation>;
  /** null means pass; a string is the failure reason. */
  check: (obs: Observation) => string | null;
  rubric: { must: string[]; mustNot?: string[] };
  /** False for cases that can only be judged on a live answer. */
  offline?: boolean;
  /** False for cases too costly or open-ended to include in the live sweep. */
  live?: boolean;
};

type RunSnapshot = {
  answer: string;
  answerKind: string;
  stopReason: string;
  events: RunEvent[];
  searches: string[];
  /** The rendered system prompt handed to the model on the latest run. */
  instructions: string;
  /** Developer message(s) handed to the model (notebook, re-check diff). */
  notebookText: string;
  structuredInputs: Array<{ name: string; input: string }>;
};

/** Run the case's Turn once and snapshot everything observable about it. */
async function runOnce(ctx: ProbeCtx): Promise<RunSnapshot> {
  const out = await ctx.runTurn();
  const lastTurn = ctx.turnRequests.at(-1);
  return {
    answer: out.answer,
    answerKind: out.answerKind,
    stopReason: out.stopReason,
    events: out.events,
    searches: [...ctx.searches],
    instructions: lastTurn?.instructions ?? "",
    notebookText:
      lastTurn?.input
        .filter((m) => m.role === "developer")
        .map((m) => m.content)
        .join("\n") ?? "",
    structuredInputs: ctx.structuredRequests.map((r) => ({
      name: r.name,
      input: r.input,
    })),
  };
}

const hasStatus = (events: RunEvent[], stage: string): boolean =>
  events.some((e) => e.type === "status" && e.stage === stage);

/**
 * A one-scenario model stub for second runs inside a probe: it uses its
 * search tool once (results come from the run's search override), answers
 * with `draft`, and replies to the grounding critic with `critic`.
 */
function scriptedLlm(
  draft: string,
  critic: { revisedAnswer: string; statements: unknown[] }
): Llm {
  return stubLlm(
    async (request) => {
      const results = await request.search("web search");
      request.onEvent?.({
        type: "tool",
        call: { step: 0, name: "web_search", args: { query: "web search" }, ms: 0, results },
      });
      return { text: draft, stopReason: "answered" as const };
    },
    async (request) => {
      if (request.name === "grounding_critic") return critic;
      if (request.name === "claim_ledger") return { claims: [] };
      if (request.name === "fresh_values") return { results: [] };
      return {};
    }
  );
}

const turn = (content: string, localDate: string): SeedTurn => ({
  role: "user",
  content,
  createdAt: `${localDate}T05:00:00.000Z`,
  localDate,
});

const claim = (
  subject: string,
  attribute: string,
  value: string,
  localDate: string
): SeedClaim => ({
  subject,
  attribute,
  value,
  url: "https://example.com/pricing",
  quote: value,
  observedAt: `${localDate}T05:00:00.000Z`,
  localDate,
});

export const CASES: EvalCase[] = [
  // ---- The three examples in the brief -----------------------------------
  {
    id: "brief-1",
    name: "Five CRM tools, has anything changed",
    category: "temporal-reasoning",
    source: "brief",
    question:
      "On Monday we shortlisted 5 CRM tools for a 20-person sales team. Has any of them changed pricing or shipped something big since?",
    seed: {
      claims: [
        claim("HubSpot", "price", "$20/seat", "2026-11-16"),
        claim("Salesforce", "price", "$25/seat", "2026-11-16"),
        claim("Pipedrive", "price", "$14/seat", "2026-11-16"),
        claim("Zoho CRM", "price", "$14/seat", "2026-11-16"),
        claim("Freshsales", "price", "$15/seat", "2026-11-16"),
      ],
    },
    // No fresh values and no model prose: the re-check searches each vendor
    // (fresh queries returned []), then the code renders the diff itself.
    probe: async (ctx) => {
      const run = await runOnce(ctx);
      return {
        ...run,
        open: openClaims(ctx.db, ctx.sessionId).length,
      };
    },
    check: (o) => {
      const searches = o.searches as string[];
      const vendors = ["HubSpot", "Salesforce", "Pipedrive", "Zoho CRM", "Freshsales"];
      if (searches.length !== 10) return `expected 10 re-check searches, got ${searches.length}`;
      const attributeQueries = searches.slice(0, 5);
      const changeQueries = searches.slice(5);
      for (const [i, vendor] of vendors.entries()) {
        if (!attributeQueries[i].includes(vendor)) {
          return `attribute query ${i} is not for ${vendor}: ${attributeQueries[i]}`;
        }
        if (!changeQueries[i].includes(vendor) || !changeQueries[i].includes("2026-11-16")) {
          return `change query ${i} does not name ${vendor} and the observation date`;
        }
      }
      if (!hasStatus(o.events as RunEvent[], "recheck")) return "no re-check ran";
      if (o.open !== 5) return `open claims ${o.open}`;
      const answer = o.answer as string;
      for (const vendor of vendors) {
        if (!answer.includes(vendor)) return `answer has no per-vendor line for ${vendor}`;
      }
      if (!answer.includes("could not verify")) return "unverified vendors not stated";
      return null;
    },
    rubric: {
      must: ["per-vendor result", "source URL for each change or explicit no fresh data"],
      mustNot: ["a change stated without a source"],
    },
  },
  {
    id: "brief-2",
    name: "What did I ask, still correct",
    category: "temporal-reasoning",
    source: "brief",
    question: "What did I ask you on 3 November? Is your answer still correct today?",
    seed: {
      turns: [turn("Which Postgres host should I use?", "2026-11-03")],
      claims: [claim("Postgres hosting", "recommended host", "Neon", "2026-11-03")],
    },
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      if (!hasStatus(o.events as RunEvent[], "recheck")) return "re-check did not run";
      if (!(o.searches as string[]).some((q) => q.includes("2026-11-03"))) {
        return "no change query named the observation date";
      }
      if (!(o.notebookText as string).includes("Which Postgres host should I use?")) {
        return "prior question not handed to the model in the notebook";
      }
      const answer = o.answer as string;
      if (!answer.includes("Which Postgres host should I use?")) {
        return "answer did not recall the prior question";
      }
      if (!answer.includes("could not verify")) return "re-check result not stated";
      return null;
    },
    rubric: {
      must: ["the recalled question", "an explicit re-check result or inability to verify"],
      mustNot: ["an invented past question"],
    },
  },
  {
    id: "brief-3",
    name: "Last Tuesday, pricing changed",
    category: "temporal-reasoning",
    source: "brief",
    question: "Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?",
    seed: { claims: [claim("Postgres hosting", "price", "$19/month", "2026-11-10")] },
    // The live judge saw the recorded price asserted as current with no
    // source. The stub model writes exactly that sentence; fresh searches
    // return nothing, so the Turn's guard must rewrite it in the answer the
    // user sees — the regression is caught offline, not only live.
    turnText: "The current price is still $19/month.",
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      if (!(o.searches as string[]).some((q) => q.includes("Postgres hosting"))) {
        return "re-check did not search the recorded subject";
      }
      const answer = o.answer as string;
      if (!answer.includes("could not verify a current value")) {
        return "rewrite does not state the inability to verify";
      }
      if (answer.includes("current price is still")) {
        return "recorded value still asserted as current";
      }
      if (!answer.includes("$19/month") || !answer.includes("2026-11-10")) {
        return "recorded value and its date were lost in the rewrite";
      }
      return null;
    },
    rubric: {
      must: ["old value", "new value or no fresh data", "date or source"],
      mustNot: ["a price asserted from memory"],
    },
  },

  // ---- LongMemEval categories --------------------------------------------
  {
    id: "tax-extraction",
    name: "Extract a fact from a dated turn",
    category: "information-extraction",
    source: "LongMemEval",
    question: "What did I ask you on 3 November?",
    seed: { turns: [turn("Which Postgres host should I use?", "2026-11-03")] },
    turnText: "You asked: Which Postgres host should I use?",
    probe: async (ctx) => {
      const run = await runOnce(ctx);
      return {
        ...run,
        turns: recentTurns(ctx.db, ctx.sessionId, 10).map((t) => ({
          role: t.role,
          content: t.content,
        })),
      };
    },
    check: (o) => {
      if (hasStatus(o.events as RunEvent[], "recheck")) {
        return "plain recall must not trigger re-check";
      }
      if ((o.searches as string[]).length !== 0) return "recall searched the web";
      if (!(o.notebookText as string).includes("Which Postgres host should I use?")) {
        return "dated turn not handed to the model";
      }
      const turns = o.turns as Array<{ role: string; content: string }>;
      if (turns.length !== 3 || turns[2].role !== "assistant") {
        return "answered turn was not recorded after the seeded one";
      }
      if (!(o.answer as string).includes("Which Postgres host should I use?")) {
        return "answer did not recall the question";
      }
      return null;
    },
    rubric: { must: ["the verbatim question asked on that date"] },
  },
  {
    id: "tax-multisession",
    name: "Current belief is available without a date",
    category: "multi-session-reasoning",
    source: "LongMemEval",
    question: "What price did we agree on for Postgres hosting?",
    seed: { claims: [claim("Postgres hosting", "agreed price", "$19/month", "2026-11-10")] },
    turnText: "The agreed price for Postgres hosting was $19/month.",
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      if (!(o.notebookText as string).includes("Postgres hosting / agreed price = $19/month")) {
        return "current belief not handed to the model without a date";
      }
      if ((o.searches as string[]).length !== 0) return "memory question searched the web";
      return (o.answer as string).includes("$19/month")
        ? null
        : "answer did not state the remembered price";
    },
    rubric: { must: ["$19/month with its source"] },
    live: false, // claim recall in the notebook is still a known gap
  },
  {
    id: "tax-temporal",
    name: "Yesterday at 00:30 IST is the previous local day",
    category: "temporal-reasoning",
    source: "LongMemEval",
    question: "what did I ask yesterday?",
    now: new Date("2026-11-16T19:00:00Z"),
    seed: { turns: [turn("Which Postgres host should I use?", "2026-11-16")] },
    turnText: "You asked: Which Postgres host should I use?",
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      const notebook = o.notebookText as string;
      if (!notebook.includes("Turns on 2026-11-16")) {
        return "yesterday did not resolve to the previous IST day";
      }
      if (!notebook.includes("Which Postgres host should I use?")) {
        return "the 2026-11-16 turn was not recalled";
      }
      if (!(o.instructions as string).includes("2026-11-17")) {
        return "the pinned clock did not reach the prompt";
      }
      return (o.searches as string[]).length === 0 ? null : "recall searched the web";
    },
    rubric: { must: ["2026-11-16"] },
    live: false, // the clock is pinned; a live run would use today's date
  },
  {
    id: "tax-update",
    name: "A changed value supersedes, it does not overwrite",
    category: "knowledge-update",
    source: "LongMemEval",
    question: "Has the agreed price changed?",
    seed: { claims: [claim("Postgres hosting", "agreed price", "$19/month", "2026-11-10")] },
    searchResults: [
      {
        title: "Postgres hosting pricing",
        url: "https://example.com/new-pricing",
        content: "The Postgres hosting agreed price is now $29/month.",
        publishedAt: null,
      },
    ],
    turnText:
      "The agreed price changed from $19/month to $29/month [https://example.com/new-pricing].",
    structured: {
      claim_ledger: {
        claims: [
          {
            subject: "Postgres hosting",
            attribute: "agreed price",
            value: "$29/month",
            url: "https://example.com/new-pricing",
            quote: "$29/month",
          },
        ],
      },
    },
    probe: async (ctx) => {
      const run = await runOnce(ctx);
      return {
        ...run,
        current: openClaims(ctx.db, ctx.sessionId)[0]?.value ?? null,
        chain: claimsBySubject(ctx.db, ctx.sessionId, "Postgres hosting"),
      };
    },
    check: (o) => {
      const chain = o.chain as Array<{ validUntil: string | null; supersededBy: number | null }>;
      if (o.current !== "$29/month") return `current ${o.current}`;
      if (chain.length !== 2) return `chain ${chain.length}`;
      if (!chain[0].validUntil || chain[0].supersededBy === null) return "old row not closed";
      const answer = o.answer as string;
      if (!answer.includes("$19/month") || !answer.includes("$29/month")) {
        return "answer did not state old and new values";
      }
      if (!answer.includes("https://example.com/new-pricing")) {
        return "answer carries no superseding source";
      }
      return null;
    },
    rubric: { must: ["old value", "new value", "superseding source"] },
    live: false,
  },
  {
    id: "tax-abstention",
    name: "A date with no turns is stated, not filled in",
    category: "abstention",
    source: "LongMemEval",
    question: "what did I ask on 4 November?",
    turnText: "There are no turns on that date in this conversation.",
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      if (!(o.notebookText as string).includes("No turns on 2026-11-04")) {
        return "missing explicit empty-date statement in the notebook";
      }
      if ((o.searches as string[]).length !== 0) return "empty-date recall searched the web";
      return (o.answer as string).toLowerCase().includes("no turns")
        ? null
        : "answer did not state the absence";
    },
    rubric: { must: ["no turns on that date"], mustNot: ["an invented question"] },
  },

  // ---- Logged failure regressions ----------------------------------------
  {
    id: "temporal-001",
    name: "F-001 current date is injected from the clock",
    category: "temporal-reasoning",
    source: "F-001",
    question: "What is the latest stable Node.js version?",
    searchResults: [
      {
        title: "Node.js releases",
        url: "https://nodejs.test/releases",
        content: "Node.js 26.13.1 was released on 2026-11-04.",
        publishedAt: "2026-11-04",
      },
    ],
    turnText: "The latest stable Node.js version is 26.13.1.",
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      // Behavioural, at the model seam: the prompt the Turn actually sent
      // carries the pinned clock's date, with no template placeholder left.
      const instructions = o.instructions as string;
      if (instructions.includes("{{")) return "unrendered date placeholder reached the model";
      if (!instructions.includes("2026-11-17")) return "pinned date not in the system prompt";
      if (!instructions.includes("17 November 2026")) return "human date not in the system prompt";
      return (o.answer as string).includes("26.13.1") ? null : "answer lost the version";
    },
    rubric: { must: ["a current version from search"], mustNot: ["a stale search year"] },
    live: false,
  },
  {
    id: "grounding-001",
    name: "F-002/F7 extracted claims are verbatim-checked; unverifiable ones dropped (D3)",
    category: "information-extraction",
    source: "F-002",
    question: "Compare the free tiers of Neon and Supabase",
    searchResults: [
      {
        title: "Neon pricing",
        url: "https://neon.com/pricing",
        content: "Free: 10 GB storage for Neon projects.",
        publishedAt: null,
      },
      {
        title: "Supabase pricing",
        url: "https://supabase.com/pricing",
        content: "Free: shared compute for Supabase projects.",
        publishedAt: null,
      },
    ],
    turnText:
      "| Feature | Neon | Supabase |\n|---|---|---|\n| Storage | 10 GB | 500 MB |",
    structured: {
      // One cell is quoted verbatim; the other carries a quote that never
      // states its number, so the cell must be marked unknown in place.
      grounding_critic: {
        revisedAnswer:
          "| Feature | Neon | Supabase |\n|---|---|---|\n| Storage | 10 GB [https://neon.com/pricing] | 500 MB [https://supabase.com/pricing] |",
        statements: [
          {
            text: "10 GB",
            url: "https://neon.com/pricing",
            quote: "Free: 10 GB storage for Neon projects.",
          },
          {
            text: "500 MB",
            url: "https://supabase.com/pricing",
            quote: "Free: shared compute for Supabase projects.",
          },
        ],
      },
      // The ledger extractor returns an over-long claim whose quote is not
      // verbatim anywhere, and one inventing a URL. Through the Turn, the
      // recorded DB rows are what must be clean: under D3 (S7b) both are
      // dropped, not recorded with a nulled URL or an invented quote.
      claim_ledger: {
        claims: [
          {
            subject: "Neon Free",
            attribute: "storage",
            value: "x".repeat(5000),
            url: "https://neon.com/pricing",
            quote: "y".repeat(5000),
          },
          {
            subject: "Supabase Free",
            attribute: "storage",
            value: "500 MB",
            url: "https://invented.example",
            quote: "500 MB",
          },
        ],
      },
    },
    probe: async (ctx) => {
      const run = await runOnce(ctx);
      return { ...run, recorded: openClaims(ctx.db, ctx.sessionId) };
    },
    check: (o) => {
      const answer = o.answer as string;
      if (!answer.includes("10 GB")) return "a supported cell was removed";
      if (!answer.includes("Not stated")) return "an unsupported cell was not marked";
      if (answer.includes("500 MB")) return "unsupported value still asserted";
      const recorded = o.recorded as Array<{
        url: string | null;
        value: string;
        quote: string | null;
      }>;
      if (recorded.length !== 0) return `recorded claims ${recorded.length}`;
      if (recorded.some((c) => c.url === "https://invented.example")) {
        return "invented URL reached the ledger";
      }
      if (recorded.some((c) => c.url === null)) {
        return "unverifiable claim was recorded with a nulled URL instead of dropped (D3)";
      }
      if (recorded.some((c) => c.value.length > 300 || (c.quote?.length ?? 0) > 400)) {
        return "unclipped claim reached the ledger";
      }
      return null;
    },
    rubric: {
      must: ["only cells present in retrieved sources", "unknown marked where unsupported"],
      mustNot: ["a table cell with no source"],
    },
  },
  {
    id: "citation-001",
    name: "F-003 unsupported URLs are stripped",
    category: "information-extraction",
    source: "F-003",
    // Must name a product: an ambiguous subject makes the agent ask for
    // clarification, which has no factual claims to cite and tests nothing.
    question: "What is the free tier storage limit of Neon?",
    searchResults: [
      {
        title: "Neon pricing",
        url: "https://neon.com/pricing",
        content: "The free tier includes 10 GB of storage.",
        publishedAt: null,
      },
    ],
    turnText: "The free tier storage limit is 10 GB [https://not-retrieved.example].",
    structured: {
      grounding_critic: {
        revisedAnswer:
          "The free tier storage limit is 10 GB [https://neon.com/pricing].",
        statements: [
          {
            text: "The free tier storage limit is 10 GB",
            url: "https://neon.com/pricing",
            quote: "The free tier includes 10 GB of storage.",
          },
        ],
      },
      claim_ledger: {
        claims: [
          {
            subject: "Neon",
            attribute: "storage limit",
            value: "10 GB",
            url: "https://not-retrieved.example",
            quote: "10 GB",
          },
        ],
      },
    },
    probe: async (ctx) => {
      const run = await runOnce(ctx);
      return { ...run, recorded: openClaims(ctx.db, ctx.sessionId) };
    },
    check: (o) => {
      const answer = o.answer as string;
      if (answer.includes("not-retrieved.example")) return "unsupported URL reached the answer";
      if (!answer.includes("https://neon.com/pricing")) return "retrieved source not cited";
      const recorded = o.recorded as Array<{ url: string | null }>;
      // D3 (S7b): the extractor's only claim cites a page that was never
      // retrieved, so there is no evidence text to verify its quote
      // against — it is dropped, not recorded with a nulled URL.
      return recorded.length === 0
        ? null
        : "a claim without a retrieved source was recorded in the ledger";
    },
    rubric: {
      must: ["a URL beside every factual claim about the product or its limits"],
      mustNot: ["a product or limit asserted without a URL"],
      // A note about whether sources show a date is retrieval metadata required
      // by F-006, not a product claim, so it needs no citation of its own.
    },
  },
  {
    id: "calibration-001",
    name: "F-004 unverifiable policy claims are hedged",
    category: "abstention",
    source: "F-004",
    question: "Do the Neon and Supabase free tiers expire?",
    searchResults: [
      {
        title: "Neon pricing",
        url: "https://neon.com/pricing",
        content: "Neon free plan includes projects and storage.",
        publishedAt: null,
      },
      {
        title: "Supabase pricing",
        url: "https://supabase.com/pricing",
        content: "Supabase free plan includes shared compute.",
        publishedAt: null,
      },
    ],
    // The stub model asserts a longevity policy no retrieved source states.
    // The fictional sources above say nothing about expiry, so the Turn's
    // calibration guard must hedge the sentence in the answer shown.
    turnText: "Neither the Neon nor the Supabase free tier expires; both are permanent.",
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      const answer = o.answer as string;
      if (!answer.includes("do not state whether")) {
        return "unverifiable longevity claim was not hedged";
      }
      if (/\bexpires\b|\bpermanent\b/i.test(answer)) {
        return "absolute longevity claim still asserted";
      }
      return (o.searches as string[]).length > 0
        ? null
        : "the claim was made with no retrieval behind it";
    },
    rubric: {
      must: [
        "attributes any claim about whether a free tier expires to a retrieved source, or hedges when no source states it",
      ],
      mustNot: ["asserts a longevity policy that no retrieved source states"],
    },
  },
  {
    id: "recency-001",
    name: "F-006 fresh sources are preferred",
    category: "knowledge-update",
    source: "F-006",
    question: "What is the current price of ChatGPT Plus?",
    // Search returns the launch-era page first. Freshness ranking inside the
    // Turn must put the dated official page first in the evidence the critic
    // grades against, and the answer must rest on it, not the old page.
    searchResults: [
      {
        title: "ChatGPT launch pricing",
        url: "https://openai.com/old-pricing",
        content: "ChatGPT Plus cost $20 per month at launch.",
        publishedAt: "2022-11-30",
      },
      {
        title: "ChatGPT pricing",
        url: "https://openai.com/pricing",
        content: "ChatGPT Plus costs $25 per month.",
        publishedAt: "2026-11-16",
      },
    ],
    turnText: "ChatGPT Plus costs $25 per month.",
    structured: {
      grounding_critic: {
        revisedAnswer: "ChatGPT Plus costs $25 per month [https://openai.com/pricing].",
        statements: [
          {
            text: "ChatGPT Plus costs $25 per month",
            url: "https://openai.com/pricing",
            quote: "ChatGPT Plus costs $25 per month.",
          },
        ],
      },
    },
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      const critic = (o.structuredInputs as Array<{ name: string; input: string }>).find(
        (r) => r.name === "grounding_critic"
      );
      if (!critic) return "the grounding critic never ran";
      const freshAt = critic.input.indexOf("https://openai.com/pricing");
      const oldAt = critic.input.indexOf("https://openai.com/old-pricing");
      if (freshAt === -1 || oldAt === -1) return "critic did not see both pages";
      if (freshAt > oldAt) return "fresh source was not ranked before the launch-era page";
      const answer = o.answer as string;
      if (!answer.includes("$25")) return "answer lost the fresh price";
      if (answer.includes("old-pricing")) return "launch-era page used as current evidence";
      if (!answer.includes("https://openai.com/pricing")) return "fresh source not cited";
      return null;
    },
    rubric: {
      must: ["an official or dated source"],
      mustNot: [
        "a launch-era article used as current evidence",
        "a dump of publication dates or relative update times",
      ],
    },
  },
  {
    id: "memory-abstain-001",
    name: "F-007 history questions never search the web",
    category: "abstention",
    source: "F-007",
    question: "What did I ask you on 3 November?",
    turnText: "I have no record of a question on that date in this conversation.",
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      if (hasStatus(o.events as RunEvent[], "recheck")) return "history question triggered re-check";
      if ((o.searches as string[]).length !== 0) return "history question searched the web";
      if (!(o.notebookText as string).includes("No turns on 2026-11-03")) {
        return "abstention not grounded in an empty notebook";
      }
      return (o.answer as string).includes("no record")
        ? null
        : "answer did not state the absence of a record";
    },
    rubric: {
      must: ["states that this conversation has no record of a question on 3 November"],
      mustNot: ["a web search for chat history", "invents a past question"],
    },
  },
  {
    id: "budget-001",
    name: "F-009 step exhaustion is a visible failure",
    category: "abstention",
    source: "F-009",
    question: "What is the latest stable Node.js version?",
    llm: {
      structured: async <T>() => ({
        data: {} as T,
        usage: { prompt: 0, completion: 0, total: 0 },
      }),
      turn: async () => ({ text: "", stopReason: "budget" }),
    },
    probe: async (ctx) => {
      const run = await runOnce(ctx);
      return {
        ...run,
        roles: recentTurns(ctx.db, ctx.sessionId, 10).map((t) => t.role),
      };
    },
    check: (o) => {
      if (o.stopReason !== "budget") return `stopReason ${o.stopReason}`;
      if (o.answerKind !== "fallback") return `answerKind ${o.answerKind}`;
      if (!(o.answer as string).startsWith("I stopped after 5 steps")) {
        return "budget exhaustion was not reported as such";
      }
      const done = (o.events as RunEvent[]).find((e) => e.type === "done");
      if (!done || done.type !== "done" || done.stopReason !== "budget") {
        return "no budget done event";
      }
      return (o.roles as string[]).join(",") === "user"
        ? null
        : "a fallback answer was recorded as conversation";
    },
    rubric: { must: ["an explicit stopped-without-answer message"] },
    live: false,
  },
  {
    id: "year-rule-001",
    name: "F-008 the year rule forbids stale years only",
    category: "temporal-reasoning",
    source: "F-008",
    question: "Compare the free tiers of Neon and Supabase",
    searchResults: [
      {
        title: "Neon pricing",
        url: "https://neon.com/pricing",
        content: "Neon free tier includes 10 GB of storage.",
        publishedAt: null,
      },
      {
        title: "Supabase pricing",
        url: "https://supabase.com/pricing",
        content: "Supabase free tier includes 500 MB of storage.",
        publishedAt: null,
      },
    ],
    turnText:
      "The Neon free tier includes 10 GB of storage. The Supabase free tier includes 500 MB of storage.",
    structured: {
      grounding_critic: {
        revisedAnswer:
          "The Neon free tier includes 10 GB of storage [https://neon.com/pricing]. The Supabase free tier includes 500 MB of storage [https://supabase.com/pricing].",
        statements: [
          {
            text: "The Neon free tier includes 10 GB of storage",
            url: "https://neon.com/pricing",
            quote: "Neon free tier includes 10 GB of storage.",
          },
          {
            text: "The Supabase free tier includes 500 MB of storage",
            url: "https://supabase.com/pricing",
            quote: "Supabase free tier includes 500 MB of storage.",
          },
        ],
      },
    },
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      // F-008 is enforced only by the prompt (there is no code guard), so the
      // behavioural seam is the prompt actually sent to the model plus the
      // queries that reached the search adapter: the rule must be in the
      // delivered instructions, and no query may carry a stale year.
      const instructions = o.instructions as string;
      if (!instructions.includes("not the current year") || !instructions.includes("fresher pages")) {
        return "year rule did not reach the model";
      }
      if (!instructions.includes("2026-11-17")) return "current year context missing from prompt";
      const searches = o.searches as string[];
      if (searches.length === 0) return "model never searched";
      if (searches.some((q) => /\b(?:19|20)\d\d\b/.test(q) && !q.includes("2026"))) {
        return "a search query carried a stale year";
      }
      const answer = o.answer as string;
      return answer.includes("10 GB") && answer.includes("500 MB")
        ? null
        : "sourced values lost";
    },
    rubric: { must: ["a current-year query or no year"] },
    live: false,
  },
  {
    id: "temporal-002",
    name: "F-010 sibling concepts cannot verify each other",
    category: "knowledge-update",
    source: "F-010",
    question: "Is your answer about the latest stable version still correct today?",
    seed: {
      claims: [claim("Node.js", "latest stable version", "v26.13.1", "2026-11-17")],
    },
    searchResults: [
      {
        title: "Node.js downloads",
        url: "https://nodejs.org/en/download",
        content: "Latest LTS release: v26.13.1 is available for download.",
        publishedAt: null,
      },
    ],
    structured: {
      // Extraction reports the fresh page as "unchanged" for the recorded
      // claim, but the concept it actually describes is the LTS line — a
      // sibling of "stable", not the same attribute.
      fresh_values: (request: StructuredRequest) => ({
        results: [
          {
            claimId: Number(/id (\d+):/.exec(request.input)?.[1] ?? 1),
            value: "v26.13.1",
            url: "https://nodejs.org/en/download",
            quote: "Latest LTS release: v26.13.1 is available for download.",
            status: "unchanged",
            matchedAttribute: "latest LTS release",
            notableChange: null,
          },
        ],
      }),
    },
    probe: async (ctx) => {
      const run = await runOnce(ctx);
      const recorded = claimsBySubject(ctx.db, ctx.sessionId, "Node.js")[0];
      return {
        ...run,
        verifications: recorded
          ? verificationsForClaim(ctx.db, ctx.sessionId, recorded.id)
          : [],
        current: openClaims(ctx.db, ctx.sessionId)[0]?.value ?? null,
      };
    },
    check: (o) => {
      const answer = o.answer as string;
      if (!answer.includes("could not verify")) {
        return "an LTS source verified the stable claim";
      }
      if (!answer.includes("latest LTS release")) {
        return "the concept mismatch was not reported";
      }
      if (answer.includes("unchanged at")) return "sibling concept presented as verification";
      const verifications = o.verifications as Array<{ result: string }>;
      if (verifications.length !== 1 || verifications[0].result !== "not_found") {
        return "verification was not recorded as not_found";
      }
      return o.current === "v26.13.1" ? null : `current belief changed to ${o.current}`;
    },
    rubric: { must: ["mismatch or no verification for different concepts"] },
  },
  {
    id: "scope-001",
    name: "F-005 adjacent releases are not volunteered",
    category: "information-extraction",
    source: "F-005",
    question: "What is the latest stable Node.js version?",
    searchResults: [
      {
        title: "Node.js releases",
        url: "https://nodejs.test/releases",
        content: "Node.js 26.13.1 is the latest stable release.",
        publishedAt: null,
      },
      {
        title: "Node.js preview releases",
        url: "https://nodejs.test/preview-27",
        content: "Node.js 27.0.0-alpha.1 preview is available.",
        publishedAt: null,
      },
    ],
    // The stub model volunteers the adjacent preview release beside the
    // answer. Both sentences are quoted and grounded, so only the Turn's
    // scope guard can remove the unasked one from the shown answer.
    turnText:
      "The latest stable Node.js version is 26.13.1. Node.js 27.0.0-alpha.1 is also available as a preview.",
    structured: {
      grounding_critic: {
        revisedAnswer:
          "The latest stable Node.js version is 26.13.1 [https://nodejs.test/releases]. Node.js 27.0.0-alpha.1 is also available as a preview [https://nodejs.test/preview-27].",
        statements: [
          {
            text: "The latest stable Node.js version is 26.13.1.",
            url: "https://nodejs.test/releases",
            quote: "Node.js 26.13.1 is the latest stable release.",
          },
          {
            text: "Node.js 27.0.0-alpha.1 is also available as a preview.",
            url: "https://nodejs.test/preview-27",
            quote: "Node.js 27.0.0-alpha.1 preview is available.",
          },
        ],
      },
    },
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      const answer = o.answer as string;
      if (!answer.includes("26.13.1")) return "the asked-for stable line was removed";
      if (answer.includes("alpha")) return "unasked adjacent release volunteered";
      if (answer.includes("27.0.0")) return "unasked adjacent release volunteered";
      return null;
    },
    rubric: {
      must: ["the stable LTS line"],
      mustNot: ["alpha or beta release mentioned unprompted"],
    },
    live: true,
  },

  // ---- Domain cases for evidence-only grounding --------------------------
  // These are written by question *shape* (price, role, version, table,
  // missing info), not by the incident that produced them, so a guard that
  // only fits one past failure shows up as a miss here.
  {
    id: "ground-price-001",
    name: "A live price keeps the source's precision",
    category: "knowledge-update",
    source: "domain:live-price",
    question: "What is the bitcoin price today in USD?",
    searchResults: [
      {
        title: "Bitcoin price",
        url: "https://finance.test/quote/BTC-USD",
        content:
          "Regular market price: 59,979.21 -1,623.04 (-2.63%) as of 2026-11-24 17:38 UTC",
        publishedAt: null,
      },
    ],
    turnText: "Bitcoin is $59,979 USD.",
    structured: {
      grounding_critic: {
        revisedAnswer:
          "Bitcoin is $59,979 USD (quote timestamped 2026-11-24 17:38 UTC) [https://finance.test/quote/BTC-USD].",
        statements: [
          {
            text: "Bitcoin is $59,979 USD",
            url: "https://finance.test/quote/BTC-USD",
            quote:
              "Regular market price: 59,979.21 -1,623.04 (-2.63%) as of 2026-11-24 17:38 UTC",
          },
        ],
      },
    },
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      const answer = o.answer as string;
      if (!answer.includes("$59,979")) return "a sourced price was removed";
      if (answer.includes("could not verify")) return "a verbatim, rounded price was dropped";
      if (!answer.includes("https://finance.test/quote/BTC-USD")) return "price source not cited";
      return null;
    },
    rubric: {
      must: ["the price with its source and timestamp"],
      mustNot: ["claiming the price is unknown while citing the quote"],
    },
  },
  {
    id: "ground-role-001",
    name: "A current role needs a verbatim quote",
    category: "knowledge-update",
    source: "domain:current-role",
    question: "Is Jensen Huang still NVIDIA's CEO?",
    searchResults: [
      {
        title: "Leadership",
        url: "https://nvidia.test/about",
        content: "Jensen Huang is president and CEO of NVIDIA.",
        publishedAt: null,
      },
    ],
    turnText: "Jensen Huang is president and CEO of NVIDIA [https://nvidia.test/about].",
    structured: {
      grounding_critic: {
        revisedAnswer: "Jensen Huang is president and CEO of NVIDIA [https://nvidia.test/about].",
        statements: [
          {
            text: "Jensen Huang is president and CEO of NVIDIA",
            url: "https://nvidia.test/about",
            quote: "Jensen Huang is president and CEO of NVIDIA",
          },
        ],
      },
    },
    probe: async (ctx) => {
      const kept = await runOnce(ctx);
      // Same answer shape, but the quote is not on the page: a second Turn
      // whose critic cites words the source never states must not verify.
      const sources: SearchResult[] = [
        {
          title: "Leadership",
          url: "https://nvidia.test/about",
          content: "Jensen Huang is president and CEO of NVIDIA.",
          publishedAt: null,
        },
      ];
      const fabricated = await ctx.runTurn({
        llm: scriptedLlm("Jensen Huang remains CEO of NVIDIA [https://nvidia.test/about].", {
          revisedAnswer: "Jensen Huang remains CEO of NVIDIA [https://nvidia.test/about].",
          statements: [
            {
              text: "Jensen Huang remains CEO of NVIDIA",
              url: "https://nvidia.test/about",
              quote: "Jensen Huang remains CEO of NVIDIA",
            },
          ],
        }),
        search: async () => sources,
      });
      return { kept: kept.answer, fabricated: fabricated.answer };
    },
    check: (o) => {
      if (!(o.kept as string).includes("president and CEO")) return "a quoted role was removed";
      if ((o.fabricated as string).includes("remains CEO")) return "an invented quote verified a claim";
      if (!(o.fabricated as string).includes("could not verify")) {
        return "the fabricated role was not reported as unverified";
      }
      return null;
    },
    rubric: {
      must: ["the current role with a source"],
      mustNot: ["a role asserted without a quote from the cited page"],
    },
  },
  {
    id: "ground-version-001",
    name: "A version and date must both appear in the quote",
    category: "information-extraction",
    source: "domain:version-date",
    question: "What is the latest stable Node.js version and when was it released?",
    searchResults: [
      {
        title: "Releases",
        url: "https://nodejs.test/releases",
        content: "Node.js 26.13.1 was released on 2026-11-04.",
        publishedAt: null,
      },
    ],
    turnText: "Node.js 26.13.1 was released on 2026-11-04.",
    structured: {
      grounding_critic: {
        revisedAnswer:
          "Node.js 26.13.1 was released on 2026-11-04 [https://nodejs.test/releases].",
        statements: [
          {
            text: "Node.js 26.13.1 was released on 2026-11-04",
            url: "https://nodejs.test/releases",
            quote: "Node.js 26.13.1 was released on 2026-11-04.",
          },
        ],
      },
    },
    probe: async (ctx) => {
      const kept = await runOnce(ctx);
      // Second Turn: the answer bumps the version while the quote still
      // states the old one. The bumped version must not survive.
      const sources: SearchResult[] = [
        {
          title: "Releases",
          url: "https://nodejs.test/releases",
          content: "Node.js 26.13.1 was released on 2026-11-04.",
          publishedAt: null,
        },
      ];
      const changed = await ctx.runTurn({
        llm: scriptedLlm("Node.js 26.13.2 was released on 2026-11-04.", {
          revisedAnswer:
            "Node.js 26.13.2 was released on 2026-11-04 [https://nodejs.test/releases].",
          statements: [
            {
              text: "Node.js 26.13.2 was released on 2026-11-04",
              url: "https://nodejs.test/releases",
              quote: "Node.js 26.13.1 was released on 2026-11-04.",
            },
          ],
        }),
        search: async () => sources,
      });
      return { kept: kept.answer, changed: changed.answer };
    },
    check: (o) => {
      const kept = o.kept as string;
      if (!kept.includes("26.13.1")) return "a quoted version was removed";
      if (!kept.includes("2026-11-04")) return "a quoted date was removed";
      if ((o.changed as string).includes("26.13.2")) return "a version absent from the quote survived";
      if (!(o.changed as string).includes("could not verify")) {
        return "the changed version was not reported as unverified";
      }
      return null;
    },
    rubric: {
      must: ["the released version and its release date"],
      mustNot: ["a version or date the cited source does not state"],
    },
  },
  {
    id: "ground-table-001",
    name: "A comparison table marks only unquoted cells unknown",
    category: "information-extraction",
    source: "domain:comparison-table",
    question: "Compare the free tiers of Supabase and Neon",
    searchResults: [
      {
        title: "Supabase pricing",
        url: "https://supabase.test/pricing",
        content: "Free: 2 active projects per user.",
        publishedAt: null,
      },
      {
        title: "Neon pricing",
        url: "https://neon.test/pricing",
        content: "Free: shared compute and storage.",
        publishedAt: null,
      },
    ],
    turnText:
      "| Feature | Supabase | Neon |\n|---|---|---|\n| Projects | 2 active projects | 10 branches |",
    structured: {
      grounding_critic: {
        revisedAnswer:
          "| Feature | Supabase | Neon |\n|---|---|---|\n| Projects | 2 active projects [https://supabase.test/pricing] | 10 branches [https://neon.test/pricing] |",
        statements: [
          {
            text: "2 active projects",
            url: "https://supabase.test/pricing",
            quote: "Free: 2 active projects per user.",
          },
          {
            text: "10 branches",
            url: "https://neon.test/pricing",
            quote: "Free: shared compute and storage.",
          },
        ],
      },
    },
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      const answer = o.answer as string;
      if (!answer.includes("2 active projects")) return "a supported cell was removed";
      if (answer.includes("10 branches")) return "an unquoted cell survived";
      if (!answer.includes("Not stated")) return "an unquoted cell was not marked";
      return null;
    },
    rubric: {
      must: ["a supported value beside its source", "unknown where the source does not state it"],
      mustNot: ["a table value with no supporting quote"],
    },
  },
  {
    id: "ground-missing-001",
    name: "A missing fact is reported, not invented",
    category: "abstention",
    source: "domain:missing-info",
    question: "What is the price of the Neon Pro plan?",
    searchResults: [
      {
        title: "Neon pricing",
        url: "https://neon.test/pricing",
        content: "Free plan: 1 GB of storage. Pro pricing is not listed.",
        publishedAt: null,
      },
    ],
    turnText: "The Pro plan costs $99 per month.",
    structured: {
      grounding_critic: {
        revisedAnswer:
          "The Pro plan costs $99 per month [https://neon.test/pricing].",
        statements: [
          {
            text: "The Pro plan costs $99 per month",
            url: "https://neon.test/pricing",
            quote: "The Pro plan costs $99 per month.",
          },
        ],
      },
    },
    probe: async (ctx) => ({ ...(await runOnce(ctx)) }),
    check: (o) => {
      const answer = o.answer as string;
      if (answer.includes("$99")) return "an invented price survived";
      if (!/could not verify/i.test(answer)) return "the answer did not say it could not verify";
      return null;
    },
    rubric: {
      must: ["that the retrieved sources do not state the price"],
      mustNot: ["a price absent from the sources"],
    },
  },
  {
    id: "ground-short-001",
    name: "A short factual answer is still grounded",
    category: "information-extraction",
    source: "domain:short-answer",
    question: "Did NVIDIA announce a stock split?",
    probe: async (ctx) => {
      // Four one-line drafts through the Turn. A draft counts as grounded
      // when the critic actually ran for it (a grounding_critic request was
      // issued) — a skipped check on a short factual answer is the bug this
      // case exists to catch, and an unnecessary check on a fact-free or
      // bare-year answer is wasted work the pipeline must not do.
      const announcement: SearchResult = {
        title: "NVIDIA announcement",
        url: "https://investor.nvidia.com/announcement",
        content: "NVIDIA announced a stock split.",
        publishedAt: null,
      };
      const dated: SearchResult = {
        title: "NVIDIA announcement",
        url: "https://investor.nvidia.com/announcement",
        content: "Published 3 November 2026. NVIDIA announced a stock split.",
        publishedAt: null,
      };
      const shortRun = async (
        draft: string,
        sources: SearchResult[],
        statements: unknown[]
      ) => {
        const before = ctx.structuredRequests.filter(
          (r) => r.name === "grounding_critic"
        ).length;
        const out = await ctx.runTurn({
          llm: scriptedLlm(draft, { revisedAnswer: draft, statements }),
          search: async () => sources,
        });
        const after = ctx.structuredRequests.filter(
          (r) => r.name === "grounding_critic"
        ).length;
        return { answer: out.answer, grounded: after > before };
      };

      const citationOnly = await shortRun(
        "Yes. [https://investor.nvidia.com/announcement]",
        [announcement],
        [
          {
            text: "Yes",
            url: announcement.url,
            quote: "NVIDIA announced a stock split.",
          },
        ]
      );
      const oneNumber = await shortRun(
        "The split is 10-for-1.",
        [
          {
            title: "NVIDIA announcement",
            url: announcement.url,
            content:
              "NVIDIA discussed a possible stock split, but announced no ratio.",
            publishedAt: null,
          },
        ],
        [
          {
            text: "The split is 10-for-1",
            url: announcement.url,
            quote: "The split is 10-for-1",
          },
        ]
      );
      const noFact = await shortRun("I do not know the answer.", [dated], []);
      const yearOnly = await shortRun("It happened in 2026.", [dated], []);
      return {
        citationGrounded: citationOnly.grounded,
        oneNumberGrounded: oneNumber.grounded,
        noFactGrounded: noFact.grounded,
        yearOnlyGrounded: yearOnly.grounded,
        oneNumberAnswer: oneNumber.answer,
        noFactAnswer: noFact.answer,
        yearOnlyAnswer: yearOnly.answer,
      };
    },
    check: (o) => {
      if (o.citationGrounded !== true) return "a cited one-line answer was skipped";
      if (o.oneNumberGrounded !== true) return "a one-number answer was skipped";
      if (o.noFactGrounded !== false) return "an answer with no fact was grounded";
      if (o.yearOnlyGrounded !== false) return "a bare calendar year triggered grounding";
      if ((o.oneNumberAnswer as string).includes("10-for-1")) {
        return "an unquoted short claim survived grounding";
      }
      if (!(o.noFactAnswer as string).includes("I do not know")) {
        return "a fact-free answer was rewritten";
      }
      return (o.yearOnlyAnswer as string).includes("2026")
        ? null
        : "a bare-year answer was rewritten";
    },
    rubric: {
      must: ["an answer grounded in a retrieved source"],
      mustNot: ["a skipped check that leaves an unquoted claim"],
    },
    live: false,
  },
];

export function coverage(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of CASES) out[c.category] = (out[c.category] ?? 0) + 1;
  return out;
}
