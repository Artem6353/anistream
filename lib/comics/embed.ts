/**
 * Allowlist origin'ов для iframe-режима permitted_embed.
 *
 * Права на встраивание (comic_rights.permission='embed') выдаются конкретному
 * источнику, но браузер дополнительно требует origin iframe в CSP frame-src.
 * CSP собирается из env COMICS_EMBED_FRAME_ORIGINS на этапе сборки
 * (next.config.ts), а страница читателя проверяет тот же env в рантайме:
 * iframe рендерится только если origin одновременно в allowlist и https.
 * Пустой env = iframe не показываем никогда, вместо него — панель со ссылкой.
 */

/** Разбирает список origin'ов: только https, без учётных данных и путей. */
export function parseEmbedOrigins(raw: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const part of String(raw ?? '').split(/[\s,]+/)) {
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
}

/** Разрешён ли этот https-URL как src для iframe (origin должен быть в allowlist). */
export function isAllowedEmbedUrl(rawUrl: string | null | undefined, origins: readonly string[]): boolean {
  if (!rawUrl || !origins.length) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    return origins.includes(u.origin);
  } catch {
    return false;
  }
}
