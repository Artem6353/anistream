import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { isValidUsername } from '@/lib/social/validation';
import { emitActivity } from '@/lib/social/activity';

export const dynamic = 'force-dynamic';

function mapFollowError(message: string): { status: number; error: string } {
  if (message.includes('user not found')) return { status: 404, error: 'Пользователь не найден' };
  if (message.includes('cannot follow self')) return { status: 400, error: 'Нельзя подписаться на себя' };
  if (message.includes('blocked')) return { status: 403, error: 'Действие недоступно' };
  if (message.includes('authentication required')) return { status: 401, error: 'Нужно войти в аккаунт' };
  return { status: 500, error: 'Не удалось изменить подписку' };
}

/** POST /api/social/follow — подписаться (для закрытого профиля создаётся заявка). */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  const username = body?.username;
  if (!isValidUsername(username)) return apiError(400, 'Некорректный ник');
  const { data, error } = await ctx.supabase.rpc('social_follow', { p_username: username });
  if (error) {
    const mapped = mapFollowError(error.message ?? '');
    return apiError(mapped.status, mapped.error);
  }
  const status = (data as { status?: string } | null)?.status === 'pending' ? 'pending' : 'accepted';
  if (status === 'accepted') {
    await emitActivity(ctx.supabase, {
      type: 'follow',
      dedupeKey: `follow:${ctx.user.id}:${username.toLowerCase()}`,
    });
  }
  return apiOk({ status, username });
}

/** DELETE /api/social/follow?username= — отписаться (или отозвать заявку). */
export async function DELETE(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  let username: unknown = new URL(request.url).searchParams.get('username');
  if (!username) {
    const body = await readJson(request);
    username = body?.username;
  }
  if (!isValidUsername(username)) return apiError(400, 'Некорректный ник');
  const { error } = await ctx.supabase.rpc('social_unfollow', { p_username: username });
  if (error) {
    const mapped = mapFollowError(error.message ?? '');
    return apiError(mapped.status, mapped.error);
  }
  return apiOk({ status: 'none', username });
}
