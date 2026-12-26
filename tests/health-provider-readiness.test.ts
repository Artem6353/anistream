import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  allTitles: vi.fn(),
  providersWithAvailability: vi.fn(),
  getProvidersConfig: vi.fn(),
  kvEnabled: vi.fn(),
  kvPing: vi.fn(),
  kvKeyPrefix: vi.fn(),
  bridgeHealth: vi.fn(),
}));

vi.mock('@/lib/catalog', () => ({
  allTitles: mocks.allTitles,
  /* Аудит 2026-10 (ТЗ 2.1): /api/health показывает, откуда прочитан каталог. */
  catalogSourceInfo: () => ({ source: 'file', configured: 'file', count: mocks.allTitles().length }),
}));

vi.mock('@/lib/providers/registry-meta', () => ({
  providersWithAvailability: mocks.providersWithAvailability,
}));

vi.mock('@/lib/config/providers.config', () => ({
  getProvidersConfig: mocks.getProvidersConfig,
}));

vi.mock('@/lib/providers/cache-kv', () => ({
  kvEnabled: mocks.kvEnabled,
  kvPing: mocks.kvPing,
  kvKeyPrefix: mocks.kvKeyPrefix,
}));

vi.mock('@/lib/providers/bridge', () => ({
  bridgeHealth: mocks.bridgeHealth,
}));

import { GET } from '../app/api/health/route';

describe('provider configuration in health endpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.allTitles.mockReturnValue(Array.from({ length: 42 }, (_, i) => ({ slug: `title-${i}` })));
    mocks.providersWithAvailability.mockReturnValue([
      { id: 'demo', label: 'AniNova Demo', available: true },
      { id: 'kodik', label: 'Kodik', available: false },
      { id: 'cvh', label: 'CVH (AnimeGo)', available: false },
      { id: 'aniboom', label: 'AniBoom', available: false },
    ]);
    mocks.getProvidersConfig.mockReturnValue({
      cache: { enabled: true, write: true },
      bridges: {
        kodik: { url: '', timeoutMs: 6000 },
        multiplayer: { url: '', timeoutMs: 6000 },
      },
    });
    mocks.kvEnabled.mockReturnValue(false);
    mocks.kvPing.mockResolvedValue(true);
    mocks.kvKeyPrefix.mockReturnValue('aninova:staging:');
    mocks.bridgeHealth.mockResolvedValue({ ok: true });
  });

  it('reports which providers are configured without exposing URLs or credentials', async () => {
    const response = await GET(new Request("http://localhost/api/health"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.titles).toBe(42);
    expect(body.providerCache).toEqual({
      enabled: true,
      writesEnabled: true,
      backend: 'file',
      episodeCacheFormatVersion: 1,
      keyPrefix: 'aninova:staging:',
      reachable: null,
    });
    expect(body.configuredProviders).toEqual([
      { id: 'demo', configured: true },
      { id: 'kodik', configured: false },
      { id: 'cvh', configured: false },
      { id: 'aniboom', configured: false },
    ]);
    expect(body.bridges).toEqual({
      kodik: { configured: false, reachable: null },
      multiplayer: { configured: false, reachable: null },
    });

    const serialized = JSON.stringify(body.configuredProviders);
    expect(serialized).not.toContain('https://');
    expect(serialized).not.toContain('token');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('reports the configured cache backend without exposing Redis credentials', async () => {
    mocks.kvEnabled.mockReturnValue(true);

    const response = await GET(new Request("http://localhost/api/health"));
    const body = await response.json();

    expect(body.providerCache).toEqual({
      enabled: true,
      writesEnabled: true,
      backend: 'upstash',
      episodeCacheFormatVersion: 1,
      keyPrefix: 'aninova:staging:',
      reachable: true,
    });
    expect(JSON.stringify(body.providerCache)).not.toContain('token');
    expect(JSON.stringify(body.providerCache)).not.toContain('https://');
  });

  it('reports disabled cache distinctly from filesystem fallback', async () => {
    mocks.getProvidersConfig.mockReturnValue({
      cache: { enabled: false, write: false },
      bridges: {
        kodik: { url: '', timeoutMs: 6000 },
        multiplayer: { url: '', timeoutMs: 6000 },
      },
    });

    const response = await GET(new Request("http://localhost/api/health"));
    const body = await response.json();

    expect(body.providerCache).toEqual({
      enabled: false,
      writesEnabled: false,
      backend: 'disabled',
      episodeCacheFormatVersion: 1,
      keyPrefix: 'aninova:staging:',
      reachable: null,
    });
  });

  it('reports configured bridges as unreachable without exposing their URLs', async () => {
    mocks.getProvidersConfig.mockReturnValue({
      cache: { enabled: true, write: true },
      bridges: {
        kodik: { url: 'https://bridge.example', timeoutMs: 3000 },
        multiplayer: { url: '', timeoutMs: 3000 },
      },
    });
    mocks.bridgeHealth.mockResolvedValue({ ok: false, reason: 'bridge offline' });

    const response = await GET(new Request("http://localhost/api/health"));
    const body = await response.json();

    expect(body.bridges).toEqual({
      kodik: { configured: true, reachable: false },
      multiplayer: { configured: false, reachable: null },
    });
    expect(JSON.stringify(body.bridges)).not.toContain('https://');
  });

  it('reports an unreachable configured Redis backend without crashing health checks', async () => {
    mocks.kvEnabled.mockReturnValue(true);
    mocks.kvPing.mockResolvedValue(false);

    const response = await GET(new Request("http://localhost/api/health"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.providerCache).toEqual({
      enabled: true,
      writesEnabled: true,
      backend: 'upstash',
      episodeCacheFormatVersion: 1,
      keyPrefix: 'aninova:staging:',
      reachable: false,
    });
  });

  it('warns when the catalog is truncated below the expected 7900 titles', async () => {
    mocks.allTitles.mockReturnValue(Array.from({ length: 1000 }, (_, i) => ({ slug: `title-${i}` })));

    const response = await GET(new Request('http://localhost/api/health'));
    const body = await response.json();

    expect(body.catalogHealthy).toBe(false);
    expect(body.catalog.expectedMin).toBe(7900);
    expect(body.warnings).toEqual(['каталог неполный: 1000 тайтлов, ожидается минимум 7900']);
  });

  it('does not warn when the catalog is complete', async () => {
    mocks.allTitles.mockReturnValue(Array.from({ length: 8033 }, (_, i) => ({ slug: `title-${i}` })));

    const response = await GET(new Request('http://localhost/api/health'));
    const body = await response.json();

    expect(body.catalogHealthy).toBe(true);
    expect(body.catalog.expectedMin).toBe(7900);
    expect(body.warnings).toEqual([]);
  });

  it('keeps site health separate from provider configuration readiness', async () => {
    mocks.providersWithAvailability.mockReturnValue([
      { id: 'demo', label: 'AniNova Demo', available: true },
      { id: 'kodik', label: 'Kodik', available: false },
      { id: 'cvh', label: 'CVH (AnimeGo)', available: false },
      { id: 'aniboom', label: 'AniBoom', available: false },
    ]);

    const response = await GET(new Request("http://localhost/api/health"));
    const body = await response.json();

    expect(body.ok).toBe(true);
    expect(body.configuredProviders.filter((provider: { id: string; configured: boolean }) =>
      provider.id !== 'demo' && provider.configured,
    )).toEqual([]);
  });
});
