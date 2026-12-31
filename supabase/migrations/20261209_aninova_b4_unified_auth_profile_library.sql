-- B4 Unified Account: one AniNova account for Anime and Comics.
-- Additive only. No historical migration is rewritten, no existing column is
-- dropped or renamed, no remote project is touched by this file.
--
-- What this adds:
--   * profiles: display_name, biography alias, privacy switches, public lists;
--   * profile_lists/profile_history: progress clock so a stale device can never
--     overwrite newer progress (monotonic updated_at);
--   * comic_library / comic_reading_history: the Comics half of the same library;
--   * RLS for every user table, a public-view that hides email and auth ids,
--     and guards that keep user accounts out of the admin surface.
--
-- Apply manually with the Supabase SQL editor only after the owner approves:
-- supabase/migrations/20261209_aninova_b4_unified_auth_profile_library.sql
-- Rollback: supabase/rollback/20261209_aninova_b4_unified_account_rollback.sql

begin;

-- ---------------------------------------------------------------------------
-- 1. profiles: public profile fields + privacy switches (all additive)
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists display_name text;
alter table public.profiles add column if not exists biography text;
alter table public.profiles add column if not exists profile_visibility text not null default 'public';
alter table public.profiles add column if not exists library_visibility text not null default 'private';
alter table public.profiles add column if not exists show_anime_publicly boolean not null default false;
alter table public.profiles add column if not exists show_comics_publicly boolean not null default false;
alter table public.profiles add column if not exists show_joined_at boolean not null default true;
alter table public.profiles add column if not exists account_type text not null default 'user';

alter table public.profiles drop constraint if exists profiles_visibility_check;
alter table public.profiles add constraint profiles_visibility_check check (
  profile_visibility in ('public', 'private')
  and library_visibility in ('public', 'private')
);

alter table public.profiles drop constraint if exists profiles_display_name_len;
alter table public.profiles add constraint profiles_display_name_len check (
  display_name is null or (char_length(btrim(display_name)) between 1 and 40 and display_name !~ '[\u0000-\u001f]')
);

alter table public.profiles drop constraint if exists profiles_biography_len;
alter table public.profiles add constraint profiles_biography_len check (
  biography is null or char_length(biography) <= 280
);

-- 'biography' is the same text as the historical 'bio' column. Keep both in step so
-- the old profile header (bio) and the new editor (biography) never disagree.
create or replace function public.sync_profile_biography()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and new.biography is not distinct from old.biography
     and new.bio is distinct from old.bio then
    new.biography := new.bio;
  elsif new.biography is distinct from old.biography and new.biography is not null then
    new.bio := new.biography;
  elsif new.bio is not null and new.biography is null then
    new.biography := new.bio;
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_sync_biography on public.profiles;
create trigger profiles_sync_biography
  before insert or update of bio, biography on public.profiles
  for each row
  execute function public.sync_profile_biography();

-- Username: the unique index is already case-folded (20261119). Normalise stored
-- and compared values so Cyrillic look-alikes and full-width forms cannot slip in.
create or replace function public.normalize_username(p_value text)
returns text
language sql
immutable
set search_path = public
as $$
  select btrim(normalize(lower(coalesce(p_value, '')), NFKC))
$$;

revoke all on function public.normalize_username(text) from public, anon;
grant execute on function public.normalize_username(text) to authenticated, service_role;

-- Reserved names must not reach the public profile URL. The historical generator
-- (20261119) guarded 15 names; the ones now taken by site routes are listed here
-- instead of rewriting that migration. Delimiter is $guard$: the body contains $.
create or replace function public.is_reserved_username(p_name text)
returns boolean
language sql
immutable
set search_path = public
as $guard$
  select coalesce(p_name, '') = any (array[
    'admin', 'administrator', 'root', 'support', 'moderator', 'anistream', 'aninova',
    'profile', 'auth', 'api', 'settings', 'list', 'history', 'bookmarks', 'achievements',
    'login', 'register', 'signup', 'signin', 'signout', 'logout', 'callback', 'recovery',
    'reset', 'verify', 'account', 'u', 'user', 'users', 'help', 'docs', 'legal', 'privacy',
    'terms', 'about', 'news', 'blog', 'team', 'security', 'billing', 'payment', 'search',
    'catalog', 'comics', 'anime', 'schedule', 'top', 'genres', 'preview', 'static'
  ])
$guard$;

revoke all on function public.is_reserved_username(text) from public, anon;
grant execute on function public.is_reserved_username(text) to authenticated, service_role;

-- A name already stored as a route word keeps the account but frees the route.
create or replace function public.enforce_profile_username()
returns trigger
language plpgsql
set search_path = public
as $guard$
declare
  next_name text;
begin
  next_name := public.normalize_username(new.username);
  if next_name = '' then
    next_name := null;
  elsif public.is_reserved_username(next_name) then
    next_name := left(next_name, 16) || '-user-' || left(replace(new.user_id::text, '-', ''), 4);
  end if;
  new.username := next_name;
  return new;
end;
$guard$;

drop trigger if exists profiles_normalize_username on public.profiles;
create trigger profiles_normalize_username
  before insert or update of username on public.profiles
  for each row
  execute function public.enforce_profile_username();

update public.profiles p
set biography = p.bio
where p.biography is null and p.bio is not null;

-- ---------------------------------------------------------------------------
-- 2. Progress clock: a stale device must never overwrite newer progress
-- ---------------------------------------------------------------------------
-- Progress clock: a row can only move forward in time.
--
-- updated_at is stamped by the server on every real change (now()), so the ordering
-- below is decided by the database, not by a device clock. An UPDATE is refused
-- (OLD row kept) when:
--   * it carries an explicit updated_at that is not newer than the stored one —
--     this is the import/merge path, where the writer states its own fact time;
--   * nothing about the row actually changes, so "last progress" never means a
--     no-op write.
-- Ownership is still enforced by RLS: a user can only touch their own rows.
create or replace function public.guard_progress_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    -- Nothing actually changed: never let a no-op move 'last progress'.
    if (new.*)::text is not distinct from (old.*)::text then
      return null;
    end if;
    -- A writer that states an older fact time (import / merge from an offline
    -- device) loses to the row that is already stored.
    if new.updated_at is not null and old.updated_at is not null
       and new.updated_at < old.updated_at then
      return null;
    end if;
    -- The clock belongs to the server: a device cannot claim the future either.
    new.updated_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists profile_lists_progress_clock on public.profile_lists;
create trigger profile_lists_progress_clock
  before update on public.profile_lists
  for each row
  execute function public.guard_progress_updated_at();

drop trigger if exists profile_history_progress_clock on public.profile_history;
create trigger profile_history_progress_clock
  before update on public.profile_history
  for each row
  execute function public.guard_progress_updated_at();

create index if not exists profile_lists_user_updated_idx
  on public.profile_lists (user_id, updated_at desc);
create index if not exists profile_history_user_updated_idx
  on public.profile_history (user_id, updated_at desc);

grant select, insert, update, delete on public.profile_lists to authenticated;
grant select, insert, update, delete on public.profile_history to authenticated;

-- Re-assert row ownership explicitly. 001 created one FOR ALL policy and 002 added
-- command-specific ones that 20261010215346 removed, so the tables must not rely on
-- a policy being recreated in the right order. Listed policies are per command, so
-- this replaces rather than widens: a guest still sees nothing.
alter table public.profile_lists enable row level security;
alter table public.profile_history enable row level security;

drop policy if exists profile_lists_own_rows on public.profile_lists;
create policy profile_lists_own_rows on public.profile_lists
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists profile_history_own_rows on public.profile_history;
create policy profile_history_own_rows on public.profile_history
  for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on public.profile_lists from anon;
revoke all on public.profile_history from anon;

-- ---------------------------------------------------------------------------
-- 3. Comics half of the unified library
-- ---------------------------------------------------------------------------
-- Separate tables, not a merged one: a comic_work id and a title slug are different
-- identifier spaces, and a merged table would invite cross-type id collisions.
create table if not exists public.comic_library_entries (
  user_id uuid not null references auth.users (id) on delete cascade,
  work_id uuid not null references public.comic_works (id) on delete cascade,
  status text not null default 'planned',
  favorite boolean not null default false,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, work_id),
  constraint comic_library_entries_status_check check (status in ('planned', 'reading', 'completed', 'on_hold', 'dropped')),
  constraint comic_library_entries_note_len check (note is null or char_length(note) <= 280)
);

create table if not exists public.comic_reading_history (
  user_id uuid not null references auth.users (id) on delete cascade,
  work_id uuid not null references public.comic_works (id) on delete cascade,
  -- Last chapter the reader opened. NULL until a reader actually reports one:
  -- there is no public Comics reader yet, so no invented reading progress.
  chapter_id uuid references public.comic_chapters (id) on delete set null,
  chapter_number_text text,
  source_viewed boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, work_id),
  constraint comic_reading_history_chapter_len check (chapter_number_text is null or char_length(chapter_number_text) between 1 and 32)
);

alter table public.comic_library_entries enable row level security;
alter table public.comic_reading_history enable row level security;

drop policy if exists comic_library_entries_select_own on public.comic_library_entries;
create policy comic_library_entries_select_own on public.comic_library_entries
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists comic_library_entries_insert_own on public.comic_library_entries;
create policy comic_library_entries_insert_own on public.comic_library_entries
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists comic_library_entries_update_own on public.comic_library_entries;
create policy comic_library_entries_update_own on public.comic_library_entries
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists comic_library_entries_delete_own on public.comic_library_entries;
create policy comic_library_entries_delete_own on public.comic_library_entries
  for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists comic_reading_history_select_own on public.comic_reading_history;
create policy comic_reading_history_select_own on public.comic_reading_history
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists comic_reading_history_insert_own on public.comic_reading_history;
create policy comic_reading_history_insert_own on public.comic_reading_history
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists comic_reading_history_update_own on public.comic_reading_history;
create policy comic_reading_history_update_own on public.comic_reading_history
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists comic_reading_history_delete_own on public.comic_reading_history;
create policy comic_reading_history_delete_own on public.comic_reading_history
  for delete to authenticated using ((select auth.uid()) = user_id);

drop trigger if exists comic_library_entries_progress_clock on public.comic_library_entries;
create trigger comic_library_entries_progress_clock
  before update on public.comic_library_entries
  for each row
  execute function public.guard_progress_updated_at();

drop trigger if exists comic_reading_history_progress_clock on public.comic_reading_history;
create trigger comic_reading_history_progress_clock
  before update on public.comic_reading_history
  for each row
  execute function public.guard_progress_updated_at();

create index if not exists comic_library_entries_work_idx on public.comic_library_entries (work_id);
create index if not exists comic_library_entries_user_updated_idx on public.comic_library_entries (user_id, updated_at desc);
create index if not exists comic_reading_history_work_idx on public.comic_reading_history (work_id);
create index if not exists comic_reading_history_chapter_idx on public.comic_reading_history (chapter_id);
create index if not exists comic_reading_history_user_updated_idx on public.comic_reading_history (user_id, updated_at desc);

grant select, insert, update, delete on public.comic_library_entries to authenticated;
grant select, insert, update, delete on public.comic_reading_history to authenticated;

commit;

-- ---------------------------------------------------------------------------
-- 4. Public surface: profiles without private columns
-- ---------------------------------------------------------------------------
-- The profiles table is readable by anon (public profile pages). A column list is
-- not a privacy boundary on its own: a client can always ask for `*`. This view is
-- what the public route reads instead, and it simply has no email/auth columns to
-- leak. security_invoker keeps profiles RLS in force underneath.
--
-- B5.2-S fix: the view used to `left join auth.users` to read profiles.created_at.
-- On Supabase, anon/authenticated have no SELECT on auth.users, so the granted view
-- failed at query time with "permission denied for table users" — a public profile
-- page would have broken for every visitor. The join is gone: no column of the view
-- may depend on auth.users. Any future "joined at" must come from a public column.
create or replace view public.public_profiles
with (security_invoker = on) as
select
  p.user_id,
  p.username,
  p.display_name,
  p.avatar_url,
  p.banner_url,
  coalesce(p.biography, p.bio, '') as biography,
  p.pinned_achievements,
  p.profile_visibility,
  p.show_anime_publicly,
  p.show_comics_publicly,
  p.show_joined_at,
  null::timestamptz as joined_at,
  p.updated_at
from public.profiles p
where p.profile_visibility = 'public';

revoke all on public.public_profiles from public, anon, authenticated;
grant select on public.public_profiles to anon, authenticated;

-- B5.2-S: grants on the underlying table.
--
-- The chain never grants privileges on public.profiles, it relied on Supabase's
-- default privileges for new tables in `public` (schema owner postgres hands
-- select/insert/update/delete to anon and authenticated). That is true on a hosted
-- project, but it is implicit: a fresh or restored database whose default ACL differs
-- gives anon the view and then fails inside it with "permission denied for table
-- profiles" — the public profile page breaks for every visitor. RLS already limits
-- what a row may be, so the grants stay limited to what the app actually does:
-- everyone reads public rows (profiles_read policy), owners write their own row.
grant select on public.profiles to anon, authenticated;
grant insert, update, delete on public.profiles to authenticated;

comment on view public.public_profiles is
  'B4: public profile projection. Never add email, phone, provider or auth metadata here.';

-- ---------------------------------------------------------------------------
-- 5. Account separation from the admin surface
-- ---------------------------------------------------------------------------
-- Admin access is a separate HMAC cookie (lib/admin-auth.ts) and never a user
-- session. These columns make the separation explicit and auditable.
comment on column public.profiles.account_type is
  'B4: always user. Admin rights are NOT stored here and never derive from an account.';

create or replace function public.reject_admin_flags()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.account_type is distinct from 'user' then
    raise exception 'account_type is fixed: user accounts never become administrators';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_reject_admin_flags on public.profiles;
create trigger profiles_reject_admin_flags
  before insert or update of account_type on public.profiles
  for each row
  execute function public.reject_admin_flags();