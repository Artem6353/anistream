import { describe, expect, it } from 'vitest';
import { formatYear, titleWithYear } from '@/lib/text';

describe('formatYear', () => {
  it('returns the year for normal values', () => {
    expect(formatYear(2024)).toBe('2024');
    expect(formatYear(1999)).toBe('1999');
  });

  it('treats 0 as unknown year (empty string, not "0")', () => {
    expect(formatYear(0)).toBe('');
  });

  it('returns empty string for null, undefined, negative and NaN', () => {
    expect(formatYear(null)).toBe('');
    expect(formatYear(undefined)).toBe('');
    expect(formatYear(-1)).toBe('');
    expect(formatYear(Number.NaN)).toBe('');
    expect(formatYear(Number.POSITIVE_INFINITY)).toBe('');
  });

  it('accepts numeric strings and truncates fractions', () => {
    expect(formatYear('2021')).toBe('2021');
    expect(formatYear('0')).toBe('');
    expect(formatYear('')).toBe('');
    expect(formatYear('abc')).toBe('');
    expect(formatYear(2024.7)).toBe('2024');
  });
});

describe('titleWithYear', () => {
  it('omits unknown year 0', () => {
    expect(titleWithYear('Ван-Пис', 0)).toBe('Ван-Пис');
    expect(titleWithYear('Ван-Пис', 2024)).toBe('Ван-Пис (2024)');
  });
});
