-- B5.4 / B3: restore definer semantics on the public Comics views.
--
-- Why: staging shows `security_invoker=on` on the nine public Comics views while
-- every B3 migration declares `security_invoker = false`. With invoker semantics
-- the caller (`anon`) needs SELECT on the base tables, which is revoked by design,
-- so PostgREST answers 401/42501 `permission denied for table comic_works` and
-- `/api/comics` fails closed with 503.
--
-- What this migration does:
--   1. re-applies `security_invoker = false` and `security_barrier = true` to the
--      nine existing public views (no view body is recreated, no gate is changed);
--   2. removes inherited write privileges from PUBLIC, anon and authenticated
--      (Supabase default privileges grant ALL on new public objects);
--   3. grants SELECT only to anon and authenticated, keeps service_role access.
--
-- What it does NOT do:
--   * no GRANT on base tables (`comic_works`, `comic_rights`, `comic_aliases`,
--     `comic_adaptations`, `comic_chapters`, `comic_reading_sources`, ...);
--   * no RLS policy changes;
--   * no predicate, column, function or trigger changes;
--   * no data changes.
--
-- Gates stay where they are: inside the view bodies (`approved`,
-- `published_at <= now()`, `title_ru_status`, `is_adult = false`,
-- `content_rating_status`, approved metadata right with `evidence_ref` and
-- `reviewed_by`, Russian aliases/chapters/sources, hidden anime titles).
--
-- Safe to re-run: every statement is idempotent, and the guard fails loudly if a
-- view is missing instead of silently leaving the boundary open.
--
-- Rollback: not automated on purpose. Returning to `security_invoker = on`
-- re-opens the 42501 defect unless base-table privileges are granted, which this
-- design forbids. Do it only as a deliberate redesign, never as a quick revert.

do $guard$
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
  missing text;
begin
  select string_agg(name, ', ' order by name) into missing
  from unnest(expected) as name
  where to_regclass('public.' || quote_ident(name)) is null;

  if missing is not null then
    raise exception 'comics public views are missing, refusing to run: %', missing;
  end if;
end
$guard$;

-- 1) Definer semantics, exactly as declared by the B3-A/B3-E/B3-F migrations.
--    Order is irrelevant here: the views are not recreated, so no dependency
--    between them changes.
alter view public.comic_public_works set (security_barrier = true, security_invoker = false);
alter view public.comic_public_chapters set (security_barrier = true, security_invoker = false);
alter view public.comic_public_catalog set (security_barrier = true, security_invoker = false);
alter view public.comic_public_adaptations set (security_barrier = true, security_invoker = false);
alter view public.comic_public_kind_counts set (security_barrier = true, security_invoker = false);
alter view public.comic_public_genre_counts set (security_barrier = true, security_invoker = false);
alter view public.comic_public_aliases set (security_barrier = true, security_invoker = false);
alter view public.comic_public_credits set (security_barrier = true, security_invoker = false);
alter view public.comic_public_relations set (security_barrier = true, security_invoker = false);

-- 2) Remove inherited write privileges. `revoke ... from public` alone is not
--    enough on Supabase: default privileges grant ALL directly to anon and
--    authenticated, so both roles must be named explicitly.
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

-- 3) Read-only boundary for client roles.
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
