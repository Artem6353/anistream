import { apiError, apiOk, getAuthContext } from '@/lib/auth/route-helpers';
import { clampFeedLimit, parseFeedCursor } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

/** GET /api/feed?before=<id>&limit=20 — лента подписок (приватность, блокировки, курсор). */
export async function GET(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const params = new URL(request.url).searchParams;
  const rawBefore = params.get('before');
  const before = parseFeedCursor(rawBefore);
  if (rawBefore && before === null) return apiError(400, 'Некорректный курсор ленты');
  const limit = clampFeedLimit(params.get('limit'));
  const { data, error } = await ctx.supabase.rpc('social_feed', { p_before_id: before, p_limit: limit });
  if (error) return apiError(500, 'Не удалось загрузить ленту');
  const result = (data ?? {}) as { items?: unknown[]; next_cursor?: number | string | null };
  const items = Array.isArray(result.items) ? result.items : [];
  const nextCursor = result.next_cursor === null || result.next_cursor === undefined ? null : String(result.next_cursor);
  return apiOk({ items, nextCursor, hasMore: nextCursor !== null });
}
