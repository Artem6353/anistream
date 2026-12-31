-- ===========================================================================
-- Comics Content Pipeline M1 - rollback migration 1 (guarded).
-- Запускать ТОЛЬКО после rollback миграции 2 и только если в comic_rights нет
-- строк, созданных пайплайном (import_id обнуляется миграцией 2 rollback).
-- Восстанавливает исходные определения CHECK-ограничений comic_rights из
-- 20261123000001_comics_foundation.sql.
-- ===========================================================================
begin;

do $guard$
declare
  v_n bigint;
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and table_name = 'comic_rights' and column_name = 'import_id'
  ) then
    raise exception 'rollback m1 refused: migration 1 is not applied';
  end if;
  if to_regclass('public.comic_pipeline_imports') is not null then
    raise exception 'rollback m1 refused: rollback migration 2 first';
  end if;
  execute $q$ select count(*) from public.comic_rights where import_id is not null $q$ into v_n;
  if v_n > 0 then
    raise exception 'rollback m1 refused: % right(s) still reference an import', v_n;
  end if;
  execute $q$
    select count(*) from public.comic_rights
     where rights_holder is not null or legal_basis is not null or territories is not null
        or chapters_all or cardinality(allowed_chapter_keys) > 0 or language is not null
  $q$ into v_n;
  if v_n > 0 then
    raise exception 'rollback m1 refused: % right(s) carry pipeline fields; forward-only', v_n;
  end if;
  /* Публичные view секции 25 ссылаются на колонки migration 1 (territories и др.):
     удалить их, не сломав view-слой, нельзя. Сначала вернуть определения view из дампа. */
  select count(distinct c.relname)
    into v_n
    from pg_depend d
    join pg_rewrite r on r.oid = d.objid
    join pg_class c on c.oid = r.ev_class and c.relkind = 'v'
    join pg_namespace n on n.oid = c.relnamespace and n.nspname = 'public'
   where d.refobjid = 'public.comic_rights'::regclass
     and d.refobjsubid > 0
     and d.refobjsubid in (
       select attnum from pg_attribute
        where attrelid = 'public.comic_rights'::regclass
          and attname in ('rights_holder', 'legal_basis', 'territories', 'chapters_all',
                          'allowed_chapter_keys', 'language', 'import_id')
     );
  if v_n > 0 then
    raise exception 'rollback m1 refused: % public view(s) still reference migration-1 columns; restore pre-migration view definitions from the verified dump first (ops doc section 4)', v_n;
  end if;
end $guard$;

-- Indexes
drop index if exists public.comic_rights_import_idx;
drop index if exists public.comic_rights_approved_work_permission_idx;
drop index if exists public.comic_rights_hosting_source_idx;

-- FK (from migration 2) + pipeline constraints
alter table public.comic_rights drop constraint if exists comic_rights_import_id_fkey;
alter table public.comic_rights drop constraint if exists comic_rights_pipeline_approved_check;
alter table public.comic_rights drop constraint if exists comic_rights_pipeline_translation_scope_check;
alter table public.comic_rights drop constraint if exists comic_rights_rights_holder_check;
alter table public.comic_rights drop constraint if exists comic_rights_legal_basis_check;
alter table public.comic_rights drop constraint if exists comic_rights_territories_check;
alter table public.comic_rights drop constraint if exists comic_rights_allowed_chapter_keys_check;
alter table public.comic_rights drop constraint if exists comic_rights_language_check;

-- Added columns
alter table public.comic_rights drop column if exists import_id;
alter table public.comic_rights drop column if exists language;
alter table public.comic_rights drop column if exists allowed_chapter_keys;
alter table public.comic_rights drop column if exists chapters_all;
alter table public.comic_rights drop column if exists territories;
alter table public.comic_rights drop column if exists legal_basis;
alter table public.comic_rights drop column if exists rights_holder;

-- Restore original CHECK constraints (foundation 20261123000001)
alter table public.comic_rights drop constraint if exists comic_rights_permission_check;
alter table public.comic_rights add constraint comic_rights_permission_check
  check (permission in ('metadata', 'cover', 'chapter_link', 'embed', 'hosting'));

alter table public.comic_rights drop constraint if exists comic_rights_scope_check;
alter table public.comic_rights add constraint comic_rights_scope_check
  check (
    (permission in ('metadata', 'cover') and reading_source_id is null)
    or (permission in ('chapter_link', 'embed', 'hosting') and reading_source_id is not null)
  );

notify pgrst, 'reload schema';
commit;