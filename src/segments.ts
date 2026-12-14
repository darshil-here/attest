// segments.ts
//
// The one lossless way to cut an answer text into sentence/clause pieces.
//
// Five guards used to split answers five different ways and re-join with a
// guessed separator (" ", "\n", collapse + trim). Re-joining destroyed
// paragraph breaks, tables and bullets whenever a single rewrite fired, and
// scope.ts re-joined even when nothing was removed. This module is the shared
// replacement: splitting records the exact separator before every segment and
// the kind of line it sits on, so segments join back to the original
// byte-for-byte. Each guard keeps its own policy (what counts as a violation,
// what a rewrite looks like) and decides per segment; this module owns only
// where the cuts are and how the survivors are stitched back together.
//
// A new module rather than text.ts: text.ts is one-line prompt helpers
// (flatten/clip), while segmentation is structural parsing with its own
// invariants (round-trip identity, separator-before-drop semantics).
//
// Drop semantics: a segment carries the separator that precedes it (the space
// after the previous sentence, "\n\n" between paragraphs, "; " after a
// clause). Dropping a segment drops its separator too, so survivors stitch
// together with the separator that originally preceded the following
// segment. Dropping a clause therefore removes its "; " rather than leaving
// a dangling semicolon, and dropping a whole paragraph removes exactly one
// paragraph break.

export type Boundary = "sentence" | "clause" | "newline" | "end";

export type LineKind =
  | "blank"
  | "table"
  | "heading"
  | "bullet"
  | "blockquote"
  | "prose";

export interface Segment {
  /** Segment text, excluding the separator before it. */
  text: string;
  /** The exact separator preceding this segment ("" for the first). */
  separator: string;
  /** What ended this segment in the original text. */
  boundaryAfter: Boundary;
  /** The kind of markdown line this segment starts on. */
  lineKind: LineKind;
  /** 0-based line index (count of "\n" before the segment). */
  lineIndex: number;
}

export interface SplitOptions {
  /** Cut after ";" + whitespace as well as after sentence punctuation. */
  clauses?: boolean;
  /** A newline run ends a segment even without terminal punctuation. */
  newlineBoundary?: boolean;
  /** "[.!?]**" (closing emphasis after the period) ends a sentence. */
  emphasis?: boolean;
}

export interface Segments {
  segments: Segment[];
  /** Exact text after the last segment (usually "" or trailing newlines). */
  trailing: string;
}

function lineKindOf(line: string): LineKind {
  if (line.trim() === "") return "blank";
  const text = line.trimStart();
  if (text.startsWith("|")) return "table";
  if (/^#{1,6}\s/.test(text)) return "heading";
  if (/^(?:[-*•]|\d+[.)])\s+/.test(text)) return "bullet";
  if (text.startsWith(">")) return "blockquote";
  return "prose";
}

export function splitSegments(text: string, options: SplitOptions = {}): Segments {
  const sentence = options.emphasis
    ? "(?<sentence>[.!?](?:\\*{0,2})?)\\s+"
    : "(?<sentence>[.!?])\\s+";
  const alternatives = [sentence];
  if (options.clauses) alternatives.push("(?<clause>;)[ \\t]+");
  if (options.newlineBoundary) alternatives.push("(?<newline>\\n+)");
  const boundary = new RegExp(alternatives.join("|"), "g");

  // Line starts, so each segment can report the line it sits on.
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") lineStarts.push(i + 1);
  }
  let lineCursor = 0;
  const lineAt = (offset: number): { index: number; kind: LineKind } => {
    while (
      lineCursor + 1 < lineStarts.length &&
      lineStarts[lineCursor + 1] <= offset
    ) {
      lineCursor++;
    }
    const start = lineStarts[lineCursor];
    const next = lineStarts[lineCursor + 1];
    const line = text.slice(start, (next ?? text.length + 1) - 1);
    return { index: lineCursor, kind: lineKindOf(line) };
  };

  const segments: Segment[] = [];
  let segStart = 0;
  let pendingSeparator = "";
  let trailing = "";

  const push = (segEnd: number, boundaryAfter: Boundary) => {
    const line = lineAt(segStart);
    segments.push({
      text: text.slice(segStart, segEnd),
      separator: pendingSeparator,
      boundaryAfter,
      lineKind: line.kind,
      lineIndex: line.index,
    });
  };

  for (const match of text.matchAll(boundary)) {
    const groups = match.groups ?? {};
    let segEnd: number;
    let kind: Boundary;
    if (groups.sentence !== undefined) {
      segEnd = match.index + groups.sentence.length;
      kind = "sentence";
    } else if (groups.clause !== undefined) {
      segEnd = match.index;
      kind = "clause";
    } else {
      segEnd = match.index;
      kind = "newline";
    }
    const sepEnd = match.index + match[0].length;
    const separatorText = text.slice(segEnd, sepEnd);
    if (segEnd > segStart) {
      push(segEnd, kind);
      pendingSeparator = separatorText;
    } else {
      // No text between two separators: fold both into the next segment's
      // separator so the join stays byte-exact.
      pendingSeparator += separatorText;
    }
    segStart = sepEnd;
  }

  if (text.length > segStart) {
    push(text.length, "end");
  } else {
    trailing = pendingSeparator;
  }

  return { segments, trailing };
}

/** Stitch segments back together. `joinSegments(splitSegments(x)) === x`. */
export function joinSegments(split: Segments): string {
  let out = "";
  for (const segment of split.segments) {
    out += segment.separator + segment.text;
  }
  return out + split.trailing;
}

/**
 * Map a decision over every segment: return a replacement string to rewrite
 * the segment, `null` to drop it (with its preceding separator), or
 * `undefined` to keep it. When nothing changes the original text is returned
 * byte-identical — callers can rely on that as their no-op contract.
 */
export function mapSegments(
  text: string,
  options: SplitOptions,
  decide: (
    segment: Segment,
    index: number,
    segments: Segment[]
  ) => string | null | undefined
): { answer: string; changed: boolean } {
  const split = splitSegments(text, options);
  let changed = false;
  const pieces: Array<string | null> = split.segments.map((segment, index) => {
    const decision = decide(segment, index, split.segments);
    if (decision === null) {
      changed = true;
      return null;
    }
    if (decision === undefined || decision === segment.text) return segment.text;
    changed = true;
    return decision;
  });
  if (!changed) return { answer: text, changed: false };
  let out = "";
  let emitted = false;
  let droppedBefore = false;
  split.segments.forEach((segment, index) => {
    const piece = pieces[index];
    if (piece === null) {
      droppedBefore = true;
      return;
    }
    // The first surviving segment must not inherit the separator that
    // followed a dropped opening segment ("; ", " " or "\n\n" would become
    // leading junk). When nothing before it was dropped, its separator is
    // the text's own leading separator and is preserved.
    out += (emitted || !droppedBefore ? segment.separator : "") + piece;
    emitted = true;
  });
  return { answer: out + split.trailing, changed: true };
}
