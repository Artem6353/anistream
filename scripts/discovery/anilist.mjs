// AniNova Discovery — AniList metadata adapter (multi-source fallback).
//
// Fetches anime metadata from AniList GraphQL API as a secondary source
// when Wikidata is unavailable or as a complementary data source.
// Results are normalized to the same candidate format as Wikidata.

const ANILIST_URL = "https://graphql.anilist.co";
const USER_AGENT = "AniNovaRadar/1.0 (https://github.com/Artem6353/anistream)";
const PAGE_SIZE = 50;

export const ANILIST_MEDIA_TYPES = Object.freeze({
  ANIME: "anime",
  MANGA: "manga",
});

export function buildAniListQuery(mediaType, page, perPage) {
  const type = mediaType === "manga" ? "MANGA" : "ANIME";
  return {
    query: `query ($page: Int, $perPage: Int, $type: MediaType) {
      Page(page: $page, perPage: $perPage) {
        pageInfo { hasNextPage total }
        media(type: $type, sort: POPULARITY_DESC) {
          id
          title { romaji english native }
          description(asHtml: false)
          startDate { year month day }
          status
          genres
          siteUrl
        }
      }
    }`,
    variables: { page, perPage, type },
  };
}

export async function fetchAniListPage({ mediaType = "anime", page = 1, perPage = PAGE_SIZE, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const { query, variables } = buildAniListQuery(mediaType, page, perPage);
  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(ANILIST_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20000),
      });

      if (res.status === 429 || res.status >= 500) {
        lastError = new Error("AniList HTTP " + res.status);
        if (attempt < maxAttempts - 1) {
          await sleep(3000 * (attempt + 1));
          continue;
        }
        break;
      }

      const json = await res.json();
      if (json?.errors) {
        lastError = new Error("AniList GraphQL error: " + (json.errors[0]?.message || "unknown"));
        if (attempt < maxAttempts - 1) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        break;
      }

      const data = json?.data?.Page;
      if (!data) {
        lastError = new Error("AniList returned no data");
        break;
      }

      return {
        items: data.media || [],
        hasNextPage: data.pageInfo?.hasNextPage || false,
        total: data.pageInfo?.total || 0,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt < maxAttempts - 1) {
        await sleep(1200 * (attempt + 1));
      }
    }
  }

  throw lastError || new Error("AniList request failed");
}

export function normalizeAniListCandidate(item, mediaType) {
  if (!item || !item.id) return null;
  const title = item.title?.english || item.title?.romaji || item.title?.native;
  if (!title) return null;

  const canonicalKey = "anilist:" + item.id;
  const publishedAt = item.startDate?.year
    ? `${item.startDate.year}-${String(item.startDate.month || 1).padStart(2, "0")}-${String(item.startDate.day || 1).padStart(2, "0")}`
    : null;

  return {
    qid: "AL" + item.id,
    canonicalKey,
    mediaType: mediaType || "anime",
    titlePrimary: title,
    titleRu: null,
    titleEn: item.title?.english || null,
    titleOriginal: item.title?.native || item.title?.romaji || null,
    descriptionRu: null,
    descriptionEn: item.description || null,
    publishedAt,
    sourceUrl: item.siteUrl || null,
    metadata: {
      license: "AniList terms",
      usage_scope: "metadata_only",
      anilist_id: item.id,
      genres: item.genres || [],
      status: item.status || "unknown",
    },
  };
}

export function toWorkRow(candidate) {
  return {
    canonical_key: candidate.canonicalKey,
    media_type: candidate.mediaType,
    part_kind: "main",
    title_primary: candidate.titlePrimary,
    title_original: candidate.titleOriginal,
    title_ru: candidate.titleRu,
    title_en: candidate.titleEn,
    release_status: "unknown",
    metadata_status: "needs_review",
    publication_review_status: "pending_review",
    source_key: "anilist",
    source_url: candidate.sourceUrl,
    confidence: 0.7,
    metadata: candidate.metadata,
  };
}
