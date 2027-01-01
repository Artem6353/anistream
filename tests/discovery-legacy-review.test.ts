import { describe, expect, it } from "vitest";
import {
  buildLegacyAniListReview,
  parseLegacyAniListKey,
  parseTypedAniListKey,
  proposedTypedAniListKey,
} from "../scripts/discovery/legacy-anilist-review.mjs";

const legacyAnime = {
  id: "11111111-1111-4111-8111-111111111111",
  canonical_key: "anilist:20",
  media_type: "anime",
  part_kind: "main",
  title_primary: "Naruto",
  title_original: "NARUTO",
  source_url: "https://anilist.co/anime/20",
  metadata_status: "needs_review",
  publication_review_status: "pending_review",
  first_seen_at: "2026-12-30 23:24:55+00",
  external_ids: null,
  dedup_review: null,
};

const legacyManga = {
  ...legacyAnime,
  id: "22222222-2222-4222-8222-222222222222",
  canonical_key: "anilist:300",
  media_type: "manga",
  title_primary: "Some Manga",
};

const legacyUnknown = {
  ...legacyAnime,
  id: "33333333-3333-4333-8333-333333333333",
  canonical_key: "anilist:400",
  media_type: "novel",
  title_primary: "Some Novel",
};

// Same title as legacyAnime but a DIFFERENT AniList id: must never be treated
// as evidence of identity.
const typedSameTitleOtherId = {
  id: "44444444-4444-4444-8444-444444444444",
  canonical_key: "anilist:anime:999",
  media_type: "anime",
  title_primary: "Naruto",
};

// Typed work for the SAME AniList id as legacyManga: real identity conflict.
const typedDuplicate = {
  id: "55555555-5555-4555-8555-555555555555",
  canonical_key: "anilist:manga:300",
  media_type: "manga",
  title_primary: "Some Manga",
};

const wikidataWork = {
  id: "66666666-6666-4666-8666-666666666666",
  canonical_key: "wikidata:Q12345",
  media_type: "anime",
  title_primary: "Naruto",
};

const snapshot = {
  works: [legacyAnime, legacyManga, legacyUnknown, typedSameTitleOtherId, typedDuplicate, wikidataWork],
  catalog: [
    { anilist_id: 20, slug: "naruto", title_ru: "Наруто", year: 2002, format: "tv", status: "finished" },
    { anilist_id: 21, slug: "one-piece", title_ru: "Ван-Пис (1999)", year: 1999, format: "tv", status: "ongoing" },
  ],
};

describe("legacy AniList key parsing", () => {
  it("recognises legacy anilist:<id> keys only", () => {
    expect(parseLegacyAniListKey("anilist:20")).toEqual({ id: 20 });
    expect(parseLegacyAniListKey("anilist:anime:20")).toBeNull();
    expect(parseLegacyAniListKey("anilist:0")).toBeNull();
    expect(parseLegacyAniListKey("anilist:abc")).toBeNull();
    expect(parseLegacyAniListKey(null)).toBeNull();
  });

  it("recognises typed anilist:<family>:<id> keys only", () => {
    expect(parseTypedAniListKey("anilist:anime:20")).toEqual({ family: "anime", id: 20 });
    expect(parseTypedAniListKey("anilist:manga:300")).toEqual({ family: "manga", id: 300 });
    expect(parseTypedAniListKey("anilist:20")).toBeNull();
    expect(parseTypedAniListKey("anilist:novel:1")).toBeNull();
  });

  it("proposes a typed key from media_type only, never from the title", () => {
    expect(proposedTypedAniListKey(legacyAnime)).toBe("anilist:anime:20");
    expect(proposedTypedAniListKey(legacyManga)).toBe("anilist:manga:300");
    expect(proposedTypedAniListKey(legacyUnknown)).toBeNull();
  });
});

describe("legacy AniList manual review plan", () => {
  const plan = buildLegacyAniListReview(snapshot);

  it("is explicitly read-only and never auto-merges", () => {
    expect(plan.readOnly).toBe(true);
    expect(plan.appliesWrites).toBe(false);
    for (const item of plan.items) {
      expect(item.auto_merge).toBe(false);
      expect(item.requires_backup).toBe(true);
      expect(item.requires_owner_approval).toBe(true);
    }
  });

  it("classifies every legacy work and counts typed/other works separately", () => {
    expect(plan.worksScanned).toBe(6);
    expect(plan.items.map((item) => item.current_key)).toEqual(["anilist:20", "anilist:300", "anilist:400"]);
    expect(plan.counts.legacyAniList).toBe(3);
    expect(plan.counts.typedAniList).toBe(2);
    expect(plan.counts.byFamily).toEqual({ anime: 1, manga: 1, unknown: 1 });
  });

  it("proposes manual re-key for works without a typed duplicate", () => {
    const naruto = plan.items.find((item) => item.anilist_id === 20)!;
    expect(naruto.action).toBe("manual-rekey-review");
    expect(naruto.proposed).toEqual({ canonical_key: "anilist:anime:20" });
    expect(naruto.duplicate_of_typed_work).toBeNull();
    expect(naruto.rollback).toContain("anilist:20");
  });

  it("flags a typed duplicate with the same family and id as manual-merge-review", () => {
    const manga = plan.items.find((item) => item.anilist_id === 300)!;
    expect(manga.action).toBe("manual-merge-review");
    expect(manga.duplicate_of_typed_work).toEqual({
      id: typedDuplicate.id,
      canonical_key: "anilist:manga:300",
      title_primary: "Some Manga",
    });
    expect(manga.proposed).toBeNull();
  });

  it("never treats a matching title with a different id as a duplicate", () => {
    const naruto = plan.items.find((item) => item.anilist_id === 20)!;
    expect(naruto.duplicate_of_typed_work).toBeNull();
    expect(naruto.action).not.toBe("manual-merge-review");
  });

  it("keeps the key when media_type is not anime/manga", () => {
    const novel = plan.items.find((item) => item.anilist_id === 400)!;
    expect(novel.action).toBe("manual-review");
    expect(novel.proposed_key).toBeNull();
    expect(novel.proposed).toBeNull();
  });

  it("links catalog rows by anilist_id and reports missing ones", () => {
    const naruto = plan.items.find((item) => item.anilist_id === 20)!;
    expect(naruto.catalog_match).toEqual({ slug: "naruto", title_ru: "Наруто", year: 2002, format: "tv", status: "finished" });
    const manga = plan.items.find((item) => item.anilist_id === 300)!;
    expect(manga.catalog_match).toBeNull();
    expect(plan.counts.catalogMatches).toBe(1);
    expect(plan.counts.catalogMissing).toBe(2);
  });

  it("reports missing external_ids and dedup_review flags honestly", () => {
    expect(plan.counts.withExternalIds).toBe(0);
    expect(plan.counts.withDedupReview).toBe(0);
    const withIds = buildLegacyAniListReview({
      works: [{ ...legacyAnime, external_ids: { anilist_anime: "20" }, dedup_review: { decision: "strong" } }],
      catalog: [],
    });
    expect(withIds.counts.withExternalIds).toBe(1);
    expect(withIds.counts.withDedupReview).toBe(1);
  });

  it("handles an empty snapshot", () => {
    const empty = buildLegacyAniListReview({});
    expect(empty.items).toEqual([]);
    expect(empty.counts.legacyAniList).toBe(0);
    expect(empty.readOnly).toBe(true);
  });
});