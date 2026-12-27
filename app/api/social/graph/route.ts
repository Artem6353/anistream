import { apiError, apiOk, getAuthContext } from '@/lib/auth/route-helpers';
import { createServerSupabase } from '@/lib/supabase/server';
import { isValidUsername } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

/** GET /api/social/graph?username= — подписчики/подписки и состояние зрителя (без user_id). */
export async function GET(request: Request) {
  const username = new URL(request.url).searchParams.get('username');
  if (!isValidUsername(username)) return apiError(400, 'Некорректный ник');
  const ctx = await getAuthContext();
  const supabase = ctx?.supabase ?? (await createServerSupabase());
  if (!supabase) return apiError(503, 'Сервис временно недоступен');
  const { data, error } = await supabase.rpc('social_graph', { p_username: username });
  if (error) return apiError(500, 'Не удалось загрузить подписки');
  if (!data) return apiError(404, 'Профиль не найден');
  return apiOk({ graph: data });
}
