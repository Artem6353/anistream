import type { User } from '@supabase/supabase-js';

/**
 * Общие серверные хелперы админки Comics (spec 8.1/8.3).
 * Ничего не кешируется между запросами: сессия проверяется в каждом page/route.
 */

/** Заголовки всех ответов /admin/comics и /api/admin/comics/* (spec 8.1). */
export const COMICS_ADMIN_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

export const PIPELINE_ROLES = ['operator', 'rights_reviewer', 'publisher'] as const;
export type PipelineRole = (typeof PIPELINE_ROLES)[number];

export const ROLE_LABELS: Record<string, string> = {
  operator: 'Оператор',
  rights_reviewer: 'Проверяющий права',
  publisher: 'Публикатор',
};

export interface Whoami {
  user_id: string | null;
  roles: string[];
  display_names: Record<string, string>;
}

/** comic_pipeline_whoami() → строгий объект; мусор превращается в пустые роли. */
export function normalizeWhoami(data: unknown, userId: string | null = null): Whoami {
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  const roles = Array.isArray(obj.roles) ? obj.roles.filter((r): r is string => typeof r === 'string') : [];
  const rawNames =
    obj.display_names && typeof obj.display_names === 'object' && !Array.isArray(obj.display_names)
      ? (obj.display_names as Record<string, unknown>)
      : {};
  const display_names: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawNames)) if (typeof v === 'string') display_names[k] = v;
  return {
    user_id: typeof obj.user_id === 'string' ? obj.user_id : userId,
    roles,
    display_names,
  };
}

export function hasRole(whoami: Whoami, role: string): boolean {
  return whoami.roles.includes(role);
}

export function hasAnyRole(whoami: Whoami, roles: readonly string[]): boolean {
  return roles.some((r) => whoami.roles.includes(r));
}

/** Только внутренние пути /admin/comics* — открытый редирект недопустим. */
export function safeAdminPath(path: string | null | undefined, fallback = '/admin/comics'): string {
  if (!path) return fallback;
  if (/[\r\n\\]/.test(path)) return fallback;
  if (!/^\/admin\/comics(?:[/?#]|$)/.test(path)) return fallback;
  return path;
}

export function loginPath(next: string): string {
  return `/admin/login?next=${encodeURIComponent(safeAdminPath(next))}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/* ------------------------------------------------------------------ */
/* CSRF / форма                                                        */
/* ------------------------------------------------------------------ */

function normalizeOrigin(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Origin'ы, под которыми реально пришёл запрос.
 *
 * request.url в Next.js за реверс-прокси или при запуске `next start -p`
 * может содержать внутренний host (например http://localhost:3230), тогда как
 * браузер шлёт Origin по публичному Host (http://127.0.0.1:3230). Поэтому
 * к origin из request.url добавляются origin из заголовков Host и
 * X-Forwarded-Host (с учётом X-Forwarded-Proto). Все они контролируются
 * браузером одинаково: кросс-сайтовая форма не может подменить ни Origin, ни
 * Host/X-Forwarded-Host, а fetch с кастомным заголовком требует preflight.
 */
function requestOrigins(request: Request): Set<string> {
  const out = new Set<string>();
  const fromUrl = normalizeOrigin(request.url);
  if (fromUrl) out.add(fromUrl);
  const protoHeader = (request.headers.get('x-forwarded-proto') ?? '').split(',')[0]?.trim().toLowerCase();
  const proto = protoHeader === 'https' || protoHeader === 'http' ? protoHeader : 'http';
  const hosts = [
    request.headers.get('x-forwarded-host'),
    request.headers.get('host'),
  ];
  for (const raw of hosts) {
    const host = (raw ?? '').split(',')[0]?.trim();
    if (!host) continue;
    const o = normalizeOrigin(`${proto}://${host}`);
    if (o) out.add(o);
  }
  return out;
}

/**
 * Публичный origin приложения для абсолютных URL в редиректах (Location).
 *
 * request.url в Next.js может содержать внутренний host (next start -p →
 * http://localhost:3230), тогда как браузер работает с Host/X-Forwarded-Host.
 * 303 на другой origin при отправке формы блокируется CSP form-action 'self',
 * поэтому Location строится от заголовков прокси/браузера (с учётом
 * X-Forwarded-Proto), а request.url остаётся запасным вариантом.
 */
export function requestBaseUrl(request: Request): string {
  const url = new URL(request.url);
  const protoHeader = (request.headers.get('x-forwarded-proto') ?? '').split(',')[0]?.trim().toLowerCase();
  const proto = protoHeader === 'https' || protoHeader === 'http' ? protoHeader : url.protocol.replace(':', '') || 'http';
  const hostRaw = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  const host = (hostRaw ?? '').split(',')[0]?.trim();
  if (host) {
    const o = normalizeOrigin(`${proto}://${host}`);
    if (o) return o;
  }
  return url.origin;
}

/**
 * Cookie-мутация принимается только с того же origin:
 * Origin обязан совпасть с origin приложения (request.url, Host или
 * X-Forwarded-Host); без Origin допускается Sec-Fetch-Site: same-origin.
 * Всё остальное (включая Origin: null) — 403.
 */
export function checkMutationOrigin(request: Request): boolean {
  const origin = normalizeOrigin(request.headers.get('origin'));
  if (request.headers.get('origin') !== null) {
    if (!origin) return false;
    return requestOrigins(request).has(origin);
  }
  return request.headers.get('sec-fetch-site') === 'same-origin';
}

/** Формы админки: application/x-www-form-urlencoded (или multipart/form-data). */
export function isFormContentType(request: Request): boolean {
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  return ct.startsWith('application/x-www-form-urlencoded') || ct.startsWith('multipart/form-data');
}

/** Тело формы → плоский объект строк. Повторяющиеся ключи: побеждает последний. */
export async function readFormFields(request: Request): Promise<Record<string, string>> {
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  const out: Record<string, string> = {};
  if (ct.startsWith('multipart/form-data')) {
    const fd = await request.formData();
    for (const [k, v] of fd.entries()) if (typeof v === 'string') out[k] = v;
    return out;
  }
  const params = new URLSearchParams(await request.text());
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

/** JSON-ответ ожидают fetch-формы (x-comics-json: 1) или явный Accept: application/json. */
export function wantsJson(request: Request): boolean {
  if (request.headers.get('x-comics-json') === '1') return true;
  const accept = (request.headers.get('accept') ?? '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/html');
}

/* ------------------------------------------------------------------ */
/* Ошибки RPC → HTTP (spec 8.3 шаг 6)                                  */
/* ------------------------------------------------------------------ */

export const RPC_ERROR_HTTP: Record<string, number> = {
  AUTH_REQUIRED: 403,
  ROLE_REQUIRED: 403,
  SELF_REVIEW_FORBIDDEN: 403,
  FORBIDDEN_OWNERSHIP: 403,
  FORBIDDEN: 403,
  INVALID_STATE: 409,
  ALREADY_REVIEWED: 409,
  ALREADY_PUBLISHED: 409,
  NOT_PUBLISHED: 409,
  GATE_FAILED: 409,
  CONTENT_LOCKED: 409,
  CONTENT_REJECTED: 409,
  LEGACY_RIGHT: 409,
  WORK_LIVE_EDIT_FORBIDDEN: 409,
  REQUEST_KEY_CONFLICT: 409,
  INVALID_ARGUMENT: 422,
  MANIFEST_INVALID: 422,
  NOT_FOUND: 404,
};

/** SQLSTATE → HTTP, когда БД вернула только код (например, без нашего message). */
export const SQLSTATE_HTTP: Record<string, number> = {
  '42501': 403,
  '55000': 409,
  '23505': 409,
  '22023': 422,
  P0002: 404,
};

export const RPC_ERROR_TEXT: Record<string, string> = {
  AUTH_REQUIRED: 'Нужна активная сессия администратора.',
  ROLE_REQUIRED: 'Недостаточно прав для этого действия.',
  SELF_REVIEW_FORBIDDEN: 'Нельзя одобрить собственный импорт — требуется другой проверяющий.',
  FORBIDDEN_OWNERSHIP: 'Это действие доступно только владельцу импорта.',
  FORBIDDEN: 'Действие запрещено.',
  INVALID_STATE: 'Операция недоступна в текущем состоянии.',
  ALREADY_REVIEWED: 'Решение по этому объекту уже принято (другой ключ запроса).',
  ALREADY_PUBLISHED: 'Работа уже опубликована.',
  NOT_PUBLISHED: 'Работа сейчас не опубликована.',
  GATE_FAILED: 'Не пройдены обязательные гейты публикации.',
  CONTENT_LOCKED: 'Зарегистрированный контент изменить нельзя.',
  CONTENT_REJECTED: 'Контент отклонён проверкой.',
  LEGACY_RIGHT: 'Legacy-права не изменяются через пайплайн.',
  WORK_LIVE_EDIT_FORBIDDEN: 'Опубликованную работу нельзя менять через импорт.',
  REQUEST_KEY_CONFLICT: 'Ключ запроса уже использован с другими данными. Обновите форму.',
  INVALID_ARGUMENT: 'Некорректные данные запроса.',
  MANIFEST_INVALID: 'Некорректные данные импорта.',
  NOT_FOUND: 'Объект не найден.',
};

export interface MappedRpcError {
  status: number;
  code: string;
  message: string;
  detail: string | null;
}

function cleanDetail(details: unknown): string | null {
  let text: string | null = null;
  if (typeof details === 'string') text = details.trim();
  else if (details !== null && details !== undefined) {
    try {
      text = JSON.stringify(details);
    } catch {
      text = null;
    }
  }
  if (!text) return null;
  return text.length > 500 ? text.slice(0, 500) + '…' : text;
}

/**
 * Ошибка PostgREST/RPC → HTTP-статус и безопасное пояснение.
 * Текст ошибки БД никогда не выводится как HTML: только код, наше пояснение и DETAIL.
 */
export function mapRpcError(error: {
  code?: string | null;
  message?: string | null;
  details?: string | null;
} | null | undefined): MappedRpcError {
  const sqlstate = typeof error?.code === 'string' ? error.code.trim() : '';
  const rawMessage = typeof error?.message === 'string' ? error.message.trim() : '';
  const byMessage = rawMessage && RPC_ERROR_HTTP[rawMessage] ? RPC_ERROR_HTTP[rawMessage] : undefined;
  const status = byMessage ?? (sqlstate && SQLSTATE_HTTP[sqlstate] ? SQLSTATE_HTTP[sqlstate] : 502);
  if (status === 502) {
    return {
      status: 502,
      code: rawMessage && /^[A-Z_]{3,64}$/.test(rawMessage) ? rawMessage : 'RPC_FAILED',
      message: 'Ошибка базы данных. Повторите попытку или сообщите администратору.',
      detail: null,
    };
  }
  const code = rawMessage && RPC_ERROR_HTTP[rawMessage] ? rawMessage : sqlstate || 'RPC_FAILED';
  const message =
    RPC_ERROR_TEXT[rawMessage] ??
    RPC_ERROR_TEXT[code] ??
    RPC_ERROR_TEXT[
      Object.keys(SQLSTATE_HTTP).find((s) => SQLSTATE_HTTP[s] === status) ?? ''
    ] ??
    'Операция отклонена базой данных.';
  return { status, code, message, detail: cleanDetail(error?.details) };
}

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

export function userEmail(user: Pick<User, 'email'> | null | undefined): string {
  return user?.email ?? '';
}