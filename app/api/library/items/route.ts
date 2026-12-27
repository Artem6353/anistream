import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { isValidKind, isValidStatus, isValidWorkId, statusesForKind, validateLibraryItem, type LibraryStatus, type WorkKind } from '@/lib/account/library';

export const dynamic = 'force-dynamic';

/** GET /api/library/items — библиотека текущего пользователя. */
export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { data, error } = await ctx.supabase
    .from('user_library_items')
    .select('kind, work_id, status, is_favorite, created_at, updated_at')
    .order('updated_at', { ascending: false })
    .limit(1000);
  if (error) return apiError(500, 'Не удалось загрузить библиотеку');
  return apiOk({ items: data ?? [] });
}

/**
 * PUT /api/library/items — идемпотентно добавить/обновить произведение в библиотеке.
 * Уникальность (user_id, kind, work_id): повторный вызов не создаёт дубль.
 */
export async function PUT(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');

  const kind = body.kind;
  const workId = typeof body.work_id === 'string' ? body.work_id.trim() : body.work_id;
  const input = {
    kind: kind as WorkKind,
    work_id: workId as string,
    status: body.status as LibraryStatus | undefined,
    is_favorite: body.is_favorite as boolean | undefined,
  };
  const validation = validateLibraryItem(input);
  if (validation) return apiError(400, validation);

  const { supabase, user } = ctx;
  const { data: existing, error: readError } = await supabase
    .from('user_library_items')
    .select('kind, work_id, status, is_favorite, created_at, updated_at')
    .eq('kind', input.kind)
    .eq('work_id', input.work_id)
    .maybeSingle();
  if (readError) return apiError(500, 'Не удалось загрузить запись библиотеки');

  const nowIso = new Date().toISOString();
  const status: LibraryStatus = input.status ?? (existing?.status as LibraryStatus | undefined) ?? 'planned';
  if (!isValidStatus(status) || !statusesForKind(input.kind).includes(status)) {
    return apiError(400, 'Статус не подходит для этого типа произведения');
  }
  const isFavorite = input.is_favorite ?? Boolean(existing?.is_favorite);

  if (existing) {
    const { data, error } = await supabase
      .from('user_library_items')
      .update({ status, is_favorite: isFavorite, updated_at: nowIso })
      .eq('kind', input.kind)
      .eq('work_id', input.work_id)
      .select('kind, work_id, status, is_favorite, created_at, updated_at')
      .maybeSingle();
    if (error) return apiError(500, 'Не удалось обновить библиотеку');
    return apiOk({ item: data });
  }

  const { data, error } = await supabase
    .from('user_library_items')
    .insert({ user_id: user.id, kind: input.kind, work_id: input.work_id, status, is_favorite: isFavorite, updated_at: nowIso })
    .select('kind, work_id, status, is_favorite, created_at, updated_at')
    .maybeSingle();
  if (error) {
    if (error.code === '23505') return apiOk({ item: { kind: input.kind, work_id: input.work_id, status, is_favorite: isFavorite } });
    return apiError(500, 'Не удалось добавить в библиотеку');
  }
  return apiOk({ item: data });
}

/** DELETE /api/library/items?kind=&work_id= — убрать произведение из библиотеки. */
export async function DELETE(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const url = new URL(request.url);
  const kind = url.searchParams.get('kind');
  const workId = url.searchParams.get('work_id');
  if (!isValidKind(kind) || !isValidWorkId(workId)) return apiError(400, 'Некорректные параметры');
  const { error } = await ctx.supabase.from('user_library_items').delete().eq('kind', kind).eq('work_id', workId);
  if (error) return apiError(500, 'Не удалось удалить запись');
  return apiOk({ removed: true });
}
