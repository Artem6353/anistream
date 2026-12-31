import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '@/lib/comics/image-probe';

/**
 * POST /api/comics/pipeline/verify-content (spec 6.2 / 7.4).
 * Supabase и Storage замоканы: проверяем валидацию тела/токена, порядок
 * вызовов, маппинг ошибок RPC, измерения и отсутствие внутренних полей.
 */

const h = vi.hoisted(() => ({
  createClient: vi.fn(),
  getUser: vi.fn(),
  rpc: vi.fn(),
  schema: vi.fn(),
  fetchMock: vi.fn(),
}));

vi.mock('@supabase/supabase-js', () => ({ createClient: h.createClient }));

import { POST } from '../../app/api/comics/pipeline/verify-content/route';

const URL_BASE = 'https://staging.supabase.test';
const ANON = 'anon-key';
const SERVICE = 'service-key';
const VER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CH_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_ID = '00000000-0000-4000-8000-000000000001';
const STORAGE_PATH = 'comics/imports/abc/p001.png';

const ENV_KEYS = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL_ANON_KEY',
  'SUPABASE_SERVICE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
];

function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0, 0, 0, 13], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  const dv = new DataView(b.buffer);
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  return b;
}

const PNG_BYTES = png(100, 200);
const PNG_SHA = sha256Hex(PNG_BYTES);

type RpcCall = { name: string; args: Record<string, unknown> };
let rpcCalls: RpcCall[] = [];

function page(overrides: Record<string, unknown> = {}) {
  return {
    page_number: 1,
    storage_path: STORAGE_PATH,
    sha256: PNG_SHA,
    width: 100,
    height: 200,
    format: 'png',
    byte_size: PNG_BYTES.byteLength,
    ...overrides,
  };
}

function snapshot(pages: Array<Record<string, unknown>> = [page()]) {
  return { verification_id: VER_ID, chapter_id: CH_ID, request_key: 'req-1', pages };
}

function storageOk(bytes: Uint8Array = PNG_BYTES): Response {
  return new Response(bytes as unknown as BodyInit, { status: 200, headers: { 'Content-Type': 'image/png' } });
}

let rpcResults: Record<string, unknown>;
let authResult: { data: unknown; error: unknown } | Error;
let storageImpl: (url: string, init: RequestInit) => Promise<Response>;

function setEnv() {
  process.env['NEXT_PUBLIC_SUPABASE_URL'] = URL_BASE;
  process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY'] = ANON;
  process.env['NEXT_PUBLIC_SUPABASE_URL_ANON_KEY'] = ANON;
  process.env['SUPABASE_SERVICE_KEY'] = SERVICE;
  process.env['SUPABASE_SERVICE_ROLE_KEY'] = SERVICE;
}

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv.set(k, process.env[k]);
    delete process.env[k];
  }
  setEnv();
  rpcCalls = [];
  rpcResults = {
    comic_verifier_fetch: snapshot(),
    comic_confirm_content: {
      status: 'confirmed',
      verification_id: VER_ID,
      chapter_id: CH_ID,
      page_count: 1,
      request_key: 'req-confirm',
      deduped: false,
    },
    comic_reject_content_verification: {
      status: 'rejected',
      code: 'CONTENT_MISSING',
      verification_id: VER_ID,
      chapter_id: CH_ID,
      request_key: 'req-reject',
      deduped: false,
    },
  };
  authResult = { data: { user: { id: USER_ID } }, error: null };
  storageImpl = async () => storageOk();

  h.schema.mockReset();
  h.rpc.mockReset();
  h.getUser.mockReset();
  h.createClient.mockReset();
  h.fetchMock.mockReset();

  h.schema.mockImplementation((name: string) => ({
    rpc: (rpcName: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name: rpcName, args });
      if (name !== 'comics_internal') return Promise.resolve({ data: null, error: { code: 'P0002', message: 'NOT_FOUND' } });
      const value = rpcResults[rpcName];
      if (value && typeof value === 'object' && ('error' in value || 'data' in value)) return Promise.resolve(value);
      if (rpcName === 'comic_reject_content_verification' && value && typeof value === 'object') {
        return Promise.resolve({ data: { ...(value as Record<string, unknown>), code: args['p_code'] }, error: null });
      }
      return Promise.resolve({ data: value, error: null });
    },
  }));
  h.getUser.mockImplementation(async () => {
    if (authResult instanceof Error) throw authResult;
    return authResult;
  });
  h.createClient.mockImplementation((url: string, key: string) => {
    if (key === ANON) return { auth: { getUser: h.getUser } };
    if (key === SERVICE) return { schema: h.schema };
    throw new Error('unexpected key ' + key);
  });
  h.fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
    storageImpl(String(input), init ?? {}),
  );
  vi.stubGlobal('fetch', h.fetchMock);
  vi.stubGlobal('crypto', globalThis.crypto);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV_KEYS) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function makeRequest(
  body: unknown = { verification_id: VER_ID },
  opts: { token?: string | null; rawBody?: string; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(opts.headers ?? {}) };
  if (opts.token !== null) headers['authorization'] = `Bearer ${opts.token ?? 'jwt-token'}`;
  return new Request('https://aninova.test/api/comics/pipeline/verify-content', {
    method: 'POST',
    headers,
    body: opts.rawBody ?? JSON.stringify(body),
  });
}

function expectNoStore(res: Response) {
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
}

describe('verify-content — аутентификация и валидация тела', () => {
  it('без Authorization → 401 AUTH_REQUIRED, Supabase не вызывается', async () => {
    const res = await POST(makeRequest(undefined, { token: null }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'AUTH_REQUIRED' });
    expectNoStore(res);
    expect(h.createClient).not.toHaveBeenCalled();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it('заголовок не Bearer → 401', async () => {
    const res = await POST(makeRequest({ verification_id: VER_ID }, { token: null, headers: { authorization: 'Basic abc' } }));
    expect(res.status).toBe(401);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('битый JSON → 400 INVALID_ARGUMENT', async () => {
    const res = await POST(makeRequest(undefined, { rawBody: '{not json' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'INVALID_ARGUMENT', detail: 'json' });
    expectNoStore(res);
  });

  it('массив / null / пустой объект → 400', async () => {
    for (const body of [[], null]) {
      const res = await POST(makeRequest(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'INVALID_ARGUMENT', detail: 'body' });
    }
    for (const body of [{}, { verification_id: VER_ID, extra: 1 }, { verification_id: VER_ID, pages: [] }]) {
      const res = await POST(makeRequest(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'INVALID_ARGUMENT', detail: 'verification_id' });
    }
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('verification_id не uuid → 400', async () => {
    const res = await POST(makeRequest({ verification_id: 'not-a-uuid' }));
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toMatchObject({ error: 'INVALID_ARGUMENT' });
  });

  it('тело больше 4096 байт → 400 body_too_large до обращения к Auth', async () => {
    const huge = JSON.stringify({ verification_id: VER_ID, pad: 'x'.repeat(4200) });
    const res = await POST(makeRequest(undefined, { rawBody: huge }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'INVALID_ARGUMENT', detail: 'body_too_large' });
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('нет env → 503 verifier_not_configured (после проверки тела)', async () => {
    delete process.env['SUPABASE_SERVICE_KEY'];
    delete process.env['SUPABASE_SERVICE_ROLE_KEY'];
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'verifier_not_configured' });
    expectNoStore(res);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('URL не http(s) → 503 verifier_not_configured', async () => {
    process.env['NEXT_PUBLIC_SUPABASE_URL'] = 'ftp://nope';
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'verifier_not_configured' });
  });

  it('невалидный токен (getUser вернул ошибку) → 401, RPC не вызываются', async () => {
    authResult = { data: { user: null }, error: { message: 'invalid jwt' } };
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'AUTH_REQUIRED' });
    expect(h.getUser).toHaveBeenCalledWith('jwt-token');
    expect(rpcCalls).toHaveLength(0);
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it('getUser без user.id или с не-uuid → 401', async () => {
    authResult = { data: { user: { id: 'not-uuid' } }, error: null };
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(rpcCalls).toHaveLength(0);
  });

  it('сбой auth endpoint (исключение) → 503 verifier_auth_unavailable', async () => {
    authResult = new Error('network down');
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'verifier_auth_unavailable' });
    expectNoStore(res);
  });
});

describe('verify-content — снимок и маппинг ошибок RPC', () => {
  it('создаёт anon-клиент для getUser и service-клиент для comics_internal; uid из проверенного ответа', async () => {
    await POST(makeRequest());
    expect(h.createClient).toHaveBeenNthCalledWith(1, URL_BASE, ANON, expect.any(Object));
    expect(h.createClient).toHaveBeenNthCalledWith(2, URL_BASE, SERVICE, expect.any(Object));
    expect(h.schema).toHaveBeenCalledWith('comics_internal');
    expect(rpcCalls[0]).toMatchObject({
      name: 'comic_verifier_fetch',
      args: { p_verification_id: VER_ID, p_actor_uid: USER_ID },
    });
  });

  const rpcErrorCases: Array<[string, string, number, string]> = [
    ['42501', 'FORBIDDEN', 403, 'FORBIDDEN'],
    ['55000', 'INVALID_STATE', 409, 'INVALID_STATE'],
    ['23505', 'REQUEST_KEY_CONFLICT', 409, 'REQUEST_KEY_CONFLICT'],
    ['P0002', 'NOT_FOUND', 404, 'NOT_FOUND'],
    ['22023', 'INVALID_ARGUMENT', 400, 'INVALID_ARGUMENT'],
    ['XX000', 'boom', 502, 'verifier_rpc_failed'],
  ];

  for (const [code, message, status, expectedError] of rpcErrorCases) {
    it(`fetch: ошибка RPC ${code} → ${status} ${expectedError}`, async () => {
      rpcResults['comic_verifier_fetch'] = { data: null, error: { code, message, details: 'd' } };
      const res = await POST(makeRequest());
      expect(res.status).toBe(status);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body['error']).toBe(expectedError);
      if (status !== 502) expect(body['detail']).toBe('d');
      else expect(body['detail']).toBeUndefined();
      expectNoStore(res);
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(rpcCalls.map((c) => c.name)).toEqual(['comic_verifier_fetch']);
    });
  }

  it('битый снимок (нет pages / пустой массив / плохой storage_path / неизвестный формат) → 502 verifier_snapshot_invalid', async () => {
    const bad = [
      null,
      { verification_id: VER_ID, chapter_id: CH_ID, pages: [] },
      snapshot([page({ storage_path: '../etc/passwd' })]),
      snapshot([page({ storage_path: 'comics/x/page.svg' })]),
      snapshot([page({ format: 'gif' })]),
      snapshot([page({ storage_path: 42 })]),
    ];
    for (const s of bad) {
      rpcResults['comic_verifier_fetch'] = { data: s, error: null };
      const res = await POST(makeRequest());
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'verifier_snapshot_invalid' });
      expect(h.fetchMock).not.toHaveBeenCalled();
    }
  });
});

describe('verify-content — скачивание и измерение страниц', () => {
  it('успех: скачивает путь из БД service-ключом, измеряет байты, confirm без storage_path', async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${URL_BASE}/storage/v1/object/comic-pages/${STORAGE_PATH}`);
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>)['apikey']).toBe(SERVICE);
    const headers = init.headers as Record<string, string>;
    expect(headers['Authorization'] ?? headers['authorization']).toBe(`Bearer ${SERVICE}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);

    expect(rpcCalls.map((c) => c.name)).toEqual(['comic_verifier_fetch', 'comic_confirm_content']);
    const confirm = rpcCalls[1].args;
    expect(confirm['p_verification_id']).toBe(VER_ID);
    expect(confirm['p_actor_uid']).toBe(USER_ID);
    expect(typeof confirm['p_request_key']).toBe('string');
    const verified = confirm['p_verified'] as { pages: Array<Record<string, unknown>> };
    expect(verified.pages).toEqual([
      { page_number: 1, sha256: PNG_SHA, byte_size: PNG_BYTES.byteLength, mime_sig: 'image/png', width: 100, height: 200 },
    ]);
    expect(JSON.stringify(verified)).not.toContain('storage_path');
    expect(JSON.stringify(verified)).not.toContain(STORAGE_PATH);

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ status: 'confirmed', verification_id: VER_ID, chapter_id: CH_ID, page_count: 1 });
    expect(JSON.stringify(body)).not.toContain(STORAGE_PATH);
  });

  it('несколько страниц: порядок сохраняется, каждая скачивается один раз', async () => {
    storageImpl = async (url) => (url.endsWith('p002.jpg') ? storageOk(jpegBytes(50, 60)) : storageOk(PNG_BYTES));
    rpcResults['comic_verifier_fetch'] = {
      data: snapshot([
        page(),
        page({ page_number: 2, storage_path: 'comics/imports/abc/p002.jpg', format: 'jpg', byte_size: 1 }),
      ]),
      error: null,
    };
    rpcResults['comic_confirm_content'] = {
      status: 'confirmed', verification_id: VER_ID, chapter_id: CH_ID, page_count: 2, deduped: false,
    };
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
    const verified = rpcCalls[1].args['p_verified'] as { pages: Array<Record<string, unknown>> };
    expect(verified.pages.map((p) => p['page_number'])).toEqual([1, 2]);
    expect(verified.pages[1]['mime_sig']).toBe('image/jpeg');
    expect(verified.pages[1]['width']).toBe(50);
    expect(verified.pages[1]['height']).toBe(60);
  });

  it('каждый вызов генерирует новый request_key для confirm', async () => {
    await POST(makeRequest());
    await POST(makeRequest());
    const keys = rpcCalls.filter((c) => c.name === 'comic_confirm_content').map((c) => c.args['p_request_key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(typeof keys[0]).toBe('string');
  });

  it('confirm вернул rejected → 200 с code и mismatches', async () => {
    rpcResults['comic_confirm_content'] = {
      status: 'rejected', code: 'CONTENT_REJECTED', verification_id: VER_ID, chapter_id: CH_ID, mismatches: 1,
    };
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(await res.json()).toEqual({
      status: 'rejected', code: 'CONTENT_REJECTED', verification_id: VER_ID, chapter_id: CH_ID, mismatches: 1,
    });
    expect(rpcCalls.map((c) => c.name)).toEqual(['comic_verifier_fetch', 'comic_confirm_content']);
  });

  it('ошибка confirm RPC 55000 → 409 с кодом сообщения', async () => {
    rpcResults['comic_confirm_content'] = { data: null, error: { code: '55000', message: 'GATE_FAILED', details: 'hosting_right_missing' } };
    const res = await POST(makeRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'GATE_FAILED', detail: 'hosting_right_missing' });
  });

  it('confirm RPC 23505 → 409 REQUEST_KEY_CONFLICT', async () => {
    rpcResults['comic_confirm_content'] = { data: null, error: { code: '23505', message: 'REQUEST_KEY_CONFLICT', details: null } };
    const res = await POST(makeRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'REQUEST_KEY_CONFLICT' });
  });

  it('confirm вернул не объект → 502 verifier_confirm_failed', async () => {
    rpcResults['comic_confirm_content'] = { data: null, error: null };
    const res = await POST(makeRequest());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'verifier_confirm_failed' });
  });

  it('Storage 404 → reject CONTENT_MISSING {page_number}, confirm не вызывается', async () => {
    storageImpl = async () => new Response('not found', { status: 404 });
    rpcResults['comic_reject_content_verification'] = {
      status: 'rejected', code: 'CONTENT_MISSING', verification_id: VER_ID, chapter_id: CH_ID, deduped: false,
    };
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(await res.json()).toEqual({ status: 'rejected', code: 'CONTENT_MISSING', verification_id: VER_ID, chapter_id: CH_ID });
    expect(rpcCalls.map((c) => c.name)).toEqual(['comic_verifier_fetch', 'comic_reject_content_verification']);
    const reject = rpcCalls[1].args;
    expect(reject['p_code']).toBe('CONTENT_MISSING');
    expect(reject['p_details']).toEqual({ page_number: 1 });
    expect(typeof reject['p_request_key']).toBe('string');
    expect(reject['p_actor_uid']).toBe(USER_ID);
  });

  it('Storage: тело {statusCode:"404", error:"not_found"} → CONTENT_MISSING', async () => {
    storageImpl = async () => new Response(JSON.stringify({ statusCode: '404', error: 'not_found' }), { status: 400 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(rpcCalls[1].name).toBe('comic_reject_content_verification');
    expect(rpcCalls[1].args['p_code']).toBe('CONTENT_MISSING');
  });

  it('пустой файл → reject CONTENT_MISSING', async () => {
    storageImpl = async () => storageOk(new Uint8Array(0));
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(rpcCalls[1].args['p_code']).toBe('CONTENT_MISSING');
    expect(rpcCalls[1].args['p_details']).toEqual({ page_number: 1 });
  });

  it('неизвестный формат → reject CONTENT_UNSUPPORTED {page_number}', async () => {
    storageImpl = async () => storageOk(new TextEncoder().encode('GIF89a-not-supported-by-verifier'));
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(rpcCalls.map((c) => c.name)).toEqual(['comic_verifier_fetch', 'comic_reject_content_verification']);
    expect(rpcCalls[1].args['p_code']).toBe('CONTENT_UNSUPPORTED');
    expect(rpcCalls[1].args['p_details']).toEqual({ page_number: 1 });
    expect(await res.json()).toEqual({ status: 'rejected', code: 'CONTENT_UNSUPPORTED', verification_id: VER_ID, chapter_id: CH_ID });
  });

  it('таймаут Storage → 503 verifier_storage_timeout, верификация не подтверждается и не отклоняется', async () => {
    storageImpl = async () => {
      const e = new Error('The operation timed out');
      e.name = 'TimeoutError';
      throw e;
    };
    const res = await POST(makeRequest());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'verifier_storage_timeout' });
    expectNoStore(res);
    expect(rpcCalls.map((c) => c.name)).toEqual(['comic_verifier_fetch']);
  });

  it('сетевая ошибка Storage → 502 verifier_storage_failed', async () => {
    storageImpl = async () => {
      throw new TypeError('fetch failed');
    };
    const res = await POST(makeRequest());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'verifier_storage_failed' });
    expect(rpcCalls.map((c) => c.name)).toEqual(['comic_verifier_fetch']);
  });

  it('Storage 500 (не missing) → 502 verifier_storage_failed', async () => {
    storageImpl = async () => new Response('internal', { status: 500 });
    const res = await POST(makeRequest());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'verifier_storage_failed' });
  });

  it('сбой чтения тела ответа → 502 verifier_storage_failed', async () => {
    storageImpl = async () =>
      ({
        ok: true,
        status: 200,
        arrayBuffer: async () => {
          throw new TypeError('terminated');
        },
      }) as unknown as Response;
    const res = await POST(makeRequest());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'verifier_storage_failed' });
  });

  it('ошибка reject RPC маппится так же (409/403/404)', async () => {
    storageImpl = async () => new Response('', { status: 404 });
    rpcResults['comic_reject_content_verification'] = { data: null, error: { code: '42501', message: 'SELF_REVIEW_FORBIDDEN' } };
    const res = await POST(makeRequest());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'SELF_REVIEW_FORBIDDEN' });
  });
});

function jpegBytes(width: number, height: number): Uint8Array {
  const out = new Uint8Array(40);
  out.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 0);
  out.set([0xff, 0xc0, 0x00, 0x11, 0x08], 20);
  const dv = new DataView(out.buffer);
  dv.setUint16(25, height);
  dv.setUint16(27, width);
  return out;
}
