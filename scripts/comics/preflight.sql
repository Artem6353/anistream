-- ===========================================================================
-- Comics Content Pipeline M1 - read-only preflight (spec section 9 / ops doc 1).
-- Ничего не меняет: только SELECT по системному каталогу и данным.
-- Запуск: node scripts/comics/preflight.mjs   (нужен psql и PREFLIGHT_DB_URL)
-- или вставкой этого файла в Supabase SQL Editor (staging, роль postgres).
-- ===========================================================================

\echo '== 1. История миграций (staging ledger; ожидается последняя 20261227030000) =='
select version, name
  from supabase_migrations.schema_migrations
 order by version desc
 limit 8;

\echo '== 2. Конфликты имён: схема comics_internal, таблицы pipeline, колонки migration 1 =='
select 'schema comics_internal' as object,
       case when to_regnamespace('comics_internal') is null then 'absent (OK)' else 'present (FAIL)' end as state
union all
select 'table public.' || t,
       case when to_regclass('public.' || t) is null then 'absent (OK)' else 'present (FAIL)' end
  from unnest(array[
    'comic_pipeline_actors', 'comic_pipeline_imports', 'comic_pipeline_import_items',
    'comic_pipeline_requests', 'comic_pipeline_events', 'comic_pipeline_verification_requests'
  ]) as t
union all
select 'column comic_rights.' || c,
       case when exists (
         select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'comic_rights' and column_name = c
       ) then 'present (FAIL)' else 'absent (OK)' end
  from unnest(array[
    'rights_holder', 'legal_basis', 'territories', 'chapters_all',
    'allowed_chapter_keys', 'language', 'import_id'
  ]) as c
union all
select 'column comic_chapter_texts.' || c,
       case when exists (
         select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'comic_chapter_texts' and column_name = c
       ) then 'present (FAIL)' else 'absent (OK)' end
  from unnest(array['content_sha256', 'char_count']) as c;

\echo '== 3. Функции public.comic_* (pipeline RPC и helper; до миграции быть не должно) =='
select p.proname, pg_get_function_identity_arguments(p.oid) as args
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in (
     'comic_stage_import', 'comic_submit_import', 'comic_review_metadata', 'comic_review_rights',
     'comic_review_source_terms', 'comic_reject_import', 'comic_request_page_verification',
     'comic_register_text', 'comic_publish', 'comic_revoke_right', 'comic_withdraw_publication',
     'comic_pipeline_whoami', 'comic_import_view', 'comic_pipeline_queue', 'comic_pipeline_audit',
     'comic_storage_page_upload_allowed',
     'comic_pipeline_imports_immutable', 'comic_pipeline_events_append_only_row',
     'comic_pipeline_events_append_only_truncate'
   )
 order by p.proname;

\echo '== 4. 13 публичных view: наличие, security_invoker, гранты, маркеры комментариев =='
with expected(name) as (
  values ('comic_public_works'), ('comic_public_chapters'), ('comic_public_catalog'),
         ('comic_public_adaptations'), ('comic_public_kind_counts'), ('comic_public_genre_counts'),
         ('comic_public_aliases'), ('comic_public_credits'), ('comic_public_relations'),
         ('comic_public_volumes'), ('comic_public_hosted_chapters'), ('comic_public_chapter_pages'),
         ('comic_public_chapter_texts')
),
v as (
  select e.name,
         c.oid,
         coalesce(array_to_string(c.reloptions, ','), '') as reloptions,
         coalesce(obj_description(c.oid, 'pg_class'), '') as comment,
         has_table_privilege('anon', c.oid, 'SELECT') as anon_select,
         has_table_privilege('authenticated', c.oid, 'SELECT') as auth_select
    from expected e
    left join pg_class c on c.relname = e.name and c.relkind = 'v'
    left join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
)
select
  count(*) filter (where oid is null) as views_missing,
  count(*) filter (where reloptions ilike '%security_invoker%=on%' or reloptions ilike '%security_invoker=true%' or reloptions ilike '%security_invoker=1%') as views_with_security_invoker,
  count(*) filter (where oid is not null and not anon_select) as views_without_anon_select,
  count(*) filter (where oid is not null and not auth_select) as views_without_authenticated_select,
  count(*) filter (where comment like '%Repaired by 20261225000000%') as pinned_marker_count,
  count(*) filter (where comment like '%Accepted exception%') as accepted_exception_count,
  count(*) filter (where comment like '%pipeline gates by 20261230000002%') as pipeline_gate_marker_count
from v;

\echo '== 5. Legacy-права: approved без valid_until / territories / chapters_all (после миграции будут скрыты view) =='
select count(*) as approved_legacy_total,
       count(*) filter (where valid_until is null) as missing_valid_until,
       count(*) filter (where territories is null or not ('RU' = any(territories) or 'WORLDWIDE' = any(territories))) as missing_territories,
       count(*) filter (where permission in ('translation', 'hosting') and not coalesce(chapters_all, false)) as translation_or_hosting_not_all_chapters,
       count(*) filter (where reading_source_id is not null and permission = 'metadata') as suspicious_metadata_with_source
  from public.comic_rights
 where status = 'approved';

\echo '== 6. Источник (comic_reading_sources) для hosted-режима: terms_url и ревью =='
select reading_mode,
       count(*) as total,
       count(*) filter (where is_active) as active,
       count(*) filter (where terms_review_status = 'approved') as terms_approved
  from public.comic_reading_sources
 group by reading_mode
 order by reading_mode;

\echo '== 7. Storage bucket comic-pages (spec 7.2; на hosted создаётся вручную) =='
select coalesce(
         (select format('present: public=%s file_size_limit=%s mime=%s', public, file_size_limit,
                        coalesce(array_to_string(allowed_mime_types, ','), ''))
            from storage.buckets where id = 'comic-pages' and name = 'comic-pages'),
         'absent (WARN: создать до comic_publish: public=false, 20971520, image/webp,avif,jpeg,png)'
       ) as bucket;

\echo '== 8. Объёмы таблиц и размер БД =='
select 'comic_works' as t, count(*) as rows from public.comic_works
union all select 'comic_chapters', count(*) from public.comic_chapters
union all select 'comic_rights', count(*) from public.comic_rights
union all select 'comic_reading_sources', count(*) from public.comic_reading_sources
union all select 'comic_chapter_pages', count(*) from public.comic_chapter_pages
union all select 'comic_chapter_texts', count(*) from public.comic_chapter_texts;

select current_database() as db, pg_size_pretty(pg_database_size(current_database())) as db_size, now() as checked_at;