import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * POST /api/cron/comics-expiry (spec 6.3): fail-closed секрет, 404 при
 * отсутствии настройки, 401 при неверном заголовке, вызов
 * comics_internal.comic_sync_expiry через service_role.
 */

const h = vi.hoisted(() => ({ createClient: vi.fn(), rpc: vi.fn(), schema: vi.fn() }));

vi.mock('@supabase/supabase-js', () => ({ createClient: h.createClient }));

import { POST } from '../../app/api/cron/comics-expiry/route';

const ENV_KEYS = ['CRON_SECRET', 'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
const saved = new Map<string, string | undefined>();

let rpcResult: { data: unknown; error: unknown } | Error;

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  process.env['CRON_SECRET'] = 'cron-secret-value';
  process.env['NEXT_PUBLIC_SUPABASE_URL'] = 'https://staging.supabase.test';
  process.env['SUPABASE_SERVICE_KEY'] = 'service-key';
  rpcResult = { data: { expired_rights: 2, withdrawn_works: 1, hidden_chapters: 3 }, error: null };
  h.createClient.mockReset();
  h.rpc.mockReset();
  h.schema.mockReset();
  h.schema.mockImplementation(() => ({ rpc: h.rpc }));
  h.rpc.mockImplementation(async () => {
    if (rpcResult instanceof Error) throw rpcResult;
    return rpcResult;
  });
  h.createClient.mockImplementation(() => ({ schema: h.schema }));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    const v = saved.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function req(secret?: string | null): Request {
  const headers: Record<string, string> = {};
  if (secret !== null && secret !== undefined) headers['x-cron-secret'] = secret;
  return new Request('https://aninova.test/api/cron/comics-expiry', { method: 'POST', headers });
}

function expectNoStore(res: Response) {
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
}

describe('POST /api/cron/comics-expiry', () => {
  it('CRON_SECRET не задан → 404 not_found, БД не трогается', async () => {
    delete process.env['CRON_SECRET'];
    const res = await POST(req('anything'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
    expectNoStore(res);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('CRON_SECRET пустой/пробельный → 404', async () => {
    process.env['CRON_SECRET'] = '   ';
    const res = await POST(req(''));
    expect(res.status).toBe(404);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('без заголовка → 401 unauthorized', async () => {
    const res = await POST(req(null));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    expectNoStore(res);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('неверный секрет (в т.ч. префикс/другая длина) → 401', async () => {
    for (const wrong of ['wrong', 'cron-secret-valu', 'cron-secret-value-x', 'CRON-SECRET-VALUE']) {
      const res = await POST(req(wrong));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    }
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('верный секрет, но нет service-ключа → 503 not_configured', async () => {
    delete process.env['SUPABASE_SERVICE_KEY'];
    delete process.env['SUPABASE_SERVICE_ROLE_KEY'];
    const res = await POST(req('cron-secret-value'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'not_configured' });
    expectNoStore(res);
    expect(h.createClient).not.toHaveBeenCalled();
  });

  it('SUPABASE_SERVICE_ROLE_KEY принимается как альтернатива', async () => {
    delete process.env['SUPABASE_SERVICE_KEY'];
    process.env['SUPABASE_SERVICE_ROLE_KEY'] = 'role-key';
    const res = await POST(req('cron-secret-value'));
    expect(res.status).toBe(200);
    expect(h.createClient).toHaveBeenCalledWith('https://staging.supabase.test', 'role-key', expect.any(Object));
  });

  it('успех: вызывает comics_internal.comic_sync_expiry и отдаёт счётчики', async () => {
    const res = await POST(req('cron-secret-value'));
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(h.createClient).toHaveBeenCalledWith('https://staging.supabase.test', 'service-key', expect.any(Object));
    expect(h.schema).toHaveBeenCalledWith('comics_internal');
    expect(h.rpc).toHaveBeenCalledWith('comic_sync_expiry');
    expect(await res.json()).toEqual({ expired_rights: 2, withdrawn_works: 1, hidden_chapters: 3 });
  });

  it('нечисловые/отсутствующие поля результата → нули', async () => {
    rpcResult = { data: { expired_rights: '2' }, error: null };
    const res = await POST(req('cron-secret-value'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ expired_rights: 0, withdrawn_works: 0, hidden_chapters: 0 });
  });

  it('data = null → нули', async () => {
    rpcResult = { data: null, error: null };
    const res = await POST(req('cron-secret-value'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ expired_rights: 0, withdrawn_works: 0, hidden_chapters: 0 });
  });

  it('ошибка RPC → 502 expiry_sync_failed', async () => {
    rpcResult = { data: null, error: { code: '42501', message: 'permission denied' } };
    const res = await POST(req('cron-secret-value'));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'expiry_sync_failed' });
    expectNoStore(res);
  });

  it('исключение клиента → 502 expiry_sync_failed', async () => {
    rpcResult = new Error('socket hang up');
    const res = await POST(req('cron-secret-value'));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'expiry_sync_failed' });
  });

  it('route не раскрывает секрет и ошибки БД в теле', async () => {
    rpcResult = { data: null, error: { code: 'XX000', message: 'secret detail from db' } };
    const res = await POST(req('cron-secret-value'));
    const text = await res.text();
    expect(text).not.toContain('cron-secret-value');
    expect(text).not.toContain('secret detail from db');
  });
});
