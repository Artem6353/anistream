/**
 * Направление C: персональные настройки уведомлений (категория × канал × режим)
 * и глобальные параметры доставки (тихие часы, дайджест, таймзона, лимиты).
 * Чистые функции: используются API, автоматизацией и UI.
 */
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CATEGORY_IDS,
  NOTIFICATION_CHANNELS,
  type ChannelPreference,
  type DeliveryMode,
  type DeliverySettings,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationPreferences,
} from './types';
import { isValidTimeZone, normalizeTimeHM } from './schedule';

export const DEFAULT_DELIVERY_SETTINGS: DeliverySettings = {
  timezone: 'Europe/Moscow',
  quietEnabled: false,
  quietStart: '23:00',
  quietEnd: '08:00',
  digestEnabled: false,
  digestTime: '09:00',
  pushEnabled: false,
  emailEnabled: false,
  maxPerHour: 12,
  maxPerDay: 60,
};

export const DELIVERY_LIMITS = {
  maxPerHour: { min: 1, max: 1000 },
  maxPerDay: { min: 1, max: 5000 },
} as const;

/** Настройки по умолчанию: in_app включён и мгновенный, push/email выключены. */
export function defaultNotificationPreferences(): NotificationPreferences {
  const out = {} as NotificationPreferences;
  for (const category of NOTIFICATION_CATEGORY_IDS) {
    out[category] = {
      in_app: { enabled: true, mode: 'instant' },
      push: { enabled: false, mode: 'instant' },
      email: { enabled: false, mode: 'instant' },
    };
  }
  return out;
}

export function defaultDeliverySettings(): DeliverySettings {
  return { ...DEFAULT_DELIVERY_SETTINGS };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function isDeliveryMode(value: unknown): value is DeliveryMode {
  return value === 'instant' || value === 'digest';
}

export interface PreferencesPatchResult {
  ok: boolean;
  value?: NotificationPreferences;
  error?: string;
}

/**
 * Частичный патч настроек категорий/каналов поверх текущих. Неизвестные
 * категории, каналы и ключи отклоняются целиком (атомарно).
 */
export function mergeNotificationPreferences(current: NotificationPreferences | null | undefined, patch: unknown): PreferencesPatchResult {
  const base = current ? clonePreferences(current) : defaultNotificationPreferences();
  if (patch === undefined) return { ok: true, value: base };
  const src = asRecord(patch);
  if (!src) return { ok: false, error: 'Некорректные настройки категорий' };

  for (const categoryKey of Object.keys(src)) {
    if (!(NOTIFICATION_CATEGORY_IDS as readonly string[]).includes(categoryKey)) {
      return { ok: false, error: `Неизвестная категория уведомлений: ${categoryKey}` };
    }
    const categoryPatch = asRecord(src[categoryKey]);
    if (!categoryPatch) return { ok: false, error: 'Некорректные настройки категории' };
    for (const channelKey of Object.keys(categoryPatch)) {
      if (!(NOTIFICATION_CHANNELS as readonly string[]).includes(channelKey)) {
        return { ok: false, error: `Неизвестный канал уведомлений: ${channelKey}` };
      }
      const channelPatch = asRecord(categoryPatch[channelKey]);
      if (!channelPatch) return { ok: false, error: 'Некорректные настройки канала' };
      for (const key of Object.keys(channelPatch)) {
        if (key !== 'enabled' && key !== 'mode') return { ok: false, error: `Неизвестное поле настройки: ${key}` };
      }
      const target = base[categoryKey as NotificationCategory][channelKey as NotificationChannel];
      if (channelPatch.enabled !== undefined) {
        if (typeof channelPatch.enabled !== 'boolean') return { ok: false, error: 'Поле enabled должно быть логическим' };
        target.enabled = channelPatch.enabled;
      }
      if (channelPatch.mode !== undefined) {
        if (!isDeliveryMode(channelPatch.mode)) return { ok: false, error: 'Режим доставки: instant или digest' };
        target.mode = channelPatch.mode;
      }
    }
  }
  return { ok: true, value: base };
}

export function clonePreferences(prefs: NotificationPreferences): NotificationPreferences {
  const out = {} as NotificationPreferences;
  for (const category of NOTIFICATION_CATEGORY_IDS) {
    out[category] = {
      in_app: { ...prefs[category].in_app },
      push: { ...prefs[category].push },
      email: { ...prefs[category].email },
    };
  }
  return out;
}

export interface DeliveryPatchResult {
  ok: boolean;
  value?: DeliverySettings;
  error?: string;
}

const DELIVERY_BOOL_KEYS = ['quietEnabled', 'digestEnabled', 'pushEnabled', 'emailEnabled'] as const;
const DELIVERY_TIME_KEYS = ['quietStart', 'quietEnd', 'digestTime'] as const;
const DELIVERY_NUMBER_KEYS = ['maxPerHour', 'maxPerDay'] as const;
const DELIVERY_KEYS = new Set<string>(['timezone', ...DELIVERY_BOOL_KEYS, ...DELIVERY_TIME_KEYS, ...DELIVERY_NUMBER_KEYS]);

/** Частичный патч глобальных настроек доставки с валидацией каждого поля. */
export function mergeDeliverySettings(current: DeliverySettings | null | undefined, patch: unknown): DeliveryPatchResult {
  const base: DeliverySettings = { ...DEFAULT_DELIVERY_SETTINGS, ...(current ?? {}) };
  if (patch === undefined) return { ok: true, value: base };
  const src = asRecord(patch);
  if (!src) return { ok: false, error: 'Некорректные настройки доставки' };
  for (const key of Object.keys(src)) {
    if (!DELIVERY_KEYS.has(key)) return { ok: false, error: `Неизвестное поле настроек доставки: ${key}` };
  }
  const next: DeliverySettings = { ...base };

  if (src.timezone !== undefined) {
    if (!isValidTimeZone(src.timezone)) return { ok: false, error: 'Некорректный часовой пояс' };
    next.timezone = src.timezone;
  }
  for (const key of DELIVERY_BOOL_KEYS) {
    if (src[key] !== undefined) {
      if (typeof src[key] !== 'boolean') return { ok: false, error: `Поле ${key} должно быть логическим` };
      next[key] = src[key] as boolean;
    }
  }
  for (const key of DELIVERY_TIME_KEYS) {
    if (src[key] !== undefined) {
      const normalized = normalizeTimeHM(src[key]);
      if (!normalized) return { ok: false, error: 'Время указывается в формате ЧЧ:ММ' };
      next[key] = normalized;
    }
  }
  for (const key of DELIVERY_NUMBER_KEYS) {
    if (src[key] !== undefined) {
      const value = src[key];
      const bounds = DELIVERY_LIMITS[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < bounds.min || value > bounds.max) {
        return { ok: false, error: `Лимит ${key}: целое число от ${bounds.min} до ${bounds.max}` };
      }
      next[key] = value;
    }
  }
  return { ok: true, value: next };
}

export type DeliverySettingsPatch = Partial<DeliverySettings>;

/** Включён ли канал для категории с учётом master-переключателей push/email. */
export function resolveChannelEnabled(
  preferences: NotificationPreferences,
  delivery: DeliverySettings | null | undefined,
  category: NotificationCategory,
  channel: NotificationChannel,
): boolean {
  const pref = preferences[category]?.[channel];
  if (!pref?.enabled) return false;
  if (channel === 'push') return Boolean(delivery?.pushEnabled);
  if (channel === 'email') return Boolean(delivery?.emailEnabled);
  return true;
}

export interface PreferenceRow {
  category: string;
  channel: string;
  enabled: boolean;
  mode: string;
}

/** Строки notification_preferences → полная карта (недостающее — по умолчанию). */
export function preferencesFromRows(rows: readonly PreferenceRow[] | null | undefined): NotificationPreferences {
  const out = defaultNotificationPreferences();
  for (const row of rows ?? []) {
    if (!(NOTIFICATION_CATEGORY_IDS as readonly string[]).includes(row.category)) continue;
    if (!(NOTIFICATION_CHANNELS as readonly string[]).includes(row.channel)) continue;
    const category = row.category as NotificationCategory;
    const channel = row.channel as NotificationChannel;
    out[category][channel] = { enabled: Boolean(row.enabled), mode: isDeliveryMode(row.mode) ? row.mode : 'instant' };
  }
  return out;
}

export interface DeliverySettingsRow {
  timezone?: string | null;
  quiet_enabled?: boolean | null;
  quiet_start?: string | null;
  quiet_end?: string | null;
  digest_enabled?: boolean | null;
  digest_time?: string | null;
  push_enabled?: boolean | null;
  email_enabled?: boolean | null;
  max_per_hour?: number | null;
  max_per_day?: number | null;
}

/** Строка user_notification_settings → валидные настройки (с безопасными фолбэками). */
export function deliverySettingsFromRow(row: DeliverySettingsRow | null | undefined, fallbackTimezone?: string | null): DeliverySettings {
  const out = defaultDeliverySettings();
  // Если в строке настроек зона повреждена, используем валидный фолбэк (например, зону профиля).
  const tz = isValidTimeZone(row?.timezone) ? row.timezone : isValidTimeZone(fallbackTimezone) ? fallbackTimezone : null;
  if (tz) out.timezone = tz;
  if (typeof row?.quiet_enabled === 'boolean') out.quietEnabled = row.quiet_enabled;
  out.quietStart = normalizeTimeHM(row?.quiet_start) ?? out.quietStart;
  out.quietEnd = normalizeTimeHM(row?.quiet_end) ?? out.quietEnd;
  if (typeof row?.digest_enabled === 'boolean') out.digestEnabled = row.digest_enabled;
  out.digestTime = normalizeTimeHM(row?.digest_time) ?? out.digestTime;
  if (typeof row?.push_enabled === 'boolean') out.pushEnabled = row.push_enabled;
  if (typeof row?.email_enabled === 'boolean') out.emailEnabled = row.email_enabled;
  const clamp = (value: unknown, min: number, max: number, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;
  out.maxPerHour = clamp(row?.max_per_hour, DELIVERY_LIMITS.maxPerHour.min, DELIVERY_LIMITS.maxPerHour.max, out.maxPerHour);
  out.maxPerDay = clamp(row?.max_per_day, DELIVERY_LIMITS.maxPerDay.min, DELIVERY_LIMITS.maxPerDay.max, out.maxPerDay);
  return out;
}

/** Строка настроек для upsert в user_notification_settings. */
export function deliverySettingsToRow(userId: string, settings: DeliverySettings): Record<string, unknown> {
  return {
    user_id: userId,
    timezone: settings.timezone,
    quiet_enabled: settings.quietEnabled,
    quiet_start: settings.quietStart,
    quiet_end: settings.quietEnd,
    digest_enabled: settings.digestEnabled,
    digest_time: settings.digestTime,
    push_enabled: settings.pushEnabled,
    email_enabled: settings.emailEnabled,
    max_per_hour: settings.maxPerHour,
    max_per_day: settings.maxPerDay,
    updated_at: new Date().toISOString(),
  };
}

/** Полный набор строк preference-таблицы для upsert (только изменённые категории/каналы). */
export function preferenceRowsForUpsert(userId: string, prefs: NotificationPreferences, patch?: unknown): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  const src = asRecord(patch) ?? {};
  for (const category of NOTIFICATION_CATEGORIES) {
    const touched = src[category.id];
    if (patch !== undefined && !touched) continue;
    for (const channel of NOTIFICATION_CHANNELS) {
      if (patch !== undefined && touched && typeof touched === 'object' && !(channel in (touched as object))) continue;
      rows.push({
        user_id: userId,
        category: category.id,
        channel,
        enabled: prefs[category.id][channel].enabled,
        mode: prefs[category.id][channel].mode,
        updated_at: new Date().toISOString(),
      });
    }
  }
  return rows;
}

export type { ChannelPreference };
