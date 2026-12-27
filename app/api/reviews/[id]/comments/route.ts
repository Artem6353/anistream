import { randomUUID } from 'node:crypto';
import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { createServerSupabase } from '@/lib/supabase/server';
import { isValidUuid, toReviewDto, validateCommentInput, type ReviewDbRow } from '@/lib/social/validation';
import { emitActivity, safeActivityPreview } from '@/lib/social/activity';

export const dynamic = 'force-dynamic';

const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

/** GET /api/reviews/[id]/comments — комментарии к отзыву/оценке (спойлеры скрыты). */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!ID_RE.test(id)) return apiError(400, 'Некорректный идентификатор');
  const supabase = await createServerSupabase();
  if (!supabase) return apiError(503, 'Сервис временно недоступен');
  const { data, error } = await supabase.rpc('social_comments_list', { p_review_id: id });
  if (error) return apiError(500, 'Не удалось загрузить комментарии');
  return apiOk({ comments: Array.isArray(data) ? data : [] });
}

/** POST /api/reviews/[id]/comments — комментарий или ответ (глубина ответов — 1). */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!ID_RE.test(id)) return apiError(400, 'Некорректный идентификатор');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const parsed = validateCommentInput(body);
  if (!parsed.ok) return apiError(400, 'Проверьте поля комментария', { fields: parsed.fields });
  const { text, isSpoiler, replyToId } = parsed.value;

  const { data: rootData, error: rootError } = await ctx.supabase
    .from('reviews')
    .select('id, kind, slug, parent, user_id, deleted_at')
    .eq('id', id)
    .maybeSingle();
  if (rootError) return apiError(500, 'Не удалось загрузить отзыв');
  const root = rootData as { id: string; kind?: string | null; slug?: string | null; parent?: string | null; user_id?: string | null; deleted_at?: string | null } | null;
  if (!root || root.deleted_at || root.parent) return apiError(404, 'Отзыв не найден');

  if (root.user_id && root.user_id !== ctx.user.id && isValidUuid(root.user_id)) {
    const { data: blocked } = await ctx.supabase.rpc('social_blocked', { p_a: ctx.user.id, p_b: root.user_id });
    if (blocked === true) return apiError(403, 'Действие недоступно');
  }
  if (replyToId) {
    const { data: parentComment, error: parentError } = await ctx.supabase
      .from('reviews')
      .select('id, parent, deleted_at')
      .eq('id', replyToId)
      .eq('parent', id)
      .maybeSingle();
    if (parentError) return apiError(500, 'Не удалось проверить комментарий');
    const pc = parentComment as { id: string; deleted_at?: string | null } | null;
    if (!pc || pc.deleted_at) return apiError(400, 'Комментарий для ответа не найден');
  }

  const now = new Date();
  const row = {
    id: randomUUID(),
    kind: root.kind === 'comics' ? 'comics' : 'anime',
    slug: root.slug ?? '',
    name: 'Участник',
    rating: null,
    text,
    is_spoiler: isSpoiler,
    ts: now.getTime(),
    likes: 0,
    dislikes: 0,
    parent: root.id,
    reply_to_id: replyToId,
    user_id: ctx.user.id,
    updated_at: now.toISOString(),
  };
  const { data, error } = await ctx.supabase
    .from('reviews')
    .insert(row)
    .select('id, kind, slug, parent, reply_to_id, rating, text, is_spoiler, likes, dislikes, user_id, ts, updated_at, deleted_at')
    .maybeSingle();
  if (error) return apiError(500, 'Не удалось отправить комментарий');
  await emitActivity(ctx.supabase, {
    type: 'comment',
    kind: row.kind as 'anime' | 'comics',
    workId: row.slug,
    dedupeKey: `comment:${ctx.user.id}:${row.id}`,
    payload: { review_id: root.id, comment_id: row.id, ...safeActivityPreview(text, isSpoiler) },
  });
  const dto = toReviewDto({ ...(data as ReviewDbRow) }, ctx.user.id);
  return apiOk({ comment: { ...dto, parent: root.id, reply_to_id: replyToId } }, 201);
}
