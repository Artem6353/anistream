# B3-E Comics public-view security audit

Date: 2026-12-05. Scope: the six public Comics views and the announcement admin
view created by the B3-B/B3-C/B3-E migrations. No production database was
queried or changed.

## Evidence level

The audit runs against real PostgreSQL (PGlite/WASM) with the Supabase-shaped
bootstrap (auth, anon, authenticated, service_role) and the same view SQL as the
migrations. It is **not** a Supabase stack and **not** PostgREST. The CI job
additionally starts a real local Supabase stack and runs the RLS matrix and HTTP
contracts; those are the only checks that exercise PostgREST/JWT behavior.

Command: npm run comics:views:audit.

## Effective boundary

All six public views use:

~~~text
security_invoker = false
security_barrier = true
~~~

They are owned by the migration role, so base-table RLS does not apply to their
reads. The boundary is therefore:

1. the view WHERE predicates and rights/evidence gates; and
2. grants on the view itself.

Verified with has_table_privilege:

| Object | anon SELECT | authenticated SELECT | PUBLIC SELECT |
| --- | --- | --- | --- |
| comic_public_works | yes | yes | no |
| comic_public_chapters | yes | yes | no |
| comic_public_catalog | yes | yes | no |
| comic_public_adaptations | yes | yes | no |
| comic_public_kind_counts | yes | yes | no |
| comic_public_genre_counts | yes | yes | no |
| comic_announcement_admin_queue | no | no | no |

The admin queue is granted only to service_role; an anon query is rejected.
The base tables comic_works, comic_chapters, comic_adaptations, comic_rights,
comic_reading_sources, and comic_aliases have no anon/authenticated SELECT
grant.

## Adversarial checks

A draft work was given a fully-formed public-looking chapter and approved
metadata/chapter_link rights. The public chapter and kind facets still returned
only the one approved seed work; the draft was not projected.

The audit also checks that public projections do not expose internal_key,
origin_source_name, content_rating_source, rights, evidence_ref, reviewed_by,
or raw_payload, and that kind-facet sums and catalog row counts equal the
public-work count.

## Findings

### F1 - hidden anime title was advertised (fixed)

Before the fix, comic_public_adaptations joined public.titles only by
anilist_id; comic_public_catalog used the same existence check for
source_anime_count and role. A title marked hidden = true (for example, a
DMCA-hidden anime) still produced a public adaptation row and could label a
comic as source/comic-by-anime.

Regression proof: a public adaptation produced one anon row before hiding the
title; after update public.titles set hidden = true, the same query produced
zero rows and the catalog role fell back to related with
source_anime_count = 0.

Fix: supabase/migrations/20261128_comics_b3e_read_integration.sql adds
and not t.hidden to all three titles existence checks and to the
comic_public_adaptations join.

### F2 - future-dated public chapter was visible (fixed)

A chapter with availability = 'public' and published_at = current_date + 30 was
visible immediately. availability is an editorial switch, but a future release
date is a release-time decision too.

Regression proof: before the fix the anon query returned one row; after the fix
it returns zero. A chapter with published_at is null remains visible, matching
the existing seed contract.

Fix: supabase/migrations/20261125_comics_b3c_quality_relations.sql adds
and (c.published_at is null or c.published_at <= current_date) to the
public-chapter view.

### F3 - intentional definer views (accepted, guarded)

security_invoker = false is intentional for a public projection that must apply
rights gates before base RLS. It is safe only because the view predicates,
revokes, and grants are tested. comics:views:audit is now a CI gate so a future
grant or predicate regression cannot silently pass.

## Residual limits

- PGlite is real PostgreSQL, not PostgREST. Header parsing, JWT claims, and
  PostgREST's select/Range/Prefer behavior are covered by the Vitest HTTP
  contracts and the local Supabase CI job, not by this script.
- The audit uses fixture rows. It proves the predicates and grants, not the
  production data distribution.
- No staging project exists; no remote RLS or Auth behavior was tested.

## Stage 3 addendum (2026-12-25): nine owner-rights views

The boundary was re-audited for all nine `comic_public_*` views after the
recurring `security_invoker = on` drift on staging. See
[PUBLIC_VIEW_DEFINER_SECURITY.md](PUBLIC_VIEW_DEFINER_SECURITY.md) for the
gate-by-gate audit, the accepted Advisor `security_definer_view` exception,
the multi-layer regression tests and the remote canary. F3 remains accepted,
not waived: `security_invoker = on` on these views and direct grants on the
base tables are forbidden.
