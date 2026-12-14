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
/**
 * @param {{ group: string, afterQid?: string | null, limit?: number }} options
 */
export function buildWikidataQuery({ group, afterQid = null, limit = 100 }) {
  const classes = TYPE_GROUPS[group];
  if (!classes) throw new Error("Unsupported discovery group: " + group);
  const pageLimit = safeLimit(limit);
  if (afterQid !== null && !/^Q[1-9][0-9]*$/.test(String(afterQid))) throw new Error("Invalid Wikidata cursor.");
  const values = classes.map(([qid, type]) => `(wd:${qid} "${type}")`).join("\n    ");
  const cursorFilter = afterQid
    ? `FILTER(STR(?item) > "http://www.wikidata.org/entity/${afterQid}")`
    : "";
  return `SELECT
  ?item
  (GROUP_CONCAT(DISTINCT ?mappedType; separator="|") AS ?mediaTypes)
  (MIN(?labelRu) AS ?ru)
  (MIN(?labelEn) AS ?en)
  (MIN(?labelJa) AS ?ja)
  (MIN(?descriptionRu) AS ?descriptionRu)
  (MIN(?descriptionEn) AS ?descriptionEn)
  (MIN(?publishedAt) AS ?publishedAt)
WHERE {
  VALUES (?class ?mappedType) {
    ${values}
  }
  ?item wdt:P31/wdt:P279* ?class.
  ${cursorFilter}
  OPTIONAL { ?item rdfs:label ?labelRu. FILTER(LANG(?labelRu) = "ru") }
  OPTIONAL { ?item rdfs:label ?labelEn. FILTER(LANG(?labelEn) = "en") }
  OPTIONAL { ?item rdfs:label ?labelJa. FILTER(LANG(?labelJa) = "ja") }
  OPTIONAL { ?item schema:description ?descriptionRu. FILTER(LANG(?descriptionRu) = "ru") }
  OPTIONAL { ?item schema:description ?descriptionEn. FILTER(LANG(?descriptionEn) = "en") }
  OPTIONAL { ?item wdt:P577 ?publishedAt. }
}
GROUP BY ?item
ORDER BY ?item
LIMIT ${pageLimit}`;
}
function bindingValue(binding, key) {
  const value = binding?.[key]?.value;
  return typeof value === "string" ? value.trim() : null;
}
export function parseWikidataBindings(payload) {
  const bindings = payload?.results?.bindings;
  if (!Array.isArray(bindings)) throw new Error("Wikidata returned an invalid SPARQL JSON response.");
  const unique = new Map();
  for (const binding of bindings) {
    const qid = parseQid(bindingValue(binding, "item"));
    const mediaTypes = (bindingValue(binding, "mediaTypes") ?? "").split("|").map((value) => value.trim()).filter(Boolean);
    const mediaType = MEDIA_TYPE_PRIORITY.find((value) => mediaTypes.includes(value));
    if (!qid || !mediaType) continue;
    const titleRu = bindingValue(binding, "ru");
    const titleEn = bindingValue(binding, "en");
    const titleJa = bindingValue(binding, "ja");
    const publishedAtRaw = bindingValue(binding, "publishedAt");
    const publishedAt = publishedAtRaw && /^\d{4}(-\d{2}(-\d{2})?)?/.test(publishedAtRaw) ? publishedAtRaw.slice(0, 10) : null;
    unique.set(qid, {
      qid,
      canonicalKey: "wikidata:" + qid,
      mediaType,
      titlePrimary: titleRu || titleEn || titleJa || null,
      titleRu,
      titleEn,
      titleOriginal: titleJa,
      descriptionRu: bindingValue(binding, "descriptionRu"),
      descriptionEn: bindingValue(binding, "descriptionEn"),
      publishedAt,
      sourceUrl: "https://www.wikidata.org/wiki/" + qid,
      metadata: {
        wikidata_qid: qid,
        source_media_types: mediaTypes,
        labels: { ru: titleRu, en: titleEn, ja: titleJa },
        descriptions: { ru: bindingValue(binding, "descriptionRu"), en: bindingValue(binding, "descriptionEn") },
        publication_date: publishedAt,
        license: "CC0",
        usage_scope: "metadata_only",
      },
    });
  }
  // Match SPARQL's lexical IRI ordering. The last QID is used as the next keyset cursor.
  return [...unique.values()].sort((a, b) => a.qid < b.qid ? -1 : a.qid > b.qid ? 1 : 0);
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
  userAgent = "AniNovaRadar/1.0 (https://github.com/Artem6353/anistream)",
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
    if (![429,500,502,503,504].includes(status) || attempt === maxAttempts - 1) break;
    const serverWait = parseRetryAfter(response.headers.get("retry-after"), now());
    const waitMs = serverWait ?? (Math.min(30_000, 1_500 * (2 ** attempt)) + Math.floor(Math.random() * 500));
    if (deadlineMs && now() + waitMs >= deadlineMs) {
      lastError = new Error("Wikidata Retry-After would exceed the run deadline.");
      break;
    }
    onRetry({ attempt, waitMs, status, reason: "http" });
    await sleep(waitMs);
  }
  throw lastError ?? new Error("Wikidata request failed.");
}
