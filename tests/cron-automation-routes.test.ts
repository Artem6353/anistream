import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CRON/automation endpoints: fail-closed по секрету, никаких запусков задания
 * или обращений к Supabase без валидного AUTOMATION_CRON_SECRET; ошибки не
 * раскрывают внутренние детали, ответы не кешируются.
 */

const h = vi.hoisted(() => ({
  execute: vi.fn(),
  createAdmin: vi.fn(),
  createStore: vi.fn(),
  statusSnapshot: vi.fn(),
  summarize: vi.fn(),
  log: vi.fn(),
}));

vi.mock('@/lib/automation/jobs', () => ({ executeAutomationJob: h.execute }));
vi.mock('@/lib/automation/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/automation/store')>();
  return { ...actual, createSupabaseAutomationStore: h.createStore };
});
vi.mock('@/lib/automation/status', () => ({ summarizeAutomationStatus: h.summarize }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminSupabase: h.createAdmin }));
vi.mock('@/lib/logger', () => ({ log: h.log }));

import { POST as cronPOST } from '../app/api/cron/[job]/route';
import { GET as statusGET } from '../app/api/automation/status/route';

const SECRET = 'test-cron-secret';
const ORIGINAL_SECRET = process.env.AUTOMATION_CRON_SECRET;
const admin = { tag: 'fake-admin-client' };
const snapshot = { nowIso: '2026-12-28T10:00:00.000Z', runs: [] };
const summary = { generatedAt: snapshot.nowIso, health: 'idle' };

function cronRequest(job: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://app.test/api/cron/${encodeURIComponent(job)}`, { method: 'POST', headers });
}

function cronContext(job: string) {
  return { params: Promise.resolve({ job }) };
}

function statusRequest(headers: Record<string, string> = {}): Request {
  return new Request('https://app.test/api/automation/status', { headers });
}

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTOMATION_CRON_SECRET = SECRET;
  h.execute.mockResolvedValue({ job: 'deliveries', status: 'succeeded', processed: 1, sent: 1 });
  h.createAdmin.mockReturnValue(admin);
  h.statusSnapshot.mockResolvedValue(snapshot);
  h.createStore.mockReturnValue({ statusSnapshot: h.statusSnapshot });
  h.summarize.mockReturnValue(summary);
});

afterAll(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.AUTOMATION_CRON_SECRET;
  else process.env.AUTOMATION_CRON_SECRET = ORIGINAL_SECRET;
});

describe('POST /api/cron/[job]: fail-closed', () => {
  it('без AUTOMATION_CRON_SECRET оба эндпоинта отвечают 503 и ничего не запускают', async () => {
    delete process.env.AUTOMATION_CRON_SECRET;

    const cron = await cronPOST(cronRequest('deliveries', { 'x-cron-secret': 'anything' }), cronContext('deliveries'));
    expect(cron.status).toBe(503);
    expect(cron.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(cron)).toEqual({ error: 'Автоматизация не настроена: не задан секрет задания' });
    expect(h.execute).not.toHaveBeenCalled();

    const status = await statusGET(statusRequest({ authorization: 'Bearer anything' }));
    expect(status.status).toBe(503);
    expect(status.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(status)).toEqual({ error: 'Автоматизация не настроена: не задан секрет задания' });
    expect(h.createAdmin).not.toHaveBeenCalled();
    expect(h.createStore).not.toHaveBeenCalled();
  });

  it('пустой/пробельный секрет в env тоже считается ненастроенным (fail-closed)', async () => {
    process.env.AUTOMATION_CRON_SECRET = '   ';
    const res = await cronPOST(cronRequest('deliveries'), cronContext('deliveries'));
    expect(res.status).toBe(503);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('неверный, пустой или не-Bearer секрет → 401 до проверки имени задания', async () => {
    const badHeaders: Array<Record<string, string>> = [
      {},
      { 'x-cron-secret': '' },
      { 'x-cron-secret': 'wrong-secret' },
      { 'x-cron-secret': `${SECRET}-extra` },
      { authorization: 'Bearer wrong-secret' },
      { authorization: 'Bearer ' },
      { authorization: `Basic ${SECRET}` },
    ];
    for (const headers of badHeaders) {
      const res = await cronPOST(cronRequest('deliveries', headers), cronContext('deliveries'));
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await bodyOf(res)).toEqual({ error: 'Неверный секрет задания' });
    }
    // Даже неизвестное задание без секрета получает 401, а не 400.
    const unknown = await cronPOST(cronRequest('not-a-job'), cronContext('not-a-job'));
    expect(unknown.status).toBe(401);
    expect(h.execute).not.toHaveBeenCalled();

    const status = await statusGET(statusRequest({ authorization: 'Bearer wrong-secret' }));
    expect(status.status).toBe(401);
    expect(h.createAdmin).not.toHaveBeenCalled();
  });

  it('принимает x-cron-secret и Authorization: Bearer (без учёта регистра схемы)', async () => {
    const viaHeader = await cronPOST(cronRequest('deliveries', { 'x-cron-secret': `  ${SECRET}  ` }), cronContext('deliveries'));
    expect(viaHeader.status).toBe(200);
    expect(viaHeader.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(viaHeader)).toEqual({
      ok: true,
      result: { job: 'deliveries', status: 'succeeded', processed: 1, sent: 1 },
    });
    expect(h.execute).toHaveBeenCalledWith('deliveries');

    process.env.AUTOMATION_CRON_SECRET = `  ${SECRET}  `;
    const viaBearer = await cronPOST(cronRequest('releases', { authorization: `bearer ${SECRET}` }), cronContext('releases'));
    expect(viaBearer.status).toBe(200);
    expect(h.execute).toHaveBeenLastCalledWith('releases');
  });

  it('неизвестное задание с валидным секретом → 400 без запуска', async () => {
    for (const job of ['not-a-job', 'releases ', '../cleanup', 'DELIVERIES']) {
      const res = await cronPOST(cronRequest(job, { 'x-cron-secret': SECRET }), cronContext(job));
      expect(res.status, job).toBe(400);
      expect(await bodyOf(res)).toEqual({ error: 'Неизвестное задание автоматизации' });
    }
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('failed → 500 {ok:false}, partial/succeeded/skipped → 200 {ok:true}', async () => {
    h.execute.mockResolvedValueOnce({ job: 'cleanup', status: 'failed', errors: ['boom'] });
    const failed = await cronPOST(cronRequest('cleanup', { 'x-cron-secret': SECRET }), cronContext('cleanup'));
    expect(failed.status).toBe(500);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(failed)).toEqual({ ok: false, result: { job: 'cleanup', status: 'failed', errors: ['boom'] } });
    expect(h.log).not.toHaveBeenCalled();

    for (const status of ['partial', 'succeeded', 'skipped']) {
      h.execute.mockResolvedValueOnce({ job: 'digests', status, processed: 0 });
      const res = await cronPOST(cronRequest('digests', { 'x-cron-secret': SECRET }), cronContext('digests'));
      expect(res.status, status).toBe(200);
      expect(await bodyOf(res)).toEqual({ ok: true, result: { job: 'digests', status, processed: 0 } });
    }
  });

  it('supabase_not_configured → 503 без лога; прочие исключения → 500 без утечки деталей', async () => {
    h.execute.mockRejectedValueOnce(new Error('supabase_not_configured'));
    const notConfigured = await cronPOST(cronRequest('releases', { 'x-cron-secret': SECRET }), cronContext('releases'));
    expect(notConfigured.status).toBe(503);
    expect(notConfigured.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(notConfigured)).toEqual({ error: 'Supabase не настроен на сервере' });
    expect(h.log).not.toHaveBeenCalled();

    h.execute.mockRejectedValueOnce(new Error('internal detail'));
    const crashed = await cronPOST(cronRequest('releases', { 'x-cron-secret': SECRET }), cronContext('releases'));
    expect(crashed.status).toBe(500);
    expect(crashed.headers.get('cache-control')).toBe('no-store');
    const body = await bodyOf(crashed);
    expect(body).toEqual({ error: 'Задание завершилось с ошибкой' });
    expect(JSON.stringify(body)).not.toContain('internal detail');
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(SECRET);
    expect(h.log).toHaveBeenCalledWith('error', 'cron job crashed', {
      job: 'releases',
      error: 'internal detail',
    });
  });
});

describe('GET /api/automation/status: fail-closed', () => {
  const auth = { 'x-cron-secret': SECRET };

  it('без Supabase-клиента → 503, снимок не запрашивается', async () => {
    h.createAdmin.mockReturnValueOnce(null);
    const res = await statusGET(statusRequest(auth));
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(res)).toEqual({ error: 'Supabase не настроен на сервере' });
    expect(h.createStore).not.toHaveBeenCalled();
    expect(h.statusSnapshot).not.toHaveBeenCalled();
  });

  it('возвращает сводку без кеша и передаёт снимок в summarize', async () => {
    const res = await statusGET(statusRequest(auth));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(res)).toEqual({ ok: true, status: summary });
    expect(h.createStore).toHaveBeenCalledWith(admin);
    expect(h.statusSnapshot).toHaveBeenCalledTimes(1);
    const nowIso = h.statusSnapshot.mock.calls[0]?.[0] as string;
    expect(Number.isFinite(Date.parse(nowIso))).toBe(true);
    expect(h.summarize).toHaveBeenCalledWith(snapshot);
  });

  it('сбой снимка → 500 без деталей, в лог не попадает секрет', async () => {
    h.statusSnapshot.mockRejectedValueOnce(new Error('db exploded'));
    const res = await statusGET(statusRequest(auth));
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await bodyOf(res);
    expect(body).toEqual({ error: 'Не удалось получить статус автоматизации' });
    expect(JSON.stringify(body)).not.toContain('db exploded');
    expect(h.summarize).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledWith('error', 'automation status failed', { error: 'db exploded' });
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(SECRET);
  });
});