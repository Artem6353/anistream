-- B5.4 / B3 forward-repair (F1): align the public adaptations view and the
-- catalog role with the confirmed-only public contract.
--
-- Problem (staging security review, 2026-12-23):
--   * public.comic_public_adaptations exposes every is_public + verified
--     relation, including `confidence_level` in ('inferred', 'unknown') and
--     direction = 'unknown'. A relation that is not confirmed is presented as
--     a public anime <-> comic link.
--   * public.comic_public_catalog.role treats any `confidence_level <> 'unknown'`
--     relation as `source` / `comic-by-anime`, while `source_anime_count`
--     already counts only `confidence_level = 'confirmed'`. The same row can
--     therefore be counted as 0 source anime and still be labelled `source`.
--   * the application filters `confidence_level = 'confirmed'` on its side
--     (listPublicAdaptationsForAnime, public-catalog detail), so the database
--     must enforce the same rule for every client instead of relying on one.
--
-- Public contract after this migration:
--   * comic_public_adaptations: is_public, verification_status in
--     ('source_verified', 'editorially_verified'), confidence_level =
--     'confirmed', direction in ('comic_is_source', 'anime_is_source'),
--     public work (comic_public_works) and a non-hidden anime title;
--   * comic_public_catalog.role: `source` only for a confirmed
--     comic_is_source relation, `comic-by-anime` only for a confirmed
--     anime_is_source relation (same predicate as source_anime_count).
--
-- What this migration does (idempotent):
--   1. pre-flight guard: both views exist in `public` as plain views
--      (`relkind = 'v'`) owned by a role that bypasses RLS, and the base table
--      columns required by the contract exist;
--   2. recreates public.comic_public_catalog and public.comic_public_adaptations
--      with `security_invoker = false, security_barrier = true`, the same
--      output columns/order and every existing gate, adding the confirmed /
--      direction predicates;
--   3. re-asserts the read-only client boundary on these two views: revoke ALL
--      from PUBLIC, anon and authenticated; grant SELECT only to anon,
--      authenticated and service_role. service_role is NOT revoked or reduced;
--   4. post-condition guard: verifies reloptions, grants, the new predicates
--      in the stored definitions, the data contract and that base tables stay
--      closed to client roles. Any failure raises and rolls the migration back.
--
-- What it does NOT do:
--   * does not edit old migrations (20261128, 20261214120000, 20261222221934);
--   * does not change data, columns, base-table grants or RLS policies;
--   * does not change the column list, types or order of either view, so
--     dependants (facets, aliases, credits, relations) stay valid.
--
-- Rollback: intentionally not automated. Returning to the old body would
-- re-open the unconfirmed-relation leak; do it only as a deliberate redesign.

-- 1) Pre-flight guard.
do $pre_guard$
declare
  expected text[] := array[
    'comic_public_catalog',
    'comic_public_adaptations'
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
    raise exception 'comics adaptations contract pre-flight failed (expected 2 plain views owned by a BYPASSRLS role): %', bad;
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'comic_adaptations'
      and column_name in ('anime_id', 'comic_work_id', 'is_public', 'verification_status',
                          'direction', 'confidence_level')
    group by table_schema, table_name
    having count(*) = 6
  ) then
    raise exception 'comics adaptations contract pre-flight failed: comic_adaptations lacks contract columns';
  end if;
end
$pre_guard$;

-- 2) Public catalog: role uses the same confirmed-only predicate as
--    source_anime_count (was: confidence_level <> 'unknown').
create or replace view public.comic_public_catalog
with (security_invoker = false, security_barrier = true)
as
select
  w.id, w.slug, w.title_ru, w.kind, w.publication_year, w.publishing_status,
  w.description_ru, w.cover_url, w.total_chapters_known, w.volumes_known, w.genres,
  w.release_date, w.release_date_precision, w.published_at, w.updated_at,
  cw.country_code,
  (
    select string_agg(a.alias, ' ' order by a.alias)
    from public.comic_aliases a
    where a.work_id = w.id
      and a.is_public
      and a.language = 'ru'
      and a.alias_type in ('alternative_title', 'official_russian', 'search_alias', 'transliteration')
      and a.verification_status in ('source_verified', 'editorially_verified')
  ) as search_aliases,
  (
    select count(*)::int
    from public.comic_adaptations ad
    where ad.comic_work_id = w.id
      and ad.is_public
      and ad.direction = 'comic_is_source'
      and ad.confidence_level = 'confirmed'
      and ad.verification_status in ('source_verified', 'editorially_verified')
      and exists (select 1 from public.titles t where t.anilist_id = ad.anime_id and not t.hidden)
  ) as source_anime_count,
  case
    when exists (
      select 1 from public.comic_adaptations ad
      where ad.comic_work_id = w.id
        and ad.is_public
        and ad.direction = 'comic_is_source'
        and ad.confidence_level = 'confirmed'
        and ad.verification_status in ('source_verified', 'editorially_verified')
        and exists (select 1 from public.titles t where t.anilist_id = ad.anime_id and not t.hidden)
    ) then 'source'
    when exists (
      select 1 from public.comic_adaptations ad
      where ad.comic_work_id = w.id
        and ad.is_public
        and ad.direction = 'anime_is_source'
        and ad.confidence_level = 'confirmed'
        and ad.verification_status in ('source_verified', 'editorially_verified')
        and exists (select 1 from public.titles t where t.anilist_id = ad.anime_id and not t.hidden)
    ) then 'comic-by-anime'
    else 'related'
  end as role
from public.comic_public_works w
/* Join only to read a non-public column of an already-gated row. */
join public.comic_works cw on cw.id = w.id;

-- 3) Public adaptations: only confirmed links with an explicit direction.
create or replace view public.comic_public_adaptations
with (security_invoker = false, security_barrier = true)
as
select
  ad.anime_id,
  ad.comic_work_id,
  ad.raw_relation_type,
  ad.normalized_relation_type,
  ad.direction,
  ad.confidence_level,
  ad.basis,
  ad.is_primary,
  ad.source_name,
  ad.observed_at,
  ad.checked_at
from public.comic_adaptations ad
join public.comic_public_works w on w.id = ad.comic_work_id
join public.titles t on t.anilist_id = ad.anime_id and not t.hidden
where ad.is_public
  and ad.verification_status in ('source_verified', 'editorially_verified')
  and ad.confidence_level = 'confirmed'
  and ad.direction in ('comic_is_source', 'anime_is_source');

-- 4) Read-only boundary for client roles on the two recreated views.
--    service_role keeps its existing privileges (only SELECT is re-asserted).
revoke all on table public.comic_public_catalog, public.comic_public_adaptations
  from public, anon, authenticated;

grant select on table public.comic_public_catalog, public.comic_public_adaptations
  to anon, authenticated;

grant select on table public.comic_public_catalog, public.comic_public_adaptations
  to service_role;

comment on view public.comic_public_catalog is
  'B3-E public catalog projection: comic_public_works plus confirmed Russian search aliases, confirmed public source-anime count and a role computed from confirmed relations only. Inherits all B3-B/B3-C gates from comic_public_works. Runs as owner (security_invoker=false); client roles get SELECT only.';
comment on view public.comic_public_adaptations is
  'B3-E public relation projection. Requires is_public, source/editorial verification, confidence_level=confirmed, direction in (comic_is_source, anime_is_source), a public work and a non-hidden anime title. Never returns inferred/unknown or disputed/rejected relations. Runs as owner (security_invoker=false); client roles get SELECT only.';

-- 5) Post-condition guard: recorded as applied only if the contract holds.
do $post_guard$
declare
  expected text[] := array[
    'comic_public_catalog',
    'comic_public_adaptations'
  ];
  base_tables text[] := array[
    'comic_works',
    'comic_adaptations',
    'comic_aliases',
    'comic_rights'
  ];
  v record;
  opts text[];
  vdef text;
  bad text := '';
  confirmed_hits int;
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

  select pg_get_viewdef('public.comic_public_adaptations'::regclass, true) into vdef;
  if position('confidence_level = ''confirmed''' in vdef) = 0 then
    bad := bad || 'comic_public_adaptations: confidence_level = confirmed predicate is missing; ';
  end if;
  if position('comic_is_source' in vdef) = 0 or position('anime_is_source' in vdef) = 0 then
    bad := bad || 'comic_public_adaptations: direction predicate is missing; ';
  end if;

  select pg_get_viewdef('public.comic_public_catalog'::regclass, true) into vdef;
  confirmed_hits := (length(vdef) - length(replace(vdef, 'confidence_level = ''confirmed''', '')))
                    / length('confidence_level = ''confirmed''');
  if confirmed_hits < 3 then
    bad := bad || format('comic_public_catalog: expected >= 3 confirmed predicates (count + both role branches), got %s; ', confirmed_hits);
  end if;
  if position('<> ''unknown''' in vdef) > 0 then
    bad := bad || 'comic_public_catalog: old <> unknown role predicate is still present; ';
  end if;

  if exists (
    select 1 from public.comic_public_adaptations
    where confidence_level <> 'confirmed'
       or direction not in ('comic_is_source', 'anime_is_source')
  ) then
    bad := bad || 'comic_public_adaptations: a non-confirmed or directionless row is visible; ';
  end if;
  if exists (
    select 1 from public.comic_public_catalog
    where (role = 'source') <> (source_anime_count > 0)
  ) then
    bad := bad || 'comic_public_catalog: role/source_anime_count disagree; ';
  end if;

  if bad <> '' then
    raise exception 'comics adaptations contract post-condition failed: %', bad;
  end if;
end
$post_guard$;
