-- B3-K: comics unified automation orchestrator.
-- Additive only. Depends on 20261207_comics_b3i_chapter_discovery.sql.
--
-- One row per orchestration run. The row is an INDEX over child runs, never a
-- duplicate of them: metadata work is recorded in comic_sync_runs and chapter
-- work in comic_chapter_monitor_runs, and child_run_ids points at those rows.
-- A checkpoint is stored per task so an interrupted run can resume, and a
-- lease protects against two concurrent runs of the same scope.
--
-- Nothing here enables scheduling: the six-hour cycle is prepared in
-- lib/aninova3/comics/automation/schedule-config.ts and stays inactive.

create table if not exists public.comic_automation_runs (
  id uuid primary key default gen_random_uuid(),
  mode text not null default 'dry_run',
  status text not null default 'running',
  scope text not null default 'all',
  resumed_from uuid references public.comic_automation_runs (id) on delete set null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  sources_total int not null default 0,
  sources_allowed int not null default 0,
  sources_blocked int not null default 0,
  tasks_total int not null default 0,
  tasks_succeeded int not null default 0,
  tasks_failed int not null default 0,
  tasks_blocked int not null default 0,
  tasks_skipped int not null default 0,
  objects_checked int not null default 0,
  candidates_new int not null default 0,
  changes int not null default 0,
  skipped int not null default 0,
  request_budget int not null default 0,
  requests_used int not null default 0,
  rate_limited int not null default 0,
  checkpoint jsonb not null default '{}'::jsonb,
  resume_token text,
  tasks jsonb not null default '[]'::jsonb,
  child_run_ids jsonb not null default '[]'::jsonb,
  error_summary text,
  constraint comic_automation_runs_mode_check check (mode in ('dry_run', 'apply')),
  constraint comic_automation_runs_status_check check (
    status in ('running', 'completed', 'partial', 'failed', 'interrupted')
  ),
  constraint comic_automation_runs_scope_check check (scope ~ '^[a-z][a-z0-9_]{1,63}$'),
  constraint comic_automation_runs_finished_check check (finished_at is null or finished_at >= started_at),
  constraint comic_automation_runs_counts_check check (
    sources_total >= 0 and sources_allowed >= 0 and sources_blocked >= 0
    and tasks_total >= 0 and tasks_succeeded >= 0 and tasks_failed >= 0
    and tasks_blocked >= 0 and tasks_skipped >= 0
    and objects_checked >= 0 and candidates_new >= 0 and changes >= 0 and skipped >= 0
    and request_budget >= 0 and requests_used >= 0 and rate_limited >= 0
  ),
  constraint comic_automation_runs_sources_check check (sources_allowed + sources_blocked <= sources_total),
  constraint comic_automation_runs_tasks_check check (
    tasks_succeeded + tasks_failed + tasks_blocked + tasks_skipped <= tasks_total
  ),
  constraint comic_automation_runs_tasks_json_check check (
    jsonb_typeof(tasks) = 'array' and pg_column_size(tasks) <= 16384
  ),
  constraint comic_automation_runs_children_check check (
    jsonb_typeof(child_run_ids) = 'array' and pg_column_size(child_run_ids) <= 8192
  ),
  constraint comic_automation_runs_checkpoint_check check (
    jsonb_typeof(checkpoint) = 'object' and pg_column_size(checkpoint) <= 16384
  ),
  constraint comic_automation_runs_error_len check (error_summary is null or char_length(error_summary) <= 4000)
);

create index if not exists comic_automation_runs_started_idx
  on public.comic_automation_runs (started_at desc);

create index if not exists comic_automation_runs_resumable_idx
  on public.comic_automation_runs (scope, status) where status in ('running', 'partial', 'interrupted');

comment on table public.comic_automation_runs is
  'One row per B3-K orchestration run: an index over child sync/chapter runs with per-task checkpoints. Never a scheduling source.';

-- ---------------------------------------------------------------------------
-- 2. Single-writer lease
-- ---------------------------------------------------------------------------
-- A lock row is taken for the duration of one run so the same scope cannot be
-- executed twice at once. Expired leases may be taken over; that is the only
-- way a crashed process is recovered, and it is a human-readable takeover.
create table if not exists public.comic_automation_locks (
  scope text primary key,
  run_id uuid,
  owner text not null,
  acquired_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint comic_automation_locks_scope_check check (scope ~ '^[a-z][a-z0-9_]{1,63}$'),
  constraint comic_automation_locks_owner_len check (char_length(owner) <= 200)
);

comment on table public.comic_automation_locks is
  'Single-writer lease per orchestration scope. Expired leases are taken over explicitly, never silently.';

-- ---------------------------------------------------------------------------
-- 3. RLS: admin/server only, same boundary as the rest of the comics admin
-- ---------------------------------------------------------------------------
alter table public.comic_automation_runs enable row level security;
alter table public.comic_automation_locks enable row level security;

revoke all on public.comic_automation_runs from anon, authenticated;
revoke all on public.comic_automation_locks from anon, authenticated;

drop policy if exists comic_automation_runs_service_all on public.comic_automation_runs;
create policy comic_automation_runs_service_all on public.comic_automation_runs
  for all to service_role using (true) with check (true);

drop policy if exists comic_automation_locks_service_all on public.comic_automation_locks;
create policy comic_automation_locks_service_all on public.comic_automation_locks
  for all to service_role using (true) with check (true);
