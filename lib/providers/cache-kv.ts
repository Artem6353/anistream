/**
 * KV-адаптер кэша источников (ТЗ 2.1): если заданы UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN —
 * cache живёт в Upstash Redis (serverless-friendly, TTL 7 дней), иначе файловый кэш.
 *
 * Задача 4 аудита: Redis здесь — ТОЛЬКО горячий кэш, а не хранилище сида.
 * У подключённой базы отдельный db_memory_threshold=64 MiB (LIMITS.md), а весь
 * providers-resolve-cache.json в компактном виде — 37,9 МБ на 79 426 ключей:
 * один сид оставил бы от порога меньше половины и съел бы треть месячных 500k команд.
 * Поэтому: обязательный TTL на каждую запись и потолок размера значения.
 *
 * Пространство ключей (миссия AniNova 3.0: в staging Redis — только aninova:staging:*):
 * все команды с ключами идут через resolveKeyPrefix()/prefixedKey() из
 * ./cache-key-prefix.mjs. Дефолт — aninova:staging:; production явно задаёт
 * UPSTASH_KEY_PREFIX=none (легаси-ключи ep-…, epidx-…) или своё пространство.
 */
import { prefixedKey, resolveKeyPrefix } from './cache-key-prefix.mjs';

const URL = process.env.UPSTASH_REDIS_REST_URL ?? '';
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN ?? '';
export const kvEnabled = () => Boolean(URL && TOKEN);

/** Текущий префикс ключей (без секретов; показывается в /api/health для диагностики). */
export const kvKeyPrefix = (): string => resolveKeyPrefix(process.env);

/** Полное имя ключа в Redis с учётом префикса пространства. */
export const kvPrefixedKey = (key: string): string => prefixedKey(key, kvKeyPrefix());

/** Потолок размера одного значения: озвучки тайтла в среднем занимают ~500 Б,
 *  64 КБ — это уже аномалия (сотни источников у одной серии). */
const MAX_VALUE_BYTES = Number(process.env.UPSTASH_MAX_VALUE_BYTES ?? 65_536);

/** TTL по умолчанию 24 ч (KODIK_CACHE_TTL_MS в config = 86 400 000 мс). */
const DEFAULT_TTL_SECONDS = 86_400;

/** Таймаут одного REST-запроса к Upstash (аудит: без него зависший Redis держал
 *  запрос до TCP-таймаута на горячем пути /api/providers). */
const REQUEST_TIMEOUT_MS = Number(process.env.UPSTASH_TIMEOUT_MS ?? 4000);

async function cmd(body: unknown[], timeoutMs?: number): Promise<unknown> {
  const init: RequestInit = {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    /* Таймаут — ВСЕГДА, а не только у ping: кэш не имеет права подвесить рендер. */
    signal: AbortSignal.timeout(timeoutMs ?? REQUEST_TIMEOUT_MS),
  };
  const r = await fetch(`${URL}/`, init);
  if (!r.ok) throw new Error(`Upstash request failed with HTTP ${r.status}`);
  const j = (await r.json()) as { result?: unknown; error?: string };
  if (j.error) throw new Error('Upstash command failed');
  return j.result;
}

/** A failed GET throws so callers can distinguish a missing key from a broken connection. */
export async function kvGet(key: string): Promise<string | null> {
  const value = await cmd(['GET', kvPrefixedKey(key)]);
  return typeof value === 'string' ? value : value == null ? null : String(value);
}

/**
 * Bounded multi-key read for episode indexes. Every returned item corresponds
 * to the key at the same position; missing keys are null and transport failures throw.
 */
export async function kvMget(keys: string[]): Promise<(string | null)[]> {
  if (!keys.length) return [];
  const value = await cmd(['MGET', ...keys.map(kvPrefixedKey)]);
  if (!Array.isArray(value) || value.length !== keys.length) {
    throw new Error('Upstash MGET returned an unexpected result shape.');
  }
  return value.map((item) => item == null ? null : typeof item === 'string' ? item : String(item));
}

export async function kvSet(key: string, value: string, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<void> {
  /* TTL обязателен: запись без срока осталась бы в базе навсегда и постепенно
     съела бы db_memory_threshold. Неположительный TTL нормализуем к 24 ч. */
  const ttl = Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? Math.round(ttlSeconds) : DEFAULT_TTL_SECONDS;
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_VALUE_BYTES) return; // защита от переполнения: аномально большое значение не кэшируем
  try {
    await cmd(['SET', kvPrefixedKey(key), value, 'EX', ttl]);
  } catch {}
}

export async function kvDel(key: string): Promise<void> {
  try {
    await cmd(['DEL', kvPrefixedKey(key)]);
  } catch {}
}

/** Read-only connectivity probe for the health endpoint; never changes Redis data. */
export async function kvPing(): Promise<boolean> {
  if (!kvEnabled()) return false;
  try {
    return (await cmd(['PING'], 1500)) === 'PONG';
  } catch {
    return false;
  }
}
