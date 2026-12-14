// segments.ts: splitting is lossless. Segments plus their separators join
// back to the original byte-for-byte, and every guard built on segments
// returns its input unchanged (byte-identical) when it has nothing to do.
import test from "node:test";
import assert from "node:assert/strict";
import { joinSegments, mapSegments, splitSegments } from "../src/segments.js";
import { guardCalibration } from "../src/calibration.js";
import { guardScope } from "../src/scope.js";
import { guardUnverified } from "../src/unverified.js";
import { applyEvidence } from "../src/support.js";

const OPTION_SETS = [
  {},
  { clauses: true, newlineBoundary: true },
  { clauses: true, newlineBoundary: true, emphasis: true },
  { newlineBoundary: true, emphasis: true },
] as const;

const ROUND_TRIP_INPUTS = [
  "",
  "   ",
  "One sentence only.",
  "First sentence. Second sentence! Third question?\n\nNew paragraph here. And more.",
  "Trailing punctuation and newlines...\n\n\n",
  "Ends with a newline\n",
  "  Leading spaces.  Double  spaces stay.",
  "- **Node.js:** 26.13.1 dated Oct. 25, 2026.\n- **Python:** 3.15.2.",
  "| Feature | Neon |\n|---|---|\n| Storage | 1 GB |\n| Branching | 10 branches |",
  "Intro paragraph.\n\n| Plan | Storage |\n|---|---|\n| Free | 1 GB |\n\nOutro paragraph.",
  "Clauses joined by semicolons; second clause follows; a third one ends it.",
  "Closing emphasis after the period (expire.** But the next sentence follows.)",
  "1. Numbered item one.\n2. Numbered item two.\n\n> A quoted line.\n\n## Heading\n\nBody text.",
  "Sentence without terminator\nfollowed by a wrapped line\nand a final fragment",
  "\n\nLeading blank lines. Then text.\n\n",
];

test("join(split(x)) is byte-identical for every option set", () => {
  for (const input of ROUND_TRIP_INPUTS) {
    for (const options of OPTION_SETS) {
      assert.equal(
        joinSegments(splitSegments(input, options)),
        input,
        `round-trip failed for ${JSON.stringify(input)} with ${JSON.stringify(options)}`
      );
    }
  }
});

test("segments carry their line kind and index", () => {
  const answer =
    "# Heading\n\n- bullet one.\n| a | b |\n> quote\nplain prose.";
  const { segments } = splitSegments(answer, {
    clauses: true,
    newlineBoundary: true,
  });
  const byText = new Map(segments.map((s) => [s.text, s]));
  assert.equal(byText.get("# Heading")?.lineKind, "heading");
  assert.equal(byText.get("- bullet one.")?.lineKind, "bullet");
  assert.equal(byText.get("| a | b |")?.lineKind, "table");
  assert.equal(byText.get("> quote")?.lineKind, "blockquote");
  assert.equal(byText.get("plain prose.")?.lineKind, "prose");
  // The table row sits on line 3 (heading, blank, bullet, table).
  assert.equal(byText.get("| a | b |")?.lineIndex, 3);
});

test("scope is a byte-identical no-op, trailing newlines included", () => {
  const answer =
    "Here are the releases:\n\n\n- **Node.js:** 26.13.1 dated Oct. 25, 2026.  \n- **Python:** 3.15.2.\n\n";
  const result = guardScope("What are the latest releases?", answer);
  assert.equal(result.answer, answer);
  assert.deepEqual(result.removed, []);
});

test("calibration is a byte-identical no-op on multi-paragraph text", () => {
  const answer =
    "First paragraph stays.\n\nSecond paragraph too.\n\n- a bullet\n- another bullet\n";
  const result = guardCalibration("Limits?", answer, [
    { title: "Docs", url: "https://n.test", content: "Storage is 10 GB." },
  ]);
  assert.equal(result.answer, answer);
  assert.deepEqual(result.rewritten, []);
});

test("unverified is a byte-identical no-op on multi-paragraph text", () => {
  const answer = "I recorded $19/month last Tuesday.\n\nThat is what I wrote then.\n";
  const result = guardUnverified(answer, [
    {
      subject: "Postgres hosting",
      attribute: "price",
      value: "$19/month",
      localDate: "2026-11-10",
    },
  ]);
  assert.equal(result.answer, answer);
  assert.deepEqual(result.rewritten, []);
});

test("applyEvidence is a byte-identical no-op when nothing is dropped", () => {
  const answer =
    "Prices move continuously.\n\n\nSecond paragraph follows here.\n";
  const result = applyEvidence(answer, []);
  assert.equal(result.answer, answer);
  assert.deepEqual(result.dropped, []);
});

test("dropping the first segment does not inherit its following separator", () => {
  const sentences = mapSegments("Alpha sentence. Beta sentence.", {}, (segment, index) =>
    index === 0 ? null : undefined
  );
  assert.equal(sentences.answer, "Beta sentence.");

  const clauses = mapSegments(
    "Alpha clause; Beta clause.",
    { clauses: true },
    (segment, index) => (index === 0 ? null : undefined)
  );
  assert.equal(clauses.answer, "Beta clause.");

  const paragraphs = mapSegments(
    "Alpha paragraph.\n\nBeta paragraph.",
    { newlineBoundary: true },
    (segment, index) => (index === 0 ? null : undefined)
  );
  assert.equal(paragraphs.answer, "Beta paragraph.");
});

test("applyEvidence dropping the first clause leaves no leading separator", () => {
  const result = applyEvidence("Costs $99; prices move continuously.", []);

  assert.equal(result.answer, "prices move continuously.");
  assert.deepEqual(result.dropped, ["Costs $99;"]);
});

test("a calibration rewrite in one paragraph leaves other paragraphs and tables byte-identical", () => {
  const table = "| Plan | Storage |\n|---|---|\n| Free | 1 GB |";
  const answer =
    `First paragraph stays exactly as written.\n\n` +
    `Neon's free plan is permanent with no time limit.\n\n` +
    `${table}\n\n` +
    `Last paragraph also stays.`;
  const result = guardCalibration("What are the free tier limits?", answer, [
    {
      title: "Docs",
      url: "https://n.test",
      content: "Free plan includes 10 GB storage.",
    },
  ]);

  assert.equal(result.rewritten.length, 1);
  assert.ok(
    result.answer.startsWith("First paragraph stays exactly as written.\n\n"),
    `leading paragraph changed: ${JSON.stringify(result.answer)}`
  );
  assert.ok(
    result.answer.includes(`\n\n${table}\n\nLast paragraph also stays.`),
    `table or trailing paragraph changed: ${JSON.stringify(result.answer)}`
  );
  assert.match(result.answer, /sources do not state whether Neon is time-limited/);
});
