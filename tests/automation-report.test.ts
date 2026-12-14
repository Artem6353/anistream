import { describe, expect, it } from 'vitest';
import { redact, renderMarkdown, summarizeReport } from '../scripts/lib/automation-report.mjs';

describe('automation report', () => {
  it('does not treat a completed no-op as success', () => {
    const summary = summarizeReport({ status: 'complete', usefulWork: false });
    expect(summary.status).toBe('complete');
    expect(summary.warnings.length).toBeGreaterThan(0);
  });

  it('surfaces disabled and failed persistence', () => {
    expect(summarizeReport({ status: 'disabled' }).warnings[0]).toMatch(/отключён/);
    const failed = summarizeReport({ status: 'failed', persistence: { status: 'failed' } });
    expect(failed.warnings.some((w: string) => /Сохранение/.test(w))).toBe(true);
  });

  it('warns about success without confirmed work and missing run report', () => {
    expect(summarizeReport({ status: 'success', usefulWork: false }).warnings.some((w: string) => /не подтверждена/.test(w))).toBe(true);
    expect(summarizeReport({ status: 'report_only' }).warnings.some((w: string) => /боевого прогона/.test(w))).toBe(true);
  });

  it('redacts tokens and bearer values', () => {
    const text = redact('https://x?token=secret&key=k Authorization: Bearer abc.def');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('abc.def');
    const json = redact('{"token":"json-secret","error":"boom"}');
    expect(json).not.toContain('json-secret');
    expect(json).toContain('boom');
  });

  it('renders provider statuses and warnings into markdown', () => {
    const md = renderMarkdown({
      status: 'failed',
      providerStatusCounts: { success: 1, disabled: 2, error: 0, rate_limited: 1 },
      unmappedFound: 1,
      providerErrors: 1,
      providerDisabled: 2,
      insertedEpisodes: 3,
      alreadyExistsEpisodes: 1,
    });
    expect(md).toContain('Automation summary');
    expect(md).toContain('providerStatusCounts');
    expect(md).toContain('insertedEpisodes');
    expect(md).toContain('Warnings');
    expect(summarizeReport({ status: 'success', providerDisabled: 2 }).warnings.some((w: string) => /отключён/.test(w))).toBe(true);
    expect(summarizeReport({ status: 'interrupted' }).warnings.some((w: string) => /прерван/.test(w))).toBe(true);
    expect(summarizeReport({ status: 'partial', providerWarnings: ['anilist: request cap reached'] }).warnings.some((w: string) => /request cap/.test(w))).toBe(true);
  });
  it('escapes backslashes and pipes in markdown table cells', () => {
    const md = renderMarkdown({ mode: 'night\\\\day|feed' });
    expect(md).toContain('| mode | night\\\\\\\\day\\\\|feed |');
  });

});
