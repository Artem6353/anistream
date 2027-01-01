import { describe, expect, it } from 'vitest';
import {
  buildDryRunPlan,
  countEpisodesByAnime,
  findReleasedWithoutEpisodes,
  findRowsLessThanReleased,
  findTotalLessThanReleased,
  findUnknownYear,
} from '../scripts/lib/w4-gaps.mjs';

const titles = [
  { id: 1, slug: 'unknown-year', year: 0, status: 'ongoing', episodes_total: null, episodes_released: 12 },
  { id: 2, slug: 'no-episodes', year: 2026, status: 'ongoing', episodes_total: 24, episodes_released: 12 },
  { id: 3, slug: 'short-history', year: 1999, status: 'ongoing', episodes_total: 1134, episodes_released: 1134 },
  { id: 4, slug: 'total-lt-released', year: 2025, status: 'ongoing', episodes_total: 24, episodes_released: 389 },
  { id: 5, slug: 'healthy', year: 2020, status: 'finished', episodes_total: 12, episodes_released: 12 },
  { id: 6, slug: 'null-year-ok', year: null, status: 'finished', episodes_total: 1, episodes_released: 1 },
  { id: 7, slug: 'finished-no-rows-ignored', year: 2010, status: 'finished', episodes_total: 12, episodes_released: 12 },
];

const episodeRows = [
  ...Array.from({ length: 67 }, () => ({ anime_id: 3 })),
  ...Array.from({ length: 389 }, () => ({ anime_id: 4 })),
  ...Array.from({ length: 12 }, () => ({ anime_id: 5 })),
  ...Array.from({ length: 1 }, () => ({ anime_id: 6 })),
];

describe('w4-gaps planner', () => {
  const counts = countEpisodesByAnime(episodeRows);

  it('counts episode rows per anime_id (string ids accepted)', () => {
    const c = countEpisodesByAnime([{ anime_id: '5' }, { anime_id: 5 }, { anime_id: null }]);
    expect(c.get(5)).toBe(2);
    expect(c.size).toBe(1);
  });

  it('flags year 0 and null as unknown and never proposes a guessed year', () => {
    const rows = findUnknownYear(titles);
    expect(rows.map((r) => r.id)).toEqual([1, 6]);
    for (const r of rows) {
      expect(r.proposed).toBeNull();
      expect(r.action).toBe('manual-review');
    }
  });

  it('flags ongoing titles with released episodes but zero rows', () => {
    const rows = findReleasedWithoutEpisodes(titles, counts);
    // id 1 also has released=12 and no rows, so it is flagged too
    expect(rows.map((r) => r.id)).toEqual([1, 2]);
    expect(rows[0].action).toBe('sync-episodes-repeat-run');
  });

  it('does not flag finished titles with no rows when no ongoing status', () => {
    const rows = findReleasedWithoutEpisodes(titles, counts);
    expect(rows.some((r) => r.id === 7)).toBe(false);
  });

  it('flags rows < released only for titles that have some rows', () => {
    const rows = findRowsLessThanReleased(titles, counts);
    expect(rows.map((r) => r.id)).toEqual([3]);
    expect(rows[0].before).toEqual({ episode_rows: 67, episodes_released: 1134 });
  });

  it('proposes null episodes_total when total < released, keeping before/rollback', () => {
    const rows = findTotalLessThanReleased(titles);
    expect(rows.map((r) => r.id)).toEqual([4]);
    expect(rows[0].before).toEqual({ episodes_total: 24, episodes_released: 389 });
    expect(rows[0].proposed).toEqual({ episodes_total: null });
    expect(rows[0].rollback).toContain('24');
  });

  it('builds a plan that is explicitly read-only', () => {
    const plan = buildDryRunPlan(titles, counts);
    expect(plan.readOnly).toBe(true);
    expect(plan.appliesWrites).toBe(false);
    expect(plan.titlesScanned).toBe(titles.length);
    expect(plan.counts).toEqual({
      unknownYear: 2,
      releasedWithoutEpisodes: 2,
      rowsLessThanReleased: 1,
      totalLessThanReleased: 1,
    });
  });

  it('accepts a plain record for episode counts', () => {
    const rows = findReleasedWithoutEpisodes(titles, { 1: 1, 2: 0, 3: 67, 4: 389, 5: 12, 6: 1, 7: 12 });
    expect(rows.map((r) => r.id)).toEqual([2]);
  });
});
