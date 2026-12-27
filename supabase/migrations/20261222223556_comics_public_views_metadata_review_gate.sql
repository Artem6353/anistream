-- B5.4 / B3 forward-repair (F2): the public Comics views must require an
-- approved editorial metadata review, not only publication_status.
--
-- Problem (staging security review, 2026-12-23):
--   * B3-H added `comic_works.metadata_review_status` with five states
--     (pending / approved / needs_review / rejected / incomplete, default
--     'pending'); the publish RPC only sets `publication_status = 'approved'`
--     after `metadata_review_status = 'approved'`, but later moderation
--     actions (reject_candidate, request_review, mark_incomplete) change only
--     metadata_review_status and never touch publication_status;
--   * comic_public_works and comic_public_chapters did not check
--     metadata_review_status at all, so a work that fell back to
--     pending/needs_review/rejected/incomplete after publication stayed
--     publicly visible through the views.
--
-- Public contract after this migration:
--   * comic_public_works and comic_public_chapters additionally require
--     `w.metadata_review_status = 'approved'`;
--   * every derived view (catalog, adaptations, kind/genre counts, aliases,
--     credits, relations) is built on comic_public_works and inherits the gate.
--
-- What this migration does (idempotent):
--   1. pre-flight guard: both views exist in `public` as plain views
--      (`relkind = 'v'`) owned by a role that bypasses RLS, and
--      comic_works.metadata_review_status exists;
--   2. recreates public.comic_public_works and public.comic_public_chapters
--      with `security_invoker = false, security_barrier = true`, the same
--      output columns/order and every existing gate, adding the metadata
--      review predicate;
--   3. re-asserts the read-only client boundary on these two views: revoke ALL
--      from PUBLIC, anon and authenticated; grant SELECT only to anon,
--      authenticated and service_role. service_role is NOT revoked or reduced;
--   4. post-condition guard: verifies reloptions, grants, the new predicate in
--      the stored definitions, that no visible work/chapter has an unapproved
--      metadata review and that base tables stay closed to client roles. Any
--      failure raises and rolls the migration back.
--
-- What it does NOT do:
--   * does not edit old migrations (20261125, 20261206, 20261214120000,
--     20261222221934, 20261222223555);
--   * does not backfill or change data, columns, base-table grants or RLS
--     policies. Existing rows keep their metadata_review_status; a work that
--     was published without an approved metadata review becomes hidden from
--     the public views until a moderator approves its metadata (the publish
--     RPC already requires that approval).
--
-- Rollback: intentionally not automated. Returning to the old body would
-- re-open the unapproved-metadata leak; do it only as a deliberate redesign.

-- 1) Pre-flight guard.
do $pre_guard$
declare
  expected text[] := array[
    'comic_public_works',
    'comic_public_chapters'
  ];
  bad text;
begin
  select string_agg(
           name || ' (' ||
           case
             when c.oid is null then 'missing'
             when c.relkind <> 'v' then 'relkind=' || c.relkind::text
             when not (r.rolsuper or r.rolbypassrls) then 'owner lacks BYPASSRLS: ' || r.rolname
             else 'ok'
           end || ')',
           ', ' order by name)
    into bad
  from unnest(expected) as name
  left join pg_namespace n on n.nspname = 'public'
  left join pg_class c on c.relnamespace = n.oid and c.relname = name
  left join pg_roles r on r.oid = c.relowner
  where c.oid is null
     or c.relkind <> 'v'
     or not (r.rolsuper or r.rolbypassrls);

  if bad is not null then
    raise exception 'comics metadata review gate pre-flight failed (expected 2 plain views owned by a BYPASSRLS role): %', bad;
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'comic_works'
      and column_name = 'metadata_review_status'
  ) then
    raise exception 'comics metadata review gate pre-flight failed: comic_works.metadata_review_status is missing';
  end if;
end
$pre_guard$;

-- 2) Public cards: add metadata_review_status = 'approved' (same output
--    columns, same rus/adult/rights gates).
create or replace view public.comic_public_works
with (security_invoker = false, security_barrier = true)
as
select
  w.id, w.slug, w.title_ru, w.kind, w.publication_year, w.publishing_status,
  w.description_ru,
  case
    when exists (
      select 1 from public.comic_rights r
      where r.work_id = w.id and r.permission = 'cover'
        and r.reading_source_id is null and r.status = 'approved'
        and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
        and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
        and r.reviewed_at is not null
        and (r.valid_from is null or r.valid_from <= current_date)
        and (r.valid_until is null or r.valid_until >= current_date)
    ) then w.cover_url else null end as cover_url,
  w.total_chapters_known, w.volumes_known, w.genres,
  w.release_date, w.release_date_precision, w.published_at, w.updated_at
from public.comic_works w
where w.publication_status = 'approved'
  and w.published_at is not null and w.published_at <= now()
  and w.title_ru is not null
  and w.title_ru_status in ('source_verified', 'editorially_verified')
  and w.is_adult = false
  and w.content_rating_status = 'verified_non_adult'
  and w.metadata_review_status = 'approved'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.permission = 'metadata'
      and r.reading_source_id is null and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  );

-- 3) Public chapters: the work gate mirrors comic_public_works.
create or replace view public.comic_public_chapters
with (security_invoker = false, security_barrier = true)
as
select
  c.id, c.work_id, c.chapter_number, c.chapter_number_text, c.chapter_kind,
  c.volume_number, c.volume_text, c.title_ru, c.language, c.page_count, c.published_at,
  s.id as reading_source_id, s.source_name, s.attribution_text,
  case when s.reading_mode = 'external_link' then 'external_link' else 'permitted_embed' end as reading_mode,
  case
    when s.reading_mode = 'external_link' then c.source_url
    when s.reading_mode = 'permitted_embed' then c.embed_url
    else null
  end as reading_url
from public.comic_chapters c
join public.comic_works w on w.id = c.work_id
join public.comic_reading_sources s on s.id = c.reading_source_id
where w.publication_status = 'approved'
  and w.published_at is not null and w.published_at <= now()
  and w.title_ru is not null
  and w.title_ru_status in ('source_verified', 'editorially_verified')
  and w.is_adult = false
  and w.content_rating_status = 'verified_non_adult'
  and w.metadata_review_status = 'approved'
  and exists (
    select 1 from public.comic_rights r
    where r.work_id = w.id and r.permission = 'metadata'
      and r.reading_source_id is null and r.status = 'approved'
      and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
      and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
      and r.reviewed_at is not null
      and (r.valid_from is null or r.valid_from <= current_date)
      and (r.valid_until is null or r.valid_until >= current_date)
  )
  and c.availability = 'public' and c.language = 'ru' and c.page_count > 0
  and (c.published_at is null or c.published_at <= current_date)
  and s.is_active and s.language = 'ru'
  and s.terms_review_status = 'approved'
  and s.terms_url is not null and char_length(btrim(s.terms_url)) > 0
  and s.terms_checked_at is not null
  and s.terms_reviewed_by is not null and char_length(btrim(s.terms_reviewed_by)) > 0
  and (
    (s.reading_mode = 'external_link' and c.source_url is not null and exists (
      select 1 from public.comic_rights r
      where r.work_id = w.id and r.reading_source_id = s.id
        and r.permission = 'chapter_link' and r.status = 'approved'
        and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
        and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
        and r.reviewed_at is not null
        and (r.valid_from is null or r.valid_from <= current_date)
        and (r.valid_until is null or r.valid_until >= current_date)
    ))
    or
    (s.reading_mode = 'permitted_embed' and c.embed_url is not null and exists (
      select 1 from public.comic_rights r
      where r.work_id = w.id and r.reading_source_id = s.id
        and r.permission = 'embed' and r.status = 'approved'
        and r.evidence_ref is not null and char_length(btrim(r.evidence_ref)) > 0
        and r.reviewed_by is not null and char_length(btrim(r.reviewed_by)) > 0
        and r.reviewed_at is not null
        and (r.valid_from is null or r.valid_from <= current_date)
        and (r.valid_until is null or r.valid_until >= current_date)
    ))
  );

-- 4) Read-only boundary for client roles on the two recreated views.
--    service_role keeps its existing privileges (only SELECT is re-asserted).
revoke all on table public.comic_public_works, public.comic_public_chapters
  from public, anon, authenticated;

grant select on table public.comic_public_works, public.comic_public_chapters
  to anon, authenticated;

grant select on table public.comic_public_works, public.comic_public_chapters
  to service_role;

comment on view public.comic_public_works is
  'Safe public cards: approved work, approved editorial metadata review, verified Russian title, approved evidenced metadata right, is_adult=false and content_rating_status=verified_non_adult. No original titles/provenance. Runs as owner (security_invoker=false); client roles get SELECT only.';
comment on view public.comic_public_chapters is
  'Safe public chapter projection. Requires metadata_review_status=approved in addition to all publication, rights/evidence and verified_non_adult gates. Runs as owner (security_invoker=false); client roles get SELECT only.';

-- 5) Post-condition guard: recorded as applied only if the contract holds.
do $post_guard$
declare
  expected text[] := array[
    'comic_public_works',
    'comic_public_chapters'
  ];
  base_tables text[] := array[
    'comic_works',
    'comic_chapters',
    'comic_adaptations',
    'comic_rights',
    'comic_reading_sources',
    'comic_aliases'
  ];
  v record;
  opts text[];
  vdef text;
  bad text := '';
begin
  for v in select name from unnest(expected) as name loop
    select c.reloptions into opts
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = v.name;

    if opts is null or not ('security_barrier=true' = any(opts)) then
      bad := bad || format('%s: security_barrier is not true; ', v.name);
    end if;
    if opts is null
       or not (('security_invoker=false' = any(opts)) or ('security_invoker=off' = any(opts))) then
      bad := bad || format('%s: security_invoker is not false; ', v.name);
    end if;

    if not has_table_privilege('anon', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('%s: anon lost SELECT; ', v.name);
    end if;
    if not has_table_privilege('authenticated', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('%s: authenticated lost SELECT; ', v.name);
    end if;
    if not has_table_privilege('service_role', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('%s: service_role lost SELECT; ', v.name);
    end if;

    if has_table_privilege('anon', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('anon', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('anon', format('public.%I', v.name), 'DELETE')
       or has_table_privilege('anon', format('public.%I', v.name), 'TRUNCATE')
       or has_table_privilege('anon', format('public.%I', v.name), 'REFERENCES')
       or has_table_privilege('anon', format('public.%I', v.name), 'TRIGGER') then
      bad := bad || format('%s: anon has a non-SELECT privilege; ', v.name);
    end if;
    if has_table_privilege('authenticated', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'DELETE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'TRUNCATE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'REFERENCES')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'TRIGGER') then
      bad := bad || format('%s: authenticated has a non-SELECT privilege; ', v.name);
    end if;
    if has_table_privilege('public', format('public.%I', v.name), 'SELECT')
       or has_table_privilege('public', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('public', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('public', format('public.%I', v.name), 'DELETE') then
      bad := bad || format('%s: PUBLIC retains privileges; ', v.name);
    end if;
  end loop;

  for v in select name from unnest(base_tables) as name loop
    if has_table_privilege('anon', format('public.%I', v.name), 'SELECT')
       or has_table_privilege('anon', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('anon', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('anon', format('public.%I', v.name), 'DELETE') then
      bad := bad || format('base table %s: anon has direct privileges; ', v.name);
    end if;
    if has_table_privilege('authenticated', format('public.%I', v.name), 'SELECT')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'INSERT')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'UPDATE')
       or has_table_privilege('authenticated', format('public.%I', v.name), 'DELETE') then
      bad := bad || format('base table %s: authenticated has direct privileges; ', v.name);
    end if;
  end loop;

  select pg_get_viewdef('public.comic_public_works'::regclass, true) into vdef;
  if position('metadata_review_status = ''approved''' in vdef) = 0 then
    bad := bad || 'comic_public_works: metadata_review_status = approved predicate is missing; ';
  end if;

  select pg_get_viewdef('public.comic_public_chapters'::regclass, true) into vdef;
  if position('metadata_review_status = ''approved''' in vdef) = 0 then
    bad := bad || 'comic_public_chapters: metadata_review_status = approved predicate is missing; ';
  end if;

  if exists (
    select 1
    from public.comic_public_works w
    join public.comic_works b on b.id = w.id
    where b.metadata_review_status <> 'approved'
  ) then
    bad := bad || 'comic_public_works: a work with unapproved metadata review is visible; ';
  end if;
  if exists (
    select 1
    from public.comic_public_chapters c
    join public.comic_works b on b.id = c.work_id
    where b.metadata_review_status <> 'approved'
  ) then
    bad := bad || 'comic_public_chapters: a chapter of a work with unapproved metadata review is visible; ';
  end if;

  if bad <> '' then
    raise exception 'comics metadata review gate post-condition failed: %', bad;
  end if;
end
$post_guard$;
