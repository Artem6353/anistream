import type { NextConfig } from 'next';

/* ТЗ5 3.4 (SuperSEO security 75→100): CSP переключён с Report-Only на enforce —
   анализатор проверяет наличие заголовка Content-Security-Policy. Политика та же,
   что собиралась в Report-Only (аудит 2026-09-28 P1-1): embed-плееры, Turnstile,
   Supabase, AniList/Shikimori/Jikan/AniSkip учтены. Дополнительно:
   - upgrade-insecure-requests — лечит смешанный контент (ТЗ5 3.8 «HTTPS включён»);
   - Sentry ingest и хост аналитики из NEXT_PUBLIC_ANALYTICS_SRC/DOMAIN (env-driven,
     чтобы Plausible/self-hosted Umami не отвалились после enforce);
   - в dev CSP остаётся Report-Only: enforce ломает webpack-HMR websocket. */
const analyticsHosts = (() => {
  const hosts = new Set<string>();
  for (const raw of [process.env.NEXT_PUBLIC_ANALYTICS_SRC, process.env.NEXT_PUBLIC_ANALYTICS_DOMAIN]) {
    if (!raw) continue;
    try {
      const u = new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`);
      hosts.add(u.hostname);
    } catch {
      /* невалидное значение env — игнорируем */
    }
  }
  return [...hosts];
})();
const analyticsScriptSrc = analyticsHosts.map((h) => `https://${h}`).join(' ');
/* S5: Метрика включает mc.yandex.ru в CSP только при установленном счётчике —
   иначе директивы остаются минимальными. */
/* Аудит 30.09 (P2-1): tag.js Метрики обращается к обоим хостам (mc.yandex.ru и
   mc.yandex.com — watch/solid-пиксели) и держит WebSocket webvisor'а (solid.ws):
   без них в connect-src/script-src браузер резал запросы CSP-ошибками в консоли. */
const metrikaSrc = process.env.NEXT_PUBLIC_METRIKA_ID ? 'https://mc.yandex.ru https://mc.yandex.com' : '';
const metrikaWsSrc = process.env.NEXT_PUBLIC_METRIKA_ID ? 'wss://mc.yandex.ru wss://mc.yandex.com' : '';
/* P4 Comics: origin'ы, разрешённые для iframe-режима permitted_embed. Тот же env
   читает страница читателя (lib/comics/embed.ts), поэтому iframe рендерится только
   если origin одновременно в allowlist и https. Парсер инлайновый (без импорта
   TS-модуля из lib): сборка без env = пустой список, iframe не показываем. */
const comicsEmbedFrameOrigins = (() => {
  const out = new Set<string>();
  for (const part of String(process.env.COMICS_EMBED_FRAME_ORIGINS ?? '').split(/[\s,]+/)) {
    const token = part.trim();
    if (!token) continue;
    try {
      const u = new URL(token);
      if (u.protocol !== 'https:' || u.username || u.password) continue;
      out.add(u.origin);
    } catch {
      /* невалидный токен — игнорируем */
    }
  }
  return [...out];
})();
const CSP_DIRECTIVES = [
  "default-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  /* Локальный HTTP e2e-стенд (Playwright Comics: next start на http://127.0.0.1):
     upgrade-insecure-requests превращает same-origin form POST в https-URL, и
     form-action 'self' его блокирует. В production (HTTPS) и обычной сборке
     директива остаётся; флаг ставится только при сборке для e2e. */
  ...(process.env.COMICS_E2E_LOCAL_HTTP === '1' ? [] : ["upgrade-insecure-requests"]),
  /* Аудит 30.09 (P1-8), документированное решение: 'unsafe-inline' в script-src
     СОХРАНЁН сознательно — App Router инжектит inline flight-скрипты
     (self.__next_f.push) в каждую страницу; nonce-based CSP требует per-request
     nonce и делает ВСЕ страницы динамическими, убивая ISR/статику (revalidate
     3600/1800, защита от ISR-storm в LIMITS.md). Hash-based CSP для flight-
     скриптов невозможен (контент уникален на запрос). Компенсирующие меры:
     JSON-LD экранируется (\u003c), OAuth — PKCE (токенов в URL нет),
     object-src 'none', frame-ancestors 'none', XFO DENY. Полный nonce-вариант
     станет возможен при переезде на PPR/dynamic-рендеринг — см. ROADMAP. */
  `script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com ${analyticsScriptSrc} ${metrikaSrc}`.trim(),
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' https: blob:",
  "worker-src 'self'",
  /* Direct-HLS CVH: hls.js тянет плейлист и сегменты через fetch, а не <video>,
     поэтому okcdn/vkuser обязаны быть в connect-src (media-src их не покрывает). */
  `connect-src 'self' https://*.supabase.co wss://*.supabase.co https://graphql.anilist.co https://shikimori.io https://shikimori.one https://api.jikan.moe https://api.aniskip.com https://challenges.cloudflare.com https://plapi.cdnvideohub.com https://*.okcdn.ru https://*.vkuser.net https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://*.ingest.de.sentry.io ${analyticsScriptSrc} ${metrikaSrc} ${metrikaWsSrc}`.trim(),
  /* баг 29.09: embed CVH реально живёт на animego.me (cdn-iframe), а не animego.org —
     без .me enforce-CSP блокировал плеер («This content is blocked»). */
  `frame-src https://kodik.info https://kodikplayer.com https://animego.org https://cdn.animego.org https://animego.me https://cdn.animego.me https://aniboom.one https://www.youtube.com https://challenges.cloudflare.com ${comicsEmbedFrameOrigins.join(' ')} ${metrikaSrc}`.trim(),
];
const CSP_VALUE = CSP_DIRECTIVES.join('; ');
const IS_PROD = process.env.NODE_ENV === 'production';

/** Заголовки ответов /admin/comics и /api/admin/comics/* (spec 8.1). */
const COMICS_ADMIN_HEADERS = [
  { key: 'Cache-Control', value: 'private, no-store' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'same-origin' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  /* Comics-админка (spec 8.2): forbidden() из next/navigation отдаёт HTTP 403
     для сессии без активной роли в comic_pipeline_actors (app/forbidden.tsx). */
  experimental: { authInterrupts: true },
  /* S1.1 (аудит 28.09): sharp используется image-прокси /img для транскода (avif/webp)
     и ресайза — нативный пакет, не бандлится webpack'ом, трекается nft в функцию Vercel. */
  serverExternalPackages: ['sharp'],
  outputFileTracingIncludes: {
    '/**': ['./lib/data/titles.json'],
    // Аудит 2026-10 (задача 4): кэш источников на 97,6 МБ больше НЕ пакуется в функции.
    // В production файловый бэкенд отключён (lib/config/providers.config.ts:
    // cache.fileBackend), поэтому файл в бандле только увеличивал деплой и холодный старт.
    // Источник правды — Supabase episode_sources/episode_source_urls, горячий кэш — Upstash.
    // Для self-hosted с PROVIDER_CACHE_FILE_BACKEND=1 верните две записи:
    //   '/api/providers/[slug]/[episode]' и '/api/availability/[slug]'
    //   со значением ['./.cache/providers-resolve-cache.json'].
    // (Блочный комментарий здесь нельзя: последовательность звёздочек в пути
    //  '/api/providers/*/*' закрывает его раньше времени и ломает синтаксис.)
  },
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 's4.anilist.co' },
      { protocol: 'https', hostname: 'shikimori.one' },
      { protocol: 'https', hostname: 'img2.shikimori.io' },
      { protocol: 'https', hostname: 'shikimori.io' },
      { protocol: 'https', hostname: 'kodikstorage.com' },
      { protocol: 'https', hostname: 'cdn.myanimelist.net' },
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          /* ТЗ5 3.4: в проде — enforce (Content-Security-Policy), в dev — Report-Only
             (HMR-websocket не проходит connect-src 'self'). */
          {
            key: IS_PROD ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only',
            value: CSP_VALUE,
          },
        ],
      },
      /* Comics-админка (spec 8.1): private/no-store, запрет framing, same-origin referrer.
         Отдельные записи, чтобы перекрыть глобальный Referrer-Policy и покрыть /api. */
      {
        source: '/admin/comics',
        headers: COMICS_ADMIN_HEADERS,
      },
      {
        source: '/admin/comics/:path*',
        headers: COMICS_ADMIN_HEADERS,
      },
      {
        source: '/api/admin/comics/:path*',
        headers: COMICS_ADMIN_HEADERS,
      },
    ];
  },
};

export default nextConfig;
