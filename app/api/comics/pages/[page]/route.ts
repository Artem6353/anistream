import { NextResponse } from 'next/server';
import { isUuid } from '@/lib/comics/query';

/**
 * Выдача страницы hosted-главы (GB-16): /api/comics/pages/<UUID страницы>.
 *
 * Файлы страниц лежат в приватном Storage bucket comic-pages; storage_path
 * никогда не покидает сервер. Маршрут работает только как «выдача по факту
 * видимости» и падает закрыто (fail-closed):
 *
 *   1. нет env (URL Supabase + service-ключ)      → 503 reader_not_configured;
 *   2. id не UUID                                 → 404 page_not_found;
 *   3. страница не видна в comic_public_chapter_pages
 *      (гейты работы/главы/языка/источника/прав)  → 404 page_not_found;
 *   4. storage_path отсутствует/некорректен или
 *      Storage не выдал signed URL               → 502 reader_storage_failed;
 *   5. иначе                                      → 307 на короткоживущую
 *      signed-ссылку (Cache-Control: no-store).
 *
 * Проверка видимости идёт по owner-rights представлению тем же service-ключом:
 * анонимный ключ клиенту здесь не нужен, а обычные роли к базовым таблицам
 * доступа не имеют. Никакого проксирования произвольных URL: цель редиректа
 * строится ТОЛЬКО из storage_path строки comic_chapter_pages после проверки
 * видимости и должна начинаться с <SUPABASE_URL>/storage/v1/.
 */

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** Время жизни signed-ссылки: страница читается сразу после редиректа. */
const SIGNED_URL_TTL_SECONDS = 120;
const REQUEST_TIMEOUT_MS = 6000;
const BUCKET = 'comic-pages';
const STORAGE_PATH_RE = /^comics\/[a-z0-9][a-z0-9/_-]*\.(?:webp|avif|jpeg|jpg|png)$/;

type ReaderEnv = { url: string; key: string };

function readReaderEnv(): ReaderEnv | null {
  const url = (process.env['NEXT_PUBLIC_SUPABASE_URL'] ?? '').trim().replace(/\/+$/, '');
  const key =
    (process.env['SUPABASE_SERVICE_KEY'] ?? '').trim() || (process.env['SUPABASE_SERVICE_ROLE_KEY'] ?? '').trim();
  if (!/^https?:\/\//i.test(url) || !key) return null;
  return { url, key };
}

function fail(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

function authHeaders(key: string): Record<string, string> {
  return { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' };
}

async function restRows(env: ReaderEnv, query: string): Promise<unknown[] | null> {
  try {
    const res = await fetch(`${env.url}/rest/v1/${query}`, {
      headers: authHeaders(env.key),
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function readStoragePath(rows: unknown[]): string | null {
  const row = rows[0];
  if (typeof row !== 'object' || row === null) return null;
  const path = (row as Record<string, unknown>)['storage_path'];
  if (typeof path !== 'string' || path.length > 400 || !STORAGE_PATH_RE.test(path)) return null;
  return path;
}

function encodeStoragePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function createSignedUrl(env: ReaderEnv, storagePath: string): Promise<string | null> {
  try {
    const res = await fetch(`${env.url}/storage/v1/object/sign/${BUCKET}/${encodeStoragePath(storagePath)}`, {
      method: 'POST',
      headers: { ...authHeaders(env.key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: SIGNED_URL_TTL_SECONDS }),
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const raw =
      typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['signedURL'] : undefined;
    if (typeof raw !== 'string' || !raw) return null;
    const absolute = raw.startsWith('/') ? `${env.url}/storage/v1${raw}` : raw;
    /* Только собственный Storage: чужой или относительный адрес — ошибка выдачи. */
    if (!absolute.startsWith(`${env.url}/storage/v1/`)) return null;
    return absolute;
  } catch {
    return null;
  }
}

export async function GET(_request: Request, ctx: { params: Promise<{ page: string }> }) {
  const { page: pageId } = await ctx.params;
  const env = readReaderEnv();
  if (!env) return fail(503, 'reader_not_configured');
  if (!isUuid(pageId)) return fail(404, 'page_not_found');

  /* 1. Страница должна быть видна публично (все гейты — в owner-rights view). */
  const visible = await restRows(env, `comic_public_chapter_pages?select=id&id=eq.${pageId}&limit=1`);
  if (visible === null) return fail(502, 'reader_lookup_failed');
  if (visible.length === 0) return fail(404, 'page_not_found');

  /* 2. storage_path читается только из закрытой базовой таблицы на сервере. */
  const stored = await restRows(env, `comic_chapter_pages?select=storage_path&id=eq.${pageId}&limit=1`);
  if (stored === null) return fail(502, 'reader_lookup_failed');
  const storagePath = stored.length ? readStoragePath(stored) : null;
  if (!storagePath) return fail(502, 'reader_storage_failed');

  /* 3. Короткоживущая signed-ссылка на приватный объект. */
  const signedUrl = await createSignedUrl(env, storagePath);
  if (!signedUrl) return fail(502, 'reader_storage_failed');

  return new NextResponse(null, {
    status: 307,
    headers: {
      Location: signedUrl,
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
