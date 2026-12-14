/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { createRateLimiter, parseRetryAfter, retryDelayMs, retryRequest } from '../scripts/lib/rate-limit.mjs';

const delay: any = retryDelayMs;

describe('shared API rate limiting', () => {
  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter('2026-11-28T07:00:05Z', Date.parse('2026-11-28T07:00:00Z'))).toBe(5000);
    expect(parseRetryAfter('nonsense')).toBeNull();
  });

  it('backs off exponentially with bounded jitter', () => {
    expect(delay({ attempt: 0, baseMs: 1000, jitter: 0, random: () => 0 })).toBe(1000);
    expect(delay({ attempt: 3, baseMs: 1000, maxMs: 4000, jitter: 0, random: () => 0 })).toBe(4000);
    expect(delay({ attempt: 0, retryAfter: '7', jitter: 0, random: () => 0 })).toBe(7000);
    expect(delay({ attempt: 0, retryAfter: '120', maxMs: 60_000, jitter: 0, random: () => 0 })).toBe(120_000);
  });

  it('enforces a shared interval across concurrent callers', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const limiter = createRateLimiter({
      minIntervalMs: 1000,
      now: () => now,
      sleep: async (ms: number) => { sleeps.push(ms); now += ms; },
    });
    await limiter.acquire();
    now += 250;
    await limiter.acquire();
    expect(sleeps).toEqual([750]);
    expect(limiter.used).toBe(2);
  });

  it('stops at the configured request cap', async () => {
    const limiter = createRateLimiter({ maxRequests: 1, now: () => 0 });
    await limiter.acquire();
    await expect(limiter.acquire()).rejects.toThrow(/request cap/);
  });

  it('retries 429 and 5xx with backoff and returns the eventual response', async () => {
    let now = 0;
    let calls = 0;
    const waits: number[] = [];
    const response = await retryRequest(async () => {
      calls++;
      return calls < 3
        ? { status: 429, headers: { get: () => '1' } }
        : { status: 200, headers: { get: () => null } };
    }, {
      maxAttempts: 4,
      jitter: 0,
      random: () => 0,
      now: () => now,
      sleep: async (ms: number) => { waits.push(ms); now += ms; },
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(3);
    expect(waits).toEqual([1000, 1000]);
  });

  it('does not sleep past the automation deadline for a long Retry-After', async () => {
    const sleeps: number[] = [];
    let now = 0;
    await expect(retryRequest(async () => ({ status: 429, headers: { get: () => '100' } }), {
      maxAttempts: 2,
      deadlineMs: 50_000,
      now: () => now,
      sleep: async (ms: number) => { sleeps.push(ms); now += ms; },
    })).rejects.toThrow(/deadline/);
    expect(sleeps).toEqual([]);
  });

  it('never retries forever and surfaces the last transport error', async () => {
    let calls = 0;
    await expect(retryRequest(async () => { calls++; throw new Error('network'); }, {
      maxAttempts: 2,
      jitter: 0,
      random: () => 0,
      sleep: async () => {},
    })).rejects.toThrow('network');
    expect(calls).toBe(2);
  });
});
