-- =============================================================================
-- AniNova — Phase 1D: Discovery RPC candidate (архитектура B)
-- Ревизия Phase 1E (по итогам локальных SQL-тестов на изолированном PostgreSQL):
--   * helper'ы assert_caller/assert_source_approved: EXECUTE отозван также у
--     service_role (раньше оставался из-за default privileges Supabase);
--   * search_state_get: добавлена проверка assert_source_approved(source_key);
--   * run_update: p_error_summary = NULL означает "оставить как есть"
--     (как и остальные NULL-параметры), непустое значение — left(...,1000);
--   * исправлены комментарии "11 RPC" -> "10 RPC";
--   * works_create: regex canonical_key '^[A-Za-z0-9][A-Za-z0-9_.:-]{2,399}$'
--     заменён на длину 3..400 (char_length) + '^[A-Za-z0-9][A-Za-z0-9_.:-]*$':
--     regex-движок PostgreSQL не принимает повторения > 255 (ошибка 2201B
--     "invalid repetition count(s)").
-- Ревизия Phase 1E.1 (повторное ревью в изолированной temp-копии):
--   * observations_find: добавлена проверка assert_source_approved(p_source_key)
--     до чтения discovery.observations. Незарегистрированный source_key — 22023,
--     неодобренный (pending_review, language_availability_allowed=true и т.п.) —
--     42501. Раньше функция для любого валидного по формату source_key просто
--     возвращала 0 строк (или найденные хеши) без проверки одобрения источника.
--     Сигнатуры, гранты и остальные функции не менялись.
-- =============================================================================
-- СТАТУС: КАНДИДАТ. НЕ ПРИМЕНЯТЬСЯ в рамках Phase 1E / 1E.1. Файл не выполнялся ни на
--         staging, ни на production (только локальный PostgreSQL 11.2 в %TEMP%).
--
-- Назначение:
--   Заменить прямые PostgREST-запросы из scripts/discovery/radar.mjs к схеме
--   `discovery` (она НЕ экспонируется в Data API: PGRST106) на ограниченный
--   набор RPC-функций в `public` (экспонируется Data API), которые работают с
--   фиксированными таблицами discovery.* от имени владельца функции.
--
-- Источник фактов о схеме:
--   staging-артефакты интроспекции от 16.12.2026 (project ref lbuqkcwlvqfyfzwgokdu),
--   D:\ПРОЕКТ_AniNova\.tmp-master\discovery\ : q4_disc_columns.json,
--   q6_constraints.json, q7_indexes.json, q5_acl.json, q9_acl2.json,
--   audit_policies.json, audit_secdef_funcs.json, q12_pgrst.json.
--   Контракт операций: PR #79 snapshot, scripts/discovery/radar.mjs (301 строка)
--   и scripts/discovery/wikidata.mjs.
--
-- Кто применяет:
--   Только владелец проекта, отдельным разрешённым действием, сначала на
--   staging (lbuqkcwlvqfyfzwgokdu) через Supabase migration/psql от роли
--   postgres (владелец таблиц discovery.* и владелец этих функций; RLS на
--   discovery.* включён, но rls_forced=false, поэтому владелец RLS обходит).
--   Перед применением владелец обязан перепроверить отсутствие дрейфа схемы
--   (список проверок — в отчёте aninova-phase-1d-rpc-push-diagnosis.md).
--
-- Модель безопасности:
--   * Все RPC — SECURITY DEFINER с SET search_path = '' и полной квалификацией
--     имён (discovery.*, public.*, pg_catalog.*); динамического SQL нет.
--   * Каждый RPC первым шагом вызывает public.discovery_rpc_assert_caller():
--     fail-closed проверка роли вызывающего по JWT claims PostgREST
--     (request.jwt.claims ->> 'role' = 'service_role'; fallback —
--     устаревший request.jwt.claim.role). current_user внутри SECURITY DEFINER
--     не используется: он равен владельцу функции.
--   * EXECUTE у helper'ов отозван у PUBLIC, anon, authenticated и НЕ выдан
--     service_role (вызов возможен только изнутри SECURITY DEFINER функций,
--     т.е. от имени владельца).
--   * EXECUTE у RPC отозван у PUBLIC, anon, authenticated и выдан ТОЛЬКО
--     service_role.
--   * RPC не принимают имён таблиц/колонок/SQL-фрагментов; каждая функция
--     работает только с заранее определённой таблицей discovery.*.
--   * RPC не дают доступа к franchises, installments, language_tracks,
--     external_ids, work_relations — только к таблицам, которые реально
--     использует radar.mjs: sources, search_state, runs, works, observations.
--   * RPC не могут менять публикационный статус works (только
--     publication_review_status='pending_review', metadata_status='needs_review',
--     release_status='unknown', part_kind='main') и не пишут в public.*.
--   * Входные параметры проверяются по типу, длине, допустимым значениям,
--     размеру jsonb и лимитам батча (<= 100 записей works/observations,
--     <= 200 ключей/хешей/ids).
--
-- Откат: см. блок "ROLLBACK" в конце файла (DROP FUNCTION ...).
-- W4 (AniNova 3.0, 2026-12-31): historical Phase 1E.1 candidate. The authoritative
--   forward SQL is supabase/migrations/20261230010000_discovery_rpc_architecture_b.sql;
--   this file mirrors that migration's transaction body (begin; ... commit;) and now
--   includes discovery_rpc_works_resolve, discovery_rpc_works_merge, the extended
--   works_find result columns and the W4 works_create/observations_create vocabularies.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- 0. Внутренние helper'ы (не являются RPC, EXECUTE никому не выдаётся)
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_assert_caller()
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
  -- Fallback для устаревшего GUC PostgREST; при отсутствии обоих — отказ.
  if v_role is null then
    v_role := pg_catalog.current_setting('request.jwt.claim.role', true);
  end if;
  if v_role is distinct from 'service_role' then
    raise exception 'discovery_rpc: caller role is not allowed' using errcode = '42501';
  end if;
end;
$fn$;

comment on function public.discovery_rpc_assert_caller() is
  'Internal helper (Phase 1D discovery RPC candidate): fail-closed check that the PostgREST JWT role is service_role. Not an RPC.';

revoke all on function public.discovery_rpc_assert_caller() from public, anon, authenticated, service_role;

create or replace function public.discovery_rpc_assert_source_approved(p_source_key text)
returns void
language plpgsql
stable
security invoker
set search_path = ''
as $fn$
declare
  v_source discovery.sources%rowtype;
begin
  if p_source_key is null or p_source_key !~ '^[a-z0-9][a-z0-9_-]{1,63}$' then
    raise exception 'discovery_rpc: invalid source key' using errcode = '22023';
  end if;
  select s.* into v_source
    from discovery.sources as s
   where s.source_key = p_source_key;
  if not found then
    raise exception 'discovery_rpc: discovery source is not registered' using errcode = '22023';
  end if;
  -- Те же условия, что requireApprovedSource() в radar.mjs.
  if v_source.terms_review_status is distinct from 'approved'
     or v_source.metadata_allowed is distinct from true
     or v_source.direct_api_allowed is distinct from true
     or v_source.language_availability_allowed is distinct from false then
    raise exception 'discovery_rpc: discovery source is not approved for metadata-only discovery' using errcode = '42501';
  end if;
end;
$fn$;

comment on function public.discovery_rpc_assert_source_approved(text) is
  'Internal helper (Phase 1D discovery RPC candidate): source must be registered and approved for metadata-only discovery (same rules as radar.mjs requireApprovedSource). Not an RPC.';

revoke all on function public.discovery_rpc_assert_source_approved(text) from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 1. discovery.source_get — чтение записи sources (requireApprovedSource)
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_source_get(p_source_key text)
returns table (
  source_key text,
  terms_review_status text,
  metadata_allowed boolean,
  language_availability_allowed boolean,
  direct_api_allowed boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  perform public.discovery_rpc_assert_caller();
  if p_source_key is null or p_source_key !~ '^[a-z0-9][a-z0-9_-]{1,63}$' then
    raise exception 'discovery_rpc_source_get: invalid source key' using errcode = '22023';
  end if;
  return query
    select s.source_key, s.terms_review_status, s.metadata_allowed,
           s.language_availability_allowed, s.direct_api_allowed
      from discovery.sources as s
     where s.source_key = p_source_key
     limit 1;
end;
$fn$;

comment on function public.discovery_rpc_source_get(text) is
  'Discovery RPC (Phase 1D candidate): read the 5 permission columns of one discovery.sources row.';

revoke all on function public.discovery_rpc_source_get(text) from public, anon, authenticated;
grant execute on function public.discovery_rpc_source_get(text) to service_role;

-- -----------------------------------------------------------------------------
-- 2. discovery.search_state_get — чтение глобального чекпоинта (loadSearchState)
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_search_state_get(p_source_key text)
returns table (
  id uuid,
  cursor jsonb,
  attempts integer
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  perform public.discovery_rpc_assert_caller();
  if p_source_key is null or p_source_key !~ '^[a-z0-9][a-z0-9_-]{1,63}$' then
    raise exception 'discovery_rpc_search_state_get: invalid source key' using errcode = '22023';
  end if;
  perform public.discovery_rpc_assert_source_approved(p_source_key);
  return query
    select ss.id, ss.cursor, ss.attempts
      from discovery.search_state as ss
     where ss.scope_type = 'global'
       and ss.scope_id is null
       and ss.source_key = p_source_key
     order by ss.updated_at desc
     limit 1;
end;
$fn$;

comment on function public.discovery_rpc_search_state_get(text) is
  'Discovery RPC (Phase 1D candidate, rev. 1E): read the latest global-scope discovery.search_state row for an approved metadata-only source (assert_source_approved applied).';

revoke all on function public.discovery_rpc_search_state_get(text) from public, anon, authenticated;
grant execute on function public.discovery_rpc_search_state_get(text) to service_role;

-- -----------------------------------------------------------------------------
-- 3. discovery.search_state_save — запись глобального чекпоинта (saveSearchState)
--    update по id (если p_state_id задан) либо insert новой строки.
--    Сервер сам выставляет last_checked_at=now(), next_check_at=now()+6h,
--    updated_at=now(); last_error обрезается до 500 символов,
--    next_action — до 1000 символов.
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_search_state_save(
  p_source_key text,
  p_state_id uuid,
  p_cursor jsonb,
  p_coverage_status text,
  p_attempts integer,
  p_last_error text default null,
  p_next_action text default null
)
returns table (
  id uuid,
  attempts integer
)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_now timestamptz := pg_catalog.now();
  v_error text;
  v_action text;
  v_id uuid;
  v_attempts integer;
begin
  perform public.discovery_rpc_assert_caller();
  perform public.discovery_rpc_assert_source_approved(p_source_key);

  if p_cursor is null or pg_catalog.jsonb_typeof(p_cursor) is distinct from 'object' then
    raise exception 'discovery_rpc_search_state_save: p_cursor must be a JSON object' using errcode = '22023';
  end if;
  if pg_catalog.pg_column_size(p_cursor) > 8192 then
    raise exception 'discovery_rpc_search_state_save: p_cursor is too large (max 8192 bytes)' using errcode = '22023';
  end if;
  if p_coverage_status is null
     or p_coverage_status not in ('not_started', 'partial', 'exhaustive', 'no_results', 'blocked', 'rate_limited') then
    raise exception 'discovery_rpc_search_state_save: invalid coverage status' using errcode = '22023';
  end if;
  if p_attempts is null or p_attempts < 0 or p_attempts > 1000000 then
    raise exception 'discovery_rpc_search_state_save: p_attempts out of range (0..1000000)' using errcode = '22023';
  end if;
  v_error := pg_catalog.left(p_last_error, 500);
  v_action := pg_catalog.left(p_next_action, 1000);

  if p_state_id is not null then
    update discovery.search_state as ss
       set coverage_status = p_coverage_status,
           cursor = p_cursor,
           attempts = p_attempts,
           last_checked_at = v_now,
           next_check_at = v_now + interval '6 hours',
           last_error = v_error,
           next_action = v_action,
           updated_at = v_now
     where ss.id = p_state_id
       and ss.scope_type = 'global'
       and ss.scope_id is null
       and ss.source_key = p_source_key
    returning ss.id, ss.attempts into v_id, v_attempts;
    if not found then
      raise exception 'discovery_rpc_search_state_save: global search_state row not found for update' using errcode = 'P0002';
    end if;
  else
    insert into discovery.search_state as ss (
      scope_type, scope_id, source_key, coverage_status, cursor, attempts,
      last_checked_at, next_check_at, last_error, next_action, updated_at
    ) values (
      'global', null, p_source_key, p_coverage_status, p_cursor, p_attempts,
      v_now, v_now + interval '6 hours', v_error, v_action, v_now
    )
    returning ss.id, ss.attempts into v_id, v_attempts;
  end if;

  return query select v_id as id, v_attempts as attempts;
end;
$fn$;

comment on function public.discovery_rpc_search_state_save(text, uuid, jsonb, text, integer, text, text) is
  'Discovery RPC (Phase 1D candidate): insert or update the global-scope discovery.search_state row. Timestamps and bounds are server-controlled.';

revoke all on function public.discovery_rpc_search_state_save(text, uuid, jsonb, text, integer, text, text) from public, anon, authenticated;
grant execute on function public.discovery_rpc_search_state_save(text, uuid, jsonb, text, integer, text, text) to service_role;

-- -----------------------------------------------------------------------------
-- 4. discovery.run_create — создание строки runs (insert в radar.mjs)
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_run_create(
  p_source_key text,
  p_domain text,
  p_request_budget integer,
  p_checkpoint jsonb
)
returns table (id uuid)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_run_id uuid;
begin
  perform public.discovery_rpc_assert_caller();
  perform public.discovery_rpc_assert_source_approved(p_source_key);

  if p_domain is null or p_domain not in ('anime', 'comics', 'novels', 'all') then
    raise exception 'discovery_rpc_run_create: invalid domain' using errcode = '22023';
  end if;
  if p_request_budget is null or p_request_budget < 0 or p_request_budget > 100000 then
    raise exception 'discovery_rpc_run_create: p_request_budget out of range (0..100000)' using errcode = '22023';
  end if;
  if p_checkpoint is null or pg_catalog.jsonb_typeof(p_checkpoint) is distinct from 'object' then
    raise exception 'discovery_rpc_run_create: p_checkpoint must be a JSON object' using errcode = '22023';
  end if;
  if pg_catalog.pg_column_size(p_checkpoint) > 8192 then
    raise exception 'discovery_rpc_run_create: p_checkpoint is too large (max 8192 bytes)' using errcode = '22023';
  end if;
  -- Привязка запуска к источнику: radar.mjs всегда кладёт source в checkpoint.
  if (p_checkpoint ->> 'source') is distinct from p_source_key then
    raise exception 'discovery_rpc_run_create: checkpoint.source must equal p_source_key' using errcode = '22023';
  end if;

  insert into discovery.runs as r (domain, status, request_budget, checkpoint)
  values (p_domain, 'running', p_request_budget, p_checkpoint)
  returning r.id into v_run_id;

  return query select v_run_id as id;
end;
$fn$;

comment on function public.discovery_rpc_run_create(text, text, integer, jsonb) is
  'Discovery RPC (Phase 1D candidate): create a discovery.runs row with status=running and zero counters; returns the new run id.';

revoke all on function public.discovery_rpc_run_create(text, text, integer, jsonb) from public, anon, authenticated;
grant execute on function public.discovery_rpc_run_create(text, text, integer, jsonb) to service_role;

-- -----------------------------------------------------------------------------
-- 5. discovery.run_update — обновление строки runs (updateRun в radar.mjs)
--    NULL-параметры счётчиков/статуса/чекпоинта/error_summary означают
--    "оставить как есть".
--    p_finalize=true выставляет finished_at=now(); при этом p_status обязателен
--    и должен быть финальным (completed/partial/failed/interrupted).
--    Непустой p_error_summary приводится к left(...,1000); пустая строка '' —
--    допустимое явное значение (очищает error_summary).
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_run_update(
  p_run_id uuid,
  p_status text default null,
  p_requests_used integer default null,
  p_records_seen integer default null,
  p_works_created integer default null,
  p_duplicates_skipped integer default null,
  p_rate_limited integer default null,
  p_checkpoint jsonb default null,
  p_error_summary text default null,
  p_finalize boolean default false
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_now timestamptz := pg_catalog.now();
  v_rows integer;
begin
  perform public.discovery_rpc_assert_caller();

  if p_run_id is null then
    raise exception 'discovery_rpc_run_update: p_run_id is required' using errcode = '22023';
  end if;
  if p_status is not null
     and p_status not in ('running', 'completed', 'partial', 'failed', 'interrupted') then
    raise exception 'discovery_rpc_run_update: invalid status' using errcode = '22023';
  end if;
  if coalesce(p_finalize, false) then
    if p_status is null or p_status not in ('completed', 'partial', 'failed', 'interrupted') then
      raise exception 'discovery_rpc_run_update: finalize requires a final status' using errcode = '22023';
    end if;
  end if;
  if (p_requests_used is not null and (p_requests_used < 0 or p_requests_used > 100000000))
     or (p_records_seen is not null and (p_records_seen < 0 or p_records_seen > 100000000))
     or (p_works_created is not null and (p_works_created < 0 or p_works_created > 100000000))
     or (p_duplicates_skipped is not null and (p_duplicates_skipped < 0 or p_duplicates_skipped > 100000000))
     or (p_rate_limited is not null and (p_rate_limited < 0 or p_rate_limited > 100000000)) then
    raise exception 'discovery_rpc_run_update: counters must be within 0..100000000' using errcode = '22023';
  end if;
  if p_checkpoint is not null then
    if pg_catalog.jsonb_typeof(p_checkpoint) is distinct from 'object' then
      raise exception 'discovery_rpc_run_update: p_checkpoint must be a JSON object' using errcode = '22023';
    end if;
    if pg_catalog.pg_column_size(p_checkpoint) > 16384 then
      raise exception 'discovery_rpc_run_update: p_checkpoint is too large (max 16384 bytes)' using errcode = '22023';
    end if;
  end if;

  update discovery.runs as r
     set status = coalesce(p_status, r.status),
         finished_at = case when coalesce(p_finalize, false) then v_now else r.finished_at end,
         requests_used = coalesce(p_requests_used, r.requests_used),
         records_seen = coalesce(p_records_seen, r.records_seen),
         works_created = coalesce(p_works_created, r.works_created),
         duplicates_skipped = coalesce(p_duplicates_skipped, r.duplicates_skipped),
         rate_limited = coalesce(p_rate_limited, r.rate_limited),
         checkpoint = coalesce(p_checkpoint, r.checkpoint),
         error_summary = coalesce(pg_catalog.left(p_error_summary, 1000), r.error_summary)
   where r.id = p_run_id;

  get diagnostics v_rows = row_count;
  if v_rows <> 1 then
    raise exception 'discovery_rpc_run_update: run not found' using errcode = 'P0002';
  end if;
  return v_rows;
end;
$fn$;

comment on function public.discovery_rpc_run_update(uuid, text, integer, integer, integer, integer, integer, jsonb, text, boolean) is
  'Discovery RPC (Phase 1D candidate, rev. 1E): update counters/status/checkpoint/error_summary of a discovery.runs row; NULL leaves a field unchanged; finalize sets finished_at=now().';

revoke all on function public.discovery_rpc_run_update(uuid, text, integer, integer, integer, integer, integer, jsonb, text, boolean) from public, anon, authenticated;
grant execute on function public.discovery_rpc_run_update(uuid, text, integer, integer, integer, integer, integer, jsonb, text, boolean) to service_role;

-- -----------------------------------------------------------------------------
-- 6. discovery.works_find — поиск существующих works по canonical_key
-- -----------------------------------------------------------------------------

drop function if exists public.discovery_rpc_works_find(text[]);

create or replace function public.discovery_rpc_works_find(p_canonical_keys text[])
returns table (
  id uuid,
  canonical_key text,
  media_type text,
  title_primary text,
  title_original text,
  title_ru text,
  title_en text,
  source_key text,
  source_url text,
  metadata jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_count integer;
begin
  perform public.discovery_rpc_assert_caller();
  if p_canonical_keys is null then
    raise exception 'discovery_rpc_works_find: p_canonical_keys is required' using errcode = '22023';
  end if;
  v_count := pg_catalog.cardinality(p_canonical_keys);
  if v_count < 1 or v_count > 200 then
    raise exception 'discovery_rpc_works_find: key count must be 1..200 (got %)', v_count using errcode = '22023';
  end if;
  if exists (
    select 1
      from pg_catalog.unnest(p_canonical_keys) as t(k)
     where t.k is null or pg_catalog.char_length(t.k) < 3 or pg_catalog.char_length(t.k) > 400
  ) then
    raise exception 'discovery_rpc_works_find: every canonical_key must be 3..400 characters' using errcode = '22023';
  end if;

  return query
    select w.id, w.canonical_key, w.media_type, w.title_primary, w.title_original,
           w.title_ru, w.title_en, w.source_key, w.source_url, w.metadata
      from discovery.works as w
     where w.canonical_key = any(p_canonical_keys);
end;
$fn$;

comment on function public.discovery_rpc_works_find(text[]) is
  'Discovery RPC (Phase 1D candidate, extended in W4): look up discovery.works rows by canonical_key list (1..200 keys); returns id, canonical_key and the columns needed for cross-source merge decisions.';

revoke all on function public.discovery_rpc_works_find(text[]) from public, anon, authenticated;
grant execute on function public.discovery_rpc_works_find(text[]) to service_role;

-- -----------------------------------------------------------------------------
-- 7. discovery.works_create — пакетная вставка кандидатов works
--    Принимает только поля, которые реально пишет radar.mjs (toWorkRow):
--    canonical_key, media_type, part_kind='main', title_primary,
--    title_original, title_ru, title_en, release_status='unknown',
--    metadata_status='needs_review', publication_review_status='pending_review',
--    source_key(=p_source_key), source_url, confidence (0..1), metadata (object).
--    franchise_id/part_order/part_label/last_verified_at не принимаются.
--    Конфликт canonical_key не подавляется: unique_violation откатывает весь
--    вызов (как и ошибка insert в radar.mjs).
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_works_create(p_source_key text, p_works jsonb)
returns table (
  id uuid,
  canonical_key text
)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_item jsonb;
  v_idx integer := 0;
  v_count integer;
  v_new_id uuid;
  v_new_key text;
  v_canonical_key text;
  v_media_type text;
  v_part_kind text := 'main';
  v_release_status text := 'unknown';
  v_title_primary text;
  v_title_original text;
  v_title_ru text;
  v_title_en text;
  v_row_source_key text;
  v_source_url text;
  v_confidence numeric;
  v_metadata jsonb;
  v_has_unknown boolean;
begin
  perform public.discovery_rpc_assert_caller();
  perform public.discovery_rpc_assert_source_approved(p_source_key);

  if p_works is null or pg_catalog.jsonb_typeof(p_works) is distinct from 'array' then
    raise exception 'discovery_rpc_works_create: p_works must be a JSON array' using errcode = '22023';
  end if;
  v_count := pg_catalog.jsonb_array_length(p_works);
  if v_count < 1 or v_count > 100 then
    raise exception 'discovery_rpc_works_create: batch size must be 1..100 (got %)', v_count using errcode = '22023';
  end if;

  for v_item in select e.js from pg_catalog.jsonb_array_elements(p_works) as e(js) loop
    v_idx := v_idx + 1;
    if pg_catalog.jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'discovery_rpc_works_create: item % must be a JSON object', v_idx using errcode = '22023';
    end if;

    select exists (
      select 1
        from pg_catalog.jsonb_object_keys(v_item) as t(k)
       where t.k not in (
         'canonical_key', 'media_type', 'part_kind', 'title_primary', 'title_original',
         'title_ru', 'title_en', 'release_status', 'metadata_status',
         'publication_review_status', 'source_key', 'source_url', 'confidence', 'metadata'
       )
    ) into v_has_unknown;
    if v_has_unknown then
      raise exception 'discovery_rpc_works_create: item % contains unsupported field(s)', v_idx using errcode = '22023';
    end if;

    -- canonical_key: строка 3..400, безопасный алфавит (например wikidata:Q42)
    if pg_catalog.jsonb_typeof(v_item -> 'canonical_key') is distinct from 'string' then
      raise exception 'discovery_rpc_works_create: item % canonical_key must be a string', v_idx using errcode = '22023';
    end if;
    v_canonical_key := v_item ->> 'canonical_key';
    if pg_catalog.char_length(v_canonical_key) < 3
       or pg_catalog.char_length(v_canonical_key) > 400
       or v_canonical_key !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]*$' then
      raise exception 'discovery_rpc_works_create: item % has invalid canonical_key', v_idx using errcode = '22023';
    end if;

    -- media_type: обязательный, из CHECK-списка works_media_type_check
    if pg_catalog.jsonb_typeof(v_item -> 'media_type') is distinct from 'string' then
      raise exception 'discovery_rpc_works_create: item % media_type must be a string', v_idx using errcode = '22023';
    end if;
    v_media_type := v_item ->> 'media_type';
    if v_media_type not in (
      'anime', 'manga', 'manhwa', 'manhua', 'webtoon', 'comic', 'novel', 'light_novel', 'web_novel', 'other'
    ) then
      raise exception 'discovery_rpc_works_create: item % has invalid media_type', v_idx using errcode = '22023';
    end if;

    -- part_kind: W4 allows the full discovery.works part_kind vocabulary (default 'main'),
    -- so anime films/OVA/ONA/specials keep their format instead of all becoming 'main'.
    if (v_item ? 'part_kind') and pg_catalog.jsonb_typeof(v_item -> 'part_kind') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'part_kind') is distinct from 'string' then
        raise exception 'discovery_rpc_works_create: item % part_kind must be a string', v_idx using errcode = '22023';
      end if;
      v_part_kind := v_item ->> 'part_kind';
      if v_part_kind not in (
        'main', 'season', 'film', 'ova', 'ona', 'special', 'sequel', 'prequel', 'spin_off',
        'side_story', 'manga_series', 'manhwa_series', 'manhua_series', 'webtoon_series',
        'novel_series', 'light_novel_series', 'volume', 'other'
      ) then
        raise exception 'discovery_rpc_works_create: item % has invalid part_kind', v_idx using errcode = '22023';
      end if;
    else
      v_part_kind := 'main';
    end if;

    -- title_primary: обязательный, btrim 1..500 и общая длина <= 500
    if pg_catalog.jsonb_typeof(v_item -> 'title_primary') is distinct from 'string' then
      raise exception 'discovery_rpc_works_create: item % title_primary must be a string', v_idx using errcode = '22023';
    end if;
    v_title_primary := v_item ->> 'title_primary';
    if pg_catalog.char_length(pg_catalog.btrim(v_title_primary)) < 1
       or pg_catalog.char_length(pg_catalog.btrim(v_title_primary)) > 500
       or pg_catalog.char_length(v_title_primary) > 500 then
      raise exception 'discovery_rpc_works_create: item % has invalid title_primary', v_idx using errcode = '22023';
    end if;

    -- title_original / title_ru / title_en: необязательные строки <= 500
    if (v_item ? 'title_original') and pg_catalog.jsonb_typeof(v_item -> 'title_original') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'title_original') is distinct from 'string' then
        raise exception 'discovery_rpc_works_create: item % title_original must be a string', v_idx using errcode = '22023';
      end if;
      v_title_original := v_item ->> 'title_original';
      if pg_catalog.char_length(v_title_original) > 500 then
        raise exception 'discovery_rpc_works_create: item % title_original is too long', v_idx using errcode = '22023';
      end if;
    else
      v_title_original := null;
    end if;

    if (v_item ? 'title_ru') and pg_catalog.jsonb_typeof(v_item -> 'title_ru') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'title_ru') is distinct from 'string' then
        raise exception 'discovery_rpc_works_create: item % title_ru must be a string', v_idx using errcode = '22023';
      end if;
      v_title_ru := v_item ->> 'title_ru';
      if pg_catalog.char_length(v_title_ru) > 500 then
        raise exception 'discovery_rpc_works_create: item % title_ru is too long', v_idx using errcode = '22023';
      end if;
    else
      v_title_ru := null;
    end if;

    if (v_item ? 'title_en') and pg_catalog.jsonb_typeof(v_item -> 'title_en') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'title_en') is distinct from 'string' then
        raise exception 'discovery_rpc_works_create: item % title_en must be a string', v_idx using errcode = '22023';
      end if;
      v_title_en := v_item ->> 'title_en';
      if pg_catalog.char_length(v_title_en) > 500 then
        raise exception 'discovery_rpc_works_create: item % title_en is too long', v_idx using errcode = '22023';
      end if;
    else
      v_title_en := null;
    end if;

    -- release_status: W4 allows the full discovery.works release_status vocabulary (default 'unknown').
    if (v_item ? 'release_status') and pg_catalog.jsonb_typeof(v_item -> 'release_status') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'release_status') is distinct from 'string' then
        raise exception 'discovery_rpc_works_create: item % release_status must be a string', v_idx using errcode = '22023';
      end if;
      v_release_status := v_item ->> 'release_status';
      if v_release_status not in ('announced', 'releasing', 'completed', 'hiatus', 'cancelled', 'unknown') then
        raise exception 'discovery_rpc_works_create: item % has invalid release_status', v_idx using errcode = '22023';
      end if;
    else
      v_release_status := 'unknown';
    end if;

    -- metadata_status: radar.mjs пишет 'needs_review'; разрешаем только безопасное подмножество
    if (v_item ? 'metadata_status') and pg_catalog.jsonb_typeof(v_item -> 'metadata_status') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'metadata_status') is distinct from 'string'
         or (v_item ->> 'metadata_status') not in ('pending', 'needs_review') then
        raise exception 'discovery_rpc_works_create: item % metadata_status must be ''pending'' or ''needs_review''', v_idx using errcode = '22023';
      end if;
    end if;

    -- publication_review_status: только 'pending_review' (RPC не публикует work)
    if (v_item ? 'publication_review_status') and pg_catalog.jsonb_typeof(v_item -> 'publication_review_status') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'publication_review_status') is distinct from 'string'
         or (v_item ->> 'publication_review_status') is distinct from 'pending_review' then
        raise exception 'discovery_rpc_works_create: item % publication_review_status must be ''pending_review''', v_idx using errcode = '22023';
      end if;
    end if;

    -- source_key: обязателен и должен совпадать с p_source_key
    if pg_catalog.jsonb_typeof(v_item -> 'source_key') is distinct from 'string' then
      raise exception 'discovery_rpc_works_create: item % source_key must be a string', v_idx using errcode = '22023';
    end if;
    v_row_source_key := v_item ->> 'source_key';
    if v_row_source_key is distinct from p_source_key then
      raise exception 'discovery_rpc_works_create: item % source_key must equal p_source_key', v_idx using errcode = '22023';
    end if;

    -- source_url: необязательный http(s) URL <= 2048
    if (v_item ? 'source_url') and pg_catalog.jsonb_typeof(v_item -> 'source_url') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'source_url') is distinct from 'string' then
        raise exception 'discovery_rpc_works_create: item % source_url must be a string', v_idx using errcode = '22023';
      end if;
      v_source_url := v_item ->> 'source_url';
      if pg_catalog.char_length(v_source_url) > 2048 or v_source_url !~ '^https?://' then
        raise exception 'discovery_rpc_works_create: item % has invalid source_url', v_idx using errcode = '22023';
      end if;
    else
      v_source_url := null;
    end if;

    -- confidence: необязательное число 0..1
    if (v_item ? 'confidence') and pg_catalog.jsonb_typeof(v_item -> 'confidence') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'confidence') is distinct from 'number' then
        raise exception 'discovery_rpc_works_create: item % confidence must be a number', v_idx using errcode = '22023';
      end if;
      v_confidence := (v_item ->> 'confidence')::numeric;
      if v_confidence < 0 or v_confidence > 1 then
        raise exception 'discovery_rpc_works_create: item % confidence must be within 0..1', v_idx using errcode = '22023';
      end if;
    else
      v_confidence := null;
    end if;

    -- metadata: необязательный JSON-объект <= 16384 байт
    if (v_item ? 'metadata') and pg_catalog.jsonb_typeof(v_item -> 'metadata') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'metadata') is distinct from 'object' then
        raise exception 'discovery_rpc_works_create: item % metadata must be a JSON object', v_idx using errcode = '22023';
      end if;
      v_metadata := v_item -> 'metadata';
      if pg_catalog.pg_column_size(v_metadata) > 16384 then
        raise exception 'discovery_rpc_works_create: item % metadata is too large (max 16384 bytes)', v_idx using errcode = '22023';
      end if;
    else
      v_metadata := '{}'::pg_catalog.jsonb;
    end if;

    insert into discovery.works as w (
      canonical_key, media_type, part_kind, title_primary, title_original, title_ru, title_en,
      release_status, metadata_status, publication_review_status, source_key, source_url,
      confidence, metadata
    ) values (
      v_canonical_key, v_media_type, v_part_kind, v_title_primary, v_title_original, v_title_ru, v_title_en,
      v_release_status, 'needs_review', 'pending_review', p_source_key, v_source_url,
      v_confidence, v_metadata
    )
    returning w.id, w.canonical_key into v_new_id, v_new_key;

    id := v_new_id;
    canonical_key := v_new_key;
    return next;
  end loop;
end;
$fn$;

comment on function public.discovery_rpc_works_create(text, jsonb) is
  'Discovery RPC (Phase 1D candidate): insert 1..100 candidate works for an approved source; only radar.mjs fields and safe statuses are accepted; returns inserted id/canonical_key.';

revoke all on function public.discovery_rpc_works_create(text, jsonb) from public, anon, authenticated;
grant execute on function public.discovery_rpc_works_create(text, jsonb) to service_role;

-- -----------------------------------------------------------------------------
-- 8. discovery.works_touch — обновление last_seen_at/updated_at у существующих works
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_works_touch(
  p_work_ids uuid[],
  p_observed_at timestamp with time zone
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_now timestamptz := pg_catalog.now();
  v_count integer;
  v_rows integer;
begin
  perform public.discovery_rpc_assert_caller();

  if p_work_ids is null then
    raise exception 'discovery_rpc_works_touch: p_work_ids is required' using errcode = '22023';
  end if;
  v_count := pg_catalog.cardinality(p_work_ids);
  if v_count < 1 or v_count > 200 then
    raise exception 'discovery_rpc_works_touch: id count must be 1..200 (got %)', v_count using errcode = '22023';
  end if;
  if exists (
    select 1 from pg_catalog.unnest(p_work_ids) as t(id) where t.id is null
  ) then
    raise exception 'discovery_rpc_works_touch: null id in array' using errcode = '22023';
  end if;
  if p_observed_at is null
     or p_observed_at < v_now - interval '24 hours'
     or p_observed_at > v_now + interval '5 minutes' then
    raise exception 'discovery_rpc_works_touch: p_observed_at is out of the allowed window' using errcode = '22023';
  end if;

  update discovery.works as w
     set last_seen_at = p_observed_at,
         updated_at = p_observed_at
   where w.id = any(p_work_ids);

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$fn$;

comment on function public.discovery_rpc_works_touch(uuid[], timestamp with time zone) is
  'Discovery RPC (Phase 1D candidate): refresh last_seen_at/updated_at for up to 200 existing discovery.works rows; returns updated row count.';

revoke all on function public.discovery_rpc_works_touch(uuid[], timestamp with time zone) from public, anon, authenticated;
grant execute on function public.discovery_rpc_works_touch(uuid[], timestamp with time zone) to service_role;

-- -----------------------------------------------------------------------------
-- 8b. discovery.works_resolve — поиск существующих works по внешним ID
--     (metadata.external_ids), подтверждённым источниками. Используется
--     cross-source dedup ДО staging upsert. Возвращает те же колонки, что и
--     works_find, максимум 200 строк.
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_works_resolve(p_identities jsonb)
returns table (
  id uuid,
  canonical_key text,
  media_type text,
  title_primary text,
  title_original text,
  title_ru text,
  title_en text,
  source_key text,
  source_url text,
  metadata jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_count integer;
begin
  perform public.discovery_rpc_assert_caller();
  if p_identities is null or pg_catalog.jsonb_typeof(p_identities) <> 'array' then
    raise exception 'discovery_rpc_works_resolve: p_identities must be a JSON array' using errcode = '22023';
  end if;
  v_count := pg_catalog.jsonb_array_length(p_identities);
  if v_count < 1 or v_count > 400 then
    raise exception 'discovery_rpc_works_resolve: identity count must be 1..400 (got %)', v_count using errcode = '22023';
  end if;
  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(p_identities) as e(item)
     where pg_catalog.jsonb_typeof(e.item) <> 'object'
        or coalesce(e.item ->> 'type', '') !~ '^[a-z][a-z0-9_]{1,31}$'
        or coalesce(e.item ->> 'value', '') !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$'
  ) then
    raise exception 'discovery_rpc_works_resolve: every identity must be {"type","value"} with a valid type and value' using errcode = '22023';
  end if;

  return query
    select distinct on (w.id)
           w.id, w.canonical_key, w.media_type, w.title_primary, w.title_original,
           w.title_ru, w.title_en, w.source_key, w.source_url, w.metadata
      from discovery.works as w
     where exists (
       select 1
         from pg_catalog.jsonb_array_elements(p_identities) as e(item)
        where (w.metadata -> 'external_ids' ->> (e.item ->> 'type')) = (e.item ->> 'value')
     )
     order by w.id
     limit 200;
end;
$fn$;

comment on function public.discovery_rpc_works_resolve(jsonb) is
  'Discovery RPC (W4): resolve existing discovery.works rows by verified source-scoped external IDs in metadata.external_ids (1..400 identities, up to 200 rows).';

revoke all on function public.discovery_rpc_works_resolve(jsonb) from public, anon, authenticated;
grant execute on function public.discovery_rpc_works_resolve(jsonb) to service_role;

-- -----------------------------------------------------------------------------
-- 8c. discovery.works_merge — идемпотентное применение merged-патча
--     (mergeCandidateWithWork) к существующему work. Меняет только titles,
--     metadata и метки last_seen_at/updated_at. Никакие source/rights/review
--     статусы не меняются.
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_works_merge(p_work_id uuid, p_patch jsonb)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_rows integer;
  v_title_primary text;
  v_meta jsonb;
begin
  perform public.discovery_rpc_assert_caller();
  if p_work_id is null then
    raise exception 'discovery_rpc_works_merge: p_work_id is required' using errcode = '22023';
  end if;
  if p_patch is null or pg_catalog.jsonb_typeof(p_patch) <> 'object' then
    raise exception 'discovery_rpc_works_merge: p_patch must be a JSON object' using errcode = '22023';
  end if;
  if exists (
    select 1
      from pg_catalog.jsonb_object_keys(p_patch) as k(key)
     where k.key not in ('title_primary', 'title_original', 'title_ru', 'title_en', 'metadata')
  ) then
    raise exception 'discovery_rpc_works_merge: unsupported patch field' using errcode = '22023';
  end if;
  if p_patch ? 'metadata' then
    v_meta := p_patch -> 'metadata';
    if pg_catalog.jsonb_typeof(v_meta) <> 'object' or pg_catalog.pg_column_size(v_meta) > 65536 then
      raise exception 'discovery_rpc_works_merge: metadata must be a JSON object up to 64 KiB' using errcode = '22023';
    end if;
  end if;
  if p_patch ? 'title_primary' then
    v_title_primary := p_patch ->> 'title_primary';
    if v_title_primary is null
       or pg_catalog.char_length(pg_catalog.btrim(v_title_primary)) < 1
       or pg_catalog.char_length(pg_catalog.btrim(v_title_primary)) > 500 then
      raise exception 'discovery_rpc_works_merge: title_primary must be 1..500 characters' using errcode = '22023';
    end if;
  end if;
  if (p_patch ? 'title_ru' and pg_catalog.char_length(coalesce(p_patch ->> 'title_ru', '')) > 500)
     or (p_patch ? 'title_en' and pg_catalog.char_length(coalesce(p_patch ->> 'title_en', '')) > 500)
     or (p_patch ? 'title_original' and pg_catalog.char_length(coalesce(p_patch ->> 'title_original', '')) > 500) then
    raise exception 'discovery_rpc_works_merge: title fields must be at most 500 characters' using errcode = '22023';
  end if;

  update discovery.works as w
     set title_primary = coalesce(v_title_primary, w.title_primary),
         title_original = case when p_patch ? 'title_original' then nullif(p_patch ->> 'title_original', '') else w.title_original end,
         title_ru = case when p_patch ? 'title_ru' then nullif(p_patch ->> 'title_ru', '') else w.title_ru end,
         title_en = case when p_patch ? 'title_en' then nullif(p_patch ->> 'title_en', '') else w.title_en end,
         metadata = case when v_meta is not null then v_meta else w.metadata end,
         last_seen_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
   where w.id = p_work_id;

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$fn$;

comment on function public.discovery_rpc_works_merge(uuid, jsonb) is
  'Discovery RPC (W4): apply an idempotent merged metadata/title patch (mergeCandidateWithWork) to one existing discovery.works row; returns updated row count (0 or 1).';

revoke all on function public.discovery_rpc_works_merge(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.discovery_rpc_works_merge(uuid, jsonb) to service_role;

-- -----------------------------------------------------------------------------
-- 9. discovery.observations_find — поиск уже записанных payload_hash
--    Только для зарегистрированного и одобренного metadata-only источника
--    (assert_source_approved): чужие/неодобренные observations не читаются.
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_observations_find(
  p_source_key text,
  p_hashes text[]
)
returns table (payload_hash text)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_count integer;
begin
  perform public.discovery_rpc_assert_caller();
  if p_source_key is null or p_source_key !~ '^[a-z0-9][a-z0-9_-]{1,63}$' then
    raise exception 'discovery_rpc_observations_find: invalid source key' using errcode = '22023';
  end if;
  perform public.discovery_rpc_assert_source_approved(p_source_key);
  if p_hashes is null then
    raise exception 'discovery_rpc_observations_find: p_hashes is required' using errcode = '22023';
  end if;
  v_count := pg_catalog.cardinality(p_hashes);
  if v_count < 1 or v_count > 200 then
    raise exception 'discovery_rpc_observations_find: hash count must be 1..200 (got %)', v_count using errcode = '22023';
  end if;
  if exists (
    select 1
      from pg_catalog.unnest(p_hashes) as t(h)
     where t.h is null or t.h !~ '^[0-9a-f]{64}$'
  ) then
    raise exception 'discovery_rpc_observations_find: every hash must be 64 lowercase hex characters' using errcode = '22023';
  end if;

  return query
    select o.payload_hash
      from discovery.observations as o
     where o.source_key = p_source_key
       and o.payload_hash = any(p_hashes);
end;
$fn$;

comment on function public.discovery_rpc_observations_find(text, text[]) is
  'Discovery RPC (Phase 1D candidate, rev. 1E.1): return already stored payload_hash values for an approved metadata-only source (1..200 sha256 hex hashes; assert_source_approved applied).';

revoke all on function public.discovery_rpc_observations_find(text, text[]) from public, anon, authenticated;
grant execute on function public.discovery_rpc_observations_find(text, text[]) to service_role;

-- -----------------------------------------------------------------------------
-- 10. discovery.observations_create — пакетная вставка observations
--     Принимает только поля toObservation(): entity_type='work', entity_id,
--     source_key(=p_source_key), source_item_key (QID), source_url,
--     payload_hash (sha256 hex), observed_payload (object <= 32768 байт),
--     observed_at. Проверяет, что entity_id существует в discovery.works.
--     Дубликат по unique-ограничению
--     observations_entity_type_source_key_source_item_key_payload_key
--     пропускается (ON CONFLICT ... DO NOTHING); возвращает число вставленных.
-- -----------------------------------------------------------------------------

create or replace function public.discovery_rpc_observations_create(
  p_source_key text,
  p_observations jsonb
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_item jsonb;
  v_idx integer := 0;
  v_count integer;
  v_has_unknown boolean;
  v_entity_id uuid;
  v_row_source_key text;
  v_source_item_key text;
  v_source_url text;
  v_payload_hash text;
  v_payload jsonb;
  v_observed_at timestamptz;
  v_now timestamptz := pg_catalog.now();
  v_affected integer := 0;
  v_inserted integer := 0;
begin
  perform public.discovery_rpc_assert_caller();
  perform public.discovery_rpc_assert_source_approved(p_source_key);

  if p_observations is null or pg_catalog.jsonb_typeof(p_observations) is distinct from 'array' then
    raise exception 'discovery_rpc_observations_create: p_observations must be a JSON array' using errcode = '22023';
  end if;
  v_count := pg_catalog.jsonb_array_length(p_observations);
  if v_count < 1 or v_count > 100 then
    raise exception 'discovery_rpc_observations_create: batch size must be 1..100 (got %)', v_count using errcode = '22023';
  end if;

  for v_item in select e.js from pg_catalog.jsonb_array_elements(p_observations) as e(js) loop
    v_idx := v_idx + 1;
    if pg_catalog.jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'discovery_rpc_observations_create: item % must be a JSON object', v_idx using errcode = '22023';
    end if;

    select exists (
      select 1
        from pg_catalog.jsonb_object_keys(v_item) as t(k)
       where t.k not in (
         'entity_type', 'entity_id', 'source_key', 'source_item_key',
         'source_url', 'payload_hash', 'observed_payload', 'observed_at'
       )
    ) into v_has_unknown;
    if v_has_unknown then
      raise exception 'discovery_rpc_observations_create: item % contains unsupported field(s)', v_idx using errcode = '22023';
    end if;

    -- entity_type: radar.mjs пишет только 'work'
    if pg_catalog.jsonb_typeof(v_item -> 'entity_type') is distinct from 'string'
       or (v_item ->> 'entity_type') is distinct from 'work' then
      raise exception 'discovery_rpc_observations_create: item % entity_type must be ''work''', v_idx using errcode = '22023';
    end if;

    -- entity_id: uuid существующей записи discovery.works
    if pg_catalog.jsonb_typeof(v_item -> 'entity_id') is distinct from 'string'
       or (v_item ->> 'entity_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'discovery_rpc_observations_create: item % entity_id must be a UUID', v_idx using errcode = '22023';
    end if;
    v_entity_id := (v_item ->> 'entity_id')::pg_catalog.uuid;
    if not exists (select 1 from discovery.works as w where w.id = v_entity_id) then
      raise exception 'discovery_rpc_observations_create: item % references a missing work', v_idx using errcode = '22023';
    end if;

    -- source_key: обязателен и равен p_source_key
    if pg_catalog.jsonb_typeof(v_item -> 'source_key') is distinct from 'string' then
      raise exception 'discovery_rpc_observations_create: item % source_key must be a string', v_idx using errcode = '22023';
    end if;
    v_row_source_key := v_item ->> 'source_key';
    if v_row_source_key is distinct from p_source_key then
      raise exception 'discovery_rpc_observations_create: item % source_key must equal p_source_key', v_idx using errcode = '22023';
    end if;

    -- source_item_key: Wikidata keeps the strict QID form; other approved sources
    -- (e.g. AniList numeric media IDs) use a bounded source-scoped identifier.
    if pg_catalog.jsonb_typeof(v_item -> 'source_item_key') is distinct from 'string' then
      raise exception 'discovery_rpc_observations_create: item % source_item_key must be a string', v_idx using errcode = '22023';
    end if;
    v_source_item_key := v_item ->> 'source_item_key';
    if p_source_key = 'wikidata' then
      if v_source_item_key !~ '^Q[1-9][0-9]{0,19}$' then
        raise exception 'discovery_rpc_observations_create: item % has invalid source_item_key', v_idx using errcode = '22023';
      end if;
    else
      if pg_catalog.char_length(v_source_item_key) < 1
         or pg_catalog.char_length(v_source_item_key) > 200
         or v_source_item_key !~ '^[A-Za-z0-9][A-Za-z0-9_.:-]*$' then
        raise exception 'discovery_rpc_observations_create: item % has invalid source_item_key', v_idx using errcode = '22023';
      end if;
    end if;

    -- source_url: необязательный http(s) URL <= 2048
    if (v_item ? 'source_url') and pg_catalog.jsonb_typeof(v_item -> 'source_url') is distinct from 'null' then
      if pg_catalog.jsonb_typeof(v_item -> 'source_url') is distinct from 'string' then
        raise exception 'discovery_rpc_observations_create: item % source_url must be a string', v_idx using errcode = '22023';
      end if;
      v_source_url := v_item ->> 'source_url';
      if pg_catalog.char_length(v_source_url) > 2048 or v_source_url !~ '^https?://' then
        raise exception 'discovery_rpc_observations_create: item % has invalid source_url', v_idx using errcode = '22023';
      end if;
    else
      v_source_url := null;
    end if;

    -- payload_hash: sha256 в hex (64 символа)
    if pg_catalog.jsonb_typeof(v_item -> 'payload_hash') is distinct from 'string'
       or (v_item ->> 'payload_hash') !~ '^[0-9a-f]{64}$' then
      raise exception 'discovery_rpc_observations_create: item % payload_hash must be 64 lowercase hex characters', v_idx using errcode = '22023';
    end if;
    v_payload_hash := v_item ->> 'payload_hash';

    -- observed_payload: JSON-объект <= 32768 байт (как CHECK в discovery.observations)
    if pg_catalog.jsonb_typeof(v_item -> 'observed_payload') is distinct from 'object' then
      raise exception 'discovery_rpc_observations_create: item % observed_payload must be a JSON object', v_idx using errcode = '22023';
    end if;
    v_payload := v_item -> 'observed_payload';
    if pg_catalog.pg_column_size(v_payload) > 32768 then
      raise exception 'discovery_rpc_observations_create: item % observed_payload is too large (max 32768 bytes)', v_idx using errcode = '22023';
    end if;

    -- observed_at: timestamptz в окне now()-24h .. now()+5min
    if pg_catalog.jsonb_typeof(v_item -> 'observed_at') is distinct from 'string' then
      raise exception 'discovery_rpc_observations_create: item % observed_at must be an ISO-8601 string', v_idx using errcode = '22023';
    end if;
    begin
      v_observed_at := (v_item ->> 'observed_at')::pg_catalog.timestamptz;
    exception when others then
      raise exception 'discovery_rpc_observations_create: item % observed_at is not a valid timestamp', v_idx using errcode = '22023';
    end;
    if v_observed_at is null
       or v_observed_at < v_now - interval '24 hours'
       or v_observed_at > v_now + interval '5 minutes' then
      raise exception 'discovery_rpc_observations_create: item % observed_at is out of the allowed window', v_idx using errcode = '22023';
    end if;

    insert into discovery.observations as o (
      entity_type, entity_id, source_key, source_item_key, source_url,
      payload_hash, observed_payload, observed_at
    ) values (
      'work', v_entity_id, p_source_key, v_source_item_key, v_source_url,
      v_payload_hash, v_payload, v_observed_at
    )
    on conflict on constraint observations_entity_type_source_key_source_item_key_payload_key do nothing;

    get diagnostics v_affected = row_count;
    v_inserted := v_inserted + v_affected;
  end loop;

  return v_inserted;
end;
$fn$;

comment on function public.discovery_rpc_observations_create(text, jsonb) is
  'Discovery RPC (Phase 1D candidate): insert 1..100 work observations for an approved source; verifies the referenced work exists; skips duplicate (entity_type, source_key, source_item_key, payload_hash); returns inserted row count.';

revoke all on function public.discovery_rpc_observations_create(text, jsonb) from public, anon, authenticated;
grant execute on function public.discovery_rpc_observations_create(text, jsonb) to service_role;

commit;

-- =============================================================================
-- ROLLBACK (выполнять отдельным действием владельца, в транзакции)
-- =============================================================================
-- begin;
-- drop function if exists public.discovery_rpc_observations_create(text, jsonb);
-- drop function if exists public.discovery_rpc_observations_find(text, text[]);
-- drop function if exists public.discovery_rpc_works_touch(uuid[], timestamp with time zone);
-- drop function if exists public.discovery_rpc_works_create(text, jsonb);
-- drop function if exists public.discovery_rpc_works_find(text[]);
-- drop function if exists public.discovery_rpc_run_update(uuid, text, integer, integer, integer, integer, integer, jsonb, text, boolean);
-- drop function if exists public.discovery_rpc_run_create(text, text, integer, jsonb);
-- drop function if exists public.discovery_rpc_search_state_save(text, uuid, jsonb, text, integer, text, text);
-- drop function if exists public.discovery_rpc_search_state_get(text);
-- drop function if exists public.discovery_rpc_source_get(text);
-- drop function if exists public.discovery_rpc_assert_source_approved(text);
-- drop function if exists public.discovery_rpc_assert_caller();
-- commit;
--
-- Откат не затрагивает таблицы, гранты и RLS-политики discovery.*: миграция
-- не меняет ни одного объекта схемы discovery и ни одного гранта на таблицы.
--
-- =============================================================================
-- ПРОВЕРКА ПОСЛЕ ПРИМЕНЕНИЯ (на staging, только владельцем; не в Phase 1D)
-- =============================================================================
-- 1) Функции созданы и принадлежат владельцу (postgres):
--    select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig
--      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--     where n.nspname = 'public' and p.proname like 'discovery\_rpc\_%'
--     order by p.proname;
--    Ожидается: owner = postgres, prosecdef = true у 10 RPC (helpers — false),
--    proconfig = {search_path=""}.
-- 2) EXECUTE только у service_role (и владельца); у anon/authenticated/PUBLIC — нет:
--    select p.proname,
--           has_function_privilege('anon', p.oid, 'EXECUTE') as anon_exec,
--           has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_exec,
--           has_function_privilege('service_role', p.oid, 'EXECUTE') as service_exec
--      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
--     where n.nspname = 'public' and p.proname like 'discovery\_rpc\_%'
--     order by p.proname;
--    Ожидается: anon_exec=false, auth_exec=false; service_exec=true у 10 RPC
--    и false у discovery_rpc_assert_caller / discovery_rpc_assert_source_approved.
-- 3) RLS/гранты discovery.* не изменились (сверить с q5_acl.json / audit_policies.json).
-- 4) Позитивная проверка: вызвать discovery_rpc_source_get('wikidata') с
--    service_role-ключом staging — ожидается 1 строка (approved, metadata_allowed=true,
--    direct_api_allowed=true, language_availability_allowed=false).
-- 5) Негативная проверка: тот же вызов с anon-ключом staging — ожидается отказ
--    (permission denied / 401/403), без возврата данных.
-- 6) Негативная проверка: discovery_rpc_assert_caller() с service_role-ключом —
--    ожидается отказ (EXECUTE не выдан).
-- 7) Проверить, что discovery НЕ добавлена в exposed schemas (PGRST106 сохраняется
--    для прямых запросов к discovery.*).
-- =============================================================================
