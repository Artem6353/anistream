/**
 * B5.4 / B3 forward-repair (F1 + F2):
 *   * 20261222223555_comics_public_views_adaptations_contract.sql
 *       — comic_public_adaptations returns only confirmed relations with an
 *         explicit direction; comic_public_catalog.role uses the same
 *         confirmed-only predicate as source_anime_count;
 *   * 20261222223556_comics_public_views_metadata_review_gate.sql
 *       — comic_public_works and comic_public_chapters require
 *         metadata_review_status = 'approved'.
 *
 * Уровень доказательства: настоящий PostgreSQL (PGlite) с полной цепочкой
 * миграций и реальными ролями anon/authenticated/service_role. Это не PostgREST
 * и не hosted Supabase.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyFile, asRole, createHarness } from '../scripts/lib/pglite-harness.mjs';

const F1 = 'supabase/migrations/20261222223555_comics_public_views_adaptations_contract.sql';
const F2 = 'supabase/migrations/20261222223556_comics_public_views_metadata_review_gate.sql';

const VIEWS = {
  source: 'd1000000-0000-4000-8000-000000000001',
  inferred: 'd1000000-0000-4000-8000-000000000002',
  unknown: 'd1000000-0000-4000-8000-000000000003',
  animeSource: 'd1000000-0000-4000-8000-000000000004',
  hiddenAnime: 'd1000000-0000-4000-8000-000000000005',
  pending: 'd1000000-0000-4000-8000-000000000006',
  needsReview: 'd1000000-0000-4000-8000-000000000007',
  rejected: 'd1000000-0000-4000-8000-000000000008',
  incomplete: 'd1000000-0000-4000-8000-000000000009',
  chapter: 'd1000000-0000-4000-8000-000000000010',
  flip: 'd1000000-0000-4000-8000-000000000011',
};

const CHAPTERS = {
  chapter: 'd3000000-0000-4000-8000-000000000001',
  flip: 'd3000000-0000-4000-8000-000000000002',
};

const APPROVED_PUBLIC_WORKS = [
  VIEWS.source,
  VIEWS.inferred,
  VIEWS.unknown,
  VIEWS.animeSource,
  VIEWS.hiddenAnime,
  VIEWS.chapter,
  VIEWS.flip,
];

const UNREVIEWED_WORKS = [VIEWS.pending, VIEWS.needsReview, VIEWS.rejected, VIEWS.incomplete];

let db: any;

beforeAll(async () => {
  db = await createHarness({ all: true });

  await db.exec(`
    insert into public.titles (id, slug, anilist_id, title_ru, title_en, hidden) values
      (901, 'contract-anime-a', 901, 'Аниме A', 'Anime A', false),
      (902, 'contract-anime-b', 902, 'Аниме B', 'Anime B', false),
      (903, 'contract-anime-hidden', 903, 'Скрытое аниме', 'Hidden Anime', true);

    insert into public.comic_works (id, internal_key, slug, title_ru, title_ru_status,
      kind, content_rating_status, content_rating_source, content_rating_checked_at,
      publication_status, metadata_review_status, published_at, origin_source_name, genres)
    values
      ('${VIEWS.source}', 'comic:test:contract-source', 'contract-source', 'Контракт: источник',
       'source_verified', 'manga', 'verified_non_adult', 'manual', now(), 'approved', 'approved',
       now() - interval '1 day', 'aninova', array['drama']),
      ('${VIEWS.inferred}', 'comic:test:contract-inferred', 'contract-inferred', 'Контракт: inferred',
       'source_verified', 'manga', 'verified_non_adult', 'manual', now(), 'approved', 'approved',
       now() - interval '1 day', 'aninova', array['drama']),
      ('${VIEWS.unknown}', 'comic:test:contract-unknown', 'contract-unknown', 'Контракт: unknown',
       'source_verified', 'manhwa', 'verified_non_adult', 'manual', now(), 'approved', 'approved',
       now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.animeSource}', 'comic:test:contract-anime-source', 'contract-anime-source',
       'Контракт: аниме-источник', 'source_verified', 'manhua', 'verified_non_adult', 'manual', now(),
       'approved', 'approved', now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.hiddenAnime}', 'comic:test:contract-hidden-anime', 'contract-hidden-anime',
       'Контракт: скрытое аниме', 'source_verified', 'manga', 'verified_non_adult', 'manual', now(),
       'approved', 'approved', now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.pending}', 'comic:test:contract-pending', 'contract-pending', 'Контракт: pending',
       'source_verified', 'manga', 'verified_non_adult', 'manual', now(), 'approved', 'pending',
       now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.needsReview}', 'comic:test:contract-needs-review', 'contract-needs-review',
       'Контракт: needs_review', 'source_verified', 'manga', 'verified_non_adult', 'manual', now(),
       'approved', 'needs_review', now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.rejected}', 'comic:test:contract-rejected', 'contract-rejected', 'Контракт: rejected',
       'source_verified', 'manga', 'verified_non_adult', 'manual', now(), 'approved', 'rejected',
       now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.incomplete}', 'comic:test:contract-incomplete', 'contract-incomplete',
       'Контракт: incomplete', 'source_verified', 'manga', 'verified_non_adult', 'manual', now(),
       'approved', 'incomplete', now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.chapter}', 'comic:test:contract-chapter', 'contract-chapter', 'Контракт: с главой',
       'source_verified', 'manga', 'verified_non_adult', 'manual', now(), 'approved', 'approved',
       now() - interval '1 day', 'aninova', '{}'),
      ('${VIEWS.flip}', 'comic:test:contract-flip', 'contract-flip', 'Контракт: переключаемая',
       'source_verified', 'manga', 'verified_non_adult', 'manual', now(), 'approved', 'approved',
       now() - interval '1 day', 'aninova', '{}');

    /* Metadata right for every contract work, so the metadata gate (F2), not the
       missing right, is what hides the unreviewed works. */
    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at)
    select w.id, null, 'metadata', 'approved', current_date - 30, null,
      'https://example.test/rights/' || w.slug, 'contract-reviewer', now()
    from public.comic_works w
    where w.internal_key like 'comic:test:contract-%';

    insert into public.comic_reading_sources (id, work_id, source_name, reading_mode,
      language, source_url, attribution_text, terms_url, terms_review_status,
      terms_checked_at, terms_reviewed_by, is_active)
    values
      ('d2000000-0000-4000-8000-000000000001', '${VIEWS.chapter}', 'Contract External',
       'external_link', 'ru', 'https://example.test/contract/landing',
       'Источник: Contract External', 'https://example.test/contract/terms', 'approved', now(),
       'contract-reviewer', true),
      ('d2000000-0000-4000-8000-000000000002', '${VIEWS.flip}', 'Contract Flip External',
       'external_link', 'ru', 'https://example.test/contract/flip-landing',
       'Источник: Contract Flip External', 'https://example.test/contract/terms', 'approved', now(),
       'contract-reviewer', true);

    insert into public.comic_chapters (id, work_id, reading_source_id, chapter_number,
      chapter_number_text, chapter_kind, language, page_count, availability, source_url)
    values
      ('${CHAPTERS.chapter}', '${VIEWS.chapter}', 'd2000000-0000-4000-8000-000000000001',
       1, '1', 'regular', 'ru', 20, 'public', 'https://example.test/contract/chapters/1'),
      ('${CHAPTERS.flip}', '${VIEWS.flip}', 'd2000000-0000-4000-8000-000000000002',
       1, '1', 'regular', 'ru', 20, 'public', 'https://example.test/contract/chapters/2');

    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at)
    values
      ('${VIEWS.chapter}', 'd2000000-0000-4000-8000-000000000001', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/rights/contract-chapter',
       'contract-reviewer', now()),
      ('${VIEWS.flip}', 'd2000000-0000-4000-8000-000000000002', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/rights/contract-flip',
       'contract-reviewer', now());

    /* Canonical right predicate (20261230000002): approved rights carry explicit validity
       and territory coverage; NULL valid_until is fail-closed. */
    update public.comic_rights r
       set valid_until = coalesce(r.valid_until, current_date + 365),
           territories = coalesce(r.territories, array['RU', 'WORLDWIDE']),
           chapters_all = true
     where r.status = 'approved'
       and r.work_id in (select id from public.comic_works where internal_key like 'comic:test:contract-%');

    insert into public.comic_adaptations (id, anime_id, comic_work_id, raw_relation_type,
      direction, confidence_level, basis, is_primary, source_name, source_url,
      verification_status, is_public)
    values
      ('d4000000-0000-4000-8000-000000000001', 901, '${VIEWS.source}', 'ADAPTATION',
       'comic_is_source', 'confirmed', 'anilist-relation', true, 'anilist',
       'https://anilist.co/manga/901', 'source_verified', true),
      ('d4000000-0000-4000-8000-000000000002', 901, '${VIEWS.inferred}', 'ADAPTATION',
       'comic_is_source', 'inferred', 'anilist-relation', false, 'anilist',
       'https://anilist.co/manga/902', 'source_verified', true),
      ('d4000000-0000-4000-8000-000000000003', 902, '${VIEWS.unknown}', 'ADAPTATION',
       'unknown', 'unknown', 'unknown', false, 'anilist',
       'https://anilist.co/manga/903', 'source_verified', true),
      ('d4000000-0000-4000-8000-000000000004', 902, '${VIEWS.animeSource}', 'ADAPTATION',
       'anime_is_source', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://anilist.co/manga/904', 'source_verified', true),
      /* Inferred comic_is_source for the same work: must not override the
         confirmed anime_is_source in the catalog role. */
      ('d4000000-0000-4000-8000-000000000005', 901, '${VIEWS.animeSource}', 'ADAPTATION',
       'comic_is_source', 'inferred', 'anilist-relation', false, 'anilist',
       'https://anilist.co/manga/905', 'source_verified', true),
      /* Confirmed relation to a hidden anime title: must stay out of every view. */
      ('d4000000-0000-4000-8000-000000000006', 903, '${VIEWS.hiddenAnime}', 'ADAPTATION',
       'comic_is_source', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://anilist.co/manga/906', 'source_verified', true);
  `);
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

describe('F1: adaptations contract and catalog role use confirmed relations only', () => {
  it('comic_public_adaptations returns only confirmed links with an explicit direction', async () => {
    const visible = await rows(`
      select anime_id, comic_work_id, direction, confidence_level
      from public.comic_public_adaptations
      order by anime_id, comic_work_id
    `);
    expect(visible).toHaveLength(2);
    expect(visible).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          anime_id: 901,
          comic_work_id: VIEWS.source,
          direction: 'comic_is_source',
          confidence_level: 'confirmed',
        }),
        expect.objectContaining({
          anime_id: 902,
          comic_work_id: VIEWS.animeSource,
          direction: 'anime_is_source',
          confidence_level: 'confirmed',
        }),
      ]),
    );
    /* Inferred / unknown / hidden-anime relations never reach the view. */
    expect(visible.map((row) => row.comic_work_id)).not.toContain(VIEWS.inferred);
    expect(visible.map((row) => row.comic_work_id)).not.toContain(VIEWS.unknown);
    expect(visible.map((row) => row.comic_work_id)).not.toContain(VIEWS.hiddenAnime);

    const bad = await rows(`
      select count(*)::int as n from public.comic_public_adaptations
      where confidence_level <> 'confirmed'
         or direction not in ('comic_is_source', 'anime_is_source')
    `);
    expect(bad[0].n).toBe(0);
  });

  it('catalog role is computed from the same confirmed predicate as source_anime_count', async () => {
    const catalog = await rows(`
      select id, role, source_anime_count from public.comic_public_catalog
    `);
    const byId = new Map(catalog.map((row) => [row.id, row]));

    expect(byId.get(VIEWS.source)).toMatchObject({ role: 'source', source_anime_count: 1 });
    /* An inferred relation is not a source: 0 counted anime, role related. */
    expect(byId.get(VIEWS.inferred)).toMatchObject({ role: 'related', source_anime_count: 0 });
    expect(byId.get(VIEWS.unknown)).toMatchObject({ role: 'related', source_anime_count: 0 });
    /* Confirmed anime_is_source wins; the inferred comic_is_source does not flip it. */
    expect(byId.get(VIEWS.animeSource)).toMatchObject({ role: 'comic-by-anime', source_anime_count: 0 });
    /* Hidden anime title does not drive role or count. */
    expect(byId.get(VIEWS.hiddenAnime)).toMatchObject({ role: 'related', source_anime_count: 0 });
    expect(byId.get(VIEWS.chapter)).toMatchObject({ role: 'related', source_anime_count: 0 });

    const disagree = await rows(`
      select count(*)::int as n from public.comic_public_catalog
      where (role = 'source') <> (source_anime_count > 0)
    `);
    expect(disagree[0].n).toBe(0);
  });

  it('anon and authenticated see the same confirmed-only projections', async () => {
    for (const role of ['anon', 'authenticated']) {
      const result = await asRole(db, role, async () => {
        const adaptations = await db.query(`
          select anime_id, comic_work_id, direction, confidence_level
          from public.comic_public_adaptations order by anime_id, comic_work_id
        `);
        const catalog = await db.query(`
          select id, role, source_anime_count from public.comic_public_catalog
          where id in ($1::uuid, $2::uuid)
        `, [VIEWS.inferred, VIEWS.animeSource]);
        return { adaptations: adaptations.rows, catalog: catalog.rows };
      });
      expect(result.adaptations, role).toHaveLength(2);
      expect(result.adaptations.every((row: any) => row.confidence_level === 'confirmed'), role).toBe(true);
      expect(result.catalog, role).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: VIEWS.inferred, role: 'related', source_anime_count: 0 }),
          expect.objectContaining({ id: VIEWS.animeSource, role: 'comic-by-anime', source_anime_count: 0 }),
        ]),
      );
    }
  });

  it('both recreated views keep definer semantics and the read-only client boundary', async () => {
    for (const view of ['comic_public_catalog', 'comic_public_adaptations']) {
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
      });
    }
  });

  it('the stored definitions keep the confirmed/direction predicates', async () => {
    const adaptations = await viewDefinition('comic_public_adaptations');
    expect(adaptations).toContain("confidence_level = 'confirmed'");
    expect(adaptations).toContain("'comic_is_source'");
    expect(adaptations).toContain("'anime_is_source'");
    expect(adaptations).toContain('NOT t.hidden');
    expect(adaptations).toContain('ad.is_public');

    const catalog = await viewDefinition('comic_public_catalog');
    expect(catalog).not.toContain("<> 'unknown'");
    expect(catalog.match(/confidence_level = 'confirmed'/g)?.length).toBeGreaterThanOrEqual(3);
    expect(catalog).toContain('NOT t.hidden');
  });
});

describe('F2: public cards and chapters require an approved metadata review', () => {
  it('unapproved metadata_review_status hides the work even when publication/rights pass', async () => {
    const visible = await rows(`
      select id from public.comic_public_works order by slug
    `);
    expect(visible.map((row) => row.id)).toEqual(
      expect.arrayContaining(APPROVED_PUBLIC_WORKS),
    );
    for (const hidden of UNREVIEWED_WORKS) {
      expect(visible.map((row) => row.id), hidden).not.toContain(hidden);
    }
    expect(visible).toHaveLength(APPROVED_PUBLIC_WORKS.length);

    /* The base rows are otherwise publishable: the metadata gate is the only difference. */
    const base = await rows(`
      select count(*)::int as n from public.comic_works
      where id = any($1::uuid[]) and publication_status = 'approved' and metadata_review_status <> 'approved'
    `, [UNREVIEWED_WORKS]);
    expect(base[0].n).toBe(UNREVIEWED_WORKS.length);

    /* Derived views inherit the gate: every facet/catalog count matches public works. */
    const consistency = await rows(`
      select
        (select count(*)::int from public.comic_public_works) as works,
        (select count(*)::int from public.comic_public_catalog) as catalog,
        (select coalesce(sum(work_count), 0)::int from public.comic_public_kind_counts) as kind_sum,
        (select count(*)::int from public.comic_public_chapters) as chapters
    `);
    expect(consistency[0]).toEqual({ works: 7, catalog: 7, kind_sum: 7, chapters: 2 });
  });

  it('anonymous and authenticated readers cannot see unapproved works or their chapters', async () => {
    for (const role of ['anon', 'authenticated']) {
      const result = await asRole(db, role, async () => {
        const works = await db.query(`
          select id from public.comic_public_works where id = any($1::uuid[])
        `, [UNREVIEWED_WORKS]);
        const chapters = await db.query(`select work_id from public.comic_public_chapters`);
        return { works: works.rows, chapters: chapters.rows };
      });
      expect(result.works, role).toEqual([]);
      expect(result.chapters.map((row: any) => row.work_id), role).toEqual(
        expect.arrayContaining([VIEWS.chapter, VIEWS.flip]),
      );
      expect(result.chapters, role).toHaveLength(2);
    }
  });

  it('revoking the metadata approval hides the work and its chapters immediately', async () => {
    try {
      await db.exec(`
        update public.comic_works set metadata_review_status = 'needs_review'
        where id = '${VIEWS.flip}';
      `);
      const after = await rows(`
        select
          (select count(*)::int from public.comic_public_works) as works,
          (select count(*)::int from public.comic_public_catalog) as catalog,
          (select count(*)::int from public.comic_public_chapters) as chapters,
          (select count(*)::int from public.comic_public_works where id = '${VIEWS.flip}') as flip_works,
          (select count(*)::int from public.comic_public_chapters where work_id = '${VIEWS.flip}') as flip_chapters
      `);
      expect(after[0]).toEqual({ works: 6, catalog: 6, chapters: 1, flip_works: 0, flip_chapters: 0 });

      const anon = await asRole(db, 'anon', async () => {
        const result = await db.query(`
          select
            (select count(*)::int from public.comic_public_works) as works,
            (select count(*)::int from public.comic_public_chapters) as chapters
        `);
        return result.rows[0];
      });
      expect(anon).toEqual({ works: 6, chapters: 1 });
    } finally {
      await db.exec(`
        update public.comic_works set metadata_review_status = 'approved'
        where id = '${VIEWS.flip}';
      `);
    }

    const restored = await rows(`
      select
        (select count(*)::int from public.comic_public_works) as works,
        (select count(*)::int from public.comic_public_chapters) as chapters
    `);
    expect(restored[0]).toEqual({ works: 7, chapters: 2 });
  });

  it('works and chapters definitions keep the metadata_review_status predicate', async () => {
    for (const view of ['comic_public_works', 'comic_public_chapters']) {
      const def = await viewDefinition(view);
      expect(def, view).toContain("metadata_review_status = 'approved'");
      expect(def, view).toContain("publication_status = 'approved'");
      expect(def, view).toContain("content_rating_status = 'verified_non_adult'");
      expect(def, view).toContain('is_adult = false');
    }
    const chapters = await viewDefinition('comic_public_chapters');
    expect(chapters).toContain("c.language = 'ru'");
    expect(chapters).toContain("permission = 'chapter_link'");
  });

  it('both recreated views keep definer semantics and the read-only client boundary', async () => {
    for (const view of ['comic_public_works', 'comic_public_chapters']) {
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
      });
    }
  });
});

describe('F1/F2 forward-repair safeguards', () => {
  it('F1 pre-flight rejects a missing view before touching any reloption', async () => {
    await db.exec(`alter view public.comic_public_catalog set (security_invoker = on);`);
    await db.exec(`alter view public.comic_public_adaptations rename to comic_public_adaptations_probe;`);
    let message: string | null = null;
    try {
      await applyFile(db, F1);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/comics adaptations contract pre-flight failed/i);
    expect(message).toContain('comic_public_adaptations');
    /* The guard ran before CREATE OR REPLACE VIEW: the original reloption is intact. */
    expect(await reloptions('comic_public_catalog')).toContain('security_invoker=on');

    await db.exec(`alter view public.comic_public_adaptations_probe rename to comic_public_adaptations;`);
    await applyFile(db, F1);
    expect(await reloptions('comic_public_catalog')).toContain('security_invoker=false');
    expect(await reloptions('comic_public_adaptations')).toContain('security_invoker=false');
  });

  it('F1 post-condition rolls back when a client role gains direct base-table access', async () => {
    await db.exec(`alter view public.comic_public_catalog set (security_invoker = on);`);
    await db.exec(`grant select on table public.comic_adaptations to anon;`);
    let message: string | null = null;
    try {
      await applyFile(db, F1);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/comics adaptations contract post-condition failed/i);
    expect(message).toContain('base table comic_adaptations: anon');
    /* Whole migration rolled back: the view definition/reloptions were not replaced. */
    expect(await reloptions('comic_public_catalog')).toContain('security_invoker=on');

    await db.exec(`revoke select on table public.comic_adaptations from anon;`);
    await applyFile(db, F1);
    expect(await reloptions('comic_public_catalog')).toContain('security_invoker=false');
  });

  it('F2 pre-flight rejects a missing view before touching any reloption', async () => {
    await db.exec(`alter view public.comic_public_chapters set (security_invoker = on);`);
    await db.exec(`alter view public.comic_public_works rename to comic_public_works_probe;`);
    let message: string | null = null;
    try {
      await applyFile(db, F2);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/comics metadata review gate pre-flight failed/i);
    expect(message).toContain('comic_public_works');
    expect(await reloptions('comic_public_chapters')).toContain('security_invoker=on');

    await db.exec(`alter view public.comic_public_works_probe rename to comic_public_works;`);
    await applyFile(db, F2);
    expect(await reloptions('comic_public_chapters')).toContain('security_invoker=false');
    expect(await reloptions('comic_public_works')).toContain('security_invoker=false');
  });

  it('F2 post-condition rolls back when a client role gains base-table write access', async () => {
    await db.exec(`alter view public.comic_public_works set (security_invoker = on);`);
    await db.exec(`grant insert on table public.comic_chapters to authenticated;`);
    let message: string | null = null;
    try {
      await applyFile(db, F2);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/comics metadata review gate post-condition failed/i);
    expect(message).toContain('base table comic_chapters: authenticated');
    expect(await reloptions('comic_public_works')).toContain('security_invoker=on');

    await db.exec(`revoke insert on table public.comic_chapters from authenticated;`);
    await applyFile(db, F2);
    expect(await reloptions('comic_public_works')).toContain('security_invoker=false');
  });

  it('re-applying F1 and F2 is idempotent and never reduces service_role', async () => {
    /* Simulate Supabase default privileges: service_role holds ALL on the views. */
    for (const view of [
      'comic_public_works',
      'comic_public_chapters',
      'comic_public_catalog',
      'comic_public_adaptations',
    ]) {
      await db.exec(`grant all on table public.${view} to service_role;`);
    }

    await applyFile(db, F1);
    await applyFile(db, F2);
    await applyFile(db, F1);
    await applyFile(db, F2);

    for (const view of [
      'comic_public_works',
      'comic_public_chapters',
      'comic_public_catalog',
      'comic_public_adaptations',
    ]) {
      const options = await reloptions(view);
      expect(options, view).toContain('security_invoker=false');
      expect(options, view).toContain('security_barrier=true');

      const p = await privileges(view);
      expect(p, view).toMatchObject({
        anon_select: true,
        anon_insert: false,
        auth_select: true,
        auth_insert: false,
        public_select: false,
        service_select: true,
        /* service_role is not treated as SELECT-only: write privileges stay. */
        service_insert: true,
        service_update: true,
        service_delete: true,
      });
    }

    const counts = await rows(`
      select
        (select count(*)::int from public.comic_public_works) as works,
        (select count(*)::int from public.comic_public_adaptations) as adaptations,
        (select count(*)::int from public.comic_public_chapters) as chapters
    `);
    expect(counts[0]).toEqual({ works: 7, adaptations: 2, chapters: 2 });
  });
});
