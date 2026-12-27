/** Per-IP rate-limit для API (A3.2). In-memory per instance; на serverless — приближённо. */
const BUCKETS = new Map<string, { count: number; reset: number }>();
/* Аудит 30.09 (P1-6): карта росла неограниченно (подмена XFF → бесконечные ключи) —
   периодическая чистка истёкших бакетов + жёсткая граница размера. */
const MAX_BUCKETS = 20_000;
let sinceSweep = 0;

function sweep(now: number) {
  for (const [key, b] of BUCKETS) {
    if (b.reset < now) BUCKETS.delete(key);
  }
}

export function rateLimit(key: string, limit: number, windowMs = 60_000): boolean {
  const now = Date.now();
  if (++sinceSweep >= 1024) {
    sinceSweep = 0;
    sweep(now);
  }
  const b = BUCKETS.get(key);
  if (!b || b.reset < now) {
    if (BUCKETS.size >= MAX_BUCKETS) sweep(now);
    BUCKETS.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  b.count += 1;
  return b.count <= limit;
}

export const LIMITS: { prefix: string; limit: number }[] = [
  /* Аудит 30.09 (P0-4): admin-login без лимита брутфорсился; специфичные правила
     ДО общих (find() берёт первое совпадение по startsWith). */
  { prefix: '/api/admin/login', limit: 5 },
  { prefix: '/api/admin', limit: 60 },
  { prefix: '/api/search', limit: 30 },
  { prefix: '/api/providers', limit: 60 },
  // P4 Comics: прогресс чтения (POST upsert) и публичное API комиксов.
  { prefix: '/api/comics/progress', limit: 60 },
  { prefix: '/api/comics', limit: 120 },
  // Реакции на отзывы: специфичное правило ДО общего.
  // Иначе клики по лайкам/дизлайкам упираются в общий лимит 10/мин слишком быстро.
  { prefix: '/api/social/reviews/', limit: 30 },
  { prefix: '/api/social/reviews', limit: 30 },
  // B: специфичное правило ДО общего префикса /api/reco — иначе /api/recommendations
  // (PR #95) перехватывался бы старым правилом /api/reco с лимитом 30 вместо 60.
  { prefix: '/api/recommendations', limit: 60 },
  { prefix: '/api/reco', limit: 30 },
  { prefix: '/api/availability', limit: 60 },
  // Аудит P1-2: writable и тяжёлые роуты, ранее без лимитов
  // Направление C: уведомления, push-подписки, cron и статус автоматизации.
  // Специфичные правила ДО общих (/api/notifications, /api/automation).
  { prefix: '/api/notifications/preferences', limit: 60 },
  { prefix: '/api/notifications/push', limit: 20 },
  { prefix: '/api/notifications', limit: 120 },
  { prefix: '/api/cron', limit: 30 },
  { prefix: '/api/automation', limit: 30 },
  { prefix: '/api/push', limit: 10 },
  { prefix: '/api/social/captcha', limit: 20 },
  { prefix: '/api/social/feed', limit: 30 },
  // User Platform (направление B): социалка, отзывы, лента, рекомендации, жалобы.
  { prefix: '/api/social/follow', limit: 30 },
  { prefix: '/api/social/block', limit: 20 },
  { prefix: '/api/social/graph', limit: 60 },
  { prefix: '/api/social/clubs', limit: 60 },
  { prefix: '/api/feed', limit: 60 },
  { prefix: '/api/reviews', limit: 60 },
  { prefix: '/api/reports', limit: 10 },
  { prefix: '/api/social/taste', limit: 30 },
  { prefix: '/api/report', limit: 10 },
  { prefix: '/api/dmca', limit: 10 },
  { prefix: '/api/quiz', limit: 20 },
  // User Platform (направление A): auth-эндпоинты с отдельными жёсткими лимитами
  // (специфичные правила ДО общего /api/auth), аккаунт и единая библиотека.
  { prefix: '/api/auth/login', limit: 10 },
  { prefix: '/api/auth/register', limit: 5 },
  { prefix: '/api/auth/resend', limit: 5 },
  { prefix: '/api/auth/recovery', limit: 5 },
  { prefix: '/api/auth/change-password', limit: 5 },
  { prefix: '/api/auth', limit: 20 },
  { prefix: '/api/account/delete', limit: 5 },
  { prefix: '/api/account', limit: 10 },
  { prefix: '/api/profile', limit: 30 },
  { prefix: '/api/library', limit: 120 },
  { prefix: '/api/lists', limit: 120 },
  { prefix: '/api/progress', limit: 180 },
  { prefix: '/api/users', limit: 60 },
];