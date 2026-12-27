import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Направление C: задания автоматизации на фейковом AutomationStore.
 * Без сети, без Supabase и без реальных отправок: проверяются блокировки,
 * ретраи/backoff, DLQ, таймауты, чекпоинты, релизы, дайджесты и disabled-каналы.
 */

vi.mock('@/lib/supabase/admin', () => ({ createAdminSupabase: vi.fn(() => null) }));

import {
  runAutomationJob,
  runCleanupJob,
  runDeliveriesJob,
  runDigestsJob,
  runReleasesJob,
  withTimeout,
  type RunnerDeps,
  type RunnerOptions,
} from '@/lib/automation/runner';
import { AutomationNotConfiguredError, buildRunnerDeps, executeAutomationJob } from '@/lib/automation/jobs';
import {
  isAutomationJob,
  type AutomationJob,
  type AutomationStore,
  type DeliveryContext,
  type DeliveryNotification,
  type DeliveryRow,
  type DeliverySubscription,
  type DeliveryUpdate,
  type DigestRow,
  type DigestUpdate,
  type IngestNotificationInput,
  type IngestResult,
  type KnownAnimeScheduleItem,
  type ReleaseEventRow,
  type RunFinishUpdate,
  type RunStartInput,
  type StatusSnapshot,
  type SubscriptionUpdate,
} from '@/lib/automation/store';
import {
  COMICS_RELEASE_UNAVAILABLE_REASON,
  comicsReleaseSourceFromRows,
  loadComicsReleaseSource,
  type AnimeReleaseSource,
  type ComicsReleaseSource,
} from '@/lib/automation/sources';
import type { AnimeReleaseInput, ReleaseCandidate } from '@/lib/automation/releases';
import { createEmailAdapter, type EmailMessage } from '@/lib/notifications/email';
import type { PushSender } from '@/lib/notifications/push-sender';

const NOW_ISO = '2026-12-27T12:00:00.000Z';
const NOW = new Date(NOW_ISO);
const HOUR = 3600_000;
const DAY = 24 * HOUR;

let nextDeliveryId = 1;

beforeEach(() => {
  nextDeliveryId = 1;
});

type FailKey = keyof AutomationStore;

interface DeadLetterRecord {
  job: string;
  itemKey: string;
  payload: Record<string, unknown>;
  error: string;
  attempts: number;
}

/**
 * Фейковое хранилище: в памяти, с внедряемыми сбоями (failMethod) и журналами
 * вызовов. Повторяет контракт Supabase-реализации: уникальность event_key,
 * дедупликация ingest по (userId, dedupeKey), захват pending-доставок.
 */
class FakeAutomationStore implements AutomationStore {
  failMethod: Partial<Record<FailKey, Error>> = {};
  private maybeFail(name: FailKey): void {
    const error = this.failMethod[name];
    if (error) throw error;
  }

  // --- Блокировки ---
  lockResult: boolean | null = null;
  lockCalls: Array<{ name: string; holder: string; ttlSeconds: number }> = [];
  unlockCalls: Array<{ name: string; holder: string }> = [];
  private locks = new Map<string, string>();

  async tryLock(name: string, holder: string, ttlSeconds: number): Promise<boolean> {
    this.maybeFail('tryLock');
    this.lockCalls.push({ name, holder, ttlSeconds });
    if (this.lockResult !== null) return this.lockResult;
    if (this.locks.has(name)) return false;
    this.locks.set(name, holder);
    return true;
  }

  async unlock(name: string, holder: string): Promise<void> {
    this.maybeFail('unlock');
    this.unlockCalls.push({ name, holder });
    if (this.locks.get(name) === holder) this.locks.delete(name);
  }

  // --- Запуски ---
  startRunCalls: RunStartInput[] = [];
  finishRunCalls: Array<{ runId: number; patch: RunFinishUpdate }> = [];
  nextRunId = 1;

  async startRun(input: RunStartInput): Promise<number> {
    this.maybeFail('startRun');
    this.startRunCalls.push(input);
    return this.nextRunId++;
  }

  async finishRun(runId: number, patch: RunFinishUpdate): Promise<void> {
    this.maybeFail('finishRun');
    this.finishRunCalls.push({ runId, patch });
  }

  // --- Чекпоинты ---
  checkpoints = new Map<AutomationJob, Record<string, unknown>>();
  checkpointSaves: Array<{ job: AutomationJob; cursor: Record<string, unknown> }> = [];

  async getCheckpoint(job: AutomationJob): Promise<Record<string, unknown>> {
    this.maybeFail('getCheckpoint');
    return this.checkpoints.get(job) ?? {};
  }

  async saveCheckpoint(job: AutomationJob, cursor: Record<string, unknown>): Promise<void> {
    this.maybeFail('saveCheckpoint');
    this.checkpointSaves.push({ job, cursor });
    this.checkpoints.set(job, cursor);
  }

  // --- Релиз-события ---
  knownSchedule: KnownAnimeScheduleItem[] = [];
  knownScheduleCalls: Array<{ fromIso: string; toIso: string }> = [];
  releaseEvents = new Map<string, ReleaseEventRow>();
  processedEventIds = new Set<number>();
  cancelledEventKeys: string[] = [];
  upsertCalls: string[] = [];
  private cancelledIds = new Set<number>();
  private nextEventId = 1;

  async listKnownAnimeSchedule(fromIso: string, toIso: string): Promise<KnownAnimeScheduleItem[]> {
    this.maybeFail('listKnownAnimeSchedule');
    this.knownScheduleCalls.push({ fromIso, toIso });
    return this.knownSchedule.map((item) => ({ ...item }));
  }

  async upsertReleaseEvent(candidate: ReleaseCandidate): Promise<{ id: number; inserted: boolean }> {
    this.maybeFail('upsertReleaseEvent');
    this.upsertCalls.push(candidate.eventKey);
    const existing = this.releaseEvents.get(candidate.eventKey);
    if (existing) return { id: existing.id, inserted: false };
    const id = this.nextEventId++;
    this.releaseEvents.set(candidate.eventKey, {
      id,
      work_kind: candidate.workKind,
      work_id: candidate.workId,
      unit_type: candidate.unitType,
      unit_number: candidate.unitNumber,
      event_type: candidate.eventType,
      title: candidate.title,
      link: candidate.link,
      scheduled_for: candidate.scheduledFor,
      event_key: candidate.eventKey,
      payload: { ...candidate.payload },
    });
    return { id, inserted: true };
  }

  async cancelReleaseEvent(eventKey: string): Promise<void> {
    this.maybeFail('cancelReleaseEvent');
    this.cancelledEventKeys.push(eventKey);
    const row = this.releaseEvents.get(eventKey);
    if (row) this.cancelledIds.add(row.id);
  }

  async listUnprocessedReleaseEvents(limit: number): Promise<ReleaseEventRow[]> {
    this.maybeFail('listUnprocessedReleaseEvents');
    return [...this.releaseEvents.values()]
      .filter((row) => !this.processedEventIds.has(row.id) && !this.cancelledIds.has(row.id))
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map((row) => ({ ...row, payload: { ...row.payload } }));
  }

  async markReleaseEventProcessed(id: number): Promise<void> {
    this.maybeFail('markReleaseEventProcessed');
    this.processedEventIds.add(id);
  }

  seedReleaseEvent(input: Omit<ReleaseEventRow, 'id'>): ReleaseEventRow {
    const full: ReleaseEventRow = { ...input, id: this.nextEventId++ };
    this.releaseEvents.set(full.event_key, full);
    return full;
  }

  // --- Подписчики и ingest ---
  releaseSubscribers = new Map<string, string[]>();
  defaultSubscribers: string[] = [];
  subscriberCalls: Array<{ eventKey: string; limit: number }> = [];
  ingestCalls: IngestNotificationInput[] = [];
  ingestFail = false;
  ingestFailUser: string | null = null;
  notifications = new Map<string, { id: string; userId: string; input: IngestNotificationInput }>();

  async findReleaseSubscribers(event: ReleaseEventRow, limit: number): Promise<string[]> {
    this.maybeFail('findReleaseSubscribers');
    this.subscriberCalls.push({ eventKey: event.event_key, limit });
    const list = this.releaseSubscribers.get(event.event_key) ?? this.defaultSubscribers;
    return [...list].slice(0, limit);
  }

  async ingestNotification(input: IngestNotificationInput): Promise<IngestResult> {
    this.maybeFail('ingestNotification');
    this.ingestCalls.push(input);
    if (this.ingestFail || (this.ingestFailUser !== null && input.userId === this.ingestFailUser)) {
      return { ok: false, created: false, reason: 'rejected' };
    }
    const key = input.userId + '|' + input.dedupeKey;
    if (this.notifications.has(key)) return { ok: true, created: false, reason: 'duplicate' };
    const id = 'notif-' + (this.notifications.size + 1);
    this.notifications.set(key, { id, userId: input.userId, input });
    return { ok: true, created: true, id };
  }

  // --- Доставки ---
  deliveries: DeliveryRow[] = [];
  deliveryUpdates: Array<{ id: number; patch: DeliveryUpdate }> = [];
  claimCalls: Array<{ limit: number; worker: string; lockSeconds: number }> = [];
  notificationsById = new Map<string, DeliveryNotification>();
  subscriptions = new Map<string, DeliverySubscription>();
  emailByUser = new Map<string, string | null>();
  contextLoads: DeliveryRow[] = [];
  subscriptionUpdates: Array<{ id: string; patch: SubscriptionUpdate }> = [];
  deadLetters: DeadLetterRecord[] = [];

  async claimDeliveries(limit: number, worker: string, lockSeconds: number): Promise<DeliveryRow[]> {
    this.maybeFail('claimDeliveries');
    this.claimCalls.push({ limit, worker, lockSeconds });
    const batch = this.deliveries.filter((row) => row.status === 'pending' || row.status === 'failed').slice(0, limit);
    for (const row of batch) row.status = 'sending';
    return batch.map((row) => ({ ...row }));
  }

  async loadDeliveryContext(delivery: DeliveryRow): Promise<DeliveryContext> {
    this.maybeFail('loadDeliveryContext');
    this.contextLoads.push(delivery);
    const notif = this.notificationsById.get(delivery.notification_id) ?? null;
    const sub =
      delivery.channel === 'push' && delivery.push_subscription_id ? (this.subscriptions.get(delivery.push_subscription_id) ?? null) : null;
    const email = delivery.channel === 'email' ? (this.emailByUser.get(delivery.user_id) ?? null) : null;
    return {
      notification: notif ? { ...notif } : null,
      subscription: sub ? { ...sub } : null,
      email,
    };
  }

  private findDelivery(id: number): DeliveryRow | undefined {
    const direct = this.deliveries.find((row) => row.id === id);
    if (direct) return direct;
    for (const rows of this.digestDeliveries.values()) {
      const found = rows.find((row) => row.id === id);
      if (found) return found;
    }
    return undefined;
  }

  async markDelivery(id: number, patch: DeliveryUpdate): Promise<void> {
    this.maybeFail('markDelivery');
    this.deliveryUpdates.push({ id, patch });
    const row = this.findDelivery(id);
    if (row) Object.assign(row, patch);
  }

  async markPushSubscription(id: string, patch: SubscriptionUpdate): Promise<void> {
    this.maybeFail('markPushSubscription');
    this.subscriptionUpdates.push({ id, patch });
    const sub = this.subscriptions.get(id);
    if (sub) Object.assign(sub, patch);
  }

  async addDeadLetter(job: string, itemKey: string, payload: Record<string, unknown>, error: string, attempts: number): Promise<void> {
    this.maybeFail('addDeadLetter');
    const record: DeadLetterRecord = { job, itemKey, payload, error, attempts };
    const idx = this.deadLetters.findIndex((item) => item.job === job && item.itemKey === itemKey);
    if (idx >= 0) this.deadLetters[idx] = record;
    else this.deadLetters.push(record);
  }

  // --- Дайджесты ---
  digests: DigestRow[] = [];
  digestDeliveries = new Map<string, DeliveryRow[]>();
  digestUpdates: Array<{ id: string; patch: DigestUpdate }> = [];
  digestListCalls: Array<{ nowIso: string; limit: number }> = [];

  async listDueDigests(nowIso: string, limit: number): Promise<DigestRow[]> {
    this.maybeFail('listDueDigests');
    this.digestListCalls.push({ nowIso, limit });
    return this.digests
      .filter((row) => row.status === 'pending' && Date.parse(row.scheduled_for) <= Date.parse(nowIso))
      .sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async listDigestDeliveries(digestId: string): Promise<DeliveryRow[]> {
    this.maybeFail('listDigestDeliveries');
    return (this.digestDeliveries.get(digestId) ?? [])
      .filter((row) => row.status === 'scheduled' || row.status === 'failed' || row.status === 'pending')
      .map((row) => ({ ...row }));
  }

  async updateDigest(id: string, patch: DigestUpdate): Promise<void> {
    this.maybeFail('updateDigest');
    this.digestUpdates.push({ id, patch });
    const row = this.digests.find((item) => item.id === id);
    if (row) Object.assign(row, patch);
  }

  // --- Очистка и статус ---
  cancelStaleResult = 0;
  cancelStaleCalls: string[] = [];
  cleanupResult = { runs: 0, deadLetters: 0 };
  cleanupOlderCalls: string[] = [];
  statusSnapshotResult: StatusSnapshot | null = null;

  async cancelStale(nowIso: string): Promise<number> {
    this.maybeFail('cancelStale');
    this.cancelStaleCalls.push(nowIso);
    return this.cancelStaleResult;
  }

  async cleanupOld(olderThanIso: string): Promise<{ runs: number; deadLetters: number }> {
    this.maybeFail('cleanupOld');
    this.cleanupOlderCalls.push(olderThanIso);
    return { ...this.cleanupResult };
  }

  async statusSnapshot(nowIso: string): Promise<StatusSnapshot> {
    this.maybeFail('statusSnapshot');
    if (this.statusSnapshotResult) return this.statusSnapshotResult;
    return {
      nowIso,
      runs: [],
      pendingDeliveries: 0,
      failedDeliveries: 0,
      deadDeliveries: 0,
      pendingDigests: 0,
      unprocessedReleaseEvents: 0,
      deadLetters: 0,
      activeLocks: 0,
    };
  }
}


const EMAIL_ENV = {
  EMAIL_ENABLED: 'true',
  EMAIL_PROVIDER: 'stub',
  EMAIL_FROM: 'no-reply@aninova.example',
  EMAIL_API_KEY: 'test-key',
};

function delivery(overrides: Partial<DeliveryRow> = {}): DeliveryRow {
  const id = overrides.id ?? nextDeliveryId++;
  return {
    id,
    notification_id: 'n1',
    user_id: 'u1',
    channel: 'push',
    status: 'pending',
    attempts: 0,
    max_attempts: 3,
    scheduled_for: '2026-12-27T11:59:00.000Z',
    digest_id: null,
    push_subscription_id: 'sub-1',
    dedupe_key: 'notif-' + id,
    last_error: null,
    ...overrides,
  };
}

function notification(overrides: Partial<DeliveryNotification> = {}): DeliveryNotification {
  return {
    id: 'n1',
    type: 'new_episode',
    category: 'anime_releases',
    title: 'Вышла серия 1',
    body: 'Описание',
    link: '/anime/one-piece',
    ...overrides,
  };
}

function subscription(overrides: Partial<DeliverySubscription> = {}): DeliverySubscription {
  return {
    id: 'sub-1',
    user_id: 'u1',
    endpoint: 'https://push.example/sub-1',
    p256dh: 'p256dh-key',
    auth: 'auth-key',
    failure_count: 0,
    disabled_at: null,
    expired_at: null,
    ...overrides,
  };
}

function digestRow(overrides: Partial<DigestRow> = {}): DigestRow {
  return {
    id: 'd1',
    user_id: 'u1',
    channel: 'push',
    batch_key: '2026-12-27',
    scheduled_for: '2026-12-27T11:55:00.000Z',
    status: 'pending',
    item_count: 2,
    attempts: 0,
    ...overrides,
  };
}

function seedDelivery(
  store: FakeAutomationStore,
  rowOverrides: Partial<DeliveryRow> = {},
  seed: { notification?: DeliveryNotification | null; subscription?: DeliverySubscription | null } = {},
): DeliveryRow {
  const row = delivery(rowOverrides);
  store.deliveries.push(row);
  const notif = seed.notification === undefined ? notification({ id: row.notification_id }) : seed.notification;
  if (notif) store.notificationsById.set(row.notification_id, notif);
  const subId = row.push_subscription_id ?? 'sub-1';
  const sub = seed.subscription === undefined ? subscription({ id: subId }) : seed.subscription;
  if (sub) store.subscriptions.set(sub.id, sub);
  return row;
}

interface DigestDeliverySeed {
  row?: Partial<DeliveryRow>;
  notification?: DeliveryNotification | null;
  subscription?: DeliverySubscription | null;
  email?: string | null;
}

function seedDigest(store: FakeAutomationStore, digestOverrides: Partial<DigestRow> = {}, specs: DigestDeliverySeed[] = [{}]): DigestRow {
  const digest = digestRow(digestOverrides);
  store.digests.push(digest);
  const list: DeliveryRow[] = [];
  for (const spec of specs) {
    const row = delivery({
      ...spec.row,
      channel: digest.channel,
      digest_id: digest.id,
      ...(digest.channel === 'push' ? {} : { push_subscription_id: null }),
    });
    list.push(row);
    const notif = spec.notification === undefined ? notification({ id: row.notification_id }) : spec.notification;
    if (notif) store.notificationsById.set(row.notification_id, notif);
    if (digest.channel === 'push') {
      const subId = row.push_subscription_id ?? 'sub-1';
      const sub = spec.subscription === undefined ? subscription({ id: subId }) : spec.subscription;
      if (sub) store.subscriptions.set(sub.id, sub);
    } else {
      const mail = spec.email === undefined ? 'u1@example.com' : spec.email;
      if (mail !== null) store.emailByUser.set(row.user_id, mail);
    }
  }
  store.digestDeliveries.set(digest.id, list);
  return digest;
}

function makeDeps(store: AutomationStore, overrides: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    store,
    now: () => new Date(NOW.getTime()),
    workerId: 'worker-test',
    pushSender: pushMock({ ok: true, statusCode: 201 }),
    emailAdapter: createEmailAdapter({}),
    siteUrl: 'https://aninova.example',
    random: () => 0.5,
    animeSource: { source: 'catalog', available: false, titles: [] },
    comicsSource: { source: 'comics', available: false, reason: COMICS_RELEASE_UNAVAILABLE_REASON, works: [] },
    liveLog: () => undefined,
    ...overrides,
  };
}

function pushMock(result: Awaited<ReturnType<PushSender>> = { ok: true, statusCode: 201 }) {
  return vi.fn<PushSender>(async () => result);
}

function emailStub(result: { id?: string } | Error = { id: 'msg_1' }) {
  const send = vi.fn(async (message: EmailMessage) => {
    void message;
    if (result instanceof Error) throw result;
    return result;
  });
  const adapter = createEmailAdapter(EMAIL_ENV, { transport: { send } });
  return { adapter, send };
}

function animeTitle(overrides: Partial<AnimeReleaseInput> = {}): AnimeReleaseInput {
  return {
    slug: 'one-piece',
    title: 'Ван-Пис',
    type: 'tv',
    status: 'ongoing',
    episodes: null,
    episodesReleased: 1135,
    epdates: null,
    airing: [
      { ep: 1135, at: NOW.getTime() - HOUR },
      { ep: 1136, at: NOW.getTime() + 2 * DAY },
    ],
    hidden: false,
    ...overrides,
  };
}

function animeSource(titles: AnimeReleaseInput[]): AnimeReleaseSource {
  return { source: 'catalog', available: true, titles };
}

function unavailableComics(): ComicsReleaseSource {
  return { source: 'comics', available: false, reason: COMICS_RELEASE_UNAVAILABLE_REASON, works: [] };
}

describe('C jobs: блокировки и жизненный цикл запуска', () => {
  it('занятая блокировка: skipped/locked, тело задания не выполняется', async () => {
    const store = new FakeAutomationStore();
    store.lockResult = false;
    const res = await runCleanupJob(makeDeps(store));
    expect(res).toEqual({
      job: 'cleanup',
      status: 'skipped',
      reason: 'locked',
      processed: 0,
      created: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      dead: 0,
      errors: [],
    });
    expect(store.lockCalls).toEqual([{ name: 'automation:cleanup', holder: 'worker-test', ttlSeconds: 300 }]);
    expect(store.startRunCalls).toEqual([]);
    expect(store.finishRunCalls).toEqual([]);
    expect(store.unlockCalls).toEqual([]);
    expect(store.cancelStaleCalls).toEqual([]);
  });

  it('сбой tryLock: failed/lock_error без запуска и снятия блокировки', async () => {
    const store = new FakeAutomationStore();
    store.failMethod.tryLock = new Error('db down');
    const res = await runCleanupJob(makeDeps(store));
    expect(res.status).toBe('failed');
    expect(res.reason).toBe('lock_error');
    expect(res.errors).toEqual(['Error: db down']);
    expect(res.processed).toBe(0);
    expect(store.startRunCalls).toEqual([]);
    expect(store.unlockCalls).toEqual([]);
  });

  it('сбой startRun: failed без finishRun, блокировка снимается', async () => {
    const store = new FakeAutomationStore();
    store.failMethod.startRun = new Error('no runs table');
    const res = await runCleanupJob(makeDeps(store));
    expect(res.status).toBe('failed');
    expect(res.runId).toBeUndefined();
    expect(res.errors).toEqual(['Error: no runs table']);
    expect(store.finishRunCalls).toEqual([]);
    expect(store.unlockCalls).toEqual([{ name: 'automation:cleanup', holder: 'worker-test' }]);
    expect(store.cancelStaleCalls).toEqual([]);
  });

  it('исключение в теле задания: finishRun failed, unlock вызван, runId сохранён', async () => {
    const store = new FakeAutomationStore();
    store.failMethod.cancelStale = new Error('rpc failed');
    const res = await runCleanupJob(makeDeps(store));
    expect(res.status).toBe('failed');
    expect(res.runId).toBe(1);
    expect(res.errors).toEqual(['Error: rpc failed']);
    expect(store.unlockCalls).toEqual([{ name: 'automation:cleanup', holder: 'worker-test' }]);
    expect(store.startRunCalls).toEqual([{ job: 'cleanup', worker: 'worker-test', status: 'running' }]);
    expect(store.finishRunCalls).toHaveLength(1);
    expect(store.finishRunCalls[0].runId).toBe(1);
    expect(store.finishRunCalls[0].patch).toMatchObject({
      status: 'failed',
      processed: 0,
      failed_count: 0,
      dead_count: 0,
      errors: ['Error: rpc failed'],
      cursor: {},
    });
  });

  it('успешный запуск: startRun → тело → finishRun succeeded → unlock', async () => {
    const store = new FakeAutomationStore();
    store.cancelStaleResult = 2;
    store.cleanupResult = { runs: 1, deadLetters: 3 };
    const res = await runCleanupJob(makeDeps(store));
    expect(res).toEqual({
      job: 'cleanup',
      status: 'succeeded',
      runId: 1,
      processed: 2,
      created: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      dead: 0,
      errors: [],
      cursor: { at: NOW_ISO },
      meta: { cancelledNotifications: 2, cleanedRuns: 1, cleanedDeadLetters: 3 },
    });
    expect(store.startRunCalls).toEqual([{ job: 'cleanup', worker: 'worker-test', status: 'running' }]);
    expect(store.finishRunCalls).toEqual([
      {
        runId: 1,
        patch: {
          status: 'succeeded',
          processed: 2,
          created_count: 0,
          sent_count: 0,
          skipped_count: 0,
          failed_count: 0,
          dead_count: 0,
          cursor: { at: NOW_ISO },
          errors: [],
        },
      },
    ]);
    expect(store.unlockCalls).toEqual([{ name: 'automation:cleanup', holder: 'worker-test' }]);
    expect(store.cancelStaleCalls).toEqual([NOW_ISO]);
    expect(store.cleanupOlderCalls).toEqual(['2026-11-27T12:00:00.000Z']);
  });

  it('ошибка finishRun не мешает снятию блокировки', async () => {
    const store = new FakeAutomationStore();
    store.failMethod.finishRun = new Error('finish failed');
    const res = await runCleanupJob(makeDeps(store));
    expect(res.status).toBe('succeeded');
    expect(store.unlockCalls).toEqual([{ name: 'automation:cleanup', holder: 'worker-test' }]);
  });

  it('ошибка cancelStale: status failed, finishRun failed и unlock', async () => {
    const store = new FakeAutomationStore();
    store.failMethod.cancelStale = new Error('cancel stale failed');
    const res = await runCleanupJob(makeDeps(store));
    expect(res.status).toBe('failed');
    expect(res.errors).toEqual(['Error: cancel stale failed']);
    expect(store.finishRunCalls[0].patch.status).toBe('failed');
    expect(store.unlockCalls).toHaveLength(1);
  });

  it('runAutomationJob диспетчеризует cleanup; isAutomationJob проверяет имена заданий', async () => {
    const store = new FakeAutomationStore();
    const res = await runAutomationJob('cleanup', makeDeps(store));
    expect(res.job).toBe('cleanup');
    expect(res.status).toBe('succeeded');
    expect(isAutomationJob('releases')).toBe(true);
    expect(isAutomationJob('deliveries')).toBe(true);
    expect(isAutomationJob('digests')).toBe(true);
    expect(isAutomationJob('cleanup')).toBe(true);
    expect(isAutomationJob('unknown')).toBe(false);
    expect(isAutomationJob(null)).toBe(false);
  });
});


describe('C jobs: deliveries — push, ретраи, DLQ и disabled-каналы', () => {
  it('push ok: sent, подписка обновлена, чекпоинт lastDeliveryId, payload с внутренним url и тегом', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store);
    const push = pushMock({ ok: true, statusCode: 201 });
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.job).toBe('deliveries');
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({
      processed: 1,
      created: 0,
      sent: 1,
      skipped: 0,
      failed: 0,
      dead: 0,
      errors: [],
      cursor: { lastDeliveryId: row.id, at: NOW_ISO },
    });
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][0]).toEqual({ endpoint: 'https://push.example/sub-1', p256dh: 'p256dh-key', auth: 'auth-key' });
    const payload = JSON.parse(push.mock.calls[0][1]) as Record<string, unknown>;
    expect(payload).toMatchObject({
      title: 'Вышла серия 1',
      body: 'Описание',
      url: '/anime/one-piece',
      tag: 'notification:n1',
      kind: 'notification',
      notificationId: 'n1',
      category: 'anime_releases',
    });
    expect(store.deliveryUpdates).toEqual([
      {
        id: row.id,
        patch: { status: 'sent', attempts: 1, last_error: null, completed_at: NOW_ISO, provider_message_id: 'webpush' },
      },
    ]);
    expect(store.subscriptionUpdates).toEqual([{ id: 'sub-1', patch: { last_success_at: NOW_ISO, failure_count: 0 } }]);
    expect(store.checkpoints.get('deliveries')).toEqual({ lastDeliveryId: row.id, at: NOW_ISO });
    expect(store.claimCalls).toEqual([{ limit: 25, worker: 'worker-test', lockSeconds: 120 }]);
    expect(store.finishRunCalls[0].patch).toMatchObject({
      status: 'succeeded',
      processed: 1,
      sent_count: 1,
      failed_count: 0,
      cursor: { lastDeliveryId: row.id, at: NOW_ISO },
    });

    // Повторный запуск не берёт уже отправленную доставку.
    const second = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(second).toMatchObject({ processed: 0, sent: 0, status: 'succeeded' });
    expect(push).toHaveBeenCalledTimes(1);
    expect(store.claimCalls).toHaveLength(2);
  });

  it('push 5xx: failed с backoff 60с, подписка failure_count+1, без DLQ', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store);
    const push = pushMock({ ok: false, statusCode: 503, message: 'HTTP 503 overloaded' });
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1, dead: 0, errors: [] });
    expect(store.deliveryUpdates).toEqual([
      {
        id: row.id,
        patch: {
          status: 'failed',
          attempts: 1,
          next_attempt_at: '2026-12-27T12:01:00.000Z',
          last_error: 'HTTP 503 overloaded',
          completed_at: null,
        },
      },
    ]);
    expect(store.subscriptionUpdates).toEqual([{ id: 'sub-1', patch: { last_failure_at: NOW_ISO, failure_count: 1 } }]);
    expect(store.subscriptions.get('sub-1')?.expired_at).toBeNull();
    expect(store.deadLetters).toEqual([]);
    expect(store.finishRunCalls[0].patch).toMatchObject({ status: 'partial', failed_count: 1, dead_count: 0 });
  });

  it('push 5xx на последней попытке: dead + DLQ, попытки не растут бесконечно', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { attempts: 2, max_attempts: 3, dedupe_key: 'notif-1' });
    const push = pushMock({ ok: false, statusCode: 503, message: 'HTTP 503' });
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, failed: 0, dead: 1 });
    expect(push).toHaveBeenCalledTimes(1);
    expect(store.deliveryUpdates).toEqual([
      { id: row.id, patch: { status: 'dead', attempts: 3, next_attempt_at: null, last_error: 'HTTP 503', completed_at: NOW_ISO } },
    ]);
    expect(store.deadLetters).toEqual([
      {
        job: 'deliveries',
        itemKey: 'push:notif-1',
        payload: { deliveryId: row.id, notificationId: 'n1', channel: 'push', attempts: 3 },
        error: 'HTTP 503',
        attempts: 3,
      },
    ]);
    expect(store.subscriptionUpdates).toEqual([{ id: 'sub-1', patch: { last_failure_at: NOW_ISO, failure_count: 1 } }]);
    expect(store.finishRunCalls[0].patch).toMatchObject({ status: 'partial', dead_count: 1, failed_count: 0 });
  });

  it('push 410: dead, подписка expired, без DLQ', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { dedupe_key: 'notif-1' });
    const push = pushMock({ ok: false, statusCode: 410, message: 'HTTP 410 gone' });
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ failed: 0, dead: 1 });
    expect(store.deliveryUpdates).toEqual([
      { id: row.id, patch: { status: 'dead', attempts: 1, next_attempt_at: null, last_error: 'HTTP 410 gone', completed_at: NOW_ISO } },
    ]);
    expect(store.subscriptionUpdates).toEqual([
      { id: 'sub-1', patch: { expired_at: NOW_ISO, last_failure_at: NOW_ISO, failure_count: 1 } },
    ]);
    expect(store.subscriptions.get('sub-1')?.expired_at).toBe(NOW_ISO);
    expect(store.deadLetters).toEqual([]);
  });

  it('push 400: постоянная ошибка → dead + DLQ без ретрая', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { dedupe_key: 'notif-1' });
    const push = pushMock({ ok: false, statusCode: 400, message: 'HTTP 400 bad request' });
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ failed: 0, dead: 1 });
    expect(push).toHaveBeenCalledTimes(1);
    expect(store.deliveryUpdates).toEqual([
      {
        id: row.id,
        patch: { status: 'dead', attempts: 1, next_attempt_at: null, last_error: 'HTTP 400 bad request', completed_at: NOW_ISO },
      },
    ]);
    expect(store.deadLetters).toEqual([
      {
        job: 'deliveries',
        itemKey: 'push:notif-1',
        payload: { deliveryId: row.id, notificationId: 'n1', channel: 'push', attempts: 1 },
        error: 'HTTP 400 bad request',
        attempts: 1,
      },
    ]);
  });

  it('push disabled (нет VAPID): skipped/push_disabled, попытки не меняются, без DLQ', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { attempts: 1 });
    const push = pushMock({ ok: false, disabled: true, message: 'vapid_not_configured' });
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0 });
    expect(store.deliveryUpdates).toEqual([
      { id: row.id, patch: { status: 'skipped', attempts: 1, last_error: 'push_disabled', completed_at: NOW_ISO } },
    ]);
    expect(store.subscriptionUpdates).toEqual([]);
    expect(store.deadLetters).toEqual([]);
  });

  it('нет, expired или disabled подписка: cancelled/subscription_unavailable, push не отправляется', async () => {
    const cases: Array<DeliverySubscription | null> = [
      null,
      subscription({ expired_at: NOW_ISO }),
      subscription({ disabled_at: NOW_ISO }),
    ];
    for (const sub of cases) {
      const store = new FakeAutomationStore();
      const row = seedDelivery(store, { dedupe_key: 'notif-1' }, { subscription: sub });
      const push = pushMock();
      const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
      expect(res.status).toBe('succeeded');
      expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0 });
      expect(push).not.toHaveBeenCalled();
      expect(store.deliveryUpdates).toEqual([
        { id: row.id, patch: { status: 'cancelled', last_error: 'subscription_unavailable', completed_at: NOW_ISO } },
      ]);
      expect(store.subscriptionUpdates).toEqual([]);
      expect(store.deadLetters).toEqual([]);
    }
  });

  it('уведомление удалено: cancelled/notification_missing без push и без DLQ', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { dedupe_key: 'notif-1' }, { notification: null });
    const push = pushMock();
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0 });
    expect(push).not.toHaveBeenCalled();
    expect(store.deliveryUpdates).toEqual([
      { id: row.id, patch: { status: 'cancelled', last_error: 'notification_missing', completed_at: NOW_ISO } },
    ]);
    expect(store.subscriptionUpdates).toEqual([]);
    expect(store.deadLetters).toEqual([]);
  });

  it('доставка дайджеста (digest_id) пропускается без загрузки контекста', async () => {
    const store = new FakeAutomationStore();
    seedDelivery(store, { digest_id: 'd1', dedupe_key: 'notif-1' }, { notification: null });
    const push = pushMock();
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0, errors: [] });
    expect(push).not.toHaveBeenCalled();
    expect(store.contextLoads).toEqual([]);
    expect(store.deliveryUpdates).toEqual([]);
    expect(store.deadLetters).toEqual([]);
  });

  it('сбой loadDeliveryContext: failed, доставка не обновляется и будет подхвачена после lock', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store);
    store.failMethod.loadDeliveryContext = new Error('ctx failed');
    const push = pushMock();
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1, dead: 0, errors: ['delivery 1: Error: ctx failed'] });
    expect(push).not.toHaveBeenCalled();
    expect(store.deliveryUpdates).toEqual([]);
    expect(store.deadLetters).toEqual([]);
    expect(row.status).toBe('sending');
  });

  it('email disabled: skipped/email_disabled, попытки не меняются, без DLQ', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { channel: 'email', push_subscription_id: null }, { notification: notification() });
    const res = await runDeliveriesJob(makeDeps(store));
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0 });
    expect(store.deliveryUpdates).toEqual([
      { id: row.id, patch: { status: 'skipped', attempts: 0, last_error: 'email_disabled', completed_at: NOW_ISO } },
    ]);
    expect(store.deadLetters).toEqual([]);
  });

  it('email enabled: отправка через транспорт, sent с provider_message_id и idempotencyKey', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { channel: 'email', push_subscription_id: null }, { notification: notification() });
    store.emailByUser.set('u1', 'u1@example.com');
    const stub = emailStub({ id: 'msg_1' });
    const deps = makeDeps(store, { emailAdapter: stub.adapter });
    const res = await runDeliveriesJob(deps);
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 1, skipped: 0, failed: 0, dead: 0 });
    expect(stub.send).toHaveBeenCalledTimes(1);
    const message = stub.send.mock.calls[0][0];
    expect(message.to).toBe('u1@example.com');
    expect(message.subject).toBe('AniNova: Вышла серия 1');
    expect(message.idempotencyKey).toBe('delivery:1');
    expect(message.html).toContain('Вышла серия 1');
    expect(message.html).toContain('href="https://aninova.example/anime/one-piece"');
    expect(message.text).toContain('Открыть: https://aninova.example/anime/one-piece');
    expect(store.deliveryUpdates).toEqual([
      {
        id: row.id,
        patch: { status: 'sent', attempts: 1, last_error: null, completed_at: NOW_ISO, provider_message_id: 'msg_1' },
      },
    ]);
    expect(store.deadLetters).toEqual([]);
  });

  it('email 503: ретраи по backoff, затем dead + DLQ; число попыток ограничено max_attempts', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { channel: 'email', push_subscription_id: null, dedupe_key: 'notif-1', max_attempts: 3 }, { notification: notification() });
    store.emailByUser.set('u1', 'u1@example.com');
    const stub = emailStub(new Error('Email 503'));
    const deps = makeDeps(store, { emailAdapter: stub.adapter });

    const first = await runDeliveriesJob(deps);
    expect(first).toMatchObject({ status: 'partial', processed: 1, sent: 0, failed: 1, dead: 0 });
    expect(store.deliveryUpdates[0]).toEqual({
      id: row.id,
      patch: { status: 'failed', attempts: 1, next_attempt_at: '2026-12-27T12:01:00.000Z', last_error: 'Email 503', completed_at: null },
    });

    const second = await runDeliveriesJob(deps);
    expect(second).toMatchObject({ status: 'partial', processed: 1, sent: 0, failed: 1, dead: 0 });
    expect(store.deliveryUpdates[1]).toEqual({
      id: row.id,
      patch: { status: 'failed', attempts: 2, next_attempt_at: '2026-12-27T12:02:00.000Z', last_error: 'Email 503', completed_at: null },
    });

    const third = await runDeliveriesJob(deps);
    expect(third).toMatchObject({ status: 'partial', processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(store.deliveryUpdates[2]).toEqual({
      id: row.id,
      patch: { status: 'dead', attempts: 3, next_attempt_at: null, last_error: 'Email 503', completed_at: NOW_ISO },
    });
    expect(store.deadLetters).toEqual([
      {
        job: 'deliveries',
        itemKey: 'email:notif-1',
        payload: { deliveryId: row.id, notificationId: 'n1', channel: 'email', attempts: 3 },
        error: 'Email 503',
        attempts: 3,
      },
    ]);
    expect(stub.send).toHaveBeenCalledTimes(3);

    const fourth = await runDeliveriesJob(deps);
    expect(fourth).toMatchObject({ processed: 0, sent: 0, failed: 0, dead: 0, status: 'succeeded' });
    expect(stub.send).toHaveBeenCalledTimes(3);
  });

  it('email enabled, но адреса нет: permanent → dead + DLQ email_missing', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store, { channel: 'email', push_subscription_id: null, dedupe_key: 'notif-1' }, { notification: notification() });
    const stub = emailStub();
    const res = await runDeliveriesJob(makeDeps(store, { emailAdapter: stub.adapter }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(stub.send).not.toHaveBeenCalled();
    expect(store.deliveryUpdates).toEqual([
      { id: row.id, patch: { status: 'dead', attempts: 1, next_attempt_at: null, last_error: 'email_missing', completed_at: NOW_ISO } },
    ]);
    expect(store.deadLetters).toEqual([
      {
        job: 'deliveries',
        itemKey: 'email:notif-1',
        payload: { deliveryId: row.id, notificationId: 'n1', channel: 'email', attempts: 1 },
        error: 'email_missing',
        attempts: 1,
      },
    ]);
  });

  it('таймаут push-провайдера: failed с ошибкой timeout, задание не зависает', async () => {
    const store = new FakeAutomationStore();
    const row = seedDelivery(store);
    const push = vi.fn<PushSender>(() => new Promise(() => undefined));
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }), { sendTimeoutMs: 20 });
    expect(push).toHaveBeenCalledTimes(1);
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1, dead: 0 });
    expect(store.deliveryUpdates).toEqual([
      {
        id: row.id,
        patch: {
          status: 'failed',
          attempts: 1,
          next_attempt_at: '2026-12-27T12:01:00.000Z',
          last_error: 'Error: timeout: push',
          completed_at: null,
        },
      },
    ]);
  });

  it('maxTotal и batchSize ограничивают число обработанных доставок за запуск', async () => {
    const store = new FakeAutomationStore();
    for (let i = 0; i < 5; i += 1) seedDelivery(store);
    const push = pushMock({ ok: true, statusCode: 201 });
    const opts: RunnerOptions = { maxTotal: 2, batchSize: 1 };
    const res = await runDeliveriesJob(makeDeps(store, { pushSender: push }), opts);
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 2, sent: 2, failed: 0, dead: 0 });
    expect(store.claimCalls).toEqual([
      { limit: 1, worker: 'worker-test', lockSeconds: 120 },
      { limit: 1, worker: 'worker-test', lockSeconds: 120 },
    ]);
    expect(push).toHaveBeenCalledTimes(2);
    expect(store.deliveries.map((d) => d.status)).toEqual(['sent', 'sent', 'pending', 'pending', 'pending']);
    expect(store.checkpointSaves).toEqual([
      { job: 'deliveries', cursor: { lastDeliveryId: 1, at: NOW_ISO } },
      { job: 'deliveries', cursor: { lastDeliveryId: 2, at: NOW_ISO } },
    ]);
  });
});


describe('C jobs: releases — синк каталога, уведомления, дедупликация', () => {
  it('аниме: серия и ожидаемый релиз → события, уведомления подписчикам, чекпоинты; повторный запуск без дублей', async () => {
    const store = new FakeAutomationStore();
    store.defaultSubscribers = ['u1', 'u2'];
    const deps = makeDeps(store, { animeSource: animeSource([animeTitle()]), comicsSource: unavailableComics() });
    const res = await runReleasesJob(deps);

    expect(res.job).toBe('releases');
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({
      processed: 2,
      created: 6,
      sent: 0,
      skipped: 0,
      failed: 0,
      dead: 0,
      errors: [],
      cursor: { phase: 'notify', lastEventId: 2, at: NOW_ISO },
    });
    expect(res.meta).toEqual({ candidates: 2, eventsInserted: 2, eventsProcessed: 2, notificationsCreated: 4, notificationsDuplicate: 0 });

    expect(store.knownScheduleCalls).toEqual([{ fromIso: NOW_ISO, toIso: '2027-01-10T12:00:00.000Z' }]);
    expect([...store.releaseEvents.keys()].sort()).toEqual([
      'anime:episode:one-piece:1135:release',
      'anime:episode:one-piece:1136:expected',
    ]);
    expect(store.releaseEvents.get('anime:episode:one-piece:1135:release')).toMatchObject({
      work_kind: 'anime',
      work_id: 'one-piece',
      unit_type: 'episode',
      unit_number: 1135,
      event_type: 'release',
      title: 'Вышла серия 1135 — «Ван-Пис»',
      link: '/anime/one-piece',
      scheduled_for: '2026-12-27T11:00:00.000Z',
    });
    expect(store.releaseEvents.get('anime:episode:one-piece:1136:expected')).toMatchObject({
      event_type: 'expected',
      title: 'Ожидается серия 1136 — «Ван-Пис»',
      scheduled_for: '2026-12-29T12:00:00.000Z',
    });
    expect([...store.processedEventIds].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(store.notifications.size).toBe(4);

    const releaseNotif = store.notifications.get('u1|release:anime:episode:one-piece:1135:release');
    expect(releaseNotif?.input).toMatchObject({
      userId: 'u1',
      type: 'new_episode',
      category: 'anime_releases',
      title: 'Вышла серия 1135 — «Ван-Пис»',
      body: '«Ван-Пис» — серия 1135 уже доступна',
      link: '/anime/one-piece',
      entityKind: 'episode',
      entityId: 'one-piece:1135',
      dedupeKey: 'release:anime:episode:one-piece:1135:release',
      priority: 'normal',
      scheduledFor: null,
    });
    const expectedNotif = store.notifications.get('u2|release:anime:episode:one-piece:1136:expected');
    expect(expectedNotif?.input).toMatchObject({
      userId: 'u2',
      type: 'expected_release',
      category: 'anime_releases',
      title: 'Ожидается серия 1136 — «Ван-Пис»',
      link: '/anime/one-piece',
      entityId: 'one-piece:1136',
      dedupeKey: 'release:anime:episode:one-piece:1136:expected',
      scheduledFor: '2026-12-29T12:00:00.000Z',
    });
    expect(store.subscriberCalls).toEqual([
      { eventKey: 'anime:episode:one-piece:1135:release', limit: 500 },
      { eventKey: 'anime:episode:one-piece:1136:expected', limit: 500 },
    ]);
    expect(store.checkpointSaves).toEqual([
      { job: 'releases', cursor: { phase: 'sync', candidates: 2, at: NOW_ISO } },
      { job: 'releases', cursor: { phase: 'notify', lastEventId: 1, at: NOW_ISO } },
      { job: 'releases', cursor: { phase: 'notify', lastEventId: 2, at: NOW_ISO } },
    ]);
    expect(store.checkpoints.get('releases')).toEqual({ phase: 'notify', lastEventId: 2, at: NOW_ISO });
    expect(store.finishRunCalls[0].patch).toMatchObject({
      status: 'succeeded',
      processed: 2,
      created_count: 6,
      sent_count: 0,
      failed_count: 0,
      dead_count: 0,
    });
    expect(store.cancelledEventKeys).toEqual([]);

    // Повторный синк на тех же данных: события и уведомления не дублируются.
    const again = await runReleasesJob(deps);
    expect(again.status).toBe('succeeded');
    expect(again).toMatchObject({ processed: 0, created: 0, skipped: 0, failed: 0, dead: 0, errors: [] });
    expect(again.meta).toEqual({ candidates: 2, eventsInserted: 0, eventsProcessed: 0, notificationsCreated: 0, notificationsDuplicate: 0 });
    expect(store.notifications.size).toBe(4);
    expect(store.processedEventIds.size).toBe(2);
    expect(store.upsertCalls).toHaveLength(4);
    expect(store.ingestCalls).toHaveLength(4);
  });

  it('подписчики: releaseSubscribers и defaultSubscribers изолируют пользователей; событие без подписчиков всё равно обрабатывается', async () => {
    const store = new FakeAutomationStore();
    store.defaultSubscribers = ['u1', 'u2'];
    store.releaseSubscribers.set('anime:episode:one-piece:1135:release', []);
    store.releaseSubscribers.set('anime:episode:one-piece:1136:expected', ['u3']);
    const res = await runReleasesJob(makeDeps(store, { animeSource: animeSource([animeTitle()]), comicsSource: unavailableComics() }));
    expect(res.status).toBe('succeeded');
    expect(res.processed).toBe(2);
    expect(res.created).toBe(3);
    expect(res.skipped).toBe(0);
    expect(res.meta).toEqual({ candidates: 2, eventsInserted: 2, eventsProcessed: 2, notificationsCreated: 1, notificationsDuplicate: 0 });
    expect([...store.notifications.keys()]).toEqual(['u3|release:anime:episode:one-piece:1136:expected']);
    expect([...store.processedEventIds].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(store.ingestCalls.map((call) => call.userId)).toEqual(['u3']);
  });

  it('schedule_change: перенос отменяет прежнее ожидаемое событие и шлёт уведомление; повторный запуск не отменяет снова', async () => {
    const store = new FakeAutomationStore();
    store.defaultSubscribers = ['u1'];
    const newAt = NOW.getTime() + 2 * DAY;
    const previousAt = newAt - 12 * HOUR;
    const oldKey = 'anime:episode:one-piece:1136:expected';
    const changeKey = 'anime:episode:one-piece:1136:schedule:' + newAt;
    const oldEvent = store.seedReleaseEvent({
      work_kind: 'anime',
      work_id: 'one-piece',
      unit_type: 'episode',
      unit_number: 1136,
      event_type: 'expected',
      title: 'Ожидается серия 1136 — «Ван-Пис»',
      link: '/anime/one-piece',
      scheduled_for: new Date(previousAt).toISOString(),
      event_key: oldKey,
      payload: {},
    });
    store.knownSchedule = [{ workId: 'one-piece', unitNumber: 1136, scheduledForMs: previousAt, eventKey: oldKey }];
    const deps = makeDeps(store, {
      animeSource: animeSource([animeTitle({ airing: [{ ep: 1136, at: newAt }] })]),
      comicsSource: unavailableComics(),
    });
    const res = await runReleasesJob(deps);

    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, created: 2, skipped: 0, failed: 0, dead: 0, errors: [] });
    expect(res.meta).toEqual({ candidates: 2, eventsInserted: 1, eventsProcessed: 1, notificationsCreated: 1, notificationsDuplicate: 0 });
    expect(store.cancelledEventKeys).toEqual([oldKey]);
    expect(store.releaseEvents.get(oldKey)?.id).toBe(oldEvent.id);
    expect(store.processedEventIds.has(oldEvent.id)).toBe(false);
    expect([...store.processedEventIds]).toHaveLength(1);
    expect(store.releaseEvents.get(changeKey)).toMatchObject({
      event_type: 'schedule_change',
      unit_type: 'episode',
      unit_number: 1136,
      scheduled_for: NOW_ISO,
      title: 'Изменение расписания — «Ван-Пис»',
      payload: { previousAt, newAt, previousEventKey: oldKey },
    });
    const change = store.notifications.get('u1|release:' + changeKey);
    expect(change?.input).toMatchObject({
      type: 'schedule_change',
      category: 'schedule',
      title: 'Изменение расписания — «Ван-Пис»',
      link: '/anime/one-piece',
      dedupeKey: 'release:' + changeKey,
      scheduledFor: null,
    });
    expect(store.notifications.size).toBe(1);

    // Повторный запуск: перенос уже зафиксирован, повторной отмены и уведомлений нет.
    const again = await runReleasesJob(deps);
    expect(again.status).toBe('succeeded');
    expect(again).toMatchObject({ processed: 0, created: 0, skipped: 0, failed: 0, dead: 0 });
    expect(again.meta).toEqual({ candidates: 2, eventsInserted: 0, eventsProcessed: 0, notificationsCreated: 0, notificationsDuplicate: 0 });
    expect(store.cancelledEventKeys).toEqual([oldKey]);
    expect(store.notifications.size).toBe(1);
  });

  it('комиксы: недоступный адаптер даёт 0 кандидатов; фабрика строк — релиз главы с уведомлением new_chapter', async () => {
    const noAnime: AnimeReleaseSource = { source: 'catalog', available: false, titles: [] };

    const empty = new FakeAutomationStore();
    empty.defaultSubscribers = ['u1'];
    const unavailable = loadComicsReleaseSource();
    expect(unavailable).toEqual({ source: 'comics', available: false, reason: COMICS_RELEASE_UNAVAILABLE_REASON, works: [] });
    const resEmpty = await runReleasesJob(makeDeps(empty, { animeSource: noAnime, comicsSource: unavailable }));
    expect(resEmpty.status).toBe('succeeded');
    expect(resEmpty.meta).toEqual({ candidates: 0, eventsInserted: 0, eventsProcessed: 0, notificationsCreated: 0, notificationsDuplicate: 0 });
    expect(empty.upsertCalls).toEqual([]);
    expect(empty.notifications.size).toBe(0);

    const store = new FakeAutomationStore();
    store.defaultSubscribers = ['u1'];
    const works = [
      {
        workId: 'c1',
        title: 'Комикс',
        language: 'ru',
        isPublic: true,
        published: true,
        rightsCleared: true,
        chapters: [{ number: 5, at: NOW.getTime() - HOUR }],
        volumes: null,
        workAnnouncedAt: null,
        textUpdatedAt: null,
      },
    ];
    const res = await runReleasesJob(makeDeps(store, { animeSource: noAnime, comicsSource: comicsReleaseSourceFromRows(works) }));
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, created: 2, skipped: 0, failed: 0, dead: 0, errors: [] });
    expect(res.meta).toEqual({ candidates: 1, eventsInserted: 1, eventsProcessed: 1, notificationsCreated: 1, notificationsDuplicate: 0 });
    const key = 'comics:chapter:c1:5:release';
    expect(store.releaseEvents.get(key)).toMatchObject({
      work_kind: 'comics',
      work_id: 'c1',
      unit_type: 'chapter',
      unit_number: 5,
      event_type: 'release',
      title: 'Вышла глава 5 — «Комикс»',
      link: null,
      scheduled_for: new Date(NOW.getTime() - HOUR).toISOString(),
    });
    const notif = store.notifications.get('u1|release:' + key);
    expect(notif?.input).toMatchObject({
      type: 'new_chapter',
      category: 'comics_releases',
      title: 'Вышла глава 5 — «Комикс»',
      body: 'Глава 5 работы «Комикс» уже доступна',
      link: null,
      entityKind: 'chapter',
      entityId: 'c1:5',
      dedupeKey: 'release:' + key,
      scheduledFor: null,
    });
  });

  it('сбой ingest у одного из подписчиков: failed, DLQ и событие помечается обработанным (без бесконечного ретрая)', async () => {
    const store = new FakeAutomationStore();
    store.defaultSubscribers = ['u1', 'u2'];
    store.ingestFailUser = 'u2';
    const res = await runReleasesJob(makeDeps(store, { animeSource: animeSource([animeTitle()]), comicsSource: unavailableComics() }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 2, created: 4, skipped: 0, failed: 2, dead: 2 });
    expect(res.errors).toEqual([
      'release ingest anime:episode:one-piece:1135:release: rejected',
      'release ingest anime:episode:one-piece:1136:expected: rejected',
    ]);
    expect(res.meta).toEqual({ candidates: 2, eventsInserted: 2, eventsProcessed: 2, notificationsCreated: 2, notificationsDuplicate: 0 });
    expect([...store.notifications.keys()].sort()).toEqual([
      'u1|release:anime:episode:one-piece:1135:release',
      'u1|release:anime:episode:one-piece:1136:expected',
    ]);
    expect(store.deadLetters).toEqual([
      {
        job: 'releases',
        itemKey: 'release:anime:episode:one-piece:1135:release',
        payload: { eventId: 1, eventKey: 'anime:episode:one-piece:1135:release', workKind: 'anime', workId: 'one-piece' },
        error: 'notification_ingest_failed',
        attempts: 1,
      },
      {
        job: 'releases',
        itemKey: 'release:anime:episode:one-piece:1136:expected',
        payload: { eventId: 2, eventKey: 'anime:episode:one-piece:1136:expected', workKind: 'anime', workId: 'one-piece' },
        error: 'notification_ingest_failed',
        attempts: 1,
      },
    ]);
    expect(store.processedEventIds.size).toBe(2);
    expect(store.finishRunCalls[0].patch).toMatchObject({ status: 'partial', failed_count: 2, dead_count: 2 });

    // Следующий запуск не пытается обработать эти события заново.
    store.ingestFailUser = null;
    const again = await runReleasesJob(makeDeps(store, { animeSource: animeSource([animeTitle()]), comicsSource: unavailableComics() }));
    expect(again).toMatchObject({ processed: 0, created: 0, skipped: 0, failed: 0, dead: 0, errors: [] });
    expect(again.meta).toEqual({ candidates: 2, eventsInserted: 0, eventsProcessed: 0, notificationsCreated: 0, notificationsDuplicate: 0 });
  });

  it('сбой поиска подписчиков: failed, DLQ, событие помечается обработанным; следующие события в пачке не теряются', async () => {
    const store = new FakeAutomationStore();
    store.defaultSubscribers = ['u1'];
    const realFind = store.findReleaseSubscribers.bind(store);
    vi.spyOn(store, 'findReleaseSubscribers').mockImplementation(async (event, limit) => {
      if (event.event_key === 'anime:episode:one-piece:1135:release') throw new Error('subscribers lookup failed');
      return realFind(event, limit);
    });
    const res = await runReleasesJob(makeDeps(store, { animeSource: animeSource([animeTitle()]), comicsSource: unavailableComics() }));
    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 2, created: 3, skipped: 0, failed: 1, dead: 1 });
    expect(res.errors).toEqual(['release event anime:episode:one-piece:1135:release: Error: subscribers lookup failed']);
    expect(res.meta).toEqual({ candidates: 2, eventsInserted: 2, eventsProcessed: 2, notificationsCreated: 1, notificationsDuplicate: 0 });
    expect(store.deadLetters).toEqual([
      {
        job: 'releases',
        itemKey: 'release:anime:episode:one-piece:1135:release',
        payload: { eventId: 1, eventKey: 'anime:episode:one-piece:1135:release', workKind: 'anime', workId: 'one-piece' },
        error: 'Error: subscribers lookup failed',
        attempts: 1,
      },
    ]);
    expect([...store.processedEventIds].sort((a, b) => a - b)).toEqual([1, 2]);
    expect([...store.notifications.keys()]).toEqual(['u1|release:anime:episode:one-piece:1136:expected']);
  });

  it('animeSource.available=false: релиз-события не создаются', async () => {
    const store = new FakeAutomationStore();
    store.defaultSubscribers = ['u1'];
    const res = await runReleasesJob(
      makeDeps(store, {
        animeSource: { source: 'catalog', available: false, titles: [animeTitle()] },
        comicsSource: unavailableComics(),
      }),
    );
    expect(res.status).toBe('succeeded');
    expect(res.meta).toEqual({ candidates: 0, eventsInserted: 0, eventsProcessed: 0, notificationsCreated: 0, notificationsDuplicate: 0 });
    expect(store.releaseEvents.size).toBe(0);
    expect(store.upsertCalls).toEqual([]);
    expect(store.knownScheduleCalls).toHaveLength(1);
  });
});


describe('C jobs: digests — push/email, ретраи, DLQ, disabled и пустые дайджесты', () => {
  it('push ok: все доставки дайджеста sent, один updateDigest, payload с тегом digest и count', async () => {
    const store = new FakeAutomationStore();
    const digest = seedDigest(store, {}, [{ row: { notification_id: 'n1' } }, { row: { notification_id: 'n2' } }]);
    const push = pushMock({ ok: true, statusCode: 201 });
    const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

    expect(res.job).toBe('digests');
    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({
      processed: 1,
      created: 0,
      sent: 2,
      skipped: 0,
      failed: 0,
      dead: 0,
      errors: [],
      cursor: { at: NOW_ISO },
    });
    expect(res.meta).toEqual({ due: 1, digestsSent: 1 });
    expect(push).toHaveBeenCalledTimes(2);
    const payload = JSON.parse(push.mock.calls[0][1]) as Record<string, unknown>;
    expect(payload).toMatchObject({
      title: 'AniNova: 2 новых уведомлений',
      url: '/notifications',
      tag: 'digest:d1',
      kind: 'digest',
      count: 2,
    });
    expect(JSON.parse(push.mock.calls[1][1])).toEqual(payload);
    expect(store.digestUpdates).toEqual([
      { id: 'd1', patch: { status: 'sent', attempts: 1, sent_at: NOW_ISO, item_count: 2, last_error: null } },
    ]);
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(rows.map((r) => r.attempts)).toEqual([1, 1]);
    expect(store.deliveryUpdates).toEqual([
      {
        id: rows[0].id,
        patch: { status: 'sent', attempts: 1, last_error: null, completed_at: NOW_ISO, provider_message_id: 'webpush-digest' },
      },
      {
        id: rows[1].id,
        patch: { status: 'sent', attempts: 1, last_error: null, completed_at: NOW_ISO, provider_message_id: 'webpush-digest' },
      },
    ]);
    expect(store.subscriptionUpdates).toEqual([
      { id: 'sub-1', patch: { last_success_at: NOW_ISO, failure_count: 0 } },
      { id: 'sub-1', patch: { last_success_at: NOW_ISO, failure_count: 0 } },
    ]);
    expect(store.digestListCalls).toEqual([{ nowIso: NOW_ISO, limit: 25 }]);
    expect(digest.status).toBe('sent');
    expect(store.deadLetters).toEqual([]);
  });

  it('push 5xx: доставка failed с backoff, дайджест pending/retry_scheduled на 12:01Z', async () => {
    const store = new FakeAutomationStore();
    const digest = seedDigest(store, {}, [{ row: { notification_id: 'n1' } }]);
    const push = pushMock({ ok: false, statusCode: 503, message: 'HTTP 503' });
    const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1, dead: 0, errors: [] });
    expect(res.meta).toEqual({ due: 1, digestsSent: 0 });
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(store.deliveryUpdates).toEqual([
      {
        id: rows[0].id,
        patch: {
          status: 'failed',
          attempts: 1,
          next_attempt_at: '2026-12-27T12:01:00.000Z',
          last_error: 'HTTP 503',
          completed_at: null,
        },
      },
    ]);
    expect(store.digestUpdates).toEqual([
      {
        id: 'd1',
        patch: {
          status: 'pending',
          attempts: 1,
          item_count: 1,
          scheduled_for: '2026-12-27T12:01:00.000Z',
          last_error: 'retry_scheduled',
        },
      },
    ]);
    expect(digest.status).toBe('pending');
    expect(digest.scheduled_for).toBe('2026-12-27T12:01:00.000Z');
    expect(store.subscriptionUpdates).toEqual([{ id: 'sub-1', patch: { last_failure_at: NOW_ISO, failure_count: 1 } }]);
    expect(store.deadLetters).toEqual([]);

    // До следующего scheduled_for дайджест не выбирается как due.
    const early = await runDigestsJob(makeDeps(store, { pushSender: push }));
    expect(early.status).toBe('succeeded');
    expect(early).toMatchObject({ processed: 0, sent: 0, failed: 0, errors: [] });
    expect(early.meta).toEqual({ due: 0, digestsSent: 0 });
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('5-я попытка дайджеста с ошибкой: failed/delivery_failed без бесконечного ретрая', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, { attempts: 4 }, [{ row: { notification_id: 'n1' } }]);
    const push = pushMock({ ok: false, statusCode: 503, message: 'HTTP 503' });
    const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1, dead: 0 });
    expect(res.meta).toEqual({ due: 1, digestsSent: 0 });
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(rows[0].status).toBe('failed');
    expect(store.digestUpdates).toEqual([
      { id: 'd1', patch: { status: 'failed', attempts: 5, item_count: 1, last_error: 'delivery_failed' } },
    ]);
    expect(store.deadLetters).toEqual([]);
  });

  it('доставка дайджеста исчерпала max_attempts: dead + DLQ, дайджест failed/delivery_failed', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, {}, [{ row: { notification_id: 'n1', attempts: 2, max_attempts: 3, dedupe_key: 'notif-1' } }]);
    const push = pushMock({ ok: false, statusCode: 503, message: 'HTTP 503' });
    const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 0, dead: 1 });
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(store.deliveryUpdates).toEqual([
      { id: rows[0].id, patch: { status: 'dead', attempts: 3, next_attempt_at: null, last_error: 'HTTP 503', completed_at: NOW_ISO } },
    ]);
    expect(store.deadLetters).toEqual([
      {
        job: 'deliveries',
        itemKey: 'push:notif-1',
        payload: { deliveryId: rows[0].id, notificationId: 'n1', channel: 'push', attempts: 3 },
        error: 'HTTP 503',
        attempts: 3,
      },
    ]);
    expect(store.digestUpdates).toEqual([
      { id: 'd1', patch: { status: 'failed', attempts: 1, item_count: 1, last_error: 'delivery_failed' } },
    ]);
  });

  it('push disabled: доставка skipped/push_disabled, дайджест skipped/no_channels', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, {}, [{ row: { notification_id: 'n1' } }]);
    const push = pushMock({ ok: false, disabled: true, message: 'vapid_not_configured' });
    const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0 });
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(store.deliveryUpdates).toEqual([
      { id: rows[0].id, patch: { status: 'skipped', attempts: 0, last_error: 'push_disabled', completed_at: NOW_ISO } },
    ]);
    expect(store.digestUpdates).toEqual([
      { id: 'd1', patch: { status: 'skipped', attempts: 1, item_count: 1, last_error: 'no_channels' } },
    ]);
    expect(store.deadLetters).toEqual([]);
  });

  it('email disabled: доставки и дайджест skipped/email_disabled, контекст не загружается', async () => {
    const store = new FakeAutomationStore();
    const digest = seedDigest(store, { channel: 'email' }, [{ row: { notification_id: 'n1' } }]);
    const push = pushMock();
    const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0, errors: [] });
    expect(res.meta).toEqual({ due: 1, digestsSent: 0 });
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(store.deliveryUpdates).toEqual([
      { id: rows[0].id, patch: { status: 'skipped', last_error: 'email_disabled', completed_at: NOW_ISO } },
    ]);
    expect(store.digestUpdates).toEqual([
      { id: 'd1', patch: { status: 'skipped', last_error: 'email_disabled', attempts: 1 } },
    ]);
    expect(store.contextLoads).toEqual([]);
    expect(push).not.toHaveBeenCalled();
    expect(store.deadLetters).toEqual([]);
    expect(digest.status).toBe('skipped');
  });

  it('пустой список доставок: дайджест skipped/empty, попытки не меняются', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, { attempts: 2 }, []);
    const res = await runDigestsJob(makeDeps(store));

    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0, errors: [] });
    expect(store.digestUpdates).toEqual([{ id: 'd1', patch: { status: 'skipped', last_error: 'empty', attempts: 2 } }]);
    expect(store.deliveryUpdates).toEqual([]);
  });

  it('уведомления дайджеста удалены: доставки и дайджест cancelled/notification_missing', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, {}, [{ row: { notification_id: 'n1' }, notification: null }]);
    const push = pushMock();
    const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0 });
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(store.deliveryUpdates).toEqual([
      { id: rows[0].id, patch: { status: 'cancelled', last_error: 'notification_missing', completed_at: NOW_ISO } },
    ]);
    expect(store.digestUpdates).toEqual([
      { id: 'd1', patch: { status: 'cancelled', last_error: 'notification_missing', attempts: 1 } },
    ]);
    expect(push).not.toHaveBeenCalled();
  });

  it('expired или disabled подписка: доставка cancelled/subscription_unavailable, дайджест skipped/no_channels', async () => {
    const cases = [subscription({ expired_at: NOW_ISO }), subscription({ disabled_at: NOW_ISO })];
    for (const sub of cases) {
      const store = new FakeAutomationStore();
      seedDigest(store, {}, [{ row: { notification_id: 'n1' }, subscription: sub }]);
      const push = pushMock();
      const res = await runDigestsJob(makeDeps(store, { pushSender: push }));

      expect(res.status).toBe('succeeded');
      expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 1, failed: 0, dead: 0 });
      const rows = store.digestDeliveries.get('d1') ?? [];
      expect(store.deliveryUpdates).toEqual([
        { id: rows[0].id, patch: { status: 'cancelled', last_error: 'subscription_unavailable', completed_at: NOW_ISO } },
      ]);
      expect(store.digestUpdates).toEqual([
        { id: 'd1', patch: { status: 'skipped', attempts: 1, item_count: 1, last_error: 'no_channels' } },
      ]);
      expect(push).not.toHaveBeenCalled();
      expect(store.subscriptionUpdates).toEqual([]);
    }
  });

  it('email enabled: письмо-дайджест отправлено, idempotencyKey digest:<id>:<attempt>, дайджест sent', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, { channel: 'email' }, [{ row: { notification_id: 'n1' } }]);
    const stub = emailStub({ id: 'digest-msg' });
    const res = await runDigestsJob(makeDeps(store, { emailAdapter: stub.adapter }));

    expect(res.status).toBe('succeeded');
    expect(res).toMatchObject({ processed: 1, sent: 1, skipped: 0, failed: 0, dead: 0 });
    expect(res.meta).toEqual({ due: 1, digestsSent: 1 });
    expect(stub.send).toHaveBeenCalledTimes(1);
    const message = stub.send.mock.calls[0][0];
    expect(message.to).toBe('u1@example.com');
    expect(message.subject).toBe('AniNova: дайджест уведомлений (1)');
    expect(message.idempotencyKey).toBe('digest:d1:1');
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(store.deliveryUpdates).toEqual([
      {
        id: rows[0].id,
        patch: { status: 'sent', attempts: 1, last_error: null, completed_at: NOW_ISO, provider_message_id: 'digest-msg' },
      },
    ]);
    expect(store.digestUpdates).toEqual([
      { id: 'd1', patch: { status: 'sent', attempts: 1, sent_at: NOW_ISO, item_count: 1, last_error: null } },
    ]);
  });

  it('email 503: доставка failed, дайджест pending/retry_scheduled', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, { channel: 'email' }, [{ row: { notification_id: 'n1' } }]);
    const stub = emailStub(new Error('Email 503'));
    const res = await runDigestsJob(makeDeps(store, { emailAdapter: stub.adapter }));

    expect(res.status).toBe('partial');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 1, dead: 0 });
    const rows = store.digestDeliveries.get('d1') ?? [];
    expect(store.deliveryUpdates).toEqual([
      {
        id: rows[0].id,
        patch: { status: 'failed', attempts: 1, next_attempt_at: '2026-12-27T12:01:00.000Z', last_error: 'Email 503', completed_at: null },
      },
    ]);
    expect(store.digestUpdates).toEqual([
      {
        id: 'd1',
        patch: {
          status: 'pending',
          attempts: 1,
          item_count: 1,
          scheduled_for: '2026-12-27T12:01:00.000Z',
          last_error: 'retry_scheduled',
        },
      },
    ]);
    expect(stub.send).toHaveBeenCalledTimes(1);
  });

  it('сбой loadDeliveryContext в дайджесте: запуск failed, finishRun failed, unlock вызван', async () => {
    const store = new FakeAutomationStore();
    seedDigest(store, {}, [{ row: { notification_id: 'n1' } }]);
    store.failMethod.loadDeliveryContext = new Error('ctx boom');
    const res = await runDigestsJob(makeDeps(store));

    expect(res.status).toBe('failed');
    expect(res).toMatchObject({ processed: 1, sent: 0, skipped: 0, failed: 0, dead: 0, errors: ['Error: ctx boom'], cursor: {} });
    expect(res.meta).toBeUndefined();
    expect(store.finishRunCalls[0].patch).toMatchObject({ status: 'failed', processed: 1, errors: ['Error: ctx boom'], cursor: {} });
    expect(store.unlockCalls).toEqual([{ name: 'automation:digests', holder: 'worker-test' }]);
  });
});

describe('C jobs: withTimeout, buildRunnerDeps и executeAutomationJob', () => {
  it('withTimeout: успешный промис резолвится, зависший отклоняется с timeout: <label>', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 50, 'push')).resolves.toBe('ok');
    await expect(withTimeout(new Promise(() => undefined), 10, 'email')).rejects.toMatchObject({
      message: 'timeout: email',
      code: 'ETIMEDOUT',
    });
    await expect(withTimeout(Promise.reject(new Error('boom')), 50, 'push')).rejects.toThrow('boom');
  });

  it('executeAutomationJob: неизвестное задание отклоняется до сборки зависимостей', async () => {
    const store = new FakeAutomationStore();
    await expect(executeAutomationJob('unknown', { store })).rejects.toThrow('unknown_job');
    await expect(executeAutomationJob('', { store })).rejects.toThrow('unknown_job');
  });

  it('buildRunnerDeps без store и без Supabase: AutomationNotConfiguredError', () => {
    expect(() => buildRunnerDeps()).toThrow(AutomationNotConfiguredError);
    expect(() => buildRunnerDeps()).toThrow('supabase_not_configured');
    expect(() => buildRunnerDeps({ workerId: 'w1' })).toThrow(AutomationNotConfiguredError);
  });

  it('buildRunnerDeps с override store не требует Supabase; email-адаптер disabled без транспорта', () => {
    const store = new FakeAutomationStore();
    const deps = buildRunnerDeps({
      store,
      now: () => NOW,
      workerId: 'custom-worker',
      pushSender: pushMock(),
      animeSource: { source: 'catalog', available: false, titles: [] },
      comicsSource: unavailableComics(),
      siteUrl: 'https://aninova.example',
    });
    expect(deps.store).toBe(store);
    expect(deps.workerId).toBe('custom-worker');
    expect(deps.now().toISOString()).toBe(NOW_ISO);
    expect(deps.siteUrl).toBe('https://aninova.example');
    expect(deps.emailAdapter.enabled).toBe(false);
    expect(deps.animeSource?.available).toBe(false);
    expect(deps.comicsSource?.available).toBe(false);
  });

  it('executeAutomationJob(cleanup) работает без Supabase, когда store передан явно', async () => {
    const store = new FakeAutomationStore();
    store.cancelStaleResult = 1;
    store.cleanupResult = { runs: 0, deadLetters: 2 };
    const res = await executeAutomationJob('cleanup', {
      store,
      now: () => NOW,
      workerId: 'exec-worker',
      pushSender: pushMock(),
      animeSource: { source: 'catalog', available: false, titles: [] },
      comicsSource: unavailableComics(),
      siteUrl: null,
    });
    expect(res.status).toBe('succeeded');
    expect(res.job).toBe('cleanup');
    expect(res.processed).toBe(1);
    expect(res.meta).toEqual({ cancelledNotifications: 1, cleanedRuns: 0, cleanedDeadLetters: 2 });
    expect(store.startRunCalls).toEqual([{ job: 'cleanup', worker: 'exec-worker', status: 'running' }]);
    expect(store.cleanupOlderCalls).toEqual(['2026-11-27T12:00:00.000Z']);
  });

  it('executeAutomationJob без store: Supabase не настроен → AutomationNotConfiguredError', async () => {
    await expect(executeAutomationJob('cleanup', { animeSource: { source: 'catalog', available: false, titles: [] }, comicsSource: unavailableComics() })).rejects.toBeInstanceOf(
      AutomationNotConfiguredError,
    );
  });

  it('executeAutomationJob(digests) с явным store и пустым календарём дайджестов', async () => {
    const store = new FakeAutomationStore();
    const res = await executeAutomationJob('digests', {
      store,
      now: () => NOW,
      workerId: 'exec-worker',
      pushSender: pushMock(),
      animeSource: { source: 'catalog', available: false, titles: [] },
      comicsSource: unavailableComics(),
    });
    expect(res.status).toBe('succeeded');
    expect(res.meta).toEqual({ due: 0, digestsSent: 0 });
  });
});
