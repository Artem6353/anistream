import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeAvailability, GUESS_WITHOUT_EVIDENCE_MAX_EP } from '@/lib/availability';
import { catalogChipHref, catalogHref } from '@/lib/catalog-url';
import { catalogWeek, getWeekSchedule } from '../lib/schedule';
import { mskDayIndex, weekBounds } from '../lib/schedule-core';
import type { CatalogQuery } from '@/lib/types';

/** P2: исправления каталога — GB-01 (available), GB-04 (DB extra), GB-05 (week), GB-10 (year). */

const cvh = (over: Record<string, unknown> = {}) => ({
  providerId: 'cvh',
  id: 'cvh:anidub:1:12',
  kind: 'embed' as const,
  embedUrl: 'https://animego.me/cdn-iframe/42/AniDUB/1/2',
  label: 'CVH',
  providerName: 'CVH (AnimeGo)',
  translationId: 'anidub:1',
  ...over,
});

describe('GB-01: computeAvailability — честная доступность серий', () => {
  it('прямой источник — cache только для своей серии, без доказательств остальные none', () => {
    const episodes = computeAvailability({
      total: 5,
      entries: [{ episode: 2, sources: { sources: [cvh({ episodesCount: undefined })] } }],
    });
    expect(episodes).toEqual({ 1: 'synth', 2: 'cache', 3: 'none', 4: 'none', 5: 'none' });
  });

  it('CVH с подтверждённым episodesCount: synth только до этого номера, дальше none', () => {
    const episodes = computeAvailability({
      total: 24,
      entries: [{ episode: 2, sources: { sources: [cvh({ episodesCount: 12 })] } }],
    });
    expect(episodes[1]).toBe('synth');
    expect(episodes[2]).toBe('cache');
    expect(episodes[12]).toBe('synth');
    expect(episodes[13]).toBe('none');
    expect(episodes[24]).toBe('none');
    expect(Object.values(episodes).filter((k) => k === 'synth')).toHaveLength(11);
  });

  it('прямой ответ за серию N сам подтверждает диапазон 1..N (episodesCount не указан)', () => {
    const episodes = computeAvailability({
      total: 8,
      entries: [{ episode: 5, sources: { sources: [cvh({ episodesCount: undefined })] } }],
    });
    expect(episodes).toMatchObject({ 1: 'synth', 4: 'synth', 5: 'cache', 6: 'none', 8: 'none' });
  });

  it('AniBoom тоже синтезируется, но только в подтверждённом диапазоне', () => {
    const episodes = computeAvailability({
      total: 6,
      entries: [
        {
          episode: 1,
          sources: {
            sources: [
              {
                providerId: 'aniboom',
                id: 'aniboom:x:1',
                kind: 'embed',
                embedUrl: 'https://aniboom.one/embed/abc?episode=1',
                label: 'AniBoom',
                providerName: 'AniBoom',
                episodesCount: 3,
              },
            ],
          },
        },
      ],
    });
    expect(episodes).toEqual({ 1: 'cache', 2: 'synth', 3: 'synth', 4: 'none', 5: 'none', 6: 'none' });
  });

  it('Kodik не синтезируется: cache только за реально полученную серию', () => {
    const episodes = computeAvailability({
      total: 4,
      entries: [
        {
          episode: 1,
          sources: {
            sources: [
              {
                providerId: 'kodik',
                id: 'kodik:1:hash',
                kind: 'embed',
                embedUrl: 'https://kodik.info/seria/1/hash/720p',
                label: 'Kodik',
                providerName: 'Kodik',
              },
            ],
          },
        },
      ],
    });
    expect(episodes).toEqual({ 1: 'cache', 2: 'none', 3: 'none', 4: 'none' });
  });

  it('guess (пул озвучек по shikimori id) — только первая серия и только без подтверждённого диапазона', () => {
    const episodes = computeAvailability({ total: 12, entries: [], shikimoriId: 42 });
    expect(episodes[1]).toBe('guess');
    expect(GUESS_WITHOUT_EVIDENCE_MAX_EP).toBe(1);
    expect(Object.entries(episodes).filter(([ep, k]) => k === 'guess' && Number(ep) !== 1)).toEqual([]);
    expect(episodes[2]).toBe('none');
    expect(episodes[12]).toBe('none');
  });

  it('если провайдер подтвердил диапазон, серии сверх него — none, а не guess', () => {
    const episodes = computeAvailability({
      total: 12,
      entries: [
        { episode: 1, sources: { sources: [cvh({ episodesCount: 3 })] } },
        { episode: 2, sources: { sources: [cvh({ episodesCount: undefined, id: 'cvh:anidub:1:2' })] } },
      ],
      shikimoriId: 42,
    });
    expect(episodes).toMatchObject({ 1: 'cache', 2: 'cache', 3: 'synth', 4: 'none', 12: 'none' });
    expect(Object.values(episodes)).not.toContain('guess');
  });

  it('без shikimori id guess не ставится вовсе', () => {
    const episodes = computeAvailability({ total: 3, entries: [], shikimoriId: null });
    expect(episodes).toEqual({ 1: 'none', 2: 'none', 3: 'none' });
  });

  it('подобранные и синтезированные записи кэша не считаются доказательством', () => {
    const episodes = computeAvailability({
      total: 5,
      shikimoriId: 42,
      entries: [
        {
          episode: 4,
          sources: {
            sources: [
              cvh({ guessed: true }),
              cvh({ synthesized: true, id: 'cvh:anidub:1:4:s4' }),
              cvh({ synthesized: true, id: 'cvh:anidub:1:9', episodesCount: 9, guessed: true }),
            ],
          },
        },
      ],
    });
    expect(episodes).toEqual({ 1: 'guess', 2: 'none', 3: 'none', 4: 'none', 5: 'none' });
  });

  it('total = 0 / невалидный total → пустой объект, кривые записи игнорируются', () => {
    expect(computeAvailability({ total: 0, entries: [{ episode: 1, sources: { sources: [cvh()] } }] })).toEqual({});
    expect(
      computeAvailability({
        total: 2,
        entries: [{ episode: 0, sources: { sources: [cvh({ episodesCount: 99 })] } }, { episode: 1, sources: null }],
      }),
    ).toEqual({ 1: 'none', 2: 'none' });
  });
});

describe('GB-05: недельное расписание читается окном Пн–Вс, а не окном −2…+8 дней', () => {
  it('weekBounds принимает точку отсчёта: четверг → понедельник 00:00 МСК той же недели', () => {
    /* Четверг 2025-04-03 12:00 МСК */
    const now = Date.UTC(2025, 3, 3, 9, 0, 0);
    const { start, end } = weekBounds(0, now);
    expect(start).toBe(Date.UTC(2025, 2, 30, 21, 0, 0) / 1000); // Пн 2025-03-31 00:00 МСК
    expect(end - start).toBe(7 * 86_400);
    expect(mskDayIndex(start * 1000)).toBe(0);
  });

  it('в четверг на доске есть и начало недели (Пн, Вт), которые старое окно now−2…now+8 отбрасывало', async () => {
    const now = Date.UTC(2025, 3, 3, 9, 0, 0); // чт 2025-04-03 12:00 МСК
    const { start, end } = weekBounds(0, now);
    const week = await getWeekSchedule(now);
    expect(week.entries.length).toBeGreaterThan(0);
    for (const e of week.entries) {
      expect(e.at).toBeGreaterThanOrEqual(start * 1000);
      expect(e.at).toBeLessThan(end * 1000);
    }
    /* В каталоге на эту неделю есть эфиры понедельника (напр. «Ван-Пис» 30.03). */
    const monday = week.entries.filter((e) => mskDayIndex(e.at) === 0);
    expect(monday.length).toBeGreaterThan(0);
    /* Старое поведение: getSchedule() с окном now−2дня … now+8дней эти записи теряло. */
    const oldStart = now - 2 * 86_400_000;
    expect(monday.some((e) => e.at < oldStart)).toBe(true);
    /* Совпадение с каталожной выборкой за ту же неделю (БД в тестах не настроена). */
    const expected = catalogWeek(start * 1000, end * 1000);
    expect(week.entries.map((e) => e.at)).toEqual(expected.filter((e) => e.at < end * 1000).map((e) => e.at));
    expect(week.source).toBe('catalog');
    expect(week.live).toBe(false);
  });

  it('серия ровно в 00:00 следующего понедельника относится к следующей неделе', async () => {
    const now = Date.UTC(2025, 3, 3, 9, 0, 0);
    const { end } = weekBounds(0, now);
    const week = await getWeekSchedule(now);
    expect(week.entries.every((e) => e.at < end * 1000)).toBe(true);
  });
});

describe('GB-10: year не теряется в ссылках каталога', () => {
  const base: CatalogQuery = {
    q: 'фрирен',
    genres: ['fantasy', 'adventure'],
    type: 'tv',
    status: 'finished',
    year: '2023',
    yearFrom: '2020',
    yearTo: '2026',
    length: 'short',
    view: 'list',
    sort: 'score',
  };

  it('catalogHref переносит year (раньше терялся) и все фильтры', () => {
    const href = catalogHref(base, 1);
    const p = new URL(href, 'https://aninova.test').searchParams;
    expect(p.get('year')).toBe('2023');
    expect(p.get('q')).toBe('фрирен');
    expect(p.getAll('genre')).toEqual(['fantasy', 'adventure']);
    expect(p.get('type')).toBe('tv');
    expect(p.get('status')).toBe('finished');
    expect(p.get('year_from')).toBe('2020');
    expect(p.get('year_to')).toBe('2026');
    expect(p.get('length')).toBe('short');
    expect(p.get('view')).toBe('list');
    expect(p.get('sort')).toBe('score');
    expect(p.has('page')).toBe(false);
  });

  it('catalogHref: page > 1 добавляется, дефолтные sort/view не засоряют URL', () => {
    const href = catalogHref({ q: 'фрирен', year: '2023', sort: 'pop', view: 'grid' }, 3);
    const p = new URL(href, 'https://aninova.test').searchParams;
    expect(p.get('page')).toBe('3');
    expect(p.get('year')).toBe('2023');
    expect(p.has('sort')).toBe(false);
    expect(p.has('view')).toBe(false);
    expect(catalogHref({}, 1)).toBe('/catalog');
  });

  it('catalogChipHref: снятие года и типа не задевает остальные фильтры и жанры', () => {
    const p = new URL(catalogChipHref(base, { year: null, type: null }), 'https://aninova.test').searchParams;
    expect(p.has('year')).toBe(false);
    expect(p.has('type')).toBe(false);
    expect(p.get('q')).toBe('фрирен');
    expect(p.get('status')).toBe('finished');
    expect(p.getAll('genre')).toEqual(['fantasy', 'adventure']);
  });

  it('catalogChipHref: genreDel / genreAdd / view', () => {
    const del = new URL(catalogChipHref(base, { genreDel: 'fantasy' }), 'https://aninova.test').searchParams;
    expect(del.getAll('genre')).toEqual(['adventure']);
    expect(del.get('year')).toBe('2023');
    const add = new URL(catalogChipHref(base, { genreAdd: 'drama' }), 'https://aninova.test').searchParams;
    expect(add.getAll('genre')).toEqual(['fantasy', 'adventure', 'drama']);
    expect(new URL(catalogChipHref(base, { view: null }), 'https://aninova.test').searchParams.has('view')).toBe(false);
  });
});

describe('GB-04: ensureTitleExtras в DB-режиме дочитывает связи и персонажей', () => {
  const env = { ...process.env };

  function dbRow(i: number) {
    return {
      id: i,
      slug: 'title-' + i,
      anilist_id: i,
      mal_id: null,
      shikimori_id: null,
      title_ru: 'Тайтл ' + i,
      title_en: null,
      title_romaji: null,
      format: 'tv',
      status: 'finished',
      year: 2024,
      season: null,
      episodes_total: 12,
      episodes_released: 12,
      score: 7,
      popularity: 1,
      genres: [],
      poster: '',
      banner: null,
      description_ru: null,
      description_alt: null,
      trailer: null,
      studios: [],
      source: null,
      duration: null,
      is_adult: false,
      meta_source: 'anilist',
      hidden: false,
    };
  }

  beforeEach(() => {
    vi.resetModules();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key';
    process.env.CATALOG_SOURCE = 'db';
    process.env.CATALOG_DB_MIN_ROWS = '2';
    process.env.CATALOG_DB_PRIME_BUDGET_MS = '5000';
  });

  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
  });

  it('prime не тянет связи/персонажей (бюджет 8 с), а ensureTitleExtras грузит их лениво', async () => {
    let relationsCalls = 0;
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (path.endsWith('/titles')) {
        const offset = Number(url.searchParams.get('offset'));
        const rows = offset === 0 ? [dbRow(1), dbRow(2)] : [];
        return { ok: true, json: async () => rows } as unknown as Response;
      }
      if (path.endsWith('/title_relations')) {
        relationsCalls++;
        const ids = (url.searchParams.get('anime_id') ?? '').replace(/^in\.\(|\)$/g, '').split(',').filter(Boolean);
        const rows = [
          ...(ids.includes('1')
            ? [
                { anime_id: 1, related_id: 2, relation_type: 'SEQUEL' },
                { anime_id: 1, related_id: 99, relation_type: 'SIDE_STORY' }, // 99 нет в каталоге
              ]
            : []),
          ...(ids.includes('2') ? [{ anime_id: 2, related_id: 1, relation_type: 'PREQUEL' }] : []),
        ];
        return { ok: true, json: async () => rows } as unknown as Response;
      }
      if (path.endsWith('/title_characters')) {
        const animeId = (url.searchParams.get('anime_id') ?? '').replace('eq.', '');
        const rows =
          animeId === '1'
            ? [
                { name: 'Frieren', image: 'https://img/1.png', role: 'MAIN', position: 2 },
                { name: 'Fern', image: null, role: 'SUPPORTING', position: 1 },
                { name: '   ', image: null, role: 'MAIN', position: 3 },
              ]
            : [];
        return { ok: true, json: async () => rows } as unknown as Response;
      }
      return { ok: false, json: async () => [] } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const { primeCatalogFromDb, getTitle, ensureTitleExtras } = await import('../lib/catalog');
    expect(await primeCatalogFromDb()).toBe(2);

    const a = getTitle('title-1')!;
    const b = getTitle('title-2')!;
    expect(a.relations).toBeUndefined();
    expect(a.characters).toBeUndefined();
    expect(relationsCalls).toBe(0);

    await ensureTitleExtras(a);

    expect(a.relations).toEqual([
      { id: 2, type: 'SEQUEL' },
      { id: 99, type: 'SIDE_STORY' },
    ]);
    expect(a.characters).toEqual([
      { name: 'Fern', img: null, role: 'SUPPORTING' },
      { name: 'Frieren', img: 'https://img/1.png', role: 'MAIN' },
    ]);
    /* Связи соседа по франшизе тоже подгружены — watchOrder видит цепочку. */
    expect(b.relations).toEqual([{ id: 1, type: 'PREQUEL' }]);
    /* Два раунда: текущий тайтл + его связи. */
    expect(relationsCalls).toBe(2);

    const callsAfterFirst = fetchMock.mock.calls.length;
    await ensureTitleExtras(a);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst); // повторно не ходим
  });

  it('сбой сети не роняет страницу и не кэшируется навсегда', async () => {
    let relationsOk = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/titles')) {
          return {
            ok: true,
            json: async () => (Number(url.searchParams.get('offset')) === 0 ? [dbRow(1), dbRow(2)] : []),
          } as unknown as Response;
        }
        if (url.pathname.endsWith('/title_relations')) {
          if (!relationsOk) return { ok: false, json: async () => [] } as unknown as Response;
          const ids = (url.searchParams.get('anime_id') ?? '').replace(/^in\.\(|\)$/g, '');
          return {
            ok: true,
            json: async () => (ids === '1' ? [{ anime_id: 1, related_id: 2, relation_type: 'SEQUEL' }] : []),
          } as unknown as Response;
        }
        return { ok: true, json: async () => [] } as unknown as Response;
      }),
    );

    const { primeCatalogFromDb, getTitle, ensureTitleExtras } = await import('../lib/catalog');
    expect(await primeCatalogFromDb()).toBe(2);
    const a = getTitle('title-1')!;

    await expect(ensureTitleExtras(a)).resolves.toBeUndefined();
    expect(a.relations).toBeUndefined();

    relationsOk = true;
    await ensureTitleExtras(a);
    expect(a.relations).toEqual([{ id: 2, type: 'SEQUEL' }]);
  });

  it('в файловом режиме ensureTitleExtras — no-op: данные уже в titles.json', async () => {
    process.env.CATALOG_SOURCE = 'file';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { getTitle, ensureTitleExtras } = await import('../lib/catalog');
    const frieren = getTitle('sousou-no-frieren')!;
    const before = frieren.relations;
    expect(before?.length).toBeGreaterThan(0);
    await ensureTitleExtras(frieren);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(frieren.relations).toBe(before);
  });
});
