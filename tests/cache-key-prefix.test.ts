import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEY_PREFIX,
  normalizeKeyPrefix,
  prefixedKey,
  resolveKeyPrefix,
} from '../lib/providers/cache-key-prefix.mjs';

describe('Redis key prefix (staging isolation)', () => {
  it('uses aninova:staging: as the safe default when UPSTASH_KEY_PREFIX is unset or blank', () => {
    expect(DEFAULT_KEY_PREFIX).toBe('aninova:staging:');
    expect(normalizeKeyPrefix(undefined)).toBe('aninova:staging:');
    expect(normalizeKeyPrefix(null)).toBe('aninova:staging:');
    expect(normalizeKeyPrefix('')).toBe('aninova:staging:');
    expect(normalizeKeyPrefix('   ')).toBe('aninova:staging:');
    expect(resolveKeyPrefix({})).toBe('aninova:staging:');
    expect(resolveKeyPrefix({ UPSTASH_KEY_PREFIX: '' })).toBe('aninova:staging:');
  });

  it('disables the prefix only for explicit none / dash', () => {
    expect(normalizeKeyPrefix('none')).toBe('');
    expect(normalizeKeyPrefix('NONE')).toBe('');
    expect(normalizeKeyPrefix(' - ')).toBe('');
    expect(resolveKeyPrefix({ UPSTASH_KEY_PREFIX: 'none' })).toBe('');
  });

  it('normalizes custom namespaces and always terminates them with a colon', () => {
    expect(normalizeKeyPrefix('aninova:staging:')).toBe('aninova:staging:');
    expect(normalizeKeyPrefix('aninova:prod')).toBe('aninova:prod:');
    expect(normalizeKeyPrefix('  tenant_1.cache-2  ')).toBe('tenant_1.cache-2:');
  });

  it('falls back to the staging namespace for unsafe values instead of writing unprefixed keys', () => {
    expect(normalizeKeyPrefix('aninova:*')).toBe('aninova:staging:');
    expect(normalizeKeyPrefix('aninova: prod:')).toBe('aninova:staging:');
    expect(normalizeKeyPrefix('aninova:staging:\n')).toBe('aninova:staging:');
  });

  it('prefixedKey joins prefix and key without altering keys when disabled', () => {
    expect(prefixedKey('ep:ep:series:1', 'aninova:staging:')).toBe('aninova:staging:ep:ep:series:1');
    expect(prefixedKey('catalog:search:v1:abc', 'aninova:staging:')).toBe('aninova:staging:catalog:search:v1:abc');
    expect(prefixedKey('ep:ep:series:1', '')).toBe('ep:ep:series:1');
  });
});
