/**
 * Направление C: порты хранилища автоматизации и их Supabase-реализация
 * (service-role). Раннер работает только через интерфейс AutomationStore,
 * поэтому тестируется на фейках без сети и без staging.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AnimeReleaseInput, ComicsReleaseInput, ReleaseCandidate, ReleaseEventType, ReleaseUnitType, WorkKind } from './releases';

export type AutomationJob = 'releases' | 'deliveries' | 'digests' | 'cleanup';

export const AUTOMATION_JOBS: readonly AutomationJob[] = ['releases', 'deliveries', 'digests', 'cleanup'];

export function isAutomationJob(value: unknown): value is AutomationJob {
  return typeof value === 'string' && (AUTOMATION_JOBS as readonly string[]).includes(value);
}

export interface KnownAnimeScheduleItem {
  workId: string;
  unitNumber: number;
  scheduledForMs: number;
  eventKey: string | null;
}

export interface ReleaseEventRow {
  id: number;
  work_kind: WorkKind;
  work_id: string;
  unit_type: ReleaseUnitType;
  unit_number: number | null;
  event_type: ReleaseEventType;
  title: string;
  link: string | null;
  scheduled_for: string;
  event_key: string;
  payload: Record<string, unknown>;
}

export interface IngestNotificationInput {
  userId: string;
  type: string;
  category: string;
  title: string;
  body?: string | null;
  link?: string | null;
  entityKind?: string | null;
  entityId?: string | null;
  dedupeKey: string;
  priority?: 'normal' | 'urgent';
  scheduledFor?: string | null;
}

export interface IngestResult {
  ok: boolean;
  created: boolean;
  id?: string;
  reason?: string;
}

export interface DeliveryRow {
  id: number;
  notification_id: string;
  user_id: string;
  channel: 'push' | 'email';
  status: string;
  attempts: number;
  max_attempts: number;
  scheduled_for: string;
  digest_id: string | null;
  push_subscription_id: string | null;
  dedupe_key: string;
  last_error?: string | null;
}

export interface DeliveryNotification {
  id: string;
  type: string;
  category: string;
  title: string;
  body: string | null;
  link: string | null;
}

export interface DeliverySubscription {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  failure_count: number;
  disabled_at: string | null;
  expired_at: string | null;
}

export interface DeliveryContext {
  notification: DeliveryNotification | null;
  subscription: DeliverySubscription | null;
  email: string | null;
}

export interface DigestRow {
  id: string;
  user_id: string;
  channel: 'push' | 'email';
  batch_key: string;
  scheduled_for: string;
  status: string;
  item_count: number;
  attempts: number;
}

export interface DeliveryUpdate {
  status?: string;
  attempts?: number;
  next_attempt_at?: string | null;
  last_error?: string | null;
  completed_at?: string | null;
  provider_message_id?: string | null;
  scheduled_for?: string;
}

export interface SubscriptionUpdate {
  expired_at?: string | null;
  disabled_at?: string | null;
  last_success_at?: string | null;
  last_failure_at?: string | null;
  failure_count?: number;
}

export interface DigestUpdate {
  status?: string;
  item_count?: number;
  attempts?: number;
  last_error?: string | null;
  sent_at?: string | null;
  scheduled_for?: string;
}

export interface RunStartInput {
  job: AutomationJob;
  worker: string;
  status: 'running' | 'skipped';
}

export interface RunFinishUpdate {
  status: 'succeeded' | 'partial' | 'failed' | 'skipped';
  processed: number;
  created_count: number;
  sent_count: number;
  skipped_count: number;
  failed_count: number;
  dead_count: number;
  cursor: Record<string, unknown>;
  errors: string[];
}

export interface StatusSnapshot {
  nowIso: string;
  runs: Array<{ job: string; status: string; started_at: string; finished_at: string | null; processed: number; failed_count: number; dead_count: number }>;
  pendingDeliveries: number;
  failedDeliveries: number;
  deadDeliveries: number;
  pendingDigests: number;
  unprocessedReleaseEvents: number;
  deadLetters: number;
  activeLocks: number;
}

/** Все операции хранилища, нужные заданиям автоматизации. */
export interface AutomationStore {
  tryLock(name: string, holder: string, ttlSeconds: number): Promise<boolean>;
  unlock(name: string, holder: string): Promise<void>;
  startRun(input: RunStartInput): Promise<number>;
  finishRun(runId: number, patch: RunFinishUpdate): Promise<void>;
  getCheckpoint(job: AutomationJob): Promise<Record<string, unknown>>;
  saveCheckpoint(job: AutomationJob, cursor: Record<string, unknown>): Promise<void>;

  listKnownAnimeSchedule(fromIso: string, toIso: string): Promise<KnownAnimeScheduleItem[]>;
  upsertReleaseEvent(candidate: ReleaseCandidate): Promise<{ id: number; inserted: boolean }>;
  cancelReleaseEvent(eventKey: string): Promise<void>;
  listUnprocessedReleaseEvents(limit: number): Promise<ReleaseEventRow[]>;
  markReleaseEventProcessed(id: number): Promise<void>;
  findReleaseSubscribers(event: ReleaseEventRow, limit: number): Promise<string[]>;
  ingestNotification(input: IngestNotificationInput): Promise<IngestResult>;

  claimDeliveries(limit: number, worker: string, lockSeconds: number): Promise<DeliveryRow[]>;
  loadDeliveryContext(delivery: DeliveryRow): Promise<DeliveryContext>;
  markDelivery(id: number, patch: DeliveryUpdate): Promise<void>;
  markPushSubscription(id: string, patch: SubscriptionUpdate): Promise<void>;

  addDeadLetter(job: string, itemKey: string, payload: Record<string, unknown>, error: string, attempts: number): Promise<void>;

  listDueDigests(nowIso: string, limit: number): Promise<DigestRow[]>;
  listDigestDeliveries(digestId: string): Promise<DeliveryRow[]>;
  updateDigest(id: string, patch: DigestUpdate): Promise<void>;

  cancelStale(nowIso: string): Promise<number>;
  cleanupOld(olderThanIso: string): Promise<{ runs: number; deadLetters: number }>;

  statusSnapshot(nowIso: string): Promise<StatusSnapshot>;
}

function isoNow(): string {
  return new Date().toISOString();
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function mapDelivery(row: Record<string, unknown>): DeliveryRow {
  return {
    id: Number(row.id),
    notification_id: String(row.notification_id),
    user_id: String(row.user_id),
    channel: row.channel === 'email' ? 'email' : 'push',
    status: String(row.status ?? 'pending'),
    attempts: Number(row.attempts ?? 0),
    max_attempts: Number(row.max_attempts ?? 5),
    scheduled_for: String(row.scheduled_for ?? isoNow()),
    digest_id: row.digest_id ? String(row.digest_id) : null,
    push_subscription_id: row.push_subscription_id ? String(row.push_subscription_id) : null,
    dedupe_key: String(row.dedupe_key ?? ''),
    last_error: row.last_error ? String(row.last_error) : null,
  };
}

function mapDeliveryNotification(row: Record<string, unknown>): DeliveryNotification {
  return {
    id: String(row.id),
    type: String(row.type ?? 'system'),
    category: String(row.category ?? 'system'),
    title: String(row.title ?? 'Уведомление'),
    body: row.body ? String(row.body) : null,
    link: row.link ? String(row.link) : null,
  };
}

function mapReleaseEvent(row: Record<string, unknown>): ReleaseEventRow {
  return {
    id: Number(row.id),
    work_kind: row.work_kind === 'comics' ? 'comics' : 'anime',
    work_id: String(row.work_id ?? ''),
    unit_type: String(row.unit_type ?? 'episode') as ReleaseUnitType,
    unit_number: row.unit_number === null || row.unit_number === undefined ? null : Number(row.unit_number),
    event_type: String(row.event_type ?? 'release') as ReleaseEventType,
    title: String(row.title ?? ''),
    link: row.link ? String(row.link) : null,
    scheduled_for: String(row.scheduled_for ?? isoNow()),
    event_key: String(row.event_key ?? ''),
    payload: jsonObject(row.payload),
  };
}

/** Supabase-реализация портов (только service-role; вызывается из cron-роутов). */
export function createSupabaseAutomationStore(supabase: SupabaseClient): AutomationStore {
  const must = <T>(label: string, res: { data: T; error: { message?: string } | null }): T => {
    if (res.error) throw new Error(`store ${label}: ${res.error.message ?? 'supabase error'}`);
    return res.data;
  };

  return {
    async tryLock(name, holder, ttlSeconds) {
      const data = must('tryLock', await supabase.rpc('automation_try_lock', { p_name: name, p_holder: holder, p_ttl_seconds: ttlSeconds }));
      return data === true;
    },
    async unlock(name, holder) {
      const res = await supabase.rpc('automation_unlock', { p_name: name, p_holder: holder });
      if (res.error) throw new Error(`store unlock: ${res.error.message}`);
    },
    async startRun(input) {
      const now = isoNow();
      const data = must(
        'startRun',
        await supabase
          .from('automation_runs')
          .insert({ job: input.job, run_key: `${input.job}:${now}:${input.worker}`, worker: input.worker, status: input.status, lease_expires_at: null })
          .select('id')
          .single(),
      ) as { id: number };
      return Number(data.id);
    },
    async finishRun(runId, patch) {
      const res = await supabase
        .from('automation_runs')
        .update({
          status: patch.status,
          finished_at: isoNow(),
          lease_expires_at: null,
          processed: patch.processed,
          created_count: patch.created_count,
          sent_count: patch.sent_count,
          skipped_count: patch.skipped_count,
          failed_count: patch.failed_count,
          dead_count: patch.dead_count,
          cursor: patch.cursor,
          errors: patch.errors.slice(0, 20),
        })
        .eq('id', runId);
      if (res.error) throw new Error(`store finishRun: ${res.error.message}`);
    },
    async getCheckpoint(job) {
      const res = await supabase.from('automation_checkpoints').select('cursor').eq('job', job).maybeSingle();
      if (res.error) throw new Error(`store getCheckpoint: ${res.error.message}`);
      return jsonObject((res.data as { cursor?: unknown } | null)?.cursor);
    },
    async saveCheckpoint(job, cursor) {
      const res = await supabase.from('automation_checkpoints').upsert({ job, cursor, updated_at: isoNow() }, { onConflict: 'job' });
      if (res.error) throw new Error(`store saveCheckpoint: ${res.error.message}`);
    },

    async listKnownAnimeSchedule(fromIso, toIso) {
      const data = must(
        'listKnownAnimeSchedule',
        await supabase
          .from('release_events')
          .select('work_id, unit_number, scheduled_for, event_key')
          .eq('work_kind', 'anime')
          .eq('event_type', 'expected')
          .is('cancelled_at', null)
          .gte('scheduled_for', fromIso)
          .lte('scheduled_for', toIso),
      ) as Array<Record<string, unknown>>;
      return (data ?? [])
        .map((row) => ({
          workId: String(row.work_id ?? ''),
          unitNumber: Number(row.unit_number),
          scheduledForMs: Date.parse(String(row.scheduled_for)),
          eventKey: row.event_key ? String(row.event_key) : null,
        }))
        .filter((item) => item.workId && Number.isFinite(item.unitNumber) && Number.isFinite(item.scheduledForMs));
    },
    async upsertReleaseEvent(candidate) {
      const res = await supabase
        .from('release_events')
        .insert({
          work_kind: candidate.workKind,
          work_id: candidate.workId,
          unit_type: candidate.unitType,
          unit_number: candidate.unitNumber,
          event_type: candidate.eventType,
          title: candidate.title,
          link: candidate.link,
          scheduled_for: candidate.scheduledFor,
          event_key: candidate.eventKey,
          source: candidate.source,
          payload: candidate.payload,
        })
        .select('id')
        .single();
      if (res.error) {
        if ((res.error as { code?: string }).code === '23505') return { id: 0, inserted: false };
        throw new Error(`store upsertReleaseEvent: ${res.error.message}`);
      }
      return { id: Number((res.data as { id: number }).id), inserted: true };
    },
    async cancelReleaseEvent(eventKey) {
      const res = await supabase
        .from('release_events')
        .update({ cancelled_at: isoNow() })
        .eq('event_key', eventKey)
        .is('cancelled_at', null);
      if (res.error) throw new Error(`store cancelReleaseEvent: ${res.error.message}`);
    },
    async listUnprocessedReleaseEvents(limit) {
      const data = must(
        'listUnprocessedReleaseEvents',
        await supabase
          .from('release_events')
          .select('id, work_kind, work_id, unit_type, unit_number, event_type, title, link, scheduled_for, event_key, payload')
          .is('processed_at', null)
          .is('cancelled_at', null)
          .order('id', { ascending: true })
          .limit(limit),
      ) as Array<Record<string, unknown>>;
      return (data ?? []).map(mapReleaseEvent);
    },
    async markReleaseEventProcessed(id) {
      const res = await supabase.from('release_events').update({ processed_at: isoNow() }).eq('id', id);
      if (res.error) throw new Error(`store markReleaseEventProcessed: ${res.error.message}`);
    },
    async findReleaseSubscribers(event, limit) {
      const userIds = new Set<string>();
      if (event.work_kind === 'anime') {
        const bySlug = await supabase.from('user_library_items').select('user_id').eq('anime_slug', event.work_id).limit(limit);
        if (bySlug.error) throw new Error(`store findReleaseSubscribers(library): ${bySlug.error.message}`);
        for (const row of (bySlug.data ?? []) as Array<{ user_id?: string }>) if (row.user_id) userIds.add(row.user_id);
        const byProgress = await supabase.from('user_progress').select('user_id').eq('anime_slug', event.work_id).limit(limit);
        if (byProgress.error) throw new Error(`store findReleaseSubscribers(progress): ${byProgress.error.message}`);
        for (const row of (byProgress.data ?? []) as Array<{ user_id?: string }>) if (row.user_id) userIds.add(row.user_id);
      } else {
        const byWork = await supabase.from('user_library_items').select('user_id').eq('external_id', event.work_id).limit(limit);
        if (byWork.error) throw new Error(`store findReleaseSubscribers(comics): ${byWork.error.message}`);
        for (const row of (byWork.data ?? []) as Array<{ user_id?: string }>) if (row.user_id) userIds.add(row.user_id);
      }
      return [...userIds].slice(0, limit);
    },
    async ingestNotification(input) {
      const data = must(
        'ingestNotification',
        await supabase.rpc('notifications_ingest', {
          p_user_id: input.userId,
          p_type: input.type,
          p_category: input.category,
          p_title: input.title,
          p_body: input.body ?? null,
          p_link: input.link ?? null,
          p_entity_kind: input.entityKind ?? null,
          p_entity_id: input.entityId ?? null,
          p_dedupe_key: input.dedupeKey,
          p_priority: input.priority ?? 'normal',
          p_scheduled_for: input.scheduledFor ?? null,
        }),
      );
      const obj = jsonObject(data);
      return {
        ok: obj.ok !== false,
        created: obj.created === true,
        ...(obj.id ? { id: String(obj.id) } : {}),
        ...(obj.reason ? { reason: String(obj.reason) } : {}),
      };
    },

    async claimDeliveries(limit, worker, lockSeconds) {
      const data = must(
        'claimDeliveries',
        await supabase.rpc('automation_claim_deliveries', { p_limit: limit, p_worker: worker, p_lock_seconds: lockSeconds }),
      );
      return ((data ?? []) as Array<Record<string, unknown>>).map(mapDelivery);
    },
    async loadDeliveryContext(delivery) {
      const notifRes = await supabase
        .from('notifications')
        .select('id, type, category, title, body, link')
        .eq('id', delivery.notification_id)
        .maybeSingle();
      if (notifRes.error) throw new Error(`store loadDeliveryContext(notification): ${notifRes.error.message}`);
      let subscription: DeliverySubscription | null = null;
      if (delivery.channel === 'push' && delivery.push_subscription_id) {
        const subRes = await supabase
          .from('push_subscriptions')
          .select('id, user_id, endpoint, p256dh, auth, failure_count, disabled_at, expired_at')
          .eq('id', delivery.push_subscription_id)
          .maybeSingle();
        if (subRes.error) throw new Error(`store loadDeliveryContext(subscription): ${subRes.error.message}`);
        const s = subRes.data as Record<string, unknown> | null;
        if (s) {
          subscription = {
            id: String(s.id),
            user_id: String(s.user_id),
            endpoint: String(s.endpoint),
            p256dh: String(s.p256dh),
            auth: String(s.auth),
            failure_count: Number(s.failure_count ?? 0),
            disabled_at: s.disabled_at ? String(s.disabled_at) : null,
            expired_at: s.expired_at ? String(s.expired_at) : null,
          };
        }
      }
      let email: string | null = null;
      if (delivery.channel === 'email') {
        const userRes = await supabase.auth.admin.getUserById(delivery.user_id);
        email = userRes.data?.user?.email ?? null;
      }
      return {
        notification: notifRes.data ? mapDeliveryNotification(notifRes.data as Record<string, unknown>) : null,
        subscription,
        email,
      };
    },
    async markDelivery(id, patch) {
      const res = await supabase
        .from('notification_deliveries')
        .update({ ...patch, updated_at: isoNow() })
        .eq('id', id);
      if (res.error) throw new Error(`store markDelivery: ${res.error.message}`);
    },
    async markPushSubscription(id, patch) {
      const res = await supabase
        .from('push_subscriptions')
        .update({ ...patch, updated_at: isoNow() })
        .eq('id', id);
      if (res.error) throw new Error(`store markPushSubscription: ${res.error.message}`);
    },
    async addDeadLetter(job, itemKey, payload, error, attempts) {
      const res = await supabase
        .from('automation_dead_letters')
        .upsert({ job, item_key: itemKey, payload, error, attempts, failed_at: isoNow(), replayed_at: null }, { onConflict: 'job,item_key' });
      if (res.error) throw new Error(`store addDeadLetter: ${res.error.message}`);
    },

    async listDueDigests(nowIso, limit) {
      const data = must(
        'listDueDigests',
        await supabase
          .from('notification_digests')
          .select('id, user_id, channel, batch_key, scheduled_for, status, item_count, attempts')
          .eq('status', 'pending')
          .lte('scheduled_for', nowIso)
          .order('scheduled_for', { ascending: true })
          .limit(limit),
      ) as Array<Record<string, unknown>>;
      return (data ?? []).map((row) => ({
        id: String(row.id),
        user_id: String(row.user_id),
        channel: row.channel === 'email' ? 'email' : 'push',
        batch_key: String(row.batch_key ?? ''),
        scheduled_for: String(row.scheduled_for ?? nowIso),
        status: String(row.status ?? 'pending'),
        item_count: Number(row.item_count ?? 0),
        attempts: Number(row.attempts ?? 0),
      }));
    },
    async listDigestDeliveries(digestId) {
      const data = must(
        'listDigestDeliveries',
        await supabase
          .from('notification_deliveries')
          .select('id, notification_id, user_id, channel, status, attempts, max_attempts, scheduled_for, digest_id, push_subscription_id, dedupe_key, last_error')
          .eq('digest_id', digestId)
          .in('status', ['scheduled', 'failed', 'pending'])
          .order('id', { ascending: true }),
      ) as Array<Record<string, unknown>>;
      return (data ?? []).map(mapDelivery);
    },
    async updateDigest(id, patch) {
      const res = await supabase
        .from('notification_digests')
        .update({ ...patch, updated_at: isoNow() })
        .eq('id', id);
      if (res.error) throw new Error(`store updateDigest: ${res.error.message}`);
    },

    async cancelStale(nowIso) {
      const data = must('cancelStale', await supabase.rpc('notifications_cancel_stale', { p_now: nowIso }));
      return Number(data ?? 0);
    },
    async cleanupOld(olderThanIso) {
      const dead = await supabase.from('automation_dead_letters').delete().lt('failed_at', olderThanIso).select('id');
      if (dead.error) throw new Error(`store cleanupOld(dead_letters): ${dead.error.message}`);
      const runs = await supabase.from('automation_runs').delete().lt('started_at', olderThanIso).select('id');
      if (runs.error) throw new Error(`store cleanupOld(runs): ${runs.error.message}`);
      return { runs: (runs.data ?? []).length, deadLetters: (dead.data ?? []).length };
    },

    async statusSnapshot(nowIso) {
      const count = async (label: string, query: PromiseLike<{ count: number | null; error: { message?: string } | null }>): Promise<number> => {
        const res = await query;
        if (res.error) throw new Error(`store statusSnapshot(${label}): ${res.error.message}`);
        return Number(res.count ?? 0);
      };
      const runsRes = await supabase
        .from('automation_runs')
        .select('job, status, started_at, finished_at, processed, failed_count, dead_count')
        .order('started_at', { ascending: false })
        .limit(40);
      if (runsRes.error) throw new Error(`store statusSnapshot(runs): ${runsRes.error.message}`);
      const [pendingDeliveries, failedDeliveries, deadDeliveries, pendingDigests, unprocessedReleaseEvents, deadLetters, activeLocks] = await Promise.all([
        count('pendingDeliveries', supabase.from('notification_deliveries').select('id', { count: 'exact', head: true }).in('status', ['pending', 'scheduled'])),
        count('failedDeliveries', supabase.from('notification_deliveries').select('id', { count: 'exact', head: true }).eq('status', 'failed')),
        count('deadDeliveries', supabase.from('notification_deliveries').select('id', { count: 'exact', head: true }).eq('status', 'dead')),
        count('pendingDigests', supabase.from('notification_digests').select('id', { count: 'exact', head: true }).eq('status', 'pending')),
        count('unprocessedReleaseEvents', supabase.from('release_events').select('id', { count: 'exact', head: true }).is('processed_at', null).is('cancelled_at', null)),
        count('deadLetters', supabase.from('automation_dead_letters').select('id', { count: 'exact', head: true }).is('replayed_at', null)),
        count('activeLocks', supabase.from('automation_locks').select('name', { count: 'exact', head: true }).gt('locked_until', nowIso)),
      ]);
      return {
        nowIso,
        runs: ((runsRes.data ?? []) as Array<Record<string, unknown>>).map((row) => ({
          job: String(row.job ?? ''),
          status: String(row.status ?? ''),
          started_at: String(row.started_at ?? ''),
          finished_at: row.finished_at ? String(row.finished_at) : null,
          processed: Number(row.processed ?? 0),
          failed_count: Number(row.failed_count ?? 0),
          dead_count: Number(row.dead_count ?? 0),
        })),
        pendingDeliveries,
        failedDeliveries,
        deadDeliveries,
        pendingDigests,
        unprocessedReleaseEvents,
        deadLetters,
        activeLocks,
      };
    },
  };
}

export type { AnimeReleaseInput, ComicsReleaseInput };
