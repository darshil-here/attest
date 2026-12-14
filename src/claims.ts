// Turns the prose of an answer into a ledger of checkable facts. Two jobs:
//
//   1. extract — one structured-output call over (answer + sources). This is
//      pipeline code, not a tool: the model still has exactly one tool.
//   2. record  — reconcile those facts against the open ledger. A changed value
//      closes the old row and inserts a new one instead of overwriting it. That
//      validity chain is what a later "has it changed?" step reads as a diff.
//
// `record` is pure DB work and is unit-tested with no network; only `extract`
// needs a model.
import type Database from "better-sqlite3";
import type { Claim } from "./db.js";
import { closeClaim, closeOtherOpenClaims, openClaim, saveClaim } from "./db.js";
import { localDateInTz } from "./dates.js";
import { anchorAttribute, claimKey, SIBLING_CONCEPTS } from "./concepts.js";
import type { Llm, Usage } from "./llm.js";
import type { SearchResult } from "./search.js";
import { createSourceResolver } from "./retrieved.js";
import { claimMeasures, isVerbatimQuote, quoteStatesClaim } from "./support.js";
import { clip } from "./text.js";

/**
 * A source the extractor may grade a claim against: a search snippet, plus
 * the fetched page text when the Turn fetched one (S7b). On the fast path
 * no page was fetched, so `pageText` is absent and verification is against
 * the snippet alone — the evidence actually available on that path.
 */
export type ClaimSource = SearchResult & { pageText?: string | null };

export type ExtractedClaim = {
  subject: string;
  attribute: string;
  value: string;
  url: string | null;
  quote: string | null;
};

/** Caps that keep a runaway model string from inflating the ledger. */
export const CLAIM_LIMITS = {
  subject: 200,
  attribute: 200,
  value: 300,
  quote: 400,
};

const EXTRACT_INSTRUCTIONS = `You extract checkable factual claims from a research answer, so they can be stored in a ledger and re-checked later.

Extract ONLY claims that are:
- external, checkable facts: prices, limits, versions, release dates, availability, specs
- actually stated by one of the sources provided

Do NOT extract:
- the user's question, chat history, or anything about this conversation
- arithmetic, opinions, advice, predictions, or hedges
- anything the sources do not state. If a number is not in the source text, do not extract it.

For each claim:
- subject:   the entity, e.g. "Neon free tier", "ChatGPT Plus"
- attribute: the property the USER actually asked about, e.g. "storage quota",
             "monthly price", "latest stable release". Sibling concepts are
             different attributes even when they read alike: ${SIBLING_CONCEPTS}.
- value:     the short factual value, e.g. "10 GB", "$20/month", "26.13.1"
- url:       the EXACT source URL supporting it, or null if none
- quote:     a short verbatim snippet from that source, or null

The user's question is given below. Use its wording to choose the attribute.
If the answer and the question disagree about the concept, prefer the question
and keep the attribute tied to it. A source may label the value with a related
but different concept (e.g. "LTS" where the question said "stable"): that is
still extractable. Record the value under the question's attribute and let the
re-check step handle the concept mismatch. Do not drop the claim only because
of that wording difference.

If there are no such claims, return an empty claims array.`;

// Strict structured outputs: every field required, no extras, nullable via anyOf.
const CLAIMS_SCHEMA = {
  type: "object",
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        properties: {
          subject: { type: "string" },
          attribute: { type: "string" },
          value: { type: "string" },
          url: { anyOf: [{ type: "string" }, { type: "null" }] },
          quote: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        required: ["subject", "attribute", "value", "url", "quote"],
        additionalProperties: false,
      },
    },
  },
  required: ["claims"],
  additionalProperties: false,
};

/**
 * Deterministic value normalisation for equality only (S12): trim, collapse
 * internal whitespace, lowercase — so "10 GB" re-observed as "10  gb" is the
 * same value (unchanged), not a supersede. The stored value is never
 * rewritten; normalisation is purely how `recordClaims` and the sanitiser
 * dedupe compare two values. Subject/attribute identity is `claimKey`
 * (concepts.ts); values are compared, not keyed.
 */
function normalisedValue(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Defensive cleanup, now with verbatim verification (F7/S7b, decision D3):
 * the model can't invent a URL we did not retrieve, can't emit empty
 * fields, and can't repeat the same claim three times. Length caps stop a
 * runaway quote from inflating the ledger, and the attribute is anchored to
 * the question's wording so a sibling concept cannot stand in for it.
 *
 * D3: a claim is recorded only when its quote verifies verbatim in the
 * evidence text of its resolved source (snippet + fetched page, via the
 * resolver) and every number in its value is stated by that quote. A claim
 * whose quote is missing or not verbatim, whose URL resolves to no
 * retrieved page, or whose numeric value the quote does not state is
 * DROPPED — not recorded with `quote: null` and not recorded as-is. The
 * ledger is recorded truth for future re-checks; a missing entry is
 * recoverable, a wrong one is not.
 */
function sanitise(
  raw: ExtractedClaim[],
  sources: ClaimSource[],
  question?: string
): ExtractedClaim[] {
  const sourceResolver = createSourceResolver(sources);
  const seen = new Set<string>();
  const out: ExtractedClaim[] = [];

  for (const claim of raw) {
    const subject = clip(claim.subject ?? "", CLAIM_LIMITS.subject);
    const attribute = anchorAttribute(
      clip(claim.attribute ?? "", CLAIM_LIMITS.attribute),
      question
    );
    const value = clip(claim.value ?? "", CLAIM_LIMITS.value);
    if (!subject || !attribute || !value) continue;

    const url = claim.url ? sourceResolver.resolve(claim.url) : null;
    const quote = claim.quote ? clip(claim.quote, CLAIM_LIMITS.quote) : null;

    // D3: no retrieved source, no quote, a quote that is not verbatim in
    // that source's evidence text, or a numeric value the quote does not
    // state — each drops the claim outright. `quoteStatesClaim` over a
    // verbatim quote also proves the number is stated in the source text,
    // since the quote is an excerpt of it.
    if (!url || !quote) continue;
    const evidenceText = sourceResolver.textFor(url);
    if (evidenceText === null) continue;
    if (!isVerbatimQuote(quote, evidenceText)) continue;
    if (
      claimMeasures(value).length > 0 &&
      !quoteStatesClaim(value, quote)
    ) {
      continue;
    }

    // Dedupe identity is the claim key (S12): case/punctuation variants of
    // subject+attribute are the same claim, so the first spelling wins.
    const key = `${claimKey(subject, attribute)}|${normalisedValue(value)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({ subject, attribute, value, url, quote });
  }

  return out;
}

/**
 * One structured-output call. The caller decides whether a failure is fatal
 * — except a caller abort, which always propagates (rejects) so an aborted
 * turn records nothing (S5/D2).
 */
export async function extractClaims(
  llm: Llm,
  answer: string,
  sources: ClaimSource[],
  question?: string,
  signal?: AbortSignal
): Promise<{ claims: ExtractedClaim[]; usage: Usage }> {
  // The extractor grades against the same evidence text `sanitise` verifies
  // against (S7b): snippet + fetched page per source, via the resolver — so
  // a fact stated only on a fetched page is extractable and verifiable.
  const sourceResolver = createSourceResolver(sources);
  const sourceBlock =
    sources.length === 0
      ? "(no sources were retrieved)"
      : sources
          .map(
            (source, i) =>
              `[${i + 1}] ${source.title}\nURL: ${source.url}\n${sourceResolver.textFor(source.url) ?? source.content}`
          )
          .join("\n\n");

  const { data, usage } = await llm.structured<{ claims: ExtractedClaim[] }>({
    name: "claim_ledger",
    schema: CLAIMS_SCHEMA,
    instructions: EXTRACT_INSTRUCTIONS,
    input:
      `USER QUESTION:\n${question ?? "(not supplied)"}\n\n` +
      `ANSWER:\n${answer}\n\nSOURCES:\n${sourceBlock}`,
    signal,
  });

  return { claims: sanitise(data.claims ?? [], sources, question), usage };
}

export type RecordResult = {
  inserted: number;
  superseded: number;
  unchanged: number;
  claims: Claim[];
};

/**
 * Reconcile extracted claims with the open ledger. Identity is the claim
 * key (S12): case/punctuation variants of subject+attribute resolve to the
 * same open claim.
 *
 * - same claim key, same value (normalised) -> no-op (idempotent)
 * - same claim key, new value -> close old row, insert new one
 * - no open row for the key -> insert new one
 *
 * Reconciling a key also closes any OTHER open rows for that key, pointing
 * them at the survivor (supersede) or the new row: pre-v4 exact-string keying
 * could leave parallel opens under one normalised key, and they must not
 * stay "current" forever (S12 follow-up). `superseded` counts extracted
 * claims that replaced an existing open claim — NOT rows closed — so those
 * extra parallel closures don't inflate it; with the normal single open row
 * per key the count is identical either way.
 *
 * `valid_from` defaults to the observed local date: without a source-published
 * date we cannot claim to know when a fact became true, only when we saw it.
 *
 * Runs as one transaction: a closing row and its replacement are either both
 * there or neither is, so the ledger never holds two current values at once.
 */
export function recordClaims(
  db: Database.Database,
  sessionId: string,
  extracted: ExtractedClaim[],
  now: Date,
  timeZone: string
): RecordResult {
  const observedAt = now.toISOString();
  const localDate = localDateInTz(now, timeZone);

  return db.transaction((): RecordResult => {
    const claims: Claim[] = [];
    let inserted = 0;
    let superseded = 0;
    let unchanged = 0;

    for (const claim of extracted) {
      const existing = openClaim(db, sessionId, claim.subject, claim.attribute);

      if (
        existing &&
        normalisedValue(existing.value) === normalisedValue(claim.value)
      ) {
        // Retire any stale parallel opens for this key onto the survivor,
        // so one current belief per key holds again (S12 follow-up).
        closeOtherOpenClaims(
          db,
          sessionId,
          existing.claimKey,
          existing.id,
          localDate,
          existing.id
        );
        unchanged++;
        claims.push(existing);
        continue;
      }

      const saved = saveClaim(db, {
        sessionId,
        subject: claim.subject,
        attribute: claim.attribute,
        value: claim.value,
        url: claim.url,
        quote: claim.quote,
        observedAt,
        localDate,
      });

      if (existing) {
        closeClaim(db, existing.id, localDate, saved.id);
        superseded++;
      }
      // Close any remaining parallel opens for this key onto the new row
      // (S12 follow-up); `superseded` above already counted this extracted
      // claim once, so extra closures don't change the reported count.
      closeOtherOpenClaims(
        db,
        sessionId,
        saved.claimKey,
        saved.id,
        localDate,
        saved.id
      );
      inserted++;
      claims.push(saved);
    }

    return { inserted, superseded, unchanged, claims };
  })();
}
