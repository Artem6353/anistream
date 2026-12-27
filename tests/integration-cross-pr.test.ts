/**
 * Integration (AniNova 3.0): кросс-PR регрессии объединённой ветки.
 *
 * Проверяет места, где независимые PR #83–#96 пересекались при слиянии:
 *   * ключ кэша /api/search v2 (PR #88) в пространстве ключей #85 — все критерии
 *     входят в ключ, разные выдачи не смешиваются, v1-ключ не конфликтует;
 *   * правила lib/rateLimit.ts (A/B/C/Comics + поиск) — специфичные правила
 *     стоят раньше общих и не перехватываются более коротким префиксом;
 *   * миграции: уникальные версии, строгий порядок A → B → C, нет локальных
 *     restore-скриптов и destructive-команд DROP OWNED / REASSIGN OWNED.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { catalogSearchCacheKey, catalogSearchV2CacheKey, readThroughJsonCache } from '../lib/catalog-cache';
import { LIMITS } from '../lib/rateLimit';

const ROOT = process.cwd();
const MIGRATIONS_DIR = join(ROOT, 'supabase', 'migrations');

function matchedRule(path: string) {
  return LIMITS.find((r) => path.startsWith(r.prefix));
}

describe('integration: ключ кэша поиска v2 (#88) в пространстве ключей #85', () => {
  const base = { q: 'naruto', genres: ['action'], type: 'tv', status: 'ongoing', year: '2020', sort: 'pop', page: 1, limit: 12 };

  it('использует собственное пространство catalog:search:v2 и не совпадает с v1', () => {
    const k = catalogSearchV2CacheKey(base);
    expect(k).toMatch(/^catalog:search:v2:[0-9a-f]{16}$/);
    expect(k).not.toBe(catalogSearchCacheKey('naruto', 12));
  });

  it('разные критерии дают разные ключи (нет смешивания выдач)', () => {
    const baseKey = catalogSearchV2CacheKey(base);
    const variants = [
      { ...base, q: 'bleach' },
      { ...base, genres: ['romance'] },
      { ...base, type: 'movie' },
      { ...base, status: 'released' },
      { ...base, year: '2021' },
      { ...base, sort: 'rating' },
      { ...base, page: 2 },
      { ...base, limit: 24 },
    ];
    const keys = variants.map((v) => catalogSearchV2CacheKey(v));
    expect(new Set([baseKey, ...keys]).size).toBe(variants.length + 1);
  });

  it('регистр запроса, порядок жанров и необязательные поля не плодят лишние ключи', () => {
    expect(catalogSearchV2CacheKey({ ...base, q: '  NARUTO  ', genres: ['Action'] })).toBe(catalogSearchV2CacheKey(base));
    expect(
      catalogSearchV2CacheKey({ q: 'naruto', genres: ['romance', 'action'], page: 1, limit: 12 }),
    ).toBe(catalogSearchV2CacheKey({ q: 'naruto', genres: ['action', 'romance'], page: 1, limit: 12 }));
    expect(catalogSearchV2CacheKey({ q: 'naruto', genres: [], page: 1, limit: 12 })).toBe(
      catalogSearchV2CacheKey({ q: 'naruto', genres: [], type: '', status: '', year: '', sort: '', page: 1, limit: 12 }),
    );
  });

  it('readThroughJsonCache при выключенном Redis просто вызывает loader', async () => {
    const value = await readThroughJsonCache('catalog:search:v2:0000000000000000', () => ({ ok: true }), {
      disabled: true,
    });
    expect(value).toEqual({ ok: true });
  });

  it('app/api/search/route.ts использует v2-поиск под read-through кэшем с полным набором критериев', () => {
    const src = readFileSync(join(ROOT, 'app', 'api', 'search', 'route.ts'), 'utf8');
    expect(src).toContain('catalogSearchV2CacheKey');
    expect(src).toContain('readThroughJsonCache');
    expect(src).toContain('searchCatalogQuery');
    expect(src).toMatch(/catalogSearchV2CacheKey\(\{[^}]*q[^}]*genres[^}]*type[^}]*status[^}]*year[^}]*sort[^}]*page[^}]*limit/s);
  });
});

describe('integration: объединённые правила rate limit (A/B/C/Comics/поиск)', () => {
  it('ни одно правило не перехватывается более коротким префиксом', () => {
    const shadowed: string[] = [];
    for (let i = 0; i < LIMITS.length; i += 1) {
      for (let j = i + 1; j < LIMITS.length; j += 1) {
        const a = LIMITS[i].prefix;
        const b = LIMITS[j].prefix;
        if (a !== b && b.startsWith(a)) shadowed.push(`${a} -> ${b}`);
      }
    }
    expect(shadowed).toEqual([]);
  });

  it('префиксы уникальны', () => {
    const prefixes = LIMITS.map((r) => r.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it.each([
    ['/api/admin/login', 5],
    ['/api/search', 30],
    ['/api/comics/progress', 60],
    ['/api/comics/works', 120],
    ['/api/auth/login', 10],
    ['/api/auth/register', 5],
    ['/api/auth/change-password', 5],
    ['/api/auth/session', 20],
    ['/api/account/delete', 5],
    ['/api/account', 10],
    ['/api/library', 120],
    ['/api/lists', 120],
    ['/api/progress', 180],
    ['/api/notifications/preferences', 60],
    ['/api/notifications/push', 20],
    ['/api/notifications', 120],
    ['/api/cron/push-daily', 30],
    ['/api/automation/status', 30],
    ['/api/push/subscribe', 10],
    ['/api/social/follow', 30],
    ['/api/social/block', 20],
    ['/api/social/graph', 60],
    ['/api/social/clubs', 60],
    ['/api/social/reviews/123', 30],
    ['/api/feed', 60],
    ['/api/reviews', 60],
    ['/api/recommendations', 60],
    ['/api/recommendations/feedback', 60],
    ['/api/reco', 30],
    ['/api/reports', 10],
    ['/api/report', 10],
  ])('%s → лимит %i', (path, limit) => {
    expect(matchedRule(path)?.limit).toBe(limit);
  });
});

describe('integration: миграции — уникальность, порядок A → B → C, запрет destructive-скриптов', () => {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  it('версии уникальны; новые миграции 3.0 имеют формат <14 цифр>_<имя>.sql', () => {
    const versions = files.map((f) => f.split('_')[0]);
    expect(new Set(versions).size).toBe(files.length);
    const v3 = files.filter((f) => f >= '20261227000000');
    expect(v3.length).toBeGreaterThanOrEqual(4);
    for (const f of v3) expect(f).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
  });

  it('новые миграции 3.0 стоят в порядке Comics reader → A → B → C', () => {
    const order = [
      '20261227000000_comics_reader_rev2_pages_texts_novels.sql',
      '20261227010000_user_platform_foundation.sql',
      '20261227020000_social_recommendations.sql',
      '20261227030000_notifications_automation.sql',
    ];
    for (const f of order) expect(files).toContain(f);
    const idx = order.map((f) => files.indexOf(f));
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(idx[0]).toBeGreaterThan(files.indexOf('20261225000000_comics_public_views_definer_drift_repair.sql'));
  });

  it('restore-only скрипты (acl-normalization.sql, auth-users-indexes.sql) не входят в application migrations', () => {
    expect(files.some((f) => /acl[-_]normalization|auth[-_]users[-_]indexes/i.test(f))).toBe(false);
  });

  it('ни одна application-миграция не содержит DROP OWNED / REASSIGN OWNED', () => {
    for (const f of files) {
      const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
      expect(sql, f).not.toMatch(/drop\s+owned/i);
      expect(sql, f).not.toMatch(/\breassign\s+owned\b/i);
    }
  });

  it('миграция C приводит унаследованную notification_preferences без удаления таблицы и данных', () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, '20261227030000_notifications_automation.sql'), 'utf8');
    expect(sql).toMatch(/column_name\s*=\s*'new_episodes'/);
    expect(sql).not.toMatch(/drop\s+table[^;]*notification_preferences/i);
    expect(sql).not.toMatch(/truncate\s+(table\s+)?(public\.)?notification_preferences/i);
    expect(sql).not.toMatch(/delete\s+from\s+(public\.)?notification_preferences/i);
  });
});
