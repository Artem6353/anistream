-- B5.4 (Native Push Notifications): per-user notification category toggles.
--
-- Lazy rows: absence means defaults (both categories OFF). Nobody is opted
-- into push silently — the user turns categories on in app settings, and the
-- dispatcher checks this table before every single send.
--
-- Categories map 1:1 to Android channels created by the mobile client:
--   new_episodes -> channel "new-episodes" (новые серии любимых тайтлов)
--   general      -> channel "general"      (системные уведомления AniNova)

create table if not exists public.notification_preferences (
  user_id uuid primary key references auth.users (id) on delete cascade,
  new_episodes boolean not null default false,
  general boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.notification_preferences enable row level security;

drop policy if exists notification_preferences_own_select on public.notification_preferences;
drop policy if exists notification_preferences_own_insert on public.notification_preferences;
drop policy if exists notification_preferences_own_update on public.notification_preferences;
drop policy if exists notification_preferences_own_delete on public.notification_preferences;

create policy notification_preferences_own_select on public.notification_preferences
  for select to authenticated
  using (auth.uid() = user_id);

create policy notification_preferences_own_insert on public.notification_preferences
  for insert to authenticated
  with check (auth.uid() = user_id);

create policy notification_preferences_own_update on public.notification_preferences
  for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy notification_preferences_own_delete on public.notification_preferences
  for delete to authenticated
  using (auth.uid() = user_id);

revoke all on table public.notification_preferences from anon;
grant select, insert, update, delete on table public.notification_preferences to authenticated;

comment on table public.notification_preferences is
  'B5.4: notification category toggles per user. Absent row = all off (no silent opt-in). Checked before every dispatch.';
