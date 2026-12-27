/**
 * Безопасная загрузка аватара (направление A).
 *
 * Проверяем не только заявленный MIME, но и сигнатуру файла (magic bytes):
 * подменить «image/png» с HTML/SVG внутри нельзя. Имя объекта генерируется
 * нами и всегда лежит в папке <uid>/ — это же требует Storage-политика.
 */

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type AvatarMime = (typeof AVATAR_MIME_TYPES)[number];

export interface AvatarValidationOk {
  ok: true;
  mime: AvatarMime;
  ext: 'png' | 'jpg' | 'webp';
  bytes: Uint8Array;
}
export interface AvatarValidationErr {
  ok: false;
  error: string;
}

/** Сигнатуры: PNG, JPEG, WebP (RIFF....WEBP). */
export function sniffImageType(bytes: Uint8Array): AvatarMime | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function avatarExt(mime: AvatarMime): 'png' | 'jpg' | 'webp' {
  return mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
}

export function validateAvatarBytes(bytes: Uint8Array, declaredMime: string, size: number): AvatarValidationOk | AvatarValidationErr {
  if (!AVATAR_MIME_TYPES.includes(declaredMime as AvatarMime)) {
    return { ok: false, error: 'Нужен PNG, JPEG или WebP' };
  }
  if (size <= 0) return { ok: false, error: 'Пустой файл' };
  if (size > AVATAR_MAX_BYTES) return { ok: false, error: 'Файл больше 2 МБ — сожмите картинку' };
  const sniffed = sniffImageType(bytes);
  if (!sniffed) return { ok: false, error: 'Файл не похож на изображение PNG/JPEG/WebP' };
  if (sniffed !== declaredMime) return { ok: false, error: 'Тип файла не совпадает с его содержимым' };
  return { ok: true, mime: sniffed, ext: avatarExt(sniffed), bytes };
}

/** Безопасное имя объекта: только <uid>/avatar-<время>-<случайное>.<ext>. */
export function avatarObjectName(uid: string, ext: string, now = Date.now(), random = Math.random): string {
  if (!/^[0-9a-fA-F-]{36}$/.test(uid)) throw new Error('invalid uid');
  const safeExt = ext === 'png' || ext === 'webp' ? ext : 'jpg';
  const salt = Math.floor(random() * 0xffffffff)
    .toString(36)
    .padStart(6, '0');
  return `${uid}/avatar-${now}-${salt}.${safeExt}`;
}

/** Путь объекта в бакете avatars по публичному URL (или null, если URL чужой). */
export function avatarPathFromPublicUrl(url: string | null | undefined, uid: string): string | null {
  if (!url || typeof url !== 'string') return null;
  const marker = '/storage/v1/object/public/avatars/';
  const idx = url.indexOf(marker);
  if (idx < 0) return null;
  const raw = url.slice(idx + marker.length).split('?')[0];
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!path.startsWith(`${uid}/`) || path.includes('..') || path.includes('\\')) return null;
  return path;
}

/** Валидация URL аватара/баннера перед записью в профиль. */
export function isSafeAvatarUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 512) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}
