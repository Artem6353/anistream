/**
 * Comics Content Pipeline M1: regression guard for migration 2
 * (20261230000002_comics_content_pipeline.sql).
 *
 * Static checks (no DB):
 *   * no event trigger is installed and no migration sets security_invoker=on/true;
 *   * all 13 public Comics views are recreated with security_barrier=true,
 *     security_invoker=false and carry the definer-exception comment marker;
 *   * the public view bodies never expose storage_path;
 *   * the six pipeline tables have RLS enabled, no client policies and no grants;
 *   * the storage INSERT policy is scoped to the comic-pages bucket via
 *     public.comic_storage_page_upload_allowed.
 *
 * Database checks (PGlite, full migration chain):
 *   * reloptions, owner (BYPASSRLS), body md5 + length of all 13 views;
 *   * anon/authenticated get SELECT only, PUBLIC gets nothing, service_role keeps SELECT;
 *   * pipeline tables stay closed to every API role; storage policy exists;
 *   * 15 user RPCs -> authenticated only, 4 internal verifier/expiry entry points ->
 *     service_role only, emit_event/apply_right_loss -> nobody;
 *   * comics_internal schema is usable by service_role only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHarness } from '../../scripts/lib/pglite-harness.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');
const MIGRATIONS_DIR = join(ROOT, 'supabase', 'migrations');
const MIGRATION = '20261230000002_comics_content_pipeline.sql';

/** Comics M1 migration family (Discovery baseline + rights + content pipeline). */
const M1_BASELINE = '20261230000000_discovery_baseline.sql';
const M1_RIGHTS = '20261230000001_comics_rights_pipeline_fields.sql';
const M1_CONTENT = '20261230000002_comics_content_pipeline.sql';
const M1_EXPECTED: readonly string[] = [M1_BASELINE, M1_RIGHTS, M1_CONTENT];
const M1_ID_PREFIX = '2026123000000';

/**
 * Validates the Comics M1 migration family without assuming that M1 is the last
 * thing in supabase/migrations. Unrelated migrations that land after
 * 20261230000002 (for example 20261230010000_discovery_rpc_architecture_b.sql)
 * are allowed; missing, reordered, duplicated or foreign M1 ids are not.
 * Returns a list of human-readable errors (empty === valid).
 */
function validateM1MigrationOrder(files: readonly string[]): string[] {
  const errors: string[] = [];
  const sorted = files.filter((n) => n.endsWith('.sql')).sort();
  const version = (n: string) => n.slice(0, 14);

  const byVersion = new Map<string, string[]>();
  for (const n of sorted) byVersion.set(version(n), [...(byVersion.get(version(n)) ?? []), n]);
  for (const [v, list] of byVersion) {
    if (list.length > 1) errors.push('duplicate migration version ' + v + ': ' + list.join(', '));
  }

  for (const expected of M1_EXPECTED) {
    if (!sorted.includes(expected)) errors.push('missing Comics M1 migration ' + expected);
  }
  for (const n of sorted) {
    if (n.startsWith(M1_ID_PREFIX) && !M1_EXPECTED.includes(n)) {
      errors.push('unknown migration inside the Comics M1 id range ' + M1_ID_PREFIX + '*: ' + n);
    }
  }

  const order = M1_EXPECTED.map((n) => sorted.indexOf(n));
  if (order.every((i) => i >= 0) && !(order[0] < order[1] && order[1] < order[2])) {
    errors.push('Comics M1 migrations are out of order; expected ' + M1_EXPECTED.join(' -> '));
  }
  return errors;
}

const VIEW_REFS: Record<string, { md5: string; len: number }> = {
  comic_public_adaptations: { md5: 'd65a97f45144f971e4c7ef81a0ee9e4f', len: 635 },
  comic_public_aliases: { md5: 'd43ad739156c84bb564364f7ba0179cd', len: 380 },
  comic_public_catalog: { md5: 'e9ff8a6a5be675dc6718ccfeada6dc3c', len: 2319 },
  comic_public_chapter_pages: { md5: '786b6bcd432ae809be1c0bc0b3b76ee2', len: 3852 },
  comic_public_chapter_texts: { md5: 'c3bc1965eb241a21e3c6c80008e0053f', len: 4006 },
  comic_public_chapters: { md5: 'b6c8b80df5aa464989c32680b6854d9a', len: 3573 },
  comic_public_credits: { md5: 'ce3adb8c494a87b532bc6420e2d1a6a6', len: 679 },
  comic_public_genre_counts: { md5: 'ebd9b1033179639cf8fcd27a6587299c', len: 151 },
  comic_public_hosted_chapters: { md5: 'd5bb43e758305f36cf2b81e4af938e29', len: 4915 },
  comic_public_kind_counts: { md5: '783e88325d67093610feff901404268e', len: 95 },
  comic_public_relations: { md5: 'add7f306843395243f451ae20c101cc2', len: 1038 },
  comic_public_volumes: { md5: 'c0de95af8aa00a3d0a513366c511667f', len: 1173 },
  comic_public_works: { md5: 'eec07a0076a9ce78078375054b9207e4', len: 1953 },
};
const VIEW_NAMES = Object.keys(VIEW_REFS).sort();

/** Views repaired by 20261225000000 (carry the repair marker). */
const REPAIRED_VIEWS = [
  'comic_public_adaptations',
  'comic_public_aliases',
  'comic_public_catalog',
  'comic_public_chapters',
  'comic_public_credits',
  'comic_public_genre_counts',
  'comic_public_kind_counts',
  'comic_public_relations',
  'comic_public_works',
];
/** Hosted-content views introduced after the Stage 3 repair. */
const NEW_VIEWS = ['comic_public_volumes', 'comic_public_hosted_chapters', 'comic_public_chapter_pages', 'comic_public_chapter_texts'];

const PIPELINE_TABLES = [
  'comic_pipeline_actors',
  'comic_pipeline_events',
  'comic_pipeline_import_items',
  'comic_pipeline_imports',
  'comic_pipeline_requests',
  'comic_pipeline_verification_requests',
];

const USER_FNS = [
  'public.comic_stage_import(jsonb,text)',
  'public.comic_submit_import(uuid,text)',
  'public.comic_review_metadata(uuid,text,jsonb,text,text)',
  'public.comic_review_rights(uuid,text,jsonb,text,text)',
  'public.comic_review_source_terms(uuid,text,text,text,text)',
  'public.comic_reject_import(uuid,text,text)',
  'public.comic_request_page_verification(uuid,text)',
  'public.comic_register_text(uuid,text,text,text)',
  'public.comic_publish(uuid,text)',
  'public.comic_revoke_right(uuid,text,text)',
  'public.comic_withdraw_publication(uuid,text,text)',
  'public.comic_pipeline_whoami()',
  'public.comic_import_view(uuid)',
  'public.comic_pipeline_queue(text,integer)',
  'public.comic_pipeline_audit(uuid,integer)',
];
const SERVICE_FNS = [
  'comics_internal.comic_verifier_fetch(uuid,uuid)',
  'comics_internal.comic_confirm_content(uuid,uuid,jsonb,text)',
  'comics_internal.comic_reject_content_verification(uuid,uuid,text,jsonb,text)',
  'comics_internal.comic_sync_expiry()',
];
const SECRET_FNS = [
  'public.comic_storage_page_upload_allowed(text,text)',
];

/** Removes line comments and block comments, keeping string literals intact. */
function stripComments(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'") {
      out += ch;
      i++;
      while (i < n) {
        out += sql[i];
        if (sql[i] === "'" && sql[i + 1] === "'") { out += sql[i + 1]; i += 2; continue; }
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Removes line comments, block comments and single-quoted literals. */
function stripSql(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
        if (sql[i] === "'") { i++; break; }
        i++;
      }
      out += "''";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const migrationRaw = existsSync(join(MIGRATIONS_DIR, MIGRATION))
  ? readFileSync(join(MIGRATIONS_DIR, MIGRATION), 'utf8').replace(/\r\n/g, '\n')
  : '';
const migrationCode = stripSql(migrationRaw);

describe('Comics pipeline migration 2 — static guard', () => {
  it('ships the M1 family exactly once, in order, and depends on migration 1', () => {
    expect(migrationRaw.length).toBeGreaterThan(100_000);
    const allSql = readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql'));
    /* Later independent migrations (e.g. Discovery RPC Architecture B) are allowed;
       what matters is that the M1 family itself is present exactly once, in order. */
    expect(validateM1MigrationOrder(allSql)).toEqual([]);
    const versions = allSql.filter((n) => n.includes('2026123000000')).sort();
    expect(versions).toEqual([...M1_EXPECTED]);
    expect(migrationRaw).toContain('Depends on 20261230000001_comics_rights_pipeline_fields.sql');
  });

  it('regression fixtures: later independent migration passes, broken M1 order fails', () => {
    const earlier = '20261227030000_notifications_automation.sql';
    const later = '20261230010000_discovery_rpc_architecture_b.sql';
    /* Valid: independent Discovery migration that sorts after M1 must not break the guard. */
    expect(validateM1MigrationOrder([earlier, M1_BASELINE, M1_RIGHTS, M1_CONTENT, later])).toEqual([]);
    /* Valid: an unrelated migration between M1 files is still ordered by timestamp. */
    expect(validateM1MigrationOrder([M1_BASELINE, M1_RIGHTS, M1_CONTENT, '20261231000000_unrelated.sql'])).toEqual([]);
    /* Invalid: content and rights swapped (content shipped under the earlier timestamp). */
    const swapped = validateM1MigrationOrder([
      M1_BASELINE,
      '20261230000001_comics_content_pipeline.sql',
      '20261230000002_comics_rights_pipeline_fields.sql',
    ]);
    expect(swapped.length).toBeGreaterThan(0);
    expect(swapped.join(' ')).toContain('unknown migration inside the Comics M1 id range');
    /* Invalid: a missing M1 migration. */
    const missing = validateM1MigrationOrder([M1_BASELINE, M1_CONTENT, later]);
    expect(missing.join(' ')).toContain('missing Comics M1 migration ' + M1_RIGHTS);
    expect(validateM1MigrationOrder([M1_RIGHTS, M1_CONTENT])).toEqual(
      expect.arrayContaining(['missing Comics M1 migration ' + M1_BASELINE]),
    );
    /* Invalid: duplicate migration version id inside M1 range. */
    const dup = validateM1MigrationOrder([
      M1_BASELINE,
      M1_RIGHTS,
      '20261230000001_comics_rights_pipeline_fields_copy.sql',
      M1_CONTENT,
    ]);
    expect(dup.join(' ')).toContain('duplicate migration version 20261230000001');
    /* Invalid: unrelated duplicate timestamp outside M1. */
    const dupOther = validateM1MigrationOrder([
      M1_BASELINE,
      M1_RIGHTS,
      M1_CONTENT,
      '20261230010000_discovery_rpc_architecture_b.sql',
      '20261230010000_other_change.sql',
    ]);
    expect(dupOther.join(' ')).toContain('duplicate migration version 20261230010000');
  });

  it('installs no event trigger', () => {
    expect(migrationCode).not.toMatch(/create\s+event\s+trigger/i);
    expect(migrationCode).not.toMatch(/event_trigger/i);
  });

  it('never sets security_invoker=on/true and recreates all 13 views as owner-rights barrier views', () => {
    expect(migrationCode).not.toMatch(/security_invoker\s*=\s*(?:on|true)\b/i);
    const re = /create\s+view\s+public\.(comic_public_[a-z_]+)\s+with\s*\(\s*security_barrier\s*=\s*true\s*,\s*security_invoker\s*=\s*false\s*\)\s+as/gi;
    const found = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(migrationCode))) found.add(m[1]);
    expect([...found].sort()).toEqual(VIEW_NAMES);
    const drop = /drop\s+view\s+if\s+exists([\s\S]*?)cascade;/i.exec(migrationCode);
    expect(drop).not.toBeNull();
    for (const view of VIEW_NAMES) expect(drop![1]).toContain('public.' + view);
  });

  it('attaches a definer-exception comment with the pipeline marker to every view', () => {
    for (const view of VIEW_NAMES) {
      const re = new RegExp("comment\\s+on\\s+view\\s+public\\." + view + "\\s+is\\s+'([^']*(?:''[^']*)*)'", 'i');
      const m = re.exec(migrationRaw);
      expect(m, view).not.toBeNull();
      const text = m![1];
      expect(text, view).toMatch(/security_invoker=false/);
      expect(text, view).toMatch(/security_barrier=true/);
      expect(text, view).toContain('Do NOT set security_invoker=on');
      /* The nine pinned views repaired by 20261225000000 keep the repair marker;
         the four hosted-content views introduced later carry the accepted-exception marker. */
      if (REPAIRED_VIEWS.includes(view)) {
        expect(text, view).toContain('Repaired by 20261225000000');
      } else {
        expect(text, view).toContain('Accepted exception');
        expect(NEW_VIEWS, view).toContain(view);
      }
      expect(text, view).toMatch(/pipeline gates by 20261230000002/i);
    }
  });

  it('public view bodies never expose storage_path (only the verifier reads the base column)', () => {
    const start = migrationCode.search(/create\s+view\s+public\.comic_public_works/i);
    const end = migrationCode.search(/revoke\s+all\s+on\s+table\s+public\.comic_public_works/i);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(migrationCode.slice(start, end)).not.toMatch(/storage_path/i);
    const pagesBody = /create\s+view\s+public\.comic_public_chapter_pages[\s\S]*?\bas\s+([\s\S]*?);\s*\n/i.exec(migrationCode);
    expect(pagesBody).not.toBeNull();
    expect(pagesBody![1]).not.toMatch(/storage_path/i);
  });

  it('creates the six pipeline tables with RLS, no client policies and no role grants', () => {
    for (const table of PIPELINE_TABLES) {
      expect(migrationCode, table).toMatch(new RegExp('create\\s+table\\s+public\\.' + table + '\\b', 'i'));
      expect(migrationCode, table).toMatch(new RegExp('alter\\s+table\\s+public\\.' + table + '\\s+enable\\s+row\\s+level\\s+security', 'i'));
      expect(migrationCode, table).not.toMatch(new RegExp('create\\s+policy\\s+\\w+\\s+on\\s+public\\.' + table + '\\b', 'i'));
      expect(migrationCode, table).not.toMatch(new RegExp('grant\\s+[^;]*\\bon\\s+table\\s+public\\.' + table + '\\b[^;]*\\bto\\b', 'i'));
    }
    const revoke = /revoke\s+all\s+on\s+table([\s\S]*?)from\s+public\s*,\s*anon\s*,\s*authenticated\s*,\s*service_role\s*;/i.exec(migrationCode);
    expect(revoke).not.toBeNull();
    for (const table of PIPELINE_TABLES) expect(revoke![1], table).toContain('public.' + table);
  });

  it('storage INSERT policy is scoped to the comic-pages bucket through the helper', () => {
    const code = stripComments(migrationRaw);
    expect(code).toMatch(/create\s+policy\s+comic_pages_insert_operator\s+on\s+storage\.objects\s+for\s+insert\s+to\s+authenticated\s+with\s+check\s*\(\s*bucket_id\s*=\s*'comic-pages'\s+and\s+public\.comic_storage_page_upload_allowed\(\s*bucket_id\s*,\s*name\s*\)\s*\)/i);
    expect(code).not.toMatch(/create\s+policy\s+\w+\s+on\s+storage\.objects\s+for\s+(?:select|update|delete)/i);
    expect(migrationCode).toMatch(/revoke\s+all\s+on\s+function\s+public\.comic_storage_page_upload_allowed\(text,\s*text\)\s+from\s+public\s*,\s*anon\s*,\s*service_role\s*;/i);
    expect(migrationCode).toMatch(/grant\s+execute\s+on\s+function\s+public\.comic_storage_page_upload_allowed\(text,\s*text\)\s+to\s+authenticated\s*;/i);
  });

  it('re-grants the 13 views as SELECT only (anon/authenticated and service_role)', () => {
    const grants = [...migrationCode.matchAll(/grant\s+([a-z, ]+?)\s+on\s+table([\s\S]*?)\s+to\s+([a-z_, ]+?)\s*;/gi)];
    const viewGrants = grants.filter((g) => g[2].includes('comic_public_works'));
    expect(viewGrants.length).toBe(2);
    for (const g of viewGrants) {
      expect(g[1].trim().toLowerCase()).toBe('select');
      for (const view of VIEW_NAMES) expect(g[2], view).toContain('public.' + view);
    }
    expect(viewGrants.map((g) => g[3].replace(/\s+/g, ' ').trim()).sort()).toEqual(['anon, authenticated', 'service_role']);
    expect(migrationCode).not.toMatch(/grant\s+(?:insert|update|delete|truncate|all)[^;]*on\s+table[^;]*comic_public_[a-z_]+/i);
  });
});

describe('Comics pipeline migration 2 — database guard (PGlite)', () => {
  let db: any;

  beforeAll(async () => {
    db = await createHarness({ all: true });
  }, 180_000);

  afterAll(async () => {
    await db?.close?.();
  });

  it('installs no event trigger in the database', async () => {
    const { rows } = await db.query('select count(*)::int as n from pg_event_trigger');
    expect(rows[0].n).toBe(0);
  });

  it('all 13 views are security_barrier owner-rights views with reference bodies (md5 + len)', async () => {
    const { rows } = await db.query(`
      select c.relname as name,
             c.reloptions as reloptions,
             r.rolsuper or r.rolbypassrls as owner_bypassrls,
             md5(pg_get_viewdef(c.oid, true)) as def_md5,
             length(pg_get_viewdef(c.oid, true)) as def_len,
             obj_description(c.oid, 'pg_class') as comment
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_roles r on r.oid = c.relowner
      where n.nspname = 'public' and c.relkind = 'v' and c.relname like 'comic_public_%'
      order by c.relname`);
    expect(rows.map((r: any) => r.name)).toEqual(VIEW_NAMES);
    for (const row of rows) {
      const ref = VIEW_REFS[row.name];
      expect(row.reloptions, row.name).toContain('security_barrier=true');
      expect(row.reloptions, row.name).toContain('security_invoker=false');
      expect(row.owner_bypassrls, row.name).toBe(true);
      expect(row.def_md5, row.name).toBe(ref.md5);
      expect(row.def_len, row.name).toBe(ref.len);
      expect(row.comment, row.name).toContain('Do NOT set security_invoker=on');
    }
  });

  it('anon/authenticated get SELECT only on the views, PUBLIC nothing, service_role SELECT', async () => {
    for (const view of VIEW_NAMES) {
      const rel = 'public.' + view;
      for (const role of ['anon', 'authenticated']) {
        expect(await hasTablePriv(role, rel, 'SELECT'), role + ' ' + view).toBe(true);
        for (const p of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
          expect(await hasTablePriv(role, rel, p), role + ' ' + p + ' ' + view).toBe(false);
        }
      }
      expect(await hasTablePriv('service_role', rel, 'SELECT'), view).toBe(true);
      for (const p of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
        expect(await hasTablePriv('service_role', rel, p), 'service_role ' + p + ' ' + view).toBe(false);
      }
      const { rows } = await db.query(
        `select count(*)::int as n from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
          where c.oid = $1::regclass and a.grantee = 0`,
        [rel],
      );
      expect(rows[0].n, 'PUBLIC ' + view).toBe(0);
    }
  });

  it('six pipeline tables are RLS-enabled, policy-free and grant-free for every API role', async () => {
    const { rows } = await db.query(`
      select c.relname as name, c.relrowsecurity as rls,
             (select count(*)::int from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = any($1::text[]) order by c.relname`, [PIPELINE_TABLES]);
    expect(rows.map((r: any) => r.name).sort()).toEqual(PIPELINE_TABLES);
    for (const row of rows) {
      expect(row.rls, row.name).toBe(true);
      expect(row.policies, row.name).toBe(0);
      const rel = 'public.' + row.name;
      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
          expect(await hasTablePriv(role, rel, p), role + ' ' + p + ' ' + row.name).toBe(false);
        }
      }
      const { rows: pub } = await db.query(
        `select count(*)::int as n from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
          where c.oid = $1::regclass and a.grantee = 0`,
        [rel],
      );
      expect(pub[0].n, 'PUBLIC ' + row.name).toBe(0);
    }
  });

  it('storage policy comic_pages_insert_operator exists for authenticated INSERT only', async () => {
    const { rows } = await db.query(
      `select policyname, cmd, roles::text as roles, qual, with_check
         from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname = 'comic_pages_insert_operator'`,
    );
    expect(rows.length).toBe(1);
    expect(rows[0].cmd).toBe('INSERT');
    expect(rows[0].roles).toContain('authenticated');
    expect(rows[0].with_check).toContain('comic-pages');
    expect(rows[0].with_check).toContain('comic_storage_page_upload_allowed');
    /* Pre-existing storage policies (avatars/banners) are unrelated; none of them may mention comic-pages. */
    const { rows: other } = await db.query(
      `select count(*)::int as n from pg_policies
        where schemaname = 'storage' and tablename = 'objects' and policyname <> 'comic_pages_insert_operator'
          and (coalesce(qual, '') || ' ' || coalesce(with_check, '')) like '%comic-pages%'`,
    );
    expect(other[0].n).toBe(0);
  });

  it('15 user RPCs are authenticated-only', async () => {
    for (const fn of USER_FNS) {
      expect(await hasFnPriv('authenticated', fn), 'authenticated ' + fn).toBe(true);
      expect(await hasFnPriv('anon', fn), 'anon ' + fn).toBe(false);
      expect(await hasFnPriv('service_role', fn), 'service_role ' + fn).toBe(false);
      expect(await hasFnPriv('public', fn), 'public ' + fn).toBe(false);
    }
  });

  it('4 internal verifier/expiry entry points are service_role-only', async () => {
    for (const fn of SERVICE_FNS) {
      expect(await hasFnPriv('service_role', fn), 'service_role ' + fn).toBe(true);
      expect(await hasFnPriv('anon', fn), 'anon ' + fn).toBe(false);
      expect(await hasFnPriv('authenticated', fn), 'authenticated ' + fn).toBe(false);
    }
  });

  it('storage helper is authenticated-only and emit_event/apply_right_loss are executable by no role', async () => {
    for (const fn of SECRET_FNS) {
      expect(await hasFnPriv('authenticated', fn), 'authenticated ' + fn).toBe(true);
      expect(await hasFnPriv('service_role', fn), 'service_role ' + fn).toBe(false);
      expect(await hasFnPriv('anon', fn), 'anon ' + fn).toBe(false);
      expect(await hasFnPriv('public', fn), 'public ' + fn).toBe(false);
    }
    const { rows } = await db.query(`
      select p.oid::regprocedure::text as sig,
             has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
             has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'comics_internal' and p.proname in ('emit_event', 'apply_right_loss')`);
    expect(rows.map((r: any) => r.sig.replace(/ /g, '')).sort()).toEqual([
      'comics_internal.apply_right_loss(uuid,uuid,text,uuid,text,text,text,text,text)',
      'comics_internal.emit_event(text,uuid,uuid,text,uuid,text,text,text,text,jsonb,jsonb,text,jsonb)',
    ]);
    for (const r of rows) {
      expect(r.anon, r.sig).toBe(false);
      expect(r.authenticated, r.sig).toBe(false);
      expect(r.service_role, r.sig).toBe(false);
    }
  });

  it('comics_internal schema is usable by service_role only', async () => {
    const { rows } = await db.query(
      `select has_schema_privilege('anon', 'comics_internal', 'USAGE') as anon,
              has_schema_privilege('authenticated', 'comics_internal', 'USAGE') as auth,
              has_schema_privilege('service_role', 'comics_internal', 'USAGE') as svc,
              has_schema_privilege('service_role', 'comics_internal', 'CREATE') as svc_create`,
    );
    expect(rows[0]).toEqual({ anon: false, auth: false, svc: true, svc_create: false });
  });

  it('user RPCs are SECURITY DEFINER owned by postgres with fixed search_path', async () => {
    const { rows } = await db.query(`
      select p.oid::regprocedure::text as sig, p.prosecdef, pg_get_userbyid(p.proowner) as owner,
             p.proconfig as config, p.prosrc as src
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'comics_internal')
        and p.proname in ('comic_stage_import','comic_submit_import','comic_review_metadata','comic_review_rights',
          'comic_review_source_terms','comic_reject_import','comic_request_page_verification','comic_register_text',
          'comic_publish','comic_revoke_right','comic_withdraw_publication','comic_pipeline_whoami','comic_import_view',
          'comic_pipeline_queue','comic_pipeline_audit','comic_verifier_fetch','comic_confirm_content',
          'comic_reject_content_verification','comic_sync_expiry')`);
    expect(rows.length).toBe(19);
    for (const r of rows) {
      expect(r.prosecdef, r.sig).toBe(true);
      expect(r.owner, r.sig).toBe('postgres');
      expect((r.config ?? []).join(','), r.sig).toContain('search_path=public, pg_temp');
    }
  });

  async function hasTablePriv(role: string, rel: string, priv: string): Promise<boolean> {
    const { rows } = await db.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, rel, priv]);
    return rows[0].ok === true;
  }

  async function hasFnPriv(role: string, fn: string): Promise<boolean> {
    const query = role === 'public' ? 'select has_function_privilege($1, $2, $3) as ok' : 'select has_function_privilege($1, $2, $3) as ok';
    const { rows } = await db.query(query, [role, fn, 'EXECUTE']);
    return rows[0].ok === true;
  }
});
