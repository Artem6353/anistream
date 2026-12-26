#!/usr/bin/env node
/**
 * Independent security audit of the Comics public views.
 *
 * Evidence level: real PostgreSQL (PGlite) with the same public-view SQL as the
 * migrations. It checks the effective grants and predicates, not only the text.
 * No production access, no service key, no writes to a real database.
 */
import { createHarness, applyFile, asRole } from './lib/pglite-harness.mjs';

const failures = [];
const warnings = [];
const evidence = {};

function fail(message) { failures.push(message); }

async function query(db, sql, params = []) {
  return (await db.query(sql, params)).rows;
}

async function countAs(db, role, sql) {
  return asRole(db, role, async () => (await db.query('select count(*)::int as n from (' + sql + ') q')).rows[0].n);
}

async function main() {
  const db = await createHarness();
  try {
    await applyFile(db, 'supabase/tests/migrations/b3e_closure_seed.sql');

    const publicViews = [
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

    evidence.grants = (await query(db, `
      select c.relname,
        has_table_privilege('anon', c.oid, 'SELECT') as anon_select,
        has_table_privilege('anon', c.oid, 'INSERT,UPDATE,DELETE') as anon_write,
        has_table_privilege('authenticated', c.oid, 'SELECT') as authenticated_select,
        has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE') as authenticated_write,
        has_table_privilege('public', c.oid, 'SELECT') as public_select,
        has_table_privilege('service_role', c.oid, 'SELECT') as service_select,
        c.reloptions
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = any($1::text[])
      order by c.relname
    `, [publicViews]));

    for (const row of evidence.grants) {
      if (!row.anon_select) fail(row.relname + ': anon has no SELECT');
      if (!row.authenticated_select) fail(row.relname + ': authenticated has no SELECT');
      if (row.public_select) fail(row.relname + ': PUBLIC has SELECT (grant leak)');
      if (row.anon_write) fail(row.relname + ': anon has write privileges');
      if (row.authenticated_write) fail(row.relname + ': authenticated has write privileges');
      if (!row.service_select) fail(row.relname + ': service_role has no SELECT');
      // F3: a drift back to security_invoker=on makes the view run as the caller
      // and breaks public reads (42501 on base tables), so it is a failure, not a warning.
      if (!row.reloptions?.includes('security_invoker=false')) {
        fail(row.relname + ': security_invoker is not false (expected for these public projections)');
      }
      if (!row.reloptions?.includes('security_barrier=true')) {
        fail(row.relname + ': security_barrier is not true');
      }
    }

    evidence.adminGrant = (await query(db, `
      select has_table_privilege('anon', 'public.comic_announcement_admin_queue', 'SELECT') as anon_select,
             has_table_privilege('authenticated', 'public.comic_announcement_admin_queue', 'SELECT') as authenticated_select,
             has_table_privilege('service_role', 'public.comic_announcement_admin_queue', 'SELECT') as service_select
    `))[0];
    if (evidence.adminGrant.anon_select) fail('admin queue: anon can SELECT');
    if (evidence.adminGrant.authenticated_select) fail('admin queue: authenticated can SELECT');
    if (!evidence.adminGrant.service_select) fail('admin queue: service_role cannot SELECT');

    evidence.anonAdminDenied = await asRole(db, 'anon', async () => {
      try {
        await db.query('select count(*) from public.comic_announcement_admin_queue');
        return false;
      } catch {
        return true;
      }
    });
    if (!evidence.anonAdminDenied) fail('admin queue: anon query did not fail');

    // A draft work with a fully-formed public-looking chapter/right must still
    // be invisible: the work gate, not the chapter link, is the boundary.
    await db.exec(`
      insert into public.comic_reading_sources
        (id, work_id, source_name, reading_mode, language, source_url, attribution_text,
         terms_url, terms_review_status, terms_checked_at, terms_reviewed_by, is_active)
      values
        ('c10e0000-0000-4000-8000-000000000102',
         'c10e0000-0000-4000-8000-000000000002',
         'Draft External', 'external_link', 'ru', 'https://example.test/draft-landing',
         'Источник: Draft External', 'https://example.test/draft-terms', 'approved', now(),
         'closure-reviewer', true);
      insert into public.comic_chapters
        (id, work_id, reading_source_id, chapter_number, chapter_number_text, chapter_kind,
         language, page_count, availability, source_url)
      values
        ('c10e0000-0000-4000-8000-000000000202',
         'c10e0000-0000-4000-8000-000000000002',
         'c10e0000-0000-4000-8000-000000000102', 1, '1', 'regular', 'ru', 10, 'public',
         'https://example.test/draft-chapter');
      insert into public.comic_rights
        (work_id, reading_source_id, permission, status, valid_from, evidence_ref, reviewed_by, reviewed_at)
      values
        ('c10e0000-0000-4000-8000-000000000002', null, 'metadata', 'approved',
         current_date - 10, 'https://example.test/draft-metadata', 'closure-reviewer', now()),
        ('c10e0000-0000-4000-8000-000000000002',
         'c10e0000-0000-4000-8000-000000000102', 'chapter_link', 'approved',
         current_date - 10, 'https://example.test/draft-link', 'closure-reviewer', now());
    `);
    evidence.draftVisibleChapters = await countAs(db, 'anon', 'select 1 from public.comic_public_chapters');
    evidence.draftKindFacet = await query(db, `
      select kind, work_count from public.comic_public_kind_counts where kind = 'manhwa'
    `);
    if (evidence.draftVisibleChapters !== 1) {
      fail('draft work leaked into comic_public_chapters: anon rows=' + evidence.draftVisibleChapters + ' (expected 1 public seed)');
    }
    if (evidence.draftKindFacet.length > 0) {
      fail('draft work leaked into comic_public_kind_counts: ' + JSON.stringify(evidence.draftKindFacet));
    }

    // Hidden anime titles: adaptation rows only expose anime_id, but a hidden
    // title should not be advertised through a public relation either.
    await db.exec(`
      update public.titles set anilist_id = id where id = 1;
      update public.comic_adaptations
      set is_public = true,
          verification_status = 'source_verified',
          direction = 'comic_is_source',
          confidence_level = 'confirmed'
      where id = 'c10e0000-0000-4000-8000-000000000301';
    `);
    evidence.hiddenTitleAdaptationsBefore = await countAs(db, 'anon', 'select 1 from public.comic_public_adaptations where anime_id = 1');
    await db.exec(`update public.titles set hidden = true where id = 1;`);
    evidence.hiddenTitleAdaptationsAfter = await countAs(db, 'anon', 'select 1 from public.comic_public_adaptations where anime_id = 1');
    evidence.hiddenTitleCatalogRole = await asRole(db, 'anon', async () => (
      await db.query(`
        select role, source_anime_count from public.comic_public_catalog
        where slug = 'b3e-closure-public'
      `)
    ).rows);
    if (evidence.hiddenTitleAdaptationsBefore !== 1) {
      fail('public adaptation fixture was not visible before hiding the anime');
    }
    if (evidence.hiddenTitleAdaptationsAfter !== 0) {
      fail('hidden anime title is still exposed by comic_public_adaptations');
    }
    const hiddenRole = evidence.hiddenTitleCatalogRole[0];
    if (!hiddenRole || hiddenRole.role === 'source' || hiddenRole.source_anime_count !== 0) {
      fail('hidden anime title still drives the catalog role/source count: ' + JSON.stringify(hiddenRole));
    }

    // Scheduled chapters are a separate gate: availability=public is treated as
    // an editorial decision, so report whether a future timestamp is filtered.
    await db.exec(`
      insert into public.comic_chapters
        (id, work_id, reading_source_id, chapter_number, chapter_number_text, chapter_kind,
         language, page_count, availability, source_url, published_at, date_precision)
      values
        ('c10e0000-0000-4000-8000-000000000203',
         'c10e0000-0000-4000-8000-000000000001',
         'c10e0000-0000-4000-8000-000000000101', 2, '2', 'regular', 'ru', 8, 'public',
         'https://example.test/closure/chapters/2', current_date + 30, 'day');
    `);
    evidence.futureChapterVisible = await countAs(db, 'anon',
      "select 1 from public.comic_public_chapters where id = 'c10e0000-0000-4000-8000-000000000203'");
    if (evidence.futureChapterVisible !== 0) {
      fail('future-dated chapter with availability=public is visible before published_at');
    }

    // Base-table grants: the views must be the only public read path.
    evidence.baseGrants = (await query(db, `
      select c.relname,
        has_table_privilege('anon', c.oid, 'SELECT') as anon_select,
        has_table_privilege('authenticated', c.oid, 'SELECT') as authenticated_select
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relkind = 'r'
        and c.relname in ('comic_works', 'comic_chapters', 'comic_adaptations',
                          'comic_rights', 'comic_reading_sources', 'comic_aliases')
      order by c.relname
    `));
    for (const row of evidence.baseGrants) {
      if (row.anon_select || row.authenticated_select) {
        fail(row.relname + ': client role has direct base-table SELECT');
      }
    }

    evidence.columnLeaks = (await query(db, `
      select table_name, column_name
      from information_schema.columns
      where table_schema = 'public'
        and table_name in ('comic_public_works', 'comic_public_chapters', 'comic_public_catalog')
        and column_name in ('internal_key', 'origin_source_name', 'content_rating_source',
                            'rights', 'evidence_ref', 'reviewed_by', 'raw_payload')
      order by table_name, column_name
    `));
    if (evidence.columnLeaks.length > 0) {
      fail('service columns exposed by public view: ' + JSON.stringify(evidence.columnLeaks));
    }

    evidence.facetConsistency = (await query(db, `
      select
        (select count(*)::int from public.comic_public_works) as works,
        (select coalesce(sum(work_count), 0)::int from public.comic_public_kind_counts) as kind_sum,
        (select count(*)::int from public.comic_public_catalog) as catalog
    `))[0];
    if (evidence.facetConsistency.works !== evidence.facetConsistency.kind_sum) {
      fail('kind facet sum differs from public works: ' + JSON.stringify(evidence.facetConsistency));
    }
    if (evidence.facetConsistency.works !== evidence.facetConsistency.catalog) {
      fail('catalog and works row counts differ: ' + JSON.stringify(evidence.facetConsistency));
    }

    console.log(JSON.stringify(evidence, null, 2));
    for (const warning of warnings) console.log('WARN ' + warning);
    for (const failure of failures) console.error('FAIL ' + failure);
    if (failures.length > 0) {
      console.error('COMICS_VIEW_AUDIT FAILED');
      process.exitCode = 1;
    } else {
      console.log('COMICS_VIEW_AUDIT OK' + (warnings.length > 0 ? ' (with warnings)' : ''));
    }
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  for (const failure of failures) console.error('FAIL ' + failure);
  console.error('COMICS_VIEW_AUDIT_ERROR:', error);
  console.error('COMICS_VIEW_AUDIT FAILED');
  process.exitCode = 1;
});
