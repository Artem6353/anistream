/* Диагностика Hydrate: один провайдер не должен выглядеть успешным, если он disabled. */

export const PROVIDER_STATUSES = ['success', 'disabled', 'no_match', 'unavailable', 'rate_limited', 'timeout', 'error', 'skipped'];

export function redact(value) {
  return String(value ?? '')
    .replace(/([?&](?:token|key|apikey|access_token|secret)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/("?(?:token|key|apikey|access_token|secret)"?\s*[:=]\s*"?)[^"',}\s]+/gi, '$1[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]')
    .slice(0, 300);
}

export function classifyProviderError(error) {
  const text = String(error ?? '');
  if (!text) return 'no_match';
  if (/timeout|timed out|abort/i.test(text)) return 'timeout';
  if (/429|rate.?limit|too many requests/i.test(text)) return 'rate_limited';
  if (/token.*(?:missing|not set|not configured|absent|required)|no token|token_missing|не задан/i.test(text)) return 'disabled';
  if (/401|403|unauthori[sz]ed|forbidden|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|connection|dns|name resolution|ssl|tls|socket|network|proxy|upstream|bridge offline|search (?:failed|incomplete|unavailable)|lookup incomplete|health HTTP|HTTP 5\\d\\d/i.test(text)) return 'unavailable';
  if (/not found|no voices|no sources|no source|no material|no episodes|ambiguous|mismatch|не найден|нет источник|нет ссылок|нет голосов/i.test(text)) return 'no_match';
  return 'error';
}

export function reportsFromResponse(body) {
  if (Array.isArray(body?.providerReports)) {
    return body.providerReports.map((item) => ({
      id: String(item.id),
      status: PROVIDER_STATUSES.includes(item.status) ? item.status : 'error',
      sources: Math.max(0, Math.floor(Number(item.sources ?? 0) || 0)),
      durationMs: Math.max(0, Number(item.durationMs ?? 0) || 0),
      reason: item.reason ? redact(item.reason) : undefined,
    }));
  }
  /* Совместимость со старым приложением: providerReports ещё нет, но есть
     sources/errors/providers. Не выдаём disabled за успех. */
  const reports = new Map();
  const sources = Array.isArray(body?.sources) ? body.sources : [];
  for (const source of sources) {
    const id = String(source?.providerId ?? 'unknown');
    const report = reports.get(id) ?? { id, status: 'success', sources: 0, durationMs: 0 };
    report.sources++;
    reports.set(id, report);
  }
  for (const [id, error] of Object.entries(body?.errors ?? {})) {
    const report = reports.get(id) ?? { id, status: 'no_match', sources: 0, durationMs: 0 };
    report.status = classifyProviderError(error);
    report.reason = redact(error);
    reports.set(id, report);
  }
  for (const meta of body?.providers ?? []) {
    const id = String(meta?.id ?? '');
    if (!id || reports.has(id)) continue;
    reports.set(id, {
      id,
      status: meta.available ? 'no_match' : 'disabled',
      sources: 0,
      durationMs: 0,
      ...(meta.available ? {} : { reason: 'provider_disabled' }),
    });
  }
  return [...reports.values()];
}

export function aggregateProviderReports(taskReports) {
  const counts = Object.fromEntries(PROVIDER_STATUSES.map((status) => [status, 0]));
  const byProvider = {};
  let sourcesFound = 0;
  for (const task of taskReports) {
    for (const report of task.reports ?? []) {
      counts[report.status] = (counts[report.status] ?? 0) + 1;
      const provider = (byProvider[report.id] ??= {
        statuses: Object.fromEntries(PROVIDER_STATUSES.map((status) => [status, 0])),
        sources: 0,
      });
      provider.statuses[report.status] = (provider.statuses[report.status] ?? 0) + 1;
      provider.sources += Number(report.sources ?? 0);
      sourcesFound += Number(report.sources ?? 0);
    }
  }
  return { statusCounts: counts, byProvider, sourcesFound };
}

export function persistenceStatus({ available, found, saved, checked, error }) {
  if (!available) return { status: 'unverified', checked: 0, saved: 0, error: error ?? 'database not configured' };
  if (error) return { status: 'unverified', checked, saved: 0, error: redact(error) };
  if (found === 0) return { status: 'skipped', checked: 0, saved: 0 };
  if (saved >= found) return { status: 'verified', checked, saved };
  if (saved > 0) return { status: 'partial', checked, saved };
  return { status: 'failed', checked, saved: 0 };
}
