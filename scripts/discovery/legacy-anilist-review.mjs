/**
 * W5 legacy AniList works manual-review planner (pure, read-only, no I/O).
 *
 * 100 works created in the staging discovery run of 2026-12-30 23:24Z carry
 * the legacy canonical key `anilist:<id>` (no media family) and have no
 * external_ids / dedup_review. The current AniList adapter emits typed keys
 * `anilist:<anime|manga>:<id>`, so those rows can never match a new candidate
 * by canonical key. This planner classifies every legacy work and PROPOSES a
 * manual action. It never merges anything and never classifies by title:
 * identity comes only from the canonical key, typed external_ids and the
 * catalog anilist_id. Applying the plan is a separate owner-approved step
 * that requires a fresh backup + restore rehearsal first.
 */

const LEGACY_RE = /^anilist:(\d+)$/;
const TYPED_RE = /^anilist:(anime|manga):(\d+)$/;

/**
 * @param {unknown} key
 * @returns {{ id: number } | null}
 */
export function parseLegacyAniListKey(key) {
  if (typeof key !== "string") return null;
  const match = LEGACY_RE.exec(key);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? { id } : null;
}

/**
 * @param {unknown} key
 * @returns {{ family: "anime" | "manga", id: number } | null}
 */
export function parseTypedAniListKey(key) {
  if (typeof key !== "string") return null;
  const match = TYPED_RE.exec(key);
  if (!match) return null;
  const id = Number(match[2]);
  return Number.isSafeInteger(id) && id > 0 ? { family: /** @type {"anime" | "manga"} */ (match[1]), id } : null;
}

/**
 * Typed key proposal derived from the work's media_type only. Returns null
 * when the work is neither anime nor manga (never guess from the title).
 * @param {{ canonical_key?: unknown, media_type?: unknown }} work
 */
export function proposedTypedAniListKey(work) {
  const legacy = parseLegacyAniListKey(work?.canonical_key);
  if (!legacy) return null;
  const family = work.media_type === "anime" || work.media_type === "manga" ? work.media_type : null;
  return family ? `anilist:${family}:${legacy.id}` : null;
}

/**
 * @typedef {{
 *   id?: string, canonical_key: string, media_type?: string | null, part_kind?: string | null,
 *   title_primary?: string | null, title_original?: string | null, title_ru?: string | null, title_en?: string | null,
 *   source_key?: string | null, source_url?: string | null, metadata_status?: string | null,
 *   publication_review_status?: string | null, first_seen_at?: string | null, last_seen_at?: string | null,
 *   external_ids?: Record<string, unknown> | null, dedup_review?: unknown, legacy_anilist_id?: unknown, legacy_mal_id?: unknown
 * }} WorkRow
 * @typedef {{
 *   anilist_id?: number | string | null, slug?: string | null, title_ru?: string | null,
 *   year?: number | string | null, format?: string | null, status?: string | null
 * }} CatalogRow
 */

/**
 * Classify all legacy AniList works in the snapshot.
 * @param {{ works?: WorkRow[], catalog?: CatalogRow[] }} snapshot
 */
export function buildLegacyAniListReview(snapshot) {
  const works = Array.isArray(snapshot?.works) ? snapshot.works : [];
  const catalog = Array.isArray(snapshot?.catalog) ? snapshot.catalog : [];

  /** @type {Map<string, WorkRow>} */
  const typedByKey = new Map();
  for (const work of works) {
    if (parseTypedAniListKey(work?.canonical_key)) typedByKey.set(work.canonical_key, work);
  }
  /** @type {Map<number, CatalogRow>} */
  const catalogByAniList = new Map();
  for (const row of catalog) {
    const id = Number(row?.anilist_id);
    if (Number.isSafeInteger(id) && id > 0 && !catalogByAniList.has(id)) catalogByAniList.set(id, row);
  }

  /** @type {Array<Record<string, unknown>>} */
  const items = [];
  for (const work of works) {
    const legacy = parseLegacyAniListKey(work?.canonical_key);
    if (!legacy) continue;
    const proposedKey = proposedTypedAniListKey(work);
    const duplicate = proposedKey ? typedByKey.get(proposedKey) ?? null : null;
    const catalogMatch = catalogByAniList.get(legacy.id) ?? null;
    const externalIds = work.external_ids && typeof work.external_ids === "object" ? work.external_ids : null;
    const action = duplicate ? "manual-merge-review" : proposedKey ? "manual-rekey-review" : "manual-review";
    items.push({
      work_id: work.id ?? null,
      current_key: work.canonical_key,
      anilist_id: legacy.id,
      media_type: work.media_type ?? null,
      part_kind: work.part_kind ?? null,
      title_primary: work.title_primary ?? null,
      title_original: work.title_original ?? null,
      source_url: work.source_url ?? null,
      metadata_status: work.metadata_status ?? null,
      publication_review_status: work.publication_review_status ?? null,
      first_seen_at: work.first_seen_at ?? null,
      has_external_ids: Boolean(externalIds && Object.keys(externalIds).length > 0),
      has_dedup_review: work.dedup_review !== null && work.dedup_review !== undefined,
      proposed_key: proposedKey,
      duplicate_of_typed_work: duplicate ? { id: duplicate.id ?? null, canonical_key: duplicate.canonical_key, title_primary: duplicate.title_primary ?? null } : null,
      catalog_match: catalogMatch
        ? {
            slug: catalogMatch.slug ?? null,
            title_ru: catalogMatch.title_ru ?? null,
            year: catalogMatch.year ?? null,
            format: catalogMatch.format ?? null,
            status: catalogMatch.status ?? null,
          }
        : null,
      action,
      auto_merge: false,
      proposed: proposedKey && !duplicate ? { canonical_key: proposedKey } : null,
      risk: duplicate
        ? "medium: two discovery works describe the same AniList id; manual merge only (mergeCandidateWithWork), no auto-merge"
        : proposedKey
          ? "medium: canonical key rename; re-key must be done in an owner-approved forward migration after backup/PITR"
          : "low: media_type is not anime/manga; keep the key and review manually",
      rollback: `restore canonical_key = ${work.canonical_key}`,
      requires_backup: true,
      requires_owner_approval: true,
    });
  }

  const byFamily = { anime: 0, manga: 0, unknown: 0 };
  let catalogMatches = 0;
  let typedTotal = 0;
  for (const work of works) {
    if (parseTypedAniListKey(work?.canonical_key)) typedTotal += 1;
  }
  for (const item of items) {
    if (item.media_type === "anime" || item.media_type === "manga") byFamily[item.media_type] += 1;
    else byFamily.unknown += 1;
    if (item.catalog_match) catalogMatches += 1;
  }

  return {
    readOnly: true,
    appliesWrites: false,
    worksScanned: works.length,
    counts: {
      totalWorks: works.length,
      legacyAniList: items.length,
      typedAniList: typedTotal,
      rekeyCandidates: items.filter((item) => item.action === "manual-rekey-review").length,
      mergeCandidates: items.filter((item) => item.action === "manual-merge-review").length,
      unknownMediaType: items.filter((item) => item.action === "manual-review").length,
      catalogMatches,
      catalogMissing: items.filter((item) => item.catalog_match === null).length,
      withExternalIds: items.filter((item) => item.has_external_ids).length,
      withDedupReview: items.filter((item) => item.has_dedup_review).length,
      byFamily,
    },
    items,
  };
}
