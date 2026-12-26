# Public Comics views: owner-rights (SECURITY DEFINER) security audit

Date: 2026-12-25. Scope: the nine public `comic_public_*` views in `public`:

- `comic_public_works`, `comic_public_chapters`, `comic_public_catalog`
- `comic_public_adaptations`, `comic_public_kind_counts`, `comic_public_genre_counts`
- `comic_public_aliases`, `comic_public_credits`, `comic_public_relations`

Evidence is from staging project `lbuqkcwlvqfyfzwgokdu` (read-only snapshots of
2026-12-24) and from the repository migrations replayed on real PostgreSQL
(PGlite/WASM). Production `zroevqmqnsyglyodgunz` was **not** queried or changed.
The view bodies do not change in the Stage 3 repair: the reviewed staging
bodies are pinned by md5 and length in the migration and in the tests.

## Decision

The nine views are **owner-rights projections by design**:

```text
owner: postgres (superuser / BYPASSRLS)
security_invoker = false
security_barrier = true
```

This is an **accepted architectural exception** for the Supabase Advisor
finding `security_definer_view` (9 items). It is not a suppressed finding and
not an invitation to grant the base tables: the access-control boundary is the
SQL predicates and rights gates inside each view body plus the grants on the
view itself.

Why definer rights are required: client roles (`anon`, `authenticated`) have
**no** privileges and no RLS read policies on the twelve base content tables.
With `security_invoker = on`, PostgreSQL checks the caller's privileges and RLS
against those tables, so every public read fails with `42501 permission denied
for table comic_works` and `/api/comics` returns 503. Granting the base tables
to `anon` would expose drafts, unverified metadata, private rights and internal
notes. Neither is acceptable.

## Effective SQL boundary

| Object | anon | authenticated | PUBLIC | service_role |
| --- | --- | --- | --- | --- |
| each of the 9 `comic_public_*` views | SELECT only | SELECT only | none | all privileges kept (never reduced) |
| 12 base content tables | none | none | none | SELECT/INSERT/UPDATE/DELETE + RLS `service_all` as before |
| `comic_announcement_admin_queue` | none | none | none | service_role only |

Base content tables covered by the guard: `comic_works`, `comic_external_ids`,
`comic_aliases`, `comic_people`, `comic_credits`, `comic_relations`,
`comic_adaptations`, `comic_chapters`, `comic_reading_sources`, `comic_rights`,
`comic_sync_runs`, `comic_review_queue`.

The Stage 3 migration (`20261225000000_comics_public_views_definer_drift_repair.sql`)
pre-flights plain-view existence/type, owner `BYPASSRLS`, the pinned body of
every view, base-table type and the applying role, then sets reloptions and ACL
only. Its post-condition proves OID/owner/bodies are unchanged, client roles
have SELECT only, PUBLIC has nothing, `service_role` lost nothing, the twelve
base tables are still closed, and a live `SET ROLE anon` probe can count all
nine views while `SELECT` on `public.comic_works` fails with `42501`. Any
failed guard rolls the whole migration back.

`security_barrier = true` makes the owner-rights predicates run before any
user-supplied leaky function/operator from the caller's query; callers do not
filter or reorder the owner-rights base rows directly.

## Gate-by-gate audit

The table below lists the SQL conditions that must all hold before a row is
visible. Each condition is exercised by a positive fixture and by one or more
single-gate negatives in `tests/comics-public-views-definer-filters.test.ts`.

| View | Required SQL conditions | Never exposed |
| --- | --- | --- |
| `comic_public_works` | `publication_status = 'approved'`; `published_at IS NOT NULL AND published_at <= now()`; `title_ru IS NOT NULL`; `title_ru_status IN ('source_verified','editorially_verified')`; `is_adult = false`; `content_rating_status = 'verified_non_adult'`; `metadata_review_status = 'approved'`; an approved work-level `metadata` right (`reading_source_id IS NULL`, non-empty `evidence_ref`, non-empty `reviewed_by`, `reviewed_at IS NOT NULL`, `valid_from IS NULL OR valid_from <= current_date`, `valid_until IS NULL OR valid_until >= current_date`). `cover_url` is output only when an approved work-level `cover` right passes the same evidence/validity gate, otherwise `NULL`. | drafts and any non-approved/rejected/expired work; unpublished or future-dated works; works without a verified Russian title; adult works and works with unknown content rating; works without approved metadata review; works without a currently valid approved metadata right; covers without a valid cover right; internal keys, origin fields, rights/evidence rows, reviewer names and internal notes. |
| `comic_public_chapters` | All public-work gates above, applied to the joined work, plus `c.availability = 'public'`; `c.language = 'ru'`; `c.page_count > 0`; `c.published_at IS NULL OR c.published_at <= current_date`; `s.is_active`; `s.language = 'ru'`; `s.terms_review_status = 'approved'` with non-empty `terms_url`, `terms_checked_at` and non-empty `terms_reviewed_by`; `s.reading_mode = 'external_link'` with non-null `c.source_url` **and** a currently valid approved `chapter_link` right for `(work, source)`, **or** `s.reading_mode = 'permitted_embed'` with non-null `c.embed_url` **and** a currently valid approved `embed` right for `(work, source)`. `licensed_hosted` never matches. | hidden chapters; non-RU chapters or sources; zero-page chapters; future-dated chapters; missing `source_url`/`embed_url`; inactive sources; sources without approved terms/evidence; `licensed_hosted`; a right of the wrong type, missing, pending, rejected or outside its validity window; chapters of non-public works; internal source notes and raw payloads. |
| `comic_public_catalog` | Built strictly from `comic_public_works` (so every work gate applies); `search_aliases` aggregates only `is_public`, `language = 'ru'`, `alias_type IN ('alternative_title','official_russian','search_alias','transliteration')`, `verification_status IN ('source_verified','editorially_verified')` aliases. `source_anime_count` and `role` count only `is_public`, `direction = 'comic_is_source'` / `'anime_is_source'`, `confidence_level = 'confirmed'`, verified links to a **non-hidden** `titles` row. `role` prefers `source`, then `comic-by-anime`, else `related`. | non-public works; private, non-RU, unverified, candidate/rejected/conflict, original/native-title aliases; inferred/unknown/unverified/private adaptations; hidden anime titles; source counts or roles computed from different predicates (`role` and `source_anime_count` share the same gate). |
| `comic_public_adaptations` | Join to `comic_public_works`; join `titles` on `anilist_id = anime_id AND NOT hidden`; `ad.is_public`; `ad.verification_status IN ('source_verified','editorially_verified')`; `ad.confidence_level = 'confirmed'`; `ad.direction IN ('comic_is_source','anime_is_source')`. | inferred or unknown confidence; unknown direction; private, recorded, disputed or rejected links; hidden anime titles; links whose work is not public. |
| `comic_public_kind_counts` | `GROUP BY kind` over `comic_public_works` only. | counts or kinds from non-public works. |
| `comic_public_genre_counts` | `unnest(genres)` over `comic_public_works` only. | genres from non-public works. |
| `comic_public_aliases` | Join to `comic_public_works`; `a.is_public`; `a.language = 'ru'`; `a.alias_type IN ('alternative_title','official_russian','transliteration')`; verified `source_verified`/`editorially_verified`. | `search_alias` (catalog-only by contract), `original_title`/`native_title`, non-RU, private, unverified/candidate/rejected/conflict aliases, aliases of non-public works. |
| `comic_public_credits` | Join to `comic_public_works` and `comic_people`; `c.is_public`; `p.is_public`; credit and person verification in `source_verified`/`editorially_verified`; `p.name_status` in `source_verified`/`editorially_verified`; `c.role IN ('author','writer','artist','illustrator','original_creator')`; `p.display_name_ru IS NOT NULL`. Person provenance is also constrained by `comic_people` CHECKs (`source_identified` / `manually_verified`; unidentified buckets cannot be public). | credits of non-public works; private credits or people; recorded/disputed/rejected verification; `editor` and `other` roles; people without a verified Russian display name; canonical/source identifiers, source URLs and internal confidence. |
| `comic_public_relations` | `UNION ALL` of outgoing and incoming directions; `r.is_public`; verified `source_verified`/`editorially_verified`; both endpoints must exist in `comic_public_works`; related card fields are taken from that public projection (so its cover-right and publication gates apply). | private, recorded, disputed or rejected relations; relations with a non-public endpoint; internal relation source/evidence data. |

The views return public projection columns only; no base table's internal key,
origin source, rights evidence, reviewer identity, moderation note or raw
payload is projected. The filter tests check the exact visible row sets for
works, chapters, aliases, credits, relations and adaptations, the exact facets,
the catalog `role`/`source_anime_count`/`search_aliases`, and that all nine
views return byte-identical JSON snapshots for `postgres`, `anon` and
`authenticated` while direct base-table reads fail with `42501`.

## Advisor `security_definer_view`: accepted exception

Advisor reports the nine views as `security_definer_view` because they run
with owner rights. For these views that is the intended architecture:

1. base tables are closed to client roles, so there is no direct REST/table
   path to bypass the view predicates;
2. every publication, rights/evidence, adult, Russian-title, metadata-review,
   source-terms and chapter-right gate is enforced in SQL inside the view;
3. client grants on the views are SELECT-only; `PUBLIC` has none; `service_role`
   is not reduced;
4. the repair migration records the exception in `COMMENT ON VIEW` with
   `Do NOT set security_invoker=on` and the marker `Repaired by 20261225000000`.

If Advisor is configured to ignore/accept an item, the justification is this
document, not a claim that the finding is false.

## Multi-layer regression protection

| Layer | Artifact | What it proves |
| --- | --- | --- |
| Static migration scanner | `tests/comics-public-view-migration-guard.test.ts` | Walks every migration (comments stripped, string/dollar literals parsed) and fails on any `ALTER/CREATE VIEW ... security_invoker = on/true/1` for the nine names, including dynamic `EXECUTE` text. Fails on any `GRANT` of base `comic_*` tables or `ALL TABLES IN SCHEMA public` to `anon`/`authenticated`/`PUBLIC`. Verifies the Stage 3 migration structure: last migration, no event trigger, 9× `security_barrier=true` + `security_invoker=false`, revokes from both `PUBLIC` and clients, SELECT-only grants, no revoke from `service_role`, all 9 body hashes, 3 guard blocks, 9 comment markers, staging-only canary files and fail-closed host/key handling. |
| PGlite boundary + drift test | `tests/comics-public-view-definer-guard.test.ts` | On real PostgreSQL: 9/9 reloptions, `postgres` owner with `BYPASSRLS`, pinned md5/length bodies, SELECT-only client ACL, no PUBLIC ACL, closed base tables, comment marker; `anon`/`authenticated` read all 9 views and get `42501` on `comic_works` and on view writes; full drift (invoker on, barrier off, ALL grants to clients/PUBLIC/service_role) is healed 9/9 with OID/owner/bodies preserved, `service_role` all 7 privileges preserved and idempotent re-apply; missing view, non-view object, changed body, base-table grant and stray view-write grants fail loudly with full rollback. |
| PGlite content filters | `tests/comics-public-views-definer-filters.test.ts` | 26 seeded works, 18 chapters, aliases, people/credits, relations, adaptations, anime titles and facets. Proves the exact visible sets, one-gate negatives for every condition in the table above, `cover_url` projection, `search_alias` catalog-only behavior, confirmed-only catalog role/count, facet consistency, and identical full snapshots for `postgres`/`anon`/`authenticated` with direct base reads denied. |
| Existing contracts + audit | `tests/comics-public-view-invoker.test.ts`, `tests/comics-public-view-contract.test.ts`, `npm run comics:views:audit` | Regression coverage for invoker drift, confirmed-only adaptations, metadata-review gate, admin queue denial, hidden anime, future chapters, base grants and column leaks. |
| Remote canary | `scripts/comics-public-views-canary.mjs`, `.github/workflows/comics-public-views-canary.yml`, `npm run comics:views:canary` | After apply: real PostgREST as staging `anon` must return HTTP 200 JSON array for all nine views and HTTP 401 with SQLSTATE `42501` for `comic_works?select=id&limit=1`. Scheduled every 30 minutes + manual dispatch; refuses any origin other than `https://lbuqkcwlvqfyfzwgokdu.supabase.co` before reading the key; missing key or failed check exits 1 with `::error::` and a job-summary table. |
| Post-apply SQL check | read-only `db query` + artifacts in `_stage3-work` | Confirms 9/9 reloptions, owner, body md5/length, ACL, comment markers, closed base grants, ledger records the new version, and `cli_login_*` is absent after CLI use. |

CI wiring: `.github/workflows/rls.yml` job `comics-views-audit` runs the audit
and all five Vitest files above on every run. The remote canary is a separate
workflow and needs repository secrets `COMICS_CANARY_SUPABASE_ANON_KEY`
(required; the public anon key of staging) and optionally
`COMICS_CANARY_SUPABASE_URL` (defaults to the staging origin). No key is
hardcoded in the script or the workflow.

**Current evidence status (2026-12-25):** all local static/PGlite tests and the
audit are green. The remote PostgREST canary has **not** been run against
staging yet because the repair migration is not applied until separate
approval; the first canary run is a post-apply gate.

## Prohibitions and change procedure

Forbidden for these views and base tables:

- `ALTER VIEW public.comic_public_* SET (security_invoker = on|true)` or the
  equivalent inside `CREATE OR REPLACE VIEW ... WITH (...)` / `EXECUTE`;
- `GRANT ... ON public.comic_* TO anon|authenticated|PUBLIC` (including
  `ALL TABLES IN SCHEMA public`) and following the PostgREST hint
  `GRANT SELECT ON public.comic_works TO anon`;
- reducing `service_role` privileges on the views;
- changing a view body, its predicates, or its column list without updating
  this audit, the pinned reference hashes and every regression test.

Any change to a view body requires a new forward migration, a fresh backup of
staging, updated md5/length references in the migration guard and definer
tests, new positive/negative fixtures for any new gate, and a read-only
post-apply verification of all nine bodies/ACL. The existing repair migration
must never be edited after it is applied; create a new version instead.

## Monitoring and residual limits

- **Remote canary** runs every 30 minutes (and on demand) and fails the job on
  any view not returning HTTP 200 or on `comic_works` no longer returning
  401/42501. Configure GitHub failure notifications for the workflow.
- **Ledger caveat:** after `20261225000000` is applied, it is recorded in
  `supabase_migrations.schema_migrations`. A normal `supabase db push` will not
  re-run it on a later drift. Recovery from a new drift requires a **new**
  forward migration (new timestamp) with the same guards and pinned bodies,
  after a fresh backup and explicit approval; do not delete ledger rows blindly
  and do not edit the applied migration.
- **No event trigger** is installed. Such a trigger would run under the same
  privileged actor who can drop the trigger, and it would add an untested
  privileged failure point; it is evaluated separately.
- **Actor not identified.** The drift was external explicit `ALTER VIEW` under
  `postgres`, four episodes (2026-12-13 20:03 UTC; 2026-12-16 evening;
  2026-12-16 21:10 → 2026-12-22 22:14 UTC; 2026-12-22 22:54 → 2026-12-24 10:57
  UTC). The Supabase Support request for audit/database logs is drafted in
  `_stage3-work/support/SUPPORT_REQUEST_DRAFT.md`; no answer is required to ship
  the repair, but the actor still needs to be found to prevent recurrence.
- **Canary scope:** the HTTP canary proves the `anon` PostgREST path and the
  `comic_works` denial. It does not replace the PGlite ACL/role checks for
  `authenticated` and `service_role`, which run in CI on every change.
- **PGlite is PostgreSQL WASM, not PostgREST.** Header/JWT behavior is covered
  only after apply by the remote canary and staging checks.
- **Production is out of scope** for this change and this evidence set.
