import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * CRON/Episode Automation: контракт всех GitHub Actions workflow.
 *
 * Без YAML-зависимости (как tests/test_workflow_permissions.py): проверяем
 * верхнеуровневые permissions/concurrency, расписания cron, наличие
 * workflow_dispatch и точные env/inputs у ключевых sync/push/backup workflow.
 * Тест ловит дрейф расписаний и случайное удаление сериализации cron-прогонов.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const NAMES = readdirSync(WORKFLOWS)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .sort();
const read = (name: string) => readFileSync(path.join(WORKFLOWS, name), 'utf8');

function cronExpressions(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /cron:\s*['"]?([^'"\]}#]+)['"]?/.exec(line);
    if (match) out.push(match[1].trim());
  }
  return out;
}

function topLevelMapping(text: string, key: string): Record<string, string> | null {
  const lines = text.split(/\r?\n/);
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

const SCHEDULES: Record<string, string[]> = {
  'backup-weekly.yml': ['0 3 * * 0'],
  'db-size.yml': ['30 5 * * *'],
  'episode-coverage-weekly.yml': ['0 6 * * 1'],
  'hydrate.yml': ['0 */6 * * *'],
  'production-health.yml': ['0 */2 * * *'],
  'push-daily.yml': ['0 15 * * *'],
  'qa-e2e.yml': ['0 7 * * 1'],
  'rls.yml': ['0 4 * * 1'],
  'sync-airing.yml': ['*/30 * * * *'],
  'sync-catalog.yml': ['0 */6 * * *'],
  'sync-episodes.yml': ['15 */6 * * *', '40 3 * * *'],
  'sync-sources.yml': ['35 */6 * * *', '30 2 * * 0'],
  'sync-titles-db.yml': ['40 4 * * 0'],
  'uptime.yml': ['*/10 * * * *'],
};

const DATA_WRITING_GROUPS: Record<string, string> = {
  'sync-episodes.yml': 'aninova-sync-episodes',
  'sync-airing.yml': 'aninova-sync-airing',
  'sync-catalog.yml': 'aninova-catalog-sync',
  'sync-sources.yml': 'aninova-sync-sources',
  'sync-titles-db.yml': 'aninova-titles-db',
  'hydrate.yml': 'aninova-hydrate',
  'push-daily.yml': 'aninova-push-daily',
  'backup-weekly.yml': 'aninova-backup-weekly',
  'db-size.yml': 'aninova-db-size',
  'episode-coverage-weekly.yml': 'aninova-episode-coverage-weekly',
};

describe('CRON workflows: расписания и безопасность', () => {
  it('набор cron-расписаний совпадает с ожидаемым (нет потерянных/неожиданных schedule)', () => {
    const actual = Object.fromEntries(
      NAMES.map((name) => [name, cronExpressions(read(name))] as const).filter(([, crons]) => crons.length > 0),
    );
    expect(actual).toEqual(SCHEDULES);
    const scheduled = Object.keys(actual).sort();
    expect(scheduled).toHaveLength(14);
    expect(NAMES.filter((name) => !scheduled.includes(name))).toEqual([
      'ci.yml',
      'discovery-radar.yml',
      'discovery-staging-preflight.yml',
      'e2e.yml',
      'episode-coverage-report.yml',
      'provider-cache-migration-apply.yml',
      'provider-cache-migration-dry-run.yml',
      'push-test.yml',
      'refresh-kodik-episode-cache.yml',
      'repair-catalog-descriptions.yml',
    ]);
  });

  it('каждый workflow объявляет least-privilege permissions и не использует write-all', () => {
    expect(NAMES.length).toBeGreaterThanOrEqual(20);
    const offenders: string[] = [];
    const groups = new Set<string>();
    for (const name of NAMES) {
      const text = read(name);
      if (/permissions:\s*write-all/.test(text)) offenders.push(`${name}: permissions write-all`);
      if (/contents:\s*write-all/.test(text)) offenders.push(`${name}: contents write-all`);
      const permissions = topLevelMapping(text, 'permissions');
      if (!permissions) offenders.push(`${name}: нет top-level permissions:`);
      else if (!['read', 'write'].includes(permissions.contents ?? '')) {
        offenders.push(`${name}: permissions.contents=${permissions.contents ?? '<missing>'}`);
      }
      if (Object.keys(permissions ?? {}).length > 2) offenders.push(`${name}: слишком широкие permissions (${Object.keys(permissions ?? {}).join(', ')})`);

      if (cronExpressions(text).length > 0) {
        const concurrency = topLevelMapping(text, 'concurrency');
        if (!concurrency) {
          offenders.push(`${name}: нет top-level concurrency`);
        } else {
          if (!concurrency.group) offenders.push(`${name}: concurrency без group`);
          if (groups.has(concurrency.group)) offenders.push(`${name}: дублируется concurrency group ${concurrency.group}`);
          groups.add(concurrency.group);
          if (concurrency['cancel-in-progress'] !== 'false' && name !== 'qa-e2e.yml') {
            offenders.push(`${name}: cron должен иметь cancel-in-progress: false`);
          }
        }
        if (!/^\s{2}workflow_dispatch:/m.test(text)) offenders.push(`${name}: schedule без workflow_dispatch`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('data-writing cron workflow сериализованы без отмены активного прогона', () => {
    for (const [name, group] of Object.entries(DATA_WRITING_GROUPS)) {
      const concurrency = topLevelMapping(read(name), 'concurrency');
      expect(concurrency, name).toEqual({ group, 'cancel-in-progress': 'false' });
    }
    // qa-e2e — единственное расписание с отменой предыдущего прогона (это тесты, не запись данных).
    expect(topLevelMapping(read('qa-e2e.yml'), 'concurrency')).toEqual({
      group: 'aninova-qa-e2e',
      'cancel-in-progress': 'true',
    });
  });

  it('sync-episodes: окна онгоингов/полного прохода, секреты, чекпоинт и режимы', () => {
    const text = read('sync-episodes.yml');
    expect(text).toContain('node-version: 24');
    expect(text).toMatch(/timeout-minutes:\s*350/);
    expect(text).toMatch(/NEXT_PUBLIC_SUPABASE_URL:\s*\$\{\{\s*secrets\.NEXT_PUBLIC_SUPABASE_URL\s*\}\}/);
    expect(text).toMatch(/SUPABASE_SERVICE_KEY:\s*\$\{\{\s*secrets\.SUPABASE_SERVICE_KEY\s*\}\}/);
    expect(text).toMatch(/SHIKIMORI_USER_AGENT:\s*\$\{\{\s*secrets\.SHIKIMORI_USER_AGENT\s*\}\}/);
    expect(text).toContain('node scripts/sync-episodes.mjs $ARGS');
    expect(text).toContain('.cache/sync-episodes-checkpoint.json');
    expect(text).toContain('restore-keys:');
    // cron «40 3» (UTC 03:xx) → full; остальные запуски → ongoing.
    expect(text).toMatch(/elif \[ "\$\(date -u \+%-H\)" = "3" \]; then\s+mode="full"\s+else\s+mode="ongoing"/);
    expect(text).toContain('--mode $mode');
    expect(text).toContain('options: [ongoing, full]');
    expect(text).toContain('if: always()');
    expect(text).toMatch(/coverage report[\s\S]*node scripts\/sync-episodes\.mjs --report \|\| true/);
  });

  it('sync-airing: каждые 30 минут, секреты и предупреждение при сбое', () => {
    const text = read('sync-airing.yml');
    expect(text).toContain('node-version: 24');
    expect(text).toMatch(/timeout-minutes:\s*15/);
    expect(text).toMatch(/NEXT_PUBLIC_SUPABASE_URL:\s*\$\{\{\s*secrets\.NEXT_PUBLIC_SUPABASE_URL\s*\}\}/);
    expect(text).toMatch(/SUPABASE_SERVICE_KEY:\s*\$\{\{\s*secrets\.SUPABASE_SERVICE_KEY\s*\}\}/);
    expect(text).toMatch(/SHIKIMORI_USER_AGENT:\s*\$\{\{\s*secrets\.SHIKIMORI_USER_AGENT\s*\}\}/);
    expect(text).toContain('run: node scripts/sync-airing.mjs');
    expect(text).toMatch(/if: failure\(\)[\s\S]*::warning::sync-airing/);
  });

  it('hydrate/sync-sources/sync-catalog/sync-titles-db: секреты только из GitHub secrets, без литералов', () => {
    for (const name of ['hydrate.yml', 'sync-sources.yml', 'sync-catalog.yml', 'sync-titles-db.yml']) {
      const text = read(name);
      expect(text, name).toContain('node-version: 24');
      for (const line of text.split(/\r?\n/)) {
        if (!/^\s*[A-Z][A-Z0-9_]*(?:URL|KEY|TOKEN|SECRET|USER_AGENT):\s/.test(line)) continue;
        if (/^\s*#/.test(line)) continue;
        expect(line, `${name}: ${line.trim()}`).toMatch(/\$\{\{/);
      }
    }
    const hydrate = read('hydrate.yml');
    expect(hydrate).toMatch(/dry_run:/);
    expect(hydrate).toMatch(/DRY_RUN:/);
    expect(hydrate).toContain('if: ${{ !(github.event_name == \'workflow_dispatch\' && inputs.dry_run) }}');
    expect(read('sync-titles-db.yml')).toContain('--dry-run');
  });

  it('ни один workflow не запускает pull_request_target и не содержит JWT/сервисных ключей в открытом виде', () => {
    const offenders: string[] = [];
    for (const name of NAMES) {
      const text = read(name);
      if (/^\s*pull_request_target:/m.test(text)) offenders.push(`${name}: pull_request_target`);
      if (/eyJhbGciOi[A-Za-z0-9_-]{10,}/.test(text)) offenders.push(`${name}: JWT-литерал`);
      if (/sb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}/.test(text)) offenders.push(`${name}: Supabase key-литерал`);
    }
    expect(offenders).toEqual([]);
  });
});

/** Ветки из on.<event>.branches (поддерживает inline-список и блочный). */
function triggerBranches(text: string, event: 'push' | 'pull_request'): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${event}:`);
  if (start === -1) return [];
  const branches: string[] = [];
  let inside = false;
  const clean = (value: string) => value.trim().replace(/^['"]|['"]$/g, '');
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line) || /^  \S/.test(line)) break;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('branches:')) {
      const inline = trimmed.slice('branches:'.length).trim();
      if (inline.startsWith('[')) {
        for (const item of inline.replace(/^\[|\]$/g, '').split(',')) {
          const value = clean(item);
          if (value) branches.push(value);
        }
      } else {
        inside = true;
      }
      continue;
    }
    if (inside) {
      if (trimmed.startsWith('- ')) branches.push(clean(trimmed.slice(2)));
      else inside = false;
    }
  }
  return branches;
}

describe('CI gates: test/** и integration/** проверяются автоматически без расширения прав', () => {
  it('ci.yml срабатывает на push и pull_request для main, dev, test/** и integration/**', () => {
    for (const event of ['push', 'pull_request'] as const) {
      const branches = triggerBranches(read('ci.yml'), event);
      for (const expected of ['main', 'dev', 'test/**', 'integration/**']) {
        expect(branches, `ci.yml ${event}`).toContain(expected);
      }
    }
    expect(topLevelMapping(read('ci.yml'), 'permissions')).toEqual({ contents: 'read' });
    expect(read('ci.yml')).not.toMatch(/write-all/);
  });

  it('e2e.yml срабатывает на push и pull_request для test/** и integration/**, права только contents: read', () => {
    for (const event of ['push', 'pull_request'] as const) {
      const branches = triggerBranches(read('e2e.yml'), event);
      for (const expected of ['test/**', 'integration/**']) {
        expect(branches, `e2e.yml ${event}`).toContain(expected);
      }
    }
    expect(triggerBranches(read('e2e.yml'), 'push')).toContain('main');
    expect(triggerBranches(read('e2e.yml'), 'pull_request')).toEqual(
      expect.arrayContaining(['main', 'dev', 'test/**', 'integration/**']),
    );
    expect(read('e2e.yml')).toMatch(/^  workflow_dispatch:/m);
    expect(topLevelMapping(read('e2e.yml'), 'permissions')).toEqual({ contents: 'read' });
    expect(read('e2e.yml')).not.toMatch(/write-all|contents:\s*write/);
  });
});