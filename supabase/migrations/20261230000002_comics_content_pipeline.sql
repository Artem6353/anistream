-- ===========================================================================
-- Comics Content Pipeline M1 - migration 2: tables, internal schema, RPCs,
-- public views, storage policy.
-- Depends on 20261230000001_comics_rights_pipeline_fields.sql.
-- Spec: docs/superpowers/specs/2026-12-30-comics-content-pipeline-design.md
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 0. Pre-flight guard
-- ---------------------------------------------------------------------------
do $pre_guard$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'comic_rights' and column_name = 'import_id'
  ) then
    raise exception 'comics pipeline pre-flight failed: migration 1 (comic_rights.import_id) is not applied';
  end if;
  if exists (
    select 1 from pg_namespace where nspname = 'comics_internal'
      and exists (select 1 from pg_class c where c.relnamespace = pg_namespace.oid)
  ) then
    raise exception 'comics pipeline pre-flight failed: schema comics_internal already has objects';
  end if;
  if not exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    raise exception 'comics pipeline pre-flight failed: storage schema is missing';
  end if;
end
$pre_guard$;

-- ---------------------------------------------------------------------------
-- 1. Pipeline tables (spec 3.2). Closed by default: RLS on, no policies,
--    REVOKE ALL from public/anon/authenticated/service_role.
-- ---------------------------------------------------------------------------
create table public.comic_pipeline_actors (
  user_id uuid not null references auth.users (id) on delete restrict,
  role text not null,
  display_name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint comic_pipeline_actors_pkey primary key (user_id, role),
  constraint comic_pipeline_actors_role_check check (role in ('operator', 'rights_reviewer', 'publisher')),
  constraint comic_pipeline_actors_display_name_check check (char_length(btrim(display_name)) between 1 and 120)
);

create table public.comic_pipeline_imports (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references public.comic_works (id) on delete restrict,
  import_key text not null,
  schema_version integer not null default 1,
  status text not null default 'staged',
  manifest jsonb not null,
  manifest_sha256 text not null,
  imported_by uuid not null references auth.users (id) on delete restrict,
  imported_at timestamptz not null default now(),
  submitted_at timestamptz,
  rejected_at timestamptz,
  rejected_by uuid references auth.users (id) on delete restrict,
  rejection_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint comic_pipeline_imports_work_import_key unique (work_id, import_key),
  constraint comic_pipeline_imports_schema_version_check check (schema_version = 1),
  constraint comic_pipeline_imports_status_check check (status in ('staged', 'submitted', 'rejected')),
  constraint comic_pipeline_imports_manifest_check check (
    jsonb_typeof(manifest) = 'object' and pg_column_size(manifest) <= 262144
  ),
  constraint comic_pipeline_imports_manifest_sha_check check (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  constraint comic_pipeline_imports_import_key_len check (char_length(import_key) between 1 and 64)
);
create index comic_pipeline_imports_work_idx on public.comic_pipeline_imports (work_id);
create index comic_pipeline_imports_status_idx on public.comic_pipeline_imports (status);
create index comic_pipeline_imports_imported_by_idx on public.comic_pipeline_imports (imported_by);

create table public.comic_pipeline_import_items (
  id uuid primary key default gen_random_uuid(),
  import_id uuid not null references public.comic_pipeline_imports (id) on delete restrict,
  item_kind text not null,
  item_key text not null,
  entity_id uuid,
  data jsonb not null default '{}'::jsonb,
  constraint comic_pipeline_import_items_kind_check check (item_kind in ('source', 'chapter', 'page', 'text', 'right')),
  constraint comic_pipeline_import_items_key_check check (item_key ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  constraint comic_pipeline_import_items_unique_key unique (import_id, item_kind, item_key)
);
create index comic_pipeline_import_items_import_entity_idx on public.comic_pipeline_import_items (import_id, entity_id);
create index comic_pipeline_import_items_entity_idx on public.comic_pipeline_import_items (item_kind, entity_id);

create table public.comic_pipeline_requests (
  actor_key text not null,
  operation text not null,
  request_key text not null,
  request_hash text not null,
  result jsonb not null,
  created_at timestamptz not null default now(),
  constraint comic_pipeline_requests_pkey primary key (actor_key, operation, request_key),
  constraint comic_pipeline_requests_request_key_check check (char_length(request_key) between 8 and 120),
  constraint comic_pipeline_requests_request_hash_check check (request_hash ~ '^[a-f0-9]{64}$')
);

create table public.comic_pipeline_events (
  id bigint generated always as identity primary key,
  entity_type text not null,
  entity_id uuid not null,
  work_id uuid not null references public.comic_works (id) on delete restrict,
  action text not null,
  actor_uid uuid,
  actor_key text not null,
  actor_role text,
  actor_display text,
  request_key text not null,
  from_state jsonb not null default '{}'::jsonb,
  to_state jsonb not null default '{}'::jsonb,
  reason text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint comic_pipeline_events_entity_type_check check (
    entity_type in ('import', 'work', 'right', 'source', 'content', 'verification', 'publication')
  ),
  constraint comic_pipeline_events_request_key_check check (char_length(request_key) between 8 and 120),
  constraint comic_pipeline_events_from_state_check check (
    jsonb_typeof(from_state) = 'object' and pg_column_size(from_state) <= 8192
  ),
  constraint comic_pipeline_events_to_state_check check (
    jsonb_typeof(to_state) = 'object' and pg_column_size(to_state) <= 8192
  ),
  constraint comic_pipeline_events_reason_check check (reason is null or char_length(reason) <= 500),
  constraint comic_pipeline_events_details_check check (
    jsonb_typeof(details) = 'object' and pg_column_size(details) <= 16384
  ),
  constraint comic_pipeline_events_unique_action unique (entity_type, entity_id, action, request_key)
);
create index comic_pipeline_events_work_idx on public.comic_pipeline_events (work_id, created_at desc);
create index comic_pipeline_events_entity_idx on public.comic_pipeline_events (entity_type, entity_id, created_at);

create table public.comic_pipeline_verification_requests (
  id uuid primary key default gen_random_uuid(),
  chapter_id uuid not null references public.comic_chapters (id) on delete restrict,
  import_id uuid not null references public.comic_pipeline_imports (id) on delete restrict,
  content_kind text not null default 'images',
  status text not null default 'pending',
  requested_by uuid not null references auth.users (id) on delete restrict,
  requested_at timestamptz not null default now(),
  request_key text not null,
  expected jsonb not null,
  result jsonb,
  details jsonb,
  verified_at timestamptz,
  verified_by text,
  rejection_code text,
  constraint comic_pipeline_verification_requests_kind_check check (content_kind = 'images'),
  constraint comic_pipeline_verification_requests_status_check check (status in ('pending', 'confirmed', 'rejected', 'cancelled')),
  constraint comic_pipeline_verification_requests_request_key_check check (char_length(request_key) between 8 and 120),
  constraint comic_pipeline_verification_requests_expected_check check (jsonb_typeof(expected) = 'object')
);
create unique index comic_pipeline_verification_requests_one_pending_idx
  on public.comic_pipeline_verification_requests (chapter_id) where status = 'pending';
create index comic_pipeline_verification_requests_chapter_idx
  on public.comic_pipeline_verification_requests (chapter_id, requested_at desc);
create index comic_pipeline_verification_requests_import_idx
  on public.comic_pipeline_verification_requests (import_id);

-- updated_at touch triggers for tables that carry updated_at
drop trigger if exists comic_pipeline_actors_touch on public.comic_pipeline_actors;
create trigger comic_pipeline_actors_touch before update on public.comic_pipeline_actors
  for each row execute function public.comic_touch_updated_at();
drop trigger if exists comic_pipeline_imports_touch on public.comic_pipeline_imports;
create trigger comic_pipeline_imports_touch before update on public.comic_pipeline_imports
  for each row execute function public.comic_touch_updated_at();

-- imports: immutable identity/manifest columns
create or replace function public.comic_pipeline_imports_immutable()
returns trigger language plpgsql set search_path = public, pg_temp as $fn$
begin
  if new.manifest is distinct from old.manifest
     or new.manifest_sha256 is distinct from old.manifest_sha256
     or new.imported_by is distinct from old.imported_by
     or new.work_id is distinct from old.work_id
     or new.import_key is distinct from old.import_key then
    raise exception 'comic_pipeline_imports manifest and identity columns are immutable';
  end if;
  return new;
end $fn$;
drop trigger if exists comic_pipeline_imports_immutable_trg on public.comic_pipeline_imports;
create trigger comic_pipeline_imports_immutable_trg before update on public.comic_pipeline_imports
  for each row execute function public.comic_pipeline_imports_immutable();

-- events: append-only (row-level UPDATE/DELETE, statement-level TRUNCATE)
create or replace function public.comic_pipeline_events_append_only_row()
returns trigger language plpgsql set search_path = public, pg_temp as $fn$
begin
  raise exception 'comic_pipeline_events is append-only' using errcode = '55000';
end $fn$;
drop trigger if exists comic_pipeline_events_append_only_row_trg on public.comic_pipeline_events;
create trigger comic_pipeline_events_append_only_row_trg
  before update or delete on public.comic_pipeline_events
  for each row execute function public.comic_pipeline_events_append_only_row();

create or replace function public.comic_pipeline_events_append_only_truncate()
returns trigger language plpgsql set search_path = public, pg_temp as $fn$
begin
  raise exception 'comic_pipeline_events is append-only' using errcode = '55000';
end $fn$;
drop trigger if exists comic_pipeline_events_append_only_truncate_trg on public.comic_pipeline_events;
create trigger comic_pipeline_events_append_only_truncate_trg
  before truncate on public.comic_pipeline_events
  for each statement execute function public.comic_pipeline_events_append_only_truncate();

-- RLS + privileges: closed to everyone except owner (definer functions)
alter table public.comic_pipeline_actors enable row level security;
alter table public.comic_pipeline_imports enable row level security;
alter table public.comic_pipeline_import_items enable row level security;
alter table public.comic_pipeline_requests enable row level security;
alter table public.comic_pipeline_events enable row level security;
alter table public.comic_pipeline_verification_requests enable row level security;

revoke all on table
  public.comic_pipeline_actors,
  public.comic_pipeline_imports,
  public.comic_pipeline_import_items,
  public.comic_pipeline_requests,
  public.comic_pipeline_events,
  public.comic_pipeline_verification_requests
from public, anon, authenticated, service_role;

revoke all on sequence public.comic_pipeline_events_id_seq from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 2. comic_rights: FK import_id -> imports + supporting indexes
-- ---------------------------------------------------------------------------
alter table public.comic_rights drop constraint if exists comic_rights_import_id_fkey;
alter table public.comic_rights add constraint comic_rights_import_id_fkey
  foreign key (import_id) references public.comic_pipeline_imports (id) on delete restrict;

create index if not exists comic_rights_import_permission_idx
  on public.comic_rights (import_id, permission);

-- ---------------------------------------------------------------------------
-- 3. comic_chapter_texts: content hash and char count (NULL for legacy rows)
-- ---------------------------------------------------------------------------
alter table public.comic_chapter_texts
  add column if not exists content_sha256 text,
  add column if not exists char_count integer;

alter table public.comic_chapter_texts drop constraint if exists comic_chapter_texts_content_sha256_check;
alter table public.comic_chapter_texts add constraint comic_chapter_texts_content_sha256_check
  check (content_sha256 is null or content_sha256 ~ '^[a-f0-9]{64}$');
alter table public.comic_chapter_texts drop constraint if exists comic_chapter_texts_char_count_check;
alter table public.comic_chapter_texts add constraint comic_chapter_texts_char_count_check
  check (char_count is null or char_count > 0);

comment on column public.comic_chapter_texts.content_sha256 is
  'SHA-256 of the normalized stored text computed by comic_register_text; NULL for legacy rows.';
comment on column public.comic_chapter_texts.char_count is
  'char_length(content) at registration time; NULL for legacy rows.';

-- ---------------------------------------------------------------------------
-- 4. Internal schema (closed). service_role gets USAGE only (needed to call
--    verifier/expiry functions); user RPC helpers are only called by the
--    owner (postgres) through SECURITY DEFINER functions.
-- ---------------------------------------------------------------------------
create schema comics_internal;
revoke all on schema comics_internal from public, anon, authenticated;
revoke create on schema comics_internal from service_role;
grant usage on schema comics_internal to service_role;

-- ---------------------------------------------------------------------------
-- 5. Internal helpers (comics_internal). Not executable by client roles.
-- ---------------------------------------------------------------------------
create or replace function comics_internal.raise_error(p_code text, p_detail text default null)
returns void language plpgsql volatile set search_path = public, pg_temp as $fn$
declare v_state text;
begin
  v_state := case p_code
    when 'AUTH_REQUIRED' then '42501'
    when 'ROLE_REQUIRED' then '42501'
    when 'SELF_REVIEW_FORBIDDEN' then '42501'
    when 'FORBIDDEN_OWNERSHIP' then '42501'
    when 'FORBIDDEN' then '42501'
    when 'INVALID_ARGUMENT' then '22023'
    when 'MANIFEST_INVALID' then '22023'
    when 'INVALID_STATE' then '55000'
    when 'ALREADY_REVIEWED' then '55000'
    when 'ALREADY_PUBLISHED' then '55000'
    when 'NOT_PUBLISHED' then '55000'
    when 'GATE_FAILED' then '55000'
    when 'REQUEST_KEY_CONFLICT' then '23505'
    when 'CONTENT_LOCKED' then '55000'
    when 'CONTENT_REJECTED' then '55000'
    when 'NOT_FOUND' then 'P0002'
    when 'LEGACY_RIGHT' then '55000'
    when 'WORK_LIVE_EDIT_FORBIDDEN' then '55000'
    else 'P0001'
  end;
  raise exception using message = p_code, errcode = v_state, detail = coalesce(p_detail, '');
end $fn$;

create or replace function comics_internal.require_uid()
returns uuid language plpgsql stable set search_path = public, pg_temp as $fn$
declare v_uid uuid;
begin
  v_uid := auth.uid();
  if v_uid is null then
    perform comics_internal.raise_error('AUTH_REQUIRED');
  end if;
  return v_uid;
end $fn$;

create or replace function comics_internal.require_role(p_uid uuid, p_role text)
returns text language plpgsql stable set search_path = public, pg_temp as $fn$
declare v_display text;
begin
  select a.display_name into v_display
    from public.comic_pipeline_actors a
   where a.user_id = p_uid and a.role = p_role and a.is_active;
  if not found then
    perform comics_internal.raise_error('ROLE_REQUIRED', p_role);
  end if;
  return v_display;
end $fn$;

create or replace function comics_internal.check_request_key(p_request_key text)
returns void language plpgsql immutable set search_path = public, pg_temp as $fn$
begin
  if p_request_key is null or char_length(p_request_key) not between 8 and 120 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'request_key must be 8..120 characters');
  end if;
end $fn$;

create or replace function comics_internal.actor_key(p_uid uuid)
returns text language sql immutable set search_path = public, pg_temp as $fn$
  select 'user:' || p_uid::text;
$fn$;

create or replace function comics_internal.json_has_only_keys(p_obj jsonb, p_allowed text[])
returns boolean language sql immutable set search_path = public, pg_temp as $fn$
  select p_obj is not null
     and jsonb_typeof(p_obj) = 'object'
     and not exists (
       select 1 from jsonb_object_keys(p_obj) k where k <> all(p_allowed)
     );
$fn$;

create or replace function comics_internal.idem_begin(
  p_actor_key text, p_operation text, p_request_key text, p_payload jsonb
) returns jsonb language plpgsql volatile set search_path = public, pg_temp as $fn$
declare
  v_hash text;
  v_inserted text;
  v_existing_hash text;
  v_result jsonb;
begin
  v_hash := encode(sha256(convert_to(p_payload::text, 'UTF8')), 'hex');
  insert into public.comic_pipeline_requests (actor_key, operation, request_key, request_hash, result)
  values (p_actor_key, p_operation, p_request_key, v_hash, '{}'::jsonb)
  on conflict (actor_key, operation, request_key) do nothing
  returning request_key into v_inserted;
  if v_inserted is null then
    select request_hash, result into v_existing_hash, v_result
      from public.comic_pipeline_requests
     where actor_key = p_actor_key and operation = p_operation and request_key = p_request_key
     for update;
    if v_existing_hash is distinct from v_hash then
      perform comics_internal.raise_error('REQUEST_KEY_CONFLICT');
    end if;
    return jsonb_set(coalesce(v_result, '{}'::jsonb), '{deduped}', 'true'::jsonb, true);
  end if;
  return null;
end $fn$;

create or replace function comics_internal.idem_store(
  p_actor_key text, p_operation text, p_request_key text, p_result jsonb
) returns jsonb language plpgsql volatile set search_path = public, pg_temp as $fn$
begin
  update public.comic_pipeline_requests
     set result = p_result
   where actor_key = p_actor_key and operation = p_operation and request_key = p_request_key;
  return p_result;
end $fn$;

-- Canonical "right is effective for RU readers" predicate (spec 3.4 / 5.1).
create or replace function comics_internal.right_active_rf(p_r public.comic_rights)
returns boolean language sql stable set search_path = public, pg_temp as $fn$
  select coalesce(
    p_r.status = 'approved'
    and p_r.evidence_ref is not null and btrim(p_r.evidence_ref) <> ''
    and p_r.reviewed_by is not null and btrim(p_r.reviewed_by) <> ''
    and p_r.reviewed_at is not null
    and (p_r.valid_from is null or p_r.valid_from <= current_date)
    and p_r.valid_until is not null and p_r.valid_until >= current_date
    and p_r.territories is not null
    and ('RU' = any(p_r.territories) or 'WORLDWIDE' = any(p_r.territories)),
    false
  );
$fn$;

-- Right covers a chapter: chapters_all OR chapter item of the same import is
-- listed in allowed_chapter_keys (spec 5.1).
create or replace function comics_internal.right_covers_chapter(p_r public.comic_rights, p_chapter_id uuid)
returns boolean language sql stable set search_path = public, pg_temp as $fn$
  select coalesce(p_r.chapters_all, false)
      or exists (
        select 1 from public.comic_pipeline_import_items ii
        where ii.import_id = p_r.import_id
          and ii.item_kind = 'chapter'
          and ii.entity_id = p_chapter_id
          and ii.item_key = any(p_r.allowed_chapter_keys)
      );
$fn$;

-- Is there an effective approved right of the given permission covering the
-- chapter? hosting -> source-level right; translation -> work-level RU right.
create or replace function comics_internal.right_covers_chapter_exists(
  p_work_id uuid, p_chapter_id uuid, p_source_id uuid, p_permission text
) returns boolean language sql stable set search_path = public, pg_temp as $fn$
  select exists (
    select 1 from public.comic_rights r
    where r.work_id = p_work_id
      and r.permission = p_permission
      and (
        (p_permission = 'hosting' and r.reading_source_id = p_source_id)
        or (p_permission = 'translation' and r.reading_source_id is null and r.language = 'ru')
      )
      and comics_internal.right_active_rf(r)
      and comics_internal.right_covers_chapter(r, p_chapter_id)
  );
$fn$;

-- Audit event writer (spec 6.1).
create or replace function comics_internal.emit_event(
  p_entity_type text, p_entity_id uuid, p_work_id uuid, p_action text,
  p_actor_uid uuid, p_actor_key text, p_actor_role text, p_actor_display text,
  p_request_key text, p_from_state jsonb, p_to_state jsonb, p_reason text, p_details jsonb
) returns bigint language plpgsql volatile set search_path = public, pg_temp as $fn$
declare
  v_id bigint;
  v_from jsonb := coalesce(p_from_state, '{}'::jsonb);
  v_to jsonb := coalesce(p_to_state, '{}'::jsonb);
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
begin
  if p_entity_type is null or p_entity_type not in ('import', 'work', 'right', 'source', 'content', 'verification', 'publication') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'entity_type');
  end if;
  if p_action is null or btrim(p_action) = '' then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'action');
  end if;
  if p_request_key is null or char_length(p_request_key) not between 8 and 120 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'request_key');
  end if;
  if jsonb_typeof(v_from) <> 'object' or jsonb_typeof(v_to) <> 'object' or jsonb_typeof(v_details) <> 'object' then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'state must be a JSON object');
  end if;
  if p_reason is not null and char_length(p_reason) > 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason too long');
  end if;
  if not exists (select 1 from public.comic_works w where w.id = p_work_id) then
    perform comics_internal.raise_error('NOT_FOUND', 'work');
  end if;
  insert into public.comic_pipeline_events (
    entity_type, entity_id, work_id, action, actor_uid, actor_key, actor_role, actor_display,
    request_key, from_state, to_state, reason, details
  ) values (
    p_entity_type, p_entity_id, p_work_id, p_action, p_actor_uid, p_actor_key, p_actor_role, p_actor_display,
    p_request_key, v_from, v_to, p_reason, v_details
  ) returning id into v_id;
  return v_id;
end $fn$;

-- Applies the revocation/expiry matrix (spec 3.5) and emits publication_withdrawn
-- on full withdrawal. Called by comic_revoke_right (new status rejected) and
-- comics_internal.comic_sync_expiry (new status expired).
create or replace function comics_internal.apply_right_loss(
  p_work_id uuid, p_right_id uuid, p_new_status text,
  p_actor_uid uuid, p_actor_key text, p_actor_role text, p_actor_display text,
  p_request_key text, p_reason text
) returns jsonb language plpgsql volatile set search_path = public, pg_temp as $fn$
declare
  v_right public.comic_rights;
  v_work public.comic_works;
  v_perm text;
  v_hidden uuid[] := '{}'::uuid[];
  v_withdrawn boolean := false;
  v_trigger text;
  v_still integer;
  v_pub text;
begin
  select * into v_work from public.comic_works w where w.id = p_work_id for update;
  if not found then perform comics_internal.raise_error('NOT_FOUND', 'work'); end if;
  select * into v_right from public.comic_rights r where r.id = p_right_id for update;
  if not found then perform comics_internal.raise_error('NOT_FOUND', 'right'); end if;

  v_perm := v_right.permission;
  v_trigger := case when p_new_status = 'expired' then 'expiry' else 'right_revoked' end;

  if v_perm in ('metadata', 'translation') then
    if v_work.publication_status = 'approved' then
      select coalesce(array_agg(c.id), '{}'::uuid[]) into v_hidden
        from public.comic_chapters c
       where c.work_id = p_work_id and c.availability = 'public';
      update public.comic_chapters c set availability = 'hidden'
        where c.work_id = p_work_id and c.availability <> 'hidden';
      update public.comic_works w
         set publication_status = p_new_status, published_at = null
       where w.id = p_work_id;
      v_withdrawn := true;
    end if;
  elsif v_perm = 'cover' then
    null;
  elsif v_perm in ('hosting', 'chapter_link', 'embed') then
    select coalesce(array_agg(c.id), '{}'::uuid[]) into v_hidden
      from public.comic_chapters c
     where c.work_id = p_work_id
       and c.reading_source_id = v_right.reading_source_id
       and (
         v_right.chapters_all
         or exists (
           select 1 from public.comic_pipeline_import_items ii
           where ii.import_id = v_right.import_id
             and ii.item_kind = 'chapter'
             and ii.entity_id = c.id
             and ii.item_key = any(v_right.allowed_chapter_keys)
         )
       );
    update public.comic_chapters c set availability = 'hidden'
      where c.id = any(v_hidden) and c.availability <> 'hidden';

    if v_work.publication_status = 'approved' and v_perm = 'hosting' then
      select count(*) into v_still
        from public.comic_chapters c
        join public.comic_reading_sources s on s.id = c.reading_source_id
       where c.work_id = p_work_id
         and c.availability = 'public'
         and c.language = 'ru'
         and s.reading_mode = 'licensed_hosted'
         and s.language = 'ru'
         and comics_internal.right_covers_chapter_exists(p_work_id, c.id, c.reading_source_id, 'hosting')
         and comics_internal.right_covers_chapter_exists(p_work_id, c.id, c.reading_source_id, 'translation');
      if v_still = 0 then
        select coalesce(array_agg(distinct x), '{}'::uuid[]) into v_hidden
          from (
            select unnest(v_hidden) as x
            union
            select c.id from public.comic_chapters c
             where c.work_id = p_work_id and c.availability = 'public'
          ) u;
        update public.comic_chapters c set availability = 'hidden'
          where c.work_id = p_work_id and c.availability <> 'hidden';
        update public.comic_works w
           set publication_status = p_new_status, published_at = null
         where w.id = p_work_id;
        v_withdrawn := true;
      end if;
    end if;
  end if;

  select w.publication_status into v_pub from public.comic_works w where w.id = p_work_id;

  if v_withdrawn then
    perform comics_internal.emit_event(
      'publication', p_work_id, p_work_id, 'publication_withdrawn',
      p_actor_uid, p_actor_key, p_actor_role, p_actor_display, p_request_key,
      jsonb_build_object('publication_status', 'approved'),
      jsonb_build_object('publication_status', p_new_status,
                         'hidden_chapters', coalesce(array_length(v_hidden, 1), 0)),
      p_reason,
      jsonb_build_object('trigger', v_trigger, 'publication_status', p_new_status)
    );
  end if;

  return jsonb_build_object(
    'withdrawn', v_withdrawn,
    'publication_status', v_pub,
    'hidden_chapters', to_jsonb(v_hidden)
  );
end $fn$;

-- Internal helper functions must not be callable by client roles.
revoke all on all functions in schema comics_internal from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. Manifest validation (spec 4.3.1)
-- ---------------------------------------------------------------------------
create or replace function comics_internal.try_date(p_text text)
returns date language plpgsql immutable set search_path = public, pg_temp as $fn$
begin
  if p_text is null then return null; end if;
  return p_text::date;
exception when others then
  return null;
end $fn$;

create or replace function comics_internal.validate_manifest(p_manifest jsonb)
returns void language plpgsql immutable set search_path = public, pg_temp as $fn$
declare
  v_work jsonb;
  v_sources jsonb;
  v_chapters jsonb;
  v_rights jsonb;
  v_el jsonb;
  v_p jsonb;
  v_el_rec record;
  v_p_rec record;
  v_txt text;
  v_kind text;
  v_content text;
  v_date date;
  v_from date;
  v_until date;
  v_n int;
  v_arr text[];
  v_tmp text[];
  v_source_keys text[] := '{}';
  v_chapter_keys text[] := '{}';
  v_right_keys text[] := '{}';
  v_page_nums int[];
  v_perm text;
  v_allowed text[];
  v_has_metadata boolean := false;
  v_has_translation boolean := false;
  v_hosting_sources text[] := '{}';
begin
  if p_manifest is null or jsonb_typeof(p_manifest) <> 'object' or pg_column_size(p_manifest) > 262144 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'manifest');
  end if;
  if jsonb_typeof(p_manifest->'schema_version') is distinct from 'number'
     or (p_manifest->>'schema_version')::numeric <> 1 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'schema_version');
  end if;
  if jsonb_typeof(p_manifest->'import_key') is distinct from 'string'
     or (p_manifest->>'import_key') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'import_key');
  end if;

  -- work
  v_work := p_manifest->'work';
  if v_work is null or jsonb_typeof(v_work) <> 'object' then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'work');
  end if;
  if jsonb_typeof(v_work->'internal_key') is distinct from 'string'
     or (v_work->>'internal_key') !~ '^comic:[a-z0-9_]+:[A-Za-z0-9._:-]+$' then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'work.internal_key');
  end if;
  if jsonb_typeof(v_work->'slug') is distinct from 'string'
     or (v_work->>'slug') !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or char_length(v_work->>'slug') > 120 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'work.slug');
  end if;
  if jsonb_typeof(v_work->'title_ru') is distinct from 'string'
     or char_length(btrim(v_work->>'title_ru')) not between 1 and 300 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'work.title_ru');
  end if;
  if jsonb_typeof(v_work->'kind') is distinct from 'string'
     or (v_work->>'kind') not in ('manga', 'manhwa', 'manhua', 'webtoon', 'comic', 'one_shot', 'novel', 'light_novel', 'web_novel') then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'work.kind');
  end if;
  if v_work ? 'description_ru' and jsonb_typeof(v_work->'description_ru') <> 'null' then
    if jsonb_typeof(v_work->'description_ru') <> 'string' or char_length(v_work->>'description_ru') > 8000 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.description_ru');
    end if;
  end if;
  if v_work ? 'publication_year' and jsonb_typeof(v_work->'publication_year') <> 'null' then
    if jsonb_typeof(v_work->'publication_year') <> 'number' or (v_work->>'publication_year') !~ '^[0-9]{4}$' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.publication_year');
    end if;
    if (v_work->>'publication_year')::int not between 1900 and 2100 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.publication_year');
    end if;
  end if;
  if v_work ? 'publishing_status' and jsonb_typeof(v_work->'publishing_status') <> 'null' then
    if jsonb_typeof(v_work->'publishing_status') <> 'string'
       or (v_work->>'publishing_status') not in ('ongoing', 'completed', 'hiatus', 'cancelled', 'unknown') then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.publishing_status');
    end if;
  end if;
  if v_work ? 'country_code' and jsonb_typeof(v_work->'country_code') <> 'null' then
    if jsonb_typeof(v_work->'country_code') <> 'string' or (v_work->>'country_code') !~ '^[A-Z]{2}$' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.country_code');
    end if;
  end if;
  if v_work ? 'genres' and jsonb_typeof(v_work->'genres') <> 'null' then
    if jsonb_typeof(v_work->'genres') <> 'array' or jsonb_array_length(v_work->'genres') > 32 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.genres');
    end if;
    if exists (
      select 1 from jsonb_array_elements(v_work->'genres') g
      where jsonb_typeof(g) <> 'string' or char_length(btrim(g #>> '{}')) not between 1 and 64
    ) then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.genres');
    end if;
  end if;
  if v_work ? 'cover_url' and jsonb_typeof(v_work->'cover_url') <> 'null' then
    if jsonb_typeof(v_work->'cover_url') <> 'string' or (v_work->>'cover_url') !~ '^https://'
       or char_length(v_work->>'cover_url') > 1000 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.cover_url');
    end if;
  end if;
  if v_work ? 'is_adult' and jsonb_typeof(v_work->'is_adult') <> 'null' then
    if jsonb_typeof(v_work->'is_adult') <> 'boolean' or (v_work->>'is_adult')::boolean then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.is_adult');
    end if;
  end if;

  -- sources
  v_sources := p_manifest->'sources';
  if v_sources is null or jsonb_typeof(v_sources) <> 'array' or jsonb_array_length(v_sources) not between 1 and 8 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'sources');
  end if;
  for v_el_rec in select value from jsonb_array_elements(v_sources) loop
    v_el := v_el_rec.value;
    if jsonb_typeof(v_el) <> 'object' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[]');
    end if;
    if jsonb_typeof(v_el->'source_key') is distinct from 'string'
       or (v_el->>'source_key') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].source_key');
    end if;
    v_txt := v_el->>'source_key';
    if v_txt = any(v_source_keys) then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].source_key duplicate');
    end if;
    v_source_keys := array_append(v_source_keys, v_txt);
    if (v_el->>'reading_mode') is distinct from 'licensed_hosted' or jsonb_typeof(v_el->'reading_mode') is distinct from 'string' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].reading_mode');
    end if;
    if (v_el->>'language') is distinct from 'ru' or jsonb_typeof(v_el->'language') is distinct from 'string' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].language');
    end if;
    if jsonb_typeof(v_el->'source_name') is distinct from 'string'
       or char_length(btrim(v_el->>'source_name')) not between 1 and 120 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].source_name');
    end if;
    if jsonb_typeof(v_el->'terms_url') is distinct from 'string'
       or (v_el->>'terms_url') !~ '^https://' or char_length(v_el->>'terms_url') > 500 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].terms_url');
    end if;
    if v_el ? 'source_url' and jsonb_typeof(v_el->'source_url') <> 'null' then
      if jsonb_typeof(v_el->'source_url') <> 'string' or (v_el->>'source_url') !~ '^https://' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].source_url');
      end if;
    end if;
    if v_el ? 'attribution_text' and jsonb_typeof(v_el->'attribution_text') <> 'null' then
      if jsonb_typeof(v_el->'attribution_text') <> 'string' or char_length(v_el->>'attribution_text') > 500 then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'sources[].attribution_text');
      end if;
    end if;
  end loop;

  -- chapters
  v_chapters := p_manifest->'chapters';
  if v_chapters is null or jsonb_typeof(v_chapters) <> 'array' or jsonb_array_length(v_chapters) not between 1 and 2000 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters');
  end if;
  for v_el_rec in select value from jsonb_array_elements(v_chapters) loop
    v_el := v_el_rec.value;
    if jsonb_typeof(v_el) <> 'object' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[]');
    end if;
    if jsonb_typeof(v_el->'chapter_key') is distinct from 'string'
       or (v_el->>'chapter_key') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].chapter_key');
    end if;
    v_txt := v_el->>'chapter_key';
    if v_txt = any(v_chapter_keys) then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].chapter_key duplicate');
    end if;
    v_chapter_keys := array_append(v_chapter_keys, v_txt);
    if jsonb_typeof(v_el->'source_key') is distinct from 'string'
       or not ((v_el->>'source_key') = any(v_source_keys)) then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].source_key');
    end if;
    if v_el ? 'language' and jsonb_typeof(v_el->'language') <> 'null' then
      if jsonb_typeof(v_el->'language') <> 'string' or (v_el->>'language') <> 'ru' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].language');
      end if;
    end if;
    if jsonb_typeof(v_el->'chapter_number_text') is distinct from 'string'
       or char_length(btrim(v_el->>'chapter_number_text')) not between 1 and 32 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].chapter_number_text');
    end if;
    v_kind := 'regular';
    if v_el ? 'chapter_kind' and jsonb_typeof(v_el->'chapter_kind') <> 'null' then
      if jsonb_typeof(v_el->'chapter_kind') <> 'string'
         or (v_el->>'chapter_kind') not in ('regular', 'bonus', 'special', 'extra', 'one_shot') then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].chapter_kind');
      end if;
      v_kind := v_el->>'chapter_kind';
    end if;
    if v_kind = 'regular' then
      if jsonb_typeof(v_el->'chapter_number') is distinct from 'number'
         or (v_el->>'chapter_number')::numeric <= 0 then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].chapter_number');
      end if;
    else
      if v_el ? 'chapter_number' and jsonb_typeof(v_el->'chapter_number') <> 'null' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].chapter_number');
      end if;
    end if;
    if v_el ? 'title_ru' and jsonb_typeof(v_el->'title_ru') <> 'null' then
      if jsonb_typeof(v_el->'title_ru') <> 'string'
         or char_length(btrim(v_el->>'title_ru')) not between 1 and 300 then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].title_ru');
      end if;
    end if;
    if v_el ? 'published_at' and jsonb_typeof(v_el->'published_at') <> 'null' then
      if jsonb_typeof(v_el->'published_at') <> 'string'
         or (v_el->>'published_at') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
         or comics_internal.try_date(v_el->>'published_at') is null then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].published_at');
      end if;
    end if;
    if jsonb_typeof(v_el->'content_kind') is distinct from 'string'
       or (v_el->>'content_kind') not in ('images', 'text') then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].content_kind');
    end if;
    v_content := v_el->>'content_kind';

    if v_content = 'images' then
      if v_el ? 'text' and jsonb_typeof(v_el->'text') <> 'null' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].text');
      end if;
      if v_el->'pages' is null or jsonb_typeof(v_el->'pages') <> 'array'
         or jsonb_array_length(v_el->'pages') not between 1 and 5000 then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].pages');
      end if;
      v_page_nums := '{}'::int[];
      for v_p_rec in select value from jsonb_array_elements(v_el->'pages') loop
        v_p := v_p_rec.value;
        if not comics_internal.json_has_only_keys(v_p, array['page_number', 'sha256', 'width', 'height', 'format', 'byte_size']) then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].pages[] keys');
        end if;
        if jsonb_typeof(v_p->'page_number') is distinct from 'number'
           or (v_p->>'page_number') !~ '^[0-9]{1,4}$' then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'pages[].page_number');
        end if;
        v_n := (v_p->>'page_number')::int;
        if v_n not between 1 and 5000 or v_n = any(v_page_nums) then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'pages[].page_number');
        end if;
        v_page_nums := array_append(v_page_nums, v_n);
        if jsonb_typeof(v_p->'sha256') is distinct from 'string' or (v_p->>'sha256') !~ '^[a-f0-9]{64}$' then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'pages[].sha256');
        end if;
        if jsonb_typeof(v_p->'width') is distinct from 'number' or (v_p->>'width') !~ '^[0-9]{1,5}$'
           or (v_p->>'width')::int not between 1 and 20000 then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'pages[].width');
        end if;
        if jsonb_typeof(v_p->'height') is distinct from 'number' or (v_p->>'height') !~ '^[0-9]{1,5}$'
           or (v_p->>'height')::int not between 1 and 20000 then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'pages[].height');
        end if;
        if jsonb_typeof(v_p->'format') is distinct from 'string'
           or (v_p->>'format') not in ('webp', 'avif', 'jpeg', 'png') then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'pages[].format');
        end if;
        if jsonb_typeof(v_p->'byte_size') is distinct from 'number' or (v_p->>'byte_size') !~ '^[0-9]{1,8}$'
           or (v_p->>'byte_size')::int not between 1 and 20971520 then
          perform comics_internal.raise_error('MANIFEST_INVALID', 'pages[].byte_size');
        end if;
      end loop;
      select min(x), max(x), count(*) into v_n, v_n, v_n from unnest(v_page_nums) x;
      if (select min(x) from unnest(v_page_nums) x) <> 1
         or (select max(x) from unnest(v_page_nums) x) <> cardinality(v_page_nums) then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].pages numbering must be 1..N without gaps');
      end if;
    else
      if v_el ? 'pages' and jsonb_typeof(v_el->'pages') <> 'null'
         and not (jsonb_typeof(v_el->'pages') = 'array' and jsonb_array_length(v_el->'pages') = 0) then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].pages');
      end if;
      if v_el->'text' is null or jsonb_typeof(v_el->'text') <> 'object'
         or not comics_internal.json_has_only_keys(v_el->'text', array['format', 'sha256']) then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].text');
      end if;
      if jsonb_typeof(v_el->'text'->'format') is distinct from 'string'
         or (v_el->'text'->>'format') not in ('markdown', 'plain') then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].text.format');
      end if;
      if jsonb_typeof(v_el->'text'->'sha256') is distinct from 'string'
         or (v_el->'text'->>'sha256') !~ '^[a-f0-9]{64}$' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].text.sha256');
      end if;
    end if;
  end loop;

  -- rights
  v_rights := p_manifest->'rights';
  if v_rights is null or jsonb_typeof(v_rights) <> 'array' or jsonb_array_length(v_rights) not between 1 and 16 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'rights');
  end if;
  for v_el_rec in select value from jsonb_array_elements(v_rights) loop
    v_el := v_el_rec.value;
    if jsonb_typeof(v_el) <> 'object' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[]');
    end if;
    if jsonb_typeof(v_el->'right_key') is distinct from 'string'
       or (v_el->>'right_key') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].right_key');
    end if;
    v_txt := v_el->>'right_key';
    if v_txt = any(v_right_keys) then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].right_key duplicate');
    end if;
    v_right_keys := array_append(v_right_keys, v_txt);
    if jsonb_typeof(v_el->'permission') is distinct from 'string'
       or (v_el->>'permission') not in ('metadata', 'cover', 'translation', 'hosting') then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].permission');
    end if;
    v_perm := v_el->>'permission';
    if jsonb_typeof(v_el->'rights_holder') is distinct from 'string'
       or char_length(btrim(v_el->>'rights_holder')) not between 1 and 300 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].rights_holder');
    end if;
    if jsonb_typeof(v_el->'legal_basis') is distinct from 'string'
       or char_length(btrim(v_el->>'legal_basis')) not between 1 and 1000 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].legal_basis');
    end if;
    if jsonb_typeof(v_el->'evidence_ref') is distinct from 'string'
       or char_length(btrim(v_el->>'evidence_ref')) not between 1 and 500 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].evidence_ref');
    end if;
    v_from := null;
    if v_el ? 'valid_from' and jsonb_typeof(v_el->'valid_from') <> 'null' then
      if jsonb_typeof(v_el->'valid_from') <> 'string'
         or (v_el->>'valid_from') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].valid_from');
      end if;
      v_from := comics_internal.try_date(v_el->>'valid_from');
      if v_from is null then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].valid_from');
      end if;
    end if;
    if jsonb_typeof(v_el->'valid_until') is distinct from 'string'
       or (v_el->>'valid_until') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].valid_until');
    end if;
    v_until := comics_internal.try_date(v_el->>'valid_until');
    if v_until is null or v_until < current_date or (v_from is not null and v_until < v_from) then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].valid_until');
    end if;
    if jsonb_typeof(v_el->'territories') is distinct from 'array'
       or jsonb_array_length(v_el->'territories') not between 1 and 2 then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].territories');
    end if;
    if exists (
      select 1 from jsonb_array_elements(v_el->'territories') t
      where jsonb_typeof(t) <> 'string' or (t #>> '{}') not in ('RU', 'WORLDWIDE')
    ) or (
      select count(distinct t #>> '{}') from jsonb_array_elements(v_el->'territories') t
    ) <> jsonb_array_length(v_el->'territories') then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].territories');
    end if;
    if v_el ? 'chapters_all' and jsonb_typeof(v_el->'chapters_all') <> 'null'
       and jsonb_typeof(v_el->'chapters_all') <> 'boolean' then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].chapters_all');
    end if;
    v_allowed := '{}';
    if v_el ? 'allowed_chapter_keys' and jsonb_typeof(v_el->'allowed_chapter_keys') <> 'null' then
      if jsonb_typeof(v_el->'allowed_chapter_keys') <> 'array'
         or jsonb_array_length(v_el->'allowed_chapter_keys') > 5000 then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].allowed_chapter_keys');
      end if;
      select coalesce(array_agg(x #>> '{}'), '{}'::text[]) into v_allowed
        from jsonb_array_elements(v_el->'allowed_chapter_keys') x;
      if exists (
        select 1 from jsonb_array_elements(v_el->'allowed_chapter_keys') x
        where jsonb_typeof(x) <> 'string' or not ((x #>> '{}') = any(v_chapter_keys))
      ) then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].allowed_chapter_keys');
      end if;
      if (select count(distinct x) from unnest(v_allowed) x) <> cardinality(v_allowed) then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].allowed_chapter_keys duplicate');
      end if;
    end if;
    if not coalesce((v_el->>'chapters_all')::boolean, false) then
      if v_perm in ('hosting', 'translation') and (v_allowed is null or cardinality(v_allowed) = 0) then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].allowed_chapter_keys required when chapters_all = false');
      end if;
    end if;
    if v_perm = 'translation' then
      if (v_el->>'language') is distinct from 'ru' or jsonb_typeof(v_el->'language') is distinct from 'string' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].language');
      end if;
    elsif v_el ? 'language' and jsonb_typeof(v_el->'language') <> 'null' then
      if jsonb_typeof(v_el->'language') <> 'string' or (v_el->>'language') !~ '^[a-z]{2,3}(-[A-Z]{2})?$' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].language');
      end if;
    end if;
    if v_perm = 'hosting' then
      if jsonb_typeof(v_el->'source_key') is distinct from 'string'
         or not ((v_el->>'source_key') = any(v_source_keys)) then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].source_key');
      end if;
      v_hosting_sources := array_append(v_hosting_sources, v_el->>'source_key');
    else
      if v_el ? 'source_key' and jsonb_typeof(v_el->'source_key') <> 'null' then
        perform comics_internal.raise_error('MANIFEST_INVALID', 'rights[].source_key');
      end if;
    end if;
    if v_perm = 'metadata' then v_has_metadata := true; end if;
    if v_perm = 'translation' then v_has_translation := true; end if;
  end loop;

  if not v_has_metadata then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'rights: metadata right is required');
  end if;
  if not v_has_translation then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'rights: translation right is required');
  end if;
  if exists (
    select 1
      from jsonb_array_elements(v_chapters) c
     where not ((c->>'source_key') = any(v_hosting_sources))
  ) then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'rights: hosting right is required for every used source');
  end if;
end $fn$;

-- ---------------------------------------------------------------------------
-- 7. User RPC: comic_stage_import (spec 4.3.1)
-- ---------------------------------------------------------------------------
create or replace function public.comic_stage_import(p_manifest jsonb, p_request_key text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_src_rec record;
  v_ch_rec record;
  v_pg_rec record;
  v_r_rec record;
  v_uid uuid;
  v_display text;
  v_ak text := '';
  v_prev jsonb;
  v_work_json jsonb;
  v_work public.comic_works;
  v_work_id uuid;
  v_import_id uuid;
  v_import_key text;
  v_internal_key text;
  v_slug text;
  v_manifest_sha text;
  v_src jsonb;
  v_source_id uuid;
  v_source_map jsonb := '{}'::jsonb;
  v_ch jsonb;
  v_ch_key text;
  v_cnt text;
  v_source_id_ch uuid;
  v_chapter_id uuid;
  v_ch_existing public.comic_chapters;
  v_reg_pages int;
  v_existing_text public.comic_chapter_texts;
  v_has_reg_text boolean;
  v_pages_json jsonb;
  v_pg jsonb;
  v_pn int;
  v_storage_path text;
  v_total_pages int := 0;
  v_total_chapters int := 0;
  v_total_rights int := 0;
  v_r jsonb;
  v_right_id uuid;
  v_perm text;
  v_right_source_id uuid;
  v_lang text;
  v_valid_from date;
  v_valid_until date;
  v_territories text[];
  v_chapters_all boolean;
  v_allowed text[];
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'operator');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_stage_import', p_request_key, jsonb_build_object('manifest', p_manifest));
  if v_prev is not null then
    return v_prev;
  end if;

  perform comics_internal.validate_manifest(p_manifest);

  v_work_json := p_manifest->'work';
  v_internal_key := v_work_json->>'internal_key';
  v_slug := v_work_json->>'slug';
  v_import_key := p_manifest->>'import_key';

  select * into v_work from public.comic_works w where w.internal_key = v_internal_key;
  if found then
    if v_work.slug is distinct from v_slug then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.slug conflicts with existing internal_key');
    end if;
  else
    select * into v_work from public.comic_works w where w.slug = v_slug;
    if found then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.internal_key conflicts with existing slug');
    end if;
  end if;

  if v_work.id is not null then
    if v_work.publication_status = 'approved' then
      perform comics_internal.raise_error('WORK_LIVE_EDIT_FORBIDDEN');
    end if;
    if v_work.duplicate_of_work_id is not null then
      perform comics_internal.raise_error('MANIFEST_INVALID', 'work.duplicate_of_work_id');
    end if;
    update public.comic_works w set
      title_ru = v_work_json->>'title_ru',
      title_ru_status = 'unverified',
      kind = v_work_json->>'kind',
      description_ru = v_work_json->>'description_ru',
      publication_year = (v_work_json->>'publication_year')::int,
      publishing_status = coalesce(v_work_json->>'publishing_status', 'unknown'),
      country_code = (v_work_json->>'country_code')::char(2),
      genres = coalesce(array(select jsonb_array_elements_text(v_work_json->'genres')), '{}'::text[]),
      cover_url = v_work_json->>'cover_url',
      is_adult = false,
      publication_status = 'draft',
      published_at = null,
      metadata_review_status = 'pending',
      content_rating_status = 'unknown',
      content_rating_source = null,
      content_rating_checked_at = null,
      content_rating_evidence_url = null
    where w.id = v_work.id;
    v_work_id := v_work.id;
  else
    insert into public.comic_works (
      internal_key, slug, title_ru, title_ru_status, kind, description_ru, publication_year,
      publishing_status, country_code, genres, cover_url, is_adult, publication_status,
      published_at, metadata_review_status, content_rating_status
    ) values (
      v_internal_key, v_slug, v_work_json->>'title_ru', 'unverified', v_work_json->>'kind',
      v_work_json->>'description_ru', (v_work_json->>'publication_year')::int,
      coalesce(v_work_json->>'publishing_status', 'unknown'), (v_work_json->>'country_code')::char(2),
      coalesce(array(select jsonb_array_elements_text(v_work_json->'genres')), '{}'::text[]),
      v_work_json->>'cover_url', false, 'draft', null, 'pending', 'unknown'
    ) returning id into v_work_id;
  end if;

  if exists (
    select 1 from public.comic_pipeline_imports i
    where i.work_id = v_work_id and i.import_key = v_import_key
  ) then
    perform comics_internal.raise_error('INVALID_STATE', 'import_key already exists for this work');
  end if;

  v_manifest_sha := encode(sha256(convert_to(p_manifest::text, 'UTF8')), 'hex');
  insert into public.comic_pipeline_imports (work_id, import_key, schema_version, status, manifest, manifest_sha256, imported_by)
  values (v_work_id, v_import_key, 1, 'staged', p_manifest, v_manifest_sha, v_uid)
  returning id into v_import_id;

  -- sources
  for v_src_rec in select value from jsonb_array_elements(p_manifest->'sources') loop
    v_src := v_src_rec.value;
    insert into public.comic_reading_sources (
      work_id, source_name, reading_mode, language, source_url, terms_url, attribution_text,
      terms_review_status, is_active, terms_checked_at, terms_reviewed_by
    ) values (
      v_work_id, v_src->>'source_name', 'licensed_hosted', 'ru', v_src->>'source_url',
      v_src->>'terms_url', v_src->>'attribution_text', 'pending_review', false, null, null
    )
    on conflict (work_id, source_name, reading_mode, language) do update
      set source_url = excluded.source_url,
          terms_url = excluded.terms_url,
          attribution_text = excluded.attribution_text,
          terms_review_status = 'pending_review',
          terms_checked_at = null,
          terms_reviewed_by = null,
          is_active = false
    returning id into v_source_id;

    v_source_map := v_source_map || jsonb_build_object(v_src->>'source_key', v_source_id::text);
    insert into public.comic_pipeline_import_items (import_id, item_kind, item_key, entity_id, data)
    values (
      v_import_id, 'source', 'source:' || (v_src->>'source_key'), v_source_id,
      jsonb_build_object(
        'source_key', v_src->>'source_key', 'source_id', v_source_id,
        'source_name', v_src->>'source_name', 'reading_mode', 'licensed_hosted', 'language', 'ru',
        'terms_url', v_src->>'terms_url', 'source_url', v_src->>'source_url',
        'attribution_text', v_src->>'attribution_text'
      )
    );
  end loop;

  -- chapters, pages, texts
  for v_ch_rec in select value from jsonb_array_elements(p_manifest->'chapters') loop
    v_ch := v_ch_rec.value;
    v_ch_key := v_ch->>'chapter_key';
    v_cnt := v_ch->>'chapter_number_text';
    v_source_id_ch := (v_source_map->>(v_ch->>'source_key'))::uuid;
    v_reg_pages := 0;
    v_has_reg_text := false;
    v_existing_text := null;

    select * into v_ch_existing from public.comic_chapters c
     where c.work_id = v_work_id
       and c.language = 'ru'
       and c.chapter_number_text = v_cnt
       and c.reading_source_id = v_source_id_ch;

    if found then
      v_chapter_id := v_ch_existing.id;
      select count(*) into v_reg_pages from public.comic_chapter_pages cp where cp.chapter_id = v_chapter_id;
      select * into v_existing_text from public.comic_chapter_texts t where t.chapter_id = v_chapter_id;
      v_has_reg_text := found;

      if v_reg_pages > 0 or v_has_reg_text then
        if v_ch->>'content_kind' = 'images' then
          if v_has_reg_text then
            perform comics_internal.raise_error('CONTENT_LOCKED', 'chapter ' || v_ch_key || ': registered content differs');
          end if;
          if v_reg_pages <> jsonb_array_length(v_ch->'pages') then
            perform comics_internal.raise_error('CONTENT_LOCKED', 'chapter ' || v_ch_key || ': registered pages differ');
          end if;
          if exists (
            select 1 from jsonb_array_elements(v_ch->'pages') p
            where not exists (
              select 1 from public.comic_chapter_pages cp
              where cp.chapter_id = v_chapter_id
                and cp.page_number = (p->>'page_number')::int
                and cp.checksum_sha256 = p->>'sha256'
                and cp.byte_size = (p->>'byte_size')::int
                and cp.width = (p->>'width')::int
                and cp.height = (p->>'height')::int
                and cp.format = p->>'format'
            )
          ) then
            perform comics_internal.raise_error('CONTENT_LOCKED', 'chapter ' || v_ch_key || ': registered pages differ');
          end if;
        else
          if v_reg_pages > 0 then
            perform comics_internal.raise_error('CONTENT_LOCKED', 'chapter ' || v_ch_key || ': registered content differs');
          end if;
          if v_existing_text.id is null
             or v_existing_text.format is distinct from (v_ch->'text'->>'format')
             or v_existing_text.content_sha256 is null
             or v_existing_text.content_sha256 is distinct from (v_ch->'text'->>'sha256') then
            perform comics_internal.raise_error('CONTENT_LOCKED', 'chapter ' || v_ch_key || ': registered text differs');
          end if;
        end if;
      end if;

      update public.comic_chapters c set
        chapter_number = (v_ch->>'chapter_number')::numeric,
        chapter_kind = coalesce(v_ch->>'chapter_kind', 'regular'),
        title_ru = v_ch->>'title_ru',
        published_at = (v_ch->>'published_at')::date,
        date_precision = case when v_ch->>'published_at' is null then 'unknown' else 'day' end,
        availability = 'hidden',
        page_count = case when v_ch->>'content_kind' = 'images' and v_reg_pages > 0 then v_reg_pages else 0 end
      where c.id = v_chapter_id;
    else
      insert into public.comic_chapters (
        work_id, reading_source_id, chapter_number, chapter_number_text, chapter_kind, title_ru,
        language, page_count, published_at, date_precision, availability
      ) values (
        v_work_id, v_source_id_ch, (v_ch->>'chapter_number')::numeric, v_cnt,
        coalesce(v_ch->>'chapter_kind', 'regular'), v_ch->>'title_ru', 'ru', 0,
        (v_ch->>'published_at')::date,
        case when v_ch->>'published_at' is null then 'unknown' else 'day' end, 'hidden'
      ) returning id into v_chapter_id;
    end if;

    v_total_chapters := v_total_chapters + 1;

    insert into public.comic_pipeline_import_items (import_id, item_kind, item_key, entity_id, data)
    values (
      v_import_id, 'chapter', v_ch_key, v_chapter_id,
      jsonb_build_object(
        'chapter_key', v_ch_key, 'chapter_id', v_chapter_id,
        'source_key', v_ch->>'source_key', 'source_id', v_source_id_ch,
        'chapter_number_text', v_cnt, 'content_kind', v_ch->>'content_kind',
        'chapter_kind', coalesce(v_ch->>'chapter_kind', 'regular'),
        'title_ru', v_ch->>'title_ru', 'published_at', v_ch->>'published_at'
      )
    );

    if v_ch->>'content_kind' = 'images' then
      v_pages_json := v_ch->'pages';
      for v_pg_rec in select value from jsonb_array_elements(v_pages_json) loop
        v_pg := v_pg_rec.value;
        v_pn := (v_pg->>'page_number')::int;
        v_storage_path := 'comics/' || v_work_id::text || '/' || v_chapter_id::text || '/' ||
          v_import_id::text || '/' || v_pn::text || '-' || (v_pg->>'sha256') || '.' || (v_pg->>'format');
        insert into public.comic_pipeline_import_items (import_id, item_kind, item_key, entity_id, data)
        values (
          v_import_id, 'page', v_ch_key || ':p' || v_pn::text, null,
          jsonb_build_object(
            'chapter_key', v_ch_key, 'chapter_id', v_chapter_id, 'page_number', v_pn,
            'storage_path', v_storage_path, 'sha256', v_pg->>'sha256',
            'width', (v_pg->>'width')::int, 'height', (v_pg->>'height')::int,
            'format', v_pg->>'format', 'byte_size', (v_pg->>'byte_size')::int
          )
        );
        v_total_pages := v_total_pages + 1;
      end loop;
    else
      insert into public.comic_pipeline_import_items (import_id, item_kind, item_key, entity_id, data)
      values (
        v_import_id, 'text', v_ch_key || ':text',
        case when v_has_reg_text then v_existing_text.id else null end,
        jsonb_build_object(
          'chapter_key', v_ch_key, 'chapter_id', v_chapter_id,
          'format', v_ch->'text'->>'format', 'sha256', v_ch->'text'->>'sha256',
          'char_count', case when v_has_reg_text then v_existing_text.char_count else null end
        )
      );
    end if;
  end loop;

  -- rights
  for v_r_rec in select value from jsonb_array_elements(p_manifest->'rights') loop
    v_r := v_r_rec.value;
    v_perm := v_r->>'permission';
    v_right_source_id := null;
    if v_perm = 'hosting' then
      v_right_source_id := (v_source_map->>(v_r->>'source_key'))::uuid;
    end if;
    v_valid_from := (v_r->>'valid_from')::date;
    v_valid_until := (v_r->>'valid_until')::date;
    select coalesce(array_agg(t #>> '{}'), '{}'::text[]) into v_territories
      from jsonb_array_elements(v_r->'territories') t;
    v_chapters_all := coalesce((v_r->>'chapters_all')::boolean, false);
    select coalesce(array_agg(x #>> '{}'), '{}'::text[]) into v_allowed
      from jsonb_array_elements(coalesce(v_r->'allowed_chapter_keys', '[]'::jsonb)) x;
    v_lang := v_r->>'language';

    insert into public.comic_rights (
      work_id, reading_source_id, permission, status, valid_from, valid_until, evidence_ref,
      reviewed_by, reviewed_at, notes_internal, rights_holder, legal_basis, territories,
      chapters_all, allowed_chapter_keys, language, import_id
    ) values (
      v_work_id, v_right_source_id, v_perm, 'pending_review', v_valid_from, v_valid_until,
      v_r->>'evidence_ref', null, null, null, v_r->>'rights_holder', v_r->>'legal_basis',
      v_territories, v_chapters_all, v_allowed, v_lang, v_import_id
    ) returning id into v_right_id;

    insert into public.comic_pipeline_import_items (import_id, item_kind, item_key, entity_id, data)
    values (
      v_import_id, 'right', 'right:' || (v_r->>'right_key'), v_right_id,
      jsonb_build_object('right_key', v_r->>'right_key', 'right_id', v_right_id, 'permission', v_perm)
    );
    v_total_rights := v_total_rights + 1;
  end loop;

  perform comics_internal.emit_event(
    'import', v_import_id, v_work_id, 'import_staged',
    v_uid, v_ak, 'operator', v_display, p_request_key,
    '{}'::jsonb,
    jsonb_build_object('status', 'staged', 'chapters', v_total_chapters, 'pages', v_total_pages, 'rights', v_total_rights),
    null,
    jsonb_build_object('work_id', v_work_id, 'import_id', v_import_id, 'chapters', v_total_chapters, 'pages', v_total_pages, 'rights', v_total_rights)
  );

  v_result := jsonb_build_object(
    'import_id', v_import_id, 'work_id', v_work_id, 'status', 'staged',
    'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_stage_import', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 8. User RPC: comic_submit_import (spec 4.3.2)
-- ---------------------------------------------------------------------------
create or replace function public.comic_submit_import(p_import_id uuid, p_request_key text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_work public.comic_works;
  v_import public.comic_pipeline_imports;
  v_manifest jsonb;
  v_problem text;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'operator');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_submit_import', p_request_key,
    jsonb_build_object('import_id', p_import_id));
  if v_prev is not null then
    return v_prev;
  end if;

  select i.work_id into v_work_id from public.comic_pipeline_imports i where i.id = p_import_id;
  if v_work_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'import');
  end if;

  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_import from public.comic_pipeline_imports i where i.id = p_import_id for update;

  if v_import.imported_by <> v_uid then
    perform comics_internal.raise_error('FORBIDDEN_OWNERSHIP', 'import');
  end if;
  if v_import.status <> 'staged' then
    perform comics_internal.raise_error('INVALID_STATE', 'import status is ' || v_import.status);
  end if;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('WORK_LIVE_EDIT_FORBIDDEN');
  end if;
  if v_work.duplicate_of_work_id is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'work.duplicate_of_work_id');
  end if;

  v_manifest := v_import.manifest;

  -- The manifest itself must still be valid against current_date (valid_until >= current_date).
  perform comics_internal.validate_manifest(v_manifest);

  -- Completeness against the database state of this import.
  -- every chapter has an existing chapter row with a licensed_hosted/ru source
  select 'chapters: ' || (c->>'chapter_key')
    into v_problem
    from jsonb_array_elements(v_manifest->'chapters') c
    left join public.comic_pipeline_import_items ci
      on ci.import_id = p_import_id and ci.item_kind = 'chapter' and ci.item_key = c->>'chapter_key'
    left join public.comic_chapters ch on ch.id = ci.entity_id
    left join public.comic_reading_sources s on s.id = ch.reading_source_id
   where ci.entity_id is null
      or ch.id is null
      or s.id is null
      or s.reading_mode <> 'licensed_hosted'
      or s.language <> 'ru'
      or ci.data->>'content_kind' is distinct from (c->>'content_kind')
   limit 1;
  if v_problem is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', v_problem);
  end if;

  -- every manifest page has its import item
  select 'pages: ' || (c->>'chapter_key') || ':p' || (p->>'page_number')
    into v_problem
    from jsonb_array_elements(v_manifest->'chapters') c,
         jsonb_array_elements(coalesce(c->'pages', '[]'::jsonb)) p
   where c->>'content_kind' = 'images'
     and not exists (
       select 1 from public.comic_pipeline_import_items pi
        where pi.import_id = p_import_id and pi.item_kind = 'page'
          and pi.item_key = (c->>'chapter_key') || ':p' || (p->>'page_number')
     )
   limit 1;
  if v_problem is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', v_problem);
  end if;

  select 'text: ' || (c->>'chapter_key')
    into v_problem
    from jsonb_array_elements(v_manifest->'chapters') c
   where c->>'content_kind' = 'text'
     and not exists (
       select 1 from public.comic_pipeline_import_items ti
        where ti.import_id = p_import_id and ti.item_kind = 'text'
          and ti.item_key = (c->>'chapter_key') || ':text'
     )
   limit 1;
  if v_problem is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', v_problem);
  end if;

  -- rights of the import: hosting for each used source, translation ru, metadata
  select 'rights: hosting missing for ' || (src->>'source_key')
    into v_problem
    from jsonb_array_elements(v_manifest->'sources') src
   where exists (
     select 1 from jsonb_array_elements(v_manifest->'chapters') c where c->>'source_key' = src->>'source_key'
   )
     and not exists (
       select 1
         from public.comic_rights r
         join public.comic_pipeline_import_items si
           on si.import_id = p_import_id and si.item_kind = 'source'
          and si.item_key = 'source:' || (src->>'source_key')
        where r.import_id = p_import_id and r.work_id = v_work_id
          and r.permission = 'hosting' and r.reading_source_id = si.entity_id
     )
   limit 1;
  if v_problem is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', v_problem);
  end if;

  select 'rights: translation missing'
    into v_problem
    where not exists (
      select 1 from public.comic_rights r
       where r.import_id = p_import_id and r.work_id = v_work_id
         and r.permission = 'translation' and r.language = 'ru' and r.reading_source_id is null
    );
  if v_problem is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', v_problem);
  end if;

  select 'rights: metadata missing'
    into v_problem
    where not exists (
      select 1 from public.comic_rights r
       where r.import_id = p_import_id and r.work_id = v_work_id
         and r.permission = 'metadata' and r.reading_source_id is null
    );
  if v_problem is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', v_problem);
  end if;

  -- all rights are complete (same rules as 4.3.1)
  select 'rights[' || r.id::text || ']: incomplete'
    into v_problem
    from public.comic_rights r
   where r.import_id = p_import_id and r.work_id = v_work_id
     and (
       r.permission not in ('metadata', 'cover', 'translation', 'hosting')
       or r.rights_holder is null or char_length(btrim(r.rights_holder)) not between 1 and 300
       or r.legal_basis is null or char_length(btrim(r.legal_basis)) not between 1 and 1000
       or r.evidence_ref is null or char_length(btrim(r.evidence_ref)) not between 1 and 500
       or r.valid_until is null or r.valid_until < current_date
       or (r.valid_from is not null and r.valid_until < r.valid_from)
       or r.territories is null or cardinality(r.territories) not between 1 and 2
       or not (r.territories <@ array['RU', 'WORLDWIDE']::text[])
       or (r.chapters_all = false and (cardinality(r.allowed_chapter_keys) = 0 or cardinality(r.allowed_chapter_keys) > 5000))
       or (r.permission = 'translation' and (r.language is distinct from 'ru' or r.reading_source_id is not null))
       or (r.permission in ('metadata', 'cover') and r.reading_source_id is not null)
       or (r.permission = 'hosting' and (
             r.reading_source_id is null
             or not exists (
               select 1 from public.comic_reading_sources s
                where s.id = r.reading_source_id and s.work_id = v_work_id
                  and s.reading_mode = 'licensed_hosted' and s.language = 'ru'
             )
           ))
       or exists (
         select 1 from unnest(r.allowed_chapter_keys) ak
         where not exists (
           select 1 from public.comic_pipeline_import_items ii
            where ii.import_id = r.import_id and ii.item_kind = 'chapter' and ii.item_key = ak
         )
       )
     )
   limit 1;
  if v_problem is not null then
    perform comics_internal.raise_error('MANIFEST_INVALID', v_problem);
  end if;

  -- stage -> submitted
  update public.comic_pipeline_imports i
     set status = 'submitted', submitted_at = now()
   where i.id = p_import_id;

  update public.comic_works w
     set publication_status = 'pending_verification', published_at = null
   where w.id = v_work_id;

  perform comics_internal.emit_event(
    'import', p_import_id, v_work_id, 'import_submitted',
    v_uid, v_ak, 'operator', v_display, p_request_key,
    jsonb_build_object('status', 'staged'),
    jsonb_build_object('status', 'submitted', 'submitted_at', now()),
    null,
    jsonb_build_object('work_id', v_work_id, 'import_id', p_import_id)
  );

  v_result := jsonb_build_object(
    'import_id', p_import_id, 'work_id', v_work_id, 'status', 'submitted',
    'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_submit_import', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 9. User RPC: comic_review_metadata (spec 4.3.3)
-- ---------------------------------------------------------------------------
create or replace function public.comic_review_metadata(
  p_import_id uuid, p_decision text, p_patch jsonb, p_reason text, p_request_key text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_import public.comic_pipeline_imports;
  v_work public.comic_works;
  v_patch jsonb;
  v_reason text;
  v_title text;
  v_title_status text;
  v_kind text;
  v_description text;
  v_year int;
  v_pub_status text;
  v_country text;
  v_genres text[];
  v_cover text;
  v_cr_status text;
  v_cr_source text;
  v_cr_checked timestamptz;
  v_cr_url text;
  v_is_adult boolean;
  v_new_status text;
  v_old_cr_status text;
  v_old_cr_source text;
  v_action text;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'rights_reviewer');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_review_metadata', p_request_key,
    jsonb_build_object('import_id', p_import_id, 'decision', p_decision, 'patch', p_patch, 'reason', p_reason));
  if v_prev is not null then
    return v_prev;
  end if;

  if p_decision is null or p_decision not in ('approve', 'reject', 'needs_review') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'decision');
  end if;
  v_patch := coalesce(p_patch, '{}'::jsonb);
  if not comics_internal.json_has_only_keys(v_patch, array[
       'title_ru', 'description_ru', 'kind', 'publication_year', 'publishing_status',
       'country_code', 'genres', 'title_ru_status', 'content_rating_status',
       'content_rating_source', 'content_rating_evidence_url', 'cover_url']) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'patch keys');
  end if;
  if p_reason is not null and char_length(p_reason) > 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason too long');
  end if;
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if p_decision in ('reject', 'needs_review')
     and (v_reason is null or char_length(v_reason) not between 8 and 500) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason is required (8..500 chars)');
  end if;

  select i.work_id into v_work_id from public.comic_pipeline_imports i where i.id = p_import_id;
  if v_work_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'import');
  end if;
  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_import from public.comic_pipeline_imports i where i.id = p_import_id for update;

  if v_import.imported_by = v_uid then
    perform comics_internal.raise_error('SELF_REVIEW_FORBIDDEN');
  end if;
  if v_import.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import status is ' || v_import.status);
  end if;

  -- final values start from the current work row
  v_title := v_work.title_ru;
  v_title_status := v_work.title_ru_status;
  v_kind := v_work.kind;
  v_description := v_work.description_ru;
  v_year := v_work.publication_year;
  v_pub_status := v_work.publishing_status;
  v_country := btrim(v_work.country_code::text);
  v_genres := v_work.genres;
  v_cover := v_work.cover_url;
  v_old_cr_status := v_work.content_rating_status;
  v_old_cr_source := v_work.content_rating_source;
  v_cr_status := v_work.content_rating_status;
  v_cr_source := v_work.content_rating_source;
  v_cr_checked := v_work.content_rating_checked_at;
  v_cr_url := v_work.content_rating_evidence_url;
  v_is_adult := v_work.is_adult;

  -- reject: no patch application
  if p_decision = 'reject' then
    update public.comic_works w
       set metadata_review_status = 'rejected', publication_status = 'rejected', published_at = null
     where w.id = v_work_id;
    update public.comic_chapters c set availability = 'hidden'
     where c.work_id = v_work_id and c.availability <> 'hidden';
    perform comics_internal.emit_event(
      'work', v_work_id, v_work_id, 'metadata_rejected',
      v_uid, v_ak, 'rights_reviewer', v_display, p_request_key,
      jsonb_build_object('metadata_review_status', v_work.metadata_review_status,
                         'publication_status', v_work.publication_status),
      jsonb_build_object('metadata_review_status', 'rejected', 'publication_status', 'rejected'),
      v_reason,
      jsonb_build_object('import_id', p_import_id, 'decision', 'reject')
    );
    v_result := jsonb_build_object(
      'import_id', p_import_id, 'work_id', v_work_id, 'decision', 'reject',
      'metadata_review_status', 'rejected', 'request_key', p_request_key, 'deduped', false
    );
    return comics_internal.idem_store(v_ak, 'comic_review_metadata', p_request_key, v_result);
  end if;

  -- apply patch (type/format validation for both approve and needs_review)
  if v_patch ? 'title_ru' then
    if jsonb_typeof(v_patch->'title_ru') not in ('string', 'null') then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'title_ru');
    end if;
    v_title := nullif(btrim(v_patch->>'title_ru'), '');
    if v_title is not null and char_length(v_title) > 300 then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'title_ru');
    end if;
  end if;
  if v_patch ? 'title_ru_status' then
    if jsonb_typeof(v_patch->'title_ru_status') is distinct from 'string' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'title_ru_status');
    end if;
    v_title_status := v_patch->>'title_ru_status';
    if v_title_status not in ('unverified', 'candidate', 'source_verified', 'editorially_verified',
                              'name_mismatch', 'no_ru_title', 'rejected') then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'title_ru_status');
    end if;
  end if;
  if v_patch ? 'kind' then
    if jsonb_typeof(v_patch->'kind') is distinct from 'string' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'kind');
    end if;
    v_kind := v_patch->>'kind';
    if v_kind not in ('manga', 'manhwa', 'manhua', 'webtoon', 'comic', 'one_shot', 'unknown', 'novel', 'light_novel', 'web_novel') then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'kind');
    end if;
  end if;
  if v_patch ? 'description_ru' then
    if jsonb_typeof(v_patch->'description_ru') = 'null' then
      v_description := null;
    elsif jsonb_typeof(v_patch->'description_ru') = 'string' then
      v_description := v_patch->>'description_ru';
      if char_length(v_description) > 8000 then
        perform comics_internal.raise_error('INVALID_ARGUMENT', 'description_ru');
      end if;
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'description_ru');
    end if;
  end if;
  if v_patch ? 'publication_year' then
    if jsonb_typeof(v_patch->'publication_year') = 'null' then
      v_year := null;
    elsif jsonb_typeof(v_patch->'publication_year') = 'number'
          and (v_patch->>'publication_year') ~ '^[0-9]{4}$'
          and (v_patch->>'publication_year')::int between 1900 and 2100 then
      v_year := (v_patch->>'publication_year')::int;
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'publication_year');
    end if;
  end if;
  if v_patch ? 'publishing_status' then
    if jsonb_typeof(v_patch->'publishing_status') is distinct from 'string' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'publishing_status');
    end if;
    v_pub_status := v_patch->>'publishing_status';
    if v_pub_status not in ('ongoing', 'completed', 'hiatus', 'cancelled', 'unknown') then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'publishing_status');
    end if;
  end if;
  if v_patch ? 'country_code' then
    if jsonb_typeof(v_patch->'country_code') = 'null' then
      v_country := null;
    elsif jsonb_typeof(v_patch->'country_code') = 'string' and (v_patch->>'country_code') ~ '^[A-Z]{2}$' then
      v_country := v_patch->>'country_code';
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'country_code');
    end if;
  end if;
  if v_patch ? 'genres' then
    if jsonb_typeof(v_patch->'genres') = 'null' then
      v_genres := '{}'::text[];
    elsif jsonb_typeof(v_patch->'genres') = 'array' and jsonb_array_length(v_patch->'genres') <= 32
          and not exists (
            select 1 from jsonb_array_elements(v_patch->'genres') g
            where jsonb_typeof(g) <> 'string' or char_length(btrim(g #>> '{}')) not between 1 and 64
          ) then
      select coalesce(array_agg(btrim(g #>> '{}')), '{}'::text[]) into v_genres
        from jsonb_array_elements(v_patch->'genres') g;
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'genres');
    end if;
  end if;
  if v_patch ? 'cover_url' then
    if jsonb_typeof(v_patch->'cover_url') = 'null' then
      v_cover := null;
    elsif jsonb_typeof(v_patch->'cover_url') = 'string'
          and (v_patch->>'cover_url') ~ '^https://' and char_length(v_patch->>'cover_url') <= 1000 then
      v_cover := v_patch->>'cover_url';
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'cover_url');
    end if;
  end if;
  if v_patch ? 'content_rating_status' then
    if jsonb_typeof(v_patch->'content_rating_status') is distinct from 'string' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'content_rating_status');
    end if;
    v_cr_status := v_patch->>'content_rating_status';
    if v_cr_status not in ('unknown', 'verified_non_adult', 'adult') then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'content_rating_status');
    end if;
  end if;
  if v_patch ? 'content_rating_source' then
    if jsonb_typeof(v_patch->'content_rating_source') = 'null' then
      v_cr_source := null;
    elsif jsonb_typeof(v_patch->'content_rating_source') = 'string' then
      v_cr_source := v_patch->>'content_rating_source';
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'content_rating_source');
    end if;
  end if;
  if v_patch ? 'content_rating_evidence_url' then
    if jsonb_typeof(v_patch->'content_rating_evidence_url') = 'null' then
      v_cr_url := null;
    elsif jsonb_typeof(v_patch->'content_rating_evidence_url') = 'string'
          and (v_patch->>'content_rating_evidence_url') ~ '^https://'
          and char_length(v_patch->>'content_rating_evidence_url') <= 1000 then
      v_cr_url := v_patch->>'content_rating_evidence_url';
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'content_rating_evidence_url');
    end if;
  end if;

  if v_title_status in ('source_verified', 'editorially_verified') then
    if v_title is null or v_title !~ '[А-Яа-яЁё]' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'title_ru must contain Cyrillic for a verified title');
    end if;
  end if;

  if p_decision = 'approve' then
    if v_title is null or char_length(v_title) not between 1 and 300 or v_title !~ '[А-Яа-яЁё]' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'title_ru');
    end if;
    if not (v_patch ? 'title_ru_status') then
      v_title_status := 'editorially_verified';
    end if;
    if v_title_status not in ('source_verified', 'editorially_verified') then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'title_ru_status');
    end if;
    if v_kind = 'unknown' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'kind');
    end if;
    v_cr_status := 'verified_non_adult';
    if not (v_patch ? 'content_rating_source') then
      v_cr_source := 'editorial_review';
    end if;
    if v_cr_source is null or v_cr_source !~ '^[a-z][a-z0-9_]{1,31}$' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'content_rating_source');
    end if;
    v_cr_checked := now();
    v_is_adult := false;
    v_new_status := 'approved';
    v_action := 'metadata_approved';
  else
    -- needs_review: patch is optional, rating provenance must stay consistent
    v_new_status := 'needs_review';
    v_action := 'metadata_needs_review';
    if v_cr_status = 'unknown' then
      v_cr_source := null;
      v_cr_checked := null;
      v_cr_url := null;
    else
      if v_cr_status is distinct from v_old_cr_status or v_cr_source is distinct from v_old_cr_source then
        v_cr_checked := now();
      end if;
      if v_cr_source is null or v_cr_source !~ '^[a-z][a-z0-9_]{1,31}$' then
        perform comics_internal.raise_error('INVALID_ARGUMENT', 'content_rating_source is required for a non-unknown rating');
      end if;
      if v_cr_checked is null then
        v_cr_checked := now();
      end if;
      v_is_adult := (v_cr_status = 'adult');
    end if;
  end if;

  update public.comic_works w set
    title_ru = v_title,
    title_ru_status = v_title_status,
    kind = v_kind,
    description_ru = v_description,
    publication_year = v_year,
    publishing_status = v_pub_status,
    country_code = v_country::char(2),
    genres = v_genres,
    cover_url = v_cover,
    metadata_review_status = v_new_status,
    content_rating_status = v_cr_status,
    content_rating_source = v_cr_source,
    content_rating_checked_at = v_cr_checked,
    content_rating_evidence_url = v_cr_url,
    is_adult = v_is_adult
  where w.id = v_work_id;

  perform comics_internal.emit_event(
    'work', v_work_id, v_work_id, v_action,
    v_uid, v_ak, 'rights_reviewer', v_display, p_request_key,
    jsonb_build_object('metadata_review_status', v_work.metadata_review_status,
                       'title_ru_status', v_work.title_ru_status,
                       'content_rating_status', v_work.content_rating_status),
    jsonb_build_object('metadata_review_status', v_new_status,
                       'title_ru_status', v_title_status,
                       'content_rating_status', v_cr_status),
    v_reason,
    jsonb_build_object('import_id', p_import_id, 'decision', p_decision)
  );

  v_result := jsonb_build_object(
    'import_id', p_import_id, 'work_id', v_work_id, 'decision', p_decision,
    'metadata_review_status', v_new_status, 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_review_metadata', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 10. User RPC: comic_review_rights (spec 4.3.4)
-- ---------------------------------------------------------------------------
create or replace function public.comic_review_rights(
  p_right_id uuid, p_decision text, p_patch jsonb, p_reason text, p_request_key text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_import_id uuid;
  v_work public.comic_works;
  v_import public.comic_pipeline_imports;
  v_right public.comic_rights;
  v_patch jsonb;
  v_reason text;
  v_holder text;
  v_basis text;
  v_evidence text;
  v_valid_from date;
  v_valid_until date;
  v_territories text[];
  v_chapters_all boolean;
  v_allowed text[];
  v_language text;
  v_notes text;
  v_problem text;
  v_new_status text;
  v_action text;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'rights_reviewer');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_review_rights', p_request_key,
    jsonb_build_object('right_id', p_right_id, 'decision', p_decision, 'patch', p_patch, 'reason', p_reason));
  if v_prev is not null then
    return v_prev;
  end if;

  if p_decision is null or p_decision not in ('approve', 'reject') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'decision');
  end if;
  v_patch := coalesce(p_patch, '{}'::jsonb);
  if not comics_internal.json_has_only_keys(v_patch, array[
       'rights_holder', 'legal_basis', 'evidence_ref', 'valid_from', 'valid_until',
       'territories', 'chapters_all', 'allowed_chapter_keys', 'language', 'notes_internal']) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'patch keys');
  end if;
  if p_reason is not null and char_length(p_reason) > 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason too long');
  end if;
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if p_decision = 'reject' and (v_reason is null or char_length(v_reason) not between 8 and 500) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason is required (8..500 chars)');
  end if;

  select r.work_id, r.import_id into v_work_id, v_import_id
    from public.comic_rights r where r.id = p_right_id;
  if v_work_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'right');
  end if;
  if v_import_id is null then
    perform comics_internal.raise_error('LEGACY_RIGHT');
  end if;

  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_import from public.comic_pipeline_imports i where i.id = v_import_id for update;
  select * into v_right from public.comic_rights r where r.id = p_right_id for update;

  if v_right.import_id is null then
    perform comics_internal.raise_error('LEGACY_RIGHT');
  end if;
  if v_import.imported_by = v_uid then
    perform comics_internal.raise_error('SELF_REVIEW_FORBIDDEN');
  end if;
  if v_import.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import status is ' || v_import.status);
  end if;
  if v_right.status <> 'pending_review' then
    perform comics_internal.raise_error('ALREADY_REVIEWED', 'right status is ' || v_right.status);
  end if;

  if p_decision = 'reject' then
    update public.comic_rights r
       set status = 'rejected', reviewed_by = 'user:' || v_uid::text, reviewed_at = now()
     where r.id = p_right_id;
    perform comics_internal.emit_event(
      'right', p_right_id, v_work_id, 'rights_rejected',
      v_uid, v_ak, 'rights_reviewer', v_display, p_request_key,
      jsonb_build_object('status', 'pending_review'),
      jsonb_build_object('status', 'rejected'),
      v_reason,
      jsonb_build_object('permission', v_right.permission, 'reading_source_id', v_right.reading_source_id,
                         'import_id', v_import_id)
    );
    v_result := jsonb_build_object(
      'right_id', p_right_id, 'work_id', v_work_id, 'permission', v_right.permission,
      'status', 'rejected', 'decision', 'reject', 'request_key', p_request_key, 'deduped', false
    );
    return comics_internal.idem_store(v_ak, 'comic_review_rights', p_request_key, v_result);
  end if;

  -- final values start from the current right row
  v_holder := v_right.rights_holder;
  v_basis := v_right.legal_basis;
  v_evidence := v_right.evidence_ref;
  v_valid_from := v_right.valid_from;
  v_valid_until := v_right.valid_until;
  v_territories := v_right.territories;
  v_chapters_all := v_right.chapters_all;
  v_allowed := v_right.allowed_chapter_keys;
  v_language := v_right.language;
  v_notes := v_right.notes_internal;

  if v_patch ? 'rights_holder' then
    if jsonb_typeof(v_patch->'rights_holder') is distinct from 'string' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'rights_holder');
    end if;
    v_holder := btrim(v_patch->>'rights_holder');
  end if;
  if v_patch ? 'legal_basis' then
    if jsonb_typeof(v_patch->'legal_basis') is distinct from 'string' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'legal_basis');
    end if;
    v_basis := btrim(v_patch->>'legal_basis');
  end if;
  if v_patch ? 'evidence_ref' then
    if jsonb_typeof(v_patch->'evidence_ref') is distinct from 'string' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'evidence_ref');
    end if;
    v_evidence := btrim(v_patch->>'evidence_ref');
  end if;
  if v_patch ? 'valid_from' then
    if jsonb_typeof(v_patch->'valid_from') = 'null' then
      v_valid_from := null;
    elsif jsonb_typeof(v_patch->'valid_from') = 'string'
          and (v_patch->>'valid_from') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          and comics_internal.try_date(v_patch->>'valid_from') is not null then
      v_valid_from := comics_internal.try_date(v_patch->>'valid_from');
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'valid_from');
    end if;
  end if;
  if v_patch ? 'valid_until' then
    if jsonb_typeof(v_patch->'valid_until') is distinct from 'string'
       or (v_patch->>'valid_until') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       or comics_internal.try_date(v_patch->>'valid_until') is null then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'valid_until');
    end if;
    v_valid_until := comics_internal.try_date(v_patch->>'valid_until');
  end if;
  if v_patch ? 'territories' then
    if jsonb_typeof(v_patch->'territories') is distinct from 'array'
       or jsonb_array_length(v_patch->'territories') not between 1 and 2 then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'territories');
    end if;
    if exists (
      select 1 from jsonb_array_elements(v_patch->'territories') t
      where jsonb_typeof(t) <> 'string' or (t #>> '{}') not in ('RU', 'WORLDWIDE')
    ) then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'territories');
    end if;
    select coalesce(array_agg(t #>> '{}'), '{}'::text[]) into v_territories
      from jsonb_array_elements(v_patch->'territories') t;
    if (select count(distinct x) from unnest(v_territories) x) <> cardinality(v_territories) then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'territories duplicates');
    end if;
  end if;
  if v_patch ? 'chapters_all' then
    if jsonb_typeof(v_patch->'chapters_all') = 'null' then
      v_chapters_all := false;
    elsif jsonb_typeof(v_patch->'chapters_all') = 'boolean' then
      v_chapters_all := (v_patch->>'chapters_all')::boolean;
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'chapters_all');
    end if;
  end if;
  if v_patch ? 'allowed_chapter_keys' then
    if jsonb_typeof(v_patch->'allowed_chapter_keys') = 'null' then
      v_allowed := '{}'::text[];
    elsif jsonb_typeof(v_patch->'allowed_chapter_keys') = 'array'
          and jsonb_array_length(v_patch->'allowed_chapter_keys') <= 5000
          and not exists (
            select 1 from jsonb_array_elements(v_patch->'allowed_chapter_keys') x
            where jsonb_typeof(x) <> 'string'
          ) then
      select coalesce(array_agg(x #>> '{}'), '{}'::text[]) into v_allowed
        from jsonb_array_elements(v_patch->'allowed_chapter_keys') x;
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'allowed_chapter_keys');
    end if;
  end if;
  if v_patch ? 'language' then
    if jsonb_typeof(v_patch->'language') = 'null' then
      v_language := null;
    elsif jsonb_typeof(v_patch->'language') = 'string'
          and (v_patch->>'language') ~ '^[a-z]{2,3}(-[A-Z]{2})?$' then
      v_language := v_patch->>'language';
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'language');
    end if;
  end if;
  if v_patch ? 'notes_internal' then
    if jsonb_typeof(v_patch->'notes_internal') = 'null' then
      v_notes := null;
    elsif jsonb_typeof(v_patch->'notes_internal') = 'string' and char_length(v_patch->>'notes_internal') <= 4000 then
      v_notes := v_patch->>'notes_internal';
    else
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'notes_internal');
    end if;
  end if;

  -- final validation (same rules as 4.3.1)
  if v_holder is null or char_length(v_holder) not between 1 and 300 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'rights_holder');
  end if;
  if v_basis is null or char_length(v_basis) not between 1 and 1000 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'legal_basis');
  end if;
  if v_evidence is null or char_length(v_evidence) not between 1 and 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'evidence_ref');
  end if;
  if v_valid_until is null or v_valid_until < current_date then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'valid_until must be today or later');
  end if;
  if v_valid_from is not null and v_valid_until < v_valid_from then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'valid_until is before valid_from');
  end if;
  if v_territories is null or cardinality(v_territories) not between 1 and 2
     or not (v_territories <@ array['RU', 'WORLDWIDE']::text[]) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'territories');
  end if;
  if v_chapters_all is null then v_chapters_all := false; end if;
  if cardinality(v_allowed) > 5000 or (select count(distinct x) from unnest(v_allowed) x) <> cardinality(v_allowed) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'allowed_chapter_keys');
  end if;
  if not v_chapters_all and cardinality(v_allowed) = 0 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'allowed_chapter_keys is required when chapters_all = false');
  end if;
  select ak into v_problem
    from unnest(v_allowed) ak
   where not exists (
     select 1 from public.comic_pipeline_import_items ii
      where ii.import_id = v_import_id and ii.item_kind = 'chapter' and ii.item_key = ak
   )
   limit 1;
  if v_problem is not null then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'allowed_chapter_keys: unknown chapter ' || v_problem);
  end if;

  if v_right.permission = 'hosting' then
    if v_right.reading_source_id is null or not exists (
      select 1 from public.comic_reading_sources s
       where s.id = v_right.reading_source_id and s.work_id = v_work_id
         and s.reading_mode = 'licensed_hosted' and s.language = 'ru'
         and s.terms_url is not null and btrim(s.terms_url) <> ''
    ) then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'hosting source must be licensed_hosted/ru with terms_url');
    end if;
  elsif v_right.permission = 'translation' then
    if v_language is distinct from 'ru' or v_right.reading_source_id is not null then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'translation right must be work-level with language ru');
    end if;
  else
    if v_right.reading_source_id is not null then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'metadata/cover right must not reference a source');
    end if;
    if v_language is not null and v_language !~ '^[a-z]{2,3}(-[A-Z]{2})?$' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'language');
    end if;
  end if;

  v_new_status := 'approved';
  v_action := 'rights_approved';

  update public.comic_rights r set
    rights_holder = v_holder,
    legal_basis = v_basis,
    evidence_ref = v_evidence,
    valid_from = v_valid_from,
    valid_until = v_valid_until,
    territories = v_territories,
    chapters_all = v_chapters_all,
    allowed_chapter_keys = v_allowed,
    language = v_language,
    notes_internal = v_notes,
    status = 'approved',
    reviewed_by = 'user:' || v_uid::text,
    reviewed_at = now()
  where r.id = p_right_id;

  perform comics_internal.emit_event(
    'right', p_right_id, v_work_id, 'rights_approved',
    v_uid, v_ak, 'rights_reviewer', v_display, p_request_key,
    jsonb_build_object('status', 'pending_review'),
    jsonb_build_object('status', 'approved'),
    v_reason,
    jsonb_build_object(
      'permission', v_right.permission,
      'reading_source_id', v_right.reading_source_id,
      'territories', to_jsonb(v_territories),
      'chapters_all', v_chapters_all,
      'valid_until', v_valid_until,
      'import_id', v_import_id
    )
  );

  v_result := jsonb_build_object(
    'right_id', p_right_id, 'work_id', v_work_id, 'permission', v_right.permission,
    'status', 'approved', 'decision', 'approve', 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_review_rights', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 11. User RPC: comic_review_source_terms (spec 4.3.5)
-- ---------------------------------------------------------------------------
create or replace function public.comic_review_source_terms(
  p_source_id uuid, p_decision text, p_terms_url text, p_reason text, p_request_key text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_import_id uuid;
  v_work public.comic_works;
  v_source public.comic_reading_sources;
  v_import public.comic_pipeline_imports;
  v_reason text;
  v_url text;
  v_new_status text;
  v_action text;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'rights_reviewer');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_review_source_terms', p_request_key,
    jsonb_build_object('source_id', p_source_id, 'decision', p_decision, 'terms_url', p_terms_url, 'reason', p_reason));
  if v_prev is not null then
    return v_prev;
  end if;

  if p_decision is null or p_decision not in ('approve', 'reject') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'decision');
  end if;
  if p_reason is not null and char_length(p_reason) > 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason too long');
  end if;
  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if p_decision = 'reject' and (v_reason is null or char_length(v_reason) not between 8 and 500) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason is required (8..500 chars)');
  end if;
  if p_terms_url is not null and (p_terms_url !~ '^https://' or char_length(p_terms_url) > 500) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'terms_url');
  end if;
  if p_decision = 'approve' and (p_terms_url is null or btrim(p_terms_url) = '') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'terms_url is required for approve');
  end if;

  select s.work_id into v_work_id from public.comic_reading_sources s where s.id = p_source_id;
  if v_work_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'source');
  end if;
  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_source from public.comic_reading_sources s where s.id = p_source_id for update;

  select i.id into v_import_id
    from public.comic_pipeline_import_items si
    join public.comic_pipeline_imports i on i.id = si.import_id
   where si.item_kind = 'source' and si.entity_id = p_source_id
     and i.status <> 'rejected'
   order by i.imported_at desc, i.id desc
   limit 1;
  if v_import_id is null then
    perform comics_internal.raise_error('LEGACY_RIGHT');
  end if;
  select * into v_import from public.comic_pipeline_imports i where i.id = v_import_id for update;

  if v_import.imported_by = v_uid then
    perform comics_internal.raise_error('SELF_REVIEW_FORBIDDEN');
  end if;
  if v_import.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import status is ' || v_import.status);
  end if;
  if v_source.reading_mode <> 'licensed_hosted' or v_source.language <> 'ru' then
    perform comics_internal.raise_error('FORBIDDEN', 'source is not licensed_hosted/ru');
  end if;

  if p_decision = 'approve' then
    v_new_status := 'approved';
    v_action := 'source_terms_approved';
    v_url := p_terms_url;
    update public.comic_reading_sources s set
      terms_url = v_url,
      terms_review_status = 'approved',
      terms_checked_at = now(),
      terms_reviewed_by = 'user:' || v_uid::text,
      is_active = true
    where s.id = p_source_id;
  else
    v_new_status := 'rejected';
    v_action := 'source_terms_rejected';
    v_url := v_source.terms_url;
    update public.comic_reading_sources s set
      terms_review_status = 'rejected',
      terms_checked_at = now(),
      terms_reviewed_by = 'user:' || v_uid::text,
      is_active = false
    where s.id = p_source_id;
  end if;

  perform comics_internal.emit_event(
    'source', p_source_id, v_work_id, v_action,
    v_uid, v_ak, 'rights_reviewer', v_display, p_request_key,
    jsonb_build_object('terms_review_status', v_source.terms_review_status, 'is_active', v_source.is_active),
    jsonb_build_object('terms_review_status', v_new_status, 'is_active', (p_decision = 'approve')),
    v_reason,
    jsonb_build_object('import_id', v_import_id, 'decision', p_decision,
                       'terms_url', case when p_decision = 'approve' then p_terms_url else null end)
  );

  v_result := jsonb_build_object(
    'source_id', p_source_id, 'work_id', v_work_id, 'terms_review_status', v_new_status,
    'decision', p_decision, 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_review_source_terms', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 12. User RPC: comic_reject_import (spec 4.3.6)
-- ---------------------------------------------------------------------------
create or replace function public.comic_reject_import(
  p_import_id uuid, p_reason text, p_request_key text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_work public.comic_works;
  v_import public.comic_pipeline_imports;
  v_reason text;
  v_rejected_rights int := 0;
  v_cancelled int := 0;
  v_vr record;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'rights_reviewer');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_reject_import', p_request_key,
    jsonb_build_object('import_id', p_import_id, 'reason', p_reason));
  if v_prev is not null then
    return v_prev;
  end if;

  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is null or char_length(v_reason) not between 8 and 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason is required (8..500 chars)');
  end if;

  select i.work_id into v_work_id from public.comic_pipeline_imports i where i.id = p_import_id;
  if v_work_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'import');
  end if;
  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_import from public.comic_pipeline_imports i where i.id = p_import_id for update;

  if v_import.imported_by = v_uid then
    perform comics_internal.raise_error('SELF_REVIEW_FORBIDDEN');
  end if;
  if v_import.status not in ('staged', 'submitted') then
    perform comics_internal.raise_error('INVALID_STATE', 'import status is ' || v_import.status);
  end if;

  update public.comic_rights r
     set status = 'rejected', reviewed_by = 'user:' || v_uid::text, reviewed_at = now()
   where r.import_id = p_import_id and r.work_id = v_work_id and r.status = 'pending_review';
  get diagnostics v_rejected_rights = row_count;

  update public.comic_pipeline_imports i
     set status = 'rejected', rejected_by = v_uid, rejected_at = now(), rejection_reason = v_reason
   where i.id = p_import_id;

  if v_work.publication_status <> 'approved' then
    update public.comic_works w
       set publication_status = 'rejected', metadata_review_status = 'rejected', published_at = null
     where w.id = v_work_id;
    update public.comic_chapters c set availability = 'hidden'
     where c.work_id = v_work_id and c.availability <> 'hidden';
  end if;

  for v_vr in
    select v.id, v.chapter_id, v.import_id, v.requested_by
      from public.comic_pipeline_verification_requests v
     where v.status = 'pending'
       and v.chapter_id in (
         select ii.entity_id from public.comic_pipeline_import_items ii
          where ii.import_id = p_import_id and ii.item_kind = 'chapter' and ii.entity_id is not null
       )
     order by v.id
     for update
  loop
    update public.comic_pipeline_verification_requests v
       set status = 'cancelled',
           verified_at = now(),
           verified_by = 'user:' || v_uid::text,
           details = jsonb_build_object('trigger', 'import_rejected')
     where v.id = v_vr.id;
    v_cancelled := v_cancelled + 1;
    perform comics_internal.emit_event(
      'verification', v_vr.id, v_work_id, 'verification_cancelled',
      v_uid, v_ak, 'rights_reviewer', v_display, p_request_key,
      jsonb_build_object('status', 'pending'),
      jsonb_build_object('status', 'cancelled'),
      v_reason,
      jsonb_build_object('chapter_id', v_vr.chapter_id, 'import_id', v_vr.import_id,
                         'requested_by', v_vr.requested_by)
    );
  end loop;

  perform comics_internal.emit_event(
    'import', p_import_id, v_work_id, 'import_rejected',
    v_uid, v_ak, 'rights_reviewer', v_display, p_request_key,
    jsonb_build_object('status', v_import.status),
    jsonb_build_object('status', 'rejected'),
    v_reason,
    jsonb_build_object('import_id', p_import_id, 'rejected_rights', v_rejected_rights,
                       'cancelled_verifications', v_cancelled)
  );

  v_result := jsonb_build_object(
    'import_id', p_import_id, 'work_id', v_work_id, 'status', 'rejected',
    'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_reject_import', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 13. User RPC: comic_request_page_verification (spec 4.3.7)
-- ---------------------------------------------------------------------------
create or replace function public.comic_request_page_verification(p_chapter_id uuid, p_request_key text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_import_id uuid;
  v_work public.comic_works;
  v_import public.comic_pipeline_imports;
  v_ch public.comic_chapters;
  v_chapter_key text;
  v_ch_def jsonb;
  v_pages jsonb;
  v_expected jsonb;
  v_req public.comic_pipeline_verification_requests;
  v_ver_id uuid;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'operator');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_request_page_verification', p_request_key,
    jsonb_build_object('chapter_id', p_chapter_id));
  if v_prev is not null then
    return v_prev;
  end if;

  select * into v_ch from public.comic_chapters c where c.id = p_chapter_id;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'chapter');
  end if;

  select i.id, i.work_id into v_import_id, v_work_id
    from public.comic_pipeline_imports i
   where i.status = 'submitted'
     and exists (
       select 1 from public.comic_pipeline_import_items ii
        where ii.import_id = i.id and ii.item_kind = 'chapter' and ii.entity_id = p_chapter_id
     )
   order by i.imported_at desc, i.id desc
   limit 1;
  if v_import_id is null then
    if exists (
      select 1 from public.comic_pipeline_import_items ii
       where ii.item_kind = 'chapter' and ii.entity_id = p_chapter_id
    ) then
      perform comics_internal.raise_error('INVALID_STATE', 'import is not submitted');
    else
      perform comics_internal.raise_error('NOT_FOUND', 'chapter is not linked to an import');
    end if;
  end if;

  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_import from public.comic_pipeline_imports i where i.id = v_import_id for update;
  select * into v_ch from public.comic_chapters c where c.id = p_chapter_id for update;

  if v_import.imported_by <> v_uid then
    perform comics_internal.raise_error('FORBIDDEN_OWNERSHIP', 'import');
  end if;
  if v_import.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import status is ' || v_import.status);
  end if;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('WORK_LIVE_EDIT_FORBIDDEN');
  end if;

  select ii.item_key into v_chapter_key
    from public.comic_pipeline_import_items ii
   where ii.import_id = v_import_id and ii.item_kind = 'chapter' and ii.entity_id = p_chapter_id;
  if v_chapter_key is null then
    perform comics_internal.raise_error('INVALID_STATE', 'chapter is not part of the import');
  end if;

  select c into v_ch_def
    from jsonb_array_elements(v_import.manifest->'chapters') c
   where c->>'chapter_key' = v_chapter_key;
  if v_ch_def is null then
    perform comics_internal.raise_error('INVALID_STATE', 'chapter is not in the manifest');
  end if;
  if (v_ch_def->>'content_kind') is distinct from 'images' then
    perform comics_internal.raise_error('INVALID_STATE', 'chapter is not an images chapter');
  end if;
  if jsonb_typeof(v_ch_def->'pages') is distinct from 'array'
     or jsonb_array_length(v_ch_def->'pages') not between 1 and 5000 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'chapters[].pages');
  end if;

  -- gates: effective hosting (this source) + translation rights covering the chapter
  if not comics_internal.right_covers_chapter_exists(v_work_id, p_chapter_id, v_ch.reading_source_id, 'hosting') then
    perform comics_internal.raise_error('GATE_FAILED', 'hosting_right_missing');
  end if;
  if not comics_internal.right_covers_chapter_exists(v_work_id, p_chapter_id, v_ch.reading_source_id, 'translation') then
    perform comics_internal.raise_error('GATE_FAILED', 'translation_right_missing');
  end if;

  -- existing pending request: reuse (also the resume path)
  select * into v_req from public.comic_pipeline_verification_requests v
   where v.chapter_id = p_chapter_id and v.status = 'pending'
   limit 1;
  if found then
    v_result := jsonb_build_object(
      'verification_request_id', v_req.id, 'chapter_id', p_chapter_id, 'import_id', v_req.import_id,
      'status', 'pending', 'reused', true, 'request_key', p_request_key, 'deduped', false
    );
    return comics_internal.idem_store(v_ak, 'comic_request_page_verification', p_request_key, v_result);
  end if;

  -- latest confirmed request with registered pages: reuse
  select * into v_req from public.comic_pipeline_verification_requests v
   where v.chapter_id = p_chapter_id
   order by v.requested_at desc, v.id desc
   limit 1;
  if found and v_req.status = 'confirmed'
     and exists (select 1 from public.comic_chapter_pages cp where cp.chapter_id = p_chapter_id) then
    v_result := jsonb_build_object(
      'verification_request_id', v_req.id, 'chapter_id', p_chapter_id, 'import_id', v_req.import_id,
      'status', 'confirmed', 'reused', true, 'request_key', p_request_key, 'deduped', false
    );
    return comics_internal.idem_store(v_ak, 'comic_request_page_verification', p_request_key, v_result);
  end if;

  -- expected snapshot, only from DB (page items of this import)
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'page_number', (pi.data->>'page_number')::int,
             'storage_path', pi.data->>'storage_path',
             'sha256', pi.data->>'sha256',
             'width', (pi.data->>'width')::int,
             'height', (pi.data->>'height')::int,
             'format', pi.data->>'format',
             'byte_size', (pi.data->>'byte_size')::int
           ) order by (pi.data->>'page_number')::int
         ), '[]'::jsonb)
    into v_pages
    from public.comic_pipeline_import_items pi
   where pi.import_id = v_import_id
     and pi.item_kind = 'page'
     and pi.data->>'chapter_id' = p_chapter_id::text;

  if v_pages is null or jsonb_array_length(v_pages) = 0 then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'pages');
  end if;
  if jsonb_array_length(v_pages) <> jsonb_array_length(v_ch_def->'pages')
     or (select count(distinct (e->>'page_number')::int) from jsonb_array_elements(v_pages) e) <> jsonb_array_length(v_pages)
     or exists (
       select 1 from jsonb_array_elements(v_pages) e
       where (e->>'page_number')::int < 1 or (e->>'page_number')::int > jsonb_array_length(v_pages)
     ) then
    perform comics_internal.raise_error('MANIFEST_INVALID', 'incomplete page set');
  end if;

  v_expected := jsonb_build_object(
    'chapter_id', p_chapter_id, 'work_id', v_work_id, 'import_id', v_import_id,
    'chapter_key', v_chapter_key, 'pages', v_pages
  );

  begin
    insert into public.comic_pipeline_verification_requests (
      chapter_id, import_id, content_kind, status, requested_by, request_key, expected
    ) values (
      p_chapter_id, v_import_id, 'images', 'pending', v_uid, p_request_key, v_expected
    ) returning id into v_ver_id;
  exception when unique_violation then
    select * into v_req from public.comic_pipeline_verification_requests v
     where v.chapter_id = p_chapter_id and v.status = 'pending'
     limit 1;
    if found then
      v_result := jsonb_build_object(
        'verification_request_id', v_req.id, 'chapter_id', p_chapter_id, 'import_id', v_req.import_id,
        'status', 'pending', 'reused', true, 'request_key', p_request_key, 'deduped', false
      );
      return comics_internal.idem_store(v_ak, 'comic_request_page_verification', p_request_key, v_result);
    end if;
    raise;
  end;

  perform comics_internal.emit_event(
    'verification', v_ver_id, v_work_id, 'verification_requested',
    v_uid, v_ak, 'operator', v_display, p_request_key,
    '{}'::jsonb,
    jsonb_build_object('status', 'pending', 'chapter_id', p_chapter_id, 'pages', jsonb_array_length(v_pages)),
    null,
    jsonb_build_object('import_id', v_import_id, 'chapter_key', v_chapter_key, 'requested_by', v_uid)
  );

  v_result := jsonb_build_object(
    'verification_request_id', v_ver_id, 'chapter_id', p_chapter_id, 'import_id', v_import_id,
    'status', 'pending', 'reused', false, 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_request_page_verification', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 14. User RPC: comic_register_text (spec 4.3.8)
-- ---------------------------------------------------------------------------
create or replace function public.comic_register_text(
  p_chapter_id uuid, p_content text, p_format text, p_request_key text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_import_id uuid;
  v_work public.comic_works;
  v_import public.comic_pipeline_imports;
  v_ch public.comic_chapters;
  v_chapter_key text;
  v_ch_def jsonb;
  v_text jsonb;
  v_norm text;
  v_sha text;
  v_text_id uuid;
  v_chars int;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'operator');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_register_text', p_request_key,
    jsonb_build_object(
      'chapter_id', p_chapter_id, 'format', p_format,
      'content_sha256', encode(sha256(convert_to(coalesce(p_content, ''), 'UTF8')), 'hex'),
      'content_len', octet_length(coalesce(p_content, ''))
    ));
  if v_prev is not null then
    return v_prev;
  end if;

  select * into v_ch from public.comic_chapters c where c.id = p_chapter_id;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'chapter');
  end if;

  select i.id, i.work_id into v_import_id, v_work_id
    from public.comic_pipeline_imports i
   where i.status = 'submitted'
     and exists (
       select 1 from public.comic_pipeline_import_items ii
        where ii.import_id = i.id and ii.item_kind = 'chapter' and ii.entity_id = p_chapter_id
     )
   order by i.imported_at desc, i.id desc
   limit 1;
  if v_import_id is null then
    if exists (
      select 1 from public.comic_pipeline_import_items ii
       where ii.item_kind = 'chapter' and ii.entity_id = p_chapter_id
    ) then
      perform comics_internal.raise_error('INVALID_STATE', 'import is not submitted');
    else
      perform comics_internal.raise_error('NOT_FOUND', 'chapter is not linked to an import');
    end if;
  end if;

  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_import from public.comic_pipeline_imports i where i.id = v_import_id for update;
  select * into v_ch from public.comic_chapters c where c.id = p_chapter_id for update;

  if v_import.imported_by <> v_uid then
    perform comics_internal.raise_error('FORBIDDEN_OWNERSHIP', 'import');
  end if;
  if v_import.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import status is ' || v_import.status);
  end if;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('WORK_LIVE_EDIT_FORBIDDEN');
  end if;

  select ii.item_key into v_chapter_key
    from public.comic_pipeline_import_items ii
   where ii.import_id = v_import_id and ii.item_kind = 'chapter' and ii.entity_id = p_chapter_id;
  if v_chapter_key is null then
    perform comics_internal.raise_error('INVALID_STATE', 'chapter is not part of the import');
  end if;
  select c into v_ch_def
    from jsonb_array_elements(v_import.manifest->'chapters') c
   where c->>'chapter_key' = v_chapter_key;
  if v_ch_def is null then
    perform comics_internal.raise_error('INVALID_STATE', 'chapter is not in the manifest');
  end if;
  if (v_ch_def->>'content_kind') is distinct from 'text' then
    perform comics_internal.raise_error('INVALID_STATE', 'chapter is not a text chapter');
  end if;
  v_text := v_ch_def->'text';
  if v_text is null or jsonb_typeof(v_text) <> 'object'
     or jsonb_typeof(v_text->'format') is distinct from 'string'
     or jsonb_typeof(v_text->'sha256') is distinct from 'string' then
    perform comics_internal.raise_error('INVALID_STATE', 'chapter text descriptor is missing');
  end if;

  -- 3. input validation
  if p_content is null then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'content');
  end if;
  if octet_length(p_content) > 8000000 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'content too large');
  end if;
  if p_format is null or p_format not in ('markdown', 'plain') or p_format <> (v_text->>'format') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'format');
  end if;

  -- 4. normalization
  v_norm := p_content;
  if left(v_norm, 1) = chr(65279) then
    v_norm := substr(v_norm, 2);
  end if;
  v_norm := replace(replace(v_norm, E'\r\n', E'\n'), E'\r', E'\n');
  v_norm := regexp_replace(v_norm, E'\n+$', '');
  v_norm := v_norm || E'\n';
  if char_length(btrim(v_norm, E' \t\r\n')) not between 1 and 2000000 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'content is empty or too long');
  end if;
  if v_norm ~ E'[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]' then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'content contains forbidden control characters');
  end if;

  -- 5. hash of the normalized text
  v_sha := encode(sha256(convert_to(v_norm, 'UTF8')), 'hex');
  if v_sha <> (v_text->>'sha256') then
    perform comics_internal.raise_error('CONTENT_REJECTED', 'normalized text sha256 does not match manifest');
  end if;

  -- 6. gates
  if not comics_internal.right_covers_chapter_exists(v_work_id, p_chapter_id, v_ch.reading_source_id, 'hosting') then
    perform comics_internal.raise_error('GATE_FAILED', 'hosting_right_missing');
  end if;
  if not comics_internal.right_covers_chapter_exists(v_work_id, p_chapter_id, v_ch.reading_source_id, 'translation') then
    perform comics_internal.raise_error('GATE_FAILED', 'translation_right_missing');
  end if;

  -- 7. already registered text is locked
  if exists (select 1 from public.comic_chapter_texts t where t.chapter_id = p_chapter_id) then
    perform comics_internal.raise_error('CONTENT_LOCKED', 'text already registered');
  end if;

  -- 8. insert
  v_chars := char_length(v_norm);
  begin
    insert into public.comic_chapter_texts (chapter_id, language, format, content, content_sha256, char_count)
    values (p_chapter_id, 'ru', p_format, v_norm, v_sha, v_chars)
    returning id into v_text_id;
  exception when unique_violation then
    perform comics_internal.raise_error('CONTENT_LOCKED', 'text already registered');
  end;

  update public.comic_pipeline_import_items ii
     set entity_id = v_text_id,
         data = ii.data || jsonb_build_object('char_count', v_chars)
   where ii.import_id = v_import_id and ii.item_kind = 'text' and ii.item_key = v_chapter_key || ':text';

  perform comics_internal.emit_event(
    'content', v_text_id, v_work_id, 'text_registered',
    v_uid, v_ak, 'operator', v_display, p_request_key,
    '{}'::jsonb,
    jsonb_build_object('chapter_id', p_chapter_id, 'format', p_format, 'sha256', v_sha, 'char_count', v_chars),
    null,
    jsonb_build_object('import_id', v_import_id, 'chapter_key', v_chapter_key)
  );

  v_result := jsonb_build_object(
    'text_id', v_text_id, 'chapter_id', p_chapter_id, 'format', p_format,
    'sha256', v_sha, 'char_count', v_chars, 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_register_text', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 15. User RPC: comic_publish (spec 4.3.9)
-- ---------------------------------------------------------------------------
create or replace function public.comic_publish(p_work_id uuid, p_request_key text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work public.comic_works;
  v_import public.comic_pipeline_imports;
  v_ch_import public.comic_pipeline_imports;
  v_work_gates text[] := '{}'::text[];
  v_gates text[];
  v_ch public.comic_chapters;
  v_source public.comic_reading_sources;
  v_source_found boolean;
  v_ch_def jsonb;
  v_chapter_key text;
  v_txt public.comic_chapter_texts;
  v_txt_found boolean;
  v_expected_pages int;
  v_reg_pages int;
  v_published uuid[] := '{}'::uuid[];
  v_hidden uuid[] := '{}'::uuid[];
  v_skipped jsonb := '[]'::jsonb;
  v_published_at timestamptz;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'publisher');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_publish', p_request_key,
    jsonb_build_object('work_id', p_work_id));
  if v_prev is not null then
    return v_prev;
  end if;

  select * into v_work from public.comic_works w where w.id = p_work_id for update;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'work');
  end if;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('ALREADY_PUBLISHED');
  end if;
  if v_work.publication_status not in ('draft', 'pending_verification', 'rejected', 'expired') then
    perform comics_internal.raise_error('INVALID_STATE', 'publication_status is ' || v_work.publication_status);
  end if;

  -- deterministic locks: last submitted import, then rights/chapters/sources by id asc
  select * into v_import
    from public.comic_pipeline_imports i
   where i.work_id = p_work_id and i.status = 'submitted'
   order by i.imported_at desc, i.id desc
   limit 1
   for update;
  perform 1 from public.comic_rights r where r.work_id = p_work_id order by r.id for update;
  perform 1 from public.comic_chapters c where c.work_id = p_work_id order by c.id for update;
  perform 1 from public.comic_reading_sources s where s.work_id = p_work_id order by s.id for update;
  -- re-read the work row after waiting for locks held by other transactions
  select * into v_work from public.comic_works w where w.id = p_work_id;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('ALREADY_PUBLISHED');
  end if;

  -- work-level gates
  if not exists (
    select 1 from public.comic_rights r
     where r.work_id = p_work_id and r.permission = 'metadata' and r.reading_source_id is null
       and comics_internal.right_active_rf(r)
  ) then
    v_work_gates := array_append(v_work_gates, 'metadata_right_missing');
  end if;
  if v_work.metadata_review_status <> 'approved'
     or v_work.title_ru_status not in ('source_verified', 'editorially_verified')
     or v_work.title_ru is null or btrim(v_work.title_ru) = '' then
    v_work_gates := array_append(v_work_gates, 'metadata_review_pending');
  end if;
  if v_work.title_ru is null or v_work.title_ru !~ '[А-Яа-яЁё]' then
    v_work_gates := array_append(v_work_gates, 'title_ru_invalid');
  end if;
  if v_work.is_adult then
    v_work_gates := array_append(v_work_gates, 'adult_not_allowed');
  end if;
  if v_work.content_rating_status <> 'verified_non_adult'
     or v_work.content_rating_source is null or btrim(v_work.content_rating_source) = ''
     or v_work.content_rating_checked_at is null then
    v_work_gates := array_append(v_work_gates, 'rating_not_verified');
  end if;
  if not exists (
    select 1 from public.comic_rights r
     where r.work_id = p_work_id and r.permission = 'translation' and r.reading_source_id is null
       and r.language = 'ru' and comics_internal.right_active_rf(r)
  ) then
    v_work_gates := array_append(v_work_gates, 'translation_right_missing');
  end if;

  if cardinality(v_work_gates) > 0 then
    perform comics_internal.raise_error('GATE_FAILED', to_jsonb(v_work_gates)::text);
  end if;

  -- per-chapter gates
  for v_ch in select * from public.comic_chapters c where c.work_id = p_work_id order by c.id loop
    v_gates := '{}'::text[];
    v_source_found := false;
    if v_ch.reading_source_id is not null then
      select * into v_source from public.comic_reading_sources s
       where s.id = v_ch.reading_source_id and s.work_id = p_work_id;
      v_source_found := found;
    end if;

    if v_ch.published_at is null or v_ch.published_at > current_date then
      v_gates := array_append(v_gates, 'chapter_date_missing_or_future');
    end if;
    if not v_source_found or v_source.reading_mode <> 'licensed_hosted' then
      v_gates := array_append(v_gates, 'source_not_hosted');
      v_gates := array_append(v_gates, 'chapter_kind_unsupported');
    end if;
    if not v_source_found or v_source.language <> 'ru' then
      v_gates := array_append(v_gates, 'source_language_not_ru');
    end if;
    if not v_source_found
       or v_source.terms_review_status <> 'approved'
       or v_source.terms_url is null or btrim(v_source.terms_url) = ''
       or v_source.terms_checked_at is null
       or v_source.terms_reviewed_by is null or btrim(v_source.terms_reviewed_by) = ''
       or v_source.is_active = false then
      v_gates := array_append(v_gates, 'source_terms_not_approved');
    end if;
    if v_ch.reading_source_id is null
       or not comics_internal.right_covers_chapter_exists(p_work_id, v_ch.id, v_ch.reading_source_id, 'hosting') then
      v_gates := array_append(v_gates, 'hosting_right_missing');
    end if;
    if not comics_internal.right_covers_chapter_exists(p_work_id, v_ch.id, v_ch.reading_source_id, 'translation') then
      v_gates := array_append(v_gates, 'translation_right_missing');
    end if;

    -- content gate: resolve the latest submitted import containing this chapter
    select i.* into v_ch_import
      from public.comic_pipeline_imports i
     where i.work_id = p_work_id and i.status = 'submitted'
       and exists (
         select 1 from public.comic_pipeline_import_items ii
          where ii.import_id = i.id and ii.item_kind = 'chapter' and ii.entity_id = v_ch.id
       )
     order by i.imported_at desc, i.id desc
     limit 1;
    v_ch_def := null;
    v_chapter_key := null;
    if v_ch_import.id is not null then
      select ii.item_key into v_chapter_key
        from public.comic_pipeline_import_items ii
       where ii.import_id = v_ch_import.id and ii.item_kind = 'chapter' and ii.entity_id = v_ch.id;
      select c into v_ch_def
        from jsonb_array_elements(v_ch_import.manifest->'chapters') c
       where c->>'chapter_key' = v_chapter_key;
    end if;

    if v_ch_def is null or (v_ch_def->>'content_kind') not in ('images', 'text') then
      v_gates := array_append(v_gates, 'content_not_verified');
    elsif v_ch_def->>'content_kind' = 'images' then
      if not exists (
        select 1 from public.comic_pipeline_verification_requests v
         where v.chapter_id = v_ch.id and v.status = 'confirmed'
      ) then
        v_gates := array_append(v_gates, 'content_not_verified');
      else
        select count(*) into v_expected_pages
          from public.comic_pipeline_import_items pi
         where pi.import_id = v_ch_import.id and pi.item_kind = 'page'
           and pi.data->>'chapter_id' = v_ch.id::text;
        select count(*) into v_reg_pages
          from public.comic_chapter_pages cp where cp.chapter_id = v_ch.id;
        if v_expected_pages = 0 or v_expected_pages <> v_reg_pages or exists (
          select 1 from public.comic_pipeline_import_items pi
           where pi.import_id = v_ch_import.id and pi.item_kind = 'page'
             and pi.data->>'chapter_id' = v_ch.id::text
             and not exists (
               select 1 from public.comic_chapter_pages cp
                where cp.chapter_id = v_ch.id
                  and cp.page_number = (pi.data->>'page_number')::int
                  and cp.storage_path = pi.data->>'storage_path'
                  and cp.checksum_sha256 = pi.data->>'sha256'
                  and cp.byte_size = (pi.data->>'byte_size')::int
                  and cp.format = pi.data->>'format'
             )
        ) then
          v_gates := array_append(v_gates, 'content_not_verified');
        end if;
      end if;
    else
      -- text chapter
      v_txt := null;
      select * into v_txt from public.comic_chapter_texts t where t.chapter_id = v_ch.id;
      v_txt_found := found;
      if not v_txt_found or v_txt.content_sha256 is null
         or jsonb_typeof(v_ch_def->'text'->'sha256') is distinct from 'string'
         or v_txt.content_sha256 <> (v_ch_def->'text'->>'sha256') then
        v_gates := array_append(v_gates, 'content_not_verified');
      end if;
    end if;

    if cardinality(v_gates) = 0 then
      v_published := array_append(v_published, v_ch.id);
    else
      v_hidden := array_append(v_hidden, v_ch.id);
      v_skipped := v_skipped || jsonb_build_array(
        jsonb_build_object('chapter_id', v_ch.id, 'gates', to_jsonb(v_gates))
      );
    end if;
  end loop;

  if cardinality(v_published) = 0 then
    perform comics_internal.raise_error('GATE_FAILED',
      jsonb_build_object('code', 'no_publishable_chapters', 'chapters', v_skipped)::text);
  end if;

  update public.comic_works w
     set publication_status = 'approved', published_at = now()
   where w.id = p_work_id
   returning w.published_at into v_published_at;

  update public.comic_chapters c set availability = 'public'
   where c.id = any(v_published);
  update public.comic_chapters c set availability = 'hidden'
   where c.work_id = p_work_id and c.id <> all(v_published) and c.availability <> 'hidden';

  perform comics_internal.emit_event(
    'publication', p_work_id, p_work_id, 'work_published',
    v_uid, v_ak, 'publisher', v_display, p_request_key,
    jsonb_build_object('publication_status', v_work.publication_status),
    jsonb_build_object('publication_status', 'approved',
                       'published_chapters', to_jsonb(v_published),
                       'hidden_chapters', to_jsonb(v_hidden)),
    null,
    jsonb_build_object('import_id', v_import.id,
                       'published', cardinality(v_published),
                       'hidden', cardinality(v_hidden),
                       'skipped', v_skipped)
  );

  v_result := jsonb_build_object(
    'work_id', p_work_id, 'publication_status', 'approved', 'published_at', v_published_at,
    'published_chapters', to_jsonb(v_published), 'hidden_chapters', to_jsonb(v_hidden),
    'skipped', v_skipped, 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_publish', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 16. User RPC: comic_revoke_right (spec 4.3.10)
-- ---------------------------------------------------------------------------
create or replace function public.comic_revoke_right(
  p_right_id uuid, p_reason text, p_request_key text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_role text;
  v_ak text;
  v_prev jsonb;
  v_work_id uuid;
  v_import_id uuid;
  v_work public.comic_works;
  v_import public.comic_pipeline_imports;
  v_right public.comic_rights;
  v_reason text;
  v_loss jsonb;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  select a.role, a.display_name into v_role, v_display
    from public.comic_pipeline_actors a
   where a.user_id = v_uid and a.role in ('rights_reviewer', 'publisher') and a.is_active
   order by case a.role when 'publisher' then 0 else 1 end
   limit 1;
  if v_role is null then
    perform comics_internal.raise_error('ROLE_REQUIRED', 'rights_reviewer|publisher');
  end if;
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_revoke_right', p_request_key,
    jsonb_build_object('right_id', p_right_id, 'reason', p_reason));
  if v_prev is not null then
    return v_prev;
  end if;

  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is null or char_length(v_reason) not between 8 and 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason is required (8..500 chars)');
  end if;

  select r.work_id, r.import_id into v_work_id, v_import_id
    from public.comic_rights r where r.id = p_right_id;
  if v_work_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'right');
  end if;
  if v_import_id is null then
    perform comics_internal.raise_error('LEGACY_RIGHT');
  end if;

  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_import from public.comic_pipeline_imports i where i.id = v_import_id for update;
  select * into v_right from public.comic_rights r where r.id = p_right_id for update;

  if v_right.import_id is null then
    perform comics_internal.raise_error('LEGACY_RIGHT');
  end if;
  if v_import.imported_by = v_uid then
    perform comics_internal.raise_error('SELF_REVIEW_FORBIDDEN');
  end if;
  if v_right.status <> 'approved' then
    perform comics_internal.raise_error('INVALID_STATE', 'right status is ' || v_right.status);
  end if;

  update public.comic_rights r
     set status = 'rejected', reviewed_at = now(), reviewed_by = 'user:' || v_uid::text
   where r.id = p_right_id;

  v_loss := comics_internal.apply_right_loss(
    v_work_id, p_right_id, 'rejected',
    v_uid, v_ak, v_role, v_display, p_request_key, v_reason
  );

  perform comics_internal.emit_event(
    'right', p_right_id, v_work_id, 'right_revoked',
    v_uid, v_ak, v_role, v_display, p_request_key,
    jsonb_build_object('status', 'approved'),
    jsonb_build_object('status', 'rejected',
                       'withdrawn', (v_loss->>'withdrawn')::boolean,
                       'hidden_chapters', v_loss->'hidden_chapters'),
    v_reason,
    jsonb_build_object('permission', v_right.permission, 'reading_source_id', v_right.reading_source_id)
  );

  v_result := jsonb_build_object(
    'right_id', p_right_id, 'work_id', v_work_id, 'permission', v_right.permission,
    'status', 'rejected', 'withdrawn', (v_loss->>'withdrawn')::boolean,
    'hidden_chapters', v_loss->'hidden_chapters',
    'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_revoke_right', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 17. User RPC: comic_withdraw_publication (spec 4.3.11)
-- ---------------------------------------------------------------------------
create or replace function public.comic_withdraw_publication(
  p_work_id uuid, p_reason text, p_request_key text
) returns jsonb language plpgsql security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_display text;
  v_ak text;
  v_prev jsonb;
  v_work public.comic_works;
  v_reason text;
  v_hidden uuid[] := '{}'::uuid[];
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  v_display := comics_internal.require_role(v_uid, 'publisher');
  perform comics_internal.check_request_key(p_request_key);
  v_ak := comics_internal.actor_key(v_uid);

  v_prev := comics_internal.idem_begin(v_ak, 'comic_withdraw_publication', p_request_key,
    jsonb_build_object('work_id', p_work_id, 'reason', p_reason));
  if v_prev is not null then
    return v_prev;
  end if;

  v_reason := nullif(btrim(coalesce(p_reason, '')), '');
  if v_reason is null or char_length(v_reason) not between 8 and 500 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'reason is required (8..500 chars)');
  end if;

  select * into v_work from public.comic_works w where w.id = p_work_id for update;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'work');
  end if;
  if v_work.publication_status <> 'approved' then
    perform comics_internal.raise_error('NOT_PUBLISHED');
  end if;

  select coalesce(array_agg(c.id order by c.id), '{}'::uuid[]) into v_hidden
    from public.comic_chapters c
   where c.work_id = p_work_id and c.availability <> 'hidden';

  update public.comic_chapters c set availability = 'hidden'
   where c.work_id = p_work_id and c.availability <> 'hidden';
  update public.comic_works w
     set publication_status = 'rejected', published_at = null
   where w.id = p_work_id;

  perform comics_internal.emit_event(
    'publication', p_work_id, p_work_id, 'publication_withdrawn',
    v_uid, v_ak, 'publisher', v_display, p_request_key,
    jsonb_build_object('publication_status', 'approved'),
    jsonb_build_object('publication_status', 'rejected', 'hidden_chapters', cardinality(v_hidden)),
    v_reason,
    jsonb_build_object('trigger', 'manual_withdraw')
  );

  v_result := jsonb_build_object(
    'work_id', p_work_id, 'publication_status', 'rejected',
    'hidden_chapters', to_jsonb(v_hidden), 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_withdraw_publication', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 18. Read-only RPC: comic_pipeline_whoami (spec 4.4)
-- ---------------------------------------------------------------------------
create or replace function public.comic_pipeline_whoami()
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_roles jsonb;
  v_names jsonb;
begin
  v_uid := comics_internal.require_uid();
  select coalesce(jsonb_agg(a.role order by a.role), '[]'::jsonb),
         coalesce(jsonb_object_agg(a.role, a.display_name), '{}'::jsonb)
    into v_roles, v_names
    from public.comic_pipeline_actors a
   where a.user_id = v_uid and a.is_active;
  return jsonb_build_object('user_id', v_uid, 'roles', v_roles, 'display_names', v_names);
end $fn$;

-- ---------------------------------------------------------------------------
-- 19. Read-only RPC: comic_import_view (spec 4.4)
-- ---------------------------------------------------------------------------
create or replace function public.comic_import_view(p_import_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_is_reviewer boolean := false;
  v_is_publisher boolean := false;
  v_is_operator boolean := false;
  v_work_id uuid;
  v_imported_by uuid;
  v_result jsonb;
begin
  v_uid := comics_internal.require_uid();
  select exists (select 1 from public.comic_pipeline_actors a where a.user_id = v_uid and a.role = 'rights_reviewer' and a.is_active)
    into v_is_reviewer;
  select exists (select 1 from public.comic_pipeline_actors a where a.user_id = v_uid and a.role = 'publisher' and a.is_active)
    into v_is_publisher;
  select exists (select 1 from public.comic_pipeline_actors a where a.user_id = v_uid and a.role = 'operator' and a.is_active)
    into v_is_operator;

  if not (v_is_reviewer or v_is_publisher or v_is_operator) then
    perform comics_internal.raise_error('ROLE_REQUIRED', 'operator|rights_reviewer|publisher');
  end if;

  select i.work_id, i.imported_by into v_work_id, v_imported_by
    from public.comic_pipeline_imports i where i.id = p_import_id;
  if v_work_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'import');
  end if;

  if not (v_is_reviewer or v_is_publisher) then
    if v_imported_by is distinct from v_uid then
      perform comics_internal.raise_error('FORBIDDEN_OWNERSHIP', 'import');
    end if;
  end if;

  select jsonb_build_object(
    'import', (
      select jsonb_build_object(
        'id', i.id, 'work_id', i.work_id, 'import_key', i.import_key, 'status', i.status,
        'imported_by', i.imported_by, 'imported_at', i.imported_at, 'submitted_at', i.submitted_at,
        'rejected_at', i.rejected_at, 'rejection_reason', i.rejection_reason,
        'manifest_sha256', i.manifest_sha256
      ) from public.comic_pipeline_imports i where i.id = p_import_id
    ),
    'work', (
      select jsonb_build_object(
        'id', w.id, 'internal_key', w.internal_key, 'slug', w.slug, 'title_ru', w.title_ru,
        'title_ru_status', w.title_ru_status, 'kind', w.kind, 'description_ru', w.description_ru,
        'publication_year', w.publication_year, 'publishing_status', w.publishing_status,
        'country_code', w.country_code, 'genres', to_jsonb(w.genres), 'cover_url', w.cover_url,
        'is_adult', w.is_adult, 'publication_status', w.publication_status, 'published_at', w.published_at,
        'metadata_review_status', w.metadata_review_status,
        'content_rating_status', w.content_rating_status,
        'content_rating_source', w.content_rating_source,
        'content_rating_checked_at', w.content_rating_checked_at,
        'content_rating_evidence_url', w.content_rating_evidence_url
      ) from public.comic_works w where w.id = v_work_id
    ),
    'sources', coalesce((
      select jsonb_agg(jsonb_build_object(
        'source_id', s.id, 'source_key', ii.data->>'source_key', 'source_name', s.source_name,
        'reading_mode', s.reading_mode, 'language', s.language, 'source_url', s.source_url,
        'terms_url', s.terms_url, 'terms_review_status', s.terms_review_status,
        'terms_checked_at', s.terms_checked_at, 'terms_reviewed_by', s.terms_reviewed_by,
        'attribution_text', s.attribution_text, 'is_active', s.is_active
      ) order by ii.item_key)
      from public.comic_pipeline_import_items ii
      join public.comic_reading_sources s on s.id = ii.entity_id
      where ii.import_id = p_import_id and ii.item_kind = 'source'
    ), '[]'::jsonb),
    'chapters', coalesce((
      select jsonb_agg(jsonb_build_object(
        'chapter_id', c.id,
        'chapter_key', ii.item_key,
        'source_id', c.reading_source_id,
        'chapter_number_text', c.chapter_number_text,
        'chapter_kind', c.chapter_kind,
        'title_ru', c.title_ru,
        'published_at', c.published_at,
        'availability', c.availability,
        'content_kind', ii.data->>'content_kind',
        'content_registered', case
          when ii.data->>'content_kind' = 'text' then
            exists (select 1 from public.comic_chapter_texts t where t.chapter_id = c.id)
          else
            exists (select 1 from public.comic_chapter_pages cp where cp.chapter_id = c.id)
        end,
        'verification', (
          select jsonb_build_object('id', v.id, 'status', v.status, 'rejection_code', v.rejection_code)
            from public.comic_pipeline_verification_requests v
           where v.chapter_id = c.id
           order by v.requested_at desc, v.id desc
           limit 1
        )
      ) order by ii.item_key)
      from public.comic_pipeline_import_items ii
      join public.comic_chapters c on c.id = ii.entity_id
      where ii.import_id = p_import_id and ii.item_kind = 'chapter'
    ), '[]'::jsonb),
    'rights', coalesce((
      select jsonb_agg(jsonb_build_object(
        'right_id', r.id, 'right_key', ii.data->>'right_key', 'work_id', r.work_id,
        'permission', r.permission, 'reading_source_id', r.reading_source_id, 'status', r.status,
        'rights_holder', r.rights_holder, 'legal_basis', r.legal_basis, 'evidence_ref', r.evidence_ref,
        'valid_from', r.valid_from, 'valid_until', r.valid_until, 'territories', to_jsonb(r.territories),
        'chapters_all', r.chapters_all, 'allowed_chapter_keys', to_jsonb(r.allowed_chapter_keys),
        'language', r.language, 'notes_internal', r.notes_internal, 'reviewed_by', r.reviewed_by,
        'reviewed_at', r.reviewed_at, 'import_id', r.import_id,
        'created_at', r.created_at, 'updated_at', r.updated_at
      ) order by ii.item_key)
      from public.comic_pipeline_import_items ii
      join public.comic_rights r on r.id = ii.entity_id
      where ii.import_id = p_import_id and ii.item_kind = 'right'
    ), '[]'::jsonb),
    'pages', coalesce((
      select jsonb_agg(jsonb_build_object(
        'chapter_key', pi.data->>'chapter_key', 'chapter_id', pi.data->>'chapter_id',
        'page_number', (pi.data->>'page_number')::int, 'storage_path', pi.data->>'storage_path',
        'sha256', pi.data->>'sha256', 'width', (pi.data->>'width')::int,
        'height', (pi.data->>'height')::int, 'format', pi.data->>'format',
        'byte_size', (pi.data->>'byte_size')::int
      ) order by pi.data->>'chapter_key', (pi.data->>'page_number')::int)
      from public.comic_pipeline_import_items pi
      where pi.import_id = p_import_id and pi.item_kind = 'page'
    ), '[]'::jsonb)
  ) into v_result;
  return v_result;
end $fn$;

-- ---------------------------------------------------------------------------
-- 20. Read-only RPC: comic_pipeline_queue (spec 4.4)
-- ---------------------------------------------------------------------------
create or replace function public.comic_pipeline_queue(p_filter text default 'review', p_limit int default 50)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_role text;
  v_filter text := coalesce(p_filter, 'review');
  v_limit int := coalesce(p_limit, 50);
  v_items jsonb;
  v_total int;
begin
  v_uid := comics_internal.require_uid();
  select a.role into v_role
    from public.comic_pipeline_actors a
   where a.user_id = v_uid and a.is_active and a.role in ('rights_reviewer', 'publisher')
   order by case a.role when 'publisher' then 0 else 1 end
   limit 1;
  if v_role is null then
    perform comics_internal.raise_error('ROLE_REQUIRED', 'rights_reviewer|publisher');
  end if;
  if v_filter not in ('review', 'published', 'all') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'filter');
  end if;
  if v_limit not between 1 and 200 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'limit');
  end if;

  with rows as (
    select
      i.id as import_id,
      i.work_id,
      w.slug,
      w.title_ru,
      i.status as import_status,
      w.publication_status,
      w.metadata_review_status,
      (select count(*) from public.comic_rights r where r.import_id = i.id and r.status = 'pending_review')::int as rights_pending,
      (select count(*) from public.comic_rights r where r.import_id = i.id and r.status = 'approved')::int as rights_approved,
      (select count(*) from public.comic_rights r where r.import_id = i.id and r.status = 'rejected')::int as rights_rejected,
      (select count(*) from public.comic_pipeline_import_items si
         join public.comic_reading_sources s on s.id = si.entity_id
        where si.import_id = i.id and si.item_kind = 'source'
          and s.terms_review_status = 'pending_review')::int as terms_pending,
      (select count(*) from public.comic_pipeline_import_items ci
         join public.comic_chapters c on c.id = ci.entity_id
        where ci.import_id = i.id and ci.item_kind = 'chapter'
          and (
            (ci.data->>'content_kind' = 'images' and exists (
               select 1 from public.comic_pipeline_verification_requests v
                where v.chapter_id = c.id and v.status = 'confirmed'))
            or (ci.data->>'content_kind' = 'text' and exists (
               select 1 from public.comic_chapter_texts t where t.chapter_id = c.id))
          ))::int as chapters_verified,
      (select count(distinct v.chapter_id) from public.comic_pipeline_verification_requests v
        where v.status = 'pending'
          and v.chapter_id in (
            select ci.entity_id from public.comic_pipeline_import_items ci
             where ci.import_id = i.id and ci.item_kind = 'chapter'
          ))::int as chapters_pending,
      (select count(*) from public.comic_pipeline_import_items ci
        where ci.import_id = i.id and ci.item_kind = 'chapter')::int as chapters_total,
      greatest(w.updated_at, i.updated_at) as updated_at
    from public.comic_pipeline_imports i
    join public.comic_works w on w.id = i.work_id
    where case v_filter
            when 'review' then i.status = 'submitted'
            when 'published' then i.status = 'submitted' and w.publication_status = 'approved'
            else true
          end
  )
  select
    coalesce((select jsonb_agg(jsonb_build_object(
      'work_id', r.work_id, 'import_id', r.import_id, 'slug', r.slug, 'title_ru', r.title_ru,
      'import_status', r.import_status, 'publication_status', r.publication_status,
      'metadata_review_status', r.metadata_review_status,
      'rights_pending', r.rights_pending, 'rights_approved', r.rights_approved,
      'rights_rejected', r.rights_rejected, 'terms_pending', r.terms_pending,
      'chapters_verified', r.chapters_verified, 'chapters_pending', r.chapters_pending,
      'chapters_total', r.chapters_total, 'updated_at', r.updated_at
    ) order by r.updated_at desc, r.import_id)
      from (select * from rows order by updated_at desc, import_id limit v_limit) r), '[]'::jsonb),
    (select count(*)::int from rows)
  into v_items, v_total;

  return jsonb_build_object('items', v_items, 'total', v_total);
end $fn$;

-- ---------------------------------------------------------------------------
-- 21. Read-only RPC: comic_pipeline_audit (spec 4.4)
-- ---------------------------------------------------------------------------
create or replace function public.comic_pipeline_audit(p_work_id uuid, p_limit int default 100)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid;
  v_role text;
  v_limit int := coalesce(p_limit, 100);
  v_events jsonb;
begin
  v_uid := comics_internal.require_uid();
  select a.role into v_role
    from public.comic_pipeline_actors a
   where a.user_id = v_uid and a.is_active and a.role in ('rights_reviewer', 'publisher')
   order by case a.role when 'publisher' then 0 else 1 end
   limit 1;
  if v_role is null then
    perform comics_internal.raise_error('ROLE_REQUIRED', 'rights_reviewer|publisher');
  end if;
  if v_limit not between 1 and 200 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'limit');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id, 'entity_type', e.entity_type, 'entity_id', e.entity_id, 'action', e.action,
    'actor_key', e.actor_key, 'actor_role', e.actor_role, 'actor_display', e.actor_display,
    'request_key', e.request_key, 'from_state', e.from_state, 'to_state', e.to_state,
    'reason', e.reason, 'details', e.details, 'created_at', e.created_at
  ) order by e.created_at desc, e.id desc), '[]'::jsonb)
    into v_events
    from (
      select * from public.comic_pipeline_events ev
       where ev.work_id = p_work_id
       order by ev.created_at desc, ev.id desc
       limit v_limit
    ) e;

  return jsonb_build_object('events', v_events);
end $fn$;

-- ---------------------------------------------------------------------------
-- 22. Internal: trusted content verifier (spec 6.2). EXECUTE: service_role only.
-- ---------------------------------------------------------------------------
create or replace function comics_internal.comic_verifier_fetch(
  p_verification_id uuid, p_actor_uid uuid
) returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $fn$
declare
  v_ver public.comic_pipeline_verification_requests;
  v_imp public.comic_pipeline_imports;
  v_work public.comic_works;
  v_ch public.comic_chapters;
begin
  if p_actor_uid is null then
    perform comics_internal.raise_error('AUTH_REQUIRED');
  end if;
  if not exists (
    select 1 from public.comic_pipeline_actors a
     where a.user_id = p_actor_uid and a.role = 'operator' and a.is_active
  ) then
    perform comics_internal.raise_error('ROLE_REQUIRED', 'operator');
  end if;

  select * into v_ver from public.comic_pipeline_verification_requests v where v.id = p_verification_id;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'verification');
  end if;
  if v_ver.status <> 'pending' then
    perform comics_internal.raise_error('INVALID_STATE', 'verification status is ' || v_ver.status);
  end if;
  if v_ver.requested_by <> p_actor_uid then
    perform comics_internal.raise_error('FORBIDDEN_OWNERSHIP', 'verification');
  end if;

  select * into v_imp from public.comic_pipeline_imports i where i.id = v_ver.import_id;
  if not found or v_imp.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import is not submitted');
  end if;
  select * into v_work from public.comic_works w where w.id = v_imp.work_id;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'work');
  end if;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('WORK_LIVE_EDIT_FORBIDDEN');
  end if;
  select * into v_ch from public.comic_chapters c where c.id = v_ver.chapter_id;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'chapter');
  end if;
  if exists (select 1 from public.comic_chapter_pages cp where cp.chapter_id = v_ver.chapter_id) then
    perform comics_internal.raise_error('INVALID_STATE', 'pages already registered');
  end if;

  if not comics_internal.right_covers_chapter_exists(v_work.id, v_ch.id, v_ch.reading_source_id, 'hosting') then
    perform comics_internal.raise_error('GATE_FAILED', 'hosting_right_missing');
  end if;
  if not comics_internal.right_covers_chapter_exists(v_work.id, v_ch.id, v_ch.reading_source_id, 'translation') then
    perform comics_internal.raise_error('GATE_FAILED', 'translation_right_missing');
  end if;

  return jsonb_build_object(
    'verification_id', v_ver.id,
    'chapter_id', v_ver.chapter_id,
    'import_id', v_ver.import_id,
    'work_id', v_imp.work_id,
    'request_key', v_ver.request_key,
    'pages', coalesce(v_ver.expected->'pages', '[]'::jsonb)
  );
end $fn$;

-- Expected MIME per format (spec 6.2.2).
create or replace function comics_internal.format_mime(p_format text)
returns text language sql immutable set search_path = public, pg_temp as $fn$
  select case p_format
    when 'png' then 'image/png'
    when 'jpeg' then 'image/jpeg'
    when 'webp' then 'image/webp'
    when 'avif' then 'image/avif'
  end;
$fn$;

create or replace function comics_internal.comic_confirm_content(
  p_verification_id uuid, p_actor_uid uuid, p_verified jsonb, p_request_key text
) returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $fn$
declare
  v_ak text := 'system:content_verifier';
  v_prev jsonb;
  v_imp_id uuid;
  v_work_id uuid;
  v_work public.comic_works;
  v_imp public.comic_pipeline_imports;
  v_ver public.comic_pipeline_verification_requests;
  v_ch public.comic_chapters;
  v_expected jsonb;
  v_pages jsonb;
  v_el jsonb;
  v_loop record;
  v_bad jsonb;
  v_mismatches jsonb := '[]'::jsonb;
  v_count int;
  v_ok int;
  v_result jsonb;
begin
  if p_actor_uid is null then
    perform comics_internal.raise_error('AUTH_REQUIRED');
  end if;
  if not exists (
    select 1 from public.comic_pipeline_actors a
     where a.user_id = p_actor_uid and a.role = 'operator' and a.is_active
  ) then
    perform comics_internal.raise_error('ROLE_REQUIRED', 'operator');
  end if;
  perform comics_internal.check_request_key(p_request_key);

  -- shape validation (spec 6.2.2): p_verified = {pages: [{page_number, sha256, byte_size, mime_sig, width, height}]}
  if p_verified is null or jsonb_typeof(p_verified) <> 'object'
     or jsonb_typeof(p_verified->'pages') <> 'array' then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'verified');
  end if;
  if not comics_internal.json_has_only_keys(p_verified, array['pages']) then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'verified');
  end if;
  v_pages := p_verified->'pages';
  if jsonb_array_length(v_pages) > 5000 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'verified.pages');
  end if;
  for v_loop in select value from jsonb_array_elements(v_pages) loop
    v_el := v_loop.value;
    if jsonb_typeof(v_el) <> 'object'
       or not comics_internal.json_has_only_keys(v_el, array['page_number', 'sha256', 'byte_size', 'mime_sig', 'width', 'height'])
       or jsonb_typeof(v_el->'page_number') is distinct from 'number'
       or (v_el->>'page_number') !~ '^[0-9]{1,5}$'
       or jsonb_typeof(v_el->'sha256') is distinct from 'string'
       or (v_el->>'sha256') !~ '^[a-f0-9]{64}$'
       or jsonb_typeof(v_el->'byte_size') is distinct from 'number'
       or (v_el->>'byte_size') !~ '^[0-9]{1,10}$'
       or jsonb_typeof(v_el->'mime_sig') is distinct from 'string'
       or jsonb_typeof(v_el->'width') is distinct from 'number'
       or (v_el->>'width') !~ '^[0-9]{1,5}$'
       or jsonb_typeof(v_el->'height') is distinct from 'number'
       or (v_el->>'height') !~ '^[0-9]{1,5}$' then
      perform comics_internal.raise_error('INVALID_ARGUMENT', 'verified.pages[]');
    end if;
  end loop;

  v_prev := comics_internal.idem_begin(v_ak, 'comic_confirm_content', p_request_key,
    jsonb_build_object('verification_id', p_verification_id, 'verified', p_verified));
  if v_prev is not null then
    return v_prev;
  end if;

  select v.import_id into v_imp_id
    from public.comic_pipeline_verification_requests v where v.id = p_verification_id;
  if v_imp_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'verification');
  end if;
  select i.work_id into v_work_id from public.comic_pipeline_imports i where i.id = v_imp_id;

  -- deterministic locks: work -> import -> verification -> chapter
  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_imp from public.comic_pipeline_imports i where i.id = v_imp_id for update;
  select * into v_ver from public.comic_pipeline_verification_requests v where v.id = p_verification_id for update;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'verification');
  end if;
  select * into v_ch from public.comic_chapters c where c.id = v_ver.chapter_id for update;

  if v_ver.requested_by <> p_actor_uid then
    perform comics_internal.raise_error('FORBIDDEN_OWNERSHIP', 'verification');
  end if;
  if v_ver.status <> 'pending' then
    perform comics_internal.raise_error('INVALID_STATE', 'verification status is ' || v_ver.status);
  end if;
  if v_imp.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import is not submitted');
  end if;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('WORK_LIVE_EDIT_FORBIDDEN');
  end if;
  if not comics_internal.right_covers_chapter_exists(v_work_id, v_ch.id, v_ch.reading_source_id, 'hosting') then
    perform comics_internal.raise_error('GATE_FAILED', 'hosting_right_missing');
  end if;
  if not comics_internal.right_covers_chapter_exists(v_work_id, v_ch.id, v_ch.reading_source_id, 'translation') then
    perform comics_internal.raise_error('GATE_FAILED', 'translation_right_missing');
  end if;

  v_expected := coalesce(v_ver.expected->'pages', '[]'::jsonb);

  -- 1) page_number sets must match exactly (no missing, extra, duplicate)
  select coalesce(jsonb_agg(jsonb_build_object('page_number', (e->>'page_number')::int, 'field', 'missing') order by (e->>'page_number')::int), '[]'::jsonb)
    into v_bad
    from jsonb_array_elements(v_expected) e
   where not exists (
     select 1 from jsonb_array_elements(v_pages) p where (p->>'page_number')::int = (e->>'page_number')::int
   );
  v_mismatches := v_mismatches || v_bad;

  select coalesce(jsonb_agg(jsonb_build_object('page_number', (p->>'page_number')::int, 'field', 'unexpected') order by (p->>'page_number')::int), '[]'::jsonb)
    into v_bad
    from jsonb_array_elements(v_pages) p
   where not exists (
     select 1 from jsonb_array_elements(v_expected) e where (e->>'page_number')::int = (p->>'page_number')::int
   );
  v_mismatches := v_mismatches || v_bad;

  select coalesce(jsonb_agg(jsonb_build_object('page_number', d.pn, 'field', 'duplicate') order by d.pn), '[]'::jsonb)
    into v_bad
    from (
      select (p->>'page_number')::int as pn
        from jsonb_array_elements(v_pages) p
       group by 1 having count(*) > 1
    ) d;
  v_mismatches := v_mismatches || v_bad;

  -- 2) per-page measured values vs expected snapshot (storage_path is never part of p_verified)
  select coalesce(jsonb_agg(m order by (m->>'page_number')::int, m->>'field'), '[]'::jsonb)
    into v_bad
    from (
      select jsonb_build_object('page_number', t.pn, 'field', f.field) as m
        from (
          select (e->>'page_number')::int as pn,
                 e,
                 (select p from jsonb_array_elements(v_pages) p
                   where (p->>'page_number')::int = (e->>'page_number')::int limit 1) as p
            from jsonb_array_elements(v_expected) e
        ) t
        cross join lateral (values
          ('sha256', case when (t.p->>'sha256') is distinct from (t.e->>'sha256') then 1 else 0 end),
          ('byte_size', case when (t.p->>'byte_size')::bigint is distinct from (t.e->>'byte_size')::bigint then 1 else 0 end),
          ('mime_sig', case when (t.p->>'mime_sig') is distinct from comics_internal.format_mime(t.e->>'format') then 1 else 0 end),
          ('width', case when (t.p->>'width')::int is distinct from (t.e->>'width')::int then 1 else 0 end),
          ('height', case when (t.p->>'height')::int is distinct from (t.e->>'height')::int then 1 else 0 end)
        ) as f(field, mism)
       where t.p is not null and f.mism = 1
    ) u;
  v_mismatches := v_mismatches || v_bad;

  v_count := jsonb_array_length(v_mismatches);
  if v_count > 0 then
    update public.comic_pipeline_verification_requests v
       set status = 'rejected',
           rejection_code = 'CONTENT_REJECTED',
           details = jsonb_build_object('mismatches', v_mismatches),
           verified_by = 'system:content_verifier',
           verified_at = now()
     where v.id = p_verification_id;

    perform comics_internal.emit_event(
      'verification', p_verification_id, v_work_id, 'verification_rejected',
      null, v_ak, 'system', 'Trusted content verifier', p_request_key,
      jsonb_build_object('status', 'pending'),
      jsonb_build_object('status', 'rejected', 'code', 'CONTENT_REJECTED'),
      'CONTENT_REJECTED',
      jsonb_build_object('code', 'CONTENT_REJECTED', 'mismatches', v_count, 'requested_by', v_ver.requested_by)
    );

    v_result := jsonb_build_object(
      'status', 'rejected', 'code', 'CONTENT_REJECTED', 'verification_id', p_verification_id,
      'chapter_id', v_ver.chapter_id, 'mismatches', v_count, 'request_key', p_request_key, 'deduped', false
    );
    return comics_internal.idem_store(v_ak, 'comic_confirm_content', p_request_key, v_result);
  end if;

  -- 3) all matched: register pages atomically (race -> CONTENT_LOCKED, whole tx rolls back)
  begin
    for v_loop in select value from jsonb_array_elements(v_expected) order by (value->>'page_number')::int loop
      v_el := v_loop.value;
      insert into public.comic_chapter_pages (
        chapter_id, page_number, storage_path, width, height, format, byte_size, checksum_sha256
      ) values (
        v_ver.chapter_id,
        (v_el->>'page_number')::int,
        v_el->>'storage_path',
        (v_el->>'width')::int,
        (v_el->>'height')::int,
        v_el->>'format',
        (v_el->>'byte_size')::int,
        v_el->>'sha256'
      );
    end loop;
  exception when unique_violation then
    perform comics_internal.raise_error('CONTENT_LOCKED', 'pages already registered');
  end;

  select count(*) into v_ok from public.comic_chapter_pages cp where cp.chapter_id = v_ver.chapter_id;
  if v_ok <> jsonb_array_length(v_expected) then
    perform comics_internal.raise_error('CONTENT_LOCKED', 'pages already registered');
  end if;

  update public.comic_chapters c set page_count = v_ok where c.id = v_ver.chapter_id;

  update public.comic_pipeline_verification_requests v
     set status = 'confirmed',
         result = p_verified,
         rejection_code = null,
         details = null,
         verified_by = 'system:content_verifier',
         verified_at = now()
   where v.id = p_verification_id;

  perform comics_internal.emit_event(
    'verification', p_verification_id, v_work_id, 'verification_confirmed',
    null, v_ak, 'system', 'Trusted content verifier', p_request_key,
    jsonb_build_object('status', 'pending'),
    jsonb_build_object('status', 'confirmed', 'chapter_id', v_ver.chapter_id, 'pages', v_ok),
    null,
    jsonb_build_object('requested_by', v_ver.requested_by, 'import_id', v_ver.import_id)
  );
  perform comics_internal.emit_event(
    'content', v_ver.chapter_id, v_work_id, 'content_registered',
    null, v_ak, 'system', 'Trusted content verifier', p_request_key,
    '{}'::jsonb,
    jsonb_build_object('pages', v_ok),
    null,
    jsonb_build_object('verification_id', p_verification_id, 'import_id', v_ver.import_id)
  );

  v_result := jsonb_build_object(
    'status', 'confirmed', 'verification_id', p_verification_id,
    'chapter_id', v_ver.chapter_id, 'page_count', v_ok, 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_confirm_content', p_request_key, v_result);
end $fn$;

create or replace function comics_internal.comic_reject_content_verification(
  p_verification_id uuid, p_actor_uid uuid, p_code text, p_details jsonb, p_request_key text
) returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $fn$
declare
  v_ak text := 'system:content_verifier';
  v_prev jsonb;
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_imp_id uuid;
  v_work_id uuid;
  v_work public.comic_works;
  v_imp public.comic_pipeline_imports;
  v_ver public.comic_pipeline_verification_requests;
  v_ch public.comic_chapters;
  v_result jsonb;
begin
  if p_actor_uid is null then
    perform comics_internal.raise_error('AUTH_REQUIRED');
  end if;
  if not exists (
    select 1 from public.comic_pipeline_actors a
     where a.user_id = p_actor_uid and a.role = 'operator' and a.is_active
  ) then
    perform comics_internal.raise_error('ROLE_REQUIRED', 'operator');
  end if;
  perform comics_internal.check_request_key(p_request_key);

  if p_code is null or p_code not in ('CONTENT_MISSING', 'CONTENT_UNSUPPORTED', 'CONTENT_REJECTED') then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'code');
  end if;
  if jsonb_typeof(v_details) <> 'object' or octet_length(v_details::text) > 4096 then
    perform comics_internal.raise_error('INVALID_ARGUMENT', 'details');
  end if;

  v_prev := comics_internal.idem_begin(v_ak, 'comic_reject_content_verification', p_request_key,
    jsonb_build_object('verification_id', p_verification_id, 'code', p_code, 'details', v_details));
  if v_prev is not null then
    return v_prev;
  end if;

  select v.import_id into v_imp_id
    from public.comic_pipeline_verification_requests v where v.id = p_verification_id;
  if v_imp_id is null then
    perform comics_internal.raise_error('NOT_FOUND', 'verification');
  end if;
  select i.work_id into v_work_id from public.comic_pipeline_imports i where i.id = v_imp_id;

  select * into v_work from public.comic_works w where w.id = v_work_id for update;
  select * into v_imp from public.comic_pipeline_imports i where i.id = v_imp_id for update;
  select * into v_ver from public.comic_pipeline_verification_requests v where v.id = p_verification_id for update;
  if not found then
    perform comics_internal.raise_error('NOT_FOUND', 'verification');
  end if;
  select * into v_ch from public.comic_chapters c where c.id = v_ver.chapter_id for update;

  if v_ver.requested_by <> p_actor_uid then
    perform comics_internal.raise_error('FORBIDDEN_OWNERSHIP', 'verification');
  end if;
  if v_ver.status <> 'pending' then
    perform comics_internal.raise_error('INVALID_STATE', 'verification status is ' || v_ver.status);
  end if;
  if v_imp.status <> 'submitted' then
    perform comics_internal.raise_error('INVALID_STATE', 'import is not submitted');
  end if;
  if v_work.publication_status = 'approved' then
    perform comics_internal.raise_error('WORK_LIVE_EDIT_FORBIDDEN');
  end if;
  if not comics_internal.right_covers_chapter_exists(v_work_id, v_ch.id, v_ch.reading_source_id, 'hosting') then
    perform comics_internal.raise_error('GATE_FAILED', 'hosting_right_missing');
  end if;
  if not comics_internal.right_covers_chapter_exists(v_work_id, v_ch.id, v_ch.reading_source_id, 'translation') then
    perform comics_internal.raise_error('GATE_FAILED', 'translation_right_missing');
  end if;

  update public.comic_pipeline_verification_requests v
     set status = 'rejected',
         rejection_code = p_code,
         details = v_details,
         verified_by = 'system:content_verifier',
         verified_at = now()
   where v.id = p_verification_id;

  perform comics_internal.emit_event(
    'verification', p_verification_id, v_work_id, 'verification_rejected',
    null, v_ak, 'system', 'Trusted content verifier', p_request_key,
    jsonb_build_object('status', 'pending'),
    jsonb_build_object('status', 'rejected', 'code', p_code),
    p_code,
    jsonb_build_object('code', p_code, 'requested_by', v_ver.requested_by)
  );

  v_result := jsonb_build_object(
    'status', 'rejected', 'code', p_code, 'verification_id', p_verification_id,
    'chapter_id', v_ver.chapter_id, 'request_key', p_request_key, 'deduped', false
  );
  return comics_internal.idem_store(v_ak, 'comic_reject_content_verification', p_request_key, v_result);
end $fn$;

-- ---------------------------------------------------------------------------
-- 23. Internal: scheduled expiry sync (spec 6.3). EXECUTE: service_role only.
-- ---------------------------------------------------------------------------
create or replace function comics_internal.comic_sync_expiry()
returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $fn$
declare
  v_ak text := 'system:expiry';
  v_display text := 'Expiry sync';
  v_r record;
  v_work_id uuid;
  v_right public.comic_rights;
  v_reason text;
  v_loss jsonb;
  v_expired int := 0;
  v_withdrawn int := 0;
  v_hidden int := 0;
begin
  for v_r in
    select r.id, r.work_id, r.valid_until
      from public.comic_rights r
     where r.status = 'approved'
       and r.import_id is not null
       and r.valid_until is not null
       and r.valid_until < current_date
     order by r.work_id, r.id
  loop
    -- lock work, then right; re-check after the wait
    perform 1 from public.comic_works w where w.id = v_r.work_id for update;
    select * into v_right from public.comic_rights r where r.id = v_r.id for update;
    if not found or v_right.status <> 'approved' or v_right.import_id is null
       or v_right.valid_until is null or v_right.valid_until >= current_date then
      continue;
    end if;
    v_work_id := v_r.work_id;
    v_reason := 'Право истекло: ' || v_right.valid_until::text;

    update public.comic_rights r
       set status = 'expired'
     where r.id = v_right.id;

    perform comics_internal.emit_event(
      'right', v_right.id, v_work_id, 'right_expired',
      null, v_ak, 'system', v_display, 'expire:' || v_right.id::text,
      jsonb_build_object('status', 'approved'),
      jsonb_build_object('status', 'expired', 'valid_until', v_right.valid_until),
      v_reason,
      jsonb_build_object('permission', v_right.permission, 'reading_source_id', v_right.reading_source_id)
    );

    v_loss := comics_internal.apply_right_loss(
      v_work_id, v_right.id, 'expired',
      null, v_ak, 'system', v_display, 'expire:' || v_right.id::text, v_reason
    );

    v_expired := v_expired + 1;
    if (v_loss->>'withdrawn')::boolean then
      v_withdrawn := v_withdrawn + 1;
      v_hidden := v_hidden + coalesce(jsonb_array_length(v_loss->'hidden_chapters'), 0);
    end if;
  end loop;

  return jsonb_build_object(
    'expired_rights', v_expired,
    'withdrawn_works', v_withdrawn,
    'hidden_chapters', v_hidden
  );
end $fn$;

-- ---------------------------------------------------------------------------
-- 24. Storage: operator page upload precondition + insert policy (spec 7.2)
-- ---------------------------------------------------------------------------
create or replace function public.comic_storage_page_upload_allowed(p_bucket text, p_name text)
returns boolean language plpgsql stable security definer set search_path = public, pg_temp as $fn$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return false;
  end if;
  if p_bucket is distinct from 'comic-pages' or p_name is null or p_name = '' then
    return false;
  end if;
  if not exists (
    select 1 from public.comic_pipeline_actors a
     where a.user_id = v_uid and a.role = 'operator' and a.is_active
  ) then
    return false;
  end if;

  return exists (
    select 1
      from public.comic_pipeline_verification_requests v
      join public.comic_pipeline_imports i on i.id = v.import_id
      join public.comic_works w on w.id = i.work_id
      cross join lateral jsonb_array_elements(coalesce(v.expected->'pages', '[]'::jsonb)) e
     where v.status = 'pending'
       and i.status = 'submitted'
       and i.imported_by = v_uid
       and w.publication_status <> 'approved'
       and jsonb_typeof(v.expected->'pages') = 'array'
       and jsonb_array_length(v.expected->'pages') between 1 and 5000
       and e->>'storage_path' = p_name
       and (e->>'page_number') ~ '^[0-9]{1,4}$'
       and (e->>'page_number')::int between 1 and 5000
       and (e->>'byte_size') ~ '^[0-9]{1,8}$'
       and (e->>'byte_size')::int between 1 and 20971520
       and not exists (
         select 1 from public.comic_chapter_pages cp
          where cp.chapter_id = v.chapter_id
            and cp.page_number = (e->>'page_number')::int
       )
  );
end $fn$;

revoke all on function public.comic_storage_page_upload_allowed(text, text) from public, anon, service_role;
grant execute on function public.comic_storage_page_upload_allowed(text, text) to authenticated;

drop policy if exists comic_pages_insert_operator on storage.objects;
create policy comic_pages_insert_operator on storage.objects
for insert to authenticated
with check (
  bucket_id = 'comic-pages'
  and public.comic_storage_page_upload_allowed(bucket_id, name)
);

-- ---------------------------------------------------------------------------
-- 25. Public view layer (spec 5): the 13 public Comics views are recreated
--     with the canonical "right is effective for RU readers" predicate
--     (mandatory valid_until, RU/WORLDWIDE territories), the chapter-coverage
--     predicate for hosting/translation rights, the separate RU translation
--     right gate for hosted content, and mandatory non-future chapter dates.
--     Columns, their types and order are unchanged. reloptions, grants and
--     comments are restored right after the recreation.
-- ---------------------------------------------------------------------------
drop view if exists
  public.comic_public_works,
  public.comic_public_chapters,
  public.comic_public_catalog,
  public.comic_public_adaptations,
  public.comic_public_kind_counts,
  public.comic_public_genre_counts,
  public.comic_public_aliases,
  public.comic_public_credits,
  public.comic_public_relations,
  public.comic_public_volumes,
  public.comic_public_hosted_chapters,
  public.comic_public_chapter_pages,
  public.comic_public_chapter_texts
cascade;

create view public.comic_public_works with (security_barrier = true, security_invoker = false) as
SELECT id, slug, title_ru, kind, publication_year, publishing_status, description_ru, CASE WHEN (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'cover'::text AND r.reading_source_id IS NULL AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)))) THEN cover_url ELSE NULL::text END AS cover_url, total_chapters_known, volumes_known, genres, release_date, release_date_precision, published_at, updated_at FROM comic_works w WHERE publication_status = 'approved'::text AND published_at IS NOT NULL AND published_at <= now() AND char_length(btrim(title_ru)) > 0 AND title_ru IS NOT NULL AND (title_ru_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND is_adult = false AND content_rating_status = 'verified_non_adult'::text AND metadata_review_status = 'approved'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'metadata'::text AND r.reading_source_id IS NULL AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories))));

create view public.comic_public_chapters with (security_barrier = true, security_invoker = false) as
SELECT c.id, c.work_id, c.chapter_number, c.chapter_number_text, c.chapter_kind, c.volume_number, c.volume_text, c.title_ru, c.language, c.page_count, c.published_at, s.id AS reading_source_id, s.source_name, s.attribution_text, CASE WHEN s.reading_mode = 'external_link'::text THEN 'external_link'::text ELSE 'permitted_embed'::text END AS reading_mode, CASE WHEN s.reading_mode = 'external_link'::text THEN c.source_url WHEN s.reading_mode = 'permitted_embed'::text THEN c.embed_url ELSE NULL::text END AS reading_url FROM comic_chapters c JOIN comic_works w ON w.id = c.work_id JOIN comic_reading_sources s ON s.id = c.reading_source_id WHERE w.publication_status = 'approved'::text AND w.published_at IS NOT NULL AND w.published_at <= now() AND char_length(btrim(w.title_ru)) > 0 AND w.title_ru IS NOT NULL AND (w.title_ru_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND w.is_adult = false AND w.content_rating_status = 'verified_non_adult'::text AND w.metadata_review_status = 'approved'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'metadata'::text AND r.reading_source_id IS NULL AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)))) AND c.availability = 'public'::text AND c.language = 'ru'::text AND c.page_count > 0 AND (c.published_at IS NULL OR c.published_at <= CURRENT_DATE) AND s.is_active AND s.language = 'ru'::text AND s.terms_review_status = 'approved'::text AND s.terms_url IS NOT NULL AND char_length(btrim(s.terms_url)) > 0 AND s.terms_checked_at IS NOT NULL AND s.terms_reviewed_by IS NOT NULL AND char_length(btrim(s.terms_reviewed_by)) > 0 AND (s.reading_mode = 'external_link'::text AND c.source_url IS NOT NULL AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.reading_source_id = s.id AND r.permission = 'chapter_link'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)))) OR s.reading_mode = 'permitted_embed'::text AND c.embed_url IS NOT NULL AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.reading_source_id = s.id AND r.permission = 'embed'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)))));

create view public.comic_public_catalog with (security_barrier = true, security_invoker = false) as
SELECT w.id, w.slug, w.title_ru, w.kind, w.publication_year, w.publishing_status, w.description_ru, w.cover_url, w.total_chapters_known, w.volumes_known, w.genres, w.release_date, w.release_date_precision, w.published_at, w.updated_at, cw.country_code, ( SELECT string_agg(a.alias, ' '::text ORDER BY a.alias) AS string_agg FROM comic_aliases a WHERE a.work_id = w.id AND a.is_public AND a.language = 'ru'::text AND (a.alias_type = ANY (ARRAY['alternative_title'::text, 'official_russian'::text, 'search_alias'::text, 'transliteration'::text])) AND (a.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text]))) AS search_aliases, ( SELECT count(*)::integer AS count FROM comic_adaptations ad WHERE ad.comic_work_id = w.id AND ad.is_public AND ad.direction = 'comic_is_source'::text AND ad.confidence_level = 'confirmed'::text AND (ad.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (EXISTS ( SELECT 1 FROM titles t WHERE t.anilist_id = ad.anime_id AND NOT t.hidden))) AS source_anime_count, CASE WHEN (EXISTS ( SELECT 1 FROM comic_adaptations ad WHERE ad.comic_work_id = w.id AND ad.is_public AND ad.direction = 'comic_is_source'::text AND ad.confidence_level = 'confirmed'::text AND (ad.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (EXISTS ( SELECT 1 FROM titles t WHERE t.anilist_id = ad.anime_id AND NOT t.hidden)))) THEN 'source'::text WHEN (EXISTS ( SELECT 1 FROM comic_adaptations ad WHERE ad.comic_work_id = w.id AND ad.is_public AND ad.direction = 'anime_is_source'::text AND ad.confidence_level = 'confirmed'::text AND (ad.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (EXISTS ( SELECT 1 FROM titles t WHERE t.anilist_id = ad.anime_id AND NOT t.hidden)))) THEN 'comic-by-anime'::text ELSE 'related'::text END AS role FROM comic_public_works w JOIN comic_works cw ON cw.id = w.id;

create view public.comic_public_adaptations with (security_barrier = true, security_invoker = false) as
SELECT ad.anime_id, ad.comic_work_id, ad.raw_relation_type, ad.normalized_relation_type, ad.direction, ad.confidence_level, ad.basis, ad.is_primary, ad.source_name, ad.observed_at, ad.checked_at FROM comic_adaptations ad JOIN comic_public_works w ON w.id = ad.comic_work_id JOIN titles t ON t.anilist_id = ad.anime_id AND NOT t.hidden WHERE ad.is_public AND (ad.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND ad.confidence_level = 'confirmed'::text AND (ad.direction = ANY (ARRAY['comic_is_source'::text, 'anime_is_source'::text]));

create view public.comic_public_kind_counts with (security_barrier = true, security_invoker = false) as
SELECT kind, count(*)::integer AS work_count FROM comic_public_works w GROUP BY kind;

create view public.comic_public_genre_counts with (security_barrier = true, security_invoker = false) as
SELECT g.genre, count(*)::integer AS work_count FROM comic_public_works w CROSS JOIN LATERAL unnest(w.genres) g(genre) GROUP BY g.genre;

create view public.comic_public_aliases with (security_barrier = true, security_invoker = false) as
SELECT a.work_id, a.alias, a.alias_type FROM comic_aliases a JOIN comic_public_works w ON w.id = a.work_id WHERE a.is_public AND a.language = 'ru'::text AND (a.alias_type = ANY (ARRAY['alternative_title'::text, 'official_russian'::text, 'transliteration'::text])) AND (a.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text]));

create view public.comic_public_credits with (security_barrier = true, security_invoker = false) as
SELECT c.work_id, p.display_name_ru AS name, c.role, c.billing_order FROM comic_credits c JOIN comic_public_works w ON w.id = c.work_id JOIN comic_people p ON p.id = c.person_id WHERE c.is_public AND p.is_public AND (c.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (p.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (p.name_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (c.role = ANY (ARRAY['author'::text, 'writer'::text, 'artist'::text, 'illustrator'::text, 'original_creator'::text])) AND p.display_name_ru IS NOT NULL;

create view public.comic_public_relations with (security_barrier = true, security_invoker = false) as
SELECT r.from_work_id AS work_id, r.to_work_id AS related_work_id, r.relation_type, 'outgoing'::text AS direction, w2.slug, w2.title_ru, w2.kind, w2.publication_year, w2.cover_url FROM comic_relations r JOIN comic_public_works w2 ON w2.id = r.to_work_id WHERE r.is_public AND (r.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (EXISTS ( SELECT 1 FROM comic_public_works w1 WHERE w1.id = r.from_work_id)) UNION ALL SELECT r.to_work_id AS work_id, r.from_work_id AS related_work_id, r.relation_type, 'incoming'::text AS direction, w1.slug, w1.title_ru, w1.kind, w1.publication_year, w1.cover_url FROM comic_relations r JOIN comic_public_works w1 ON w1.id = r.from_work_id WHERE r.is_public AND (r.verification_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND (EXISTS ( SELECT 1 FROM comic_public_works w2 WHERE w2.id = r.to_work_id));

create view public.comic_public_volumes with (security_barrier = true, security_invoker = false) as
SELECT v.id, v.work_id, v.volume_number, v.title_ru, v.description_ru, v.published_at FROM comic_volumes v JOIN comic_works w ON w.id = v.work_id WHERE w.publication_status = 'approved'::text AND w.published_at IS NOT NULL AND w.published_at <= now() AND char_length(btrim(w.title_ru)) > 0 AND w.title_ru IS NOT NULL AND (w.title_ru_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND w.is_adult = false AND w.content_rating_status = 'verified_non_adult'::text AND w.metadata_review_status = 'approved'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'metadata'::text AND r.reading_source_id IS NULL AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories))));

create view public.comic_public_hosted_chapters with (security_barrier = true, security_invoker = false) as
SELECT c.id, c.work_id, c.chapter_number, c.chapter_number_text, c.chapter_kind, c.volume_number, c.volume_text, c.title_ru, c.language, CASE WHEN (EXISTS ( SELECT 1 FROM comic_chapter_pages p WHERE p.chapter_id = c.id)) THEN ( SELECT count(*)::integer AS count FROM comic_chapter_pages p WHERE p.chapter_id = c.id) ELSE 0 END AS page_count, c.published_at, s.id AS reading_source_id, s.source_name, s.attribution_text, 'licensed_hosted'::text AS reading_mode, NULL::text AS reading_url, CASE WHEN (EXISTS ( SELECT 1 FROM comic_chapter_pages p WHERE p.chapter_id = c.id)) THEN 'images'::text WHEN (EXISTS ( SELECT 1 FROM comic_chapter_texts t WHERE t.chapter_id = c.id AND char_length(btrim(t.content)) > 0)) THEN 'text'::text ELSE NULL::text END AS content_type, COALESCE(( SELECT array_length(regexp_split_to_array(btrim(t.content), '\s+'::text), 1) AS array_length FROM comic_chapter_texts t WHERE t.chapter_id = c.id AND char_length(btrim(t.content)) > 0), 0) AS word_count FROM comic_chapters c JOIN comic_works w ON w.id = c.work_id JOIN comic_reading_sources s ON s.id = c.reading_source_id WHERE w.publication_status = 'approved'::text AND w.published_at IS NOT NULL AND w.published_at <= now() AND char_length(btrim(w.title_ru)) > 0 AND w.title_ru IS NOT NULL AND (w.title_ru_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND w.is_adult = false AND w.content_rating_status = 'verified_non_adult'::text AND w.metadata_review_status = 'approved'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'metadata'::text AND r.reading_source_id IS NULL AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)))) AND c.availability = 'public'::text AND c.language = 'ru'::text AND c.published_at IS NOT NULL AND c.published_at <= CURRENT_DATE AND s.is_active AND s.language = 'ru'::text AND s.terms_review_status = 'approved'::text AND s.terms_url IS NOT NULL AND char_length(btrim(s.terms_url)) > 0 AND s.terms_checked_at IS NOT NULL AND s.terms_reviewed_by IS NOT NULL AND char_length(btrim(s.terms_reviewed_by)) > 0 AND s.reading_mode = 'licensed_hosted'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.reading_source_id = s.id AND r.permission = 'hosting'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)) AND (r.chapters_all OR EXISTS (SELECT 1 FROM comic_pipeline_import_items ii WHERE ii.import_id = r.import_id AND ii.item_kind = 'chapter' AND ii.entity_id = c.id AND ii.item_key = ANY (r.allowed_chapter_keys))))) AND ((c.page_count > 0 AND (SELECT count(*) FROM comic_chapter_pages p WHERE p.chapter_id = c.id) = c.page_count) OR (EXISTS ( SELECT 1 FROM comic_chapter_texts t WHERE t.chapter_id = c.id AND t.language = 'ru'::text AND char_length(btrim(t.content)) > 0))) AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'translation'::text AND r.reading_source_id IS NULL AND r.language = 'ru'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)) AND (r.chapters_all OR EXISTS (SELECT 1 FROM comic_pipeline_import_items ii WHERE ii.import_id = r.import_id AND ii.item_kind = 'chapter' AND ii.entity_id = c.id AND ii.item_key = ANY (r.allowed_chapter_keys)))));

create view public.comic_public_chapter_pages with (security_barrier = true, security_invoker = false) as
SELECT p.id, p.chapter_id, c.work_id, p.page_number, p.width, p.height, p.format, p.byte_size, p.checksum_sha256 FROM comic_chapter_pages p JOIN comic_chapters c ON c.id = p.chapter_id JOIN comic_works w ON w.id = c.work_id JOIN comic_reading_sources s ON s.id = c.reading_source_id WHERE w.publication_status = 'approved'::text AND w.published_at IS NOT NULL AND w.published_at <= now() AND char_length(btrim(w.title_ru)) > 0 AND w.title_ru IS NOT NULL AND (w.title_ru_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND w.is_adult = false AND w.content_rating_status = 'verified_non_adult'::text AND w.metadata_review_status = 'approved'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'metadata'::text AND r.reading_source_id IS NULL AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)))) AND c.availability = 'public'::text AND c.language = 'ru'::text AND c.published_at IS NOT NULL AND c.published_at <= CURRENT_DATE AND s.is_active AND s.language = 'ru'::text AND s.terms_review_status = 'approved'::text AND s.terms_url IS NOT NULL AND char_length(btrim(s.terms_url)) > 0 AND s.terms_checked_at IS NOT NULL AND s.terms_reviewed_by IS NOT NULL AND char_length(btrim(s.terms_reviewed_by)) > 0 AND s.reading_mode = 'licensed_hosted'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.reading_source_id = s.id AND r.permission = 'hosting'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)) AND (r.chapters_all OR EXISTS (SELECT 1 FROM comic_pipeline_import_items ii WHERE ii.import_id = r.import_id AND ii.item_kind = 'chapter' AND ii.entity_id = c.id AND ii.item_key = ANY (r.allowed_chapter_keys))))) AND ((c.page_count > 0 AND (SELECT count(*) FROM comic_chapter_pages p WHERE p.chapter_id = c.id) = c.page_count) OR (EXISTS ( SELECT 1 FROM comic_chapter_texts t WHERE t.chapter_id = c.id AND t.language = 'ru'::text AND char_length(btrim(t.content)) > 0))) AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'translation'::text AND r.reading_source_id IS NULL AND r.language = 'ru'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)) AND (r.chapters_all OR EXISTS (SELECT 1 FROM comic_pipeline_import_items ii WHERE ii.import_id = r.import_id AND ii.item_kind = 'chapter' AND ii.entity_id = c.id AND ii.item_key = ANY (r.allowed_chapter_keys)))));

create view public.comic_public_chapter_texts with (security_barrier = true, security_invoker = false) as
SELECT t.chapter_id, c.work_id, t.language, t.format, t.content, char_length(t.content) AS char_count, array_length(regexp_split_to_array(btrim(t.content), '\s+'::text), 1) AS word_count, t.updated_at FROM comic_chapter_texts t JOIN comic_chapters c ON c.id = t.chapter_id JOIN comic_works w ON w.id = c.work_id JOIN comic_reading_sources s ON s.id = c.reading_source_id WHERE w.publication_status = 'approved'::text AND w.published_at IS NOT NULL AND w.published_at <= now() AND char_length(btrim(w.title_ru)) > 0 AND w.title_ru IS NOT NULL AND (w.title_ru_status = ANY (ARRAY['source_verified'::text, 'editorially_verified'::text])) AND w.is_adult = false AND w.content_rating_status = 'verified_non_adult'::text AND w.metadata_review_status = 'approved'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'metadata'::text AND r.reading_source_id IS NULL AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)))) AND c.availability = 'public'::text AND c.language = 'ru'::text AND c.published_at IS NOT NULL AND c.published_at <= CURRENT_DATE AND s.is_active AND s.language = 'ru'::text AND s.terms_review_status = 'approved'::text AND s.terms_url IS NOT NULL AND char_length(btrim(s.terms_url)) > 0 AND s.terms_checked_at IS NOT NULL AND s.terms_reviewed_by IS NOT NULL AND char_length(btrim(s.terms_reviewed_by)) > 0 AND s.reading_mode = 'licensed_hosted'::text AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.reading_source_id = s.id AND r.permission = 'hosting'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)) AND (r.chapters_all OR EXISTS (SELECT 1 FROM comic_pipeline_import_items ii WHERE ii.import_id = r.import_id AND ii.item_kind = 'chapter' AND ii.entity_id = c.id AND ii.item_key = ANY (r.allowed_chapter_keys))))) AND t.language = 'ru'::text AND char_length(btrim(t.content)) > 0 AND ((c.page_count > 0 AND (SELECT count(*) FROM comic_chapter_pages p WHERE p.chapter_id = c.id) = c.page_count) OR (EXISTS ( SELECT 1 FROM comic_chapter_texts t WHERE t.chapter_id = c.id AND t.language = 'ru'::text AND char_length(btrim(t.content)) > 0))) AND (EXISTS ( SELECT 1 FROM comic_rights r WHERE r.work_id = w.id AND r.permission = 'translation'::text AND r.reading_source_id IS NULL AND r.language = 'ru'::text AND r.status = 'approved' AND r.evidence_ref IS NOT NULL AND char_length(btrim(r.evidence_ref)) > 0 AND r.reviewed_by IS NOT NULL AND char_length(btrim(r.reviewed_by)) > 0 AND r.reviewed_at IS NOT NULL AND (r.valid_from IS NULL OR r.valid_from <= CURRENT_DATE) AND r.valid_until IS NOT NULL AND r.valid_until >= CURRENT_DATE AND r.territories IS NOT NULL AND ('RU' = ANY (r.territories) OR 'WORLDWIDE' = ANY (r.territories)) AND (r.chapters_all OR EXISTS (SELECT 1 FROM comic_pipeline_import_items ii WHERE ii.import_id = r.import_id AND ii.item_kind = 'chapter' AND ii.entity_id = c.id AND ii.item_key = ANY (r.allowed_chapter_keys)))));

revoke all on table
  public.comic_public_works,
  public.comic_public_chapters,
  public.comic_public_catalog,
  public.comic_public_adaptations,
  public.comic_public_kind_counts,
  public.comic_public_genre_counts,
  public.comic_public_aliases,
  public.comic_public_credits,
  public.comic_public_relations,
  public.comic_public_volumes,
  public.comic_public_hosted_chapters,
  public.comic_public_chapter_pages,
  public.comic_public_chapter_texts
from public, anon, authenticated;

grant select on table
  public.comic_public_works,
  public.comic_public_chapters,
  public.comic_public_catalog,
  public.comic_public_adaptations,
  public.comic_public_kind_counts,
  public.comic_public_genre_counts,
  public.comic_public_aliases,
  public.comic_public_credits,
  public.comic_public_relations,
  public.comic_public_volumes,
  public.comic_public_hosted_chapters,
  public.comic_public_chapter_pages,
  public.comic_public_chapter_texts
to anon, authenticated;

grant select on table
  public.comic_public_works,
  public.comic_public_chapters,
  public.comic_public_catalog,
  public.comic_public_adaptations,
  public.comic_public_kind_counts,
  public.comic_public_genre_counts,
  public.comic_public_aliases,
  public.comic_public_credits,
  public.comic_public_relations,
  public.comic_public_volumes,
  public.comic_public_hosted_chapters,
  public.comic_public_chapter_pages,
  public.comic_public_chapter_texts
to service_role;

comment on view public.comic_public_works is
  'Public Comics card projection. Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN: publication, canonical rights predicate (mandatory valid_until + RU/WORLDWIDE territories), metadata-review, adult and Russian-title gates live in this view body; base tables are closed to anon/authenticated. Accepted exception (docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md). Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_chapters is
  'Public Comics legacy chapter projection (external_link/permitted_embed). Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN: inherits all comic_public_works gates and adds chapter/source/terms gates and canonical chapter_link/embed right checks in this view body. Supabase Advisor security_definer_view is an accepted exception (docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md). Do NOT set security_invoker=on. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_catalog is
  'B3-E public catalog projection: comic_public_works plus confirmed Russian search aliases, confirmed public source-anime count and a role computed from confirmed relations only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_adaptations is
  'B3-E public relation projection. Requires is_public, source/editorial verification, confidence_level=confirmed, direction in (comic_is_source, anime_is_source), a public work and a non-hidden anime title. Never returns inferred/unknown or disputed/rejected relations. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_kind_counts is
  'B3-E public facet: kind counts over comic_public_works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_genre_counts is
  'B3-E public facet: genre counts over comic_public_works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_aliases is
  'B3-F public detail projection: verified public Russian alternative titles of public works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_credits is
  'B3-F public detail projection: verified public Russian credits (safe roles only) of public works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_relations is
  'B3-F public detail projection: verified public comic-to-comic relations where both endpoints are public works. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on or grant base tables to client roles. Repaired by 20261225000000; pipeline gates by 20261230000002.';
comment on view public.comic_public_volumes is
  'Volume structure of public works. Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN with the canonical metadata right gate of comic_public_works. Accepted exception: Do NOT set security_invoker=on; client roles get SELECT only. Pipeline gates by 20261230000002.';
comment on view public.comic_public_hosted_chapters is
  'Hosted chapter projection (licensed_hosted only). Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN: work gate == comic_public_works, public RU chapter with non-future date, active RU source with approved terms, approved hosting right for the chapter source covering the chapter, approved RU translation right covering the chapter, and registered content (images: page rows == page_count > 0; text: non-empty RU text). Accepted exception (docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md). Do NOT set security_invoker=on; client roles get SELECT only. Pipeline gates by 20261230000002.';
comment on view public.comic_public_chapter_pages is
  'Ordered page metadata of hosted image chapters (no storage_path). Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN with the same work/chapter/source/terms/hosting/translation/content gates as comic_public_hosted_chapters. Accepted exception: Do NOT set security_invoker=on; client roles get SELECT only. Pipeline gates by 20261230000002.';
comment on view public.comic_public_chapter_texts is
  'Russian text chapters and novels (separate from image pages). Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN with the same work/chapter/source/terms/hosting/translation gates; language=ru and non-empty content only. Accepted exception: Do NOT set security_invoker=on; client roles get SELECT only. Pipeline gates by 20261230000002.';

-- Post-guard: views must exist with definer+barrier reloptions, client roles
-- must have SELECT only, service_role keeps SELECT, and no internal column may
-- leak through any public view.
do $views_post_guard$
declare
  v_names text[] := array[
    'comic_public_works',
    'comic_public_chapters',
    'comic_public_catalog',
    'comic_public_adaptations',
    'comic_public_kind_counts',
    'comic_public_genre_counts',
    'comic_public_aliases',
    'comic_public_credits',
    'comic_public_relations',
    'comic_public_volumes',
    'comic_public_hosted_chapters',
    'comic_public_chapter_pages',
    'comic_public_chapter_texts'
  ];
  v_name text;
  v_rec record;
  v_forbidden text[] := array['evidence_ref','legal_basis','rights_holder','notes_internal','reviewed_by','reviewed_at','import_id','storage_path','request_key'];
begin
  foreach v_name in array v_names loop
    select c.oid, c.relkind, c.reloptions, pg_get_userbyid(c.relowner) as owner
      into v_rec
      from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
     where ns.nspname = 'public' and c.relname = v_name;
    if not found or v_rec.relkind <> 'v' then
      raise exception 'post-guard: view public.% is missing', v_name;
    end if;
    if v_rec.reloptions is null
       or not (v_rec.reloptions @> array['security_barrier=true', 'security_invoker=false']) then
      raise exception 'post-guard: view public.% reloptions are %', v_name, v_rec.reloptions;
    end if;
    if not has_table_privilege('anon', 'public.' || v_name, 'SELECT')
       or not has_table_privilege('authenticated', 'public.' || v_name, 'SELECT')
       or not has_table_privilege('service_role', 'public.' || v_name, 'SELECT') then
      raise exception 'post-guard: view public.% lacks SELECT for a reader role', v_name;
    end if;
    if has_table_privilege('anon', 'public.' || v_name, 'INSERT')
       or has_table_privilege('anon', 'public.' || v_name, 'UPDATE')
       or has_table_privilege('anon', 'public.' || v_name, 'DELETE')
       or has_table_privilege('authenticated', 'public.' || v_name, 'INSERT')
       or has_table_privilege('authenticated', 'public.' || v_name, 'UPDATE')
       or has_table_privilege('authenticated', 'public.' || v_name, 'DELETE') then
      raise exception 'post-guard: view public.% is writable by a client role', v_name;
    end if;
    if exists (
      select 1 from pg_attribute a
       where a.attrelid = v_rec.oid and a.attnum > 0 and not a.attisdropped
         and a.attname = any(v_forbidden)
    ) then
      raise exception 'post-guard: view public.% exposes an internal column', v_name;
    end if;
  end loop;
end $views_post_guard$;

-- ---------------------------------------------------------------------------
-- 26. Function privileges (spec 4.1 / 4.4 / 6): user RPCs -> authenticated only;
--     internal verifier/expiry entry points -> service_role only;
--     emit_event / apply_right_loss are never granted to any client role.
-- ---------------------------------------------------------------------------
revoke all on function public.comic_stage_import(jsonb, text) from public, anon, service_role;
grant execute on function public.comic_stage_import(jsonb, text) to authenticated;
revoke all on function public.comic_submit_import(uuid, text) from public, anon, service_role;
grant execute on function public.comic_submit_import(uuid, text) to authenticated;
revoke all on function public.comic_review_metadata(uuid, text, jsonb, text, text) from public, anon, service_role;
grant execute on function public.comic_review_metadata(uuid, text, jsonb, text, text) to authenticated;
revoke all on function public.comic_review_rights(uuid, text, jsonb, text, text) from public, anon, service_role;
grant execute on function public.comic_review_rights(uuid, text, jsonb, text, text) to authenticated;
revoke all on function public.comic_review_source_terms(uuid, text, text, text, text) from public, anon, service_role;
grant execute on function public.comic_review_source_terms(uuid, text, text, text, text) to authenticated;
revoke all on function public.comic_reject_import(uuid, text, text) from public, anon, service_role;
grant execute on function public.comic_reject_import(uuid, text, text) to authenticated;
revoke all on function public.comic_request_page_verification(uuid, text) from public, anon, service_role;
grant execute on function public.comic_request_page_verification(uuid, text) to authenticated;
revoke all on function public.comic_register_text(uuid, text, text, text) from public, anon, service_role;
grant execute on function public.comic_register_text(uuid, text, text, text) to authenticated;
revoke all on function public.comic_publish(uuid, text) from public, anon, service_role;
grant execute on function public.comic_publish(uuid, text) to authenticated;
revoke all on function public.comic_revoke_right(uuid, text, text) from public, anon, service_role;
grant execute on function public.comic_revoke_right(uuid, text, text) to authenticated;
revoke all on function public.comic_withdraw_publication(uuid, text, text) from public, anon, service_role;
grant execute on function public.comic_withdraw_publication(uuid, text, text) to authenticated;

revoke all on function public.comic_pipeline_whoami() from public, anon, service_role;
grant execute on function public.comic_pipeline_whoami() to authenticated;
revoke all on function public.comic_import_view(uuid) from public, anon, service_role;
grant execute on function public.comic_import_view(uuid) to authenticated;
revoke all on function public.comic_pipeline_queue(text, integer) from public, anon, service_role;
grant execute on function public.comic_pipeline_queue(text, integer) to authenticated;
revoke all on function public.comic_pipeline_audit(uuid, integer) from public, anon, service_role;
grant execute on function public.comic_pipeline_audit(uuid, integer) to authenticated;

revoke all on function comics_internal.comic_verifier_fetch(uuid, uuid) from public, anon, authenticated;
grant execute on function comics_internal.comic_verifier_fetch(uuid, uuid) to service_role;
revoke all on function comics_internal.comic_confirm_content(uuid, uuid, jsonb, text) from public, anon, authenticated;
grant execute on function comics_internal.comic_confirm_content(uuid, uuid, jsonb, text) to service_role;
revoke all on function comics_internal.comic_reject_content_verification(uuid, uuid, text, jsonb, text) from public, anon, authenticated;
grant execute on function comics_internal.comic_reject_content_verification(uuid, uuid, text, jsonb, text) to service_role;
revoke all on function comics_internal.comic_sync_expiry() from public, anon, authenticated;
grant execute on function comics_internal.comic_sync_expiry() to service_role;
revoke all on function comics_internal.emit_event(text, uuid, uuid, text, uuid, text, text, text, text, jsonb, jsonb, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function comics_internal.apply_right_loss(uuid, uuid, text, uuid, text, text, text, text, text) from public, anon, authenticated, service_role;

comment on function public.comic_stage_import(jsonb, text) is 'Comics pipeline M1: stage an import manifest (operator). Idempotent by request_key.';
comment on function public.comic_submit_import(uuid, text) is 'Comics pipeline M1: submit a staged import for review (operator, owner).';
comment on function public.comic_review_metadata(uuid, text, jsonb, text, text) is 'Comics pipeline M1: approve/reject/needs_review work metadata (rights_reviewer, not the importer).';
comment on function public.comic_review_rights(uuid, text, jsonb, text, text) is 'Comics pipeline M1: approve/reject a right of a staged import (rights_reviewer, not the importer).';
comment on function public.comic_review_source_terms(uuid, text, text, text, text) is 'Comics pipeline M1: approve/reject source terms (rights_reviewer, not the importer).';
comment on function public.comic_reject_import(uuid, text, text) is 'Comics pipeline M1: reject a submitted import and cancel its pending verifications (rights_reviewer).';
comment on function public.comic_request_page_verification(uuid, text) is 'Comics pipeline M1: create/reuse a pending page verification request (operator, owner).';
comment on function public.comic_register_text(uuid, text, text, text) is 'Comics pipeline M1: normalize and register chapter text with DB-side SHA-256 (operator, owner).';
comment on function public.comic_publish(uuid, text) is 'Comics pipeline M1: publish a work and its gate-passing chapters (publisher).';
comment on function public.comic_revoke_right(uuid, text, text) is 'Comics pipeline M1: revoke an approved pipeline right with immediate loss matrix (rights_reviewer|publisher).';
comment on function public.comic_withdraw_publication(uuid, text, text) is 'Comics pipeline M1: manually withdraw a published work without changing rights (publisher).';
comment on function public.comic_pipeline_whoami() is 'Comics pipeline M1: own active pipeline roles (any authenticated user).';
comment on function public.comic_import_view(uuid) is 'Comics pipeline M1: import card (operator own only; rights_reviewer/publisher any).';
comment on function public.comic_pipeline_queue(text, integer) is 'Comics pipeline M1: review/published/all queue (rights_reviewer|publisher).';
comment on function public.comic_pipeline_audit(uuid, integer) is 'Comics pipeline M1: audit events of a work, newest first (rights_reviewer|publisher).';
comment on function comics_internal.comic_verifier_fetch(uuid, uuid) is 'Comics pipeline M1 trusted verifier: fetch the DB expected snapshot (service_role only).';
comment on function comics_internal.comic_confirm_content(uuid, uuid, jsonb, text) is 'Comics pipeline M1 trusted verifier: compare measured pages with expected and register pages (service_role only).';
comment on function comics_internal.comic_reject_content_verification(uuid, uuid, text, jsonb, text) is 'Comics pipeline M1 trusted verifier: reject a pending verification (service_role only).';
comment on function comics_internal.comic_sync_expiry() is 'Comics pipeline M1: expire approved pipeline rights past valid_until and apply the loss matrix (service_role only).';

-- Post-guard: privileges actually applied.
do $rpc_post_guard$
declare
  v_user_fns text[] := array[
    'public.comic_stage_import(jsonb,text)',
    'public.comic_submit_import(uuid,text)',
    'public.comic_review_metadata(uuid,text,jsonb,text,text)',
    'public.comic_review_rights(uuid,text,jsonb,text,text)',
    'public.comic_review_source_terms(uuid,text,text,text,text)',
    'public.comic_reject_import(uuid,text,text)',
    'public.comic_request_page_verification(uuid,text)',
    'public.comic_register_text(uuid,text,text,text)',
    'public.comic_publish(uuid,text)',
    'public.comic_revoke_right(uuid,text,text)',
    'public.comic_withdraw_publication(uuid,text,text)',
    'public.comic_pipeline_whoami()',
    'public.comic_import_view(uuid)',
    'public.comic_pipeline_queue(text,integer)',
    'public.comic_pipeline_audit(uuid,integer)'
  ];
  v_service_fns text[] := array[
    'comics_internal.comic_verifier_fetch(uuid,uuid)',
    'comics_internal.comic_confirm_content(uuid,uuid,jsonb,text)',
    'comics_internal.comic_reject_content_verification(uuid,uuid,text,jsonb,text)',
    'comics_internal.comic_sync_expiry()'
  ];
  v_secret_fns text[] := array[
    'comics_internal.emit_event(text,uuid,uuid,text,uuid,text,text,text,text,jsonb,jsonb,text,jsonb)',
    'comics_internal.apply_right_loss(uuid,uuid,text,uuid,text,text,text,text,text)'
  ];
  v_fn text;
begin
  foreach v_fn in array v_user_fns loop
    if not has_function_privilege('authenticated', v_fn, 'EXECUTE') then
      raise exception 'post-guard: authenticated lacks EXECUTE on %', v_fn;
    end if;
    if has_function_privilege('anon', v_fn, 'EXECUTE')
       or has_function_privilege('service_role', v_fn, 'EXECUTE') then
      raise exception 'post-guard: % must not be executable by anon/service_role', v_fn;
    end if;
  end loop;
  foreach v_fn in array v_service_fns loop
    if not has_function_privilege('service_role', v_fn, 'EXECUTE') then
      raise exception 'post-guard: service_role lacks EXECUTE on %', v_fn;
    end if;
    if has_function_privilege('anon', v_fn, 'EXECUTE')
       or has_function_privilege('authenticated', v_fn, 'EXECUTE') then
      raise exception 'post-guard: % must not be executable by client roles', v_fn;
    end if;
  end loop;
  foreach v_fn in array v_secret_fns loop
    if has_function_privilege('service_role', v_fn, 'EXECUTE')
       or has_function_privilege('authenticated', v_fn, 'EXECUTE')
       or has_function_privilege('anon', v_fn, 'EXECUTE') then
      raise exception 'post-guard: % must not be executable by any role', v_fn;
    end if;
  end loop;
  if not exists (
    select 1 from pg_policies
     where schemaname = 'storage' and tablename = 'objects' and policyname = 'comic_pages_insert_operator'
  ) then
    raise exception 'post-guard: storage policy comic_pages_insert_operator is missing';
  end if;
end $rpc_post_guard$;

notify pgrst, 'reload schema';
