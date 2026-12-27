import { randomUUID } from 'node:crypto';
import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { createServerSupabase } from '@/lib/supabase/server';
import { isValidKind, isValidWorkId } from '@/lib/account/library';
import { normalizeSort, toReviewDto, validateReviewInput, type ReviewDbRow } from '@/lib/social/validation';
import { emitActivity, safeActivityPreview } from '@/lib/social/activity';

export const dynamic = 'force-dynamic';

/** GET /api/reviews?kind=anime&work_id=slug&sort=new|rating|helpful — отзывы с рейтингом (спойлеры скрыты). */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const kind = params.get('kind');
  const workId = params.get('work_id');
  if (!isValidKind(kind) || !isValidWorkId(workId)) return apiError(400, 'Некорректные kind или work_id');
  const sort = normalizeSort(params.get('sort'));
  const limit = Math.max(1, Math.min(50, Number.parseInt(params.get('limit') ?? '20', 10) || 20));
  const offset = Math.max(0, Math.min(1000, Number.parseInt(params.get('offset') ?? '0', 10) || 0));
  const supabase = await createServerSupabase();
  if (!supabase) return apiError(503, 'Сервис временно недоступен');
  const { data, error } = await supabase.rpc('social_reviews_list', {
    p_kind: kind,
    p_work_id: workId,
    p_sort: sort,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) return apiError(500, 'Не удалось загрузить отзывы');
  const result = (data ?? {}) as { items?: unknown[]; total?: number; count?: number; average?: number };
  return apiOk({
    reviews: Array.isArray(result.items) ? result.items : [],
    total: Number(result.total ?? 0),
    count: Number(result.count ?? result.total ?? 0),
    average: Number(result.average ?? 0),
    sort,
  });
}

/** POST /api/reviews — создать отзыв/оценку. Одна активная оценка пользователя на произведение. */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const parsed = validateReviewInput(body);
  if (!parsed.ok) return apiError(400, 'Проверьте поля отзыва', { fields: parsed.fields });
  const { kind, workId, rating, text, isSpoiler } = parsed.value;

  const { data: existing, error: existingError } = await ctx.supabase
    .from('reviews')
    .select('id')
    .eq('user_id', ctx.user.id)
    .eq('kind', kind)
    .eq('slug', workId)
    .is('parent', null)
    .not('rating', 'is', null)
    .is('deleted_at', null)
    .maybeSingle();
  if (existingError) return apiError(500, 'Не удалось проверить отзыв');
  if (existing?.id) return apiError(409, 'Вы уже оценили это произведение — измените существующий отзыв', { existingId: existing.id });

  const now = new Date();
  const { data: profile } = await ctx.supabase.from('profiles').select('username, display_name, avatar_url').maybeSingle();
  const prof = (profile ?? {}) as { username?: string | null; display_name?: string | null; avatar_url?: string | null };
  const row = {
    id: randomUUID(),
    kind,
    slug: workId,
    name: prof.username ?? 'Участник',
    rating,
    text,
    is_spoiler: isSpoiler,
    ts: now.getTime(),
    likes: 0,
    dislikes: 0,
    parent: null,
    reply_to_id: null,
    user_id: ctx.user.id,
    updated_at: now.toISOString(),
  };
  const { data, error } = await ctx.supabase
    .from('reviews')
    .insert(row)
    .select('id, kind, slug, rating, text, is_spoiler, likes, dislikes, parent, reply_to_id, user_id, ts, updated_at, deleted_at')
    .maybeSingle();
  if (error) {
    if (error.code === '23505') return apiError(409, 'Вы уже оценили это произведение');
    return apiError(500, 'Не удалось сохранить отзыв');
  }
  const dto = toReviewDto({ ...(data as ReviewDbRow), author: prof }, ctx.user.id);
  await emitActivity(ctx.supabase, {
    type: 'review',
    kind,
    workId,
    dedupeKey: `review:${ctx.user.id}:${kind}:${workId}`,
    payload: { review_id: row.id, rating, ...safeActivityPreview(text, isSpoiler) },
  });
  return apiOk({ review: dto }, 201);
}
