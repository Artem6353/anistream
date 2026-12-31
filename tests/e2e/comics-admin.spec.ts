import { expect, test, type Locator, type Page } from '@playwright/test';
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
  type MockUser,
} from './comics-mock';

/**
 * E2E админки Comics Pipeline (spec 8, 10.1): реальный Next-сервер (.next) +
 * сетевой мок Supabase. Сценарий:
 *   1. без сессии /admin/comics → /admin/login?next=%2Fadmin%2Fcomics + форма Supabase Auth;
 *   2. пользователь без роли → 403 «Нет доступа» (данные не раскрываются);
 *   3. operator → notice очереди, карточка только для чтения, ни одной формы действия;
 *   4. rights_reviewer → очередь, карточка, формы reject/metadata/terms/rights, нет publish/revoke;
 *   5. publisher → только publish; публикация до одобрений → 409 GATE_FAILED;
 *   6. CSRF (чужой Origin) → 403 ORIGIN_FORBIDDEN; идемпотентность request_key (deduped / конфликт);
 *   7. полный поток: reviewer одобряет metadata/terms/оба права → publisher публикует → журнал аудита.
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

const CARD_PATH = `/admin/comics/${IDS.importId}`;

async function loginThroughUi(page: Page, user: MockUser, next = '/admin/comics'): Promise<void> {
  await page.goto(`/admin/login?next=${encodeURIComponent(next)}`);
  await page.getByPlaceholder('Email').fill(user.email);
  await page.getByPlaceholder('Пароль', { exact: true }).fill(user.password);
  await Promise.all([
    page.waitForURL((url) => url.pathname === next),
    page.getByRole('button', { name: 'Войти по аккаунту AniNova' }).click(),
  ]);
}

/** Отправка нативной формы карточки: ждём POST → 303 → PRG-навигацию с flash. */
async function submitCardForm(page: Page, form: Locator, buttonName: string | RegExp, action: string): Promise<void> {
  const [resp] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes('/api/admin/comics/'),
    ),
    form.getByRole('button', { name: buttonName }).click(),
  ]);
  expect(resp.status()).toBe(303);
  await page.waitForURL(
    (url) =>
      url.pathname === CARD_PATH &&
      url.searchParams.get('flash') === 'ok' &&
      url.searchParams.get('action') === action,
  );
}

async function adminJsonPost(
  page: Page,
  action: string,
  fields: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const cookies = await page.context().cookies(APP_BASE);
  const res = await fetch(`${APP_BASE}/api/admin/comics/${action}`, {
    method: 'POST',
    headers: {
      cookie: cookieHeader(cookies),
      origin: APP_BASE,
      'content-type': 'application/x-www-form-urlencoded',
      'x-comics-json': '1',
      ...extraHeaders,
    },
    body: new URLSearchParams(fields).toString(),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

test('1. без сессии: /admin/comics → вход с формой Supabase Auth', async ({ page }) => {
  await page.goto('/admin/comics');
  await expect(page).toHaveURL(/\/admin\/login\?next=%2Fadmin%2Fcomics$/);
  await expect(page.getByRole('heading', { name: 'Вход в админку Comics' })).toBeVisible();
  await expect(page.getByPlaceholder('Email')).toBeVisible();
  await expect(page.getByPlaceholder('Пароль', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти по аккаунту AniNova' })).toBeVisible();
});

test('2. пользователь без роли → 403 «Нет доступа»', async ({ page }) => {
  await loginThroughUi(page, USERS.norole);
  await expect(page.getByRole('heading', { name: 'Нет доступа' })).toBeVisible();
  const resp = await page.reload();
  expect(resp?.status()).toBe(403);
  await expect(page.getByRole('heading', { name: 'Нет доступа' })).toBeVisible();
  await expect(page.getByText('Очередь импортов доступна')).toHaveCount(0);
  /* whoami вызывался, но очередь/карточка (данные пайплайна) — нет. */
  const fns = mock.state.calls.map((c) => c.fn);
  expect(fns).toContain('comic_pipeline_whoami');
  expect(fns).not.toContain('comic_pipeline_queue');
  expect(fns).not.toContain('comic_import_view');
});

test('3. operator: уведомление об очереди и карточка только для чтения', async ({ page }) => {
  await loginThroughUi(page, USERS.operator);
  await expect(page.getByRole('heading', { name: 'Comics · очередь пайплайна' })).toBeVisible();
  await expect(page.getByText('Очередь импортов доступна ролям')).toBeVisible();
  await expect(page.locator('table')).toHaveCount(0);
  expect(mock.state.calls.some((c) => c.fn === 'comic_pipeline_queue')).toBe(false);

  await page.goto(CARD_PATH);
  await expect(page.getByRole('heading', { name: 'Импорт · Демо-работа' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Открыть журнал событий' })).toBeVisible();
  await expect(page.locator('form[action^="/api/admin/comics/"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Опубликовать работу' })).toHaveCount(0);
});

test('4. rights_reviewer: очередь, карточка и формы ревью без публикации', async ({ page }) => {
  await loginThroughUi(page, USERS.reviewer);
  await expect(page.getByRole('heading', { name: /^Импорты \(1\)$/ })).toBeVisible();
  await page.getByRole('link', { name: 'Демо-работа' }).click();
  await expect(page).toHaveURL(new RegExp(`${CARD_PATH}$`));
  await expect(page.getByRole('heading', { name: 'Импорт · Демо-работа' })).toBeVisible();
  await expect(page.getByText('reviewer@aninova.test · роли: Проверяющий права')).toBeVisible();

  await expect(page.locator('form[action="/api/admin/comics/reject-import"]')).toHaveCount(1);
  await expect(page.locator('form[action="/api/admin/comics/metadata"]')).toHaveCount(1);
  await expect(page.locator('form[action="/api/admin/comics/terms"]')).toHaveCount(1);
  await expect(page.locator('form[action="/api/admin/comics/rights"]')).toHaveCount(2);
  await expect(page.locator('form[action="/api/admin/comics/publish"]')).toHaveCount(0);
  await expect(page.locator('form[action="/api/admin/comics/revoke-right"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Опубликовать работу' })).toHaveCount(0);
});

test('5. publisher: публикация до одобрений → 409 GATE_FAILED', async ({ page }) => {
  await loginThroughUi(page, USERS.publisher);
  await expect(page.getByRole('heading', { name: /^Импорты \(1\)$/ })).toBeVisible();
  await page.getByRole('link', { name: 'Демо-работа' }).click();
  await expect(page).toHaveURL(new RegExp(`${CARD_PATH}$`));

  await expect(page.getByText('publisher@aninova.test · роли: Публикатор')).toBeVisible();
  await expect(page.locator('form[action="/api/admin/comics/publish"]')).toHaveCount(1);
  await expect(page.locator('form[action="/api/admin/comics/metadata"]')).toHaveCount(0);
  await expect(page.locator('form[action="/api/admin/comics/terms"]')).toHaveCount(0);
  await expect(page.locator('form[action="/api/admin/comics/rights"]')).toHaveCount(0);
  await expect(page.locator('form[action="/api/admin/comics/reject-import"]')).toHaveCount(0);
  await expect(page.locator('form[action="/api/admin/comics/revoke-right"]')).toHaveCount(0);

  const publishForm = page.locator('form[action="/api/admin/comics/publish"]');
  const [resp] = await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes('/api/admin/comics/publish'),
    ),
    publishForm.getByRole('button', { name: 'Опубликовать работу' }).click(),
  ]);
  expect(resp.status()).toBe(409);
  const html = await resp.text();
  expect(html).toContain('GATE_FAILED');
  expect(html).toContain('metadata_review_pending');
  expect(html).toContain('hosting_right_missing');
  expect(html).toContain('translation_right_missing');
  expect(html).toContain('source_terms_not_approved');
  await expect(page.getByRole('heading', { name: 'Действие не выполнено' })).toBeVisible();
  await expect(page.locator('body')).toContainText('GATE_FAILED');

  expect(mock.state.work.publication_status).toBe('draft');
  expect(mock.state.idem.size).toBe(0);
});

test('6. CSRF (чужой Origin) → 403 и идемпотентность request_key', async ({ page }) => {
  await loginThroughUi(page, USERS.reviewer);

  const base = {
    right_id: IDS.rightHosting,
    import_id: IDS.importId,
    decision: 'approve',
    territories: 'RU, WORLDWIDE',
    valid_until: '2099-12-31',
    request_key: 'e2e-idem-key-0001',
  };

  /* Чужой Origin отклоняется до валидации формы и до RPC. */
  const evil = await adminJsonPost(page, 'rights', { ...base, request_key: 'e2e-evil-key-0001' }, { origin: 'https://evil.test' });
  expect(evil.status).toBe(403);
  expect(evil.body['ok']).toBe(false);
  expect(evil.body['error']).toBe('ORIGIN_FORBIDDEN');
  expect(mock.state.calls.some((c) => c.fn === 'comic_review_rights')).toBe(false);

  /* Без Origin и без Sec-Fetch-Site: same-origin — тоже отказ. */
  const noOrigin = await fetch(`${APP_BASE}/api/admin/comics/rights`, {
    method: 'POST',
    headers: {
      cookie: cookieHeader(await page.context().cookies(APP_BASE)),
      'content-type': 'application/x-www-form-urlencoded',
      'x-comics-json': '1',
    },
    body: new URLSearchParams({ ...base, request_key: 'e2e-no-origin-key-0001' }).toString(),
  });
  expect(noOrigin.status).toBe(403);
  expect(((await noOrigin.json()) as Record<string, unknown>)['error']).toBe('ORIGIN_FORBIDDEN');

  /* Первый POST: право одобрено, deduped=false. */
  const first = await adminJsonPost(page, 'rights', base);
  expect(first.status).toBe(200);
  expect(first.body['ok']).toBe(true);
  expect(first.body['action']).toBe('rights');
  const r1 = first.body['result'] as Record<string, unknown>;
  expect(r1['status']).toBe('approved');
  expect(r1['deduped']).toBe(false);

  /* Повтор с тем же телом и тем же ключом: RPC вызывается снова, но
     идемпотентность срабатывает внутри неё (deduped=true), состояние и
     журнал событий не меняются. */
  const eventsBefore = mock.state.events.length;
  const second = await adminJsonPost(page, 'rights', base);
  expect(second.status).toBe(200);
  expect(second.body['ok']).toBe(true);
  const r2 = second.body['result'] as Record<string, unknown>;
  expect(r2['deduped']).toBe(true);
  expect(r2['status']).toBe('approved');
  expect(mock.state.events.length).toBe(eventsBefore);
  expect(mock.state.events.filter((e) => e.action === 'rights_approved').length).toBe(1);

  /* Тот же ключ с другим телом → 409 REQUEST_KEY_CONFLICT. */
  const conflict = await adminJsonPost(page, 'rights', { ...base, right_id: IDS.rightTranslation });
  expect(conflict.status).toBe(409);
  expect(conflict.body['ok']).toBe(false);
  expect(['REQUEST_KEY_CONFLICT', '23505']).toContain(conflict.body['error']);

  /* Состояние: hosting-право approved, translation — всё ещё pending_review. */
  const rights = mock.state.rights;
  expect(rights.find((r) => r.right_id === IDS.rightHosting)?.status).toBe('approved');
  expect(rights.find((r) => r.right_id === IDS.rightTranslation)?.status).toBe('pending_review');
});

test('7. полный поток: одобрения ревьюера → публикация → журнал аудита', async ({ page }) => {
  await loginThroughUi(page, USERS.reviewer);
  await page.goto(CARD_PATH);

  /* metadata approve */
  await submitCardForm(
    page,
    page.locator('form[action="/api/admin/comics/metadata"]'),
    'Сохранить решение по метаданным',
    'metadata',
  );
  await expect(page.locator('.panel[role="status"]')).toContainText('Действие выполнено: metadata');
  expect(mock.state.work.metadata_review_status).toBe('approved');

  /* terms approve */
  await submitCardForm(
    page,
    page.locator('form[action="/api/admin/comics/terms"]'),
    'Сохранить решение по условиям',
    'terms',
  );
  await expect(page.locator('.panel[role="status"]')).toContainText('Действие выполнено: terms');
  expect(mock.state.sources.every((s) => s.terms_review_status === 'approved')).toBe(true);

  /* оба права approve (после первого форма pending-права остаётся одна) */
  for (let i = 0; i < 2; i += 1) {
    await submitCardForm(
      page,
      page.locator('form[action="/api/admin/comics/rights"]').first(),
      'Сохранить решение по праву',
      'rights',
    );
    await expect(page.locator('.panel[role="status"]')).toContainText('Действие выполнено: rights');
  }
  expect(mock.state.rights.every((r) => r.status === 'approved')).toBe(true);
  await expect(page.locator('form[action="/api/admin/comics/rights"]')).toHaveCount(0);
  await expect(page.locator('form[action="/api/admin/comics/revoke-right"]')).toHaveCount(2);
  /* reject-import доступен ревьюеру, пока импорт в staged/submitted (spec 4.3.6): после одобрений форма остаётся. */
  await expect(page.locator('form[action="/api/admin/comics/reject-import"]')).toHaveCount(1);

  /* Смена пользователя: публикатор. */
  await page.context().clearCookies();
  await loginThroughUi(page, USERS.publisher);
  await page.getByRole('link', { name: 'Демо-работа' }).click();
  await expect(page).toHaveURL(new RegExp(`${CARD_PATH}$`));
  await submitCardForm(
    page,
    page.locator('form[action="/api/admin/comics/publish"]'),
    'Опубликовать работу',
    'publish',
  );
  await expect(page.locator('.panel[role="status"]')).toContainText('Действие выполнено: publish');
  expect(mock.state.work.publication_status).toBe('approved');
  expect(mock.state.chapters.every((c) => c.availability === 'public')).toBe(true);

  /* После публикации форма publish исчезает, появляется withdraw. */
  await expect(page.locator('form[action="/api/admin/comics/publish"]')).toHaveCount(0);
  await expect(page.locator('form[action="/api/admin/comics/withdraw"]')).toHaveCount(1);

  /* Журнал аудита работы. */
  await page.goto(`/admin/comics/audit/${IDS.workId}?import=${IDS.importId}`);
  await expect(page.getByRole('heading', { name: 'Журнал работы' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'События (5, новые сверху)' })).toBeVisible();
  await expect(page.locator('article')).toHaveCount(5);
  const actions = mock.state.events.map((e) => e.action);
  expect(actions).toEqual([
    'metadata_approved',
    'source_terms_approved',
    'rights_approved',
    'rights_approved',
    'work_published',
  ]);
  const body = page.locator('body');
  await expect(body).toContainText('work_published');
  await expect(body).toContainText('metadata_approved');
  await expect(body).toContainText('source_terms_approved');
  await expect(body).toContainText('Публикатор Тест');
  await expect(body).toContainText('Ревьюер Тест');
  /* Новые сверху: первое событие — публикация. */
  await expect(page.locator('article').first()).toContainText('work_published');
});

/* Контрольная проверка мока: PNG-константа валидна и непуста. */
test('мок: TINY_PNG — валидный PNG', () => {
  expect(TINY_PNG.length).toBeGreaterThan(60);
  expect(TINY_PNG.subarray(1, 4).toString('ascii')).toBe('PNG');
});