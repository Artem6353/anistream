/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { cronMatches, latestCronOccurrence, resolveRunContext } from '../scripts/lib/automation-schedule.mjs';

const resolve: any = resolveRunContext;
const at = (iso: string) => new Date(iso);

describe('automation schedule → mode/cycle', () => {
  it('maps a delayed daily full run by event.schedule, not runner hour', () => {
    const ctx = resolve({
      workflow: 'sync-episodes',
      eventName: 'schedule',
      schedule: '40 3 * * *',
      createdAt: '2026-11-28T07:10:00Z',
    });
    expect(ctx.mode).toBe('full');
    expect(ctx.scheduledAt?.toISOString()).toBe('2026-11-28T03:40:00.000Z');
    expect(ctx.cycle).toBe('full:2026-11-28T03:40:00.000Z');
  });

  it('keeps ongoing runs on their own six-hour slot', () => {
    const ctx = resolve({
      workflow: 'sync-episodes',
      eventName: 'schedule',
      schedule: '15 */6 * * *',
      createdAt: '2026-11-28T07:10:00Z',
    });
    expect(ctx.mode).toBe('ongoing');
    expect(ctx.cycle).toBe('ongoing:2026-11-28T06:15:00.000Z');
  });

  it('supports weekly source schedules and Sunday rollover', () => {
    const ctx = resolve({
      workflow: 'sync-sources',
      eventName: 'schedule',
      schedule: '30 2 * * 0',
      createdAt: '2026-11-29T03:00:00Z',
    });
    expect(ctx.mode).toBe('bulk');
    expect(ctx.scheduledAt?.toISOString()).toBe('2026-11-29T02:30:00.000Z');
  });

  it('uses explicit dispatch mode and run id as cycle (re-run resumes same cycle)', () => {
    const first = resolve({ workflow: 'sync-episodes', eventName: 'workflow_dispatch', dispatchMode: 'full', runId: '42' });
    const second = resolve({ workflow: 'sync-episodes', eventName: 'workflow_dispatch', dispatchMode: 'full', runId: '42' });
    expect(first.mode).toBe('full');
    expect(first.cycle).toBe('dispatch:42');
    expect(second.cycle).toBe(first.cycle);
  });

  it('uses documented dispatch defaults', () => {
    expect(resolve({ workflow: 'sync-episodes', eventName: 'workflow_dispatch', runId: '1' }).mode).toBe('ongoing');
    expect(resolve({ workflow: 'sync-sources', eventName: 'workflow_dispatch', runId: '1' }).mode).toBe('title');
  });

  it('rejects unknown schedules instead of silently choosing a mode', () => {
    expect(() => resolve({
      workflow: 'sync-episodes',
      eventName: 'schedule',
      schedule: '0 0 * * *',
      createdAt: '2026-11-28T00:00:00Z',
    })).toThrow(/unknown schedule/);
  });

  it('finds cron occurrences including step syntax and weekday', () => {
    expect(cronMatches('15 */6 * * *', at('2026-11-28T06:15:00Z'))).toBe(true);
    expect(cronMatches('15 */6 * * *', at('2026-11-28T06:16:00Z'))).toBe(false);
    expect(latestCronOccurrence('30 2 * * 0', at('2026-11-29T02:45:00Z')).toISOString()).toBe('2026-11-29T02:30:00.000Z');
  });
});
