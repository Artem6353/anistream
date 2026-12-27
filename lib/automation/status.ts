/**
 * Направление C: сводка мониторинга автоматизации (без секретов и тел писем).
 */
import { AUTOMATION_JOBS, type AutomationJob, type StatusSnapshot } from './store';

export interface JobRunSummary {
  job: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  processed: number;
  failed: number;
  dead: number;
  ok: boolean;
}

export interface AutomationStatusSummary {
  generatedAt: string;
  health: 'ok' | 'degraded' | 'idle';
  lastSuccessByJob: Record<AutomationJob, JobRunSummary | null>;
  lastRunByJob: Record<AutomationJob, JobRunSummary | null>;
  staleJobs: AutomationJob[];
  counters: {
    pendingDeliveries: number;
    failedDeliveries: number;
    deadDeliveries: number;
    pendingDigests: number;
    unprocessedReleaseEvents: number;
    deadLetters: number;
    activeLocks: number;
  };
  recentRuns: JobRunSummary[];
}

function summarizeRun(row: StatusSnapshot['runs'][number]): JobRunSummary {
  const ok = row.status === 'succeeded' || row.status === 'skipped' || row.status === 'running';
  return {
    job: row.job,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    processed: row.processed,
    failed: row.failed_count,
    dead: row.dead_count,
    ok,
  };
}

/** Сводная проверка здоровья: последние успехи по заданиям, свежесть, счётчики. */
export function summarizeAutomationStatus(snapshot: StatusSnapshot, options: { staleAfterHours?: number } = {}): AutomationStatusSummary {
  const staleAfterMs = (options.staleAfterHours ?? 24) * 3600_000;
  const nowMs = Date.parse(snapshot.nowIso);
  const runs = snapshot.runs.map(summarizeRun);

  const lastSuccessByJob = {} as Record<AutomationJob, JobRunSummary | null>;
  const lastRunByJob = {} as Record<AutomationJob, JobRunSummary | null>;
  for (const job of AUTOMATION_JOBS) {
    const forJob = runs.filter((r) => r.job === job);
    lastRunByJob[job] = forJob[0] ?? null;
    lastSuccessByJob[job] = forJob.find((r) => r.status === 'succeeded') ?? null;
  }

  const staleJobs = AUTOMATION_JOBS.filter((job) => {
    const last = lastSuccessByJob[job];
    if (!last) return true;
    const finishedMs = Date.parse(last.finishedAt ?? last.startedAt);
    return !Number.isFinite(finishedMs) || !Number.isFinite(nowMs) || nowMs - finishedMs > staleAfterMs;
  });

  const counters = {
    pendingDeliveries: snapshot.pendingDeliveries,
    failedDeliveries: snapshot.failedDeliveries,
    deadDeliveries: snapshot.deadDeliveries,
    pendingDigests: snapshot.pendingDigests,
    unprocessedReleaseEvents: snapshot.unprocessedReleaseEvents,
    deadLetters: snapshot.deadLetters,
    activeLocks: snapshot.activeLocks,
  };

  const hasProblems = counters.failedDeliveries > 0 || counters.deadDeliveries > 0 || counters.deadLetters > 0;
  const hasActivity = runs.length > 0 || counters.pendingDeliveries > 0 || counters.pendingDigests > 0 || counters.unprocessedReleaseEvents > 0;
  const health: AutomationStatusSummary['health'] = hasProblems || (hasActivity && staleJobs.length === AUTOMATION_JOBS.length)
    ? 'degraded'
    : hasActivity
      ? 'ok'
      : 'idle';

  return {
    generatedAt: snapshot.nowIso,
    health,
    lastSuccessByJob,
    lastRunByJob,
    staleJobs,
    counters,
    recentRuns: runs.slice(0, 12),
  };
}
