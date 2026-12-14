// The Turn module: one user message and the answer produced for it, by
// whichever path — ordinary, re-check, or budget fallback. Everything behind
// the one interface — notebook recall, the re-check gate, the model/tool
// loop, the grounding relay as it stands, the ledger, conclude — lives here
// so a Turn can be exercised through createTurn with stub adapters. Importing
// this module constructs nothing: no env reads, no config, no DB handle, no
// clients. Composition (real adapters, config, the DB, the CLI) is agent.ts.
import type Database from "better-sqlite3";
import { appendTurn, claimsForDate, type SessionContext } from "./db.js";
import { extractClaims, recordClaims, type ClaimSource } from "./claims.js";
import { detectRecheck } from "./detect.js";
import { recheck, type AnswerKind } from "./recheck.js";
import { describeNow } from "./dates.js";
import { buildNotebook, withRecalledQuestion } from "./notebook.js";
import type { Llm, StopReason, ToolCall } from "./llm.js";
import {
  rankByFreshness,
  type SearchFn,
  type SearchResult,
  type EnrichedSource,
} from "./search.js";
import { selectUrls, type FetchPagesFn } from "./pages.js";
import { extractSourceDate, relativeDateMention } from "./source-date.js";
import { ground, needsGrounding } from "./critic.js";
import { sourcesSection, stripCitations, urlsIn } from "./sources.js";
import { canonicalUrl, samePage } from "./url.js";
import { guardScope } from "./scope.js";
import { guardCalibration } from "./calibration.js";
import { expandInlineTables } from "./markdown.js";
import { promptVersion, Tracer } from "./trace.js";

const SYSTEM_TEMPLATE = `You are Attest, a research assistant. Today is {{WEEKDAY}}, {{DATE}} ({{ISO}}). The user's timezone is {{TZ}}.

Your training data ends before this date. Never assume the current year,
price, version, or availability from memory. Any question that depends on
"now", "latest", "current", or "today" must be answered from a search you
perform in this conversation, not from memory.

Search whenever the answer depends on facts you cannot verify from this
conversation. Do not add a year to a search query unless the user named one,
or adding the current year steers results toward fresher pages. Never search
for a year that is not the current year unless the question is explicitly
about that year.

Cite the source URL for every factual claim. If your retrieved sources do
not cover something, say so instead of filling the gap. Answer the question
asked; mention adjacent versions, tiers or releases only if the user asks.

You may be given a <notebook> block with earlier turns from this conversation.
It is your only memory: you cannot see anything the user said outside it.
- Never search the web for the user's own questions or chat history.
- If the notebook says there are no turns on a date, say there are none.
  Never invent a question or an answer that is not in it.
- If the user asks whether an earlier answer is still correct, treat that
  answer as a claim to re-check, not as established fact.`;

function renderSystemPrompt(now: Date, timeZone: string): string {
  const { iso, human, weekday } = describeNow(now, timeZone);

  return SYSTEM_TEMPLATE.replaceAll("{{WEEKDAY}}", weekday)
    .replaceAll("{{DATE}}", human)
    .replaceAll("{{ISO}}", iso)
    .replaceAll("{{TZ}}", timeZone);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What a caller (the web server) can watch while a turn runs. */
export type RunEvent =
  | {
      type: "status";
      stage:
        | "queue"
        | "recall"
        | "model"
        | "search"
        | "recheck"
        | "grounding"
        | "claims"
        | "budget"
        | "trace";
      text: string;
      level: "info" | "warn";
    }
  | { type: "delta"; text: string }
  | {
      type: "done";
      answerKind: AnswerKind;
      stopReason: StopReason;
      ms: number;
    };

type StatusEvent = Extract<RunEvent, { type: "status" }>;

type TurnHooks = {
  emit?: (event: RunEvent) => void;
  signal?: AbortSignal;
  command?: string;
};

type ClaimsSummary = Parameters<Tracer["claims"]>[0];

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

/** The settings a Turn reads. A subset of the process config, so tests need
 * no secrets to build one. */
export type TurnSettings = {
  model: string;
  tracesDir: string;
  maxSteps: number;
  maxRecheckSearches: number;
  maxPageFetches: number;
};

/** Everything a Turn needs from outside itself. Both adapters take the
 * caller's AbortSignal (S5/F4) and keep their failure contracts: search
 * throws on failure (the model loop turns that into a tool error, the
 * re-check into a failed search), page fetch degrades to [] on ordinary
 * failure but propagates a caller abort. The progress reporting around
 * search stays inside the module. */
export type TurnDeps = {
  llm: Llm;
  search: SearchFn;
  fetchPages: FetchPagesFn;
  db: Database.Database;
  timeZone: string;
  settings: TurnSettings;
  /** One instant per Turn. Defaults to the wall clock. */
  now?: () => Date;
  /** Defaults to a real Tracer writing under settings.tracesDir. */
  createTracer?: (question: string) => Tracer;
};

/** The per-turn pipeline as a library call. Emits `status` while it works, one
 * `delta` as soon as the guarded answer is ready, then `done` after the ledger
 * write. The model call is not streamed and the guards rewrite the text, so the
 * guarded answer is the first honest thing to show. Throws on failure; no
 * `done` is emitted.
 *
 * Same-session serialization (S10/F11): calls for one `sessionId` run strictly
 * one after another, in call order — a later call does not build its notebook
 * until the earlier call has fully settled (assistant row and ledger included),
 * so it observes the earlier turn's writes. Calls for different sessions run
 * in parallel. A call that settles by failing or aborting releases the next
 * call for its session instead of wedging it. A call forced to wait emits one
 * `queue` status before it starts. */
export type RunTurn = (args: {
  sessionId: string;
  message: string;
  onEvent?: (event: RunEvent) => void;
  signal?: AbortSignal;
  command?: string;
}) => Promise<{
  answer: string;
  stopReason: StopReason;
  answerKind: AnswerKind;
  ms: number;
}>;

export function createTurn(deps: TurnDeps): RunTurn {
  const { llm, search, fetchPages, db, timeZone, settings } = deps;
  const nowOf = deps.now ?? (() => new Date());
  const makeTracer =
    deps.createTracer ??
    ((question: string) => new Tracer(question, settings.tracesDir));

  // S10/F11: the tail of each session's queue — a promise that settles (never
  // rejects) when the session's latest turn has settled. The queue lives here,
  // at the Turn interface, so every caller gets same-session serialization
  // instead of only the web server.
  const tails = new Map<string, Promise<void>>();

  /**
   * Post-answer claim recording. This is pipeline code, not a second tool: the
   * model still exposes exactly one tool (web_search). It is deliberately
   * best-effort — a ledger failure must never turn a good answer into a failed
   * turn, so errors are traced rather than thrown. The one exception is a
   * caller abort (S5/D2): it propagates, and the aborted turn records nothing.
   */
  async function ledger(
    ctx: SessionContext,
    tracer: Tracer,
    answer: string,
    // The evidence collection the Turn actually graded against (S7b): the
    // enriched sources on the grounding path, the ranked snippets on the
    // fast path. Extraction sees — and `sanitise` verifies against — the
    // same text the critic saw, instead of the raw snippets.
    sources: ClaimSource[],
    now: Date,
    question: string,
    signal?: AbortSignal
  ): Promise<ClaimsSummary | null> {
    // No search means no external facts were introduced, so there is nothing to
    // put in the ledger. Skipping saves a model call on arithmetic/memory turns.
    if (sources.length === 0) return null;

    const started = performance.now();
    try {
      const { claims: extracted, usage } = await extractClaims(
        llm,
        answer,
        sources,
        question,
        signal
      );
      tracer.llmCall({
        label: "claims",
        step: null,
        ms: performance.now() - started,
        usage,
      });

      // S5/D2: an abort that raced with extraction discards the turn before
      // anything is recorded, even if the extraction call itself resolved.
      signal?.throwIfAborted();

      const result = recordClaims(
        ctx.db,
        ctx.sessionId,
        extracted,
        now,
        ctx.timeZone
      );
      const summary: ClaimsSummary = {
        extracted: extracted.length,
        inserted: result.inserted,
        superseded: result.superseded,
        unchanged: result.unchanged,
        claims: result.claims.map((claim) => ({
          subject: claim.subject,
          attribute: claim.attribute,
          value: claim.value,
          url: claim.url,
        })),
      };
      tracer.claims(summary);
      return summary;
    } catch (err) {
      // S5/D2: extraction failure is best-effort and traced, but a caller
      // abort is not — it discards the turn (no claims, no assistant row).
      if (signal?.aborted) throw err;
      const summary: ClaimsSummary = {
        extracted: 0,
        inserted: 0,
        superseded: 0,
        unchanged: 0,
        claims: [],
        error: message(err),
      };
      tracer.claims(summary);
      return summary;
    }
  }

  /** Save and trace the end of a turn. Only real answers become conversation. */
  function conclude(
    ctx: SessionContext,
    tracer: Tracer,
    answer: string,
    stopReason: StopReason,
    steps: number,
    runStart: number,
    now: Date,
    answerKind: AnswerKind
  ): { answer: string; stopReason: StopReason; answerKind: AnswerKind } {
    // Trace what the user actually saw, not an empty string. A fallback or a
    // budget message is evidence; the verdict and stopReason still say it failed.
    tracer.final({
      steps,
      content: answer,
      answerKind,
      totalMs: performance.now() - runStart,
      stopReason,
    });

    if (stopReason === "answered" && answer.trim() !== "") {
      appendTurn(ctx, "assistant", answer, now);
    }

    return { answer, stopReason, answerKind };
  }

  function budgetAnswer(searches: string[], maxSteps: number): string {
    return (
      `I stopped after ${maxSteps} steps without an answer. ` +
      `Searches run: ${searches.join(" | ") || "none"}. ` +
      `Narrow the question or ask for one part at a time.`
    );
  }

  async function turn(
    userText: string,
    ctx: SessionContext,
    hooks: TurnHooks = {}
  ): Promise<{ answer: string; stopReason: StopReason; answerKind: AnswerKind }> {
    const status = (
      stage: StatusEvent["stage"],
      text: string,
      level: StatusEvent["level"] = "info"
    ): void => hooks.emit?.({ type: "status", stage, text, level });
    // A no-op without a signal, so the CLI path is unchanged.
    const checkpoint = (): void => hooks.signal?.throwIfAborted();

    // The same search function for the model's tool and the re-check fan-out,
    // with progress reported around it. Errors pass through untouched; the
    // caller's signal rides along so Stop settles an in-flight search during
    // the round-trip, not at the next checkpoint (S5/F4).
    const trackedSearch: SearchFn = async (query, signal) => {
      checkpoint();
      status("search", `Searching the web: ${query}`);
      try {
        const found = await search(query, signal ?? hooks.signal);
        // A search that ignores the signal must not revive an aborted turn.
        checkpoint();
        status("search", `Found ${plural(found.length, "result")}`);
        return found;
      } catch (err) {
        if (!hooks.signal?.aborted) {
          status(
            "search",
            `Search failed for "${query}": ${message(err)}`,
            "warn"
          );
        }
        throw err;
      }
    };

    // One instant per turn, so the prompt, the notebook, both turns and the
    // ledger all agree on what day it is.
    const now = nowOf();
    const instructions = renderSystemPrompt(now, ctx.timeZone);
    const tracer = makeTracer(userText);

    tracer.runStart({
      model: settings.model,
      command: hooks.command ?? "",
      promptVersion: promptVersion(SYSTEM_TEMPLATE),
      systemPrompt: instructions,
      sessionId: ctx.sessionId,
      timeZone: ctx.timeZone,
    });

    // Read the notebook before writing the current question, or the model would
    // be handed its own prompt back as "memory".
    const notebook = buildNotebook(ctx, userText, now);
    tracer.recall({
      mode: notebook.mode,
      refs: notebook.refs.map((ref) => ref.label),
      dates: notebook.dates,
      rows: notebook.rows,
      claims: notebook.claims,
      bytes: notebook.bytes,
      truncated: notebook.truncated,
    });
    if (notebook.rows > 0 || notebook.claims > 0) {
      status(
        "recall",
        `Recalling ${plural(notebook.rows, "earlier turn")} and ${plural(
          notebook.claims,
          "known fact"
        )}`
      );
    }

    appendTurn(ctx, "user", userText, now);

    const runStart = performance.now();
    try {
      // Temporal questions take a dedicated, deterministic path. It stays inside
      // the try so the finally below always flushes the trace.
      const intent = detectRecheck(userText, now, ctx.timeZone);
      // A re-check compares facts recorded on the named date. With no claims for
      // that date there is nothing to compare, so let the ordinary path answer
      // from the notebook ("I have no record of that") instead of announcing a
      // re-check that cannot run. A new user hits this first: the brief's
      // examples name a date before the conversation contains one.
      const datedClaims = intent
        ? claimsForDate(ctx.db, ctx.sessionId, intent.date)
        : [];
      if (intent && datedClaims.length === 0) {
        status(
          "recheck",
          `No facts recorded on ${intent.date}; answering from the conversation`
        );
        tracer.log(
          `\nRE-CHECK SKIPPED: no claims observed on ${intent.date}; ordinary path.`
        );
      }
      if (intent && datedClaims.length > 0) {
        status(
          "recheck",
          `Re-check: comparing earlier answers for ${intent.date}`
        );
        const report = await recheck({
          ctx,
          intent,
          userText,
          now,
          llm,
          instructions,
          search: trackedSearch,
          signal: hooks.signal,
          maxSearches: settings.maxRecheckSearches,
          notebookText: notebook.text,
          onPlan: ({ subjects }) => {
            const list = subjects.join(", ");
            status(
              "recheck",
              `Re-checking ${plural(subjects.length, "subject")}: ${
                list.length > 120 ? `${list.slice(0, 117)}...` : list
              }`
            );
          },
        });
        checkpoint();
        if (report.failedSearches > 0) {
          status(
            "recheck",
            `${report.failedSearches} of ${report.queries.length} searches failed`,
            "warn"
          );
        }

        const answer = expandInlineTables(
          withRecalledQuestion(ctx, report.intent.date, userText, report.answer)
        );
        report.answer = answer;
        for (const call of report.llmCalls) tracer.llmCall(call);
        tracer.recheck(report);
        tracer.log(
          report.answerKind === "fallback"
            ? `\nRECHECK (${report.intent.date}, code-written answer):\n${answer}`
            : `\nRECHECK (${report.intent.date}):\n${answer}`
        );

        // S5/D2: an aborted turn records no assistant row, on any path.
        checkpoint();
        return conclude(
          ctx,
          tracer,
          answer,
          report.stopReason,
          report.llmCalls.length,
          runStart,
          now,
          report.answerKind
        );
      }

      const sources: SearchResult[] = [];
      const seenPages = new Set<string>();
      const searches: string[] = [];
      let modelCalls = 0;

      const result = await llm.turn({
        instructions,
        input: [
          { role: "developer", content: notebook.text },
          { role: "user", content: userText },
        ],
        search: trackedSearch,
        toolDescription: "Search the web. Use for anything current or factual.",
        maxSteps: settings.maxSteps,
        signal: hooks.signal,
        onEvent: (event) => {
          if (event.type === "step") {
            tracer.log(`\n--- step ${event.step}, ${event.items} items ---`);
            status(
              "model",
              `Thinking (step ${event.step + 1} of ${settings.maxSteps})`
            );
            return;
          }
          if (event.type === "llm") {
            modelCalls++;
            tracer.llmCall(event.call);
            return;
          }

          const call: ToolCall = event.call;
          const query = (call.args as { query?: string }).query ?? "";
          searches.push(query);
          tracer.log(`[tool] ${call.name}(${query})`);
          tracer.toolCall(call);
          tracer.log(`[result] ${call.results.length} hits`);

          for (const found of call.results) {
            const page = canonicalUrl(found.url);
            if (seenPages.has(page)) continue;
            seenPages.add(page);
            sources.push(found);
          }
        },
      });

      checkpoint();

      if (result.stopReason === "budget") {
        status(
          "budget",
          `Step budget exhausted (${settings.maxSteps} of ${settings.maxSteps}); stopped without an answer`,
          "warn"
        );
        const answer = budgetAnswer(searches, settings.maxSteps);
        tracer.log("\nFINAL (incomplete):\n" + answer);
        return conclude(
          ctx,
          tracer,
          answer,
          "budget",
          modelCalls,
          runStart,
          now,
          "fallback"
        );
      }

      // Freshness is a retrieval decision: the model can only prefer a current
      // source if it sees it first, so rank before any of the answer post-steps.
      const rankedSources = rankByFreshness(sources);
      // The one evidence collection for the rest of the turn (S7b/F1): the
      // ranked snippets on the fast path, replaced by the enriched
      // (snippet + fetched page) sources inside the grounding block below.
      // Grounding, calibration and ledger extraction all grade against this
      // same collection, instead of the critic seeing fetched pages while
      // calibration/ledger saw only snippets and threw the pages away.
      let evidenceSources: ClaimSource[] = rankedSources;
      let answer = result.text;
      // Decide once, from the model's answer. The date note added below contains
      // calendar numbers, and re-checking `needsGrounding` after appending it made
      // every simple sourced answer fetch pages and run the critic, just because
      // the code had added a date to it.
      const shouldGround = needsGrounding(answer);

      if (answer.trim() !== "" && rankedSources.length > 0 && !shouldGround) {
        // The critic is skipped for simple answers, but F-006 still requires a
        // statement about date visibility. Snippets alone are enough to decide
        // this, so no page fetch or model call is needed on the fast path.
        //
        // Judge freshness against the page the answer actually cites: a dated
        // page elsewhere in the result set does not date this claim, and a page
        // showing only "Updated: 18 hours ago" has no visible publication date.
        const cited = urlsIn(answer);
        const judged = cited.length
          ? rankedSources.filter((source) =>
              cited.some((url) => samePage(url, source.url))
            )
          : rankedSources;
        const hasDate = judged.some(
          (source) =>
            extractSourceDate(source.content) !== null ||
            (source.publishedAt !== null && source.publishedAt !== undefined)
        );
        // A relative timestamp is visible freshness, not a calendar date. Say so
        // even when metadata supplied a publishedAt: the reader cannot see it.
        const visibleDate = judged.some(
          (source) => extractSourceDate(source.content) !== null
        );
        const relative = judged
          .map((source) => relativeDateMention(source.content))
          .find((mention) => mention !== null);
        if (!visibleDate && relative) {
          answer += `\n\nThe cited page shows a relative update time ("${relative}"), not a calendar date.`;
        } else if (!hasDate) {
          answer += cited.length
            ? "\n\nNo publication date was visible on the cited page; treat the details as current as of this conversation."
            : "\n\nNo publication date was visible in the retrieved sources.";
        }

        // This path skipped the critic, not the citation cleanup: no raw URL may
        // reach the bubble, and a URL already in the prose becomes a Source.
        const citedUrls = urlsIn(answer);
        answer = stripCitations(answer) + sourcesSection(citedUrls, rankedSources);
      }

      if (
        answer.trim() !== "" &&
        rankedSources.length > 0 &&
        shouldGround
      ) {
        checkpoint();
        const urls = selectUrls(rankedSources, 2, settings.maxPageFetches);
        status(
          "grounding",
          `Grounding: fetching ${plural(urls.length, "source page")} to verify the claims`
        );
        const pages = await fetchPages(urls, hooks.signal);
        checkpoint();
        const enriched: EnrichedSource[] = rankedSources.map((source) => {
          const pageText =
            pages.find((p) => samePage(p.url, source.url))?.text ?? null;
          const text = `${source.content}\n${pageText ?? ""}`;
          return {
            ...source,
            pageText,
            publishedAt:
              extractSourceDate(text) ?? source.publishedAt ?? null,
          };
        });
        evidenceSources = enriched;

        const grounded = await ground(llm, answer, enriched, userText, hooks.signal);
        checkpoint();
        tracer.llmCall({
          label: "critic",
          step: null,
          ms: 0,
          usage: grounded.usage,
        });
        tracer.critic(grounded);
        if (grounded.error) {
          tracer.log(
            `(grounding critic failed: ${grounded.error}; using original answer)`
          );
          status(
            "grounding",
            `Grounding check failed: ${grounded.error}; using the original answer`,
            "warn"
          );
        } else if (grounded.droppedClaims.length > 0) {
          status(
            "grounding",
            `Grounding: dropped ${plural(
              grounded.droppedClaims.length,
              "unverified claim"
            )}`
          );
        } else {
          status("grounding", "Grounding: every claim is supported by a quote");
        }
        answer = grounded.answer;
      }

      const calibrated = guardCalibration(userText, answer, evidenceSources);
      tracer.calibration(calibrated);
      answer = calibrated.answer;

      const scoped = guardScope(userText, answer);
      tracer.scope(scoped);

      // A model can return a table on one line. Give the trace, the ledger and
      // the web renderer the row-per-line shape they expect.
      const finalAnswer = expandInlineTables(scoped.answer);

      // `answered` must imply a visible answer: an empty model reply (or a
      // post-step that emptied it) becomes the budget fallback here, in this
      // one place, instead of closing the turn with nothing shown.
      if (finalAnswer.trim() === "") {
        status(
          "budget",
          "No answer text to show; showing a fallback message",
          "warn"
        );
        const answer = budgetAnswer(searches, settings.maxSteps);
        tracer.log("\nFINAL (incomplete):\n" + answer);
        checkpoint();
        return conclude(
          ctx,
          tracer,
          answer,
          "budget",
          modelCalls,
          runStart,
          now,
          "fallback"
        );
      }

      tracer.log("\nFINAL:\n" + finalAnswer);
      if (finalAnswer.trim() !== "") {
        checkpoint();
        // The answer is final here. Claim extraction is a separate model call
        // that can take seconds, and the user is waiting on text that is already
        // done. Show it now; `done` still waits for the ledger, so the next turn
        // sees the same facts.
        hooks.emit?.({ type: "delta", text: finalAnswer });
        if (evidenceSources.length > 0) status("claims", "Extracting claims to remember");
        // S5/D2: Stop may have landed with (or just after) the delta. The
        // ledger call carries the signal and rethrows on abort, and the
        // checkpoint here also catches a signal that fired while the delta
        // was being emitted — either way nothing durable is recorded and
        // Stop does not wait for extraction.
        const recorded = await ledger(
          ctx,
          tracer,
          finalAnswer,
          evidenceSources,
          now,
          userText,
          hooks.signal
        );
        checkpoint();
        if (recorded?.error) {
          status(
            "claims",
            `Claim extraction failed (answer unaffected): ${recorded.error}`,
            "warn"
          );
        } else if (recorded) {
          status(
            "claims",
            `Claims extracted: ${recorded.extracted}; recorded ${plural(
              recorded.inserted,
              "new fact"
            )}${
              recorded.superseded > 0 ? `, ${recorded.superseded} superseded` : ""
            }`
          );
        }
      }

      // Last guard before the assistant row is written (S5/D2).
      checkpoint();
      return conclude(
        ctx,
        tracer,
        finalAnswer,
        "answered",
        modelCalls,
        runStart,
        now,
        "model"
      );
    } catch (err) {
      tracer.error({ message: message(err) });
      throw err;
    } finally {
      try {
        console.log(`trace: ${tracer.flush()}`);
      } catch (err) {
        // A trace is evidence, not the answer: by here the delta may already
        // be with the user, so a flush failure must never replace the result
        // — or mask the error being rethrown above — with its own.
        const text = `Trace flush failed: ${message(err)}`;
        try {
          tracer.log(text);
        } catch {
          // The sink is what failed; there is nowhere left to report it.
        }
        try {
          status("trace", text, "warn");
        } catch {
          // A throwing caller must not mask the turn either.
        }
      }
    }
  }

  return (args) => {
    const previous = tails.get(args.sessionId);
    // This turn's tail, registered before the turn starts running — so the
    // queue is already correct for a call made re-entrantly from an onEvent
    // hook during this turn's first synchronous segment. The tail resolves
    // (never rejects) in the `finally` below, on every settlement path.
    let releaseTail!: () => void;
    const tail = new Promise<void>((resolve) => (releaseTail = resolve));
    tails.set(args.sessionId, tail);

    const run = (async () => {
      try {
        if (previous) {
          args.onEvent?.({
            type: "status",
            stage: "queue",
            text: "Finishing the previous message first",
            level: "info",
          });
          // `previous` resolves on the earlier turn's completion, failure,
          // or abort alike, so awaiting it needs no catch and a failed or
          // aborted predecessor can never wedge this turn.
          await previous;
        }
        // Aborted while waiting (or before starting): settle without doing
        // any work — no notebook, no user row. A queued abort is only
        // noticed when the predecessor settles; settling this turn earlier
        // would break the chain for turns queued behind it, which must still
        // wait out the predecessor this turn stood behind.
        args.signal?.throwIfAborted();

        const started = performance.now();
        const ctx: SessionContext = {
          db,
          sessionId: args.sessionId,
          timeZone,
        };
        let answerSent = false;
        const result = await turn(args.message, ctx, {
          emit: (event) => {
            if (event.type === "delta") answerSent = true;
            args.onEvent?.(event);
          },
          signal: args.signal,
          command: args.command,
        });
        const ms = Math.round(performance.now() - started);

        // S5: an abort that lands as the turn finishes must not be reported
        // as a completed answer. (The assistant row is already written by
        // conclude; the checkpoints inside the turn are what keep it
        // unwritten when the abort lands during any phase.)
        args.signal?.throwIfAborted();

        // Budget and re-check paths answer without a ledger, so they reach
        // here without a delta. The normal path already emitted it above.
        if (!answerSent && result.answer.trim() !== "") {
          args.onEvent?.({ type: "delta", text: result.answer });
        }
        args.onEvent?.({
          type: "done",
          answerKind: result.answerKind,
          stopReason: result.stopReason,
          ms,
        });
        return { ...result, ms };
      } finally {
        // Release the next queued turn, whatever happened here. Cleanup runs
        // before `run` settles for the caller, so a caller that starts its
        // next turn straight after awaiting this one finds no stale entry
        // (and reports no spurious queue wait). The identity check keeps a
        // settled session's tail from deleting a newer turn's entry, so the
        // map cannot grow without bound.
        if (tails.get(args.sessionId) === tail) tails.delete(args.sessionId);
        releaseTail();
      }
    })();
    return run;
  };
}
