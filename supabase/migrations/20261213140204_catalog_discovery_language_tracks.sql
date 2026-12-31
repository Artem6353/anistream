
create table if not exists discovery.language_tracks (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references discovery.works(id) on delete cascade,
  language_code text not null check (language_code ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  availability_status text not null default 'unknown'
    check (availability_status in ('available','partial','ongoing','not_found','official_external','unknown','blocked')),
  known_installments_count integer check (known_installments_count is null or known_installments_count >= 0),
  expected_installments_count integer check (expected_installments_count is null or expected_installments_count >= 0),
  source_key text not null default 'unknown',
  source_url text,
  last_checked_at timestamptz,
  next_check_at timestamptz,
  notes text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (work_id, language_code, source_key)
);

create index if not exists discovery_language_tracks_work_language_idx
  on discovery.language_tracks(work_id, language_code, availability_status);

alter table discovery.language_tracks enable row level security;
create policy discovery_language_tracks_service_all on discovery.language_tracks
  for all to service_role using (true) with check (true);
grant all on discovery.language_tracks to service_role;
