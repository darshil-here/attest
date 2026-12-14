// CLI entry and composition only. The Turn module (turn.ts) holds the whole
// per-turn pipeline behind createTurn, so a Turn is testable through its
// interface with stub adapters and no import-time construction. This file is
// where the real adapters, config and DB are wired to that interface, and it
// owns the terminal: the REPL and the single-question entry.
import "./env.js";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type Database from "better-sqlite3";
import OpenAI from "openai";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { createLlm } from "./llm.js";
import { createSearch } from "./search.js";
import { createFetch } from "./pages.js";
import { createTurn, type RunTurn } from "./turn.js";

export const config = loadConfig();
const search = createSearch(config.tavilyApiKey);
const fetchPages = createFetch(config.tavilyApiKey);
const llm = createLlm(new OpenAI({ apiKey: config.openaiApiKey }), config.model);

let sharedDb: Database.Database | undefined;

/** One connection per process, opened on first use. */
export function getDb(): Database.Database {
  sharedDb ??= openDb(config.dbPath);
  return sharedDb;
}

let boundRunTurn: RunTurn | undefined;

/** The Turn module bound to the real adapters and this process's DB. Built on
 * first use, so importing this module still opens no DB. */
function realRunTurn(): RunTurn {
  boundRunTurn ??= createTurn({
    llm,
    search,
    fetchPages,
    db: getDb(),
    timeZone: config.timeZone,
    settings: {
      model: config.model,
      tracesDir: config.tracesDir,
      maxSteps: config.maxSteps,
      maxRecheckSearches: config.maxRecheckSearches,
      maxPageFetches: config.maxPageFetches,
    },
  });
  return boundRunTurn;
}

/** The trace command for a turn whose caller named none, from this process's
 * own invocation. Read at call time, never at import. */
function invocationLabel(): string {
  const singleQuestion = process.argv[2];
  return singleQuestion === undefined
    ? "npm run dev (repl)"
    : `npm start -- ${JSON.stringify(singleQuestion)}`;
}

/** The bound real runTurn the web server entry point calls. */
export const runTurn: RunTurn = async (args) =>
  realRunTurn()({ ...args, command: args.command ?? invocationLabel() });

async function chat(run: RunTurn, sessionId: string): Promise<void> {
  const interactive = process.stdin.isTTY === true;
  const prompt = interactive ? "you> " : "";

  console.log(
    `session "${sessionId}", timezone ${config.timeZone}, model ${config.model}. ` +
      `Type "exit" to stop.`
  );
  process.stdout.write(prompt);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: interactive,
  });

  for await (const raw of rl) {
    const line = raw.trim();
    if (line === "exit" || line === "quit") break;
    if (line === "") {
      process.stdout.write(prompt);
      continue;
    }

    try {
      const result = await run({ sessionId, message: line });
      if (result.stopReason !== "answered") {
        console.error("(no answer: step budget exhausted, see the trace)");
      }
    } catch (err) {
      // A failed turn must not kill the session; the notebook is still valid.
      console.error(
        `\nerror: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    process.stdout.write(prompt);
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const singleQuestion = process.argv[2];
  // CLI turns carry their invocation as the trace command, as they did when
  // the default lived inside the turn.
  const cliRunTurn: RunTurn = async (args) =>
    realRunTurn()({ ...args, command: args.command ?? invocationLabel() });

  const db = getDb();
  try {
    if (singleQuestion !== undefined) {
      const result = await cliRunTurn({
        sessionId: config.sessionId,
        message: singleQuestion,
      });
      if (result.stopReason !== "answered") process.exitCode = 1;
    } else {
      await chat(cliRunTurn, config.sessionId);
    }
  } finally {
    db.close();
  }
}
