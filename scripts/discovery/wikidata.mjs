const TYPE_GROUPS = Object.freeze({
  anime: [["Q1107", "anime"]],
  comics: [
    ["Q8274", "manga"], ["Q21198342", "manga"],
    ["Q562214", "manhwa"],
    ["Q754669", "manhua"], ["Q137637896", "manhua"],
    ["Q7978994", "webtoon"], ["Q14406742", "comic"],
  ],
  novels: [
    ["Q8261", "novel"], ["Q1667921", "novel"],
    ["Q747381", "light_novel"],
    ["Q2552040", "web_novel"],
  ],
});
export const DISCOVERY_GROUPS = Object.freeze(Object.keys(TYPE_GROUPS));
const MEDIA_TYPE_PRIORITY = Object.freeze(["anime", "webtoon", "manhwa", "manhua", "manga", "light_novel", "web_novel", "novel", "comic"]);
const USER_AGENT = "AniNovaRadar/1.0 (https://github.com/Artem6353/anistream)";

export function parseQid(value) {
  const text = String(value ?? "");
  if (/^Q[1-9][0-9]*$/.test(text)) return text;
  const match = text.match(/^https?:\/\/(?:www\.)?wikidata\.org\/(?:entity|wiki)\/(Q[1-9][0-9]*)$/);
  return match?.[1] ?? null;
}
function safeLimit(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new RangeError("Wikidata page limit must be an integer from 1 to 100.");
  }
  return parsed;
}
function clip(value, max) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

/**
 * Split single-type keyset query. Optional clauses only read real claims:
 * P577 (publication date), P8729/P8731 (AniList anime/manga ID),
 * P4086/P4087 (MyAnimeList anime/manga ID), skos:altLabel aliases and
 * ru/en/ja Wikipedia sitelinks. No invented fields.
 */
/**
 * @param {{ group: string, types?: string[][] | null, afterQid?: string | null, limit?: number }} options
 * @returns {string}
 */
export function buildWikidataQuery({ group, types = null, afterQid = null, limit = 100 }) {
  const classes = types || TYPE_GROUPS[group];
  if (!classes) throw new Error("Unsupported discovery group: " + group);
  const pageLimit = safeLimit(limit);
  if (afterQid !== null && !/^Q[1-9][0-9]*$/.test(String(afterQid))) throw new Error("Invalid Wikidata cursor.");
  const values = classes.map(([qid, type]) => `(wd:${qid} "${type}")`).join("\n    ");
  const cursorFilter = afterQid
    ? `FILTER(STR(?item) > "http://www.wikidata.org/entity/${afterQid}")`
    : "";
  // Sitelinks use SAMPLE(), not MIN(): WDQS (Blazegraph) answers HTTP 500
  // StackOverflowError during static analysis when MIN() aggregates a sitelink
  // variable bound by a schema:about path (verified live 2026-12-31). There is
  // at most one sitelink per item per language, so SAMPLE returns the same value.
  // Live WDQS check 2026-12-31: the subclass path wdt:P31/wdt:P279* over the
  // manga class Q8274 (and over the combined comics class list) exceeds the
  // endpoint's query budget and the connection is closed without a response;
  // direct wdt:P31 answers in seconds. Subclasses are covered by the explicit
  // class list (e.g. Q21198342 manga series, Q754669 manhua, Q7978994 webtoon),
  // at the cost of deeper subclass instances that WDQS cannot serve reliably.
  return `SELECT
  ?item
  (GROUP_CONCAT(DISTINCT ?mappedType; separator="|") AS ?mediaTypes)
  (MIN(?labelRu) AS ?ru)
  (MIN(?labelEn) AS ?en)
  (MIN(?labelJa) AS ?ja)
  (MIN(?descRu) AS ?descriptionRu)
  (MIN(?descEn) AS ?descriptionEn)
  (MIN(?date) AS ?publishedAt)
  (GROUP_CONCAT(DISTINCT ?alias; separator="|") AS ?aliases)
  (GROUP_CONCAT(DISTINCT ?anilistAnime; separator="|") AS ?anilistAnimeIds)
  (GROUP_CONCAT(DISTINCT ?anilistManga; separator="|") AS ?anilistMangaIds)
  (GROUP_CONCAT(DISTINCT ?malAnime; separator="|") AS ?malAnimeIds)
  (GROUP_CONCAT(DISTINCT ?malManga; separator="|") AS ?malMangaIds)
  (SAMPLE(?sitelinkRu) AS ?sitelinkRu)
  (SAMPLE(?sitelinkEn) AS ?sitelinkEn)
  (SAMPLE(?sitelinkJa) AS ?sitelinkJa)
WHERE {
  VALUES (?class ?mappedType) {
    ${values}
  }
  ?item wdt:P31 ?class.
  ${cursorFilter}
  OPTIONAL { ?item rdfs:label ?labelRu. FILTER(LANG(?labelRu) = "ru") }
  OPTIONAL { ?item rdfs:label ?labelEn. FILTER(LANG(?labelEn) = "en") }
  OPTIONAL { ?item rdfs:label ?labelJa. FILTER(LANG(?labelJa) = "ja") }
  OPTIONAL { ?item schema:description ?descRu. FILTER(LANG(?descRu) = "ru") }
  OPTIONAL { ?item schema:description ?descEn. FILTER(LANG(?descEn) = "en") }
  OPTIONAL { ?item wdt:P577 ?date }
  OPTIONAL { ?item skos:altLabel ?alias. FILTER(LANG(?alias) IN ("ru", "en", "ja")) }
  OPTIONAL { ?item wdt:P8729 ?anilistAnime }
  OPTIONAL { ?item wdt:P8731 ?anilistManga }
  OPTIONAL { ?item wdt:P4086 ?malAnime }
  OPTIONAL { ?item wdt:P4087 ?malManga }
  OPTIONAL { ?sitelinkRu schema:about ?item; schema:isPartOf <https://ru.wikipedia.org/>. }
  OPTIONAL { ?sitelinkEn schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>. }
  OPTIONAL { ?sitelinkJa schema:about ?item; schema:isPartOf <https://ja.wikipedia.org/>. }
}
GROUP BY ?item
ORDER BY ?item
LIMIT ${pageLimit}`;
}
function bindingValue(binding, key) {
  const value = binding?.[key]?.value;
  return typeof value === "string" ? value.trim() : null;
}
function splitList(value, separator = "|") {
  return (value ?? "").split(separator).map((entry) => entry.trim()).filter(Boolean);
}
function pickExternalNumber(value, pattern) {
  for (const entry of splitList(value)) if (pattern.test(entry)) return entry;
  return null;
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
function normalizeDate(value) {
  if (!value) return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return match[1] + "-" + match[2] + "-" + match[3];
  const yearOnly = String(value).match(/^(\d{4})-\d{2}-\d{2}T/);
  return yearOnly ? yearOnly[1] + "-01-01" : null;
}

export function parseWikidataBindings(payload, options = {}) {
  const bindings = payload?.results?.bindings;
  if (!Array.isArray(bindings)) throw new Error("Wikidata returned an invalid SPARQL JSON response.");
  const unique = new Map();
  for (const binding of bindings) {
    const qid = parseQid(bindingValue(binding, "item"));
    const mediaTypes = splitList(bindingValue(binding, "mediaTypes"));
    const mediaType = MEDIA_TYPE_PRIORITY.find((value) => mediaTypes.includes(value));
    if (!qid || !mediaType) continue;
    const titleRu = clip(bindingValue(binding, "ru"), 500);
    const titleEn = clip(bindingValue(binding, "en"), 500);
    const titleJa = clip(bindingValue(binding, "ja"), 500);
    const descriptionRu = clip(bindingValue(binding, "descriptionRu"), 800);
    const descriptionEn = clip(bindingValue(binding, "descriptionEn"), 800);
    const publishedAt = normalizeDate(bindingValue(binding, "publishedAt"));
    const anilistAnime = pickExternalNumber(bindingValue(binding, "anilistAnimeIds"), /^[1-9][0-9]{0,9}$/);
    const anilistManga = pickExternalNumber(bindingValue(binding, "anilistMangaIds"), /^[1-9][0-9]{0,9}$/);
    const malAnime = pickExternalNumber(bindingValue(binding, "malAnimeIds"), /^[1-9][0-9]{0,9}$/);
    const malManga = pickExternalNumber(bindingValue(binding, "malMangaIds"), /^[1-9][0-9]{0,9}$/);
    const aliases = [...new Set(splitList(bindingValue(binding, "aliases")).map((entry) => clip(entry, 300)).filter(Boolean))].slice(0, 40);
    const sitelinks = {};
    for (const [lang, key] of [["ru", "sitelinkRu"], ["en", "sitelinkEn"], ["ja", "sitelinkJa"]]) {
      const url = safeHttpUrl(bindingValue(binding, key));
      if (url && url.length <= 1000) sitelinks[lang] = url;
    }
    const externalIds = { wikidata: qid };
    if (anilistAnime) externalIds.anilist_anime = anilistAnime;
    if (anilistManga) externalIds.anilist_manga = anilistManga;
    if (malAnime) externalIds.mal_anime = malAnime;
    if (malManga) externalIds.mal_manga = malManga;
    const sourceUrl = "https://www.wikidata.org/wiki/" + qid;
    unique.set(qid, {
      qid,
      canonicalKey: "wikidata:" + qid,
      sourceKey: "wikidata",
      mediaType,
      titlePrimary: titleRu || titleEn || titleJa || null,
      titleRu,
      titleEn,
      titleOriginal: titleJa,
      descriptionRu,
      descriptionEn,
      publishedAt,
      sourceUrl,
      metadata: {
        source: "wikidata",
        wikidata_qid: qid,
        external_ids: externalIds,
        // Legacy flat keys stay for older readers; typed external_ids is authoritative.
        anilist_id: anilistAnime || anilistManga || null,
        mal_id: malAnime || malManga || null,
        source_media_types: mediaTypes,
        labels: { ru: titleRu, en: titleEn, ja: titleJa },
        descriptions: { ru: descriptionRu, en: descriptionEn },
        aliases,
        sitelinks,
        publication_date: publishedAt,
        query_task: typeof options.taskId === "string" ? options.taskId : null,
        fetched_at: typeof options.fetchedAt === "string" ? options.fetchedAt : null,
        source_url: sourceUrl,
        license: "CC0",
        usage_scope: "metadata_only",
      },
    });
  }
  // Match SPARQL's lexical IRI ordering. The last QID is used as the next keyset cursor.
  return [...unique.values()].sort((a, b) => (a.qid < b.qid ? -1 : a.qid > b.qid ? 1 : 0));
}
export function allocateGroupLimits(total) {
  const limit = Number(total);
  if (!Number.isInteger(limit) || limit < 200 || limit > 500) throw new RangeError("Radar limit must be an integer from 200 to 500.");
  const allocation = { anime: Math.floor(limit * 0.4), comics: Math.floor(limit * 0.45) };
  allocation.novels = limit - allocation.anime - allocation.comics;
  return allocation;
}
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null || value === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : null;
}
export async function fetchWikidataPage({
  query, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now, maxAttempts = 3, onRequest = () => {}, deadlineMs = 0,
  userAgent = USER_AGENT,
  onRetry = () => {},
}) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let response;
    try {
      onRequest();
      response = await fetchImpl("https://query.wikidata.org/sparql?query=" + encodeURIComponent(query) + "&format=json", {
        method: "GET",
        headers: { Accept: "application/sparql-results+json", "User-Agent": userAgent },
        signal: AbortSignal.timeout(55_000),
      });
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts - 1) break;
      const waitMs = Math.min(30_000, 1_500 * (2 ** attempt)) + Math.floor(Math.random() * 500);
      if (deadlineMs && now() + waitMs >= deadlineMs) {
        lastError = new Error("Wikidata retry would exceed the run deadline.");
        break;
      }
      onRetry({ attempt, waitMs, reason: "network" });
      await sleep(waitMs);
      continue;
    }
    if (response.ok) return parseWikidataBindings(await response.json());
    const status = response.status;
    lastError = new Error("Wikidata HTTP " + status);
    if (![429, 500, 502, 503, 504].includes(status) || attempt === maxAttempts - 1) break;
    const retryAfterMs = parseRetryAfter(response.headers?.get?.("Retry-After"), now());
    const waitMs = retryAfterMs !== null ? Math.min(60_000, retryAfterMs) : Math.min(30_000, 1_500 * (2 ** attempt)) + Math.floor(Math.random() * 500);
    if (deadlineMs && now() + waitMs >= deadlineMs) {
      lastError = new Error(retryAfterMs !== null ? "Retry-After would exceed the run deadline." : "Wikidata retry would exceed the run deadline.");
      break;
    }
    onRetry({ attempt, waitMs, status, reason: "http" });
    await sleep(waitMs);
  }
  throw lastError;
}
