-- AniNova Discovery — W5.2 legacy AniList canonical-key reconciliation (forward migration).
--
-- WHY THIS FILE EXISTS
--   100 works created by the staging discovery run of 2026-12-30 23:24Z carry the
--   legacy canonical key `anilist:<id>` (no media family) and have no
--   metadata.external_ids / metadata.dedup_review. The current AniList adapter emits
--   typed keys `anilist:<anime|manga>:<id>`, so those rows can never match a new
--   candidate by canonical key and every later ingestion would create a duplicate.
--   W5.2 replaces the key with the typed form. Re-key is NOT a merge: only
--   discovery.works.canonical_key changes, no title/metadata/status/work.id edit.
--
-- SCOPE
--   * new audit table discovery.works_canonical_key_history (append-only trail of
--     re-key / rollback operations with the manifest version that drove them);
--   * public.discovery_rpc_works_rekey_legacy_anilist(jsonb, text)   — batch re-key;
--   * public.discovery_rpc_works_rekey_rollback_legacy_anilist(jsonb, text) — inverse.
--   Both RPCs are SECURITY DEFINER in public, EXECUTE granted only to service_role,
--   and validate every item before touching a row. Nothing else is changed: no table
--   column, grant, RLS policy or exposed schema in discovery is altered.
--
-- SAFETY MODEL
--   * one call = one transaction = all-or-nothing (a single UPDATE whose row count
--     must equal the number of READY items, otherwise the whole batch raises);
--   * rows are locked FOR UPDATE in id order before the state check, so a concurrent
--     ingestion run cannot slip a competing canonical_key in between;
--   * a work is only touched when its key is exactly the planned old_key; an
--     unexpected key state fails with 55000 instead of being "repaired";
--   * an occupied old_key/new_key fails with 23505, a missing work with 23503,
--     invalid input with 22023;
--   * re-applying the same manifest is a no-op (state ALREADY_REKEYED, 0 updates).
--
-- APPLY POLICY
--   Prepared, NOT applied. Staging apply requires a fresh backup + restore rehearsal
--   (PITR) and an explicit owner approval of the concrete operation (see
--   docs/DISCOVERY_LEGACY_ANILIST_RECONCILIATION.md).
--
-- ROLLBACK
--   supabase/rollback/20261232000000_discovery_works_rekey_rollback.sql drops the two
--   RPCs. Key restoration itself is done with the rollback RPC (audited), not by a
--   down-migration.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Audit trail for canonical_key changes (append-only history)
-- -----------------------------------------------------------------------------

create table if not exists discovery.works_canonical_key_history (
  id bigint generated always as identity primary key,
  work_id uuid not null references discovery.works (id) on delete restrict,
  operation text not null check (operation in ('rekey', 'rollback')),
  from_key text not null check (char_length(from_key) >= 3 and char_length(from_key) <= 400),
  to_key text not null check (char_length(to_key) >= 3 and char_length(to_key) <= 400),
  manifest_version text check (
    manifest_version is null
    or manifest_version ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$'
  ),
  applied_at timestamptz not null default now(),
  check (from_key <> to_key)
);

comment on table discovery.works_canonical_key_history is
  'W5.2 append-only audit of discovery.works.canonical_key changes (legacy anilist:<id> -> anilist:<family>:<id> re-key and its rollback). Written only by the two re-key RPCs.';

create index if not exists discovery_works_canonical_key_history_work_idx
  on discovery.works_canonical_key_history (work_id, applied_at desc);

alter table discovery.works_canonical_key_history enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'discovery'
      and tablename = 'works_canonical_key_history'
      and policyname = 'discovery_works_canonical_key_history_service_all'
  ) then
    create policy discovery_works_canonical_key_history_service_all
      on discovery.works_canonical_key_history
      for all to service_role using (true) with check (true);
  end if;
end
$$;

revoke all on discovery.works_canonical_key_history from public, anon, authenticated;
grant select, insert, update, delete on discovery.works_canonical_key_history to service_role;
grant usage on sequence discovery.works_canonical_key_history_id_seq to service_role;

-- -----------------------------------------------------------------------------
-- 2. discovery.works_rekey_legacy_anilist — атомарный re-key пачки works
--    item = {work_id, old_key, new_key, family, anilist_id}
--    old_key = 'anilist:<id>', new_key = 'anilist:<family>:<id>'
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_works_rekey_legacy_anilist(
  p_items jsonb,
  p_manifest_version text
)
returns table (
  work_id uuid,
  state text,
  previous_key text,
  current_key text
)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_count integer;
  v_item jsonb;
  v_row record;
  v_rows integer;
  v_work_id uuid;
  v_old_key text;
  v_new_key text;
  v_family text;
  v_current text;
  v_media_type text;
  v_ready_ids uuid[] := array[]::uuid[];
  v_ready_old text[] := array[]::text[];
  v_ready_new text[] := array[]::text[];
  v_ready_count integer := 0;
begin
  perform public.discovery_rpc_assert_caller();

  if p_manifest_version is null
     or p_manifest_version !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$' then
    raise exception 'discovery_rpc_works_rekey_legacy_anilist: p_manifest_version is required (1..80 chars)'
      using errcode = '22023';
  end if;

  if p_items is null or pg_catalog.jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'discovery_rpc_works_rekey_legacy_anilist: p_items must be a JSON array'
      using errcode = '22023';
  end if;
  v_count := pg_catalog.jsonb_array_length(p_items);
  if v_count < 1 or v_count > 100 then
    raise exception 'discovery_rpc_works_rekey_legacy_anilist: batch size must be 1..100 (got %)', v_count
      using errcode = '22023';
  end if;

  -- Форма элемента: ровно 5 ожидаемых полей, без лишних.
  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item) is distinct from 'object'
        or (select pg_catalog.count(*) from pg_catalog.jsonb_object_keys(e.item)) <> 5
        or not (e.item ?& array['work_id', 'old_key', 'new_key', 'family', 'anilist_id'])
  ) then
    raise exception 'discovery_rpc_works_rekey_legacy_anilist: every item must contain exactly work_id, old_key, new_key, family, anilist_id'
      using errcode = '22023';
  end if;

  -- Значения и согласованность old_key/new_key с anilist_id и family.
  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item -> 'work_id') is distinct from 'string'
        or (e.item ->> 'work_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or pg_catalog.jsonb_typeof(e.item -> 'family') is distinct from 'string'
        or (e.item ->> 'family') not in ('anime', 'manga')
        or e.item ->> 'anilist_id' is null
        or (e.item ->> 'anilist_id') !~ '^[1-9][0-9]{0,17}$'
        or (e.item ->> 'old_key') is distinct from 'anilist:' || (e.item ->> 'anilist_id')
        or (e.item ->> 'new_key') is distinct from
           'anilist:' || (e.item ->> 'family') || ':' || (e.item ->> 'anilist_id')
  ) then
    raise exception 'discovery_rpc_works_rekey_legacy_anilist: every item needs a uuid work_id, family anime|manga, numeric anilist_id, old_key = anilist:<id> and new_key = anilist:<family>:<id>'
      using errcode = '22023';
  end if;

  -- Уникальность внутри пачки: ни один work_id / old_key / new_key не повторяется.
  if (select pg_catalog.count(distinct e.item ->> 'work_id') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count
     or (select pg_catalog.count(distinct e.item ->> 'old_key') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count
     or (select pg_catalog.count(distinct e.item ->> 'new_key') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count then
    raise exception 'discovery_rpc_works_rekey_legacy_anilist: duplicate work_id, old_key or new_key inside the batch'
      using errcode = '22023';
  end if;

  -- Проверка состояния: пачка идёт в порядке work_id, строки блокируются FOR UPDATE.
  for v_item in
    select e.item
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     order by (e.item ->> 'work_id')
  loop
    v_work_id := (v_item ->> 'work_id')::uuid;
    v_old_key := v_item ->> 'old_key';
    v_new_key := v_item ->> 'new_key';
    v_family := v_item ->> 'family';
    v_current := null;
    v_media_type := null;

    for v_row in
      select w.id, w.canonical_key, w.media_type
        from discovery.works as w
       where w.id = v_work_id
          or w.canonical_key in (v_old_key, v_new_key)
       order by w.id
         for update
    loop
      if v_row.id = v_work_id then
        v_current := v_row.canonical_key;
        v_media_type := v_row.media_type;
      else
        -- Ключ пачки уже занят другим work: re-key молча не «починит» это.
        raise exception 'discovery_rpc_works_rekey_legacy_anilist: canonical key % is already used by work %',
          v_row.canonical_key, v_row.id
          using errcode = '23505';
      end if;
    end loop;

    if v_current is null then
      raise exception 'discovery_rpc_works_rekey_legacy_anilist: work % not found', v_work_id
        using errcode = '23503';
    end if;
    if v_media_type is distinct from v_family then
      raise exception 'discovery_rpc_works_rekey_legacy_anilist: work % has media_type %, planned family is %',
        v_work_id, v_media_type, v_family
        using errcode = '55000';
    end if;
    if v_current = v_old_key then
      v_ready_ids := pg_catalog.array_append(v_ready_ids, v_work_id);
      v_ready_old := pg_catalog.array_append(v_ready_old, v_old_key);
      v_ready_new := pg_catalog.array_append(v_ready_new, v_new_key);
      v_ready_count := v_ready_count + 1;
    elsif v_current is distinct from v_new_key then
      raise exception 'discovery_rpc_works_rekey_legacy_anilist: work % is in an unexpected key state %',
        v_work_id, v_current
        using errcode = '55000';
    end if;
    -- v_current = v_new_key -> уже перенумерован, no-op.
  end loop;

  -- Один UPDATE на всю пачку: частичного применения быть не может.
  if v_ready_count > 0 then
    update discovery.works as w
       set canonical_key = v_ready_new[g.i]
      from pg_catalog.generate_subscripts(v_ready_ids, 1) as g(i)
     where w.id = v_ready_ids[g.i]
       and w.canonical_key = v_ready_old[g.i];

    get diagnostics v_rows = row_count;
    if v_rows <> v_ready_count then
      raise exception 'discovery_rpc_works_rekey_legacy_anilist: atomic update affected % rows, expected %',
        v_rows, v_ready_count
        using errcode = '55000';
    end if;

    insert into discovery.works_canonical_key_history as h (
      work_id, operation, from_key, to_key, manifest_version
    )
    select v_ready_ids[g.i], 'rekey', v_ready_old[g.i], v_ready_new[g.i], p_manifest_version
      from pg_catalog.generate_subscripts(v_ready_ids, 1) as g(i);
  end if;

  -- Результат по каждому элементу пачки в том же порядке.
  for v_item in
    select e.item
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     order by (e.item ->> 'work_id')
  loop
    v_work_id := (v_item ->> 'work_id')::uuid;
    v_old_key := v_item ->> 'old_key';
    v_new_key := v_item ->> 'new_key';
    work_id := v_work_id;
    previous_key := case when v_work_id = any (v_ready_ids) then v_old_key else v_new_key end;
    current_key := v_new_key;
    state := case when v_work_id = any (v_ready_ids) then 'READY' else 'ALREADY_REKEYED' end;
    return next;
  end loop;
end;
$fn$;

comment on function public.discovery_rpc_works_rekey_legacy_anilist(jsonb, text) is
  'Discovery RPC (W5.2): atomically re-key 1..100 legacy anilist:<id> works to anilist:<family>:<id>; only canonical_key changes; audits every change in discovery.works_canonical_key_history; idempotent (ALREADY_REKEYED no-op); returns READY/ALREADY_REKEYED per item.';

revoke all on function public.discovery_rpc_works_rekey_legacy_anilist(jsonb, text) from public, anon, authenticated;
grant execute on function public.discovery_rpc_works_rekey_legacy_anilist(jsonb, text) to service_role;

-- -----------------------------------------------------------------------------
-- 3. discovery.works_rekey_rollback_legacy_anilist — обратная операция
--    new_key -> old_key, аудит operation = 'rollback'
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_works_rekey_rollback_legacy_anilist(
  p_items jsonb,
  p_manifest_version text
)
returns table (
  work_id uuid,
  state text,
  previous_key text,
  current_key text
)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_count integer;
  v_item jsonb;
  v_row record;
  v_rows integer;
  v_work_id uuid;
  v_old_key text;
  v_new_key text;
  v_family text;
  v_current text;
  v_media_type text;
  v_ready_ids uuid[] := array[]::uuid[];
  v_ready_old text[] := array[]::text[];
  v_ready_new text[] := array[]::text[];
  v_ready_count integer := 0;
begin
  perform public.discovery_rpc_assert_caller();

  if p_manifest_version is null
     or p_manifest_version !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$' then
    raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: p_manifest_version is required (1..80 chars)'
      using errcode = '22023';
  end if;

  if p_items is null or pg_catalog.jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: p_items must be a JSON array'
      using errcode = '22023';
  end if;
  v_count := pg_catalog.jsonb_array_length(p_items);
  if v_count < 1 or v_count > 100 then
    raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: batch size must be 1..100 (got %)', v_count
      using errcode = '22023';
  end if;

  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item) is distinct from 'object'
        or (select pg_catalog.count(*) from pg_catalog.jsonb_object_keys(e.item)) <> 5
        or not (e.item ?& array['work_id', 'old_key', 'new_key', 'family', 'anilist_id'])
  ) then
    raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: every item must contain exactly work_id, old_key, new_key, family, anilist_id'
      using errcode = '22023';
  end if;

  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item -> 'work_id') is distinct from 'string'
        or (e.item ->> 'work_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or pg_catalog.jsonb_typeof(e.item -> 'family') is distinct from 'string'
        or (e.item ->> 'family') not in ('anime', 'manga')
        or e.item ->> 'anilist_id' is null
        or (e.item ->> 'anilist_id') !~ '^[1-9][0-9]{0,17}$'
        or (e.item ->> 'old_key') is distinct from 'anilist:' || (e.item ->> 'anilist_id')
        or (e.item ->> 'new_key') is distinct from
           'anilist:' || (e.item ->> 'family') || ':' || (e.item ->> 'anilist_id')
  ) then
    raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: every item needs a uuid work_id, family anime|manga, numeric anilist_id, old_key = anilist:<id> and new_key = anilist:<family>:<id>'
      using errcode = '22023';
  end if;

  if (select pg_catalog.count(distinct e.item ->> 'work_id') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count
     or (select pg_catalog.count(distinct e.item ->> 'old_key') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count
     or (select pg_catalog.count(distinct e.item ->> 'new_key') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count then
    raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: duplicate work_id, old_key or new_key inside the batch'
      using errcode = '22023';
  end if;

  for v_item in
    select e.item
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     order by (e.item ->> 'work_id')
  loop
    v_work_id := (v_item ->> 'work_id')::uuid;
    v_old_key := v_item ->> 'old_key';
    v_new_key := v_item ->> 'new_key';
    v_family := v_item ->> 'family';
    v_current := null;
    v_media_type := null;

    for v_row in
      select w.id, w.canonical_key, w.media_type
        from discovery.works as w
       where w.id = v_work_id
          or w.canonical_key in (v_old_key, v_new_key)
       order by w.id
         for update
    loop
      if v_row.id = v_work_id then
        v_current := v_row.canonical_key;
        v_media_type := v_row.media_type;
      else
        raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: canonical key % is already used by work %',
          v_row.canonical_key, v_row.id
          using errcode = '23505';
      end if;
    end loop;

    if v_current is null then
      raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: work % not found', v_work_id
        using errcode = '23503';
    end if;
    if v_media_type is distinct from v_family then
      raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: work % has media_type %, planned family is %',
        v_work_id, v_media_type, v_family
        using errcode = '55000';
    end if;
    if v_current = v_new_key then
      v_ready_ids := pg_catalog.array_append(v_ready_ids, v_work_id);
      v_ready_old := pg_catalog.array_append(v_ready_old, v_old_key);
      v_ready_new := pg_catalog.array_append(v_ready_new, v_new_key);
      v_ready_count := v_ready_count + 1;
    elsif v_current is distinct from v_old_key then
      raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: work % is in an unexpected key state %',
        v_work_id, v_current
        using errcode = '55000';
    end if;
    -- v_current = v_old_key -> уже откачен, no-op.
  end loop;

  if v_ready_count > 0 then
    update discovery.works as w
       set canonical_key = v_ready_old[g.i]
      from pg_catalog.generate_subscripts(v_ready_ids, 1) as g(i)
     where w.id = v_ready_ids[g.i]
       and w.canonical_key = v_ready_new[g.i];

    get diagnostics v_rows = row_count;
    if v_rows <> v_ready_count then
      raise exception 'discovery_rpc_works_rekey_rollback_legacy_anilist: atomic update affected % rows, expected %',
        v_rows, v_ready_count
        using errcode = '55000';
    end if;

    insert into discovery.works_canonical_key_history as h (
      work_id, operation, from_key, to_key, manifest_version
    )
    select v_ready_ids[g.i], 'rollback', v_ready_new[g.i], v_ready_old[g.i], p_manifest_version
      from pg_catalog.generate_subscripts(v_ready_ids, 1) as g(i);
  end if;

  for v_item in
    select e.item
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     order by (e.item ->> 'work_id')
  loop
    v_work_id := (v_item ->> 'work_id')::uuid;
    v_old_key := v_item ->> 'old_key';
    v_new_key := v_item ->> 'new_key';
    work_id := v_work_id;
    previous_key := case when v_work_id = any (v_ready_ids) then v_new_key else v_old_key end;
    current_key := v_old_key;
    state := case when v_work_id = any (v_ready_ids) then 'ROLLBACK_READY' else 'ALREADY_ROLLED_BACK' end;
    return next;
  end loop;
end;
$fn$;

comment on function public.discovery_rpc_works_rekey_rollback_legacy_anilist(jsonb, text) is
  'Discovery RPC (W5.2): atomically roll back 1..100 typed anilist:<family>:<id> works to the legacy anilist:<id> key; only canonical_key changes; audits every change (operation=rollback); idempotent (ALREADY_ROLLED_BACK no-op).';

revoke all on function public.discovery_rpc_works_rekey_rollback_legacy_anilist(jsonb, text) from public, anon, authenticated;
grant execute on function public.discovery_rpc_works_rekey_rollback_legacy_anilist(jsonb, text) to service_role;

commit;