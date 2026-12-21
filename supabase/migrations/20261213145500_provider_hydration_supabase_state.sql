-- Provider hydration progress and run history.
-- Review and apply manually to the AniNova STAGING project only.
-- This migration is not executed by GitHub Actions.

create table if not exists public.provider_hydration_state (
  scope text not null default 'anime_episode',
  slug text not null,
  anime_id bigint,
  episode integer not null check (episode > 0),
  provider_id text not null check (provider_id in ('kodik', 'cvh', 'aniboom')),
  status text not null check (status in ('success', 'no_match', 'disabled', 'unavailable', 'rate_limited', 'timeout', 'error', 'skipped')),
  source_count integer not null default 0 check (source_count >= 0),
  checked_at timestamptz not null default now(),
  retry_after timestamptz,
  last_error text,
  last_run_key text,
  updated_at timestamptz not null default now(),
  primary key (scope, slug, episode, provider_id)
);
create index if not exists provider_hydration_state_retry_idx
  on public.provider_hydration_state (scope, retry_after)
  where retry_after is not null;
create index if not exists provider_hydration_state_anime_episode_idx
  on public.provider_hydration_state (anime_id, episode);

create table if not exists public.provider_hydration_runs (
  run_key text primary key,
  github_run_id text not null,
  github_run_attempt integer not null default 1,
  workflow text not null default 'hydrate',
  mode text not null default 'gaps',
  status text not null default 'running',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  git_sha text,
  repository text,
  run_url text,
  summary jsonb not null default '{}'::jsonb,
  error_message text,
  updated_at timestamptz not null default now(),
  unique (github_run_id, github_run_attempt)
);
create index if not exists provider_hydration_runs_started_idx
  on public.provider_hydration_runs (started_at desc);

alter table public.provider_hydration_state enable row level security;
alter table public.provider_hydration_state force row level security;
alter table public.provider_hydration_runs enable row level security;
alter table public.provider_hydration_runs force row level security;

revoke all on table public.provider_hydration_state from public, anon, authenticated;
revoke all on table public.provider_hydration_runs from public, anon, authenticated;
grant select, insert, update, delete on table public.provider_hydration_state to service_role;
grant select, insert, update, delete on table public.provider_hydration_runs to service_role;

drop policy if exists provider_hydration_state_service_role on public.provider_hydration_state;
create policy provider_hydration_state_service_role on public.provider_hydration_state
  for all to service_role using (true) with check (true);
drop policy if exists provider_hydration_runs_service_role on public.provider_hydration_runs;
create policy provider_hydration_runs_service_role on public.provider_hydration_runs
  for all to service_role using (true) with check (true);

comment on table public.provider_hydration_state is
  'Staging-only per-episode, per-provider hydration status and retry state.';
comment on table public.provider_hydration_runs is
  'Staging-only GitHub Actions hydration run history; the database is the durable report store.';
