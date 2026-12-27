import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { isValidUuid } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

/** POST /api/reviews/[id]/reactions — лайк/дизлайк (повторный клик снимает реакцию). */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!ID_RE.test(id)) return apiError(400, 'Некорректный идентификатор');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  const kind = body?.kind;
  if (kind !== 'like' && kind !== 'dislike') return apiError(400, 'kind должен быть like или dislike');

  const { data: target, error: targetError } = await ctx.supabase
    .from('reviews')
    .select('id, user_id, deleted_at')
    .eq('id', id)
    .maybeSingle();
  if (targetError) return apiError(500, 'Не удалось загрузить отзыв');
  const row = target as { id: string; user_id?: string | null; deleted_at?: string | null } | null;
  if (!row || row.deleted_at) return apiError(404, 'Отзыв не найден');
  if (row.user_id && row.user_id !== ctx.user.id && isValidUuid(row.user_id)) {
    const { data: blocked } = await ctx.supabase.rpc('social_blocked', { p_a: ctx.user.id, p_b: row.user_id });
    if (blocked === true) return apiError(403, 'Действие недоступно');
  }

  const { data: existing, error: existingError } = await ctx.supabase
    .from('review_reactions')
    .select('kind')
    .eq('review_id', id)
    .eq('user_id', ctx.user.id)
    .maybeSingle();
  if (existingError) return apiError(500, 'Не удалось проверить реакцию');
  const prev = (existing as { kind?: string } | null)?.kind ?? null;
  let next: 'like' | 'dislike' | null = kind;

  if (prev === kind) {
    const { error } = await ctx.supabase.from('review_reactions').delete().eq('review_id', id).eq('user_id', ctx.user.id);
    if (error) return apiError(500, 'Не удалось снять реакцию');
    next = null;
  } else if (prev === null) {
    const { error } = await ctx.supabase.from('review_reactions').insert({ review_id: id, user_id: ctx.user.id, kind });
    if (error) return apiError(500, 'Не удалось сохранить реакцию');
  } else {
    const { error } = await ctx.supabase.from('review_reactions').update({ kind }).eq('review_id', id).eq('user_id', ctx.user.id);
    if (error) return apiError(500, 'Не удалось изменить реакцию');
  }

  const { data: refreshed, error: refreshError } = await ctx.supabase.from('reviews').select('likes, dislikes').eq('id', id).maybeSingle();
  if (refreshError) return apiError(500, 'Не удалось обновить счётчики');
  const counts = (refreshed ?? {}) as { likes?: number; dislikes?: number };
  return apiOk({ likes: Number(counts.likes ?? 0), dislikes: Number(counts.dislikes ?? 0), myReaction: next });
}
