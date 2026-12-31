import { defineConfig } from '@playwright/test';
import { APP_BASE } from './tests/e2e/comics-mock';

/**
 * Playwright для Comics Content Pipeline (spec 10.1, «Playwright с моками»):
 *   npx playwright test -c playwright.comics.config.ts
 *
 * Отдельный конфиг, чтобы не менять основной playwright.config.ts (e2e/).
 * Серверы (мок Supabase + Next .next) поднимает сам тест-файл в beforeAll
 * на портах 3230/3231; предварительно нужна сборка `npm run build`.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: /comics-(admin|reader)\.spec\.ts/,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: APP_BASE,
    trace: 'retain-on-failure',
    launchOptions: { args: (process.env.PW_LAUNCH_ARGS ?? '').split(/\s+/).filter(Boolean) },
  },
});