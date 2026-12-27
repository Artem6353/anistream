/**
 * Направление C: валидация Web Push подписок и payload push-уведомлений.
 * Чистый модуль (без web-push) — используется API, раннером и тестами.
 */
import type { PushSubscriptionDto } from './types';
import { sanitizeNotificationLink } from './format';

/** Максимум активных Web Push-устройств на пользователя (проверяется в RPC push_subscription_register). */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

export interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel?: string | null;
}

export type PushValidationResult =
  | { ok: true; value: { endpoint: string; p256dh: string; auth: string; deviceLabel: string | null } }
  | { ok: false; error: string };

const KEY_PATTERN = /^[A-Za-z0-9_+/=-]+$/;

/** Проверка подписки из браузера: https-endpoint, base64url-ключи, метка устройства. */
export function validatePushSubscription(input: unknown): PushValidationResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Некорректная подписка' };
  const raw = input as Record<string, unknown>;
  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '';
  if (!endpoint || endpoint.length < 12 || endpoint.length > 2048) return { ok: false, error: 'Некорректный endpoint подписки' };
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, error: 'Некорректный endpoint подписки' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'Endpoint должен использовать https' };
  if (!url.hostname || url.username || url.password) return { ok: false, error: 'Некорректный endpoint подписки' };
  // Локальные адреса не являются push-сервисами браузера.
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
    return { ok: false, error: 'Некорректный endpoint подписки' };
  }

  const keysRaw = raw.keys;
  const keys = keysRaw && typeof keysRaw === 'object' && !Array.isArray(keysRaw) ? (keysRaw as Record<string, unknown>) : null;
  const p256dh = typeof keys?.p256dh === 'string' ? keys.p256dh.trim() : '';
  const auth = typeof keys?.auth === 'string' ? keys.auth.trim() : '';
  if (p256dh.length < 40 || p256dh.length > 200 || !KEY_PATTERN.test(p256dh)) return { ok: false, error: 'Некорректный ключ p256dh' };
  if (auth.length < 12 || auth.length > 100 || !KEY_PATTERN.test(auth)) return { ok: false, error: 'Некорректный ключ auth' };

  let deviceLabel: string | null = null;
  if (typeof raw.deviceLabel === 'string') {
    const label = raw.deviceLabel.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (label.length > 60) return { ok: false, error: 'Метка устройства — максимум 60 символов' };
    deviceLabel = label || null;
  }
  return { ok: true, value: { endpoint, p256dh, auth, deviceLabel } };
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  notificationId?: string;
  category?: string;
  kind?: 'notification' | 'digest';
  count?: number;
}

/** Payload для Service Worker: только безопасные внутренние URL и ограниченные тексты. */
export function buildPushPayload(input: {
  id?: string;
  title: string;
  body?: string | null;
  link?: string | null;
  category?: string;
}): PushPayload {
  const payload: PushPayload = {
    title: (input.title || 'AniNova').slice(0, 160),
    body: (input.body ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300),
    url: sanitizeNotificationLink(input.link) ?? '/notifications',
    tag: input.id ? `notification:${input.id}` : 'aninova-notification',
    kind: 'notification',
  };
  if (input.id) payload.notificationId = input.id;
  if (input.category) payload.category = input.category;
  return payload;
}

export function serializePushPayload(payload: PushPayload): string {
  return JSON.stringify(payload);
}

export interface PushSubscriptionRow {
  id: string;
  endpoint?: string;
  p256dh?: string;
  auth?: string;
  device_label?: string | null;
  user_agent?: string | null;
  created_at: string;
  last_success_at?: string | null;
  last_failure_at?: string | null;
  expired_at?: string | null;
  disabled_at?: string | null;
}

/** Публичный DTO подписки: без endpoint и ключей (они не покидают сервер). */
export function toPushSubscriptionDto(row: PushSubscriptionRow): PushSubscriptionDto {
  return {
    id: row.id,
    deviceLabel: row.device_label ?? null,
    userAgent: row.user_agent ? row.user_agent.slice(0, 160) : null,
    createdAt: row.created_at,
    lastSuccessAt: row.last_success_at ?? null,
    lastFailureAt: row.last_failure_at ?? null,
    expired: Boolean(row.expired_at),
    disabled: Boolean(row.disabled_at),
  };
}

export function pushSubscriptionsFromRows(rows: readonly PushSubscriptionRow[] | null | undefined): PushSubscriptionDto[] {
  return (rows ?? []).map(toPushSubscriptionDto);
}
