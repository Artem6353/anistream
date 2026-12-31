import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMICS_CACHE_CONTROL,
  getComicChapter,
  getComicChapterPages,
  getComicChapterText,
  getComicDetail,
  getComicEmbedOrigins,
  getComicsFacets,
  listComics,
  normalizeComicCatalogItem,
  normalizeComicChapter,
  normalizeComicChapterPage,
  normalizeComicChapterText,
  normalizeComicProgress,
  normalizeComicVolume,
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
const CH_TEXT = '66666666-6666-4666-8666-666666666666';
const CH_IMG = '77777777-7777-4777-8777-777777777777';
const PAGE1 = '88888888-8888-4888-8888-888888888881';
const PAGE2 = '88888888-8888-4888-8888-888888888882';
const SHA = 'a'.repeat(64);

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
    comic_public_hosted_chapters: () => json([]),
    comic_public_volumes: () => json([]),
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
    /* Гейты view не кешируются в Next Data Cache: запрос идёт с cache: no-store. */
    expect((init as RequestInit).cache).toBe('no-store');
    expect((init as { next?: { revalidate?: number } }).next?.revalidate).toBeUndefined();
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

  it('COMICS_CACHE_CONTROL — private, no-store (гейты считаются на каждом SELECT)', () => {
    expect(COMICS_CACHE_CONTROL).toBe('private, no-store');
    expect(COMICS_CACHE_CONTROL).not.toMatch(/public|s-maxage|stale-while-revalidate/);
    expect(COMICS_CACHE_CONTROL).not.toContain('max-age=');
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
    expect(detail).toEqual({
      available: true,
      work: null,
      chapters: [],
      volumes: [],
      aliases: [],
      credits: [],
      relations: [],
      adaptations: [],
    });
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

describe('comics/data: GB-16 нормализаторы hosted-модели', () => {
  const baseRow = { id: CH_IMG, work_id: WORK_ID, chapter_number: 3, chapter_number_text: '3', chapter_kind: 'regular', language: 'ru' };

  it('normalizeComicChapter: licensed_hosted + content_type, без reading_url; внешние режимы не получают content_type', () => {
    const img = normalizeComicChapter({
      ...baseRow,
      reading_mode: 'licensed_hosted',
      content_type: 'images',
      reading_url: 'https://should-be-ignored.example.com/x',
      volume_number: '2.50',
      page_count: 18,
    });
    expect(img).toMatchObject({
      reading_mode: 'licensed_hosted',
      content_type: 'images',
      reading_url: null,
      word_count: null,
      volume_number: 2.5,
    });

    const text = normalizeComicChapter({
      ...baseRow,
      id: CH_TEXT,
      reading_mode: 'licensed_hosted',
      content_type: 'text',
      reading_url: 'https://should-be-ignored.example.com/y',
      word_count: '1234',
      page_count: 0,
    });
    expect(text).toMatchObject({ content_type: 'text', reading_url: null, word_count: 1234 });

    /* Неизвестный content_type у hosted → null (fail-closed). */
    expect(normalizeComicChapter({ ...baseRow, reading_mode: 'licensed_hosted', content_type: 'video' })).toMatchObject({
      reading_mode: 'licensed_hosted',
      content_type: null,
      word_count: null,
    });
    /* Внешний режим игнорирует content_type/word_count. */
    expect(
      normalizeComicChapter({
        ...baseRow,
        reading_mode: 'external_link',
        reading_url: 'https://ok.example.com/3',
        content_type: 'text',
        word_count: 50,
      }),
    ).toMatchObject({ reading_mode: 'external_link', reading_url: 'https://ok.example.com/3', content_type: null, word_count: null });
  });

  it('normalizeComicVolume: номер > 0, строковый numeric(6,2) приводится к числу', () => {
    expect(normalizeComicVolume({ id: 'v1', work_id: WORK_ID, volume_number: '1.50', title_ru: 'Том 1', description_ru: null, published_at: null })).toEqual({
      id: 'v1',
      work_id: WORK_ID,
      volume_number: 1.5,
      title_ru: 'Том 1',
      description_ru: null,
      published_at: null,
    });
    expect(normalizeComicVolume({ id: 'v1', work_id: WORK_ID, volume_number: 0 })).toBeNull();
    expect(normalizeComicVolume({ id: 'v1', work_id: WORK_ID, volume_number: -2 })).toBeNull();
    expect(normalizeComicVolume({ id: 'v1', work_id: WORK_ID })).toBeNull();
    expect(normalizeComicVolume({ id: 'v1' })).toBeNull();
    expect(normalizeComicVolume(null)).toBeNull();
  });

  it('normalizeComicChapterPage: валидирует формат, размеры, checksum и номер страницы', () => {
    const row = {
      id: PAGE1,
      chapter_id: CH_IMG,
      page_number: 1,
      width: 900,
      height: 1300,
      format: 'webp',
      byte_size: 123456,
      checksum_sha256: SHA,
      storage_path: 'comics/secret/1.webp',
    };
    const page = normalizeComicChapterPage(row);
    expect(page).toEqual({
      id: PAGE1,
      chapter_id: CH_IMG,
      page_number: 1,
      width: 900,
      height: 1300,
      format: 'webp',
      byte_size: 123456,
      checksum_sha256: SHA,
    });
    /* storage_path не попадает в нормализованную модель. */
    expect(page && 'storage_path' in page).toBe(false);
    expect(normalizeComicChapterPage({ ...row, format: 'gif' })).toBeNull();
    expect(normalizeComicChapterPage({ ...row, checksum_sha256: 'abc' })).toBeNull();
    expect(normalizeComicChapterPage({ ...row, width: 0 })).toBeNull();
    expect(normalizeComicChapterPage({ ...row, page_number: 0 })).toBeNull();
    expect(normalizeComicChapterPage({ ...row, byte_size: -1 })).toBeNull();
  });

  it('normalizeComicChapterText: только ru, непустой текст, markdown/plain, word_count по словам', () => {
    const row = {
      chapter_id: CH_TEXT,
      work_id: WORK_ID,
      language: 'ru',
      format: 'markdown',
      content: '  Первый абзац.\n\nВторой абзац.  ',
      char_count: 30,
      word_count: null,
      updated_at: '2026-12-27T00:00:00Z',
    };
    expect(normalizeComicChapterText(row)).toEqual({
      chapter_id: CH_TEXT,
      work_id: WORK_ID,
      language: 'ru',
      format: 'markdown',
      content: '  Первый абзац.\n\nВторой абзац.  ',
      char_count: 30,
      word_count: 4,
      updated_at: '2026-12-27T00:00:00Z',
    });
    expect(normalizeComicChapterText({ ...row, language: 'en' })).toBeNull();
    expect(normalizeComicChapterText({ ...row, content: '   ' })).toBeNull();
    expect(normalizeComicChapterText({ ...row, format: 'html' })).toBeNull();
    expect(normalizeComicChapterText({ ...row, chapter_id: '' })).toBeNull();
    expect(normalizeComicChapterText(null)).toBeNull();
  });
});

describe('comics/data: GB-16 hosted-главы, тома, страницы и текст', () => {
  const HOSTED_TEXT_ROW = {
    id: CH_TEXT,
    work_id: WORK_ID,
    chapter_number: 3,
    chapter_number_text: '3',
    chapter_kind: 'regular',
    volume_number: 2,
    volume_text: null,
    title_ru: 'Глава 3',
    language: 'ru',
    page_count: 0,
    published_at: '2026-01-04T00:00:00Z',
    reading_source_id: 'src-1',
    source_name: 'AniNova',
    attribution_text: null,
    reading_mode: 'licensed_hosted',
    reading_url: null,
    content_type: 'text',
    word_count: 1500,
  };
  const HOSTED_IMG_ROW = {
    ...HOSTED_TEXT_ROW,
    id: CH_IMG,
    chapter_number: 4,
    chapter_number_text: '4',
    title_ru: 'Глава 4',
    page_count: 18,
    content_type: 'images',
    word_count: 0,
    published_at: '2026-01-05T00:00:00Z',
  };
  const VOLUME_ROWS = [
    { id: 'v2', work_id: WORK_ID, volume_number: 2, title_ru: 'Том 2', description_ru: null, published_at: null },
    { id: 'v1', work_id: WORK_ID, volume_number: 1, title_ru: 'Том 1', description_ru: 'Первый том', published_at: '2026-01-01T00:00:00Z' },
  ];

  it('getComicDetail: сливает внешние и hosted-главы в порядке чтения и отдаёт тома по номеру', async () => {
    mockFetch(
      defaultRoutes({
        comic_public_hosted_chapters: () => json([HOSTED_IMG_ROW, HOSTED_TEXT_ROW]),
        comic_public_volumes: () => json(VOLUME_ROWS),
      }),
    );
    const detail = await getComicDetail('sousou-no-frieren');
    /* Нумерованные внешние и hosted — по номеру, ненумерованный бонус CH2 — в конце. */
    expect(detail.chapters.map((c) => c.id)).toEqual([CH1, CH3, CH_TEXT, CH_IMG, CH2]);
    expect(detail.chapters[2]).toMatchObject({ reading_mode: 'licensed_hosted', content_type: 'text', word_count: 1500 });
    expect(detail.chapters[3]).toMatchObject({ reading_mode: 'licensed_hosted', content_type: 'images', word_count: null });
    expect(detail.volumes.map((v) => v.volume_number)).toEqual([1, 2]);
    expect(detail.volumes[0].title_ru).toBe('Том 1');
  });

  it('getComicDetail: дубликат id — побеждает hosted-запись, дубля в списке нет', async () => {
    mockFetch(
      defaultRoutes({
        comic_public_hosted_chapters: () => json([{ ...HOSTED_TEXT_ROW, id: CH3 }]),
      }),
    );
    const detail = await getComicDetail('sousou-no-frieren');
    expect(detail.chapters.map((c) => c.id)).toEqual([CH1, CH3, CH2]);
    const merged = detail.chapters.find((c) => c.id === CH3);
    expect(merged?.reading_mode).toBe('licensed_hosted');
    expect(merged?.content_type).toBe('text');
  });

  it('getComicDetail: недоступность hosted-эндпоинта не ломает внешние главы и тома', async () => {
    mockFetch(
      defaultRoutes({
        comic_public_hosted_chapters: () => new Response('down', { status: 503 }),
        comic_public_volumes: () => Promise.reject(new Error('offline')),
      }),
    );
    const detail = await getComicDetail('sousou-no-frieren');
    expect(detail.available).toBe(true);
    expect(detail.chapters.map((c) => c.id)).toEqual([CH1, CH3, CH2]);
    expect(detail.volumes).toEqual([]);
  });

  it('getComicChapter: находит hosted-главу и считает соседей вместе с hosted', async () => {
    mockFetch(
      defaultRoutes({
        comic_public_hosted_chapters: () => json([HOSTED_TEXT_ROW, HOSTED_IMG_ROW]),
      }),
    );
    const view = await getComicChapter('sousou-no-frieren', CH_TEXT);
    expect(view.available).toBe(true);
    expect(view.chapter).toMatchObject({ id: CH_TEXT, reading_mode: 'licensed_hosted', content_type: 'text' });
    expect(view.prev?.id).toBe(CH3);
    expect(view.next?.id).toBe(CH_IMG);

    /* После hosted-изображений остаётся ненумерованный бонус CH2. */
    const last = await getComicChapter('sousou-no-frieren', CH_IMG);
    expect(last.next?.id).toBe(CH2);
    expect(last.prev?.id).toBe(CH_TEXT);
  });

  it('getComicChapterPages: сортирует по page_number, читает comic_public_chapter_pages с order/limit', async () => {
    const fetchFn = mockFetch(
      defaultRoutes({
        comic_public_chapter_pages: () =>
          json([
            { id: PAGE2, chapter_id: CH_IMG, page_number: 2, width: 900, height: 1300, format: 'png', byte_size: 10, checksum_sha256: SHA },
            { id: PAGE1, chapter_id: CH_IMG, page_number: 1, width: 900, height: 1300, format: 'webp', byte_size: 10, checksum_sha256: SHA },
            { id: 'broken', chapter_id: CH_IMG, page_number: 3, width: 900, height: 1300, format: 'gif', byte_size: 10, checksum_sha256: SHA },
          ]),
      }),
    );
    const pages = await getComicChapterPages(CH_IMG);
    expect(pages.map((p) => p.id)).toEqual([PAGE1, PAGE2]);
    const call = fetchFn.mock.calls.map((c) => String(c[0])).find((u) => u.includes('comic_public_chapter_pages?'));
    expect(call).toBeDefined();
    const qs = new URL(call as string).searchParams;
    expect(qs.get('select')).toContain('page_number');
    expect(qs.get('select')).not.toContain('storage_path');
    expect(qs.get('chapter_id')).toBe(`eq.${CH_IMG}`);
    expect(qs.get('order')).toBe('page_number.asc');
    expect(qs.get('limit')).toBe('5000');
  });

  it('getComicChapterPages: невалидный UUID — без сети; сбой сети — пустой список', async () => {
    const fetchFn = mockFetch(defaultRoutes());
    expect(await getComicChapterPages('not-a-uuid')).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();

    mockFetch(defaultRoutes({ comic_public_chapter_pages: () => Promise.reject(new Error('offline')) }));
    expect(await getComicChapterPages(CH_IMG)).toEqual([]);
  });

  it('getComicChapterText: отдаёт ru-текст; не-ru и невалидный UUID → null', async () => {
    const row = {
      chapter_id: CH_TEXT,
      work_id: WORK_ID,
      language: 'ru',
      format: 'markdown',
      content: '# Заголовок\n\nТекст главы.',
      char_count: 26,
      word_count: 4,
      updated_at: '2026-12-27T00:00:00Z',
    };
    const fetchFn = mockFetch(defaultRoutes({ comic_public_chapter_texts: () => json([row]) }));
    const text = await getComicChapterText(CH_TEXT);
    expect(text).toMatchObject({ chapter_id: CH_TEXT, language: 'ru', format: 'markdown', word_count: 4 });
    const call = fetchFn.mock.calls.map((c) => String(c[0])).find((u) => u.includes('comic_public_chapter_texts?'));
    const qs = new URL(call as string).searchParams;
    expect(qs.get('chapter_id')).toBe(`eq.${CH_TEXT}`);
    expect(qs.get('limit')).toBe('1');

    const fetchFn2 = mockFetch(defaultRoutes({ comic_public_chapter_texts: () => json([row]) }));
    expect(await getComicChapterText('nope')).toBeNull();
    expect(fetchFn2).not.toHaveBeenCalled();

    mockFetch(defaultRoutes({ comic_public_chapter_texts: () => json([{ ...row, language: 'en' }]) }));
    expect(await getComicChapterText(CH_TEXT)).toBeNull();

    mockFetch(defaultRoutes({ comic_public_chapter_texts: () => new Response('down', { status: 500 }) }));
    expect(await getComicChapterText(CH_TEXT)).toBeNull();
  });
});
