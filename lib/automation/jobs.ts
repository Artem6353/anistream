/**
 * Направление C: сборка зависимостей заданий из окружения (service-role Supabase,
 * реальные источники каталога, push-sender на существующих VAPID, email-адаптер
 * в disabled-режиме без подключённого транспорта).
 */
import { createAdminSupabase } from '@/lib/supabase/admin';
import { createEmailAdapter, type EmailAdapter } from '@/lib/notifications/email';
import { sendWebPush, type PushSender } from '@/lib/notifications/push-sender';
import { runAutomationJob, type JobResult, type RunnerDeps, type RunnerOptions } from './runner';
import { createSupabaseAutomationStore, isAutomationJob, type AutomationJob, type AutomationStore } from './store';
import { loadAnimeReleaseSource, loadComicsReleaseSource, type AnimeReleaseSource, type ComicsReleaseSource } from './sources';

export interface BuildDepsOverrides {
  store?: AutomationStore;
  now?: () => Date;
  workerId?: string;
  pushSender?: PushSender;
  emailAdapter?: EmailAdapter;
  siteUrl?: string | null;
  random?: () => number;
  animeSource?: AnimeReleaseSource;
  comicsSource?: ComicsReleaseSource;
}

export class AutomationNotConfiguredError extends Error {
  constructor() {
    super('supabase_not_configured');
    this.name = 'AutomationNotConfiguredError';
  }
}

/** Собирает реальные зависимости; тесты могут подменить любую часть. */
export function buildRunnerDeps(overrides: BuildDepsOverrides = {}): RunnerDeps {
  let store = overrides.store;
  if (!store) {
    const admin = createAdminSupabase();
    if (!admin) throw new AutomationNotConfiguredError();
    store = createSupabaseAutomationStore(admin);
  }
  const siteUrl = overrides.siteUrl ?? (process.env.NEXT_PUBLIC_SITE_URL ?? process.env.SITE_URL ?? null);
  return {
    store,
    now: overrides.now ?? (() => new Date()),
    workerId: overrides.workerId ?? process.env.AUTOMATION_WORKER_ID ?? `worker-${process.pid}`,
    pushSender: overrides.pushSender ?? sendWebPush,
    // В этой задаче транспорт почтового провайдера не подключается: адаптер
    // остаётся disabled и безопасно помечает email-доставки как skipped.
    emailAdapter: overrides.emailAdapter ?? createEmailAdapter(process.env as unknown as Record<string, string | undefined>),
    siteUrl,
    random: overrides.random,
    animeSource: overrides.animeSource ?? loadAnimeReleaseSource(),
    comicsSource: overrides.comicsSource ?? loadComicsReleaseSource(),
    liveLog: () => undefined,
  };
}

/** Точка входа cron-роута: проверка имени задания + запуск. */
export async function executeAutomationJob(
  job: string,
  overrides: BuildDepsOverrides = {},
  options: RunnerOptions = {},
): Promise<JobResult> {
  if (!isAutomationJob(job)) throw new Error('unknown_job');
  const deps = buildRunnerDeps(overrides);
  return runAutomationJob(job as AutomationJob, deps, options);
}
