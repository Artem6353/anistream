import { supabaseConfigured } from '@/lib/supabase/env';
import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { mergeSettings, sanitizeSettings, validateProfilePatch, type SafeProfile, type Visibility } from '@/lib/account/validation';
import { toSafeProfile } from '@/lib/account/data';

export const dynamic = 'force-dynamic';

const PROFILE_COLUMNS =
  'username, display_name, bio, avatar_url, banner_url, visibility, language, timezone, settings, created_at, updated_at';

/** GET /api/profile — собственный профиль и настройки (без email). */
export async function GET() {
  if (!supabaseConfigured()) return apiError(503, 'Supabase не настроен');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { data, error } = await ctx.supabase.from('profiles').select(PROFILE_COLUMNS).maybeSingle();
  if (error) return apiError(500, 'Не удалось загрузить профиль');
  return apiOk({ profile: toSafeProfile(data) });
}

/** PATCH /api/profile — обновление только собственного профиля (user_id берётся из сессии). */
export async function PATCH(request: Request) {
  if (!supabaseConfigured()) return apiError(503, 'Supabase не настроен');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');

  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const validationError = validateProfilePatch(body);
  if (validationError) return apiError(400, validationError);

  const { supabase, user } = ctx;
  const { data: currentRow, error: readError } = await supabase.from('profiles').select(PROFILE_COLUMNS).maybeSingle();
  if (readError) return apiError(500, 'Не удалось загрузить профиль');
  const current = toSafeProfile(currentRow);

  const nowIso = new Date().toISOString();
  const patch: Record<string, unknown> = { updated_at: nowIso };
  if (typeof body.username === 'string') patch.username = body.username.trim();
  if (body.displayName !== undefined) {
    const name = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    patch.display_name = name || null;
  }
  if (typeof body.bio === 'string') patch.bio = body.bio.trim();
  if (typeof body.visibility === 'string') patch.visibility = body.visibility as Visibility;
  if (typeof body.language === 'string') patch.language = body.language;
  if (typeof body.timezone === 'string') patch.timezone = body.timezone;
  if (body.settings && typeof body.settings === 'object') {
    patch.settings = mergeSettings(current?.settings ?? {}, body.settings);
  }
  if (body.avatarUrl !== undefined) {
    patch.avatar_url = typeof body.avatarUrl === 'string' && body.avatarUrl ? body.avatarUrl : null;
  }

  let saved: unknown = null;
  if (current) {
    const { data, error } = await supabase.from('profiles').update(patch).eq('user_id', user.id).select(PROFILE_COLUMNS).maybeSingle();
    if (error) {
      if (error.code === '23505' || error.message.includes('duplicate key')) {
        return apiError(409, 'Этот ник уже занят — выберите другой', { fields: { username: 'Ник занят' } });
      }
      if (error.code === '23514') return apiError(400, 'Некоторые поля не прошли проверку');
      return apiError(500, 'Не удалось сохранить профиль');
    }
    saved = data;
  } else {
    const insertRow: Record<string, unknown> = {
      user_id: user.id,
      username: patch.username ?? null,
      display_name: patch.display_name ?? null,
      avatar_url: patch.avatar_url ?? null,
      bio: patch.bio ?? '',
      visibility: patch.visibility ?? 'public',
      language: patch.language ?? 'ru',
      timezone: patch.timezone ?? 'Europe/Moscow',
      settings: patch.settings ?? sanitizeSettings(null),
      updated_at: nowIso,
    };
    const { data, error } = await supabase.from('profiles').insert(insertRow).select(PROFILE_COLUMNS).maybeSingle();
    if (error) {
      if (error.code === '23505' || error.message.includes('duplicate key')) {
        return apiError(409, 'Этот ник уже занят — выберите другой', { fields: { username: 'Ник занят' } });
      }
      return apiError(500, 'Не удалось сохранить профиль');
    }
    saved = data;
  }

  return apiOk({ profile: toSafeProfile(saved as Parameters<typeof toSafeProfile>[0]) as SafeProfile | null });
}
