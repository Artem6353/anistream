-- 20261227: AniNova User Platform — Direction A foundation.
-- Account/profile settings, unified library (anime + comics works), custom lists,
-- cross-device progress with conflict-safe upsert, privacy-aware public views.
-- Additive & idempotent: safe to re-run. No data deletion, no production assumptions.

-- ---------------------------------------------------------------------------
-- 1. profiles: account-level public fields and user settings
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists display_name text;
alter table public.profiles add column if not exists visibility text not null default 'public';
alter table public.profiles add column if not exists language text not null default 'ru';
alter table public.profiles add column if not exists timezone text not null default 'Europe/Moscow';
alter table public.profiles add column if not exists settings jsonb not null default '{}'::jsonb;
alter table public.profiles add column if not exists created_at timestamptz not null default now();

alter table public.profiles drop constraint if exists profiles_visibility_check;
alter table public.profiles add constraint profiles_visibility_check check (visibility in ('public', 'private'));

alter table public.profiles drop constraint if exists profiles_language_check;
alter table public.profiles add constraint profiles_language_check check (language ~ '^[a-z]{2}(-[A-Za-z]{2,4})?$');

alter table public.profiles drop constraint if exists profiles_timezone_check;
alter table public.profiles add constraint profiles_timezone_check check (char_length(timezone) between 1 and 64);

alter table public.profiles drop constraint if exists profiles_display_name_check;
alter table public.profiles add constraint profiles_display_name_check check (display_name is null or char_length(display_name) <= 60);

alter table public.profiles drop constraint if exists profiles_settings_shape_check;
alter table public.profiles add constraint profiles_settings_shape_check check (
  jsonb_typeof(settings) = 'object' and octet_length(settings::text) <= 8192
);

-- Public read policy: private profiles are visible only to their owner.
-- (Public views below expose a minimal, privacy-safe projection without user_id.)
drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles
  for select using (visibility = 'public' or (select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- 2. user_library_items: one unified model for anime and comics works
-- ---------------------------------------------------------------------------
create table if not exists public.user_library_items (
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  work_id text not null,
  status text not null default 'planned',
  is_favorite boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, work_id),
  constraint user_library_items_kind_check check (kind in ('anime', 'comics')),
  constraint user_library_items_status_check check (
    status in ('watching', 'reading', 'completed', 'planned', 'on_hold', 'rewatching', 'dropped')
  ),
  constraint user_library_items_work_id_check check (
    char_length(work_id) between 1 and 160 and work_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
  )
);
create index if not exists user_library_items_user_updated_idx
  on public.user_library_items (user_id, updated_at desc);

alter table public.user_library_items enable row level security;
revoke all on table public.user_library_items from anon;
drop policy if exists user_library_items_own_select on public.user_library_items;
create policy user_library_items_own_select on public.user_library_items
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_library_items_own_insert on public.user_library_items;
create policy user_library_items_own_insert on public.user_library_items
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_library_items_own_update on public.user_library_items;
create policy user_library_items_own_update on public.user_library_items
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists user_library_items_own_delete on public.user_library_items;
create policy user_library_items_own_delete on public.user_library_items
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- 3. custom lists
-- ---------------------------------------------------------------------------
create table if not exists public.user_lists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  description text not null default '',
  is_public boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint user_lists_title_check check (
    char_length(btrim(title)) between 1 and 80 and title !~ '[[:cntrl:]]'
  ),
  constraint user_lists_description_check check (char_length(description) <= 500)
);
create index if not exists user_lists_user_updated_idx on public.user_lists (user_id, updated_at desc);

alter table public.user_lists enable row level security;
revoke all on table public.user_lists from anon;
drop policy if exists user_lists_own_select on public.user_lists;
create policy user_lists_own_select on public.user_lists
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_lists_own_insert on public.user_lists;
create policy user_lists_own_insert on public.user_lists
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_lists_own_update on public.user_lists;
create policy user_lists_own_update on public.user_lists
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists user_lists_own_delete on public.user_lists;
create policy user_lists_own_delete on public.user_lists
  for delete to authenticated using ((select auth.uid()) = user_id);

create table if not exists public.user_list_items (
  list_id uuid not null references public.user_lists(id) on delete cascade,
  kind text not null,
  work_id text not null,
  position integer not null default 0,
  added_at timestamptz not null default now(),
  primary key (list_id, kind, work_id),
  constraint user_list_items_kind_check check (kind in ('anime', 'comics')),
  constraint user_list_items_work_id_check check (
    char_length(work_id) between 1 and 160 and work_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
  ),
  constraint user_list_items_position_check check (position between 0 and 100000)
);
create index if not exists user_list_items_list_position_idx on public.user_list_items (list_id, position, added_at);

alter table public.user_list_items enable row level security;
revoke all on table public.user_list_items from anon;
drop policy if exists user_list_items_own_select on public.user_list_items;
create policy user_list_items_own_select on public.user_list_items
  for select to authenticated using (
    exists (select 1 from public.user_lists l where l.id = list_id and l.user_id = (select auth.uid()))
  );
drop policy if exists user_list_items_own_insert on public.user_list_items;
create policy user_list_items_own_insert on public.user_list_items
  for insert to authenticated with check (
    exists (select 1 from public.user_lists l where l.id = list_id and l.user_id = (select auth.uid()))
  );
drop policy if exists user_list_items_own_update on public.user_list_items;
create policy user_list_items_own_update on public.user_list_items
  for update to authenticated using (
    exists (select 1 from public.user_lists l where l.id = list_id and l.user_id = (select auth.uid()))
  ) with check (
    exists (select 1 from public.user_lists l where l.id = list_id and l.user_id = (select auth.uid()))
  );
drop policy if exists user_list_items_own_delete on public.user_list_items;
create policy user_list_items_own_delete on public.user_list_items
  for delete to authenticated using (
    exists (select 1 from public.user_lists l where l.id = list_id and l.user_id = (select auth.uid()))
  );

-- ---------------------------------------------------------------------------
-- 4. unified progress (watch position for anime, page position for comics)
-- ---------------------------------------------------------------------------
create table if not exists public.user_progress (
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  work_id text not null,
  unit text not null,
  unit_number integer not null default 0,
  position_seconds integer not null default 0,
  duration_seconds integer not null default 0,
  page integer not null default 0,
  total_pages integer not null default 0,
  completed boolean not null default false,
  client_updated_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, work_id),
  constraint user_progress_kind_check check (kind in ('anime', 'comics')),
  constraint user_progress_unit_check check (
    (kind = 'anime' and unit = 'episode') or (kind = 'comics' and unit = 'chapter')
  ),
  constraint user_progress_work_id_check check (
    char_length(work_id) between 1 and 160 and work_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'
  ),
  constraint user_progress_unit_number_check check (unit_number between 0 and 100000),
  constraint user_progress_position_check check (position_seconds >= 0 and duration_seconds >= 0),
  constraint user_progress_page_check check (page >= 0 and total_pages >= 0)
);
create index if not exists user_progress_user_updated_idx on public.user_progress (user_id, updated_at desc);

alter table public.user_progress enable row level security;
revoke all on table public.user_progress from anon;
drop policy if exists user_progress_own_select on public.user_progress;
create policy user_progress_own_select on public.user_progress
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_progress_own_insert on public.user_progress;
create policy user_progress_own_insert on public.user_progress
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_progress_own_update on public.user_progress;
create policy user_progress_own_update on public.user_progress
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists user_progress_own_delete on public.user_progress;
create policy user_progress_own_delete on public.user_progress
  for delete to authenticated using ((select auth.uid()) = user_id);

-- Conflict-safe progress merge.
--   * identity ALWAYS comes from auth.uid(): guests and cross-user writes are impossible;
--   * unit_number never regresses (older device cannot rewind the current episode/chapter);
--   * within one unit the newer client_updated_at wins the position (clamped to now + 5 min);
--   * completion is sticky (once true — stays true for that unit and beyond).
create or replace function public.upsert_user_progress(
  p_kind text,
  p_work_id text,
  p_unit text,
  p_unit_number integer,
  p_position_seconds integer default 0,
  p_duration_seconds integer default 0,
  p_page integer default 0,
  p_total_pages integer default 0,
  p_completed boolean default false,
  p_client_updated_at timestamptz default now()
) returns public.user_progress
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_client timestamptz := least(coalesce(p_client_updated_at, v_now), v_now + interval '5 minutes');
  v_pos integer := greatest(coalesce(p_position_seconds, 0), 0);
  v_dur integer := greatest(coalesce(p_duration_seconds, 0), 0);
  v_page integer := greatest(coalesce(p_page, 0), 0);
  v_total integer := greatest(coalesce(p_total_pages, 0), 0);
  cur public.user_progress%rowtype;
  res public.user_progress%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('anime', 'comics') then
    raise exception 'invalid kind' using errcode = '22023';
  end if;
  if p_work_id is null or char_length(p_work_id) not between 1 and 160
     or p_work_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$' then
    raise exception 'invalid work_id' using errcode = '22023';
  end if;
  if p_unit is null or not ((p_kind = 'anime' and p_unit = 'episode') or (p_kind = 'comics' and p_unit = 'chapter')) then
    raise exception 'invalid unit for kind' using errcode = '22023';
  end if;
  if p_unit_number is null or p_unit_number < 0 or p_unit_number > 100000 then
    raise exception 'invalid unit_number' using errcode = '22023';
  end if;

  select * into cur from public.user_progress
   where user_id = v_uid and kind = p_kind and work_id = p_work_id
   for update;

  if not found then
    insert into public.user_progress (
      user_id, kind, work_id, unit, unit_number, position_seconds, duration_seconds,
      page, total_pages, completed, client_updated_at, updated_at
    ) values (
      v_uid, p_kind, p_work_id, p_unit, p_unit_number, v_pos, v_dur,
      v_page, v_total, coalesce(p_completed, false), v_client, v_now
    )
    returning * into res;
    return res;
  end if;

  res := cur;
  res.unit := p_unit;
  if p_unit_number > cur.unit_number then
    res.unit_number := p_unit_number;
    res.position_seconds := v_pos;
    res.duration_seconds := v_dur;
    res.page := v_page;
    res.total_pages := v_total;
    res.completed := coalesce(p_completed, false);
    res.client_updated_at := greatest(cur.client_updated_at, v_client);
  elsif p_unit_number = cur.unit_number then
    res.completed := cur.completed or coalesce(p_completed, false);
    if v_client >= cur.client_updated_at then
      res.position_seconds := v_pos;
      res.duration_seconds := v_dur;
      res.page := v_page;
      res.total_pages := greatest(cur.total_pages, v_total);
      res.client_updated_at := v_client;
    else
      res.total_pages := greatest(cur.total_pages, v_total);
    end if;
  else
    -- stale unit from an older device: accept completion flag only, never rewind progress
    res.completed := cur.completed;
    if coalesce(p_completed, false) then
      res.completed := true;
    end if;
    res.total_pages := greatest(cur.total_pages, v_total);
  end if;
  res.updated_at := v_now;

  update public.user_progress set
    unit = res.unit,
    unit_number = res.unit_number,
    position_seconds = res.position_seconds,
    duration_seconds = res.duration_seconds,
    page = res.page,
    total_pages = res.total_pages,
    completed = res.completed,
    client_updated_at = res.client_updated_at,
    updated_at = res.updated_at
  where user_id = v_uid and kind = p_kind and work_id = p_work_id
  returning * into res;
  return res;
end;
$$;

revoke all on function public.upsert_user_progress(text, text, text, integer, integer, integer, integer, integer, boolean, timestamptz) from public, anon;
grant execute on function public.upsert_user_progress(text, text, text, integer, integer, integer, integer, integer, boolean, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. privacy-safe public views (owner-rights; no user_id, email, settings, timezone, progress)
--    A legacy ledger-only view public_profiles (columns user_id/biography/... from the
--    reverted v1 platform migration) may still exist on an environment that applied it;
--    CREATE OR REPLACE cannot remove columns, so drop it first (no dependents; grants
--    are re-issued below). No-op on a clean database.
-- ---------------------------------------------------------------------------
drop view if exists public.public_profiles;
create or replace view public.public_profiles with (security_barrier = true) as
select
  username,
  display_name,
  avatar_url,
  banner_url,
  bio,
  visibility,
  language,
  created_at,
  updated_at
from public.profiles
where username is not null;

revoke all on table public.public_profiles from public;
grant select on table public.public_profiles to anon, authenticated;

create or replace view public.public_library_items with (security_barrier = true) as
select
  p.username,
  i.kind,
  i.work_id,
  i.status,
  i.is_favorite,
  i.updated_at
from public.user_library_items i
join public.profiles p on p.user_id = i.user_id
where p.username is not null and p.visibility = 'public';

revoke all on table public.public_library_items from public;
grant select on table public.public_library_items to anon, authenticated;

create or replace view public.public_lists with (security_barrier = true) as
select
  p.username,
  l.title,
  l.description,
  l.created_at,
  l.updated_at,
  coalesce(
    (
      select jsonb_agg(
        jsonb_build_object('kind', li.kind, 'work_id', li.work_id, 'position', li.position, 'added_at', li.added_at)
        order by li.position, li.added_at
      )
      from public.user_list_items li
      where li.list_id = l.id
    ),
    '[]'::jsonb
  ) as items
from public.user_lists l
join public.profiles p on p.user_id = l.user_id
where l.is_public and p.username is not null and p.visibility = 'public';

revoke all on table public.public_lists from public;
grant select on table public.public_lists to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Storage: owners may delete their own old avatar/banner files
-- ---------------------------------------------------------------------------
drop policy if exists profile_media_delete on storage.objects;
create policy profile_media_delete on storage.objects for delete to authenticated
  using (bucket_id in ('avatars', 'banners') and (storage.foldername(name))[1] = auth.uid()::text);
