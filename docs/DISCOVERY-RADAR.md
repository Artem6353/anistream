# AniNova Discovery Radar

## Scope and source safety

Radar stores candidate metadata only in the staging `discovery` schema. It does not write to the public catalog, the legacy B3 comics tables, or production hosting.

The first enabled source is Wikidata Query Service. Wikidata structured data is CC0/public domain. The adapter sends one sequential request at a time, uses a descriptive AniNova User-Agent, and respects `Retry-After` on 429/503 responses.

Before any external request, the runner verifies that the `discovery.sources` row for `wikidata` still has:
- `terms_review_status = approved`
- `metadata_allowed = true`
- `direct_api_allowed = true`
- `language_availability_allowed = false`

Russian labels are metadata only. They are not evidence of an available Russian translation, voiceover, official release, chapter, or legal reader source. Candidates enter with `metadata_status = needs_review` and `publication_review_status = pending_review`. Rights and `reader_eligible` are never set by this adapter.

AniList is excluded from bulk collection: its current terms prohibit hoarding/mass collection and use in competing same-nature anime/manga services without authorization. MangaDex is not enabled because its acceptable-use policy prohibits ads or paid services in applications using its API. Jikan is not used as a fallback; the project must not rely on an unavailable endpoint.

## Batch and resume contract

- Manual and scheduled runs accept 200–500 candidate rows; default is 300.
- The budget is split across anime, comics (manga/manhwa/manhua/webtoon/comic series), and novels.
- Wikidata pages are limited to 100 result rows and fetched sequentially.
- Each domain keeps its own last-QID keyset cursor in `discovery.search_state`.
- Cursors are advanced only after candidate rows and observations are persisted.
- Duplicate works use `canonical_key = wikidata:QID`.
- New or changed metadata payloads are appended to `discovery.observations`.
- Run counters and checkpoints are recorded in `discovery.runs`.
- Partial runs keep their cursor for the next six-hour cycle.

The target is a candidate-processing budget, not a promise that every run will create 200–500 new work rows. Existing records and records without usable labels are counted separately.

## RPC prerequisite (architecture B)

The `discovery` schema is intentionally **not** exposed to the Supabase Data API (`PGRST106` for direct `discovery.*` requests is expected and stays in place). Direct PostgREST table access — `supabase.schema("discovery").from(...)` or `/rest/v1/<table>` with `Accept-Profile: discovery` — is not used anywhere. Do not expose `discovery` to `anon` or `authenticated` to make the workflow green.

All reads and writes go through ten `SECURITY DEFINER` functions in `public` (the schema exposed by the Data API), defined by the forward migration `supabase/migrations/20261230010000_discovery_rpc_architecture_b.sql` (rollback: `supabase/rollback/20261230010000_discovery_rpc_architecture_b_rollback.sql`). This version follows the observed staging ledger head and the Comics M1 migration pair; see [the staging baseline note](DISCOVERY-STAGING-BASELINE.md) before applying it.

- `public.discovery_rpc_source_get`, `discovery_rpc_search_state_get`, `discovery_rpc_search_state_save`
- `public.discovery_rpc_run_create`, `discovery_rpc_run_update`
- `public.discovery_rpc_works_find`, `discovery_rpc_works_create`, `discovery_rpc_works_touch`
- `public.discovery_rpc_observations_find`, `discovery_rpc_observations_create`

Every RPC rejects callers whose PostgREST JWT role is not `service_role`; `EXECUTE` is revoked from `PUBLIC`, `anon` and `authenticated` and granted only to `service_role`. Two internal helpers (`discovery_rpc_assert_caller`, `discovery_rpc_assert_source_approved`) have `EXECUTE` revoked from every API role. RPCs accept no table/column names or SQL fragments and only touch `discovery.sources`, `search_state`, `runs`, `works`, `observations`.

The migration is applied manually by the project owner on staging only; this automation does not change Data API settings, grants, RLS or exposed schemas. If the RPCs are missing or not executable by `service_role`, preflight fails and the radar does not start, does not write, and makes no external source requests.

## Environment and command

Required Actions secrets:
- `NEXT_PUBLIC_SUPABASE_URL` (or `SUPABASE_URL`) — must point to `lbuqkcwlvqfyfzwgokdu`
- `SUPABASE_SERVICE_KEY` — server-only staging key

The script rejects every Supabase project ref except `lbuqkcwlvqfyfzwgokdu`. All database calls go through `supabase.rpc("discovery_rpc_*")` in `public`; the runner reads `sources`, `search_state`, `works` and `observations` and writes only `runs`, `search_state`, `works`, and `observations` through those RPCs. The complete list of allowed function names lives in `scripts/discovery/rpc.mjs`; any other function name is rejected before a request is sent.

Legacy workflows that can write to the public catalog, video-source tables, push tables, or Upstash are manual-only or guarded by repository variables. Production health, uptime, scheduled E2E, catalog/episode sync, push delivery, and the old hydration schedule are paused while hosting and non-discovery automation are under review.

```bash
node scripts/discovery/preflight.mjs
node scripts/discovery/radar.mjs --limit 300
npm test -- tests/discovery-rpc.test.ts tests/discovery-radar.test.ts
```

Preflight (`scripts/discovery/preflight.mjs`, workflow `discovery-staging-preflight.yml`) performs a single read-only `POST /rest/v1/rpc/discovery_rpc_source_get` with the staging service key and requires exactly one `wikidata` row in the metadata-only approved state. The radar runs the same check before any write and before any external Wikidata request; a failed preflight aborts the run.

<<<<<<< HEAD
The radar's GitHub workflow (`discovery-radar.yml`) is manual-only (`workflow_dispatch`) until preflight passes on staging; its automatic six-hour cron stays disabled until then. It never invokes a deployment, host health check, or public-catalog mutation. Writes remain metadata-only: new works enter as `publication_review_status = pending_review`, `metadata_status = needs_review`, `release_status = unknown`.
=======
The radar's GitHub workflow (`discovery-radar.yml`) is manual-only (`workflow_dispatch`) until preflight passes on staging; its automatic six-hour cron stays disabled until then. It never invokes a deployment, host health check, or public-catalog mutation. Writes remain metadata-only: new works enter as `publication_review_status = pending_review`, `metadata_status = needs_review`, `release_status = unknown` (or the AniList status mapping).

## Tests and evidence levels

- `tests/discovery-dedup.test.ts` — pure unit tests of identity derivation, decision levels, merge patch, fixed point and in-batch dedupe (UNIT).
- `tests/discovery-radar.test.ts` — Wikidata query builder (including the two live WDQS constraints), parsing, retry/budget behaviour, AniList adapter (UNIT).
- `tests/discovery-rpc.test.ts` — RPC wrapper, fail-closed behaviour and radar pipeline over an in-memory stub (UNIT).
- `tests/discovery-migration-order.test.ts` — migration numbering, candidate mirror bytes, rollback presence (STATIC).
- `tests/discovery-rpc-sql.test.ts` — the 14 SECURITY DEFINER RPCs (12 ingestion RPCs exposed through `createDiscoveryRpc` + the 2 W5.2 re-key RPCs called by direct SQL), roles/grants and `persistCandidateBatch` end-to-end against **real PostgreSQL** via PGlite with the full migration chain (LOCAL_INTEGRATION: real SQL functions and roles, but no Supabase/PostgREST/HTTP layer and no staging data).
- `tests/discovery-rekey.test.ts` — W5.2 planner and CLI unit tests: statuses, manifest determinism/hash, verify/tamper detection, duplicate/dependency checks, rollback plan, RPC payloads (UNIT + spawned CLI).
- `tests/discovery-rekey-sql.test.ts` — W5.2 re-key against **real PostgreSQL** (PGlite): caller guard, grants/RLS of the audit table, atomic 100-work re-key and rollback, audit rows, idempotency, conflicts (23505/23503/55000/22023) and Radar Scenarios A–G (LOCAL_INTEGRATION).

None of these is staging evidence: staging validation (applying migrations, dry-run, canary, batch, re-run idempotency, counts) is tracked separately and is only recorded as STAGING_LIVE after it actually ran on `lbuqkcwlvqfyfzwgokdu`.


## Legacy `anilist:<id>` works — manual review only

The 2026-12-30 staging run created 100 AniList works with the legacy canonical key `anilist:<id>` (50 anime, 50 manga, no `external_ids`, no `dedup_review`). The current adapter emits `anilist:<anime|manga>:<id>`, so these rows never match a new candidate by canonical key. They were NOT auto-merged or re-keyed.

- `scripts/discovery/legacy-anilist-review.mjs` — pure read-only planner: classifies legacy works as `manual-rekey-review` (proposed typed key), `manual-merge-review` (only when a typed work with the same family and id already exists) or `manual-review` (media_type is neither anime nor manga). Identity comes only from the canonical key, typed external IDs and `public.titles.anilist_id` — never from titles. Every item carries `auto_merge: false`, a rollback string, `requires_backup` and `requires_owner_approval`.
- `scripts/discovery/legacy-anilist-review-cli.mjs --snapshot=<json> --out=<json> [--md=<md>]` — writes the JSON/Markdown review plan from a SELECT-only snapshot; no network calls and no database writes.
- Snapshot result (2027-01-01): 100 legacy works, 0 typed duplicates, 50 catalog matches by `anilist_id`, all 100 `manual-rekey-review`. Applying the plan is an owner-approved forward migration after a fresh backup + PITR/restore rehearsal.

## W5.2 legacy AniList re-key package (prepared, not applied)

The manual review plan was turned into an executable, audited package (code commit `5f1eddc`):

- Migration `supabase/migrations/20261232000000_discovery_works_rekey.sql`: audit table `discovery.works_canonical_key_history` (RLS, service_role only) + `discovery_rpc_works_rekey_legacy_anilist(jsonb, text)` and `discovery_rpc_works_rekey_rollback_legacy_anilist(jsonb, text)` (SECURITY DEFINER, pinned `search_path`, EXECUTE only for service_role, one atomic transaction per batch, 1..100 items). Rollback file drops only the two functions. The 12-name ingestion allow-list in `scripts/discovery/rpc.mjs` is unchanged.
- Planner `scripts/discovery/legacy-anilist-rekey.mjs` + `-cli.mjs` (read-only; `--plan`, `--verify`, `--manifest`, `--check-duplicates`, `--check-dependencies`, `--rollback-plan`, `--validate-snapshot`; no network, no database access).
- Manifest `_local-work/w5-legacy-anilist-rekey-manifest.json`/`.md`: 100 records, all `READY`, `expected_updated_count 100`, source snapshot SHA-256 `25bb5460…7b78`, `update_scope ["canonical_key"]`, `auto_merge false`, `requiresBackup true`, `requiresOwnerApproval true`. `--verify` matches the evidence; rollback plan covers 100 items.
- Radar behaviour is proven in PGlite (Scenarios A–G in `tests/discovery-rekey-sql.test.ts`): before re-key a typed candidate creates a duplicate, after re-key it is an exact merge; same title with a different AniList id is `strong` and never merges; rollback restores the duplicate problem.
- Details: `docs/DISCOVERY_LEGACY_ANILIST_RECONCILIATION.md` and `docs/DISCOVERY_CANONICAL_KEY_DEPENDENCY_AUDIT.md`.
- **Not applied:** staging `lbuqkcwlvqfyfzwgokdu` has 0 changes; apply is BLOCKED until fresh backup + restore rehearsal/PITR and explicit owner approval.
>>>>>>> 8209111 (docs(discovery): W5.2 re-key reconciliation package, dependency audit, risk register)
