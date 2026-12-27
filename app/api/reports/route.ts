import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { validateReportInput } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

/** POST /api/reports — жалоба на отзыв, комментарий, профиль, клуб или пост клуба. */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const parsed = validateReportInput(body);
  if (!parsed.ok) return apiError(400, 'Проверьте поля жалобы', { fields: parsed.fields });
  const { targetType, targetId, reason, details } = parsed.value;
  const { error } = await ctx.supabase.from('content_reports').insert({
    reporter_id: ctx.user.id,
    target_type: targetType,
    target_id: targetId,
    reason,
    details,
  });
  if (error) {
    if (error.code === '23505') return apiOk({ reported: true, duplicate: true });
    return apiError(500, 'Не удалось отправить жалобу');
  }
  return apiOk({ reported: true, duplicate: false }, 201);
}
