import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DATA_REVALIDATE,
  ISR_REVALIDATE,
  dataCacheRespects,
  effectiveRevalidate,
  ongoingProgressRevalidate,
} from '../lib/cache-policy';
import {
  CATALOG_INVALIDATION_PATHS,
  DYNAMIC_INVALIDATION_TARGETS,
  revalidateTitleChange,
  titleInvalidationPaths,
  titleInvalidationTargets,
} from '../lib/revalidate-title';

/**
 * P0 (Vercel resource incident, 2026-12): регрессионные проверки политики кэша.
 *
 * 1) Эффективный ISR = min(revalidate маршрута, next.revalidate всех fetch рендера).
 *    Короткий fetch (300–600 с) внутри страницы с revalidate = 86400 превращал её
 *    в 5–10-минутную и давал сотни тысяч ISR Write Units. Здесь фиксируем:
 *    - литералы export const revalidate в страницах совпадают с lib/cache-policy.ts;
 *    - data-кэш в lib/* не опускает интервал страницы (нет ?? 300 / revalidate: 600);
 * 2) revalidatePath('/', 'layout') в админке инвалидировал весь сайт — проверяем,
 *    что инвалидация точечная, без дублей и идемпотентная;
 * 3) vercel.json отключает Preview-сборки только для бот-веток каталога и бэкапов;
 * 4) приватные (пользовательские) маршруты остаются dynamic/private — публичный
 *    кэш их не затрагивает.
 */

const ROOT = process.cwd();
const src = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

describe('cache-policy: интервалы и эффективный ISR', () => {
  it('целевые интервалы: страницы каталога не ревалидируются каждые 5–30 минут', () => {
    expect(ISR_REVALIDATE.home).toBe(3600);
    expect(ISR_REVALIDATE.title).toBe(86400);
    expect(ISR_REVALIDATE.episode).toBe(86400);
    expect(ISR_REVALIDATE.schedule).toBe(600);
    expect(ISR_REVALIDATE.genre).toBeGreaterThanOrEqual(ISR_REVALIDATE.home);
    expect(ISR_REVALIDATE.top).toBeGreaterThanOrEqual(ISR_REVALIDATE.home);
    expect(ISR_REVALIDATE.season).toBeGreaterThanOrEqual(ISR_REVALIDATE.home);
  });

  it('data-кэш не опускает интервал страницы', () => {
    const finishedTitle = [DATA_REVALIDATE.episodeData, DATA_REVALIDATE.episodeSources, DATA_REVALIDATE.titleExtras];
    expect(dataCacheRespects(ISR_REVALIDATE.title, finishedTitle)).toBe(true);
    expect(dataCacheRespects(ISR_REVALIDATE.episode, finishedTitle)).toBe(true);
    expect(dataCacheRespects(ISR_REVALIDATE.home, [DATA_REVALIDATE.scheduleHome])).toBe(true);
    expect(dataCacheRespects(ISR_REVALIDATE.schedule, [DATA_REVALIDATE.schedule])).toBe(true);
    /* Онгоинг: 86400 страница и 3600 прогресс → эффективно 3600 (было 300). */
    expect(effectiveRevalidate(ISR_REVALIDATE.title, finishedTitle)).toBe(86400);
    expect(effectiveRevalidate(ISR_REVALIDATE.title, [...finishedTitle, DATA_REVALIDATE.ongoingProgressDefault])).toBe(3600);
  });

  it('ongoingProgressRevalidate: по умолчанию 3600, env переопределяет, мусор игнорируется', () => {
    expect(DATA_REVALIDATE.ongoingProgressDefault).toBe(3600);
    expect(ongoingProgressRevalidate({})).toBe(3600);
    expect(ongoingProgressRevalidate({ EPISODES_DB_REVALIDATE_SEC: '1800' })).toBe(1800);
    expect(ongoingProgressRevalidate({ EPISODES_DB_REVALIDATE_SEC: '300' })).toBe(300);
    expect(ongoingProgressRevalidate({ EPISODES_DB_REVALIDATE_SEC: '5' })).toBe(60);
    expect(ongoingProgressRevalidate({ EPISODES_DB_REVALIDATE_SEC: '0' })).toBe(3600);
    expect(ongoingProgressRevalidate({ EPISODES_DB_REVALIDATE_SEC: '-1' })).toBe(3600);
    expect(ongoingProgressRevalidate({ EPISODES_DB_REVALIDATE_SEC: 'abc' })).toBe(3600);
  });
});

describe('контракт исходников: литералы revalidate совпадают с политикой', () => {
  const routeLiteral = (rel: string): number => {
    const m = src(rel).match(/export const revalidate = (\d+);/);
    expect(m, rel + ': нет export const revalidate = <число>').toBeTruthy();
    return Number(m![1]);
  };

  it('страницы используют намеренные интервалы', () => {
    expect(routeLiteral('app/page.tsx')).toBe(ISR_REVALIDATE.home);
    expect(routeLiteral('app/anime/[slug]/page.tsx')).toBe(ISR_REVALIDATE.title);
    expect(routeLiteral('app/anime/[slug]/[episode]/page.tsx')).toBe(ISR_REVALIDATE.episode);
    expect(routeLiteral('app/schedule/page.tsx')).toBe(ISR_REVALIDATE.schedule);
    expect(routeLiteral('app/genre/[slug]/page.tsx')).toBe(ISR_REVALIDATE.genre);
    expect(routeLiteral('app/genre/[slug]/[page]/page.tsx')).toBe(ISR_REVALIDATE.genre);
    expect(routeLiteral('app/top/page.tsx')).toBe(ISR_REVALIDATE.top);
    expect(routeLiteral('app/season/page.tsx')).toBe(ISR_REVALIDATE.season);
    expect(routeLiteral('app/season/[slug]/page.tsx')).toBe(ISR_REVALIDATE.season);
  });

  it('lib/* не содержит коротких fetch-ревалидов, опускавших ISR', () => {
    const epData = src('lib/episode-data.ts');
    expect(epData).toMatch(/next: \{ revalidate: DATA_REVALIDATE\.episodeData \}/);
    expect(epData).not.toMatch(/next: \{ revalidate: 3600 \}/);
    expect(epData).not.toMatch(/EPISODES_DB_REVALIDATE_SEC \?\? 300/);
    expect(epData).toMatch(/next: \{ revalidate: ongoingProgressRevalidate\(\) \}/);

    const epSources = src('lib/episode-sources.ts');
    expect(epSources).toMatch(/revalidateSec: number = DATA_REVALIDATE\.episodeSources/);
    expect(epSources).toMatch(/next: \{ revalidate: revalidateSec \}/);
    expect(epSources).not.toMatch(/next: \{ revalidate: 600 \}/);

    const schedule = src('lib/schedule.ts');
    expect(schedule).toMatch(/revalidateSec: number = DATA_REVALIDATE\.schedule/);
    expect(schedule).not.toMatch(/next: \{ revalidate: 600 \}/);
    expect(src('components/home/LatestEpisodes.tsx')).toMatch(/getSchedule\(now, \{ revalidate: DATA_REVALIDATE\.scheduleHome \}\)/);

    /* ensureTitleExtras: no-store внутри ISR-страницы делал её динамической. */
    const catalog = src('lib/catalog.ts');
    const extrasFn = catalog.slice(catalog.indexOf('async function fetchExtrasRows'), catalog.indexOf('async function loadRelationsFor'));
    expect(extrasFn).not.toContain("cache: 'no-store'");
    expect(extrasFn).toMatch(/next: \{ revalidate: DATA_REVALIDATE\.titleExtras \}/);
  });

  it('админка не инвалидирует весь layout', () => {
    /* Комментарии отбрасываем: в пояснении к правке упоминается старый вызов. */
    const hide = src('app/api/admin/hide/route.ts')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(hide).not.toMatch(/revalidatePath\(\s*'\/',\s*'layout'\s*\)/);
    expect(hide).toContain('revalidateTitleChange(revalidatePath');
    expect(hide).not.toMatch(/revalidatePath\(\s*'\/'\s*\)/);
    /* В исполняемом коде роута нет ни одного 'layout' (ни вызова, ни второго аргумента). */
    expect(hide).not.toMatch(/['"]layout['"]/);
  });
});

describe('revalidateTitleChange: точечная идемпотентная инвалидация', () => {
  const DYNAMIC_PATTERNS = ['/genre/[slug]', '/genre/[slug]/[page]', '/season/[slug]'];

  it('titleInvalidationPaths: детерминированный список литералов без дублей', () => {
    const input = { slug: 'one-piece', genres: ['Action', ' action ', 'Comedy', '', '  '] };
    const a = titleInvalidationPaths(input);
    const b = titleInvalidationPaths(input);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(a.length);
    expect(a).toContain('/anime/one-piece');
    expect(a).toContain('/genre/action');
    expect(a).toContain('/genre/comedy');
    expect(a.filter((p) => p === '/genre/action')).toHaveLength(1);
    for (const p of CATALOG_INVALIDATION_PATHS) expect(a).toContain(p);
    /* Литеральный список не содержит шаблонных/широких путей и layout. */
    expect(a.every((p) => p.startsWith('/') && !p.includes('[') && p !== '/*')).toBe(true);
  });

  it('типизированные цели: литералы без type, динамические маршруты каталога — только с type="page"', () => {
    const input = { slug: 'one-piece', genres: ['Action', ' action ', 'Comedy'] };
    const targets = titleInvalidationTargets(input);
    const literals = titleInvalidationPaths(input);

    expect(targets).toEqual(titleInvalidationTargets(input));
    const keys = targets.map((t) => `${t.type ?? ''}:${t.path}`);
    expect(new Set(keys).size).toBe(keys.length);

    for (const literal of literals) expect(targets).toContainEqual({ path: literal });
    expect(targets).toContainEqual({ path: '/genre/action' });
    expect(targets).toContainEqual({ path: '/genre/comedy' });
    for (const pattern of DYNAMIC_PATTERNS) expect(targets).toContainEqual({ path: pattern, type: 'page' });

    for (const t of targets) {
      if (t.path.includes('[')) expect(t.type, t.path).toBe('page');
      else expect(t.type, t.path).toBeUndefined();
      expect(t.type).not.toBe('layout');
    }
    expect(targets).toHaveLength(literals.length + DYNAMIC_PATTERNS.length);
  });

  it('регресс: все затронутые динамические маршруты каталога покрыты паттернами с "page"', () => {
    /* Маршруты, где отображается тайтл и которые Next инвалидирует только по паттерну
       с type='page' (иначе warning и никакого эффекта). Паттерн должен совпадать
       с реальным файлом маршрута; у /genre/[slug]/[page] собственный route module page,
       поэтому он не покрывается паттерном /genre/[slug]. */
    const routes: Record<string, string> = {
      '/genre/[slug]': 'app/genre/[slug]/page.tsx',
      '/genre/[slug]/[page]': 'app/genre/[slug]/[page]/page.tsx',
      '/season/[slug]': 'app/season/[slug]/page.tsx',
    };
    expect(DYNAMIC_INVALIDATION_TARGETS).toHaveLength(DYNAMIC_PATTERNS.length);
    for (const pattern of DYNAMIC_PATTERNS) {
      expect(DYNAMIC_INVALIDATION_TARGETS).toContainEqual({ path: pattern, type: 'page' });
      const file = src(routes[pattern]);
      expect(file, pattern).toMatch(/export const revalidate = \d+;/);
      expect(file, pattern).toMatch(/export function generateStaticParams\(\)/);
    }
    expect(DYNAMIC_INVALIDATION_TARGETS.every((t) => t.type === 'page' && t.path.includes('['))).toBe(true);
  });

  it('вызывает revalidate: паттерны — с "page", литералы — с одним аргументом; повтор идемпотентен', () => {
    const revalidate = vi.fn<(path: string, type?: string) => void>();
    const input = { slug: 'chainsaw-man', genres: ['action', 'action', 'fantasy'] };
    const first = revalidateTitleChange(revalidate, input);
    const second = revalidateTitleChange(revalidate, input);
    const expected = titleInvalidationTargets(input);

    expect(first.failed).toEqual([]);
    expect(second.paths).toEqual(first.paths);
    expect(first.paths).toEqual(expected.map((t) => t.path));
    expect(revalidate).toHaveBeenCalledTimes(expected.length * 2);

    const calls = revalidate.mock.calls;
    /* За два прогона нет ни одного дубля (ключ — путь + тип). */
    expect(new Set(calls.map((c) => JSON.stringify(c))).size).toBe(expected.length);
    for (const pattern of DYNAMIC_PATTERNS) {
      expect(calls).toContainEqual([pattern, 'page']);
    }
    for (const literal of titleInvalidationPaths(input)) {
      expect(calls).toContainEqual([literal]);
    }
    expect(calls.some((c) => c[1] === 'layout')).toBe(false);
    expect(calls.some((c) => c[1] === 'page' && !String(c[0]).includes('['))).toBe(false);
  });

  it('сбой одного пути или паттерна не мешает остальным и не бросает', () => {
    const ok: Array<[string, string | undefined]> = [];
    const res = revalidateTitleChange(
      (p, type) => {
        if (p === '/' || p === '/genre/[slug]/[page]') throw new Error('cache unavailable');
        ok.push([p, type]);
      },
      { slug: 'one-piece', genres: ['action'] },
    );
    expect(res.failed).toEqual(['/', '/genre/[slug]/[page]']);
    expect(res.paths).toContain('/genre/[slug]/[page]');
    expect(ok).toContainEqual(['/anime/one-piece', undefined]);
    expect(ok).toContainEqual(['/genre/action', undefined]);
    expect(ok).toContainEqual(['/catalog', undefined]);
    expect(ok).toContainEqual(['/genre/[slug]', 'page']);
    expect(ok).toContainEqual(['/season/[slug]', 'page']);
  });

  it('без жанров и с пустым slug: литералы без мусора, паттерны на месте', () => {
    const paths = titleInvalidationPaths({ slug: '  ', genres: null });
    expect(paths).toEqual([...CATALOG_INVALIDATION_PATHS]);
    expect(paths.every((p) => !p.startsWith('/anime/') && !p.startsWith('/genre/'))).toBe(true);

    const targets = titleInvalidationTargets({ slug: '  ', genres: null });
    expect(targets.map((t) => t.path)).toEqual([...CATALOG_INVALIDATION_PATHS, ...DYNAMIC_PATTERNS]);
    for (const pattern of DYNAMIC_PATTERNS) expect(targets).toContainEqual({ path: pattern, type: 'page' });
  });
});

describe('приватные маршруты остаются dynamic/private (публичный кэш их не касается)', () => {
  const PRIVATE_ROUTES = [
    'app/profile/[username]/page.tsx',
    'app/notifications/page.tsx',
    'app/reviews/page.tsx',
    'app/comics/page.tsx',
    'app/comics/[slug]/page.tsx',
    'app/comics/[slug]/[chapter]/page.tsx',
    'app/api/library/items/route.ts',
    'app/api/lists/route.ts',
    'app/api/notifications/route.ts',
    'app/api/progress/route.ts',
    'app/api/feed/route.ts',
    'app/api/social/feed/route.ts',
    'app/api/users/[username]/route.ts',
    'app/api/profile/route.ts',
  ];

  it('у пользовательских страниц и API нет ISR/revalidate', () => {
    for (const rel of PRIVATE_ROUTES) {
      const text = src(rel);
      expect(text, rel).toMatch(/export const dynamic = 'force-dynamic'/);
      expect(text, rel + ': revalidate на приватном маршруте').not.toMatch(/export const revalidate/);
    }
  });

  it('social/feed читает Authorization через verifiedUid и не имеет публичного кэша', () => {
    const text = src('app/api/social/feed/route.ts');
    expect(text).toContain('verifiedUid(request)');
    expect(text).toMatch(/export const dynamic = 'force-dynamic'/);
    expect(text).not.toMatch(/export const revalidate/);
    expect(text).not.toMatch(/s-maxage|stale-while-revalidate|public,\s*max-age/i);
  });

  it('политика инвалидации не содержит пользовательских путей', () => {
    const all = titleInvalidationPaths({ slug: 'one-piece', genres: ['action'] });
    expect(all.some((p) => /profile|library|lists|notifications|messages|feed|comics|api\//.test(p))).toBe(false);
  });
});

describe('vercel.json: Preview-сборки бот-веток отключены (Deployment Storage)', () => {
  const cfg = JSON.parse(src('vercel.json')) as {
    git?: { deploymentEnabled?: boolean | Record<string, boolean> };
  };

  it('отключены только automation/catalog-sync и backups', () => {
    const de = cfg.git?.deploymentEnabled;
    expect(de && typeof de === 'object').toBe(true);
    const map = de as Record<string, boolean>;
    expect(map['automation/catalog-sync']).toBe(false);
    expect(map['backups']).toBe(false);
    /* Остальные ветки (PR-превью, integration) не отключены глобально. */
    expect(map['*']).toBeUndefined();
    expect(Object.keys(map).sort()).toEqual(['automation/catalog-sync', 'backups']);
  });
});

describe('data-кэш fetch: реальные значения next.revalidate', () => {
  const env = { ...process.env };

  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('getEpisodeData → 86400, releasedFromDb → 3600 (по умолчанию) и env-переопределение', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://isr-policy.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
    const calls: Array<RequestInit & { next?: { revalidate?: number } }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit & { next?: { revalidate?: number } }) => {
        calls.push(init ?? {});
        const url = String(input);
        if (url.includes('/rest/v1/episodes')) {
          return Response.json([{ number: 1, title_ru: 'Серия 1', title_en: null, aired_at: null }]);
        }
        return Response.json([{ max_number: 1135, max_episode: 1135, episodes_released: 1135 }]);
      }),
    );
    const mod = await import('../lib/episode-data');
    await mod.getEpisodeData(1);
    await mod.releasedFromDb(1);
    const episodesCall = calls[0];
    expect(episodesCall.next?.revalidate).toBe(ISR_REVALIDATE.episode);
    expect(episodesCall.cache).not.toBe('no-store');
    const progressCalls = calls.slice(1);
    expect(progressCalls.length).toBe(3);
    for (const c of progressCalls) {
      expect(c.next?.revalidate).toBe(3600);
      expect(c.cache).not.toBe('no-store');
    }

    vi.resetModules();
    calls.length = 0;
    process.env.EPISODES_DB_REVALIDATE_SEC = '1800';
    const mod2 = await import('../lib/episode-data');
    await mod2.releasedFromDb(1);
    for (const c of calls) expect(c.next?.revalidate).toBe(1800);
  });

  it('titleHasSources: страница серии получает 86400, узкий вызывающий — свой TTL', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://isr-policy.supabase.co';
    process.env.SUPABASE_SERVICE_KEY = 'service-key';
    const calls: Array<RequestInit & { next?: { revalidate?: number } }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit & { next?: { revalidate?: number } }) => {
        calls.push(init ?? {});
        return Response.json([{ anime_id: 1 }]);
      }),
    );
    const mod = await import('../lib/episode-sources');
    expect(await mod.titleHasSources({ slug: 'one-piece', anilistId: 1 })).toBe(true);
    expect(await mod.titleHasSources({ slug: 'one-piece', anilistId: 1 }, { revalidate: DATA_REVALIDATE.availability })).toBe(true);
    expect(calls[0].next?.revalidate).toBe(ISR_REVALIDATE.episode);
    expect(calls[1].next?.revalidate).toBe(DATA_REVALIDATE.availability);
  });

  it('getSchedule: по умолчанию 600, для главной 3600; сбой сети → fallback без исключения', async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://isr-policy.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
    const calls: Array<RequestInit & { next?: { revalidate?: number } }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit & { next?: { revalidate?: number } }) => {
        calls.push(init ?? {});
        return Response.json([{ anime_id: 1, episode: 1, airing_at: new Date().toISOString() }]);
      }),
    );
    const mod = await import('../lib/schedule');
    const now = Date.now();
    const byDefault = await mod.getSchedule(now);
    const forHome = await mod.getSchedule(now, { revalidate: DATA_REVALIDATE.scheduleHome });
    expect(calls[0].next?.revalidate).toBe(DATA_REVALIDATE.schedule);
    expect(calls[1].next?.revalidate).toBe(DATA_REVALIDATE.scheduleHome);
    expect(Array.isArray(byDefault.entries)).toBe(true);
    expect(Array.isArray(forHome.entries)).toBe(true);

    /* Кэш-фолбэк: БД недоступна — отдаём каталожный график, не бросаем. */
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    vi.resetModules();
    const mod2 = await import('../lib/schedule');
    const fallback = await mod2.getSchedule(now);
    expect(Array.isArray(fallback.entries)).toBe(true);
    expect(['catalog', 'empty']).toContain(fallback.source);
  });
});

describe('/img: дедупликация одновременных одинаковых запросов', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('два параллельных запроса одного варианта → один поход к оригиналу', async () => {
    let upstream = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        upstream++;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/jpeg' } });
      }),
    );
    const { GET } = await import('../app/img/route');
    const unique = 'https://s4.anilist.co/file/anilistcdn/test-' + Date.now() + '-' + Math.random() + '.jpg';
    const url = 'http://localhost/img/v2?fmt=orig&w=120&url=' + encodeURIComponent(unique);
    const [a, b] = await Promise.all([GET(new Request(url)), GET(new Request(url))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(upstream).toBe(1);
    expect(a.headers.get('cache-control')).toContain('immutable');
    expect(a.headers.get('vercel-cdn-cache-control')).toContain('max-age=31536000');
    expect(a.headers.get('content-type')).toBe('image/jpeg');
    expect((await a.arrayBuffer()).byteLength).toBe(4);
    expect((await b.arrayBuffer()).byteLength).toBe(4);
  });
});
