import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { validateCommentInput, validateReviewInput, toReviewDto, type ReviewDbRow } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

/** PATCH /api/reviews/[id] — редактирование своего отзыва/комментария. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!ID_RE.test(id)) return apiError(400, 'Некорректный идентификатор');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');

  const { data: existing, error: readError } = await ctx.supabase
    .from('reviews')
    .select('id, kind, slug, parent, rating, text, is_spoiler, user_id, ts, likes, dislikes, deleted_at')
    .eq('id', id)
    .maybeSingle();
  if (readError) return apiError(500, 'Не удалось загрузить отзыв');
  const current = existing as ReviewDbRow | null;
  if (!current || current.deleted_at) return apiError(404, 'Отзыв не найден');
  if (current.user_id !== ctx.user.id) return apiError(403, 'Можно редактировать только свой отзыв');

  let patch: Record<string, unknown>;
  let nextText = current.text;
  let nextSpoiler = current.is_spoiler === true;
  let nextRating = current.rating;
  if (current.parent) {
    const parsed = validateCommentInput({
      text: body.text ?? current.text,
      is_spoiler: body.is_spoiler ?? current.is_spoiler,
      reply_to_id: null,
    });
    if (!parsed.ok) return apiError(400, 'Проверьте поля комментария', { fields: parsed.fields });
    patch = { text: parsed.value.text, is_spoiler: parsed.value.isSpoiler, updated_at: new Date().toISOString() };
    nextText = parsed.value.text;
    nextSpoiler = parsed.value.isSpoiler;
  } else {
    const parsed = validateReviewInput({
      kind: body.kind ?? current.kind,
      work_id: body.work_id ?? current.slug,
      rating: body.rating ?? current.rating,
      text: body.text ?? current.text,
      is_spoiler: body.is_spoiler ?? current.is_spoiler,
    });
    if (!parsed.ok) return apiError(400, 'Проверьте поля отзыва', { fields: parsed.fields });
    if (parsed.value.kind !== current.kind || parsed.value.workId !== current.slug) {
      return apiError(400, 'Произведение отзыва менять нельзя');
    }
    patch = {
      rating: parsed.value.rating,
      text: parsed.value.text,
      is_spoiler: parsed.value.isSpoiler,
      updated_at: new Date().toISOString(),
    };
    nextText = parsed.value.text;
    nextSpoiler = parsed.value.isSpoiler;
    nextRating = parsed.value.rating;
  }

  const { data, error } = await ctx.supabase
    .from('reviews')
    .update(patch)
    .eq('id', id)
    .eq('user_id', ctx.user.id)
    .select('id, kind, slug, parent, rating, text, is_spoiler, user_id, ts, likes, dislikes, updated_at, deleted_at')
    .maybeSingle();
  if (error) {
    if (error.code === '23505') return apiError(409, 'Оценка за это произведение уже существует');
    return apiError(500, 'Не удалось сохранить изменения');
  }
  return apiOk({ review: toReviewDto({ ...current, ...(data as ReviewDbRow), rating: nextRating, text: nextText, is_spoiler: nextSpoiler }, ctx.user.id) });
}

/** DELETE /api/reviews/[id] — мягкое удаление своего отзыва (вместе с комментариями) или комментария. */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!ID_RE.test(id)) return apiError(400, 'Некорректный идентификатор');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { data, error } = await ctx.supabase.rpc('social_delete_review', { p_id: id });
  if (error) return apiError(500, 'Не удалось удалить отзыв');
  if (data !== true) return apiError(404, 'Отзыв не найден');
  return apiOk({ deleted: true });
}
