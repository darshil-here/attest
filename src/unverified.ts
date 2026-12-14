// unverified.ts
//
// "Not found" is not "unchanged". A re-check diff can show a recorded value
// next to a fresh search that never confirmed it; the model then quotes the
// old value as if it were current. F-011 (the live brief-3 failure) was exactly
// that, so the rule is enforced after the answer instead of trusted to a prompt.
// Same contract as scope.ts and calibration.ts: pure, best-effort, traced.
import { clip } from "./text.js";
import { mapSegments } from "./segments.js";

export type UnverifiedClaim = {
  subject: string;
  attribute: string;
  value: string;
  localDate: string;
};

export type UnverifiedResult = { answer: string; rewritten: string[] };

// Sentence cuts come from segments.ts; separators are preserved on rewrite.

// Two patterns decide whether a sentence needs rewriting:
//   HEDGE    — already honest, leave it alone;
//   CURRENT  — presents the value as the present state, rewrite it.
// A sentence that merely mentions the value in the past ("you asked … and I
// recommended Neon") is honest and must survive — the brief-2 regression came
// from rewriting exactly that sentence. A sentence that says "recorded" and
// then "still the current price" is caught by CURRENT, not spared by "recorded".
const HEDGE =
  /\b(?:could(?:n't| not)|can(?:'t|not)|unable|no (?:fresh )?(?:source|data)|not found|unverif(?:ied|iable)|don't know|do not know|unknown|(?:did|do|does) not (?:find|confirm)|didn't (?:find|confirm))\b/i;
const CURRENT =
  /\b(?:current(?:ly)?|still|now|today|nowadays|latest|unchanged|remains?|continues?|as of|at present|to this day|present(?:ly)?)\b/i;

function rewriteValue(claim: UnverifiedClaim): string {
  return (
    `I could not verify a current value for ${clip(claim.subject, 200)}'s ` +
    `${clip(claim.attribute, 200)} from fresh sources; ` +
    `${clip(claim.value, 300)} was recorded on ${claim.localDate} ` +
    `but is not confirmed as current.`
  );
}

/**
 * Replace any sentence that presents an unverified recorded value as the
 * current value with an explicit "could not verify" statement. A sentence that
 * hedges, or that merely mentions the value in the past, is left intact; the
 * rewrite keeps the recorded value and its observed date. Returns the answer
 * untouched when there is nothing to do.
 */
export function guardUnverified(
  answer: string,
  unverified: UnverifiedClaim[]
): UnverifiedResult {
  const checkable = unverified.filter((claim) => claim.value.trim() !== "");
  if (checkable.length === 0) return { answer, rewritten: [] };

  const rewritten: string[] = [];
  const { answer: mapped, changed } = mapSegments(answer, {}, (segment) => {
    const part = segment.text;
    const lower = part.toLowerCase();
    const hit = checkable.find((claim) =>
      lower.includes(claim.value.toLowerCase())
    );
    if (!hit || HEDGE.test(part) || !CURRENT.test(part)) return undefined;
    rewritten.push(part);
    return rewriteValue(hit);
  });

  if (!changed) return { answer, rewritten: [] };
  return { answer: mapped, rewritten };
}
