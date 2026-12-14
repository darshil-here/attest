// Scope enforcement in code, not in a prompt that the model may ignore. F-005
// was a rule the model followed intermittently; this makes it deterministic.
import { unaskedSibling } from "./concepts.js";
import {
  mapSegments,
  splitSegments,
  type Segment,
} from "./segments.js";

export type ScopeResult = { answer: string; removed: string[] };

// A semicolon joins two independent statements. Treating it as a clause
// boundary matters when one clause answers the question and the next volunteers
// an adjacent release: the live scope-001 answer named both the LTS line and an
// alpha in one sentence, and sentence-level removal deleted the answer.
//
// Segments come from segments.ts: clause segments carry their "; " separator,
// lines are grouped by lineIndex, and survivors keep their original
// separators. A no-op therefore returns the answer byte-identical instead of
// a re-joined, collapsed, trimmed rebuild.
export function guardScope(question: string, answer: string): ScopeResult {
  const options = { clauses: true, newlineBoundary: true } as const;
  const { segments } = splitSegments(answer, options);

  // Group flat clause segments back into the sentences the policy works on:
  // a new sentence starts after sentence/newline punctuation or on a new line.
  const groups: Array<{ segments: Segment[]; indices: number[] }> = [];
  segments.forEach((segment, index) => {
    const previous = groups[groups.length - 1];
    const previousSegment = previous?.segments[previous.segments.length - 1];
    if (
      !previous ||
      segment.lineIndex !== previousSegment.lineIndex ||
      previousSegment.boundaryAfter === "sentence" ||
      previousSegment.boundaryAfter === "newline"
    ) {
      groups.push({ segments: [segment], indices: [index] });
    } else {
      previous.segments.push(segment);
      previous.indices.push(index);
    }
  });

  const sentenceText = (group: (typeof groups)[number]): string =>
    group.segments
      .map((segment, i) => (i === 0 ? segment.text : segment.separator + segment.text))
      .join("");

  const sentencesPerLine = new Map<number, number>();
  for (const group of groups) {
    if (group.segments.some((segment) => segment.text.trim() !== "")) {
      const line = group.segments[0].lineIndex;
      sentencesPerLine.set(line, (sentencesPerLine.get(line) ?? 0) + 1);
    }
  }

  const removed: string[] = [];
  const decisions = new Map<number, string | null>();

  for (const group of groups) {
    const clauses = group.indices.filter(
      (index) => segments[index].text.trim() !== ""
    );
    if (clauses.length === 0) continue;

    if (clauses.length > 1) {
      const keptClauses = clauses.filter(
        (index) => unaskedSibling(question, segments[index].text) === null
      );
      if (keptClauses.length === 0) {
        // A line can lose every sentence (a bullet whose only claim was
        // scope). Dropping the segments drops their separators too, so the
        // line structure collapses cleanly instead of leaving a blank line.
        removed.push(sentenceText(group));
        for (const index of group.indices) decisions.set(index, null);
        continue;
      }
      for (const index of clauses) {
        if (!keptClauses.includes(index)) {
          removed.push(segments[index].text);
          decisions.set(index, null);
        }
      }
      continue;
    }

    const [index] = clauses;
    const part = segments[index].text;
    const sibling = unaskedSibling(question, part);
    const partsInLine = sentencesPerLine.get(segments[index].lineIndex) ?? 0;
    if (sibling && partsInLine > 1) {
      removed.push(part);
      for (const groupIndex of group.indices) decisions.set(groupIndex, null);
    }
  }

  const { answer: mapped, changed } = mapSegments(
    answer,
    options,
    (_segment, index) => decisions.get(index)
  );

  if (!changed) return { answer, removed: [] };
  // Never return an empty answer: if removal would empty the text, the
  // removals are discarded exactly as before.
  if (mapped.trim() === "") return { answer, removed: [] };
  return { answer: mapped, removed };
}
