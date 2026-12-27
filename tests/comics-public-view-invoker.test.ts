/**
 * B5.4: миграция 20261214120000_comics_public_view_invoker_restore.
 *
 * Проверяет на настоящем PostgreSQL (PGlite) с полной цепочкой миграций:
 *   * у девяти публичных представлений Comics `security_invoker=false`;
 *   * anon/authenticated имеют только SELECT на представлениях и ничего на базовых таблицах;
 *   * гейты публикации и русскоязычности остались в телах представлений;
 *   * миграция идемпотентна и восстанавливает границу после дрейфа прав.
 *
 * Уровень доказательства: объекты БД, а не PostgREST и не hosted Supabase.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyFile, asRole, createHarness } from '../scripts/lib/pglite-harness.mjs';

const MIGRATION = 'supabase/migrations/20261214120000_comics_public_view_invoker_restore.sql';
const REPAIR = 'supabase/migrations/20261222221934_comics_public_views_definer_repair.sql';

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

let db: any;

beforeAll(async () => {
  db = await createHarness({ all: true });
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

async function rows(sql: string, params: unknown[] = []): Promise<any[]> {
  return (await db.query(sql, params)).rows;
}

async function reloptions(view: string): Promise<string[]> {
  const result = await rows(
    `select coalesce(c.reloptions, '{}'::text[]) as reloptions
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = $1`,
    [view],
  );
  return result[0]?.reloptions ?? [];
}

async function privileges(view: string): Promise<Record<string, boolean>> {
  return (
    await rows(
      `select has_table_privilege('anon', c.oid, 'SELECT') as anon_select,
              has_table_privilege('anon', c.oid, 'INSERT') as anon_insert,
              has_table_privilege('anon', c.oid, 'UPDATE') as anon_update,
              has_table_privilege('anon', c.oid, 'DELETE') as anon_delete,
              has_table_privilege('authenticated', c.oid, 'SELECT') as auth_select,
              has_table_privilege('authenticated', c.oid, 'INSERT') as auth_insert,
              has_table_privilege('authenticated', c.oid, 'UPDATE') as auth_update,
              has_table_privilege('authenticated', c.oid, 'DELETE') as auth_delete,
              has_table_privilege('public', c.oid, 'SELECT') as public_select,
              has_table_privilege('public', c.oid, 'INSERT') as public_insert,
              has_table_privilege('service_role', c.oid, 'SELECT') as service_select,
              has_table_privilege('service_role', c.oid, 'INSERT') as service_insert,
              has_table_privilege('service_role', c.oid, 'UPDATE') as service_update,
              has_table_privilege('service_role', c.oid, 'DELETE') as service_delete
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = $1`,
      [view],
    )
  )[0];
}

async function viewDefinition(view: string): Promise<string> {
  return (await rows(`select pg_get_viewdef($1::regclass, true) as def`, [`public.${view}`]))[0].def as string;
}

describe('public Comics views keep definer semantics', () => {
  it.each(PUBLIC_VIEWS)('%s runs with security_invoker=false', async (view) => {
    const options = await reloptions(view);
    expect(options).toContain('security_invoker=false');
    expect(options).toContain('security_barrier=true');
  });

  it('anon and authenticated can read every public view as anon', async () => {
    for (const view of PUBLIC_VIEWS) {
      const count = await asRole(db, 'anon', async () => {
        const result = await db.query(`select count(*)::int as n from public.${view}`);
        return result.rows[0].n as number;
      });
      expect(typeof count).toBe('number');
    }
  });

  it('public views are read-only for client roles and closed to PUBLIC', async () => {
    for (const view of PUBLIC_VIEWS) {
      const p = await privileges(view);
      expect({ view, anon_select: p.anon_select }).toEqual({ view, anon_select: true });
      expect({ view, auth_select: p.auth_select }).toEqual({ view, auth_select: true });
      expect({ view, service_select: p.service_select }).toEqual({ view, service_select: true });
      expect({ view, public_select: p.public_select }).toEqual({ view, public_select: false });
      expect({ view, anon_insert: p.anon_insert, anon_update: p.anon_update, anon_delete: p.anon_delete })
        .toEqual({ view, anon_insert: false, anon_update: false, anon_delete: false });
      expect({ view, auth_insert: p.auth_insert, auth_update: p.auth_update, auth_delete: p.auth_delete })
        .toEqual({ view, auth_insert: false, auth_update: false, auth_delete: false });
    }
  });

  it('client roles got no direct privileges on base tables', async () => {
    for (const table of BASE_TABLES) {
      const p = await privileges(table);
      expect({ table, anon_select: p.anon_select, anon_insert: p.anon_insert }).toEqual({
        table,
        anon_select: false,
        anon_insert: false,
      });
      expect({ table, auth_select: p.auth_select, auth_insert: p.auth_insert }).toEqual({
        table,
        auth_select: false,
        auth_insert: false,
      });
    }
  });

  it('an anon write attempt on a public view is rejected', async () => {
    const message = await asRole(db, 'anon', async () => {
      try {
        await db.query(
          `insert into public.comic_public_works (slug) values ('b5-4-write-probe')`,
        );
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    });
    expect(message).toMatch(/permission denied/i);
  });
});

describe('publication and Russian-language gates stay inside the views', () => {
  it('comic_public_works keeps every publication gate', async () => {
    const def = await viewDefinition('comic_public_works');
    expect(def).toContain("publication_status = 'approved'");
    expect(def).toContain('published_at <= now()');
    expect(def).toContain('title_ru_status');
    expect(def).toContain('is_adult = false');
    expect(def).toContain("content_rating_status = 'verified_non_adult'");
    expect(def).toContain('evidence_ref');
    expect(def).toContain('reviewed_by');
    expect(def).toContain('reviewed_at');
    expect(def).toMatch(/title_ru_status = ANY \(ARRAY\[/);
  });

  it('comic_public_chapters keeps the Russian chapter and source gates', async () => {
    const def = await viewDefinition('comic_public_chapters');
    expect(def).toContain("c.language = 'ru'");
    expect(def).toContain("s.language = 'ru'");
    expect(def).toContain('page_count > 0');
    expect(def).toContain("availability = 'public'");
    expect(def).toContain("terms_review_status = 'approved'");
    expect(def).toContain('published_at <= CURRENT_DATE');
    expect(def).toContain("permission = 'chapter_link'");
    expect(def).toContain("permission = 'embed'");
  });

  it('catalog, adaptations and alias views keep Russian and hidden-anime gates', async () => {
    const catalog = await viewDefinition('comic_public_catalog');
    expect(catalog).toContain("a.language = 'ru'");
    expect(catalog).toContain('a.is_public');
    /* PostgreSQL печатает гейт скрытого аниме как `NOT t.hidden`. */
    expect(catalog).toContain('NOT t.hidden');
    expect(catalog).toContain("confidence_level = 'confirmed'");

    const adaptations = await viewDefinition('comic_public_adaptations');
    expect(adaptations).toContain('NOT t.hidden');
    expect(adaptations).toContain('ad.is_public');
    expect(adaptations).toContain("verification_status = ANY (ARRAY[");

    const aliases = await viewDefinition('comic_public_aliases');
    expect(aliases).toContain("a.language = 'ru'");
    expect(aliases).toContain('a.is_public');
    expect(aliases).toContain('a.verification_status');
  });
});

describe('migration is a safe repair for the staging drift', () => {
  it('restores invoker=false and SELECT-only after grants and reloptions drift', async () => {
    /* Воспроизводим состояние staging: представления переключены на invoker,
       а Supabase default privileges выдали client-ролям ALL. */
    for (const view of PUBLIC_VIEWS) {
      await db.exec(`alter view public.${view} set (security_invoker = on);`);
      await db.exec(`grant all on table public.${view} to anon, authenticated;`);
    }

    const drifted = await privileges('comic_public_catalog');
    expect(drifted.anon_insert).toBe(true);
    expect(await reloptions('comic_public_catalog')).toContain('security_invoker=on');

    await applyFile(db, MIGRATION);

    expect(await reloptions('comic_public_catalog')).toContain('security_invoker=false');
    const repaired = await privileges('comic_public_catalog');
    expect(repaired.anon_select).toBe(true);
    expect(repaired.anon_insert).toBe(false);
    expect(repaired.auth_update).toBe(false);

    /* И повторный запуск ничего не ломает: SQL идемпотентен. */
    await applyFile(db, MIGRATION);
    expect(await reloptions('comic_public_catalog')).toContain('security_invoker=false');
    expect((await privileges('comic_public_catalog')).anon_delete).toBe(false);
  });
});

describe('20261222221934 forward-repair: definer semantics and guard rails', () => {
  it('heals the full staging drift and keeps service_role intact', async () => {
    /* Дрейф staging: invoker=on, default privileges выдали ALL клиентам и
       PUBLIC, у service_role остаётся ALL (в том числе запись). */
    for (const view of PUBLIC_VIEWS) {
      await db.exec(`alter view public.${view} set (security_invoker = on);`);
      await db.exec(`grant all on table public.${view} to anon, authenticated, public;`);
      await db.exec(`grant all on table public.${view} to service_role;`);
    }
    for (const view of PUBLIC_VIEWS) {
      expect(await reloptions(view)).toContain('security_invoker=on');
      const drifted = await privileges(view);
      expect(drifted.anon_insert, view).toBe(true);
      expect(drifted.public_select, view).toBe(true);
      expect(drifted.service_insert, view).toBe(true);
    }

    await applyFile(db, REPAIR);

    for (const view of PUBLIC_VIEWS) {
      const options = await reloptions(view);
      expect(options, view).toContain('security_invoker=false');
      expect(options, view).toContain('security_barrier=true');

      const p = await privileges(view);
      expect(p, view).toMatchObject({
        anon_select: true,
        anon_insert: false,
        anon_update: false,
        anon_delete: false,
        auth_select: true,
        auth_insert: false,
        auth_update: false,
        auth_delete: false,
        public_select: false,
        public_insert: false,
        service_select: true,
        /* service_role не урезан: запись остаётся как была. */
        service_insert: true,
        service_update: true,
        service_delete: true,
      });
    }

    /* Представления остаются читаемым definer-путём для anon. */
    for (const view of PUBLIC_VIEWS) {
      const count = await asRole(db, 'anon', async () => {
        const result = await db.query(`select count(*)::int as n from public.${view}`);
        return result.rows[0].n as number;
      });
      expect(typeof count, view).toBe('number');
    }

    /* Повторный запуск идемпотентен и ничего не откатывает. */
    await applyFile(db, REPAIR);
    for (const view of PUBLIC_VIEWS) {
      expect(await reloptions(view), view).toContain('security_invoker=false');
      const p = await privileges(view);
      expect(p, view).toMatchObject({
        anon_select: true,
        anon_insert: false,
        public_select: false,
        service_delete: true,
      });
    }
  });

  it('pre-flight guard rejects a missing view and does not touch reloptions', async () => {
    await db.exec(`alter view public.comic_public_relations rename to comic_public_relations_guard_probe;`);
    await db.exec(`alter view public.comic_public_works set (security_invoker = on);`);
    let message: string | null = null;
    try {
      await applyFile(db, REPAIR);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/pre-flight failed/i);
    expect(message).toContain('comic_public_relations');
    /* Guard стоит до ALTER VIEW: остальные представления не изменены. */
    expect(await reloptions('comic_public_works')).toContain('security_invoker=on');

    await db.exec(`alter view public.comic_public_relations_guard_probe rename to comic_public_relations;`);
    await db.exec(`alter view public.comic_public_works set (security_invoker = false);`);
    await applyFile(db, REPAIR);
    expect(await reloptions('comic_public_works')).toContain('security_invoker=false');
  });

  it('pre-flight guard rejects a non-view object with the expected name', async () => {
    await db.exec(`alter view public.comic_public_genre_counts rename to comic_public_genre_counts_guard_probe;`);
    await db.exec(`create table public.comic_public_genre_counts (probe int);`);
    let message: string | null = null;
    try {
      await applyFile(db, REPAIR);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/pre-flight failed/i);
    expect(message).toContain('relkind=r');
    await db.exec(`drop table public.comic_public_genre_counts;`);
    await db.exec(`alter view public.comic_public_genre_counts_guard_probe rename to comic_public_genre_counts;`);
  });

  it('post-condition guard rolls back when anon has direct access to a base table', async () => {
    await db.exec(`grant select on table public.comic_works to anon;`);
    let message: string | null = null;
    try {
      await applyFile(db, REPAIR);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/post-condition failed/i);
    expect(message).toContain('base table comic_works: anon');
    /* Транзакция миграции откатана: границы представлений и service_role не изменились. */
    expect(await privileges('comic_public_works')).toMatchObject({
      anon_select: true,
      anon_insert: false,
      public_select: false,
      service_delete: true,
    });

    await db.exec(`revoke select on table public.comic_works from anon;`);
    await applyFile(db, REPAIR);
    expect(await privileges('comic_public_works')).toMatchObject({
      anon_select: true,
      anon_insert: false,
      service_delete: true,
    });
  });

  it('post-condition guard rolls back when authenticated has base-table write access', async () => {
    await db.exec(`grant insert on table public.comic_chapters to authenticated;`);
    let message: string | null = null;
    try {
      await applyFile(db, REPAIR);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/post-condition failed/i);
    expect(message).toContain('base table comic_chapters: authenticated');
    await db.exec(`revoke insert on table public.comic_chapters from authenticated;`);
    await applyFile(db, REPAIR);
    expect(await reloptions('comic_public_works')).toContain('security_invoker=false');
  });
});
