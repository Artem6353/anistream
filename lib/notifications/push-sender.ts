import webpush from 'web-push';
import { classifyDeliveryError, safeErrorMessage } from './retry';

/**
 * Направление C: отправка Web Push через существующие VAPID-ключи проекта
 * (VAPID_PUBLIC/VAPID_PRIVATE; ключи не генерируются и не меняются).
 */

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushSendResult {
  ok: boolean;
  disabled?: boolean;
  statusCode?: number;
  message?: string;
}

let configuredFor: string | null = null;

function ensureVapid(): boolean {
  const publicKey = (process.env.VAPID_PUBLIC ?? '').trim();
  const privateKey = (process.env.VAPID_PRIVATE ?? '').trim();
  if (!publicKey || !privateKey) return false;
  const subject = (process.env.PUSH_CONTACT ?? 'mailto:admin@example.com').trim() || 'mailto:admin@example.com';
  const stamp = publicKey + '|' + privateKey + '|' + subject;
  if (configuredFor !== stamp) {
    webpush.setVapidDetails(subject, publicKey, privateKey);
    configuredFor = stamp;
  }
  return true;
}

export type PushSender = (target: PushTarget, payload: string) => Promise<PushSendResult>;

/** Отправка одного push-сообщения. Ошибки классифицируются, но не пробрасываются. */
export const sendWebPush: PushSender = async (target, payload) => {
  if (!ensureVapid()) return { ok: false, disabled: true, message: 'vapid_not_configured' };
  try {
    const res = await webpush.sendNotification(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      payload,
      { TTL: 3600, urgency: 'normal' },
    );
    return { ok: true, statusCode: res.statusCode };
  } catch (error) {
    const e = error as { statusCode?: number; body?: string; message?: string; name?: string; code?: string };
    const rawMessage = [e.statusCode ? 'HTTP ' + e.statusCode : '', e.code ?? '', e.body || e.message || ''].filter(Boolean).join(' ');
    const statusCode = typeof e.statusCode === 'number' ? e.statusCode : 0;
    return { ok: false, statusCode, message: safeErrorMessage(rawMessage || 'push_error') };
  }
};

/** Проверка, является ли ошибка отправки «мёртвой» подпиской (404/410). */
export function isExpiredPushError(result: PushSendResult): boolean {
  if (result.ok || result.disabled) return false;
  return classifyDeliveryError({ statusCode: result.statusCode }) === 'expired';
}
