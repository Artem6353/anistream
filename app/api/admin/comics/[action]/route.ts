import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase/server';
import {
  COMICS_ADMIN_HEADERS,
  checkMutationOrigin,
  isFormContentType,
  loginPath,
  mapRpcError,
  readFormFields,
  requestBaseUrl,
  safeAdminPath,
  wantsJson,
} from '@/lib/comics/admin';
import { buildActionPlan, isAdminAction } from '@/lib/comics/admin-actions';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function json(status: number, body: unknown): NextResponse {
  return NextResponse.json(body, { status, headers: COMICS_ADMIN_HEADERS });
}

function redirect303(location: string, request: Request, extraHeaders: Record<string, string> = {}): NextResponse {
  /* База — публичный origin из Host/X-Forwarded-Host, а не request.url (next start -p даёт localhost):
     303 на другой origin браузер блокирует по CSP form-action 'self'. */
  const url = new URL(location, requestBaseUrl(request));
  return NextResponse.redirect(url, { status: 303, headers: { ...COMICS_ADMIN_HEADERS, ...extraHeaders } });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** Безопасная страница ошибки: код + наше пояснение + DETAIL (текстом, не HTML). */
function htmlError(
  status: number,
  code: string,
  message: string,
  detail: string | null,
  backHref: string,
): NextResponse {
  const href = safeAdminPath(backHref);
  const html = `<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Действие не выполнено · Comics</title></head>
<body style="font-family:system-ui,sans-serif;background:#0f1115;color:#e7e9ee;margin:0;padding:32px 16px">
<main style="max-width:640px;margin:0 auto;background:#171a21;border:1px solid #2a2f3a;border-radius:12px;padding:20px">
<h1 style="margin:0 0 8px;font-size:20px">Действие не выполнено</h1>
<p style="margin:0 0 12px">${escapeHtml(message)}</p>
<p style="margin:0 0 4px;font-size:13px;color:#9aa3b2">Код: <code>${escapeHtml(code)}</code></p>
${detail ? `<p style="margin:0 0 4px;font-size:13px;color:#9aa3b2">Подробности: <code>${escapeHtml(detail)}</code></p>` : ''}
<p style="margin:16px 0 0"><a style="color:#7fb4ff" href="${escapeHtml(href)}">← Вернуться</a></p>
</main>
</body>
</html>`;
  return new NextResponse(html, {
    status,
    headers: { ...COMICS_ADMIN_HEADERS, 'Content-Type': 'text/html; charset=utf-8' },
  });
}

/**
 * POST /api/admin/comics/<action> — одно действие формы (spec 8.3).
 *
 * Порядок: сессия Supabase Auth по cookie → Origin/Sec-Fetch-Site →
 * Content-Type формы → валидация полей → RPC с JWT пользователя.
 * Ответ: PRG 303 на карточку с flash (обычные формы) либо JSON
 * (x-comics-json: 1 / Accept: application/json). Все ответы — private, no-store.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ action: string }> },
): Promise<NextResponse> {
  const { action } = await context.params;
  const jsonMode = wantsJson(request);
  const backHref = '/admin/comics';

  /* 1. Сессия: только cookie-сессия Supabase Auth, getUser() на каждом запросе. */
  let supabase = null;
  try {
    supabase = await createServerSupabase();
  } catch {
    supabase = null;
  }
  if (!supabase) {
    return jsonMode ? json(401, { ok: false, error: 'AUTH_REQUIRED' }) : redirect303(loginPath(backHref), request);
  }
  let user = null;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (!error) user = data.user ?? null;
  } catch {
    user = null;
  }
  if (!user) {
    return jsonMode
      ? json(401, { ok: false, error: 'AUTH_REQUIRED', message: 'Нужна активная сессия администратора.' })
      : redirect303(loginPath(backHref), request);
  }

  /* 2. CSRF/Origin + Content-Type формы. */
  if (!checkMutationOrigin(request)) {
    return jsonMode
      ? json(403, { ok: false, error: 'ORIGIN_FORBIDDEN' })
      : htmlError(403, 'ORIGIN_FORBIDDEN', 'Запрос с другого источника отклонён.', null, backHref);
  }
  if (!isFormContentType(request)) {
    return jsonMode
      ? json(415, { ok: false, error: 'UNSUPPORTED_MEDIA_TYPE' })
      : htmlError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Ожидается отправка формы.', null, backHref);
  }
  if (!isAdminAction(action)) {
    return jsonMode
      ? json(404, { ok: false, error: 'UNKNOWN_ACTION' })
      : htmlError(404, 'UNKNOWN_ACTION', 'Действие не найдено.', null, backHref);
  }

  let form: Record<string, string>;
  try {
    form = await readFormFields(request);
  } catch {
    return jsonMode
      ? json(400, { ok: false, error: 'INVALID_FORM' })
      : htmlError(400, 'INVALID_FORM', 'Не удалось прочитать форму.', null, backHref);
  }

  /* 3. Валидация формы до RPC. */
  const planned = buildActionPlan(action, form);
  if (!planned.ok) {
    return jsonMode
      ? json(422, { ok: false, error: 'INVALID_FORM', detail: planned.detail })
      : htmlError(422, 'INVALID_FORM', 'Проверьте заполнение формы.', planned.detail, backHref);
  }
  const { plan } = planned;

  /* 4. RPC с JWT пользователя из cookie-сессии (service_role не используется). */
  let data: unknown = null;
  let rpcError: { code?: string | null; message?: string | null; details?: string | null } | null = null;
  try {
    const res = await supabase.rpc(plan.rpc, plan.args);
    data = res.data ?? null;
    rpcError = res.error ?? null;
  } catch (e) {
    rpcError = { code: null, message: e instanceof Error ? e.message : String(e) };
  }
  if (rpcError) {
    const mapped = mapRpcError(rpcError);
    if (jsonMode) {
      return json(mapped.status, {
        ok: false,
        error: mapped.code,
        message: mapped.message,
        detail: mapped.detail,
      });
    }
    return htmlError(mapped.status, mapped.code, mapped.message, mapped.detail, plan.redirect);
  }

  /* 5. Успех: JSON или PRG 303 на карточку с flash в query. */
  if (jsonMode) return json(200, { ok: true, action, result: data });
  const target = new URL(plan.redirect, requestBaseUrl(request));
  target.searchParams.set('flash', 'ok');
  target.searchParams.set('action', action);
  return NextResponse.redirect(target, { status: 303, headers: COMICS_ADMIN_HEADERS });
}