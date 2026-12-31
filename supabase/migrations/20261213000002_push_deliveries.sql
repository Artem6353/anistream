-- B5.4 (Native Push Notifications): delivery log + idempotency.
--
-- One row per (event, user, device). The UNIQUE (idempotency_key) constraint
-- makes replays safe: sync-episodes can fire the same "new episode" event
-- twice, but the second attempt hits a constraint violation and is skipped
-- instead of double-notifying the user.
--
-- Ticket is stored when Expo accepts the message; the receipt is checked
-- ~15 minutes later by scripts/check-push-receipts.mjs and recorded here.
-- A receipt error DeviceNotRegistered flags the device row invalid.
--
-- This table is server-internal: RLS is enabled but intentionally has NO
-- policies for authenticated/anon (deny-all for Data API roles). Only
-- service_role (protected server env) and the owner can read/write it.
-- Delivery rows reference a user, but users never query them directly —
-- the owner's own delivery history is not a product surface in B5.4.

create table if not exists public.push_deliveries (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null,
  event_type text not null check (event_type in ('new_episode', 'general', 'test')),
  user_id uuid not null references auth.users (id) on delete cascade,
  device_id uuid references public.push_devices (id) on delete set null,
  expo_push_token text not null,
  title text not null,
  body text not null,
  data jsonb not null default '{}'::jsonb,
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'ticket_error', 'delivered', 'receipt_error', 'invalid_token', 'skipped')),
  ticket_id text,
  ticket_error text,
  receipt_status text,
  receipt_error text,
  attempts int not null default 0,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  receipt_checked_at timestamptz
);

create unique index if not exists push_deliveries_idempotency_uidx
  on public.push_deliveries (idempotency_key);

create index if not exists push_deliveries_pending_receipt_idx
  on public.push_deliveries (created_at)
  where status = 'sent' and receipt_checked_at is null;

create index if not exists push_deliveries_user_idx
  on public.push_deliveries (user_id, created_at desc);

alter table public.push_deliveries enable row level security;

-- Deny-all for Data API roles by design. No INSERT/SELECT/UPDATE/DELETE
-- policies for authenticated or anon; grants are revoked explicitly below.
revoke all on table public.push_deliveries from anon, authenticated;

comment on table public.push_deliveries is
  'B5.4: server-internal delivery log. Unique idempotency_key = exactly-once notify. No Data API policies (service_role only).';
