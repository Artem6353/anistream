import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  kvEnabled: vi.fn(),
  kvGet: vi.fn(),
  kvSet: vi.fn(),
}));

vi.mock('@/lib/providers/cache-kv', () => ({
  kvEnabled: mocks.kvEnabled,
  kvGet: mocks.kvGet,
  kvSet: mocks.kvSet,
}));

import {
  DEFAULT_CATALOG_CACHE_TTL_SECONDS,
  cachedCatalogPage,
  cachedSearchResult,
  catalogCacheTtlSeconds,
  catalogPageCacheKey,
  catalogSearchCacheKey,
  readThroughJsonCache,
} from '../lib/catalog-cache';
import type { CatalogQuery } from '../lib/types';

const pageQuery: CatalogQuery = {
  q: '',
  genres: ['romance', 'action'],
  type: '',
  status: '',
  year: '',
  yearFrom: '',
  yearTo: '',
  length: '',
  view: 'grid',
  sort: 'pop',
  page: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.kvEnabled.mockReturnValue(true);
  mocks.kvGet.mockResolvedValue(null);
  mocks.kvSet.mockResolvedValue(undefined);
});

describe('catalog/search cache in Redis (P5)', () => {
  it('cache keys are relative to the namespace prefix (prefix is added by cache-kv)', () => {
    const searchKey = catalogSearchCacheKey('Наруто', 8);
    expect(searchKey.startsWith('catalog:search:v1:')).toBe(true);
    expect(searchKey).not.toContain('aninova:staging:');
    expect(catalogPageCacheKey(pageQuery).startsWith('catalog:page:v1:')).toBe(true);
  });

  it('search key ignores case/extra spaces in q and separates limits', () => {
    expect(catalogSearchCacheKey('  Наруто   Ураган ', 8)).toBe(catalogSearchCacheKey('наруто ураган', 8));
    expect(catalogSearchCacheKey('наруто', 8)).not.toBe(catalogSearchCacheKey('наруто', 20));
    expect(catalogSearchCacheKey('наруто', 8)).not.toBe(catalogSearchCacheKey('боруто', 8));
  });

  it('page key ignores genre order and depends on filters/sort/page', () => {
    const ordered = catalogPageCacheKey(pageQuery);
    expect(catalogPageCacheKey({ ...pageQuery, genres: ['ACTION', ' romance '] })).toBe(ordered);
    expect(catalogPageCacheKey({ ...pageQuery, page: 2 })).not.toBe(ordered);
    expect(catalogPageCacheKey({ ...pageQuery, year: '2020' })).not.toBe(ordered);
    expect(catalogPageCacheKey({ ...pageQuery, sort: 'az' })).not.toBe(ordered);
    expect(catalogPageCacheKey({ ...pageQuery, q: 'наруто' })).not.toBe(ordered);
  });

  it('returns parsed cached value on hit without calling the loader or writing back', async () => {
    mocks.kvGet.mockResolvedValue(JSON.stringify({ v: { items: [{ slug: 'naruto' }], total: 1 } }));
    const loader = vi.fn(() => ({ items: [], total: 0 }));

    const result = await readThroughJsonCache('catalog:search:v1:abc', loader);

    expect(result).toEqual({ items: [{ slug: 'naruto' }], total: 1 });
    expect(loader).not.toHaveBeenCalled();
    expect(mocks.kvSet).not.toHaveBeenCalled();
    expect(mocks.kvGet).toHaveBeenCalledWith('catalog:search:v1:abc');
  });

  it('computes and stores value with default TTL 300s on cache miss', async () => {
    const result = await readThroughJsonCache('catalog:page:v1:abc', () => ({ total: 2 }));

    expect(result).toEqual({ total: 2 });
    expect(mocks.kvSet).toHaveBeenCalledWith('catalog:page:v1:abc', JSON.stringify({ v: { total: 2 } }), DEFAULT_CATALOG_CACHE_TTL_SECONDS);
  });

  it('falls back to the loader when Redis read throws, value is corrupt, or the envelope is missing', async () => {
    const loader = vi.fn(() => ['fresh']);

    mocks.kvGet.mockRejectedValueOnce(new Error('redis down'));
    expect(await readThroughJsonCache('k', loader, { ttlSeconds: 60 })).toEqual(['fresh']);

    mocks.kvGet.mockResolvedValueOnce('{not json');
    expect(await readThroughJsonCache('k', loader, { ttlSeconds: 60 })).toEqual(['fresh']);

    mocks.kvGet.mockResolvedValueOnce(JSON.stringify({ other: 1 }));
    expect(await readThroughJsonCache('k', loader, { ttlSeconds: 60 })).toEqual(['fresh']);

    mocks.kvGet.mockResolvedValueOnce('null');
    expect(await readThroughJsonCache('k', loader, { ttlSeconds: 60 })).toEqual(['fresh']);

    expect(loader).toHaveBeenCalledTimes(4);
  });

  it('still returns the computed value when Redis write throws', async () => {
    mocks.kvSet.mockRejectedValueOnce(new Error('write failed'));
    await expect(readThroughJsonCache('k', () => 42, { ttlSeconds: 60 })).resolves.toBe(42);
  });

  it('does not touch Redis when disabled, TTL=0 or Redis is not configured', async () => {
    const loader = vi.fn(() => 'computed');

    expect(await readThroughJsonCache('k', loader, { ttlSeconds: 0 })).toBe('computed');
    expect(await readThroughJsonCache('k', loader, { disabled: true })).toBe('computed');
    mocks.kvEnabled.mockReturnValue(false);
    expect(await readThroughJsonCache('k', loader)).toBe('computed');

    expect(loader).toHaveBeenCalledTimes(3);
    expect(mocks.kvGet).not.toHaveBeenCalled();
    expect(mocks.kvSet).not.toHaveBeenCalled();
  });

  it('propagates loader errors and does not cache failures', async () => {
    await expect(readThroughJsonCache('k', () => { throw new Error('loader failed'); })).rejects.toThrow('loader failed');
    expect(mocks.kvSet).not.toHaveBeenCalled();
  });

  it('cachedSearchResult and cachedCatalogPage use the dedicated keys', async () => {
    const searchLoader = vi.fn(() => [{ slug: 'naruto' }]);
    await cachedSearchResult('Наруто', 5, searchLoader);
    expect(mocks.kvGet).toHaveBeenLastCalledWith(catalogSearchCacheKey('наруто', 5));
    expect(mocks.kvSet).toHaveBeenLastCalledWith(
      catalogSearchCacheKey('наруто', 5),
      JSON.stringify({ v: [{ slug: 'naruto' }] }),
      300,
    );

    const pageLoader = vi.fn(() => ({ total: 0, items: [] }));
    await cachedCatalogPage(pageQuery, pageLoader);
    expect(mocks.kvGet).toHaveBeenLastCalledWith(catalogPageCacheKey(pageQuery));
    expect(pageLoader).toHaveBeenCalledTimes(1);
  });

  it('catalogCacheTtlSeconds parses env safely', () => {
    expect(catalogCacheTtlSeconds({})).toBe(300);
    expect(catalogCacheTtlSeconds({ CATALOG_CACHE_TTL_SECONDS: '' })).toBe(300);
    expect(catalogCacheTtlSeconds({ CATALOG_CACHE_TTL_SECONDS: '0' })).toBe(0);
    expect(catalogCacheTtlSeconds({ CATALOG_CACHE_TTL_SECONDS: '60' })).toBe(60);
    expect(catalogCacheTtlSeconds({ CATALOG_CACHE_TTL_SECONDS: 'abc' })).toBe(300);
    expect(catalogCacheTtlSeconds({ CATALOG_CACHE_TTL_SECONDS: '-5' })).toBe(300);
    expect(catalogCacheTtlSeconds({ CATALOG_CACHE_TTL_SECONDS: '999999' })).toBe(86_400);
  });
});
