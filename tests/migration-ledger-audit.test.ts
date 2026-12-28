import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Migration ledger audit (только чтение файлов, без сети и без применения к Supabase).
 *
 * Источник истины — раздел D readiness-отчёта (снимок staging aninova-staging):
 *   pre-audit ledger 49 (последняя 20261213200323) + 4 применённых = post-audit 53;
 *   в изолированном push-каталоге 53 = 41 repo-файл + 12 ledger-only миграций staging.
 *
 * Манифест supabase/migration-ledger.audit.json фиксирует расхождение repo ↔ ledger.
 * Тест ловит дрейф: если файл миграции переименован/удалён/добавлен, если 12
 * ledger-only версий забыты или внезапно появились в repo, если какой-либо workflow
 * или скрипт пытается автоматически применить ledger-only или discovery-миграцию.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readLf = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

const STAGING_REF = 'lbuqkcwlvqfyfzwgokdu';
const DISCOVERY_VERSION = '20261221030941';
const DISCOVERY_FILE = '20261221030941_discovery_rpc_architecture_b.sql';

type LedgerEntry = {
  version: string;
  name: string;
  file?: string;
  status?: string;
  appliedToStaging?: boolean;
  note?: string;
};
type Manifest = {
  schemaVersion: number;
  auditedAt: string;
  source: string;
  environment: string;
  projectRef: string;
  productionTouched: boolean;
  stagingSnapshot: {
    preAudit: { ledgerCount: number; lastVersion: string };
    postAudit: { ledgerCount: number; lastVersion: string };
  };
  appliedInAudit: LedgerEntry[];
  repoAtAudit: { fileCount: number; note: string };
  ledgerOnly: LedgerEntry[];
  repoOnlyAfterAudit: LedgerEntry[];
  ownerActions: string[];
};

const manifest = JSON.parse(readLf('supabase/migration-ledger.audit.json')) as Manifest;
const report = readLf('ANINOVA_3_0_INTEGRATION_READINESS_REPORT.md');

const repoMigrations = readdirSync(path.join(ROOT, 'supabase', 'migrations'))
  .filter((name) => name.endsWith('.sql'))
  .sort();
const repoVersion = (file: string) => file.split('_')[0];

function parseAuditTable() {
  const pre = /^\|\s*До применения \(pre-audit\)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|/m.exec(report);
  const post = /^\|\s*После применения \(post-audit\)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|/m.exec(report);
  if (!pre || !post) throw new Error('D.1 table not found in readiness report');
  return {
    pre: { ledgerCount: Number(pre[1]), lastVersion: pre[2] },
    post: { ledgerCount: Number(post[1]), lastVersion: post[2] },
  };
}

function parseAppliedInAudit(): Array<{ version: string; name: string }> {
  const lines = report.split('\n');
  const start = lines.findIndex((line) => line.startsWith('Применённые версии (ledger):'));
  if (start === -1) throw new Error('applied list not found in readiness report');
  const result: Array<{ version: string; name: string }> = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^(\d+)\.\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) break;
    result.push({ version: match[2], name: match[3] });
  }
  return result;
}

function parseLedgerOnlyFromReport(): string[] {
  const line = report.split('\n').find((l) => l.includes('12 исторических ledger-only'));
  if (!line) throw new Error('ledger-only list not found in readiness report');
  const match = /DbPushMissingLocalError\):\s*([^.]+)\./.exec(line);
  if (!match) throw new Error('ledger-only list format changed');
  return match[1].split(',').map((item) => item.trim());
}

function hasRepoFileWithVersion(version: string): boolean {
  return repoMigrations.some((file) => repoVersion(file) === version);
}

function walkFiles(dirRel: string, exts: string[]): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(path.join(ROOT, rel))) {
      const childRel = `${rel}/${entry}`;
      const full = path.join(ROOT, childRel);
      if (statSync(full).isDirectory()) walk(childRel);
      else if (exts.some((ext) => entry.endsWith(ext))) out.push(childRel);
    }
  };
  walk(dirRel);
  return out.sort();
}

function stripFullLineComments(text: string): string {
  return text
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !(trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('--'));
    })
    .join('\n');
}

describe('Migration ledger audit: staging snapshot ↔ repo ↔ readiness report', () => {
  it('D.1/D.4 отчёта совпадают с манифестом: 49 → 53, последняя версия 20261227030000', () => {
    const table = parseAuditTable();
    expect(table.pre).toEqual(manifest.stagingSnapshot.preAudit);
    expect(table.post).toEqual(manifest.stagingSnapshot.postAudit);
    expect(table.pre).toEqual({ ledgerCount: 49, lastVersion: '20261213200323' });
    expect(table.post).toEqual({ ledgerCount: 53, lastVersion: '20261227030000' });

    // D.4 post-audit: "Ledger: 53, последняя 20261227030000".
    expect(report).toMatch(/Ledger:\s*53,\s*последняя\s+20261227030000/);

    // Арифметика D.1/D.2 сходится без допущений.
    expect(table.pre.ledgerCount + manifest.appliedInAudit.length).toBe(table.post.ledgerCount);
    expect(manifest.repoAtAudit.fileCount + manifest.ledgerOnly.length).toBe(table.post.ledgerCount);
    // pre-audit = repo-файлы без 4 новых (41 − 4 = 37) + 12 ledger-only.
    expect(manifest.repoAtAudit.fileCount - manifest.appliedInAudit.length + manifest.ledgerOnly.length).toBe(
      table.pre.ledgerCount,
    );
  });

  it('4 применённых миграции из D.1 совпадают с манифестом, лежат в repo и идут строго по порядку', () => {
    const fromReport = parseAppliedInAudit();
    expect(fromReport).toHaveLength(4);
    expect(fromReport.map((entry) => `${entry.version}_${entry.name}`)).toEqual(
      manifest.appliedInAudit.map((entry) => `${entry.version}_${entry.name}`),
    );
    const versions = manifest.appliedInAudit.map((entry) => entry.version);
    expect([...versions].sort()).toEqual(versions); // уже по возрастанию
    expect(versions.at(-1)).toBe(manifest.stagingSnapshot.postAudit.lastVersion);
    expect(versions[0]).toBe('20261227000000');

    for (const entry of manifest.appliedInAudit) {
      const expectedFile = `${entry.version}_${entry.name}.sql`;
      expect(entry.file, entry.version).toBe(`supabase/migrations/${expectedFile}`);
      expect(repoMigrations, entry.version).toContain(expectedFile);
      const sql = readLf(entry.file!);
      expect(sql.length, entry.version).toBeGreaterThan(500);
      expect(sql, entry.version).toMatch(/^\s*(?:create|alter|grant|revoke)\s/im);
    }
  });

  it('12 ledger-only версий из D.2 совпадают с манифестом, отсортированы и отсутствуют в repo', () => {
    const fromReport = parseLedgerOnlyFromReport();
    expect(fromReport).toHaveLength(12);
    expect(manifest.ledgerOnly).toHaveLength(12);
    expect(manifest.ledgerOnly.map((entry) => `${entry.version}_${entry.name}`)).toEqual(fromReport);

    const versions = manifest.ledgerOnly.map((entry) => entry.version);
    expect([...versions].sort()).toEqual(versions);
    expect(new Set(versions).size).toBe(12);
    expect(versions.at(-1)).toBe(manifest.stagingSnapshot.preAudit.lastVersion);

    for (const entry of manifest.ledgerOnly) {
      expect(entry.status, entry.version).toBe('missing_in_repo');
      // Ни одного файла с такой версией в repo нет (иначе ledger-only пора убрать из списка).
      expect(hasRepoFileWithVersion(entry.version), entry.version).toBe(false);
    }
  });

  it('repo сейчас: 42 файла = 41 на момент аудита + discovery (pending_owner_apply), версии уникальны', () => {
    expect(repoMigrations).toHaveLength(42);
    expect(repoMigrations).toHaveLength(manifest.repoAtAudit.fileCount + manifest.repoOnlyAfterAudit.length);

    const versions = repoMigrations.map(repoVersion);
    expect(new Set(versions).size).toBe(repoMigrations.length);

    // Repo-only — ровно discovery-миграция, не применённая на staging и не входящая в ledger-only.
    expect(manifest.repoOnlyAfterAudit).toHaveLength(1);
    const discovery = manifest.repoOnlyAfterAudit[0];
    expect(discovery.version).toBe(DISCOVERY_VERSION);
    expect(discovery.file).toBe(`supabase/migrations/${DISCOVERY_FILE}`);
    expect(discovery.status).toBe('pending_owner_apply');
    expect(discovery.appliedToStaging).toBe(false);
    expect(repoMigrations).toContain(DISCOVERY_FILE);
    expect(manifest.ledgerOnly.map((entry) => entry.version)).not.toContain(DISCOVERY_VERSION);
    expect(manifest.appliedInAudit.map((entry) => entry.version)).not.toContain(DISCOVERY_VERSION);

    // Discovery-версия старше уже применённых 20261227* — применение out-of-order, поэтому только вручную.
    expect(DISCOVERY_VERSION < manifest.appliedInAudit[0].version).toBe(true);
    expect(discovery.note ?? '').toContain('out-of-order');
  });

  it('манифест не содержит Production-ref и фиксирует только staging', () => {
    expect(manifest.environment).toBe('aninova-staging');
    expect(manifest.projectRef).toBe(STAGING_REF);
    expect(manifest.productionTouched).toBe(false);
    expect(readLf('supabase/migration-ledger.audit.json')).not.toContain('zroevqmqnsyglyodgunz');
    expect(manifest.ownerActions.length).toBeGreaterThanOrEqual(3);
    expect(manifest.ownerActions.join('\n')).toContain(STAGING_REF);
  });
});

describe('Migration ledger audit: никакого автоматического применения', () => {
  const ledgerOnlyVersions = manifest.ledgerOnly.map((entry) => `${entry.version}_${entry.name}`);
  const workflows = readdirSync(path.join(ROOT, '.github', 'workflows'))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `.github/workflows/${name}`);

  it('workflow не упоминают ledger-only версии или discovery-миграцию и не запускают db push/psql', () => {
    expect(workflows.length).toBeGreaterThan(10);
    for (const rel of workflows) {
      const source = readLf(rel);
      const active = stripFullLineComments(source);
      for (const versionName of ledgerOnlyVersions) {
        expect(active, `${rel} → ${versionName}`).not.toContain(versionName);
      }
      expect(active, rel).not.toContain(DISCOVERY_VERSION);
      expect(active, rel).not.toMatch(/\bpsql\b|supabase\s+db\s+push|supabase\s+db\s+reset|\bdb\s+reset\b/i);
      expect(active, rel).not.toMatch(/migration-ledger/i);
    }
  });

  it('скрипты не применяют ledger-only/discovery-миграции; harness лишь исключает discovery из PGlite', () => {
    const scripts = walkFiles('scripts', ['.mjs', '.js', '.cjs', '.ts', '.ps1', '.sh']);
    expect(scripts.length).toBeGreaterThan(20);
    for (const rel of scripts) {
      const active = stripFullLineComments(readLf(rel));
      for (const versionName of ledgerOnlyVersions) {
        expect(active, `${rel} → ${versionName}`).not.toContain(versionName);
      }
      if (rel === 'scripts/lib/pglite-harness.mjs') {
        // Единственное допустимое упоминание discovery-миграции — явное исключение из наката.
        const refs = active.split('\n').filter((line) => line.includes(DISCOVERY_VERSION));
        expect(refs).toHaveLength(1);
        expect(refs[0]).toContain('REQUIRES_OUT_OF_BAND_SCHEMA');
        expect(active).toContain('!REQUIRES_OUT_OF_BAND_SCHEMA.includes(name)');
        expect(active).not.toMatch(/\bpsql\b|supabase\s+db\s+push/i);
      } else {
        expect(active, rel).not.toContain(DISCOVERY_VERSION);
      }
    }
  });
});