import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { isValidKind, isValidWorkId, type WorkKind } from '@/lib/account/library';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownList(ctx: NonNullable<Awaited<ReturnType<typeof getAuthContext>>>, id: string): Promise<{ ok: true } | { ok: false; response: Response }> {
  const { data, error } = await ctx.supabase.from('user_lists').select('id').eq('id', id).maybeSingle();
  if (error) return { ok: false, response: apiError(500, 'Не удалось проверить список') };
  if (!data) return { ok: false, response: apiError(404, 'Список не найден') };
  return { ok: true };
}

/**
 * POST /api/lists/[id]/items — добавить произведение в свой список или переместить его
 * (position). Повторный вызов идемпотентен: уникальность (list_id, kind, work_id).
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { id } = await params;
  if (!UUID_RE.test(id)) return apiError(400, 'Некорректный идентификатор списка');
  const guard = await ownList(ctx, id);
  if (!guard.ok) return guard.response;

  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const kind = body.kind;
  const workId = typeof body.work_id === 'string' ? body.work_id.trim() : body.work_id;
  if (!isValidKind(kind) || !isValidWorkId(workId)) return apiError(400, 'Некорректное произведение');
  let position = body.position;
  if (position !== undefined && (typeof position !== 'number' || !Number.isInteger(position) || position < 0 || position > 100000)) {
    return apiError(400, 'Некорректная позиция');
  }
  if (position === undefined) {
    const { data: last } = await ctx.supabase
      .from('user_list_items')
      .select('position')
      .eq('list_id', id)
      .order('position', { ascending: false })
      .limit(1)
      .maybeSingle();
    position = ((last as { position?: number } | null)?.position ?? -1) + 1;
  }

  const { error } = await ctx.supabase
    .from('user_list_items')
    .upsert({ list_id: id, kind: kind as WorkKind, work_id: workId, position }, { onConflict: 'list_id,kind,work_id' });
  if (error) return apiError(500, 'Не удалось добавить в список');
  await ctx.supabase.from('user_lists').update({ updated_at: new Date().toISOString() }).eq('id', id);

  return apiOk({ item: { kind, work_id: workId, position } });
}

/** DELETE /api/lists/[id]/items?kind=&work_id= — убрать произведение из списка. */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { id } = await params;
  if (!UUID_RE.test(id)) return apiError(400, 'Некорректный идентификатор списка');
  const url = new URL(request.url);
  const kind = url.searchParams.get('kind');
  const workId = url.searchParams.get('work_id');
  if (!isValidKind(kind) || !isValidWorkId(workId)) return apiError(400, 'Некорректные параметры');
  const guard = await ownList(ctx, id);
  if (!guard.ok) return guard.response;
  const { error } = await ctx.supabase.from('user_list_items').delete().eq('list_id', id).eq('kind', kind).eq('work_id', workId);
  if (error) return apiError(500, 'Не удалось удалить из списка');
  await ctx.supabase.from('user_lists').update({ updated_at: new Date().toISOString() }).eq('id', id);
  return apiOk({ removed: true });
}
