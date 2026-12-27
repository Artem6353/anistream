import { expect, test, type Page } from '@playwright/test';

/**
 * P3 (GB-06, GB-07): плеер на мок-API источников.
 *   - GB-06: смена качества сохраняет позицию и не показывает баннер «Продолжить»;
 *   - GB-07: «Повторить» после 5xx, embed onError → file-фолбэк, ручная кнопка
 *            «Источник не работает», watchdog зависшего iframe (15 с).
 * Сеть источников и availability замокана через page.route, HTMLMediaElement подменён
 * (src не ходит в сеть, сразу шлёт loadedmetadata, сбрасывает currentTime как нов<video>).
 */

const SLUG = 'sousou-no-frieren';
const EPISODE_URL = `/anime/${SLUG}/1`;
const EMBED_ID = 'kodik:embed:1';
/* Домен из CSP frame-src приложения — иначе iframe блокируется и load приходит сразу. */
const EMBED_URL = 'https://kodik.info/player/1';
const MEDIA_DURATION = 1440;

type MockFileSource = {
  id: string;
  label: string;
  providerId: string;
  providerName: string;
  kind: 'file';
  voice: 'voice';
  files: { quality: string; url: string; type: 'mp4' }[];
};
type MockEmbedSource = {
  id: string;
  label: string;
  providerId: string;
  providerName: string;
  kind: 'embed';
  voice: 'voice';
  embedUrl: string;
};

const PROVIDER_NAMES: Record<string, string> = { kodik: 'Kodik', cvh: 'CVH (AnimeGo)' };

function fileSource(id: string, providerId: string, label: string, qualities: string[]): MockFileSource {
  return {
    id,
    label,
    providerId,
    providerName: PROVIDER_NAMES[providerId] ?? providerId,
    kind: 'file',
    voice: 'voice',
    files: qualities.map((quality) => ({
      quality,
      url: `https://cdn.example.test/${id.replace(/[^a-z0-9]+/gi, '-')}-${quality}.mp4`,
      type: 'mp4' as const,
    })),
  };
}

function embedSource(id: string, providerId: string, label: string, embedUrl: string): MockEmbedSource {
  return {
    id,
    label,
    providerId,
    providerName: PROVIDER_NAMES[providerId] ?? providerId,
    kind: 'embed',
    voice: 'voice',
    embedUrl,
  };
}

type MediaState = { __src?: string; __srcLog?: string[]; __time?: number };

async function installMediaStub(page: Page) {
  await page.addInitScript((duration: number) => {
    const proto = window.HTMLMediaElement.prototype as unknown as Record<string, PropertyDescriptor>;
    const define = (name: string, descriptor: PropertyDescriptor) => {
      Object.defineProperty(proto, name, { configurable: true, ...descriptor });
    };
    const state = (el: HTMLMediaElement) => el as unknown as MediaState;
    define('src', {
      get(this: HTMLMediaElement) {
        return state(this).__src ?? '';
      },
      set(this: HTMLMediaElement, value: string) {
        const s = state(this);
        s.__src = value;
        s.__srcLog = [...(s.__srcLog ?? []), value];
        /* Новый файл всегда стартует с 00:00 — восстановление позиции проверяем на плеере, а не на заглушке. */
        s.__time = 0;
        window.setTimeout(() => this.dispatchEvent(new Event('loadedmetadata')), 0);
      },
    });
    define('currentTime', {
      get(this: HTMLMediaElement) {
        return state(this).__time ?? 0;
      },
      set(this: HTMLMediaElement, value: number) {
        state(this).__time = Number.isFinite(value) ? value : 0;
      },
    });
    define('duration', {
      get(this: HTMLMediaElement) {
        return state(this).__src ? duration : Number.NaN;
      },
    });
    define('paused', { get: () => false });
    define('play', {
      value(this: HTMLMediaElement) {
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      },
    });
    define('pause', {
      value(this: HTMLMediaElement) {
        this.dispatchEvent(new Event('pause'));
      },
    });
    define('canPlayType', { value: () => '' });
  }, MEDIA_DURATION);
}

/* Выбор источника сохраняется в localStorage — так плеер открывается сразу на embed. */
async function rememberSource(page: Page, sourceId: string) {
  await page.addInitScript(
    ({ slug, id }: { slug: string; id: string }) => {
      try {
        window.localStorage.setItem(`anistream:lastsrc:${slug}`, id);
      } catch {
        /* localStorage может быть недоступен — для теста это не критично */
      }
    },
    { slug: SLUG, id: sourceId },
  );
}

async function mockAvailability(page: Page) {
  await page.route('**/api/availability/**', (route) =>
    route.fulfill({ json: { slug: SLUG, episodes: {}, verified: false, total: 28 } }),
  );
}

const mediaState = (locator: ReturnType<Page['locator']>) =>
  locator.evaluate((el) => {
    const s = el as unknown as MediaState;
    return { src: s.__src ?? '', srcLog: s.__srcLog ?? [], time: s.__time ?? 0 };
  });

const srcLogLength = (locator: ReturnType<Page['locator']>) =>
  locator.evaluate((el) => (el as unknown as MediaState).__srcLog?.length ?? 0);

test('GB-07: ошибка загрузки источников → «Повторить» перезапрашивает API и запускает плеер', async ({ page }) => {
  await installMediaStub(page);
  await mockAvailability(page);
  let calls = 0;
  await page.route('**/api/providers/**', (route) => {
    calls += 1;
    if (calls === 1) {
      return route.fulfill({ status: 503, json: { error: 'providers_unavailable', message: 'Провайдеры временно недоступны' } });
    }
    return route.fulfill({
      json: { sources: [fileSource('kodik:file:1', 'kodik', 'AniLibria', ['720'])], sourcesUsed: ['kodik'], fromCache: false },
    });
  });

  await page.goto(EPISODE_URL, { waitUntil: 'domcontentloaded' });

  const retry = page.getByRole('button', { name: 'Повторить' });
  await expect(retry).toBeVisible();
  const errorBox = page.locator('.player__status--error');
  await expect(errorBox).toContainText('Источники недоступны');
  await expect(errorBox).toContainText('HTTP 503');

  await retry.click();

  await expect(page.locator('.player__title')).toContainText('AniLibria');
  await expect(page.locator('video')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Повторить' })).toHaveCount(0);
  await expect(page.locator('[role="tab"]', { hasText: 'Озвучки' })).toContainText('Озвучки · 1');
  await expect.poll(async () => (await mediaState(page.locator('video'))).src).toContain('kodik-file-1-720.mp4');
  expect(calls).toBe(2);
});

test('GB-06: переключение качества сохраняет позицию и не показывает баннер «Продолжить»', async ({ page }) => {
  await installMediaStub(page);
  await mockAvailability(page);
  await page.route('**/api/providers/**', (route) =>
    route.fulfill({
      json: {
        sources: [fileSource('kodik:file:1', 'kodik', 'AniLibria', ['720', '1080'])],
        sourcesUsed: ['kodik'],
        fromCache: false,
      },
    }),
  );

  await page.goto(EPISODE_URL, { waitUntil: 'domcontentloaded' });

  const video = page.locator('video');
  await expect(video).toBeVisible();
  await expect.poll(() => srcLogLength(video)).toBe(1);
  /* src проставляется свойством (заглушка медиаэлемента), поэтому проверяем состояние, а не атрибут. */
  await expect.poll(async () => (await mediaState(video)).src).toContain('kodik-file-1-720.mp4');

  // Зритель на 42-й секунде; позиция выше порога canRestorePosition (5 c).
  await video.evaluate((el) => {
    (el as HTMLVideoElement).currentTime = 42;
  });
  await page.locator('.player').hover();
  await page.getByRole('button', { name: 'Настройки плеера' }).click();

  const menu = page.getByRole('menu', { name: 'Настройки плеера' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('button', { name: '720p' })).toHaveClass(/is-active/);

  await menu.getByRole('button', { name: '1080p' }).click();

  await expect.poll(() => srcLogLength(video)).toBe(2);
  const afterSwitch = await mediaState(video);
  expect(afterSwitch.src).toContain('1080.mp4');
  expect(afterSwitch.srcLog[0]).toContain('720.mp4');
  expect(afterSwitch.time).toBe(42); // позиция восстановлена после loadedmetadata
  await expect(menu.getByRole('button', { name: '1080p' })).toHaveClass(/is-active/);
  await expect(page.locator('.player__resume')).toHaveCount(0);

  // Повторный клик по активному качеству ничего не перезагружает.
  await page.locator('.player').hover();
  await menu.getByRole('button', { name: '1080p' }).click();
  await page.waitForTimeout(150);
  expect(await srcLogLength(video)).toBe(2);
  expect((await mediaState(video)).time).toBe(42);
});

test('GB-07: ошибка встроенного плеера (onError) автоматически переключает на file-фолбэк', async ({ page }) => {
  await installMediaStub(page);
  await rememberSource(page, EMBED_ID);
  await mockAvailability(page);
  await page.route('**/kodik.info/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body>embed</body></html>' }),
  );
  await page.route('**/api/providers/**', (route) =>
    route.fulfill({
      json: {
        sources: [embedSource(EMBED_ID, 'kodik', 'AniLibria · iframe', EMBED_URL), fileSource('cvh:file:1', 'cvh', 'CVH direct', ['720'])],
        sourcesUsed: ['kodik', 'cvh'],
        fromCache: false,
      },
    }),
  );

  await page.goto(EPISODE_URL, { waitUntil: 'domcontentloaded' });

  const iframe = page.locator('iframe.player__iframe');
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', EMBED_URL);
  await expect(page.locator('.player__embed-footer')).toContainText('Управление внутри плеера провайдера');
  await expect(page.locator('.player__title')).toHaveCount(0); // нативный UI скрыт, пока выбран embed

  await iframe.dispatchEvent('error');

  const video = page.locator('video');
  await expect(video).toBeVisible();
  await expect(page.locator('iframe.player__iframe')).toHaveCount(0);
  await expect(page.locator('.player__title')).toContainText('CVH direct');
  await expect.poll(async () => (await mediaState(video)).src).toContain('cvh-file-1-720.mp4');
  // Оверлей ошибки уходит, как только новый файл отдал метаданные.
  await expect(page.locator('.player__status--error')).toHaveCount(0);
  await expect(page.locator('.player__resume')).toHaveCount(0);
});

test('GB-07: кнопка «Источник не работает» в embed-футере переключает на следующий источник', async ({ page }) => {
  await installMediaStub(page);
  await rememberSource(page, EMBED_ID);
  await mockAvailability(page);
  await page.route('**/kodik.info/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><body>embed</body></html>' }),
  );
  await page.route('**/api/providers/**', (route) =>
    route.fulfill({
      json: {
        sources: [embedSource(EMBED_ID, 'kodik', 'AniLibria · iframe', EMBED_URL), fileSource('cvh:file:1', 'cvh', 'CVH direct', ['720'])],
        sourcesUsed: ['kodik', 'cvh'],
        fromCache: false,
      },
    }),
  );

  await page.goto(EPISODE_URL, { waitUntil: 'domcontentloaded' });

  const iframe = page.locator('iframe.player__iframe');
  await expect(iframe).toBeVisible();
  const broken = page.getByRole('button', { name: 'Источник не работает' });
  await expect(broken).toBeVisible();

  await broken.click();

  const video = page.locator('video');
  await expect(video).toBeVisible();
  await expect(page.locator('iframe.player__iframe')).toHaveCount(0);
  await expect(page.locator('.player__title')).toContainText('CVH direct');
  await expect.poll(async () => (await mediaState(video)).src).toContain('cvh-file-1-720.mp4');
  await expect(page.locator('.player__status--error')).toHaveCount(0);
});

test('GB-07: watchdog встроенного плеера — зависший iframe даёт ошибку через 15 с, «Обновить источники» повторяет запрос', async ({ page }) => {
  await page.clock.install();
  await rememberSource(page, EMBED_ID);
  await mockAvailability(page);
  /* Запрос iframe намеренно «висит»: onLoad не приходит, watchdog обязан сработать. */
  await page.route('**/kodik.info/**', () => {
    /* никогда не отвечаем */
  });
  let calls = 0;
  await page.route('**/api/providers/**', (route) => {
    calls += 1;
    return route.fulfill({
      json: {
        sources: [embedSource(EMBED_ID, 'kodik', 'AniLibria · iframe', EMBED_URL)],
        sourcesUsed: ['kodik'],
        fromCache: false,
      },
    });
  });

  await page.goto(EPISODE_URL, { waitUntil: 'domcontentloaded' });

  const iframe = page.locator('iframe.player__iframe');
  await expect(iframe).toBeVisible();
  await expect(page.locator('.player__status--error')).toHaveCount(0);
  expect(calls).toBe(1);

  // До таймаута ошибки нет.
  await page.clock.runFor(10_000);
  await expect(page.locator('.player__status--error')).toHaveCount(0);

  // После EMBED_LOAD_TIMEOUT_MS (15 с) плеер считает источник зависшим.
  await page.clock.runFor(6_000);
  const errorBox = page.locator('.player__status--error');
  await expect(errorBox).toBeVisible();
  await expect(errorBox).toContainText('Встроенный плеер не загрузился за 15 секунд.');

  // Фолбэка нет — остаётся только перезапрос списка источников.
  const refresh = errorBox.getByRole('button', { name: 'Обновить источники' });
  await expect(refresh).toBeVisible();
  await refresh.click();

  await expect.poll(() => calls).toBe(2);
  await expect(page.locator('iframe.player__iframe')).toBeVisible();
  await expect(page.locator('.player__status--error')).toHaveCount(0);
  await expect(page.locator('[role="tab"]', { hasText: 'Озвучки' })).toContainText('Озвучки · 1');
});
