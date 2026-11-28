/* Дельта каталога для sync-titles-db: без повторной загрузки всех 8k строк. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const IMPORT_CHECKPOINT_VERSION = 1;
const IGNORED_KEYS = new Set(['updated_at']);

export function canonical(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonical);
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
  return out;
}

export function stableStringify(value) {
  return JSON.stringify(canonical(value));
}

export function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function recordFingerprint(row, sides = {}) {
  const clean = {};
  for (const key of Object.keys(row ?? {})) {
    if (!IGNORED_KEYS.has(key) && !key.startsWith('_')) clean[key] = row[key];
  }
  return sha256(stableStringify({ row: clean, relations: sides.relations ?? [], characters: sides.characters ?? [] }));
}

export function sourceFingerprint(titles) {
  return sha256(stableStringify(titles));
}

export function diffRows(incoming, existing, applied = {}) {
  const byId = new Map((existing ?? []).map((row) => [Number(row.id), row]));
  const next = [];
  const changed = [];
  const unchanged = [];
  const seen = new Set();
  for (const row of incoming) {
    const id = Number(row.id);
    seen.add(id);
    const before = byId.get(id);
    if (!before) {
      next.push(row);
      continue;
    }
    const beforeFp = applied[id] ?? recordFingerprint(before);
    const afterFp = recordFingerprint(row, row._sides);
    if (beforeFp === afterFp) unchanged.push(row);
    else changed.push(row);
  }
  const removed = [...byId.keys()].filter((id) => !seen.has(id));
  return { newRows: next, changedRows: changed, unchangedRows: unchanged, removedIds: removed };
}

export function planBatches(rows, size = 250) {
  if (!Number.isInteger(size) || size < 1) throw new Error('batch size must be positive');
  const batches = [];
  for (let i = 0; i < rows.length; i += size) batches.push(rows.slice(i, i + size));
  return batches;
}

export function newCheckpoint(sourceSha, now = Date.now()) {
  return { version: IMPORT_CHECKPOINT_VERSION, sourceSha, updatedAt: new Date(now).toISOString(), complete: false, applied: {}, stats: {} };
}

export function readImportCheckpoint(file, { sourceSha, now = Date.now() } = {}) {
  if (!existsSync(file)) return { checkpoint: newCheckpoint(sourceSha, now), state: 'new' };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('checkpoint ' + file + ' is not valid JSON: ' + (error instanceof Error ? error.message : String(error)));
  }
  if (parsed && parsed.version !== undefined && (!Number.isInteger(parsed.version) || parsed.version < 1)) {
    throw new Error('import checkpoint has invalid version: ' + String(parsed.version));
  }
  if (parsed && typeof parsed.version === 'number' && parsed.version > IMPORT_CHECKPOINT_VERSION) {
    throw new Error('import checkpoint has newer version ' + parsed.version + '; update the worker');
  }
  if (!parsed || parsed.version !== IMPORT_CHECKPOINT_VERSION || !parsed.applied || typeof parsed.applied !== 'object' || Array.isArray(parsed.applied)) {
    return { checkpoint: newCheckpoint(sourceSha, now), state: 'legacy-ignored' };
  }
  if (parsed.sourceSha !== sourceSha) {
    /* Источник изменился, но per-row fingerprint остаётся валидным: сбрасывать
       applied нельзя, иначе одно добавленное название перезаписывает все 8k строк.
       complete снимаем — новые/изменённые строки должны попасть в delta. */
    return {
      checkpoint: {
        version: IMPORT_CHECKPOINT_VERSION,
        sourceSha,
        updatedAt: new Date(now).toISOString(),
        complete: false,
        applied: parsed.applied && typeof parsed.applied === 'object' ? parsed.applied : {},
        stats: parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : {},
      },
      state: 'source-changed',
    };
  }
  return {
    checkpoint: {
      version: IMPORT_CHECKPOINT_VERSION,
      sourceSha,
      updatedAt: new Date(now).toISOString(),
      complete: Boolean(parsed.complete),
      applied: parsed.applied && typeof parsed.applied === 'object' ? parsed.applied : {},
      stats: parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : {},
    },
    state: parsed.complete ? 'complete' : 'resume',
  };
}

export function saveImportCheckpoint(file, checkpoint, { now = Date.now(), dryRun = false } = {}) {
  if (dryRun) return checkpoint;
  const next = { ...checkpoint, version: IMPORT_CHECKPOINT_VERSION, updatedAt: new Date(now).toISOString() };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
  return next;
}
