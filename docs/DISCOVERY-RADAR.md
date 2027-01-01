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

### AniList phase (secondary source, terms-aware)

AniList runs only after `discovery_rpc_source_get` returns an **approved** row for `anilist` (`terms_review_status = approved`, `metadata_allowed = true`, `direct_api_allowed = true`). Without that row the phase is recorded as `skipped_not_approved` and no AniList request is sent.

The phase is deliberately small: at most **one popular page of 50 items per media type (anime, manga) per run**, sequential requests (one snapshot per second, no parallel pages, no deep pagination loops). Its own cursor (`cursor.anilist_next`) is stored in the shared search-state checkpoint next to the Wikidata per-domain QID cursors, and a run can resume from it. `scripts/discovery/anilist-sync.mjs` is a thin resume-only wrapper around the radar run; it does not add any collection mode. Every AniList candidate enters as `metadata_status = needs_review`, `publication_review_status = pending_review` with `license = "AniList terms"`, `usage_scope = "metadata_only"`.

### Wikidata live findings (2026-12-31)

Two live WDQS behaviours shaped the query builder in `scripts/discovery/wikidata.mjs`; both are covered by `tests/discovery-radar.test.ts`:

- `MIN(?sitelink*)` over the sitelinks path triggers HTTP 500 `StackOverflowError` in WDQS static analysis. The query now uses `SAMPLE(?sitelink*)` (one arbitrary sitelink per language is enough for metadata provenance).
- `wdt:P31/wdt:P279*` for comics/novels made WDQS drop the connection (`UND_ERR_SOCKET` / fetch failed) even at `LIMIT 3`. The query now uses a direct `?item wdt:P31 ?class` check against the explicit class list (which already contains Q21198342, Q754669, Q7978994, Q8274, Q747381 and others). **Coverage compromise:** items whose `P31` is a deeper subclass not present in the explicit list are no longer returned; the list is the place to add classes when a gap is found.

`UND_ERR_SOCKET` / "fetch failed" from WDQS is treated as a transient network/server failure: the page fetch retries and the run budget bounds the retries; it is not treated as an empty result.

## Batch and resume contract

- Manual and scheduled runs accept 200–500 candidate rows; default is 300.
- The budget is split across anime, comics (manga/manhwa/manhua/webtoon/comic series), and novels.
- Wikidata pages are limited to 100 result rows and fetched sequentially.
- Each domain keeps its own last-QID keyset cursor in `discovery.search_state`.
- Cursors are advanced only after candidate rows and observations are persisted.
- Duplicate works use `canonical_key = wikidata:QID`; AniList works use `canonical_key = anilist:<anime|manga>:<id>` (the media family is part of the key, so an AniList anime id and manga id never share a work).
- New or changed metadata payloads are appended to `discovery.observations`.
- Run counters and checkpoints are recorded in `discovery.runs`.
- Partial runs keep their cursor for the next six-hour cycle.

The target is a candidate-processing budget, not a promise that every run will create 200–500 new work rows. Existing records and records without usable labels are counted separately.

## Persistence pipeline (W4)

`persistCandidateBatch(call, candidates, observedAt, { sourceKey, threshold })` in `scripts/discovery/radar.mjs`:

1. **Raw dedupe + quality gate** — candidates are deduplicated by canonical key and filtered (canonical key shape, non-empty title ≤ 500, media type, metadata size ≤ 16 KiB). Rejected rows are counted as `invalid` and never reach SQL.
2. **Canonical-key lookup** — `discovery_rpc_works_find` by canonical keys (chunks of 200).
3. **Cross-source identity resolution** — only identities belonging to ANOTHER source are sent to `discovery_rpc_works_resolve` (e.g. AniList `idMal` → `mal_anime`; Wikidata `P4086/P4087/P8729/P8731` → `mal_*` / `anilist_*`). Results are attributed **per identity**: a work resolved through one candidate's MAL id is compared only with candidates that carry the same identity, never with unrelated candidates of the batch.
4. **Decision pass (sequential, in-batch aware)** — for each candidate, the pool is (works attributed to its identities) + (works created or already matched earlier in this run). `matchDecision` returns:
   - `exact` — same canonical key, or a shared external identity of the same type; only exact matches merge automatically;
   - `strong` — normalized title equality + same media family + at least one agreeing attribute (year or format);
   - `ambiguous` — title similarity only, missing corroboration, format/year conflict, media family conflict, or conflicting identity;
   - `null` — no signal.
5. **Create** — new works are inserted via `discovery_rpc_works_create` (chunks of 100). Strong/ambiguous candidates become **separate works** carrying `metadata.dedup_review`; a title similarity alone never merges anything.
6. **Merge pass** — exact matches are merged with `buildMergePatch` + `discovery_rpc_works_merge`; in-batch duplicates are merged into the work created earlier in the same batch. For in-batch strong/ambiguous reviews, the `dedup_review.matched_work_id` placeholder `null` is filled with the created work id (this pointer fill is counted in `stats.merged`).
7. **Touch** — `discovery_rpc_works_touch` updates `last_seen_at` only for pre-existing works (new works already have fresh timestamps).
8. **Observations** — `discovery_rpc_observations_find` (source-scoped payload hashes) + `discovery_rpc_observations_create`; `payload_hash = sha256(JSON.stringify(payload))` without `observed_at`/`fetched_at`, so re-runs are idempotent.

Statistics returned: `{ created, updated, duplicates, invalid, exact, merged, strong, ambiguous, touches }` (`updated` = new observations for pre-existing works; `merged` = applied merge patches + in-batch review pointer fills).

### Identity and metadata semantics (`scripts/discovery/dedup.mjs`)

- **Authoritative identities**: `metadata.external_ids` with typed keys `anilist_anime`, `anilist_manga`, `mal_anime`, `mal_manga`, `wikidata` (`Q…` only). Legacy flat keys `metadata.anilist_id`, `metadata.mal_id`, `metadata.wikidata_qid` are kept for older readers and always recomputed from the merged typed identities (cleared to `null` or deleted when there is no identity and neither side had the key).
- **Canonical keys**: `wikidata:<QID>` and `anilist:<anime|manga>:<id>`. `anilist:<id>` and `wikidata:<QID>` never prove a shared identity on their own; an `AL<id>` value is never treated as a QID.
- **Native identity**: `nativeIdentityType(entity)` is the source-scoped type encoded by the entity's own canonical key (or `source_key` / `metadata.source`). In `matchDecision`, a differing identity of a type is a real conflict only when that type is not native to **both** records: two different AniList ids on two AniList works are two distinct source entries, whereas an `anilist_anime` mismatch between an AniList candidate and a Wikidata work is a `conflicting_identity`.
- **Provenance**: `mergeCandidateWithWork` appends `metadata.sources[]` entries `{ source, external_id, external_type, source_url, fetched_at, language, confidence }`. The candidate's native identity is named first; `confidence` falls back to `SOURCE_CONFIDENCE` (anilist 0.7, wikidata 0.6) when the adapter metadata has none. RU titles are never overwritten by non-RU values, filled descriptions are never replaced by empty/shorter ones, and diverging values are recorded in `metadata.conflicts`.
- **Fixed point**: empty `aliases` / `synonyms` / `genres` arrays are kept when either side carried the key, so the merge result is a fixed point immediately after work creation.
- **In-batch duplicates**: `deduplicateCandidates` reports all shared identity types (not only the first), stores the canonical key of the first matching candidate, and builds legacy keys from the merged identities.
- **`metadata.dedup_review`** (strong/ambiguous candidates): `{ decision, reason, matched_work_id, matched_canonical_key, matched_work_in_batch, signals, detected_at }`. `signals` is `{ title, media_family, year, format }` for `title_plus_corroboration`, or `{ identities, conflicts, similarity, normalized_title }` for similarity/conflict reasons.
- **`part_kind` / `release_status`**: Wikidata candidates default to `part_kind = main`, `release_status = unknown`, `confidence = 0.6`; AniList derives `part_kind` from the format (TV → `main`, MOVIE → `film`, …), `release_status` from the status (FINISHED → `completed`, …), `confidence = 0.7`.

## RPC prerequisite (architecture B)

The `discovery` schema is intentionally **not** exposed to the Supabase Data API (`PGRST106` for direct `discovery.*` requests is expected and stays in place). Direct PostgREST table access — `supabase.schema("discovery").from(...)` or `/rest/v1/<table>` with `Accept-Profile: discovery` — is not used anywhere. Do not expose `discovery` to `anon` or `authenticated` to make the workflow green.

All reads and writes go through twelve `SECURITY DEFINER` functions in `public` (the schema exposed by the Data API), defined by the forward migration `supabase/migrations/20261230010000_discovery_rpc_architecture_b.sql` (rollback: `supabase/rollback/20261230010000_discovery_rpc_architecture_b_rollback.sql`; candidate mirror: `supabase/candidates/discovery_rpc_phase1e_candidate.sql`). The candidate file must stay a byte-for-byte mirror of the migration transaction body (checked by `tests/discovery-migration-order.test.ts`). This version follows the observed staging ledger head and the Comics M1 migration pair; see [the staging baseline note](DISCOVERY-STAGING-BASELINE.md) before applying it.

- `public.discovery_rpc_source_get`, `discovery_rpc_search_state_get`, `discovery_rpc_search_state_save`
- `public.discovery_rpc_run_create`, `discovery_rpc_run_update`
- `public.discovery_rpc_works_find`, `discovery_rpc_works_create`, `discovery_rpc_works_resolve`, `discovery_rpc_works_merge`, `discovery_rpc_works_touch`
- `public.discovery_rpc_observations_find`, `discovery_rpc_observations_create`

Every RPC rejects callers whose PostgREST JWT role is not `service_role`; `EXECUTE` is revoked from `PUBLIC`, `anon` and `authenticated` and granted only to `service_role`. Two internal helpers (`discovery_rpc_assert_caller`, `discovery_rpc_assert_source_approved`) have `EXECUTE` revoked from every API role. RPCs accept no table/column names or SQL fragments and only touch `discovery.sources`, `search_state`, `runs`, `works`, `observations`.

Key contracts:
- `works_create` accepts 1..100 rows, only pending statuses (`metadata_status` pending/needs_review, `publication_review_status` pending_review), a whitelist of fields and a 16 KiB metadata limit; an invalid row rolls the whole batch back.
- `works_resolve` matches only typed `metadata.external_ids` of an approved source, identity types `^[a-z][a-z0-9_]{1,31}$`, values `^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$`.
- `works_merge` accepts only `title_primary`, `title_original`, `title_ru`, `title_en`, `metadata` (≤ 64 KiB); review statuses, canonical key and source fields are not patchable; empty title strings become `NULL`; the call is idempotent (empty patch is a no-op that still returns 1 for an existing row).
- `works_touch` accepts 1..200 ids and an `observed_at` inside the window `now() - 24h .. now() + 5min`.
- `observations_create` accepts 1..100 rows, `entity_type = 'work'` with an existing UUID, a per-source `source_item_key` format (Wikidata `^Q[1-9][0-9]{0,19}$`, other approved sources a bounded `^[A-Za-z0-9][A-Za-z0-9_.:-]*$`), 64 lowercase hex `payload_hash`, `observed_payload` ≤ 32 KiB object; inserts are `ON CONFLICT DO NOTHING` and the function returns the number of inserted rows.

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
node scripts/discovery/anilist-sync.mjs   # resume-only wrapper: runs ONLY the AniList phase (small fixed budget, keeps Wikidata cursors untouched)
npm test -- tests/discovery-dedup.test.ts tests/discovery-radar.test.ts tests/discovery-rpc.test.ts tests/discovery-rpc-sql.test.ts tests/discovery-migration-order.test.ts
```

Preflight (`scripts/discovery/preflight.mjs`, workflow `discovery-staging-preflight.yml`) performs a single read-only `POST /rest/v1/rpc/discovery_rpc_source_get` with the staging service key and requires exactly one `wikidata` row in the metadata-only approved state. The radar runs the same check before any write and before any external Wikidata request; a failed preflight aborts the run.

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
