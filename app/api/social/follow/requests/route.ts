import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { isValidUsername } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

/** POST /api/social/follow/requests — принять или отклонить заявку на подписку. */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  const username = body?.username;
  if (!isValidUsername(username)) return apiError(400, 'Некорректный ник');
  if (typeof body?.accept !== 'boolean') return apiError(400, 'Поле accept должно быть boolean');
  const { data, error } = await ctx.supabase.rpc('social_respond_follow', { p_username: username, p_accept: body.accept });
  if (error) {
    const message = error.message ?? '';
    if (message.includes('user not found')) return apiError(404, 'Пользователь не найден');
    if (message.includes('request not found')) return apiError(404, 'Заявка не найдена');
    if (message.includes('blocked')) return apiError(403, 'Действие недоступно');
    if (message.includes('authentication required')) return apiError(401, 'Нужно войти в аккаунт');
    return apiError(500, 'Не удалось обработать заявку');
  }
  return apiOk({ status: (data as { status?: string } | null)?.status === 'accepted' ? 'accepted' : 'rejected' });
}
