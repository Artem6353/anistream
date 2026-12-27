import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Контракт API-маршрутов комиксов (P4):
 *   /api/comics                — каталог (read-only, кэш CDN);
 *   /api/comics/[slug]         — карточка работы (400/404/503/500);
 *   /api/comics/progress       — прогресс чтения (только authenticated, RLS own-row).
 *
 * Слой данных и Supabase замоканы: проверяем коды ответов, формы JSON и
 * передачу параметров, а не сеть.
 */

const h = vi.hoisted(() => ({
  listComics: vi.fn(),
  getComicDetail: vi.fn(),
  normalizeComicProgress: vi.fn(),
  createServerSupabase: vi.fn(),
}));

vi.mock('@/lib/comics/data', () => ({
  COMICS_CACHE_CONTROL: 'public, s-maxage=300, stale-while-revalidate=60',
  listComics: h.listComics,
  getComicDetail: h.getComicDetail,
  normalizeComicProgress: h.normalizeComicProgress,
}));
vi.mock('@/lib/supabase/server', () => ({ createServerSupabase: h.createServerSupabase }));

import { GET as listGET } from '../app/api/comics/route';
import { GET as detailGET } from '../app/api/comics/[slug]/route';
import { GET as progressGET, POST as progressPOST } from '../app/api/comics/progress/route';
import { GET as pageGET } from '../app/api/comics/pages/[page]/route';

const CACHE = 'public, s-maxage=300, stale-while-revalidate=60';
const CH1 = '22222222-2222-4222-8222-222222222222';
const CH2 = '33333333-3333-4333-8333-333333333333';
const USER_ID = '00000000-0000-4000-8000-000000000001';

type QueryResult = { data?: unknown; error?: unknown };

function makeChain(result: QueryResult) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order', 'limit', 'upsert', 'single'] as const) {
    chain[m] = vi.fn(() => chain);
  }
  (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

function makeClient(opts: { user?: { id: string } | null; authError?: unknown; authThrows?: boolean; query?: QueryResult } = {}) {
  const chain = makeChain(opts.query ?? { data: [], error: null });
  const client = {
    auth: {
      getUser: vi.fn(async () => {
        if (opts.authThrows) throw new Error('auth endpoint unreachable');
        if (opts.user === null || opts.user === undefined) return { data: { user: null }, error: opts.authError ?? { message: 'invalid jwt' } };
        return { data: { user: opts.user }, error: null };
      }),
    },
    from: vi.fn(() => chain),
  };
  return { client, chain };
}

function jsonRequest(url: string, body: unknown): Request {
  return new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

beforeEach(() => {
  h.listComics.mockReset();
  h.getComicDetail.mockReset();
  h.createServerSupabase.mockReset();
  h.normalizeComicProgress.mockReset();
  h.normalizeComicProgress.mockImplementation((row: Record<string, unknown>) =>
    row && typeof row.chapter_id === 'string'
      ? { chapterId: row.chapter_id, page: row.page, completed: row.completed, lastReadAt: row.last_read_at ?? null }
      : null,
  );
});

describe('GET /api/comics', () => {
  it('передаёт разобранные параметры и отдаёт ленту с кэш-заголовком', async () => {
    h.listComics.mockResolvedValue({
      available: true,
      items: [{ id: 'w1', slug: 'work-one', title_ru: 'Работа' }],
      total: 57,
      page: 2,
      pageSize: 24,
      pages: 3,
      hasMore: true,
    });
    const res = await listGET(new Request('https://aninova.test/api/comics?q=%D1%84%D1%80%D0%B8%D1%80%D0%B5%D0%BD&kind=MANGA&genre=Drama&page=2'));
    expect(h.listComics).toHaveBeenCalledWith({ q: 'фрирен', kind: 'manga', genre: 'drama', page: 2 });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(CACHE);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      available: true,
      total: 57,
      page: 2,
      pageSize: 24,
      pages: 3,
      hasMore: true,
      query: { q: 'фрирен', kind: 'manga', genre: 'drama', page: 2 },
    });
    expect(body.items).toHaveLength(1);
  });

  it('невалидные kind/genre/page безопасно сбрасываются', async () => {
    h.listComics.mockResolvedValue({ available: false, items: [], total: 0, page: 1, pageSize: 24, pages: 0, hasMore: false });
    const res = await listGET(new Request('https://aninova.test/api/comics?kind=evil&genre=..%2Fetc&page=-1'));
    expect(h.listComics).toHaveBeenCalledWith({ q: '', kind: '', genre: '', page: 1 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { available: boolean; items: unknown[] };
    expect(body.available).toBe(false);
    expect(body.items).toEqual([]);
  });

  it('исключение слоя данных → 500 JSON с причиной и no-store', async () => {
    h.listComics.mockRejectedValue(new Error('unexpected boom'));
    const res = await listGET(new Request('https://aninova.test/api/comics'));
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'comics', message: 'unexpected boom' });
  });
});

describe('GET /api/comics/[slug]', () => {
  const call = (slug: string) => detailGET(new Request(`https://aninova.test/api/comics/${slug}`), { params: Promise.resolve({ slug }) });

  it('невалидный slug → 400 без обращения к данным', async () => {
    const res = await call('BAD_SLUG');
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'bad slug' });
    expect(h.getComicDetail).not.toHaveBeenCalled();
  });

  it('данные недоступны → 503 comics_unavailable', async () => {
    h.getComicDetail.mockResolvedValue({ available: false, work: null, chapters: [], aliases: [], credits: [], relations: [], adaptations: [] });
    const res = await call('work-one');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'comics_unavailable' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('работа не найдена → 404 not found', async () => {
    h.getComicDetail.mockResolvedValue({ available: true, work: null, chapters: [], aliases: [], credits: [], relations: [], adaptations: [] });
    const res = await call('missing-work');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not found' });
  });

  it('успех → 200 detail с кэш-заголовком', async () => {
    const detail = { available: true, work: { id: 'w1', slug: 'work-one', title_ru: 'Работа' }, chapters: [], aliases: [], credits: [], relations: [], adaptations: [] };
    h.getComicDetail.mockResolvedValue(detail);
    const res = await call('work-one');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(CACHE);
    expect(await res.json()).toEqual(detail);
  });

  it('исключение → 500 JSON no-store', async () => {
    h.getComicDetail.mockRejectedValue(new Error('db exploded'));
    const res = await call('work-one');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'comics', message: 'db exploded' });
  });
});

describe('GET /api/comics/progress', () => {
  it('Supabase не настроен → 503 auth_unavailable', async () => {
    h.createServerSupabase.mockResolvedValue(null);
    const res = await progressGET();
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'auth_unavailable' });
  });

  it('аноним (getUser без пользователя) → 401 unauthorized', async () => {
    h.createServerSupabase.mockResolvedValue(makeClient({ user: null }).client);
    const res = await progressGET();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
  });

  it('getUser бросает → 401, а не 500', async () => {
    h.createServerSupabase.mockResolvedValue(makeClient({ authThrows: true }).client);
    expect((await progressGET()).status).toBe(401);
    expect((await progressPOST(jsonRequest('https://aninova.test/api/comics/progress', { chapter_id: CH1 }))).status).toBe(401);
  });

  it('authenticated → 200 items только текущего пользователя (RLS own-row)', async () => {
    const { client, chain } = makeClient({
      user: { id: USER_ID },
      query: { data: [{ chapter_id: CH1, page: 4, completed: false, last_read_at: '2026-01-01T10:00:00Z' }], error: null },
    });
    h.createServerSupabase.mockResolvedValue(client);
    const res = await progressGET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ items: [{ chapterId: CH1, page: 4, completed: false, lastReadAt: '2026-01-01T10:00:00Z' }] });
    expect(client.from).toHaveBeenCalledWith('user_comic_progress');
    expect(chain.select).toHaveBeenCalledWith('chapter_id,page,completed,last_read_at');
    expect(chain.eq).toHaveBeenCalledWith('user_id', USER_ID);
    expect(chain.order).toHaveBeenCalledWith('last_read_at', { ascending: false });
    expect(chain.limit).toHaveBeenCalledWith(2000);
  });

  it('ошибка чтения → 502 progress_read_failed', async () => {
    h.createServerSupabase.mockResolvedValue(makeClient({ user: { id: USER_ID }, query: { data: null, error: { message: 'rls' } } }).client);
    const res = await progressGET();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'progress_read_failed' });
  });
});

describe('POST /api/comics/progress', () => {
  it('аноним → 401 без записи в БД', async () => {
    const { client } = makeClient({ user: null });
    h.createServerSupabase.mockResolvedValue(client);
    const res = await progressPOST(jsonRequest('https://aninova.test/api/comics/progress', { chapter_id: CH1, completed: true }));
    expect(res.status).toBe(401);
    expect(client.from).not.toHaveBeenCalled();
  });

  it('невалидный chapter_id / битый JSON → 400 bad chapter_id', async () => {
    const { client } = makeClient({ user: { id: USER_ID } });
    h.createServerSupabase.mockResolvedValue(client);
    for (const body of [{ chapter_id: 'not-uuid' }, { chapter_id: 123 }, {}, null]) {
      const res = await progressPOST(jsonRequest('https://aninova.test/api/comics/progress', body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'bad chapter_id' });
    }
    const broken = await progressPOST(new Request('https://aninova.test/api/comics/progress', { method: 'POST', body: '{oops' }));
    expect(broken.status).toBe(400);
    expect(client.from).not.toHaveBeenCalled();
  });

  it('upsert с onConflict user_id,chapter_id и user_id из сессии', async () => {
    const { client, chain } = makeClient({
      user: { id: USER_ID },
      query: { data: { chapter_id: CH1, page: 5, completed: true, last_read_at: '2026-01-02T10:00:00Z' }, error: null },
    });
    h.createServerSupabase.mockResolvedValue(client);
    const res = await progressPOST(jsonRequest('https://aninova.test/api/comics/progress', { chapter_id: CH1, page: 5, completed: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ item: { chapterId: CH1, page: 5, completed: true, lastReadAt: '2026-01-02T10:00:00Z' } });
    expect(client.from).toHaveBeenCalledWith('user_comic_progress');
    expect(chain.upsert).toHaveBeenCalledWith(
      { user_id: USER_ID, chapter_id: CH1, page: 5, completed: true, last_read_at: expect.any(String) },
      { onConflict: 'user_id,chapter_id' },
    );
    expect(chain.select).toHaveBeenCalledWith('chapter_id,page,completed,last_read_at');
    expect(chain.single).toHaveBeenCalled();
  });

  it('значения по умолчанию: page=0, completed=false; мусорные поля игнорируются', async () => {
    const { client, chain } = makeClient({
      user: { id: USER_ID },
      query: { data: { chapter_id: CH2, page: 0, completed: false, last_read_at: null }, error: null },
    });
    h.createServerSupabase.mockResolvedValue(client);
    const res = await progressPOST(
      jsonRequest('https://aninova.test/api/comics/progress', { chapter_id: ` ${CH2} `, page: -3, completed: 'true', user_id: 'someone-else' }),
    );
    expect(res.status).toBe(200);
    const payload = (chain.upsert as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>;
    expect(payload).toMatchObject({ user_id: USER_ID, chapter_id: CH2, page: 0, completed: false });
    expect(payload.user_id).not.toBe('someone-else');
  });

  it('ошибка записи → 502 progress_write_failed', async () => {
    h.createServerSupabase.mockResolvedValue(makeClient({ user: { id: USER_ID }, query: { data: null, error: { message: 'denied' } } }).client);
    const res = await progressPOST(jsonRequest('https://aninova.test/api/comics/progress', { chapter_id: CH1 }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'progress_write_failed' });
  });
});

describe('GET /api/comics/pages/[page] (GB-16)', () => {
  const SB = 'https://staging.supabase.test';
  const KEY = 'service-test-key';
  const PAGE_ID = '88888888-8888-4888-8888-888888888881';
  const STORAGE_PATH = 'comics/hosted/work-one/1/001.webp';
  const SIGNED = `${SB}/storage/v1/object/sign/comic-pages/${STORAGE_PATH}?token=abc`;

  type Call = { url: URL; init?: RequestInit };
  type Handler = (call: Call) => Response | Promise<Response>;

  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

  function mockStorageFetch(routes: Record<string, Handler>) {
    const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      const key = `${url.pathname}${url.search}`;
      const handler = routes[key] ?? routes[url.pathname];
      if (!handler) return new Response('not mocked', { status: 500 });
      return handler({ url, init });
    });
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  const visibleKey = `/rest/v1/comic_public_chapter_pages?select=id&id=eq.${PAGE_ID}&limit=1`;
  const baseKey = `/rest/v1/comic_chapter_pages?select=storage_path&id=eq.${PAGE_ID}&limit=1`;
  const signKey = `/storage/v1/object/sign/comic-pages/${STORAGE_PATH}`;

  function okRoutes(overrides: Record<string, Handler> = {}): Record<string, Handler> {
    return {
      [visibleKey]: () => json([{ id: PAGE_ID }]),
      [baseKey]: () => json([{ storage_path: STORAGE_PATH }]),
      [signKey]: () => json({ signedURL: `/object/sign/comic-pages/${STORAGE_PATH}?token=abc` }),
      ...overrides,
    };
  }

  const call = (page = PAGE_ID) => pageGET(new Request(`https://aninova.test/api/comics/pages/${page}`), { params: Promise.resolve({ page }) });

  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SB);
    vi.stubEnv('SUPABASE_SERVICE_KEY', KEY);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('без env (URL/сервисный ключ) → 503 reader_not_configured, сеть не трогаем', async () => {
    vi.stubEnv('SUPABASE_SERVICE_KEY', '');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    const fetchFn = mockStorageFetch(okRoutes());
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'reader_not_configured' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('SUPABASE_SERVICE_ROLE_KEY работает как фолбэк', async () => {
    vi.stubEnv('SUPABASE_SERVICE_KEY', '');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', KEY);
    mockStorageFetch(okRoutes());
    expect((await call()).status).toBe(307);
  });

  it('невалидный UUID → 404 page_not_found без сети', async () => {
    const fetchFn = mockStorageFetch(okRoutes());
    const res = await call('not-a-uuid');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'page_not_found' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('страница не видна в comic_public_chapter_pages → 404, storage_path не читаем', async () => {
    const fetchFn = mockStorageFetch(okRoutes({ [visibleKey]: () => json([]) }));
    const res = await call();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'page_not_found' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('сбой проверки видимости → 502 reader_lookup_failed', async () => {
    mockStorageFetch(okRoutes({ [visibleKey]: () => new Response('boom', { status: 500 }) }));
    const res = await call();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'reader_lookup_failed' });

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))));
    expect(await (await call()).json()).toEqual({ error: 'reader_lookup_failed' });
  });

  it('сбой чтения базовой таблицы → 502 reader_lookup_failed', async () => {
    mockStorageFetch(okRoutes({ [baseKey]: () => new Response('boom', { status: 403 }) }));
    const res = await call();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'reader_lookup_failed' });
  });

  it('некорректный или отсутствующий storage_path → 502 reader_storage_failed, подписи нет', async () => {
    for (const storage_path of ['../secret/file.webp', 'comics/a.exe', 'other/x.webp', '', null]) {
      const fetchFn = mockStorageFetch(okRoutes({ [baseKey]: () => json([{ storage_path }]) }));
      const res = await call();
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'reader_storage_failed' });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    }
    const fetchErr = mockStorageFetch(okRoutes({ [baseKey]: () => json([]) }));
    expect((await call()).status).toBe(502);
    expect(fetchErr).toHaveBeenCalledTimes(2);
  });

  it('Storage не выдал signed URL / чужая ссылка → 502 reader_storage_failed', async () => {
    for (const signedURL of [null, '', 'https://evil.example.com/storage/v1/object/sign/x', 'javascript:alert(1)']) {
      mockStorageFetch(okRoutes({ [signKey]: () => json({ signedURL }) }));
      const res = await call();
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'reader_storage_failed' });
    }
    mockStorageFetch(okRoutes({ [signKey]: () => new Response('denied', { status: 403 }) }));
    expect((await call()).status).toBe(502);
  });

  it('успех → 307 на короткоживущую signed-ссылку с защитными заголовками', async () => {
    const fetchFn = mockStorageFetch(okRoutes());
    const res = await call();
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(SIGNED);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const calls = fetchFn.mock.calls as Array<[string, RequestInit]>;
    expect(calls).toHaveLength(3);
    /* 1. Проверка видимости — сервисным ключом, без анонимного доступа. */
    expect(calls[0][0]).toBe(`${SB}${visibleKey}`);
    const headers = calls[0][1].headers as Record<string, string>;
    expect(headers.apikey).toBe(KEY);
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    /* 2. Базовая таблица — только storage_path. */
    expect(calls[1][0]).toBe(`${SB}${baseKey}`);
    /* 3. Подпись объекта в приватном bucket comic-pages с коротким TTL. */
    expect(calls[2][0]).toBe(`${SB}${signKey}`);
    expect(calls[2][1].method).toBe('POST');
    expect(JSON.parse(String(calls[2][1].body))).toEqual({ expiresIn: 120 });
  });

  it('абсолютный signedURL своего Storage принимается', async () => {
    mockStorageFetch(okRoutes({ [signKey]: () => json({ signedURL: SIGNED }) }));
    const res = await call();
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(SIGNED);
  });
});
