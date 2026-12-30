import { NextResponse } from 'next/server';
import { isUuid } from '@/lib/comics/query';

/**
 * Выдача страницы hosted-главы: /api/comics/pages/<UUID страницы> (spec 5.5).
 *
 * Серверный streaming-proxy вместо прежнего 307-редиректа на signed URL.
 * Signed URL не выдаются нигде; storage_path никогда не покидает сервер.
 * Порядок запроса (fail-closed):
 *
 *   1. id не UUID                                   → 404 (без обращения к БД);
 *   2. нет env (URL + anon-ключ + service-ключ)     → 503 reader_not_configured;
 *   3. anon-клиент (без cookie/service-ключа) читает
 *      comic_public_chapter_pages по id             → нет строки → 404;
 *      (гейты публикации/срока/территории/главы/источника — в теле view)
 *   4. только после попадания во view service_role
 *      читает storage_path/format/byte_size из
 *      comic_chapter_pages по тому же id            → нет строки → 404;
 *   5. fetch Storage API и стриминг тела (ReadableStream)
 *      без буферизации файла                        → 200 + no-store заголовки;
 *      объект отсутствует                           → 404;
 *      ошибка Storage                               → 502;
 *      таймаут Storage                              → 503.
 *
 * Ни кеша CDN/ISR/Next Data Cache, ни отрицательного кеша: все ответы
 * отдаются с Cache-Control: private, no-store. Никакого проксирования
 * произвольных URL: путь строится ТОЛЬКО из storage_path строки
 * comic_chapter_pages после проверки видимости во view.
 */

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const fetchCache = 'force-no-store';

const NO_STORE = 'private, no-store';
const PAGE_NO_STORE = 'private, no-store, max-age=0';
const REQUEST_TIMEOUT_MS = 6000;
const BUCKET = 'comic-pages';
const STORAGE_PATH_RE = /^comics\/[a-z0-9][a-z0-9/_-]*\.(?:webp|avif|jpeg|jpg|png)$/;

const FORMAT_MIME: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
};

type ReaderEnv = { url: string; anonKey: string; serviceKey: string };

function readEnv(key: string): string {
  return (process.env[key] ?? '').trim();
}

function readReaderEnv(): ReaderEnv | null {
  const url = readEnv('NEXT_PUBLIC_SUPABASE_URL').replace(/\/+$/, '');
  const anonKey = readEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY') || readEnv('NEXT_PUBLIC_SUPABASE_URL_ANON_KEY');
  const serviceKey = readEnv('SUPABASE_SERVICE_KEY') || readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!/^https?:\/\//i.test(url) || !anonKey || !serviceKey) return null;
  return { url, anonKey, serviceKey };
}

function fail(status: number, error: string): NextResponse {
  return NextResponse.json(
    { error },
    {
      status,
      headers: {
        'Cache-Control': NO_STORE,
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}

function authHeaders(key: string): Record<string, string> {
  return { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/json' };
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** REST-чтение строк; при ошибке/таймауте/неожиданном JSON возвращает null. */
async function restRows(env: ReaderEnv, key: string, query: string): Promise<unknown[] | null> {
  try {
    const res = await fetch(`${env.url}/rest/v1/${query}`, {
      headers: authHeaders(key),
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

function rowOf(rows: unknown[]): Record<string, unknown> | null {
  const row = rows[0];
  return typeof row === 'object' && row !== null ? (row as Record<string, unknown>) : null;
}

type StoredPage = { storagePath: string; format: string; mime: string; byteSize: number | null };

function readStoredPage(rows: unknown[]): StoredPage | null {
  const row = rowOf(rows);
  if (!row) return null;
  const path = row['storage_path'];
  const format = typeof row['format'] === 'string' ? row['format'].trim().toLowerCase() : '';
  const mime = FORMAT_MIME[format];
  const rawSize = row['byte_size'];
  const byteSize = typeof rawSize === 'number' && Number.isInteger(rawSize) && rawSize > 0 ? rawSize : null;
  if (typeof path !== 'string' || path.length > 400 || !STORAGE_PATH_RE.test(path) || !mime) return null;
  return { storagePath: path, format, mime, byteSize };
}

function encodeStoragePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export async function GET(_request: Request, ctx: { params: Promise<{ page: string }> }) {
  const { page: pageId } = await ctx.params;
  if (!isUuid(pageId)) return fail(404, 'page_not_found');

  const env = readReaderEnv();
  if (!env) return fail(503, 'reader_not_configured');

  /* 1. Видимость: публичная view читается anon-ключом без cookie и без service-ключа.
     Гейты публикации, срока права, территории, покрытия главы, published_at главы
     и условий источника применяются заново на каждом запросе. */
  const visible = await restRows(
    env,
    env.anonKey,
    `comic_public_chapter_pages?select=id&id=eq.${pageId}&limit=1`,
  );
  if (visible === null) return fail(502, 'reader_lookup_failed');
  if (visible.length === 0) return fail(404, 'page_not_found');

  /* 2. storage_path/format/byte_size — только из закрытой базовой таблицы на сервере. */
  const stored = await restRows(
    env,
    env.serviceKey,
    `comic_chapter_pages?select=storage_path,format,byte_size&id=eq.${pageId}&limit=1`,
  );
  if (stored === null) return fail(502, 'reader_lookup_failed');
  if (stored.length === 0) return fail(404, 'page_not_found');
  const page = readStoredPage(stored);
  if (!page) return fail(502, 'reader_storage_failed');

  /* 3. Скачиваем объект из приватного bucket и стримим тело без буферизации. */
  let upstream: Response;
  try {
    upstream = await fetch(`${env.url}/storage/v1/object/${BUCKET}/${encodeStoragePath(page.storagePath)}`, {
      method: 'GET',
      headers: { apikey: env.serviceKey, Authorization: `Bearer ${env.serviceKey}` },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return isTimeout(error) ? fail(503, 'reader_storage_timeout') : fail(502, 'reader_storage_failed');
  }

  if (upstream.status === 404) {
    void upstream.body?.cancel().catch(() => {});
    return fail(404, 'page_not_found');
  }
  if (!upstream.ok || !upstream.body) {
    void upstream.body?.cancel().catch(() => {});
    return fail(502, 'reader_storage_failed');
  }

  const lengthHeader = upstream.headers.get('content-length');
  const streamedLength =
    lengthHeader && /^\d+$/.test(lengthHeader) && Number(lengthHeader) > 0 ? lengthHeader : null;
  const headers = new Headers({
    'Content-Type': page.mime,
    'Cache-Control': PAGE_NO_STORE,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
  });
  if (page.byteSize !== null) headers.set('Content-Length', String(page.byteSize));
  else if (streamedLength) headers.set('Content-Length', streamedLength);

  return new NextResponse(upstream.body, { status: 200, headers });
}
