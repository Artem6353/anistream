/**
 * W4 catalog data-gap dry-run planner (pure, no I/O, no writes).
 *
 * The staging catalog uses sentinel values: year = 0 means "unknown year",
 * episodes_total = null means "unknown total". These helpers only *propose*
 * changes; nothing here mutates the database. Every group lists concrete IDs
 * with before/after values, risk and rollback so the staging write can be
 * reviewed and approved separately (after backup/PITR gate).
 */

/** @param {number|string|null|undefined} value */
function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * @typedef {{
 *   id: number, slug: string, title_ru?: string | null, status?: string | null,
 *   year?: number | string | null, episodes_total?: number | string | null, episodes_released?: number | string | null
 * }} TitleRow
 */

/**
 * Titles whose year is the "unknown" sentinel (0 or null). Never auto-filled:
 * the correct year must come from the source (AniList/Jikan), not from guessing.
 * @param {TitleRow[]} titles
 */
export function findUnknownYear(titles) {
  const rows = [];
  for (const t of titles) {
    const year = toNumber(t.year);
    if (year === null || year === 0) {
      rows.push({
        id: t.id,
        slug: t.slug,
        before: { year: t.year ?? null },
        proposed: null,
        action: 'manual-review',
        reason: 'year_unknown: source has no seasonYear; do not guess or use current year',
      });
    }
  }
  return rows;
}

/**
 * Ongoing titles with released episodes but zero episode rows.
 * @param {TitleRow[]} titles
 * @param {Map<number, number> | Record<string, number>} episodeCounts
 */
export function findReleasedWithoutEpisodes(titles, episodeCounts) {
  const countOf = countLookup(episodeCounts);
  const rows = [];
  for (const t of titles) {
    const released = toNumber(t.episodes_released) ?? 0;
    if (t.status === 'ongoing' && released > 0 && countOf(t.id) === 0) {
      rows.push({
        id: t.id,
        slug: t.slug,
        before: { episode_rows: 0, episodes_released: released, year: toNumber(t.year) ?? 0 },
        proposed: null,
        action: 'sync-episodes-repeat-run',
        reason: 'no episode rows; AniList airingSchedules did not cover these titles',
      });
    }
  }
  return rows;
}

/**
 * Titles with fewer episode rows than released episodes (AniList window is
 * ~100-250 recent/future entries for long-running weekly shows).
 * @param {TitleRow[]} titles
 * @param {Map<number, number> | Record<string, number>} episodeCounts
 */
export function findRowsLessThanReleased(titles, episodeCounts) {
  const countOf = countLookup(episodeCounts);
  const rows = [];
  for (const t of titles) {
    const released = toNumber(t.episodes_released) ?? 0;
    const rowsCount = countOf(t.id);
    if (released > 0 && rowsCount > 0 && rowsCount < released) {
      rows.push({
        id: t.id,
        slug: t.slug,
        before: { episode_rows: rowsCount, episodes_released: released },
        proposed: null,
        action: 'backfill-history-from-source',
        reason: 'source window limitation; history before the AniList window is missing',
      });
    }
  }
  return rows;
}

/**
 * Titles where episodes_total is known and smaller than episodes_released.
 * Total and released come from different sources (AniList vs Shikimori) and
 * contradict each other. Proposal: set episodes_total to null ("unknown") so
 * the UI stops showing "389 released of 24 total". The real total, if any,
 * must be confirmed from the source; the old value is kept for rollback.
 * @param {TitleRow[]} titles
 */
export function findTotalLessThanReleased(titles) {
  const rows = [];
  for (const t of titles) {
    const total = toNumber(t.episodes_total);
    const released = toNumber(t.episodes_released);
    if (total !== null && total > 0 && released !== null && released > total) {
      rows.push({
        id: t.id,
        slug: t.slug,
        before: { episodes_total: total, episodes_released: released },
        proposed: { episodes_total: null },
        action: 'set-episodes-total-null',
        risk: 'low: metadata contradiction; null = "total unknown" handled by lib/episodes.ts',
        rollback: `restore episodes_total = ${total} (before value from this plan entry)`,
      });
    }
  }
  return rows;
}

/** @param {Map<number, number> | Record<string, number>} counts */
function countLookup(counts) {
  if (counts instanceof Map) return (id) => counts.get(id) ?? 0;
  return (id) => Number(counts?.[id] ?? counts?.[String(id)] ?? 0) || 0;
}

/**
 * Count episode rows per anime_id from a list of episode rows.
 * @param {Array<{ anime_id?: number | string | null }>} episodes
 * @returns {Map<number, number>}
 */
export function countEpisodesByAnime(episodes) {
  const map = new Map();
  for (const row of episodes) {
    const id = toNumber(row.anime_id);
    if (id === null) continue;
    map.set(id, (map.get(id) ?? 0) + 1);
  }
  return map;
}

/**
 * Full dry-run plan. Read-only by construction: returns data only.
 * @param {TitleRow[]} titles
 * @param {Map<number, number> | Record<string, number>} episodeCounts
 */
export function buildDryRunPlan(titles, episodeCounts) {
  const groups = {
    unknownYear: findUnknownYear(titles),
    releasedWithoutEpisodes: findReleasedWithoutEpisodes(titles, episodeCounts),
    rowsLessThanReleased: findRowsLessThanReleased(titles, episodeCounts),
    totalLessThanReleased: findTotalLessThanReleased(titles),
  };
  return {
    readOnly: true,
    appliesWrites: false,
    titlesScanned: titles.length,
    counts: {
      unknownYear: groups.unknownYear.length,
      releasedWithoutEpisodes: groups.releasedWithoutEpisodes.length,
      rowsLessThanReleased: groups.rowsLessThanReleased.length,
      totalLessThanReleased: groups.totalLessThanReleased.length,
    },
    groups,
  };
}
