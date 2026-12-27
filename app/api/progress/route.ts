import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { unitForKind, validateProgressInput, type WorkKind } from '@/lib/account/library';
import { emitActivity } from '@/lib/social/activity';

export const dynamic = 'force-dynamic';

/** GET /api/progress — прогресс текущего пользователя (для «Продолжить» и синхронизации). */
export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { data, error } = await ctx.supabase
    .from('user_progress')
    .select('kind, work_id, unit, unit_number, position_seconds, duration_seconds, page, total_pages, completed, client_updated_at, updated_at')
    .order('updated_at', { ascending: false })
    .limit(500);
  if (error) return apiError(500, 'Не удалось загрузить прогресс');
  return apiOk({ progress: data ?? [] });
}

/**
 * PUT /api/progress — идемпотентная запись прогресса через RPC upsert_user_progress.
 * Слияние конфликтов (устаревшее устройство, повтор, будущее время) делает БД;
 * user_id всегда берётся из auth.uid() — гостевых и чужих строк не бывает.
 */
export async function PUT(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');

  const validation = validateProgressInput(body);
  if (validation) return apiError(400, validation);

  const kind = body.kind as WorkKind;
  const { data, error } = await ctx.supabase.rpc('upsert_user_progress', {
    p_kind: kind,
    p_work_id: (body.work_id as string).trim(),
    p_unit: unitForKind(kind),
    p_unit_number: body.unit_number as number,
    p_position_seconds: (body.position_seconds as number | undefined) ?? 0,
    p_duration_seconds: (body.duration_seconds as number | undefined) ?? 0,
    p_page: (body.page as number | undefined) ?? 0,
    p_total_pages: (body.total_pages as number | undefined) ?? 0,
    p_completed: (body.completed as boolean | undefined) ?? false,
    p_client_updated_at: (body.client_updated_at as string | undefined) ?? new Date().toISOString(),
  });
  if (error) {
    const message = error.message ?? '';
    if (message.includes('authentication required')) return apiError(401, 'Нужно войти в аккаунт');
    if (message.includes('invalid')) return apiError(400, 'Некорректные данные прогресса');
    return apiError(500, 'Не удалось сохранить прогресс');
  }
  const row = Array.isArray(data) ? data[0] : data;
  const workId = (body.work_id as string).trim();
  await emitActivity(ctx.supabase, {
    type: 'watch',
    kind,
    workId,
    dedupeKey: `watch:${ctx.user.id}:${kind}:${workId}:${unitForKind(kind)}:${body.unit_number}`,
    payload: { unit: unitForKind(kind), unit_number: body.unit_number, completed: body.completed === true },
  });
  return apiOk({ progress: row });
}
