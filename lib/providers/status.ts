import type { ResolveOutcome } from './types';

export type ProviderStatus =
  | 'success'
  | 'disabled'
  | 'no_match'
  | 'unavailable'
  | 'rate_limited'
  | 'timeout'
  | 'error'
  | 'skipped';

export interface ProviderRunReport {
  id: string;
  status: ProviderStatus;
  sources: number;
  durationMs: number;
  /** Короткая причина без секретов и URL с токенами. */
  reason?: string;
}

const NOT_FOUND_RE = /not found|no voices|no sources|no source|no material|no episodes|ambiguous exact title|title year mismatch|exact title mismatch|safe skip|не найден|нет источников|нет источника|нет ссылок|нет голосов|нет голоса/i;
const UNAVAILABLE_RE = /401|403|unauthori[sz]ed|forbidden|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|connection|dns|name resolution|ssl|tls|socket|network|proxy|upstream|bridge offline|search (?:failed|incomplete|unavailable)|playlist unavailable|health HTTP|HTTP 5\d\d|\b5\d{2}\b/i;

export function sanitizeProviderError(error: unknown): string {
  return String(error ?? '')
    .replace(/([?&](?:token|key|apikey|access_token|secret)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/("?(?:token|key|apikey|access_token|secret)"?\s*[:=]\s*"?)[^"',}\s]+/gi, '$1[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]')
    .slice(0, 300);
}

export function classifyProviderOutcome(
  outcome: Pick<ResolveOutcome, 'sources' | 'error'>,
  sources: number,
): ProviderStatus {
  if (sources > 0) return 'success';
  const error = String(outcome.error ?? '');
  if (!error) return 'no_match';
  if (/timeout|timed out|abort/i.test(error)) return 'timeout';
  if (/429|rate.?limit|too many requests/i.test(error)) return 'rate_limited';
  if (/token.*(?:missing|not set|not configured|absent|required)|no token|token_missing|не задан/i.test(error)) return 'disabled';
  // Upstream/transport failures must win over a secondary no-match message
  // from another fallback; otherwise a blocked source looks like a clean miss.
  if (UNAVAILABLE_RE.test(error)) return 'unavailable';
  if (NOT_FOUND_RE.test(error)) return 'no_match';
  return 'error';
}

export function providerReport(
  id: string,
  outcome: Pick<ResolveOutcome, 'sources' | 'error'>,
  sources: number,
  durationMs: number,
): ProviderRunReport {
  const safeSources = Math.max(0, Math.floor(Number(sources) || 0));
  const status = classifyProviderOutcome(outcome, safeSources);
  const reason = outcome.error && status !== 'no_match' ? sanitizeProviderError(outcome.error) : undefined;
  const safeDuration = Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0;
  return { id, status, sources: safeSources, durationMs: safeDuration, ...(reason ? { reason } : {}) };
}

export function aggregateProviderStatuses(reports: ProviderRunReport[]): Record<ProviderStatus, number> {
  const out: Record<ProviderStatus, number> = {
    success: 0, disabled: 0, no_match: 0, unavailable: 0, rate_limited: 0, timeout: 0, error: 0, skipped: 0,
  };
  for (const report of reports) out[report.status]++;
  return out;
}
