import test from "node:test";
import assert from "node:assert/strict";
import { createSourceResolver } from "../src/retrieved.js";

const tracked = {
  title: "Pricing",
  url: "https://www.supabase.com/pricing?ref=scrimba.com",
  content: "snippet text",
};

test("canonical variants resolve to the tracked URL verbatim", () => {
  const resolver = createSourceResolver([tracked]);
  // The clean URL the answer cites, and tracked/scheme/.md variants of it,
  // all name the page search actually returned.
  assert.equal(resolver.resolve("https://supabase.com/pricing"), tracked.url);
  assert.equal(
    resolver.resolve("https://supabase.com/pricing?ref=other.example"),
    tracked.url
  );
  assert.equal(resolver.resolve("http://www.supabase.com/pricing"), tracked.url);
  assert.equal(resolver.resolve("https://supabase.com/pricing.md"), tracked.url);
  assert.equal(resolver.resolve("https://supabase.com/pricing#compare"), tracked.url);
  assert.equal(resolver.resolve("https://supabase.com/pricing/"), tracked.url);
});

test("a URL whose page was not retrieved resolves to null", () => {
  const resolver = createSourceResolver([tracked]);
  assert.equal(resolver.resolve("https://neon.com/pricing"), null);
  assert.equal(resolver.sourceFor("https://neon.com/pricing"), null);
  assert.equal(resolver.resolve(null), null);
  assert.equal(resolver.resolve(undefined), null);
  assert.equal(resolver.resolve(""), null);
});

test("duplicate canonical pages resolve to the first tracked source", () => {
  const first = { title: "First", url: "https://www.example.com/page?ref=first" };
  const second = { title: "Second", url: "http://example.com/page.md" };
  const resolver = createSourceResolver([first, second]);
  assert.equal(resolver.resolve("https://example.com/page"), first.url);
  assert.equal(resolver.sourceFor("https://example.com/page"), first);
});

test("sourceFor returns the tracked source object, not a copy of its URL", () => {
  const resolver = createSourceResolver([tracked]);
  assert.equal(resolver.sourceFor("http://supabase.com/pricing.md"), tracked);
});

test("textFor carries the snippet + fetched-page union for a source", () => {
  const enriched = {
    title: "Pricing",
    url: "https://www.supabase.com/pricing?ref=scrimba.com",
    content: "snippet text",
    pageText: "fetched page text",
  };
  const resolver = createSourceResolver([enriched]);
  assert.equal(
    resolver.textFor("https://supabase.com/pricing"),
    "snippet text\nfetched page text"
  );
  // A canonical variant names the same page's evidence.
  assert.equal(
    resolver.textFor("http://supabase.com/pricing.md"),
    "snippet text\nfetched page text"
  );
});

test("textFor is the snippet alone when no page was fetched", () => {
  const resolver = createSourceResolver([tracked]);
  assert.equal(resolver.textFor(tracked.url), "snippet text");
});

test("textFor is null for a page that was not retrieved", () => {
  const resolver = createSourceResolver([tracked]);
  assert.equal(resolver.textFor("https://neon.com/pricing"), null);
  assert.equal(resolver.textFor(null), null);
  assert.equal(resolver.textFor(undefined), null);
});

test("textFor unions evidence across tracked variants of one page", () => {
  const first = {
    title: "First",
    url: "https://www.example.com/page?ref=first",
    content: "first snippet",
    pageText: "first page",
  };
  const second = {
    title: "Second",
    url: "http://example.com/page.md",
    content: "second snippet",
    pageText: null,
  };
  const resolver = createSourceResolver([first, second]);
  // sourceFor still resolves identity to the first tracked source; the
  // evidence for the page is the union of every tracked variant's text.
  assert.equal(resolver.sourceFor("https://example.com/page"), first);
  assert.equal(
    resolver.textFor("https://example.com/page"),
    "first snippet\nfirst page\nsecond snippet"
  );
});

test("hasExactUrl is string-exact, unlike canonical resolution", () => {
  const resolver = createSourceResolver([tracked]);
  assert.equal(resolver.hasExactUrl(tracked.url), true);
  // Same page, different string: resolvable canonically, but not exact. The
  // critic keeps an exact URL as reported and only rewrites variants.
  assert.equal(resolver.hasExactUrl("https://supabase.com/pricing"), false);
  assert.equal(resolver.hasExactUrl("https://neon.com/pricing"), false);
});
