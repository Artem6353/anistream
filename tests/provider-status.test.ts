/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { classifyProviderOutcome, providerReport, sanitizeProviderError } from '../lib/providers/status';
import { aggregateProviderReports, persistenceStatus, reportsFromResponse } from '../scripts/lib/hydrate-report.mjs';

const classify: any = classifyProviderOutcome;
const aggregate: any = aggregateProviderReports;
const persistence: any = persistenceStatus;

describe('unified provider statuses', () => {
  it('success only when sources were actually found', () => {
    expect(classify({ sources: [], error: undefined }, 2)).toBe('success');
    expect(classify({ sources: [], error: undefined }, 0)).toBe('no_match');
  });

  it('distinguishes timeout, rate limit, unavailable and generic errors', () => {
    expect(classify({ sources: [], error: 'request timeout' }, 0)).toBe('timeout');
    expect(classify({ sources: [], error: '429 Too Many Requests' }, 0)).toBe('rate_limited');
    expect(classify({ sources: [], error: 'bridge returned 503' }, 0)).toBe('unavailable');
    expect(classify({ sources: [], error: 'bridge returned no sources' }, 0)).toBe('no_match');
    expect(classify({ sources: [], error: 'KODIK_TOKEN is not set' }, 0)).toBe('disabled');
    expect(classify({ sources: [], error: 'KODIK_TOKEN not configured' }, 0)).toBe('disabled');
    expect(classify({ sources: [], error: 'boom' }, 0)).toBe('error');
    expect(classify({ sources: [], error: 'no sources found' }, 0)).toBe('no_match');
  });

  it('redacts tokens from reasons', () => {
    const report = providerReport('kodik', { sources: [], error: 'GET https://x?token=secret failed' }, 0, 12);
    expect(report.status).toBe('error');
    expect(report.reason).not.toContain('secret');
    expect(sanitizeProviderError('Authorization: Bearer abc.def')).not.toContain('abc.def');
    expect(sanitizeProviderError('{"token":"json-secret"}')).not.toContain('json-secret');
  });
});

describe('hydrate provider diagnostics', () => {
  it('uses providerReports when present and never calls disabled a success', () => {
    const reports = reportsFromResponse({
      providerReports: [
        { id: 'anili', status: 'success', sources: 2, durationMs: 10 },
        { id: 'kodik', status: 'disabled', sources: 0, durationMs: 1, reason: 'token_missing' },
      ],
    });
    expect(reports).toHaveLength(2);
    expect(reports[1].status).toBe('disabled');
  });

  it('infers old responses without providerReports, including unavailable providers', () => {
    const reports = reportsFromResponse({
      sources: [{ providerId: 'anili' }],
      errors: { kodik: '429 Too Many Requests' },
      providers: [{ id: 'aniboom', available: false }],
    });
    expect(reports.find((r: { id: string }) => r.id === 'anili')?.status).toBe('success');
    expect(reports.find((r: { id: string }) => r.id === 'kodik')?.status).toBe('rate_limited');
    expect(reports.find((r: { id: string }) => r.id === 'aniboom')?.status).toBe('disabled');
    const redacted = reportsFromResponse({ errors: { kodik: 'GET https://x?token=secret failed' } });
    expect(redacted[0].reason).not.toContain('secret');
    const noMatch = reportsFromResponse({ errors: { kodik: 'bridge returned no sources' } });
    expect(noMatch[0].status).toBe('no_match');
    const noToken = reportsFromResponse({ errors: { kodik: 'KODIK_TOKEN is not set' } });
    expect(noToken[0].status).toBe('disabled');
  });

  it('aggregates per provider and flags found-but-not-saved separately', () => {
    const agg = aggregate([
      { reports: [{ id: 'anili', status: 'success', sources: 1 }, { id: 'kodik', status: 'disabled', sources: 0 }] },
      { reports: [{ id: 'anili', status: 'no_match', sources: 0 }, { id: 'kodik', status: 'disabled', sources: 0 }] },
    ]);
    expect(agg.statusCounts.success).toBe(1);
    expect(agg.statusCounts.disabled).toBe(2);
    expect(agg.byProvider.anili.sources).toBe(1);
    expect(persistence({ available: true, found: 2, saved: 1, checked: 2 }).status).toBe('partial');
    expect(persistence({ available: true, found: 2, saved: 0, checked: 2 }).status).toBe('failed');
    expect(persistence({ available: false, found: 2, saved: 0, checked: 0 }).status).toBe('unverified');
  });
});
