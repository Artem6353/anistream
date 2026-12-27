import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Направление A: API-контракты (auth, профиль, библиотека, прогресс, списки, приватность,
 * экспорт и удаление аккаунта). Supabase замокан: ни один реальный запрос/аккаунт не затрагивается.
 */

vi.mock('@/lib/supabase/env', () => ({ supabaseConfigured: vi.fn(() => true) }));
vi.mock('@/lib/supabase/server', () => ({ createServerSupabase: vi.fn(), getServerUser: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createAdminSupabase: vi.fn() }));
vi.mock('@/lib/account/data', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/account/data')>();
  return { ...actual, loadAccountBundle: vi.fn(), loadPublicProfile: vi.fn(), loadPublicLibrary: vi.fn() };
});

import { createServerSupabase } from '@/lib/supabase/server';
import { createAdminSupabase } from '@/lib/supabase/admin';
import { supabaseConfigured } from '@/lib/supabase/env';
import { loadAccountBundle, loadPublicLibrary, loadPublicProfile } from '@/lib/account/data';
import * as loginRoute from '@/app/api/auth/login/route';
import * as registerRoute from '@/app/api/auth/register/route';
import * as resendRoute from '@/app/api/auth/resend/route';
import * as recoveryRoute from '@/app/api/auth/recovery/route';
import * as changePasswordRoute from '@/app/api/auth/change-password/route';
import * as profileRoute from '@/app/api/profile/route';
import * as deleteRoute from '@/app/api/account/delete/route';
import * as exportRoute from '@/app/api/account/export/route';
import * as libraryItemsRoute from '@/app/api/library/items/route';
import * as progressRoute from '@/app/api/progress/route';
import * as listsRoute from '@/app/api/lists/route';
import * as listByIdRoute from '@/app/api/lists/[id]/route';
import * as listItemsRoute from '@/app/api/lists/[id]/items/route';
import * as userRoute from '@/app/api/users/[username]/route';
import * as userLibraryRoute from '@/app/api/users/[username]/library/route';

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
  const root: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return thenFn;
      return named(prop);
    },
    apply() {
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
const USER = {
  id: UID,
  email: 'alice@test.local',
  created_at: '2026-01-01T00:00:00.000Z',
  identities: [{ provider: 'email' }] as Array<{ provider: string }>,
};
const AUTH_OK = { data: { user: USER }, error: null };
const LIST_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const LIST_ROW = {
  id: LIST_ID,
  title: 'Лучшие сёнены',
  description: '',
  is_public: false,
  created_at: '2026-12-27T10:00:00.000Z',
  updated_at: '2026-12-27T10:00:00.000Z',
};
const PROFILE_ROW = {
  username: 'alice',
  display_name: 'Алиса',
  bio: 'Люблю аниме',
  avatar_url: null,
  banner_url: null,
  visibility: 'public',
  language: 'ru',
  timezone: 'Europe/Moscow',
  settings: { theme: 'dark' },
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-12-27T10:00:00.000Z',
};

function mockSupabase(raw: unknown[] | null) {
  // getUser теперь не расходует очередь — убираем ведущий AUTH_OK из сценариев.
  const results = raw && raw[0] === AUTH_OK ? raw.slice(1) : raw;
  const fake = results === null ? null : fakeSupabase(results.length ? results : [{}]);
  vi.mocked(createServerSupabase).mockResolvedValue(fake ? (fake.client as never) : null);
  return fake;
}

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(`http://localhost${url}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

beforeEach(() => {
  vi.mocked(supabaseConfigured).mockReturnValue(true);
  vi.mocked(createAdminSupabase).mockReturnValue(null);
  vi.mocked(loadAccountBundle).mockReset();
  vi.mocked(loadPublicProfile).mockReset();
  vi.mocked(loadPublicLibrary).mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('Auth API: без энумерации и с едиными ошибками', () => {
  it('login: неверный пароль и неподтверждённый email дают одинаковый 401', async () => {
    for (const error of [
      { message: 'Invalid login credentials', code: 'invalid_credentials' },
      { message: 'Email not confirmed', code: 'email_not_confirmed' },
    ]) {
      mockSupabase([{ data: { session: null }, error }]);
      const res = await loginRoute.POST(jsonRequest('/api/auth/login', 'POST', { email: 'user@test.local', password: 'secret-123' }));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Неверный email или пароль' });
    }
  });

  it('login: успех → 200 no-store; битый JSON и пустой пароль → 400', async () => {
    mockSupabase([{ data: { session: { access_token: 'x' } }, error: null }]);
    const ok = await loginRoute.POST(jsonRequest('/api/auth/login', 'POST', { email: 'user@test.local', password: 'secret-123' }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await ok.json()).toEqual({ ok: true });
    expect((await loginRoute.POST(new Request('http://localhost/api/auth/login', { method: 'POST', body: '{oops' }))).status).toBe(400);
    expect((await loginRoute.POST(jsonRequest('/api/auth/login', 'POST', { email: 'user@test.local', password: '' }))).status).toBe(400);
  });

  it('register: занятый email и новый email дают одинаковый нейтральный ответ', async () => {
    mockSupabase([{ data: { user: null, session: null }, error: { message: 'User already registered', code: 'user_already_exists' } }]);
    const busy = await registerRoute.POST(jsonRequest('/api/auth/register', 'POST', { email: 'busy@test.local', password: 'secret-123', username: 'busy_user' }));
    const busyBody = await busy.json();

    // Supabase не раскрывает существование: пустой identities = email уже занят.
    mockSupabase([{ data: { user: { identities: [] }, session: null }, error: null }]);
    const hidden = await registerRoute.POST(jsonRequest('/api/auth/register', 'POST', { email: 'busy@test.local', password: 'secret-123', username: 'busy_user' }));
    const hiddenBody = await hidden.json();

    mockSupabase([{ data: { user: { identities: [{ id: '1' }] }, session: null }, error: null }]);
    const fresh = await registerRoute.POST(jsonRequest('/api/auth/register', 'POST', { email: 'new@test.local', password: 'secret-123', username: 'new_user' }));
    const freshBody = await fresh.json();

    expect(busy.status).toBe(200);
    expect(hidden.status).toBe(200);
    expect(fresh.status).toBe(200);
    expect(busyBody).toEqual(freshBody);
    expect(hiddenBody).toEqual(freshBody);
    expect(busyBody.message).not.toMatch(/уже|занят/i);
  });

  it('register: ошибки полей → 400 с fields; ник занят → 409', async () => {
    const bad = await registerRoute.POST(jsonRequest('/api/auth/register', 'POST', { email: 'no', password: '1', username: 'x' }));
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as { fields: Record<string, string> };
    expect(Object.keys(badBody.fields).sort()).toEqual(['email', 'password', 'username']);

    mockSupabase([{ data: null, error: { message: 'Database error saving new user', code: 'unexpected_failure' } }]);
    const taken = await registerRoute.POST(jsonRequest('/api/auth/register', 'POST', { email: 'new@test.local', password: 'secret-123', username: 'taken_user' }));
    expect(taken.status).toBe(409);
  });

  it('resend и recovery всегда отвечают нейтрально и не зависят от существования адреса', async () => {
    mockSupabase([{ data: null, error: { message: 'User not found' } }]);
    const r1 = await resendRoute.POST(jsonRequest('/api/auth/resend', 'POST', { email: 'ghost@test.local' }));
    const r2 = await recoveryRoute.POST(jsonRequest('/api/auth/recovery', 'POST', { email: 'ghost@test.local' }));
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect((await r1.json()).message).toContain('Если адрес');
    expect((await r2.json()).message).toContain('Если адрес');

    // Внутренняя ошибка Supabase не должна раскрываться вызывающему.
    const { client } = fakeSupabase([{}]);
    const failing = { auth: { resend: () => Promise.reject(new Error('rate limit internal')), resetPasswordForEmail: () => Promise.reject(new Error('smtp down')) } };
    void client;
    vi.mocked(createServerSupabase).mockResolvedValue(failing as never);
    const r3 = await resendRoute.POST(jsonRequest('/api/auth/resend', 'POST', { email: 'any@test.local' }));
    const r4 = await recoveryRoute.POST(jsonRequest('/api/auth/recovery', 'POST', { email: 'any@test.local' }));
    expect(r3.status).toBe(200);
    expect(r4.status).toBe(200);
    expect(JSON.stringify(await r3.json())).not.toMatch(/rate limit|internal/i);
    expect(JSON.stringify(await r4.json())).not.toMatch(/smtp/i);

    expect((await resendRoute.POST(jsonRequest('/api/auth/resend', 'POST', { email: 'bad' }))).status).toBe(400);
    expect((await recoveryRoute.POST(jsonRequest('/api/auth/recovery', 'POST', { email: 'bad' }))).status).toBe(400);
  });
});

describe('Смена пароля', () => {
  it('слабый новый пароль → 400; гость → 401', async () => {
    const weak = await changePasswordRoute.POST(jsonRequest('/api/auth/change-password', 'POST', { newPassword: '123', currentPassword: 'old-password-1' }));
    expect(weak.status).toBe(400);
    mockSupabase(null);
    const guest = await changePasswordRoute.POST(jsonRequest('/api/auth/change-password', 'POST', { newPassword: 'very-strong-pass-1', currentPassword: 'old-password-1' }));
    expect(guest.status).toBe(401);
  });

  it('email-пользователь без текущего пароля получает 400 и пароль не меняется', async () => {
    const fake = mockSupabase([AUTH_OK, { data: { session: { access_token: 'a.b.c' } } }]);
    const res = await changePasswordRoute.POST(jsonRequest('/api/auth/change-password', 'POST', { newPassword: 'very-strong-pass-1', currentPassword: '' }));
    expect(res.status).toBe(400);
    expect(fake!.calls.some(([name]) => name === 'updateUser')).toBe(false);
  });

  it('неверный текущий пароль → 400, верный → 200', async () => {
    const bad = mockSupabase([AUTH_OK, { data: { session: { access_token: 'a.b.c' } } }, { error: { message: 'Invalid login credentials' } }]);
    const r1 = await changePasswordRoute.POST(jsonRequest('/api/auth/change-password', 'POST', { newPassword: 'very-strong-pass-1', currentPassword: 'wrong-pass-1' }));
    expect(r1.status).toBe(400);
    expect(bad!.calls.some(([name]) => name === 'updateUser')).toBe(false);

    const good = mockSupabase([AUTH_OK, { data: { session: { access_token: 'a.b.c' } } }, { error: null }, { error: null }]);
    const r2 = await changePasswordRoute.POST(jsonRequest('/api/auth/change-password', 'POST', { newPassword: 'very-strong-pass-1', currentPassword: 'correct-pass-1' }));
    expect(r2.status).toBe(200);
    expect(good!.calls.some(([name]) => name === 'updateUser')).toBe(true);
  });

  it('сессия восстановления (amr: recovery) меняет пароль без текущего', async () => {
    const token = `${b64({ alg: 'HS256' })}.${b64({ amr: [{ method: 'recovery' }] })}.sig`;
    const fake = mockSupabase([AUTH_OK, { data: { session: { access_token: token } } }, { error: null }]);
    const res = await changePasswordRoute.POST(jsonRequest('/api/auth/change-password', 'POST', { newPassword: 'very-strong-pass-1', currentPassword: '' }));
    expect(res.status).toBe(200);
    expect(fake!.calls.some(([name]) => name === 'signInWithPassword')).toBe(false);
    expect(fake!.calls.some(([name]) => name === 'updateUser')).toBe(true);
  });
});

describe('Профиль /api/profile', () => {
  it('гость → 401 на GET и PATCH', async () => {
    mockSupabase(null);
    expect((await profileRoute.GET()).status).toBe(401);
    expect((await profileRoute.PATCH(jsonRequest('/api/profile', 'PATCH', { bio: 'x' }))).status).toBe(401);
  });

  it('GET отдаёт безопасный профиль без user_id/email', async () => {
    mockSupabase([AUTH_OK, { data: { ...PROFILE_ROW, user_id: UID, email: 'alice@test.local' }, error: null }]);
    const res = await profileRoute.GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: Record<string, unknown> };
    expect(body.profile.username).toBe('alice');
    expect(body.profile.displayName).toBe('Алиса');
    expect(body.profile).not.toHaveProperty('user_id');
    expect(body.profile).not.toHaveProperty('email');
    expect(body.profile).not.toHaveProperty('userId');
  });

  it('PATCH: запрещённые поля/значения отклоняются до записи в БД', async () => {
    for (const payload of [{ user_id: 'other' }, { email: 'x@y.z' }, { avatarUrl: 'http://evil/a.png' }, { timezone: 'Mars/Base' }, { visibility: 'friends' }]) {
      const fake = mockSupabase([AUTH_OK, { data: PROFILE_ROW, error: null }]);
      const res = await profileRoute.PATCH(jsonRequest('/api/profile', 'PATCH', payload));
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(fake!.calls.some(([name]) => name === 'update' || name === 'insert')).toBe(false);
    }
  });

  it('PATCH: settings сливаются с текущими, user_id берётся только из сессии', async () => {
    const updated = { ...PROFILE_ROW, display_name: 'Алиса Новая', visibility: 'private', settings: { theme: 'light' } };
    const fake = mockSupabase([AUTH_OK, { data: PROFILE_ROW, error: null }, { data: updated, error: null }]);
    const res = await profileRoute.PATCH(
      jsonRequest('/api/profile', 'PATCH', {
        username: 'alice',
        displayName: 'Алиса Новая',
        visibility: 'private',
        settings: { theme: 'light', privacy: { showLibrary: false } },
      }),
    );
    expect(res.status).toBe(200);
    const updateCall = fake!.calls.find(([name]) => name === 'update');
    expect(updateCall).toBeTruthy();
    const patch = updateCall![1][0] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('user_id');
    expect(patch.display_name).toBe('Алиса Новая');
    expect(patch.visibility).toBe('private');
    expect(patch.settings).toEqual({ theme: 'light', privacy: { showLibrary: false } });
    const eqCall = fake!.calls.find(([name]) => name === 'eq');
    expect(eqCall![1]).toEqual(['user_id', UID]);
  });

  it('PATCH: занятый ник (23505) → 409', async () => {
    mockSupabase([AUTH_OK, { data: PROFILE_ROW, error: null }, { data: null, error: { code: '23505', message: 'duplicate key value' } }]);
    const res = await profileRoute.PATCH(jsonRequest('/api/profile', 'PATCH', { username: 'taken_user' }));
    expect(res.status).toBe(409);
  });
});

describe('Библиотека /api/library/items', () => {
  it('гость → 401; неверный kind/status → 400', async () => {
    mockSupabase(null);
    expect((await libraryItemsRoute.GET()).status).toBe(401);
    expect((await libraryItemsRoute.PUT(jsonRequest('/api/library/items', 'PUT', { kind: 'anime', work_id: 'one-piece' }))).status).toBe(401);

    mockSupabase([AUTH_OK, { data: null, error: null }]);
    expect((await libraryItemsRoute.PUT(jsonRequest('/api/library/items', 'PUT', { kind: 'manga', work_id: 'one-piece' }))).status).toBe(400);
    expect((await libraryItemsRoute.PUT(jsonRequest('/api/library/items', 'PUT', { kind: 'anime', work_id: 'one-piece', status: 'reading' }))).status).toBe(400);
    expect((await libraryItemsRoute.PUT(jsonRequest('/api/library/items', 'PUT', { kind: 'comics', work_id: 'one-piece', status: 'watching' }))).status).toBe(400);
    expect((await libraryItemsRoute.PUT(jsonRequest('/api/library/items', 'PUT', { kind: 'anime', work_id: '../bad' }))).status).toBe(400);
  });

  it('PUT добавляет запись с user_id из сессии; повторный конфликт 23505 не создаёт дубль', async () => {
    const inserted = { kind: 'anime', work_id: 'one-piece', status: 'watching', is_favorite: true, created_at: 't', updated_at: 't' };
    const fake1 = mockSupabase([AUTH_OK, { data: null, error: null }, { data: inserted, error: null }]);
    const res1 = await libraryItemsRoute.PUT(
      jsonRequest('/api/library/items', 'PUT', { kind: 'anime', work_id: 'one-piece', status: 'watching', is_favorite: true, user_id: 'чужой' }),
    );
    expect(res1.status).toBe(200);
    const insertCall = fake1!.calls.find(([name]) => name === 'insert');
    const insertedRow = insertCall![1][0] as Record<string, unknown>;
    expect(insertedRow.user_id).toBe(UID);
    expect(insertedRow.kind).toBe('anime');
    expect(insertedRow.status).toBe('watching');

    mockSupabase([AUTH_OK, { data: null, error: null }, { data: null, error: { code: '23505', message: 'duplicate key' } }]);
    const res2 = await libraryItemsRoute.PUT(jsonRequest('/api/library/items', 'PUT', { kind: 'anime', work_id: 'one-piece', status: 'watching' }));
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as { item: { work_id: string } }).item.work_id).toBe('one-piece');
  });

  it('DELETE требует корректные kind и work_id', async () => {
    mockSupabase([AUTH_OK, { error: null }]);
    expect((await libraryItemsRoute.DELETE(new Request('http://localhost/api/library/items?kind=anime&work_id=bad%20id'))).status).toBe(400);
    expect((await libraryItemsRoute.DELETE(new Request('http://localhost/api/library/items?kind=manga&work_id=one-piece'))).status).toBe(400);
    const ok = await libraryItemsRoute.DELETE(new Request('http://localhost/api/library/items?kind=anime&work_id=one-piece'));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ removed: true });
  });
});

describe('Прогресс /api/progress', () => {
  it('PUT валидирует вход и вызывает RPC upsert_user_progress с параметрами сессии', async () => {
    mockSupabase([AUTH_OK, { error: null }]);
    expect((await progressRoute.PUT(jsonRequest('/api/progress', 'PUT', { kind: 'anime', work_id: 'one-piece', unit_number: -2 }))).status).toBe(400);
    expect((await progressRoute.PUT(jsonRequest('/api/progress', 'PUT', { kind: 'anime', work_id: 'one-piece' }))).status).toBe(400);

    const row = { kind: 'comics', work_id: 'solo-leveling', unit: 'chapter', unit_number: 4, page: 12, total_pages: 40, completed: false };
    const fake = mockSupabase([AUTH_OK, { data: [row], error: null }]);
    const res = await progressRoute.PUT(
      jsonRequest('/api/progress', 'PUT', {
        kind: 'comics',
        work_id: 'solo-leveling',
        unit: 'episode',
        unit_number: 4,
        page: 12,
        total_pages: 40,
        user_id: 'чужой',
        client_updated_at: '2026-12-27T10:00:00.000Z',
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, progress: row });
    const rpc = fake!.calls.find(([name, callArgs]) => name === 'rpc' && callArgs[0] === 'upsert_user_progress');
    expect(rpc).toBeTruthy();
    const args = rpc![1][1] as Record<string, unknown>;
    expect(args).toMatchObject({
      p_kind: 'comics',
      p_work_id: 'solo-leveling',
      p_unit: 'chapter',
      p_unit_number: 4,
      p_page: 12,
      p_total_pages: 40,
      p_completed: false,
      p_client_updated_at: '2026-12-27T10:00:00.000Z',
    });
    expect(args).not.toHaveProperty('p_user_id');
    expect(args).not.toHaveProperty('user_id');
  });

  it('PUT: ошибка RPC authentication required → 401', async () => {
    mockSupabase([AUTH_OK, { data: null, error: { message: 'authentication required' } }]);
    const res = await progressRoute.PUT(jsonRequest('/api/progress', 'PUT', { kind: 'anime', work_id: 'one-piece', unit_number: 1 }));
    expect(res.status).toBe(401);
  });
});

describe('Списки /api/lists', () => {
  it('POST: валидация, лимит 50 и создание приватного списка по умолчанию', async () => {
    mockSupabase([AUTH_OK, { data: LIST_ROW, error: null }]);
    expect((await listsRoute.POST(jsonRequest('/api/lists', 'POST', { title: '  ' }))).status).toBe(400);
    expect((await listsRoute.POST(jsonRequest('/api/lists', 'POST', { title: 'x'.repeat(81) }))).status).toBe(400);

    mockSupabase([AUTH_OK, { count: 50 }]);
    expect((await listsRoute.POST(jsonRequest('/api/lists', 'POST', { title: 'Новый список' }))).status).toBe(409);

    const fake = mockSupabase([AUTH_OK, { count: 0 }, { data: LIST_ROW, error: null }]);
    const res = await listsRoute.POST(jsonRequest('/api/lists', 'POST', { title: 'Лучшие сёнены' }));
    expect(res.status).toBe(201);
    const insert = fake!.calls.find(([name]) => name === 'insert');
    const row = insert![1][0] as Record<string, unknown>;
    expect(row.user_id).toBe(UID);
    expect(row.is_public).toBe(false);
    expect(await res.json()).toMatchObject({ ok: true, list: { id: LIST_ID, items: [] } });
  });

  it('PATCH/DELETE: uuid, неизвестные поля и 404 для чужого/несуществующего списка', async () => {
    mockSupabase([AUTH_OK, { data: LIST_ROW, error: null }]);
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    expect((await listByIdRoute.PATCH(jsonRequest(`/api/lists/not-a-uuid`, 'PATCH', { title: 'ok' }), params('not-a-uuid'))).status).toBe(400);
    expect((await listByIdRoute.PATCH(jsonRequest(`/api/lists/${LIST_ID}`, 'PATCH', { owner_id: 'чужой' }), params(LIST_ID))).status).toBe(400);
    expect((await listByIdRoute.DELETE(new Request('http://localhost/api/lists/x', { method: 'DELETE' }), params('x'))).status).toBe(400);

    mockSupabase([AUTH_OK, { data: null, error: null }]);
    expect((await listByIdRoute.PATCH(jsonRequest(`/api/lists/${LIST_ID}`, 'PATCH', { title: 'Новое имя' }), params(LIST_ID))).status).toBe(404);
    expect((await listByIdRoute.DELETE(new Request(`http://localhost/api/lists/${LIST_ID}`, { method: 'DELETE' }), params(LIST_ID))).status).toBe(404);
  });

  it('POST /lists/[id]/items: проверяет владение списком, ставит позицию в конец и идемпотентен', async () => {
    const params = { params: Promise.resolve({ id: LIST_ID }) };
    mockSupabase([AUTH_OK, { data: null, error: null }]);
    expect((await listItemsRoute.POST(jsonRequest(`/api/lists/${LIST_ID}/items`, 'POST', { kind: 'anime', work_id: 'one-piece' }), params)).status).toBe(404);

    mockSupabase([AUTH_OK, { data: { id: LIST_ID }, error: null }, { data: { position: 2 }, error: null }, { error: null }, { error: null }]);
    const res = await listItemsRoute.POST(jsonRequest(`/api/lists/${LIST_ID}/items`, 'POST', { kind: 'anime', work_id: 'one-piece' }), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, item: { kind: 'anime', work_id: 'one-piece', position: 3 } });

    const fake = mockSupabase([AUTH_OK, { data: { id: LIST_ID }, error: null }, { error: null }, { error: null }]);
    const move = await listItemsRoute.POST(jsonRequest(`/api/lists/${LIST_ID}/items`, 'POST', { kind: 'anime', work_id: 'one-piece', position: 0 }), params);
    expect(move.status).toBe(200);
    const upsert = fake!.calls.find(([name]) => name === 'upsert');
    expect(upsert![1][0]).toEqual({ list_id: LIST_ID, kind: 'anime', work_id: 'one-piece', position: 0 });
    expect(upsert![1][1]).toEqual({ onConflict: 'list_id,kind,work_id' });

    mockSupabase([AUTH_OK, { data: { id: LIST_ID }, error: null }, { error: null }]);
    const del = await listItemsRoute.DELETE(new Request(`http://localhost/api/lists/${LIST_ID}/items?kind=anime&work_id=one-piece`, { method: 'DELETE' }), params);
    expect(del.status).toBe(200);
  });
});

describe('Публичные профиль и библиотека: приватность', () => {
  const PUBLIC_PROFILE = {
    username: 'alice',
    display_name: 'Алиса',
    avatar_url: null,
    banner_url: null,
    bio: null,
    visibility: 'public' as const,
    language: 'ru',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: null,
  };

  it('GET /api/users/[username]: валидирует ник, 404 для несуществующего, не отдаёт user_id', async () => {
    expect((await userRoute.GET(new Request('http://localhost/api/users/a'), { params: Promise.resolve({ username: 'a' }) })).status).toBe(400);
    vi.mocked(loadPublicProfile).mockResolvedValue(null);
    expect((await userRoute.GET(new Request('http://localhost/api/users/nobody'), { params: Promise.resolve({ username: 'nobody' }) })).status).toBe(404);

    vi.mocked(loadPublicProfile).mockResolvedValue(PUBLIC_PROFILE);
    const res = await userRoute.GET(new Request('http://localhost/api/users/alice'), { params: Promise.resolve({ username: 'alice' }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: Record<string, unknown> };
    expect(body.profile.username).toBe('alice');
    expect(body.profile).not.toHaveProperty('user_id');
    expect(body.profile).not.toHaveProperty('email');
    expect(body.profile).not.toHaveProperty('timezone');
    expect(body.profile).not.toHaveProperty('settings');
  });

  it('GET /api/users/[username]/library: приватный профиль → 403 без данных', async () => {
    vi.mocked(loadPublicProfile).mockResolvedValue(PUBLIC_PROFILE);
    vi.mocked(loadPublicLibrary).mockResolvedValue({ visible: false, items: [], lists: [] });
    const denied = await userLibraryRoute.GET(new Request('http://localhost/api/users/alice/library'), { params: Promise.resolve({ username: 'alice' }) });
    expect(denied.status).toBe(403);
    const deniedBody = (await denied.json()) as Record<string, unknown>;
    expect(deniedBody).not.toHaveProperty('items');
    expect(deniedBody).not.toHaveProperty('lists');

    vi.mocked(loadPublicLibrary).mockResolvedValue({
      visible: true,
      items: [{ kind: 'anime', work_id: 'one-piece', status: 'watching', is_favorite: true }],
      lists: [{ title: 'Топ', description: '', updated_at: null, items: [{ kind: 'anime', work_id: 'one-piece', position: 0 }] }],
    });
    const ok = await userLibraryRoute.GET(new Request('http://localhost/api/users/alice/library'), { params: Promise.resolve({ username: 'alice' }) });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { items: Array<Record<string, unknown>> };
    expect(okBody.items).toHaveLength(1);
    expect(okBody.items[0]).not.toHaveProperty('user_id');
  });
});

describe('Экспорт и удаление аккаунта', () => {
  it('export: гость → 401; владелец получает JSON attachment с no-store', async () => {
    mockSupabase(null);
    expect((await exportRoute.GET()).status).toBe(401);

    vi.mocked(loadAccountBundle).mockResolvedValue({
      profile: { ...PROFILE_ROW, avatarUrl: null, bannerUrl: null, displayName: 'Алиса', createdAt: null, updatedAt: null, visibility: 'public', language: 'ru', timezone: 'Europe/Moscow', settings: {} },
      items: [{ kind: 'anime', work_id: 'one-piece', status: 'watching', is_favorite: true }],
      lists: [{ id: LIST_ID, title: 'Топ', description: '', is_public: false, items: [] }],
      progress: [],
      error: null,
    });
    mockSupabase([AUTH_OK, { data: [{ slug: 'one-piece', status: 'watching', updated_at: 't' }], error: null }, { data: [], error: null }]);
    const res = await exportRoute.GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="aninova-export-\d{4}-\d{2}-\d{2}\.json"/);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.format).toBe('aninova-account-export');
    expect(body.account).toMatchObject({ email: 'alice@test.local', providers: ['email'] });
    expect(body.library).toMatchObject({ items: [{ work_id: 'one-piece' }] });
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/password|access_token|refresh_token/i);
  });

  it('delete: подтверждение фразой, ником и паролем — до вызова service-role', async () => {
    const paramsless = jsonRequest('/api/account/delete', 'POST', { confirmation: 'удалить', confirmUsername: 'alice', password: 'secret-123' });
    mockSupabase([AUTH_OK, { data: { username: 'alice' }, error: null }]);
    expect((await deleteRoute.POST(paramsless)).status).toBe(400);

    mockSupabase([AUTH_OK, { data: { username: 'alice' }, error: null }]);
    const wrongName = await deleteRoute.POST(jsonRequest('/api/account/delete', 'POST', { confirmation: 'УДАЛИТЬ', confirmUsername: 'bob', password: 'secret-123' }));
    expect(wrongName.status).toBe(400);
    expect(createAdminSupabase).not.toHaveBeenCalled();

    mockSupabase([AUTH_OK, { data: { username: 'alice' }, error: null }]);
    const noPass = await deleteRoute.POST(jsonRequest('/api/account/delete', 'POST', { confirmation: 'УДАЛИТЬ', confirmUsername: 'alice', password: '' }));
    expect(noPass.status).toBe(400);
    expect(createAdminSupabase).not.toHaveBeenCalled();

    mockSupabase([AUTH_OK, { data: { username: 'alice' }, error: null }, { error: { message: 'Invalid login credentials' } }]);
    const badPass = await deleteRoute.POST(jsonRequest('/api/account/delete', 'POST', { confirmation: 'УДАЛИТЬ', confirmUsername: 'ALICE', password: 'wrong-pass-1' }));
    expect(badPass.status).toBe(403);
    expect(createAdminSupabase).not.toHaveBeenCalled();
  });

  it('delete: без service-ключа → 503; с ключом чистит таблицы пользователя и удаляет auth-пользователя', async () => {
    mockSupabase([AUTH_OK, { data: { username: 'alice' }, error: null }, { error: null }]);
    vi.mocked(createAdminSupabase).mockReturnValue(null);
    const noAdmin = await deleteRoute.POST(jsonRequest('/api/account/delete', 'POST', { confirmation: 'УДАЛИТЬ', confirmUsername: 'alice', password: 'secret-123' }));
    expect(noAdmin.status).toBe(503);

    const admin = fakeSupabase([{}, {}, {}, {}, {}, {}, {}, {}]);
    vi.mocked(createAdminSupabase).mockReturnValue(admin.client as never);
    mockSupabase([AUTH_OK, { data: { username: 'alice' }, error: null }, { error: null }, { error: null }]);
    const res = await deleteRoute.POST(jsonRequest('/api/account/delete', 'POST', { confirmation: 'УДАЛИТЬ', confirmUsername: 'alice', password: 'secret-123' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, deleted: true });
    const tables = admin.calls.filter(([name]) => name === 'from').map(([, args]) => args[0]);
    for (const table of ['user_list_items', 'user_progress', 'user_lists', 'user_library_items', 'profile_lists', 'profile_history', 'profiles']) {
      expect(tables, table).toContain(table);
    }
    expect(admin.calls.filter(([name, args]) => name === 'eq' && args[0] === 'user_id' && args[1] === UID)).toHaveLength(7);
    expect(admin.calls.some(([name, args]) => name === 'deleteUser' && args[0] === UID)).toBe(true);
  });
});
