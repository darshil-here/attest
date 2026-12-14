// retrieved.ts
//
// The set of pages actually retrieved for a turn, indexed by page identity
// (canonical URL — see url.ts). Callers hand this resolver a URL a model
// reported and get back the tracked source, or null when that page was never
// retrieved: a URL nobody fetched is not evidence, so claims extraction, the
// critic and the re-check all drop it rather than carry a citation to a page
// they never read (F1/S7a).
//
// Pure: no network, no search adapter. search.ts is the Tavily seam; this is
// the identity policy over whatever it returned, shared by the modules that
// grade citations against the retrieved set.
//
// Duplicate canonical pages: the first tracked source wins. That is the
// dedupe rule the rest of the pipeline already uses (the Turn keeps the first
// variant of a page and drops later ones, as does page selection in
// pages.ts), so a later tracked variant never replaces the source a citation
// resolves against.
//
// S7b seam: the resolver is generic over the source shape and retains the
// tracked source objects (sourceFor), not just their URLs. A follow-up can
// widen it to carry each page's evidence text (snippet + fetched page) and
// expose it alongside resolve/sourceFor/hasExactUrl without breaking these
// callers.
import { canonicalUrl } from "./url.js";

/** Canonical resolution over one retrieved set. See the module docstring. */
export type SourceResolver<S extends { url: string }> = {
  /** The tracked URL for a reported URL, or null if its page was not retrieved. */
  resolve: (reportedUrl: string | null | undefined) => string | null;
  /** The tracked source for a reported URL, or null if its page was not retrieved. */
  sourceFor: (reportedUrl: string | null | undefined) => S | null;
  /** True only when the URL is exactly a tracked URL, string for string. */
  hasExactUrl: (url: string) => boolean;
};

export function createSourceResolver<S extends { url: string }>(
  sources: Iterable<S>
): SourceResolver<S> {
  const byPage = new Map<string, S>();
  const exactUrls = new Set<string>();
  for (const source of sources) {
    exactUrls.add(source.url);
    const page = canonicalUrl(source.url);
    if (!byPage.has(page)) byPage.set(page, source);
  }

  const sourceFor = (reportedUrl: string | null | undefined): S | null =>
    reportedUrl ? (byPage.get(canonicalUrl(reportedUrl)) ?? null) : null;

  return {
    resolve: (reportedUrl) => sourceFor(reportedUrl)?.url ?? null,
    sourceFor,
    hasExactUrl: (url) => exactUrls.has(url),
  };
}
