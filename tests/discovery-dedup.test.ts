// AniNova Discovery — cross-source dedup and merge matrix (W4.D / W4.E / W4.F).
//
// Real public metadata fixtures (IDs, titles, format, dates) were fetched on
// 2026-12-31 from the AniList GraphQL API (page 1, perPage 5, POPULARITY_DESC,
// plus media(id_in: [124153, 100643])) and from the Wikidata Query Service
// (anime and comics groups, limit 3..8). Synthetic records are clearly marked
// as such (Q99... QIDs / 88... AniList ids) and exist only to exercise branch
// logic that the small live sample does not contain.
import { describe, expect, it } from "vitest";
import { normalizeAniListCandidate } from "../scripts/discovery/anilist.mjs";
import {
  buildMergePatch,
  deduplicateCandidates,
  deriveIdentities,
  findDuplicate,
  formatKind,
  identityList,
  identityType,
  matchDecision,
  mediaFamily,
  mergeCandidateWithWork,
  nativeIdentityType,
  normalizeTitle,
  stableStringify,
  titleSimilarity,
  titlesOf,
} from "../scripts/discovery/dedup.mjs";

const FETCHED_AT = "2026-12-31T00:00:00.000Z";
const OBSERVED_AT = "2026-12-31T01:00:00.000Z";

function anilist(raw: Record<string, unknown>, mediaType = "anime") {
  const candidate = normalizeAniListCandidate(
    {
      description: null, genres: [], externalLinks: [], chapters: null, volumes: null, episodes: null, synonyms: [],
      ...raw,
    },
    mediaType,
    { fetchedAt: FETCHED_AT },
  );
  if (!candidate) throw new Error("invalid AniList fixture");
  return candidate;
}

// --- Live AniList fixtures (metadata only, descriptions intentionally null) ---
const ANILIST_RAW = {
  attackOnTitan: { id: 16498, idMal: 16498, title: { romaji: "Shingeki no Kyojin", english: "Attack on Titan", native: "進撃の巨人" }, synonyms: ["SnK", "AoT"], startDate: { year: 2013, month: 4, day: 7 }, season: "SPRING", seasonYear: 2013, format: "TV", status: "FINISHED", episodes: 25, siteUrl: "https://anilist.co/anime/16498" },
  demonSlayer: { id: 101922, idMal: 38000, title: { romaji: "Kimetsu no Yaiba", english: "Demon Slayer: Kimetsu no Yaiba", native: "鬼滅の刃" }, synonyms: ["KnY"], startDate: { year: 2019, month: 4, day: 6 }, season: "SPRING", seasonYear: 2019, format: "TV", status: "FINISHED", episodes: 26, siteUrl: "https://anilist.co/anime/101922" },
  jujutsuKaisenAnime: { id: 113415, idMal: 40748, title: { romaji: "Jujutsu Kaisen", english: "JUJUTSU KAISEN", native: "呪術廻戦" }, synonyms: ["JJK", "Магическая битва"], startDate: { year: 2020, month: 10, day: 3 }, season: "FALL", seasonYear: 2020, format: "TV", status: "FINISHED", episodes: 24, siteUrl: "https://anilist.co/anime/113415" },
  deathNote: { id: 1535, idMal: 1535, title: { romaji: "DEATH NOTE", english: "Death Note", native: "DEATH NOTE" }, synonyms: ["Тетрадь смерти"], startDate: { year: 2006, month: 10, day: 4 }, season: "FALL", seasonYear: 2006, format: "TV", status: "FINISHED", episodes: 37, siteUrl: "https://anilist.co/anime/1535" },
  myHeroAcademia: { id: 21459, idMal: 31964, title: { romaji: "Boku no Hero Academia", english: "My Hero Academia", native: "僕のヒーローアカデミア" }, synonyms: ["BNHA", "MHA"], startDate: { year: 2016, month: 4, day: 3 }, season: "SPRING", seasonYear: 2016, format: "TV", status: "FINISHED", episodes: 13, siteUrl: "https://anilist.co/anime/21459" },
  madeInAbyssFilm: { id: 100643, idMal: 36862, title: { romaji: "Gekijouban Made in Abyss: Fukaki Tamashii no Reimei", english: "Made in Abyss: Dawn of the Deep Soul", native: "劇場版メイドインアビス 深き魂の黎明" }, synonyms: [], startDate: { year: 2020, month: 1, day: 17 }, season: "WINTER", seasonYear: 2020, format: "MOVIE", status: "FINISHED", episodes: 1, siteUrl: "https://anilist.co/anime/100643" },
  sk8: { id: 124153, idMal: 42923, title: { romaji: "SK∞", english: "SK8 the Infinity", native: "SK∞ エスケーエイト" }, synonyms: [], startDate: { year: 2021, month: 1, day: 10 }, season: "WINTER", seasonYear: 2021, format: "TV", status: "FINISHED", episodes: 12, siteUrl: "https://anilist.co/anime/124153" },
  chainsawMan: { id: 105778, idMal: 116778, title: { romaji: "Chainsaw Man", english: "Chainsaw Man", native: "チェンソーマン" }, synonyms: ["CSM"], startDate: { year: 2018, month: 12, day: 3 }, format: "MANGA", status: "FINISHED", siteUrl: "https://anilist.co/manga/105778" },
  jujutsuKaisenManga: { id: 101517, idMal: 113138, title: { romaji: "Jujutsu Kaisen", english: "Jujutsu Kaisen", native: "呪術廻戦" }, synonyms: ["Sorcery Fight"], startDate: { year: 2018, month: 3, day: 5 }, format: "MANGA", status: "FINISHED", siteUrl: "https://anilist.co/manga/101517" },
  berserk: { id: 30002, idMal: 2, title: { romaji: "Berserk", english: "Berserk", native: "ベルセルク" }, synonyms: ["Берсерк"], startDate: { year: 1989, month: 8, day: 25 }, format: "MANGA", status: "RELEASING", siteUrl: "https://anilist.co/manga/30002" },
};

const AOT = anilist(ANILIST_RAW.attackOnTitan);
const DEMON_SLAYER = anilist(ANILIST_RAW.demonSlayer);
const JJK_ANIME = anilist(ANILIST_RAW.jujutsuKaisenAnime);
const DEATH_NOTE = anilist(ANILIST_RAW.deathNote);
const MY_HERO_ACADEMIA = anilist(ANILIST_RAW.myHeroAcademia);
const MADE_IN_ABYSS_FILM = anilist(ANILIST_RAW.madeInAbyssFilm);
const SK8 = anilist(ANILIST_RAW.sk8);
const CHAINSAW_MAN = anilist(ANILIST_RAW.chainsawMan, "manga");
const JJK_MANGA = anilist(ANILIST_RAW.jujutsuKaisenManga, "manga");
const BERSERK = anilist(ANILIST_RAW.berserk, "manga");

// --- Live Wikidata fixtures (shape returned by parseWikidataBindings) ---
function wikidata(overrides: {
  qid: string; mediaType?: string; titlePrimary?: string | null; titleRu?: string | null; titleEn?: string | null;
  titleOriginal?: string | null; publishedAt?: string | null; external_ids?: Record<string, string>; aliases?: string[];
}) {
  const qid = overrides.qid;
  return {
    qid,
    canonicalKey: "wikidata:" + qid,
    sourceKey: "wikidata",
    mediaType: overrides.mediaType ?? "anime",
    titlePrimary: overrides.titlePrimary ?? null,
    titleRu: overrides.titleRu ?? null,
    titleEn: overrides.titleEn ?? null,
    titleOriginal: overrides.titleOriginal ?? null,
    descriptionRu: null,
    descriptionEn: null,
    publishedAt: overrides.publishedAt ?? null,
    sourceUrl: "https://www.wikidata.org/wiki/" + qid,
    metadata: {
      source: "wikidata",
      wikidata_qid: qid,
      external_ids: { wikidata: qid, ...(overrides.external_ids ?? {}) },
      aliases: overrides.aliases ?? [],
      labels: { ru: overrides.titleRu ?? null, en: overrides.titleEn ?? null, ja: overrides.titleOriginal ?? null },
      descriptions: { ru: null, en: null },
      publication_date: overrides.publishedAt ?? null,
      license: "CC0",
      usage_scope: "metadata_only",
      fetched_at: FETCHED_AT,
    },
  };
}

const Q_SK8 = wikidata({ qid: "Q100254928", titlePrimary: "SK8: На скейте в бесконечность", titleRu: "SK8: На скейте в бесконечность", titleEn: "SK8 the Infinity", titleOriginal: "SK∞ エスケーエイト", external_ids: { anilist_anime: "124153", mal_anime: "42923" } });
const Q_MADE_IN_ABYSS_FILM = wikidata({ qid: "Q100156151", titlePrimary: "Созданный в Бездне: Рассвет глубокой души", titleRu: "Созданный в Бездне: Рассвет глубокой души", titleEn: "Made in Abyss: Dawn of the Deep Soul", titleOriginal: "劇場版メイドインアビス 深き魂の黎明", publishedAt: "2020-01-17", external_ids: { anilist_anime: "100643", mal_anime: "36862" } });
const Q_SPRIGGAN = wikidata({ qid: "Q100231000", titlePrimary: "Спригган", titleRu: "Спригган", titleEn: "Spriggan", titleOriginal: "スプリガン", publishedAt: "1998-09-05", external_ids: { anilist_anime: "420", mal_anime: "420" } });
const Q_I_LOVE_YOU = wikidata({ qid: "Q100146660", titlePrimary: "I Love You!", titleRu: "I Love You!", titleEn: "I Love You!", titleOriginal: "好きだよっ！", publishedAt: "2000-01-01" });
const Q_MANGA_31501 = wikidata({ qid: "Q1000500", mediaType: "manga", titlePrimary: "Manga Fixture A", titleEn: "Manga Fixture A", external_ids: { anilist_manga: "31501" } });
const Q_MANGA_31626 = wikidata({ qid: "Q1001148", mediaType: "manga", titlePrimary: "Manga Fixture B", titleEn: "Manga Fixture B", external_ids: { anilist_manga: "31626", mal_manga: "1626" } });

// --- Helpers to build work-shaped rows (snake_case, as returned by works_find) ---
function workFromAnilist(candidate: ReturnType<typeof anilist>, id = "work-existing") {
  return {
    id,
    canonical_key: candidate.canonicalKey,
    media_type: candidate.mediaType,
    title_primary: candidate.titlePrimary,
    title_original: candidate.titleOriginal,
    title_ru: candidate.titleRu,
    title_en: candidate.titleEn,
    part_kind: candidate.partKind,
    release_status: candidate.releaseStatus,
    source_key: "anilist",
    source_url: candidate.sourceUrl,
    metadata: candidate.metadata,
  };
}

function syntheticWork(overrides: {
  id?: string; canonical_key: string; media_type?: string; title_primary: string; title_en?: string | null;
  title_original?: string | null; title_ru?: string | null; part_kind?: string;
  external_ids?: Record<string, string>; metadata?: Record<string, unknown>;
}) {
  const source = overrides.canonical_key.split(":")[0];
  return {
    id: overrides.id ?? "work-synthetic",
    canonical_key: overrides.canonical_key,
    media_type: overrides.media_type ?? "anime",
    title_primary: overrides.title_primary,
    title_original: overrides.title_original ?? null,
    title_ru: overrides.title_ru ?? null,
    title_en: overrides.title_en ?? null,
    part_kind: overrides.part_kind ?? "main",
    source_key: source,
    source_url: null,
    metadata: {
      source,
      external_ids: overrides.external_ids ?? {},
      ...(overrides.metadata ?? {}),
    },
  };
}

function syntheticAnilist(id: number, title: string, extra: Record<string, unknown> = {}) {
  return anilist({ id, idMal: null, title: { romaji: title, english: title, native: title }, synonyms: [], format: "TV", status: "FINISHED", startDate: { year: 2013, month: 4, day: 7 }, siteUrl: "https://anilist.co/anime/" + id, ...extra });
}

describe("identity derivation (W4.E)", () => {
  it("derives typed source-scoped identities from live AniList candidates", () => {
    expect(deriveIdentities(AOT)).toEqual({ anilist_anime: "16498", mal_anime: "16498" });
    expect(deriveIdentities(JJK_MANGA)).toEqual({ anilist_manga: "101517", mal_manga: "113138" });
    expect(deriveIdentities(CHAINSAW_MAN)).toEqual({ anilist_manga: "105778", mal_manga: "116778" });
  });

  it("derives identities from a live Wikidata work including crosswalk IDs", () => {
    expect(deriveIdentities(Q_SK8)).toEqual({ wikidata: "Q100254928", anilist_anime: "124153", mal_anime: "42923" });
    expect(deriveIdentities(Q_MANGA_31626)).toEqual({ wikidata: "Q1001148", anilist_manga: "31626", mal_manga: "1626" });
  });

  it("reads legacy flat keys and canonical keys when external_ids is absent", () => {
    expect(deriveIdentities({ media_type: "anime", metadata: { anilist_id: "1535", mal_id: "1535", wikidata_qid: "Q100231000" } }))
      .toEqual({ anilist_anime: "1535", mal_anime: "1535", wikidata: "Q100231000" });
    expect(deriveIdentities({ media_type: "manga", metadata: { anilist_id: "30002", mal_id: "2" } }))
      .toEqual({ anilist_manga: "30002", mal_manga: "2" });
    expect(deriveIdentities({ canonical_key: "anilist:manga:30002", metadata: {} })).toEqual({ anilist_manga: "30002" });
    expect(deriveIdentities({ canonical_key: "anilist:anime:16498", metadata: {} })).toEqual({ anilist_anime: "16498" });
    expect(deriveIdentities({ canonical_key: "wikidata:Q100254928", metadata: {} })).toEqual({ wikidata: "Q100254928" });
  });

  it("never treats AL{id} as a Wikidata QID or as a shared identity", () => {
    const fakeQid = { qid: "AL16498", canonicalKey: "AL16498", mediaType: "anime", titlePrimary: "Attack on Titan", metadata: { source: "anilist", external_ids: {}, anilist_id: "16498" } };
    expect(deriveIdentities(fakeQid)).toEqual({ anilist_anime: "16498" });
    expect(deriveIdentities(fakeQid).wikidata).toBeUndefined();
    expect(identityList(deriveIdentities(fakeQid))).toEqual([{ type: "anilist_anime", value: "16498" }]);

    // anilist:16498 and wikidata:Q100231000 never prove a shared identity by themselves.
    const withoutCrosswalk = wikidata({ qid: "Q100231000", titlePrimary: "Attack on Titan", titleEn: "Attack on Titan", publishedAt: "2013-04-07" });
    const decision = matchDecision(AOT, withoutCrosswalk);
    expect(decision?.decision).not.toBe("exact");
    expect(decision?.reason).toBe("title_plus_corroboration");
  });

  it("identityList sorts by type and drops invalid values", () => {
    expect(identityList({ mal_anime: "16498", wikidata: "Q100231000", anilist_anime: "16498", mal_manga: "x", unknown_type: "1" }))
      .toEqual([
        { type: "anilist_anime", value: "16498" },
        { type: "mal_anime", value: "16498" },
        { type: "wikidata", value: "Q100231000" },
      ]);
  });

  it("mediaFamily and identityType map families consistently", () => {
    expect(mediaFamily("anime")).toBe("anime");
    for (const type of ["manga", "manhwa", "manhua", "webtoon", "comic", "novel", "light_novel", "web_novel"]) expect(mediaFamily(type)).toBe("manga");
    expect(mediaFamily("other")).toBe("other");
    expect(identityType("anilist", "anime")).toBe("anilist_anime");
    expect(identityType("anilist", "manga")).toBe("anilist_manga");
    expect(identityType("mal", "light_novel")).toBe("mal_manga");
    expect(identityType("wikidata", "manga")).toBe("wikidata");
    expect(identityType("other", "anime")).toBeNull();
  });

  it("nativeIdentityType names the owning source of a record", () => {
    expect(nativeIdentityType(SK8)).toBe("anilist_anime");
    expect(nativeIdentityType(JJK_MANGA)).toBe("anilist_manga");
    expect(nativeIdentityType(Q_SK8)).toBe("wikidata");
    expect(nativeIdentityType({ canonical_key: "anilist:manga:30002", metadata: {} })).toBe("anilist_manga");
    expect(nativeIdentityType({ source_key: "wikidata", media_type: "anime", metadata: {} })).toBe("wikidata");
    expect(nativeIdentityType({ source_key: "anilist", media_type: "manga", metadata: {} })).toBe("anilist_manga");
    expect(nativeIdentityType({ metadata: { source: "wikidata" }, mediaType: "anime" })).toBe("wikidata");
    expect(nativeIdentityType({ canonical_key: "manual:custom", metadata: {} })).toBeNull();
  });
});

describe("match decisions: exact cross-source identity", () => {
  it("matches a live AniList anime to a live Wikidata work through shared verified external IDs", () => {
    const fromAnilist = matchDecision(SK8, Q_SK8);
    expect(fromAnilist).toMatchObject({ decision: "exact", reason: "shared_external_id", matchedWorkId: null, identities: ["anilist_anime", "mal_anime"] });
    const fromWikidata = matchDecision(Q_SK8, workFromAnilist(SK8, "work-sk8"));
    expect(fromWikidata).toMatchObject({ decision: "exact", reason: "shared_external_id", matchedWorkId: "work-sk8", identities: ["anilist_anime", "mal_anime"] });
  });

  it("matches the live AniList film to its live Wikidata row (single AniList ID without MAL)", () => {
    const work = syntheticWork({ canonical_key: "wikidata:Q990000020", media_type: "manga", external_ids: { wikidata: "Q990000020", anilist_manga: "31501" }, title_primary: "Manga Fixture A" });
    expect(matchDecision(Q_MANGA_31501, work)).toMatchObject({ decision: "exact", reason: "shared_external_id", identities: ["anilist_manga"] });
    const film = matchDecision(MADE_IN_ABYSS_FILM, Q_MADE_IN_ABYSS_FILM);
    expect(film).toMatchObject({ decision: "exact", reason: "shared_external_id", identities: ["anilist_anime", "mal_anime"] });
  });

  it("treats the same source-scoped canonical key as the same work record", () => {
    const decision = matchDecision(SK8, workFromAnilist(SK8, "work-sk8"));
    expect(decision).toMatchObject({ decision: "exact", reason: "same_canonical_key", matchedWorkId: "work-sk8" });
  });

  it("flags a media-family conflict even on the same canonical key", () => {
    const work = { ...workFromAnilist(SK8), media_type: "manga" };
    expect(matchDecision(SK8, work)).toMatchObject({ decision: "ambiguous", reason: "media_family_conflict", matchedWorkId: "work-existing" });
  });

  it("matches a Wikidata manga row to an AniList-style manga candidate by typed external IDs", () => {
    const candidate = { canonicalKey: "manual:entry", mediaType: "manga", titlePrimary: "Manga Fixture B", metadata: { source: "manual", external_ids: { anilist_manga: "31626" } } };
    expect(matchDecision(candidate, Q_MANGA_31626)).toMatchObject({ decision: "exact", reason: "shared_external_id", identities: ["anilist_manga"] });
  });
});

describe("match decisions: dual native identities are not conflicts", () => {
  it("does not treat two different Wikidata QIDs with the same title and year as an identity conflict", () => {
    const otherQid = wikidata({ qid: "Q990000001", titlePrimary: "I Love You!", titleRu: "I Love You!", titleEn: "I Love You!", titleOriginal: "好きだよっ！", publishedAt: "2000-01-01" });
    const decision = matchDecision(Q_I_LOVE_YOU, otherQid);
    expect(decision).toMatchObject({ decision: "strong", reason: "title_plus_corroboration" });
    expect(decision?.reason).not.toBe("conflicting_identity");
  });

  it("does not treat two different AniList IDs of the same source as a conflict: two seasons with a common name stay separate for review", () => {
    const secondEntry = syntheticAnilist(880001, "Attack on Titan");
    expect(secondEntry.canonicalKey).toBe("anilist:anime:880001");
    const decision = matchDecision(secondEntry, workFromAnilist(AOT));
    expect(decision).toMatchObject({ decision: "strong", reason: "title_plus_corroboration" });
    expect(decision?.decision).not.toBe("exact");
    expect(decision?.signals).toMatchObject({ title: true, media_family: "anime", year: [2013, 2013], format: ["tv", "tv"] });
  });

  it("still reports a real cross-source identity conflict (different AniList IDs on non-native records)", () => {
    const wikidataWithOtherAnilistId = wikidata({ qid: "Q990000002", titlePrimary: "Attack on Titan", titleEn: "Attack on Titan", publishedAt: "2013-04-07", external_ids: { anilist_anime: "16498", mal_anime: "16498" } });
    const secondEntry = syntheticAnilist(880001, "Attack on Titan");
    const decision = matchDecision(secondEntry, wikidataWithOtherAnilistId);
    expect(decision).toMatchObject({
      decision: "ambiguous",
      reason: "conflicting_identity",
      conflicts: [{ type: "anilist_anime", candidate: "880001", existing: "16498" }],
    });
  });

  it("reports conflicting_identity when the shared external ID type disagrees for one live pair", () => {
    const broken = { ...Q_SK8, metadata: { ...Q_SK8.metadata, external_ids: { wikidata: "Q100254928", anilist_anime: "999999", mal_anime: "42923" } } };
    const decision = matchDecision(SK8, broken);
    expect(decision).toMatchObject({
      decision: "ambiguous",
      reason: "conflicting_identity",
      conflicts: [{ type: "anilist_anime", candidate: "124153", existing: "999999" }],
    });
  });

  it("reports conflicting_identity when a shared MAL id disagrees on a Wikidata record", () => {
    const broken = { ...Q_SPRIGGAN, metadata: { ...Q_SPRIGGAN.metadata, external_ids: { wikidata: "Q100231000", anilist_anime: "16498", mal_anime: "421" } } };
    const decision = matchDecision(AOT, { ...Q_SK8, metadata: { ...Q_SK8.metadata, external_ids: { wikidata: "Q100254928", anilist_anime: "16498", mal_anime: "99999" } } });
    expect(decision).toMatchObject({ decision: "ambiguous", reason: "conflicting_identity" });
    // Different AniList and MAL ids on the AniList candidate's counterpart are both conflicts.
    expect(matchDecision(AOT, Q_SK8)?.reason).toBe("conflicting_identity");
    expect(matchDecision(AOT, broken)).toMatchObject({
      decision: "ambiguous",
      reason: "conflicting_identity",
      conflicts: [{ type: "mal_anime", candidate: "16498", existing: "421" }],
    });
  });
});

describe("match decisions: different works are never merged", () => {
  it("never equates an anime adaptation with its manga source", () => {
    expect(matchDecision(JJK_MANGA, workFromAnilist(JJK_ANIME))).toBeNull();
    expect(matchDecision(JJK_ANIME, workFromAnilist(JJK_MANGA))).toBeNull();
    expect(deriveIdentities(JJK_MANGA)).not.toHaveProperty("anilist_anime");
    expect(deriveIdentities(JJK_ANIME)).not.toHaveProperty("anilist_manga");
  });

  it("flags a film against a TV series as format_conflict", () => {
    const series = syntheticWork({
      id: "work-series", canonical_key: "anilist:anime:990001", title_primary: "Made in Abyss: Dawn of the Deep Soul",
      title_en: "Made in Abyss: Dawn of the Deep Soul", title_original: "劇場版メイドインアビス 深き魂の黎明",
      external_ids: { anilist_anime: "990001" }, metadata: { format: "TV", start_date: "2020-01-17" },
    });
    const decision = matchDecision(MADE_IN_ABYSS_FILM, series);
    expect(decision).toMatchObject({ decision: "ambiguous", reason: "format_conflict", matchedWorkId: "work-series", signals: { format: ["film", "tv"] } });
    expect(MADE_IN_ABYSS_FILM.partKind).toBe("film");
    expect(formatKind(MADE_IN_ABYSS_FILM)).toBe("film");
  });

  it.each([
    ["OVA", "ova"],
    ["ONA", "ona"],
    ["SPECIAL", "special"],
  ])("flags %s against a TV series as format_conflict", (format, kind) => {
    const candidate = anilist({ id: 880100, idMal: null, title: { romaji: "Format Fixture", english: "Format Fixture", native: "Format Fixture" }, synonyms: [], format, status: "FINISHED", startDate: { year: 2021, month: 1, day: 1 }, siteUrl: "https://anilist.co/anime/880100" });
    expect(candidate.partKind).toBe(kind);
    expect(formatKind(candidate)).toBe(kind);
    const series = syntheticWork({
      canonical_key: "anilist:anime:880200", title_primary: "Format Fixture", title_en: "Format Fixture",
      external_ids: { anilist_anime: "880200" }, metadata: { format: "TV", start_date: "2021-01-01" },
    });
    expect(matchDecision(candidate, series)).toMatchObject({ decision: "ambiguous", reason: "format_conflict", signals: { format: [kind, "tv"] } });
  });

  it("gives a strong review signal when OVA matches OVA with title and year", () => {
    const candidate = anilist({ id: 880100, idMal: null, title: { romaji: "Format Fixture", english: "Format Fixture", native: "Format Fixture" }, synonyms: [], format: "OVA", status: "FINISHED", startDate: { year: 2021, month: 1, day: 1 }, siteUrl: "https://anilist.co/anime/880100" });
    const work = syntheticWork({
      canonical_key: "anilist:anime:880200", title_primary: "Format Fixture", title_en: "Format Fixture",
      part_kind: "ova", external_ids: { anilist_anime: "880200" }, metadata: { start_date: "2021-01-01" },
    });
    expect(formatKind(work)).toBe("ova");
    expect(matchDecision(candidate, work)).toMatchObject({ decision: "strong", reason: "title_plus_corroboration", signals: { format: ["ova", "ova"], year: [2021, 2021] } });
  });

  it("treats a generic part_kind 'main' as unknown format, not as TV", () => {
    expect(formatKind({ part_kind: "main", metadata: {} })).toBeNull();
    expect(formatKind({ metadata: { format: "TV" } })).toBe("tv");
    expect(formatKind({ part_kind: "season", metadata: {} })).toBe("tv");
    expect(formatKind({ metadata: { format: "MANGA" } })).toBe("manga");
    expect(formatKind({ metadata: { format: "ONE_SHOT" } })).toBe("one_shot");
    expect(formatKind({ metadata: {} })).toBeNull();
  });

  it("returns no signal for unrelated works", () => {
    expect(matchDecision(DEMON_SLAYER, workFromAnilist(CHAINSAW_MAN))).toBeNull();
    expect(matchDecision(AOT, workFromAnilist(BERSERK))).toBeNull();
  });

  it("never auto-merges on title similarity alone", () => {
    const existing = syntheticWork({
      canonical_key: "wikidata:Q990000004", title_primary: "My Hero Academia: Two Heroes Special", title_en: "My Hero Academia: Two Heroes Special",
      external_ids: { wikidata: "Q990000004" }, metadata: { format: "MOVIE", start_date: "2018-08-03" },
    });
    const candidate = anilist({ id: 880300, idMal: null, title: { romaji: "My Hero Academia: Two Heroes Special Edition", english: "My Hero Academia: Two Heroes Special Edition", native: "My Hero Academia: Two Heroes Special Edition" }, synonyms: [], format: "MOVIE", status: "FINISHED", startDate: { year: 2018, month: 8, day: 3 }, siteUrl: "https://anilist.co/anime/880300" });
    expect(titleSimilarity("My Hero Academia: Two Heroes Special", "My Hero Academia: Two Heroes Special Edition")).toBeCloseTo(6 / 7, 5);
    const decision = matchDecision(candidate, existing);
    expect(decision).toMatchObject({ decision: "ambiguous", reason: "title_similarity_only", similarity: 0.857 });
    expect(findDuplicate(candidate, [existing])).toBeNull();
  });

  it("flags a title match without any corroboration as ambiguous", () => {
    const existing = syntheticWork({ canonical_key: "wikidata:Q990000003", title_primary: "Attack on Titan", title_en: "Attack on Titan", external_ids: { wikidata: "Q990000003" } });
    expect(matchDecision(AOT, existing)).toMatchObject({ decision: "ambiguous", reason: "title_only_without_corroboration" });
  });

  it("flags a year conflict on the same title as ambiguous", () => {
    const existing = syntheticWork({ canonical_key: "wikidata:Q990000005", title_primary: "Attack on Titan", title_en: "Attack on Titan", external_ids: { wikidata: "Q990000005" }, metadata: { publication_date: "2019-04-01" } });
    expect(matchDecision(AOT, existing)).toMatchObject({ decision: "ambiguous", reason: "year_conflict", signals: { year: [2013, 2019] } });
  });

  it("does not hide an identity conflict behind a matching title and year", () => {
    const existing = syntheticWork({ canonical_key: "wikidata:Q990000006", title_primary: "Attack on Titan", title_en: "Attack on Titan", external_ids: { wikidata: "Q990000006", mal_anime: "999999" }, metadata: { publication_date: "2013-04-07" } });
    expect(matchDecision(AOT, existing)).toMatchObject({ decision: "ambiguous", reason: "conflicting_identity" });
  });
});

describe("candidate dedup (deduplicateCandidates / findDuplicate)", () => {
  it("removes only exact duplicates from unique and reports strong/ambiguous separately", () => {
    const secondEntry = syntheticAnilist(880001, "Attack on Titan");
    const lookalike = anilist({ id: 880400, idMal: null, title: { romaji: "Attack on Titan: Junior High", english: "Attack on Titan: Junior High", native: "進撃!巨人中学校" }, synonyms: [], format: "TV", status: "FINISHED", startDate: { year: 2015, month: 10, day: 3 }, siteUrl: "https://anilist.co/anime/880400" });
    const existingSk8 = workFromAnilist(SK8, "work-sk8");
    const existingAot = workFromAnilist(AOT, "work-aot");
    const result = deduplicateCandidates([SK8, secondEntry, lookalike], [existingSk8, existingAot]);
    expect(result.unique).toHaveLength(2);
    expect(result.duplicates).toEqual([expect.objectContaining({ candidate: SK8, existing: existingSk8, reason: "same_canonical_key", identities: ["anilist_anime", "mal_anime"] })]);
    expect(result.strong).toHaveLength(1);
    expect(result.strong[0]).toMatchObject({ candidate: secondEntry, existing: existingAot, decision: { decision: "strong", reason: "title_plus_corroboration" } });
    expect(result.ambiguous).toEqual([]);
  });

  it("reports in-batch copies of the same canonical key", () => {
    const result = deduplicateCandidates([AOT, { ...AOT }], []);
    expect(result.unique).toHaveLength(1);
    expect(result.duplicates).toHaveLength(1);
    expect(result.duplicates[0].reason).toBe("duplicate_in_batch_canonical_key");
  });

  it("reports in-batch shared external identity as an exact duplicate", () => {
    const result = deduplicateCandidates([Q_SK8, SK8], []);
    expect(result.unique).toEqual([Q_SK8]);
    expect(result.duplicates).toHaveLength(1);
    expect(result.duplicates[0]).toMatchObject({ candidate: SK8, reason: "shared_external_id", identities: ["anilist_anime", "mal_anime"] });
  });

  it("findDuplicate returns the existing work only for exact matches", () => {
    const existing = [workFromAnilist(DEATH_NOTE, "work-dn")];
    expect(findDuplicate(DEATH_NOTE, existing)).toBe(existing[0]);
    expect(findDuplicate(syntheticAnilist(880001, "Attack on Titan"), [workFromAnilist(AOT)])).toBeNull();
    expect(findDuplicate(AOT, [])).toBeNull();
    expect(findDuplicate(null, existing)).toBeNull();
  });
});

describe("mergeCandidateWithWork / buildMergePatch (W4.F)", () => {
  it("merges a live AniList candidate into a live Wikidata work without losing RU/EN/JA titles", () => {
    const merged = mergeCandidateWithWork(SK8, Q_SK8, OBSERVED_AT);
    expect(merged.title_primary).toBe("SK8: На скейте в бесконечность");
    expect(merged.title_ru).toBe("SK8: На скейте в бесконечность");
    expect(merged.title_en).toBe("SK8 the Infinity");
    expect(merged.title_original).toBe("SK∞ エスケーエイト");
    expect(merged.canonical_key).toBe("wikidata:Q100254928");
    expect(merged.metadata.external_ids).toEqual({ wikidata: "Q100254928", anilist_anime: "124153", mal_anime: "42923" });
    expect(merged.metadata.sources).toEqual([
      {
        source: "anilist", external_id: "124153", external_type: "anilist_anime",
        source_url: "https://anilist.co/anime/124153", fetched_at: OBSERVED_AT, language: "en", confidence: 0.7,
      },
    ]);
    expect(merged.metadata.wikidata_qid).toBe("Q100254928");
    expect(merged.metadata.anilist_id).toBe("124153");
    expect(merged.metadata.mal_id).toBe("42923");
  });

  it("prefers the candidate's native identity in provenance, not the alphabetically first key", () => {
    const wikidataCandidate = { ...Q_SK8, canonicalKey: "wikidata:Q100254928", metadata: { ...Q_SK8.metadata, external_ids: { wikidata: "Q100254928", anilist_anime: "124153", mal_anime: "42923" } } };
    const merged = mergeCandidateWithWork(wikidataCandidate, workFromAnilist(SK8), OBSERVED_AT);
    expect(merged.metadata.sources).toEqual([
      expect.objectContaining({ source: "wikidata", external_type: "wikidata", external_id: "Q100254928", source_url: "https://www.wikidata.org/wiki/Q100254928" }),
    ]);

    const mergedAnilist = mergeCandidateWithWork(SK8, Q_SK8, OBSERVED_AT);
    expect(mergedAnilist.metadata.sources?.[0]).toMatchObject({ source: "anilist", external_type: "anilist_anime", external_id: "124153" });
  });

  it("never overwrites a filled RU title with a non-RU or empty value", () => {
    const work = { ...workFromAnilist(DEATH_NOTE), title_ru: "Тетрадь смерти", metadata: { ...DEATH_NOTE.metadata } };
    const withoutRu = mergeCandidateWithWork(DEATH_NOTE, work, OBSERVED_AT);
    expect(withoutRu.title_ru).toBe("Тетрадь смерти");
    const withForeignValue = mergeCandidateWithWork({ ...DEATH_NOTE, titleRu: "Death Note" }, work, OBSERVED_AT);
    expect(withForeignValue.title_ru).toBe("Тетрадь смерти");
    const withEmpty = mergeCandidateWithWork({ ...DEATH_NOTE, titleRu: "   " }, work, OBSERVED_AT);
    expect(withEmpty.title_ru).toBe("Тетрадь смерти");
    expect(withEmpty.title_en).toBe("Death Note");
    expect(withEmpty.title_original).toBe("DEATH NOTE");
  });

  it("fills empty title fields from the candidate", () => {
    const work = syntheticWork({ canonical_key: "wikidata:Q990000010", title_primary: "Death Note", title_ru: "", title_en: "   ", title_original: null, external_ids: { wikidata: "Q990000010" } });
    const merged = mergeCandidateWithWork(DEATH_NOTE, work, OBSERVED_AT);
    expect(merged.title_ru).toBeNull();
    expect(merged.title_en).toBe("Death Note");
    expect(merged.title_original).toBe("DEATH NOTE");
    expect(merged.title_primary).toBe("Death Note");
  });

  it("keeps existing descriptions and records conflicting ones instead of overwriting", () => {
    const work = {
      ...workFromAnilist(DEATH_NOTE), id: "work-dn",
      metadata: { ...DEATH_NOTE.metadata, descriptions: { ru: "Описание на русском", en: "English description" } },
    };
    const empty = mergeCandidateWithWork(DEATH_NOTE, work, OBSERVED_AT);
    expect(empty.metadata.descriptions).toEqual({ ru: "Описание на русском", en: "English description" });
    expect(empty.metadata.conflicts).toBeUndefined();

    const shorter = mergeCandidateWithWork({ ...DEATH_NOTE, descriptionEn: "Short", descriptionRu: null }, work, OBSERVED_AT);
    expect(shorter.metadata.descriptions).toEqual({ ru: "Описание на русском", en: "English description" });
    expect(shorter.metadata.conflicts).toEqual([
      { field: "descriptions.en", kept: "English description", seen: "Short", source: "anilist" },
    ]);

    const again = mergeCandidateWithWork({ ...DEATH_NOTE, descriptionEn: "Short", descriptionRu: null }, shorter, OBSERVED_AT);
    expect(again.metadata.conflicts).toEqual(shorter.metadata.conflicts);
  });

  it("fills a missing description with the candidate text", () => {
    const merged = mergeCandidateWithWork({ ...DEATH_NOTE, descriptionRu: "Краткое описание" }, workFromAnilist(DEATH_NOTE), OBSERVED_AT);
    expect(merged.metadata.descriptions).toEqual({ ru: "Краткое описание" });
    expect(merged.metadata.conflicts).toBeUndefined();
  });

  it("keeps existing external IDs and records conflicting ones with provenance", () => {
    const conflictingCandidate = syntheticAnilist(999999, "Attack on Titan");
    const candidate = { ...conflictingCandidate, metadata: { ...conflictingCandidate.metadata, external_ids: { anilist_anime: "999999", mal_anime: "99999" } } };
    const merged = mergeCandidateWithWork(candidate, Q_SK8, OBSERVED_AT);
    expect(merged.metadata.external_ids).toEqual({ wikidata: "Q100254928", anilist_anime: "124153", mal_anime: "42923" });
    expect(merged.metadata.conflicts).toEqual([
      { field: "external_ids.anilist_anime", kept: "124153", seen: "999999", source: "anilist" },
      { field: "external_ids.mal_anime", kept: "42923", seen: "99999", source: "anilist" },
    ]);
    expect(merged.metadata.sources).toEqual([
      expect.objectContaining({ source: "anilist", external_type: "anilist_anime", external_id: "999999" }),
    ]);
    expect(merged.metadata.anilist_id).toBe("124153");
    expect(merged.metadata.mal_id).toBe("42923");
  });

  it("never replaces a Wikidata QID with an AL{id} value or an AniList ID", () => {
    const candidate = { qid: "AL124153", canonicalKey: "AL124153", sourceKey: "anilist", mediaType: "anime", titlePrimary: "SK8 the Infinity", metadata: { source: "anilist", external_ids: { anilist_anime: "124153", mal_anime: "42923" }, wikidata_qid: "AL124153" } };
    const merged = mergeCandidateWithWork(candidate, Q_SK8, OBSERVED_AT);
    expect(merged.metadata.external_ids.wikidata).toBe("Q100254928");
    expect(merged.metadata.wikidata_qid).toBe("Q100254928");
    expect(stableStringify(merged)).not.toContain("AL124153");
  });

  it("adds new verified external IDs, aliases and genres without duplicating them", () => {
    const work = syntheticWork({ canonical_key: "wikidata:Q100146660", title_primary: "I Love You!", title_en: "I Love You!", external_ids: { wikidata: "Q100146660" }, metadata: { aliases: ["I Love You!"], genres: ["Drama"] } });
    const candidate = { ...DEATH_NOTE, metadata: { ...DEATH_NOTE.metadata, external_ids: { anilist_anime: "1535", mal_anime: "1535" }, aliases: ["Death Note", "デスノート"], genres: ["Drama", "Thriller"] } };
    const merged = mergeCandidateWithWork(candidate, work, OBSERVED_AT);
    expect(merged.metadata.external_ids).toEqual({ wikidata: "Q100146660", anilist_anime: "1535", mal_anime: "1535" });
    expect(merged.metadata.aliases).toEqual(["I Love You!", "Death Note", "デスノート"]);
    expect(merged.metadata.genres).toEqual(["Drama", "Thriller"]);
    const again = mergeCandidateWithWork(candidate, merged, OBSERVED_AT);
    expect(again.metadata.aliases).toEqual(merged.metadata.aliases);
    expect(again.metadata.genres).toEqual(merged.metadata.genres);
    expect(again.metadata.sources).toEqual(merged.metadata.sources);
    expect(again.metadata.conflicts).toBeUndefined();
  });

  it("records a label conflict instead of overwriting the existing label", () => {
    const work = { ...Q_SK8, metadata: { ...Q_SK8.metadata, labels: { en: "SK8 the Infinity", ru: "SK8: На скейте в бесконечность" } } };
    const candidate = { ...SK8, metadata: { ...SK8.metadata, labels: { en: "SK8: Infinity", ru: "SK8: На скейте в бесконечность" } } };
    const merged = mergeCandidateWithWork(candidate, work, OBSERVED_AT);
    expect(merged.metadata.labels).toEqual({ en: "SK8 the Infinity", ru: "SK8: На скейте в бесконечность" });
    expect(merged.metadata.conflicts).toEqual([
      { field: "labels.en", kept: "SK8 the Infinity", seen: "SK8: Infinity", source: "anilist" },
    ]);
  });

  it("is idempotent: buildMergePatch is non-empty once and empty on the second run", () => {
    const firstPatch = buildMergePatch(SK8, Q_SK8, OBSERVED_AT);
    expect(firstPatch.metadata).toBeDefined();
    expect(Object.keys(firstPatch).every((key) => ["title_primary", "title_original", "title_ru", "title_en", "metadata"].includes(key))).toBe(true);

    const merged = mergeCandidateWithWork(SK8, Q_SK8, OBSERVED_AT);
    const secondPatch = buildMergePatch(SK8, merged, OBSERVED_AT);
    expect(secondPatch).toEqual({});
    expect(mergeCandidateWithWork(SK8, merged, OBSERVED_AT)).toEqual(merged);
  });

  it("buildMergePatch after a conflicting merge only contains the newly changed fields", () => {
    const conflicting = syntheticAnilist(999999, "Attack on Titan");
    const candidate = { ...conflicting, metadata: { ...conflicting.metadata, external_ids: { anilist_anime: "999999", mal_anime: "99999" } } };
    const first = mergeCandidateWithWork(candidate, Q_SK8, OBSERVED_AT);
    expect(buildMergePatch(candidate, Q_SK8, OBSERVED_AT).metadata).toBeDefined();
    expect(buildMergePatch(candidate, first, OBSERVED_AT)).toEqual({});
  });

  it("is a fixed point for a freshly created work whose metadata carries empty alias/synonym/genre arrays", () => {
    const fresh = syntheticAnilist(880500, "Fixed Point Fixture");
    const work = {
      id: "work-fresh", canonical_key: fresh.canonicalKey, media_type: "anime",
      title_primary: fresh.titlePrimary, title_original: fresh.titleOriginal, title_ru: null, title_en: fresh.titleEn,
      source_key: "anilist", source_url: fresh.sourceUrl,
      metadata: {
        ...fresh.metadata, aliases: [], synonyms: [], genres: [],
        sources: [{ source: "anilist", external_id: "880500", external_type: "anilist_anime", source_url: fresh.sourceUrl, fetched_at: OBSERVED_AT, language: "en", confidence: 0.7 }],
      },
    };
    expect(buildMergePatch(fresh, work, OBSERVED_AT)).toEqual({});
    expect(mergeCandidateWithWork(fresh, work, OBSERVED_AT).metadata.aliases).toEqual([]);
  });

  it("does not mutate the candidate or the existing work objects", () => {
    const work = JSON.parse(JSON.stringify(Q_SK8));
    const candidate = JSON.parse(JSON.stringify(SK8));
    const workBefore = stableStringify(work);
    const candidateBefore = stableStringify(candidate);
    mergeCandidateWithWork(candidate, work, OBSERVED_AT);
    buildMergePatch(candidate, work, OBSERVED_AT);
    expect(stableStringify(work)).toBe(workBefore);
    expect(stableStringify(candidate)).toBe(candidateBefore);
  });
});

describe("title helpers", () => {
  it("normalizes punctuation, case, diacritics and Cyrillic", () => {
    expect(normalizeTitle("  Attack on Titan!! ")).toBe("attack on titan");
    expect(normalizeTitle("Тетрадь смерти")).toBe("tetrad smerti");
    expect(normalizeTitle("Покемон: Путешествие")).toBe("pokemon puteshestvie");
    expect(normalizeTitle("")).toBe("");
    expect(normalizeTitle(null)).toBe("");
    expect(normalizeTitle("Jujutsu Kaisen")).toBe(normalizeTitle("JUJUTSU KAISEN"));
  });

  it("computes word-level Jaccard similarity", () => {
    expect(titleSimilarity("Attack on Titan", "Attack on Titan")).toBe(1);
    expect(titleSimilarity("Attack on Titan", "Attack on Titan Season 2")).toBeCloseTo(0.6, 5);
    expect(titleSimilarity("Attack on Titan", "Chainsaw Man")).toBe(0);
    expect(titleSimilarity("", "Attack on Titan")).toBe(0);
  });

  it("titlesOf collects primary, localized, alias, synonym and label titles only", () => {
    const titles = titlesOf({ title_primary: "A", title_ru: "", title_en: null, metadata: { aliases: ["B", 42], synonyms: ["C"], labels: { ru: "Г", en: "" } } });
    expect(titles).toEqual(["A", "B", "C", "Г"]);
  });

  it("normalizeTitle/stableStringify keep deterministic output", () => {
    expect(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe(stableStringify({ a: [2, { c: 3, d: 4 }], b: 1 }));
  });
});
