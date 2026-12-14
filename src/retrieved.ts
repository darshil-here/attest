// retrieved.ts
//
// The set of pages actually retrieved for a turn, indexed by page identity
// (canonical URL — see url.ts). Callers hand this resolver a URL a model
// reported and get back the tracked source, or null when that page was never
// retrieved: a URL nobody fetched is not evidence, so claims extraction, the
// critic and the re-check all drop it rather than carry a citation to a page
// they never read (F1/S7a).
//
// It also carries each page's evidence text (S7b/F1+F7): the union of the
// search snippet (`content`) and the fetched page (`pageText`) for that
// page, exposed as `textFor(url)`. That union is the text every downstream
// grader — grounding critic, calibration, ledger extraction and re-check —
// must verify against, so a fact stated only on a fetched page is visible
// to all of them, not just the critic. This module is the one place that
// builds the canonical-URL → evidence-text association; callers ask for
// text by reported URL instead of hand-building their own maps.
//
// Pure: no network, no search adapter. search.ts is the Tavily seam; this is
// the identity policy over whatever it returned, shared by the modules that
// grade citations against the retrieved set.
//
// Duplicate canonical pages: the first tracked source wins for identity
// (`resolve`/`sourceFor`). Evidence text accumulates across tracked variants
// of the same page instead: a later variant's snippet or fetched page is
// still text search actually retrieved for that page (the union the critic
// previously hand-built), so `textFor` returns every variant's evidence
// joined in tracked order. A later variant never replaces the source a
// citation resolves against, but its text is not discarded as evidence.
import { canonicalUrl } from "./url.js";

/**
 * The evidence a retrieved source carries: a snippet and, when the page was
 * fetched, its page text. Both are optional at this seam because not every
 * caller retrieves the same shape (a Sources list knows only title + URL).
 */
export type EvidenceBearingSource = {
  url: string;
  content?: string;
  pageText?: string | null;
};

function evidenceParts(source: EvidenceBearingSource): string[] {
  const parts: string[] = [];
  if (typeof source.content === "string" && source.content.trim() !== "") {
    parts.push(source.content);
  }
  if (typeof source.pageText === "string" && source.pageText.trim() !== "") {
    parts.push(source.pageText);
  }
  return parts;
}

/** Canonical resolution over one retrieved set. See the module docstring. */
export type SourceResolver<S extends { url: string }> = {
  /** The tracked URL for a reported URL, or null if its page was not retrieved. */
  resolve: (reportedUrl: string | null | undefined) => string | null;
  /** The tracked source for a reported URL, or null if its page was not retrieved. */
  sourceFor: (reportedUrl: string | null | undefined) => S | null;
  /** True only when the URL is exactly a tracked URL, string for string. */
  hasExactUrl: (url: string) => boolean;
  /**
   * The evidence text for a reported URL's page — snippet + fetched page,
   * unioned across tracked variants of that page — or null if its page was
   * not retrieved. An empty string means the page was retrieved but carries
   * no text at this seam.
   */
  textFor: (reportedUrl: string | null | undefined) => string | null;
};

export function createSourceResolver<S extends EvidenceBearingSource>(
  sources: Iterable<S>
): SourceResolver<S> {
  const byPage = new Map<string, S>();
  const textByPage = new Map<string, string[]>();
  const exactUrls = new Set<string>();
  for (const source of sources) {
    exactUrls.add(source.url);
    const page = canonicalUrl(source.url);
    if (!byPage.has(page)) byPage.set(page, source);
    const parts = evidenceParts(source);
    if (parts.length > 0) {
      const existing = textByPage.get(page);
      if (existing) existing.push(...parts);
      else textByPage.set(page, [...parts]);
    } else if (!textByPage.has(page)) {
      // Retrieved, but no evidence text at this seam: textFor reports ""
      // rather than null so callers can tell "no such page" from "no text".
      textByPage.set(page, []);
    }
  }

  const sourceFor = (reportedUrl: string | null | undefined): S | null =>
    reportedUrl ? (byPage.get(canonicalUrl(reportedUrl)) ?? null) : null;

  const textFor = (reportedUrl: string | null | undefined): string | null => {
    if (!reportedUrl) return null;
    const parts = textByPage.get(canonicalUrl(reportedUrl));
    return parts === undefined ? null : parts.join("\n");
  };

  return {
    resolve: (reportedUrl) => sourceFor(reportedUrl)?.url ?? null,
    sourceFor,
    hasExactUrl: (url) => exactUrls.has(url),
    textFor,
  };
}
