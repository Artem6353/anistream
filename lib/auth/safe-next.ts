/**
 * Безопасная цель возврата после входа/подтверждения email.
 *
 * Значение приходит из query/body запроса, поэтому допускаются только внутренние
 * пути. Протокольно-относительные (//host), обратные слэши (браузеры иногда
 * нормализуют их в //) и управляющие символы сбрасываются на кабинет.
 */
export const DEFAULT_AUTH_NEXT = '/profile';

export function safeNextPath(value: string | null | undefined): string {
  const next = typeof value === 'string' ? value.trim() : '';
  if (!next || !next.startsWith('/') || next.startsWith('//')) return DEFAULT_AUTH_NEXT;
  if (next.includes('\\') || /[\u0000-\u001f\u007f]/.test(next)) return DEFAULT_AUTH_NEXT;
  return next;
}