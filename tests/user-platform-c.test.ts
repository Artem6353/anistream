import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  digestBatchKey,
  isDigestDue,
  isQuietTime,
  isValidTimeZone,
  localDateKey,
  nextDigestAt,
  normalizeTimeHM,
  parseTimeHM,
  quietEndsAt,
  computeSendAt,
  zonedDateTimeToUtc,
  zonedParts,
} from '@/lib/notifications/schedule';
import {
  DELIVERY_LIMITS,
  defaultDeliverySettings,
  defaultNotificationPreferences,
  deliverySettingsFromRow,
  deliverySettingsToRow,
  mergeDeliverySettings,
  mergeNotificationPreferences,
  preferenceRowsForUpsert,
  preferencesFromRows,
  resolveChannelEnabled,
} from '@/lib/notifications/preferences';
import { NOTIFICATION_CATEGORIES, NOTIFICATION_CATEGORY_IDS, categoryForType, categoryLabel, isNotificationCategory, isNotificationChannel } from '@/lib/notifications/types';
import { classifyDeliveryError, computeBackoffMs, nextAttemptState, safeErrorMessage } from '@/lib/notifications/retry';
import { buildPushPayload, pushSubscriptionsFromRows, serializePushPayload, toPushSubscriptionDto, validatePushSubscription } from '@/lib/notifications/push';
import { notificationsFromRows, safeNotificationPreview, sanitizeNotificationLink, toNotificationDto } from '@/lib/notifications/format';
import { buildDigestPushPayload, chunk, digestItemsFromDtos, groupDigestItems } from '@/lib/notifications/digest';
import { createEmailAdapter, emailEnvReady, escapeHtml, renderDigestEmail, renderNotificationEmail } from '@/lib/notifications/email';
import {
  collectAnimeEpisodeTimes,
  diffAnimeReleases,
  diffComicsReleases,
  formatReleaseMoment,
  isComicsReleaseEligible,
  notificationForRelease,
  seasonNumberFromTitle,
  type AnimeReleaseInput,
  type ComicsReleaseInput,
} from '@/lib/automation/releases';
import { COMICS_RELEASE_UNAVAILABLE_REASON, comicsReleaseSourceFromRows, loadAnimeReleaseSource, loadComicsReleaseSource } from '@/lib/automation/sources';
import { summarizeAutomationStatus } from '@/lib/automation/status';
import { verifyCronSecret } from '@/lib/automation/cron-auth';
import type { StatusSnapshot } from '@/lib/automation/store';
import { defaultDeviceLabel, pushSupport, urlBase64ToUint8Array } from '@/lib/notifications/client';

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOW = new Date('2026-12-27T12:00:00.000Z');
const HOUR = 3600_000;
const DAY = 24 * HOUR;

describe('C schedule: часовые пояса, DST, тихие часы и дайджест', () => {
  it('валидирует IANA-зоны и нормализует время ЧЧ:ММ', () => {
    expect(isValidTimeZone('Europe/Moscow')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone(123)).toBe(false);
    expect(normalizeTimeHM('09:05')).toBe('09:05');
    expect(normalizeTimeHM('9:05')).toBeNull();
    expect(normalizeTimeHM('24:00')).toBeNull();
    expect(parseTimeHM('23:59')).toEqual({ hour: 23, minute: 59 });
  });

  it('переводит локальное время в UTC с учётом летнего/зимнего времени', () => {
    expect(zonedDateTimeToUtc({ year: 2026, month: 7, day: 1, hour: 9, minute: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-07-01T13:00:00.000Z',
    );
    expect(zonedDateTimeToUtc({ year: 2026, month: 1, day: 15, hour: 9, minute: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-01-15T14:00:00.000Z',
    );
    // Весна: 8 марта 2026, до перехода (01:30 EST) и после (09:00 EDT).
    expect(zonedDateTimeToUtc({ year: 2026, month: 3, day: 8, hour: 1, minute: 30 }, 'America/New_York').toISOString()).toBe(
      '2026-03-08T06:30:00.000Z',
    );
    expect(zonedDateTimeToUtc({ year: 2026, month: 3, day: 8, hour: 9, minute: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-03-08T13:00:00.000Z',
    );
    // Осень: 1 ноября 2026, 00:30 ещё EDT, 09:00 уже EST.
    expect(zonedDateTimeToUtc({ year: 2026, month: 11, day: 1, hour: 0, minute: 30 }, 'America/New_York').toISOString()).toBe(
      '2026-11-01T04:30:00.000Z',
    );
    expect(zonedDateTimeToUtc({ year: 2026, month: 11, day: 1, hour: 9, minute: 0 }, 'America/New_York').toISOString()).toBe(
      '2026-11-01T14:00:00.000Z',
    );
    expect(zonedParts(new Date('2026-12-27T22:30:00.000Z'), 'Europe/Moscow')).toMatchObject({ year: 2026, month: 12, day: 28, hour: 1, minute: 30 });
  });

  it('тихие часы: интервал через полночь, границы и пустой интервал', () => {
    expect(isQuietTime(new Date('2026-12-27T23:30:00.000Z'), 'UTC', '23:00', '08:00')).toBe(true);
    expect(isQuietTime(new Date('2026-12-27T07:59:00.000Z'), 'UTC', '23:00', '08:00')).toBe(true);
    expect(isQuietTime(new Date('2026-12-27T08:00:00.000Z'), 'UTC', '23:00', '08:00')).toBe(false);
    expect(isQuietTime(new Date('2026-12-27T22:59:00.000Z'), 'UTC', '23:00', '08:00')).toBe(false);
    // 20:30 UTC = 23:30 МСК.
    expect(isQuietTime(new Date('2026-12-27T20:30:00.000Z'), 'Europe/Moscow', '23:00', '08:00')).toBe(true);
    expect(isQuietTime(new Date('2026-12-27T12:00:00.000Z'), 'Europe/Moscow', '23:00', '08:00')).toBe(false);
    expect(isQuietTime(new Date('2026-12-27T23:30:00.000Z'), 'UTC', '23:00', '23:00')).toBe(false);
    expect(isQuietTime(new Date('2026-12-27T23:30:00.000Z'), 'UTC', 'bad', '08:00')).toBe(false);
  });

  it('quietEndsAt возвращает конец тихих часов (сегодня или завтра), вне тихих — now', () => {
    expect(quietEndsAt(new Date('2026-12-27T20:30:00.000Z'), 'Europe/Moscow', '23:00', '08:00').toISOString()).toBe('2026-12-28T05:00:00.000Z');
    expect(quietEndsAt(new Date('2026-12-27T04:00:00.000Z'), 'Europe/Moscow', '23:00', '08:00').toISOString()).toBe('2026-12-27T05:00:00.000Z');
    const noon = new Date('2026-12-27T09:00:00.000Z');
    expect(quietEndsAt(noon, 'Europe/Moscow', '23:00', '08:00').getTime()).toBe(noon.getTime());
  });

  it('nextDigestAt: ближайшее будущее время дайджеста с учётом DST', () => {
    expect(nextDigestAt(new Date('2026-12-27T05:00:00.000Z'), 'Europe/Moscow', '09:00').toISOString()).toBe('2026-12-27T06:00:00.000Z');
    expect(nextDigestAt(new Date('2026-12-27T06:00:00.000Z'), 'Europe/Moscow', '09:00').toISOString()).toBe('2026-12-28T06:00:00.000Z');
    // 7 марта 12:00Z — это 07:00 EST, поэтому ближайший дайджест сегодня в 09:00 EST (14:00Z).
    expect(nextDigestAt(new Date('2026-03-07T12:00:00.000Z'), 'America/New_York', '09:00').toISOString()).toBe('2026-03-07T14:00:00.000Z');
    // После 09:00 EST 7 марта (15:00Z) ближайший дайджест — 8 марта, уже EDT (13:00Z, а не 14:00Z).
    expect(nextDigestAt(new Date('2026-03-07T15:00:00.000Z'), 'America/New_York', '09:00').toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(digestBatchKey('push', new Date('2026-12-27T06:00:00.000Z'), 'Europe/Moscow', '09:00')).toBe('push:2026-12-27:09:00');
    expect(localDateKey(new Date('2026-12-27T22:30:00.000Z'), 'Europe/Moscow')).toBe('2026-12-28');
  });

  it('computeSendAt: quiet/digest/scheduled, urgent игнорирует тихие часы и дайджест', () => {
    const quiet = computeSendAt({
      now: new Date('2026-12-27T20:30:00.000Z'),
      timeZone: 'Europe/Moscow',
      quietEnabled: true,
      quietStart: '23:00',
      quietEnd: '08:00',
      digest: { enabled: false, time: '09:00' },
    });
    expect(quiet.deferredBy).toBe('quiet');
    expect(quiet.sendAt.toISOString()).toBe('2026-12-28T05:00:00.000Z');

    const urgent = computeSendAt({
      now: new Date('2026-12-27T20:30:00.000Z'),
      timeZone: 'Europe/Moscow',
      quietEnabled: true,
      quietStart: '23:00',
      quietEnd: '08:00',
      priority: 'urgent',
      digest: { enabled: true, time: '09:00' },
    });
    expect(urgent.deferredBy).toBe('none');

    const digest = computeSendAt({
      now: new Date('2026-12-27T05:00:00.000Z'),
      timeZone: 'Europe/Moscow',
      quietEnabled: false,
      quietStart: '23:00',
      quietEnd: '08:00',
      digest: { enabled: true, time: '09:00' },
    });
    expect(digest.deferredBy).toBe('digest');
    expect(digest.sendAt.toISOString()).toBe('2026-12-27T06:00:00.000Z');

    // Тихие часы заканчиваются в 08:00 МСК, но дайджест в 09:00 МСК позже → выбирается дайджест.
    const both = computeSendAt({
      now: new Date('2026-12-27T20:30:00.000Z'),
      timeZone: 'Europe/Moscow',
      quietEnabled: true,
      quietStart: '23:00',
      quietEnd: '08:00',
      digest: { enabled: true, time: '09:00' },
    });
    expect(both.deferredBy).toBe('digest');
    expect(both.sendAt.toISOString()).toBe('2026-12-28T06:00:00.000Z');

    const scheduled = computeSendAt({
      now: new Date('2026-12-27T12:00:00.000Z'),
      timeZone: 'UTC',
      quietEnabled: false,
      quietStart: '23:00',
      quietEnd: '08:00',
      scheduledFor: new Date('2026-12-27T14:00:00.000Z'),
    });
    expect(scheduled.deferredBy).toBe('scheduled');
    expect(scheduled.sendAt.toISOString()).toBe('2026-12-27T14:00:00.000Z');
  });

  it('isDigestDue: окно ±15 минут, в том числе через полночь', () => {
    // 09:00 МСК = 06:00Z.
    expect(isDigestDue(new Date('2026-12-27T06:10:00.000Z'), 'Europe/Moscow', '09:00')).toBe(true);
    expect(isDigestDue(new Date('2026-12-27T05:50:00.000Z'), 'Europe/Moscow', '09:00')).toBe(true);
    expect(isDigestDue(new Date('2026-12-27T06:20:00.000Z'), 'Europe/Moscow', '09:00')).toBe(false);
    expect(isDigestDue(new Date('2026-12-27T23:55:00.000Z'), 'UTC', '00:05')).toBe(true);
    expect(isDigestDue(new Date('2026-12-27T12:00:00.000Z'), 'UTC', 'bad')).toBe(false);
  });
});

describe('C preferences: категории × каналы, глобальные настройки и master-переключатели', () => {
  it('дефолты: in_app включён и мгновенный, push/email выключены', () => {
    const prefs = defaultNotificationPreferences();
    expect(Object.keys(prefs).sort()).toEqual([...NOTIFICATION_CATEGORY_IDS].sort());
    for (const category of NOTIFICATION_CATEGORY_IDS) {
      expect(prefs[category].in_app).toEqual({ enabled: true, mode: 'instant' });
      expect(prefs[category].push).toEqual({ enabled: false, mode: 'instant' });
      expect(prefs[category].email).toEqual({ enabled: false, mode: 'instant' });
    }
    expect(defaultDeliverySettings()).toMatchObject({ timezone: 'Europe/Moscow', quietEnabled: false, digestEnabled: false, pushEnabled: false, emailEnabled: false });
    expect(NOTIFICATION_CATEGORIES.map((c) => c.id)).toContain('comics_releases');
    expect(categoryForType('new_follower')).toBe('follows');
    expect(categoryForType('reply')).toBe('interactions');
    expect(categoryForType('club_post')).toBe('clubs');
    expect(categoryForType('new_chapter')).toBe('comics_releases');
    expect(categoryForType('unknown_type')).toBe('system');
    expect(categoryLabel('schedule')).toBe('Изменения расписания');
    expect(isNotificationCategory('follows')).toBe(true);
    expect(isNotificationCategory('nope')).toBe(false);
    expect(isNotificationChannel('push')).toBe(true);
    expect(isNotificationChannel('sms')).toBe(false);
  });

  it('mergeNotificationPreferences: частичный патч и атомарный отказ на неизвестных полях', () => {
    const base = defaultNotificationPreferences();
    const ok = mergeNotificationPreferences(base, { follows: { push: { enabled: true, mode: 'digest' } }, system: { email: { enabled: true } } });
    expect(ok.ok).toBe(true);
    expect(ok.value?.follows.push).toEqual({ enabled: true, mode: 'digest' });
    expect(ok.value?.follows.in_app).toEqual({ enabled: true, mode: 'instant' });
    expect(ok.value?.system.email.enabled).toBe(true);
    // Исходный объект не мутирован.
    expect(base.follows.push.enabled).toBe(false);

    expect(mergeNotificationPreferences(base, { unknown_category: {} }).ok).toBe(false);
    expect(mergeNotificationPreferences(base, { follows: { sms: { enabled: true } } }).ok).toBe(false);
    expect(mergeNotificationPreferences(base, { follows: { push: { enabled: 'yes' } } }).ok).toBe(false);
    expect(mergeNotificationPreferences(base, { follows: { push: { mode: 'weekly' } } }).ok).toBe(false);
    expect(mergeNotificationPreferences(base, { follows: { push: { extra: 1 } } }).ok).toBe(false);
    expect(mergeNotificationPreferences(base, []).ok).toBe(false);
    expect(mergeNotificationPreferences(base, undefined).ok).toBe(true);
  });

  it('mergeDeliverySettings: валидация таймзоны, времени, лимитов и булевых полей', () => {
    const base = defaultDeliverySettings();
    expect(mergeDeliverySettings(base, { quietEnabled: true, quietStart: '22:30', quietEnd: '07:15', timezone: 'Asia/Tokyo' }).ok).toBe(true);
    const patched = mergeDeliverySettings(base, { digestEnabled: true, digestTime: '10:00', maxPerHour: 25, maxPerDay: 200 });
    expect(patched.value).toMatchObject({ digestEnabled: true, digestTime: '10:00', maxPerHour: 25, maxPerDay: 200 });
    expect(patched.value?.timezone).toBe(base.timezone);

    expect(mergeDeliverySettings(base, { timezone: 'No/Such_Zone' }).ok).toBe(false);
    expect(mergeDeliverySettings(base, { quietStart: '25:00' }).ok).toBe(false);
    expect(mergeDeliverySettings(base, { quietEnabled: 'true' }).ok).toBe(false);
    expect(mergeDeliverySettings(base, { maxPerHour: 0 }).ok).toBe(false);
    expect(mergeDeliverySettings(base, { maxPerHour: DELIVERY_LIMITS.maxPerHour.max + 1 }).ok).toBe(false);
    expect(mergeDeliverySettings(base, { maxPerDay: 1.5 }).ok).toBe(false);
    expect(mergeDeliverySettings(base, { unknownField: 1 }).ok).toBe(false);
  });

  it('resolveChannelEnabled учитывает master-переключатели push/email', () => {
    const prefs = defaultNotificationPreferences();
    prefs.follows.push.enabled = true;
    prefs.follows.email.enabled = true;
    const delivery = defaultDeliverySettings();
    expect(resolveChannelEnabled(prefs, delivery, 'follows', 'in_app')).toBe(true);
    expect(resolveChannelEnabled(prefs, delivery, 'follows', 'push')).toBe(false);
    expect(resolveChannelEnabled(prefs, delivery, 'follows', 'email')).toBe(false);
    delivery.pushEnabled = true;
    delivery.emailEnabled = true;
    expect(resolveChannelEnabled(prefs, delivery, 'follows', 'push')).toBe(true);
    expect(resolveChannelEnabled(prefs, delivery, 'follows', 'email')).toBe(true);
    expect(resolveChannelEnabled(prefs, delivery, 'clubs', 'push')).toBe(false);
  });

  it('rows ↔ настройки: устойчивые фолбэки, клэмпы и upsert только затронутых каналов', () => {
    const prefs = preferencesFromRows([
      { category: 'follows', channel: 'push', enabled: true, mode: 'digest' },
      { category: 'unknown', channel: 'push', enabled: true, mode: 'instant' },
      { category: 'clubs', channel: 'sms', enabled: true, mode: 'instant' },
      { category: 'system', channel: 'email', enabled: true, mode: 'bogus' },
    ]);
    expect(prefs.follows.push).toEqual({ enabled: true, mode: 'digest' });
    expect(prefs.system.email).toEqual({ enabled: true, mode: 'instant' });
    expect(prefs.follows.in_app.enabled).toBe(true);

    const settings = deliverySettingsFromRow(
      {
        timezone: 'Invalid/Zone',
        quiet_enabled: true,
        quiet_start: 'bad',
        digest_time: '11:45',
        push_enabled: true,
        max_per_hour: 999999,
        max_per_day: -5,
      },
      'Asia/Almaty',
    );
    expect(settings.timezone).toBe('Asia/Almaty');
    expect(settings.quietEnabled).toBe(true);
    expect(settings.quietStart).toBe('23:00');
    expect(settings.digestTime).toBe('11:45');
    expect(settings.pushEnabled).toBe(true);
    expect(settings.maxPerHour).toBe(DELIVERY_LIMITS.maxPerHour.max);
    expect(settings.maxPerDay).toBe(DELIVERY_LIMITS.maxPerDay.min);
    expect(deliverySettingsFromRow(null).timezone).toBe('Europe/Moscow');

    const row = deliverySettingsToRow('user-1', settings);
    expect(row.user_id).toBe('user-1');
    expect(row.max_per_hour).toBe(DELIVERY_LIMITS.maxPerHour.max);

    const patch = { follows: { push: { enabled: false } } };
    const merged = mergeNotificationPreferences(prefs, patch);
    expect(merged.ok).toBe(true);
    const partial = preferenceRowsForUpsert('user-1', merged.value!, patch);
    expect(partial).toHaveLength(1);
    expect(partial[0]).toMatchObject({ user_id: 'user-1', category: 'follows', channel: 'push', enabled: false, mode: 'digest' });
    const full = preferenceRowsForUpsert('user-1', prefs);
    expect(full).toHaveLength(NOTIFICATION_CATEGORY_IDS.length * 3);
  });
});

describe('C retry: backoff, классификация ошибок, DLQ и безопасные сообщения', () => {
  it('экспоненциальный backoff с джиттером и потолком', () => {
    expect(computeBackoffMs(1, { random: () => 0.5 })).toBe(60_000);
    expect(computeBackoffMs(2, { random: () => 0.5 })).toBe(120_000);
    expect(computeBackoffMs(3, { random: () => 0.5 })).toBe(240_000);
    expect(computeBackoffMs(10, { random: () => 0.5 })).toBe(3_600_000);
    expect(computeBackoffMs(1, { random: () => 0 })).toBe(48_000);
    expect(computeBackoffMs(1, { random: () => 1 })).toBe(72_000);
    expect(computeBackoffMs(3, { random: () => 0.5, baseMs: 1000, factor: 3, maxMs: 5000 })).toBe(5000);
    // Jitter всегда в пределах ±20% от базовой задержки.
    for (let i = 0; i < 20; i += 1) {
      const value = computeBackoffMs(4, { random: () => i / 20 });
      expect(value).toBeGreaterThanOrEqual(Math.round(480_000 * 0.8));
      expect(value).toBeLessThanOrEqual(Math.round(480_000 * 1.2));
    }
  });

  it('классификация ошибок провайдеров', () => {
    expect(classifyDeliveryError({ statusCode: 404 })).toBe('expired');
    expect(classifyDeliveryError({ statusCode: 410 })).toBe('expired');
    for (const statusCode of [400, 401, 403, 413, 422]) expect(classifyDeliveryError({ statusCode })).toBe('permanent');
    for (const statusCode of [408, 409, 425, 429, 500, 502, 503, 504]) expect(classifyDeliveryError({ statusCode })).toBe('retry');
    expect(classifyDeliveryError({ statusCode: 0, message: 'ECONNRESET' })).toBe('retry');
    expect(classifyDeliveryError(null)).toBe('retry');
  });

  it('nextAttemptState: expired → dead + expireSubscription, permanent → DLQ, retry ограничен maxAttempts', () => {
    const now = new Date('2026-12-27T12:00:00.000Z');
    const expired = nextAttemptState({ attempts: 1, maxAttempts: 5, classification: 'expired', now });
    expect(expired).toMatchObject({ status: 'dead', deadLetter: false, expireSubscription: true, nextAttemptAt: null });

    const permanent = nextAttemptState({ attempts: 1, maxAttempts: 5, classification: 'permanent', now });
    expect(permanent).toMatchObject({ status: 'dead', deadLetter: true, expireSubscription: false, nextAttemptAt: null });

    const retry = nextAttemptState({ attempts: 1, maxAttempts: 5, classification: 'retry', now, random: () => 0.5 });
    expect(retry.status).toBe('failed');
    expect(retry.deadLetter).toBe(false);
    // Первая неудача (attempts = 1) → базовая задержка 60 секунд.
    expect(retry.nextAttemptAt?.toISOString()).toBe('2026-12-27T12:01:00.000Z');
    const secondRetry = nextAttemptState({ attempts: 2, maxAttempts: 5, classification: 'retry', now, random: () => 0.5 });
    expect(secondRetry.nextAttemptAt?.toISOString()).toBe('2026-12-27T12:02:00.000Z');

    const withRetryAfter = nextAttemptState({ attempts: 1, maxAttempts: 5, classification: 'retry', now, random: () => 0.5, retryAfterMs: 600_000 });
    expect(withRetryAfter.nextAttemptAt?.toISOString()).toBe('2026-12-27T12:10:00.000Z');

    const last = nextAttemptState({ attempts: 5, maxAttempts: 5, classification: 'retry', now, random: () => 0.5 });
    expect(last).toMatchObject({ status: 'dead', deadLetter: true, nextAttemptAt: null, attempts: 5 });
    // Бесконечных ретраев нет: при любом attempts >= maxAttempts — dead.
    expect(nextAttemptState({ attempts: 99, maxAttempts: 3, classification: 'retry', now }).status).toBe('dead');
  });

  it('safeErrorMessage убирает URL, токены и управляющие символы', () => {
    const msg = safeErrorMessage('HTTP 500 https://push.example/abc?token=xyz Bearer abc.def apikey=SECRET123 password=hunter\n boom');
    expect(msg).not.toContain('push.example');
    expect(msg).not.toContain('abc.def');
    expect(msg).not.toContain('SECRET123');
    expect(msg).not.toContain('hunter');
    expect(msg).toContain('[url]');
    expect(msg).toContain('Bearer [redacted]');
    expect(msg).not.toMatch(/[\u0000-\u001f]/);
    expect(safeErrorMessage('x'.repeat(500)).length).toBe(240);
    expect(safeErrorMessage(null)).toBe('unknown error');
  });
});

describe('C push/format/digest: валидация, безопасные ссылки и payload', () => {
  it('validatePushSubscription принимает только https-endpoint с корректными ключами', () => {
    const valid = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc123XYZ',
      keys: { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) },
      deviceLabel: 'Chrome  ·  Windows',
    };
    const ok = validatePushSubscription(valid);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.endpoint).toBe(valid.endpoint);
      expect(ok.value.deviceLabel).toBe('Chrome · Windows');
    }
    expect(validatePushSubscription({ ...valid, endpoint: 'http://fcm.googleapis.com/x' }).ok).toBe(false);
    expect(validatePushSubscription({ ...valid, endpoint: 'https://localhost/push' }).ok).toBe(false);
    expect(validatePushSubscription({ ...valid, endpoint: 'https://user:pass@fcm.googleapis.com/x' }).ok).toBe(false);
    expect(validatePushSubscription({ ...valid, keys: { p256dh: 'short', auth: 'C'.repeat(22) } }).ok).toBe(false);
    expect(validatePushSubscription({ ...valid, keys: { p256dh: 'B'.repeat(87), auth: 'bad key!' } }).ok).toBe(false);
    expect(validatePushSubscription({ ...valid, deviceLabel: 'x'.repeat(61) }).ok).toBe(false);
    expect(validatePushSubscription(null).ok).toBe(false);
    expect(validatePushSubscription([]).ok).toBe(false);
  });

  it('buildPushPayload: только внутренние ссылки, tag по id, ограничение длины', () => {
    const payload = buildPushPayload({ id: 'notif-1', title: 'T'.repeat(300), body: 'a\nb\tc', link: 'https://evil.example/x', category: 'follows' });
    expect(payload.url).toBe('/notifications');
    expect(payload.tag).toBe('notification:notif-1');
    expect(payload.notificationId).toBe('notif-1');
    expect(payload.kind).toBe('notification');
    expect(payload.title.length).toBe(160);
    expect(payload.body).toBe('a b c');

    const safe = buildPushPayload({ title: 'Новое', body: 'Текст', link: '/anime/one-piece?from=push#top' });
    expect(safe.url).toBe('/anime/one-piece?from=push#top');
    expect(safe.tag).toBe('aninova-notification');
    expect(JSON.parse(serializePushPayload(safe))).toMatchObject({ url: '/anime/one-piece?from=push#top', title: 'Новое' });
  });

  it('sanitizeNotificationLink и safeNotificationPreview', () => {
    expect(sanitizeNotificationLink('/anime/one-piece')).toBe('/anime/one-piece');
    expect(sanitizeNotificationLink('/notifications?filter=unread#top')).toBe('/notifications?filter=unread#top');
    expect(sanitizeNotificationLink('//evil.example/path')).toBeNull();
    expect(sanitizeNotificationLink('https://evil.example/path')).toBeNull();
    expect(sanitizeNotificationLink('javascript:alert(1)')).toBeNull();
    expect(sanitizeNotificationLink('/\\evil.example')).toBeNull();
    expect(sanitizeNotificationLink('/path with space')).toBeNull();
    expect(sanitizeNotificationLink('/path\u0000null')).toBeNull();
    expect(sanitizeNotificationLink('/' + 'a'.repeat(301))).toBeNull();
    expect(sanitizeNotificationLink(42)).toBeNull();

    expect(safeNotificationPreview('  Привет\n\nмир\t !  ', 100)).toBe('Привет мир !');
    expect(safeNotificationPreview('abcdefghij', 4)).toBe('abcd');
    expect(safeNotificationPreview(null)).toBe('');
  });

  it('toNotificationDto/notificationsFromRows: категория, приоритет, отменённые скрываются', () => {
    const base = {
      id: 'n1',
      type: 'new_episode',
      category: 'anime_releases',
      title: 'Вышла серия 1',
      body: 'Описание',
      link: '/anime/one-piece',
      entity_kind: 'episode',
      entity_id: 'one-piece:1',
      priority: 'urgent',
      read_at: null,
      archived_at: null,
      cancelled_at: null,
      created_at: '2026-12-27T10:00:00.000Z',
    };
    const dto = toNotificationDto(base);
    expect(dto).toMatchObject({ id: 'n1', category: 'anime_releases', priority: 'urgent', read: false, archived: false, link: '/anime/one-piece' });

    const broken = toNotificationDto({ ...base, id: 'n2', category: 'weird', priority: 'low', link: 'https://evil.example', title: '', body: null });
    expect(broken).toMatchObject({ category: 'system', priority: 'normal', link: null, title: 'Уведомление', body: null });

    const list = notificationsFromRows([base, { ...base, id: 'n3', cancelled_at: '2026-12-27T11:00:00.000Z' }]);
    expect(list.map((n) => n.id)).toEqual(['n1']);
    expect(notificationsFromRows(null)).toEqual([]);
  });

  it('pushSubscriptionsFromRows не раскрывает endpoint и ключи', () => {
    const dto = toPushSubscriptionDto({
      id: 's1',
      endpoint: 'https://fcm.googleapis.com/secret-endpoint',
      p256dh: 'secret-p256dh',
      auth: 'secret-auth',
      device_label: 'Chrome · Windows',
      user_agent: 'UA'.repeat(200),
      created_at: '2026-12-27T10:00:00.000Z',
      last_success_at: null,
      last_failure_at: '2026-12-27T11:00:00.000Z',
      expired_at: null,
      disabled_at: null,
    });
    expect(dto).toMatchObject({ id: 's1', deviceLabel: 'Chrome · Windows', expired: false, disabled: false });
    expect(dto.userAgent?.length).toBe(160);
    const json = JSON.stringify(pushSubscriptionsFromRows([{ id: 's1', endpoint: 'https://fcm.googleapis.com/secret-endpoint', p256dh: 'secret-p256dh', auth: 'secret-auth', created_at: '2026-12-27T10:00:00.000Z' }]));
    expect(json).not.toContain('secret-endpoint');
    expect(json).not.toContain('secret-p256dh');
    expect(json).not.toContain('secret-auth');
  });

  it('digest: группировка, payload и chunk', () => {
    const items = [
      { id: '1', title: 'A', body: 'a', category: 'follows' },
      { id: '2', title: 'B', body: 'b', category: 'follows' },
      { id: '3', title: 'C', body: 'c', category: 'clubs' },
    ];
    const groups = groupDigestItems(items);
    expect(groups.map((g) => g.category)).toEqual(['follows', 'clubs']);
    expect(groups[0].items).toHaveLength(2);
    expect(groups[0].label).toBe('Подписки');

    const single = buildDigestPushPayload({ digestId: 'd1', items: [items[0]] });
    expect(single).toMatchObject({ title: 'A', url: '/notifications', tag: 'digest:d1', kind: 'digest', count: 1 });

    const many = buildDigestPushPayload({ digestId: 'd2', items: [...items, { id: '4', title: 'D', category: 'system' }, { id: '5', title: 'E', category: 'system' }] });
    expect(many.title).toBe('AniNova: 5 новых уведомлений');
    expect(many.body).toContain('+ ещё 2');
    expect(many.count).toBe(5);

    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([1, 2], 0)).toEqual([[1], [2]]);

    const fromDtos = digestItemsFromDtos([
      toNotificationDto({
        id: 'x',
        type: 'system',
        category: 'system',
        title: 'Система',
        body: null,
        link: '/profile/settings',
        created_at: '2026-12-27T10:00:00.000Z',
      }),
    ]);
    expect(fromDtos[0]).toMatchObject({ id: 'x', title: 'Система', link: '/profile/settings' });
  });
});

describe('C email: безопасный disabled-адаптер и шаблоны с экранированием', () => {
  it('без настроек/транспорта адаптер выключен и не отправляет письма', async () => {
    const off = createEmailAdapter({});
    expect(off.enabled).toBe(false);
    expect(off.disabledReason).toBe('email_disabled');
    expect(await off.send({ to: 'u@test.local', subject: 's', html: 'h', text: 't' })).toEqual({ status: 'disabled', disabledReason: 'email_disabled' });

    const incomplete = createEmailAdapter({ EMAIL_ENABLED: 'true', EMAIL_PROVIDER: 'stub' });
    expect(incomplete.enabled).toBe(false);
    expect(incomplete.disabledReason).toBe('email_not_configured');
    expect(emailEnvReady({ EMAIL_ENABLED: 'true', EMAIL_PROVIDER: 'stub', EMAIL_FROM: 'noreply@test.local', EMAIL_API_KEY: 'test-key-stub' })).toBe(true);

    const envReady = { EMAIL_ENABLED: 'true', EMAIL_PROVIDER: 'stub', EMAIL_FROM: 'noreply@test.local', EMAIL_API_KEY: 'test-key-stub' };
    const noTransport = createEmailAdapter(envReady);
    expect(noTransport.enabled).toBe(false);
    expect(noTransport.disabledReason).toBe('transport_not_configured');
    expect((await noTransport.send({ to: 'u@test.local', subject: 's', html: 'h', text: 't' })).status).toBe('disabled');
  });

  it('с env и транспортом адаптер отправляет через переданный транспорт', async () => {
    const transport = {
      send: vi.fn(async (message: { to: string; idempotencyKey?: string }) => {
        void message;
        return { id: 'msg_1' };
      }),
    };
    const adapter = createEmailAdapter({ EMAIL_ENABLED: 'true', EMAIL_PROVIDER: 'stub', EMAIL_FROM: 'noreply@test.local', EMAIL_API_KEY: 'test-key-stub' }, { transport });
    expect(adapter.enabled).toBe(true);
    expect(adapter.provider).toBe('stub');
    const res = await adapter.send({ to: 'u@test.local', subject: 'AniNova', html: '<p>x</p>', text: 'x', idempotencyKey: 'delivery:1' });
    expect(res).toEqual({ status: 'sent', id: 'msg_1' });
    expect(transport.send).toHaveBeenCalledTimes(1);
    expect(transport.send.mock.calls[0][0]).toMatchObject({ to: 'u@test.local', idempotencyKey: 'delivery:1' });
  });

  it('шаблоны экранируют пользовательские строки и не пропускают внешние ссылки', () => {
    expect(escapeHtml('<script>alert("x") & \'y\'</script>')).toBe('&lt;script&gt;alert(&quot;x&quot;) &amp; &#39;y&#39;&lt;/script&gt;');
    const email = renderNotificationEmail({
      title: '<b>Новое</b>',
      body: '<img src=x onerror=alert(1)>',
      link: 'javascript:alert(1)',
      siteUrl: 'https://aninova.example',
    });
    expect(email.html).not.toContain('<img');
    expect(email.html).not.toContain('javascript:');
    expect(email.html).toContain('&lt;b&gt;Новое&lt;/b&gt;');
    expect(email.html).toContain('href="https://aninova.example"');
    expect(email.subject).toContain('<b>Новое</b>');
    expect(email.text).toContain('https://aninova.example');

    const withLink = renderNotificationEmail({ title: 'Серия', body: 'Текст', link: '/anime/one-piece', siteUrl: 'https://aninova.example' });
    expect(withLink.html).toContain('href="https://aninova.example/anime/one-piece"');
    // Некорректный siteUrl не превращается в javascript:-origin.
    expect(renderNotificationEmail({ title: 'x', siteUrl: 'javascript:alert(1)' }).html).toContain('https://aninova.local');

    const digest = renderDigestEmail({
      siteUrl: 'https://aninova.example',
      items: [
        { title: '<i>Заголовок</i>', body: '<script>bad()</script>', link: '/notifications' },
        { title: 'Внешняя', link: 'https://evil.example' },
      ],
    });
    expect(digest.html).not.toContain('<script>');
    expect(digest.html).not.toContain('<i>');
    expect(digest.html).toContain('&lt;i&gt;Заголовок&lt;/i&gt;');
    expect(digest.html).toContain('href="https://aninova.example/notifications"');
    expect(digest.html).not.toContain('https://evil.example');
    expect(digest.subject).toContain('2');
  });
});

describe('C client: браузерные помощники Web Push', () => {
  it('urlBase64ToUint8Array декодирует base64url', () => {
    expect(Array.from(urlBase64ToUint8Array('SGVsbG8'))).toEqual([72, 101, 108, 108, 111]);
    expect(Array.from(urlBase64ToUint8Array('-w'))).toEqual([251]);
    expect(Array.from(urlBase64ToUint8Array('-_8'))).toEqual([251, 255]);
  });

  it('вне браузера pushSupport возвращает unsupported, defaultDeviceLabel распознаёт браузер и ОС', () => {
    expect(pushSupport()).toBe('unsupported');
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' });
    expect(defaultDeviceLabel()).toBe('Chrome · Windows');
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36 YaBrowser/24.1' });
    expect(defaultDeviceLabel()).toBe('Yandex · Android');
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15' });
    expect(defaultDeviceLabel()).toBe('Safari · macOS');
  });
});

function tv(overrides: Partial<AnimeReleaseInput> = {}): AnimeReleaseInput {
  return {
    slug: 'one-piece',
    title: 'Ван-Пис',
    type: 'tv',
    status: 'ongoing',
    episodes: null,
    episodesReleased: 1134,
    epdates: null,
    airing: null,
    hidden: false,
    ...overrides,
  };
}

function comic(overrides: Partial<ComicsReleaseInput> = {}): ComicsReleaseInput {
  return {
    workId: 'c1',
    title: 'Тестовый комикс',
    language: 'ru',
    isPublic: true,
    published: true,
    rightsCleared: true,
    deleted: false,
    chapters: null,
    volumes: null,
    workAnnouncedAt: null,
    textUpdatedAt: null,
    ...overrides,
  };
}

describe('C releases: автоматизация релизов аниме на данных каталога (diff, discovery vs release)', () => {
  it('seasonNumberFromTitle распознаёт номер сезона (>= 2) в разных написаниях', () => {
    expect(seasonNumberFromTitle('Black Clover 2nd Season')).toBe(2);
    expect(seasonNumberFromTitle('Overlord Season 4')).toBe(4);
    expect(seasonNumberFromTitle('Магическая битва 3 сезон')).toBe(3);
    expect(seasonNumberFromTitle('Магическая битва 3-й сезон')).toBe(3);
    expect(seasonNumberFromTitle('Реинкарнация безработного: сезон 2')).toBe(2);
    expect(seasonNumberFromTitle('Overlord')).toBeNull();
    expect(seasonNumberFromTitle('Season 1')).toBeNull();
    expect(seasonNumberFromTitle(null, undefined, 'Re:Zero 2nd Season')).toBe(2);
  });

  it('formatReleaseMoment и collectAnimeEpisodeTimes (airing приоритетнее epdates, мусор отбрасывается)', () => {
    expect(formatReleaseMoment(Date.UTC(2026, 11, 27, 9, 5))).toBe('27.12.2026 09:05 UTC');
    const times = collectAnimeEpisodeTimes({
      epdates: { '1': 1000, '2': -5, 'bad': 5000, '3': 3000 },
      airing: [
        { ep: 1, at: 2000 },
        { ep: 2, at: 4000 },
        { ep: -1, at: 9999 },
      ],
    });
    expect(times.get(1)).toBe(2000);
    expect(times.get(2)).toBe(4000);
    expect(times.get(3)).toBe(3000);
    expect(times.has(-1)).toBe(false);
  });

  it('различает прошедший релиз (lookback) и ожидаемый релиз (horizon), игнорирует вне окон и hidden', () => {
    const title = tv({
      slug: 'one-piece',
      title: 'Ван-Пис',
      airing: [
        { ep: 1130, at: NOW.getTime() - 10 * DAY },
        { ep: 1140, at: NOW.getTime() - HOUR },
        { ep: 1141, at: NOW.getTime() + 2 * DAY },
        { ep: 1142, at: NOW.getTime() + 30 * DAY },
      ],
    });
    const candidates = diffAnimeReleases([title], { now: NOW });
    const keys = candidates.map((c) => c.eventKey).sort();
    expect(keys).toEqual(['anime:episode:one-piece:1140:expected'.replace(':expected', ':release'), 'anime:episode:one-piece:1141:expected'].sort());

    const released = candidates.find((c) => c.eventKey === 'anime:episode:one-piece:1140:release');
    expect(released).toMatchObject({ workKind: 'anime', workId: 'one-piece', unitType: 'episode', unitNumber: 1140, eventType: 'release', link: '/anime/one-piece' });
    expect(released?.title).toContain('Вышла серия 1140');
    const expected = candidates.find((c) => c.eventKey === 'anime:episode:one-piece:1141:expected');
    expect(expected).toMatchObject({ eventType: 'expected', scheduledFor: new Date(NOW.getTime() + 2 * DAY).toISOString() });
    expect(expected?.title).toContain('Ожидается серия 1141');

    // Скрытые тайтлы не создают событий.
    expect(diffAnimeReleases([{ ...title, hidden: true }], { now: NOW })).toEqual([]);
  });

  it('фильмы/OVA/ONA/specials и анонсы новых сезонов/работ', () => {
    const movie = tv({
      slug: 'film-x',
      title: 'Фильм Икс',
      type: 'movie',
      status: 'upcoming',
      airing: [{ ep: 0, at: NOW.getTime() - HOUR }],
      epdates: null,
    });
    const movieCandidates = diffAnimeReleases([movie], { now: NOW });
    expect(movieCandidates.map((c) => c.eventKey)).toContain('anime:movie:film-x:0:release');
    expect(movieCandidates.find((c) => c.eventKey === 'anime:movie:film-x:0:release')?.title).toContain('Вышел релиз (фильм)');

    const season = tv({
      slug: 'black-clover-2nd-season',
      title: 'Black Clover 2nd Season',
      status: 'upcoming',
      airing: [{ ep: 1, at: NOW.getTime() + 5 * DAY }],
      epdates: null,
    });
    const seasonCandidates = diffAnimeReleases([season], { now: NOW });
    expect(seasonCandidates.map((c) => c.eventKey)).toContain('anime:season:black-clover-2nd-season:announce');
    expect(seasonCandidates.find((c) => c.eventKey === 'anime:season:black-clover-2nd-season:announce')).toMatchObject({
      unitType: 'season',
      unitNumber: 2,
      eventType: 'new_work',
    });
    expect(seasonCandidates.map((c) => c.eventKey)).toContain('anime:episode:black-clover-2nd-season:1:expected');

    const announced = tv({ slug: 'new-work', title: 'Новая работа', status: 'upcoming', airing: null, epdates: null });
    const announcedCandidates = diffAnimeReleases([announced], { now: NOW });
    expect(announcedCandidates).toHaveLength(1);
    expect(announcedCandidates[0]).toMatchObject({ eventKey: 'anime:work:new-work:announce', eventType: 'new_work', unitType: 'work', unitNumber: null });

    const upcomingWithDates = tv({
      slug: 'ona-x',
      title: 'ONA Икс',
      type: 'ona',
      status: 'upcoming',
      airing: [{ ep: 2, at: NOW.getTime() + 2 * DAY }],
      epdates: null,
    });
    const onaCandidates = diffAnimeReleases([upcomingWithDates], { now: NOW });
    expect(onaCandidates.map((c) => c.eventKey)).toEqual(['anime:ona:ona-x:2:expected']);
  });

  it('изменение расписания: перенос относительно известного события и порог 6 часов', () => {
    const at = NOW.getTime() + 3 * DAY;
    const title = tv({ airing: [{ ep: 1141, at }], epdates: null });
    const knownMoved = [{ workId: 'one-piece', unitNumber: 1141, scheduledForMs: at - 12 * HOUR, eventKey: 'anime:episode:one-piece:1141:expected' }];
    const moved = diffAnimeReleases([title], { now: NOW, knownAnimeSchedule: knownMoved });
    const change = moved.find((c) => c.eventType === 'schedule_change');
    expect(change).toBeDefined();
    expect(change?.eventKey).toBe(`anime:episode:one-piece:1141:schedule:${at}`);
    expect(change?.payload).toMatchObject({ previousAt: at - 12 * HOUR, newAt: at, previousEventKey: 'anime:episode:one-piece:1141:expected' });

    const knownMinor = [{ workId: 'one-piece', unitNumber: 1141, scheduledForMs: at - 2 * HOUR, eventKey: 'anime:episode:one-piece:1141:expected' }];
    expect(diffAnimeReleases([title], { now: NOW, knownAnimeSchedule: knownMinor }).some((c) => c.eventType === 'schedule_change')).toBe(false);

    // Старое и новое время вне окон наблюдения → перенос не создаётся.
    const farAt = NOW.getTime() + 40 * DAY;
    const farTitle = tv({ airing: [{ ep: 2000, at: farAt }], epdates: null });
    const knownFar = [{ workId: 'one-piece', unitNumber: 2000, scheduledForMs: farAt - 12 * HOUR, eventKey: 'anime:episode:one-piece:2000:expected' }];
    expect(diffAnimeReleases([farTitle], { now: NOW, knownAnimeSchedule: knownFar }).some((c) => c.eventType === 'schedule_change')).toBe(false);
  });

  it('изменение расписания: расхождение airing и epdates внутри каталога', () => {
    const at = NOW.getTime() + 2 * DAY;
    const title = tv({
      slug: 'hunter-hunter-2011',
      title: 'Hunter x Hunter (2011)',
      airing: [{ ep: 148, at }],
      epdates: { '148': at - 12 * HOUR },
    });
    const candidates = diffAnimeReleases([title], { now: NOW });
    const change = candidates.find((c) => c.eventType === 'schedule_change');
    expect(change?.eventKey).toBe(`anime:episode:hunter-hunter-2011:148:schedule:${at}`);
    expect(change?.payload).toMatchObject({ previousAt: at - 12 * HOUR, newAt: at, previousEventKey: 'anime:episode:hunter-hunter-2011:148:expected' });
  });

  it('детерминированность и идемпотентность: повторный diff даёт те же уникальные event_key', () => {
    const titles = [
      tv({ airing: [{ ep: 1140, at: NOW.getTime() - HOUR }, { ep: 1141, at: NOW.getTime() + DAY }] }),
      tv({ slug: 'black-clover-2nd-season', title: 'Black Clover 2nd Season', status: 'upcoming', airing: [{ ep: 1, at: NOW.getTime() + 5 * DAY }] }),
    ];
    const first = diffAnimeReleases(titles, { now: NOW });
    const second = diffAnimeReleases(titles, { now: NOW });
    expect(second).toEqual(first);
    expect(new Set(first.map((c) => c.eventKey)).size).toBe(first.length);
  });
});

describe('C releases: комиксы только после всех гейтов', () => {
  it('isComicsReleaseEligible: ru + публикация + права + публичность + не удалено', () => {
    expect(isComicsReleaseEligible(comic())).toBe(true);
    expect(isComicsReleaseEligible(comic({ language: 'en' }))).toBe(false);
    expect(isComicsReleaseEligible(comic({ isPublic: false }))).toBe(false);
    expect(isComicsReleaseEligible(comic({ published: false }))).toBe(false);
    expect(isComicsReleaseEligible(comic({ rightsCleared: false }))).toBe(false);
    expect(isComicsReleaseEligible(comic({ deleted: true }))).toBe(false);
  });

  it('главы, тома, работы и текстовые обновления; не прошедшие гейты работы игнорируются', () => {
    const textAt = NOW.getTime() - HOUR;
    const work = comic({
      chapters: [
        { number: 5, at: NOW.getTime() - HOUR },
        { number: 6, at: NOW.getTime() + 3 * DAY },
        { number: 7, at: NOW.getTime() + 40 * DAY },
      ],
      volumes: [{ number: 2, at: NOW.getTime() - 2 * DAY }],
      workAnnouncedAt: NOW.getTime() - DAY,
      textUpdatedAt: textAt,
    });
    const candidates = diffComicsReleases([work], { now: NOW });
    const keys = candidates.map((c) => c.eventKey);
    expect(keys).toContain('comics:chapter:c1:5:release');
    expect(keys).toContain('comics:chapter:c1:6:expected');
    expect(keys).not.toContain('comics:chapter:c1:7:expected');
    expect(keys).toContain('comics:volume:c1:2:release');
    expect(keys).toContain('comics:work:c1:announce');
    expect(keys).toContain(`comics:text:c1:${textAt}`);
    expect(candidates.every((c) => c.workKind === 'comics' && c.link === null)).toBe(true);
    expect(candidates.find((c) => c.eventKey === 'comics:chapter:c1:5:release')?.title).toContain('Вышла глава 5');

    const withLink = diffComicsReleases([work], { now: NOW, linkBuilder: (w) => `/comics/${w.workId}` });
    expect(withLink.every((c) => c.link === '/comics/c1')).toBe(true);

    for (const gated of [comic({ language: 'en' }), comic({ isPublic: false }), comic({ published: false }), comic({ rightsCleared: false }), comic({ deleted: true })]) {
      expect(diffComicsReleases([gated], { now: NOW })).toEqual([]);
    }
  });

  it('источники: комиксы на базе A недоступны (available:false), аниме читается каталогом', () => {
    const comics = loadComicsReleaseSource();
    expect(comics).toEqual({ source: 'comics', available: false, reason: COMICS_RELEASE_UNAVAILABLE_REASON, works: [] });
    expect(comics.reason).toBe('comics_catalog_not_available');
    const rows = comicsReleaseSourceFromRows([comic()]);
    expect(rows.available).toBe(true);
    expect(rows.works).toHaveLength(1);
    const anime = loadAnimeReleaseSource([tv()] as unknown as Parameters<typeof loadAnimeReleaseSource>[0]);
    expect(anime.available).toBe(true);
    expect(anime.titles[0].slug).toBe('one-piece');
  });
});

describe('C releases: notificationForRelease (типы, категории, dedupeKey, ссылки)', () => {
  const candidates = diffAnimeReleases(
    [
      tv({
        airing: [
          { ep: 1140, at: NOW.getTime() - HOUR },
          { ep: 1141, at: NOW.getTime() + 2 * DAY },
        ],
      }),
      tv({ slug: 'sisyphus-2', title: 'Sisyphus 2nd Season', status: 'upcoming', airing: [{ ep: 1, at: NOW.getTime() + 5 * DAY }] }),
      tv({ slug: 'new-work', title: 'Новая работа', status: 'upcoming', airing: null, epdates: null }),
      tv({ slug: 'film-y', title: 'Фильм Игрек', type: 'movie', status: 'upcoming', airing: [{ ep: 0, at: NOW.getTime() - HOUR }], epdates: null }),
    ],
    { now: NOW },
  );
  const byKey = new Map(candidates.map((c) => [c.eventKey, c]));

  it('аниме: релиз, ожидаемый релиз, новый сезон, новая работа и фильм', () => {
    const released = notificationForRelease(byKey.get('anime:episode:one-piece:1140:release')!);
    expect(released).toMatchObject({ type: 'new_episode', category: 'anime_releases', priority: 'normal', link: '/anime/one-piece', entityKind: 'episode', entityId: 'one-piece:1140' });
    expect(released.dedupeKey).toBe('release:anime:episode:one-piece:1140:release');
    expect(released.body).toContain('серия 1140 уже доступна');

    const expected = notificationForRelease(byKey.get('anime:episode:one-piece:1141:expected')!);
    expect(expected).toMatchObject({ type: 'expected_release', category: 'anime_releases' });
    expect(expected.body).toContain('ожидается');
    expect(expected.dedupeKey).not.toBe(released.dedupeKey);

    const season = notificationForRelease(byKey.get('anime:season:sisyphus-2:announce')!);
    expect(season).toMatchObject({ type: 'new_season', category: 'anime_releases' });
    expect(season.body).toContain('новый сезон');

    const work = notificationForRelease(byKey.get('anime:work:new-work:announce')!);
    expect(work).toMatchObject({ type: 'new_work', category: 'anime_releases', entityId: 'new-work' });

    const film = notificationForRelease(byKey.get('anime:movie:film-y:0:release')!);
    expect(film).toMatchObject({ type: 'new_movie', category: 'anime_releases' });
    expect(film.body).toContain('Фильм');
  });

  it('комиксы: глава, том, работа, текст и изменение расписания; внешняя ссылка не попадает в уведомление', () => {
    const work = comic({
      chapters: [{ number: 5, at: NOW.getTime() - HOUR }, { number: 6, at: NOW.getTime() + 2 * DAY }],
      volumes: [{ number: 2, at: NOW.getTime() - HOUR }],
      workAnnouncedAt: NOW.getTime() - HOUR,
      textUpdatedAt: NOW.getTime() - HOUR,
    });
    const comics = diffComicsReleases([work], { now: NOW });
    const map = new Map(comics.map((c) => [c.eventKey, c]));
    expect(notificationForRelease(map.get('comics:chapter:c1:5:release')!)).toMatchObject({ type: 'new_chapter', category: 'comics_releases', entityKind: 'chapter' });
    expect(notificationForRelease(map.get('comics:chapter:c1:6:expected')!).body).toContain('ожидается');
    expect(notificationForRelease(map.get('comics:volume:c1:2:release')!)).toMatchObject({ type: 'new_volume', category: 'comics_releases' });
    expect(notificationForRelease(map.get('comics:work:c1:announce')!)).toMatchObject({ type: 'new_work', category: 'comics_releases' });
    expect(notificationForRelease(map.get('comics:text:c1:' + work.textUpdatedAt!)!)).toMatchObject({ type: 'text_update', category: 'comics_releases' });

    const changed = notificationForRelease({
      workKind: 'anime',
      workId: 'one-piece',
      unitType: 'episode',
      unitNumber: 1141,
      eventType: 'schedule_change',
      title: 'Изменение расписания — «Ван-Пис»',
      link: '/anime/one-piece',
      scheduledFor: NOW.toISOString(),
      eventKey: 'anime:episode:one-piece:1141:schedule:123',
      source: 'catalog',
      payload: { workTitle: 'Ван-Пис', animeType: 'tv', previousAt: NOW.getTime(), newAt: NOW.getTime() + 2 * DAY, previousEventKey: 'anime:episode:one-piece:1141:expected' },
    });
    expect(changed).toMatchObject({ type: 'schedule_change', category: 'schedule' });
    expect(changed.body).toContain('→');
  });
});

describe('C automation status и cron-auth', () => {
  const baseSnapshot = (overrides: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
    nowIso: '2026-12-27T12:00:00.000Z',
    runs: [],
    pendingDeliveries: 0,
    failedDeliveries: 0,
    deadDeliveries: 0,
    pendingDigests: 0,
    unprocessedReleaseEvents: 0,
    deadLetters: 0,
    activeLocks: 0,
    ...overrides,
  });

  it('summarizeAutomationStatus: idle без запусков, ok при свежих успехах, degraded при ошибках/DLQ/устаревании', () => {
    const idle = summarizeAutomationStatus(baseSnapshot());
    expect(idle.health).toBe('idle');
    expect(idle.staleJobs).toHaveLength(4);
    expect(idle.lastSuccessByJob.releases).toBeNull();

    const fresh = summarizeAutomationStatus(
      baseSnapshot({
        runs: [
          { job: 'releases', status: 'succeeded', started_at: '2026-12-27T11:00:00.000Z', finished_at: '2026-12-27T11:05:00.000Z', processed: 3, failed_count: 0, dead_count: 0 },
          { job: 'deliveries', status: 'succeeded', started_at: '2026-12-27T11:10:00.000Z', finished_at: '2026-12-27T11:11:00.000Z', processed: 1, failed_count: 0, dead_count: 0 },
          { job: 'digests', status: 'succeeded', started_at: '2026-12-27T11:20:00.000Z', finished_at: '2026-12-27T11:21:00.000Z', processed: 0, failed_count: 0, dead_count: 0 },
          { job: 'cleanup', status: 'succeeded', started_at: '2026-12-27T11:30:00.000Z', finished_at: '2026-12-27T11:31:00.000Z', processed: 2, failed_count: 0, dead_count: 0 },
        ],
      }),
    );
    expect(fresh.health).toBe('ok');
    expect(fresh.staleJobs).toEqual([]);
    expect(fresh.lastSuccessByJob.releases).toMatchObject({ job: 'releases', processed: 3, ok: true });

    const degraded = summarizeAutomationStatus(
      baseSnapshot({
        runs: [{ job: 'releases', status: 'failed', started_at: '2026-12-27T11:00:00.000Z', finished_at: '2026-12-27T11:05:00.000Z', processed: 3, failed_count: 2, dead_count: 0 }],
        deadDeliveries: 1,
        deadLetters: 2,
      }),
    );
    expect(degraded.health).toBe('degraded');
    expect(degraded.counters).toMatchObject({ deadDeliveries: 1, deadLetters: 2 });
    expect(degraded.staleJobs).toHaveLength(4);

    // Старый успех (более 24 часов) → задание попадает в staleJobs.
    const stale = summarizeAutomationStatus(
      baseSnapshot({
        runs: [{ job: 'releases', status: 'succeeded', started_at: '2026-12-25T10:00:00.000Z', finished_at: '2026-12-25T10:05:00.000Z', processed: 1, failed_count: 0, dead_count: 0 }],
      }),
      { staleAfterHours: 24 },
    );
    expect(stale.staleJobs).toContain('releases');
  });

  it('verifyCronSecret: fail-closed без секрета, 401 на неверный, принимает x-cron-secret и Bearer', () => {
    const req = (headers: Record<string, string> = {}) => new Request('http://localhost/api/cron/releases', { method: 'POST', headers });
    const env = { AUTOMATION_CRON_SECRET: 'test-cron-secret-value' };
    expect(verifyCronSecret(req(), {})).toBe('missing_config');
    expect(verifyCronSecret(req(), { AUTOMATION_CRON_SECRET: '   ' })).toBe('missing_config');
    expect(verifyCronSecret(req({ 'x-cron-secret': 'test-cron-secret-value' }), env)).toBe('ok');
    expect(verifyCronSecret(req({ authorization: 'Bearer test-cron-secret-value' }), env)).toBe('ok');
    expect(verifyCronSecret(req({ authorization: 'bearer test-cron-secret-value' }), env)).toBe('ok');
    expect(verifyCronSecret(req({ 'x-cron-secret': 'wrong' }), env)).toBe('unauthorized');
    expect(verifyCronSecret(req({ authorization: 'Bearer wrong' }), env)).toBe('unauthorized');
    expect(verifyCronSecret(req(), env)).toBe('unauthorized');
  });
});

describe('C migration contract: безопасность RLS, definer-функции и защита от дублей', () => {
  const sql = readFileSync(join(process.cwd(), 'supabase', 'migrations', '20261227030000_notifications_automation.sql'), 'utf8');

  it('создаёт все таблицы направления C с включённым RLS', () => {
    const tables = [
      'notification_preferences',
      'user_notification_settings',
      'notifications',
      'push_subscriptions',
      'notification_digests',
      'notification_deliveries',
      'release_events',
      'automation_runs',
      'automation_locks',
      'automation_checkpoints',
      'automation_dead_letters',
    ];
    for (const table of tables) {
      expect(sql).toMatch(new RegExp(`create table if not exists public\\.${table}\\b`, 'i'));
      expect(sql).toMatch(new RegExp(`alter table public\\.${table} enable row level security`, 'i'));
    }
    expect(sql).not.toMatch(/disable\s+row\s+level\s+security/i);
  });

  it('уведомления нельзя вставить/подменить чужому пользователю через API', () => {
    // Нет insert-политики на notifications: вставка только через security definer notifications_ingest.
    expect(sql).not.toMatch(/create\s+policy\s+\w+\s+on\s+public\.notifications\s+for\s+insert/i);
    expect(sql).toMatch(/create policy notifications_own_select on public\.notifications[\s\S]*?auth\.uid\(\) = user_id/i);
    expect(sql).toMatch(/create policy notifications_own_update on public\.notifications[\s\S]*?auth\.uid\(\) = user_id/i);
    expect(sql).toMatch(/create policy notifications_own_delete on public\.notifications[\s\S]*?auth\.uid\(\) = user_id/i);
    // push_subscriptions: только select/delete своих записей, регистрация — через RPC.
    expect(sql).toMatch(/create policy push_subscriptions_own_select on public\.push_subscriptions/i);
    expect(sql).toMatch(/create policy push_subscriptions_own_delete on public\.push_subscriptions/i);
    expect(sql).not.toMatch(/create\s+policy\s+\w+\s+on\s+public\.push_subscriptions\s+for\s+(insert|update)/i);
  });

  it('definer-функции закрепляют search_path, а служебные RPC доступны только service_role', () => {
    for (const fn of ['push_subscription_register', 'notifications_ingest', 'notifications_cancel_stale', 'automation_try_lock', 'automation_unlock', 'automation_claim_deliveries']) {
      expect(sql).toMatch(new RegExp(`create or replace function public\\.${fn}\\b`, 'i'));
    }
    const definerBlocks = sql.match(/security definer[\s\S]{0,120}?set search_path/g) ?? [];
    expect(definerBlocks.length).toBeGreaterThanOrEqual(6);
    expect(sql).toMatch(/revoke all on function public\.notifications_ingest[^;]*from public, anon, authenticated;/i);
    expect(sql).toMatch(/grant execute on function public\.notifications_ingest[^;]*to service_role;/i);
    expect(sql).toMatch(/revoke all on function public\.automation_claim_deliveries[^;]*from public, anon, authenticated;/i);
    expect(sql).toMatch(/grant execute on function public\.push_subscription_register[^;]*to authenticated;/i);
    expect(sql).not.toMatch(/grant execute on function public\.notifications_ingest[^;]*to (anon|authenticated)/i);
  });

  it('триггеры соцсобытий: follows, review_reactions, reviews, club_posts', () => {
    expect(sql).toMatch(/create trigger notifications_follows_ai after insert on public\.follows/i);
    expect(sql).toMatch(/create trigger notifications_follows_au after update on public\.follows/i);
    expect(sql).toMatch(/create trigger notifications_reactions_ai after insert on public\.review_reactions/i);
    expect(sql).toMatch(/create trigger notifications_reviews_ai after insert on public\.reviews/i);
    expect(sql).toMatch(/create trigger notifications_club_posts_ai after insert on public\.club_posts/i);
  });

  it('дедупликация, отмена устаревших, блокировки и DLQ; нет опасных DDL-команд', () => {
    expect(sql).toMatch(/unique\s*\(user_id, dedupe_key\)/i);
    expect(sql).toMatch(/dedupe_key/);
    expect(sql).toMatch(/notifications_cancel_stale/);
    expect(sql).toMatch(/to_regclass\('public\.user_blocks'\)/);
    expect(sql).toMatch(/automation_dead_letters/);
    expect(sql).toMatch(/push_subscription_register/);
    expect(sql).toMatch(/too many subscriptions/);
    expect(sql).not.toMatch(/drop\s+owned/i);
    expect(sql).not.toMatch(/\breassign\b/i);
    expect(sql).not.toMatch(/drop\s+(table|function|policy|trigger)[^;]*cascade/i);
  });
});
