// Sibling concepts: the same idea at different values. A source that says "LTS"
// where the question said "stable" describes a different attribute, and trading
// one for the other is failure F-010. Extraction anchoring, ledger keying, the
// re-check guard and the extraction prompt all need that vocabulary, so it is
// defined once, here.

type Concept = { word: string; pattern: RegExp };

const FAMILIES: Concept[][] = [
  [
    { word: "stable", pattern: /\bstable\b/i },
    { word: "LTS", pattern: /\blts\b|long[- ]term support/i },
    { word: "current", pattern: /\bcurrent\b/i },
  ],
  [
    { word: "alpha", pattern: /\balpha\b/i },
    { word: "beta", pattern: /\bbeta\b/i },
  ],
  [
    { word: "free", pattern: /\bfree\b/i },
    { word: "paid", pattern: /\bpaid\b|\bpro\b|\bpremium\b/i },
  ],
];

/** Families as prose, for prompts that must state the same rule in words. */
export const SIBLING_CONCEPTS = FAMILIES.map((family) =>
  family.map((concept) => `"${concept.word}"`).join("/")
).join("; ");

/**
 * Anchor an attribute to the wording of the question. A sibling the source
 * prefers ("LTS") is replaced by the sibling the question used ("stable"),
 * but only within the same family: "free tier" is never rewritten to "stable".
 */
export function anchorAttribute(attribute: string, question?: string): string {
  if (!question) return attribute;

  let anchored = attribute;
  for (const family of FAMILIES) {
    const used = family.find((concept) => concept.pattern.test(anchored));
    const asked = family.find((concept) => concept.pattern.test(question));
    if (!used || !asked || used.word === asked.word) continue;
    anchored = anchored.replace(used.pattern, asked.word);
  }
  return anchored;
}

/** Lowercased word tokens, for comparing attribute spellings. */
export function attributeTokens(attribute: string): string[] {
  return (
    attribute
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .match(/[a-z0-9]+/g) ?? []
  );
}

/**
 * Claim identity (S12, audit F6): ONE deterministic normalisation for the
 * subject and the attribute of a ledger claim, built on `attributeTokens`
 * above so extraction, ledger keying and re-check enforcement share a single
 * tokenisation. Deterministic only — no semantic alias merging or guessing:
 * "nodejs" never becomes "node js", and "stable" never becomes "LTS" here.
 *
 * Rules:
 *  - case-insensitive (tokens are lowercased);
 *  - every run of characters outside [a-z0-9] is a separator, so trailing
 *    punctuation, hyphens ("long-term") and extra whitespace vanish, and
 *    "Node.js" keys identically to "node js";
 *  - word order and repetition do not matter: the key is the sorted set of
 *    tokens, the same set semantics `sameAttribute` compares with;
 *  - text with no ASCII word tokens (punctuation-only, or non-ASCII text the
 *    tokenizer cannot see) falls back to trimmed, whitespace-collapsed
 *    lowercase, so distinct texts do not all collapse to "".
 *
 * How the identity notions converge:
 *  - Extraction anchoring runs first: `anchorAttribute` rewrites a sibling
 *    the source prefers to the sibling the question used ("latest LTS
 *    release" under a "stable" question becomes "latest stable release"),
 *    so the anchored attribute keys identically to one recorded with the
 *    question's wording. Without a question there is no anchoring and
 *    "stable"/"LTS" stay distinct keys — exactly what `sameAttribute`'s
 *    contradiction check requires. Sibling tokens are never merged by the
 *    key itself.
 *  - Ledger keying is exact equality on this key (persisted as v4 key
 *    columns in db.ts): a re-recording under a variant spelling finds the
 *    same open claim and supersedes it instead of opening a parallel one.
 *  - `sameAttribute` (re-check enforcement) is deliberately looser in ONE
 *    respect: subset matching. A source describing "stable release" still
 *    verifies a recorded "latest stable release", because the recorded
 *    wording is more specific, not different. Subset inclusion is not an
 *    equivalence relation, so it cannot serve as a stored key — the key
 *    demands the exact normalised token set. Both rules share the
 *    tokenisation and the sibling-contradiction test, so the only remaining
 *    difference is that deliberate subset tolerance at enforcement time.
 */
export function identityKey(text: string): string {
  const tokens = attributeTokens(text);
  if (tokens.length === 0) {
    return text.trim().toLowerCase().replace(/\s+/g, " ");
  }
  return [...new Set(tokens)].sort().join(" ");
}

/** Normalised identity of a claim subject. */
export function subjectKey(subject: string): string {
  return identityKey(subject);
}

/** Normalised identity of a claim attribute. */
export function attributeKey(attribute: string): string {
  return identityKey(attribute);
}

/** The ledger identity of one claim: normalised subject + attribute. */
export function claimKey(subject: string, attribute: string): string {
  return `${subjectKey(subject)}|${attributeKey(attribute)}`;
}

function contradicts(a: string, b: string): boolean {
  return FAMILIES.some((family) => {
    const inA = family.find((concept) => concept.pattern.test(a));
    const inB = family.find((concept) => concept.pattern.test(b));
    return inA !== undefined && inB !== undefined && inA.word !== inB.word;
  });
}

// Scope works on normalized concept ids. "stable" and "LTS" map to the same id
// because they name the same requested channel; "alpha" is a different id, so
// volunteering it when the user asked for stable is a scope breach.
const SCOPE_CONCEPTS: Array<{ id: string; patterns: RegExp[] }> = [
  { id: "stable", patterns: [/\bstable\b/i, /\blts\b/i, /long[- ]term support/i] },
  { id: "current", patterns: [/\bcurrent\b/i] },
  { id: "alpha", patterns: [/\balpha\b/i] },
  { id: "beta", patterns: [/\bbeta\b/i] },
  { id: "preview", patterns: [/\bpreview\b/i] },
  { id: "free", patterns: [/\bfree\b/i] },
  { id: "paid", patterns: [/\bpaid\b|\bpro\b|\bpremium\b/i] },
];

function scopeConcepts(text: string): string[] {
  return SCOPE_CONCEPTS.filter((c) =>
    c.patterns.some((pattern) => pattern.test(text))
  ).map((c) => c.id);
}

/** A concept present in `text` but absent from `question`, if any. */
export function unaskedSibling(question: string, text: string): string | null {
  const asked = new Set(scopeConcepts(question));
  if (asked.size === 0) return null;
  return scopeConcepts(text).find((id) => !asked.has(id)) ?? null;
}

/**
 * Whether two spellings name the same attribute: one's words are all in the
 * other, and neither names a sibling concept the other contradicts.
 */
export function sameAttribute(recorded: string, observed: string): boolean {
  if (contradicts(recorded, observed)) return false;

  const a = attributeTokens(recorded);
  const b = attributeTokens(observed);
  if (a.length === 0 || b.length === 0) return false;

  const [small, big] = a.length <= b.length ? [a, b] : [b, a];
  const bigSet = new Set(big);
  return small.every((token) => bigSet.has(token));
}
