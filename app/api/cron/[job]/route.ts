import { NextResponse } from 'next/server';
import { apiError } from '@/lib/auth/route-helpers';
import { verifyCronSecret } from '@/lib/automation/cron-auth';
import { executeAutomationJob } from '@/lib/automation/jobs';
import { isAutomationJob } from '@/lib/automation/store';
import { log } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/cron/<job> — запуск задания автоматизации (releases|deliveries|digests|cleanup).
 * Защищён секретом AUTOMATION_CRON_SECRET (x-cron-secret или Authorization: Bearer).
 * Fail-closed: без настроенного секрета эндпоинт недоступен (503).
 */
export async function POST(request: Request, context: { params: Promise<{ job: string }> }) {
  const auth = verifyCronSecret(request);
  if (auth === 'missing_config') return apiError(503, 'Автоматизация не настроена: не задан секрет задания');
  if (auth === 'unauthorized') return apiError(401, 'Неверный секрет задания');

  const { job } = await context.params;
  if (!isAutomationJob(job)) return apiError(400, 'Неизвестное задание автоматизации');

  try {
    const result = await executeAutomationJob(job);
    const ok = result.status !== 'failed';
    return NextResponse.json({ ok, result }, { status: ok ? 200 : 500, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown';
    if (message === 'supabase_not_configured') return apiError(503, 'Supabase не настроен на сервере');
    log('error', 'cron job crashed', { job, error: message.slice(0, 200) });
    return apiError(500, 'Задание завершилось с ошибкой');
  }
}
