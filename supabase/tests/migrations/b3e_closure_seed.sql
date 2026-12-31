-- Shared synthetic fixtures for the B3-E closure harness (real PostgreSQL via
-- PGlite). Every row is fictional and local-only: nothing here is production data.
--
-- Produces:
--   * one publicly readable comic work (approved metadata right, verified RU title)
--     with a public chapter link and a non-public work for negative cases;
--   * one comic_adaptations row so tests can prove moderation never writes it.
-- Written without an explicit BEGIN/COMMIT: PGlite's exec() already wraps a
-- script in one transaction, and a nested COMMIT inside a DO block's exception
-- handler would end it early (docs/comics/B3E_CLOSURE_REPORT.md#pglite-notes).

insert into public.comic_works (id, internal_key, slug, title_ru, title_ru_status,
  kind, content_rating_status, content_rating_source, content_rating_checked_at,
  publication_status, metadata_review_status, published_at, origin_source_name)
values
  ('c10e0000-0000-4000-8000-000000000001', 'comic:test:b3e-closure-public',
   'b3e-closure-public', 'Закрытый мир', 'source_verified', 'manga', 'verified_non_adult',
   'manual', now(), 'approved', 'approved', now(), 'aninova'),
  ('c10e0000-0000-4000-8000-000000000002', 'comic:test:b3e-closure-draft',
   'b3e-closure-draft', 'Черновой мир', 'source_verified', 'manhwa', 'verified_non_adult',
   'manual', now(), 'draft', 'pending', null, 'aninova')
on conflict (id) do nothing;

insert into public.comic_reading_sources (id, work_id, source_name, reading_mode,
  language, source_url, attribution_text, terms_url, terms_review_status,
  terms_checked_at, terms_reviewed_by, is_active)
values
  ('c10e0000-0000-4000-8000-000000000101', 'c10e0000-0000-4000-8000-000000000001',
   'Closure External', 'external_link', 'ru', 'https://example.test/closure-landing',
   'Источник: Closure External', 'https://example.test/terms', 'approved', now(),
   'closure-reviewer', true)
on conflict (id) do nothing;

insert into public.comic_chapters (id, work_id, reading_source_id, chapter_number,
  chapter_number_text, chapter_kind, language, page_count, availability, source_url)
values
  ('c10e0000-0000-4000-8000-000000000201', 'c10e0000-0000-4000-8000-000000000001',
   'c10e0000-0000-4000-8000-000000000101', 1, '1', 'regular', 'ru', 18, 'public',
   'https://example.test/closure/chapters/1')
on conflict (id) do nothing;

-- Rights rows below are wholly synthetic test fixtures. The finite dates and RU
-- territory exercise the current fail-closed public-view contract; they do not
-- represent evidence or authorization for any real work.
insert into public.comic_rights (work_id, reading_source_id, permission, status,
  valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at,
  territories, chapters_all, language, rights_holder, legal_basis)
values
  ('c10e0000-0000-4000-8000-000000000001', null, 'metadata', 'approved',
   current_date - 30, current_date + 365, 'https://example.test/rights/metadata', 'closure-reviewer', now(),
   array['RU']::text[], true, 'ru', 'Synthetic B3 closure fixture', 'Synthetic test data; no real rights'),
  ('c10e0000-0000-4000-8000-000000000001', 'c10e0000-0000-4000-8000-000000000101',
   'chapter_link', 'approved', current_date - 30, current_date + 365,
   'https://example.test/rights/chapter-link', 'closure-reviewer', now(),
   array['RU']::text[], true, 'ru', 'Synthetic B3 closure fixture', 'Synthetic test data; no real rights');

insert into public.comic_adaptations (id, anime_id, comic_work_id, raw_relation_type,
  direction, confidence_level, basis, is_primary, source_name, source_url,
  verification_status)
values
  ('c10e0000-0000-4000-8000-000000000301', 1, 'c10e0000-0000-4000-8000-000000000001',
   'ADAPTATION', 'comic_is_source', 'confirmed', 'anilist-relation', true, 'anilist',
   'https://anilist.co/manga/30001', 'source_verified')
on conflict (id) do nothing;
