import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { isValidKind, isValidWorkId } from '@/lib/account/library';
import { validateFeedbackInput } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

/** GET /api/recommendations/feedback — моя обратная связь по рекомендациям. */
export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { data, error } = await ctx.supabase
    .from('recommendation_feedback')
    .select('kind, work_id, action, created_at')
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) return apiError(500, 'Не удалось загрузить обратную связь');
  return apiOk({ feedback: data ?? [] });
}

/** POST /api/recommendations/feedback — «не интересно», скрыть, уже просмотрено, меньше такого. */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const parsed = validateFeedbackInput(body);
  if (!parsed.ok) return apiError(400, 'Проверьте поля', { fields: parsed.fields });
  const { kind, workId, action } = parsed.value;
  const { error } = await ctx.supabase
    .from('recommendation_feedback')
    .upsert({ user_id: ctx.user.id, kind, work_id: workId, action }, { onConflict: 'user_id,kind,work_id,action', ignoreDuplicates: true });
  if (error) return apiError(500, 'Не удалось сохранить обратную связь');
  return apiOk({ saved: true, kind, work_id: workId, action });
}

/** DELETE /api/recommendations/feedback?kind=&work_id= — сбросить всю обратную связь по произведению. */
export async function DELETE(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const params = new URL(request.url).searchParams;
  const kind = params.get('kind');
  const workId = params.get('work_id');
  if (!isValidKind(kind) || !isValidWorkId(workId)) return apiError(400, 'Некорректные kind или work_id');
  const { error } = await ctx.supabase.from('recommendation_feedback').delete().eq('kind', kind).eq('work_id', workId);
  if (error) return apiError(500, 'Не удалось сбросить обратную связь');
  return apiOk({ cleared: true });
}
