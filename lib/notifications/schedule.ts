/**
 * Направление C: расчёт локального времени пользователя (тихие часы, дайджест)
 * без внешних библиотек. Все преобразования идут через Intl с IANA-зоной,
 * поэтому переходы на летнее/зимнее время (DST) учитываются автоматически.
 */

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface TimeHM {
  hour: number;
  minute: number;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    partsCache.set(timeZone, f);
  }
  return f;
}

/** Валидная ли IANA-зона (через Intl, без списков-исключений). */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || timeZone.length < 1 || timeZone.length > 64) return false;
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timeZone)) return false;
  try {
    formatter(timeZone).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/** Локальные компоненты даты в указанной зоне. */
export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const map: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: map.hour === 24 ? 0 : (map.hour ?? 0),
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

/** Разбор 'HH:MM' (24ч). Некорректное значение → null. */
export function parseTimeHM(value: unknown): TimeHM | null {
  if (typeof value !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** Каноническая запись 'HH:MM' или null. */
export function normalizeTimeHM(value: unknown): string | null {
  const parsed = parseTimeHM(value);
  if (!parsed) return null;
  return `${String(parsed.hour).padStart(2, '0')}:${String(parsed.minute).padStart(2, '0')}`;
}

/** Смещение зоны (мс), действующее в момент UTC-времени date: local - utc. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * Локальные «настенные» дата-время в зоне → UTC. Две итерации учитывают
 * смещение, действующее именно в целевом моменте (переходы DST).
 */
export function zonedDateTimeToUtc(
  local: { year: number; month: number; day: number; hour: number; minute: number; second?: number },
  timeZone: string,
): Date {
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const guessUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second ?? 0);
  let utc = guessUtc - zoneOffsetMs(new Date(guessUtc), tz);
  utc = guessUtc - zoneOffsetMs(new Date(utc), tz);
  return new Date(utc);
}

/** Локальная дата-ключ YYYY-MM-DD (для батчей дайджеста и суточных лимитов). */
export function localDateKey(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function minutesOfDay(hm: TimeHM): number {
  return hm.hour * 60 + hm.minute;
}

function localMinutes(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  return p.hour * 60 + p.minute;
}

/**
 * Попадает ли момент в тихие часы. Интервал может пересекать полночь
 * (например, 23:00–08:00). Если start === end — тихих часов нет.
 */
export function isQuietTime(now: Date, timeZone: string, quietStart: string, quietEnd: string): boolean {
  const start = parseTimeHM(quietStart);
  const end = parseTimeHM(quietEnd);
  if (!start || !end) return false;
  const s = minutesOfDay(start);
  const e = minutesOfDay(end);
  if (s === e) return false;
  const cur = localMinutes(now, timeZone);
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

/**
 * Момент окончания тихих часов: если сейчас тихо — ближайшее локальное quietEnd
 * (сегодня или завтра, в зависимости от того, утро это или вечер); иначе — now.
 */
export function quietEndsAt(now: Date, timeZone: string, quietStart: string, quietEnd: string): Date {
  if (!isQuietTime(now, timeZone, quietStart, quietEnd)) return new Date(now.getTime());
  const end = parseTimeHM(quietEnd);
  if (!end) return new Date(now.getTime());
  const p = zonedParts(now, timeZone);
  const cur = p.hour * 60 + p.minute;
  const endMin = minutesOfDay(end);
  // Если локальное время уже past end (вечерний заход в тихие часы) — конец завтра.
  const dayShift = cur >= endMin ? 1 : 0;
  const base = new Date(Date.UTC(p.year, p.month - 1, p.day + dayShift));
  return zonedDateTimeToUtc(
    { year: base.getUTCFullYear(), month: base.getUTCMonth() + 1, day: base.getUTCDate(), hour: end.hour, minute: end.minute },
    timeZone,
  );
}

/** Ближайший момент дайджеста: сегодня в digestTime, иначе завтра (строго после now). */
export function nextDigestAt(now: Date, timeZone: string, digestTime: string): Date {
  const t = parseTimeHM(digestTime) ?? { hour: 9, minute: 0 };
  const p = zonedParts(now, timeZone);
  for (let shift = 0; shift <= 1; shift += 1) {
    const base = new Date(Date.UTC(p.year, p.month - 1, p.day + shift));
    const candidate = zonedDateTimeToUtc(
      { year: base.getUTCFullYear(), month: base.getUTCMonth() + 1, day: base.getUTCDate(), hour: t.hour, minute: t.minute },
      timeZone,
    );
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  return new Date(now.getTime() + 24 * 3600_000);
}

/** Ключ батча дайджеста: канал + локальная дата + локальное время отправки. */
export function digestBatchKey(channel: string, digestAt: Date, timeZone: string, digestTime: string): string {
  const t = parseTimeHM(digestTime) ?? { hour: 9, minute: 0 };
  return `${channel}:${localDateKey(digestAt, timeZone)}:${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
}

export interface DeferInput {
  now: Date;
  timeZone: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  priority?: 'normal' | 'urgent';
  /** Момент, раньше которого отправлять нельзя (например, scheduled_for события). */
  scheduledFor?: Date | null;
  /** Режим дайджеста для канала. */
  digest?: { enabled: boolean; time: string } | null;
}

export interface DeferResult {
  sendAt: Date;
  deferredBy: 'none' | 'quiet' | 'digest' | 'scheduled';
}

/**
 * Когда реально отправлять внешнее уведомление: максимум из now, конца тихих
 * часов, времени дайджеста и scheduledFor. urgent игнорирует тихие часы и дайджест.
 */
export function computeSendAt(input: DeferInput): DeferResult {
  const candidates: Array<{ at: Date; reason: DeferResult['deferredBy'] }> = [{ at: input.now, reason: 'none' }];
  const urgent = input.priority === 'urgent';
  if (input.scheduledFor && input.scheduledFor.getTime() > input.now.getTime()) {
    candidates.push({ at: input.scheduledFor, reason: 'scheduled' });
  }
  if (!urgent) {
    if (input.quietEnabled) {
      const end = quietEndsAt(input.now, input.timeZone, input.quietStart, input.quietEnd);
      if (end.getTime() > input.now.getTime()) candidates.push({ at: end, reason: 'quiet' });
    }
    if (input.digest?.enabled) {
      candidates.push({ at: nextDigestAt(input.now, input.timeZone, input.digest.time), reason: 'digest' });
    }
  }
  candidates.sort((a, b) => b.at.getTime() - a.at.getTime());
  const top = candidates[0];
  const base = top.at.getTime() === input.now.getTime() ? 'none' : top.reason;
  return { sendAt: top.at, deferredBy: base };
}

/** Совпадает ли локальное время с окном доставки дайджеста (±windowMinutes). */
export function isDigestDue(now: Date, timeZone: string, digestTime: string, windowMinutes = 15): boolean {
  const t = parseTimeHM(digestTime);
  if (!t) return false;
  const p = zonedParts(now, timeZone);
  const cur = p.hour * 60 + p.minute;
  const target = t.hour * 60 + t.minute;
  const diff = Math.abs(cur - target);
  return diff <= windowMinutes || diff >= 24 * 60 - windowMinutes;
}
