-- B5.4 (Native Push Notifications): registered mobile devices.
--
-- One row per (expo push token): a token belongs to exactly one user at any
-- moment. When B signs in on a device that A used before, the registration
-- upsert rebinds the token to B — A's pushes can no longer reach this device.
-- Logout deletes/unlinks the row server-side (DELETE /api/push/device);
-- if that request is lost, the next login registration rebinds by token.
--
-- RLS: owner-only SELECT/INSERT/UPDATE/DELETE for authenticated; anon gets
-- nothing (explicit REVOKE). service_role bypasses RLS by design and is only
-- used inside protected server code — tokens are never exposed via public APIs.
--
-- `invalid` flag: set when Expo reports DeviceNotRegistered (ticket or
-- receipt). Invalid rows are excluded from dispatch until the device
-- re-registers with a fresh token.

create table if not exists public.push_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  expo_push_token text not null,
  device_id text not null,
  platform text not null default 'android' check (platform in ('android', 'ios')),
  project_id text,
  enabled boolean not null default true,
  invalid boolean not null default false,
  invalid_reason text,
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A token is unique globally: it IS the device. Rebinding on token conflict
-- is the account-switch safety mechanism described above.
create unique index if not exists push_devices_token_uidx
  on public.push_devices (expo_push_token);

create index if not exists push_devices_user_idx
  on public.push_devices (user_id, last_seen_at desc);

create index if not exists push_devices_user_device_idx
  on public.push_devices (user_id, device_id);

alter table public.push_devices enable row level security;

drop policy if exists push_devices_own_select on public.push_devices;
drop policy if exists push_devices_own_insert on public.push_devices;
drop policy if exists push_devices_own_update on public.push_devices;
drop policy if exists push_devices_own_delete on public.push_devices;

create policy push_devices_own_select on public.push_devices
  for select to authenticated
  using (auth.uid() = user_id);

create policy push_devices_own_insert on public.push_devices
  for insert to authenticated
  with check (auth.uid() = user_id);

create policy push_devices_own_update on public.push_devices
  for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy push_devices_own_delete on public.push_devices
  for delete to authenticated
  using (auth.uid() = user_id);

revoke all on table public.push_devices from anon;
grant select, insert, update, delete on table public.push_devices to authenticated;

comment on table public.push_devices is
  'B5.4: Expo push tokens bound to a user. Unique per token; rebind on account switch; invalid=true after DeviceNotRegistered.';
