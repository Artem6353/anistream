import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DISCOVERY_RPC } from '../scripts/discovery/rpc.mjs';
import { buildSourceRequest, configuration, runPreflight } from '../scripts/discovery/preflight.mjs';

/**
 * Независимая проверка Discovery Radar (#79 / #82) и CI-контракта architecture B.
 *
 * #79 падал на preflight с HTTP 406 PGRST106 (схема discovery не экспонирована).
 * #82 переводит preflight/radar на public.discovery_rpc_* и остаётся unexposed.
 * Здесь закрепляем: preflight не ходит в discovery.* напрямую, Production-Ref
 * отклоняется до сети, RPC-миграция fail-closed и совпадает с candidate, а
 * workflow не ограничен branches: [main] (stacked PR #82 реально проверяется).
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readLf = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

const STAGING_REF = 'lbuqkcwlvqfyfzwgokdu';
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;
const PRODUCTION_URL = 'https://zroevqmqnsyglyodgunz.supabase.co';
const RPC_PATH = '/rest/v1/rpc/discovery_rpc_source_get';
const ENV = {
  NEXT_PUBLIC_SUPABASE_URL: STAGING_URL,
  SUPABASE_SERVICE_KEY: 'unit-test-placeholder-key',
};
const APPROVED_SOURCE = {
  source_key: 'wikidata',
  terms_review_status: 'approved',
  metadata_allowed: true,
  direct_api_allowed: true,
  language_availability_allowed: false,
};

type PreflightInit = {
  method: string;
  headers: Record<string, string>;
  body: string;
};

type FetchResult = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
};

function fakeFetch(result: FetchResult) {
  return vi.fn(async (_url: string, _init?: RequestInit): Promise<FetchResult> => result);
}

function topLevelMapping(text: string, key: string): Record<string, string> | null {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start === -1) return null;
  const result: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!line.startsWith(' ')) break;
    const trimmed = line.trim();
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    result[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim().replace(/\s+#.*$/, '');
  }
  return result;
}

function stripFullLineComments(text: string): string {
  // Убираем полноценные комментарии YAML/JS/SQL, чтобы документация с
  // упоминанием запрещённых паттернов не считалась реальным вызовом.
  return text
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !(
        trimmed.startsWith('#') ||
        trimmed.startsWith('//') ||
        trimmed.startsWith('/*') ||
        trimmed.startsWith('*') ||
        trimmed.startsWith('--')
      );
    })
    .join('\n');
}

function forwardBody(sql: string): string {
  const start = /^begin;\s*$/m.exec(sql);
  if (!start) throw new Error('SQL has no begin; statement');
  const rest = sql.slice(start.index);
  const end = /^commit;\s*$/m.exec(rest);
  if (!end) throw new Error('SQL has no commit; statement');
  return rest.slice(0, end.index + end[0].length);
}

describe('Discovery preflight (architecture B): independent check of #82', () => {
  it('бьёт в public.discovery_rpc_source_get и не отправляет Accept-Profile', () => {
    const request = buildSourceRequest(STAGING_URL, 'unit-test-placeholder-key');
    expect(request.url).toBe(`${STAGING_URL}${RPC_PATH}`);
    expect(request.init.method).toBe('POST');
    expect(JSON.parse(String(request.init.body))).toEqual({ p_source_key: 'wikidata' });
    const headers = request.init.headers as Record<string, string>;
    expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain('accept-profile');
    expect(headers['X-AniNova-Discovery']).toBe('read-only-preflight');
    // Read-only: в запросе нет ни одной таблицы discovery.* и никакого source_key=eq.
    expect(request.url).not.toContain('/rest/v1/sources');
    expect(request.url).not.toContain('source_key=eq.');
  });

  it('406 PGRST106 (прямая схема discovery) больше не возникает: ошибка RPC содержит код и ничего не печатает лишнего', async () => {
    const fetchImpl = fakeFetch({
      ok: false,
      status: 406,
      json: async () => ({
        code: 'PGRST106',
        message: 'The schema must be one of the following: public',
      }),
    });
    const error = await runPreflight({ env: ENV, fetchImpl, log: () => {} }).then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain('HTTP 406 (code PGRST106)');
    expect(error?.message).toContain('public.discovery_rpc_source_get');
    expect(error?.message).not.toContain('The schema must be one of the following');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, PreflightInit];
    expect(url).toBe(`${STAGING_URL}${RPC_PATH}`);
    expect(JSON.stringify(init.headers).toLowerCase()).not.toContain('accept-profile');
    expect(init.headers.Authorization ?? init.headers.authorization).toBe('Bearer unit-test-placeholder-key');
  });

  it('404 PGRST202 (RPC ещё не установлена владельцем) остаётся честным красным preflight', async () => {
    const fetchImpl = fakeFetch({
      ok: false,
      status: 404,
      json: async () => ({
        code: 'PGRST202',
        message: 'Could not find the function public.discovery_rpc_source_get(p_source_key)',
      }),
    });
    await expect(runPreflight({ env: ENV, fetchImpl, log: () => {} })).rejects.toThrow(
      /Supabase discovery RPC read failed: HTTP 404 \(code PGRST202\)/,
    );
    // Без применённой миграции PASS напечатан быть не может.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('Production и любой не-staging ref отклоняются до сетевого запроса', async () => {
    expect(() => configuration({ NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_URL, SUPABASE_SERVICE_KEY: 'k' })).toThrow(
      /non-staging/,
    );
    expect(() =>
      configuration({ NEXT_PUBLIC_SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_KEY: 'k' }),
    ).toThrow(/non-staging/);
    expect(() =>
      configuration({ NEXT_PUBLIC_SUPABASE_URL: `http://${STAGING_REF}.supabase.co`, SUPABASE_SERVICE_KEY: 'k' }),
    ).toThrow(/non-staging/);

    const fetchImpl = fakeFetch({ ok: true, status: 200, json: async () => [APPROVED_SOURCE] });
    await expect(
      runPreflight({
        env: { NEXT_PUBLIC_SUPABASE_URL: PRODUCTION_URL, SUPABASE_SERVICE_KEY: 'k' },
        fetchImpl,
        log: () => {},
      }),
    ).rejects.toThrow(/non-staging/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('PASS печатается только после ровно одного approved metadata-only чтения', async () => {
    const lines: string[] = [];
    const fetchImpl = fakeFetch({ ok: true, status: 200, json: async () => [APPROVED_SOURCE] });
    await runPreflight({ env: ENV, fetchImpl, log: (line: string) => lines.push(String(line)) });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(lines[0]).toBe('Discovery Data API preflight: PASS');
    expect(lines).toContain(`Project ref: ${STAGING_REF}`);
    expect(lines).toContain('RPC: public.discovery_rpc_source_get');
    expect(lines.at(-1)).toBe('No database writes or external source requests were made.');

    for (const row of [
      { ...APPROVED_SOURCE, language_availability_allowed: true },
      { ...APPROVED_SOURCE, terms_review_status: 'pending_review' },
      { ...APPROVED_SOURCE, metadata_allowed: false },
      { ...APPROVED_SOURCE, direct_api_allowed: false },
    ]) {
      const rejectedLines: string[] = [];
      const rejectedFetch = fakeFetch({ ok: true, status: 200, json: async () => [row] });
      await expect(
        runPreflight({ env: ENV, fetchImpl: rejectedFetch, log: (line: string) => rejectedLines.push(String(line)) }),
      ).rejects.toThrow(/metadata-only approved state/);
      expect(rejectedLines).toEqual([]);
    }
  });

  it('в scripts/discovery нет Production-ref и маскировки PGRST106 через Accept-Profile', () => {
    for (const name of ['preflight.mjs', 'radar.mjs', 'rpc.mjs']) {
      const source = stripFullLineComments(readLf(`scripts/discovery/${name}`));
      expect(source, name).not.toContain('zroevqmqnsyglyodgunz');
    }
    for (const name of ['preflight.mjs', 'radar.mjs']) {
      const source = stripFullLineComments(readLf(`scripts/discovery/${name}`));
      expect(source, name).not.toContain('Accept-Profile');
      expect(source, name).not.toContain('/rest/v1/sources');
    }
  });
});

describe('Discovery CI workflows', () => {
  const preflight = readLf('.github/workflows/discovery-staging-preflight.yml');
  const radar = readLf('.github/workflows/discovery-radar.yml');

  it('preflight запускается на stacked PR и integration-ветках, а не только на main', () => {
    // Регрессия #82: при `branches: [main]` PR с базой automation/* не проверялся вовсе.
    expect(preflight).not.toMatch(/^\s{4}branches:/m);
    expect(preflight).toMatch(/^\s{2}pull_request:\s*\n\s{4}paths:/m);
    expect(preflight).toContain('"scripts/discovery/**"');
    expect(preflight).toContain('".github/workflows/discovery-staging-preflight.yml"');
    expect(preflight).toMatch(/^\s{2}workflow_dispatch:/m);
    expect(topLevelMapping(preflight, 'permissions')).toEqual({ contents: 'read' });
    expect(preflight).not.toContain('write-all');
    // Fork-PR не получает staging-секреты.
    expect(preflight).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(preflight).toContain('node scripts/discovery/preflight.mjs');
  });

  it('preflight берёт Supabase-переменные только из secrets и не содержит литералов ключей', () => {
    const envLines = preflight
      .split('\n')
      .filter((line) => /^\s*(?:NEXT_PUBLIC_SUPABASE_URL|SUPABASE_URL|SUPABASE_SERVICE_KEY):/.test(line));
    expect(envLines.length).toBeGreaterThanOrEqual(3);
    for (const line of envLines) {
      expect(line, line.trim()).toMatch(/\$\{\{\s*secrets\./);
    }
    expect(preflight).not.toContain('Accept-Profile');
    expect(preflight).not.toMatch(/eyJhbGciOi[A-Za-z0-9_-]{10,}/);
    expect(preflight).not.toMatch(/sb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}/);
  });

  it('radar остаётся ручным до PASS: без cron/schedule, с безопасным concurrency', () => {
    const active = stripFullLineComments(radar);
    expect(active).not.toMatch(/^\s*schedule:/m);
    expect(active).not.toMatch(/^\s*-\s*cron:/m);
    expect(active).not.toMatch(/^\s*pull_request:/m);
    expect(active).toMatch(/^\s{2}workflow_dispatch:/m);
    expect(active).toContain('RADAR_LIMIT');
    expect(topLevelMapping(radar, 'permissions')).toEqual({ contents: 'read' });
    expect(topLevelMapping(radar, 'concurrency')).toEqual({
      group: 'aninova-discovery-radar',
      'cancel-in-progress': 'false',
    });
    expect(radar).toContain('node scripts/discovery/radar.mjs --limit "$RADAR_LIMIT"');
    for (const line of radar.split('\n').filter((l) => /^\s*(?:NEXT_PUBLIC_SUPABASE_URL|SUPABASE_URL|SUPABASE_SERVICE_KEY):/.test(l))) {
      expect(line, line.trim()).toMatch(/\$\{\{\s*secrets\./);
    }
  });
});

describe('Discovery RPC migration (architecture B): fail-closed и совпадение с candidate', () => {
  const migrationPath = 'supabase/migrations/20261221030941_discovery_rpc_architecture_b.sql';
  const rollbackPath = 'supabase/rollback/20261221030941_discovery_rpc_architecture_b_rollback.sql';
  const candidatePath = 'supabase/candidates/discovery_rpc_phase1e_candidate.sql';
  const migration = readLf(migrationPath);
  const rollback = readLf(rollbackPath);
  const candidate = readLf(candidatePath);

  const HELPERS = ['discovery_rpc_assert_caller', 'discovery_rpc_assert_source_approved'];
  const EXPECTED_RPC = Object.values(DISCOVERY_RPC).sort();

  it('объявляет ровно 10 RPC из контракта rpc.mjs и 2 внутренних helper', () => {
    const defined = [...migration.matchAll(/^create or replace function public\.(discovery_rpc_[a-z_]+)\(/gm)]
      .map((match) => match[1])
      .sort();
    expect(defined).toEqual([...HELPERS, ...EXPECTED_RPC].sort());
    expect(EXPECTED_RPC).toHaveLength(10);
  });

  it('10 RPC — SECURITY DEFINER с search_path = \'\', helper\'ы — SECURITY INVOKER', () => {
    expect((migration.match(/^security definer$/gm) ?? []).length).toBe(10);
    expect((migration.match(/^security invoker$/gm) ?? []).length).toBe(2);
    expect((migration.match(/^set search_path = ''$/gm) ?? []).length).toBe(12);
  });

  it('EXECUTE у RPC только у service_role; helper\'ы недоступны даже service_role; PUBLIC/anon/authenticated отозваны', () => {
    for (const rpc of EXPECTED_RPC) {
      const signature = `${rpc}\\([^)]*\\)`;
      expect(migration, rpc).toMatch(
        new RegExp(`revoke all on function public\\.${signature} from public, anon, authenticated;`),
      );
      expect(migration, rpc).toMatch(
        new RegExp(`grant execute on function public\\.${signature} to service_role;`),
      );
    }
    for (const helper of HELPERS) {
      expect(migration, helper).toMatch(
        new RegExp(`revoke all on function public\\.${helper}\\([^)]*\\) from public, anon, authenticated, service_role;`),
      );
      expect(migration, helper).not.toMatch(
        new RegExp(`grant execute on function public\\.${helper}\\(`),
      );
    }
    const grants = [...migration.matchAll(/^grant execute on function public\.(discovery_rpc_[a-z_]+)\(/gm)].map(
      (match) => match[1],
    );
    expect(grants.sort()).toEqual(EXPECTED_RPC);
  });

  it('миграция не экспонирует discovery и не меняет таблицы/роли/настройки PostgREST', () => {
    expect(migration).not.toMatch(/grant\s+usage\s+on\s+schema\s+discovery/i);
    expect(migration).not.toMatch(/grant\s+[a-z, ]+\s+on\s+(?:table\s+)?discovery\./i);
    expect(migration).not.toMatch(/^\s*(?:create|alter|drop)\s+table/im);
    expect(migration).not.toMatch(/alter\s+(?:role|database|system)/i);
    expect(migration).not.toContain('pgrst.db_schemas');
    const statements = stripFullLineComments(migration);
    expect(statements).not.toMatch(/^\s*set\s+config\s+.*exposed/i);
  });

  it('rollback удаляет только 12 функций и не трогает discovery.* таблицы', () => {
    const dropped = [...rollback.matchAll(/^drop function if exists public\.(discovery_rpc_[a-z_]+)\(/gm)].map(
      (match) => match[1],
    );
    expect(dropped.sort()).toEqual([...HELPERS, ...EXPECTED_RPC].sort());
    expect(rollback).not.toMatch(/\bdrop\s+table\b/i);
    expect(rollback).not.toMatch(/\balter\s+table\b/i);
    expect(rollback).not.toMatch(/\bdrop\s+schema\b/i);
    expect(rollback).not.toMatch(/\bgrant\b/i);
    expect(rollback).not.toMatch(/discovery\.[a-z_]/i);
  });

  it('forward body миграции байт-в-байт совпадает с candidate, а candidate соответствует SHA256 из шапки миграции', () => {
    expect(forwardBody(migration)).toBe(forwardBody(candidate));
    const candidateSha = createHash('sha256').update(candidate).digest('hex');
    expect(candidateSha).toBe('6d6dd3f6a2ff9bc9a60d596dcf10956759142f03ba8f5d238d66119c4dea5407');
    expect(migration).toContain(candidateSha);
  });

  it('миграция не применена автоматически: нет workflow/скрипта, исполняющего файл миграции', () => {
    const workflows = [
      '.github/workflows/discovery-radar.yml',
      '.github/workflows/discovery-staging-preflight.yml',
    ].map(readLf);
    for (const workflow of workflows) {
      expect(workflow).not.toContain('20261221030941_discovery_rpc_architecture_b');
      expect(workflow).not.toMatch(/\bpsql\b|supabase\s+db\s+push|db\s+reset/i);
    }
    expect(migration).toContain('not been applied to staging or production');
  });
});