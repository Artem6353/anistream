/**
 * Направление C: исполнение заданий автоматизации.
 *
 * Ядро не зависит от Supabase/web-push напрямую — все побочные эффекты приходят
 * через AutomationStore, pushSender и emailAdapter, поэтому задания полностью
 * тестируются на фейках (идемпотентность, блокировки, ретраи, DLQ, таймауты,
 * чекпоинты, disabled-каналы, устойчивость к сбоям).
 */
import type { EmailAdapter } from '@/lib/notifications/email';
import { renderDigestEmail, renderNotificationEmail } from '@/lib/notifications/email';
import { buildDigestPushPayload, type DigestItem } from '@/lib/notifications/digest';
import { buildPushPayload, serializePushPayload } from '@/lib/notifications/push';
import type { PushSender } from '@/lib/notifications/push-sender';
import { computeBackoffMs, classifyDeliveryError, nextAttemptState, safeErrorMessage, type DeliveryErrorClass } from '@/lib/notifications/retry';
import { log as defaultLog } from '@/lib/logger';
import {
  diffAnimeReleases,
  diffComicsReleases,
  notificationForRelease,
  type ReleaseCandidate,
} from './releases';
import type { AnimeReleaseSource, ComicsReleaseSource } from './sources';
import type {
  AutomationJob,
  AutomationStore,
  DeliveryContext,
  DeliveryRow,
  IngestResult,
  ReleaseEventRow,
  RunFinishUpdate,
} from './store';

export interface RunnerDeps {
  store: AutomationStore;
  now: () => Date;
  workerId: string;
  pushSender: PushSender;
  emailAdapter: EmailAdapter;
  siteUrl?: string | null;
  random?: () => number;
  animeSource?: AnimeReleaseSource;
  comicsSource?: ComicsReleaseSource;
  liveLog?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
}

export interface RunnerOptions {
  /** TTL распределённой блокировки задания, сек. */
  lockSeconds?: number;
  /** Таймаут одной отправки (push/email), мс. */
  sendTimeoutMs?: number;
  /** Максимум элементов за один запуск. */
  maxTotal?: number;
  /** Размер пачки захвата доставок. */
  batchSize?: number;
  /** TTL lock захваченных доставок, сек. */
  claimLockSeconds?: number;
}

export interface JobResult {
  job: AutomationJob;
  status: 'succeeded' | 'partial' | 'failed' | 'skipped';
  runId?: number;
  reason?: string;
  processed: number;
  created: number;
  sent: number;
  skipped: number;
  failed: number;
  dead: number;
  errors: string[];
  cursor?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

interface Counters {
  processed: number;
  created: number;
  sent: number;
  skipped: number;
  failed: number;
  dead: number;
  errors: string[];
}

interface BodyOutcome {
  cursor?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

const MAX_ERRORS_KEPT = 20;
const DIGEST_MAX_ATTEMPTS = 5;
const SUBSCRIBER_LIMIT = 500;

function newCounters(): Counters {
  return { processed: 0, created: 0, sent: 0, skipped: 0, failed: 0, dead: 0, errors: [] };
}

function addError(counters: Counters, message: string): void {
  if (counters.errors.length < MAX_ERRORS_KEPT) counters.errors.push(safeErrorMessage(message));
}

/** Промис с таймаутом: зависший провайдер не блокирует воркер навсегда. */
export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`timeout: ${label}`), { code: 'ETIMEDOUT' })), Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function errorInfo(error: unknown): { statusCode?: number; code?: string; message?: string; name?: string } {
  if (!error || typeof error !== 'object') return { message: String(error ?? '') };
  const e = error as { statusCode?: number; status?: number; code?: string | number; message?: string; name?: string };
  return {
    statusCode: typeof e.statusCode === 'number' ? e.statusCode : typeof e.status === 'number' ? e.status : undefined,
    code: typeof e.code === 'string' || typeof e.code === 'number' ? String(e.code) : undefined,
    message: e.message,
    name: e.name,
  };
}

function releaseEventToCandidate(event: ReleaseEventRow): ReleaseCandidate {
  return {
    workKind: event.work_kind,
    workId: event.work_id,
    unitType: event.unit_type,
    unitNumber: event.unit_number,
    eventType: event.event_type,
    title: event.title,
    link: event.link,
    scheduledFor: event.scheduled_for,
    eventKey: event.event_key,
    source: 'catalog',
    payload: event.payload ?? {},
  };
}

/**
 * Общая обёртка: распределённая блокировка → запись запуска → тело задания →
 * фиксация результата → снятие блокировки. Параллельный запуск того же задания
 * возвращает skipped и ничего не делает.
 */
async function runLocked(
  job: AutomationJob,
  deps: RunnerDeps,
  opts: RunnerOptions,
  body: (counters: Counters, runId: number) => Promise<BodyOutcome>,
): Promise<JobResult> {
  const counters = newCounters();
  const liveLog = deps.liveLog ?? defaultLog;
  const lockName = `automation:${job}`;
  const holder = deps.workerId;
  const ttl = opts.lockSeconds ?? 300;

  let acquired: boolean;
  try {
    acquired = await deps.store.tryLock(lockName, holder, ttl);
  } catch (error) {
    const message = safeErrorMessage(error);
    return { job, status: 'failed', reason: 'lock_error', ...counters, errors: [message] };
  }
  if (!acquired) {
    liveLog('info', 'automation job skipped: lock held', { job });
    return { job, status: 'skipped', reason: 'locked', ...counters };
  }

  let runId: number | undefined;
  let outcome: BodyOutcome = {};
  let fatal: string | null = null;
  try {
    runId = await deps.store.startRun({ job, worker: holder, status: 'running' });
    outcome = await body(counters, runId);
  } catch (error) {
    fatal = safeErrorMessage(error);
    addError(counters, fatal);
    liveLog('error', 'automation job failed', { job, error: fatal });
  }

  const status: RunFinishUpdate['status'] = fatal ? 'failed' : counters.failed > 0 || counters.dead > 0 ? 'partial' : 'succeeded';
  const cursor = outcome.cursor ?? {};
  if (runId !== undefined) {
    try {
      await deps.store.finishRun(runId, {
        status,
        processed: counters.processed,
        created_count: counters.created,
        sent_count: counters.sent,
        skipped_count: counters.skipped,
        failed_count: counters.failed,
        dead_count: counters.dead,
        cursor,
        errors: counters.errors,
      });
    } catch (error) {
      liveLog('error', 'automation run finish failed', { job, runId, error: safeErrorMessage(error) });
    }
  }
  try {
    await deps.store.unlock(lockName, holder);
  } catch (error) {
    liveLog('warn', 'automation unlock failed', { job, error: safeErrorMessage(error) });
  }
  liveLog('info', 'automation job finished', {
    job,
    runId,
    status,
    processed: counters.processed,
    created: counters.created,
    sent: counters.sent,
    skipped: counters.skipped,
    failed: counters.failed,
    dead: counters.dead,
  });
  return { job, status, ...(runId !== undefined ? { runId } : {}), ...counters, cursor, ...(outcome.meta ? { meta: outcome.meta } : {}) };
}

async function safeDeadLetter(
  deps: RunnerDeps,
  counters: Counters,
  job: string,
  itemKey: string,
  payload: Record<string, unknown>,
  error: string,
  attempts: number,
): Promise<void> {
  counters.dead += 1;
  try {
    await deps.store.addDeadLetter(job, itemKey, payload, error, attempts);
  } catch (dlqError) {
    addError(counters, `dead_letter_failed: ${safeErrorMessage(dlqError)}`);
  }
}

interface FailurePlan {
  status: 'failed' | 'dead';
  deadLetter: boolean;
  expireSubscription: boolean;
  nextAttemptAt: string | null;
  attempts: number;
  error: string;
}

function planFailure(input: {
  attempts: number;
  maxAttempts: number;
  classification: DeliveryErrorClass;
  now: Date;
  random?: () => number;
  message: string;
}): FailurePlan {
  const state = nextAttemptState({
    attempts: input.attempts,
    maxAttempts: input.maxAttempts,
    classification: input.classification,
    now: input.now,
    random: input.random,
  });
  return {
    status: state.status === 'cancelled' ? 'dead' : state.status,
    deadLetter: state.deadLetter,
    expireSubscription: state.expireSubscription,
    nextAttemptAt: state.nextAttemptAt ? state.nextAttemptAt.toISOString() : null,
    attempts: input.attempts,
    error: input.message,
  };
}

/** Применение неудачной попытки к доставке: failed с backoff либо dead + DLQ. */
async function applyDeliveryFailure(
  deps: RunnerDeps,
  counters: Counters,
  delivery: DeliveryRow,
  plan: FailurePlan,
  nowIso: string,
): Promise<void> {
  if (plan.status === 'dead') {
    await deps.store.markDelivery(delivery.id, {
      status: 'dead',
      attempts: plan.attempts,
      next_attempt_at: null,
      last_error: plan.error,
      completed_at: nowIso,
    });
    if (plan.deadLetter) {
      await safeDeadLetter(
        deps,
        counters,
        'deliveries',
        `${delivery.channel}:${delivery.dedupe_key}`,
        { deliveryId: delivery.id, notificationId: delivery.notification_id, channel: delivery.channel, attempts: plan.attempts },
        plan.error,
        plan.attempts,
      );
    } else {
      counters.dead += 1;
    }
    return;
  }
  await deps.store.markDelivery(delivery.id, {
    status: 'failed',
    attempts: plan.attempts,
    next_attempt_at: plan.nextAttemptAt,
    last_error: plan.error,
    completed_at: null,
  });
  counters.failed += 1;
}

async function processDelivery(deps: RunnerDeps, counters: Counters, delivery: DeliveryRow, timeoutMs: number): Promise<void> {
  const nowIso = deps.now().toISOString();
  if (delivery.digest_id) {
    // Дайджестные доставки обрабатывает задание digests (они в статусе scheduled).
    counters.skipped += 1;
    return;
  }
  let ctx: DeliveryContext;
  try {
    ctx = await deps.store.loadDeliveryContext(delivery);
  } catch (error) {
    // Сбой чтения (например, временная недоступность Supabase): доставка остаётся
    // в статусе sending до истечения lock и будет подхвачена следующим запуском.
    counters.failed += 1;
    addError(counters, `delivery ${delivery.id}: ${safeErrorMessage(error)}`);
    return;
  }
  if (!ctx.notification) {
    await deps.store.markDelivery(delivery.id, { status: 'cancelled', last_error: 'notification_missing', completed_at: nowIso });
    counters.skipped += 1;
    return;
  }

  if (delivery.channel === 'push') {
    const sub = ctx.subscription;
    if (!sub || sub.expired_at || sub.disabled_at) {
      await deps.store.markDelivery(delivery.id, { status: 'cancelled', last_error: 'subscription_unavailable', completed_at: nowIso });
      counters.skipped += 1;
      return;
    }
    const payload = serializePushPayload(
      buildPushPayload({
        id: ctx.notification.id,
        title: ctx.notification.title,
        body: ctx.notification.body,
        link: ctx.notification.link,
        category: ctx.notification.category,
      }),
    );
    let result: Awaited<ReturnType<PushSender>>;
    try {
      result = await withTimeout(deps.pushSender({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, payload), timeoutMs, 'push');
    } catch (error) {
      result = { ok: false, statusCode: 0, message: safeErrorMessage(error) };
    }
    const attempts = delivery.attempts + 1;
    if (result.ok) {
      await deps.store.markDelivery(delivery.id, { status: 'sent', attempts, last_error: null, completed_at: nowIso, provider_message_id: 'webpush' });
      try {
        await deps.store.markPushSubscription(sub.id, { last_success_at: nowIso, failure_count: 0 });
      } catch (error) {
        addError(counters, `push subscription update: ${safeErrorMessage(error)}`);
      }
      counters.sent += 1;
      return;
    }
    if (result.disabled) {
      // VAPID не настроен на сервере: не ретраим и не пишем DLQ, честно помечаем skipped.
      await deps.store.markDelivery(delivery.id, { status: 'skipped', attempts: delivery.attempts, last_error: 'push_disabled', completed_at: nowIso });
      counters.skipped += 1;
      return;
    }
    const classification = classifyDeliveryError({ statusCode: result.statusCode, message: result.message });
    const plan = planFailure({
      attempts,
      maxAttempts: delivery.max_attempts,
      classification,
      now: deps.now(),
      random: deps.random,
      message: safeErrorMessage(result.message ?? `push HTTP ${result.statusCode ?? 0}`),
    });
    try {
      await deps.store.markPushSubscription(
        sub.id,
        plan.expireSubscription
          ? { expired_at: nowIso, last_failure_at: nowIso, failure_count: sub.failure_count + 1 }
          : { last_failure_at: nowIso, failure_count: sub.failure_count + 1 },
      );
    } catch (error) {
      addError(counters, `push subscription update: ${safeErrorMessage(error)}`);
    }
    await applyDeliveryFailure(deps, counters, delivery, plan, nowIso);
    return;
  }

  // Email
  if (!deps.emailAdapter.enabled) {
    await deps.store.markDelivery(delivery.id, {
      status: 'skipped',
      attempts: delivery.attempts,
      last_error: deps.emailAdapter.disabledReason ?? 'email_disabled',
      completed_at: nowIso,
    });
    counters.skipped += 1;
    return;
  }
  const attempts = delivery.attempts + 1;
  if (!ctx.email) {
    const plan = planFailure({
      attempts,
      maxAttempts: delivery.max_attempts,
      classification: 'permanent',
      now: deps.now(),
      random: deps.random,
      message: 'email_missing',
    });
    await applyDeliveryFailure(deps, counters, delivery, plan, nowIso);
    return;
  }
  const rendered = renderNotificationEmail({
    title: ctx.notification.title,
    body: ctx.notification.body,
    link: ctx.notification.link,
    siteUrl: deps.siteUrl,
  });
  try {
    const res = await withTimeout(
      deps.emailAdapter.send({
        to: ctx.email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey: `delivery:${delivery.id}`,
      }),
      timeoutMs,
      'email',
    );
    if (res.status === 'disabled') {
      await deps.store.markDelivery(delivery.id, {
        status: 'skipped',
        attempts: delivery.attempts,
        last_error: res.disabledReason ?? 'email_disabled',
        completed_at: nowIso,
      });
      counters.skipped += 1;
      return;
    }
    await deps.store.markDelivery(delivery.id, {
      status: 'sent',
      attempts,
      last_error: null,
      completed_at: nowIso,
      provider_message_id: res.id ?? 'email',
    });
    counters.sent += 1;
  } catch (error) {
    const info = errorInfo(error);
    const classification = classifyDeliveryError(info);
    const plan = planFailure({
      attempts,
      maxAttempts: delivery.max_attempts,
      classification,
      now: deps.now(),
      random: deps.random,
      message: safeErrorMessage(info.message ?? 'email_error'),
    });
    await applyDeliveryFailure(deps, counters, delivery, plan, nowIso);
  }
}

/** Задание deliveries: захват очереди внешних каналов, отправка, ретраи, DLQ. */
export async function runDeliveriesJob(deps: RunnerDeps, opts: RunnerOptions = {}): Promise<JobResult> {
  const timeoutMs = opts.sendTimeoutMs ?? 10_000;
  const maxTotal = opts.maxTotal ?? 100;
  const batchSize = Math.min(25, Math.max(1, opts.batchSize ?? 25));
  return runLocked('deliveries', deps, opts, async (counters) => {
    let cursor: Record<string, unknown> = {};
    try {
      cursor = await deps.store.getCheckpoint('deliveries');
    } catch {
      cursor = {};
    }
    while (counters.processed < maxTotal) {
      const want = Math.min(batchSize, maxTotal - counters.processed);
      const batch = await deps.store.claimDeliveries(want, deps.workerId, opts.claimLockSeconds ?? 120);
      if (!batch.length) break;
      for (const delivery of batch) {
        counters.processed += 1;
        try {
          await processDelivery(deps, counters, delivery, timeoutMs);
        } catch (error) {
          counters.failed += 1;
          addError(counters, `delivery ${delivery.id}: ${safeErrorMessage(error)}`);
        }
      }
      cursor = { lastDeliveryId: batch[batch.length - 1].id, at: deps.now().toISOString() };
      await deps.store.saveCheckpoint('deliveries', cursor);
      if (batch.length < want) break;
    }
    return { cursor };
  });
}

/** Задание releases: синк релиз-событий каталога и рассылка подписчикам библиотеки/прогресса. */
export async function runReleasesJob(deps: RunnerDeps, opts: RunnerOptions = {}): Promise<JobResult> {
  const maxTotal = opts.maxTotal ?? 1000;
  return runLocked('releases', deps, opts, async (counters) => {
    const now = deps.now();
    const nowIso = now.toISOString();
    const horizonIso = new Date(now.getTime() + 14 * 24 * 3600_000).toISOString();
    const known = await deps.store.listKnownAnimeSchedule(nowIso, horizonIso);
    const candidates: ReleaseCandidate[] = [];
    if (deps.animeSource?.available) {
      candidates.push(...diffAnimeReleases(deps.animeSource.titles, { now, knownAnimeSchedule: known }));
    }
    if (deps.comicsSource?.available) {
      candidates.push(...diffComicsReleases(deps.comicsSource.works, { now }));
    }

    let eventsInserted = 0;
    for (const candidate of candidates) {
      const res = await deps.store.upsertReleaseEvent(candidate);
      if (!res.inserted) continue;
      eventsInserted += 1;
      counters.created += 1;
      const previousKey = candidate.payload.previousEventKey;
      if (candidate.eventType === 'schedule_change' && typeof previousKey === 'string' && previousKey) {
        await deps.store.cancelReleaseEvent(previousKey);
      }
    }
    await deps.store.saveCheckpoint('releases', { phase: 'sync', candidates: candidates.length, at: nowIso });

    let notificationsCreated = 0;
    let notificationsDuplicate = 0;
    let eventsProcessed = 0;
    let lastEventId: number | null = null;
    const batchLimit = 50;
    let guard = 0;
    while (eventsProcessed < maxTotal && guard < 200) {
      guard += 1;
      const events = await deps.store.listUnprocessedReleaseEvents(batchLimit);
      if (!events.length) break;
      let failedBatch = false;
      for (const event of events) {
        if (eventsProcessed >= maxTotal) break;
        counters.processed += 1;
        eventsProcessed += 1;
        lastEventId = event.id;
        try {
          const draft = notificationForRelease(releaseEventToCandidate(event));
          const subscribers = await deps.store.findReleaseSubscribers(event, SUBSCRIBER_LIMIT);
          let ingestFailed = false;
          for (const userId of subscribers) {
            const result: IngestResult = await deps.store.ingestNotification({
              userId,
              type: draft.type,
              category: draft.category,
              title: draft.title,
              body: draft.body,
              link: draft.link,
              entityKind: draft.entityKind,
              entityId: draft.entityId,
              dedupeKey: draft.dedupeKey,
              priority: draft.priority,
              scheduledFor: event.event_type === 'expected' ? event.scheduled_for : null,
            });
            if (result.created) {
              notificationsCreated += 1;
              counters.created += 1;
            } else if (result.ok) {
              notificationsDuplicate += 1;
              counters.skipped += 1;
            } else {
              ingestFailed = true;
              counters.failed += 1;
              addError(counters, `release ingest ${event.event_key}: ${result.reason ?? 'rejected'}`);
            }
          }
          if (ingestFailed) {
            // Чтобы событие не ретраилось бесконечно, фиксируем его в DLQ и помечаем обработанным.
            await safeDeadLetter(
              deps,
              counters,
              'releases',
              `release:${event.event_key}`,
              { eventId: event.id, eventKey: event.event_key, workKind: event.work_kind, workId: event.work_id },
              'notification_ingest_failed',
              1,
            );
          }
          await deps.store.markReleaseEventProcessed(event.id);
          await deps.store.saveCheckpoint('releases', {
            phase: 'notify',
            lastEventId: event.id,
            at: deps.now().toISOString(),
          });
        } catch (error) {
          failedBatch = true;
          counters.failed += 1;
          addError(counters, `release event ${event.event_key}: ${safeErrorMessage(error)}`);
          try {
            await safeDeadLetter(
              deps,
              counters,
              'releases',
              `release:${event.event_key}`,
              { eventId: event.id, eventKey: event.event_key, workKind: event.work_kind, workId: event.work_id },
              safeErrorMessage(error),
              1,
            );
            await deps.store.markReleaseEventProcessed(event.id);
          } catch (markError) {
            addError(counters, `release event ${event.event_key} mark: ${safeErrorMessage(markError)}`);
          }
        }
      }
      if (failedBatch || events.length < batchLimit) break;
    }

    return {
      cursor: { phase: 'notify', lastEventId, at: nowIso },
      meta: { candidates: candidates.length, eventsInserted, eventsProcessed, notificationsCreated, notificationsDuplicate },
    };
  });
}

/** Задание digests: отправка накопленных дайджестов (push/email) с ретраями. */
export async function runDigestsJob(deps: RunnerDeps, opts: RunnerOptions = {}): Promise<JobResult> {
  const timeoutMs = opts.sendTimeoutMs ?? 10_000;
  const limit = opts.maxTotal ?? 25;
  return runLocked('digests', deps, opts, async (counters) => {
    const now = deps.now();
    const nowIso = now.toISOString();
    const due = await deps.store.listDueDigests(nowIso, limit);
    let digestsSent = 0;

    for (const digest of due) {
      counters.processed += 1;
      const attemptNo = digest.attempts + 1;
      const deliveries = await deps.store.listDigestDeliveries(digest.id);
      if (!deliveries.length) {
        await deps.store.updateDigest(digest.id, { status: 'skipped', last_error: 'empty', attempts: digest.attempts });
        counters.skipped += 1;
        continue;
      }
      if (digest.channel === 'email' && !deps.emailAdapter.enabled) {
        for (const d of deliveries) {
          await deps.store.markDelivery(d.id, {
            status: 'skipped',
            last_error: deps.emailAdapter.disabledReason ?? 'email_disabled',
            completed_at: nowIso,
          });
          counters.skipped += 1;
        }
        await deps.store.updateDigest(digest.id, { status: 'skipped', last_error: deps.emailAdapter.disabledReason ?? 'email_disabled', attempts: attemptNo });
        continue;
      }

      // Собираем уникальные уведомления дайджеста.
      const contexts = new Map<number, DeliveryContext>();
      const itemMap = new Map<string, DigestItem>();
      for (const d of deliveries) {
        const ctx = await deps.store.loadDeliveryContext(d);
        contexts.set(d.id, ctx);
        if (ctx.notification && !itemMap.has(ctx.notification.id)) {
          itemMap.set(ctx.notification.id, {
            id: ctx.notification.id,
            title: ctx.notification.title,
            body: ctx.notification.body,
            link: ctx.notification.link,
            category: ctx.notification.category,
          });
        }
      }
      const items = [...itemMap.values()];
      if (!items.length) {
        for (const d of deliveries) {
          await deps.store.markDelivery(d.id, { status: 'cancelled', last_error: 'notification_missing', completed_at: nowIso });
        }
        await deps.store.updateDigest(digest.id, { status: 'cancelled', last_error: 'notification_missing', attempts: attemptNo });
        counters.skipped += 1;
        continue;
      }

      let anySent = false;
      let anyRetry = false;
      let anyDead = false;
      let minNextMs: number | null = null;

      if (digest.channel === 'push') {
        const payload = JSON.stringify(buildDigestPushPayload({ digestId: digest.id, items }));
        for (const d of deliveries) {
          const ctx = contexts.get(d.id);
          const sub = ctx?.subscription ?? null;
          if (sub && (sub.expired_at || sub.disabled_at)) {
            await deps.store.markDelivery(d.id, { status: 'cancelled', last_error: 'subscription_unavailable', completed_at: nowIso });
            counters.skipped += 1;
            continue;
          }
          const attempts = d.attempts + 1;
          if (!sub) {
            const plan = planFailure({ attempts, maxAttempts: d.max_attempts, classification: 'permanent', now: deps.now(), random: deps.random, message: 'subscription_missing' });
            await applyDeliveryFailure(deps, counters, d, plan, nowIso);
            anyDead = true;
            continue;
          }
          let result: Awaited<ReturnType<PushSender>>;
          try {
            result = await withTimeout(deps.pushSender({ endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }, payload), timeoutMs, 'digest-push');
          } catch (error) {
            result = { ok: false, statusCode: 0, message: safeErrorMessage(error) };
          }
          if (result.ok) {
            await deps.store.markDelivery(d.id, { status: 'sent', attempts, last_error: null, completed_at: nowIso, provider_message_id: 'webpush-digest' });
            await deps.store.markPushSubscription(sub.id, { last_success_at: nowIso, failure_count: 0 }).catch((error) => addError(counters, safeErrorMessage(error)));
            counters.sent += 1;
            anySent = true;
            continue;
          }
          if (result.disabled) {
            await deps.store.markDelivery(d.id, { status: 'skipped', attempts: d.attempts, last_error: 'push_disabled', completed_at: nowIso });
            counters.skipped += 1;
            continue;
          }
          const classification = classifyDeliveryError({ statusCode: result.statusCode, message: result.message });
          const plan = planFailure({
            attempts,
            maxAttempts: d.max_attempts,
            classification,
            now: deps.now(),
            random: deps.random,
            message: safeErrorMessage(result.message ?? `push HTTP ${result.statusCode ?? 0}`),
          });
          await deps.store.markPushSubscription(
            sub.id,
            plan.expireSubscription
              ? { expired_at: nowIso, last_failure_at: nowIso, failure_count: sub.failure_count + 1 }
              : { last_failure_at: nowIso, failure_count: sub.failure_count + 1 },
          );
          await applyDeliveryFailure(deps, counters, d, plan, nowIso);
          if (plan.status === 'dead') anyDead = true;
          else {
            anyRetry = true;
            const nextMs = Date.parse(plan.nextAttemptAt ?? nowIso);
            if (Number.isFinite(nextMs) && (minNextMs === null || nextMs < minNextMs)) minNextMs = nextMs;
          }
        }
      } else {
        const delivery = deliveries[0];
        const ctx = contexts.get(delivery.id);
        const attempts = delivery.attempts + 1;
        if (!ctx?.email) {
          const plan = planFailure({ attempts, maxAttempts: delivery.max_attempts, classification: 'permanent', now: deps.now(), random: deps.random, message: 'email_missing' });
          await applyDeliveryFailure(deps, counters, delivery, plan, nowIso);
          anyDead = true;
        } else {
          const rendered = renderDigestEmail({ items, siteUrl: deps.siteUrl });
          try {
            const res = await withTimeout(
              deps.emailAdapter.send({
                to: ctx.email,
                subject: rendered.subject,
                html: rendered.html,
                text: rendered.text,
                idempotencyKey: `digest:${digest.id}:${attemptNo}`,
              }),
              timeoutMs,
              'digest-email',
            );
            if (res.status === 'disabled') {
              await deps.store.markDelivery(delivery.id, { status: 'skipped', last_error: res.disabledReason ?? 'email_disabled', completed_at: nowIso });
              counters.skipped += 1;
            } else {
              await deps.store.markDelivery(delivery.id, { status: 'sent', attempts, last_error: null, completed_at: nowIso, provider_message_id: res.id ?? 'email-digest' });
              counters.sent += 1;
              anySent = true;
            }
          } catch (error) {
            const info = errorInfo(error);
            const classification = classifyDeliveryError(info);
            const plan = planFailure({
              attempts,
              maxAttempts: delivery.max_attempts,
              classification,
              now: deps.now(),
              random: deps.random,
              message: safeErrorMessage(info.message ?? 'email_error'),
            });
            await applyDeliveryFailure(deps, counters, delivery, plan, nowIso);
            if (plan.status === 'dead') anyDead = true;
            else {
              anyRetry = true;
              const nextMs = Date.parse(plan.nextAttemptAt ?? nowIso);
              if (Number.isFinite(nextMs)) minNextMs = nextMs;
            }
          }
        }
      }

      if (anySent) {
        await deps.store.updateDigest(digest.id, {
          status: 'sent',
          attempts: attemptNo,
          sent_at: nowIso,
          item_count: items.length,
          last_error: anyRetry || anyDead ? 'partial_failure' : null,
        });
        digestsSent += 1;
      } else if (anyRetry && attemptNo < DIGEST_MAX_ATTEMPTS) {
        const fallbackNext = deps.now().getTime() + computeBackoffMs(attemptNo, { random: deps.random });
        const nextIso = new Date(minNextMs !== null ? Math.min(minNextMs, fallbackNext) : fallbackNext).toISOString();
        await deps.store.updateDigest(digest.id, {
          status: 'pending',
          attempts: attemptNo,
          item_count: items.length,
          scheduled_for: nextIso,
          last_error: 'retry_scheduled',
        });
      } else if (anyRetry || anyDead) {
        await deps.store.updateDigest(digest.id, {
          status: 'failed',
          attempts: attemptNo,
          item_count: items.length,
          last_error: 'delivery_failed',
        });
      } else {
        await deps.store.updateDigest(digest.id, {
          status: 'skipped',
          attempts: attemptNo,
          item_count: items.length,
          last_error: 'no_channels',
        });
      }
    }

    return { cursor: { at: nowIso }, meta: { due: due.length, digestsSent } };
  });
}

/** Задание cleanup: отмена устаревших уведомлений и очистка старых запусков/DLQ. */
export async function runCleanupJob(deps: RunnerDeps, opts: RunnerOptions = {}): Promise<JobResult> {
  return runLocked('cleanup', deps, opts, async (counters) => {
    const now = deps.now();
    const cancelled = await deps.store.cancelStale(now.toISOString());
    counters.processed += cancelled;
    const olderThan = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString();
    const cleaned = await deps.store.cleanupOld(olderThan);
    return {
      cursor: { at: now.toISOString() },
      meta: { cancelledNotifications: cancelled, cleanedRuns: cleaned.runs, cleanedDeadLetters: cleaned.deadLetters },
    };
  });
}

/** Диспетчер заданий по имени (для cron-роута). */
export async function runAutomationJob(job: AutomationJob, deps: RunnerDeps, opts: RunnerOptions = {}): Promise<JobResult> {
  switch (job) {
    case 'releases':
      return runReleasesJob(deps, opts);
    case 'deliveries':
      return runDeliveriesJob(deps, opts);
    case 'digests':
      return runDigestsJob(deps, opts);
    case 'cleanup':
      return runCleanupJob(deps, opts);
  }
}
