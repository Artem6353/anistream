import { expect, test } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import {
  APP_BASE,
  IDS,
  MOCK_BASE,
  TINY_PNG,
  USERS,
  cookieHeader,
  startComicsApp,
  startComicsMock,
  stopComicsApp,
  type ComicsMock,
} from './comics-mock';

/**
 * E2E читателя Comics Pipeline (spec 5, 10.1): реальный Next-сервер (.next) +
 * сетевой мок Supabase/Storage.
 *   - каталог /comics и карточка работы /comics/[slug] (2 hosted-главы);
 *   - hosted-глава с изображениями: /api/comics/pages/<uuid> стримит PNG из
 *     приватного bucket через сервер, заголовки no-store/nosniff;
 *   - скрытая/несуществующая страница → 404;
 *   - текстовая hosted-глава;
 *   - отзыв hosting-права: страница и глава исчезают без кеша (404).
 */

test.describe.configure({ mode: 'serial' });

let mock: ComicsMock;
let app: ChildProcess | null = null;

test.beforeAll(async () => {
  mock = await startComicsMock();
  app = await startComicsApp();
});

test.afterAll(async () => {
  await stopComicsApp(app);
  if (mock) await mock.close();
});

test.beforeEach(async ({ page }) => {
  await fetch(`${MOCK_BASE}/__mock/reset`, { method: 'POST' });
  await page.context().clearCookies();
});

test('1. каталог и карточка работы показывают hosted-главы', async ({ page }) => {
  await page.goto('/comics');
  await expect(page.locator('[data-testid="comics-summary"]')).toBeVisible();
  await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="comic-card"]')).toContainText('Демо-работа');

  await page.goto('/comics/demo-work');
  await expect(page.getByRole('heading', { name: 'Демо-работа' })).toBeVisible();
  const rows = page.locator('[data-testid="comic-chapter-row"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('Глава 1. Начало');
  await expect(rows.nth(1)).toContainText('Глава 2. Текст');
});

test('2. hosted-глава с изображениями и streaming-proxy страниц', async ({ page, request }) => {
  await page.goto(`/comics/demo-work/${IDS.hostedChapter}`);
  await expect(page.locator('[data-testid="comic-reader-title"]')).toContainText('Глава 1');
  const reader = page.locator('[data-testid="comic-hosted-reader"]');
  await expect(reader).toBeVisible();
  await expect(reader).toHaveAttribute('data-content-type', 'images');
  await expect(page.locator('[data-testid="comic-hosted-counter"]')).toHaveText('Стр. 1 из 2');

  const img = page.locator('[data-testid="comic-hosted-page"]');
  await expect(img).toHaveAttribute('src', `/api/comics/pages/${IDS.page1}`);
  /* Браузер реально получил и декодировал PNG через прокси. */
  await expect.poll(async () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBe(1);
  await expect(page.locator('[data-testid="comic-hosted-page-error"]')).toHaveCount(0);

  /* Переход на вторую страницу — другой src, тоже загружается. */
  await page.locator('[data-testid="comic-hosted-next"]').click();
  await expect(page.locator('[data-testid="comic-hosted-counter"]')).toHaveText('Стр. 2 из 2');
  await expect(img).toHaveAttribute('src', `/api/comics/pages/${IDS.page2}`);
  await expect.poll(async () => img.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBe(1);

  /* Заголовки streaming-proxy для видимой страницы. */
  const pageRes = await request.get(`/api/comics/pages/${IDS.page1}`);
  expect(pageRes.status()).toBe(200);
  const h = pageRes.headers();
  expect(h['content-type']).toBe('image/png');
  expect(h['cache-control']).toBe('private, no-store, max-age=0');
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['content-disposition']).toBe('inline');
  expect(h['location']).toBeUndefined();
  /* Next.js (send-response.js, FORBIDDEN_HEADERS) вырезает Content-Length из
     ответов route-обработчиков при реальном HTTP (тело идёт chunked), поэтому
     маршрут отдаёт его только в объекте NextResponse (unit-тест). Здесь
     проверяем: если заголовок дошёл — он равен byte_size, а тело побайтно
     совпадает с файлом Storage. */
  if (h['content-length'] !== undefined) {
    expect(h['content-length']).toBe(String(TINY_PNG.length));
  }
  const body = await pageRes.body();
  expect(body.length).toBe(TINY_PNG.length);
  expect(Buffer.compare(body, TINY_PNG)).toBe(0);

  /* Скрытая страница и не-UUID → 404 (fail-closed, без кеша). */
  const hidden = await request.get(`/api/comics/pages/${IDS.hiddenPage}`);
  expect(hidden.status()).toBe(404);
  expect(hidden.headers()['cache-control']).toBe('private, no-store');
  expect(hidden.headers()['x-content-type-options']).toBe('nosniff');
  expect(((await hidden.json()) as { error?: string }).error).toBe('page_not_found');

  const bad = await request.get('/api/comics/pages/not-a-uuid');
  expect(bad.status()).toBe(404);
  expect(((await bad.json()) as { error?: string }).error).toBe('page_not_found');
});

test('3. hosted-глава с текстом', async ({ page }) => {
  await page.goto(`/comics/demo-work/${IDS.textChapter}`);
  const reader = page.locator('[data-testid="comic-hosted-reader"]');
  await expect(reader).toBeVisible();
  await expect(reader).toHaveAttribute('data-content-type', 'text');
  await expect(page.locator('[data-testid="comic-hosted-text-reader"]')).toContainText(
    'Синтетический текст для e2e-читателя',
  );
  await expect(page.locator('[data-testid="comic-hosted-page"]')).toHaveCount(0);
});

test('4. отзыв hosting-права скрывает страницы и главы без кеша', async ({ page, request }) => {
  /* До отзыва: страница и глава доступны. */
  const before = await request.get(`/api/comics/pages/${IDS.page1}`);
  expect(before.status()).toBe(200);

  /* Ревьюер входит через UI-форму и отзывает hosting-право через API админки. */
  await page.goto('/admin/login?next=%2Fadmin%2Fcomics');
  await page.getByPlaceholder('Email').fill(USERS.reviewer.email);
  await page.getByPlaceholder('Пароль', { exact: true }).fill(USERS.reviewer.password);
  await Promise.all([
    page.waitForURL((url) => url.pathname === '/admin/comics'),
    page.getByRole('button', { name: 'Войти по аккаунту AniNova' }).click(),
  ]);

  const cookies = await page.context().cookies(APP_BASE);
  const adminHeaders = {
    cookie: cookieHeader(cookies),
    origin: APP_BASE,
    'content-type': 'application/x-www-form-urlencoded',
    'x-comics-json': '1',
  };

  /* Отзывать можно только одобренное право: сначала ревьюер одобряет hosting-право. */
  const approve = await fetch(`${APP_BASE}/api/admin/comics/rights`, {
    method: 'POST',
    headers: adminHeaders,
    body: new URLSearchParams({
      right_id: IDS.rightHosting,
      import_id: IDS.importId,
      decision: 'approve',
      territories: 'RU, WORLDWIDE',
      valid_until: '2099-12-31',
      request_key: 'e2e-reader-approve-hosting-0001',
    }).toString(),
  });
  expect(approve.status).toBe(200);
  const approveBody = (await approve.json()) as { ok?: boolean; result?: Record<string, unknown> };
  expect(approveBody.ok).toBe(true);
  expect(approveBody.result?.['status']).toBe('approved');
  expect(mock.state.rights.find((r) => r.right_id === IDS.rightHosting)?.status).toBe('approved');
  /* После одобрения чтение по-прежнему доступно. */
  expect((await request.get(`/api/comics/pages/${IDS.page1}`)).status()).toBe(200);

  const revoke = await fetch(`${APP_BASE}/api/admin/comics/revoke-right`, {
    method: 'POST',
    headers: adminHeaders,
    body: new URLSearchParams({
      right_id: IDS.rightHosting,
      import_id: IDS.importId,
      reason: 'Отзыв права для e2e-проверки читателя',
      request_key: 'e2e-revoke-hosting-0001',
    }).toString(),
  });
  expect(revoke.status).toBe(200);
  const revokeBody = (await revoke.json()) as { ok?: boolean; result?: Record<string, unknown> };
  expect(revokeBody.ok).toBe(true);
  expect(revokeBody.result?.['status']).toBe('rejected');
  expect(mock.state.rights.find((r) => r.right_id === IDS.rightHosting)?.status).toBe('rejected');
  expect(mock.state.reader.pagesVisible).toBe(false);
  expect(mock.state.reader.chapterVisible).toBe(false);

  /* После отзыва: прокси страницы отвечает 404 (гейт пересчитан на сервере, без кеша). */
  const after = await request.get(`/api/comics/pages/${IDS.page1}`);
  expect(after.status()).toBe(404);
  expect(after.headers()['cache-control']).toBe('private, no-store');
  expect(((await after.json()) as { error?: string }).error).toBe('page_not_found');

  /* Глава больше не отдаётся: не найдена среди глав работы → 404. */
  const chapterResp = await page.goto(`/comics/demo-work/${IDS.hostedChapter}`);
  expect(chapterResp?.status()).toBe(404);

  /* Карточка работы остаётся видимой (право на перевод/метаданные не отозваны),
     но hosted-глав в ней нет. */
  await page.goto('/comics/demo-work');
  await expect(page.getByRole('heading', { name: 'Демо-работа' })).toBeVisible();
  await expect(page.locator('[data-testid="comic-chapter-row"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="comic-chapters-empty"]')).toBeVisible();

  /* Каталог по-прежнему показывает карточку работы. */
  await page.goto('/comics');
  await expect(page.locator('[data-testid="comic-card"]')).toHaveCount(1);
});