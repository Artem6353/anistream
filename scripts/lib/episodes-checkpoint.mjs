/*
 * Версионированный чекпоинт sync-episodes.
 *
 * Инварианты:
 *   • файл принадлежит ровно одному mode (ongoing/full) и одному логическому циклу;
 *   • done пополняется только после успешной записи пачки и только для тайтлов,
 *     у которых не было ошибки провайдера/сети;
 *   • битый или несовместимый файл — это ошибка, а не повод молча начать заново;
 *   • старый формат (без version) не используется: в нём нет mode/cycle, поэтому
 *     нельзя доказать, чей это прогресс. Он остаётся на диске, но не читается.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const CHECKPOINT_VERSION = 2;
const MAX_DONE = 20_000;
const MAX_FAILED = 1_000;

const isId = (value) => Number.isSafeInteger(value) && value > 0;

export function emptyCheckpoint({ mode, cycle, now = Date.now() } = {}) {
  if (!mode) throw new Error('checkpoint mode is required');
  if (!cycle) throw new Error('checkpoint cycle is required');
  const iso = new Date(now).toISOString();
  return {
    version: CHECKPOINT_VERSION,
    mode,
    cycle,
    createdAt: iso,
    updatedAt: iso,
    done: [],
    failed: [],
  };
}

export function normalizeCheckpoint(value, { mode, cycle, now = Date.now() } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('checkpoint must be a JSON object');
  }
  if (value.version !== CHECKPOINT_VERSION) {
    throw new Error('unsupported checkpoint version: ' + String(value.version));
  }
  if (typeof value.mode !== 'string' || typeof value.cycle !== 'string') {
    throw new Error('checkpoint mode/cycle must be strings');
  }
  if (!Array.isArray(value.done)) throw new Error('checkpoint done must be an array');
  const done = [...new Set(value.done.filter(isId))];
  const failed = Array.isArray(value.failed)
    ? value.failed
        .filter((item) => item && isId(item.id))
        .slice(-MAX_FAILED)
        .map((item) => ({
          id: item.id,
          reason: String(item.reason ?? 'unknown').slice(0, 300),
          at: typeof item.at === 'string' ? item.at : new Date(now).toISOString(),
        }))
    : [];
  return {
    version: CHECKPOINT_VERSION,
    mode,
    cycle,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    done: done.slice(-MAX_DONE),
    failed,
  };
}

export function readCheckpointFile(file, { mode, cycle, now = Date.now() } = {}) {
  if (!existsSync(file)) {
    return {
      checkpoint: emptyCheckpoint({ mode, cycle, now }),
      state: 'new',
      legacyDetected: false,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('checkpoint ' + file + ' is not valid JSON; refusing to continue: ' + (error instanceof Error ? error.message : String(error)));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.version) {
    /* Старый формат: {done:[...], at}. В нём нет mode/cycle, поэтому нельзя
       доказать, что это прогресс текущего цикла. Явно игнорируем. */
    return {
      checkpoint: emptyCheckpoint({ mode, cycle, now }),
      state: 'legacy-ignored',
      legacyDetected: true,
      legacyDone: Array.isArray(parsed?.done) ? parsed.done.length : 0,
    };
  }
  if (parsed.version > CHECKPOINT_VERSION) {
    throw new Error('checkpoint ' + file + ' has newer version ' + parsed.version + '; update the worker');
  }
  if (parsed.version < CHECKPOINT_VERSION) {
    return {
      checkpoint: emptyCheckpoint({ mode, cycle, now }),
      state: 'legacy-ignored',
      legacyDetected: true,
      legacyDone: Array.isArray(parsed.done) ? parsed.done.length : 0,
    };
  }
  /* v2 без mode/cycle/done — повреждённый файл, а не чужой цикл: нельзя
     молча начинать заново и терять прогресс. */
  if (typeof parsed.mode !== 'string' || typeof parsed.cycle !== 'string' || !Array.isArray(parsed.done)) {
    throw new Error('checkpoint ' + file + ' has invalid v2 shape; refusing to continue');
  }
  /* normalizeCheckpoint намеренно получает mode/cycle текущего запуска: если файл
     от другого mode/цикла, он не должен подмешивать done. */
  const sameCycle = parsed.mode === mode && parsed.cycle === cycle;
  if (!sameCycle) {
    return {
      checkpoint: emptyCheckpoint({ mode, cycle, now }),
      state: 'cycle-reset',
      legacyDetected: false,
      previous: { mode: parsed.mode, cycle: parsed.cycle },
    };
  }
  return {
    checkpoint: normalizeCheckpoint(parsed, { mode, cycle, now }),
    state: 'resumed',
    legacyDetected: false,
  };
}

export function saveCheckpointFile(file, checkpoint, { now = Date.now(), dryRun = false } = {}) {
  if (dryRun) return checkpoint;
  if (!checkpoint || checkpoint.version !== CHECKPOINT_VERSION) {
    throw new Error('refusing to save a non-v2 checkpoint');
  }
  const normalized = normalizeCheckpoint(checkpoint, { mode: checkpoint.mode, cycle: checkpoint.cycle, now });
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(normalized));
  renameSync(tmp, file);
  return normalized;
}

export function markDone(checkpoint, id, now = Date.now()) {
  if (!isId(id)) return checkpoint;
  if (!checkpoint.done.includes(id)) checkpoint.done.push(id);
  checkpoint.done = checkpoint.done.slice(-MAX_DONE);
  checkpoint.failed = (checkpoint.failed ?? []).filter((item) => item.id !== id);
  checkpoint.updatedAt = new Date(now).toISOString();
  return checkpoint;
}

export function markFailed(checkpoint, id, reason, now = Date.now()) {
  if (!isId(id)) return checkpoint;
  const at = new Date(now).toISOString();
  checkpoint.done = (checkpoint.done ?? []).filter((item) => item !== id);
  checkpoint.failed = (checkpoint.failed ?? []).filter((item) => item.id !== id);
  checkpoint.failed.push({ id, reason: String(reason ?? 'unknown').slice(0, 300), at });
  checkpoint.failed = checkpoint.failed.slice(-MAX_FAILED);
  checkpoint.updatedAt = at;
  return checkpoint;
}
