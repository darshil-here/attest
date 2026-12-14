// test/eval.test.ts
//
// The offline half of the eval set runs inside `npm test`: free, deterministic,
// and backed by the real pipeline modules with external calls stubbed.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CASES, coverage } from "../eval/cases.js";
import {
  finalFromTraceLines,
  parseTraceLines,
  readEnvFile,
  readTraceForSession,
  runOfflineAll,
} from "../eval/runner.js";

test("every eval case passes its deterministic probe", async () => {
  const results = await runOfflineAll(CASES);
  const failures = results.filter((r) => !r.passed);
  assert.deepEqual(
    failures.map((r) => `${r.id}: ${r.failure}`),
    [],
    "eval cases failed"
  );
});

test("the eval set covers all three brief examples and all ten failures", () => {
  const ids = new Set(CASES.map((c) => c.id));
  for (const id of ["brief-1", "brief-2", "brief-3"]) {
    assert.ok(ids.has(id), `missing brief case ${id}`);
  }
  for (let n = 1; n <= 10; n++) {
    const tag = `F-${String(n).padStart(3, "0")}`;
    assert.ok(
      CASES.some((c) => c.source === tag),
      `no eval case maps to ${tag}`
    );
  }
});

test("the eval set covers all five LongMemEval categories", () => {
  const covered = coverage();
  for (const category of [
    "information-extraction",
    "multi-session-reasoning",
    "temporal-reasoning",
    "knowledge-update",
    "abstention",
  ]) {
    assert.ok((covered[category] ?? 0) > 0, `missing category ${category}`);
  }
});

test("readEnvFile: the shell environment wins over the .env file", () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-env-"));
  try {
    const path = join(dir, ".env");
    writeFileSync(path, "SHARED_KEY=from-file\nFILE_ONLY=from-file\n");
    // Explicit base env is the shell; it must not be overwritten by the file,
    // matching process.loadEnvFile precedence on the src/ entry paths.
    const merged = readEnvFile(path, { SHARED_KEY: "from-shell" });
    assert.equal(merged.SHARED_KEY, "from-shell");
    assert.equal(merged.FILE_ONLY, "from-file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readEnvFile: a missing file falls back to the shell environment", () => {
  const merged = readEnvFile("/nonexistent/eval-test.env", {
    SHELL_ONLY: "shell-value",
  });
  assert.equal(merged.SHELL_ONLY, "shell-value");
});

test("the eval set still holds 24 cases", () => {
  assert.equal(CASES.length, 24);
  assert.equal(new Set(CASES.map((c) => c.id)).size, 24, "case ids must be unique");
});

test("parseTraceLines skips malformed, partial and non-object lines", () => {
  const text = [
    JSON.stringify({ type: "run_start", sessionId: "s1" }),
    "",
    "   ",
    '{"type":"final","content":"cut off mid-li', // partial line from a killed process
    "not json at all",
    "42",
    '["an","array"]',
    "null",
    JSON.stringify({ type: "final", content: "the answer", answerKind: "model" }),
  ].join("\n");

  const lines = parseTraceLines(text);
  assert.deepEqual(
    lines.map((l) => l.type),
    ["run_start", "final"]
  );
  assert.equal(finalFromTraceLines(lines).content, "the answer");
  assert.equal(finalFromTraceLines(lines).answerKind, "model");
  assert.deepEqual(parseTraceLines(""), []);
});

test("readTraceForSession tolerates bad lines in any file and finds the run", () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-traces-"));
  try {
    // A malformed line in an earlier (alphabetical) file for another session
    // must not crash the sweep before the matching file is even reached.
    writeFileSync(
      join(dir, "a-other.jsonl"),
      '{"type":"run_start","sessionId":"other"}\n{"type":"final","content":"cut'
    );
    writeFileSync(join(dir, "b-run.md"), "# trace\n");
    writeFileSync(
      join(dir, "b-run.jsonl"),
      [
        JSON.stringify({ type: "run_start", sessionId: "target" }),
        '{"type":"tool_call","results":[{"url":"https://x.test/p","content":"snippet"}]}',
        "partial line",
        JSON.stringify({ type: "final", content: "done", answerKind: "fallback" }),
      ].join("\n")
    );

    const trace = readTraceForSession(dir, "target");
    assert.equal(trace.lines.length, 3);
    assert.equal(finalFromTraceLines(trace.lines).content, "done");
    assert.ok(trace.markdownPath?.endsWith("b-run.md"));

    // No matching run: empty lines, but the markdown path is still reported.
    const missing = readTraceForSession(dir, "nope");
    assert.deepEqual(missing.lines, []);
    assert.ok(missing.markdownPath?.endsWith("b-run.md"));

    // No dir at all (CLI exited before tracing): empty, not an exception.
    assert.deepEqual(readTraceForSession(join(dir, "absent"), "target"), {
      lines: [],
      markdownPath: null,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every live case has a rubric with at least one must", () => {
  for (const c of CASES.filter((c) => c.live !== false)) {
    assert.ok(c.rubric.must.length > 0, `${c.id} has no rubric`);
  }
});
