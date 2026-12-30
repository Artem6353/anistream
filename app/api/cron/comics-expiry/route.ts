import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { timingSafeEqualString } from '@/lib/admin-auth';

/**
 * Плановое истечение прав Comics (spec 6.3): POST /api/cron/comics-expiry.
 *
 * Защищён секретом CRON_SECRET (заголовок x-cron-secret, сравнение за
 * постоянное время). Секрет не настроен → 404 (эндпоинт не включён); нет
 * заголовка или он неверный → 401. Расписание (Vercel Cron / внешний
 * планировщик) в репозитории по умолчанию не включается — отдельное решение
 * владельца.
 *
 * Вызывает comics_internal.comic_sync_expiry() (service_role): переводит
 * просроченные approved-права нового контура в expired и применяет матрицу
 * отзыва. Публичная выдача от запуска не зависит: view скрывают контент с
 * первого дня после valid_until.
 */

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const fetchCache = 'force-no-store';

const NO_STORE = 'private, no-store';

function json(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': NO_STORE, 'X-Content-Type-Options': 'nosniff' },
  });
}

export async function POST(request: Request) {
  const expected = (process.env['CRON_SECRET'] ?? '').trim();
  if (!expected) return json(404, { error: 'not_found' });

  const provided = (request.headers.get('x-cron-secret') ?? '').trim();
  if (!provided || !timingSafeEqualString(provided, expected)) {
    return json(401, { error: 'unauthorized' });
  }

  const url = (process.env['NEXT_PUBLIC_SUPABASE_URL'] ?? '').trim().replace(/\/+$/, '');
  const serviceKey =
    (process.env['SUPABASE_SERVICE_KEY'] ?? '').trim() || (process.env['SUPABASE_SERVICE_ROLE_KEY'] ?? '').trim();
  if (!/^https?:\/\//i.test(url) || !serviceKey) return json(503, { error: 'not_configured' });

  try {
    const service = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data, error } = await service.schema('comics_internal').rpc('comic_sync_expiry');
    if (error) return json(502, { error: 'expiry_sync_failed' });
    const result = (data ?? {}) as Record<string, unknown>;
    return json(200, {
      expired_rights: typeof result['expired_rights'] === 'number' ? result['expired_rights'] : 0,
      withdrawn_works: typeof result['withdrawn_works'] === 'number' ? result['withdrawn_works'] : 0,
      hidden_chapters: typeof result['hidden_chapters'] === 'number' ? result['hidden_chapters'] : 0,
    });
  } catch {
    return json(502, { error: 'expiry_sync_failed' });
  }
}
