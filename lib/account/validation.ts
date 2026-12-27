/**
 * Валидация настроек аккаунта (направление A): язык, часовой пояс, видимость,
 * приватность и объединённые настройки интерфейса/плеера/уведомлений.
 *
 * Чистые функции: используются и в API /api/profile, и в клиентских формах.
 */
import { validateBio, validateUsername } from '@/lib/auth/validation';
import { isSafeAvatarUrl } from './avatar';

export const LANGUAGES = [
  { code: 'ru', label: 'Русский' },
  { code: 'en', label: 'English' },
  { code: 'uk', label: 'Українська' },
  { code: 'kk', label: 'Қазақша' },
  { code: 'be', label: 'Беларуская' },
] as const;

export const LANGUAGE_CODES = LANGUAGES.map((l) => l.code) as readonly string[];

export type Visibility = 'public' | 'private';

export interface UserSettings {
  /** Оформление интерфейса. */
  theme?: 'dark' | 'light' | 'system';
  /** Язык интерфейса. */
  interfaceLang?: string;
  /** Плеер. */
  player?: {
    autoplayNext?: boolean;
    reduceMotion?: boolean;
    tvMode?: boolean;
    defaultProvider?: string;
  };
  /** Просмотр/чтение: поведение продолжения. */
  reading?: {
    autoTrack?: boolean;
    markCompletedAtEnd?: boolean;
    showSpoilers?: boolean;
  };
  /** Приватность. */
  privacy?: {
    showLibrary?: boolean;
    showFavorites?: boolean;
    showLists?: boolean;
    showActivity?: boolean;
    allowFollowRequests?: boolean;
    allowMessages?: boolean;
    searchable?: boolean;
  };
  /** Уведомления (расширяются в направлении C; здесь только базовые переключатели). */
  notifications?: {
    inApp?: boolean;
    push?: boolean;
    email?: boolean;
    newEpisodes?: boolean;
    newChapters?: boolean;
    social?: boolean;
  };
}

export interface ProfilePatch {
  username?: string;
  displayName?: string | null;
  bio?: string;
  visibility?: Visibility;
  language?: string;
  timezone?: string;
  settings?: UserSettings;
  /** Ссылка на загруженный аватар (https) или null, чтобы убрать его. */
  avatarUrl?: string | null;
}

/** Часовой пояс проверяется через Intl — принимаем только реальные IANA-зоны. */
export function isValidTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) return false;
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/** Список часовых поясов для селекта: распространённые зоны + текущая из браузера. */
export const COMMON_TIMEZONES = [
  'Europe/Kaliningrad',
  'Europe/Moscow',
  'Europe/Samara',
  'Asia/Yekaterinburg',
  'Asia/Omsk',
  'Asia/Novosibirsk',
  'Asia/Krasnoyarsk',
  'Asia/Irkutsk',
  'Asia/Yakutsk',
  'Asia/Vladivostok',
  'Asia/Magadan',
  'Asia/Kamchatka',
  'Europe/Minsk',
  'Europe/Kyiv',
  'Asia/Almaty',
  'Asia/Tbilisi',
  'Asia/Yerevan',
  'Asia/Tashkent',
  'Europe/Berlin',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'Asia/Tokyo',
  'UTC',
];

export function isValidLanguage(value: unknown): value is string {
  return typeof value === 'string' && LANGUAGE_CODES.includes(value);
}

export function isValidVisibility(value: unknown): value is Visibility {
  return value === 'public' || value === 'private';
}

const SETTINGS_BYTES_MAX = 8192;

const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
const shortStr = (v: unknown, max = 64): string | undefined =>
  typeof v === 'string' && v.length <= max && !/[\u0000-\u001f]/.test(v) ? v : undefined;

/** Нормализует произвольный JSON настроек к известной форме (лишние ключи отбрасываются). */
export function sanitizeSettings(raw: unknown): UserSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: UserSettings = {};

  if (src.theme === 'dark' || src.theme === 'light' || src.theme === 'system') out.theme = src.theme;
  if (isValidLanguage(src.interfaceLang)) out.interfaceLang = src.interfaceLang;

  if (src.player && typeof src.player === 'object' && !Array.isArray(src.player)) {
    const p = src.player as Record<string, unknown>;
    const player: NonNullable<UserSettings['player']> = {};
    const autoplayNext = bool(p.autoplayNext);
    const reduceMotion = bool(p.reduceMotion);
    const tvMode = bool(p.tvMode);
    const defaultProvider = shortStr(p.defaultProvider, 32);
    if (autoplayNext !== undefined) player.autoplayNext = autoplayNext;
    if (reduceMotion !== undefined) player.reduceMotion = reduceMotion;
    if (tvMode !== undefined) player.tvMode = tvMode;
    if (defaultProvider !== undefined) player.defaultProvider = defaultProvider;
    if (Object.keys(player).length) out.player = player;
  }

  if (src.reading && typeof src.reading === 'object' && !Array.isArray(src.reading)) {
    const r = src.reading as Record<string, unknown>;
    const reading: NonNullable<UserSettings['reading']> = {};
    const autoTrack = bool(r.autoTrack);
    const markCompletedAtEnd = bool(r.markCompletedAtEnd);
    const showSpoilers = bool(r.showSpoilers);
    if (autoTrack !== undefined) reading.autoTrack = autoTrack;
    if (markCompletedAtEnd !== undefined) reading.markCompletedAtEnd = markCompletedAtEnd;
    if (showSpoilers !== undefined) reading.showSpoilers = showSpoilers;
    if (Object.keys(reading).length) out.reading = reading;
  }

  if (src.privacy && typeof src.privacy === 'object' && !Array.isArray(src.privacy)) {
    const p = src.privacy as Record<string, unknown>;
    const privacy: NonNullable<UserSettings['privacy']> = {};
    for (const key of [
      'showLibrary',
      'showFavorites',
      'showLists',
      'showActivity',
      'allowFollowRequests',
      'allowMessages',
      'searchable',
    ] as const) {
      const v = bool(p[key]);
      if (v !== undefined) privacy[key] = v;
    }
    if (Object.keys(privacy).length) out.privacy = privacy;
  }

  if (src.notifications && typeof src.notifications === 'object' && !Array.isArray(src.notifications)) {
    const n = src.notifications as Record<string, unknown>;
    const notifications: NonNullable<UserSettings['notifications']> = {};
    for (const key of ['inApp', 'push', 'email', 'newEpisodes', 'newChapters', 'social'] as const) {
      const v = bool(n[key]);
      if (v !== undefined) notifications[key] = v;
    }
    if (Object.keys(notifications).length) out.notifications = notifications;
  }

  if (JSON.stringify(out).length > SETTINGS_BYTES_MAX) return {};
  return out;
}

/** Глубокое слияние настроек (патч поверх текущих) с санитизацией результата. */
export function mergeSettings(current: UserSettings | null | undefined, patch: unknown): UserSettings {
  const base = sanitizeSettings(current ?? {});
  const incoming = sanitizeSettings(patch);
  const merged: UserSettings = { ...base, ...incoming };
  for (const section of ['player', 'reading', 'privacy', 'notifications'] as const) {
    if (base[section] || incoming[section]) {
      merged[section] = { ...(base[section] ?? {}), ...(incoming[section] ?? {}) } as never;
    }
  }
  return sanitizeSettings(merged);
}

/**
 * Проверка PATCH /api/profile. Возвращает текст ошибки или null.
 * Пустой ник запрещён; ник можно не менять (передаётся только при изменении).
 */
export function validateProfilePatch(input: Record<string, unknown>): string | null {
  if (input.username !== undefined) {
    if (typeof input.username !== 'string') return 'Некорректный ник';
    const err = validateUsername(input.username);
    if (err) return err;
  }
  if (input.displayName !== undefined && input.displayName !== null) {
    if (typeof input.displayName !== 'string') return 'Некорректное отображаемое имя';
    const name = input.displayName.trim();
    if (name.length > 60) return 'Отображаемое имя — максимум 60 символов';
    if (/[\u0000-\u001f\u007f]/.test(name)) return 'Недопустимые символы в имени';
  }
  if (input.bio !== undefined) {
    if (typeof input.bio !== 'string') return 'Некорректное био';
    const err = validateBio(input.bio);
    if (err) return err;
  }
  if (input.visibility !== undefined && !isValidVisibility(input.visibility)) return 'Некорректная видимость профиля';
  if (input.language !== undefined && !isValidLanguage(input.language)) return 'Неподдерживаемый язык';
  if (input.timezone !== undefined && !isValidTimezone(input.timezone)) return 'Некорректный часовой пояс';
  if (input.settings !== undefined) {
    if (!input.settings || typeof input.settings !== 'object' || Array.isArray(input.settings)) return 'Некорректные настройки';
    if (JSON.stringify(input.settings).length > SETTINGS_BYTES_MAX) return 'Слишком большой объём настроек';
  }
  if (input.avatarUrl !== undefined && input.avatarUrl !== null && !isSafeAvatarUrl(input.avatarUrl)) {
    return 'Некорректная ссылка на аватар';
  }
  for (const key of Object.keys(input)) {
    if (!['username', 'displayName', 'bio', 'visibility', 'language', 'timezone', 'settings', 'avatarUrl'].includes(key)) {
      return `Неизвестное поле: ${key}`;
    }
  }
  return null;
}

/** Ответ API профиля: только безопасные поля (без email и внутренних идентификаторов). */
export interface SafeProfile {
  username: string | null;
  displayName: string | null;
  bio: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  visibility: Visibility;
  language: string;
  timezone: string;
  settings: UserSettings;
  createdAt: string | null;
  updatedAt: string | null;
}
