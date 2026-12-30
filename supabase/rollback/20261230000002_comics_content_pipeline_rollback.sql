-- ===========================================================================
-- Comics Content Pipeline M1 - rollback migration 2 (guarded, forward-only).
-- Удаляет ТОЛЬКО объекты, добавленные миграцией 2, и только если данных
-- пайплайна ещё нет. View-слой (секция 25 миграции 2) этим скриптом НЕ
-- откатывается: публичные view остаются с каноническим предикатом прав
-- (approved + evidence_ref + reviewed_by/at + valid_until + territories).
-- Полный откат к состоянию до миграций = восстановление из проверенного
-- зашифрованного дампа staging (ops doc, раздел 4), а не этот скрипт.
-- Применять ТОЛЬКО при пустых pipeline-таблицах и отсутствии прав с import_id
-- и зарегистрированного контента. Запускать в одной транзакции.
-- ===========================================================================
begin;

do $guard$
declare
  v_n bigint;
begin
  if to_regclass('public.comic_pipeline_imports') is null then
    raise exception 'rollback m2 refused: migration 2 is not applied (comic_pipeline_imports missing)';
  end if;
  execute $q$
    select (select count(*) from public.comic_pipeline_actors)
         + (select count(*) from public.comic_pipeline_imports)
         + (select count(*) from public.comic_pipeline_import_items)
         + (select count(*) from public.comic_pipeline_requests)
         + (select count(*) from public.comic_pipeline_events)
         + (select count(*) from public.comic_pipeline_verification_requests)
  $q$ into v_n;
  if v_n > 0 then
    raise exception 'rollback m2 refused: pipeline tables contain % row(s); forward-only', v_n;
  end if;
  execute $q$ select count(*) from public.comic_rights where import_id is not null $q$ into v_n;
  if v_n > 0 then
    raise exception 'rollback m2 refused: % right(s) reference an import; forward-only', v_n;
  end if;
  execute $q$ select count(*) from public.comic_chapter_texts where content_sha256 is not null or char_count is not null $q$ into v_n;
  if v_n > 0 then
    raise exception 'rollback m2 refused: % chapter text(s) registered by pipeline; forward-only', v_n;
  end if;
  /* Публичные view секции 25 ссылаются на comic_pipeline_import_items, поэтому
     удалить pipeline-таблицы, не сломав view-слой, нельзя. Сначала нужно
     восстановить определения view из проверенного дампа (ops doc, раздел 4). */
  select count(distinct v.relname)
    into v_n
    from pg_depend d
    join pg_rewrite r on r.oid = d.objid
    join pg_class v on v.oid = r.ev_class and v.relkind = 'v'
    join pg_class t on t.oid = d.refobjid
    join pg_namespace vn on vn.oid = v.relnamespace
   where vn.nspname = 'public'
     and t.relname in (
       'comic_pipeline_actors', 'comic_pipeline_imports', 'comic_pipeline_import_items',
       'comic_pipeline_requests', 'comic_pipeline_events', 'comic_pipeline_verification_requests'
     )
     and d.deptype = 'n';
  if v_n > 0 then
    raise exception 'rollback m2 refused: % public view(s) depend on pipeline tables; restore pre-migration view definitions from the verified dump first (ops doc section 4)', v_n;
  end if;
end $guard$;

-- Storage policy + helper
drop policy if exists comic_pages_insert_operator on storage.objects;
drop function if exists public.comic_storage_page_upload_allowed(text, text);

-- User RPCs (spec 4.3, 4.4)
drop function if exists public.comic_stage_import(jsonb, text);
drop function if exists public.comic_submit_import(uuid, text);
drop function if exists public.comic_review_metadata(uuid, text, jsonb, text, text);
drop function if exists public.comic_review_rights(uuid, text, jsonb, text, text);
drop function if exists public.comic_review_source_terms(uuid, text, text, text, text);
drop function if exists public.comic_reject_import(uuid, text, text);
drop function if exists public.comic_request_page_verification(uuid, text);
drop function if exists public.comic_register_text(uuid, text, text, text);
drop function if exists public.comic_publish(uuid, text);
drop function if exists public.comic_revoke_right(uuid, text, text);
drop function if exists public.comic_withdraw_publication(uuid, text, text);
drop function if exists public.comic_pipeline_whoami();
drop function if exists public.comic_import_view(uuid);
drop function if exists public.comic_pipeline_queue(text, integer);
drop function if exists public.comic_pipeline_audit(uuid, integer);

-- comic_rights FK first, then pipeline tables (children first)
alter table public.comic_rights drop constraint if exists comic_rights_import_id_fkey;
drop table if exists public.comic_pipeline_verification_requests;
drop table if exists public.comic_pipeline_events;
drop table if exists public.comic_pipeline_requests;
drop table if exists public.comic_pipeline_import_items;
drop table if exists public.comic_pipeline_imports;
drop table if exists public.comic_pipeline_actors;

-- Trigger functions of pipeline tables
drop function if exists public.comic_pipeline_events_append_only_row();
drop function if exists public.comic_pipeline_events_append_only_truncate();
drop function if exists public.comic_pipeline_imports_immutable();

-- Internal schema with all helper functions and internal RPCs
drop schema if exists comics_internal cascade;

-- comic_chapter_texts additions (section 3)
alter table public.comic_chapter_texts drop constraint if exists comic_chapter_texts_content_sha256_check;
alter table public.comic_chapter_texts drop constraint if exists comic_chapter_texts_char_count_check;
alter table public.comic_chapter_texts drop column if exists content_sha256;
alter table public.comic_chapter_texts drop column if exists char_count;

notify pgrst, 'reload schema';
commit;