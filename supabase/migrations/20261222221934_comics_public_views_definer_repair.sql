-- B5.4 / B3 forward-repair: return the nine public Comics views to definer
-- semantics and re-assert the read-only client boundary.
--
-- Context (staging `lbuqkcwlvqfyfzwgokdu`, investigation 2026-12-22..23):
--   * 2026-12-13 20:03 UTC nine explicit `ALTER VIEW public.comic_public_*
--     SET (security_invoker = on)` statements were executed one by one by the
--     `postgres` role (confirmed via extensions.pg_stat_statements);
--   * migration 20261214120000 restored definer semantics on 2026-12-14
--     22:27:37 UTC (also confirmed there);
--   * on 2026-12-16 12:04:22 UTC nine `ALTER VIEW ... SET (security_invoker
--     = off)` statements ran again, and in the evening of 2026-12-16 the views
--     were found with `security_invoker=on` again;
--   * `supabase db push` skips 20261214120000 because its version is already
--     recorded in supabase_migrations.schema_migrations, so an ordinary push
--     cannot heal the drift.
--
-- With `security_invoker=on` the caller (`anon`) needs SELECT on the base
-- tables, which is revoked by design; PostgREST answers 401/42501
-- `permission denied for table comic_works` and `/api/comics` fails closed
-- with 503. These views are intentionally SECURITY DEFINER projections owned
-- by `postgres` (bypassrls); the gates live inside the view bodies.
--
-- What this migration does (idempotent):
--   1. pre-flight guard: all nine objects must exist in `public` as ordinary
--      views (`relkind = 'v'`) whose owner is not a client role and can bypass
--      RLS (otherwise definer semantics would not be a safe read path);
--   2. re-applies `security_barrier = true, security_invoker = false` to the
--      nine views without recreating their bodies (no gate, column, predicate,
--      function or trigger is changed and dependencies stay intact);
--   3. revokes ALL privileges on the nine views from PUBLIC, anon and
--      authenticated (Supabase default privileges grant ALL on new objects);
--   4. grants SELECT only to anon, authenticated and service_role.
--      service_role keeps its existing privileges: this migration does NOT
--      revoke anything from service_role and does NOT treat it as SELECT-only;
--   5. post-condition guard: fails loudly (rolling the migration back) unless
--      reloptions, grants for anon/authenticated/service_role, the absence of
--      client write privileges on the views and the absence of direct client
--      privileges on the base content tables all hold.
--
-- What it does NOT do:
--   * no GRANT on base tables (`comic_works`, `comic_rights`, `comic_aliases`,
--     `comic_adaptations`, `comic_chapters`, `comic_reading_sources`, ...);
--   * no RLS policy changes; user tables `comic_library_entries` and
--     `comic_reading_history` keep their own grants/policies untouched;
--   * no data changes, no view body changes, no changes to 20261214120000;
--   * no privilege reduction for `service_role`.
--
-- Rollback: not automated on purpose. Returning to `security_invoker = on`
-- re-opens the 42501 defect unless base-table privileges are granted, which
-- this design forbids. Do it only as a deliberate redesign, never as a quick
-- revert.

-- 1) Pre-flight guard: the nine expected objects are plain views in `public`
--    owned by a role that bypasses RLS (definer semantics must be a safe read
--    path over RLS-protected base tables).
do $pre_guard$
declare
  expected text[] := array[
    'comic_public_works',
    'comic_public_chapters',
    'comic_public_catalog',
    'comic_public_adaptations',
    'comic_public_kind_counts',
    'comic_public_genre_counts',
    'comic_public_aliases',
    'comic_public_credits',
    'comic_public_relations'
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
    raise exception 'comics public views pre-flight failed (expected 9 plain views owned by a BYPASSRLS role): %', bad;
  end if;
end
$pre_guard$;

-- 2) Definer semantics and barrier, exactly as declared by the B3-A/B3-E/B3-F
--    migrations and by 20261214120000. Bodies are not recreated, so no
--    dependency between the views changes.
alter view public.comic_public_works set (security_barrier = true, security_invoker = false);
alter view public.comic_public_chapters set (security_barrier = true, security_invoker = false);
alter view public.comic_public_catalog set (security_barrier = true, security_invoker = false);
alter view public.comic_public_adaptations set (security_barrier = true, security_invoker = false);
alter view public.comic_public_kind_counts set (security_barrier = true, security_invoker = false);
alter view public.comic_public_genre_counts set (security_barrier = true, security_invoker = false);
alter view public.comic_public_aliases set (security_barrier = true, security_invoker = false);
alter view public.comic_public_credits set (security_barrier = true, security_invoker = false);
alter view public.comic_public_relations set (security_barrier = true, security_invoker = false);

-- 3) Remove inherited privileges from PUBLIC and from both client roles.
--    `revoke ... from public` alone is not enough on Supabase: default
--    privileges grant ALL directly to anon and authenticated, so both roles
--    must be named explicitly.
revoke all on table
  public.comic_public_works,
  public.comic_public_chapters,
  public.comic_public_catalog,
  public.comic_public_adaptations,
  public.comic_public_kind_counts,
  public.comic_public_genre_counts,
  public.comic_public_aliases,
  public.comic_public_credits,
  public.comic_public_relations
from public;

revoke all on table
  public.comic_public_works,
  public.comic_public_chapters,
  public.comic_public_catalog,
  public.comic_public_adaptations,
  public.comic_public_kind_counts,
  public.comic_public_genre_counts,
  public.comic_public_aliases,
  public.comic_public_credits,
  public.comic_public_relations
from anon, authenticated;

-- 4) Read-only boundary for client roles. service_role is intentionally NOT
--    revoked here: it keeps its existing (ALL) privileges on these views and
--    only gets SELECT re-asserted idempotently.
grant select on table
  public.comic_public_works,
  public.comic_public_chapters,
  public.comic_public_catalog,
  public.comic_public_adaptations,
  public.comic_public_kind_counts,
  public.comic_public_genre_counts,
  public.comic_public_aliases,
  public.comic_public_credits,
  public.comic_public_relations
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
  public.comic_public_relations
to service_role;

comment on view public.comic_public_catalog is
  'B3-E public catalog projection: comic_public_works plus confirmed Russian search aliases and confirmed public source-anime count. Inherits all B3-B/B3-C gates from comic_public_works. Runs as owner (security_invoker=false); client roles get SELECT only.';

-- 5) Post-condition guard: the migration is recorded as applied only if the
--    resulting boundary is exactly what is expected. Any failure raises and
--    rolls the whole migration back.
do $post_guard$
declare
  expected text[] := array[
    'comic_public_works',
    'comic_public_chapters',
    'comic_public_catalog',
    'comic_public_adaptations',
    'comic_public_kind_counts',
    'comic_public_genre_counts',
    'comic_public_aliases',
    'comic_public_credits',
    'comic_public_relations'
  ];
  base_tables text[] := array[
    'comic_works',
    'comic_chapters',
    'comic_adaptations',
    'comic_rights',
    'comic_reading_sources',
    'comic_aliases',
    'comic_credits',
    'comic_people',
    'comic_relations',
    'comic_external_ids',
    'comic_sync_runs',
    'comic_review_queue'
  ];
  v record;
  opts text[];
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

  if bad <> '' then
    raise exception 'comics public views post-condition failed: %', bad;
  end if;
end
$post_guard$;
