import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * POST /api/admin/comics/<action> (spec 8.3): сессия → Origin/content-type →
 * валидация формы → RPC с JWT пользователя → PRG 303 / JSON / HTML-ошибка.
 * Supabase-клиент подменён: сеть и БД не нужны.
 */

type RpcCall = { name: string; args: Record<string, unknown> };
type RpcResult = { data?: unknown; error?: unknown };

const h = vi.hoisted(() => ({
  supabase: null as null | { auth: { getUser: () => Promise<unknown> }; rpc: (name: string, args: Record<string, unknown>) => Promise<RpcResult> },
  rpcCalls: [] as RpcCall[],
  getUserCalls: 0,
  user: { id: 'u-1', email: 'reviewer@example.test' } as { id: string; email?: string } | null,
  rpcHandler: null as null | ((name: string, args: Record<string, unknown>) => Promise<RpcResult> | RpcResult),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServerSupabase: async () => h.supabase,
}));

import { POST } from '@/app/api/admin/comics/[action]/route';

const ORIGIN = 'https://aninova.test';
const IMPORT_ID = '11111111-1111-4111-8111-111111111111';
const WORK_ID = '22222222-2222-4222-8222-222222222222';
const RIGHT_ID = '33333333-3333-4333-8333-333333333333';
const SOURCE_ID = '44444444-4444-4444-8444-444444444444';
const KEY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function installClient() {
  h.supabase = {
    auth: {
      getUser: async () => {
        h.getUserCalls += 1;
        return h.user ? { data: { user: h.user }, error: null } : { data: { user: null }, error: { message: 'no session' } };
      },
    },
    rpc: async (name, args) => {
      h.rpcCalls.push({ name, args });
      const handler = h.rpcHandler;
      if (!handler) return { data: { ok: true }, error: null };
      return await handler(name, args);
    },
  };
}

function headersOf(base: Record<string, string | undefined>): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(base)) if (v !== undefined) out.set(k, v);
  return out;
}

function makeRequest(
  action: string,
  form: Record<string, string> = {},
  headerOverrides: Record<string, string | undefined> = {},
  json = true,
): Request {
  const headers = headersOf({
    origin: ORIGIN,
    'content-type': 'application/x-www-form-urlencoded',
    ...(json ? { 'x-comics-json': '1' } : {}),
    ...headerOverrides,
  });
  return new Request(`${ORIGIN}/api/admin/comics/${action}`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(form).toString(),
  });
}

async function call(action: string, request: Request) {
  return POST(request, { params: Promise.resolve({ action }) });
}

function expectAdminHeaders(res: Response) {
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(res.headers.get('x-frame-options')).toBe('DENY');
  expect(res.headers.get('referrer-policy')).toBe('same-origin');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
}

beforeEach(() => {
  h.user = { id: 'u-1', email: 'reviewer@example.test' };
  h.rpcCalls = [];
  h.getUserCalls = 0;
  h.rpcHandler = null;
  installClient();
});

afterEach(() => {
  h.supabase = null;
  vi.clearAllMocks();
});

describe('сессия и CSRF', () => {
  it('нет пользователя (JSON) → 401 AUTH_REQUIRED, RPC не вызывается, заголовки на месте', async () => {
    h.user = null;
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    expect(res.status).toBe(401);
    expectAdminHeaders(res);
    expect(await res.json()).toMatchObject({ ok: false, error: 'AUTH_REQUIRED' });
    expect(h.rpcCalls).toHaveLength(0);
    expect(h.getUserCalls).toBe(1);
  });

  it('нет пользователя (обычная форма) → 303 на /admin/login?next=…', async () => {
    h.user = null;
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }, {}, false));
    expect(res.status).toBe(303);
    expectAdminHeaders(res);
    const loc = res.headers.get('location') ?? '';
    expect(loc).toContain('/admin/login?next=');
    expect(decodeURIComponent(loc)).toContain('/admin/login?next=/admin/comics');
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('Supabase не настроен (createServerSupabase → null) → 401 / редирект', async () => {
    h.supabase = null;
    const jsonRes = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    expect(jsonRes.status).toBe(401);
    const formRes = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }, {}, false));
    expect(formRes.status).toBe(303);
  });

  it('getUser бросает исключение → считается отсутствием сессии', async () => {
    h.supabase!.auth.getUser = async () => {
      throw new Error('auth down');
    };
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    expect(res.status).toBe(401);
  });

  it('чужой Origin → 403 ORIGIN_FORBIDDEN без вызова RPC', async () => {
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }, { origin: 'https://evil.test' }));
    expect(res.status).toBe(403);
    expectAdminHeaders(res);
    expect(await res.json()).toMatchObject({ ok: false, error: 'ORIGIN_FORBIDDEN' });
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('без Origin, Sec-Fetch-Site: same-origin → пропускается; cross-site → 403', async () => {
    const ok = await call(
      'publish',
      makeRequest('publish', { work_id: WORK_ID, request_key: KEY }, { origin: undefined, 'sec-fetch-site': 'same-origin' }),
    );
    expect(ok.status).toBe(200);
    h.rpcCalls = [];
    const bad = await call(
      'publish',
      makeRequest('publish', { work_id: WORK_ID, request_key: KEY }, { origin: undefined, 'sec-fetch-site': 'cross-site' }),
    );
    expect(bad.status).toBe(403);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('Content-Type не форма (JSON) → 415, RPC не вызывается', async () => {
    const res = await call('publish', makeRequest('publish', {}, { 'content-type': 'application/json' }));
    expect(res.status).toBe(415);
    expectAdminHeaders(res);
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('неизвестное действие → 404 UNKNOWN_ACTION', async () => {
    const res = await call('drop-table', makeRequest('drop-table', { request_key: KEY }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: 'UNKNOWN_ACTION' });
    expect(h.rpcCalls).toHaveLength(0);
  });
});

describe('успешные действия: RPC-аргументы и PRG/JSON-ответ', () => {
  it('metadata (JSON) → comic_review_metadata, 200 {ok:true, result}', async () => {
    h.rpcHandler = () => ({ data: { import_id: IMPORT_ID, decision: 'approve', metadata_review_status: 'approved', deduped: false }, error: null });
    const res = await call(
      'metadata',
      makeRequest('metadata', {
        import_id: IMPORT_ID,
        request_key: KEY,
        decision: 'approve',
        title_ru: 'Пример',
        genres: 'action',
        reason: '',
      }),
    );
    expect(res.status).toBe(200);
    expectAdminHeaders(res);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.action).toBe('metadata');
    expect(body.result).toMatchObject({ metadata_review_status: 'approved' });
    expect(h.rpcCalls[0].name).toBe('comic_review_metadata');
    expect(h.rpcCalls[0].args).toMatchObject({
      p_import_id: IMPORT_ID,
      p_decision: 'approve',
      p_patch: { title_ru: 'Пример', genres: ['action'] },
      p_reason: null,
      p_request_key: KEY,
    });
  });

  it('metadata (обычная форма) → PRG 303 на карточку с flash=ok&action=metadata', async () => {
    const res = await call(
      'metadata',
      makeRequest('metadata', { import_id: IMPORT_ID, request_key: KEY, decision: 'approve' }, {}, false),
    );
    expect(res.status).toBe(303);
    expectAdminHeaders(res);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.pathname).toBe(`/admin/comics/${IMPORT_ID}`);
    expect(loc.searchParams.get('flash')).toBe('ok');
    expect(loc.searchParams.get('action')).toBe('metadata');
    expect(h.rpcCalls).toHaveLength(1);
  });

  it('rights → comic_review_rights; terms → comic_review_source_terms', async () => {
    const r1 = await call(
      'rights',
      makeRequest('rights', { right_id: RIGHT_ID, import_id: IMPORT_ID, request_key: KEY, decision: 'approve', territories: 'RU' }),
    );
    expect(r1.status).toBe(200);
    expect(h.rpcCalls[0]).toMatchObject({
      name: 'comic_review_rights',
      args: { p_right_id: RIGHT_ID, p_decision: 'approve', p_patch: { territories: ['RU'] }, p_reason: null, p_request_key: KEY },
    });
    const r2 = await call(
      'terms',
      makeRequest('terms', {
        source_id: SOURCE_ID,
        import_id: IMPORT_ID,
        request_key: KEY,
        decision: 'approve',
        terms_url: 'https://publisher.example.test/terms',
      }),
    );
    expect(r2.status).toBe(200);
    expect(h.rpcCalls[1]).toMatchObject({
      name: 'comic_review_source_terms',
      args: { p_source_id: SOURCE_ID, p_decision: 'approve', p_terms_url: 'https://publisher.example.test/terms', p_reason: null },
    });
  });

  it('reject-import / publish / revoke-right / withdraw → свои RPC и редиректы', async () => {
    const a = await call('reject-import', makeRequest('reject-import', { import_id: IMPORT_ID, request_key: KEY, reason: 'Неполный пакет прав' }));
    expect(a.status).toBe(200);
    expect(h.rpcCalls.at(-1)).toMatchObject({ name: 'comic_reject_import', args: { p_import_id: IMPORT_ID, p_reason: 'Неполный пакет прав', p_request_key: KEY } });

    const b = await call('publish', makeRequest('publish', { work_id: WORK_ID, import_id: IMPORT_ID, request_key: KEY }, {}, false));
    expect(b.status).toBe(303);
    expect(h.rpcCalls.at(-1)).toMatchObject({ name: 'comic_publish', args: { p_work_id: WORK_ID, p_request_key: KEY } });
    expect(new URL(b.headers.get('location')!).pathname).toBe(`/admin/comics/${IMPORT_ID}`);

    const c = await call('revoke-right', makeRequest('revoke-right', { right_id: RIGHT_ID, import_id: IMPORT_ID, request_key: KEY, reason: 'Договор расторгнут' }));
    expect(c.status).toBe(200);
    expect(h.rpcCalls.at(-1)).toMatchObject({ name: 'comic_revoke_right', args: { p_right_id: RIGHT_ID, p_reason: 'Договор расторгнут', p_request_key: KEY } });

    const d = await call('withdraw', makeRequest('withdraw', { work_id: WORK_ID, request_key: KEY, reason: 'Жалоба правообладателя' }, {}, false));
    expect(d.status).toBe(303);
    expect(new URL(d.headers.get('location')!).pathname).toBe(`/admin/comics/audit/${WORK_ID}`);
    expect(h.rpcCalls.at(-1)).toMatchObject({ name: 'comic_withdraw_publication', args: { p_work_id: WORK_ID, p_reason: 'Жалоба правообладателя', p_request_key: KEY } });
  });

  it('request_key передаётся из формы как есть (идемпотентность повторной отправки)', async () => {
    await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    expect(h.rpcCalls.map((c) => c.args.p_request_key)).toEqual([KEY, KEY]);
  });
});

describe('валидация до RPC', () => {
  it('reject-import без reason → 422 INVALID_FORM, RPC не вызывается', async () => {
    const res = await call('reject-import', makeRequest('reject-import', { import_id: IMPORT_ID, request_key: KEY }));
    expect(res.status).toBe(422);
    expectAdminHeaders(res);
    expect(await res.json()).toEqual({ ok: false, error: 'INVALID_FORM', detail: 'reason_required' });
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('плохой UUID → 422; HTML-режим отдаёт безопасную страницу', async () => {
    const jsonRes = await call('publish', makeRequest('publish', { work_id: 'nope', request_key: KEY }));
    expect(jsonRes.status).toBe(422);
    expect(await jsonRes.json()).toMatchObject({ error: 'INVALID_FORM', detail: 'work_id' });

    const htmlRes = await call('publish', makeRequest('publish', { work_id: 'nope', request_key: KEY }, {}, false));
    expect(htmlRes.status).toBe(422);
    expectAdminHeaders(htmlRes);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('work_id');
    expect(html).toContain('href="/admin/comics"');
    expect(h.rpcCalls).toHaveLength(0);
  });
});

describe('ошибки RPC → статусы и безопасный вывод (spec 8.3 шаг 6)', () => {
  it('SELF_REVIEW_FORBIDDEN → 403', async () => {
    h.rpcHandler = () => ({ data: null, error: { code: '42501', message: 'SELF_REVIEW_FORBIDDEN', details: null } });
    const res = await call('metadata', makeRequest('metadata', { import_id: IMPORT_ID, request_key: KEY, decision: 'approve' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, error: 'SELF_REVIEW_FORBIDDEN' });
  });

  it('GATE_FAILED → 409 с DETAIL списка гейтов (JSON и HTML)', async () => {
    h.rpcHandler = () => ({
      data: null,
      error: { code: '55000', message: 'GATE_FAILED', details: '["metadata_right_missing","no_publishable_chapters"]' },
    });
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: 'GATE_FAILED',
      detail: '["metadata_right_missing","no_publishable_chapters"]',
    });

    const htmlRes = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }, {}, false));
    expect(htmlRes.status).toBe(409);
    expectAdminHeaders(htmlRes);
    const html = await htmlRes.text();
    expect(html).toContain('GATE_FAILED');
    expect(html).toContain('no_publishable_chapters');
  });

  it('ALREADY_REVIEWED → 409; REQUEST_KEY_CONFLICT → 409; INVALID_ARGUMENT → 422; NOT_FOUND → 404', async () => {
    const cases: Array<[string, number]> = [
      ['ALREADY_REVIEWED', 409],
      ['REQUEST_KEY_CONFLICT', 409],
      ['INVALID_ARGUMENT', 422],
      ['NOT_FOUND', 404],
      ['WORK_LIVE_EDIT_FORBIDDEN', 409],
      ['LEGACY_RIGHT', 409],
    ];
    for (const [message, status] of cases) {
      h.rpcHandler = () => ({ data: null, error: { code: 'XX', message, details: 'd' } });
      const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
      expect(res.status, message).toBe(status);
      expect(await res.json(), message).toMatchObject({ ok: false, error: message });
      expectAdminHeaders(res);
    }
  });

  it('неизвестная ошибка RPC → 502 RPC_FAILED, сырой текст БД не попадает в ответ', async () => {
    h.rpcHandler = () => ({ data: null, error: { code: 'XX000', message: 'relation "comic_pipeline_secret" violated <script>' } });
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain('comic_pipeline_secret');
    expect(JSON.parse(text)).toMatchObject({ ok: false, error: 'RPC_FAILED' });
  });

  it('HTML-ошибка экранирует detail и не вставляет сырой HTML', async () => {
    h.rpcHandler = () => ({ data: null, error: { code: '55000', message: 'GATE_FAILED', details: '<img src=x onerror=alert(1)>' } });
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }, {}, false));
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('исключение при вызове RPC → 502 RPC_FAILED', async () => {
    h.supabase!.rpc = async () => {
      throw new Error('socket hang up');
    };
    const res = await call('publish', makeRequest('publish', { work_id: WORK_ID, request_key: KEY }));
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, error: 'RPC_FAILED' });
  });
});