import { expect, test } from '@playwright/test';

/** E2E поиска v2 (P2): живой ввод, история, подсказки, фильтры, опечатки, пагинация. */

test.describe('поиск v2', () => {
  test('страница без запроса не перезаписывает URL и показывает подсказку', async ({ page }) => {
    await page.goto('/search', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.empty-state', { hasText: 'Начните вводить запрос' })).toBeVisible();
    await page.waitForTimeout(600);
    expect(new URL(page.url()).search).toBe('');
  });

  test('живой ввод: URL с q, результаты и кнопка очистки', async ({ page }) => {
    await page.goto('/search', { waitUntil: 'domcontentloaded' });
    const input = page.locator('.search-form input[type="search"]');
    await input.fill('фрирен');
    await page.waitForURL((u) => u.pathname === '/search' && u.searchParams.get('q') === 'фрирен');
    await expect(page.locator('.search-count')).toContainText('Нашлось');
    await expect(page.locator('.card').first()).toBeVisible();
    await expect(page.locator('.card a[href="/anime/sousou-no-frieren"]').first()).toBeVisible();

    await page.locator('.search-form__clear').click();
    await page.waitForURL((u) => u.pathname === '/search' && !u.searchParams.get('q'));
    await expect(page.locator('.empty-state', { hasText: 'Начните вводить запрос' })).toBeVisible();
  });

  test('подсказки: ↑ + Enter открывает тайтл', async ({ page }) => {
    await page.goto('/search', { waitUntil: 'domcontentloaded' });
    const input = page.locator('.search-form input[type="search"]');
    await input.fill('дандадан');
    await expect(page.locator('.search-suggest__item').first()).toBeVisible();
    await input.press('ArrowDown');
    await expect(page.locator('.search-suggest__item.is-active')).toHaveCount(1);
    await input.press('Enter');
    await page.waitForURL((u) => u.pathname.startsWith('/anime/'));
  });

  test('«Назад» возвращает предыдущий запрос (router.push, не replace)', async ({ page }) => {
    await page.goto('/search', { waitUntil: 'domcontentloaded' });
    const input = page.locator('.search-form input[type="search"]');
    await input.fill('фрирен');
    await page.waitForURL((u) => u.searchParams.get('q') === 'фрирен');
    await page.goBack();
    await page.waitForURL((u) => u.pathname === '/search' && !u.searchParams.get('q'));
    await expect(page.locator('.empty-state', { hasText: 'Начните вводить запрос' })).toBeVisible();
  });

  test('опечатка в запросе всё равно находит тайтл', async ({ page }) => {
    await page.goto('/search?q=' + encodeURIComponent('фриррен'), { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.card a[href="/anime/sousou-no-frieren"]').first()).toBeVisible();
  });

  test('фильтры, чипы и пагинация сохраняются в URL', async ({ page }) => {
    await page.goto('/search?q=' + encodeURIComponent('романтика'), { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.card').first()).toBeVisible();
    await expect(page.locator('.search-count')).toContainText('страница 1 из');

    await page.goto('/search?q=' + encodeURIComponent('романтика') + '&type=tv&page=2', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.search-chips')).toContainText('ТВ-сериал');
    await expect(page.locator('.search-count')).toContainText('страница 2 из');

    /* фильтр через сайдбар не теряет q */
    await page.locator('.search-side input[name="type"][value="movie"]').check();
    await page.locator('.search-side button[type="submit"]').click();
    await page.waitForURL((u) => u.pathname === '/search' && u.searchParams.get('type') === 'movie' && u.searchParams.get('q') === 'романтика');
    await expect(page.locator('.card').first()).toBeVisible();
  });
});
