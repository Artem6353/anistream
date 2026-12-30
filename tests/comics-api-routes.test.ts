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
  COMICS_CACHE_CONTROL: 'private, no-store',
  listComics: h.listComics,
  getComicDetail: h.getComicDetail,
  normalizeComicProgress: h.normalizeComicProgress,
}));
vi.mock('@/lib/supabase/server', () => ({ createServerSupabase: h.createServerSupabase }));

import { GET as listGET } from '../app/api/comics/route';
import { GET as detailGET } from '../app/api/comics/[slug]/route';
import { GET as progressGET, POST as progressPOST } from '../app/api/comics/progress/route';
import { GET as pageGET } from '../app/api/comics/pages/[page]/route';

const CACHE = 'private, no-store';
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

describe('GET /api/comics/pages/[page] — streaming-proxy (spec 5.5)', () => {
  const SB = 'https://staging.supabase.test';
  const ANON = 'anon-public-key';
  const KEY = 'service-test-key';
  const PAGE_ID = '88888888-8888-4888-8888-888888888881';
  const STORAGE_PATH = 'comics/hosted/work-one/1/001.webp';
  const PIXELS = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 7]);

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
  const baseKey = `/rest/v1/comic_chapter_pages?select=storage_path,format,byte_size&id=eq.${PAGE_ID}&limit=1`;
  const objectKey = `/storage/v1/object/comic-pages/${STORAGE_PATH}`;

  const objectResponse = (body: Uint8Array = PIXELS, headers: Record<string, string> = {}) =>
    new Response(body as unknown as BodyInit, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(body.byteLength),
        etag: '"upstream-etag"',
        ...headers,
      },
    });

  function okRoutes(overrides: Record<string, Handler> = {}): Record<string, Handler> {
    return {
      [visibleKey]: () => json([{ id: PAGE_ID }]),
      [baseKey]: () => json([{ storage_path: STORAGE_PATH, format: 'webp', byte_size: PIXELS.byteLength }]),
      [objectKey]: () => objectResponse(),
      ...overrides,
    };
  }

  const call = (page = PAGE_ID) =>
    pageGET(new Request(`https://aninova.test/api/comics/pages/${page}`), { params: Promise.resolve({ page }) });

  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SB);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', ANON);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL_ANON_KEY', '');
    vi.stubEnv('SUPABASE_SERVICE_KEY', KEY);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('маршрут объявляет force-dynamic, revalidate=0 и force-no-store', async () => {
    const mod = await import('../app/api/comics/pages/[page]/route');
    expect((mod as Record<string, unknown>).dynamic).toBe('force-dynamic');
    expect((mod as Record<string, unknown>).revalidate).toBe(0);
    expect((mod as Record<string, unknown>).fetchCache).toBe('force-no-store');
  });

  it('без env (URL/anon/service) → 503 reader_not_configured, сеть не трогаем', async () => {
    vi.stubEnv('SUPABASE_SERVICE_KEY', '');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '');
    const fetchFn = mockStorageFetch(okRoutes());
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ error: 'reader_not_configured' });
    expect(fetchFn).not.toHaveBeenCalled();

    vi.stubEnv('SUPABASE_SERVICE_KEY', KEY);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
    expect((await call()).status).toBe(503);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('SUPABASE_SERVICE_ROLE_KEY работает как фолбэк', async () => {
    vi.stubEnv('SUPABASE_SERVICE_KEY', '');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', KEY);
    mockStorageFetch(okRoutes());
    expect((await call()).status).toBe(200);
  });

  it('невалидный UUID → 404 page_not_found без сети (в т.ч. без env)', async () => {
    const fetchFn = mockStorageFetch(okRoutes());
    const res = await call('not-a-uuid');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ error: 'page_not_found' });
    expect(fetchFn).not.toHaveBeenCalled();

    vi.stubEnv('SUPABASE_SERVICE_KEY', '');
    expect((await call('../../etc/passwd')).status).toBe(404);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('видимость проверяется anon-ключом без cookie/service-ключа; нет строки → 404', async () => {
    const fetchFn = mockStorageFetch(okRoutes({ [visibleKey]: () => json([]) }));
    const res = await call();
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ error: 'page_not_found' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${SB}${visibleKey}`);
    const headers = init.headers as Record<string, string>;
    expect(headers.apikey).toBe(ANON);
    expect(headers.Authorization).toBe(`Bearer ${ANON}`);
    expect(JSON.stringify(headers)).not.toContain(KEY);
    expect(JSON.stringify(headers)).not.toMatch(/cookie/i);
  });

  it('сбой проверки видимости → 502 reader_lookup_failed', async () => {
    mockStorageFetch(okRoutes({ [visibleKey]: () => new Response('boom', { status: 500 }) }));
    const res = await call();
    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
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

  it('строки базовой таблицы нет → 404 page_not_found (шаг 4)', async () => {
    const fetchFn = mockStorageFetch(okRoutes({ [baseKey]: () => json([]) }));
    const res = await call();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'page_not_found' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('некорректный storage_path/format → 502 reader_storage_failed, Storage не трогаем', async () => {
    const badRows = [
      { storage_path: '../secret/file.webp', format: 'webp', byte_size: 10 },
      { storage_path: 'comics/a.exe', format: 'exe', byte_size: 10 },
      { storage_path: 'other/x.webp', format: 'webp', byte_size: 10 },
      { storage_path: '', format: 'webp', byte_size: 10 },
      { storage_path: STORAGE_PATH, format: 'gif', byte_size: 10 },
      { storage_path: STORAGE_PATH, format: null, byte_size: 10 },
      { storage_path: null, format: 'webp', byte_size: 10 },
    ];
    for (const row of badRows) {
      const fetchFn = mockStorageFetch(okRoutes({ [baseKey]: () => json([row]) }));
      const res = await call();
      expect(res.status, JSON.stringify(row)).toBe(502);
      expect(await res.json()).toEqual({ error: 'reader_storage_failed' });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    }
  });

  it('объект отсутствует в Storage → 404 page_not_found, ответ не кешируется', async () => {
    mockStorageFetch(okRoutes({ [objectKey]: () => new Response('not found', { status: 404 }) }));
    const res = await call();
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ error: 'page_not_found' });
  });

  it('ошибка Storage → 502 reader_storage_failed; таймаут → 503 reader_storage_timeout', async () => {
    mockStorageFetch(okRoutes({ [objectKey]: () => new Response('boom', { status: 500 }) }));
    let res = await call();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'reader_storage_failed' });

    mockStorageFetch(okRoutes({ [objectKey]: () => new Response('denied', { status: 403 }) }));
    expect((await call()).status).toBe(502);

    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    mockStorageFetch(okRoutes({ [objectKey]: () => Promise.reject(timeout) }));
    res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ error: 'reader_storage_timeout' });

    mockStorageFetch(okRoutes({ [objectKey]: () => Promise.reject(new Error('socket hang up')) }));
    res = await call();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'reader_storage_failed' });
  });

  it('успех → 200 со streaming-телом и защитными заголовками, без Location/ETag/storage_path', async () => {
    const fetchFn = mockStorageFetch(okRoutes());
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('content-length')).toBe(String(PIXELS.byteLength));
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-disposition')).toBe('inline');
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('etag')).toBeNull();
    const dump = JSON.stringify([...res.headers.entries()]);
    expect(dump).not.toContain('storage_path');
    expect(dump).not.toContain('token=');
    expect(dump).not.toContain('/object/sign');
    const body = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(body)).toEqual(Array.from(PIXELS));

    const calls = fetchFn.mock.calls as Array<[string, RequestInit]>;
    expect(calls).toHaveLength(3);
    /* 1. Видимость — anon-ключом. */
    expect(calls[0][0]).toBe(`${SB}${visibleKey}`);
    expect((calls[0][1].headers as Record<string, string>).apikey).toBe(ANON);
    /* 2. Базовая таблица — service-ключом, только storage_path/format/byte_size. */
    expect(calls[1][0]).toBe(`${SB}${baseKey}`);
    const svcHeaders = calls[1][1].headers as Record<string, string>;
    expect(svcHeaders.apikey).toBe(KEY);
    expect(svcHeaders.Authorization).toBe(`Bearer ${KEY}`);
    /* 3. Скачивание объекта из приватного bucket (не sign, не redirect). */
    expect(calls[2][0]).toBe(`${SB}${objectKey}`);
    expect(calls[2][1].method).toBe('GET');
    expect(calls[2][1].redirect).toBe('error');
    expect((calls[2][1].headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  });

  it('Content-Type корректен для каждого формата (png/jpeg/webp/avif)', async () => {
    const formats: Array<[string, string, string]> = [
      ['png', '001.png', 'image/png'],
      ['jpeg', '001.jpg', 'image/jpeg'],
      ['webp', '001.webp', 'image/webp'],
      ['avif', '001.avif', 'image/avif'],
    ];
    for (const [format, name, mime] of formats) {
      const path = `comics/hosted/work-one/1/${name}`;
      mockStorageFetch(
        okRoutes({
          [baseKey]: () => json([{ storage_path: path, format, byte_size: PIXELS.byteLength }]),
          [`/storage/v1/object/comic-pages/${path}`]: () => objectResponse(),
        }),
      );
      const res = await call();
      expect(res.status, format).toBe(200);
      expect(res.headers.get('content-type'), format).toBe(mime);
    }
  });

  it('Content-Length берётся из Storage, если byte_size в БД не задан', async () => {
    mockStorageFetch(
      okRoutes({
        [baseKey]: () => json([{ storage_path: STORAGE_PATH, format: 'webp', byte_size: null }]),
        [objectKey]: () => objectResponse(PIXELS, { 'content-length': String(PIXELS.byteLength) }),
      }),
    );
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe(String(PIXELS.byteLength));
  });

  it('после отзыва права (строка исчезла из view) та же страница → 404, объект не запрашивается', async () => {
    mockStorageFetch(okRoutes());
    expect((await call()).status).toBe(200);
    const fetchFn = mockStorageFetch(okRoutes({ [visibleKey]: () => json([]) }));
    const res = await call();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'page_not_found' });
    const after = fetchFn.mock.calls as Array<[string, RequestInit]>;
    expect(after).toHaveLength(1);
    expect(after[0][0]).toBe(`${SB}${visibleKey}`);
  });
});
