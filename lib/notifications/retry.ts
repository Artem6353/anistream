/**
 * Направление C: ретраи доставки — экспоненциальный backoff с джиттером,
 * классификация ошибок провайдеров и переход состояния (failed → dead/DLQ).
 */

export const RETRY_DEFAULTS = {
  baseMs: 60_000,
  factor: 2,
  maxMs: 60 * 60_000,
  jitterRatio: 0.2,
  maxAttempts: 5,
} as const;

export function computeBackoffMs(
  attempt: number,
  options: { baseMs?: number; factor?: number; maxMs?: number; jitterRatio?: number; random?: () => number } = {},
): number {
  const baseMs = options.baseMs ?? RETRY_DEFAULTS.baseMs;
  const factor = options.factor ?? RETRY_DEFAULTS.factor;
  const maxMs = options.maxMs ?? RETRY_DEFAULTS.maxMs;
  const jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? RETRY_DEFAULTS.jitterRatio));
  const random = options.random ?? Math.random;
  const safeAttempt = Math.max(1, Math.min(30, Math.trunc(attempt) || 1));
  const raw = Math.min(maxMs, baseMs * factor ** (safeAttempt - 1));
  const jitter = raw * jitterRatio * (Math.min(1, Math.max(0, random())) * 2 - 1);
  return Math.max(0, Math.round(raw + jitter));
}

export type DeliveryErrorClass = 'expired' | 'permanent' | 'retry';

export interface DeliveryErrorInfo {
  statusCode?: number | null;
  code?: string | null;
  name?: string | null;
  message?: string | null;
  retryAfterMs?: number | null;
}

/** Классификация ошибки push/email-провайдера. 404/410 — подписка мертва. */
export function classifyDeliveryError(error: DeliveryErrorInfo | null | undefined): DeliveryErrorClass {
  const status = typeof error?.statusCode === 'number' ? error.statusCode : 0;
  if (status === 404 || status === 410) return 'expired';
  if (status === 400 || status === 401 || status === 403 || status === 413 || status === 422) return 'permanent';
  if (status === 408 || status === 409 || status === 425 || status === 429 || status >= 500) return 'retry';
  // Сетевые ошибки, таймауты и неизвестные сбои считаются временными — но число
  // попыток ограничено max_attempts, поэтому бесконечных ретраев нет.
  return 'retry';
}

/** Безопасное краткое описание ошибки без URL/токенов/ключей (для last_error и логов). */
export function safeErrorMessage(input: unknown, maxLength = 240): string {
  let text = '';
  if (input instanceof Error) text = `${input.name}: ${input.message}`;
  else if (input && typeof input === 'object') {
    const e = input as DeliveryErrorInfo;
    const parts: string[] = [];
    if (typeof e.statusCode === 'number' && e.statusCode > 0) parts.push(`HTTP ${e.statusCode}`);
    if (e.code) parts.push(String(e.code));
    if (e.message) parts.push(String(e.message));
    text = parts.join(' ') || 'unknown error';
  } else if (typeof input === 'string') text = input;
  else text = 'unknown error';
  return text
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(apikey|token|secret|authorization|password)=([^&\s]+)/gi, '$1=[redacted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export interface NextAttemptInput {
  attempts: number;
  maxAttempts: number;
  classification: DeliveryErrorClass;
  now: Date;
  random?: () => number;
  retryAfterMs?: number | null;
}

export interface NextAttemptState {
  /** Новый статус доставки. */
  status: 'failed' | 'dead' | 'cancelled';
  /** Попадает ли запись в DLQ (automation_dead_letters). */
  deadLetter: boolean;
  /** Подписка мертва: её нужно помечать expired и не ретраить. */
  expireSubscription: boolean;
  nextAttemptAt: Date | null;
  attempts: number;
}

/**
 * Переход состояния после неудачной попытки:
 *  - expired (404/410) → dead, подписка expired, без DLQ и без ретраев;
 *  - permanent (4xx) → dead + DLQ;
 *  - retry: attempts < maxAttempts → failed с backoff; иначе dead + DLQ.
 */
export function nextAttemptState(input: NextAttemptInput): NextAttemptState {
  const attempts = Math.max(0, Math.trunc(input.attempts));
  const maxAttempts = Math.max(1, Math.trunc(input.maxAttempts));
  if (input.classification === 'expired') {
    return { status: 'dead', deadLetter: false, expireSubscription: true, nextAttemptAt: null, attempts };
  }
  if (input.classification === 'permanent') {
    return { status: 'dead', deadLetter: true, expireSubscription: false, nextAttemptAt: null, attempts };
  }
  if (attempts >= maxAttempts) {
    return { status: 'dead', deadLetter: true, expireSubscription: false, nextAttemptAt: null, attempts };
  }
  const backoff = computeBackoffMs(attempts, { random: input.random });
  const retryAfter = typeof input.retryAfterMs === 'number' && input.retryAfterMs > 0 ? Math.min(input.retryAfterMs, 60 * 60_000) : 0;
  const delay = Math.max(backoff, retryAfter);
  return {
    status: 'failed',
    deadLetter: false,
    expireSubscription: false,
    nextAttemptAt: new Date(input.now.getTime() + delay),
    attempts,
  };
}
