/**
 * Per-IP лимит на отдачу embed URL: /api/providers/[slug]/[episode] (GB-03 / P7).
 *
 * Зачем внутри роута, если proxy.ts уже ограничивает /api/providers 60/мин:
 *   • defense-in-depth — роут защищён сам по себе, даже если запрос пришёл мимо
 *     middleware (прямой вызов обработчика, смена/поломка matcher, другой рантайм);
 *   • у роута СВОЙ бакет (`...:route:/api/providers`), не пересекающийся с бакетом
 *     proxy (`...:/api/providers`): двойного списания одного запроса нет;
 *   • лимит работает до любых обращений к каталогу, БД и бриджам — 429 не тратит
 *     ни память, ни апстримы.
 *
 * Сервисная гидрация (scripts/hydrate-embeds.mjs) шлёт `x-backfill-token`:
 *   • верный токен (BACKFILL_TOKEN) → отдельный бакет BACKFILL_RATE_LIMIT
 *     (по умолчанию 3600/мин = 60 rps), как в proxy.ts;
 *   • токен не задан / неверный / без заголовка → обычный публичный лимит 60/мин.
 * Сравнение токена — константное по времени (timingSafeEqualString).
 */
import { timingSafeEqualString } from '@/lib/admin-auth';
import { clientIp } from '@/lib/ip';
import { rateLimit } from '@/lib/rateLimit';

/** Публичный лимит: 60 запросов embed URL в минуту на IP (61-й → 429). */
export const EMBED_RATE_LIMIT_PER_MINUTE = 60;

/** Сервисный лимит гидрации по умолчанию (как BACKFILL_RATE_LIMIT в proxy.ts). */
export const EMBED_BACKFILL_RATE_LIMIT_DEFAULT = 3600;

/** Имя бакета роута: не совпадает с бакетом proxy (`${ip}:/api/providers`). */
export const EMBED_RATE_LIMIT_BUCKET = 'route:/api/providers';

export interface EmbedRateLimitResult {
  allowed: boolean;
  /** Сколько секунд подождать (для заголовка Retry-After). */
  retryAfterSeconds: number;
  /** Какой бакет сработал: публичный или сервисный. */
  scope: 'embed' | 'backfill';
}

/** Сервисный лимит гидрации: 0 — фича выключена (все идут публичным лимитом). */
function backfillRateLimit(): number {
  const raw = process.env.BACKFILL_RATE_LIMIT;
  const value = raw === undefined || raw === '' ? EMBED_BACKFILL_RATE_LIMIT_DEFAULT : Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Верный сервисный токен гидрации в заголовке x-backfill-token. */
function hasValidServiceToken(request: Request): boolean {
  const expected = (process.env.BACKFILL_TOKEN ?? '').trim();
  if (!expected) return false;
  const provided = request.headers.get('x-backfill-token') ?? '';
  if (!provided) return false;
  return timingSafeEqualString(provided, expected);
}

/**
 * Проверить лимит для запроса к /api/providers/[slug]/[episode].
 * Один вызов = одна попытка в соответствующем бакете IP.
 */
export function checkEmbedRateLimit(request: Request): EmbedRateLimitResult {
  const ip = clientIp(request);

  if (hasValidServiceToken(request)) {
    const limit = backfillRateLimit();
    if (limit > 0) {
      const allowed = rateLimit(`${ip}:${EMBED_RATE_LIMIT_BUCKET}:backfill`, limit);
      return { allowed, retryAfterSeconds: allowed ? 0 : 10, scope: 'backfill' };
    }
  }

  const allowed = rateLimit(`${ip}:${EMBED_RATE_LIMIT_BUCKET}`, EMBED_RATE_LIMIT_PER_MINUTE);
  return { allowed, retryAfterSeconds: allowed ? 0 : 60, scope: 'embed' };
}
