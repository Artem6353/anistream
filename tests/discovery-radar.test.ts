import { describe, expect, it } from "vitest";
import {
  allocateGroupLimits,
  buildWikidataQuery,
  fetchWikidataPage,
  parseQid,
  parseRetryAfter,
  parseWikidataBindings,
} from "../scripts/discovery/wikidata.mjs";

describe("AniNova Radar Wikidata adapter", () => {
  it("allocates the requested 200-500 candidate budget", () => {
    for (const limit of [200, 300, 500]) {
      const allocation = allocateGroupLimits(limit);
      expect(Object.values(allocation).reduce((sum, value) => sum + value, 0)).toBe(limit);
      expect(Object.values(allocation).every((value) => value > 0)).toBe(true);
    }
  });

  it("rejects out-of-range budgets", () => {
    expect(() => allocateGroupLimits(199)).toThrow(/200 to 500/);
    expect(() => allocateGroupLimits(501)).toThrow(/200 to 500/);
  });

  it("builds stable keyset-paginated queries", () => {
    const query = buildWikidataQuery({ group: "comics", afterQid: "Q100", limit: 50 });
    expect(query).toContain("wd:Q562214");
    expect(query).toContain("wd:Q137637896");
    expect(query).toContain("wd:Q754669");
    expect(query).toContain('STR(?item) > "http://www.wikidata.org/entity/Q100"');
    expect(query).toContain("LIMIT 50");
    expect(() => buildWikidataQuery({ group: "comics", limit: 101 })).toThrow();
    expect(() => buildWikidataQuery({ group: "invalid", limit: 50 })).toThrow();
    expect(() => buildWikidataQuery({ group: "comics", afterQid: "../Q1", limit: 50 })).toThrow();
  });

  it("builds WDQS-friendly queries: SAMPLE aggregate, direct P31, no heavy property paths", () => {
    // Live WDQS findings (2026-12-31): MIN(?sitelink*) triggers HTTP 500
    // StackOverflowError and wdt:P31/wdt:P279* drops the socket; the query must
    // stay on SAMPLE(?sitelink*) and a direct wdt:P31 ?class check.
    for (const group of ["anime", "comics", "novels"]) {
      const query = buildWikidataQuery({ group, limit: 50 });
      expect(query).toContain("SAMPLE(?sitelink");
      expect(query).not.toContain("MIN(?sitelink");
      expect(query).toContain("?item wdt:P31 ?class");
      expect(query).not.toContain("P279*");
      expect(query).not.toContain("wdt:P279");
    }
  });

  it("accepts only QIDs and Wikidata item URLs", () => {
    expect(parseQid("Q123")).toBe("Q123");
    expect(parseQid("http://www.wikidata.org/entity/Q123")).toBe("Q123");
    expect(parseQid("https://www.wikidata.org/wiki/Q456")).toBe("Q456");
    expect(parseQid("https://example.com/Q789")).toBeNull();
    expect(parseQid("Q0")).toBeNull();
    expect(parseQid("not-a-qid")).toBeNull();
  });

  it("normalizes multilingual candidate metadata and preserves unlabeled items for cursor advancement", () => {
    const candidates = parseWikidataBindings({ results: { bindings: [
      {
        item: { value: "http://www.wikidata.org/entity/Q12345" },
        mediaTypes: { value: "comic|manhwa" },
        ru: { value: "Русское название" },
        en: { value: "English title" },
        ja: { value: "日本語" },
        descriptionEn: { value: "A test description" },
        publishedAt: { value: "2020-01-02T00:00:00Z" },
      },
      {
        item: { value: "http://www.wikidata.org/entity/Q12345" },
        mediaType: { value: "manhwa" },
        ru: { value: "Русское название" },
        en: { value: "English title" },
      },
      {
        item: { value: "http://www.wikidata.org/entity/Q99999" },
        mediaTypes: { value: "comic|manga" },
      },
    ] } });

    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      qid: "Q12345",
      canonicalKey: "wikidata:Q12345",
      mediaType: "manhwa",
      titlePrimary: "Русское название",
      titleRu: "Русское название",
      titleEn: "English title",
      titleOriginal: "日本語",
      publishedAt: "2020-01-02",
    });
    expect(candidates[0].metadata.license).toBe("CC0");
    expect(candidates[0].metadata.usage_scope).toBe("metadata_only");
    expect(candidates[1].titlePrimary).toBeNull();
    expect(candidates[0].mediaType).toBe("manhwa");
  });

  it("fails closed on malformed SPARQL responses", () => {
    expect(() => parseWikidataBindings({})).toThrow(/invalid SPARQL JSON/);
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    expect(parseRetryAfter("5", 0)).toBe(5000);
    expect(parseRetryAfter("not-a-date", 0)).toBeNull();
    expect(parseRetryAfter("1970-01-01T00:00:10Z", 0)).toBe(10000);
  });

  it("counts each actual request and respects Retry-After before retrying", async () => {
    let calls = 0;
    const waits: number[] = [];
    const payload = {
      results: {
        bindings: [{
          item: { value: "http://www.wikidata.org/entity/Q123" },
          mediaTypes: { value: "anime" },
          en: { value: "Example anime" },
        }],
      },
    };
    const responses = [
      new Response("", { status: 429, headers: { "Retry-After": "2" } }),
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/sparql-results+json" },
      }),
    ];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return responses.shift() ?? new Response("", { status: 500 });
    };
    let requestCount = 0;
    const found = await fetchWikidataPage({
      query: "SELECT * WHERE {}",
      fetchImpl,
      sleep: async (ms: number) => { waits.push(ms); },
      onRequest: () => { requestCount += 1; },
      now: () => 0,
      deadlineMs: 10_000,
    });
    expect(calls).toBe(2);
    expect(requestCount).toBe(2);
    expect(waits).toEqual([2000]);
    expect(found[0].qid).toBe("Q123");
  });
  it("does not sleep past the run deadline when Retry-After is too long", async () => {
    let calls = 0;
    const waits: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response("", { status: 429, headers: { "Retry-After": "120" } });
    };
    await expect(fetchWikidataPage({
      query: "SELECT * WHERE {}",
      fetchImpl,
      sleep: async (ms: number) => { waits.push(ms); },
      now: () => 0,
      deadlineMs: 30_000,
    })).rejects.toThrow(/Retry-After would exceed the run deadline/);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

});
