import { timingSafeEqual } from 'node:crypto';

export type CronAuthResult = 'ok' | 'missing_config' | 'unauthorized';

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

/**
 * Проверка секрета cron/status-эндпоинтов. Fail-closed: если
 * AUTOMATION_CRON_SECRET не задан — доступ запрещён (503). Секрет принимается
 * из заголовка x-cron-secret или Authorization: Bearer <secret>.
 */
export function verifyCronSecret(request: Request, env: Record<string, string | undefined> = process.env): CronAuthResult {
  const expected = (env.AUTOMATION_CRON_SECRET ?? '').trim();
  if (!expected) return 'missing_config';
  const header = (request.headers.get('x-cron-secret') ?? '').trim();
  const auth = (request.headers.get('authorization') ?? '').trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? '';
  const provided = header || bearer;
  if (!provided) return 'unauthorized';
  return safeEqual(provided, expected) ? 'ok' : 'unauthorized';
}
