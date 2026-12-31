// AniNova Discovery — Cross-source identity resolution and deduplication (W4).
//
// Decision levels:
//   exact     — the same source-scoped canonical identity, or a shared verified
//               external ID (e.g. AniList idMal claim == Wikidata P4086/P4087 ID).
//               Safe to merge into the existing work.
//   strong    — normalized title/alias equality + same media family + at least one
//               more agreeing attribute (year or format). Manual review only.
//   ambiguous — title similarity only, missing corroboration, or conflicting
//               identifiers/format/year. Never merged automatically.
//
// Title similarity alone NEVER triggers an automatic merge. AniList source IDs and
// Wikidata QIDs stay separate: "anilist:<id>" and "wikidata:<QID>" never prove a
// shared identity, and an "AL<id>" qid is never treated as a Wikidata QID.

const ID_RE = Object.freeze({
  anilist: /^[1-9][0-9]{0,9}$/,
  mal: /^[1-9][0-9]{0,9}$/,
  wikidata: /^Q[1-9][0-9]*$/,
});
const IDENTITY_KEY_RE = /^(?:(?:anilist|mal)_(?:anime|manga)|wikidata)$/;
const MANGA_FAMILY_TYPES = new Set(["manga", "manhwa", "manhua", "webtoon", "comic", "novel", "light_novel", "web_novel"]);

// Confidence attached to a provenance entry per discovery source (same values the
// radar adapter stamps on newly created works).
export const SOURCE_CONFIDENCE = Object.freeze({ anilist: 0.7, wikidata: 0.6 });

export function mediaFamily(mediaType) {
  const value = String(mediaType ?? "").toLowerCase();
  if (value === "anime") return "anime";
  if (MANGA_FAMILY_TYPES.has(value)) return "manga";
  return "other";
}

export function identityType(kind, mediaType) {
  if (kind === "wikidata") return "wikidata";
  if (kind !== "anilist" && kind !== "mal") return null;
  const family = mediaFamily(mediaType);
  return kind + "_" + (family === "manga" ? "manga" : "anime");
}

function validIdentityValue(type, value) {
  const kind = String(type).split("_")[0];
  return typeof value === "string" && ID_RE[kind] && ID_RE[kind].test(value) ? value : null;
}

/**
 * Derive source-scoped identities from a normalized candidate (camelCase) or a
 * discovery.works row (snake_case). Accepts metadata.external_ids plus legacy
 * metadata.anilist_id / metadata.mal_id / metadata.wikidata_qid and canonical keys.
 * @param {any} entity
 * @returns {Record<string, string>}
 */
export function deriveIdentities(entity) {
  const out = {};
  const metadata = entity && typeof entity.metadata === "object" && entity.metadata ? entity.metadata : {};
  const family = mediaFamily(entity?.mediaType ?? entity?.media_type);
  const put = (type, value) => {
    if (!type || !IDENTITY_KEY_RE.test(type)) return;
    const clean = validIdentityValue(type, value == null ? null : String(value));
    if (clean) out[type] = clean;
  };

  const ext = metadata.external_ids;
  if (ext && typeof ext === "object") {
    for (const [key, value] of Object.entries(ext)) put(key, value);
  }
  put(identityType("anilist", family), metadata.anilist_id);
  put(identityType("mal", family), metadata.mal_id);
  put("wikidata", metadata.wikidata_qid);
  if (typeof entity?.qid === "string" && ID_RE.wikidata.test(entity.qid)) put("wikidata", entity.qid);

  const canonical = String(entity?.canonicalKey ?? entity?.canonical_key ?? "");
  const wikidataMatch = canonical.match(/^wikidata:(Q[1-9][0-9]*)$/);
  if (wikidataMatch) put("wikidata", wikidataMatch[1]);
  const anilistMatch = canonical.match(/^anilist:(?:(anime|manga):)?([1-9][0-9]*)$/);
  if (anilistMatch) {
    const canonicalFamily = anilistMatch[1] ?? family;
    put("anilist_" + (canonicalFamily === "manga" ? "manga" : "anime"), anilistMatch[2]);
  }

  return out;
}

export function identityList(identities) {
  return Object.entries(identities || {})
    .filter(([type, value]) => IDENTITY_KEY_RE.test(type) && validIdentityValue(type, value))
    .map(([type, value]) => ({ type, value }))
    .sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
}

const CYRILLIC = Object.freeze({
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i",
  й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t",
  у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y",
  ь: "", э: "e", ю: "yu", я: "ya", і: "i", ї: "yi", є: "ye", ґ: "g",
});

/** Unicode/punctuation/diacritics/whitespace normalization + Cyrillic transliteration. */
export function normalizeTitle(title) {
  if (!title || typeof title !== "string") return "";
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/[а-яёіїєґ]/g, (ch) => CYRILLIC[ch] ?? ch)
    .replace(/\s+/g, " ")
    .trim();
}

export function titleSimilarity(a, b) {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const wordsA = new Set(na.split(" "));
  const wordsB = new Set(nb.split(" "));
  const intersection = [...wordsA].filter((w) => wordsB.has(w));
  const union = new Set([...wordsA, ...wordsB]);
  return union.size > 0 ? intersection.length / union.size : 0;
}

export function titlesOf(entity) {
  const metadata = entity?.metadata && typeof entity.metadata === "object" ? entity.metadata : {};
  const labels = metadata.labels && typeof metadata.labels === "object" ? Object.values(metadata.labels) : [];
  const aliases = Array.isArray(metadata.aliases) ? metadata.aliases : [];
  const synonyms = Array.isArray(metadata.synonyms) ? metadata.synonyms : [];
  return [
    entity?.titlePrimary ?? entity?.title_primary,
    entity?.titleOriginal ?? entity?.title_original,
    entity?.titleEn ?? entity?.title_en,
    entity?.titleRu ?? entity?.title_ru,
    ...aliases, ...synonyms, ...labels,
  ].filter((value) => typeof value === "string" && value.trim());
}

export function yearOf(entity) {
  const metadata = entity?.metadata && typeof entity.metadata === "object" ? entity.metadata : {};
  const raw = entity?.publishedAt ?? entity?.published_at ?? metadata.publication_date ?? metadata.start_date ?? metadata.season_year ?? null;
  const match = String(raw ?? "").match(/^(\d{4})/);
  const year = match ? Number(match[1]) : null;
  return Number.isInteger(year) && year >= 1800 && year <= 2200 ? year : null;
}

const FORMAT_ALIASES = Object.freeze({
  tv: "tv", tv_short: "tv", season: "tv", main: "tv",
  movie: "film", film: "film",
  ova: "ova", ona: "ona", special: "special", music: "music",
  manga: "manga", manga_series: "manga", manhwa_series: "manga", manhua_series: "manga", webtoon_series: "manga",
  novel: "novel", novel_series: "novel", light_novel: "light_novel", light_novel_series: "light_novel", web_novel: "web_novel",
  one_shot: "one_shot",
});

export function formatKind(entity) {
  const metadata = entity?.metadata && typeof entity.metadata === "object" ? entity.metadata : {};
  const explicit = entity?.format ?? metadata.format ?? null;
  const partKind = entity?.part_kind ?? entity?.partKind ?? null;
  // "main" is the generic part kind for every work; it must not imply a TV format.
  const raw = explicit ?? (partKind && partKind !== "main" ? partKind : null);
  if (!raw) return null;
  return FORMAT_ALIASES[String(raw).toLowerCase()] ?? null;
}

// The identity type owned by the record's own source (wikidata / anilist_<family>),
// derived from its canonical key, source_key or metadata.source.
export function nativeIdentityType(entity) {
  const canonical = String(entity?.canonicalKey ?? entity?.canonical_key ?? "");
  if (/^wikidata:Q[1-9][0-9]*$/.test(canonical)) return "wikidata";
  const anilist = canonical.match(/^anilist:(?:(anime|manga):)?[1-9][0-9]*$/);
  if (anilist) {
    const family = anilist[1] ?? (mediaFamily(entity?.mediaType ?? entity?.media_type) === "manga" ? "manga" : "anime");
    return "anilist_" + family;
  }
  const source = String(entity?.sourceKey ?? entity?.source_key ?? entity?.metadata?.source ?? "");
  if (source === "wikidata") return "wikidata";
  if (source === "anilist") return "anilist_" + (mediaFamily(entity?.mediaType ?? entity?.media_type) === "manga" ? "manga" : "anime");
  return null;
}

/**
 * Compare a candidate with an existing work-like object.
 * Returns null (no signal) or { decision, reason, matchedWorkId, ... }.
 */
export function matchDecision(candidate, work, options = {}) {
  const threshold = typeof options.threshold === "number" ? options.threshold : 0.82;
  if (!candidate || !work) return null;
  const matchedWorkId = work.id ?? null;
  const candidateIdentities = deriveIdentities(candidate);
  const workIdentities = deriveIdentities(work);

  const candidateCanonical = candidate.canonicalKey ?? null;
  const workCanonical = work.canonical_key ?? work.canonicalKey ?? null;
  const sameCanonical = Boolean(candidateCanonical && workCanonical && candidateCanonical === workCanonical);

  // A type that is the native (owning) source of BOTH records is an identity of
  // the record itself: two different Wikidata QIDs / AniList IDs are two distinct
  // source entries, not a conflicting identifier. Any other shared type with a
  // different value (e.g. mal_anime on a Wikidata work vs on an AniList work) is
  // a real conflict and never merges.
  const candidateNative = nativeIdentityType(candidate);
  const workNative = nativeIdentityType(work);
  const isNativePair = (type) => Boolean(candidateNative && workNative && type === candidateNative && type === workNative);
  const shared = Object.keys(candidateIdentities).filter((type) => workIdentities[type] && workIdentities[type] === candidateIdentities[type]);
  const conflicts = Object.keys(candidateIdentities).filter((type) => workIdentities[type] && workIdentities[type] !== candidateIdentities[type] && !isNativePair(type));
  const candidateFamily = mediaFamily(candidate.mediaType ?? candidate.media_type);
  const workFamily = mediaFamily(work.media_type ?? work.mediaType);

  // The same source-scoped canonical key is always the same work record. External-ID
  // drift on that record is recorded in metadata.conflicts by mergeCandidateWithWork.
  if (sameCanonical) {
    if (candidateFamily !== "other" && workFamily !== "other" && candidateFamily !== workFamily) {
      return { decision: "ambiguous", reason: "media_family_conflict", matchedWorkId };
    }
    return { decision: "exact", reason: "same_canonical_key", identities: shared, matchedWorkId };
  }
  // A shared identity type with a DIFFERENT value means the records disagree — never merge.
  if (conflicts.length) {
    return {
      decision: "ambiguous", reason: "conflicting_identity", matchedWorkId,
      conflicts: conflicts.map((type) => ({ type, candidate: candidateIdentities[type], existing: workIdentities[type] })),
    };
  }
  if (shared.length) {
    if (candidateFamily !== "other" && workFamily !== "other" && candidateFamily !== workFamily) {
      return { decision: "ambiguous", reason: "media_family_conflict", matchedWorkId, shared };
    }
    return {
      decision: "exact",
      reason: "shared_external_id",
      identities: shared,
      matchedWorkId,
    };
  }
  if (candidateFamily !== "other" && workFamily !== "other" && candidateFamily !== workFamily) return null;

  const candidateTitles = new Set(titlesOf(candidate).map(normalizeTitle).filter((value) => value.length >= 2));
  const workTitles = [...new Set(titlesOf(work).map(normalizeTitle).filter((value) => value.length >= 2))];
  const titleMatch = workTitles.find((title) => candidateTitles.has(title)) ?? null;

  if (titleMatch) {
    const candidateYear = yearOf(candidate);
    const workYear = yearOf(work);
    const yearConflict = candidateYear !== null && workYear !== null && Math.abs(candidateYear - workYear) > 1;
    const yearAgree = candidateYear !== null && workYear !== null && !yearConflict;
    const candidateFormat = formatKind(candidate);
    const workFormat = formatKind(work);
    const formatConflict = candidateFormat !== null && workFormat !== null && candidateFormat !== workFormat;
    const formatAgree = candidateFormat !== null && workFormat !== null && !formatConflict;
    if (formatConflict || yearConflict) {
      return {
        decision: "ambiguous",
        reason: formatConflict ? "format_conflict" : "year_conflict",
        matchedWorkId, normalizedTitle: titleMatch,
        signals: { year: [candidateYear, workYear], format: [candidateFormat, workFormat] },
      };
    }
    if (yearAgree || formatAgree) {
      return {
        decision: "strong", reason: "title_plus_corroboration", matchedWorkId, normalizedTitle: titleMatch,
        signals: { title: true, media_family: candidateFamily, year: yearAgree ? [candidateYear, workYear] : null, format: formatAgree ? [candidateFormat, workFormat] : null },
      };
    }
    return { decision: "ambiguous", reason: "title_only_without_corroboration", matchedWorkId, normalizedTitle: titleMatch };
  }

  let similarity = 0;
  for (const a of candidateTitles) for (const b of workTitles) similarity = Math.max(similarity, titleSimilarity(a, b));
  if (similarity >= threshold) {
    return { decision: "ambiguous", reason: "title_similarity_only", matchedWorkId, similarity: Number(similarity.toFixed(3)) };
  }
  return null;
}

/** Backwards-compatible helper: returns the existing work only for EXACT matches. */
export function findDuplicate(candidate, existingWorks, threshold = 0.82) {
  if (!candidate || !Array.isArray(existingWorks) || !existingWorks.length) return null;
  for (const work of existingWorks) {
    const decision = matchDecision(candidate, work, { threshold });
    if (decision?.decision === "exact") return work;
  }
  return null;
}

/**
 * Deduplicate a candidate list against existing works and itself.
 * Only EXACT matches are removed from unique. strong/ambiguous decisions are
 * reported separately (manual review) and never merged automatically.
 */
export function deduplicateCandidates(candidates, existingWorks = [], options = {}) {
  const threshold = typeof options.threshold === "number" ? options.threshold : 0.82;
  const unique = [];
  const duplicates = [];
  const strong = [];
  const ambiguous = [];
  const seenKeys = new Set();
  const seenIdentities = new Map();

  for (const candidate of candidates) {
    let exact = null;
    let review = null;
    for (const work of existingWorks) {
      const decision = matchDecision(candidate, work, { threshold });
      if (!decision) continue;
      if (decision.decision === "exact") { exact = { existing: work, decision }; break; }
      if (!review || (review.decision.decision !== "strong" && decision.decision === "strong")) review = { existing: work, decision };
    }
    if (!exact) {
      const candidateKey = candidate.canonicalKey ?? candidate.qid ?? null;
      if (candidateKey && seenKeys.has(candidateKey)) {
        duplicates.push({ candidate, existing: null, reason: "duplicate_in_batch_canonical_key" });
        continue;
      }
      const identities = deriveIdentities(candidate);
      const sharedTypes = Object.entries(identities)
        .filter(([type, value]) => seenIdentities.has(type + "=" + value))
        .map(([type]) => type);
      if (sharedTypes.length) {
        const sharedExternalIds = {};
        for (const type of sharedTypes) sharedExternalIds[type] = identities[type];
        const firstSeen = seenIdentities.get(sharedTypes[0] + "=" + identities[sharedTypes[0]]);
        exact = {
          existing: { id: null, canonical_key: firstSeen?.canonicalKey ?? null, metadata: { external_ids: sharedExternalIds } },
          decision: { decision: "exact", reason: "shared_external_id", identities: sharedTypes },
        };
      }
    }
    if (exact) {
      duplicates.push({ candidate, existing: exact.existing, reason: exact.decision.reason, identities: exact.decision.identities ?? [] });
      continue;
    }
    if (review) (review.decision.decision === "strong" ? strong : ambiguous).push({ candidate, existing: review.existing, decision: review.decision });
    const key = candidate.canonicalKey ?? candidate.qid ?? null;
    if (key) seenKeys.add(key);
    for (const [type, value] of Object.entries(deriveIdentities(candidate))) seenIdentities.set(type + "=" + value, candidate);
    unique.push(candidate);
  }

  return { unique, duplicates, strong, ambiguous };
}

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value : null;
}

function unionStrings(existing, incoming) {
  const out = [];
  const seen = new Set();
  for (const item of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (typeof item !== "string") continue;
    const key = normalizeTitle(item) || item;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Merge a normalized candidate into an existing work.
 * - never overwrites a filled RU title with a non-RU value (candidate.titleRu must be a real ru label);
 * - never overwrites a non-empty description with an empty or shorter one;
 * - keeps source provenance in metadata.sources as structured entries;
 * - records conflicting metadata in metadata.conflicts instead of silently choosing;
 * - is idempotent: applying the same candidate twice yields the same result.
 */
/**
 * @param {any} candidate
 * @param {any} work
 * @param {string | null} [observedAt]
 * @returns {any}
 */
export function mergeCandidateWithWork(candidate, work, observedAt = null) {
  const wMeta = work && typeof work.metadata === "object" && work.metadata ? work.metadata : {};
  const cMeta = candidate && typeof candidate.metadata === "object" && candidate.metadata ? candidate.metadata : {};
  const pick = (current, incoming) => nonEmpty(current) ?? nonEmpty(incoming) ?? null;

  const titlePrimary = pick(work?.title_primary ?? work?.titlePrimary, candidate?.titlePrimary);
  const titleOriginal = pick(work?.title_original ?? work?.titleOriginal, candidate?.titleOriginal);
  const titleEn = pick(work?.title_en ?? work?.titleEn, candidate?.titleEn);
  const titleRu = pick(work?.title_ru ?? work?.titleRu, candidate?.titleRu);

  const conflicts = Array.isArray(wMeta.conflicts) ? wMeta.conflicts.filter((entry) => entry && typeof entry === "object") : [];
  const addConflict = (entry) => {
    const key = stableStringify([entry.field, entry.kept ?? null, entry.seen ?? null]);
    if (!conflicts.some((existing) => stableStringify([existing.field, existing.kept ?? null, existing.seen ?? null]) === key)) conflicts.push(entry);
  };

  const workIdentities = deriveIdentities(work);
  const candidateIdentities = deriveIdentities(candidate);
  const mergedIdentities = { ...(wMeta.external_ids && typeof wMeta.external_ids === "object" ? wMeta.external_ids : {}), ...workIdentities };
  for (const [type, value] of Object.entries(candidateIdentities)) {
    if (mergedIdentities[type] && mergedIdentities[type] !== value) {
      addConflict({ field: "external_ids." + type, kept: mergedIdentities[type], seen: value, source: candidate?.sourceKey ?? cMeta.source ?? null });
    } else if (!mergedIdentities[type]) {
      mergedIdentities[type] = value;
    }
  }

  const sources = Array.isArray(wMeta.sources) ? [...wMeta.sources] : [];
  const sourceKey = candidate?.sourceKey ?? (candidate?.canonicalKey ? String(candidate.canonicalKey).split(":")[0] : null) ?? cMeta.source ?? null;
  // Provenance names the candidate's own (native) source identity first; other
  // attached external IDs stay in metadata.external_ids.
  const ownType = nativeIdentityType(candidate);
  const firstIdentity = (ownType && candidateIdentities[ownType] ? ownType : Object.keys(candidateIdentities).sort()[0]) ?? null;
  const provenance = {
    source: sourceKey,
    external_id: firstIdentity ? candidateIdentities[firstIdentity] : null,
    external_type: firstIdentity,
    source_url: candidate?.sourceUrl ?? null,
    fetched_at: observedAt ?? cMeta.fetched_at ?? null,
    language: nonEmpty(candidate?.titleRu) ? "ru" : nonEmpty(candidate?.titleEn) ? "en" : null,
    confidence: typeof cMeta.confidence === "number" ? cMeta.confidence : (SOURCE_CONFIDENCE[sourceKey] ?? null),
  };
  const provenanceKey = (entry) => [entry.source, entry.external_type, entry.external_id, entry.source_url].join("|");
  if (provenance.source && !sources.some((entry) => entry && typeof entry === "object" && provenanceKey(entry) === provenanceKey(provenance))) {
    sources.push(provenance);
  }

  const existingDescriptions = wMeta.descriptions && typeof wMeta.descriptions === "object" ? wMeta.descriptions : {};
  const descriptions = { ...existingDescriptions };
  for (const [language, seenRaw] of [["ru", candidate?.descriptionRu], ["en", candidate?.descriptionEn]]) {
    const seen = nonEmpty(seenRaw);
    const kept = nonEmpty(existingDescriptions[language]);
    if (!seen) continue;
    if (!kept) { descriptions[language] = seen; continue; }
    if (kept !== seen) addConflict({ field: "descriptions." + language, kept: kept.slice(0, 500), seen: seen.slice(0, 500), source: sourceKey });
  }

  const mergedMeta = { ...cMeta, ...wMeta };
  mergedMeta.external_ids = mergedIdentities;
  mergedMeta.sources = sources;
  if (Object.keys(descriptions).length) mergedMeta.descriptions = descriptions;
  for (const field of ["aliases", "synonyms", "genres"]) {
    mergedMeta[field] = unionStrings(wMeta[field], cMeta[field]);
    // Keep an empty array that either side already carried (new works copy the
    // adapter metadata as is), so the merge result is a fixed point at once;
    // only drop the key when neither side had it.
    if (!mergedMeta[field].length && !(field in wMeta) && !(field in cMeta)) delete mergedMeta[field];
  }
  if (conflicts.length) mergedMeta.conflicts = conflicts;

  // Legacy flat keys remain available for older readers; typed external_ids stays
  // authoritative. They are always recomputed from the merged identities so a
  // candidate's stale or conflicting flat key can never override the kept value
  // (and a re-run with the same candidate stays a no-op).
  const legacyKeys = [
    ["anilist_id", mergedIdentities.anilist_anime ?? mergedIdentities.anilist_manga ?? null],
    ["mal_id", mergedIdentities.mal_anime ?? mergedIdentities.mal_manga ?? null],
    ["wikidata_qid", mergedIdentities.wikidata ?? null],
  ];
  for (const [key, value] of legacyKeys) {
    if (value) mergedMeta[key] = value;
    else if (key in wMeta || key in cMeta) mergedMeta[key] = null;
    else delete mergedMeta[key];
  }

  const labels = { ...(cMeta.labels && typeof cMeta.labels === "object" ? cMeta.labels : {}), ...(wMeta.labels && typeof wMeta.labels === "object" ? wMeta.labels : {}) };
  for (const [language, value] of Object.entries(cMeta.labels && typeof cMeta.labels === "object" ? cMeta.labels : {})) {
    const seen = nonEmpty(value);
    if (!seen) continue;
    const kept = nonEmpty(labels[language]);
    if (kept && kept !== seen) addConflict({ field: "labels." + language, kept, seen, source: sourceKey });
  }
  for (const [language, value] of Object.entries(labels)) if (nonEmpty(value)) mergedMeta.labels = { ...(mergedMeta.labels || {}), [language]: nonEmpty(value) };
  if (conflicts.length) mergedMeta.conflicts = conflicts;

  return {
    ...work,
    canonical_key: work?.canonical_key ?? work?.canonicalKey ?? null,
    title_primary: titlePrimary,
    title_original: titleOriginal,
    title_ru: titleRu,
    title_en: titleEn,
    metadata: mergedMeta,
  };
}

/**
 * Returns the subset of fields that actually change when merging the candidate
 * into the work (empty object when the merge is a no-op — idempotent rerun).
 */
/**
 * @param {any} candidate
 * @param {any} work
 * @param {string | null} [observedAt]
 * @returns {Record<string, any>}
 */
export function buildMergePatch(candidate, work, observedAt = null) {
  const merged = mergeCandidateWithWork(candidate, work, observedAt);
  const patch = {};
  for (const field of ["title_primary", "title_original", "title_ru", "title_en"]) {
    const before = work?.[field] ?? null;
    if ((merged[field] ?? null) !== before) patch[field] = merged[field];
  }
  const beforeMeta = work?.metadata && typeof work.metadata === "object" ? work.metadata : {};
  if (stableStringify(merged.metadata) !== stableStringify(beforeMeta)) patch.metadata = merged.metadata;
  return patch;
}
