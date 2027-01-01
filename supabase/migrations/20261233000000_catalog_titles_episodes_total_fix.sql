-- AniNova Catalog — W4.1 episodes_total contradiction fix (forward migration).
--
-- WHY THIS FILE EXISTS
--   10 staging titles carry `episodes_total < episodes_released` (e.g. 24 vs 389).
--   The two numbers come from different sources (AniList total vs Shikimori aired),
--   so the row contradicts itself and the UI renders "389 of 24 episodes".
--   The catalog already defines `episodes_total = null` as "total unknown" and
--   lib/episodes.ts handles it (it derives the total from the airing window only
--   when that total is strictly greater than what already aired). W4.1 therefore
--   nullifies the impossible total instead of guessing a new number, and keeps the
--   old value in an audit table so the change can be reversed item by item.
--
-- SCOPE
--   * new audit table public.titles_episodes_total_history (append-only trail);
--   * public.catalog_rpc_titles_episodes_total_null(jsonb, text)  — batch nullify;
--   * public.catalog_rpc_titles_episodes_total_restore(jsonb, text) — inverse.
--   Nothing else changes: no title text, RU description, metadata, rights,
--   publication status or id is touched. Only episodes_total (plus the bookkeeping
--   column updated_at, exactly like public.set_episodes_released already does).
--
-- SAFETY MODEL
--   * one call = one transaction = all-or-nothing (single UPDATE whose row count
--     must equal the number of READY items, otherwise the whole batch raises);
--   * rows are locked FOR UPDATE in id order before the state check, so a
--     concurrent scripts/sync-episodes.mjs run cannot change a row in between;
--   * an item is only applied when the row still holds the planned
--     old_episodes_total AND the contradiction still holds (released > total);
--     anything else fails with 55000 instead of being "repaired";
--   * a missing title fails with 23503, invalid input with 22023;
--   * re-applying the same plan is a no-op (state ALREADY_APPLIED, 0 updates,
--     0 audit rows); the restore RPC only ever restores a value that this
--     package nullified (checked against the audit table).
--
-- APPLY POLICY
--   Prepared, NOT applied. Any staging apply requires a fresh backup + restore
--   rehearsal (PITR) and an explicit owner approval of the concrete operation.
--
-- ROLLBACK
--   supabase/rollback/20261233000000_catalog_titles_episodes_total_fix_rollback.sql
--   drops the three functions (audit table is intentionally kept). Value
--   restoration is a data operation through the restore RPC, not a down-migration.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 1. Append-only audit trail of episodes_total changes
-- -----------------------------------------------------------------------------

create table if not exists public.titles_episodes_total_history (
  id bigint generated always as identity primary key,
  title_id int not null references public.titles (id) on delete restrict,
  operation text not null check (operation in ('nullify', 'restore')),
  old_episodes_total int,
  new_episodes_total int,
  episodes_released int,
  plan_version text check (
    plan_version is null
    or plan_version ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$'
  ),
  applied_at timestamptz not null default now(),
  check (
    (operation = 'nullify'
      and old_episodes_total is not null
      and new_episodes_total is null
      and episodes_released is not null
      and episodes_released > old_episodes_total)
    or
    (operation = 'restore'
      and old_episodes_total is null
      and new_episodes_total is not null)
  )
);

comment on table public.titles_episodes_total_history is
  'W4.1 append-only audit of public.titles.episodes_total changes: nullify (total < released contradiction) and its restore. Written only by the two catalog RPCs.';

create index if not exists titles_episodes_total_history_title_idx
  on public.titles_episodes_total_history (title_id, applied_at desc);

alter table public.titles_episodes_total_history enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'titles_episodes_total_history'
      and policyname = 'titles_episodes_total_history_service_all'
  ) then
    create policy titles_episodes_total_history_service_all
      on public.titles_episodes_total_history
      for all to service_role using (true) with check (true);
  end if;
end
$$;

revoke all on public.titles_episodes_total_history from public, anon, authenticated;
-- Append-only: the RPCs only ever INSERT; nobody is granted UPDATE/DELETE.
grant select, insert on public.titles_episodes_total_history to service_role;
grant usage on sequence public.titles_episodes_total_history_id_seq to service_role;

-- -----------------------------------------------------------------------------
-- 2. catalog_rpc_assert_caller — fail-closed service_role guard
--    (same convention as discovery_rpc_assert_caller in W5.2)
-- -----------------------------------------------------------------------------

create or replace function public.catalog_rpc_assert_caller()
returns void
language plpgsql
stable
security invoker
set search_path = ''
as $fn$
declare
  v_claims text;
  v_role text;
begin
  v_claims := pg_catalog.current_setting('request.jwt.claims', true);
  if v_claims is not null and pg_catalog.btrim(v_claims) <> '' then
    begin
      v_role := (v_claims::pg_catalog.jsonb) ->> 'role';
    exception when others then
      v_role := null;
    end;
  end if;
  -- Fallback for the legacy PostgREST GUC; with both missing the call is refused.
  if v_role is null then
    v_role := pg_catalog.current_setting('request.jwt.claim.role', true);
  end if;
  if v_role is distinct from 'service_role' then
    raise exception 'catalog_rpc: caller role is not allowed' using errcode = '42501';
  end if;
end;
$fn$;

comment on function public.catalog_rpc_assert_caller() is
  'Internal helper (W4.1 catalog RPCs): fail-closed check that the PostgREST JWT role is service_role. Not an RPC.';

revoke all on function public.catalog_rpc_assert_caller() from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. catalog_rpc_titles_episodes_total_null — атомарное обнуление
--    item = {title_id, old_episodes_total, episodes_released}
-- -----------------------------------------------------------------------------

create or replace function public.catalog_rpc_titles_episodes_total_null(
  p_items jsonb,
  p_plan_version text
)
returns table (
  title_id int,
  state text,
  previous_episodes_total int,
  current_episodes_total int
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
  v_id int;
  v_old int;
  v_released int;
  v_current int;
  v_current_released int;
  v_last_op text;
  v_last_old int;
  v_state text;
  v_ready_ids int[] := array[]::int[];
  v_ready_count integer := 0;
begin
  perform public.catalog_rpc_assert_caller();

  if p_plan_version is null
     or p_plan_version !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$' then
    raise exception 'catalog_rpc_titles_episodes_total_null: p_plan_version is required (1..80 chars)'
      using errcode = '22023';
  end if;

  if p_items is null or pg_catalog.jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'catalog_rpc_titles_episodes_total_null: p_items must be a JSON array'
      using errcode = '22023';
  end if;
  v_count := pg_catalog.jsonb_array_length(p_items);
  if v_count < 1 or v_count > 100 then
    raise exception 'catalog_rpc_titles_episodes_total_null: batch size must be 1..100 (got %)', v_count
      using errcode = '22023';
  end if;

  -- Форма элемента: ровно 3 ожидаемых поля, без лишних.
  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item) is distinct from 'object'
        or (select pg_catalog.count(*) from pg_catalog.jsonb_object_keys(e.item)) <> 3
        or not (e.item ?& array['title_id', 'old_episodes_total', 'episodes_released'])
  ) then
    raise exception 'catalog_rpc_titles_episodes_total_null: every item must contain exactly title_id, old_episodes_total, episodes_released'
      using errcode = '22023';
  end if;

  -- Типовая проверка значений.
  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item -> 'title_id') is distinct from 'number'
        or (e.item ->> 'title_id') !~ '^[1-9][0-9]{0,9}$'
        or pg_catalog.jsonb_typeof(e.item -> 'old_episodes_total') is distinct from 'number'
        or (e.item ->> 'old_episodes_total') !~ '^[1-9][0-9]{0,5}$'
        or pg_catalog.jsonb_typeof(e.item -> 'episodes_released') is distinct from 'number'
        or (e.item ->> 'episodes_released') !~ '^[1-9][0-9]{0,5}$'
  ) then
    raise exception 'catalog_rpc_titles_episodes_total_null: every item needs a positive integer title_id, old_episodes_total and episodes_released'
      using errcode = '22023';
  end if;

  -- Условие задачи: total строго меньше released.
  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where (e.item ->> 'episodes_released')::int <= (e.item ->> 'old_episodes_total')::int
  ) then
    raise exception 'catalog_rpc_titles_episodes_total_null: episodes_released must be greater than old_episodes_total (contradiction precondition)'
      using errcode = '22023';
  end if;

  if (select pg_catalog.count(distinct e.item ->> 'title_id') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count then
    raise exception 'catalog_rpc_titles_episodes_total_null: duplicate title_id inside the batch'
      using errcode = '22023';
  end if;

  -- Блокируем все target-строки в порядке id (детерминированный порядок = нет deadlock).
  for v_row in
    select t.id
      from public.titles as t
     where t.id in (
       select (e.item ->> 'title_id')::int
         from pg_catalog.jsonb_array_elements(p_items) as e(item)
     )
     order by t.id
       for update
  loop
    -- только блокировка; состояние читается ниже по каждому item
  end loop;

  for v_item in
    select e.item
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     order by (e.item ->> 'title_id')::int
  loop
    v_id := (v_item ->> 'title_id')::int;
    v_old := (v_item ->> 'old_episodes_total')::int;
    v_released := (v_item ->> 'episodes_released')::int;
    v_current := null;
    v_current_released := null;

    select t.episodes_total, t.episodes_released
      into v_current, v_current_released
      from public.titles as t
     where t.id = v_id;

    if not found then
      raise exception 'catalog_rpc_titles_episodes_total_null: title % not found', v_id
        using errcode = '23503';
    end if;

    if v_current is null then
      -- Уже применено этим планом? Тогда это идемпотентный no-op, иначе — drift.
      -- Смотрим последнюю audit-строку: nullify, а не restore и не ручная правка.
      v_last_op := null;
      v_last_old := null;
      select h.operation, h.old_episodes_total
        into v_last_op, v_last_old
        from public.titles_episodes_total_history as h
       where h.title_id = v_id
       order by h.id desc
       limit 1;
      if v_last_op = 'nullify' and v_last_old = v_old then
        v_state := 'ALREADY_APPLIED';
      else
        raise exception 'catalog_rpc_titles_episodes_total_null: title % already has episodes_total = null without a latest matching nullify audit row', v_id
          using errcode = '55000';
      end if;
    else
      if v_current <> v_old then
        raise exception 'catalog_rpc_titles_episodes_total_null: title % has episodes_total = % but the plan expects %',
          v_id, v_current, v_old
          using errcode = '55000';
      end if;
      if v_current_released is null or v_current_released <= v_old then
        raise exception 'catalog_rpc_titles_episodes_total_null: title % no longer contradicts itself (released = %, total = %)',
          v_id, v_current_released, v_old
          using errcode = '55000';
      end if;
      if v_current_released < v_released then
        raise exception 'catalog_rpc_titles_episodes_total_null: title % has released = %, which is behind the plan value % (re-run the plan)',
          v_id, v_current_released, v_released
          using errcode = '55000';
      end if;

      v_ready_ids := v_ready_ids || v_id;
      v_ready_count := v_ready_count + 1;
      v_state := 'READY';
    end if;

    title_id := v_id;
    state := v_state;
    previous_episodes_total := v_old;
    current_episodes_total := case when v_state = 'READY' then null else v_current end;
    return next;
  end loop;

  if v_ready_count > 0 then
    update public.titles as t
       set episodes_total = null,
           updated_at = now()
     where t.id = any(v_ready_ids)
       and t.episodes_total is not null;

    get diagnostics v_rows = row_count;
    if v_rows <> v_ready_count then
      raise exception 'catalog_rpc_titles_episodes_total_null: updated % rows, expected %', v_rows, v_ready_count
        using errcode = '55000';
    end if;

    -- Аудит из уже валидированного payload; episodes_released берём из строки
    -- (UPDATE выше её не менял), поэтому check-constraint released > old держится.
    insert into public.titles_episodes_total_history (
      title_id, operation, old_episodes_total, new_episodes_total, episodes_released, plan_version
    )
    select (e.item ->> 'title_id')::int, 'nullify', (e.item ->> 'old_episodes_total')::int,
           null, t.episodes_released, p_plan_version
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
      join public.titles as t on t.id = (e.item ->> 'title_id')::int
     where t.id = any(v_ready_ids);
  end if;

  return;
end;
$fn$;

comment on function public.catalog_rpc_titles_episodes_total_null(jsonb, text) is
  'Catalog RPC (W4.1): atomically set episodes_total = null for 1..100 titles whose total < released; audits every change in public.titles_episodes_total_history; idempotent (ALREADY_APPLIED no-op); returns READY/ALREADY_APPLIED per item.';

revoke all on function public.catalog_rpc_titles_episodes_total_null(jsonb, text) from public, anon, authenticated;
grant execute on function public.catalog_rpc_titles_episodes_total_null(jsonb, text) to service_role;

-- -----------------------------------------------------------------------------
-- 4. catalog_rpc_titles_episodes_total_restore — обратная операция
--    item = {title_id, episodes_total}
-- -----------------------------------------------------------------------------

create or replace function public.catalog_rpc_titles_episodes_total_restore(
  p_items jsonb,
  p_plan_version text
)
returns table (
  title_id int,
  state text,
  previous_episodes_total int,
  current_episodes_total int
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
  v_id int;
  v_target int;
  v_current int;
  v_current_released int;
  v_last_op text;
  v_last_new int;
  v_last_old int;
  v_last_released int;
  v_state text;
  v_ready_ids int[] := array[]::int[];
  v_ready_count integer := 0;
begin
  perform public.catalog_rpc_assert_caller();

  if p_plan_version is null
     or p_plan_version !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$' then
    raise exception 'catalog_rpc_titles_episodes_total_restore: p_plan_version is required (1..80 chars)'
      using errcode = '22023';
  end if;

  if p_items is null or pg_catalog.jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'catalog_rpc_titles_episodes_total_restore: p_items must be a JSON array'
      using errcode = '22023';
  end if;
  v_count := pg_catalog.jsonb_array_length(p_items);
  if v_count < 1 or v_count > 100 then
    raise exception 'catalog_rpc_titles_episodes_total_restore: batch size must be 1..100 (got %)', v_count
      using errcode = '22023';
  end if;

  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item) is distinct from 'object'
        or (select pg_catalog.count(*) from pg_catalog.jsonb_object_keys(e.item)) <> 2
        or not (e.item ?& array['title_id', 'episodes_total'])
  ) then
    raise exception 'catalog_rpc_titles_episodes_total_restore: every item must contain exactly title_id and episodes_total'
      using errcode = '22023';
  end if;

  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     where pg_catalog.jsonb_typeof(e.item -> 'title_id') is distinct from 'number'
        or (e.item ->> 'title_id') !~ '^[1-9][0-9]{0,9}$'
        or pg_catalog.jsonb_typeof(e.item -> 'episodes_total') is distinct from 'number'
        or (e.item ->> 'episodes_total') !~ '^[1-9][0-9]{0,5}$'
  ) then
    raise exception 'catalog_rpc_titles_episodes_total_restore: every item needs a positive integer title_id and episodes_total'
      using errcode = '22023';
  end if;

  if (select pg_catalog.count(distinct e.item ->> 'title_id') from pg_catalog.jsonb_array_elements(p_items) as e(item)) <> v_count then
    raise exception 'catalog_rpc_titles_episodes_total_restore: duplicate title_id inside the batch'
      using errcode = '22023';
  end if;

  for v_row in
    select t.id
      from public.titles as t
     where t.id in (
       select (e.item ->> 'title_id')::int
         from pg_catalog.jsonb_array_elements(p_items) as e(item)
     )
     order by t.id
       for update
  loop
  end loop;

  for v_item in
    select e.item
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
     order by (e.item ->> 'title_id')::int
  loop
    v_id := (v_item ->> 'title_id')::int;
    v_target := (v_item ->> 'episodes_total')::int;
    v_current := null;
    v_current_released := null;

    select t.episodes_total, t.episodes_released
      into v_current, v_current_released
      from public.titles as t
     where t.id = v_id;

    if not found then
      raise exception 'catalog_rpc_titles_episodes_total_restore: title % not found', v_id
        using errcode = '23503';
    end if;

    v_last_op := null;
    v_last_new := null;
    v_last_old := null;
    v_last_released := null;
    select h.operation, h.new_episodes_total, h.old_episodes_total, h.episodes_released
      into v_last_op, v_last_new, v_last_old, v_last_released
      from public.titles_episodes_total_history as h
     where h.title_id = v_id
     order by h.id desc
     limit 1;

    if v_current is null then
      -- Восстанавливаем только то, что обнулил этот пакет (последняя audit-строка — nullify).
      if v_last_op is distinct from 'nullify' or v_last_old is distinct from v_target then
        raise exception 'catalog_rpc_titles_episodes_total_restore: title % has no latest nullify audit row for episodes_total = %', v_id, v_target
          using errcode = '55000';
      end if;
      -- Если released изменился после nullify, старое total могло устареть: нужен fresh review.
      if v_last_released is distinct from v_current_released then
        raise exception 'catalog_rpc_titles_episodes_total_restore: title % has episodes_released = % but the nullify audit row recorded % (re-run the plan)',
          v_id, v_current_released, v_last_released
          using errcode = '55000';
      end if;

      v_ready_ids := v_ready_ids || v_id;
      v_ready_count := v_ready_count + 1;
      v_state := 'ROLLBACK_READY';
    elsif v_current = v_target then
      if v_last_op is null or (v_last_op = 'restore' and v_last_new = v_target) then
        v_state := 'ALREADY_ROLLED_BACK';
      else
        raise exception 'catalog_rpc_titles_episodes_total_restore: title % already has episodes_total = % but the latest audit row is %; refusing to guess', v_id, v_current, v_last_op
          using errcode = '55000';
      end if;
    else
      raise exception 'catalog_rpc_titles_episodes_total_restore: title % has episodes_total = %, but the rollback plan expects %',
        v_id, v_current, v_target
        using errcode = '55000';
    end if;

    title_id := v_id;
    state := v_state;
    previous_episodes_total := v_current;
    current_episodes_total := case when v_state = 'ROLLBACK_READY' then v_target else v_current end;
    return next;
  end loop;

  if v_ready_count > 0 then
    update public.titles as t
       set episodes_total = s.target,
           updated_at = now()
      from (
        select (e.item ->> 'title_id')::int as id,
               (e.item ->> 'episodes_total')::int as target
          from pg_catalog.jsonb_array_elements(p_items) as e(item)
      ) as s
     where t.id = s.id
       and t.id = any(v_ready_ids)
       and t.episodes_total is null;

    get diagnostics v_rows = row_count;
    if v_rows <> v_ready_count then
      raise exception 'catalog_rpc_titles_episodes_total_restore: updated % rows, expected %', v_rows, v_ready_count
        using errcode = '55000';
    end if;

    insert into public.titles_episodes_total_history (
      title_id, operation, old_episodes_total, new_episodes_total, episodes_released, plan_version
    )
    select (e.item ->> 'title_id')::int, 'restore', null,
           (e.item ->> 'episodes_total')::int, t.episodes_released, p_plan_version
      from pg_catalog.jsonb_array_elements(p_items) as e(item)
      join public.titles as t on t.id = (e.item ->> 'title_id')::int
     where t.id = any(v_ready_ids);
  end if;

  return;
end;
$fn$;

comment on function public.catalog_rpc_titles_episodes_total_restore(jsonb, text) is
  'Catalog RPC (W4.1): atomically restore episodes_total for 1..100 titles nullified by catalog_rpc_titles_episodes_total_null; audited; idempotent (ALREADY_ROLLED_BACK no-op); refuses values with no matching nullify audit row.';

revoke all on function public.catalog_rpc_titles_episodes_total_restore(jsonb, text) from public, anon, authenticated;
grant execute on function public.catalog_rpc_titles_episodes_total_restore(jsonb, text) to service_role;

commit;