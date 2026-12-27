import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

/**
 * E2E Comics Reader (P4). Два независимых сервера, чтобы не трогать основной
 * webServer Playwright и режим smoke-тестов:
 *
 *   1) Основной сервер (baseURL из playwright.config.ts, без Supabase env) —
 *      локальный режим: /comics* честно показывают «Каталог комиксов пока
 *      недоступен», /api/comics отдаёт available:false, прогресс — 503.
 *
 *   2) Seed-сервер (:3210) поднимается здесь же как вторая прод-сборка с
 *      NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:3211 (мок PostgREST) и
 *      тестовым anon-ключом. Мок-Supabase отвечает на /rest/v1/<table> и
 *      /auth/v1/user (401 → гость). COMICS_EMBED_FRAME_ORIGINS не задан при
 *      сборке, поэтому permitted_embed показывает fallback-панель без iframe.
 *
 * Живой Supabase/RLS/прогресс authenticated здесь НЕ проверяются (для них нет
 * credentials) — это отдельный live-этап после применения comic_public_* в staging.
 */

const MOCK_PORT = 3211;
const SEED_PORT = 3210;
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;
const SEED_BASE = `http://127.0.0.1:${SEED_PORT}`;

const WORK_ID = '11111111-1111-4111-8111-111111111111';
const WORK2_ID = '11111111-1111-4111-8111-222222222222';
const CH1 = '22222222-2222-4222-8222-222222222222';
const CH2 = '33333333-3333-4333-8333-333333333333';
const CH3 = '44444444-4444-4444-8444-444444444444';
const MISSING_UUID = '55555555-5555-4555-8555-555555555555';

const WORK = {
  id: WORK_ID,
  slug: 'sousou-no-frieren',
  title_ru: 'Провожающая в последний путь Фрирен',
  kind: 'manga',
  publication_year: 2020,
  publishing_status: 'ongoing',
  description_ru: 'История о путешествии мага Фрирен.',
  cover_url: null,
  total_chapters_known: 3,
  volumes_known: 1,
  genres: ['drama'],
  release_date: '2020-04-28',
  release_date_precision: 'day',
  published_at: '2026-01-10T00:00:00Z',
  updated_at: '2026-01-11T00:00:00Z',
  country_code: 'JP',
  search_aliases: 'Frieren',
  source_anime_count: 1,
  role: 'source',
};

const WORK2 = {
  ...WORK,
  id: WORK2_ID,
  slug: 'work-two',
  title_ru: 'Вторая работа',
  kind: 'manhwa',
  publication_year: 2024,
  publishing_status: 'completed',
  description_ru: null,
  total_chapters_known: null,
  volumes_known: null,
  genres: ['action'],
  release_date: null,
  release_date_precision: 'unknown',
  published_at: '2026-01-05T00:00:00Z',
  country_code: 'KR',
  search_aliases: 'Second Work',
  source_anime_count: 0,
  role: 'related',
};

const WORKS = [WORK, WORK2];

/* Порядок в моке намеренно перемешан: страница обязана отсортировать главы сама. */
const CHAPTERS = [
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
    reading_source_id: 'src-embed',
    source_name: 'EmbedReader',
    attribution_text: 'Материалы предоставлены EmbedReader.',
    reading_mode: 'permitted_embed',
    reading_url: 'https://embed.example/read/2',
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
    reading_source_id: 'src-broken',
    source_name: 'BrokenSource',
    attribution_text: null,
    reading_mode: 'external_link',
    /* http:// — нормализатор обязан превратить ссылку в null (только https). */
    reading_url: 'http://insecure.example/ch/2',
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
    reading_source_id: 'src-ext',
    source_name: 'Reader',
    attribution_text: null,
    reading_mode: 'external_link',
    reading_url: 'https://source.example/ch-1',
  },
];

const RELATIONS = [
  {
    work_id: WORK_ID,
    related_work_id: WORK2_ID,
    relation_type: 'SEQUEL',
    direction: 'comic_is_source',
    slug: 'work-two',
    title_ru: 'Вторая работа',
    kind: 'manhwa',
    publication_year: 2024,
    cover_url: null,
  },
];

const ADAPTATIONS = [
  {
    anime_id: 154587,
    comic_work_id: WORK_ID,
    normalized_relation_type: 'ADAPTED_FROM',
    direction: 'comic_is_source',
    is_primary: true,
  },
];

const TITLES = [
  { anilist_id: 154587, slug: 'sousou-no-frieren', title_ru: 'Провожающая в последний путь Фрирен', hidden: false },
];

const KIND_COUNTS = [
  { kind: 'manhwa', work_count: 1 },
  { kind: 'manga', work_count: 1 },
];
const GENRE_COUNTS = [
  { genre: 'drama', work_count: 1 },
  { genre: 'action', work_count: 1 },
];

function contentRange(rows: unknown[]): Record<string, string> {
  return { 'content-range': rows.length ? `0-${rows.length - 1}/${rows.length}` : '*/0' };
}

/** Мок PostgREST: отвечает по имени таблицы, фильтры повторяет ровно настолько, насколько нужно сценариям. */
function startMockSupabase(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', MOCK_BASE);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/auth/v1/user') {
      send(401, { message: 'invalid jwt' });
      return;
    }
    if (!url.pathname.startsWith('/rest/v1/')) {
      send(404, { message: 'not found' });
      return;
    }
    const table = url.pathname.slice('/rest/v1/'.length);
    const p = url.searchParams;
    const eqValue = (key: string): string => {
      const v = p.get(key) ?? '';
      return v.startsWith('eq.') ? v.slice(3) : '';
    };

    switch (table) {
      case 'comic_public_catalog': {
        const slug = eqValue('slug');
        if (slug) {
          const rows = WORKS.filter((w) => w.slug === slug);
          send(200, rows, contentRange(rows));
          return;
        }
        let rows = WORKS;
        const kind = eqValue('kind');
        if (kind) rows = rows.filter((w) => w.kind === kind);
        const genres = p.get('genres') ?? '';
        if (genres.startsWith('cs.{') && genres.endsWith('}')) {
          const g = genres.slice(4, -1);
          rows = rows.filter((w) => w.genres.includes(g));
        }
        const or = p.get('or');
        if (or) {
          const m = /ilike\."\*([^"]*)\*"/.exec(or);
          const q = (m?.[1] ?? '').toLowerCase();
          rows = rows.filter((w) => w.title_ru.toLowerCase().includes(q) || w.search_aliases.toLowerCase().includes(q));
        }
        send(200, rows, contentRange(rows));
        return;
      }
      case 'comic_public_chapters': {
        const workId = eqValue('work_id');
        send(200, workId === WORK_ID ? CHAPTERS : []);
        return;
      }
      case 'comic_public_aliases': {
        const workId = eqValue('work_id');
        send(200, workId === WORK_ID ? [{ work_id: WORK_ID, alias: 'Frieren', alias_type: 'alternative_title' }] : []);
        return;
      }
      case 'comic_public_credits': {
        const workId = eqValue('work_id');
        send(200, workId === WORK_ID ? [{ work_id: WORK_ID, name: 'Тестовый Автор', role: 'author', billing_order: 1 }] : []);
        return;
      }
      case 'comic_public_relations': {
        const workId = eqValue('work_id');
        send(200, workId === WORK_ID ? RELATIONS : []);
        return;
      }
      case 'comic_public_adaptations': {
        const workId = eqValue('comic_work_id');
        send(200, workId === WORK_ID ? ADAPTATIONS : []);
        return;
      }
      case 'titles': {
        const inMatch = /in\.\(([^)]*)\)/.exec(p.get('anilist_id') ?? '');
        const ids = new Set((inMatch?.[1] ?? '').split(',').map((s) => Number.parseInt(s, 10)).filter(Number.isFinite));
        send(200, TITLES.filter((t) => ids.has(t.anilist_id)));
        return;
      }
      case 'comic_public_kind_counts': {
        send(200, KIND_COUNTS);
        return;
      }
      case 'comic_public_genre_counts': {
        send(200, GENRE_COUNTS);
        return;
      }
      default:
        send(404, { message: `table ${table} not mocked` });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve(server));
  });
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForSeedApp(child: ChildProcess, timeoutMs: number): Promise<void> {
  const started = Date.now();
  let detail = 'нет ответа';
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`Seed-сервер завершился с кодом ${child.exitCode} (порт ${SEED_PORT} занят?)`);
    try {
      const res = await fetch(`${SEED_BASE}/api/comics`);
      if (res.ok) {
        const body = (await res.json()) as { available?: boolean };
        if (body.available === true) return;
        detail = 'порт отвечает, но available!=true (занят старым сервером без env мока?)';
      } else {
        detail = `HTTP ${res.status}`;
      }
    } catch (err) {
      detail = String(err);
    }
    await delay(300);
  }
  throw new Error(`Seed-сервер ${SEED_BASE} не поднялся за ${timeoutMs} мс: ${detail}`);
}

test.describe('Comics · локальный режим (основной webServer, без Supabase)', () => {
  test('каталог, карточка и читатель честно показывают «недоступно»', async ({ page }) => {
    await page.goto('/comics', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="comics-unavailable"]')).toContainText('Каталог комиксов пока недоступен');
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(0);
    // пункт меню «Комиксы» в шапке ведёт на раздел
    await expect(page.locator('.header__nav a[href="/comics"]')).toBeVisible();

    await page.goto('/comics/sousou-no-frieren', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="comics-unavailable"]')).toBeVisible();

    await page.goto(`/comics/sousou-no-frieren/${CH1}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="comics-unavailable"]')).toBeVisible();
  });

  test('API комиксов деградирует мирно: список available:false, карточка 503, прогресс 503', async ({ request }) => {
    const list = await request.get('/api/comics');
    expect(list.status()).toBe(200);
    expect(await list.json()).toEqual({ available: false, items: [], total: 0, page: 1, pageSize: 24, pages: 0, hasMore: false, query: { q: '', kind: '', genre: '', page: 1 } });

    const detail = await request.get('/api/comics/sousou-no-frieren');
    expect(detail.status()).toBe(503);
    expect(await detail.json()).toEqual({ error: 'comics_unavailable' });

    const progress = await request.get('/api/comics/progress');
    expect(progress.status()).toBe(503);
    expect(await progress.json()).toEqual({ error: 'auth_unavailable' });
  });
});

test.describe('Comics · читатель на seed-данных (мок Supabase REST)', () => {
  let mockServer: http.Server | null = null;
  let appServer: ChildProcess | null = null;

  test.beforeAll(async () => {
    mockServer = await startMockSupabase();
    const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
    appServer = spawn(process.execPath, [nextBin, 'start', '-p', String(SEED_PORT)], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NEXT_PUBLIC_SUPABASE_URL: MOCK_BASE,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
        NEXT_PUBLIC_SUPABASE_URL_ANON_KEY: '',
        COMICS_EMBED_FRAME_ORIGINS: '',
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    await waitForSeedApp(appServer, 60_000);
  });

  test.afterAll(async () => {
    if (appServer && appServer.exitCode === null) {
      appServer.kill();
      await delay(300);
    }
    appServer = null;
    const srv = mockServer as (http.Server & { closeAllConnections?: () => void }) | null;
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    mockServer = null;
  });

  test('каталог: карточки, счётчик, фильтр по жанру и сброс', async ({ page }) => {
    await page.goto(`${SEED_BASE}/comics`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1')).toHaveText('Комиксы');
    await expect(page.locator('[data-testid="comics-unavailable"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(2);
    await expect(page.locator('[data-testid="comic-card"]').first()).toContainText('Провожающая в последний путь Фрирен');
    await expect(page.locator('[data-testid="comics-summary"]')).toContainText('2');

    // фасет «Драма» (жанр drama) сужает список до одной работы
    await page.locator('[data-testid="comics-genre-facet"]', { hasText: 'Драма' }).click();
    await page.waitForURL((u) => u.pathname === '/comics' && u.searchParams.get('genre') === 'drama');
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="comic-card"]')).toContainText('Фрирен');
    await expect(page.locator('[data-testid="comics-active-filters"]')).toContainText('Драма');
    await expect(page.locator('[data-testid="comics-summary"]')).toContainText('1');

    // активный чип «Драма ✕» снимает фильтр
    await page.locator('[data-testid="comics-active-filters"] a', { hasText: 'Драма' }).click();
    await page.waitForURL((u) => u.pathname === '/comics' && u.search === '');
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(2);

    // фильтр по типу из формы сайдбара: «Манхва» → «Вторая работа»
    await page.locator('[data-testid="comics-filters"] input[name="kind"][value="manhwa"]').check();
    await page.locator('[data-testid="comics-filters"] button[type="submit"]').click();
    await page.waitForURL((u) => u.searchParams.get('kind') === 'manhwa');
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="comic-card"]')).toContainText('Вторая работа');
  });

  test('каталог: поиск по названию, пустой результат и возврат к полному списку', async ({ page }) => {
    await page.goto(`${SEED_BASE}/comics`, { waitUntil: 'domcontentloaded' });
    await page.locator('form[role="search"] input[name="q"]').fill('вторая');
    await page.locator('form[role="search"] button[type="submit"]').click();
    await page.waitForURL((u) => u.pathname === '/comics' && u.searchParams.get('q') === 'вторая');
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="comic-card"]')).toContainText('Вторая работа');
    await expect(page.locator('[data-testid="comics-active-filters"]')).toContainText('Поиск: «вторая»');

    await page.goto(`${SEED_BASE}/comics?q=нетакого`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="comics-no-results"]')).toBeVisible();
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(0);

    await page.locator('[data-testid="comics-no-results"] a', { hasText: 'Сбросить фильтры' }).click();
    await page.waitForURL((u) => u.pathname === '/comics' && u.search === '');
    await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(2);
  });

  test('API на seed-данных: список с кэшем, карточка, 400/404 и 401 прогресса', async ({ request }) => {
    const list = await request.get(`${SEED_BASE}/api/comics?kind=manga`);
    expect(list.status()).toBe(200);
    expect(list.headers()['cache-control']).toBe('public, s-maxage=300, stale-while-revalidate=60');
    const listBody = (await list.json()) as {
      available: boolean;
      total: number;
      items: Array<{ slug: string }>;
      query: Record<string, unknown>;
    };
    expect(listBody.available).toBe(true);
    expect(listBody.total).toBe(1);
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0].slug).toBe('sousou-no-frieren');
    expect(listBody.query).toEqual({ q: '', kind: 'manga', genre: '', page: 1 });

    const detail = await request.get(`${SEED_BASE}/api/comics/sousou-no-frieren`);
    expect(detail.status()).toBe(200);
    expect(detail.headers()['cache-control']).toBe('public, s-maxage=300, stale-while-revalidate=60');
    const detailBody = (await detail.json()) as {
      work: { title_ru: string };
      chapters: Array<{ id: string }>;
      adaptations: Array<{ slug: string }>;
    };
    expect(detailBody.work.title_ru).toBe('Провожающая в последний путь Фрирен');
    expect(detailBody.chapters.map((c) => c.id)).toEqual([CH1, CH3, CH2]);
    expect(detailBody.adaptations[0].slug).toBe('sousou-no-frieren');

    const badSlug = await request.get(`${SEED_BASE}/api/comics/BAD_SLUG`);
    expect(badSlug.status()).toBe(400);
    expect(await badSlug.json()).toEqual({ error: 'bad slug' });
    expect((await request.get(`${SEED_BASE}/api/comics/unknown-work`)).status()).toBe(404);

    // аноним (мок /auth/v1/user → 401): чтение и запись прогресса запрещены
    const progress = await request.get(`${SEED_BASE}/api/comics/progress`);
    expect(progress.status()).toBe(401);
    expect(progress.headers()['cache-control']).toBe('no-store');
    expect(await progress.json()).toEqual({ error: 'unauthorized' });
    const post = await request.post(`${SEED_BASE}/api/comics/progress`, { data: { chapter_id: CH1, completed: true } });
    expect(post.status()).toBe(401);
    const badPost = await request.post(`${SEED_BASE}/api/comics/progress`, { data: { chapter_id: 'not-uuid' } });
    expect(badPost.status()).toBe(401);
  });

  test('карточка: заголовок, главы в порядке чтения, адаптация, связанная работа и гость', async ({ page }) => {
    await page.goto(`${SEED_BASE}/comics/sousou-no-frieren`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1.comic-detail__title')).toHaveText('Провожающая в последний путь Фрирен');
    await expect(page.locator('.comics-chips')).toContainText('Манга');
    await expect(page.locator('.comics-chips')).toContainText('Выходит');
    await expect(page.locator('.comics-chips')).toContainText('Первоисточник для аниме');
    await expect(page.locator('.comics-facts')).toContainText('28 апреля 2020');

    const rows = page.locator('[data-testid="comic-chapter-row"]');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('Глава 1');
    await expect(rows.nth(0)).toContainText('Том 1');
    await expect(rows.nth(1)).toContainText('Глава 2');
    await expect(rows.nth(2)).toContainText('Бонус 1');
    await expect(rows.nth(2)).toContainText('Бонусная глава');
    // алиас и автор из мока
    await expect(page.locator('.comic-detail')).toContainText('Frieren');
    await expect(page.locator('.comic-detail')).toContainText('Тестовый Автор');

    // гость: /api/comics/progress → 401 → подсказка о входе, кнопка «Начать чтение» с первой главы
    await expect(page.locator('[data-testid="comic-list-login-hint"]')).toBeVisible();
    const cont = page.locator('[data-testid="comic-continue"]');
    await expect(cont).toHaveText('Начать чтение');
    await expect(cont).toHaveAttribute('href', `/comics/sousou-no-frieren/${CH1}`);

    // экранизация → /anime/<slug>, связанная работа → /комикс
    await expect(page.locator('section[aria-label="Экранизации"] a[href="/anime/sousou-no-frieren"]')).toHaveText(
      'Провожающая в последний путь Фрирен',
    );
    await expect(page.locator('[data-testid="comic-related-item"]')).toHaveAttribute('href', '/comics/work-two');
    await expect(page.locator('[data-testid="comic-related-item"]')).toContainText('Вторая работа');
    await expect(page.locator('[data-testid="comic-related-item"]')).toContainText('Сиквел');
  });

  test('глава external_link: кнопка на источник, атрибуция, навигация и гостевая подсказка', async ({ page }) => {
    await page.goto(`${SEED_BASE}/comics/sousou-no-frieren/${CH1}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="comic-reader-title"]')).toHaveText('Глава 1');
    await expect(page.locator('.comic-reader-head__meta')).toContainText('Том 1');
    await expect(page.locator('.comic-reader-head__meta')).toContainText('30 стр.');

    const ext = page.locator('[data-testid="comic-read-external"]');
    await expect(ext).toHaveText('Читать на Reader ↗');
    await expect(ext).toHaveAttribute('href', 'https://source.example/ch-1');
    await expect(ext).toHaveAttribute('target', '_blank');
    expect(await ext.getAttribute('rel')).toBe('noopener noreferrer');
    // для external-главы нет кнопки «Отметить прочитанной» и нет iframe
    await expect(page.locator('[data-testid="comic-mark-read"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="comic-embed-frame"]')).toHaveCount(0);

    // атрибуция: attribution_text пуст → «Источник: Reader.»
    await expect(page.locator('[data-testid="comic-attribution"]')).toHaveText('Источник: Reader.');
    // гость видит подсказку о входе с возвратом на эту же главу
    await expect(page.locator('[data-testid="comic-login-hint"] a')).toHaveAttribute(
      'href',
      `/auth?next=/comics/sousou-no-frieren/${CH1}`,
    );

    // первая глава: нет «назад», есть «вперёд» → Глава 2 (CH3)
    await expect(page.locator('[data-testid="comic-prev"]')).toHaveCount(0);
    const next = page.locator('[data-testid="comic-next"]');
    await expect(next).toHaveAttribute('href', `/comics/sousou-no-frieren/${CH3}`);
    await expect(next).toContainText('Глава 2');

    await next.click();
    await page.waitForURL((u) => u.pathname === `/comics/sousou-no-frieren/${CH3}`);
    // CH3: http-ссылка отброшена нормализатором → честное «ссылка недоступна»
    await expect(page.locator('[data-testid="comic-reader-title"]')).toHaveText('Глава 2');
    await expect(page.locator('[data-testid="comic-reader-unavailable"]')).toContainText('Ссылка на чтение пока недоступна');
    await expect(page.locator('[data-testid="comic-read-external"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="comic-embed-frame"]')).toHaveCount(0);
    // атрибуция-фолбэк по source_name
    await expect(page.locator('[data-testid="comic-attribution"]')).toHaveText('Источник: BrokenSource.');
    // соседи CH3: назад — Глава 1, вперёд — Бонус 1 (CH2)
    await expect(page.locator('[data-testid="comic-prev"]')).toHaveAttribute('href', `/comics/sousou-no-frieren/${CH1}`);
    await expect(page.locator('[data-testid="comic-next"]')).toHaveAttribute('href', `/comics/sousou-no-frieren/${CH2}`);
    await expect(page.locator('[data-testid="comic-next"]')).toContainText('Бонус 1');
  });

  test('глава permitted_embed без allowlist: fallback-панель без iframe, кнопка отметки и ссылка на источник', async ({ page }) => {
    await page.goto(`${SEED_BASE}/comics/sousou-no-frieren/${CH2}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="comic-reader-title"]')).toHaveText('Бонус 1 — Бонусная глава');
    await expect(page.locator('[data-testid="comic-embed-frame"]')).toHaveCount(0);
    await expect(page.locator('iframe')).toHaveCount(0);
    const fallback = page.locator('[data-testid="comic-embed-fallback"]');
    await expect(fallback).toContainText('Встроенное чтение недоступно');
    await expect(fallback).toContainText('EmbedReader');
    // атрибуция из attribution_text
    await expect(page.locator('[data-testid="comic-attribution"]')).toHaveText('Материалы предоставлены EmbedReader.');
    // действия: отметка прочтения + запасная ссылка на источник
    await expect(page.locator('[data-testid="comic-mark-read"]')).toHaveText('Отметить прочитанной');
    const open = page.locator('.comic-actions a', { hasText: 'Открыть на сайте источника' });
    await expect(open).toHaveAttribute('href', 'https://embed.example/read/2');
    await expect(open).toHaveAttribute('target', '_blank');
    expect(await open.getAttribute('rel')).toBe('noopener noreferrer');
    await expect(page.locator('[data-testid="comic-login-hint"]')).toBeVisible();
    // последняя глава: вперёд ничего нет, назад — Глава 2 (CH3)
    await expect(page.locator('[data-testid="comic-next"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="comic-prev"]')).toHaveAttribute('href', `/comics/sousou-no-frieren/${CH3}`);
    await expect(page.locator('.comic-reader__nav a', { hasText: 'Все главы' })).toHaveAttribute('href', '/comics/sousou-no-frieren');
  });

  test('невалидный UUID, чужая глава и отсутствующая работа → 404; работа без глав → пустое состояние', async ({ page }) => {
    const badUuid = await page.goto(`${SEED_BASE}/comics/sousou-no-frieren/not-a-uuid`, { waitUntil: 'domcontentloaded' });
    expect(badUuid?.status()).toBe(404);
    const missingChapter = await page.goto(`${SEED_BASE}/comics/sousou-no-frieren/${MISSING_UUID}`, { waitUntil: 'domcontentloaded' });
    expect(missingChapter?.status()).toBe(404);
    const missingWork = await page.goto(`${SEED_BASE}/comics/unknown-work`, { waitUntil: 'domcontentloaded' });
    expect(missingWork?.status()).toBe(404);

    await page.goto(`${SEED_BASE}/comics/work-two`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('h1.comic-detail__title')).toHaveText('Вторая работа');
    await expect(page.locator('[data-testid="comic-chapters-empty"]')).toContainText('Глав пока нет');
    await expect(page.locator('[data-testid="comic-continue"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="comic-chapter-row"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="comic-related-item"]')).toHaveCount(0);
  });
});
