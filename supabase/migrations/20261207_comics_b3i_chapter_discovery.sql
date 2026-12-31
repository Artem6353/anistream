-- B3-I: Comics chapter release discovery & availability monitoring.
-- Additive only. Depends on 20261206_comics_b3h_metadata_moderation.sql.
--
-- The chapter candidate is NOT a public chapter record. comic_chapters stays the
-- single source of truth for anything a reader can see; a discovered release is an
-- internal observation with its own provenance, language qualification and review
-- state. Approving a candidate never creates rights, chapters, pages or readers.

-- ---------------------------------------------------------------------------
-- 1. chapter candidate state
-- ---------------------------------------------------------------------------
create table if not exists public.comic_chapter_candidates (
  id uuid primary key default gen_random_uuid(),
  source_name text not null,
  external_chapter_id text not null,
  work_id uuid references public.comic_works (id) on delete set null,
  external_work_id text,
  chapter_number numeric(10,3),
  chapter_number_text text not null,
  chapter_kind text not null default 'regular',
  volume_number numeric(6,2),
  volume_text text,
  title_ru text,
  -- Language of the chapter itself, never of the work.
  language text,
  language_source text not null default 'unknown',
  published_at date,
  date_precision text not null default 'unknown',
  published_at_raw text,
  official_url text,
  availability text not null default 'available',
  -- Provider-side publication state of the release itself.
  release_status text not null default 'unknown',
  -- Outcome of matching the release to a work.
  match_status text not null default 'pending',
  match_method text not null default 'none',
  review_status text not null default 'pending',
  review_reasons text[] not null default '{}'::text[],
  qualification text not null default 'pending',
  qualification_reason text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  source_updated_at timestamptz,
  last_checked_at timestamptz,
  review_note text,
  reviewed_at timestamptz,
  reviewed_by text,
  duplicate_of_candidate_id uuid references public.comic_chapter_candidates (id) on delete set null,
  request_key text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint comic_chapter_candidates_source_check check (source_name ~ '^[a-z][a-z0-9_]{1,31}$'),
  constraint comic_chapter_candidates_external_check check (char_length(external_chapter_id) between 1 and 200),
  constraint comic_chapter_candidates_external_work_check check (external_work_id is null or char_length(external_work_id) between 1 and 200),
  constraint comic_chapter_candidates_number_text_len check (char_length(chapter_number_text) between 1 and 32),
  constraint comic_chapter_candidates_number_kind_check check (
    (chapter_kind = 'regular' and chapter_number is not null and chapter_number > 0)
    or (chapter_kind <> 'regular' and chapter_number is null)
  ),
  constraint comic_chapter_candidates_kind_check check (chapter_kind in ('regular', 'bonus', 'special', 'extra', 'one_shot')),
  constraint comic_chapter_candidates_volume_check check (volume_number is null or volume_number > 0),
  constraint comic_chapter_candidates_title_len check (title_ru is null or char_length(title_ru) between 1 and 300),
  constraint comic_chapter_candidates_language_check check (language is null or language ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  constraint comic_chapter_candidates_language_source_check check (language_source in ('provider', 'admin', 'unknown')),
  constraint comic_chapter_candidates_date_check check (
    (published_at is null and date_precision = 'unknown')
    or (published_at is not null and date_precision in ('day', 'month', 'year'))
  ),
  constraint comic_chapter_candidates_url_check check (official_url is null or official_url ~ '^https://'),
  constraint comic_chapter_candidates_availability_check check (availability in ('available', 'unavailable', 'unknown')),
  constraint comic_chapter_candidates_release_status_check check (release_status in ('released', 'scheduled', 'delayed', 'cancelled', 'unknown')),
  constraint comic_chapter_candidates_match_status_check check (match_status in ('pending', 'matched', 'unknown_work', 'ambiguous')),
  constraint comic_chapter_candidates_match_method_check check (match_method in ('none', 'external_work_id', 'alias', 'admin_link', 'candidate_code')),
  constraint comic_chapter_candidates_review_status_check check (review_status in ('pending', 'approved', 'rejected', 'needs_review', 'duplicate')),
  constraint comic_chapter_candidates_qualification_check check (qualification in ('pending', 'qualified', 'foreign_language', 'unknown_language', 'incomplete')),
  constraint comic_chapter_candidates_qualification_reason_len check (qualification_reason is null or char_length(qualification_reason) <= 400),
  constraint comic_chapter_candidates_note_len check (review_note is null or char_length(review_note) <= 2000),
  constraint comic_chapter_candidates_reviewed_by_len check (reviewed_by is null or char_length(btrim(reviewed_by)) between 1 and 120),
  constraint comic_chapter_candidates_self_duplicate_check check (duplicate_of_candidate_id is null or duplicate_of_candidate_id <> id),
  constraint comic_chapter_candidates_approved_evidence_check check (
    review_status <> 'approved' or (reviewed_at is not null and reviewed_by is not null)
  ),
  constraint comic_chapter_candidates_import_unique unique (source_name, external_chapter_id)
);

-- Provenance columns written by the moderation contour and by the monitor.
create index if not exists comic_chapter_candidates_source_updated_idx
  on public.comic_chapter_candidates (source_name, source_updated_at desc);

create index if not exists comic_chapter_candidates_queue_idx
  on public.comic_chapter_candidates (review_status, last_seen_at desc);
create index if not exists comic_chapter_candidates_work_idx
  on public.comic_chapter_candidates (work_id, language);
create unique index if not exists comic_chapter_candidates_official_url_idx
  on public.comic_chapter_candidates (official_url)
  where official_url is not null;

drop trigger if exists comic_chapter_candidates_touch on public.comic_chapter_candidates;
create trigger comic_chapter_candidates_touch before update on public.comic_chapter_candidates
  for each row execute function public.comic_touch_updated_at();

comment on table public.comic_chapter_candidates is
  'B3-I discovered chapter releases awaiting moderation. Internal only: never a reader-visible chapter, never a rights grant.';

-- ---------------------------------------------------------------------------
-- 2. Append-only availability observation history
-- ---------------------------------------------------------------------------
create table if not exists public.comic_chapter_observations (
  id bigserial primary key,
  candidate_id uuid not null references public.comic_chapter_candidates (id) on delete restrict,
  source_name text not null,
  external_chapter_id text not null,
  work_id uuid,
  event_kind text not null,
  reason text,
  previous_values jsonb not null default '{}'::jsonb,
  new_values jsonb not null default '{}'::jsonb,
  observed_at timestamptz not null default now(),
  run_id uuid,
  actor text not null default 'monitor',
  -- Snapshot of the source-side metadata when the event happened.
  source_updated_at timestamptz,
  last_checked_at timestamptz,
  constraint comic_chapter_observations_kind_check check (event_kind in (
    'discovered', 'rediscovered', 'reevaluated', 'schedule_changed', 'published',
    'availability_changed', 'delayed', 'cancelled', 'source_unavailable',
    'source_recovered', 'mapping_changed', 'moderated', 'ignored'
  )),
  constraint comic_chapter_observations_actor_check check (actor ~ '^[A-Za-z0-9._:-]{1,120}$'),
  constraint comic_chapter_observations_reason_len check (reason is null or char_length(reason) <= 500),
  constraint comic_chapter_observations_prev_check check (jsonb_typeof(previous_values) = 'object' and pg_column_size(previous_values) <= 8192),
  constraint comic_chapter_observations_new_check check (jsonb_typeof(new_values) = 'object' and pg_column_size(new_values) <= 8192)
);

create index if not exists comic_chapter_observations_candidate_idx
  on public.comic_chapter_observations (candidate_id, observed_at desc, id desc);
create index if not exists comic_chapter_observations_run_idx
  on public.comic_chapter_observations (run_id);

create or replace function public.comic_chapter_observations_append_only()
returns trigger
language plpgsql
as $$
begin
  raise exception 'comic_chapter_observations is append-only'
    using errcode = 'restrict_violation';
end;
$$;

drop trigger if exists comic_chapter_observations_no_update on public.comic_chapter_observations;
create trigger comic_chapter_observations_no_update
  before update or delete on public.comic_chapter_observations
  for each row execute function public.comic_chapter_observations_append_only();

drop trigger if exists comic_chapter_observations_no_truncate on public.comic_chapter_observations;
create trigger comic_chapter_observations_no_truncate
  before truncate on public.comic_chapter_observations
  for each statement execute function public.comic_chapter_observations_append_only();

comment on table public.comic_chapter_observations is
  'Append-only observed history of discovered chapter releases. Absence in one poll is never recorded as a deletion.';

-- ---------------------------------------------------------------------------
-- 3. Monitoring run ledger (checkpoint/resume)
-- ---------------------------------------------------------------------------
create table if not exists public.comic_chapter_monitor_runs (
  id uuid primary key default gen_random_uuid(),
  mode text not null default 'dry_run',
  status text not null default 'running',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  cursor text,
  sources_checked int not null default 0,
  sources_skipped int not null default 0,
  works_checked int not null default 0,
  candidates_created int not null default 0,
  candidates_updated int not null default 0,
  observations_appended int not null default 0,
  rediscoveries int not null default 0,
  unknown_mappings int not null default 0,
  source_errors int not null default 0,
  rate_limited int not null default 0,
  skipped jsonb not null default '[]'::jsonb,
  details jsonb not null default '{}'::jsonb,
  error_summary text,
  constraint comic_chapter_monitor_runs_mode_check check (mode in ('dry_run', 'apply')),
  constraint comic_chapter_monitor_runs_status_check check (status in ('running', 'completed', 'partial', 'failed', 'interrupted')),
  constraint comic_chapter_monitor_runs_finished_check check (finished_at is null or finished_at >= started_at),
  constraint comic_chapter_monitor_runs_cursor_len check (cursor is null or char_length(cursor) <= 4000),
  constraint comic_chapter_monitor_runs_counts_check check (
    sources_checked >= 0 and sources_skipped >= 0 and works_checked >= 0
    and candidates_created >= 0 and candidates_updated >= 0 and observations_appended >= 0
  ),
  constraint comic_chapter_monitor_runs_skipped_check check (jsonb_typeof(skipped) = 'array' and pg_column_size(skipped) <= 16384),
  constraint comic_chapter_monitor_runs_details_check check (jsonb_typeof(details) = 'object' and pg_column_size(details) <= 16384),
  constraint comic_chapter_monitor_runs_error_len check (error_summary is null or char_length(error_summary) <= 4000)
);

create index if not exists comic_chapter_monitor_runs_started_idx
  on public.comic_chapter_monitor_runs (started_at desc);

comment on table public.comic_chapter_monitor_runs is
  'One row per discovery run. cursor is the resume checkpoint; it is stored on interruption, not only on success.';

-- ---------------------------------------------------------------------------
-- 4. Source monitoring state (independent from terms review)
-- ---------------------------------------------------------------------------
create table if not exists public.comic_source_monitors (
  source_name text primary key,
  monitoring_state text not null default 'disabled',
  terms_review_status text not null default 'unknown',
  chapter_endpoint text,
  access_basis text,
  notes text,
  last_run_at timestamptz,
  last_success_at timestamptz,
  consecutive_failures int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint comic_source_monitors_source_check check (source_name ~ '^[a-z][a-z0-9_]{1,31}$'),
  constraint comic_source_monitors_state_check check (
    monitoring_state in ('discovered', 'reviewed', 'approved', 'rejected', 'paused', 'disabled')
  ),
  constraint comic_source_monitors_terms_check check (
    terms_review_status in ('unknown', 'pending_review', 'approved', 'rejected', 'expired')
  ),
  constraint comic_source_monitors_failures_check check (consecutive_failures >= 0),
  constraint comic_source_monitors_notes_len check (notes is null or char_length(notes) <= 2000),
  constraint comic_source_monitors_basis_len check (access_basis is null or char_length(access_basis) <= 2000),
  constraint comic_source_monitors_endpoint_len check (chapter_endpoint is null or char_length(chapter_endpoint) <= 300),
  -- Production monitoring requires both an approved review state and approved terms.
  constraint comic_source_monitors_approved_state_check check (
    monitoring_state <> 'approved' or terms_review_status = 'approved'
  )
);

drop trigger if exists comic_source_monitors_touch on public.comic_source_monitors;
create trigger comic_source_monitors_touch before update on public.comic_source_monitors
  for each row execute function public.comic_touch_updated_at();

comment on table public.comic_source_monitors is
  'Per-source monitoring state. Only monitoring_state=approved AND terms_review_status=approved may poll production sources.';

-- ---------------------------------------------------------------------------
-- 5. Security: internal tables, service role only
-- ---------------------------------------------------------------------------
alter table public.comic_chapter_candidates enable row level security;
alter table public.comic_chapter_observations enable row level security;
alter table public.comic_chapter_monitor_runs enable row level security;
alter table public.comic_source_monitors enable row level security;

drop policy if exists comic_chapter_candidates_service_all on public.comic_chapter_candidates;
create policy comic_chapter_candidates_service_all on public.comic_chapter_candidates
  for all to service_role using (true) with check (true);

drop policy if exists comic_chapter_observations_service_read on public.comic_chapter_observations;
create policy comic_chapter_observations_service_read on public.comic_chapter_observations
  for select to service_role using (true);

drop policy if exists comic_chapter_monitor_runs_service_all on public.comic_chapter_monitor_runs;
create policy comic_chapter_monitor_runs_service_all on public.comic_chapter_monitor_runs
  for all to service_role using (true) with check (true);

drop policy if exists comic_source_monitors_service_all on public.comic_source_monitors;
create policy comic_source_monitors_service_all on public.comic_source_monitors
  for all to service_role using (true) with check (true);

revoke all on table public.comic_chapter_candidates from public;
revoke all on table public.comic_chapter_candidates from anon, authenticated;
grant select, insert, update on table public.comic_chapter_candidates to service_role;
revoke update, delete, truncate on table public.comic_chapter_candidates from service_role;

revoke all on table public.comic_chapter_observations from public;
revoke all on table public.comic_chapter_observations from anon, authenticated;
grant select, insert on table public.comic_chapter_observations to service_role;

revoke all on table public.comic_chapter_monitor_runs from public;
revoke all on table public.comic_chapter_monitor_runs from anon, authenticated;
grant select, insert, update on table public.comic_chapter_monitor_runs to service_role;

revoke all on table public.comic_source_monitors from public;
revoke all on table public.comic_source_monitors from anon, authenticated;
grant select, insert, update on table public.comic_source_monitors to service_role;

-- ---------------------------------------------------------------------------
-- 6. Seed the known source in a disabled state (no production monitoring yet)
-- ---------------------------------------------------------------------------
insert into public.comic_source_monitors (source_name, monitoring_state, terms_review_status, chapter_endpoint, access_basis, notes)
values (
  'mangadex',
  'reviewed',
  'pending_review',
  'GET https://api.mangadex.org/manga/{id}/feed (chapter metadata only; no /at-home/server, no images)',
  'Documented public metadata API. MangaDex Acceptable Usage Policy requires credit, honoring scanlation group removal requests and no ads/paid services. Chapter images must not be hotlinked or proxied. Terms review pending.',
  'Adapter implemented and validated on fixtures. Production monitoring stays disabled until the source terms are approved by the project owner.'
)
on conflict (source_name) do nothing;

-- ---------------------------------------------------------------------------
-- 7. Admin projections
-- ---------------------------------------------------------------------------
create or replace view public.comic_chapter_candidate_queue
with (security_invoker = false, security_barrier = true)
as
select
  c.id,
  c.source_name,
  c.external_chapter_id,
  c.work_id,
  w.title_ru as work_title_ru,
  w.slug as work_slug,
  c.external_work_id,
  c.chapter_number,
  c.chapter_number_text,
  c.chapter_kind,
  c.volume_number,
  c.volume_text,
  c.title_ru,
  c.language,
  c.language_source,
  c.published_at,
  c.published_at_raw,
  c.date_precision,
  c.official_url,
  c.availability,
  c.release_status,
  c.match_status,
  c.match_method,
  c.review_status,
  c.review_reasons,
  c.qualification,
  c.qualification_reason,
  c.first_seen_at,
  c.last_seen_at,
  c.source_updated_at,
  c.last_checked_at,
  c.review_note,
  c.reviewed_at,
  c.reviewed_by,
  c.duplicate_of_candidate_id,
  c.created_at,
  c.updated_at,
  coalesce((select count(*)::int from public.comic_chapter_observations o where o.candidate_id = c.id), 0) as observation_count,
  (select m.monitoring_state from public.comic_source_monitors m where m.source_name = c.source_name) as source_monitoring_state,
  (select m.terms_review_status from public.comic_source_monitors m where m.source_name = c.source_name) as source_terms_status,
  exists (
    select 1 from public.comic_rights r
    where r.work_id = c.work_id
      and r.permission = 'chapter_link'
      and r.status = 'approved'
  ) as has_chapter_link_right,
  exists (
    select 1 from public.comic_rights r
    where r.work_id = c.work_id
      and r.permission = 'embed'
      and r.status = 'approved'
  ) as has_embed_right
from public.comic_chapter_candidates c
left join public.comic_works w on w.id = c.work_id;

revoke all on table public.comic_chapter_candidate_queue from public;
revoke all on table public.comic_chapter_candidate_queue from anon, authenticated;
grant select on table public.comic_chapter_candidate_queue to service_role;

comment on view public.comic_chapter_candidate_queue is
  'Admin-only chapter candidate projection with separate link/embed right flags. Never granted to anon.';
