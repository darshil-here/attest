// CLI entry and composition only. The Turn module (turn.ts) holds the whole
// per-turn pipeline behind createTurn, so a Turn is testable through its
// interface with stub adapters and no import-time construction. This file is
// where the real adapters, config and DB are wired to that interface, and it
// owns the terminal: the REPL and the single-question entry.
//
// Importing this module constructs nothing: no config is read and no client
// or DB is created. `createRuntime` is the lazy factory that wires the real
// adapters on first use, so the web server can import this module statically
// and stay testable without model or search keys.
import "./env.js";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type Database from "better-sqlite3";
import OpenAI from "openai";
import { loadConfig, type Config } from "./config.js";
import { openDb } from "./db.js";
import { createLlm } from "./llm.js";
import { createSearch } from "./search.js";
import { createFetch } from "./pages.js";
import { createTurn, type RunTurn } from "./turn.js";

export type Runtime = {
  config: Config;
  getDb: () => Database.Database;
  runTurn: RunTurn;
  close: () => void;
};

/** The trace command for a turn whose caller named none, from this process's
 * own invocation. Read at call time, never at import. */
function invocationLabel(): string {
  const singleQuestion = process.argv[2];
  return singleQuestion === undefined
    ? "npm run dev (repl)"
    : `npm start -- ${JSON.stringify(singleQuestion)}`;
}

/**
 * Wire the real adapters, config and DB into a Turn. Config is validated
 * here, when called — not at import — and the DB connection opens on first
 * use (`getDb` or the first turn), once per runtime.
 */
export function createRuntime(
  env: NodeJS.ProcessEnv = process.env
): Runtime {
  const config = loadConfig(env);
  const search = createSearch(config.tavilyApiKey, {
    timeoutMs: config.searchTimeoutMs,
  });
  const fetchPages = createFetch(config.tavilyApiKey, {
    timeoutMs: config.pageFetchTimeoutMs,
  });
  const llm = createLlm(
    new OpenAI({ apiKey: config.openaiApiKey }),
    config.model,
    { timeoutMs: config.llmTimeoutMs }
  );

  let db: Database.Database | undefined;
  const getDb = (): Database.Database => {
    db ??= openDb(config.dbPath);
    return db;
  };

  let boundRunTurn: RunTurn | undefined;
  const realRunTurn = (): RunTurn => {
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
  };

  const runTurn: RunTurn = async (args) =>
    realRunTurn()({ ...args, command: args.command ?? invocationLabel() });

  return {
    config,
    getDb,
    runTurn,
    close: () => {
      boundRunTurn = undefined;
      if (db) {
        db.close();
        db = undefined;
      }
    },
  };
}

let sharedRuntime: Runtime | undefined;

function defaultRuntime(): Runtime {
  sharedRuntime ??= createRuntime();
  return sharedRuntime;
}

/** One connection per process, opened on first use via the shared runtime. */
export function getDb(): Database.Database {
  return defaultRuntime().getDb();
}

/** The bound real runTurn the web server entry point calls, built lazily via
 * the shared runtime so importing this module still constructs nothing. */
export const runTurn: RunTurn = async (args) =>
  defaultRuntime().runTurn(args);

async function chat(run: RunTurn, config: Config): Promise<void> {
  const sessionId = config.sessionId;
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
  // the default lived inside the turn; runtime.runTurn applies it.
  const runtime = createRuntime();
  const db = runtime.getDb();
  try {
    if (singleQuestion !== undefined) {
      const result = await runtime.runTurn({
        sessionId: runtime.config.sessionId,
        message: singleQuestion,
      });
      if (result.stopReason !== "answered") process.exitCode = 1;
    } else {
      await chat(runtime.runTurn, runtime.config);
    }
  } finally {
    db.close();
  }
}
