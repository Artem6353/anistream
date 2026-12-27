import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { isValidUsername } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

/** POST /api/social/block — заблокировать/разблокировать пользователя (блок сильнее подписок). */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  const username = body?.username;
  if (!isValidUsername(username)) return apiError(400, 'Некорректный ник');
  if (body?.blocked !== undefined && typeof body.blocked !== 'boolean') return apiError(400, 'Поле blocked должно быть boolean');
  const blocked = body?.blocked !== false;
  const { data, error } = await ctx.supabase.rpc('social_block', { p_username: username, p_block: blocked });
  if (error) {
    const message = error.message ?? '';
    if (message.includes('user not found')) return apiError(404, 'Пользователь не найден');
    if (message.includes('cannot block self')) return apiError(400, 'Нельзя заблокировать себя');
    if (message.includes('authentication required')) return apiError(401, 'Нужно войти в аккаунт');
    return apiError(500, 'Не удалось изменить блокировку');
  }
  return apiOk({ blocked: (data as { blocked?: boolean } | null)?.blocked === true });
}
