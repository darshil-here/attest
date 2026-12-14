// agent.ts is composition only: importing it must not read config or
// construct clients, so it is safe to import without any keys (this file
// importing it at all is half the test). Construction happens in the
// createRuntime factory, and the DB still opens lazily on first use.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../src/agent.js";

const REQUIRED = {
  MODEL: "gpt-test",
  OPENAI_API_KEY: "sk-test",
  TAVILY_API_KEY: "tvly-test",
};

test("createRuntime validates config when called, not at import", () => {
  assert.throws(() => createRuntime({}), /MODEL is not set/);
  assert.throws(
    () => createRuntime({ ...REQUIRED, PORT: "not-a-port" }),
    /PORT/
  );
});

test("createRuntime wires config and opens the DB lazily, once", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-runtime-"));
  const dbPath = join(dir, "runtime.db");
  try {
    const runtime = createRuntime({
      ...REQUIRED,
      DB_PATH: dbPath,
      PORT: "4567",
    });
    assert.equal(runtime.config.port, 4567);
    assert.equal(runtime.config.model, "gpt-test");
    assert.equal(typeof runtime.runTurn, "function");
    assert.equal(existsSync(dbPath), false, "DB must not open at construction");

    const db = runtime.getDb();
    assert.equal(existsSync(dbPath), true);
    assert.equal(runtime.getDb(), db, "one connection per runtime");

    runtime.close();
    runtime.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
