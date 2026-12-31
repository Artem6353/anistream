
create schema if not exists discovery;

revoke all on schema discovery from public, anon, authenticated;
grant usage on schema discovery to service_role;

create table if not exists discovery.franchises (
  id uuid primary key default gen_random_uuid(),
  media_family text not null check (media_family in ('anime','comic','novel')),
  canonical_key text not null unique check (char_length(canonical_key) between 3 and 300),
  title_primary text not null check (char_length(btrim(title_primary)) between 1 and 500),
  title_original text,
  title_ru text,
  title_en text,
  country_code char(2),
  series_status text not null default 'unknown'
    check (series_status in ('announced','ongoing','completed','hiatus','cancelled','unknown')),
  inventory_status text not null default 'not_started'
    check (inventory_status in ('not_started','in_progress','partial','confirmed_complete','ongoing','blocked','unknown')),
  expected_parts_count integer check (expected_parts_count is null or expected_parts_count >= 0),
  discovered_parts_count integer not null default 0 check (discovered_parts_count >= 0),
  last_inventory_at timestamptz,
  next_check_at timestamptz,
  inventory_summary text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists discovery.works (
  id uuid primary key default gen_random_uuid(),
  franchise_id uuid references discovery.franchises(id) on delete set null,
  canonical_key text not null unique check (char_length(canonical_key) between 3 and 400),
  media_type text not null check (media_type in (
    'anime','manga','manhwa','manhua','webtoon','comic','novel','light_novel','web_novel','other'
  )),
  part_kind text not null default 'main'
    check (part_kind in (
      'main','season','film','ova','ona','special','sequel','prequel','spin_off',
      'side_story','manga_series','manhwa_series','manhua_series','webtoon_series',
      'novel_series','light_novel_series','volume','other'
    )),
  part_order numeric,
  part_label text,
  title_primary text not null check (char_length(btrim(title_primary)) between 1 and 500),
  title_original text,
  title_ru text,
  title_en text,
  release_status text not null default 'unknown'
    check (release_status in ('announced','releasing','completed','hiatus','cancelled','unknown')),
  metadata_status text not null default 'pending'
    check (metadata_status in ('pending','verified','needs_review','rejected','duplicate')),
  publication_review_status text not null default 'pending_review'
    check (publication_review_status in ('pending_review','approved','rejected','not_applicable')),
  source_key text not null default 'unknown',
  source_url text,
  confidence numeric check (confidence is null or confidence between 0 and 1),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists discovery_works_franchise_idx
  on discovery.works(franchise_id, part_order nulls last, created_at);
create index if not exists discovery_works_media_status_idx
  on discovery.works(media_type, release_status, metadata_status);

create table if not exists discovery.work_relations (
  id uuid primary key default gen_random_uuid(),
  from_work_id uuid not null references discovery.works(id) on delete cascade,
  to_work_id uuid not null references discovery.works(id) on delete cascade,
  relation_type text not null check (relation_type in (
    'sequel','prequel','parent','side_story','spin_off','adaptation','alternate_version',
    'same_franchise','source_material','other'
  )),
  source_key text not null default 'unknown',
  source_url text,
  confidence numeric check (confidence is null or confidence between 0 and 1),
  verification_status text not null default 'candidate'
    check (verification_status in ('candidate','verified','rejected')),
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (from_work_id <> to_work_id),
  unique (from_work_id, to_work_id, relation_type, source_key)
);

create index if not exists discovery_work_relations_to_idx
  on discovery.work_relations(to_work_id, relation_type);

create table if not exists discovery.installments (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references discovery.works(id) on delete cascade,
  unit_kind text not null check (unit_kind in ('episode','chapter','volume','part','other')),
  unit_number numeric,
  unit_number_text text not null check (char_length(btrim(unit_number_text)) between 1 and 80),
  title text,
  language_code text not null check (language_code ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  availability_status text not null default 'unknown'
    check (availability_status in ('announced','available','partial','not_found','official_external','removed','unknown')),
  source_key text not null default 'unknown',
  source_url text,
  source_published_at date,
  rights_status text not null default 'pending_review'
    check (rights_status in ('unknown','pending_review','approved','rejected','expired')),
  reader_eligible boolean not null default false,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (work_id, unit_kind, unit_number_text, language_code, source_key)
);

create index if not exists discovery_installments_work_lang_idx
  on discovery.installments(work_id, language_code, unit_kind, unit_number nulls last);

create table if not exists discovery.external_ids (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references discovery.works(id) on delete cascade,
  source_key text not null,
  external_id text not null,
  source_url text,
  is_primary boolean not null default false,
  first_seen_at timestamptz not null default now(),
  last_verified_at timestamptz,
  unique (source_key, external_id)
);

create table if not exists discovery.sources (
  source_key text primary key check (source_key ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  display_name text not null,
  base_url text,
  source_kind text not null default 'website'
    check (source_kind in ('official_publisher','official_catalog','metadata_api','aggregator','search_engine','other')),
  terms_review_status text not null default 'unknown'
    check (terms_review_status in ('unknown','pending_review','approved','rejected','expired')),
  metadata_allowed boolean not null default false,
  language_availability_allowed boolean not null default false,
  direct_api_allowed boolean not null default false,
  robots_checked_at timestamptz,
  terms_checked_at timestamptz,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists discovery.observations (
  id bigserial primary key,
  entity_type text not null check (entity_type in ('franchise','work','installment','relation')),
  entity_id uuid not null,
  source_key text not null,
  source_item_key text not null,
  source_url text,
  payload_hash text not null,
  observed_payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(observed_payload) = 'object' and pg_column_size(observed_payload) <= 32768),
  observed_at timestamptz not null default now(),
  unique (entity_type, source_key, source_item_key, payload_hash)
);

create index if not exists discovery_observations_entity_idx
  on discovery.observations(entity_type, entity_id, observed_at desc);

create table if not exists discovery.search_state (
  id uuid primary key default gen_random_uuid(),
  scope_type text not null check (scope_type in ('franchise','work','global')),
  scope_id uuid,
  source_key text not null,
  coverage_status text not null default 'not_started'
    check (coverage_status in ('not_started','partial','exhaustive','no_results','blocked','rate_limited')),
  cursor jsonb not null default '{}'::jsonb check (jsonb_typeof(cursor) = 'object'),
  attempts integer not null default 0 check (attempts >= 0),
  last_checked_at timestamptz,
  next_check_at timestamptz,
  last_error text,
  next_action text,
  updated_at timestamptz not null default now(),
  check ((scope_type = 'global' and scope_id is null) or (scope_type <> 'global' and scope_id is not null))
);

create unique index if not exists discovery_search_state_scope_source_idx
  on discovery.search_state(scope_type, coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid), source_key);

create table if not exists discovery.runs (
  id uuid primary key default gen_random_uuid(),
  domain text not null check (domain in ('anime','comics','novels','all')),
  status text not null default 'running'
    check (status in ('running','completed','partial','failed','interrupted')),
  resumed_from uuid references discovery.runs(id) on delete set null,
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
  checkpoint jsonb not null default '{}'::jsonb check (jsonb_typeof(checkpoint) = 'object'),
  error_summary text
);

create index if not exists discovery_runs_started_idx on discovery.runs(started_at desc);

alter table discovery.franchises enable row level security;
alter table discovery.works enable row level security;
alter table discovery.work_relations enable row level security;
alter table discovery.installments enable row level security;
alter table discovery.external_ids enable row level security;
alter table discovery.sources enable row level security;
alter table discovery.observations enable row level security;
alter table discovery.search_state enable row level security;
alter table discovery.runs enable row level security;

create policy discovery_franchises_service_all on discovery.franchises
  for all to service_role using (true) with check (true);
create policy discovery_works_service_all on discovery.works
  for all to service_role using (true) with check (true);
create policy discovery_work_relations_service_all on discovery.work_relations
  for all to service_role using (true) with check (true);
create policy discovery_installments_service_all on discovery.installments
  for all to service_role using (true) with check (true);
create policy discovery_external_ids_service_all on discovery.external_ids
  for all to service_role using (true) with check (true);
create policy discovery_sources_service_all on discovery.sources
  for all to service_role using (true) with check (true);
create policy discovery_observations_service_all on discovery.observations
  for all to service_role using (true) with check (true);
create policy discovery_search_state_service_all on discovery.search_state
  for all to service_role using (true) with check (true);
create policy discovery_runs_service_all on discovery.runs
  for all to service_role using (true) with check (true);

grant all on all tables in schema discovery to service_role;
grant usage, select on all sequences in schema discovery to service_role;
alter default privileges in schema discovery grant all on tables to service_role;
alter default privileges in schema discovery grant usage, select on sequences to service_role;
