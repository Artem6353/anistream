-- B5.4 / B3 Stage 3 forward-repair: return the nine public Comics views to
-- owner-rights (definer) semantics after the recurring `security_invoker = on`
-- drift, and re-assert the read-only client boundary.
--
-- Background (staging `lbuqkcwlvqfyfzwgokdu`, see ANINOVA_STAGE2_INVESTIGATION_REPORT.md):
--   * the nine views are deliberately SECURITY DEFINER projections owned by
--     `postgres` (BYPASSRLS): the publication, rights/evidence, adult/RU-title
--     gates live inside the view bodies and the base tables are closed to
--     `anon` / `authenticated`. Supabase Advisor `security_definer_view` (9 ERRORs)
--     is an ACCEPTED EXCEPTION for these views, documented in
--     docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md;
--   * the drift was four episodes of external, explicit
--     `ALTER VIEW public.comic_public_* SET (security_invoker = on)` executed
--     under `postgres` (13.12 20:03 UTC; 16.12 evening; 16.12 21:10 -> 22.12 22:14;
--     22.12 22:54 -> 24.12 10:57). With invoker semantics `anon` needs SELECT on
--     the base tables, which is revoked by design, so PostgREST answers
--     401/42501 `permission denied for table comic_works` and /api/comics fails
--     closed with 503. The actor has not been identified yet (Support logs
--     requested separately);
--   * previous one-shot repairs (20261214120000, 20261222221934) were reverted
--     by the same external actor. 20261214120000 and 20261222221934 are already
--     recorded in supabase_migrations.schema_migrations, so `supabase db push`
--     skips them and cannot heal a new drift.
--
-- Design rules (do not weaken):
--   * `security_invoker = on` / `security_invoker = true` on these views is
--     FORBIDDEN; the "fix" `GRANT SELECT ON public.comic_* TO anon` is FORBIDDEN;
--     never reduce `service_role` privileges on these views;
--   * the gates are enforced in SQL (view bodies), not only in the UI;
--   * NO event trigger is installed here. An event trigger is run by a
--     privileged actor that can drop the trigger itself; it is evaluated
--     separately and is not part of this fix.
--
-- What this migration does (idempotent, single transaction, no view body change):
--   1. pre-flight guard: all nine objects must exist in `public` as plain views
--      (`relkind = 'v'`), owned by a superuser/BYPASSRLS role, their stored
--      body (`pg_get_viewdef(oid, true)`) must match the reviewed staging
--      reference (md5 + length, 9/9), the twelve base content tables must be
--      plain tables, and the applying role must be able to SET ROLE anon;
--   2. snapshots oid, owner, body hash and the service_role privilege vector
--      into a temporary table (pg_temp), so the post-condition can prove that
--      nothing except reloptions/ACL changed and that service_role lost nothing;
--   3. re-applies `security_barrier = true, security_invoker = false` to the
--      nine views without recreating their bodies (no gate, column, predicate,
--      function or trigger changes; dependencies and OIDs stay intact);
--   4. revokes ALL privileges on the nine views from PUBLIC and from both
--      client roles (Supabase default privileges grant ALL on new objects);
--   5. grants SELECT only to anon and authenticated, and re-asserts SELECT for
--      service_role without revoking anything from it;
--   6. sets a COMMENT ON VIEW on all nine views recording the definer
--      exception and the repair marker;
--   7. post-condition guard (fails loudly and rolls the migration back):
--      oid/owner/body unchanged, reloptions = barrier on + invoker off,
--      anon/authenticated get SELECT only, PUBLIC gets nothing, service_role
--      kept every privilege it had before, the twelve base tables have no
--      direct client privileges, and a live probe as `anon` can count rows in
--      all nine views while a direct SELECT on `public.comic_works` is denied
--      with 42501.
--
-- What it does NOT do:
--   * no GRANT on base tables (`comic_works`, `comic_rights`, `comic_aliases`,
--     `comic_adaptations`, `comic_chapters`, `comic_reading_sources`, ...);
--   * no RLS policy changes; user tables `comic_library_entries` and
--     `comic_reading_history` keep their own grants/policies untouched;
--   * no data changes, no view body changes, no changes to earlier migrations;
--   * no privilege reduction for `service_role`;
--   * no event trigger.
--
-- Rollback: not automated on purpose. Returning to `security_invoker = on`
-- re-opens the 42501 defect unless base-table privileges are granted, which
-- this design forbids. Do it only as a deliberate redesign, never as a quick
-- revert.

-- 1) Pre-flight guard: plain views, definer-capable owner, reviewed bodies.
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
    raise exception 'comics public views definer drift repair pre-flight failed (expected 9 plain views owned by a BYPASSRLS role): %', bad;
  end if;

  select string_agg(name || ' (' ||
           case when c.oid is null then 'missing'
                when c.relkind <> 'r' then 'relkind=' || c.relkind::text
                else 'ok' end || ')', ', ' order by name)
    into bad
  from unnest(base_tables) as name
  left join pg_namespace n on n.nspname = 'public'
  left join pg_class c on c.relnamespace = n.oid and c.relname = name
  where c.oid is null or c.relkind <> 'r';

  if bad is not null then
    raise exception 'comics public views definer drift repair pre-flight failed (expected 12 base tables): %', bad;
  end if;

  if not pg_has_role(current_user, 'anon', 'MEMBER')
     or not pg_has_role(current_user, 'authenticated', 'MEMBER') then
    raise exception 'comics public views definer drift repair pre-flight failed (applying role % cannot SET ROLE anon/authenticated for the read probe)', current_user;
  end if;
end
$pre_guard$;

-- 1b) Pre-flight guard: the stored view bodies must be byte-identical to the
--     reviewed staging reference (pg_get_viewdef(oid, true), md5 + length).
--     A changed body means somebody redefined a projection outside the
--     reviewed F1/F2 migrations: refuse to "heal" reloptions around it.
do $body_guard$
declare
  bad text;
begin
  select string_agg(
           name || ' (' ||
           case
             when c.oid is null then 'missing'
             when md5(pg_get_viewdef(c.oid, true)) is distinct from def_md5 then
               'body md5=' || coalesce(md5(pg_get_viewdef(c.oid, true)), 'null')
             when length(pg_get_viewdef(c.oid, true)) <> def_len then
               'body len=' || length(pg_get_viewdef(c.oid, true))::text
             else 'ok'
           end || ')',
           ', ' order by name)
    into bad
  from (values
    ('comic_public_works',        '4ca59d0f7cced0e3ba3e352b38f2aaa3', 1678),
    ('comic_public_chapters',     '5ac567434dc17fb820f5647403833b98', 3177),
    ('comic_public_catalog',      'e9ff8a6a5be675dc6718ccfeada6dc3c', 2319),
    ('comic_public_adaptations',  'd65a97f45144f971e4c7ef81a0ee9e4f',  635),
    ('comic_public_kind_counts',  '783e88325d67093610feff901404268e',   95),
    ('comic_public_genre_counts', 'ebd9b1033179639cf8fcd27a6587299c',  151),
    ('comic_public_aliases',      'd43ad739156c84bb564364f7ba0179cd',  380),
    ('comic_public_credits',      'ce3adb8c494a87b532bc6420e2d1a6a6',  679),
    ('comic_public_relations',    'add7f306843395243f451ae20c101cc2', 1038)
  ) as t(name, def_md5, def_len)
  left join pg_namespace n on n.nspname = 'public'
  left join pg_class c on c.relnamespace = n.oid and c.relname = t.name
  where c.oid is null
     or c.relkind <> 'v'
     or md5(pg_get_viewdef(c.oid, true)) is distinct from t.def_md5
     or length(pg_get_viewdef(c.oid, true)) <> t.def_len;

  if bad is not null then
    raise exception 'comics public views definer drift repair pre-flight failed (view bodies differ from the reviewed reference; refusing to alter them): %', bad;
  end if;
end
$body_guard$;

-- 2) Snapshot the before-state (transaction-local; dropped after the guard).
drop table if exists pg_temp.comics_public_views_definer_drift_before;

create temp table pg_temp.comics_public_views_definer_drift_before as
select c.relname::text as relname,
       c.oid as reloid,
       c.relowner as owner_oid,
       md5(pg_get_viewdef(c.oid, true)) as def_md5,
       length(pg_get_viewdef(c.oid, true)) as def_len,
       has_table_privilege('service_role', c.oid, 'SELECT') as svc_select,
       has_table_privilege('service_role', c.oid, 'INSERT') as svc_insert,
       has_table_privilege('service_role', c.oid, 'UPDATE') as svc_update,
       has_table_privilege('service_role', c.oid, 'DELETE') as svc_delete,
       has_table_privilege('service_role', c.oid, 'TRUNCATE') as svc_truncate,
       has_table_privilege('service_role', c.oid, 'REFERENCES') as svc_references,
       has_table_privilege('service_role', c.oid, 'TRIGGER') as svc_trigger
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in (
    'comic_public_works',
    'comic_public_chapters',
    'comic_public_catalog',
    'comic_public_adaptations',
    'comic_public_kind_counts',
    'comic_public_genre_counts',
    'comic_public_aliases',
    'comic_public_credits',
    'comic_public_relations'
  )
  and c.relkind = 'v';

-- 3) Definer semantics and barrier. Bodies are not recreated: this is the only
--    statement that touches reloptions, so no gate/column/predicate changes.
alter view public.comic_public_works set (security_barrier = true, security_invoker = false);
alter view public.comic_public_chapters set (security_barrier = true, security_invoker = false);
alter view public.comic_public_catalog set (security_barrier = true, security_invoker = false);
alter view public.comic_public_adaptations set (security_barrier = true, security_invoker = false);
alter view public.comic_public_kind_counts set (security_barrier = true, security_invoker = false);
alter view public.comic_public_genre_counts set (security_barrier = true, security_invoker = false);
alter view public.comic_public_aliases set (security_barrier = true, security_invoker = false);
alter view public.comic_public_credits set (security_barrier = true, security_invoker = false);
alter view public.comic_public_relations set (security_barrier = true, security_invoker = false);

-- 4) Remove inherited privileges from PUBLIC and from both client roles.
--    `revoke ... from public` alone is not enough on Supabase: default
--    privileges grant ALL directly to anon and authenticated, so both roles
--    must be named explicitly. service_role is NOT touched here.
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

-- 5) Read-only boundary for client roles. service_role only gets SELECT
--    re-asserted idempotently; nothing is revoked from it.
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

-- 6) Record the architectural decision on every view, so the next person who
--    opens Advisor or the SQL editor sees that security_definer_view is an
--    accepted exception and that security_invoker=on is forbidden here.
comment on view public.comic_public_works is
  'Public Comics card projection. Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN: publication, rights/evidence, metadata-review, adult and Russian-title gates live in this view body; base tables are closed to anon/authenticated. Supabase Advisor security_definer_view is an accepted exception (docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md). Do NOT set security_invoker=on and do NOT grant base tables to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_chapters is
  'Public Comics chapter projection. Runs with owner rights (security_invoker=false, security_barrier=true) BY DESIGN: inherits all comic_public_works gates and adds public/RU chapter, active RU source, approved terms and chapter_link/embed right gates in this view body. Supabase Advisor security_definer_view is an accepted exception (docs/comics/PUBLIC_VIEW_DEFINER_SECURITY.md). Do NOT set security_invoker=on and do NOT grant base tables to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_catalog is
  'B3-E public catalog projection: comic_public_works plus confirmed Russian search aliases, confirmed public source-anime count and a role computed from confirmed relations only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on; keep base tables closed to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_adaptations is
  'B3-E public relation projection. Requires is_public, source/editorial verification, confidence_level=confirmed, direction in (comic_is_source, anime_is_source), a public work and a non-hidden anime title. Never returns inferred/unknown or disputed/rejected relations. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on; keep base tables closed to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_kind_counts is
  'B3-E public facet: kind counts over comic_public_works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on; keep base tables closed to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_genre_counts is
  'B3-E public facet: genre counts over comic_public_works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on; keep base tables closed to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_aliases is
  'B3-F public detail projection: verified public Russian alternative titles of public works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on; keep base tables closed to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_credits is
  'B3-F public detail projection: verified public Russian credits (safe roles only) of public works only. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on; keep base tables closed to client roles. Repaired by 20261225000000.';
comment on view public.comic_public_relations is
  'B3-F public detail projection: verified public comic-to-comic relations where both endpoints are public works. Runs as owner (security_invoker=false, security_barrier=true) BY DESIGN; Advisor security_definer_view is an accepted exception. Client roles get SELECT only. Do NOT set security_invoker=on; keep base tables closed to client roles. Repaired by 20261225000000.';

-- 7) Post-condition guard: the migration is recorded as applied only if the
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
  b record;
  opts text[];
  cur_oid oid;
  cur_owner oid;
  cur_md5 text;
  cur_len int;
  bad text := '';
  cnt bigint;
  -- Role that invoked the migration. Restored explicitly after the anon probe:
  -- Supabase CLI applies linked-project migrations after
  -- SET SESSION ROLE postgres from its temporary cli_login_* role, and a plain
  -- RESET ROLE inside a DO block would fall back to that login role (which is
  -- not the owner of the temp snapshot created above), failing the final DROP.
  apply_role name := current_user;
begin
  for v in select name from unnest(expected) as name loop
    select * into b
    from pg_temp.comics_public_views_definer_drift_before
    where relname = v.name;

    select c.oid, c.relowner, c.reloptions,
           md5(pg_get_viewdef(c.oid, true)),
           length(pg_get_viewdef(c.oid, true))
      into cur_oid, cur_owner, opts, cur_md5, cur_len
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = v.name;

    if b.relname is null then
      bad := bad || format('%s: not in before-snapshot; ', v.name);
      continue;
    end if;

    if cur_oid is distinct from b.reloid then
      bad := bad || format('%s: oid changed; ', v.name);
    end if;
    if cur_owner is distinct from b.owner_oid then
      bad := bad || format('%s: owner changed; ', v.name);
    end if;
    if cur_md5 is distinct from b.def_md5 then
      bad := bad || format('%s: body changed; ', v.name);
    end if;
    if cur_len is distinct from b.def_len then
      bad := bad || format('%s: body length changed; ', v.name);
    end if;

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

    -- service_role must keep every privilege it had before the migration.
    if (b.svc_select and not has_table_privilege('service_role', format('public.%I', v.name), 'SELECT'))
       or (b.svc_insert and not has_table_privilege('service_role', format('public.%I', v.name), 'INSERT'))
       or (b.svc_update and not has_table_privilege('service_role', format('public.%I', v.name), 'UPDATE'))
       or (b.svc_delete and not has_table_privilege('service_role', format('public.%I', v.name), 'DELETE'))
       or (b.svc_truncate and not has_table_privilege('service_role', format('public.%I', v.name), 'TRUNCATE'))
       or (b.svc_references and not has_table_privilege('service_role', format('public.%I', v.name), 'REFERENCES'))
       or (b.svc_trigger and not has_table_privilege('service_role', format('public.%I', v.name), 'TRIGGER')) then
      bad := bad || format('%s: service_role lost a privilege; ', v.name);
    end if;
    if not has_table_privilege('service_role', format('public.%I', v.name), 'SELECT') then
      bad := bad || format('%s: service_role has no SELECT; ', v.name);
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

  -- Live read probe as `anon`: every view must answer through owner rights
  -- (definer), while a direct SELECT on a base table must fail with 42501.
  if bad = '' then
    begin
      execute 'set role anon';
      for v in select name from unnest(expected) as name loop
        execute format('select count(*)::bigint from public.%I', v.name) into cnt;
      end loop;
      begin
        execute 'select count(*)::bigint from public.comic_works' into cnt;
        bad := bad || 'anon can read base table comic_works directly; ';
      exception when insufficient_privilege then
        null;
      end;
      execute format('set role %I', apply_role);
    exception when others then
      begin
        execute format('set role %I', apply_role);
      exception when others then
        null;
      end;
      bad := bad || 'anon read probe failed: ' || sqlerrm || '; ';
    end;
  end if;

  if bad <> '' then
    raise exception 'comics public views definer drift repair post-condition failed: %', bad;
  end if;
end
$post_guard$;

drop table if exists pg_temp.comics_public_views_definer_drift_before;
