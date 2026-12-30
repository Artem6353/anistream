/**
 * Stage 3: static regression guard for the nine public Comics views.
 *
 * The nine views are owner-rights (SECURITY DEFINER) projections by design:
 * their publication, rights/evidence, adult and Russian-language gates live in
 * the SQL bodies, and the base tables are closed to anon/authenticated.
 *
 * This suite scans migrations, scripts and workflows WITHOUT a database:
 *   * no migration may set `security_invoker = on/true` on a comic_public_* view
 *     (top-level ALTER/CREATE VIEW or dynamic SQL inside a DO block);
 *   * no migration may grant direct privileges on a comic_* base table to
 *     anon, authenticated or PUBLIC;
 *   * the Stage 3 forward migration must carry all nine repair statements,
 *     both explicit REVOKE targets, read-only GRANTs, reference body hashes,
 *     guard rails and no event trigger.
 *
 * Database-level proof of the same boundary lives in
 * tests/comics-public-view-definer-guard.test.ts and
 * tests/comics-public-views-definer-filters.test.ts.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT, 'supabase', 'migrations');
const NEW_MIGRATION = '20261225000000_comics_public_views_definer_drift_repair.sql';

const PUBLIC_VIEWS = [
  'comic_public_works',
  'comic_public_chapters',
  'comic_public_catalog',
  'comic_public_adaptations',
  'comic_public_kind_counts',
  'comic_public_genre_counts',
  'comic_public_aliases',
  'comic_public_credits',
  'comic_public_relations',
] as const;

const BASE_TABLES = [
  'comic_works',
  'comic_chapters',
  'comic_adaptations',
  'comic_rights',
  'comic_reading_sources',
  'comic_aliases',
  'comic_credits',
  'comic_people',
  'comic_relations',
  'comic_external_ids',
  'comic_sync_runs',
  'comic_review_queue',
] as const;

/** Reviewed staging reference: pg_get_viewdef(oid, true), md5 + length. */
const REFERENCE_BODIES: Record<string, { md5: string; len: number }> = {
  comic_public_works: { md5: '4ca59d0f7cced0e3ba3e352b38f2aaa3', len: 1678 },
  comic_public_chapters: { md5: '5ac567434dc17fb820f5647403833b98', len: 3177 },
  comic_public_catalog: { md5: 'e9ff8a6a5be675dc6718ccfeada6dc3c', len: 2319 },
  comic_public_adaptations: { md5: 'd65a97f45144f971e4c7ef81a0ee9e4f', len: 635 },
  comic_public_kind_counts: { md5: '783e88325d67093610feff901404268e', len: 95 },
  comic_public_genre_counts: { md5: 'ebd9b1033179639cf8fcd27a6587299c', len: 151 },
  comic_public_aliases: { md5: 'd43ad739156c84bb564364f7ba0179cd', len: 380 },
  comic_public_credits: { md5: 'ce3adb8c494a87b532bc6420e2d1a6a6', len: 679 },
  comic_public_relations: { md5: 'add7f306843395243f451ae20c101cc2', len: 1038 },
};

interface AclStatement {
  kind: 'grant' | 'revoke';
  privileges: string;
  objects: string;
  grantees: string;
}

/** Removes -- and nested /* *\/ comments, preserving string literals and dollar blocks. */
function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }

    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          if (sql[i] === '\n') out += '\n';
          i += 1;
        }
      }
      continue;
    }

    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < sql.length) {
        out += sql[i];
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '$') {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const close = sql.indexOf(tag, i + tag.length);
        if (close !== -1) {
          out += sql.slice(i, close + tag.length);
          i = close + tag.length;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Replaces string literals and dollar-quoted blocks with `''` in a
 * comment-stripped SQL text, and returns their raw contents separately.
 */
function blankSqlLiterals(commentStripped: string): { code: string; literals: string[] } {
  const literals: string[] = [];
  let code = '';
  let i = 0;
  while (i < commentStripped.length) {
    const ch = commentStripped[i];

    if (ch === "'") {
      let value = '';
      i += 1;
      while (i < commentStripped.length) {
        if (commentStripped[i] === "'") {
          if (commentStripped[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += commentStripped[i];
        i += 1;
      }
      literals.push(value);
      code += "''";
      continue;
    }

    if (ch === '"') {
      code += ch;
      i += 1;
      while (i < commentStripped.length) {
        code += commentStripped[i];
        if (commentStripped[i] === '"') {
          if (commentStripped[i + 1] === '"') {
            code += commentStripped[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '$') {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(commentStripped.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const close = commentStripped.indexOf(tag, i + tag.length);
        if (close !== -1) {
          literals.push(commentStripped.slice(i + tag.length, close));
          code += "''";
          i = close + tag.length;
          continue;
        }
      }
    }

    code += ch;
    i += 1;
  }
  return { code, literals };
}

function normalizeTarget(raw: string): string {
  const parts = raw.split('.').map((part) => part.trim().replace(/^"|"$/g, ''));
  return parts[parts.length - 1] ?? '';
}

function splitStatements(code: string): string[] {
  return code
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
}

const VIEW_STATEMENT_RE =
  /\b(?:alter\s+view|create\s+(?:or\s+replace\s+)?view)\s+(?:if\s+exists\s+)?((?:"[^"]+"|[a-z_][a-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[a-z_][a-z0-9_]*))?)([^;]*)/gi;
const INVOKER_ON_RE = /\bsecurity_invoker\s*(?:=|\s)\s*(?:on|true|1)\b/i;

function forbiddenInvokerSettings(text: string): string[] {
  const violations: string[] = [];
  for (const match of text.matchAll(VIEW_STATEMENT_RE)) {
    const target = normalizeTarget(match[1]);
    if (!PUBLIC_VIEWS.includes(target as (typeof PUBLIC_VIEWS)[number])) continue;
    if (INVOKER_ON_RE.test(match[2])) violations.push(target);
  }
  return violations;
}

function parseAclStatement(statement: string): AclStatement | null {
  const match = /^(grant|revoke)\s+([\s\S]*?)\s+on\s+([\s\S]*?)\s+(?:to|from)\s+([\s\S]*)$/i.exec(
    statement.trim(),
  );
  if (!match) return null;
  return {
    kind: match[1].toLowerCase() as 'grant' | 'revoke',
    privileges: match[2].replace(/\s+/g, ' ').trim().toLowerCase(),
    objects: match[3].replace(/\s+/g, ' ').trim(),
    grantees: match[4].replace(/\s+/g, ' ').trim(),
  };
}

function objectMentionsBaseTable(objects: string): boolean {
  const plain = objects.toLowerCase().replace(/"/g, '');
  if (/\ball\s+tables\s+in\s+schema\s+public\b/.test(plain)) return true;
  return BASE_TABLES.some((table) => new RegExp(`(?:^|[,\\s])(?:only\\s+)?(?:public\\.)?${table}\\b`).test(plain));
}

function granteeRoles(grantees: string): string[] {
  const withoutOptions = grantees.replace(/\bwith\s+grant\s+option\b/gi, '').trim();
  return withoutOptions
    .split(',')
    .map((role) => role.trim().replace(/^"|"$/g, '').toLowerCase())
    .filter(Boolean);
}

function forbiddenBaseGrants(text: string): string[] {
  const violations: string[] = [];
  const grantRe = /\bgrant\s+([^;]*?)\s+on\s+([^;]*?)\s+to\s+([^;]*?)(?=;|$)/gis;
  for (const match of text.matchAll(grantRe)) {
    const objects = match[2].replace(/\s+/g, ' ').trim();
    const roles = granteeRoles(match[3]);
    const clientRoles = roles.filter(
      (role) => role === 'anon' || role === 'authenticated' || role === 'public',
    );
    if (clientRoles.length > 0 && objectMentionsBaseTable(objects)) {
      violations.push(`grant on ${objects} to ${clientRoles.join(', ')}`);
    }
  }
  return violations;
}

function sanitizedSql(sql: string): { code: string; literalTexts: string[]; statements: string[] } {
  const commentStripped = stripSqlComments(sql);
  const { code, literals } = blankSqlLiterals(commentStripped);
  const literalTexts = literals.map((literal) => stripSqlComments(literal));
  return { code, literalTexts, statements: splitStatements(code) };
}

/** Executable text of every dollar-quoted block (DO/function bodies), comments stripped. */
function dollarBlockCode(sql: string): string[] {
  const blocks: string[] = [];
  const re = /\$([A-Za-z_][A-Za-z0-9_]*)?\$([\s\S]*?)\$\1\$/g;
  for (const match of sql.matchAll(re)) blocks.push(stripSqlComments(match[2]));
  return blocks;
}

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

const NEW_MIGRATION_PATH = join(MIGRATIONS_DIR, NEW_MIGRATION);

describe('migrations never switch the nine public Comics views to invoker rights', () => {
  it('scans every migration and catches direct and dynamic security_invoker=on', () => {
    const violations: string[] = [];
    for (const name of migrationFiles()) {
      const sql = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
      const { code, literalTexts } = sanitizedSql(sql);
      for (const target of forbiddenInvokerSettings(code)) {
        violations.push(`${name}: ${target}: security_invoker=on/true`);
      }
      for (const literal of literalTexts) {
        for (const target of forbiddenInvokerSettings(literal)) {
          violations.push(`${name}: ${target}: dynamic security_invoker=on/true`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has a self-check: the scanner detects ALTER VIEW, CREATE VIEW with options and dynamic SQL', () => {
    expect(forbiddenInvokerSettings('alter view public.comic_public_works set (security_invoker = on)')).toEqual([
      'comic_public_works',
    ]);
    expect(
      forbiddenInvokerSettings('create or replace view public.comic_public_catalog with (security_invoker = true, security_barrier = true) as select 1'),
    ).toEqual(['comic_public_catalog']);
    const dynamicInvoker = sanitizedSql(
      "execute 'alter view public.comic_public_chapters set (security_invoker = on)';",
    );
    expect(forbiddenInvokerSettings(dynamicInvoker.code)).toEqual([]);
    expect(dynamicInvoker.literalTexts.map(forbiddenInvokerSettings)).toEqual([
      ['comic_public_chapters'],
    ]);

    /* Positive controls: comments and option strings that merely mention the forbidden
       setting must not be reported. */
    const commentOnly = sanitizedSql(
      '-- alter view public.comic_public_works set (security_invoker = on);\nselect 1;',
    );
    expect(forbiddenInvokerSettings(commentOnly.code)).toEqual([]);

    const migration = readFileSync(NEW_MIGRATION_PATH, 'utf8');
    const parsed = sanitizedSql(migration);
    for (const literal of parsed.literalTexts) {
      expect(forbiddenInvokerSettings(literal)).toEqual([]);
    }
    expect(forbiddenInvokerSettings(parsed.code)).toEqual([]);
  });
});

describe('migrations never grant direct base-table privileges to client roles', () => {
  it('scans every migration for GRANT on comic_* base tables to anon/authenticated/PUBLIC', () => {
    const violations: string[] = [];
    for (const name of migrationFiles()) {
      const sql = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
      const { code, literalTexts } = sanitizedSql(sql);
      for (const message of forbiddenBaseGrants(code)) violations.push(`${name}: ${message}`);
      for (const literal of literalTexts) {
        for (const message of forbiddenBaseGrants(literal)) {
          violations.push(`${name}: dynamic ${message}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has a self-check: direct, multi-table, ALL TABLES and dynamic grants are detected', () => {
    expect(forbiddenBaseGrants('grant select on table public.comic_works to anon;')).toHaveLength(1);
    expect(
      forbiddenBaseGrants(
        'grant select, insert on table public.comic_works, public.comic_chapters to anon, authenticated;',
      ),
    ).toHaveLength(1);
    expect(forbiddenBaseGrants('grant select on all tables in schema public to public;')).toHaveLength(1);
    const dynamic = sanitizedSql(
      "execute 'grant select on table public.comic_aliases to authenticated';",
    );
    expect(forbiddenBaseGrants(dynamic.code)).toEqual([]);
    expect(dynamic.literalTexts.map((literal) => forbiddenBaseGrants(literal))).toEqual([[expect.any(String)]]);

    /* service_role is the trusted server role and is allowed. */
    expect(
      forbiddenBaseGrants(
        'grant select, insert, update, delete on table public.comic_works to service_role;',
      ),
    ).toEqual([]);

    /* A client SELECT on a public view is the intended read path, not a base-table grant. */
    expect(
      forbiddenBaseGrants(
        'grant select on table public.comic_public_works, public.comic_public_chapters to anon, authenticated;',
      ),
    ).toEqual([]);
  });
});

describe('Stage 3 forward migration 20261225000000', () => {
  const sql = readFileSync(NEW_MIGRATION_PATH, 'utf8');
  const parsed = sanitizedSql(sql);
  const acl = parsed.statements
    .map((statement) => parseAclStatement(statement))
    .filter((statement): statement is AclStatement => statement !== null);

  it('exists, is the last migration that touches the nine pinned views and installs no event trigger', () => {
    expect(migrationFiles()).toContain(NEW_MIGRATION);

    /* Later migrations (GB-16 reader rev2 onward) are additive: they must never
       create/alter/drop any of the nine pinned views or reference them in dynamic SQL.
       Their bodies are frozen at the Stage 3 reference hashes above. */
    const pinnedViewRe = new RegExp(`\\b(?:${PUBLIC_VIEWS.join('|')})\\b`);
    /* Comics pipeline M1 (20261230000002) is the reviewed successor that
       redefines the nine pinned views with the canonical rights/translation/
       hosting predicates; every other later migration must stay additive. */
    const PIPELINE_MIGRATION = '20261230000002_comics_content_pipeline.sql';
    expect(migrationFiles()).toContain(PIPELINE_MIGRATION);
    const later = migrationFiles().filter((name) => name > NEW_MIGRATION && name !== PIPELINE_MIGRATION);
    for (const name of later) {
      const nextSql = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
      const next = sanitizedSql(nextSql);
      expect(pinnedViewRe.test(next.code), `${name} must not touch the nine pinned views`).toBe(false);
      for (const block of dollarBlockCode(nextSql)) {
        expect(pinnedViewRe.test(block), `${name} must not touch the nine pinned views dynamically`).toBe(false);
      }
    }

    expect(parsed.code).not.toMatch(/\bcreate\s+event\s+trigger\b/i);
    expect(parsed.code).not.toMatch(/\bdrop\s+event\s+trigger\b/i);
  });

  it('sets security_barrier=true and security_invoker=false on all nine views, once each', () => {
    const altered = new Map<string, string>();
    for (const statement of parsed.statements) {
      const match = /^alter\s+view\s+((?:"[^"]+"|[a-z_][a-z0-9_]*)(?:\s*\.\s*(?:"[^"]+"|[a-z_][a-z0-9_]*))?)\s+set\s*\(([^)]*)\)$/i.exec(
        statement,
      );
      if (!match) continue;
      const target = normalizeTarget(match[1]);
      if (!PUBLIC_VIEWS.includes(target as (typeof PUBLIC_VIEWS)[number])) continue;
      expect(altered.has(target), `${target} altered twice`).toBe(false);
      altered.set(target, match[2]);
      expect(match[2], target).toMatch(/\bsecurity_barrier\s*=\s*true\b/i);
      expect(match[2], target).toMatch(/\bsecurity_invoker\s*=\s*(?:false|off)\b/i);
    }
    expect([...altered.keys()].sort()).toEqual([...PUBLIC_VIEWS].sort());
  });

  it('revokes ALL from PUBLIC and both client roles, then grants SELECT only to clients and service_role', () => {
    for (const view of PUBLIC_VIEWS) {
      const objectRe = new RegExp(`\\bpublic\\.${view}\\b`);
      const revokePublic = acl.find(
        (s) => s.kind === 'revoke' && objectRe.test(s.objects) && granteeRoles(s.grantees).includes('public'),
      );
      const revokeClients = acl.find(
        (s) =>
          s.kind === 'revoke' &&
          objectRe.test(s.objects) &&
          granteeRoles(s.grantees).includes('anon') &&
          granteeRoles(s.grantees).includes('authenticated'),
      );
      const grantClients = acl.find(
        (s) =>
          s.kind === 'grant' &&
          s.privileges === 'select' &&
          objectRe.test(s.objects) &&
          granteeRoles(s.grantees).includes('anon') &&
          granteeRoles(s.grantees).includes('authenticated'),
      );
      const grantService = acl.find(
        (s) =>
          s.kind === 'grant' &&
          s.privileges === 'select' &&
          objectRe.test(s.objects) &&
          granteeRoles(s.grantees).includes('service_role'),
      );
      expect(revokePublic?.privileges, view).toBe('all');
      expect(revokeClients?.privileges, view).toBe('all');
      expect(grantClients, `${view}: grant select to anon, authenticated`).toBeDefined();
      expect(grantService, `${view}: grant select to service_role`).toBeDefined();
    }

    /* No migration (and this one in particular) may take privileges away from service_role. */
    for (const statement of acl) {
      if (statement.kind !== 'revoke') continue;
      expect(granteeRoles(statement.grantees), `${statement.objects} revoke`).not.toContain(
        'service_role',
      );
    }
  });

  it('embeds the reviewed staging body hashes for all nine views', () => {
    for (const view of PUBLIC_VIEWS) {
      expect(sql, view).toContain(`'${view}'`);
      expect(sql, view).toContain(REFERENCE_BODIES[view].md5);
      expect(sql, view).toContain(String(REFERENCE_BODIES[view].len));
    }
  });

  it('carries the three guard blocks and documents the repair marker on every view', () => {
    expect(sql).toMatch(/\$pre_guard\$/);
    expect(sql).toMatch(/\$body_guard\$/);
    expect(sql).toMatch(/\$post_guard\$/);
    expect(sql).toMatch(/pre-flight failed/);
    expect(sql).toMatch(/post-condition failed/);
    for (const view of PUBLIC_VIEWS) {
      expect(sql, view).toMatch(
        new RegExp(`comment\\s+on\\s+view\\s+public\\.${view}\\s+is[\\s\\S]*?Repaired by 20261225000000`),
      );
    }
    expect(sql).toMatch(/security_invoker\s*=\s*false/);
    expect(sql).toMatch(/security_barrier\s*=\s*true/);
    expect(sql).toMatch(/pg_has_role\(current_user,\s*'anon',\s*'MEMBER'\)/);
    expect(sql).toMatch(/set role anon/i);
    expect(sql).toMatch(/insufficient_privilege/);
  });
});

/* -------------------------------------------------------------------------- */
/* GB-16 / Comics Reader rev2: additive migration with new owner-rights views */
/* -------------------------------------------------------------------------- */

const GB16_MIGRATION = '20261227000000_comics_reader_rev2_pages_texts_novels.sql';

const HOSTED_VIEWS = [
  'comic_public_hosted_chapters',
  'comic_public_chapter_pages',
  'comic_public_chapter_texts',
  'comic_public_volumes',
] as const;

const READER_TABLES = ['comic_chapter_pages', 'comic_chapter_texts', 'comic_volumes'] as const;

function tableObjectRe(table: string): RegExp {
  return new RegExp(`(?:^|[,\\s])(?:only\\s+)?(?:public\\.)?${table}\\b`, 'i');
}

function hasClientGrant(acl: AclStatement[], table: string): boolean {
  const re = tableObjectRe(table);
  return acl.some(
    (statement) =>
      statement.kind === 'grant' &&
      re.test(statement.objects) &&
      granteeRoles(statement.grantees).some(
        (role) => role === 'anon' || role === 'authenticated' || role === 'public',
      ),
  );
}

describe('GB-16 reader rev2 migration 20261227000000', () => {
  const sql = readFileSync(join(MIGRATIONS_DIR, GB16_MIGRATION), 'utf8');
  const parsed = sanitizedSql(sql);
  const acl = parsed.statements
    .map((statement) => parseAclStatement(statement))
    .filter((statement): statement is AclStatement => statement !== null);

  function rawViewBody(view: string): string {
    const match = new RegExp(
      `create\\s+or\\s+replace\\s+view\\s+public\\.${view}\\s+with\\s*\\([^)]*\\)\\s+as\\b([\\s\\S]*?);`,
      'i',
    ).exec(sql);
    expect(match, `${view}: create or replace view body`).not.toBeNull();
    return match?.[1] ?? '';
  }

  it('exists, is additive and never mentions the nine pinned views', () => {
    expect(migrationFiles()).toContain(GB16_MIGRATION);
    const pinnedViewRe = new RegExp(`\\b(?:${PUBLIC_VIEWS.join('|')})\\b`);
    expect(pinnedViewRe.test(parsed.code)).toBe(false);
    for (const block of dollarBlockCode(sql)) {
      expect(pinnedViewRe.test(block), 'dynamic reference to a pinned view').toBe(false);
    }
  });

  it('creates the four hosted-reading views with security_barrier=true and security_invoker=false', () => {
    for (const view of HOSTED_VIEWS) {
      const statement = parsed.statements.find((item) =>
        new RegExp(`^create\\s+or\\s+replace\\s+view\\s+public\\.${view}\\s+with\\s*\\(`, 'i').test(item),
      );
      expect(statement, `${view}: create or replace view ... with (...)`).toBeDefined();
      const options = /^[^(]*\(([^)]*)\)\s*as\b/i.exec(statement ?? '')?.[1] ?? '';
      expect(options, view).toMatch(/\bsecurity_barrier\s*=\s*true\b/i);
      expect(options, view).toMatch(/\bsecurity_invoker\s*=\s*(?:false|off)\b/i);

      /* storage_path must never leak through a public view. */
      expect(rawViewBody(view), `${view}: storage_path leaked`).not.toMatch(/\bstorage_path\b/);
    }
  });

  it('keeps the new views read-only: revoke ALL from PUBLIC and clients, grant SELECT only', () => {
    for (const view of HOSTED_VIEWS) {
      const re = new RegExp(`\\bpublic\\.${view}\\b`);
      const revokeAll = acl.find(
        (statement) =>
          statement.kind === 'revoke' &&
          statement.privileges === 'all' &&
          re.test(statement.objects) &&
          ['public', 'anon', 'authenticated'].every((role) => granteeRoles(statement.grantees).includes(role)),
      );
      const grantClients = acl.find(
        (statement) =>
          statement.kind === 'grant' &&
          statement.privileges === 'select' &&
          re.test(statement.objects) &&
          granteeRoles(statement.grantees).includes('anon') &&
          granteeRoles(statement.grantees).includes('authenticated'),
      );
      const grantService = acl.find(
        (statement) =>
          statement.kind === 'grant' &&
          statement.privileges === 'select' &&
          re.test(statement.objects) &&
          granteeRoles(statement.grantees).includes('service_role'),
      );
      expect(revokeAll, `${view}: revoke all from public, anon, authenticated`).toBeDefined();
      expect(grantClients, `${view}: grant select to anon, authenticated`).toBeDefined();
      expect(grantService, `${view}: grant select to service_role`).toBeDefined();
    }

    for (const statement of acl) {
      if (statement.kind !== 'revoke') continue;
      expect(granteeRoles(statement.grantees), `${statement.objects} revoke`).not.toContain(
        'service_role',
      );
    }
  });

  it('closes the new base tables to client roles and grants DML only to service_role', () => {
    for (const table of READER_TABLES) {
      const re = tableObjectRe(table);
      expect(hasClientGrant(acl, table), `${table}: direct client grant`).toBe(false);
      const revokeAll = acl.find(
        (statement) =>
          statement.kind === 'revoke' &&
          statement.privileges === 'all' &&
          re.test(statement.objects) &&
          ['public', 'anon', 'authenticated'].every((role) => granteeRoles(statement.grantees).includes(role)),
      );
      const grantService = acl.find(
        (statement) =>
          statement.kind === 'grant' &&
          re.test(statement.objects) &&
          granteeRoles(statement.grantees).includes('service_role') &&
          /select/.test(statement.privileges),
      );
      expect(revokeAll, `${table}: revoke all from public, anon, authenticated`).toBeDefined();
      expect(grantService, `${table}: grant DML to service_role`).toBeDefined();
    }
  });

  it('adds a private comic-pages bucket limited to image mime types', () => {
    expect(sql).toMatch(/'comic-pages',\s*'comic-pages',\s*false\s*,\s*20971520\s*,/);
    expect(sql).toMatch(
      /allowed_mime_types[\s\S]*?image\/webp[\s\S]*?image\/avif[\s\S]*?image\/jpeg[\s\S]*?image\/png/,
    );
  });

  it('extends comic_works.kind with novel kinds and keeps text chapters language-locked to ru', () => {
    expect(sql).toMatch(/comic_works_kind_check/);
    for (const kind of ['novel', 'light_novel', 'web_novel']) {
      expect(sql).toContain(`'${kind}'`);
    }
    expect(sql).toMatch(/constraint comic_chapter_texts_language_check check \(language = 'ru'\)/);
    expect(sql).toMatch(/constraint comic_chapter_texts_chapter_key unique \(chapter_id\)/);
    expect(sql).toMatch(/constraint comic_chapter_texts_content_len check \(char_length\(btrim\(content\)\) between 1 and 2000000\)/);

    /* Text chapters and image pages are separate tables: novels never reuse pages. */
    expect(sql).toMatch(/create table if not exists public\.comic_chapter_pages \(/);
    expect(sql).toMatch(/create table if not exists public\.comic_chapter_texts \(/);
    expect(sql).toMatch(/constraint comic_chapter_pages_page_number_check check \(page_number between 1 and 5000\)/);
    expect(sql).toMatch(/constraint comic_chapter_pages_unique_number unique \(chapter_id, page_number\)/);
    expect(sql).toMatch(/constraint comic_volumes_work_number_key unique \(work_id, volume_number\)/);
  });

  it('gates every hosted view on the same work/chapter/source/terms/hosting-right conditions', () => {
    for (const view of HOSTED_VIEWS) {
      const body = rawViewBody(view);
      expect(body, view).toMatch(/publication_status = 'approved'/);
      expect(body, view).toMatch(/title_ru_status in \('source_verified', 'editorially_verified'\)/);
      expect(body, view).toMatch(/is_adult = false/);
      expect(body, view).toMatch(/content_rating_status = 'verified_non_adult'/);
      expect(body, view).toMatch(/metadata_review_status = 'approved'/);
      expect(body, view).toMatch(/r\.permission = 'metadata'/);
      expect(body, view).toMatch(/r\.reading_source_id is null/);
      expect(body, view).toMatch(/r\.evidence_ref is not null/);
      expect(body, view).toMatch(/r\.reviewed_by is not null/);
      expect(body, view).toMatch(/r\.reviewed_at is not null/);

      if (view === 'comic_public_volumes') continue;

      expect(body, view).toMatch(/c\.availability = 'public'/);
      expect(body, view).toMatch(/c\.language = 'ru'/);
      expect(body, view).toMatch(/c\.published_at is null or c\.published_at <= current_date/);
      expect(body, view).toMatch(/s\.is_active/);
      expect(body, view).toMatch(/s\.language = 'ru'/);
      expect(body, view).toMatch(/s\.terms_review_status = 'approved'/);
      expect(body, view).toMatch(/s\.terms_url is not null/);
      expect(body, view).toMatch(/s\.terms_checked_at is not null/);
      expect(body, view).toMatch(/s\.terms_reviewed_by is not null/);
      expect(body, view).toMatch(/s\.reading_mode = 'licensed_hosted'/);
      expect(body, view).toMatch(/r\.permission = 'hosting'/);
      expect(body, view).toMatch(/r\.reading_source_id = s\.id/);
      expect(body, view).toMatch(/r\.status = 'approved'/);
      expect(body, view).toMatch(/r\.valid_from is null or r\.valid_from <= current_date/);
      expect(body, view).toMatch(/r\.valid_until is null or r\.valid_until >= current_date/);
    }

    /* Text content must be Russian and non-empty; image chapters need page rows. */
    const texts = rawViewBody('comic_public_chapter_texts');
    expect(texts).toMatch(/t\.language = 'ru'/);
    expect(texts).toMatch(/char_length\(btrim\(t\.content\)\) > 0/);

    const pages = rawViewBody('comic_public_chapter_pages');
    expect(pages).not.toMatch(/comic_chapter_texts/);

    /* Hosted chapter listing takes foreign_link chapters from comic_public_chapters only:
       it never resurrects the old c.page_count > 0 gate (text chapters have zero pages). */
    const hosted = rawViewBody('comic_public_hosted_chapters');
    expect(hosted).not.toMatch(/c\.page_count/);
    expect(hosted).toMatch(/'licensed_hosted'::text as reading_mode/);
    expect(hosted).toMatch(/null::text as reading_url/);
    expect(hosted).toMatch(/as content_type/);
    expect(hosted).toMatch(/as word_count/);
  });
});
