import { NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { isUuid } from '@/lib/comics/query';
import { probeImage, sha256Hex } from '@/lib/comics/image-probe';

/**
 * Доверенный верификатор контента: POST /api/comics/pipeline/verify-content
 * (spec 6.2 / 7.4).
 *
 * Аутентификация — только JWT оператора (Authorization: Bearer <token>),
 * проверяется через Supabase Auth (auth.getUser(token)); uid берётся только
 * из проверенного ответа. Тело — ровно { "verification_id": uuid } (≤ 4 КБ,
 * лишние ключи → 400 INVALID_ARGUMENT). Клиент не выбирает файлы, пути,
 * ожидания: снимок expected читается из БД внутренней функцией
 * comics_internal.comic_verifier_fetch через service_role-клиент, который
 * создаётся только внутри этого route и никогда не отдаётся клиенту.
 *
 * Последовательность: fetch снимка → для каждой страницы скачать объект из
 * приватного bucket comic-pages (service_role), измерить фактические байты
 * (SHA-256, размер, MIME по сигнатуре, width/height) → confirm (БД сама
 * сравнивает с expected и регистрирует либо фиксирует rejected) либо reject
 * (CONTENT_MISSING / CONTENT_UNSUPPORTED) при обнаруженном отказе.
 * Внутренние сбои до confirm/reject → 502/503, верификация остаётся pending.
 */

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const fetchCache = 'force-no-store';

const NO_STORE = 'private, no-store';
const BODY_LIMIT = 4096;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const BUCKET = 'comic-pages';
const STORAGE_PATH_RE = /^comics\/[a-z0-9][a-z0-9/_-]*\.(?:webp|avif|jpeg|jpg|png)$/;

const FORMAT_MIME: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
};

type VerifierEnv = { url: string; anonKey: string; serviceKey: string };
type RpcError = { code?: string; message?: string; details?: string | null } | null;

type ExpectedPage = {
  page_number: number;
  storage_path: string;
  sha256: string;
  width: number;
  height: number;
  format: string;
  byte_size: number;
};

type Snapshot = {
  verification_id: string;
  chapter_id: string;
  request_key: string;
  pages: ExpectedPage[];
};

type VerifiedPage = {
  page_number: number;
  sha256: string;
  byte_size: number;
  mime_sig: string;
  width: number;
  height: number;
};

function readEnv(key: string): string {
  return (process.env[key] ?? '').trim();
}

function readVerifierEnv(): VerifierEnv | null {
  const url = readEnv('NEXT_PUBLIC_SUPABASE_URL').replace(/\/+$/, '');
  const anonKey = readEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY') || readEnv('NEXT_PUBLIC_SUPABASE_URL_ANON_KEY');
  const serviceKey = readEnv('SUPABASE_SERVICE_KEY') || readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!/^https?:\/\//i.test(url) || !anonKey || !serviceKey) return null;
  return { url, anonKey, serviceKey };
}

function json(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': NO_STORE, 'X-Content-Type-Options': 'nosniff' },
  });
}

function clientOptions() {
  return { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
}

/** Ошибка RPC (4.2) → HTTP-статус с кодом сообщения (spec 7.4). */
function rpcFailure(err: NonNullable<RpcError>): NextResponse {
  const code = err.message || 'RPC_FAILED';
  const detail = typeof err.details === 'string' && err.details.length > 0 ? err.details : undefined;
  const payload: Record<string, unknown> = detail ? { error: code, detail } : { error: code };
  switch (err.code) {
    case '42501':
      return json(403, payload);
    case '55000':
    case '23505':
      return json(409, payload);
    case 'P0002':
      return json(404, payload);
    case '22023':
      return json(400, payload);
    default:
      return json(502, { error: 'verifier_rpc_failed' });
  }
}

function encodeStoragePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

type DownloadResult =
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'missing' }
  | { kind: 'timeout' }
  | { kind: 'failed' };

async function downloadPage(env: VerifierEnv, storagePath: string): Promise<DownloadResult> {
  let res: Response;
  try {
    res = await fetch(`${env.url}/storage/v1/object/${BUCKET}/${encodeStoragePath(storagePath)}`, {
      method: 'GET',
      headers: { apikey: env.serviceKey, Authorization: `Bearer ${env.serviceKey}` },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    return { kind: isTimeout(error) ? 'timeout' : 'failed' };
  }
  if (!res.ok) {
    /* Storage сообщает об отсутствии объекта статусом 404 или телом { statusCode: "404", error: "not_found" }. */
    let missing = res.status === 404;
    if (!missing) {
      try {
        const body = (await res.json()) as Record<string, unknown> | null;
        const status = body ? String(body['statusCode'] ?? '') : '';
        missing = status === '404' || body?.['error'] === 'not_found';
      } catch {
        missing = false;
      }
    }
    return { kind: missing ? 'missing' : 'failed' };
  }
  try {
    const buf = await res.arrayBuffer();
    return { kind: 'ok', bytes: new Uint8Array(buf) };
  } catch (error) {
    return { kind: isTimeout(error) ? 'timeout' : 'failed' };
  }
}

function readExpectedPages(snapshot: unknown): ExpectedPage[] | null {
  if (typeof snapshot !== 'object' || snapshot === null) return null;
  const s = snapshot as Record<string, unknown>;
  if (!Array.isArray(s['pages']) || s['pages'].length === 0) return null;
  const pages: ExpectedPage[] = [];
  for (const raw of s['pages']) {
    if (typeof raw !== 'object' || raw === null) return null;
    const p = raw as Record<string, unknown>;
    const format = typeof p['format'] === 'string' ? p['format'].toLowerCase() : '';
    if (
      typeof p['page_number'] !== 'number' ||
      typeof p['storage_path'] !== 'string' ||
      !STORAGE_PATH_RE.test(p['storage_path']) ||
      typeof p['sha256'] !== 'string' ||
      typeof p['width'] !== 'number' ||
      typeof p['height'] !== 'number' ||
      typeof p['byte_size'] !== 'number' ||
      !FORMAT_MIME[format]
    ) {
      return null;
    }
    pages.push(p as unknown as ExpectedPage);
  }
  return pages;
}

type ConfirmResult = {
  status: string;
  code?: string;
  verification_id?: string;
  chapter_id?: string;
  page_count?: number;
  mismatches?: number;
};

function confirmResponse(result: ConfirmResult, snapshot: Snapshot): NextResponse {
  const body: Record<string, unknown> = {
    status: result.status,
    verification_id: result.verification_id ?? snapshot.verification_id,
    chapter_id: result.chapter_id ?? snapshot.chapter_id,
  };
  if (typeof result.code === 'string') body['code'] = result.code;
  if (typeof result.page_count === 'number') body['page_count'] = result.page_count;
  if (typeof result.mismatches === 'number') body['mismatches'] = result.mismatches;
  return json(200, body);
}

async function rejectVerification(
  service: SupabaseClient,
  snapshot: Snapshot,
  actorUid: string,
  code: 'CONTENT_MISSING' | 'CONTENT_UNSUPPORTED',
  details: Record<string, unknown>,
  requestKey: string,
): Promise<NextResponse> {
  const { data, error } = await service
    .schema('comics_internal')
    .rpc('comic_reject_content_verification', {
      p_verification_id: snapshot.verification_id,
      p_actor_uid: actorUid,
      p_code: code,
      p_details: details,
      p_request_key: requestKey,
    });
  if (error) return rpcFailure(error);
  const result = (data ?? {}) as Record<string, unknown>;
  return json(200, {
    status: 'rejected',
    code: typeof result['code'] === 'string' ? result['code'] : code,
    verification_id: snapshot.verification_id,
    chapter_id: snapshot.chapter_id,
  });
}

export async function POST(request: Request) {
  /* 1. JWT оператора. */
  const authHeader = request.headers.get('authorization') ?? '';
  const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const token = bearer ? bearer[1] : '';
  if (!token) return json(401, { error: 'AUTH_REQUIRED' });

  /* 2. Тело: JSON ≤ 4 КБ, ровно один ключ verification_id. */
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > BODY_LIMIT) {
    return json(400, { error: 'INVALID_ARGUMENT', detail: 'body_too_large' });
  }
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return json(400, { error: 'INVALID_ARGUMENT', detail: 'body' });
  }
  if (new TextEncoder().encode(raw).byteLength > BODY_LIMIT) {
    return json(400, { error: 'INVALID_ARGUMENT', detail: 'body_too_large' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json(400, { error: 'INVALID_ARGUMENT', detail: 'json' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return json(400, { error: 'INVALID_ARGUMENT', detail: 'body' });
  }
  const keys = Object.keys(parsed as Record<string, unknown>);
  const verificationId = (parsed as Record<string, unknown>)['verification_id'];
  if (keys.length !== 1 || keys[0] !== 'verification_id' || typeof verificationId !== 'string' || !isUuid(verificationId)) {
    return json(400, { error: 'INVALID_ARGUMENT', detail: 'verification_id' });
  }

  const env = readVerifierEnv();
  if (!env) return json(503, { error: 'verifier_not_configured' });

  /* 3. Проверка токена в Supabase Auth; uid — только из проверенного ответа. */
  let actorUid: string;
  try {
    const auth = createClient(env.url, env.anonKey, clientOptions());
    const { data, error } = await auth.auth.getUser(token);
    if (error || !data?.user?.id || !isUuid(data.user.id)) return json(401, { error: 'AUTH_REQUIRED' });
    actorUid = data.user.id;
  } catch {
    return json(503, { error: 'verifier_auth_unavailable' });
  }

  const service = createClient(env.url, env.serviceKey, clientOptions());

  /* 4. Снимок expected из БД (единственный источник путей, хэшей и размеров). */
  let snapshotRaw: unknown;
  try {
    const { data, error } = await service.schema('comics_internal').rpc('comic_verifier_fetch', {
      p_verification_id: verificationId,
      p_actor_uid: actorUid,
    });
    if (error) return rpcFailure(error);
    snapshotRaw = data;
  } catch {
    return json(502, { error: 'verifier_lookup_failed' });
  }
  const pages = readExpectedPages(snapshotRaw);
  const snapObj = snapshotRaw as Record<string, unknown> | null;
  if (
    !pages ||
    !snapObj ||
    typeof snapObj['verification_id'] !== 'string' ||
    typeof snapObj['chapter_id'] !== 'string'
  ) {
    return json(502, { error: 'verifier_snapshot_invalid' });
  }
  const snapshot: Snapshot = {
    verification_id: snapObj['verification_id'],
    chapter_id: snapObj['chapter_id'],
    request_key: typeof snapObj['request_key'] === 'string' ? snapObj['request_key'] : '',
    pages,
  };

  /* 5. Скачивание и измерение фактических байтов. */
  const verified: VerifiedPage[] = [];
  for (const page of pages) {
    const dl = await downloadPage(env, page.storage_path);
    if (dl.kind === 'missing') {
      return rejectVerification(service, snapshot, actorUid, 'CONTENT_MISSING', { page_number: page.page_number }, crypto.randomUUID());
    }
    if (dl.kind === 'timeout') return json(503, { error: 'verifier_storage_timeout' });
    if (dl.kind === 'failed') return json(502, { error: 'verifier_storage_failed' });
    if (dl.bytes.byteLength === 0) {
      return rejectVerification(service, snapshot, actorUid, 'CONTENT_MISSING', { page_number: page.page_number }, crypto.randomUUID());
    }
    const probe = probeImage(dl.bytes);
    if (!probe) {
      return rejectVerification(service, snapshot, actorUid, 'CONTENT_UNSUPPORTED', { page_number: page.page_number }, crypto.randomUUID());
    }
    verified.push({
      page_number: page.page_number,
      sha256: sha256Hex(dl.bytes),
      byte_size: dl.bytes.byteLength,
      mime_sig: probe.mime,
      width: probe.width,
      height: probe.height,
    });
  }

  /* 6. Confirm: БД сама сверяет с expected и либо регистрирует страницы, либо фиксирует rejected. */
  try {
    const { data, error } = await service.schema('comics_internal').rpc('comic_confirm_content', {
      p_verification_id: snapshot.verification_id,
      p_actor_uid: actorUid,
      p_verified: { pages: verified },
      p_request_key: crypto.randomUUID(),
    });
    if (error) return rpcFailure(error);
    if (typeof data !== 'object' || data === null) return json(502, { error: 'verifier_confirm_failed' });
    return confirmResponse(data as ConfirmResult, snapshot);
  } catch {
    return json(502, { error: 'verifier_confirm_failed' });
  }
}
