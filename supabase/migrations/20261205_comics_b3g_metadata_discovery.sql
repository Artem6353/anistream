-- B3-G metadata discovery: extend the immutable observation journal with
-- fields produced by the documented MangaDex metadata API. Additive only: no
-- table, policy, public view or existing observation is rewritten.
--
-- The journal remains append-only (B3-C.1). New field values are new rows; they
-- do not approve metadata, rights, a Russian title or an anime relation.
alter table public.comic_source_observations
  drop constraint if exists comic_source_observations_field_check;
alter table public.comic_source_observations
  add constraint comic_source_observations_field_check check (field_name in (
    'kind', 'publication_year', 'chapters', 'volumes', 'mal_id', 'shikimori_id',
    'title_ru', 'title_original', 'content_rating', 'adult_status',
    'native_title', 'publishing_status', 'description_ru', 'genres',
    'authors', 'artists', 'cover_url', 'external_url'
  ));
comment on constraint comic_source_observations_field_check
  on public.comic_source_observations is
  'B3-G metadata fields are source observations, not publication or rights evidence.';

-- Operational index for the candidate review queue. The partial uniqueness
-- index from B3-A already prevents duplicate open items; this index supports
-- the metadata import report without changing semantics.
create index if not exists comic_review_queue_source_metadata_idx
  on public.comic_review_queue (work_id, created_at desc)
  where item_type = 'work' and reason in ('missing_ru_title', 'manual', 'source_metadata_conflict', 'duplicate_alias');
