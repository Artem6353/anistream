import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEmailAdapter, emailEnvReady, renderDigestEmail, renderNotificationEmail } from '@/lib/notifications/email';

/**
 * Push/Email без реальной доставки и без секретов:
 *  - email-адаптер и шаблоны (disabled/ошибки транспорта/экранирование);
 *  - sendWebPush/isExpiredPushError с моком web-push;
 *  - scripts/send-push.mjs в дочернем процессе: dry-run, тестовый payload,
 *    очистка только мёртвых подписок (404/410), отсутствие VAPID.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEND_PUSH = path.join(ROOT, 'scripts', 'send-push.mjs');
const LOADER = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'web-push-stub-loader.mjs')).href;

const webpush = vi.hoisted(() => ({
  setVapidDetails: vi.fn(),
  sendNotification: vi.fn(),
}));
vi.mock('web-push', () => ({ default: webpush }));

const ORIGINAL_ENV = {
  VAPID_PUBLIC: process.env.VAPID_PUBLIC,
  VAPID_PRIVATE: process.env.VAPID_PRIVATE,
  PUSH_CONTACT: process.env.PUSH_CONTACT,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function loadPushSender() {
  vi.resetModules();
  return import('@/lib/notifications/push-sender');
}

const target = {
  endpoint: 'https://push.example/sub-1',
  p256dh: 'p256dh-key',
  auth: 'auth-key',
};

beforeEach(() => {
  webpush.setVapidDetails.mockReset();
  webpush.sendNotification.mockReset();
  delete process.env.VAPID_PUBLIC;
  delete process.env.VAPID_PRIVATE;
  delete process.env.PUSH_CONTACT;
});

afterEach(() => {
  restoreEnv();
});

describe('Email: адаптер и шаблоны — граничные случаи', () => {
  const ready = {
    EMAIL_ENABLED: 'true',
    EMAIL_PROVIDER: 'stub',
    EMAIL_FROM: 'noreply@test.local',
    EMAIL_API_KEY: 'test-key-stub',
  };

  it('emailEnvReady требует все поля и включённый флаг; пробелы не считаются значениями', () => {
    expect(emailEnvReady(ready)).toBe(true);
    expect(emailEnvReady({ ...ready, EMAIL_ENABLED: 'false' })).toBe(false);
    expect(emailEnvReady({ ...ready, EMAIL_ENABLED: 'TRUE' })).toBe(false);
    for (const field of ['EMAIL_PROVIDER', 'EMAIL_FROM', 'EMAIL_API_KEY'] as const) {
      expect(emailEnvReady({ ...ready, [field]: '   ' }), field).toBe(false);
      expect(emailEnvReady({ ...ready, [field]: undefined }), field).toBe(false);
    }
  });

  it('провайдер обрезается, а ошибка транспорта пробрасывается вызывающему (для retry/DLQ)', async () => {
    const send = vi.fn(async () => {
      throw new Error('Email 503');
    });
    const adapter = createEmailAdapter({ ...ready, EMAIL_PROVIDER: '  stub  ' }, { transport: { send } });
    expect(adapter.enabled).toBe(true);
    expect(adapter.provider).toBe('stub');
    await expect(adapter.send({ to: 'u@test.local', subject: 's', html: 'h', text: 't' })).rejects.toThrow('Email 503');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('id провайдера ограничен 200 символами; без id ответ без поля id', async () => {
    const longId = 'x'.repeat(300);
    const withId = createEmailAdapter(ready, { transport: { send: async () => ({ id: longId }) } });
    const res = await withId.send({ to: 'u@test.local', subject: 's', html: 'h', text: 't' });
    expect(res).toEqual({ status: 'sent', id: 'x'.repeat(200) });

    const withoutId = createEmailAdapter(ready, { transport: { send: async () => ({}) } });
    const res2 = await withoutId.send({ to: 'u@test.local', subject: 's', html: 'h', text: 't' });
    expect(res2).toEqual({ status: 'sent' });
    expect('id' in res2).toBe(false);
  });

  it('уведомление обрезает заголовок/текст и отклоняет ссылки с обратным слэшем или ведущим пробелом', () => {
    const long = renderNotificationEmail({
      title: 'T'.repeat(200),
      body: 'B'.repeat(500),
      link: '/safe',
      siteUrl: 'http://aninova.example:3000',
    });
    expect(long.subject).toBe(`AniNova: ${'T'.repeat(160)}`);
    expect(long.html).toContain('B'.repeat(400));
    expect(long.html).not.toContain('B'.repeat(401));
    expect(long.html).toContain('href="http://aninova.example:3000/safe"');

    for (const link of ['/\\evil.example', ' /profile', '//evil.example', 'https://evil.example', 'javascript:alert(1)']) {
      const res = renderNotificationEmail({ title: 'Ссылка', link, siteUrl: 'https://aninova.example' });
      expect(res.html, link).toContain('href="https://aninova.example"');
      expect(res.html, link).not.toContain('evil.example');
      expect(res.html, link).not.toContain('javascript:');
    }
  });

  it('дайджест ограничен 50 элементами, внешние и обратные ссылки заменяются на корень', () => {
    const items = Array.from({ length: 55 }, (_, i) => ({
      title: `Событие ${i + 1}`,
      body: i === 0 ? '<b>x</b>' : null,
      link: i === 1 ? 'https://evil.example' : i === 2 ? '/\\evil' : `/notifications/${i + 1}`,
    }));
    const digest = renderDigestEmail({ items, siteUrl: 'https://aninova.example' });
    expect(digest.subject).toBe('AniNova: дайджест уведомлений (50)');
    expect(digest.html).toContain('Событие 50');
    expect(digest.html).not.toContain('Событие 51');
    expect(digest.html).not.toContain('<b>x</b>');
    expect(digest.html).not.toContain('evil.example');
    expect(digest.html).toContain('href="https://aninova.example/notifications/4"');
    expect(digest.text.split('\n')).toHaveLength(50);
  });
});

describe('Push sender: VAPID, отправка и классификация ошибок', () => {
  it('без VAPID отправка выключена, web-push не вызывается', async () => {
    const { sendWebPush, isExpiredPushError } = await loadPushSender();
    const res = await sendWebPush(target, '{"title":"x"}');
    expect(res).toEqual({ ok: false, disabled: true, message: 'vapid_not_configured' });
    expect(webpush.setVapidDetails).not.toHaveBeenCalled();
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(isExpiredPushError(res)).toBe(false);
  });

  it('с VAPID настраивает ключи один раз и передаёт endpoint/keys/payload/опции', async () => {
    process.env.VAPID_PUBLIC = 'test-public';
    process.env.VAPID_PRIVATE = 'test-private';
    process.env.PUSH_CONTACT = 'mailto:ops@example.test';
    webpush.sendNotification.mockResolvedValue({ statusCode: 201 });
    const { sendWebPush } = await loadPushSender();

    const res = await sendWebPush(target, '{"title":"x"}');
    expect(res).toEqual({ ok: true, statusCode: 201 });
    expect(webpush.setVapidDetails).toHaveBeenCalledTimes(1);
    expect(webpush.setVapidDetails).toHaveBeenCalledWith('mailto:ops@example.test', 'test-public', 'test-private');
    expect(webpush.sendNotification).toHaveBeenCalledWith(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      '{"title":"x"}',
      { TTL: 3600, urgency: 'normal' },
    );

    await sendWebPush(target, '{"title":"y"}');
    expect(webpush.setVapidDetails).toHaveBeenCalledTimes(1);
    expect(webpush.sendNotification).toHaveBeenCalledTimes(2);
  });

  it('404/410 → expired и безопасное сообщение без URL/секретов; 5xx и сеть → retry', async () => {
    process.env.VAPID_PUBLIC = 'test-public';
    process.env.VAPID_PRIVATE = 'test-private';
    const { sendWebPush, isExpiredPushError } = await loadPushSender();

    webpush.sendNotification.mockRejectedValueOnce({
      statusCode: 410,
      body: 'Gone https://push.example/sub?token=secret-token',
    });
    const gone = await sendWebPush(target, '{}');
    expect(gone.ok).toBe(false);
    expect(gone.statusCode).toBe(410);
    expect(gone.message).toContain('HTTP 410');
    expect(gone.message).not.toContain('https://');
    expect(gone.message).not.toContain('secret-token');
    expect(isExpiredPushError(gone)).toBe(true);

    webpush.sendNotification.mockRejectedValueOnce({ statusCode: 404, body: 'Not found' });
    const missing = await sendWebPush(target, '{}');
    expect(isExpiredPushError(missing)).toBe(true);

    webpush.sendNotification.mockRejectedValueOnce({ statusCode: 503, body: 'unavailable' });
    const overloaded = await sendWebPush(target, '{}');
    expect(overloaded).toEqual({ ok: false, statusCode: 503, message: 'HTTP 503 unavailable' });
    expect(isExpiredPushError(overloaded)).toBe(false);

    webpush.sendNotification.mockRejectedValueOnce(new Error('socket hang up at https://push.example/sub'));
    const network = await sendWebPush(target, '{}');
    expect(network.ok).toBe(false);
    expect(network.statusCode).toBe(0);
    expect(network.message).toBe('socket hang up at [url]');
    expect(isExpiredPushError(network)).toBe(false);

    expect(isExpiredPushError({ ok: true, statusCode: 410 })).toBe(false);
    expect(isExpiredPushError({ ok: false, disabled: true, statusCode: 410 })).toBe(false);
    expect(isExpiredPushError({ ok: false, statusCode: 400 })).toBe(false);
  });
});

type SubRow = { id: string; endpoint: string; keys: { p256dh: string; auth: string } };
type CapturedRequest = { method: string; url: string };

function subRow(id: string, endpoint: string): SubRow {
  return { id, endpoint, keys: { p256dh: `p256dh-${id}`, auth: `auth-${id}` } };
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];

async function startFakeSupabase(rows: SubRow[]): Promise<{ url: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const method = req.method ?? '';
    const url = req.url ?? '';
    requests.push({ method, url });
    if (method === 'GET' && url === '/rest/v1/push_subs?select=id,endpoint,keys') {
      expect(req.headers.apikey).toBe('test-service-key');
      expect(req.headers.authorization).toBe('Bearer test-service-key');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
      return;
    }
    if (method === 'DELETE' && url.startsWith('/rest/v1/push_subs?id=eq.')) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('unexpected request');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake supabase did not bind a port');
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

interface ScriptRun {
  status: number | null;
  stdout: string;
  stderr: string;
  logPath: string;
  calls: Array<Record<string, unknown>>;
}

function runSendPush(input: {
  baseUrl: string;
  args: string[];
  vapid?: boolean;
  failEndpoint?: string;
  failStatus?: number;
}): Promise<ScriptRun> {
  return new Promise((resolve) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'aninova-send-push-'));
  tempDirs.push(dir);
  const logPath = path.join(dir, 'webpush.jsonl');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'VAPID_PUBLIC', 'VAPID_PRIVATE', 'PUSH_CONTACT']) {
    delete env[key];
  }
  env.NEXT_PUBLIC_SUPABASE_URL = input.baseUrl;
  env.SUPABASE_SERVICE_KEY = 'test-service-key';
  env.WEB_PUSH_STUB_LOG = logPath;
  if (input.vapid) {
    env.VAPID_PUBLIC = 'test-public';
    env.VAPID_PRIVATE = 'test-private';
    env.PUSH_CONTACT = 'mailto:ops@example.test';
  }
  if (input.failEndpoint && input.failStatus) {
    env.WEB_PUSH_STUB_FAIL_ENDPOINT = input.failEndpoint;
    env.WEB_PUSH_STUB_FAIL_STATUS = String(input.failStatus);
  }
  const child = spawn(process.execPath, ['--import', LOADER, SEND_PUSH, ...input.args], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 30_000);
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const finish = (status: number | null, extraError = '') => {
    clearTimeout(timer);
    const calls = existsSync(logPath)
      ? readFileSync(logPath, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
    resolve({
      status,
      stdout,
      stderr: stderr + extraError + (timedOut ? '\n[timeout]' : ''),
      logPath,
      calls,
    });
  };
  child.on('error', (error) => finish(null, '\n' + String(error)));
  child.on('close', (code) => finish(code));
  });
}

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('scripts/send-push.mjs: dry-run, тестовый payload и очистка мёртвых подписок', () => {
  it('--dry-run читает подписки, показывает payload и ничего не отправляет/не удаляет и не требует VAPID', async () => {
    const fake = await startFakeSupabase([
      subRow('sub-1', 'https://push.example/ok'),
      subRow('sub-2', 'https://push.example/dead'),
    ]);
    const run = await runSendPush({ baseUrl: fake.url, args: ['--test', '--dry-run'] });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('подписок: 2');
    expect(run.stdout).toContain('dry-run: подписок 2, отправка и удаление не выполнялись');
    expect(run.stdout).toContain('AniNova: тест push');
    expect(run.stdout).not.toContain('test-service-key');
    expect(run.calls).toEqual([]);
    expect(fake.requests).toEqual([{ method: 'GET', url: '/rest/v1/push_subs?select=id,endpoint,keys' }]);
  });

  it('--test без VAPID завершается ошибкой до обращения к Supabase', async () => {
    const fake = await startFakeSupabase([subRow('sub-1', 'https://push.example/ok')]);
    const run = await runSendPush({ baseUrl: fake.url, args: ['--test'] });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Нет VAPID_PUBLIC или VAPID_PRIVATE');
    expect(fake.requests).toEqual([]);
  });

  it('отправляет тестовый payload и удаляет только 404/410-подписку', async () => {
    const fake = await startFakeSupabase([
      subRow('sub-1', 'https://push.example/ok'),
      subRow('sub-2', 'https://push.example/dead'),
      subRow('sub-3', 'https://push.example/flaky'),
    ]);
    const run = await runSendPush({
      baseUrl: fake.url,
      args: ['--test'],
      vapid: true,
      failEndpoint: 'https://push.example/dead',
      failStatus: 410,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('режим: тестовый payload');
    expect(run.stdout).toContain('send fail: 410 https://push.example/dead');
    expect(run.stdout).toContain('отправлено 2/3, удалено мёртвых: 1');

    const vapidCall = run.calls.find((c) => c.type === 'vapid');
    expect(vapidCall).toEqual({
      type: 'vapid',
      subject: 'mailto:ops@example.test',
      publicKey: 'test-public',
      privateKey: 'test-private',
    });
    const sends = run.calls.filter((c) => c.type === 'send');
    expect(sends).toHaveLength(3);
    expect(sends.map((c) => c.endpoint)).toEqual([
      'https://push.example/ok',
      'https://push.example/dead',
      'https://push.example/flaky',
    ]);
    for (const send of sends) {
      expect(send.payload).toEqual({
        title: 'AniNova: тест push',
        body: 'Проверка доставки. Если вы это видите — push-пайплайн работает end-to-end.',
        url: '/schedule',
      });
      expect(send.options).toBeNull();
    }

    expect(fake.requests.filter((r) => r.method === 'DELETE')).toEqual([
      { method: 'DELETE', url: '/rest/v1/push_subs?id=eq.sub-2' },
    ]);
  });

  it('5xx при отправке не удаляет подписку', async () => {
    const fake = await startFakeSupabase([
      subRow('sub-1', 'https://push.example/ok'),
      subRow('sub-2', 'https://push.example/flaky'),
    ]);
    const run = await runSendPush({
      baseUrl: fake.url,
      args: ['--test'],
      vapid: true,
      failEndpoint: 'https://push.example/flaky',
      failStatus: 503,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('отправлено 1/2, удалено мёртвых: 0');
    expect(run.stdout).not.toContain('test-private');
    expect(fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  });

  it('пустой список подписок завершает работу без отправки', async () => {
    const fake = await startFakeSupabase([]);
    const run = await runSendPush({ baseUrl: fake.url, args: ['--test'], vapid: true });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain('подписок нет');
    expect(run.calls).toEqual([]);
    expect(fake.requests).toHaveLength(1);
  });
});