/* AniStream service worker: офлайн-оболочка и кэш постеров/расписания. */
/* Аудит 30.09: v2 — после удаления мёртвой ветки кэширования s4.anilist.co
   (браузер туда больше не ходит: все картинки через /img) и для принудительного
   обновления офлайн-оболочки у старых клиентов. */
const CACHE = 'anistream-v3';
const SHELL = ['/', '/catalog', '/genres', '/schedule', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      /* Аудит 30.09 (perf): addAll — all-or-nothing, 404 любого URL ломал установку
         SW целиком. Теперь each-элемент независимо (allSettled): оболочка кэшируется
         даже если одна из страниц временно недоступна. */
      .then((cache) => Promise.allSettled(SHELL.map((u) => cache.add(u))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  /* расписание — network-first с фолбэком в кэш */
  if (url.pathname === '/api/schedule') {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        try {
          const res = await fetch(req);
          if (res.ok) cache.put(req, res.clone());
          return res;
        } catch {
          return (await cache.match(req)) || Response.error();
        }
      }),
    );
    return;
  }

  /* статика Next и шрифты — cache-first на год (ТЗ блок 8) */
  if (url.origin === self.location.origin && url.pathname.startsWith('/_next/static/')) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const res = await fetch(req);
          if (res.ok) cache.put(req, res.clone());
          return res;
        } catch {
          return hit || Response.error();
        }
      }),
    );
    return;
  }

  /* навигация: сеть → кэш-оболочка (офлайн) */
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(async () => {
        const cached = await caches.match(req);
        return cached || (await caches.match('/'));
      }),
    );
  }
});

/* Пуш-уведомления: центр уведомлений AniNova (направление C) + совместимость с legacy-рассылкой.
   URL перехода принимается только внутренним путём этого же origin. */
function safeNotificationUrl(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return null;
  return value;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    if (event.data) data = event.data.json() || {};
  } catch {
    /* payload не JSON — покажем дефолт */
  }
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.slice(0, 160) : 'AniNova';
  const body = typeof data.body === 'string' ? data.body.slice(0, 300) : '';
  const fallbackUrl = data.kind === 'digest' || data.notificationId ? '/notifications' : '/schedule';
  const url = safeNotificationUrl(data.url) || fallbackUrl;
  const tag = typeof data.tag === 'string' && data.tag ? data.tag.slice(0, 120) : data.notificationId ? 'notification:' + data.notificationId : 'aninova-push';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/logo-icon-192.png',
      badge: '/logo-icon-192.png',
      tag,
      data: { url, tag, notificationId: typeof data.notificationId === 'string' ? data.notificationId : null, kind: data.kind || 'notification' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = safeNotificationUrl(event.notification.data && event.notification.data.url) || '/notifications';
  const target = new URL(url, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (!('focus' in client)) continue;
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin) {
            if ('navigate' in client && client.url !== target) {
              return client.navigate(target).then(() => client.focus()).catch(() => client.focus());
            }
            return client.focus();
          }
        } catch {
          /* некорректный URL клиента — пропускаем */
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});

/* Браузер перевыпустил push-подписку (например, после очистки данных push-сервиса):
   переподписываемся с тем же applicationServerKey и отправляем новый endpoint на сервер.
   Запрос идёт с cookie-сессией пользователя; при неудаче подписка восстановится при следующем
   открытии настроек уведомлений. */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        let fresh = event.newSubscription || null;
        if (!fresh && event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey) {
          fresh = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: event.oldSubscription.options.applicationServerKey,
          });
        }
        if (!fresh) return;
        const json = typeof fresh.toJSON === 'function' ? fresh.toJSON() : { endpoint: fresh.endpoint, keys: {} };
        const keys = json.keys || {};
        if (!json.endpoint || !keys.p256dh || !keys.auth) return;
        await fetch('/api/notifications/push/subscriptions', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: json.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, deviceLabel: 'Обновлено автоматически' }),
        });
      } catch {
        /* тихо игнорируем: повторим при следующем открытии настроек */
      }
    })(),
  );
});
