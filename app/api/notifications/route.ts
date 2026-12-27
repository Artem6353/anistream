import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { notificationsFromRows, type NotificationRow } from '@/lib/notifications/format';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SELECT_COLUMNS = 'id, type, category, title, body, link, entity_kind, entity_id, priority, read_at, archived_at, cancelled_at, created_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IDS = 200;

function parseIds(value: unknown): string[] | null {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? [value] : null;
  if (!raw || raw.length < 1 || raw.length > MAX_IDS) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !UUID_RE.test(item)) return null;
    out.push(item);
  }
  return [...new Set(out)];
}

/** GET /api/notifications?filter=all|unread|archived&limit=&cursor= — центр уведомлений. */
export async function GET(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  const url = new URL(request.url);
  const filterRaw = url.searchParams.get('filter') ?? 'all';
  const filter = filterRaw === 'unread' || filterRaw === 'archived' ? filterRaw : 'all';
  const limitRaw = Number(url.searchParams.get('limit') ?? 20);
  const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.trunc(limitRaw))) : 20;
  const cursor = url.searchParams.get('cursor');
  const cursorValid = cursor && !Number.isNaN(Date.parse(cursor)) ? cursor : null;

  try {
    let query = supabase
      .from('notifications')
      .select(SELECT_COLUMNS)
      .eq('user_id', user.id)
      .is('cancelled_at', null);
    if (filter === 'unread') query = query.is('read_at', null).is('archived_at', null);
    else if (filter === 'archived') query = query.not('archived_at', 'is', null);
    else query = query.is('archived_at', null);
    if (cursorValid) query = query.lt('created_at', cursorValid);
    const listRes = await query.order('created_at', { ascending: false }).limit(limit + 1);
    if (listRes.error) return apiError(500, 'Не удалось загрузить уведомления');

    const rows = (listRes.data ?? []) as unknown as NotificationRow[];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const notifications = notificationsFromRows(pageRows);
    const nextCursor = hasMore && pageRows.length ? pageRows[pageRows.length - 1].created_at : null;

    const countRes = await supabase
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .is('read_at', null)
      .is('archived_at', null)
      .is('cancelled_at', null);
    const unreadCount = countRes.error ? notifications.filter((n) => !n.read).length : Number(countRes.count ?? 0);

    return apiOk({ notifications, unreadCount, nextCursor });
  } catch {
    return apiError(500, 'Не удалось загрузить уведомления');
  }
}

/** PATCH /api/notifications — прочитать/вернуть в непрочитанные/архивировать (одно или все). */
export async function PATCH(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const action = typeof body.action === 'string' ? body.action : '';
  const nowIso = new Date().toISOString();

  try {
    if (action === 'read_all' || action === 'archive_all') {
      let query = supabase
        .from('notifications')
        .update(action === 'read_all' ? { read_at: nowIso } : { archived_at: nowIso })
        .eq('user_id', user.id)
        .is('cancelled_at', null)
        .is(action === 'read_all' ? 'read_at' : 'archived_at', null);
      if (action === 'read_all') query = query.is('archived_at', null);
      const res = await query.select('id');
      if (res.error) return apiError(500, 'Не удалось обновить уведомления');
      return apiOk({ updated: (res.data ?? []).length });
    }

    const ids = parseIds(body.ids ?? (body.id !== undefined ? [body.id] : undefined));
    if (!ids) return apiError(400, 'Некорректный список уведомлений');

    let patch: Record<string, unknown>;
    if (action === 'read') patch = { read_at: nowIso };
    else if (action === 'unread') patch = { read_at: null };
    else if (action === 'archive') patch = { archived_at: nowIso };
    else if (action === 'unarchive') patch = { archived_at: null };
    else return apiError(400, 'Неизвестное действие');

    const res = await supabase.from('notifications').update(patch).eq('user_id', user.id).in('id', ids).select('id');
    if (res.error) return apiError(500, 'Не удалось обновить уведомления');
    return apiOk({ updated: (res.data ?? []).length });
  } catch {
    return apiError(500, 'Не удалось обновить уведомления');
  }
}

/** DELETE /api/notifications?id=... или {ids:[...]} — скрыть/удалить уведомления пользователя. */
export async function DELETE(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  let ids: string[] | null = null;
  const url = new URL(request.url);
  const queryId = url.searchParams.get('id');
  if (queryId) ids = parseIds([queryId]);
  else {
    const body = await readJson(request);
    ids = parseIds(body?.ids ?? (body?.id !== undefined ? [body.id] : undefined));
  }
  if (!ids) return apiError(400, 'Некорректный список уведомлений');

  try {
    const res = await supabase.from('notifications').delete().eq('user_id', user.id).in('id', ids).select('id');
    if (res.error) return apiError(500, 'Не удалось удалить уведомления');
    return apiOk({ deleted: (res.data ?? []).length });
  } catch {
    return apiError(500, 'Не удалось удалить уведомления');
  }
}
