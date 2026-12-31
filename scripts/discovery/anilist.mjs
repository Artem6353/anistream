// AniNova Discovery — AniList metadata adapter (secondary source, W4.B).
//
// Terms note: AniList terms prohibit hoarding/mass collection and use in
// competing same-nature services without authorization. Radar therefore keeps
// the AniList phase small (2 popular pages per run, sequential, 1 request/sec)
// and only runs it when discovery.sources has an approved 'anilist' row.
// The query returns only fields needed for metadata matching; nothing from
// externalLinks is copied except the URL/site/type identifiers.

const ANILIST_URL = "https://graphql.anilist.co";
const USER_AGENT = "AniNovaRadar/1.0 (https://github.com/Artem6353/anistream)";
const PAGE_SIZE = 50;
const MAX_ATTEMPTS = 3;

export const ANILIST_MEDIA_TYPES = Object.freeze({ ANIME: "anime", MANGA: "manga" });

const QUERY = `query ($page: Int, $perPage: Int, $type: MediaType) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage total }
    media(type: $type, sort: POPULARITY_DESC) {
      id
      idMal
      title { romaji english native }
      synonyms
      description(asHtml: false)
      startDate { year month day }
      endDate { year month day }
      season
      seasonYear
      format
      status
      episodes
      chapters
      volumes
      genres
      siteUrl
      externalLinks { id type url site }
    }
  }
}`;

export function buildAniListQuery(mediaType, page, perPage) {
  const type = mediaType === "manga" ? "MANGA" : "ANIME";
  return { query: QUERY, variables: { page, perPage, type } };
}

function positiveIntOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function parseRetryAfterMs(value, now = Date.now()) {
  if (value === undefined || value === null || value === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : null;
}

function safeHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function dateFromParts(date) {
  const year = positiveIntOrNull(date?.year);
  if (!year || year < 1900 || year > 2200) return null;
  const month = Math.min(12, Math.max(1, positiveIntOrNull(date?.month) ?? 1));
  const day = Math.min(31, Math.max(1, positiveIntOrNull(date?.day) ?? 1));
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Fetch one AniList page with timeout, 429/5xx retry, Retry-After and
 * exponential backoff with jitter. Stops safely when the optional deadline
 * would be exceeded (safe stop for checkpoint/resume).
 */
export async function fetchAniListPage({
  mediaType = "anime", page = 1, perPage = PAGE_SIZE, fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now, deadlineMs = 0, onRequest = () => {}, onRetry = () => {}, maxAttempts = MAX_ATTEMPTS,
} = {}) {
  const { query, variables } = buildAniListQuery(mediaType, page, perPage);
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let res;
    try {
      onRequest();
      res = await fetchImpl(ANILIST_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (attempt === maxAttempts - 1) break;
      const waitMs = Math.min(20000, 1000 * (2 ** attempt)) + Math.floor(Math.random() * 500);
      if (deadlineMs && now() + waitMs >= deadlineMs) { lastError = new Error("AniList retry would exceed the run deadline."); break; }
      onRetry({ attempt, waitMs, reason: "network" });
      await sleep(waitMs);
      continue;
    }

    if (res.status === 429 || res.status >= 500) {
      lastError = new Error("AniList HTTP " + res.status);
      if (attempt === maxAttempts - 1) break;
      const retryAfter = parseRetryAfterMs(res.headers?.get?.("Retry-After"), now());
      const waitMs = retryAfter !== null ? Math.min(60000, retryAfter) : Math.min(20000, 1000 * (2 ** attempt)) + Math.floor(Math.random() * 500);
      if (deadlineMs && now() + waitMs >= deadlineMs) { lastError = new Error("AniList retry would exceed the run deadline."); break; }
      onRetry({ attempt, waitMs, status: res.status, reason: "http" });
      await sleep(waitMs);
      continue;
    }
    if (!res.ok) {
      lastError = new Error("AniList HTTP " + res.status);
      break;
    }

    let json;
    try {
      json = await res.json();
    } catch (error) {
      lastError = new Error("AniList returned invalid JSON: " + (error instanceof Error ? error.message : String(error)));
      break;
    }
    if (Array.isArray(json?.errors) && json.errors.length) {
      lastError = new Error("AniList GraphQL error: " + (json.errors[0]?.message || "unknown"));
      if (attempt === maxAttempts - 1) break;
      const waitMs = Math.min(20000, 1500 * (2 ** attempt)) + Math.floor(Math.random() * 500);
      if (deadlineMs && now() + waitMs >= deadlineMs) { lastError = new Error("AniList retry would exceed the run deadline."); break; }
      onRetry({ attempt, waitMs, reason: "graphql" });
      await sleep(waitMs);
      continue;
    }
    const data = json?.data?.Page;
    if (!data || !Array.isArray(data.media)) {
      lastError = new Error("AniList returned no data");
      break;
    }
    return {
      items: data.media,
      hasNextPage: data.pageInfo?.hasNextPage === true,
      total: positiveIntOrNull(data.pageInfo?.total) ?? 0,
    };
  }
  throw lastError || new Error("AniList request failed");
}

const FORMAT_TO_PART_KIND = Object.freeze({
  TV: "main", TV_SHORT: "main", MOVIE: "film", OVA: "ova", ONA: "ona", SPECIAL: "special",
  MANGA: "main", ONE_SHOT: "main", NOVEL: "main",
});
const STATUS_TO_RELEASE = Object.freeze({
  FINISHED: "completed", RELEASING: "releasing", NOT_YET_RELEASED: "announced",
  CANCELLED: "cancelled", HIATUS: "hiatus",
});

export function normalizeAniListCandidate(item, mediaType, options = {}) {
  if (!item || typeof item !== "object") return null;
  const id = positiveIntOrNull(item.id);
  if (!id) return null;
  const type = mediaType === "manga" ? "manga" : "anime";
  const rawTitle = item.title?.english || item.title?.romaji || item.title?.native;
  if (typeof rawTitle !== "string" || !rawTitle.trim()) return null;
  const title = rawTitle.trim().slice(0, 500);

  const idMal = positiveIntOrNull(item.idMal);
  // Type-scoped canonical key: an AniList anime id and manga id never share a work.
  const canonicalKey = "anilist:" + type + ":" + id;
  const publishedAt = dateFromParts(item.startDate);
  const endedAt = dateFromParts(item.endDate);
  const family = type === "manga" ? "manga" : "anime";
  const externalIds = { ["anilist_" + family]: String(id) };
  if (idMal) externalIds["mal_" + family] = String(idMal);

  const synonyms = Array.isArray(item.synonyms)
    ? [...new Set(item.synonyms.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim().slice(0, 300)))].slice(0, 30)
    : [];
  const genres = Array.isArray(item.genres)
    ? [...new Set(item.genres.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim().slice(0, 100)))].slice(0, 30)
    : [];
  const externalLinks = Array.isArray(item.externalLinks)
    ? item.externalLinks
      .map((link) => ({ id: positiveIntOrNull(link?.id), type: typeof link?.type === "string" ? link.type.slice(0, 32) : null, site: typeof link?.site === "string" ? link.site.slice(0, 80) : null, url: safeHttpUrl(link?.url) }))
      .filter((link) => link.id && link.url && link.url.length <= 600)
      .slice(0, 15)
    : [];
  // AniList status values (FINISHED, RELEASING, NOT_YET_RELEASED, CANCELLED, HIATUS) map to
  // the discovery.works release_status vocabulary; unknown values stay "unknown".
  const format = typeof item.format === "string" && /^[A-Z_]{2,24}$/.test(item.format) ? item.format : null;
  const season = typeof item.season === "string" && /^[A-Z]{4,12}$/.test(item.season) ? item.season : null;
  const seasonYear = positiveIntOrNull(item.seasonYear);

  return {
    qid: null,
    canonicalKey,
    mediaType: type,
    partKind: format ? FORMAT_TO_PART_KIND[format] ?? "other" : "main",
    releaseStatus: format && STATUS_TO_RELEASE[item.status] ? STATUS_TO_RELEASE[item.status] : "unknown",
    titlePrimary: title.trim(),
    titleRu: null,
    titleEn: typeof item.title?.english === "string" && item.title.english.trim() ? item.title.english.trim().slice(0, 500) : null,
    titleOriginal: ((typeof item.title?.native === "string" && item.title.native.trim() ? item.title.native.trim() : null)
      ?? (typeof item.title?.romaji === "string" && item.title.romaji.trim() ? item.title.romaji.trim() : null))?.slice(0, 500) ?? null,
    descriptionRu: null,
    // Metadata-only, capped so the observation payload stays well under the 32 KiB SQL limit.
    descriptionEn: typeof item.description === "string" && item.description.trim() ? item.description.trim().slice(0, 4000) : null,
    publishedAt,
    sourceUrl: safeHttpUrl(item.siteUrl),
    sourceKey: "anilist",
    format,
    metadata: {
      source: "anilist",
      license: "AniList terms",
      usage_scope: "metadata_only",
      external_ids: externalIds,
      anilist_id: String(id),
      mal_id: idMal ? String(idMal) : null,
      format,
      season,
      season_year: seasonYear,
      start_date: publishedAt,
      end_date: endedAt,
      synonyms,
      genres,
      status: typeof item.status === "string" ? item.status : "unknown",
      episodes: positiveIntOrNull(item.episodes),
      chapters: positiveIntOrNull(item.chapters),
      volumes: positiveIntOrNull(item.volumes),
      external_links: externalLinks,
      source_url: safeHttpUrl(item.siteUrl),
      fetched_at: typeof options.fetchedAt === "string" ? options.fetchedAt : null,
    },
  };
}

export function toWorkRow(candidate) {
  return {
    canonical_key: candidate.canonicalKey,
    media_type: candidate.mediaType,
    part_kind: candidate.partKind ?? "main",
    title_primary: candidate.titlePrimary,
    title_original: candidate.titleOriginal,
    title_ru: candidate.titleRu,
    title_en: candidate.titleEn,
    release_status: candidate.releaseStatus ?? "unknown",
    metadata_status: "needs_review",
    publication_review_status: "pending_review",
    source_key: "anilist",
    source_url: candidate.sourceUrl,
    confidence: 0.7,
    metadata: candidate.metadata,
  };
}
