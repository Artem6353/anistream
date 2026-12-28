import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

/**
 * Маршруты /api/auth/* без реального Supabase и без отправки писем.
 *
 * Проверяются: валидация входа, fail-closed при отсутствии конфигурации,
 * единообразные ответы (без оракула существования аккаунта), безопасные
 * redirect-URL, сессия восстановления/OAuth-only в смене пароля, ошибки
 * Supabase и очистка cookies при выходе.
 */

const h = vi.hoisted(() => ({
  configured: vi.fn(),
  createServerSupabase: vi.fn(),
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  resend: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  signOut: vi.fn(),
  getUser: vi.fn(),
  getSession: vi.fn(),
  updateUser: vi.fn(),
}));

vi.mock('@/lib/supabase/env', () => ({
  supabaseConfigured: h.configured,
  SUPABASE_URL: 'https://staging.example.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon-key',
}));
vi.mock('@/lib/supabase/server', () => ({ createServerSupabase: h.createServerSupabase }));

import { POST as loginPOST } from '../app/api/auth/login/route';
import { POST as registerPOST } from '../app/api/auth/register/route';
import { POST as resendPOST } from '../app/api/auth/resend/route';
import { POST as recoveryPOST } from '../app/api/auth/recovery/route';
import { POST as changePasswordPOST } from '../app/api/auth/change-password/route';
import { POST as signoutPOST } from '../app/api/auth/signout/route';

const ORIGIN = 'https://app.test';
const supabase = {
  auth: {
    signInWithPassword: h.signInWithPassword,
    signUp: h.signUp,
    resend: h.resend,
    resetPasswordForEmail: h.resetPasswordForEmail,
    signOut: h.signOut,
    getUser: h.getUser,
    getSession: h.getSession,
    updateUser: h.updateUser,
  },
};

const emailUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'user@example.test',
  identities: [{ provider: 'email' }],
};
const oauthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'oauth@example.test',
  identities: [{ provider: 'google' }],
};

function post(path: string, payload: unknown): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function rawPost(path: string, body: string): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
}

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`;
}

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.configured.mockReturnValue(true);
  h.createServerSupabase.mockResolvedValue(supabase);
  h.signInWithPassword.mockResolvedValue({ data: { session: { access_token: 'token' } }, error: null });
  h.signUp.mockResolvedValue({ data: { user: { identities: [{ id: 'new' }] }, session: null }, error: null });
  h.resend.mockResolvedValue({ data: {}, error: null });
  h.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
  h.signOut.mockResolvedValue({ error: null });
  h.getUser.mockResolvedValue({ data: { user: emailUser }, error: null });
  h.getSession.mockResolvedValue({ data: { session: { access_token: jwt({ amr: [{ method: 'password' }] }) } }, error: null });
  h.updateUser.mockResolvedValue({ data: { user: emailUser }, error: null });
});

describe('POST /api/auth/login', () => {
  it('отклоняет битый JSON и не-объект без обращения к Supabase', async () => {
    for (const req of [rawPost('/api/auth/login', '{bad'), rawPost('/api/auth/login', '[]'), rawPost('/api/auth/login', 'null')]) {
      const res = await loginPOST(req);
      expect(res.status).toBe(400);
      expect(await bodyOf(res)).toEqual({ error: 'Некорректный запрос' });
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(h.configured).not.toHaveBeenCalled();
    expect(h.createServerSupabase).not.toHaveBeenCalled();
  });

  it('валидирует email/пароль до проверки конфигурации', async () => {
    for (const payload of [
      { email: 'not-an-email', password: 'Password1!' },
      { email: 'user@example.test' },
      { email: 'user@example.test', password: '' },
    ]) {
      const res = await loginPOST(post('/api/auth/login', payload));
      expect(res.status).toBe(400);
      expect(await bodyOf(res)).toEqual({ error: 'Укажите email и пароль' });
    }
    expect(h.configured).not.toHaveBeenCalled();
  });

  it('fail-closed: 503 без конфигурации и при недоступном серверном клиенте', async () => {
    h.configured.mockReturnValue(false);
    const unconfigured = await loginPOST(post('/api/auth/login', { email: 'user@example.test', password: 'Password1!' }));
    expect(unconfigured.status).toBe(503);
    expect(await bodyOf(unconfigured)).toEqual({ error: 'Вход не настроен на сервере' });
    expect(h.createServerSupabase).not.toHaveBeenCalled();

    h.configured.mockReturnValue(true);
    h.createServerSupabase.mockResolvedValue(null);
    const noClient = await loginPOST(post('/api/auth/login', { email: 'user@example.test', password: 'Password1!' }));
    expect(noClient.status).toBe(503);
    expect(noClient.headers.get('cache-control')).toBe('no-store');
  });

  it('любая ошибка учётных данных даёт одинаковый 401 (без оракула аккаунта)', async () => {
    const variants = [
      { data: { session: null }, error: { message: 'Invalid login credentials', code: 'invalid_credentials' } },
      { data: { session: null }, error: { message: 'Email not confirmed', code: 'email_not_confirmed' } },
      { data: { session: null }, error: null },
    ];
    const bodies: unknown[] = [];
    for (const variant of variants) {
      h.signInWithPassword.mockResolvedValueOnce(variant);
      const res = await loginPOST(post('/api/auth/login', { email: '  user@example.test  ', password: 'wrong-password' }));
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('no-store');
      bodies.push(await bodyOf(res));
    }
    expect(bodies).toEqual([
      { error: 'Неверный email или пароль' },
      { error: 'Неверный email или пароль' },
      { error: 'Неверный email или пароль' },
    ]);
    expect(h.signInWithPassword).toHaveBeenCalledWith({ email: 'user@example.test', password: 'wrong-password' });
  });

  it('rate limit → 429, исключение сети → 502, успех → 200 no-store', async () => {
    h.signInWithPassword.mockResolvedValueOnce({ data: { session: null }, error: { message: 'Too many requests', code: 'over_request_rate_limit' } });
    const limited = await loginPOST(post('/api/auth/login', { email: 'user@example.test', password: 'Password1!' }));
    expect(limited.status).toBe(429);

    h.signInWithPassword.mockRejectedValueOnce(new Error('fetch failed'));
    const network = await loginPOST(post('/api/auth/login', { email: 'user@example.test', password: 'Password1!' }));
    expect(network.status).toBe(502);
    expect(network.headers.get('cache-control')).toBe('no-store');

    const ok = await loginPOST(post('/api/auth/login', { email: 'user@example.test', password: 'Password1!' }));
    expect(ok.status).toBe(200);
    expect(await bodyOf(ok)).toEqual({ ok: true });
    expect(ok.headers.get('cache-control')).toBe('no-store');
  });
});

describe('POST /api/auth/register', () => {
  const valid = {
    email: '  new@example.test ',
    password: 'StrongPass1!',
    username: 'kirito_fan',
    next: '/comics/hosted-neon/66666666-6666-4666-8666-666666666661?page=2',
  };

  it('возвращает ошибки всех полей формы сразу', async () => {
    const res = await registerPOST(post('/api/auth/register', { email: 'bad', password: 'short', username: 'admin' }));
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await bodyOf(res);
    expect(body.error).toBe('Проверьте поля формы');
    expect(body.fields).toEqual({
      email: 'Похоже, в адресе опечатка',
      password: expect.stringContaining('Пароль слабоват'),
      username: 'Этот ник зарезервирован',
    });
    expect(h.signUp).not.toHaveBeenCalled();
  });

  it('fail-closed: 503 без конфигурации и при null-клиенте', async () => {
    h.configured.mockReturnValue(false);
    const unconfigured = await registerPOST(post('/api/auth/register', valid));
    expect(unconfigured.status).toBe(503);
    expect(await bodyOf(unconfigured)).toEqual({ error: 'Регистрация не настроена на сервере' });
    expect(h.signUp).not.toHaveBeenCalled();

    h.configured.mockReturnValue(true);
    h.createServerSupabase.mockResolvedValue(null);
    const noClient = await registerPOST(post('/api/auth/register', valid));
    expect(noClient.status).toBe(503);
    expect(h.signUp).not.toHaveBeenCalled();
  });

  it('передаёт username и безопасный emailRedirectTo с внутренним next', async () => {
    const res = await registerPOST(post('/api/auth/register', valid));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(res)).toMatchObject({ ok: true, requiresConfirmation: true });
    expect(h.signUp).toHaveBeenCalledTimes(1);
    expect(h.signUp).toHaveBeenCalledWith({
      email: 'new@example.test',
      password: 'StrongPass1!',
      options: {
        data: { username: 'kirito_fan' },
        emailRedirectTo: `${ORIGIN}/auth/callback?next=${encodeURIComponent(valid.next)}`,
      },
    });
  });

  it('сбрасывает внешние и неоднозначные next на /profile', async () => {
    for (const evil of ['https://evil.test/steal', '//evil.test', '/\\evil.test', '/safe\\evil', 'javascript:alert(1)', ' /profile']) {
      h.signUp.mockClear();
      const res = await registerPOST(post('/api/auth/register', { ...valid, next: evil }));
      expect(res.status, evil).toBe(200);
      const call = h.signUp.mock.calls[0]?.[0] as { options?: { emailRedirectTo?: string } };
      expect(call.options?.emailRedirectTo, evil).toBe(`${ORIGIN}/auth/callback?next=${encodeURIComponent('/profile')}`);
    }
  });

  it('не раскрывает существование аккаунта: занятый email, пустые identities и письмо — один ответ', async () => {
    h.signUp
      .mockResolvedValueOnce({ data: { user: null, session: null }, error: { message: 'User already registered', code: 'user_already_exists' } })
      .mockResolvedValueOnce({ data: { user: { identities: [] }, session: null }, error: null })
      .mockResolvedValueOnce({ data: { user: { identities: [{ id: 'new' }] }, session: null }, error: null });
    const responses = await Promise.all([
      registerPOST(post('/api/auth/register', valid)),
      registerPOST(post('/api/auth/register', valid)),
      registerPOST(post('/api/auth/register', valid)),
    ]);
    const bodies = await Promise.all(responses.map((res) => bodyOf(res)));
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[1]).toEqual(bodies[2]);
    expect(bodies[0]).toEqual({
      ok: true,
      requiresConfirmation: true,
      message: 'Если адрес ещё не зарегистрирован, мы отправили письмо для подтверждения. Проверьте почту.',
    });
  });

  it('немедленная сессия (подтверждение выключено) → requiresConfirmation:false', async () => {
    h.signUp.mockResolvedValueOnce({ data: { user: { identities: [{ id: 'new' }] }, session: { access_token: 'token' } }, error: null });
    const res = await registerPOST(post('/api/auth/register', valid));
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual({ ok: true, requiresConfirmation: false });
  });

  it('переводит ошибки Supabase в 429/403/409/400/502', async () => {
    const cases: Array<[Record<string, unknown>, number, Record<string, unknown>]> = [
      [{ message: 'Too many requests', code: 'over_request_rate_limit' }, 429, { error: expect.stringContaining('Слишком много попыток') }],
      [{ message: 'Signups not allowed for this instance', code: 'signup_disabled' }, 403, { error: 'Регистрация временно закрыта' }],
      [{ message: 'Database error saving new user', code: 'unexpected_failure' }, 409, { error: 'Этот ник уже занят — выберите другой', fields: { username: 'Ник занят' } }],
      [{ message: 'Unable to validate email address: invalid format' }, 400, { error: 'Некорректный email' }],
    ];
    for (const [error, status, expected] of cases) {
      h.signUp.mockResolvedValueOnce({ data: { user: null, session: null }, error });
      const res = await registerPOST(post('/api/auth/register', valid));
      expect(res.status, String(error.message)).toBe(status);
      expect(await bodyOf(res), String(error.message)).toMatchObject(expected);
    }

    h.signUp.mockRejectedValueOnce(new Error('fetch failed'));
    const network = await registerPOST(post('/api/auth/register', valid));
    expect(network.status).toBe(502);
    expect(await bodyOf(network)).toEqual({ error: 'Нет связи с сервером авторизации. Проверьте интернет' });
  });
});

describe('POST /api/auth/resend и /api/auth/recovery', () => {
  it('отклоняют битый JSON и невалидный email', async () => {
    for (const handler of [resendPOST, recoveryPOST]) {
      const bad = await handler(rawPost('/api/auth/resend', '{bad'));
      expect(bad.status).toBe(400);
      expect(h.createServerSupabase).not.toHaveBeenCalled();
      const invalid = await handler(post('/api/auth/resend', { email: 'gmial.com' }));
      expect(invalid.status).toBe(400);
      expect(h.createServerSupabase).not.toHaveBeenCalled();
    }
  });

  it('resend: без конфигурации отвечает нейтрально и не вызывает Supabase', async () => {
    h.configured.mockReturnValue(false);
    const res = await resendPOST(post('/api/auth/resend', { email: 'user@example.test' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(res)).toEqual({
      ok: true,
      message: 'Если адрес зарегистрирован и ждёт подтверждения, письмо отправлено повторно.',
    });
    expect(h.createServerSupabase).not.toHaveBeenCalled();
  });

  it('resend: вызывает Supabase с callback на /profile и глотает сетевые ошибки', async () => {
    const expectedRedirect = `${ORIGIN}/auth/callback?next=${encodeURIComponent('/profile')}`;
    const ok = await resendPOST(post('/api/auth/resend', { email: ' user@example.test ' }));
    const okBody = await bodyOf(ok);
    expect(ok.status).toBe(200);
    expect(h.resend).toHaveBeenCalledWith({
      type: 'signup',
      email: 'user@example.test',
      options: { emailRedirectTo: expectedRedirect },
    });

    h.resend.mockRejectedValueOnce(new Error('rate limit secret detail'));
    const failed = await resendPOST(post('/api/auth/resend', { email: 'user@example.test' }));
    expect(failed.status).toBe(200);
    expect(await bodyOf(failed)).toEqual(okBody);
  });

  it('recovery: без конфигурации/клиента отвечает нейтрально', async () => {
    h.configured.mockReturnValue(false);
    const unconfigured = await recoveryPOST(post('/api/auth/recovery', { email: 'user@example.test' }));
    expect(unconfigured.status).toBe(200);
    expect(unconfigured.headers.get('cache-control')).toBe('no-store');
    const neutral = await bodyOf(unconfigured);
    expect(neutral.ok).toBe(true);
    expect(h.resetPasswordForEmail).not.toHaveBeenCalled();

    h.configured.mockReturnValue(true);
    h.createServerSupabase.mockResolvedValue(null);
    const noClient = await recoveryPOST(post('/api/auth/recovery', { email: 'user@example.test' }));
    expect(noClient.status).toBe(200);
    expect(await bodyOf(noClient)).toEqual(neutral);
    expect(h.resetPasswordForEmail).not.toHaveBeenCalled();
  });

  it('recovery: отправляет ссылку на /auth/reset и не раскрывает ошибку/лимит', async () => {
    const expectedRedirect = `${ORIGIN}/auth/callback?next=${encodeURIComponent('/auth/reset')}`;
    const ok = await recoveryPOST(post('/api/auth/recovery', { email: ' user@example.test ' }));
    const okBody = await bodyOf(ok);
    expect(ok.status).toBe(200);
    expect(h.resetPasswordForEmail).toHaveBeenCalledWith('user@example.test', { redirectTo: expectedRedirect });

    h.resetPasswordForEmail.mockRejectedValueOnce(new Error('user not found: user@example.test'));
    const failed = await recoveryPOST(post('/api/auth/recovery', { email: 'missing@example.test' }));
    expect(failed.status).toBe(200);
    expect(await bodyOf(failed)).toEqual(okBody);
  });
});

describe('POST /api/auth/signout', () => {
  function signoutReq(cookie?: string): NextRequest {
    return new NextRequest(`${ORIGIN}/api/auth/signout`, {
      method: 'POST',
      headers: cookie ? { cookie } : undefined,
    });
  }

  it('без конфигурации → skipped:true, Supabase не вызывается', async () => {
    h.configured.mockReturnValue(false);
    const res = await signoutPOST(signoutReq());
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual({ ok: true, skipped: true });
    expect(h.createServerSupabase).not.toHaveBeenCalled();
    expect(h.signOut).not.toHaveBeenCalled();
  });

  it('гасит все Supabase auth-cookies (включая чанки) и не трогает остальные', async () => {
    const res = await signoutPOST(signoutReq('sb-ref-auth-token.0=a; sb-ref-auth-token.1=b; sb-other=keep; theme=dark'));
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual({ ok: true });
    expect(h.signOut).toHaveBeenCalledTimes(1);
    const setCookies = res.headers.getSetCookie();
    const cleared = setCookies.map((line) => line.split('=')[0]).sort();
    expect(cleared).toEqual(['sb-access-token', 'sb-ref-auth-token.0', 'sb-ref-auth-token.1', 'sb-refresh-token']);
    for (const line of setCookies) {
      expect(line).toMatch(/Max-Age=0/i);
      expect(line).toMatch(/Path=\//i);
    }
    expect(setCookies.join('\n')).not.toContain('theme');
    expect(setCookies.join('\n')).not.toContain('sb-other');
  });

  it('сбой сети или отсутствие клиента не мешают погасить cookies', async () => {
    h.signOut.mockRejectedValueOnce(new Error('network down'));
    const onError = await signoutPOST(signoutReq('sb-ref-auth-token=abc'));
    expect(onError.status).toBe(200);
    expect(onError.headers.getSetCookie().map((line) => line.split('=')[0]).sort()).toEqual([
      'sb-access-token',
      'sb-ref-auth-token',
      'sb-refresh-token',
    ]);

    h.createServerSupabase.mockResolvedValueOnce(null);
    const noClient = await signoutPOST(signoutReq());
    expect(noClient.status).toBe(200);
    expect(await bodyOf(noClient)).toEqual({ ok: true });
  });
});

describe('POST /api/auth/change-password', () => {
  const NEW_PASSWORD = 'NewStrongPass1!';

  it('валидирует запрос, новый пароль и совпадение с текущим до вызова Supabase', async () => {
    const bad = await changePasswordPOST(rawPost('/api/auth/change-password', '{bad'));
    expect(bad.status).toBe(400);
    expect(await bodyOf(bad)).toEqual({ error: 'Некорректный запрос' });

    const weak = await changePasswordPOST(post('/api/auth/change-password', { newPassword: 'short', currentPassword: 'OldPass1!' }));
    expect(weak.status).toBe(400);
    expect(await bodyOf(weak)).toMatchObject({ fields: { newPassword: expect.stringContaining('Пароль слабоват') } });

    const same = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD, currentPassword: NEW_PASSWORD }));
    expect(same.status).toBe(400);
    expect(await bodyOf(same)).toEqual({ error: 'Новый пароль совпадает с текущим' });
    expect(h.configured).not.toHaveBeenCalled();
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('fail-closed: 503 без конфигурации, 401 без сессии', async () => {
    h.configured.mockReturnValue(false);
    const unconfigured = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD, currentPassword: 'OldPass1!' }));
    expect(unconfigured.status).toBe(503);
    expect(h.createServerSupabase).not.toHaveBeenCalled();

    h.configured.mockReturnValue(true);
    h.getUser.mockResolvedValueOnce({ data: { user: null }, error: null });
    const guest = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD, currentPassword: 'OldPass1!' }));
    expect(guest.status).toBe(401);
    expect(guest.headers.get('cache-control')).toBe('no-store');
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('обычная email-сессия: без текущего пароля и с неверным текущим — 400 без updateUser', async () => {
    const missing = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD }));
    expect(missing.status).toBe(400);
    expect(await bodyOf(missing)).toEqual({
      error: 'Укажите текущий пароль',
      fields: { currentPassword: 'Укажите текущий пароль' },
    });
    expect(h.signInWithPassword).not.toHaveBeenCalled();
    expect(h.updateUser).not.toHaveBeenCalled();

    h.signInWithPassword.mockResolvedValueOnce({ data: { session: null }, error: { message: 'Invalid login credentials' } });
    const wrong = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD, currentPassword: 'WrongPass1!' }));
    expect(wrong.status).toBe(400);
    expect(await bodyOf(wrong)).toEqual({
      error: 'Текущий пароль неверный',
      fields: { currentPassword: 'Неверный пароль' },
    });
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('проверка текущего пароля: сетевой сбой → 502, успех → updateUser и 200', async () => {
    h.signInWithPassword.mockRejectedValueOnce(new Error('fetch failed'));
    const network = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD, currentPassword: 'OldPass1!' }));
    expect(network.status).toBe(502);
    expect(await bodyOf(network)).toEqual({ error: 'Нет связи с сервером авторизации' });
    expect(h.updateUser).not.toHaveBeenCalled();

    const ok = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD, currentPassword: 'OldPass1!' }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const body = await bodyOf(ok);
    expect(body).toEqual({ ok: true, message: 'Пароль обновлён' });
    expect(JSON.stringify(body)).not.toContain(NEW_PASSWORD);
    expect(h.signInWithPassword).toHaveBeenCalledWith({ email: 'user@example.test', password: 'OldPass1!' });
    expect(h.updateUser).toHaveBeenCalledWith({ password: NEW_PASSWORD });
  });

  it('сессия восстановления (amr: recovery) меняет пароль без текущего', async () => {
    h.getSession.mockResolvedValueOnce({
      data: { session: { access_token: jwt({ amr: [{ method: 'recovery' }] }) } },
      error: null,
    });
    const res = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD }));
    expect(res.status).toBe(200);
    expect(h.signInWithPassword).not.toHaveBeenCalled();
    expect(h.updateUser).toHaveBeenCalledWith({ password: NEW_PASSWORD });
  });

  it('OAuth-аккаунт без пароля может установить пароль без текущего', async () => {
    h.getUser.mockResolvedValueOnce({ data: { user: oauthUser }, error: null });
    const res = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD }));
    expect(res.status).toBe(200);
    expect(h.signInWithPassword).not.toHaveBeenCalled();
    expect(h.updateUser).toHaveBeenCalledWith({ password: NEW_PASSWORD });
  });

  it('ошибки updateUser: тот же пароль → 400, лимит → 429, сеть → 502', async () => {
    h.getUser.mockResolvedValue({ data: { user: oauthUser }, error: null });

    h.updateUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: 'New password should be different from the old password.', code: 'same_password' },
    });
    const same = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD }));
    expect(same.status).toBe(400);
    expect(await bodyOf(same)).toEqual({ error: 'Новый пароль должен отличаться от текущего' });

    h.updateUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: 'Too many requests', code: 'over_request_rate_limit' },
    });
    const limited = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD }));
    expect(limited.status).toBe(429);
    expect(await bodyOf(limited)).toEqual({ error: 'Слишком много попыток. Подождите минуту' });

    h.updateUser.mockRejectedValueOnce(new Error('fetch failed'));
    const network = await changePasswordPOST(post('/api/auth/change-password', { newPassword: NEW_PASSWORD }));
    expect(network.status).toBe(502);
    expect(await bodyOf(network)).toEqual({ error: 'Нет связи с сервером авторизации' });
  });
});