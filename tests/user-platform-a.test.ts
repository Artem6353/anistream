import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isProtectedPath, safeNextPath } from '../lib/supabase/middleware';
import {
  LIBRARY_STATUSES,
  isContinueable,
  isValidKind,
  isValidStatus,
  isValidWorkId,
  mergeProgress,
  progressRatio,
  statusesForKind,
  unitForKind,
  validateLibraryItem,
  validateListInput,
  validateProgressInput,
  type ProgressRow,
} from '../lib/account/library';
import {
  COMMON_TIMEZONES,
  LANGUAGES,
  isValidLanguage,
  isValidTimezone,
  isValidVisibility,
  mergeSettings,
  sanitizeSettings,
  validateProfilePatch,
} from '../lib/account/validation';
import {
  AVATAR_MAX_BYTES,
  avatarObjectName,
  avatarPathFromPublicUrl,
  isSafeAvatarUrl,
  sniffImageType,
  validateAvatarBytes,
} from '../lib/account/avatar';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);

describe('Направление A: валидация профиля и настроек', () => {
  it('часовой пояс принимается только реальный IANA', () => {
    for (const tz of ['Europe/Moscow', 'UTC', 'Asia/Tokyo', 'America/New_York']) expect(isValidTimezone(tz), tz).toBe(true);
    for (const bad of ['', 'Mars/Olympus', 'Europe/Moscow; drop', '<script>', 'A'.repeat(80), null, 42]) {
      expect(isValidTimezone(bad), String(bad)).toBe(false);
    }
    for (const tz of COMMON_TIMEZONES) expect(isValidTimezone(tz), tz).toBe(true);
  });

  it('язык и видимость — только из белого списка', () => {
    for (const l of LANGUAGES) expect(isValidLanguage(l.code)).toBe(true);
    expect(isValidLanguage('xx')).toBe(false);
    expect(isValidVisibility('public')).toBe(true);
    expect(isValidVisibility('private')).toBe(true);
    expect(isValidVisibility('friends')).toBe(false);
  });

  it('sanitizeSettings отбрасывает неизвестные ключи и нестроковые значения', () => {
    const dirty = {
      theme: 'neon',
      interfaceLang: 'ru',
      player: { autoplayNext: 'yes', tvMode: true, defaultProvider: 'kodik', hack: 1 },
      privacy: { showLibrary: false, searchable: true, role: 'admin' },
      notifications: { inApp: false, email: 'yes' },
      isAdmin: true,
      __proto__: { polluted: true },
    };
    const clean = sanitizeSettings(dirty);
    expect(clean).toEqual({
      interfaceLang: 'ru',
      player: { tvMode: true, defaultProvider: 'kodik' },
      privacy: { showLibrary: false, searchable: true },
      notifications: { inApp: false },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(sanitizeSettings(null)).toEqual({});
    expect(sanitizeSettings([1, 2])).toEqual({});
  });

  it('mergeSettings делает глубокое слияние секций, не теряя прежние поля', () => {
    const current = { theme: 'dark' as const, privacy: { showLibrary: false, allowMessages: false }, player: { tvMode: true } };
    const merged = mergeSettings(current, { privacy: { showLibrary: true }, reading: { showSpoilers: true } });
    expect(merged.theme).toBe('dark');
    expect(merged.privacy).toEqual({ showLibrary: true, allowMessages: false });
    expect(merged.player).toEqual({ tvMode: true });
    expect(merged.reading).toEqual({ showSpoilers: true });
    // неизвестные поля из патча не попадают в результат
    expect(mergeSettings(current, { admin: true, privacy: { role: 'root' } }).privacy).toEqual({ showLibrary: false, allowMessages: false });
  });

  it('validateProfilePatch: разрешённые поля, запрет чужих (user_id/email) и опасных URL', () => {
    expect(
      validateProfilePatch({
        username: 'kirito_fan',
        displayName: 'Кирито',
        bio: 'Люблю сёнены',
        visibility: 'private',
        language: 'ru',
        timezone: 'Europe/Moscow',
        settings: { theme: 'dark' },
        avatarUrl: 'https://cdn.example.com/avatars/u/avatar-1-ab.png',
      }),
    ).toBeNull();
    expect(validateProfilePatch({ avatarUrl: null })).toBeNull();
    expect(validateProfilePatch({ user_id: 'чужой' })).toContain('Неизвестное поле');
    expect(validateProfilePatch({ email: 'a@b.c' })).toContain('Неизвестное поле');
    expect(validateProfilePatch({ role: 'admin' })).toContain('Неизвестное поле');
    expect(validateProfilePatch({ avatarUrl: 'javascript:alert(1)' })).toBeTruthy();
    expect(validateProfilePatch({ avatarUrl: 'http://example.com/a.png' })).toBeTruthy();
    expect(validateProfilePatch({ timezone: 'Nowhere/City' })).toBeTruthy();
    expect(validateProfilePatch({ visibility: 'friends' })).toBeTruthy();
    expect(validateProfilePatch({ username: 'ab' })).toBeTruthy();
    expect(validateProfilePatch({ displayName: 'x'.repeat(61) })).toBeTruthy();
    expect(validateProfilePatch({ displayName: 'Имя\u0000' })).toBeTruthy();
    expect(validateProfilePatch({ bio: 'x'.repeat(400) })).toBeTruthy();
    expect(validateProfilePatch({ settings: [] })).toBeTruthy();
    expect(validateProfilePatch({ settings: { big: 'x'.repeat(9000) } })).toBeTruthy();
  });
});

describe('Направление A: библиотека и валидаторы', () => {
  it('kind/status/work_id проверяются строго', () => {
    expect(isValidKind('anime')).toBe(true);
    expect(isValidKind('comics')).toBe(true);
    expect(isValidKind('manga')).toBe(false);
    for (const s of LIBRARY_STATUSES) expect(isValidStatus(s)).toBe(true);
    expect(isValidStatus('onhold')).toBe(false);
    expect(statusesForKind('anime')).not.toContain('reading');
    expect(statusesForKind('comics')).not.toContain('watching');
    expect(unitForKind('anime')).toBe('episode');
    expect(unitForKind('comics')).toBe('chapter');
    for (const id of ['one-piece', 'solo-leveling', 'work_1.2:abc']) expect(isValidWorkId(id), id).toBe(true);
    for (const bad of ['', 'a b', '../etc', 'x/y', '<script>', 'a'.repeat(161), null, 5]) expect(isValidWorkId(bad), String(bad)).toBe(false);
  });

  it('validateLibraryItem не даёт записать несовместимый статус', () => {
    expect(validateLibraryItem({ kind: 'anime', work_id: 'one-piece', status: 'watching' })).toBeNull();
    expect(validateLibraryItem({ kind: 'anime', work_id: 'one-piece', status: 'reading' })).toBeTruthy();
    expect(validateLibraryItem({ kind: 'comics', work_id: 'solo-leveling', status: 'reading' })).toBeNull();
    expect(validateLibraryItem({ kind: 'comics', work_id: 'solo-leveling', status: 'watching' })).toBeTruthy();
    expect(validateLibraryItem({ kind: 'anime', work_id: 'bad id' })).toBeTruthy();
    expect(validateLibraryItem({ kind: 'anime', work_id: 'one-piece', is_favorite: 'yes' as unknown as boolean })).toBeTruthy();
  });

  it('validateListInput: заголовок 1..80, описание ≤500, контрольные символы запрещены', () => {
    expect(validateListInput({ title: 'Лучшие сёнены', description: 'Подборка', is_public: true })).toBeNull();
    expect(validateListInput({ title: '   ' })).toBeTruthy();
    expect(validateListInput({ title: 'x'.repeat(81) })).toBeTruthy();
    expect(validateListInput({ title: 'bad\u0007title' })).toBeTruthy();
    expect(validateListInput({ title: 'ok', description: 'x'.repeat(501) })).toBeTruthy();
    expect(validateListInput({ title: 'ok', is_public: 'yes' })).toBeTruthy();
    expect(validateListInput({ description: 'только описание' }, { partial: true })).toBeNull();
    expect(validateListInput({}, { partial: true })).toBeNull();
    expect(validateListInput({})).toBeTruthy();
  });

  it('validateProgressInput проверяет числа, булевы и дату', () => {
    const ok = { kind: 'anime', work_id: 'one-piece', unit_number: 12, position_seconds: 300, duration_seconds: 1400, completed: false };
    expect(validateProgressInput(ok)).toBeNull();
    expect(validateProgressInput({ ...ok, kind: 'comics', page: 5, total_pages: 40 })).toBeNull();
    expect(validateProgressInput({ ...ok, unit_number: -1 })).toBeTruthy();
    expect(validateProgressInput({ ...ok, unit_number: 1.5 })).toBeTruthy();
    expect(validateProgressInput({ ...ok, position_seconds: -10 })).toBeTruthy();
    expect(validateProgressInput({ ...ok, completed: 'true' })).toBeTruthy();
    expect(validateProgressInput({ ...ok, client_updated_at: 'not-a-date' })).toBeTruthy();
    expect(validateProgressInput({ ...ok, kind: 'manga' })).toBeTruthy();
  });
});

describe('Направление A: слияние прогресса (зеркало SQL upsert_user_progress)', () => {
  const NOW = Date.parse('2026-12-27T12:00:00.000Z');
  const iso = (offsetSec: number) => new Date(NOW + offsetSec * 1000).toISOString();
  const base = (patch: Partial<ProgressRow> = {}): ProgressRow => ({
    kind: 'anime',
    work_id: 'one-piece',
    unit: 'episode',
    unit_number: 10,
    position_seconds: 300,
    duration_seconds: 1400,
    page: 0,
    total_pages: 0,
    completed: false,
    client_updated_at: iso(-60),
    updated_at: iso(-60),
    ...patch,
  });

  it('первая запись создаётся с нормализованными полями', () => {
    const res = mergeProgress(null, { kind: 'comics', work_id: 'solo', unit_number: 3, page: 7, total_pages: 40, client_updated_at: iso(-10) }, NOW);
    expect(res).toMatchObject({ kind: 'comics', unit: 'chapter', unit_number: 3, page: 7, total_pages: 40, completed: false });
  });

  it('номер серии не откатывается при устаревшем устройстве', () => {
    const res = mergeProgress(base(), { kind: 'anime', work_id: 'one-piece', unit_number: 8, position_seconds: 900, duration_seconds: 1400, client_updated_at: iso(10) }, NOW);
    expect(res.unit_number).toBe(10);
    expect(res.position_seconds).toBe(300);
    expect(res.client_updated_at).toBe(iso(-60));
  });

  it('внутри одной серии побеждает более новый client_updated_at', () => {
    const newer = mergeProgress(base(), { kind: 'anime', work_id: 'one-piece', unit_number: 10, position_seconds: 700, duration_seconds: 1400, client_updated_at: iso(5) }, NOW);
    expect(newer.position_seconds).toBe(700);
    expect(newer.client_updated_at).toBe(iso(5));
    const older = mergeProgress(newer, { kind: 'anime', work_id: 'one-piece', unit_number: 10, position_seconds: 100, duration_seconds: 1400, client_updated_at: iso(-300) }, NOW);
    expect(older.position_seconds).toBe(700);
  });

  it('переход на следующую серию переносит позицию и флаг завершения новой серии', () => {
    const next = mergeProgress(base({ completed: true }), { kind: 'anime', work_id: 'one-piece', unit_number: 11, position_seconds: 42, duration_seconds: 1400, completed: false, client_updated_at: iso(30) }, NOW);
    expect(next.unit_number).toBe(11);
    expect(next.position_seconds).toBe(42);
    expect(next.completed).toBe(false);
    const nextDone = mergeProgress(base({ completed: false }), { kind: 'anime', work_id: 'one-piece', unit_number: 11, position_seconds: 1300, duration_seconds: 1400, completed: true, client_updated_at: iso(30) }, NOW);
    expect(nextDone.unit_number).toBe(11);
    expect(nextDone.completed).toBe(true);
  });

  it('устаревшая серия не откатывает прогресс и не снимает завершение', () => {
    const res = mergeProgress(base({ completed: true, unit_number: 12 }), { kind: 'anime', work_id: 'one-piece', unit_number: 5, position_seconds: 10, duration_seconds: 1400, completed: false, client_updated_at: iso(60) }, NOW);
    expect(res.unit_number).toBe(12);
    expect(res.position_seconds).toBe(300);
    expect(res.completed).toBe(true);
  });

  it('завершение «липкое», а будущее время ограничивается now + 5 минут', () => {
    const far = Date.parse('2030-01-01T00:00:00.000Z');
    const res = mergeProgress(base(), { kind: 'anime', work_id: 'one-piece', unit_number: 10, position_seconds: 400, duration_seconds: 1400, completed: true, client_updated_at: new Date(far).toISOString() }, NOW);
    expect(res.completed).toBe(true);
    expect(Date.parse(res.client_updated_at)).toBe(NOW + 5 * 60_000);
    const again = mergeProgress(res, { kind: 'anime', work_id: 'one-piece', unit_number: 10, position_seconds: 500, duration_seconds: 1400, completed: false, client_updated_at: iso(600) }, NOW);
    expect(again.completed).toBe(true);
  });

  it('isContinueable и progressRatio', () => {
    expect(isContinueable(base())).toBe(true);
    expect(isContinueable(base({ completed: true }))).toBe(false);
    expect(isContinueable(base({ position_seconds: 0, unit_number: 0 }))).toBe(false);
    expect(isContinueable(base({ kind: 'comics', unit: 'chapter', page: 0, unit_number: 1 }))).toBe(false);
    expect(isContinueable(base({ kind: 'comics', unit: 'chapter', page: 5, unit_number: 1 }))).toBe(true);
    expect(progressRatio(base({ position_seconds: 700, duration_seconds: 1400 }))).toBeCloseTo(0.5);
    expect(progressRatio(base({ kind: 'comics', unit: 'chapter', page: 20, total_pages: 40 }))).toBeCloseTo(0.5);
    expect(progressRatio(base({ position_seconds: 9999, duration_seconds: 1400 }))).toBe(1);
    expect(progressRatio(base({ duration_seconds: 0 }))).toBe(0);
  });
});

describe('Направление A: безопасность аватара', () => {
  it('sniffImageType распознаёт PNG/JPEG/WebP и не принимает остальное', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(WEBP)).toBe('image/webp');
    const html = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(sniffImageType(html)).toBeNull();
    expect(sniffImageType(new Uint8Array([]))).toBeNull();
  });

  it('validateAvatarBytes сверяет MIME с содержимым, размер и пустой файл', () => {
    const ok = validateAvatarBytes(PNG, 'image/png', 1024);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.ext).toBe('png');
    const mismatch = validateAvatarBytes(htmlBytes(), 'image/png', 100);
    expect(mismatch.ok).toBe(false);
    const svg = validateAvatarBytes(htmlBytes(), 'image/svg+xml', 100);
    expect(svg.ok).toBe(false);
    const big = validateAvatarBytes(PNG, 'image/png', AVATAR_MAX_BYTES + 1);
    expect(big.ok).toBe(false);
    const empty = validateAvatarBytes(PNG, 'image/png', 0);
    expect(empty.ok).toBe(false);
  });

  it('avatarObjectName генерирует имя только в папке <uid>/ и не принимает чужой uid', () => {
    const uid = '11111111-2222-4333-8444-555555555555';
    const name = avatarObjectName(uid, 'png', 1700000000000, () => 0.5);
    expect(name).toMatch(new RegExp('^' + uid + '/avatar-1700000000000-[a-z0-9]+\\.png$'));
    expect(name.split('/')).toHaveLength(2);
    expect(avatarObjectName(uid, '../evil', 1, () => 0.1).endsWith('.jpg')).toBe(true);
    expect(() => avatarObjectName('../other', 'png')).toThrow();
    expect(() => avatarObjectName('not-a-uuid', 'png')).toThrow();
  });

  it('avatarPathFromPublicUrl возвращает путь только для своего бакета и своей папки', () => {
    const uid = '11111111-2222-4333-8444-555555555555';
    const url = `https://proj.supabase.co/storage/v1/object/public/avatars/${uid}/avatar-1-abc.png?t=1`;
    expect(avatarPathFromPublicUrl(url, uid)).toBe(`${uid}/avatar-1-abc.png`);
    expect(avatarPathFromPublicUrl(url, '99999999-2222-4333-8444-555555555555')).toBeNull();
    expect(avatarPathFromPublicUrl('https://evil.example/avatars/x.png', uid)).toBeNull();
    expect(avatarPathFromPublicUrl(`https://proj.supabase.co/storage/v1/object/public/avatars/${uid}/..%2Fother/x.png`, uid)).toBeNull();
    expect(avatarPathFromPublicUrl(null, uid)).toBeNull();
  });

  it('isSafeAvatarUrl пропускает только https', () => {
    expect(isSafeAvatarUrl('https://proj.supabase.co/storage/v1/object/public/avatars/a.png')).toBe(true);
    expect(isSafeAvatarUrl('http://proj.supabase.co/a.png')).toBe(false);
    expect(isSafeAvatarUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
    expect(isSafeAvatarUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeAvatarUrl('https://' + 'a'.repeat(600) + '.com')).toBe(false);
    expect(isSafeAvatarUrl(123)).toBe(false);
  });
});

function htmlBytes(): Uint8Array {
  return new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
}

describe('Направление A: контракт миграции user_platform_foundation', () => {
  const sql = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261227010000_user_platform_foundation.sql'), 'utf8');
  const lower = sql.toLowerCase();

  it('таблицы создаются с RLS и owner-only политиками', () => {
    for (const table of ['user_library_items', 'user_lists', 'user_list_items', 'user_progress']) {
      expect(lower, table).toContain(`create table if not exists public.${table}`);
      expect(lower, table).toMatch(new RegExp(`alter table public\\.${table} enable row level security`));
    }
    expect(sql).toContain('(select auth.uid()) = user_id');
    expect(sql).toMatch(/for select to authenticated/);
    expect(sql).toMatch(/for insert to authenticated/);
    expect(sql).toMatch(/for update to authenticated/);
    expect(sql).toMatch(/for delete to authenticated/);
    expect(lower).toContain('revoke all on table public.user_library_items from anon');
    expect(lower).toContain('revoke all on table public.user_lists from anon');
    expect(lower).toContain('revoke all on table public.user_progress from anon');
  });

  it('уникальность записей на уровне БД (идемпотентность)', () => {
    expect(lower).toContain('primary key (user_id, kind, work_id)');
    expect(lower).toContain('primary key (list_id, kind, work_id)');
    expect(lower).toContain('create or replace function public.upsert_user_progress');
    expect(lower).toMatch(/for update;/);
    expect(lower).toMatch(/kind in \('anime', 'comics'\)/);
  });

  it('профиль: проверки полей и RLS только public или владелец', () => {
    expect(lower).toContain('display_name');
    expect(lower).toContain('visibility in (\'public\', \'private\')');
    expect(lower).toContain('jsonb_typeof(settings)');
    expect(sql).toMatch(/visibility = 'public' or \(select auth\.uid\(\)\) = user_id/);
  });

  it('RPC upsert_user_progress: security definer, pinned search_path, обязательный auth.uid()', () => {
    expect(lower).toContain('create or replace function public.upsert_user_progress');
    expect(lower).toContain('security definer');
    expect(sql).toMatch(/set search_path = public, pg_temp/);
    expect(lower).toContain('v_uid uuid := auth.uid()');
    expect(lower).toContain('authentication required');
    expect(lower).toContain('greatest(');
    expect(sql).toMatch(/revoke all on function public\.upsert_user_progress[\s\S]{0,200}from public/);
    expect(sql).toMatch(/grant execute on function public\.upsert_user_progress[\s\S]{0,200}to authenticated/);
    // user_id не передаётся параметром — только из сессии
    const signature = sql.slice(lower.indexOf('create or replace function public.upsert_user_progress'), lower.indexOf('returns'));
    expect(signature.toLowerCase()).not.toContain('p_user_id');
  });

  it('публичные проекции не содержат user_id, email, настроек, часового пояса и прогресса', () => {
    const views = sql.slice(lower.indexOf('create or replace view public.public_profiles'));
    const profileView = views.slice(0, views.indexOf('create or replace view public.public_library_items'));
    expect(profileView.toLowerCase()).not.toContain('user_id');
    expect(profileView.toLowerCase()).not.toContain('email');
    expect(profileView.toLowerCase()).not.toContain('settings');
    expect(profileView.toLowerCase()).not.toContain('timezone');
    expect(profileView.toLowerCase()).toContain('where username is not null');
    expect(views.toLowerCase()).toContain("p.visibility = 'public'");
    expect(views.toLowerCase()).not.toContain('user_progress');
    expect(views).toMatch(/security_barrier = true/);
    for (const view of ['public_profiles', 'public_library_items', 'public_lists']) {
      expect(sql).toMatch(new RegExp(`grant select on table public\\.${view} to anon, authenticated`));
    }
  });

  it('storage: удалять файлы можно только в своей папке avatars/banners', () => {
    expect(lower).toContain('create policy profile_media_delete on storage.objects for delete to authenticated');
    expect(lower).toContain("bucket_id in ('avatars', 'banners')");
    expect(sql).toContain('(storage.foldername(name))[1] = auth.uid()::text');
  });
});

describe('Направление A: защита маршрута /profile/library', () => {
  it('/profile/library защищён, публичные профили и локальные вкладки — нет', () => {
    expect(isProtectedPath('/profile/library')).toBe(true);
    expect(isProtectedPath('/profile/library/')).toBe(true);
    for (const p of ['/profile/settings', '/profile/list', '/profile/kirito', '/profile/kirito/library']) {
      expect(isProtectedPath(p), p).toBe(false);
    }
    expect(safeNextPath('/profile/library')).toBe('/profile/library');
  });
});
