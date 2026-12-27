import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Направление C: API-контракты центра уведомлений, настроек, Web Push подписок,
 * cron-заданий и мониторинга автоматизации. Supabase и задания замоканы:
 * реальные данные, письма и push-отправки не затрагиваются.
 */

vi.mock('@/lib/supabase/server', () => ({ createServerSupabase: vi.fn(), getServerUser: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/automation/jobs', () => ({ executeAutomationJob: vi.fn() }));
vi.mock('@/lib/automation/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/automation/store')>();
  return { ...actual, createSupabaseAutomationStore: vi.fn() };
});

import { createServerSupabase } from '@/lib/supabase/server';
import { createAdminSupabase } from '@/lib/supabase/admin';
import { createSupabaseAutomationStore } from '@/lib/automation/store';
import { executeAutomationJob } from '@/lib/automation/jobs';
import * as notificationsRoute from '@/app/api/notifications/route';
import * as preferencesRoute from '@/app/api/notifications/preferences/route';
import * as pushSubscriptionsRoute from '@/app/api/notifications/push/subscriptions/route';
import * as cronRoute from '@/app/api/cron/[job]/route';
import * as automationStatusRoute from '@/app/api/automation/status/route';
import { MAX_PUSH_SUBSCRIPTIONS } from '@/lib/notifications/push';

type Call = [string, unknown[]];

/** Цепочка PostgREST-вызовов: любой метод возвращает себя, await отдаёт следующий результат. */
function makeChain(results: unknown[], calls: Call[]) {
  let idx = 0;
  const next = () => {
    const value = results[Math.min(idx, results.length - 1)];
    idx += 1;
    return value;
  };
  // getUser всегда подтверждает сессию USER и не расходует очередь результатов.
  const resolved = (value: unknown): unknown =>
    new Proxy(function () {}, {
      get(_t, p) {
        if (p === 'then') return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => Promise.resolve(value).then(resolve, reject);
        return resolved(value);
      },
      apply() {
        return resolved(value);
      },
    });
  const thenFn = (resolve: (v: unknown) => void, reject: (e: unknown) => void) => Promise.resolve(next()).then(resolve, reject);
  const root: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return thenFn;
      return new Proxy(function () {}, {
        get(_t2, p) {
          if (p === 'then') return thenFn;
          return named(p);
        },
        apply(_t2, _this, args) {
          calls.push([String(prop), args as unknown[]]);
          if (prop === 'getUser') return resolved(AUTH_OK);
          return root;
        },
      });
    },
    apply() {
      return root;
    },
  });
  const named = (prop: PropertyKey): unknown =>
    new Proxy(function () {}, {
      get(_t, p) {
        if (p === 'then') return thenFn;
        return named(p);
      },
      apply(_t, _this, args) {
        calls.push([String(prop), args as unknown[]]);
        if (prop === 'getUser') return resolved(AUTH_OK);
        return root;
      },
    });
  return root as Record<string, unknown>;
}

function fakeSupabase(results: unknown[]) {
  const calls: Call[] = [];
  const root = makeChain(results, calls);
  const client = { from: root.from, rpc: root.rpc, auth: root.auth, storage: root.storage };
  return { client, calls };
}

const UID = '11111111-2222-4333-8444-555555555555';
const USER = { id: UID, email: 'alice@test.local', created_at: '2026-01-01T00:00:00.000Z', identities: [{ provider: 'email' }] };
const AUTH_OK = { data: { user: USER }, error: null };
const N1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const N2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const N3 = 'cccccccc-3333-4333-8333-333333333333';
const SUB_ID = 'dddddddd-4444-4444-8444-444444444444';
const CRON_SECRET = 'test-cron-secret-value';
const ENV_KEY = 'AUTOMATION_CRON_SECRET';
let savedCronSecret: string | undefined;

function mockSupabase(raw: unknown[] | null) {
  const fake = raw === null ? null : fakeSupabase(raw.length ? raw : [{}]);
  vi.mocked(createServerSupabase).mockResolvedValue(fake ? (fake.client as never) : null);
  return fake;
}

function jsonRequest(url: string, method: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${url}`, {
    method,
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function readBody<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

function notifRow(id: string, createdAt: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    type: 'new_episode',
    category: 'anime_releases',
    title: 'Вышла новая серия',
    body: 'Серия 1140 уже доступна',
    link: '/anime/one-piece',
    entity_kind: 'episode',
    entity_id: 'one-piece:1140',
    priority: 'normal',
    read_at: null,
    archived_at: null,
    cancelled_at: null,
    created_at: createdAt,
    ...overrides,
  };
}

const VALID_PUSH_BODY = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc123XYZ',
  keys: { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) },
  deviceLabel: 'Chrome · Windows',
};

beforeEach(() => {
  savedCronSecret = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
  vi.mocked(createServerSupabase).mockReset();
  vi.mocked(createAdminSupabase).mockReset();
  vi.mocked(createAdminSupabase).mockReturnValue(null);
  vi.mocked(createSupabaseAutomationStore).mockReset();
  vi.mocked(executeAutomationJob).mockReset();
});

afterEach(() => {
  if (savedCronSecret === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedCronSecret;
  vi.clearAllMocks();
});

describe('C API /api/notifications: список, фильтры, пагинация и счётчик', () => {
  it('гость получает 401 без обращения к таблицам', async () => {
    const fake = mockSupabase(null);
    const res = await notificationsRoute.GET(jsonRequest('/api/notifications', 'GET'));
    expect(res.status).toBe(401);
    expect(await readBody(res)).toEqual({ error: 'Требуется вход' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(fake).toBeNull();
  });

  it('GET отдаёт страницу, nextCursor и unreadCount; запрос ограничен пользователем и не отменёнными', async () => {
    const fake = mockSupabase([
      { data: [notifRow(N1, '2026-12-27T12:00:00.000Z'), notifRow(N2, '2026-12-27T11:00:00.000Z', { read_at: '2026-12-27T11:30:00.000Z' }), notifRow(N3, '2026-12-27T10:00:00.000Z')], error: null },
      { data: null, count: 7, error: null },
    ]);
    const res = await notificationsRoute.GET(jsonRequest('/api/notifications?limit=2', 'GET'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await readBody<{ ok: boolean; notifications: Array<{ id: string; read: boolean }>; unreadCount: number; nextCursor: string | null }>(res);
    expect(body.ok).toBe(true);
    expect(body.notifications.map((n) => n.id)).toEqual([N1, N2]);
    expect(body.notifications.map((n) => n.read)).toEqual([false, true]);
    expect(body.unreadCount).toBe(7);
    expect(body.nextCursor).toBe('2026-12-27T11:00:00.000Z');

    const calls = fake!.calls;
    expect(calls.some((c) => c[0] === 'eq' && c[1][0] === 'user_id' && c[1][1] === UID)).toBe(true);
    expect(calls.some((c) => c[0] === 'is' && c[1][0] === 'cancelled_at' && c[1][1] === null)).toBe(true);
    expect(calls.some((c) => c[0] === 'is' && c[1][0] === 'archived_at' && c[1][1] === null)).toBe(true);
    expect(calls.some((c) => c[0] === 'limit' && c[1][0] === 3)).toBe(true);
    expect(calls.some((c) => c[0] === 'order' && c[1][0] === 'created_at')).toBe(true);
    expect(calls.some((c) => c[0] === 'lt')).toBe(false);

    // Счётчик непрочитанных — отдельный запрос с count:'exact', head:true.
    const countSelect = calls.find((c) => c[0] === 'select' && (c[1][1] as { head?: boolean } | undefined)?.head === true);
    expect(countSelect).toBeDefined();
    expect(calls.some((c) => c[0] === 'eq' && c[1][0] === 'read_at')).toBe(false);
    expect(calls.some((c) => c[0] === 'is' && c[1][0] === 'read_at' && c[1][1] === null)).toBe(true);
  });

  it('GET: без hasMore nextCursor=null; при ошибке счётчика unreadCount считается по странице', async () => {
    mockSupabase([
      { data: [notifRow(N1, '2026-12-27T12:00:00.000Z'), notifRow(N2, '2026-12-27T11:00:00.000Z', { read_at: '2026-12-27T11:30:00.000Z' })], error: null },
      { data: null, count: null, error: { message: 'count failed' } },
    ]);
    const res = await notificationsRoute.GET(jsonRequest('/api/notifications', 'GET'));
    expect(res.status).toBe(200);
    const body = await readBody<{ notifications: unknown[]; nextCursor: string | null; unreadCount: number }>(res);
    expect(body.notifications).toHaveLength(2);
    expect(body.nextCursor).toBeNull();
    expect(body.unreadCount).toBe(1);
  });

  it('GET: фильтр unread и archived меняет условия; неизвестный фильтр трактуется как all', async () => {
    const unread = mockSupabase([{ data: [], error: null }, { data: null, count: 0, error: null }]);
    await notificationsRoute.GET(jsonRequest('/api/notifications?filter=unread', 'GET'));
    expect(unread!.calls.some((c) => c[0] === 'is' && c[1][0] === 'read_at' && c[1][1] === null)).toBe(true);
    expect(unread!.calls.some((c) => c[0] === 'not')).toBe(false);

    const archived = mockSupabase([{ data: [], error: null }, { data: null, count: 0, error: null }]);
    await notificationsRoute.GET(jsonRequest('/api/notifications?filter=archived', 'GET'));
    expect(archived!.calls.some((c) => c[0] === 'not' && c[1][0] === 'archived_at' && c[1][1] === 'is' && c[1][2] === null)).toBe(true);

    const fallback = mockSupabase([{ data: [], error: null }, { data: null, count: 0, error: null }]);
    await notificationsRoute.GET(jsonRequest('/api/notifications?filter=weird', 'GET'));
    expect(fallback!.calls.some((c) => c[0] === 'is' && c[1][0] === 'archived_at' && c[1][1] === null)).toBe(true);
  });

  it('GET: курсор применяется только валидный, limit ограничен 1..50, ошибка списка → 500', async () => {
    const cursor = '2026-12-27T11:00:00.000Z';
    const withCursor = mockSupabase([{ data: [], error: null }, { data: null, count: 0, error: null }]);
    await notificationsRoute.GET(jsonRequest(`/api/notifications?limit=999&cursor=${encodeURIComponent(cursor)}`, 'GET'));
    expect(withCursor!.calls.some((c) => c[0] === 'lt' && c[1][0] === 'created_at' && c[1][1] === cursor)).toBe(true);
    expect(withCursor!.calls.some((c) => c[0] === 'limit' && c[1][0] === 51)).toBe(true);

    const badCursor = mockSupabase([{ data: [], error: null }, { data: null, count: 0, error: null }]);
    await notificationsRoute.GET(jsonRequest('/api/notifications?limit=0&cursor=not-a-date', 'GET'));
    expect(badCursor!.calls.some((c) => c[0] === 'lt')).toBe(false);
    expect(badCursor!.calls.some((c) => c[0] === 'limit' && c[1][0] === 2)).toBe(true);

    const nanLimit = mockSupabase([{ data: [], error: null }, { data: null, count: 0, error: null }]);
    await notificationsRoute.GET(jsonRequest('/api/notifications?limit=abc', 'GET'));
    expect(nanLimit!.calls.some((c) => c[0] === 'limit' && c[1][0] === 21)).toBe(true);

    mockSupabase([{ data: null, error: { message: 'boom' } }]);
    const failed = await notificationsRoute.GET(jsonRequest('/api/notifications', 'GET'));
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ error: 'Не удалось загрузить уведомления' });
  });
});

describe('C API /api/notifications: PATCH и DELETE', () => {
  it('PATCH: read/unread/archive/unarchive обновляют только свои уведомления по списку id', async () => {
    const cases: Array<[string, string, (value: unknown) => boolean]> = [
      ['read', 'read_at', (v) => typeof v === 'string'],
      ['unread', 'read_at', (v) => v === null],
      ['archive', 'archived_at', (v) => typeof v === 'string'],
      ['unarchive', 'archived_at', (v) => v === null],
    ];
    for (const [action, key, check] of cases) {
      const fake = mockSupabase([{ data: [{ id: N1 }, { id: N2 }], error: null }]);
      const res = await notificationsRoute.PATCH(jsonRequest('/api/notifications', 'PATCH', { action, ids: [N1, N2, N1] }));
      expect(res.status).toBe(200);
      expect(await readBody(res)).toEqual({ ok: true, updated: 2 });
      const update = fake!.calls.find((c) => c[0] === 'update');
      expect(update).toBeDefined();
      const patch = update![1][0] as Record<string, unknown>;
      expect(Object.keys(patch)).toEqual([key]);
      expect(check(patch[key])).toBe(true);
      expect(fake!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'user_id' && c[1][1] === UID)).toBe(true);
      expect(fake!.calls.some((c) => c[0] === 'in' && c[1][0] === 'id' && JSON.stringify(c[1][1]) === JSON.stringify([N1, N2]))).toBe(true);
    }

    // Одно уведомление через {id}.
    const single = mockSupabase([{ data: [{ id: N1 }], error: null }]);
    const res = await notificationsRoute.PATCH(jsonRequest('/api/notifications', 'PATCH', { action: 'read', id: N1 }));
    expect(res.status).toBe(200);
    expect(single!.calls.some((c) => c[0] === 'in' && JSON.stringify(c[1][1]) === JSON.stringify([N1]))).toBe(true);
  });

  it('PATCH read_all / archive_all массово обновляют только непрочитанные/неархивные и не отменённые', async () => {
    const readAll = mockSupabase([{ data: [{ id: N1 }, { id: N2 }], error: null }]);
    const res = await notificationsRoute.PATCH(jsonRequest('/api/notifications', 'PATCH', { action: 'read_all' }));
    expect(res.status).toBe(200);
    expect(await readBody(res)).toEqual({ ok: true, updated: 2 });
    const update = readAll!.calls.find((c) => c[0] === 'update');
    expect(Object.keys(update![1][0] as Record<string, unknown>)).toEqual(['read_at']);
    const isCalls = readAll!.calls.filter((c) => c[0] === 'is').map((c) => [c[1][0], c[1][1]]);
    expect(isCalls).toEqual(expect.arrayContaining([['cancelled_at', null], ['read_at', null], ['archived_at', null]]));
    expect(readAll!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'user_id' && c[1][1] === UID)).toBe(true);
    expect(readAll!.calls.some((c) => c[0] === 'in')).toBe(false);

    const archiveAll = mockSupabase([{ data: [], error: null }]);
    const res2 = await notificationsRoute.PATCH(jsonRequest('/api/notifications', 'PATCH', { action: 'archive_all' }));
    expect(res2.status).toBe(200);
    expect(await readBody(res2)).toEqual({ ok: true, updated: 0 });
    const update2 = archiveAll!.calls.find((c) => c[0] === 'update');
    expect(Object.keys(update2![1][0] as Record<string, unknown>)).toEqual(['archived_at']);
    const isCalls2 = archiveAll!.calls.filter((c) => c[0] === 'is').map((c) => [c[1][0], c[1][1]]);
    expect(isCalls2).toEqual(expect.arrayContaining([['cancelled_at', null], ['archived_at', null]]));
    expect(isCalls2.some((c) => c[0] === 'read_at')).toBe(false);
  });

  it('PATCH: ошибки валидации → 400 без записи, ошибка БД → 500, гость → 401', async () => {
    const invalidBodies: unknown[] = [
      '{oops',
      null,
      [],
      {},
      { action: 'explode', id: N1 },
      { action: 'read' },
      { action: 'read', id: 'not-a-uuid' },
      { action: 'read', ids: [] },
      { action: 'read', ids: [N1, 'bad'] },
      { action: 'read', ids: Array.from({ length: 201 }, () => N1) },
    ];
    for (const body of invalidBodies) {
      const fake = mockSupabase([{ data: [], error: null }]);
      const res = await notificationsRoute.PATCH(jsonRequest('/api/notifications', 'PATCH', body));
      expect(res.status).toBe(400);
      expect(fake!.calls.some((c) => c[0] === 'update')).toBe(false);
    }

    const fake = mockSupabase([{ data: null, error: { message: 'db down' } }]);
    const failed = await notificationsRoute.PATCH(jsonRequest('/api/notifications', 'PATCH', { action: 'read', id: N1 }));
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ error: 'Не удалось обновить уведомления' });
    expect(fake!.calls.some((c) => c[0] === 'update')).toBe(true);

    mockSupabase(null);
    const guest = await notificationsRoute.PATCH(jsonRequest('/api/notifications', 'PATCH', { action: 'read_all' }));
    expect(guest.status).toBe(401);
  });

  it('DELETE ?id и {ids}: удаляет только свои записи; ошибки валидации и БД', async () => {
    const byQuery = mockSupabase([{ data: [{ id: N1 }], error: null }]);
    const res = await notificationsRoute.DELETE(jsonRequest(`/api/notifications?id=${N1}`, 'DELETE'));
    expect(res.status).toBe(200);
    expect(await readBody(res)).toEqual({ ok: true, deleted: 1 });
    expect(byQuery!.calls.some((c) => c[0] === 'delete')).toBe(true);
    expect(byQuery!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'user_id' && c[1][1] === UID)).toBe(true);
    expect(byQuery!.calls.some((c) => c[0] === 'in' && c[1][0] === 'id' && JSON.stringify(c[1][1]) === JSON.stringify([N1]))).toBe(true);

    const byIds = mockSupabase([{ data: [{ id: N1 }, { id: N2 }], error: null }]);
    const res2 = await notificationsRoute.DELETE(jsonRequest('/api/notifications', 'DELETE', { ids: [N1, N2] }));
    expect(res2.status).toBe(200);
    expect(await readBody(res2)).toEqual({ ok: true, deleted: 2 });
    expect(byIds!.calls.some((c) => c[0] === 'in' && c[1][0] === 'id' && JSON.stringify(c[1][1]) === JSON.stringify([N1, N2]))).toBe(true);

    const byBodyId = mockSupabase([{ data: [], error: null }]);
    const res3 = await notificationsRoute.DELETE(jsonRequest('/api/notifications', 'DELETE', { id: N3 }));
    expect(res3.status).toBe(200);
    expect(await readBody(res3)).toEqual({ ok: true, deleted: 0 });
    expect(byBodyId!.calls.some((c) => c[0] === 'in' && JSON.stringify(c[1][1]) === JSON.stringify([N3]))).toBe(true);

    for (const [url, body] of [
      ['/api/notifications', undefined],
      ['/api/notifications', { ids: [] }],
      ['/api/notifications', { ids: [N1, 'bad'] }],
      ['/api/notifications?id=bad', undefined],
      ['/api/notifications', '{oops'],
    ] as Array<[string, unknown]>) {
      const fake = mockSupabase([{ data: [], error: null }]);
      const invalid = await notificationsRoute.DELETE(jsonRequest(url, 'DELETE', body));
      expect(invalid.status).toBe(400);
      expect(fake!.calls.some((c) => c[0] === 'delete')).toBe(false);
    }

    mockSupabase([{ data: null, error: { message: 'db down' } }]);
    const failed = await notificationsRoute.DELETE(jsonRequest(`/api/notifications?id=${N1}`, 'DELETE'));
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ error: 'Не удалось удалить уведомления' });

    mockSupabase(null);
    const guest = await notificationsRoute.DELETE(jsonRequest(`/api/notifications?id=${N1}`, 'DELETE'));
    expect(guest.status).toBe(401);
  });
});

describe('C API /api/notifications/preferences: настройки категорий, каналов и доставки', () => {
  it('GET объединяет строки категорий с дефолтами и возвращает настройки доставки', async () => {
    mockSupabase([
      { data: [{ category: 'follows', channel: 'push', enabled: true, mode: 'digest' }], error: null },
      {
        data: {
          timezone: 'Asia/Tokyo',
          quiet_enabled: true,
          quiet_start: '22:00',
          quiet_end: '07:00',
          digest_enabled: true,
          digest_time: '10:30',
          push_enabled: true,
          email_enabled: false,
          max_per_hour: 20,
          max_per_day: 100,
        },
        error: null,
      },
    ]);
    const res = await preferencesRoute.GET();
    expect(res.status).toBe(200);
    const body = await readBody<{ ok: boolean; preferences: Record<string, Record<string, { enabled: boolean; mode: string }>>; settings: Record<string, unknown> }>(res);
    expect(body.ok).toBe(true);
    expect(body.preferences.follows.push).toEqual({ enabled: true, mode: 'digest' });
    expect(body.preferences.follows.in_app).toEqual({ enabled: true, mode: 'instant' });
    expect(body.preferences.follows.email).toEqual({ enabled: false, mode: 'instant' });
    expect(body.settings).toMatchObject({
      timezone: 'Asia/Tokyo',
      quietEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
      digestEnabled: true,
      digestTime: '10:30',
      pushEnabled: true,
      emailEnabled: false,
      maxPerHour: 20,
      maxPerDay: 100,
    });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('GET: гость → 401, ошибка загрузки → 500', async () => {
    mockSupabase(null);
    expect((await preferencesRoute.GET()).status).toBe(401);
    const fake = mockSupabase([
      { data: null, error: { message: 'db down' } },
      { data: null, error: null },
    ]);
    const failed = await preferencesRoute.GET();
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ error: 'Не удалось загрузить настройки уведомлений' });
    expect(fake!.calls.filter((c) => c[0] === 'upsert')).toHaveLength(0);
  });

  it('PATCH только preferences: upsert только затронутого канала с onConflict', async () => {
    const fake = mockSupabase([
      { data: [{ category: 'follows', channel: 'push', enabled: false, mode: 'digest' }], error: null },
      { data: null, error: null },
      { data: null, error: null },
    ]);
    const res = await preferencesRoute.PATCH(
      jsonRequest('/api/notifications/preferences', 'PATCH', { preferences: { follows: { push: { enabled: true } }, system: { email: { enabled: true, mode: 'digest' } } } }),
    );
    expect(res.status).toBe(200);
    const body = await readBody<{ ok: boolean; preferences: Record<string, Record<string, { enabled: boolean; mode: string }>>; settings: Record<string, unknown> }>(res);
    expect(body.ok).toBe(true);
    expect(body.preferences.follows.push).toEqual({ enabled: true, mode: 'digest' });
    expect(body.preferences.system.email).toEqual({ enabled: true, mode: 'digest' });
    expect(body.preferences.follows.in_app).toEqual({ enabled: true, mode: 'instant' });

    const upserts = fake!.calls.filter((c) => c[0] === 'upsert');
    expect(upserts).toHaveLength(1);
    const rows = upserts[0][1][0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ user_id: UID, category: 'follows', channel: 'push', enabled: true, mode: 'digest' }),
        expect.objectContaining({ user_id: UID, category: 'system', channel: 'email', enabled: true, mode: 'digest' }),
      ]),
    );
    expect(upserts[0][1][1]).toEqual({ onConflict: 'user_id,category,channel' });
  });

  it('PATCH preferences + settings: два upsert, настройки доставки валидируются и сохраняются', async () => {
    const fake = mockSupabase([
      { data: [], error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null },
    ]);
    const res = await preferencesRoute.PATCH(
      jsonRequest('/api/notifications/preferences', 'PATCH', {
        preferences: { clubs: { in_app: { enabled: false } } },
        settings: { timezone: 'Asia/Tokyo', quietEnabled: true, quietStart: '22:30', quietEnd: '07:15', digestEnabled: true, digestTime: '10:00', pushEnabled: true, maxPerHour: 30, maxPerDay: 150 },
      }),
    );
    expect(res.status).toBe(200);
    const body = await readBody<{ ok: boolean; preferences: Record<string, Record<string, { enabled: boolean; mode: string }>>; settings: Record<string, unknown> }>(res);
    expect(body.preferences.clubs.in_app.enabled).toBe(false);
    expect(body.settings).toMatchObject({ timezone: 'Asia/Tokyo', quietEnabled: true, quietStart: '22:30', quietEnd: '07:15', digestTime: '10:00', pushEnabled: true, maxPerHour: 30, maxPerDay: 150 });

    const upserts = fake!.calls.filter((c) => c[0] === 'upsert');
    expect(upserts).toHaveLength(2);
    expect(upserts[0][1][1]).toEqual({ onConflict: 'user_id,category,channel' });
    expect(upserts[1][1][1]).toEqual({ onConflict: 'user_id' });
    expect(upserts[1][1][0]).toMatchObject({ user_id: UID, timezone: 'Asia/Tokyo', quiet_enabled: true, quiet_start: '22:30', quiet_end: '07:15', digest_enabled: true, digest_time: '10:00', push_enabled: true, max_per_hour: 30, max_per_day: 150 });
  });

  it('PATCH атомарно отклоняет некорректные/неизвестные поля до любой записи', async () => {
    const invalidBodies: unknown[] = [
      '{oops',
      {},
      { preferences: {} , extra: 1 },
      { preferences: { unknown_category: { push: { enabled: true } } } },
      { preferences: { follows: { sms: { enabled: true } } } },
      { preferences: { follows: { push: { enabled: 'yes' } } } },
      { preferences: { follows: { push: { mode: 'weekly' } } } },
      { preferences: { follows: { push: { unknown: 1 } } } },
      { preferences: { follows: { push: { enabled: true } } }, settings: { timezone: 'Invalid/Zone' } },
      { preferences: { follows: { push: { enabled: true } } }, settings: { maxPerHour: 0 } },
      { preferences: { follows: { push: { enabled: true } } }, settings: { unknown: 1 } },
      { settings: { quietEnabled: 'true' } },
    ];
    for (const body of invalidBodies) {
      const fake = mockSupabase([
        { data: [], error: null },
        { data: null, error: null },
        { data: null, error: null },
        { data: null, error: null },
      ]);
      const res = await preferencesRoute.PATCH(jsonRequest('/api/notifications/preferences', 'PATCH', body));
      expect(res.status).toBe(400);
      expect(fake!.calls.some((c) => c[0] === 'upsert')).toBe(false);
    }
  });

  it('PATCH: ошибки БД при загрузке/сохранении → 500, гость → 401', async () => {
    mockSupabase([
      { data: null, error: { message: 'db down' } },
      { data: null, error: null },
    ]);
    const loadFailed = await preferencesRoute.PATCH(jsonRequest('/api/notifications/preferences', 'PATCH', { settings: { quietEnabled: true } }));
    expect(loadFailed.status).toBe(500);
    expect(await readBody(loadFailed)).toEqual({ error: 'Не удалось загрузить настройки уведомлений' });

    const prefFail = mockSupabase([
      { data: [], error: null },
      { data: null, error: null },
      { data: null, error: { message: 'upsert failed' } },
      { data: null, error: null },
    ]);
    const prefFailed = await preferencesRoute.PATCH(
      jsonRequest('/api/notifications/preferences', 'PATCH', { preferences: { follows: { push: { enabled: true } } }, settings: { quietEnabled: true } }),
    );
    expect(prefFailed.status).toBe(500);
    expect(await readBody(prefFailed)).toEqual({ error: 'Не удалось сохранить настройки категорий' });
    expect(prefFail!.calls.filter((c) => c[0] === 'upsert')).toHaveLength(1);

    mockSupabase([
      { data: [], error: null },
      { data: null, error: null },
      { data: null, error: { message: 'upsert failed' } },
    ]);
    const settingsFailed = await preferencesRoute.PATCH(jsonRequest('/api/notifications/preferences', 'PATCH', { settings: { quietEnabled: true } }));
    expect(settingsFailed.status).toBe(500);
    expect(await readBody(settingsFailed)).toEqual({ error: 'Не удалось сохранить настройки доставки' });

    mockSupabase(null);
    expect((await preferencesRoute.PATCH(jsonRequest('/api/notifications/preferences', 'PATCH', { settings: { quietEnabled: true } }))).status).toBe(401);
  });
});

describe('C API /api/notifications/push/subscriptions: устройства и RPC-регистрация', () => {
  it('GET возвращает список устройств без endpoint и ключей шифрования', async () => {
    const fake = mockSupabase([
      {
        data: [
          { id: SUB_ID, device_label: 'Chrome · Windows', user_agent: 'Mozilla/5.0', created_at: '2026-12-27T10:00:00.000Z', last_success_at: null, last_failure_at: null, expired_at: null, disabled_at: null },
        ],
        error: null,
      },
    ]);
    const res = await pushSubscriptionsRoute.GET();
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    expect(text).not.toContain('endpoint');
    expect(text).not.toContain('p256dh');
    expect(text).not.toContain('auth');
    const body = (await res.json()) as { ok: boolean; subscriptions: Array<Record<string, unknown>>; limit: number };
    expect(body.ok).toBe(true);
    expect(body.limit).toBe(MAX_PUSH_SUBSCRIPTIONS);
    expect(body.subscriptions).toHaveLength(1);
    expect(body.subscriptions[0]).toMatchObject({ id: SUB_ID, deviceLabel: 'Chrome · Windows', expired: false, disabled: false });
    const select = fake!.calls.find((c) => c[0] === 'select');
    expect(String(select![1][0])).not.toContain('endpoint');
    expect(String(select![1][0])).not.toContain('p256dh');
    expect(fake!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'user_id' && c[1][1] === UID)).toBe(true);
  });

  it('GET: гость → 401, ошибка БД → 500', async () => {
    mockSupabase(null);
    expect((await pushSubscriptionsRoute.GET()).status).toBe(401);
    mockSupabase([{ data: null, error: { message: 'db down' } }]);
    const failed = await pushSubscriptionsRoute.GET();
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ error: 'Не удалось загрузить устройства' });
  });

  it('POST регистрирует подписку через RPC push_subscription_register и возвращает 201', async () => {
    const fake = mockSupabase([{ data: { id: SUB_ID }, error: null }]);
    const res = await pushSubscriptionsRoute.POST(
      jsonRequest('/api/notifications/push/subscriptions', 'POST', { ...VALID_PUSH_BODY, deviceLabel: '  Chrome   ·  Windows  ' }, { 'user-agent': 'Mozilla/5.0 Test' }),
    );
    expect(res.status).toBe(201);
    expect(await readBody(res)).toEqual({ ok: true, subscriptionId: SUB_ID, userId: UID });
    const rpc = fake!.calls.find((c) => c[0] === 'rpc');
    expect(rpc).toBeDefined();
    expect(rpc![1][0]).toBe('push_subscription_register');
    expect(rpc![1][1]).toMatchObject({
      p_endpoint: VALID_PUSH_BODY.endpoint,
      p_p256dh: VALID_PUSH_BODY.keys.p256dh,
      p_auth: VALID_PUSH_BODY.keys.auth,
      p_user_agent: 'Mozilla/5.0 Test',
      p_label: 'Chrome · Windows',
    });
  });

  it('POST: невалидная подписка → 400 без RPC, ошибки RPC классифицируются', async () => {
    for (const body of [
      { ...VALID_PUSH_BODY, endpoint: 'http://fcm.googleapis.com/x' },
      { ...VALID_PUSH_BODY, endpoint: 'https://localhost/x' },
      { ...VALID_PUSH_BODY, keys: { p256dh: 'short', auth: VALID_PUSH_BODY.keys.auth } },
      { ...VALID_PUSH_BODY, deviceLabel: 'x'.repeat(61) },
      {},
    ]) {
      const fake = mockSupabase([{ data: null, error: null }]);
      const res = await pushSubscriptionsRoute.POST(jsonRequest('/api/notifications/push/subscriptions', 'POST', body));
      expect(res.status).toBe(400);
      expect(fake!.calls.some((c) => c[0] === 'rpc')).toBe(false);
    }

    const scenarios: Array<[{ message: string }, number, string]> = [
      [{ message: 'too many subscriptions for user' }, 409, `Достигнут лимит устройств (${MAX_PUSH_SUBSCRIPTIONS}). Удалите лишнее устройство.`],
      [{ message: 'invalid subscription payload' }, 400, 'Некорректная подписка'],
      [{ message: 'authentication required' }, 401, 'Требуется вход'],
      [{ message: 'unexpected db error' }, 500, 'Не удалось сохранить подписку'],
    ];
    for (const [error, status, message] of scenarios) {
      mockSupabase([{ data: null, error }]);
      const res = await pushSubscriptionsRoute.POST(jsonRequest('/api/notifications/push/subscriptions', 'POST', VALID_PUSH_BODY));
      expect(res.status).toBe(status);
      expect(await readBody(res)).toEqual({ error: message });
    }

    mockSupabase(null);
    expect((await pushSubscriptionsRoute.POST(jsonRequest('/api/notifications/push/subscriptions', 'POST', VALID_PUSH_BODY))).status).toBe(401);
  });

  it('DELETE по id/endpoint удаляет только устройство пользователя; 404/400/500', async () => {
    const byId = mockSupabase([{ data: [{ id: SUB_ID }], error: null }]);
    const res = await pushSubscriptionsRoute.DELETE(jsonRequest(`/api/notifications/push/subscriptions?id=${SUB_ID}`, 'DELETE'));
    expect(res.status).toBe(200);
    expect(await readBody(res)).toEqual({ ok: true, removed: 1 });
    expect(byId!.calls.some((c) => c[0] === 'delete')).toBe(true);
    expect(byId!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'user_id' && c[1][1] === UID)).toBe(true);
    expect(byId!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'id' && c[1][1] === SUB_ID)).toBe(true);

    const byEndpoint = mockSupabase([{ data: [{ id: SUB_ID }], error: null }]);
    const res2 = await pushSubscriptionsRoute.DELETE(
      jsonRequest(`/api/notifications/push/subscriptions?endpoint=${encodeURIComponent(VALID_PUSH_BODY.endpoint)}`, 'DELETE'),
    );
    expect(res2.status).toBe(200);
    expect(byEndpoint!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'endpoint' && c[1][1] === VALID_PUSH_BODY.endpoint)).toBe(true);

    const byBody = mockSupabase([{ data: [{ id: SUB_ID }], error: null }]);
    const res3 = await pushSubscriptionsRoute.DELETE(jsonRequest('/api/notifications/push/subscriptions', 'DELETE', { endpoint: VALID_PUSH_BODY.endpoint }));
    expect(res3.status).toBe(200);
    expect(byBody!.calls.some((c) => c[0] === 'eq' && c[1][0] === 'endpoint' && c[1][1] === VALID_PUSH_BODY.endpoint)).toBe(true);

    mockSupabase([{ data: [], error: null }]);
    const missing = await pushSubscriptionsRoute.DELETE(jsonRequest(`/api/notifications/push/subscriptions?id=${SUB_ID}`, 'DELETE'));
    expect(missing.status).toBe(404);
    expect(await readBody(missing)).toEqual({ error: 'Устройство не найдено' });

    for (const [url, body] of [
      ['/api/notifications/push/subscriptions', undefined],
      ['/api/notifications/push/subscriptions?id=bad', undefined],
      ['/api/notifications/push/subscriptions?endpoint=http%3A%2F%2Fexample.com', undefined],
      ['/api/notifications/push/subscriptions?endpoint=https%3A%2F%2Fa', undefined],
      ['/api/notifications/push/subscriptions', { endpoint: 'http://evil.example/abc' }],
    ] as Array<[string, unknown]>) {
      const fake = mockSupabase([{ data: [], error: null }]);
      const invalid = await pushSubscriptionsRoute.DELETE(jsonRequest(url, 'DELETE', body));
      expect(invalid.status).toBe(400);
      expect(fake!.calls.some((c) => c[0] === 'delete')).toBe(false);
    }

    mockSupabase([{ data: null, error: { message: 'db down' } }]);
    const failed = await pushSubscriptionsRoute.DELETE(jsonRequest(`/api/notifications/push/subscriptions?id=${SUB_ID}`, 'DELETE'));
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ error: 'Не удалось удалить устройство' });

    mockSupabase(null);
    expect((await pushSubscriptionsRoute.DELETE(jsonRequest(`/api/notifications/push/subscriptions?id=${SUB_ID}`, 'DELETE'))).status).toBe(401);
  });
});

describe('C API /api/cron/[job]: fail-closed секрет, валидация задания, коды результата', () => {
  const ctx = (job: string) => ({ params: Promise.resolve({ job }) });
  const jobResult = (status: 'succeeded' | 'partial' | 'skipped' | 'failed') => ({
    job: 'deliveries' as const,
    status,
    processed: 3,
    created: 1,
    sent: 1,
    skipped: 1,
    failed: 0,
    dead: 0,
    errors: [] as string[],
  });

  it('без AUTOMATION_CRON_SECRET → 503; неверный секрет → 401; гость не запускает задание', async () => {
    const noSecret = await cronRoute.POST(jsonRequest('/api/cron/releases', 'POST'), ctx('releases'));
    expect(noSecret.status).toBe(503);
    expect(await readBody(noSecret)).toEqual({ error: 'Автоматизация не настроена: не задан секрет задания' });

    process.env[ENV_KEY] = CRON_SECRET;
    const wrongHeaders: Record<string, string>[] = [{}, { 'x-cron-secret': 'wrong' }, { authorization: 'Bearer wrong' }];
    for (const headers of wrongHeaders) {
      const res = await cronRoute.POST(jsonRequest('/api/cron/releases', 'POST', undefined, headers), ctx('releases'));
      expect(res.status).toBe(401);
      expect(await readBody(res)).toEqual({ error: 'Неверный секрет задания' });
    }
    expect(vi.mocked(executeAutomationJob)).not.toHaveBeenCalled();
  });

  it('неизвестное задание → 400; x-cron-secret и Bearer принимаются', async () => {
    process.env[ENV_KEY] = CRON_SECRET;
    const unknown = await cronRoute.POST(jsonRequest('/api/cron/explode', 'POST', undefined, { 'x-cron-secret': CRON_SECRET }), ctx('explode'));
    expect(unknown.status).toBe(400);
    expect(await readBody(unknown)).toEqual({ error: 'Неизвестное задание автоматизации' });
    expect(executeAutomationJob).not.toHaveBeenCalled();

    vi.mocked(executeAutomationJob).mockResolvedValue(jobResult('succeeded'));
    const byHeader = await cronRoute.POST(jsonRequest('/api/cron/deliveries', 'POST', undefined, { 'x-cron-secret': CRON_SECRET }), ctx('deliveries'));
    expect(byHeader.status).toBe(200);
    expect(await readBody(byHeader)).toEqual({ ok: true, result: jobResult('succeeded') });
    expect(byHeader.headers.get('cache-control')).toBe('no-store');

    const byBearer = await cronRoute.POST(jsonRequest('/api/cron/deliveries', 'POST', undefined, { authorization: `Bearer ${CRON_SECRET}` }), ctx('deliveries'));
    expect(byBearer.status).toBe(200);
    expect(executeAutomationJob).toHaveBeenCalledTimes(2);
    expect(executeAutomationJob).toHaveBeenNthCalledWith(1, 'deliveries');
  });

  it('succeeded/partial/skipped → 200 ok:true; failed → 500 ok:false; не настроенный Supabase → 503', async () => {
    process.env[ENV_KEY] = CRON_SECRET;
    for (const status of ['succeeded', 'partial', 'skipped'] as const) {
      vi.mocked(executeAutomationJob).mockResolvedValue(jobResult(status));
      const res = await cronRoute.POST(jsonRequest('/api/cron/deliveries', 'POST', undefined, { 'x-cron-secret': CRON_SECRET }), ctx('deliveries'));
      expect(res.status).toBe(200);
      expect(await readBody(res)).toEqual({ ok: true, result: jobResult(status) });
    }
    vi.mocked(executeAutomationJob).mockResolvedValue(jobResult('failed'));
    const failed = await cronRoute.POST(jsonRequest('/api/cron/deliveries', 'POST', undefined, { 'x-cron-secret': CRON_SECRET }), ctx('deliveries'));
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ ok: false, result: jobResult('failed') });

    vi.mocked(executeAutomationJob).mockRejectedValue(new Error('supabase_not_configured'));
    const notConfigured = await cronRoute.POST(jsonRequest('/api/cron/deliveries', 'POST', undefined, { 'x-cron-secret': CRON_SECRET }), ctx('deliveries'));
    expect(notConfigured.status).toBe(503);
    expect(await readBody(notConfigured)).toEqual({ error: 'Supabase не настроен на сервере' });

    vi.mocked(executeAutomationJob).mockRejectedValue(new Error('unexpected crash'));
    const crash = await cronRoute.POST(jsonRequest('/api/cron/deliveries', 'POST', undefined, { 'x-cron-secret': CRON_SECRET }), ctx('deliveries'));
    expect(crash.status).toBe(500);
    expect(await readBody(crash)).toEqual({ error: 'Задание завершилось с ошибкой' });
  });
});

describe('C API /api/automation/status: мониторинг за секретом cron', () => {
  const snapshot = (overrides: Record<string, unknown> = {}) => ({
    nowIso: '2026-12-27T12:00:00.000Z',
    runs: [
      { job: 'releases', status: 'succeeded', started_at: '2026-12-27T11:00:00.000Z', finished_at: '2026-12-27T11:05:00.000Z', processed: 3, failed_count: 0, dead_count: 0 },
      { job: 'deliveries', status: 'succeeded', started_at: '2026-12-27T11:10:00.000Z', finished_at: '2026-12-27T11:11:00.000Z', processed: 1, failed_count: 0, dead_count: 0 },
      { job: 'digests', status: 'succeeded', started_at: '2026-12-27T11:20:00.000Z', finished_at: '2026-12-27T11:21:00.000Z', processed: 0, failed_count: 0, dead_count: 0 },
      { job: 'cleanup', status: 'succeeded', started_at: '2026-12-27T11:30:00.000Z', finished_at: '2026-12-27T11:31:00.000Z', processed: 2, failed_count: 0, dead_count: 0 },
    ],
    pendingDeliveries: 0,
    failedDeliveries: 0,
    deadDeliveries: 0,
    pendingDigests: 0,
    unprocessedReleaseEvents: 0,
    deadLetters: 0,
    activeLocks: 0,
    ...overrides,
  });

  it('без секрета → 503, неверный секрет → 401, без Supabase admin → 503', async () => {
    const noSecret = await automationStatusRoute.GET(jsonRequest('/api/automation/status', 'GET'));
    expect(noSecret.status).toBe(503);
    process.env[ENV_KEY] = CRON_SECRET;
    const wrong = await automationStatusRoute.GET(jsonRequest('/api/automation/status', 'GET', undefined, { 'x-cron-secret': 'wrong' }));
    expect(wrong.status).toBe(401);
    const noAdmin = await automationStatusRoute.GET(jsonRequest('/api/automation/status', 'GET', undefined, { 'x-cron-secret': CRON_SECRET }));
    expect(noAdmin.status).toBe(503);
    expect(await readBody(noAdmin)).toEqual({ error: 'Supabase не настроен на сервере' });
  });

  it('возвращает ok + сводку статуса и счётчики; ошибка хранилища → 500', async () => {
    process.env[ENV_KEY] = CRON_SECRET;
    vi.mocked(createAdminSupabase).mockReturnValue({} as never);
    const statusSnapshot = vi.fn(async (nowIso: string) => {
      void nowIso;
      return snapshot();
    });
    vi.mocked(createSupabaseAutomationStore).mockReturnValue({ statusSnapshot } as never);

    const res = await automationStatusRoute.GET(jsonRequest('/api/automation/status', 'GET', undefined, { authorization: `Bearer ${CRON_SECRET}` }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await readBody<{ ok: boolean; status: { health: string; staleJobs: string[]; counters: Record<string, number>; lastSuccessByJob: Record<string, unknown> } }>(res);
    expect(body.ok).toBe(true);
    expect(body.status.health).toBe('ok');
    expect(body.status.staleJobs).toEqual([]);
    expect(body.status.counters).toMatchObject({ pendingDeliveries: 0, failedDeliveries: 0, deadDeliveries: 0, deadLetters: 0 });
    expect(body.status.lastSuccessByJob.releases).toMatchObject({ job: 'releases', processed: 3, ok: true });
    expect(statusSnapshot).toHaveBeenCalledTimes(1);
    expect(typeof statusSnapshot.mock.calls[0][0]).toBe('string');

    vi.mocked(createSupabaseAutomationStore).mockReturnValue({
      statusSnapshot: vi.fn(async () => {
        throw new Error('db down');
      }),
    } as never);
    const failed = await automationStatusRoute.GET(jsonRequest('/api/automation/status', 'GET', undefined, { 'x-cron-secret': CRON_SECRET }));
    expect(failed.status).toBe(500);
    expect(await readBody(failed)).toEqual({ error: 'Не удалось получить статус автоматизации' });
  });
});
