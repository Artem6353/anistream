/**
 * Префикс ключей Redis (Upstash) — единое место для приложения и скрипта миграции.
 *
 * Миссия AniNova 3.0: в staging все ключи живут только в пространстве
 * `aninova:staging:*`, чтобы не пересекаться с production-ключами общего
 * Upstash-инстанса. Поэтому безопасный дефолт (переменная не задана или пустая) —
 * именно `aninova:staging:`, а production обязан явно указать своё пространство:
 *   UPSTASH_KEY_PREFIX=none            — легаси-ключи без префикса (ep:*, epidx:*)
 *   UPSTASH_KEY_PREFIX=aninova:prod:   — отдельное production-пространство
 *
 * Значение нормализуется: пробелы обрезаются, двоеточие в конце добавляется.
 * Недопустимые символы (пробелы, управляющие, звёздочки и т.п.) → безопасный
 * дефолт: опечатка не должна оставить ключи без изоляции.
 */
export const DEFAULT_KEY_PREFIX = 'aninova:staging:';
export const PREFIX_DISABLED_VALUES = ['none', '-'];

/** Допустимые символы префикса: буквы, цифры, _ . : - (без пробелов и глобов). */
const SAFE_PREFIX_RE = /^[A-Za-z0-9_.:-]+$/;

export function normalizeKeyPrefix(raw) {
  if (raw === undefined || raw === null) return DEFAULT_KEY_PREFIX;
  const value = String(raw).trim();
  if (!value) return DEFAULT_KEY_PREFIX;
  if (PREFIX_DISABLED_VALUES.includes(value.toLowerCase())) return '';
  if (!SAFE_PREFIX_RE.test(value)) return DEFAULT_KEY_PREFIX;
  return value.endsWith(':') ? value : value + ':';
}

export function resolveKeyPrefix(env = process.env) {
  return normalizeKeyPrefix(env ? env.UPSTASH_KEY_PREFIX : undefined);
}

export function prefixedKey(key, prefix) {
  const name = String(key);
  return prefix ? prefix + name : name;
}
