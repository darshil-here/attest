// Code-level page retrieval. Tavily /extract returns clean text for URLs we
// already have from /search, so grounding can grade a full page rather than a
// snippet without adding a scraping dependency.
import type { SearchResult } from "./search.js";
import { canonicalUrl } from "./url.js";

export type FetchedPage = { url: string; text: string | null };

const ENDPOINT = "https://api.tavily.com/extract";
export const DEFAULT_PER_DOMAIN = 2;
export const DEFAULT_MAX_PAGES = 6;

/** Dedupe by page (canonical URL), cap per hostname, then cap total. */
export function selectUrls(
  sources: SearchResult[],
  perDomain = DEFAULT_PER_DOMAIN,
  max = DEFAULT_MAX_PAGES
): string[] {
  const perHost = new Map<string, number>();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    const page = canonicalUrl(source.url);
    if (!source.url || seen.has(page)) continue;
    let host: string;
    try {
      host = new URL(source.url).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      continue;
    }
    const used = perHost.get(host) ?? 0;
    if (used >= perDomain) continue;
    seen.add(page);
    perHost.set(host, used + 1);
    out.push(source.url);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The page-fetch seam. Failure contract (S5/F4): page text is best-effort
 * enrichment, so ordinary failures — HTTP error, network error, malformed
 * body, and the per-call timeout — degrade to [] and grounding grades the
 * search snippets instead. The one exception is a caller abort, which
 * rejects with the signal's reason: nobody is waiting for the pages, and
 * swallowing it would let the Turn carry on past a Stop.
 */
export type FetchPagesFn = (
  urls: string[],
  signal?: AbortSignal
) => Promise<FetchedPage[]>;

export const DEFAULT_PAGE_FETCH_TIMEOUT_MS = 60_000;

/** Compose the caller's signal with this call's timeout at the adapter seam,
 * so one hung round-trip can neither outlive a Stop nor hang forever. */
function withTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function createFetch(
  apiKey: string,
  options: { timeoutMs?: number } = {}
): FetchPagesFn {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PAGE_FETCH_TIMEOUT_MS;
  return async (urls, signal) => {
    if (urls.length === 0) return [];
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ urls, chunks_per_source: 2 }),
        signal: withTimeout(signal, timeoutMs),
      });
      if (!response.ok) return [];
      const body = (await response.json()) as {
        results?: Array<{ url: string; raw_content?: string }>;
        failed_results?: Array<{ url: string }>;
      };
      return [
        ...(body.results ?? []).map((r) => ({
          url: r.url,
          text: r.raw_content ?? null,
        })),
        ...(body.failed_results ?? []).map((r) => ({ url: r.url, text: null })),
      ];
    } catch (err) {
      // Caller abort propagates (see the contract above); a timeout is an
      // ordinary fetch failure here and degrades to [] like the rest.
      if (signal?.aborted) throw signal.reason ?? err;
      return [];
    }
  };
}
