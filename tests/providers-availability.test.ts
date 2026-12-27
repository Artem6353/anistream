import { afterEach, describe, expect, it, vi } from 'vitest';
import { cvhDirectDiscoveryEnabled } from '../lib/config/providers.config';
import { providersWithAvailability } from '../lib/providers/registry-meta';

/**
 * P3, GB-09: UI/health (providersWithAvailability) и резолвер (registry) должны
 * одинаково отвечать на вопрос «доступен ли CVH». Раньше метаданные требовали
 * multiplayer bridge, а registry включал прямой поиск CVH по Shikimori id без моста.
 */

function stubEnv(overrides: Record<string, string> = {}) {
  const base: Record<string, string> = {
    VERCEL: '1', // без моста по умолчанию: bridge-URL не подставляются из localhost-дефолтов
    KODIK_BRIDGE_URL: '',
    KODIK_BRIDGE_PORT: '',
    KODIK_BRIDGE_URLS: '',
    KODIK_ENABLED: '',
    KODIK_TOKEN: '',
    MULTIPLAYER_BRIDGE_URL: '',
    MULTIPLAYER_BRIDGE_PORT: '',
    MULTIPLAYER_BRIDGE_URLS: '',
    DEMO_PROVIDER_ENABLED: '0',
    DEMO_ENABLED: '0',
    CVH_DIRECT_DISCOVERY: '',
  };
  for (const [key, value] of Object.entries({ ...base, ...overrides })) vi.stubEnv(key, value);
}

const available = () =>
  Object.fromEntries(providersWithAvailability().map((provider) => [provider.id, provider.available]));

afterEach(() => vi.unstubAllEnvs());

describe('cvhDirectDiscoveryEnabled (P3, GB-09)', () => {
  it('is on by default and disabled only by an explicit CVH_DIRECT_DISCOVERY=0', () => {
    expect(cvhDirectDiscoveryEnabled({})).toBe(true);
    expect(cvhDirectDiscoveryEnabled({ CVH_DIRECT_DISCOVERY: '' })).toBe(true);
    expect(cvhDirectDiscoveryEnabled({ CVH_DIRECT_DISCOVERY: '1' })).toBe(true);
    expect(cvhDirectDiscoveryEnabled({ CVH_DIRECT_DISCOVERY: '0' })).toBe(false);
    expect(cvhDirectDiscoveryEnabled({ CVH_DIRECT_DISCOVERY: ' 0 ' })).toBe(false);
  });
});

describe('providersWithAvailability: CVH matches the resolver (P3, GB-09)', () => {
  it('reports CVH as available without a bridge while direct discovery is enabled', () => {
    stubEnv();
    const map = available();
    expect(map.cvh).toBe(true);
    expect(map.aniboom).toBe(false); // AniBoom без bridge не резолвится
    expect(map.kodik).toBe(false);
    expect(map.demo).toBeUndefined(); // демо выключено
  });

  it('reports CVH as unavailable without a bridge when direct discovery is turned off', () => {
    stubEnv({ CVH_DIRECT_DISCOVERY: '0' });
    const map = available();
    expect(map.cvh).toBe(false);
    expect(map.aniboom).toBe(false);
  });

  it('keeps bridge-backed CVH and AniBoom available regardless of the direct flag', () => {
    stubEnv({ MULTIPLAYER_BRIDGE_URL: 'https://bridge.example.test', CVH_DIRECT_DISCOVERY: '0' });
    const map = available();
    expect(map.cvh).toBe(true);
    expect(map.aniboom).toBe(true);
  });

  it('lists demo only when explicitly enabled', () => {
    stubEnv({ DEMO_PROVIDER_ENABLED: '1' });
    expect(available().demo).toBe(true);
  });
});
