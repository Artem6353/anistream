-- ===========================================================================
-- Discovery staging baseline — forward migration.
--
-- Creates the `discovery` schema and its 10 tables, indexes, constraints,
-- and RLS policies as they exist on AniNova staging (observed 2026-12-30).
-- This migration reconstructs the out-of-band baseline so that a clean local
-- reset or CI run can include Discovery without manual schema creation.
--
-- Source: read-only introspection of staging project lbuqkcwlvqfyfzwgokdu.
-- Does NOT alter existing tables (IF NOT EXISTS). Does NOT seed data.
-- Does NOT change the discovery RPC Architecture B migration (20261230010000).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 0. Schema
-- ---------------------------------------------------------------------------
create schema if not exists discovery;

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------

-- 1.1 franchises
create table if not exists discovery.franchises (
  id uuid primary key default gen_random_uuid(),
  media_family text not null check (media_family = any (array['anime'::text, 'comic'::text, 'novel'::text])),
  canonical_key text not null unique check (char_length(canonical_key) >= 3 and char_length(canonical_key) <= 300),
  title_primary text not null check (char_length(btrim(title_primary)) >= 1 and char_length(btrim(title_primary)) <= 500),
  title_original text,
  title_ru text,
  title_en text,
  country_code char(2),
  series_status text not null default 'unknown' check (series_status = any (array['announced'::text, 'ongoing'::text, 'completed'::text, 'hiatus'::text, 'cancelled'::text, 'unknown'::text])),
  inventory_status text not null default 'not_started' check (inventory_status = any (array['not_started'::text, 'in_progress'::text, 'partial'::text, 'confirmed_complete'::text, 'ongoing'::text, 'blocked'::text, 'unknown'::text])),
  expected_parts_count integer check (expected_parts_count is null or expected_parts_count >= 0),
  discovered_parts_count integer not null default 0 check (discovered_parts_count >= 0),
  last_inventory_at timestamptz,
  next_check_at timestamptz,
  inventory_summary text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'::text),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 1.2 works
create table if not exists discovery.works (
  id uuid primary key default gen_random_uuid(),
  franchise_id uuid references discovery.franchises (id) on delete set null,
  canonical_key text not null unique check (char_length(canonical_key) >= 3 and char_length(canonical_key) <= 400),
  media_type text not null check (media_type = any (array['anime'::text, 'manga'::text, 'manhwa'::text, 'manhua'::text, 'webtoon'::text, 'comic'::text, 'novel'::text, 'light_novel'::text, 'web_novel'::text, 'other'::text])),
  part_kind text not null default 'main' check (part_kind = any (array['main'::text, 'season'::text, 'film'::text, 'ova'::text, 'ona'::text, 'special'::text, 'sequel'::text, 'prequel'::text, 'spin_off'::text, 'side_story'::text, 'manga_series'::text, 'manhwa_series'::text, 'manhua_series'::text, 'webtoon_series'::text, 'novel_series'::text, 'light_novel_series'::text, 'volume'::text, 'other'::text])),
  part_order numeric,
  part_label text,
  title_primary text not null check (char_length(btrim(title_primary)) >= 1 and char_length(btrim(title_primary)) <= 500),
  title_original text,
  title_ru text,
  title_en text,
  release_status text not null default 'unknown' check (release_status = any (array['announced'::text, 'releasing'::text, 'completed'::text, 'hiatus'::text, 'cancelled'::text, 'unknown'::text])),
  metadata_status text not null default 'pending' check (metadata_status = any (array['pending'::text, 'verified'::text, 'needs_review'::text, 'rejected'::text, 'duplicate'::text])),
  publication_review_status text not null default 'pending_review' check (publication_review_status = any (array['pending_review'::text, 'approved'::text, 'rejected'::text, 'not_applicable'::text])),
  source_key text not null default 'unknown',
  source_url text,
  confidence numeric check (confidence is null or (confidence >= 0::numeric and confidence <= 1::numeric)),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'::text),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 1.3 work_relations
create table if not exists discovery.work_relations (
  id uuid primary key default gen_random_uuid(),
  from_work_id uuid not null references discovery.works (id) on delete cascade,
  to_work_id uuid not null references discovery.works (id) on delete cascade,
  relation_type text not null check (relation_type = any (array['sequel'::text, 'prequel'::text, 'parent'::text, 'side_story'::text, 'spin_off'::text, 'adaptation'::text, 'alternate_version'::text, 'same_franchise'::text, 'source_material'::text, 'other'::text])),
  source_key text not null default 'unknown',
  source_url text,
  confidence numeric check (confidence is null or (confidence >= 0::numeric and confidence <= 1::numeric)),
  verification_status text not null default 'candidate' check (verification_status = any (array['candidate'::text, 'verified'::text, 'rejected'::text])),
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (from_work_id <> to_work_id)
);

-- 1.4 installments
create table if not exists discovery.installments (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references discovery.works (id) on delete cascade,
  unit_kind text not null check (unit_kind = any (array['episode'::text, 'chapter'::text, 'volume'::text, 'part'::text, 'other'::text])),
  unit_number numeric,
  unit_number_text text not null check (char_length(btrim(unit_number_text)) >= 1 and char_length(btrim(unit_number_text)) <= 80),
  title text,
  language_code text not null check (language_code ~ '^[a-z]{2,3}(-[A-Z]{2})?$'::text),
  availability_status text not null default 'unknown' check (availability_status = any (array['announced'::text, 'available'::text, 'partial'::text, 'not_found'::text, 'official_external'::text, 'removed'::text, 'unknown'::text])),
  source_key text not null default 'unknown',
  source_url text,
  source_published_at date,
  rights_status text not null default 'pending_review' check (rights_status = any (array['unknown'::text, 'pending_review'::text, 'approved'::text, 'rejected'::text, 'expired'::text])),
  reader_eligible boolean not null default false,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'::text),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 1.5 external_ids
create table if not exists discovery.external_ids (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references discovery.works (id) on delete cascade,
  source_key text not null,
  external_id text not null,
  source_url text,
  is_primary boolean not null default false,
  first_seen_at timestamptz not null default now(),
  last_verified_at timestamptz
);

-- 1.6 language_tracks
create table if not exists discovery.language_tracks (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references discovery.works (id) on delete cascade,
  language_code text not null check (language_code ~ '^[a-z]{2,3}(-[A-Z]{2})?$'::text),
  availability_status text not null default 'unknown' check (availability_status = any (array['available'::text, 'partial'::text, 'ongoing'::text, 'not_found'::text, 'official_external'::text, 'unknown'::text, 'blocked'::text])),
  known_installments_count integer check (known_installments_count is null or known_installments_count >= 0),
  expected_installments_count integer check (expected_installments_count is null or expected_installments_count >= 0),
  source_key text not null default 'unknown',
  source_url text,
  last_checked_at timestamptz,
  next_check_at timestamptz,
  notes text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'::text),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 1.7 sources
create table if not exists discovery.sources (
  source_key text primary key check (source_key ~ '^[a-z0-9][a-z0-9_-]{1,63}$'::text),
  display_name text not null,
  base_url text,
  source_kind text not null default 'website' check (source_kind = any (array['official_publisher'::text, 'official_catalog'::text, 'metadata_api'::text, 'aggregator'::text, 'search_engine'::text, 'other'::text])),
  terms_review_status text not null default 'unknown' check (terms_review_status = any (array['unknown'::text, 'pending_review'::text, 'approved'::text, 'rejected'::text, 'expired'::text])),
  metadata_allowed boolean not null default false,
  language_availability_allowed boolean not null default false,
  direct_api_allowed boolean not null default false,
  robots_checked_at timestamptz,
  terms_checked_at timestamptz,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 1.8 observations
create table if not exists discovery.observations (
  id bigint primary key generated always as identity,
  entity_type text not null check (entity_type = any (array['franchise'::text, 'work'::text, 'installment'::text, 'relation'::text])),
  entity_id uuid not null,
  source_key text not null,
  source_item_key text not null,
  source_url text,
  payload_hash text not null,
  observed_payload jsonb not null default '{}'::jsonb check (jsonb_typeof(observed_payload) = 'object'::text and pg_column_size(observed_payload) <= 32768),
  observed_at timestamptz not null default now()
);

-- 1.9 search_state
create table if not exists discovery.search_state (
  id uuid primary key default gen_random_uuid(),
  scope_type text not null check (scope_type = any (array['franchise'::text, 'work'::text, 'global'::text])),
  scope_id uuid,
  source_key text not null,
  coverage_status text not null default 'not_started' check (coverage_status = any (array['not_started'::text, 'partial'::text, 'exhaustive'::text, 'no_results'::text, 'blocked'::text, 'rate_limited'::text])),
  cursor jsonb not null default '{}'::jsonb check (jsonb_typeof(cursor) = 'object'::text),
  attempts integer not null default 0 check (attempts >= 0),
  last_checked_at timestamptz,
  next_check_at timestamptz,
  last_error text,
  next_action text,
  updated_at timestamptz not null default now(),
  check (((scope_type = 'global'::text and scope_id is null) or (scope_type <> 'global'::text and scope_id is not null)))
);

-- 1.10 runs
create table if not exists discovery.runs (
  id uuid primary key default gen_random_uuid(),
  domain text not null check (domain = any (array['anime'::text, 'comics'::text, 'novels'::text, 'all'::text])),
  status text not null default 'running' check (status = any (array['running'::text, 'completed'::text, 'partial'::text, 'failed'::text, 'interrupted'::text])),
  resumed_from uuid references discovery.runs (id) on delete set null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  request_budget integer not null default 0 check (request_budget >= 0),
  requests_used integer not null default 0 check (requests_used >= 0),
  records_seen integer not null default 0 check (records_seen >= 0),
  franchises_created integer not null default 0 check (franchises_created >= 0),
  works_created integer not null default 0 check (works_created >= 0),
  installments_created integer not null default 0 check (installments_created >= 0),
  duplicates_skipped integer not null default 0 check (duplicates_skipped >= 0),
  sources_blocked integer not null default 0 check (sources_blocked >= 0),
  rate_limited integer not null default 0 check (rate_limited >= 0),
  checkpoint jsonb not null default '{}'::jsonb check (jsonb_typeof(checkpoint) = 'object'::text),
  error_summary text
);

-- ---------------------------------------------------------------------------
-- 2. Additional unique constraints (safe DO blocks for IF NOT EXISTS)
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'external_ids_source_key_external_id_key' and conrelid = 'discovery.external_ids'::regclass) then
    alter table discovery.external_ids add constraint external_ids_source_key_external_id_key unique (source_key, external_id);
  end if;
end
$$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'installments_work_id_unit_kind_unit_number_text_language_co_key' and conrelid = 'discovery.installments'::regclass) then
    alter table discovery.installments add constraint installments_work_id_unit_kind_unit_number_text_language_co_key unique (work_id, unit_kind, unit_number_text, language_code, source_key);
  end if;
end
$$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'language_tracks_work_id_language_code_source_key_key' and conrelid = 'discovery.language_tracks'::regclass) then
    alter table discovery.language_tracks add constraint language_tracks_work_id_language_code_source_key_key unique (work_id, language_code, source_key);
  end if;
end
$$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'observations_entity_type_source_key_source_item_key_payload_key' and conrelid = 'discovery.observations'::regclass) then
    alter table discovery.observations add constraint observations_entity_type_source_key_source_item_key_payload_key unique (entity_type, source_key, source_item_key, payload_hash);
  end if;
end
$$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'work_relations_from_work_id_to_work_id_relation_type_source_key' and conrelid = 'discovery.work_relations'::regclass) then
    alter table discovery.work_relations add constraint work_relations_from_work_id_to_work_id_relation_type_source_key unique (from_work_id, to_work_id, relation_type, source_key);
  end if;
end
$$;

-- Expression-based unique for search_state (COALESCE in index, not constraint)
do $$
begin
  if not exists (select 1 from pg_indexes where indexname = 'discovery_search_state_scope_source_idx' and schemaname = 'discovery') then
    create unique index discovery_search_state_scope_source_idx on discovery.search_state (scope_type, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid), source_key);
  end if;
end
$$;

-- ---------------------------------------------------------------------------
-- 3. Additional indexes
-- ---------------------------------------------------------------------------
create index if not exists discovery_installments_work_lang_idx on discovery.installments (work_id, language_code, unit_kind, unit_number);
create index if not exists discovery_language_tracks_work_language_idx on discovery.language_tracks (work_id, language_code, availability_status);
create index if not exists discovery_observations_entity_idx on discovery.observations (entity_type, entity_id, observed_at desc);
create index if not exists discovery_runs_started_idx on discovery.runs (started_at desc);
create index if not exists discovery_work_relations_to_idx on discovery.work_relations (to_work_id, relation_type);
create index if not exists discovery_works_franchise_idx on discovery.works (franchise_id, part_order, created_at);
create index if not exists discovery_works_media_status_idx on discovery.works (media_type, release_status, metadata_status);

-- ---------------------------------------------------------------------------
-- 4. RLS
-- ---------------------------------------------------------------------------
alter table discovery.franchises enable row level security;
alter table discovery.works enable row level security;
alter table discovery.work_relations enable row level security;
alter table discovery.installments enable row level security;
alter table discovery.external_ids enable row level security;
alter table discovery.language_tracks enable row level security;
alter table discovery.sources enable row level security;
alter table discovery.observations enable row level security;
alter table discovery.search_state enable row level security;
alter table discovery.runs enable row level security;

-- Service-role-only policies (deny by default for anon/authenticated)
do $$
declare
  t text;
  pol_name text;
begin
  for t in select unnest(array[
    'franchises','works','work_relations','installments','external_ids',
    'language_tracks','sources','observations','search_state','runs'
  ]) loop
    pol_name := 'discovery_' || t || '_service_all';
    if not exists (
      select 1 from pg_policies
      where schemaname = 'discovery' and tablename = t and policyname = pol_name
    ) then
      execute format(
        'create policy %I on discovery.%I for all to service_role using (true) with check (true)',
        pol_name, t
      );
    end if;
  end loop;
end
$$;

-- ===========================================================================
-- End of Discovery baseline migration.
-- ===========================================================================
