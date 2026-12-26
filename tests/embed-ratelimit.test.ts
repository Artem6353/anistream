import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * GB-03 / P7: /api/providers/[slug]/[episode] отдаёт embed URL только в пределах
 * per-IP лимита 60/мин (свой бакет роута). 61-й запрос → 429 JSON + Retry-After,
 * и он не доходит до каталога/резолвера. Сервисная гидрация с верным
 * x-backfill-token идёт в отдельный бакет (BACKFILL_RATE_LIMIT).
 */

const h = vi.hoisted(() => ({
  getTitle: vi.fn(),
  maxEpisodeNumberDb: vi.fn(),
  resolveEpisodeSources: vi.fn(),
}));

vi.mock('@/lib/catalog', () => ({ getTitle: h.getTitle }));
vi.mock('@/lib/episode-route', () => ({ maxEpisodeNumberDb: h.maxEpisodeNumberDb }));
vi.mock('@/lib/providers', () => ({
  resolveEpisodeSources: h.resolveEpisodeSources,
  contextFromTitle: (title: { slug: string }, episode: number) => ({ slug: title.slug, episode }),
  providersWithAvailability: () => [],
}));
vi.mock('@/lib/providers/response-cache', () => ({
  providerResponseCacheControl: () => 'no-store',
}));

const TITLE = { slug: 'hunter-hunter-2011', anilistId: 11061, ru: 'Hunter x Hunter', romaji: 'Hunter x Hunter (2011)', year: 2011, type: 'tv', episodes: 148 };
const TOKEN = 'embed-ratelimit-test-token';

async function freshGET() {
  vi.resetModules();
  return (await import('../app/api/providers/[slug]/[episode]/route')).GET;
}

function call(GET: typeof import('../app/api/providers/[slug]/[episode]/route').GET, ip: string, headers: Record<string, string> = {}) {
  const request = new Request(`https://aninova.test/api/providers/hunter-hunter-2011/1`, {
    headers: { 'x-forwarded-for': ip, ...headers },
  });
  return GET(request, { params: Promise.resolve({ slug: 'hunter-hunter-2011', episode: '1' }) });
}

beforeEach(() => {
  h.getTitle.mockReset();
  h.maxEpisodeNumberDb.mockReset();
  h.resolveEpisodeSources.mockReset();
  h.getTitle.mockReturnValue(TITLE);
  h.maxEpisodeNumberDb.mockResolvedValue(148);
  h.resolveEpisodeSources.mockResolvedValue({ sources: [], sourcesUsed: [], fromCache: false });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/providers/[slug]/[episode]: per-IP rate limit (GB-03)', () => {
  it('пропускает 60 запросов в минуту и отвечает 429 на 61-й (JSON + Retry-After)', async () => {
    const GET = await freshGET();
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) statuses.push((await call(GET, '203.0.113.10')).status);
    expect(statuses.every((status) => status === 200)).toBe(true);

    const blocked = await call(GET, '203.0.113.10');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('content-type')).toContain('application/json');
    expect(blocked.headers.get('retry-after')).toBe('60');
    expect(await blocked.json()).toEqual({
      error: 'rate limited',
      message: 'Слишком много запросов к источникам, попробуйте через минуту.',
    });
    /* 429 отдан до каталога и резолвера: embed URL не вычислялся. */
    expect(h.getTitle).toHaveBeenCalledTimes(60);
    expect(h.resolveEpisodeSources).toHaveBeenCalledTimes(60);
  });

  it('бакет считается по IP: другой клиент не блокируется исчерпанным лимитом первого', async () => {
    const GET = await freshGET();
    for (let i = 0; i < 60; i++) await call(GET, '203.0.113.10');
    expect((await call(GET, '203.0.113.10')).status).toBe(429);
    expect((await call(GET, '203.0.113.11')).status).toBe(200);
  });

  it('подделанный первый элемент XFF не создаёт новый бакет (берётся доверенный последний IP)', async () => {
    const GET = await freshGET();
    for (let i = 0; i < 60; i++) {
      await call(GET, `spoofed-${i}, 203.0.113.20`);
    }
    const blocked = await call(GET, 'spoofed-again, 203.0.113.20');
    expect(blocked.status).toBe(429);
  });

  it('сервисная гидрация с верным x-backfill-token идёт в отдельный бакет (свыше 60 запросов проходят)', async () => {
    vi.stubEnv('BACKFILL_TOKEN', TOKEN);
    const GET = await freshGET();
    let blocked = 0;
    for (let i = 0; i < 70; i++) {
      if ((await call(GET, '203.0.113.30', { 'x-backfill-token': TOKEN })).status === 429) blocked++;
    }
    expect(blocked).toBe(0);
    /* Сервисный бакет не расходует публичный: обычный запрос с того же IP проходит. */
    expect((await call(GET, '203.0.113.30')).status).toBe(200);
  });

  it('неверный или пустой токен поблажки не даёт: 61-й запрос → 429', async () => {
    vi.stubEnv('BACKFILL_TOKEN', TOKEN);
    const GET = await freshGET();
    for (let i = 0; i < 60; i++) await call(GET, '203.0.113.40', { 'x-backfill-token': 'wrong-token' });
    const blocked = await call(GET, '203.0.113.40', { 'x-backfill-token': 'wrong-token' });
    expect(blocked.status).toBe(429);
  });

  it('BACKFILL_TOKEN не задан → заголовок игнорируется, действует публичный лимит 60/мин', async () => {
    vi.stubEnv('BACKFILL_TOKEN', '');
    const GET = await freshGET();
    for (let i = 0; i < 60; i++) await call(GET, '203.0.113.50', { 'x-backfill-token': 'anything' });
    expect((await call(GET, '203.0.113.50', { 'x-backfill-token': 'anything' })).status).toBe(429);
  });

  it('BACKFILL_RATE_LIMIT ограничивает и сервисный бакет (2 запроса → третий 429 + Retry-After 10)', async () => {
    vi.stubEnv('BACKFILL_TOKEN', TOKEN);
    vi.stubEnv('BACKFILL_RATE_LIMIT', '2');
    const GET = await freshGET();
    const first = await call(GET, '203.0.113.60', { 'x-backfill-token': TOKEN });
    const second = await call(GET, '203.0.113.60', { 'x-backfill-token': TOKEN });
    const third = await call(GET, '203.0.113.60', { 'x-backfill-token': TOKEN });
    expect([first.status, second.status, third.status]).toEqual([200, 200, 429]);
    expect(third.headers.get('retry-after')).toBe('10');
  });

  it('429 не зависит от валидности slug: лимит проверяется до поиска тайтла', async () => {
    const GET = await freshGET();
    for (let i = 0; i < 60; i++) await call(GET, '203.0.113.70');
    h.getTitle.mockReturnValue(undefined);
    const blocked = await call(GET, '203.0.113.70');
    expect(blocked.status).toBe(429);
    expect(h.getTitle).toHaveBeenCalledTimes(60);
  });
});
