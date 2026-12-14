test("an unasked release sibling is detected", () => {
  assert.equal(
    unaskedSibling("latest stable Node.js", "v27 alpha is experimental"),
    "alpha"
  );
});

test("an asked-for sibling is not flagged", () => {
  assert.equal(
    unaskedSibling("stable vs alpha releases", "v27 alpha is experimental"),
    null
  );
});

// Sibling concepts decide whether two attribute spellings describe the same
// thing, which is failure F-010. These tests pin the two directions: reword
// inside a family, never across families.
import test from "node:test";
import assert from "node:assert/strict";
import {
  anchorAttribute,
  attributeKey,
  attributeTokens,
  claimKey,
  sameAttribute,
  subjectKey,
  unaskedSibling,
  SIBLING_CONCEPTS,
} from "../src/concepts.js";

test("anchoring swaps a sibling for the wording the question used", () => {
  assert.equal(
    anchorAttribute("latest LTS release", "What is the latest stable release?"),
    "latest stable release"
  );
  assert.equal(
    anchorAttribute("stable channel", "Is there a current channel?"),
    "current channel"
  );
});

test("anchoring leaves the attribute alone without a question or a sibling", () => {
  assert.equal(anchorAttribute("latest LTS release"), "latest LTS release");
  assert.equal(
    anchorAttribute("latest LTS release", "How much storage is free?"),
    "latest LTS release"
  );
});

test("anchoring never crosses families", () => {
  // "free tier" is not a sibling of "stable", so the question must not rewrite it.
  assert.equal(
    anchorAttribute("free tier", "What is the latest stable release?"),
    "free tier"
  );
});

test("anchoring a tier replaces the word, not the phrase twice", () => {
  assert.equal(
    anchorAttribute("free tier storage", "What does the paid plan include?"),
    "paid tier storage"
  );
  assert.equal(
    anchorAttribute("pro plan", "What does the free plan include?"),
    "free plan"
  );
});

test("the prompt vocabulary names every family once", () => {
  assert.match(SIBLING_CONCEPTS, /"stable"\/"LTS"\/"current"/);
  assert.match(SIBLING_CONCEPTS, /"alpha"\/"beta"/);
});

test("tokenizing an attribute ignores punctuation and case", () => {
  assert.deepEqual(attributeTokens("Latest Stable, release!"), [
    "latest",
    "stable",
    "release",
  ]);
});

test("the same attribute in different words still matches", () => {
  assert.equal(sameAttribute("latest stable release", "stable release"), true);
  assert.equal(sameAttribute("price", "price per month"), true);
});

test("contradictory siblings do not match", () => {
  assert.equal(sameAttribute("latest stable release", "latest LTS release"), false);
  assert.equal(sameAttribute("free tier", "paid tier"), false);
  assert.equal(sameAttribute("alpha release", "beta release"), false);
});

test("an empty attribute matches nothing", () => {
  assert.equal(sameAttribute("", "price"), false);
  assert.equal(sameAttribute("price", "  "), false);
});

// Claim identity keys (S12/F6): one deterministic normalisation for subject
// and attribute — case, punctuation and whitespace variants are the same
// claim; genuinely different attributes and sibling concepts stay distinct
// (no semantic alias merging/guessing).

test("subject key ignores case, extra whitespace and trailing punctuation", () => {
  assert.equal(
    subjectKey("Postgres hosting"),
    subjectKey("POSTGRES  HOSTING.")
  );
  assert.equal(subjectKey("Node.js"), subjectKey("node js"));
  assert.equal(subjectKey("  Neon free tier  "), subjectKey("neon free tier"));
});

test("attribute key is a token set: word order and repeats do not matter", () => {
  assert.equal(attributeKey("storage quota"), attributeKey("Quota Storage"));
  assert.equal(attributeKey("price price"), attributeKey("price"));
  assert.equal(attributeKey("Latest Stable, release!"), attributeKey("stable release latest"));
});

test("claim key keeps genuinely different attributes and siblings distinct", () => {
  assert.notEqual(
    claimKey("Neon free tier", "storage"),
    claimKey("Neon free tier", "price")
  );
  // No guessing: "stable" and "LTS" are different tokens and stay different
  // keys. They converge only via anchorAttribute at extraction, when the
  // question supplies the wording.
  assert.notEqual(
    claimKey("Node.js", "latest stable release"),
    claimKey("Node.js", "latest LTS release")
  );
  assert.notEqual(
    claimKey("Node.js", "latest stable release"),
    claimKey("Node.js", "latest alpha release")
  );
  assert.notEqual(subjectKey("Postgres hosting"), subjectKey("Neon hosting"));
});

test("anchoring before keying converges LTS under a stable question", () => {
  const anchored = anchorAttribute(
    "latest LTS release",
    "What is the latest stable release?"
  );
  assert.equal(
    claimKey("Node.js", anchored),
    claimKey("Node.js", "latest stable release")
  );
});

test("text with no word tokens keeps a distinct fallback key", () => {
  assert.notEqual(subjectKey("+++"), subjectKey("---"));
  assert.equal(subjectKey("+++"), subjectKey("  +++  "));
});
