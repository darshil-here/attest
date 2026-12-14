# Design

Attest is one persistent chat with two memories: what you said, and what is true.

Most chat agents keep the first and guess at the second. This one stores both in separate SQLite tables, with each fact saved alongside its date and source, so "what did I ask on 3 November?" and "has that price changed?" are answered from the database, not from the model's memory.

## The problem

Search already works: Tavily returns pages and the model writes a paragraph. Memory over time is what breaks.

Pasting the transcript into the prompt fails twice. The model cannot index by day, so "what did I ask on 3 November?" becomes a similarity match over a wall of text. And it cannot tell last week's fact from last year's, so it cannot say whether anything changed.

So I split memory into two tables:

- **Turns** store the chat history indexed by local date, so "what did I ask on 3 November?" is a direct lookup.
- **Claims** store extracted facts along with their source URL, quote, and date. When a fact changes, the old entry is marked outdated rather than overwritten. A fact is stored only when its quote checks word for word against the source text and any number in the fact appears in that quote. A fact that does not check is dropped, not saved with an empty quote.

With history preserved like this, "has it changed since then?" becomes a straightforward database lookup rather than a prompt trick.

## How one turn runs

[![Message Flow](message-flow.svg)](message-flow.svg)

Before the model ever sees your message, `notebook.ts` loads the relevant turns (either for the date you asked about or the most recent ones) plus current facts from SQLite, keeping the bundle under 4 KB while always preserving the first question in that window. When the fact bundle hits its cap, the newest beliefs win. The cap is applied newest first in the database query, not by loading everything and slicing the oldest away. From there, `detect.ts` checks with simple pattern matching no LLM call, whether you're asking for a dated recheck (a date plus something like "still correct" or "changed since").

- **Normal search (`llm.ts`):** Gives the model one tool (`web_search`) and five steps to answer. Search hits come tagged with publication dates so the model picks fresh sources over stale ones.
- **Dated recheck (`recheck.ts`):** Not an agent loop at all. It pulls the latest version of each fact saved on that date, runs two searches per subject (capped at 12), and compares the fresh values against the stored ones in code. The model only writes up the result with tools disabled so it can't burn turns searching, and if that call comes back empty or throws, code prints the diff itself. If fact extraction fails, the comparison is shown but no "not found" history is written for facts that were never checked. If every search fails, extraction is skipped entirely. A changed value with no retrieved source link counts as not found, not as a change. When a date has no saved facts, it skips the recheck path, tells you there's no record, and asks for the missing context.

Once the guards check the draft, the server sends the answer to the screen immediately. `claims.ts` runs right after in the background so the user doesn't wait on fact extraction, while still completing before the next turn reads memory. The trace is written across the turn and saved at the end. An empty model reply on the normal path becomes the visible fallback message, so an answered turn always has visible text.

## Getting it right

### Evidence-only verification (`support.ts`)

If a draft contains a table, citation, or real number, the server fetches the cited pages and breaks the draft into ordered statements, each tied to a URL and a verbatim quote. `support.ts` checks two things: the quote exists verbatim on that page, and every number in the statement shows up in the quote. The fetched page text is kept after this check. The same snippet plus page text is what the calibration guard and memory extraction grade against.

From there, the reply is assembled strictly from verified statements so minor paraphrasing (like "Oct." for "October") doesn't falsely reject a supported fact. Unsupported statements are dropped, unsupported table cells become `"Not stated"` (without touching row names), and inline URLs are moved into a compact **Sources** line.

Matching a number to the exact product or feature it describes stays with the model; coding that check produced too many false negatives on live prices.

### Post-processing guards

- **`unverified.ts`:** Stops old stored values from being stated as current without a confirming source.
- **`calibration.ts`:** Hedges absolute claims like "forever free".
- **`scope.ts`:** Trims off-topic sentences you didn't ask for.

The guards share one sentence splitter (`segments.ts`), so a rewrite leaves the rest of the answer, paragraphs and tables included, exactly as written.

Every guard exists because the model got it wrong first: a recheck called "latest stable" unchanged after collapsing it to "latest LTS", another stated an old `$19/month` as today's price with no source, and one spent its full budget only to return an empty reply with exit code `0`. Each of those is a test now.

## Good to talk to

Accuracy doesn't matter if the reply reads like a wall of disclaimers. `scope.ts` keeps answers tight to what was actually asked, `calibration.ts` tones down overconfident wording without hedging everything, and inline URLs are collapsed into a clean **Sources** line. When a dated lookup has no saved record, the agent says so plainly and asks for the missing context instead of guessing.

## Latency and responsiveness

Because verification fetches cited pages and runs a critic pass, a fully verified answer isn't instant. Instead of cutting checks to chase speed, the app bounds every step (no routing LLM, capped SQLite reads, max 5 search steps / 12 recheck searches) and skips page fetches entirely when a reply has no checkable claims. A failed search goes back to the model as an error it can react to within its five steps, instead of killing the turn. Every outside call has a time limit, model, search, and page fetch alike. Pressing stop cancels work in flight right away, and a stopped turn saves no fact and no assistant message, even if the answer was already shown.

Timings measured on my machine before this cleanup:

- **~100 ms** — First status event reaches the browser, so the UI never feels stuck.
- **~2 s** — No-record reply (no search or verification needed).
- **~19 s** — Sourced, verified answer (search + page fetches + critic pass).
- **~3 s (post-reply)** — Claim extraction runs *after* the answer is already on screen.

**Why answers aren't token-streamed:** The guards rewrite or drop sentences after the model finishes generating. Streaming raw tokens would show text that gets edited out a second later, so the UI streams live status updates and renders the final answer once it clears verification.

## What I rejected

- **Full chat history in the prompt:** Unbounded token growth and no reliable way to answer questions about a specific day.
- **A memory tool:** Breaks the one-tool constraint and lets the model decide whether to check memory. Running recall in code before the model sees the prompt guarantees it never gets skipped.
- **Agent frameworks (LangChain, CrewAI):** They hide the memory model, staleness logic, and failure behavior behind abstractions, the exact parts that matter most here.
- **Embeddings for recall:** These queries are about dates and subjects, not semantic similarity. SQL is exact and easy to debug; I'd only add vector search if evals showed failures on paraphrased queries, and they haven't.
- **Multiple chat sessions:** One persistent chat forces the memory to actually hold up. Separate sessions just let the app forget and blame the user.

## Weaknesses & another week

- **Regex routing:** An unusual way of asking *"has this changed?"* can miss the pattern and fall through to normal search. With another week, I'd benchmark a lightweight intent classifier against the regex before replacing it, since the regex costs nothing.
- **Exact-match entity names:** Spelling variants of a fact name, capitals, punctuation, spacing, and word order, now resolve to the same fact through normalised keys stored in the database (schema v4, upgraded automatically). `"Postgres"` and `"Postgres hosting"` stay separate on purpose. They are different word sets, and we do not guess at meaning.
- **Verification latency (~19 s):** Fetching cited pages and running the critic pass is the main bottleneck. I'd parallelize page fetches and benchmark a smaller, faster model for the critic pass.
- **Quote re-attribution:** A valid number can still be withheld if the critic cites the wrong page when another fetched source actually supports it. I'd add cross-source fallback before dropping a claim.
- **Noisy live evals:** The live judge depends on whatever Tavily returns that day, so the same code can pass and fail different cases between runs (I read the failing case, not the score). I'd pin saved source snapshots so score changes reflect code changes.

## Evaluation

The acceptance suite lives in `eval/cases.ts` (24 cases, including a regression test for every bug fixed above):

- `npm run eval`: Runs the suite offline through the real turn flow, with a stubbed model and search and a prepared memory store, instead of calling inner pieces directly.
- `npm run eval:live` — Runs the suite end-to-end against the real model.