import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Title } from '@/lib/types';

/**
 * P2, GB-01: контракт GET /api/availability/[slug].
 * Роут не должен завышать доступность: synth — только в подтверждённом диапазоне,
 * guess — только первая серия и только при shikimori id без подтверждённого диапазона,
 * demo/guessed/synthesized записи доказательством не считаются.
 */

const h = vi.hoisted(() => ({
  title: null as Title | null,
  released: null as number | null,
  entries: [] as { episode: number; sources: { sources: unknown[] } | null }[],
  verified: false,
  calls: { released: 0, cache: 0, hasSources: 0 },
}));

vi.mock('@/lib/catalog', () => ({
  getTitle: (slug: string) => (h.title && h.title.slug === slug ? h.title : undefined),
}));
vi.mock('@/lib/providers/cache', () => ({
  cacheEntriesForSlug: async () => {
    h.calls.cache++;
    return h.entries;
  },
}));
vi.mock('@/lib/episode-data', () => ({
  releasedCountFor: async () => {
    h.calls.released++;
    return h.released;
  },
}));
vi.mock('@/lib/episode-sources', () => ({
  titleHasSources: async () => {
    h.calls.hasSources++;
    return h.verified;
  },
}));

const cvh = (over: Record<string, unknown> = {}) => ({
  providerId: 'cvh',
  id: 'cvh:anidub:1:1',
  kind: 'embed',
  embedUrl: 'https://animego.me/cdn-iframe/42/AniDUB/1/1',
  label: 'CVH',
  providerName: 'CVH (AnimeGo)',
  translationId: 'anidub:1',
  ...over,
});

function call(slug: string) {
  return import('../app/api/availability/[slug]/route').then((m) =>
    m.GET(new Request('http://localhost/api/availability/' + slug), { params: Promise.resolve({ slug }) }),
  );
}

beforeEach(() => {
  h.title = { slug: 'frieren', anilistId: 1, shikimori: undefined } as unknown as Title;
  h.released = 4;
  h.entries = [];
  h.verified = false;
  h.calls = { released: 0, cache: 0, hasSources: 0 };
});

describe('GET /api/availability/[slug] (GB-01)', () => {
  it('synth только до подтверждённого CVH диапазона; серия за пределами — none', async () => {
    h.entries = [
      { episode: 2, sources: { sources: [cvh({ episodesCount: 3 })] } },
      /* подобранная/синтезированная запись за 4-ю серию — не доказательство */
      { episode: 4, sources: { sources: [cvh({ synthesized: true, guessed: true, episodesCount: 24, id: 'cvh:anidub:1:4:s4' })] } },
    ];
    h.verified = true;
    const res = await call('frieren');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, s-maxage=600, stale-while-revalidate=60');
    expect(await res.json()).toEqual({
      slug: 'frieren',
      episodes: { 1: 'synth', 2: 'cache', 3: 'synth', 4: 'none' },
      verified: true,
      total: 4,
    });
    expect(h.calls).toEqual({ released: 1, cache: 1, hasSources: 1 });
  });

  it('shikimori id без кэша: guess только у первой серии, остальные none', async () => {
    h.title = { slug: 'frieren', anilistId: 1, shikimori: { id: 42 } } as unknown as Title;
    h.released = 4;
    const res = await call('frieren');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      slug: 'frieren',
      episodes: { 1: 'guess', 2: 'none', 3: 'none', 4: 'none' },
      verified: false,
      total: 4,
    });
  });

  it('demo-источник и серии :sN не считаются прямым ответом', async () => {
    h.title = { slug: 'frieren', anilistId: 1, shikimori: { id: 42 } } as unknown as Title;
    h.entries = [
      {
        episode: 2,
        sources: {
          sources: [
            { providerId: 'demo', id: 'demo:1', kind: 'embed', embedUrl: 'https://example.test/1', label: 'demo', providerName: 'Demo' },
            cvh({ id: 'cvh:anidub:1:2:s2' }),
          ],
        },
      },
    ];
    const res = await call('frieren');
    expect((await res.json()).episodes).toEqual({ 1: 'guess', 2: 'none', 3: 'none', 4: 'none' });
  });

  it('releasedCountFor = null → total 0 и пустой список серий', async () => {
    h.released = null;
    const res = await call('frieren');
    expect(await res.json()).toEqual({ slug: 'frieren', episodes: {}, verified: false, total: 0 });
  });

  it('неизвестный slug → 404 без обращений к провайдерам и БД', async () => {
    h.title = { slug: 'other', anilistId: 1 } as unknown as Title;
    const res = await call('missing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
    expect(h.calls).toEqual({ released: 0, cache: 0, hasSources: 0 });
  });
});
