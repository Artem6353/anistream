import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { validateListInput } from '@/lib/account/library';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PATCH /api/lists/[id] — переименовать/изменить описание/публичность своего списка. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { id } = await params;
  if (!UUID_RE.test(id)) return apiError(400, 'Некорректный идентификатор списка');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const validation = validateListInput(body, { partial: true });
  if (validation) return apiError(400, validation);

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (typeof body.title === 'string') patch.title = body.title.trim();
  if (typeof body.description === 'string') patch.description = body.description.trim();
  if (typeof body.is_public === 'boolean') patch.is_public = body.is_public;
  for (const key of Object.keys(body)) {
    if (!['title', 'description', 'is_public'].includes(key)) return apiError(400, `Неизвестное поле: ${key}`);
  }

  const { data, error } = await ctx.supabase
    .from('user_lists')
    .update(patch)
    .eq('id', id)
    .select('id, title, description, is_public, created_at, updated_at')
    .maybeSingle();
  if (error) return apiError(500, 'Не удалось сохранить список');
  if (!data) return apiError(404, 'Список не найден');
  return apiOk({ list: data });
}

/** DELETE /api/lists/[id] — удалить свой список (элементы уходят каскадом). */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { id } = await params;
  if (!UUID_RE.test(id)) return apiError(400, 'Некорректный идентификатор списка');
  const { data, error } = await ctx.supabase.from('user_lists').delete().eq('id', id).select('id').maybeSingle();
  if (error) return apiError(500, 'Не удалось удалить список');
  if (!data) return apiError(404, 'Список не найден');
  return apiOk({ removed: true });
}
