-- AniNova User Platform, направление C: центр уведомлений, персональные настройки
-- категорий/каналов, Web Push подписки, релиз-события каталога, очередь доставки
-- с ретраями/DLQ и блокировки/чекпоинты автоматизации.
--
-- Миграция аддитивная и идемпотентная: не меняет существующие таблицы и не удаляет
-- данные. Применяется только к aninova-staging (и локальной БД) после свежего бэкапа.
-- Продакшен-проект не упоминается и не затрагивается.

-- 1. Персональные настройки уведомлений: категория x канал x режим ---------------

create table if not exists public.notification_preferences (
  user_id uuid not null references auth.users(id) on delete cascade,
  category text not null check (category in ('follows', 'interactions', 'clubs', 'anime_releases', 'comics_releases', 'schedule', 'system')),
  channel text not null check (channel in ('in_app', 'push', 'email')),
  enabled boolean not null default true,
  mode text not null default 'instant' check (mode in ('instant', 'digest')),
  updated_at timestamptz not null default now(),
  primary key (user_id, category, channel)
);

-- 1a. Совместимость с унаследованной таблицей notification_preferences.
-- На managed staging до этой миграции уже существует старая таблица
-- (user_id, new_episodes, general, updated_at) с PK (user_id), созданная более
-- ранней миграцией. CREATE TABLE IF NOT EXISTS её не меняет, поэтому приводим
-- таблицу к целевой схеме C без потери данных: general → system (in_app),
-- new_episodes → anime_releases (in_app), PK (user_id) → (user_id, category, channel).
-- На чистой БД (и в PGlite-тестах) блок ничего не делает.
do $$
declare
  v_pk text;
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'notification_preferences' and column_name = 'new_episodes'
  ) then
    alter table public.notification_preferences add column if not exists category text;
    alter table public.notification_preferences add column if not exists channel text;
    alter table public.notification_preferences add column if not exists enabled boolean not null default true;
    alter table public.notification_preferences add column if not exists mode text not null default 'instant';
    -- Унаследованные NOT NULL-колонки получают значения по умолчанию, чтобы новые строки матрицы могли вставляться.
    alter table public.notification_preferences alter column new_episodes set default false;
    alter table public.notification_preferences alter column general set default false;
    alter table public.notification_preferences alter column updated_at set default now();

    -- general → system (in_app), флаг enabled сохраняется.
    update public.notification_preferences
       set category = 'system', channel = 'in_app', mode = 'instant', enabled = coalesce(general, true)
     where category is null;

    -- PK (user_id) → (user_id, category, channel).
    select c.conname into v_pk
      from pg_constraint c
     where c.conrelid = 'public.notification_preferences'::regclass
       and c.contype = 'p'
       and (select array_agg(at.attname::text order by k.ord)
              from unnest(c.conkey) with ordinality as k(attnum, ord)
              join pg_attribute at on at.attrelid = c.conrelid and at.attnum = k.attnum) = array['user_id'];
    if v_pk is not null then
      execute format('alter table public.notification_preferences drop constraint %I', v_pk);
    end if;
    if not exists (select 1 from pg_constraint where conrelid = 'public.notification_preferences'::regclass and contype = 'p') then
      alter table public.notification_preferences add constraint notification_preferences_pkey primary key (user_id, category, channel);
    end if;

    -- new_episodes → anime_releases (in_app), флаг enabled сохраняется.
    insert into public.notification_preferences (user_id, category, channel, enabled, mode, updated_at)
    select user_id, 'anime_releases', 'in_app', coalesce(new_episodes, true), 'instant', coalesce(updated_at, now())
      from public.notification_preferences
     where category = 'system'
    on conflict (user_id, category, channel) do nothing;

    alter table public.notification_preferences alter column category set not null;
    alter table public.notification_preferences alter column channel set not null;
    if not exists (select 1 from pg_constraint where conrelid = 'public.notification_preferences'::regclass and conname = 'notification_preferences_category_check') then
      alter table public.notification_preferences add constraint notification_preferences_category_check
        check (category in ('follows', 'interactions', 'clubs', 'anime_releases', 'comics_releases', 'schedule', 'system'));
    end if;
    if not exists (select 1 from pg_constraint where conrelid = 'public.notification_preferences'::regclass and conname = 'notification_preferences_channel_check') then
      alter table public.notification_preferences add constraint notification_preferences_channel_check
        check (channel in ('in_app', 'push', 'email'));
    end if;
    if not exists (select 1 from pg_constraint where conrelid = 'public.notification_preferences'::regclass and conname = 'notification_preferences_mode_check') then
      alter table public.notification_preferences add constraint notification_preferences_mode_check
        check (mode in ('instant', 'digest'));
    end if;
  end if;
end $$;

alter table public.notification_preferences enable row level security;

drop policy if exists notification_preferences_own_select on public.notification_preferences;
create policy notification_preferences_own_select on public.notification_preferences
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists notification_preferences_own_insert on public.notification_preferences;
create policy notification_preferences_own_insert on public.notification_preferences
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists notification_preferences_own_update on public.notification_preferences;
create policy notification_preferences_own_update on public.notification_preferences
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists notification_preferences_own_delete on public.notification_preferences;
create policy notification_preferences_own_delete on public.notification_preferences
  for delete to authenticated using (auth.uid() = user_id);

-- 2. Глобальные настройки доставки: тихие часы, часовой пояс, дайджест, лимиты --

create table if not exists public.user_notification_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  timezone text not null default 'Europe/Moscow' check (char_length(timezone) between 1 and 64),
  quiet_enabled boolean not null default false,
  quiet_start time not null default '23:00',
  quiet_end time not null default '08:00',
  digest_enabled boolean not null default false,
  digest_time time not null default '09:00',
  push_enabled boolean not null default false,
  email_enabled boolean not null default false,
  max_per_hour int not null default 12 check (max_per_hour between 1 and 1000),
  max_per_day int not null default 60 check (max_per_day between 1 and 5000),
  updated_at timestamptz not null default now()
);

alter table public.user_notification_settings enable row level security;

drop policy if exists user_notification_settings_own_select on public.user_notification_settings;
create policy user_notification_settings_own_select on public.user_notification_settings
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists user_notification_settings_own_insert on public.user_notification_settings;
create policy user_notification_settings_own_insert on public.user_notification_settings
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists user_notification_settings_own_update on public.user_notification_settings;
create policy user_notification_settings_own_update on public.user_notification_settings
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 3. Центр уведомлений ---------------------------------------------------------

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null,
  category text not null default 'system' check (category in ('follows', 'interactions', 'clubs', 'anime_releases', 'comics_releases', 'schedule', 'system')),
  title text not null,
  body text,
  link text,
  entity_kind text,
  entity_id text,
  dedupe_key text not null,
  priority text not null default 'normal' check (priority in ('normal', 'urgent')),
  scheduled_for timestamptz,
  read_at timestamptz,
  archived_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, dedupe_key)
);

create index if not exists notifications_user_created_idx
  on public.notifications (user_id, created_at desc) where cancelled_at is null;
create index if not exists notifications_user_unread_idx
  on public.notifications (user_id) where read_at is null and archived_at is null and cancelled_at is null;
create index if not exists notifications_user_unarchived_idx
  on public.notifications (user_id, created_at desc) where archived_at is null and cancelled_at is null;

alter table public.notifications enable row level security;

drop policy if exists notifications_own_select on public.notifications;
create policy notifications_own_select on public.notifications
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists notifications_own_update on public.notifications;
create policy notifications_own_update on public.notifications
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists notifications_own_delete on public.notifications;
create policy notifications_own_delete on public.notifications
  for delete to authenticated using (auth.uid() = user_id);

-- Вставка уведомлений — только через security definer функцию notifications_ingest
-- (service_role / триггеры). Прямой insert от anon/authenticated отклоняется RLS.

-- 4. Web Push подписки (мульти-устройство, привязка к аккаунту) -----------------

create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  device_label text,
  failure_count int not null default 0,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  disabled_at timestamptz,
  expired_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);
create index if not exists push_subscriptions_active_idx
  on public.push_subscriptions (user_id) where disabled_at is null and expired_at is null;

alter table public.push_subscriptions enable row level security;

drop policy if exists push_subscriptions_own_select on public.push_subscriptions;
create policy push_subscriptions_own_select on public.push_subscriptions
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists push_subscriptions_own_delete on public.push_subscriptions;
create policy push_subscriptions_own_delete on public.push_subscriptions
  for delete to authenticated using (auth.uid() = user_id);

-- Регистрация/перепривязка endpoint — через push_subscription_register (ниже).

-- 5. Дайджесты -----------------------------------------------------------------

create table if not exists public.notification_digests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  channel text not null check (channel in ('push', 'email')),
  batch_key text not null,
  scheduled_for timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'cancelled', 'skipped')),
  item_count int not null default 0,
  attempts int not null default 0,
  last_error text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, channel, batch_key)
);

alter table public.notification_digests enable row level security;

drop policy if exists notification_digests_own_select on public.notification_digests;
create policy notification_digests_own_select on public.notification_digests
  for select to authenticated using (auth.uid() = user_id);

-- 6. Очередь доставки внешних каналов (push/email) -----------------------------

create table if not exists public.notification_deliveries (
  id bigserial primary key,
  notification_id uuid not null references public.notifications(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  channel text not null check (channel in ('push', 'email')),
  status text not null default 'pending' check (status in ('pending', 'scheduled', 'sending', 'sent', 'failed', 'dead', 'cancelled', 'skipped')),
  attempts int not null default 0,
  max_attempts int not null default 5 check (max_attempts between 1 and 12),
  scheduled_for timestamptz not null default now(),
  next_attempt_at timestamptz,
  digest_id uuid references public.notification_digests(id) on delete set null,
  push_subscription_id uuid references public.push_subscriptions(id) on delete set null,
  dedupe_key text not null unique,
  locked_at timestamptz,
  locked_by text,
  lock_expires_at timestamptz,
  last_error text,
  provider_message_id text,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists notification_deliveries_due_idx
  on public.notification_deliveries (status, scheduled_for) where status in ('pending', 'failed');
create index if not exists notification_deliveries_user_idx
  on public.notification_deliveries (user_id, created_at desc);
create index if not exists notification_deliveries_notification_idx
  on public.notification_deliveries (notification_id);
create index if not exists notification_deliveries_digest_idx
  on public.notification_deliveries (digest_id) where digest_id is not null;

alter table public.notification_deliveries enable row level security;

drop policy if exists notification_deliveries_own_select on public.notification_deliveries;
create policy notification_deliveries_own_select on public.notification_deliveries
  for select to authenticated using (auth.uid() = user_id);

-- 7. Релиз-события каталога (аниме + комиксы через публичные гейты) -------------

create table if not exists public.release_events (
  id bigserial primary key,
  work_kind text not null check (work_kind in ('anime', 'comics')),
  work_id text not null,
  unit_type text not null check (unit_type in ('episode', 'season', 'movie', 'ova', 'ona', 'special', 'chapter', 'volume', 'work', 'text')),
  unit_number int,
  event_type text not null check (event_type in ('release', 'expected', 'schedule_change', 'new_work', 'text_update')),
  title text not null,
  link text,
  scheduled_for timestamptz not null,
  event_key text not null unique,
  source text not null default 'catalog',
  payload jsonb not null default '{}'::jsonb,
  discovered_at timestamptz not null default now(),
  processed_at timestamptz,
  cancelled_at timestamptz
);

create index if not exists release_events_pending_idx
  on public.release_events (processed_at) where processed_at is null and cancelled_at is null;
create index if not exists release_events_scheduled_idx on public.release_events (scheduled_for);
create index if not exists release_events_work_idx on public.release_events (work_kind, work_id);

alter table public.release_events enable row level security;
-- Политик для anon/authenticated нет: чтение/запись только service_role.

-- 8. Автоматизация: запуски, блокировки, чекпоинты, DLQ -------------------------

create table if not exists public.automation_runs (
  id bigserial primary key,
  job text not null,
  run_key text not null,
  status text not null default 'running' check (status in ('running', 'succeeded', 'partial', 'failed', 'skipped')),
  worker text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  lease_expires_at timestamptz,
  processed int not null default 0,
  created_count int not null default 0,
  sent_count int not null default 0,
  skipped_count int not null default 0,
  failed_count int not null default 0,
  dead_count int not null default 0,
  cursor jsonb not null default '{}'::jsonb,
  errors jsonb not null default '[]'::jsonb
);

create index if not exists automation_runs_job_started_idx on public.automation_runs (job, started_at desc);

create table if not exists public.automation_locks (
  name text primary key,
  holder text not null,
  locked_until timestamptz not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.automation_checkpoints (
  job text primary key,
  cursor jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.automation_dead_letters (
  id bigserial primary key,
  job text not null,
  item_key text not null,
  payload jsonb not null default '{}'::jsonb,
  error text,
  attempts int not null default 1,
  failed_at timestamptz not null default now(),
  replayed_at timestamptz,
  unique (job, item_key)
);

alter table public.automation_runs enable row level security;
alter table public.automation_locks enable row level security;
alter table public.automation_checkpoints enable row level security;
alter table public.automation_dead_letters enable row level security;
-- Политик для anon/authenticated нет: доступ только у service_role.

-- 9. Функции -------------------------------------------------------------------

-- 9.1. Регистрация Web Push подписки текущего пользователя (upsert по endpoint).
create or replace function public.push_subscription_register(
  p_endpoint text,
  p_p256dh text,
  p_auth text,
  p_user_agent text default null,
  p_label text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_endpoint text := btrim(coalesce(p_endpoint, ''));
  v_p256dh text := btrim(coalesce(p_p256dh, ''));
  v_auth text := btrim(coalesce(p_auth, ''));
  v_id uuid;
  v_count int;
begin
  if v_uid is null then
    raise exception 'authentication required';
  end if;
  if char_length(v_endpoint) < 12 or char_length(v_endpoint) > 2048 or v_endpoint !~ '^https://' then
    raise exception 'invalid endpoint';
  end if;
  if char_length(v_p256dh) < 40 or char_length(v_p256dh) > 200 or v_p256dh !~ '^[A-Za-z0-9_+/=-]+$' then
    raise exception 'invalid key';
  end if;
  if char_length(v_auth) < 12 or char_length(v_auth) > 100 or v_auth !~ '^[A-Za-z0-9_+/=-]+$' then
    raise exception 'invalid key';
  end if;
  select count(*) into v_count
    from public.push_subscriptions s
   where s.user_id = v_uid and s.endpoint <> v_endpoint;
  if v_count >= 10 then
    raise exception 'too many subscriptions';
  end if;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, device_label)
  values (
    v_uid, v_endpoint, v_p256dh, v_auth,
    left(coalesce(p_user_agent, ''), 300),
    left(nullif(btrim(coalesce(p_label, '')), ''), 60)
  )
  on conflict (endpoint) do update
    set user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        user_agent = excluded.user_agent,
        device_label = excluded.device_label,
        failure_count = 0,
        disabled_at = null,
        expired_at = null,
        updated_at = now()
  returning id into v_id;
  return jsonb_build_object('id', v_id);
end $$;

revoke all on function public.push_subscription_register(text, text, text, text, text) from public, anon;
grant execute on function public.push_subscription_register(text, text, text, text, text) to authenticated;

-- 9.2. Внутренние хелперы (недоступны клиентам).

create or replace function public.notifications_try_uuid(p_text text) returns uuid
language plpgsql
immutable
set search_path = pg_catalog, pg_temp
as $$
begin
  if p_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return p_text::uuid;
  end if;
  return null;
exception when others then
  return null;
end $$;

-- Блокировки появляются в направлении B (user_blocks); если таблицы ещё нет —
-- блокировок нет. Динамический SQL, чтобы миграция C не зависела от B.
create or replace function public.notifications_blocked(p_a uuid, p_b uuid) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_blocked boolean := false;
begin
  if p_a is null or p_b is null or p_a = p_b then
    return false;
  end if;
  if to_regclass('public.user_blocks') is null then
    return false;
  end if;
  begin
    execute 'select exists (select 1 from public.user_blocks ub where (ub.blocker_id = $1 and ub.blocked_id = $2) or (ub.blocker_id = $2 and ub.blocked_id = $1))'
      into v_blocked using p_a, p_b;
  exception when others then
    v_blocked := false;
  end;
  return coalesce(v_blocked, false);
end $$;

revoke all on function public.notifications_try_uuid(text) from public, anon, authenticated;
revoke all on function public.notifications_blocked(uuid, uuid) from public, anon, authenticated;

-- 9.3. Постановка уведомления в очередь: дедупликация, настройки категории/канала,
-- тихие часы (часовой пояс пользователя, DST через AT TIME ZONE), дайджест,
-- лимиты частоты. in_app создаётся всегда (если не дубликат), внешние каналы —
-- только при включённых настройках и наличии подписок.
create or replace function public.notifications_ingest(
  p_user_id uuid,
  p_type text,
  p_category text,
  p_title text,
  p_body text default null,
  p_link text default null,
  p_entity_kind text default null,
  p_entity_id text default null,
  p_dedupe_key text default null,
  p_priority text default 'normal',
  p_scheduled_for timestamptz default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_type text := coalesce(nullif(btrim(p_type), ''), 'system');
  v_cat text := coalesce(nullif(btrim(p_category), ''), 'system');
  v_priority text := case when p_priority = 'urgent' then 'urgent' else 'normal' end;
  v_key text := coalesce(nullif(btrim(p_dedupe_key), ''), 'auto:' || v_type || ':' || gen_random_uuid()::text);
  v_link text := nullif(btrim(coalesce(p_link, '')), '');
  v_title text := left(coalesce(nullif(btrim(p_title), ''), 'AniNova'), 160);
  v_body text := left(nullif(btrim(coalesce(p_body, '')), ''), 400);
  v_timezone text := 'Europe/Moscow';
  v_quiet_enabled boolean := false;
  v_quiet_start time := '23:00';
  v_quiet_end time := '08:00';
  v_digest_enabled boolean := false;
  v_digest_time time := '09:00';
  v_push_enabled boolean := false;
  v_email_enabled boolean := false;
  v_max_hour int := 12;
  v_max_day int := 60;
  v_local_ts timestamp;
  v_local_date date;
  v_local_time time;
  v_quiet boolean := false;
  v_send_at timestamptz;
  v_id uuid;
  v_channel text;
  v_enabled boolean;
  v_mode text;
  v_hour_count int;
  v_day_count int;
  v_digest_id uuid;
  v_digest_at timestamptz;
  v_batch_key text;
  v_delivery_key text;
  v_sub_id uuid;
  v_push_subs int;
  v_scheduled timestamptz;
begin
  if p_user_id is null then
    return jsonb_build_object('ok', false, 'created', false, 'reason', 'no_user');
  end if;
  if v_cat not in ('follows', 'interactions', 'clubs', 'anime_releases', 'comics_releases', 'schedule', 'system') then
    v_cat := 'system';
  end if;
  if char_length(v_key) > 200 then
    return jsonb_build_object('ok', false, 'created', false, 'reason', 'invalid_dedupe_key');
  end if;
  -- Внутренние ссылки: только относительные пути этого же сайта.
  if v_link is not null and (
    left(v_link, 1) <> '/' or left(v_link, 2) = '//' or position(chr(92) in v_link) > 0 or char_length(v_link) > 300
  ) then
    v_link := null;
  end if;

  select s.timezone, s.quiet_enabled, s.quiet_start, s.quiet_end, s.digest_enabled, s.digest_time,
         s.push_enabled, s.email_enabled, s.max_per_hour, s.max_per_day
    into v_timezone, v_quiet_enabled, v_quiet_start, v_quiet_end, v_digest_enabled, v_digest_time,
         v_push_enabled, v_email_enabled, v_max_hour, v_max_day
    from public.user_notification_settings s
   where s.user_id = p_user_id;
  if not found then
    select nullif(btrim(p.timezone), '') into v_timezone from public.profiles p where p.user_id = p_user_id;
    v_timezone := coalesce(v_timezone, 'Europe/Moscow');
  end if;

  -- Неизвестная IANA-зона не должна ронять обработку события.
  begin
    perform v_now at time zone v_timezone;
  exception when others then
    v_timezone := 'Europe/Moscow';
  end;

  insert into public.notifications (user_id, type, category, title, body, link, entity_kind, entity_id, dedupe_key, priority, scheduled_for)
  values (
    p_user_id, v_type, v_cat, v_title, v_body, v_link,
    left(nullif(btrim(coalesce(p_entity_kind, '')), ''), 40),
    left(nullif(btrim(coalesce(p_entity_id, '')), ''), 160),
    v_key, v_priority, p_scheduled_for
  )
  on conflict (user_id, dedupe_key) do nothing
  returning id into v_id;

  if v_id is null then
    return jsonb_build_object('ok', true, 'created', false, 'reason', 'duplicate');
  end if;

  -- Частотные лимиты применяются к внешним каналам; in_app уведомление уже создано.
  select count(*) into v_hour_count from public.notifications n
   where n.user_id = p_user_id and n.created_at >= v_now - interval '1 hour' and n.cancelled_at is null;
  select count(*) into v_day_count from public.notifications n
   where n.user_id = p_user_id and n.created_at >= v_now - interval '1 day' and n.cancelled_at is null;
  if v_hour_count > v_max_hour or v_day_count > v_max_day then
    return jsonb_build_object('ok', true, 'created', true, 'id', v_id, 'reason', 'rate_limited');
  end if;

  -- Тихие часы: локальное время пользователя в его часовом поясе.
  v_local_ts := v_now at time zone v_timezone;
  v_local_date := v_local_ts::date;
  v_local_time := v_local_ts::time;
  if v_quiet_enabled and v_priority <> 'urgent' then
    if v_quiet_start <= v_quiet_end then
      v_quiet := v_local_time >= v_quiet_start and v_local_time < v_quiet_end;
    else
      v_quiet := v_local_time >= v_quiet_start or v_local_time < v_quiet_end;
    end if;
  end if;
  if v_quiet then
    v_send_at := ((v_local_date + case when v_local_time >= v_quiet_end then interval '1 day' else interval '0' end + v_quiet_end::interval) at time zone v_timezone);
  end if;

  v_scheduled := greatest(v_now, coalesce(v_send_at, v_now), coalesce(p_scheduled_for, v_now));

  foreach v_channel in array array['push', 'email'] loop
    v_enabled := null;
    v_mode := 'instant';
    select p.enabled, p.mode into v_enabled, v_mode
      from public.notification_preferences p
     where p.user_id = p_user_id and p.category = v_cat and p.channel = v_channel;
    if v_enabled is null then
      v_enabled := false;
      v_mode := 'instant';
    end if;
    if v_channel = 'push' and not v_push_enabled then
      v_enabled := false;
    end if;
    if v_channel = 'email' and not v_email_enabled then
      v_enabled := false;
    end if;
    continue when not v_enabled;

    if v_channel = 'push' then
      select count(*) into v_push_subs from public.push_subscriptions s
       where s.user_id = p_user_id and s.disabled_at is null and s.expired_at is null;
      continue when v_push_subs = 0;
    end if;

    if v_mode = 'digest' and v_digest_enabled and v_priority <> 'urgent' then
      v_digest_at := ((v_local_date + case when v_local_time >= v_digest_time then interval '1 day' else interval '0' end + v_digest_time::interval) at time zone v_timezone);
      v_batch_key := v_channel || ':' || to_char(
        v_local_date + case when v_local_time >= v_digest_time then 1 else 0 end, 'YYYY-MM-DD'
      ) || ':' || to_char(v_digest_time, 'HH24:MI');
      insert into public.notification_digests (user_id, channel, batch_key, scheduled_for)
      values (p_user_id, v_channel, v_batch_key, v_digest_at)
      on conflict (user_id, channel, batch_key) do update set updated_at = now()
      returning id into v_digest_id;

      if v_channel = 'push' then
        for v_sub_id in
          select s.id from public.push_subscriptions s
           where s.user_id = p_user_id and s.disabled_at is null and s.expired_at is null
        loop
          v_delivery_key := v_id::text || ':push:' || v_sub_id::text;
          insert into public.notification_deliveries
            (notification_id, user_id, channel, status, scheduled_for, digest_id, push_subscription_id, dedupe_key)
          values (v_id, p_user_id, 'push', 'scheduled', v_digest_at, v_digest_id, v_sub_id, v_delivery_key)
          on conflict (dedupe_key) do nothing;
        end loop;
      else
        v_delivery_key := v_id::text || ':email';
        insert into public.notification_deliveries
          (notification_id, user_id, channel, status, scheduled_for, digest_id, dedupe_key)
        values (v_id, p_user_id, 'email', 'scheduled', v_digest_at, v_digest_id, v_delivery_key)
        on conflict (dedupe_key) do nothing;
      end if;
    else
      if v_channel = 'push' then
        for v_sub_id in
          select s.id from public.push_subscriptions s
           where s.user_id = p_user_id and s.disabled_at is null and s.expired_at is null
        loop
          v_delivery_key := v_id::text || ':push:' || v_sub_id::text;
          insert into public.notification_deliveries
            (notification_id, user_id, channel, status, scheduled_for, push_subscription_id, dedupe_key)
          values (v_id, p_user_id, 'push', 'pending', v_scheduled, v_sub_id, v_delivery_key)
          on conflict (dedupe_key) do nothing;
        end loop;
      else
        v_delivery_key := v_id::text || ':email';
        insert into public.notification_deliveries
          (notification_id, user_id, channel, status, scheduled_for, dedupe_key)
        values (v_id, p_user_id, 'email', 'pending', v_scheduled, v_delivery_key)
        on conflict (dedupe_key) do nothing;
      end if;
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'created', true, 'id', v_id, 'scheduled_for', v_scheduled);
end $$;

revoke all on function public.notifications_ingest(uuid, text, text, text, text, text, text, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.notifications_ingest(uuid, text, text, text, text, text, text, text, text, text, timestamptz) to service_role;

-- 9.4. Отмена устаревших уведомлений и доставок (например, ожидаемый релиз
-- перенесён или уже прошёл). Возвращает число отменённых уведомлений.
create or replace function public.notifications_cancel_stale(p_now timestamptz default now()) returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count int := 0;
begin
  with stale as (
    update public.notifications n
       set cancelled_at = p_now
     where n.cancelled_at is null
       and n.type in ('expected_release', 'schedule_change')
       and n.category in ('anime_releases', 'comics_releases', 'schedule')
       and n.created_at < p_now - interval '3 days'
       and n.entity_kind in ('episode', 'chapter', 'volume', 'work')
       and n.read_at is null
    returning n.id
  )
  select count(*) into v_count from stale;

  update public.notification_deliveries d
     set status = 'cancelled', completed_at = p_now, updated_at = p_now
    from public.notifications n
   where n.id = d.notification_id
     and n.cancelled_at is not null
     and d.status in ('pending', 'scheduled', 'failed');

  update public.notification_digests g
     set status = 'cancelled', updated_at = p_now
   where g.status = 'pending'
     and g.scheduled_for < p_now - interval '2 days';

  return v_count;
end $$;

revoke all on function public.notifications_cancel_stale(timestamptz) from public, anon, authenticated;
grant execute on function public.notifications_cancel_stale(timestamptz) to service_role;

-- 9.5. Автоматизация: распределённая блокировка, захват доставок, завершение.

create or replace function public.automation_try_lock(
  p_name text,
  p_holder text,
  p_ttl_seconds int default 300
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ttl int := greatest(10, least(coalesce(p_ttl_seconds, 300), 3600));
begin
  insert into public.automation_locks (name, holder, locked_until, updated_at)
  values (left(p_name, 80), left(p_holder, 120), now() + make_interval(secs => v_ttl), now())
  on conflict (name) do update
    set holder = excluded.holder,
        locked_until = excluded.locked_until,
        updated_at = now()
    where public.automation_locks.locked_until < now()
       or public.automation_locks.holder = excluded.holder;
  return found;
end $$;

create or replace function public.automation_unlock(p_name text, p_holder text) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.automation_locks
   where name = p_name and holder = p_holder;
  return found;
end $$;

-- Захват пачки доставок: pending/failed с наступившим временем, а также
-- «зависшие» sending с истёкшим lock (упавший воркер). FOR UPDATE SKIP LOCKED
-- защищает от параллельной обработки; отменённые уведомления не захватываются.
create or replace function public.automation_claim_deliveries(
  p_limit int default 25,
  p_worker text default 'worker',
  p_lock_seconds int default 120
) returns setof public.notification_deliveries
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit int := greatest(1, least(coalesce(p_limit, 25), 200));
  v_lock int := greatest(10, least(coalesce(p_lock_seconds, 120), 900));
begin
  return query
  with candidates as (
    select d.id
      from public.notification_deliveries d
      join public.notifications n on n.id = d.notification_id
     where n.cancelled_at is null
       and (
         (d.status in ('pending', 'failed')
           and d.scheduled_for <= now()
           and (d.next_attempt_at is null or d.next_attempt_at <= now()))
         or (d.status = 'sending' and d.lock_expires_at is not null and d.lock_expires_at < now())
       )
     order by d.scheduled_for asc, d.id asc
     limit v_limit
     for update of d skip locked
  )
  update public.notification_deliveries d
     set status = 'sending',
         locked_at = now(),
         locked_by = left(coalesce(p_worker, 'worker'), 120),
         lock_expires_at = now() + make_interval(secs => v_lock),
         updated_at = now()
    from candidates c
   where d.id = c.id
  returning d.*;
end $$;

revoke all on function public.automation_try_lock(text, text, int) from public, anon, authenticated;
revoke all on function public.automation_unlock(text, text) from public, anon, authenticated;
revoke all on function public.automation_claim_deliveries(int, text, int) from public, anon, authenticated;
grant execute on function public.automation_try_lock(text, text, int) to service_role;
grant execute on function public.automation_unlock(text, text) to service_role;
grant execute on function public.automation_claim_deliveries(int, text, int) to service_role;

-- 9.6. Триггеры социальных событий: подписки/заявки, реакции, комментарии/ответы,
-- сообщения клубов. Совместимы с A и B: status у follows, kind/is_spoiler/reply_to_id
-- у reviews читаются через to_jsonb(NEW), поэтому отсутствие колонок не ломает триггер.

create or replace function public.notifications_on_follow() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_new_status text := coalesce(to_jsonb(new)->>'status', 'accepted');
  v_old_status text := case when tg_op = 'UPDATE' then coalesce(to_jsonb(old)->>'status', 'accepted') else null end;
  v_actor text;
  v_target text;
begin
  if tg_op = 'UPDATE' then
    if v_old_status = 'pending' and v_new_status = 'accepted' then
      if public.notifications_blocked(new.follower_id, new.following_id) then
        return new;
      end if;
      select coalesce(nullif(p.username, ''), 'Пользователь') into v_target from public.profiles p where p.user_id = new.following_id;
      perform public.notifications_ingest(
        p_user_id := new.follower_id,
        p_type := 'follow_accepted',
        p_category := 'follows',
        p_title := 'Заявка на подписку принята',
        p_body := 'Теперь вы подписаны на ' || coalesce(v_target, 'пользователя'),
        p_link := '/profile',
        p_entity_kind := 'user',
        p_dedupe_key := 'followok:' || new.follower_id::text || ':' || new.following_id::text
      );
    end if;
    return new;
  end if;

  if public.notifications_blocked(new.follower_id, new.following_id) then
    return new;
  end if;
  select coalesce(nullif(p.username, ''), 'Пользователь') into v_actor from public.profiles p where p.user_id = new.follower_id;
  if v_new_status = 'pending' then
    perform public.notifications_ingest(
      p_user_id := new.following_id,
      p_type := 'follow_request',
      p_category := 'follows',
      p_title := 'Новая заявка в подписчики',
      p_body := coalesce(v_actor, 'Пользователь') || ' хочет подписаться на ваш профиль',
      p_link := '/profile',
      p_entity_kind := 'user',
      p_dedupe_key := 'followreq:' || new.follower_id::text || ':' || new.following_id::text
    );
  else
    perform public.notifications_ingest(
      p_user_id := new.following_id,
      p_type := 'new_follower',
      p_category := 'follows',
      p_title := 'Новый подписчик',
      p_body := coalesce(v_actor, 'Пользователь') || ' подписался на ваш профиль',
      p_link := '/profile/' || coalesce(v_actor, ''),
      p_entity_kind := 'user',
      p_dedupe_key := 'follow:' || new.follower_id::text || ':' || new.following_id::text
    );
  end if;
  return new;
end $$;

drop trigger if exists notifications_follows_ai on public.follows;
create trigger notifications_follows_ai after insert on public.follows
  for each row execute function public.notifications_on_follow();
drop trigger if exists notifications_follows_au on public.follows;
create trigger notifications_follows_au after update on public.follows
  for each row execute function public.notifications_on_follow();

create or replace function public.notifications_on_reaction() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid;
  v_author uuid;
  v_review jsonb;
  v_actor_name text;
  v_work text;
  v_kind text;
begin
  if tg_op = 'UPDATE' and old.kind = new.kind then
    return new;
  end if;
  v_actor := public.notifications_try_uuid(new.user_id);
  if v_actor is null then
    return new;
  end if;
  begin
    select to_jsonb(r) into v_review from public.reviews r where r.id = new.review_id;
  exception when others then
    return new;
  end;
  if v_review is null then
    return new;
  end if;
  v_author := public.notifications_try_uuid(v_review->>'user_id');
  if v_author is null or v_author = v_actor then
    return new;
  end if;
  if public.notifications_blocked(v_actor, v_author) then
    return new;
  end if;
  select coalesce(nullif(p.username, ''), 'Пользователь') into v_actor_name from public.profiles p where p.user_id = v_actor;
  v_work := coalesce(v_review->>'slug', '');
  v_kind := coalesce(v_review->>'kind', 'anime');
  perform public.notifications_ingest(
    p_user_id := v_author,
    p_type := 'review_reaction',
    p_category := 'interactions',
    p_title := 'Новая реакция на ваш отзыв',
    p_body := coalesce(v_actor_name, 'Пользователь') ||
      case when new.kind = 'like' then ' отметил ваш отзыв полезным' else ' не согласен с вашим отзывом' end,
    p_link := case when v_kind = 'comics' or v_work = '' then '/reviews' else '/anime/' || v_work end,
    p_entity_kind := 'review',
    p_entity_id := new.review_id,
    p_dedupe_key := 'reaction:' || new.review_id || ':' || new.user_id
  );
  return new;
end $$;

drop trigger if exists notifications_reactions_ai on public.review_reactions;
create trigger notifications_reactions_ai after insert on public.review_reactions
  for each row execute function public.notifications_on_reaction();
drop trigger if exists notifications_reactions_au on public.review_reactions;
create trigger notifications_reactions_au after update of kind on public.review_reactions
  for each row execute function public.notifications_on_reaction();

create or replace function public.notifications_on_review() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row jsonb := to_jsonb(new);
  v_parent text := coalesce(v_row->>'parent', '');
  v_reply_to text := coalesce(v_row->>'reply_to_id', '');
  v_actor uuid;
  v_root jsonb;
  v_target_row jsonb;
  v_target uuid;
  v_actor_name text;
  v_preview text;
  v_kind text;
  v_slug text;
  v_link text;
begin
  if v_parent = '' then
    return new; -- отзыв/оценка, а не комментарий
  end if;
  if coalesce(v_row->>'deleted_at', '') <> '' then
    return new;
  end if;
  v_actor := public.notifications_try_uuid(v_row->>'user_id');
  if v_actor is null then
    return new; -- legacy-записи без uuid не уведомляют
  end if;
  begin
    select to_jsonb(r) into v_root from public.reviews r where r.id = v_parent;
  exception when others then
    return new;
  end;
  if v_root is null then
    return new;
  end if;
  v_kind := coalesce(v_root->>'kind', 'anime');
  v_slug := coalesce(v_root->>'slug', '');
  if lower(coalesce(v_row->>'is_spoiler', 'false')) = 'true' then
    v_preview := 'Сообщение со спойлером скрыто';
  else
    v_preview := left(regexp_replace(coalesce(v_row->>'text', ''), '\s+', ' ', 'g'), 120);
  end if;
  select coalesce(nullif(p.username, ''), 'Пользователь') into v_actor_name from public.profiles p where p.user_id = v_actor;
  v_link := case when v_kind = 'comics' or v_slug = '' then '/reviews' else '/anime/' || v_slug end;

  if v_reply_to <> '' then
    begin
      select to_jsonb(r) into v_target_row from public.reviews r where r.id = v_reply_to and r.parent = v_parent;
    exception when others then
      v_target_row := null;
    end;
    if v_target_row is null then
      v_reply_to := '';
    end if;
  end if;

  if v_reply_to <> '' then
    v_target := public.notifications_try_uuid(v_target_row->>'user_id');
    if v_target is null or v_target = v_actor or public.notifications_blocked(v_actor, v_target) then
      return new;
    end if;
    perform public.notifications_ingest(
      p_user_id := v_target,
      p_type := 'reply',
      p_category := 'interactions',
      p_title := 'Ответ на ваш комментарий',
      p_body := coalesce(v_actor_name, 'Пользователь') || ': ' || v_preview,
      p_link := v_link,
      p_entity_kind := 'review',
      p_entity_id := v_parent,
      p_dedupe_key := 'reply:' || new.id
    );
  else
    v_target := public.notifications_try_uuid(v_root->>'user_id');
    if v_target is null or v_target = v_actor or public.notifications_blocked(v_actor, v_target) then
      return new;
    end if;
    perform public.notifications_ingest(
      p_user_id := v_target,
      p_type := 'comment',
      p_category := 'interactions',
      p_title := 'Новый комментарий к вашему отзыву',
      p_body := coalesce(v_actor_name, 'Пользователь') || ': ' || v_preview,
      p_link := v_link,
      p_entity_kind := 'review',
      p_entity_id := v_parent,
      p_dedupe_key := 'comment:' || new.id
    );
  end if;
  return new;
end $$;

drop trigger if exists notifications_reviews_ai on public.reviews;
create trigger notifications_reviews_ai after insert on public.reviews
  for each row execute function public.notifications_on_review();

create or replace function public.notifications_on_club_post() returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := new.author_id;
  v_club jsonb;
  v_club_name text;
  v_slug text;
  v_actor_name text;
  v_preview text;
  v_member uuid;
begin
  if v_actor is null or new.club_id is null then
    return new;
  end if;
  begin
    select to_jsonb(c) into v_club from public.clubs c where c.id = new.club_id;
  exception when others then
    return new;
  end;
  if v_club is null then
    return new;
  end if;
  v_slug := coalesce(v_club->>'slug', '');
  v_club_name := coalesce(nullif(v_club->>'name', ''), 'Клуб');
  select coalesce(nullif(p.username, ''), 'Пользователь') into v_actor_name from public.profiles p where p.user_id = v_actor;
  v_preview := left(regexp_replace(coalesce(new.text, ''), '\s+', ' ', 'g'), 120);
  for v_member in
    select m.user_id from public.club_members m where m.club_id = new.club_id and m.user_id is not null
  loop
    continue when v_member = v_actor;
    continue when public.notifications_blocked(v_actor, v_member);
    perform public.notifications_ingest(
      p_user_id := v_member,
      p_type := 'club_post',
      p_category := 'clubs',
      p_title := 'Новое сообщение в клубе «' || left(v_club_name, 80) || '»',
      p_body := coalesce(v_actor_name, 'Участник') || ': ' || v_preview,
      p_link := case when v_slug <> '' then '/clubs/' || v_slug else '/clubs' end,
      p_entity_kind := 'club_post',
      p_entity_id := new.id::text,
      p_dedupe_key := 'clubpost:' || new.id::text || ':' || v_member::text
    );
  end loop;
  return new;
end $$;

drop trigger if exists notifications_club_posts_ai on public.club_posts;
create trigger notifications_club_posts_ai after insert on public.club_posts
  for each row execute function public.notifications_on_club_post();
