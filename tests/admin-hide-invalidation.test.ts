import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Регресс P0 (Vercel ISR Writes, 2026-12): POST /api/admin/hide (скрытие и показ
 * тайтла) инвалидирует точечно — литералы + динамические маршруты каталога
 * (/genre/[slug], /genre/[slug]/[page], /season/[slug]) со вторым аргументом 'page',
 * без revalidatePath('/', 'layout'). Проверяем оба режима: hidden: true и hidden: false.
 */

const state = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  title: undefined as { slug: string; genres?: string[] } | undefined,
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => (state.cookie ? { value: state.cookie } : undefined) }),
}));

const revalidatePath = vi.hoisted(() => vi.fn<(path: string, type?: 'page' | 'layout') => void>());
vi.mock('next/cache', () => ({ revalidatePath }));

const setTitleHidden = vi.hoisted(() => vi.fn());
vi.mock('@/lib/catalog', () => ({
  getTitle: (slug: string) => (state.title && state.title.slug === slug ? state.title : undefined),
  setTitleHidden: (...args: unknown[]) => setTitleHidden(...args),
}));

vi.mock('@/lib/logger', () => ({ log: vi.fn() }));

async function hideRoute() {
  return import('@/app/api/admin/hide/route');
}

function post(body: unknown) {
  return new Request('http://localhost/api/admin/hide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const LITERALS = [
  '/',
  '/catalog',
  '/genres',
  '/top',
  '/season',
  '/schedule',
  '/collections',
  '/anime/one-piece',
  '/genre/action',
  '/genre/comedy',
];
const DYNAMIC_PATTERNS: Array<[string, string]> = [
  ['/genre/[slug]', 'page'],
  ['/genre/[slug]/[page]', 'page'],
  ['/season/[slug]', 'page'],
];

describe('POST /api/admin/hide: точечная инвалидация для hide и show', () => {
  beforeEach(async () => {
    vi.resetModules();
    revalidatePath.mockClear();
    setTitleHidden.mockReset();
    setTitleHidden.mockResolvedValue({ source: 'db', found: true });
    process.env.ADMIN_TOKEN = 'test-admin-token';
    const { makeAdminCookieValue } = await import('@/lib/admin-auth');
    state.cookie = makeAdminCookieValue().value;
    state.title = { slug: 'one-piece', genres: ['Action', 'Comedy'] };
  });

  afterEach(() => {
    state.cookie = undefined;
    state.title = undefined;
    delete process.env.ADMIN_TOKEN;
    vi.resetModules();
  });

  it.each([[true], [false]])('hidden=%s: литералы, жанры и динамические паттерны с type="page"', async (hidden) => {
    const { POST } = await hideRoute();
    const res = await POST(post({ slug: 'one-piece', hidden }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({
      ok: true,
      slug: 'one-piece',
      hidden,
      revalidated: LITERALS.length + DYNAMIC_PATTERNS.length,
    });
    expect(setTitleHidden).toHaveBeenCalledWith('one-piece', hidden);

    const calls = revalidatePath.mock.calls;
    /* Литералы — ровно с одним аргументом, как и до правки. */
    for (const literal of LITERALS) expect(calls).toContainEqual([literal]);
    /* Динамические маршруты каталога — со вторым аргументом 'page'. */
    for (const pattern of DYNAMIC_PATTERNS) expect(calls).toContainEqual(pattern);
    /* Никакой layout-инвалидации, дублей (путь+тип) и вызовов с лишним type у литералов. */
    expect(calls.some((c) => c[1] === 'layout')).toBe(false);
    expect(calls.some((c) => c[1] === 'page' && !String(c[0]).includes('['))).toBe(false);
    expect(new Set(calls.map((c) => JSON.stringify(c))).size).toBe(calls.length);
    expect(calls).toHaveLength(LITERALS.length + DYNAMIC_PATTERNS.length);
  });

  it('404 при ненайденном тайтле — без инвалидации', async () => {
    setTitleHidden.mockResolvedValue({ source: 'db', found: false });
    const { POST } = await hideRoute();
    const res = await POST(post({ slug: 'missing', hidden: true }));
    expect(res.status).toBe(404);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('без admin-cookie — 403 и ни одного вызова revalidatePath/setTitleHidden', async () => {
    state.cookie = undefined;
    const { POST } = await hideRoute();
    const res = await POST(post({ slug: 'one-piece', hidden: false }));
    expect(res.status).toBe(403);
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(setTitleHidden).not.toHaveBeenCalled();
  });
});
