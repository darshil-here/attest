import test from "node:test";
import assert from "node:assert/strict";
import { guardScope } from "../src/scope.js";

test("removes an unprompted adjacent release sentence", () => {
  const answer =
    "The latest stable release is v26.13.1 (LTS). The 27.x line is currently Alpha.";
  const result = guardScope("What is the latest stable Node.js version?", answer);
  assert.match(result.answer, /v26\.13\.1/);
  assert.doesNotMatch(result.answer, /Alpha/);
  assert.equal(result.removed.length, 1);
});

test("removes the adjacent clause, not the sentence that answers the question", () => {
  const answer =
    "The releases page lists v26.13.1 as the latest LTS [https://node.test]; it lists v27.0.0-alpha as the latest alpha [https://node.test].";
  const result = guardScope("What is the latest stable Node.js version?", answer);

  assert.match(result.answer, /v26\.13\.1/);
  assert.match(result.answer, /latest LTS/);
  assert.doesNotMatch(result.answer, /alpha/i);
  assert.equal(result.removed.length, 1);
});

test("dropping the first clause does not leave a leading separator", () => {
  const answer =
    "The 27.x alpha line is experimental; the latest stable release is v26.13.1.";
  const result = guardScope("What is the latest stable Node.js version?", answer);

  assert.equal(result.answer, "the latest stable release is v26.13.1.");
  assert.deepEqual(result.removed, ["The 27.x alpha line is experimental"]);
});

test("keeps the sibling when the question asked for it", () => {
  const answer = "v26.13.1 is LTS. v27 alpha is experimental.";
  const result = guardScope("Compare stable and alpha Node.js", answer);
  assert.match(result.answer, /alpha/);
  assert.equal(result.removed.length, 0);
});

test("never returns an empty answer", () => {
  const result = guardScope("latest stable", "v27 alpha is experimental.");
  assert.equal(result.answer, "v27 alpha is experimental.");
});

test("keeps bullets, paragraphs and the date inside a sentence", () => {
  const answer =
    "Here are the releases:\n\n- **Node.js:** 26.13.1 dated Oct. 25, 2026.\n- **Python:** 3.15.2.";
  const result = guardScope("What are the latest releases?", answer);
  assert.equal(result.answer, answer);
  assert.deepEqual(result.removed, []);
});
