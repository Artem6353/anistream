import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Command = unknown[];

let commands: Command[] = [];
let reply: (command: Command) => unknown = () => 'OK';

function stubUpstashFetch() {
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const command = JSON.parse(String(init?.body ?? '[]')) as Command;
    commands.push(command);
    return new Response(JSON.stringify({ result: reply(command) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

async function loadCacheKv(env: Record<string, string | undefined>) {
  vi.resetModules();
  const keys = ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'UPSTASH_KEY_PREFIX'];
  for (const key of keys) {
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return import('../lib/providers/cache-kv');
}

const baseEnv = {
  UPSTASH_REDIS_REST_URL: 'https://upstash.example',
  UPSTASH_REDIS_REST_TOKEN: 'test-token',
};

beforeEach(() => {
  commands = [];
  reply = () => 'OK';
  stubUpstashFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.UPSTASH_KEY_PREFIX;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

describe('cache-kv: staging key space aninova:staging:*', () => {
  it('prefixes GET / MGET / SET / DEL with aninova:staging: by default', async () => {
    reply = (command) => {
      if (command[0] === 'GET') return 'value';
      if (command[0] === 'MGET') return ['a', null];
      return 'OK';
    };
    const kv = await loadCacheKv(baseEnv);

    expect(kv.kvKeyPrefix()).toBe('aninova:staging:');
    expect(kv.kvPrefixedKey('ep:ep:series:1')).toBe('aninova:staging:ep:ep:series:1');
    expect(await kv.kvGet('ep:ep:series:1')).toBe('value');
    expect(await kv.kvMget(['ep:ep:series:1', 'epidx:series'])).toEqual(['a', null]);
    await kv.kvSet('ep:ep:series:1', 'payload', 60);
    await kv.kvDel('epidx:series');

    expect(commands).toEqual([
      ['GET', 'aninova:staging:ep:ep:series:1'],
      ['MGET', 'aninova:staging:ep:ep:series:1', 'aninova:staging:epidx:series'],
      ['SET', 'aninova:staging:ep:ep:series:1', 'payload', 'EX', 60],
      ['DEL', 'aninova:staging:epidx:series'],
    ]);
  });

  it('keeps legacy unprefixed keys when UPSTASH_KEY_PREFIX=none (explicit production opt-out)', async () => {
    const kv = await loadCacheKv({ ...baseEnv, UPSTASH_KEY_PREFIX: 'none' });

    expect(kv.kvKeyPrefix()).toBe('');
    await kv.kvSet('catalog:search:v1:abc', 'x', 30);
    await kv.kvDel('catalog:search:v1:abc');
    expect(commands).toEqual([
      ['SET', 'catalog:search:v1:abc', 'x', 'EX', 30],
      ['DEL', 'catalog:search:v1:abc'],
    ]);
  });

  it('supports a custom namespace such as aninova:prod:', async () => {
    const kv = await loadCacheKv({ ...baseEnv, UPSTASH_KEY_PREFIX: 'aninova:prod' });

    expect(kv.kvKeyPrefix()).toBe('aninova:prod:');
    await kv.kvSet('catalog:page:v1:abc', 'x', 30);
    expect(commands).toEqual([['SET', 'aninova:prod:catalog:page:v1:abc', 'x', 'EX', 30]]);
  });

  it('never sends global commands: PING has no key and kvSet always carries EX ttl', async () => {
    reply = (command) => (command[0] === 'PING' ? 'PONG' : 'OK');
    const kv = await loadCacheKv(baseEnv);

    expect(await kv.kvPing()).toBe(true);
    await kv.kvSet('k', 'v', 0);
    await kv.kvSet('k', 'v', Number.NaN);

    expect(commands[0]).toEqual(['PING']);
    expect(commands[1]).toEqual(['SET', 'aninova:staging:k', 'v', 'EX', 86_400]);
    expect(commands[2]).toEqual(['SET', 'aninova:staging:k', 'v', 'EX', 86_400]);
    for (const command of commands) {
      const name = String(command[0]).toUpperCase();
      expect(['PING', 'SET']).toContain(name);
      expect(['KEYS', 'FLUSHALL', 'FLUSHDB', 'SCAN']).not.toContain(name);
    }
  });
});
