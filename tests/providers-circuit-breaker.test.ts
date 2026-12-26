import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * P3, GB-08: circuit breaker провайдеров (lib/providers/circuitBreaker.ts).
 * Модуль хранит состояние в .cache/circuit.json относительно cwd, поэтому тест
 * уводит cwd во временный каталог и работает с чистой копией модуля.
 */

const origCwd = process.cwd();
const START = new Date('2026-01-01T00:00:00Z').getTime();
const COOLDOWN = 5 * 60_000;
let dir = '';

async function loadBreaker() {
  vi.resetModules();
  return import('../lib/providers/circuitBreaker');
}

/* persist() — fire-and-forget fs.promises: даём записи завершиться до удаления каталога. */
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 30));
};

beforeEach(() => {
  /* Подменяем только Date: fs.promises-запись persist() и settle() должны работать на реальных таймерах. */
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  dir = mkdtempSync(path.join(tmpdir(), 'aninova-circuit-'));
  process.chdir(dir);
});

afterEach(async () => {
  vi.useRealTimers();
  await settle();
  process.chdir(origCwd);
  rmSync(dir, { recursive: true, force: true });
});

describe('circuitBreaker (P3, GB-08)', () => {
  it('stays closed before the failure threshold and opens on the 5th consecutive failure', async () => {
    const breaker = await loadBreaker();
    for (let i = 0; i < 4; i++) breaker.recordFail('kodik');
    expect(breaker.isOpen('kodik')).toBe(false);
    expect(breaker.circuitState().kodik.fails).toBe(4);

    breaker.recordFail('kodik');
    expect(breaker.isOpen('kodik')).toBe(true);
    expect(breaker.circuitState().kodik.openedAt).toBe(START);
    expect(breaker.circuitState().kodik.fails).toBe(0);
    expect(breaker.isOpen('cvh')).toBe(false); // контуры независимы
  });

  it('recordOk resets accumulated transient failures', async () => {
    const breaker = await loadBreaker();
    for (let i = 0; i < 4; i++) breaker.recordFail('aniboom');
    breaker.recordOk('aniboom');
    expect(breaker.circuitState().aniboom).toBeUndefined();

    for (let i = 0; i < 4; i++) breaker.recordFail('aniboom');
    expect(breaker.isOpen('aniboom')).toBe(false);
  });

  it('keeps the circuit open for the whole cooldown window', async () => {
    const breaker = await loadBreaker();
    for (let i = 0; i < 5; i++) breaker.recordFail('cvh');
    vi.setSystemTime(START + COOLDOWN);
    expect(breaker.isOpen('cvh')).toBe(true); // ровно 5 минут — ещё остывает
    vi.setSystemTime(START + COOLDOWN + 1);
    expect(breaker.isOpen('cvh')).toBe(false); // half-open: один пробный запрос
    const state = breaker.circuitState().cvh;
    expect(state.openedAt).toBe(0);
    expect(state.halfOpen).toBe(true);
  });

  it('closes the circuit when the half-open probe succeeds', async () => {
    const breaker = await loadBreaker();
    for (let i = 0; i < 5; i++) breaker.recordFail('cvh');
    vi.setSystemTime(START + COOLDOWN + 1);
    expect(breaker.isOpen('cvh')).toBe(false);

    breaker.recordOk('cvh');
    expect(breaker.isOpen('cvh')).toBe(false);
    expect(breaker.circuitState().cvh).toBeUndefined();
  });

  it('re-opens the circuit immediately when the half-open probe fails', async () => {
    const breaker = await loadBreaker();
    for (let i = 0; i < 5; i++) breaker.recordFail('aniboom');
    const probeAt = START + COOLDOWN + 1;
    vi.setSystemTime(probeAt);
    expect(breaker.isOpen('aniboom')).toBe(false); // проба разрешена

    breaker.recordFail('aniboom'); // проба не удалась
    expect(breaker.isOpen('aniboom')).toBe(true);
    expect(breaker.circuitState().aniboom.openedAt).toBe(probeAt);
    expect(breaker.circuitState().aniboom.halfOpen).toBe(false);

    vi.setSystemTime(probeAt + COOLDOWN + 1);
    expect(breaker.isOpen('aniboom')).toBe(false); // следующее окно — снова проба
  });

  it('persists the opened circuit to .cache/circuit.json', async () => {
    const breaker = await loadBreaker();
    for (let i = 0; i < 5; i++) breaker.recordFail('kodik');
    await settle();
    const file = path.join(dir, '.cache', 'circuit.json');
    expect(existsSync(file)).toBe(true);
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { openedAt: number; fails: number }>;
    expect(persisted.kodik.openedAt).toBe(START);
    expect(persisted.kodik.fails).toBe(0);
  });
});
