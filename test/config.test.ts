// The whole point of config.ts is that settings are read in one place and bad
// settings fail at startup, so these tests pin the defaults and the failures.
import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

const REQUIRED = {
  MODEL: "gpt-test",
  OPENAI_API_KEY: "sk-test",
  TAVILY_API_KEY: "tvly-test",
};

test("the required keys are read and the rest default", () => {
  const config = loadConfig({ ...REQUIRED });

  assert.equal(config.model, "gpt-test");
  assert.equal(config.openaiApiKey, "sk-test");
  assert.equal(config.tavilyApiKey, "tvly-test");
  assert.equal(config.sessionId, "local");
  assert.equal(config.timeZone, "UTC");
  assert.equal(config.dbPath, "data/agent.db");
  assert.equal(config.tracesDir, "traces");
  assert.equal(config.maxSteps, 5);
  assert.equal(config.maxRecheckSearches, 12);
  assert.equal(config.maxPageFetches, 6);
  assert.equal(config.port, 3000);
  // S5/F4 per-call timeout defaults (ms).
  assert.equal(config.llmTimeoutMs, 120_000);
  assert.equal(config.searchTimeoutMs, 30_000);
  assert.equal(config.pageFetchTimeoutMs, 60_000);
});

test("every optional key overrides its default", () => {
  const config = loadConfig({
    ...REQUIRED,
    SESSION_ID: "session-1",
    USER_TZ: "Asia/Kolkata",
    DB_PATH: "tmp/test.db",
    TRACES_DIR: "tmp/traces",
    MAX_STEPS: "9",
    MAX_RECHECK_SEARCHES: "2",
    MAX_PAGE_FETCHES: "3",
    PORT: "8080",
    LLM_TIMEOUT_MS: "45000",
    SEARCH_TIMEOUT_MS: "7000",
    PAGE_FETCH_TIMEOUT_MS: "9000",
  });

  assert.equal(config.sessionId, "session-1");
  assert.equal(config.timeZone, "Asia/Kolkata");
  assert.equal(config.dbPath, "tmp/test.db");
  assert.equal(config.tracesDir, "tmp/traces");
  assert.equal(config.maxSteps, 9);
  assert.equal(config.maxRecheckSearches, 2);
  assert.equal(config.maxPageFetches, 3);
  assert.equal(config.port, 8080);
  assert.equal(config.llmTimeoutMs, 45_000);
  assert.equal(config.searchTimeoutMs, 7_000);
  assert.equal(config.pageFetchTimeoutMs, 9_000);
});

test("the timeout bounds must be positive integers (S5)", () => {
  for (const [name, value] of [
    ["LLM_TIMEOUT_MS", "0"],
    ["SEARCH_TIMEOUT_MS", "2.5"],
    ["PAGE_FETCH_TIMEOUT_MS", "-1"],
  ] as const) {
    assert.throws(
      () => loadConfig({ ...REQUIRED, [name]: value }),
      new RegExp(name),
      `${name}=${value} should fail`
    );
  }
});

test("PORT must be an integer in the listen range, never NaN", () => {
  for (const bad of ["abc", "", "0", "-1", "65536", "2.5", "3000x"]) {
    assert.throws(
      () => loadConfig({ ...REQUIRED, PORT: bad }),
      /PORT/,
      `PORT=${JSON.stringify(bad)} should fail`
    );
  }
  assert.equal(loadConfig({ ...REQUIRED, PORT: "1" }).port, 1);
  assert.equal(loadConfig({ ...REQUIRED, PORT: "65535" }).port, 65535);
});

test("a missing required key fails at startup", () => {
  assert.throws(() => loadConfig({ ...REQUIRED, MODEL: "" }), /MODEL is not set/);
  assert.throws(
    () => loadConfig({ ...REQUIRED, OPENAI_API_KEY: undefined }),
    /OPENAI_API_KEY is not set/
  );
});

test("the step bound must be a positive integer", () => {
  assert.throws(() => loadConfig({ ...REQUIRED, MAX_STEPS: "0" }), /MAX_STEPS/);
  assert.throws(() => loadConfig({ ...REQUIRED, MAX_STEPS: "2.5" }), /MAX_STEPS/);
  assert.throws(
    () => loadConfig({ ...REQUIRED, MAX_RECHECK_SEARCHES: "-1" }),
    /MAX_RECHECK_SEARCHES/
  );
});

test("an unknown time zone fails before the first turn", () => {
  assert.throws(
    () => loadConfig({ ...REQUIRED, USER_TZ: "Mars/Olympus" }),
    /Mars\/Olympus/
  );
});
