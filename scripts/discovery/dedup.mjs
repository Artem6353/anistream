// AniNova Discovery — Cross-source deduplication.
//
// Matches candidates from different sources (Wikidata, AniList) by
// external IDs and title similarity to avoid duplicate works.

export function normalizeTitle(title) {
  if (!title || typeof title !== "string") return "";
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function titleSimilarity(a, b) {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;

  // Simple Jaccard similarity on word sets
  const wordsA = new Set(na.split(" "));
  const wordsB = new Set(nb.split(" "));
  const intersection = new Set([...wordsA].filter((w) => wordsB.has(w)));
  const union = new Set([...wordsA, ...wordsB]);
  return union.size > 0 ? intersection.size / union.size : 0;
}

export function findDuplicate(candidate, existingWorks, threshold = 0.8) {
  if (!candidate || !existingWorks || !existingWorks.length) return null;

  for (const work of existingWorks) {
    // Check canonical key match
    if (work.canonical_key === candidate.canonicalKey) return work;

    // Check title similarity
    const sim = titleSimilarity(candidate.titlePrimary, work.title_primary);
    if (sim >= threshold && candidate.mediaType === work.media_type) {
      return work;
    }

    // Check external ID match (AniList ID in metadata)
    if (candidate.metadata?.anilist_id && work.metadata?.anilist_id) {
      if (candidate.metadata.anilist_id === work.metadata.anilist_id) return work;
    }

    // Check Wikidata QID match
    if (candidate.qid && work.metadata?.wikidata_qid) {
      if (candidate.qid === work.metadata.wikidata_qid) return work;
    }
  }

  return null;
}

export function mergeCandidateWithWork(candidate, work) {
  return {
    ...work,
    // Prefer non-null titles from candidate
    title_primary: work.title_primary || candidate.titlePrimary,
    title_en: work.title_en || candidate.titleEn,
    title_ru: work.title_ru || candidate.titleRu,
    title_original: work.title_original || candidate.titleOriginal,
    // Merge metadata
    metadata: {
      ...work.metadata,
      ...candidate.metadata,
      sources: [...new Set([...(work.metadata?.sources || []), candidate.sourceUrl ? candidate.sourceUrl : null].filter(Boolean))],
    },
    // Update source info
    source_key: work.source_key || candidate.sourceKey || "multi",
    source_url: work.source_url || candidate.sourceUrl,
  };
}

export function deduplicateCandidates(candidates, existingWorks = []) {
  const seen = new Set();
  const unique = [];
  const duplicates = [];

  for (const candidate of candidates) {
    const dup = findDuplicate(candidate, existingWorks);
    if (dup) {
      duplicates.push({ candidate, existing: dup });
      continue;
    }

    const key = candidate.canonicalKey || candidate.qid;
    if (seen.has(key)) {
      duplicates.push({ candidate, existing: null });
      continue;
    }
    seen.add(key);
    unique.push(candidate);
  }

  return { unique, duplicates };
}
