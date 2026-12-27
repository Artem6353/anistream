import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMICS_CACHE_CONTROL,
  getComicChapter,
  getComicDetail,
  getComicEmbedOrigins,
  getComicsFacets,
  listComics,
  normalizeComicCatalogItem,
  normalizeComicChapter,
  normalizeComicProgress,
  normalizeComicWork,
  sortComicKinds,
} from '@/lib/comics/data';

/**
 * Серверный слой комиксов: сеть замокана через global fetch, env — через
 * vi.stubEnv (data.ts читает process.env на каждый запрос, сборка ничего не
 * «запекает»). Проверяем URL/заголовки запросов к comic_public_* и мирную
 * деградацию при любой недоступности.
 */

const SUPABASE_URL = 'https://staging.supabase.test';
const ANON = 'anon-test-key';
const WORK_ID = '11111111-1111-4111-8111-111111111111';
const CH1 = '22222222-2222-4222-8222-222222222222';
const CH2 = '33333333-3333-4333-8333-333333333333';
const CH3 = '44444444-4444-4444-8444-444444444444';

const WORK_ROW = {
  id: WORK_ID,
  slug: 'sousou-no-frieren',
  title_ru: 'Провожающая в последний путь Фрирен',
  kind: 'manga',
  publication_year: 2020,
  publishing_status: 'ongoing',
  description_ru: 'История о путешествии мага Фрирен.',
  cover_url: 'https://cdn.example.com/cover.jpg',
  total_chapters_known: 140,
  volumes_known: 14,
  genres: ['adventure', 'drama', 42],
  release_date: '2020-04-28',
  release_date_precision: 'day',
  published_at: '2026-01-10T00:00:00Z',
  updated_at: '2026-01-11T00:00:00Z',
  country_code: 'JP',
  search_aliases: 'Frieren',
  source_anime_count: 1,
  role: 'source',
};

const CHAPTER_ROWS = [
  {
    id: CH2,
    work_id: WORK_ID,
    chapter_number: null,
    chapter_number_text: 'Бонус 1',
    chapter_kind: 'bonus',
    volume_number: null,
    volume_text: null,
    title_ru: 'Бонусная глава',
    language: 'ru',
    page_count: 12,
    published_at: '2026-01-02T00:00:00Z',
    reading_source_id: 'src-1',
    source_name: 'Reader',
    attribution_text: 'Материалы предоставлены Reader',
    reading_mode: 'permitted_embed',
    reading_url: 'https://reader.example.com/embed/2',
  },
  {
    id: CH1,
    work_id: WORK_ID,
    chapter_number: 1,
    chapter_number_text: '1',
    chapter_kind: 'regular',
    volume_number: 1,
    volume_text: 'Том 1',
    title_ru: null,
    language: 'ru',
    page_count: 30,
    published_at: '2026-01-01T00:00:00Z',
    reading_source_id: 'src-1',
    source_name: 'Reader',
    attribution_text: null,
    reading_mode: 'external_link',
    reading_url: 'https://reader.example.com/ch/1',
  },
  {
    id: CH3,
    work_id: WORK_ID,
    chapter_number: 2,
    chapter_number_text: '2',
    chapter_kind: 'regular',
    volume_number: 1,
    volume_text: null,
    title_ru: null,
    language: 'ru',
    page_count: 28,
    published_at: '2026-01-03T00:00:00Z',
    reading_source_id: null,
    source_name: null,
    attribution_text: null,
    reading_mode: 'external_link',
    reading_url: 'http://insecure.example.com/ch/2',
  },
];

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
}

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function mockFetch(routes: Record<string, Handler>) {
  const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const table = url.pathname.split('/').pop() ?? '';
    const handler = routes[table];
    if (!handler) return new Response('not mocked', { status: 500 });
    return handler(url, init);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function defaultRoutes(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    comic_public_catalog: () => json([WORK_ROW], { 'content-range': '0-0/1' }),
    comic_public_chapters: () => json(CHAPTER_ROWS),
    comic_public_aliases: () => json([{ work_id: WORK_ID, alias: 'Frieren', alias_type: 'alternative_title' }]),
    comic_public_credits: () => json([{ work_id: WORK_ID, name: 'Канэхито Ямада', role: 'author', billing_order: 1 }]),
    comic_public_relations: () => json([]),
    comic_public_adaptations: () => json([]),
    titles: () => json([]),
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', ANON);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL_ANON_KEY', '');
  vi.stubEnv('COMICS_EMBED_FRAME_ORIGINS', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('comics/data: listComics', () => {
  it('без env — available:false, пустой список, сеть не трогаем', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
    const fetchFn = mockFetch(defaultRoutes());
    const res = await listComics({ q: '', kind: '', genre: '', page: 2 });
    expect(res).toEqual({ available: false, items: [], total: 0, page: 2, pageSize: 24, pages: 0, hasMore: false });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('200 + Content-Range: нормализует строки, считает страницы, шлёт anon-заголовки и count=exact', async () => {
    const fetchFn = mockFetch(defaultRoutes({ comic_public_catalog: () => json([WORK_ROW, { ...WORK_ROW, id: 'x', cover_url: 'http://bad.example.com/c.jpg' }], { 'content-range': '0-1/57' }) }));
    const res = await listComics({ q: 'фрирен', kind: 'manga', genre: 'drama', page: 2 });
    expect(res.available).toBe(true);
    expect(res.total).toBe(57);
    expect(res.pages).toBe(3);
    expect(res.page).toBe(2);
    expect(res.hasMore).toBe(true);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ id: WORK_ID, title_ru: WORK_ROW.title_ru, role: 'source', source_anime_count: 1, genres: ['adventure', 'drama'] });
    expect(res.items[1].cover_url).toBeNull();

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url.startsWith(`${SUPABASE_URL}/rest/v1/comic_public_catalog?`)).toBe(true);
    const qs = new URL(url).searchParams;
    expect(qs.get('kind')).toBe('eq.manga');
    expect(qs.get('genres')).toBe('cs.{drama}');
    expect(qs.get('or')).toContain('фрирен');
    expect(qs.get('offset')).toBe('24');
    const headers = init.headers as Record<string, string>;
    expect(headers.apikey).toBe(ANON);
    expect(headers.Authorization).toBe(`Bearer ${ANON}`);
    expect(headers.Prefer).toBe('count=exact');
    expect((init as { next?: { revalidate?: number } }).next?.revalidate).toBe(300);
  });

  it('сеть упала / не-2xx / не-JSON → available:false без исключения', async () => {
    mockFetch(defaultRoutes({ comic_public_catalog: () => Promise.reject(new Error('ECONNREFUSED')) }));
    expect((await listComics({ q: '', kind: '', genre: '', page: 1 })).available).toBe(false);

    mockFetch(defaultRoutes({ comic_public_catalog: () => new Response('boom', { status: 500 }) }));
    expect((await listComics({ q: '', kind: '', genre: '', page: 1 })).available).toBe(false);

    mockFetch(defaultRoutes({ comic_public_catalog: () => new Response('<html>', { status: 200 }) }));
    expect((await listComics({ q: '', kind: '', genre: '', page: 1 })).available).toBe(false);
  });

  it('без Content-Range total = длина страницы', async () => {
    mockFetch(defaultRoutes({ comic_public_catalog: () => json([WORK_ROW]) }));
    const res = await listComics({ q: '', kind: '', genre: '', page: 1 });
    expect(res.total).toBe(1);
    expect(res.pages).toBe(1);
    expect(res.hasMore).toBe(false);
  });
});

describe('comics/data: нормализаторы', () => {
  it('normalizeComicWork отбрасывает строки без id/slug/title_ru и чистит не-https обложку', () => {
    expect(normalizeComicWork(null)).toBeNull();
    expect(normalizeComicWork({ id: 'x', slug: 's' })).toBeNull();
    const w = normalizeComicWork({ id: 'x', slug: 's', title_ru: 'Т', cover_url: 'javascript:alert(1)' });
    expect(w?.cover_url).toBeNull();
    expect(w?.kind).toBe('comic');
    expect(w?.genres).toEqual([]);
  });

  it('normalizeComicCatalogItem: роль по умолчанию related, source_anime_count по умолчанию 0', () => {
    const item = normalizeComicCatalogItem({ id: 'x', slug: 's', title_ru: 'Т' });
    expect(item?.role).toBe('related');
    expect(item?.source_anime_count).toBe(0);
    expect(normalizeComicCatalogItem({ id: 'x', slug: 's' })).toBeNull();
  });

  it('normalizeComicChapter: только https-ссылка и только известный reading_mode', () => {
    const baseRow = { id: CH1, work_id: WORK_ID, chapter_number: 1, chapter_number_text: '1', chapter_kind: 'regular', language: 'ru' };
    expect(normalizeComicChapter({ ...baseRow, reading_mode: 'external_link', reading_url: 'https://ok.example.com/1' })?.reading_url).toBe(
      'https://ok.example.com/1',
    );
    expect(normalizeComicChapter({ ...baseRow, reading_mode: 'external_link', reading_url: 'http://ok.example.com/1' })?.reading_url).toBeNull();
    expect(normalizeComicChapter({ ...baseRow, reading_mode: 'permitted_embed', reading_url: 'javascript:alert(1)' })?.reading_url).toBeNull();
    expect(normalizeComicChapter({ ...baseRow, reading_mode: 'iframe_free', reading_url: 'https://ok.example.com/1' })).toMatchObject({
      reading_mode: '',
      reading_url: null,
    });
    expect(normalizeComicChapter({ ...baseRow, reading_mode: 'external_link' })).not.toBeNull();
    expect(normalizeComicChapter({ work_id: WORK_ID })).toBeNull();
  });

  it('normalizeComicProgress: отрицательная страница → 0, completed только true', () => {
    expect(normalizeComicProgress({ chapter_id: CH1, page: -10, completed: 'yes', last_read_at: '2026-01-01T00:00:00Z' })).toEqual({
      chapterId: CH1,
      page: 0,
      completed: false,
      lastReadAt: '2026-01-01T00:00:00Z',
    });
    expect(normalizeComicProgress({ chapter_id: CH1, page: 7, completed: true })).toMatchObject({ page: 7, completed: true });
    expect(normalizeComicProgress({ page: 1 })).toBeNull();
    expect(normalizeComicProgress(null)).toBeNull();
  });

  it('COMICS_CACHE_CONTROL — публичный s-maxage 300 + SWR', () => {
    expect(COMICS_CACHE_CONTROL).toBe('public, s-maxage=300, stale-while-revalidate=60');
  });
});

describe('comics/data: getComicDetail', () => {
  it('собирает работу, отсортированные главы, алиасы, авторов, связи и адаптации', async () => {
    const fetchFn = mockFetch(
      defaultRoutes({
        comic_public_relations: () =>
          json([
            {
              work_id: WORK_ID,
              related_work_id: 'rel-1',
              relation_type: 'SEQUEL',
              direction: 'comic_is_source',
              slug: 'work-two',
              title_ru: 'Вторая работа',
              kind: 'manga',
              publication_year: 2024,
              cover_url: 'https://cdn.example.com/two.jpg',
            },
          ]),
        comic_public_adaptations: () =>
          json([
            { anime_id: 154587, comic_work_id: WORK_ID, normalized_relation_type: 'ADAPTED_FROM', direction: 'comic_is_source', is_primary: true },
            { anime_id: 999, comic_work_id: WORK_ID, normalized_relation_type: 'RELATED', direction: 'comic_is_source', is_primary: false },
            { anime_id: 123456, comic_work_id: WORK_ID, normalized_relation_type: 'RELATED', direction: 'comic_is_source', is_primary: false },
          ]),
        titles: () =>
          json([
            { anilist_id: 154587, slug: 'sousou-no-frieren', title_ru: 'Провожающая в последний путь Фрирен', hidden: false },
            { anilist_id: 123456, slug: 'other-anime', title_ru: '', hidden: false },
          ]),
      }),
    );

    const detail = await getComicDetail('sousou-no-frieren');
    expect(detail.available).toBe(true);
    expect(detail.work?.id).toBe(WORK_ID);
    expect(detail.chapters.map((c) => c.id)).toEqual([CH1, CH3, CH2]);
    expect(detail.chapters[0].reading_url).toBe('https://reader.example.com/ch/1');
    expect(detail.chapters[1].reading_url).toBeNull();
    expect(detail.aliases).toEqual([{ work_id: WORK_ID, alias: 'Frieren', alias_type: 'alternative_title' }]);
    expect(detail.credits).toEqual([{ work_id: WORK_ID, name: 'Канэхито Ямада', role: 'author', billing_order: 1 }]);
    expect(detail.relations).toHaveLength(1);
    expect(detail.relations[0]).toMatchObject({ slug: 'work-two', relation_type: 'SEQUEL', title_ru: 'Вторая работа' });

    /* Адаптация 999 не нашлась в titles → не показывается; 123456 — с фолбэком titleRu=slug. */
    expect(detail.adaptations).toEqual([
      { animeId: 154587, slug: 'sousou-no-frieren', titleRu: 'Провожающая в последний путь Фрирен', direction: 'comic_is_source', relationType: 'ADAPTED_FROM', isPrimary: true },
      { animeId: 123456, slug: 'other-anime', titleRu: 'other-anime', direction: 'comic_is_source', relationType: 'RELATED', isPrimary: false },
    ]);

    const titleCall = fetchFn.mock.calls.map((c) => String(c[0])).find((u) => u.includes('/rest/v1/titles?'));
    expect(titleCall).toBeDefined();
    const tq = new URL(titleCall as string).searchParams;
    expect(tq.get('anilist_id')).toBe('in.(154587,999,123456)');
    expect(tq.get('hidden')).toBe('eq.false');
  });

  it('невалидный slug — без сети, available:true/work:null (маршрут отдаст 404)', async () => {
    const fetchFn = mockFetch(defaultRoutes());
    const detail = await getComicDetail('BAD SLUG');
    expect(detail).toEqual({ available: true, work: null, chapters: [], aliases: [], credits: [], relations: [], adaptations: [] });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('работы нет в публичном каталоге → available:true, work:null', async () => {
    const fetchFn = mockFetch(defaultRoutes({ comic_public_catalog: () => json([]) }));
    const detail = await getComicDetail('no-such-work');
    expect(detail.available).toBe(true);
    expect(detail.work).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('каталог недоступен (сеть/500) → available:false', async () => {
    mockFetch(defaultRoutes({ comic_public_catalog: () => new Response('down', { status: 503 }) }));
    const detail = await getComicDetail('sousou-no-frieren');
    expect(detail.available).toBe(false);
    expect(detail.work).toBeNull();
  });
});

describe('comics/data: getComicChapter', () => {
  it('находит главу по UUID и отдаёт соседей в порядке чтения', async () => {
    mockFetch(defaultRoutes());
    const view = await getComicChapter('sousou-no-frieren', CH3);
    expect(view.available).toBe(true);
    expect(view.work?.slug).toBe('sousou-no-frieren');
    expect(view.chapter?.id).toBe(CH3);
    expect(view.prev?.id).toBe(CH1);
    expect(view.next?.id).toBe(CH2);

    const first = await getComicChapter('sousou-no-frieren', CH1);
    expect(first.prev).toBeNull();
    expect(first.next?.id).toBe(CH3);

    const last = await getComicChapter('sousou-no-frieren', CH2);
    expect(last.next).toBeNull();
    expect(last.prev?.id).toBe(CH3);
  });

  it('невалидный UUID или slug — без сети, честное «не найдено»', async () => {
    const fetchFn = mockFetch(defaultRoutes());
    expect(await getComicChapter('sousou-no-frieren', 'not-a-uuid')).toEqual({ available: true, work: null, chapter: null, prev: null, next: null });
    expect(await getComicChapter('BAD', CH1)).toEqual({ available: true, work: null, chapter: null, prev: null, next: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('глава не принадлежит работе → chapter:null при available:true', async () => {
    const otherUuid = '55555555-5555-4555-8555-555555555555';
    mockFetch(defaultRoutes());
    const view = await getComicChapter('sousou-no-frieren', otherUuid);
    expect(view).toEqual({ available: true, work: view.work, chapter: null, prev: null, next: null });
  });

  it('сеть недоступна → available:false', async () => {
    mockFetch(defaultRoutes({ comic_public_catalog: () => Promise.reject(new Error('offline')) }));
    expect((await getComicChapter('sousou-no-frieren', CH1)).available).toBe(false);
  });
});

describe('comics/data: фасеты и embed-origins', () => {
  it('getComicsFacets: kinds по счётчику и порядку типов, genres по счётчику; нули отбрасываются', async () => {
    mockFetch({
      comic_public_kind_counts: () =>
        json([
          { kind: 'manhwa', work_count: 5 },
          { kind: 'manga', work_count: 5 },
          { kind: 'comic', work_count: 0 },
          { kind: 'webtoon', work_count: 12 },
        ]),
      comic_public_genre_counts: () =>
        json([
          { genre: 'drama', work_count: 7 },
          { genre: 'action', work_count: 7 },
          { genre: 'empty', work_count: 0 },
        ]),
    });
    const facets = await getComicsFacets();
    expect(facets.kinds).toEqual([
      { kind: 'webtoon', work_count: 12 },
      { kind: 'manga', work_count: 5 },
      { kind: 'manhwa', work_count: 5 },
    ]);
    expect(facets.genres).toEqual([
      { genre: 'action', work_count: 7 },
      { genre: 'drama', work_count: 7 },
    ]);
  });

  it('getComicsFacets: недоступность → пустые списки', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    mockFetch({});
    expect(await getComicsFacets()).toEqual({ kinds: [], genres: [] });
  });

  it('sortComicKinds: при равных счётчиках — порядок COMIC_KIND_ORDER, неизвестные в конце', () => {
    const sorted = sortComicKinds([
      { kind: 'zzz', work_count: 3 },
      { kind: 'one_shot', work_count: 3 },
      { kind: 'manga', work_count: 3 },
      { kind: 'webtoon', work_count: 10 },
      { kind: 'comic', work_count: 3 },
    ]);
    expect(sorted.map((s) => s.kind)).toEqual(['webtoon', 'manga', 'comic', 'one_shot', 'zzz']);
  });

  it('getComicEmbedOrigins читает COMICS_EMBED_FRAME_ORIGINS в рантайме', () => {
    expect(getComicEmbedOrigins()).toEqual([]);
    vi.stubEnv('COMICS_EMBED_FRAME_ORIGINS', 'https://reader.example.com/x, http://insecure.example.com https://cdn.example.org');
    expect(getComicEmbedOrigins()).toEqual(['https://reader.example.com', 'https://cdn.example.org']);
  });
});
