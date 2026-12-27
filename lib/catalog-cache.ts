/**
 * Кэш каталога и поиска в Redis (P5, Upstash).
 *
 * Зачем: на serverless каждый холодный инстанс заново читает каталог (20,8 МБ
 * titles.json) и перебирает ~8 тысяч тайтлов на каждый запрос /catalog и /api/search.
 * Готовые выдачи кэшируются в Redis коротким TTL (по умолчанию 5 минут) под
 * собственным пространством ключей:
 *
 *   <UPSTASH_KEY_PREFIX>catalog:search:v1:<hash>   — выдача /api/search (q, limit)
 *   <UPSTASH_KEY_PREFIX>catalog:page:v1:<hash>     — страница /catalog (фильтры + сортировка + page)
 *
 * Префикс пространства (по умолчанию aninova:staging:) добавляет
 * lib/providers/cache-kv.ts — здесь ключи относительные. Redis здесь только
 * горячий кэш: любая ошибка сети, отсутствие UPSTASH_* или битое значение →
 * прозрачный расчёт без кэша. Никаких KEYS/SCAN/FLUSH — только GET/SET с
 * обязательным TTL и потолком размера значения в cache-kv.
 */
import { kvEnabled, kvGet, kvSet } from '@/lib/providers/cache-kv';
import type { CatalogQuery } from '@/lib/types';

export const CATALOG_CACHE_KEY_NAMESPACE = 'catalog:';
export const CATALOG_SEARCH_CACHE_VERSION = 1;
export const CATALOG_PAGE_CACHE_VERSION = 1;
export const DEFAULT_CATALOG_CACHE_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 86_400;
const MAX_QUERY_CHARS = 200;

/** TTL кэша каталога/поиска: CATALOG_CACHE_TTL_SECONDS (0 — выключить кэш). */
export function catalogCacheTtlSeconds(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.CATALOG_CACHE_TTL_SECONDS ?? '').trim();
  if (!raw) return DEFAULT_CATALOG_CACHE_TTL_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_CATALOG_CACHE_TTL_SECONDS;
  return Math.min(MAX_TTL_SECONDS, Math.floor(n));
}

/** Нормализация поискового запроса для ключа: регистр и лишние пробелы не плодят ключи. */
function normalizeQueryText(q: string): string {
  return String(q ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, MAX_QUERY_CHARS);
}

/** Детерминированный 64-битный хэш (2 × FNV-1a 32) → 16 hex-символов. Без node:crypto. */
function hashKey(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** Относительный ключ выдачи /api/search (префикс пространства добавит cache-kv). */
export function catalogSearchCacheKey(q: string, limit: number): string {
  const safeLimit = Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.trunc(limit))) : 8;
  return `${CATALOG_CACHE_KEY_NAMESPACE}search:v${CATALOG_SEARCH_CACHE_VERSION}:${hashKey(`${normalizeQueryText(q)}|${safeLimit}`)}`;
}

/**
 * Относительный ключ выдачи /api/search v2: в ключ входят все критерии
 * (запрос, жанры, тип, статус, год, сортировка, страница, лимит), чтобы разные
 * выдачи не смешивались; регистр запроса и порядок жанров не плодят ключи.
 */
export function catalogSearchV2CacheKey(criteria: {
  q: string;
  genres: string[];
  type?: string;
  status?: string;
  year?: string;
  sort?: string;
  page: number;
  limit: number;
}): string {
  const canonical = JSON.stringify([
    normalizeQueryText(criteria.q),
    [...criteria.genres].map((g) => g.trim().toLowerCase()).filter(Boolean).sort(),
    criteria.type ?? '',
    criteria.status ?? '',
    criteria.year ?? '',
    criteria.sort ?? '',
    Number.isFinite(criteria.page) ? Math.max(1, Math.trunc(criteria.page)) : 1,
    Number.isFinite(criteria.limit) ? Math.min(50, Math.max(1, Math.trunc(criteria.limit))) : 8,
  ]);
  return `${CATALOG_CACHE_KEY_NAMESPACE}search:v2:${hashKey(canonical)}`;
}

/** Относительный ключ страницы /catalog. Порядок жанров не влияет на ключ. */
export function catalogPageCacheKey(query: CatalogQuery): string {
  const canonical = JSON.stringify([
    normalizeQueryText(query.q ?? ''),
    [...(query.genres ?? [])].map((g) => String(g).trim().toLowerCase()).filter(Boolean).sort(),
    query.type ?? '',
    query.status ?? '',
    query.year ?? '',
    query.yearFrom ?? '',
    query.yearTo ?? '',
    query.length ?? '',
    query.sort ?? 'pop',
    Number.isFinite(query.page) ? Math.trunc(Number(query.page)) : 1,
  ]);
  return `${CATALOG_CACHE_KEY_NAMESPACE}page:v${CATALOG_PAGE_CACHE_VERSION}:${hashKey(canonical)}`;
}

export interface CatalogCacheReadOptions {
  /** TTL записи в секундах; по умолчанию catalogCacheTtlSeconds(). 0 — не кэшировать. */
  ttlSeconds?: number;
  /** Явно отключить кэш. */
  disabled?: boolean;
  /** Внешнее условие доступности Redis; по умолчанию kvEnabled(). */
  redisEnabled?: boolean;
}

interface CacheEnvelope<T> {
  v: T;
}

/**
 * Read-through JSON-кэш: GET → при промахе/ошибке loader() → SET с TTL.
 * Никогда не бросает из-за Redis: кэш — ускорение, а не источник правды.
 */
export async function readThroughJsonCache<T>(
  key: string,
  loader: () => T | Promise<T>,
  options: CatalogCacheReadOptions = {},
): Promise<T> {
  const ttl = options.ttlSeconds ?? catalogCacheTtlSeconds();
  const useRedis = options.disabled !== true && ttl > 0 && (options.redisEnabled ?? kvEnabled());
  if (useRedis) {
    try {
      const raw = await kvGet(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CacheEnvelope<T>> | null;
        if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'v')) {
          return parsed.v as T;
        }
      }
    } catch {
      /* Redis недоступен или значение битое — считаем результат заново. */
    }
  }
  const value = await loader();
  if (useRedis) {
    try {
      const payload: CacheEnvelope<T> = { v: value };
      await kvSet(key, JSON.stringify(payload), ttl);
    } catch {
      /* Кэш — best-effort: сбой записи не должен ломать ответ. */
    }
  }
  return value;
}

/** Выдача /api/search с кэшем в Redis (ключ catalog:search:v1:<hash>). */
export function cachedSearchResult<T>(q: string, limit: number, loader: () => T | Promise<T>): Promise<T> {
  return readThroughJsonCache(catalogSearchCacheKey(q, limit), loader);
}

/** Страница /catalog с кэшем в Redis (ключ catalog:page:v1:<hash>). */
export function cachedCatalogPage<T>(query: CatalogQuery, loader: () => T | Promise<T>): Promise<T> {
  return readThroughJsonCache(catalogPageCacheKey(query), loader);
}
