/**
 * Направление C: браузерные помощники Web Push.
 * Разрешение на уведомления запрашивается ТОЛЬКО из обработчика действия
 * пользователя (кнопка), никогда автоматически при загрузке страницы.
 */

export type PushSupportState = 'supported' | 'unsupported' | 'insecure';

export interface BrowserPushSubscriptionPayload {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  deviceLabel?: string;
}

/** Доступность Web Push в текущем браузере. */
export function pushSupport(): PushSupportState {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'unsupported';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (!window.isSecureContext) return 'insecure';
  return 'supported';
}

/** Текущее разрешение браузера (без запроса). */
export function pushPermission(): NotificationPermission | 'unsupported' {
  if (pushSupport() !== 'supported') return 'unsupported';
  return Notification.permission;
}

/** VAPID public key (base64url) → байты для applicationServerKey. */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

/** Запрос разрешения — строго по клику пользователя. */
export async function requestPushPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (pushSupport() !== 'supported') return 'unsupported';
  if (Notification.permission === 'granted' || Notification.permission === 'denied') return Notification.permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

async function getRegistration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (existing) return existing;
  return navigator.serviceWorker.register('/sw.js');
}

async function waitForActiveRegistration(): Promise<ServiceWorkerRegistration> {
  const reg = await getRegistration();
  if (reg.active) return reg;
  await new Promise<void>((resolve) => {
    const pending = reg.installing ?? reg.waiting;
    if (!pending) {
      resolve();
      return;
    }
    const onChange = () => {
      if (pending.state === 'activated') {
        pending.removeEventListener('statechange', onChange);
        resolve();
      }
    };
    pending.addEventListener('statechange', onChange);
  });
  return reg;
}

function subscriptionToPayload(sub: PushSubscription): BrowserPushSubscriptionPayload | null {
  const json = typeof sub.toJSON === 'function' ? sub.toJSON() : null;
  const endpoint = json?.endpoint ?? sub.endpoint;
  const p256dh = json?.keys?.p256dh ?? '';
  const auth = json?.keys?.auth ?? '';
  if (!endpoint || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth } };
}

/** Текущая подписка этого браузера (если уже оформлена), без запроса разрешений. */
export async function getBrowserPushSubscription(): Promise<BrowserPushSubscriptionPayload | null> {
  if (pushSupport() !== 'supported') return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg) return null;
    const sub = await reg.pushManager.getSubscription();
    return sub ? subscriptionToPayload(sub) : null;
  } catch {
    return null;
  }
}

/**
 * Подписка текущего браузера: регистрирует SW, использует существующую
 * подписку или создаёт новую с переданным VAPID-ключом. Вызывать после
 * успешного requestPushPermission() из действия пользователя.
 */
export async function subscribeBrowserToPush(publicKey: string, deviceLabel?: string): Promise<BrowserPushSubscriptionPayload> {
  if (pushSupport() !== 'supported') throw new Error('push_unsupported');
  if (!publicKey || publicKey.length < 20) throw new Error('vapid_unavailable');
  const reg = await waitForActiveRegistration();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }
  const payload = subscriptionToPayload(sub);
  if (!payload) throw new Error('push_subscription_invalid');
  return deviceLabel ? { ...payload, deviceLabel } : payload;
}

/** Отписка текущего браузера; возвращает endpoint отписанной подписки (или null). */
export async function unsubscribeBrowserPush(): Promise<string | null> {
  if (pushSupport() !== 'supported') return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (!sub) return null;
    const endpoint = sub.endpoint;
    await sub.unsubscribe();
    return endpoint;
  } catch {
    return null;
  }
}

/** Человекочитаемая метка устройства для списка подписок (без персональных данных). */
export function defaultDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Устройство';
  const ua = navigator.userAgent;
  const browser = /YaBrowser/i.test(ua)
    ? 'Yandex'
    : /Edg/i.test(ua)
      ? 'Edge'
      : /OPR/i.test(ua)
        ? 'Opera'
        : /Firefox/i.test(ua)
          ? 'Firefox'
          : /Chrome/i.test(ua)
            ? 'Chrome'
            : /Safari/i.test(ua)
              ? 'Safari'
              : 'Браузер';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : '';
  return [browser, os].filter(Boolean).join(' · ').slice(0, 60) || 'Устройство';
}
