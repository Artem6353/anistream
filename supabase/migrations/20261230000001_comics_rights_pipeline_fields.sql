-- Comics Content Pipeline M1 - migration 1: rights extension.
-- Applied BEFORE 20261230000002_comics_content_pipeline.sql.
-- Standalone-valid: old code keeps working after this file (import_id has no FK
-- yet; FK is added by migration 2 after comic_pipeline_imports exists).
--
-- Scope (spec 3.3, 9.1):
--   1. comic_rights.permission CHECK accepts 'translation' (still text + CHECK).
--   2. comic_rights_scope_check: translation is work-level (reading_source_id IS NULL).
--   3. New columns: rights_holder, legal_basis, territories, chapters_all,
--      allowed_chapter_keys, language, import_id.
--   4. NOT VALID CHECK constraints for pipeline rows (import_id IS NOT NULL):
--      applied to new INSERT/UPDATE, do not block the migration on legacy rows.
--   5. Indexes: (import_id), partial approved (work_id, permission),
--      hosting (work_id, reading_source_id).

-- 1. permission
alter table public.comic_rights drop constraint if exists comic_rights_permission_check;
alter table public.comic_rights add constraint comic_rights_permission_check
  check (permission in ('metadata', 'cover', 'translation', 'chapter_link', 'embed', 'hosting'));

-- 2. scope: translation is work-level like metadata/cover
alter table public.comic_rights drop constraint if exists comic_rights_scope_check;
alter table public.comic_rights add constraint comic_rights_scope_check
  check (
    (permission in ('metadata', 'cover', 'translation') and reading_source_id is null)
    or (permission in ('chapter_link', 'embed', 'hosting') and reading_source_id is not null)
  );

-- 3. columns
alter table public.comic_rights
  add column if not exists rights_holder text,
  add column if not exists legal_basis text,
  add column if not exists territories text[],
  add column if not exists chapters_all boolean not null default false,
  add column if not exists allowed_chapter_keys text[] not null default '{}',
  add column if not exists language text,
  add column if not exists import_id uuid;

-- column-level checks
alter table public.comic_rights drop constraint if exists comic_rights_rights_holder_check;
alter table public.comic_rights add constraint comic_rights_rights_holder_check
  check (rights_holder is null or char_length(btrim(rights_holder)) between 1 and 300);

alter table public.comic_rights drop constraint if exists comic_rights_legal_basis_check;
alter table public.comic_rights add constraint comic_rights_legal_basis_check
  check (legal_basis is null or char_length(btrim(legal_basis)) between 1 and 1000);

alter table public.comic_rights drop constraint if exists comic_rights_territories_check;
alter table public.comic_rights add constraint comic_rights_territories_check
  check (
    territories is null
    or (
      cardinality(territories) between 1 and 2
      and territories <@ array['RU', 'WORLDWIDE']::text[]
    )
  );

alter table public.comic_rights drop constraint if exists comic_rights_allowed_chapter_keys_check;
alter table public.comic_rights add constraint comic_rights_allowed_chapter_keys_check
  check (cardinality(allowed_chapter_keys) <= 5000);

alter table public.comic_rights drop constraint if exists comic_rights_language_check;
alter table public.comic_rights add constraint comic_rights_language_check
  check (language is null or language ~ '^[a-z]{2,3}(-[A-Z]{2})?$');

-- 4. pipeline-row constraints, NOT VALID (legacy rows are never blocked)
alter table public.comic_rights drop constraint if exists comic_rights_pipeline_approved_check;
alter table public.comic_rights add constraint comic_rights_pipeline_approved_check
  check (
    import_id is null
    or status <> 'approved'
    or (
      rights_holder is not null
      and legal_basis is not null
      and evidence_ref is not null and btrim(evidence_ref) <> ''
      and reviewed_by is not null and btrim(reviewed_by) <> ''
      and reviewed_at is not null
      and valid_until is not null
      and territories is not null
      and ('RU' = any(territories) or 'WORLDWIDE' = any(territories))
      and (chapters_all or cardinality(allowed_chapter_keys) > 0)
      and (permission <> 'translation' or language = 'ru')
    )
  ) not valid;

alter table public.comic_rights drop constraint if exists comic_rights_pipeline_translation_scope_check;
alter table public.comic_rights add constraint comic_rights_pipeline_translation_scope_check
  check (import_id is null or permission <> 'translation' or reading_source_id is null) not valid;

-- 5. indexes
create index if not exists comic_rights_import_idx
  on public.comic_rights (import_id);
create index if not exists comic_rights_approved_work_permission_idx
  on public.comic_rights (work_id, permission) where status = 'approved';
create index if not exists comic_rights_hosting_source_idx
  on public.comic_rights (work_id, reading_source_id) where permission = 'hosting';

comment on column public.comic_rights.import_id is
  'Pipeline import that staged this right; NULL = legacy right (not managed by pipeline RPCs, fail-closed in public views).';
comment on column public.comic_rights.territories is
  'Territories of the right: RU and/or WORLDWIDE. NULL/empty = not effective (fail-closed).';
comment on column public.comic_rights.allowed_chapter_keys is
  'Chapter keys of the same import covered by this right when chapters_all = false (via comic_pipeline_import_items).';

-- post-condition guard
do $guard$
begin
  if not exists (
    select 1 from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public' and t.relname = 'comic_rights'
      and c.conname = 'comic_rights_permission_check'
      and pg_get_constraintdef(c.oid) like '%translation%'
  ) then
    raise exception 'comics pipeline migration 1 failed: permission check not updated';
  end if;
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'comic_rights'
      and column_name in ('territories', 'import_id', 'language', 'chapters_all', 'allowed_chapter_keys', 'rights_holder', 'legal_basis')
    group by table_name
    having count(*) <> 7
  ) then
    raise exception 'comics pipeline migration 1 failed: columns missing';
  end if;
end
$guard$;
