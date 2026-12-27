import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EpisodeSource, ProviderContext, ResolveOutcome } from '../lib/providers/types';

/**
 * P3, GB-08: registry обязан учитывать circuit breaker — открытый контур провайдера
 * не опрашивается, временные сбои копятся, «not found» и успех контур сбрасывают.
 * Здесь circuitBreaker настоящий (не мок), поэтому cwd уводится во временный каталог:
 * модуль пишет .cache/circuit.json и .cache/provider-errors.jsonl относительно cwd.
 */

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  cvhDirectDiscovery: vi.fn(() => true),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  dbEpisodeSources: vi.fn(),
  kodik: vi.fn(),
  cvh: vi.fn(),
  aniboom: vi.fn(),
  synthesize: vi.fn(),
}));

vi.mock('@/lib/config/providers.config', () => ({
  getProvidersConfig: mocks.getConfig,
  cvhDirectDiscoveryEnabled: mocks.cvhDirectDiscovery,
}));

vi.mock('@/lib/providers/cache', () => ({
  cacheGet: mocks.cacheGet,
  cacheSet: mocks.cacheSet,
  cacheKey: (slug: string, episode: number) => `ep:${slug}:${episode}`,
  isDirectProviderSource: (source: EpisodeSource) =>
    source.providerId !== 'demo' &&
    !source.guessed &&
    !source.synthesized &&
    !/:s\d+$/.test(source.id),
}));

vi.mock('@/lib/providers/bridge', () => ({
  providerLabel: (provider: string) => provider,
  bridgeHealth: vi.fn(),
}));

vi.mock('@/lib/providers/providers/kodik', () => ({ resolveKodik: mocks.kodik }));
vi.mock('@/lib/providers/providers/cvh', () => ({ resolveCvh: mocks.cvh }));
vi.mock('@/lib/providers/providers/aniboom', () => ({ resolveAniboom: mocks.aniboom }));
vi.mock('@/lib/providers/cvh-direct', () => ({
  cvhTitleMatchesEmbed: async () => true,
  resolveCvhDirectSource: async () => null,
}));
vi.mock('@/lib/providers/demo', () => ({ demoSources: () => [], DEMO_SKIP: undefined }));
vi.mock('@/lib/providers/synthesize', () => ({ synthesizeEpisode: mocks.synthesize }));
vi.mock('@/lib/episode-sources', () => ({ dbEpisodeSources: mocks.dbEpisodeSources }));
vi.mock('@/lib/metrics', () => ({
  metrics: { cacheHit: 0, cacheMiss: 0, liveOk: 0, liveFail: 0, guess: 0, synth: 0, demo: 0 },
  metricLatency: vi.fn(),
  metricErrorBump: () => false,
  sendTgAlert: vi.fn(),
}));
vi.mock('@/lib/logger', () => ({ log: vi.fn() }));
vi.mock('@/lib/providers/registry-meta', () => ({
  providersWithAvailability: () => [],
  PROVIDERS: [],
  PROVIDER_IDS: [],
  demoStream: vi.fn(),
  INTRO_WINDOW: [8, 95],
}));

const origCwd = process.cwd();
const COOLDOWN = 5 * 60_000;
let dir = '';

const context: ProviderContext = {
  slug: 'test-anime',
  anilistId: 1,
  malId: 1,
  shikimoriId: 1,
  title: 'Test Anime',
  originalTitle: 'Test Anime',
  year: 2024,
  format: 'tv',
  episodesCount: 12,
  isAdult: false,
  episode: 1,
  totalEpisodes: 12,
};

const cvhFile: EpisodeSource = {
  id: 'cvh:file:1',
  label: 'CVH direct',
  providerId: 'cvh',
  providerName: 'CVH',
  kind: 'file',
  files: [{ quality: '720', url: 'https://cdn.example.test/cvh-1.mp4', type: 'mp4' }],
};
const aniboomEmbed: EpisodeSource = {
  id: 'aniboom:episode:1',
  label: 'AniBoom',
  providerId: 'aniboom',
  providerName: 'AniBoom',
  kind: 'embed',
  embedUrl: 'https://aniboom.example.test/episode/1',
};

const config = () => ({
  demo: { listed: false },
  kodik: { enabled: false, token: undefined, timeoutMs: 100 },
  aniboom: { enabled: false },
  bridges: {
    kodik: { url: '', urls: [], timeoutMs: 100 },
    multiplayer: { url: 'http://multiplayer-bridge', urls: ['http://multiplayer-bridge'], timeoutMs: 100 },
  },
  providerMode: 'merge' as const,
  unverifiedFallback: false,
  providerTimeoutMs: 100,
  cache: { enabled: true, write: true, ttlMs: 60_000, file: '.cache/test.json' },
});

/* liveOnly полностью отключает кэш/БД и негативные окна — каждый вызов идёт в резолверы. */
const live = { liveOnly: true };

/* Один сброс модулей на тест: registry и breaker должны быть одним экземпляром модуля,
   иначе состояние контура не будет видно резолверу. */
async function loadModules() {
  vi.resetModules();
  const [registry, breaker] = await Promise.all([
    import('../lib/providers/registry'),
    import('../lib/providers/circuitBreaker'),
  ]);
  return { resolveEpisodeSources: registry.resolveEpisodeSources, breaker };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  vi.clearAllMocks();
  dir = mkdtempSync(path.join(tmpdir(), 'aninova-registry-'));
  process.chdir(dir);
  mocks.getConfig.mockReturnValue(config());
  mocks.cacheGet.mockResolvedValue(null);
  mocks.cacheSet.mockResolvedValue(undefined);
  mocks.dbEpisodeSources.mockResolvedValue(null);
  mocks.cvh.mockResolvedValue({ sources: [cvhFile] } satisfies ResolveOutcome);
  mocks.aniboom.mockResolvedValue({ sources: [aniboomEmbed] } satisfies ResolveOutcome);
  mocks.kodik.mockResolvedValue({ sources: [] } satisfies ResolveOutcome);
  mocks.synthesize.mockResolvedValue(null);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await new Promise((resolve) => setTimeout(resolve, 30));
  process.chdir(origCwd);
  rmSync(dir, { recursive: true, force: true });
});

describe('provider registry ↔ circuit breaker (P3, GB-08)', () => {
  it('skips a provider whose circuit is open and still queries the others', async () => {
    const { resolveEpisodeSources, breaker } = await loadModules();
    for (let i = 0; i < 5; i++) breaker.recordFail('aniboom');
    expect(breaker.isOpen('aniboom')).toBe(true);

    const result = await resolveEpisodeSources(context, live);

    expect(mocks.aniboom).not.toHaveBeenCalled();
    expect(mocks.cvh).toHaveBeenCalledTimes(1);
    expect(result.sources.map((source) => source.providerId)).toEqual(['cvh']);
  });

  it('opens the circuit after 5 transient failures in a row and stops calling the provider', async () => {
    mocks.aniboom.mockResolvedValue({ sources: [], error: 'AniBoom upstream unavailable' });
    const { resolveEpisodeSources, breaker } = await loadModules();

    for (let call = 1; call <= 5; call++) {
      const result = await resolveEpisodeSources(context, live);
      expect(mocks.aniboom).toHaveBeenCalledTimes(call);
      expect(result.errors?.aniboom).toContain('AniBoom upstream unavailable');
    }
    expect(breaker.isOpen('aniboom')).toBe(true);

    await resolveEpisodeSources(context, live);
    expect(mocks.aniboom).toHaveBeenCalledTimes(5); // 6-й вызов — контур открыт
    expect(mocks.cvh).toHaveBeenCalledTimes(6);
  });

  it('treats an explicit "not found" as a healthy negative answer, not as a failure', async () => {
    mocks.aniboom.mockResolvedValue({ sources: [], error: 'AniBoom: title not found' });
    const { resolveEpisodeSources, breaker } = await loadModules();

    for (let call = 1; call <= 7; call++) {
      await resolveEpisodeSources(context, live);
      expect(mocks.aniboom).toHaveBeenCalledTimes(call);
      expect(breaker.isOpen('aniboom')).toBe(false);
      expect(breaker.circuitState().aniboom).toBeUndefined();
    }
  });

  it('a successful response resets accumulated transient failures', async () => {
    const { resolveEpisodeSources, breaker } = await loadModules();
    const failing = { sources: [], error: 'AniBoom timeout' } satisfies ResolveOutcome;

    mocks.aniboom.mockResolvedValue(failing);
    for (let i = 0; i < 4; i++) await resolveEpisodeSources(context, live);
    expect(breaker.circuitState().aniboom.fails).toBe(4);
    expect(breaker.isOpen('aniboom')).toBe(false);

    mocks.aniboom.mockResolvedValue({ sources: [aniboomEmbed] });
    const ok = await resolveEpisodeSources(context, live);
    expect(ok.sources.map((source) => source.providerId)).toContain('aniboom');
    expect(breaker.circuitState().aniboom).toBeUndefined();

    mocks.aniboom.mockResolvedValue(failing);
    for (let i = 0; i < 4; i++) await resolveEpisodeSources(context, live);
    expect(breaker.isOpen('aniboom')).toBe(false); // счётчик начался заново
    expect(breaker.circuitState().aniboom.fails).toBe(4);
  });

  it('probes a cooled-down provider again and closes the circuit on success', async () => {
    mocks.aniboom.mockResolvedValue({ sources: [], error: 'AniBoom timeout' });
    const { resolveEpisodeSources, breaker } = await loadModules();

    for (let i = 0; i < 5; i++) await resolveEpisodeSources(context, live);
    expect(mocks.aniboom).toHaveBeenCalledTimes(5);
    expect(breaker.isOpen('aniboom')).toBe(true);

    vi.setSystemTime(Date.now() + COOLDOWN + 1);
    mocks.aniboom.mockResolvedValue({ sources: [aniboomEmbed] });
    const recovered = await resolveEpisodeSources(context, live);
    expect(mocks.aniboom).toHaveBeenCalledTimes(6); // half-open проба
    expect(recovered.sources.map((source) => source.providerId)).toEqual(
      expect.arrayContaining(['cvh', 'aniboom']),
    );
    expect(breaker.isOpen('aniboom')).toBe(false);
    expect(breaker.circuitState().aniboom).toBeUndefined();

    await resolveEpisodeSources(context, live);
    expect(mocks.aniboom).toHaveBeenCalledTimes(7); // контур закрыт — провайдер снова опрашивается
  });

  it('re-opens the circuit when the half-open probe fails again', async () => {
    mocks.aniboom.mockResolvedValue({ sources: [], error: 'AniBoom timeout' });
    const { resolveEpisodeSources, breaker } = await loadModules();

    for (let i = 0; i < 5; i++) await resolveEpisodeSources(context, live);
    vi.setSystemTime(Date.now() + COOLDOWN + 1);
    await resolveEpisodeSources(context, live); // проба падает
    expect(mocks.aniboom).toHaveBeenCalledTimes(6);
    expect(breaker.isOpen('aniboom')).toBe(true);

    await resolveEpisodeSources(context, live);
    expect(mocks.aniboom).toHaveBeenCalledTimes(6); // снова остывает, без лишних вызовов
  });

  it('does not query any provider while all circuits are open; the result stays empty', async () => {
    const { resolveEpisodeSources, breaker } = await loadModules();
    for (const id of ['cvh', 'aniboom']) {
      for (let i = 0; i < 5; i++) breaker.recordFail(id);
    }

    const result = await resolveEpisodeSources(context, { liveOnly: false });

    expect(mocks.cvh).not.toHaveBeenCalled();
    expect(mocks.aniboom).not.toHaveBeenCalled();
    expect(result.sources).toEqual([]);
  });
});
