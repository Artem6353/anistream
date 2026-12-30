/**
 * Stage 3: database-level regression guard for the nine public Comics views.
 *
 * Proves on real PostgreSQL (PGlite, full migration chain) what the static
 * migration guard can only inspect textually:
 *   * all nine views are owner-rights views (security_invoker=false,
 *     security_barrier=true) owned by a superuser/BYPASSRLS role;
 *   * anon/authenticated get SELECT only; PUBLIC gets nothing; service_role
 *     keeps every privilege it held before a repair;
 *   * the twelve base content tables stay closed to client roles;
 *   * the stored view bodies are byte-identical to the reviewed staging
 *     reference (md5 + length) and OID/owner survive the repair;
 *   * anon and authenticated can read every view through owner rights, while
 *     a direct read of public.comic_works fails with 42501 and writes fail;
 *   * the migration heals the full staging drift (including barrier=false,
 *     ALL grants to clients/PUBLIC and ALL for service_role), is idempotent,
 *     and its pre-flight/post-condition guards refuse unsafe situations and
 *     roll back the whole migration.
 *
 * Level of evidence: database objects and roles, not PostgREST/HTTP. The
 * remote PostgREST probe is scripts/comics-public-views-canary.mjs.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyFile, asRole, createHarness } from '../scripts/lib/pglite-harness.mjs';

const NEW_MIGRATION =
  'supabase/migrations/20261225000000_comics_public_views_definer_drift_repair.sql';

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
];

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
];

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

const PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;

type PrivilegeName = (typeof PRIVILEGES)[number];

interface ViewState {
  oid: string;
  owner: string;
  ownerBypass: boolean;
  options: string[];
  md5: string;
  len: number;
}

let db: any;

beforeAll(async () => {
  /* 20261230000002 (Comics pipeline M1) intentionally redefines the pinned view
     bodies and their comments; this suite validates the Stage 3 repair migration
     against its own frozen reference, so the superseding migration is skipped. */
  db = await createHarness({ all: true, skip: ['20261230000002_comics_content_pipeline.sql'] });
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

async function rows(sql: string, params: unknown[] = []): Promise<any[]> {
  return (await db.query(sql, params)).rows;
}

async function applyNew(): Promise<void> {
  await applyFile(db, NEW_MIGRATION);
}

async function expectApplyFailure(): Promise<string> {
  try {
    await applyNew();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the migration to be rejected, but it applied');
}

async function viewState(view: string): Promise<ViewState> {
  const result = await rows(
    `select c.oid::text as oid,
            pg_get_userbyid(c.relowner) as owner,
            (r.rolsuper or r.rolbypassrls) as "ownerBypass",
            coalesce(c.reloptions, '{}'::text[]) as options,
            md5(pg_get_viewdef(c.oid, true)) as md5,
            length(pg_get_viewdef(c.oid, true)) as len
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_roles r on r.oid = c.relowner
      where n.nspname = 'public' and c.relname = $1 and c.relkind = 'v'`,
    [view],
  );
  expect(result, `${view} must exist as a view`).toHaveLength(1);
  return result[0] as ViewState;
}

async function allViewStates(): Promise<Record<string, ViewState>> {
  const out: Record<string, ViewState> = {};
  for (const view of PUBLIC_VIEWS) out[view] = await viewState(view);
  return out;
}

async function privileges(relation: string): Promise<Record<string, boolean>> {
  const result = await rows(
    `with target as (
       select c.oid
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = $1
     )
     select
       ${PRIVILEGES.map(
         (p) => `has_table_privilege('anon', target.oid, '${p}') as anon_${p.toLowerCase()}`,
       ).join(',\n       ')},
       ${PRIVILEGES.map(
         (p) => `has_table_privilege('authenticated', target.oid, '${p}') as authenticated_${p.toLowerCase()}`,
       ).join(',\n       ')},
       ${PRIVILEGES.map(
         (p) => `has_table_privilege('public', target.oid, '${p}') as public_${p.toLowerCase()}`,
       ).join(',\n       ')},
       ${PRIVILEGES.map(
         (p) => `has_table_privilege('service_role', target.oid, '${p}') as service_role_${p.toLowerCase()}`,
       ).join(',\n       ')}
     from target`,
    [relation],
  );
  expect(result, `${relation} must exist`).toHaveLength(1);
  return result[0] as Record<string, boolean>;
}

function expectedClientOnlySelect(p: Record<string, boolean>, role: 'anon' | 'authenticated') {
  return Object.fromEntries(
    PRIVILEGES.map((privilege) => [
      `${role}_${privilege.toLowerCase()}`,
      privilege === 'SELECT',
    ]),
  );
}

function expectedNone(p: Record<string, boolean>, role: 'public') {
  return Object.fromEntries(
    PRIVILEGES.map((privilege) => [`${role}_${privilege.toLowerCase()}`, false]),
  );
}

async function readAllViewsAs(role: string): Promise<Record<string, number>> {
  return asRole(db, role, async () => {
    const out: Record<string, number> = {};
    for (const view of PUBLIC_VIEWS) {
      const result = await db.query(`select count(*)::int as n from public.${view}`);
      out[view] = result.rows[0].n as number;
    }
    return out;
  });
}

describe('nine public Comics views are owner-rights views by design', () => {
  it('all nine views have security_invoker=false, security_barrier=true and a BYPASSRLS owner', async () => {
    for (const view of PUBLIC_VIEWS) {
      const state = await viewState(view);
      expect(state.options, view).toContain('security_invoker=false');
      expect(state.options, view).toContain('security_barrier=true');
      expect(state.options, view).not.toContain('security_invoker=on');
      expect(state.options, view).not.toContain('security_invoker=true');
      expect(state.ownerBypass, `${view} owner ${state.owner}`).toBe(true);
      expect(state.owner, view).toBe('postgres');
    }
  });

  it('every stored view body matches the reviewed staging reference (md5 + length)', async () => {
    for (const view of PUBLIC_VIEWS) {
      const state = await viewState(view);
      expect(state.md5, view).toBe(REFERENCE_BODIES[view].md5);
      expect(state.len, view).toBe(REFERENCE_BODIES[view].len);
    }
  });

  it('anon and authenticated hold SELECT only, PUBLIC holds nothing, service_role can SELECT', async () => {
    for (const view of PUBLIC_VIEWS) {
      const p = await privileges(view);
      expect(p, view).toMatchObject(expectedClientOnlySelect(p, 'anon'));
      expect(p, view).toMatchObject(expectedClientOnlySelect(p, 'authenticated'));
      expect(p, view).toMatchObject(expectedNone(p, 'public'));
      expect(p, view).toMatchObject({ service_role_select: true });
    }
  });

  it('the twelve base content tables are closed to client roles and PUBLIC', async () => {
    for (const table of BASE_TABLES) {
      const p = await privileges(table);
      expect(p, table).toMatchObject(expectedNone(p, 'public'));
      for (const privilege of PRIVILEGES) {
        expect(p[`anon_${privilege.toLowerCase()}`], `${table} anon ${privilege}`).toBe(false);
        expect(p[`authenticated_${privilege.toLowerCase()}`], `${table} authenticated ${privilege}`).toBe(
          false,
        );
      }
    }
  });

  it('every view carries the definer-exception comment with the repair marker', async () => {
    for (const view of PUBLIC_VIEWS) {
      const result = await rows(
        `select obj_description(c.oid, 'pg_class') as comment
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = $1`,
        [view],
      );
      const comment = String(result[0]?.comment ?? '');
      expect(comment, view).toMatch(/security_invoker=false, security_barrier=true/i);
      expect(comment, view).toMatch(/accepted exception/i);
      expect(comment, view).toMatch(/Do NOT set security_invoker=on/i);
      expect(comment, view).toContain('Repaired by 20261225000000');
    }
  });

  it('anon and authenticated can read all nine views, while base table reads and view writes are denied', async () => {
    for (const role of ['anon', 'authenticated']) {
      const counts = await readAllViewsAs(role);
      for (const view of PUBLIC_VIEWS) {
        expect(typeof counts[view], `${role} ${view}`).toBe('number');
      }

      const baseRead = await asRole(db, role, async () => {
        try {
          await db.query('select count(*)::int as n from public.comic_works');
          return null;
        } catch (error) {
          return error as { code?: string; message: string };
        }
      });
      expect(baseRead, `${role}: direct base-table read must fail`).not.toBeNull();
      expect(baseRead?.code, role).toBe('42501');
      expect(baseRead?.message, role).toMatch(/permission denied for table comic_works/i);

      const write = await asRole(db, role, async () => {
        try {
          await db.query(`insert into public.comic_public_works (slug) values ('definer-guard-write-probe')`);
          return null;
        } catch (error) {
          return error as { code?: string; message: string };
        }
      });
      expect(write, `${role}: write to a public view must fail`).not.toBeNull();
      expect(write?.code, role).toBe('42501');
      expect(write?.message, role).toMatch(/permission denied/i);
    }
  });
});

describe('20261225000000 heals the full drift and keeps service_role intact', () => {
  it('repairs invoker/barrier drift and ALL grants, preserving oid, owner, bodies and service_role', async () => {
    const before = await allViewStates();

    /* Reproduce every observed drift shape:
       * security_invoker = on on all nine;
       * security_barrier = false on half of them (second variant);
       * Supabase default privileges: ALL to anon, authenticated and PUBLIC;
       * service_role holds ALL (including write privileges). */
    PUBLIC_VIEWS.forEach((view, index) => {
      void view;
      void index;
    });
    for (let i = 0; i < PUBLIC_VIEWS.length; i += 1) {
      const view = PUBLIC_VIEWS[i];
      await db.exec(
        i % 2 === 0
          ? `alter view public.${view} set (security_invoker = on);`
          : `alter view public.${view} set (security_barrier = false, security_invoker = on);`,
      );
      await db.exec(`grant all on table public.${view} to anon, authenticated, public;`);
      await db.exec(`grant all on table public.${view} to service_role;`);
    }

    for (const view of PUBLIC_VIEWS) {
      const drifted = await viewState(view);
      expect(drifted.options, view).toContain('security_invoker=on');
      const p = await privileges(view);
      expect(p, view).toMatchObject({
        anon_select: true,
        anon_insert: true,
        anon_update: true,
        anon_delete: true,
        authenticated_select: true,
        authenticated_insert: true,
        authenticated_update: true,
        authenticated_delete: true,
        public_select: true,
        public_insert: true,
        service_role_select: true,
        service_role_insert: true,
        service_role_update: true,
        service_role_delete: true,
        service_role_truncate: true,
        service_role_references: true,
        service_role_trigger: true,
      });
    }

    await applyNew();

    for (const view of PUBLIC_VIEWS) {
      const after = await viewState(view);
      expect(after.oid, view).toBe(before[view].oid);
      expect(after.owner, view).toBe(before[view].owner);
      expect(after.md5, view).toBe(before[view].md5);
      expect(after.len, view).toBe(before[view].len);
      expect(after.options, view).toContain('security_barrier=true');
      expect(after.options, view).toContain('security_invoker=false');
      expect(after.options, view).not.toContain('security_invoker=on');
      expect(after.options, view).not.toContain('security_barrier=false');

      const p = await privileges(view);
      expect(p, view).toMatchObject(expectedClientOnlySelect(p, 'anon'));
      expect(p, view).toMatchObject(expectedClientOnlySelect(p, 'authenticated'));
      expect(p, view).toMatchObject(expectedNone(p, 'public'));
      /* service_role is never reduced: all seven privileges survive the repair. */
      for (const privilege of PRIVILEGES) {
        expect(p[`service_role_${privilege.toLowerCase()}`], `${view} service_role ${privilege}`).toBe(
          true,
        );
      }
    }

    /* The live read path works again immediately, while direct base access is still denied. */
    const anonCounts = await readAllViewsAs('anon');
    const authCounts = await readAllViewsAs('authenticated');
    expect(Object.keys(anonCounts).sort()).toEqual([...PUBLIC_VIEWS].sort());
    expect(authCounts).toEqual(anonCounts);

    /* Re-applying the same migration is idempotent: nothing is reduced or recreated. */
    await applyNew();
    for (const view of PUBLIC_VIEWS) {
      const again = await viewState(view);
      expect(again.oid, view).toBe(before[view].oid);
      expect(again.md5, view).toBe(before[view].md5);
      expect(again.options, view).toContain('security_invoker=false');
      const p = await privileges(view);
      expect(p, view).toMatchObject(expectedClientOnlySelect(p, 'anon'));
      expect(p, view).toMatchObject(expectedNone(p, 'public'));
      expect(p.service_role_insert, view).toBe(true);
      expect(p.service_role_update, view).toBe(true);
      expect(p.service_role_delete, view).toBe(true);
      expect(p.service_role_truncate, view).toBe(true);
      expect(p.service_role_references, view).toBe(true);
      expect(p.service_role_trigger, view).toBe(true);
    }
  });
});

describe('20261225000000 guard rails fail loudly and roll back cleanly', () => {
  it('pre-flight rejects a missing view before touching any reloption', async () => {
    await db.exec(`alter view public.comic_public_works set (security_invoker = on);`);
    await db.exec(`alter view public.comic_public_credits rename to comic_public_credits_guard_probe;`);
    try {
      const message = await expectApplyFailure();
      expect(message).toMatch(/definer drift repair pre-flight failed/i);
      expect(message).toContain('comic_public_credits (missing)');
      expect((await viewState('comic_public_works')).options).toContain('security_invoker=on');
    } finally {
      await db.exec(`alter view public.comic_public_credits_guard_probe rename to comic_public_credits;`);
    }
    await applyNew();
    expect((await viewState('comic_public_works')).options).toContain('security_invoker=false');
  });

  it('pre-flight rejects a non-view object occupying an expected view name', async () => {
    await db.exec(`alter view public.comic_public_works set (security_invoker = on);`);
    await db.exec(`alter view public.comic_public_genre_counts rename to comic_public_genre_counts_guard_probe;`);
    await db.exec(`create table public.comic_public_genre_counts (probe int);`);
    try {
      const message = await expectApplyFailure();
      expect(message).toMatch(/definer drift repair pre-flight failed/i);
      expect(message).toContain('comic_public_genre_counts');
      expect(message).toContain('relkind=r');
      expect((await viewState('comic_public_works')).options).toContain('security_invoker=on');
    } finally {
      await db.exec(`drop table public.comic_public_genre_counts;`);
      await db.exec(
        `alter view public.comic_public_genre_counts_guard_probe rename to comic_public_genre_counts;`,
      );
    }
    await applyNew();
    expect((await viewState('comic_public_works')).options).toContain('security_invoker=false');
  });

  it('pre-flight refuses a changed view body and does not heal reloptions around it', async () => {
    await db.exec(`alter view public.comic_public_works set (security_invoker = on);`);
    await db.exec(`alter view public.comic_public_relations rename to comic_public_relations_guard_orig;`);
    await db.exec(`
      create view public.comic_public_relations as
      select r.id, r.from_work_id
        from public.comic_relations r
       where r.is_public;
    `);
    try {
      const message = await expectApplyFailure();
      expect(message).toMatch(/definer drift repair pre-flight failed/i);
      expect(message).toMatch(/view bodies differ from the reviewed reference/i);
      expect(message).toMatch(/comic_public_relations \(body md5=/);
      expect((await viewState('comic_public_works')).options).toContain('security_invoker=on');
      /* The drifted view was not recreated or altered by the failed migration. */
      const relationsState = await viewState('comic_public_relations');
      expect(relationsState.md5).not.toBe(REFERENCE_BODIES.comic_public_relations.md5);
    } finally {
      await db.exec(`drop view public.comic_public_relations;`);
      await db.exec(
        `alter view public.comic_public_relations_guard_orig rename to comic_public_relations;`,
      );
    }
    await applyNew();
    expect((await viewState('comic_public_works')).options).toContain('security_invoker=false');
    const restored = await viewState('comic_public_relations');
    expect(restored.md5).toBe(REFERENCE_BODIES.comic_public_relations.md5);
    expect(restored.len).toBe(REFERENCE_BODIES.comic_public_relations.len);
  });

  it('post-condition rolls back when anon gains direct SELECT on a base table', async () => {
    await db.exec(`alter view public.comic_public_works set (security_barrier = false, security_invoker = on);`);
    await db.exec(`grant select on table public.comic_works to anon;`);
    try {
      const message = await expectApplyFailure();
      expect(message).toMatch(/definer drift repair post-condition failed/i);
      expect(message).toContain('base table comic_works: anon has direct privileges');
      const rolledBack = await viewState('comic_public_works');
      expect(rolledBack.options).toContain('security_invoker=on');
      expect(rolledBack.options).toContain('security_barrier=false');
      const p = await privileges('comic_works');
      expect(p.anon_select).toBe(true);
    } finally {
      await db.exec(`revoke select on table public.comic_works from anon;`);
    }
    await applyNew();
    expect((await viewState('comic_public_works')).options).toContain('security_invoker=false');
  });

  it('post-condition rolls back when authenticated gains direct write on a base table', async () => {
    await db.exec(`alter view public.comic_public_works set (security_invoker = on);`);
    await db.exec(`grant insert on table public.comic_chapters to authenticated;`);
    try {
      const message = await expectApplyFailure();
      expect(message).toMatch(/definer drift repair post-condition failed/i);
      expect(message).toContain('base table comic_chapters: authenticated has direct privileges');
      expect((await viewState('comic_public_works')).options).toContain('security_invoker=on');
    } finally {
      await db.exec(`revoke insert on table public.comic_chapters from authenticated;`);
    }
    await applyNew();
    expect((await viewState('comic_public_works')).options).toContain('security_invoker=false');
  });

  it('re-applying is idempotent and re-revokes stray client write privileges on the views', async () => {
    await db.exec(`grant insert on table public.comic_public_works to anon;`);
    await db.exec(`grant update on table public.comic_public_catalog to authenticated;`);
    expect((await privileges('comic_public_works')).anon_insert).toBe(true);
    expect((await privileges('comic_public_catalog')).authenticated_update).toBe(true);

    await applyNew();
    await applyNew();

    for (const view of PUBLIC_VIEWS) {
      const p = await privileges(view);
      expect(p, view).toMatchObject(expectedClientOnlySelect(p, 'anon'));
      expect(p, view).toMatchObject(expectedClientOnlySelect(p, 'authenticated'));
      expect(p, view).toMatchObject(expectedNone(p, 'public'));
    }
    const counts = await readAllViewsAs('anon');
    expect(Object.keys(counts).sort()).toEqual([...PUBLIC_VIEWS].sort());
  });
});
