import { NextResponse } from 'next/server';
import { apiError } from '@/lib/auth/route-helpers';
import { verifyCronSecret } from '@/lib/automation/cron-auth';
import { createAdminSupabase } from '@/lib/supabase/admin';
import { createSupabaseAutomationStore } from '@/lib/automation/store';
import { summarizeAutomationStatus } from '@/lib/automation/status';
import { log } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/automation/status — мониторинг заданий (секрет cron, fail-closed). */
export async function GET(request: Request) {
  const auth = verifyCronSecret(request);
  if (auth === 'missing_config') return apiError(503, 'Автоматизация не настроена: не задан секрет задания');
  if (auth === 'unauthorized') return apiError(401, 'Неверный секрет задания');

  const admin = createAdminSupabase();
  if (!admin) return apiError(503, 'Supabase не настроен на сервере');
  try {
    const store = createSupabaseAutomationStore(admin);
    const now = new Date();
    const snapshot = await store.statusSnapshot(now.toISOString());
    const status = summarizeAutomationStatus(snapshot);
    return NextResponse.json({ ok: true, status }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    log('error', 'automation status failed', { error: error instanceof Error ? error.message.slice(0, 200) : 'unknown' });
    return apiError(500, 'Не удалось получить статус автоматизации');
  }
}
