import { describe, expect, it } from 'vitest';
import {
  EMBED_LOAD_TIMEOUT_MS,
  canRestorePosition,
  capturePlaybackPosition,
} from '../lib/player-shell';

describe('player-shell helpers (P3, GB-06/GB-07)', () => {
  it('restores position only when it is past the intro and not near the end', () => {
    expect(canRestorePosition(42, 1440)).toBe(true);
    expect(canRestorePosition(5, 1440)).toBe(false); // ровно 5 c — ещё «начало»
    expect(canRestorePosition(5.01, 1440)).toBe(true);
    expect(canRestorePosition(1430, 1440)).toBe(false); // до конца ровно 10 c
    expect(canRestorePosition(1429.9, 1440)).toBe(true);
    expect(canRestorePosition(1435, 1440)).toBe(false); // почти досмотрел
  });

  it('rejects non-finite or missing durations instead of seeking blindly', () => {
    expect(canRestorePosition(42, Number.NaN)).toBe(false); // метаданные ещё не пришли
    expect(canRestorePosition(Number.NaN, 1440)).toBe(false);
    expect(canRestorePosition(Number.POSITIVE_INFINITY, 1440)).toBe(false);
    expect(canRestorePosition(42, Number.POSITIVE_INFINITY)).toBe(false);
    expect(canRestorePosition(0, 0)).toBe(false);
    expect(canRestorePosition(-10, 1440)).toBe(false);
  });

  it('captures the current playback position defensively', () => {
    expect(capturePlaybackPosition(null)).toBe(0);
    expect(capturePlaybackPosition(undefined)).toBe(0);
    expect(capturePlaybackPosition({ currentTime: 42 })).toBe(42);
    expect(capturePlaybackPosition({ currentTime: 0 })).toBe(0);
    expect(capturePlaybackPosition({ currentTime: -3 })).toBe(0);
    expect(capturePlaybackPosition({ currentTime: Number.NaN })).toBe(0);
    expect(capturePlaybackPosition({ currentTime: Number.POSITIVE_INFINITY })).toBe(0);
  });

  it('uses a 15 second watchdog for embeds that never fire onLoad', () => {
    expect(EMBED_LOAD_TIMEOUT_MS).toBe(15_000);
  });
});
