# AniNova Discovery — canonical_key dependency audit (W5.2, read-only)

Date: 2027-01-01 · Branch: `integration/aninova-full-stack-2026-12` · Planner: `w5.2-legacy-anilist-rekey-planner/1`
Migration: `supabase/migrations/20261232000000_discovery_works_rekey.sql` · Rollback: `supabase/rollback/20261232000000_discovery_works_rekey_rollback.sql`

Evidence level: **LOCAL_READ_ONLY + LOCAL_INTEGRATION (PGlite)**. Staging `lbuqkcwlvqfyfzwgokdu` was read with targeted SELECTs through the Management API (`database/query`); **no staging writes were made**, nothing was applied. Production `zroevqmqnsyglyodgunz` was not touched. The planner/CLI never calls a network or database API.

## 1. Why a dependency audit exists

The 100 works created by the 2026-12-30 staging discovery run carry `discovery.works.canonical_key = 'anilist:<id>'` (no media family). The W5.2 fix replaces only that column with `anilist:<anime|manga>:<id>`. Before touching the key we must prove that nothing else in the database points at the old string, so a re-key cannot break a relation, a cursor or an external lookup.

## 2. Where canonical_key lives in the schema

| Location | Kind | Notes |
|---|---|---|
| `discovery.works.canonical_key` | column, `NOT NULL` | `UNIQUE` constraint + `CHECK (char_length(canonical_key) >= 3 and char_length(canonical_key) <= 400)` in `20261230000000_discovery_baseline.sql` |
| `discovery.works_canonical_key_history.from_key / to_key` | column (new, W5.2) | append-only audit written only by the two re-key RPCs; no FK to the key |
| `discovery.external_ids` | table | FK is `work_id → discovery.works(id)`, **not** canonical_key; stores `source_key + external_id` |
| `discovery.work_relations`, `discovery.installments`, `discovery.language_tracks`, `discovery.observations`, `discovery.search_state`, `discovery.runs` | tables | reference works by `work_id` (uuid) or store source cursors/checkpoints; no FK or index on canonical_key |

`rg -n "canonical_key" supabase/migrations` confirms that before W5.2 the only schema-level use of the column was the `UNIQUE` + `CHECK` constraint on `discovery.works` itself.

## 3. How the code reads/writes canonical_key

| Consumer | File | Use of canonical_key | Effect of re-key |
|---|---|---|---|
| `discovery_rpc_works_find(p_canonical_keys)` | `20261230010000_…architecture_b.sql` / `20261231010000_…w4_sync.sql` | lookup by exact key | starts finding the typed key; legacy key no longer returned |
| `discovery_rpc_works_create` | `20261230010000` | insert with unique constraint | typed candidate now collides with the existing re-keyed row → exact match instead of a duplicate work |
| `discovery_rpc_works_touch` / `works_merge` / `observations_*` | `20261230010000` | by `work_id` (uuid) | unaffected (`work.id` is not changed) |
| `discovery_rpc_works_resolve(p_identities)` | `20261231010000` | reads `metadata -> 'external_ids'`, **not** canonical_key | unaffected; after the first merge the re-keyed work carries `external_ids.anilist_<family>` |
| `scripts/discovery/dedup.mjs` → `nativeIdentityType` / `deriveIdentities` | live Radar path | parses the canonical key to know the owning source identity (`anilist:anime:20` → `anilist_anime`) | after re-key a work's native identity is derived from the typed key; before re-key the legacy key is also recognised as `anilist_<family>` |
| `scripts/discovery/radar.mjs` → `persistCandidateBatch` | live Radar path | `findWorks` by canonical key, then in-batch/existing exact match → merge | Scenario A (before) creates a duplicate; Scenario C (after) merges into the same `work.id` |

## 4. Read-only staging evidence for the 100 legacy works

Saved evidence: `_local-work/w5-legacy-anilist-snapshot.json` (baseline, SHA-256 `25bb5460755e3a423fe97b6508e23e60c0d839a76e1ae64c756c2d8aeac07b78`), `_local-work/w52-fresh-snapshot.json` (fresh re-read of the same 100 rows, `fresh_works_sha256 = 2088459a162ae841c137c11bf76079d32093a894f326cddf105f3ecba3c1173e`), `_local-work/w52-deps.json` (per-work dependency counts), `_local-work/w52-staging/*.json` (raw SELECT exports).

- 100 legacy works: 50 anime + 50 manga, `canonical_key ~ '^anilist:[0-9]+$'`; typed `anilist:<family>:<id>` works owned by these ids: **0**.
- Fresh re-read vs baseline: **0 drift** (same 100 ids, keys, media types, `metadata_status=needs_review`, `publication_review_status=pending_review`, `source_key=anilist`, `part_kind=main`, `confidence=0.7`, `franchise_id=null`).
- `metadata` has exactly 5 keys (`anilist_id`, `genres`, `license`, `status`, `usage_scope`); `metadata.external_ids` and `metadata.dedup_review` are absent on all 100.
- Typed target keys `anilist:<family>:<id>` are occupied: **0** (`q_typed_targets.json` = `[]`).

### Dependency matrix (per work, `_local-work/w52-deps.json`)

| Relation | Rows referencing the 100 works | Rows referencing `canonical_key` string |
|---|---|---|
| `discovery.external_ids` | 0 | 0 |
| `discovery.work_relations` | 0 | 0 |
| `discovery.installments` | 0 | 0 |
| `discovery.language_tracks` | 0 | 0 |
| `discovery.observations` | 0 | 0 (0 rows in staging for all 100) |
| `discovery.search_state` | 0 | 0 (`cursor` has no `anilist:<id>` reference) |
| `discovery.runs.checkpoint` | — | 0 occurrences of `anilist:<id>` |

Planner CLI result (`node scripts/discovery/legacy-anilist-rekey-cli.mjs --check-dependencies …` → `_local-work/w52-deps-report.json`):

| Metric | Value |
|---|---|
| works_total | 100 |
| evidence_complete | yes (0 missing, 0 incomplete) |
| works_with_dependencies | 0 |
| total_dependencies | 0 |
| references_canonical_key | 0 |
| clean | yes |

Duplicate check (`--check-duplicates` → `_local-work/w52-duplicates.json`): `clean: true`, baseline 100 / fresh 100, duplicates 0, occupied targets 0. Snapshot validation (`--validate-snapshot` → `_local-work/w52-validation.json`): `valid: true`, 100 unique ids/old keys/new keys, anime 50 / manga 50, invalid 0.

**Conclusion:** re-keying the 100 rows touches no foreign key, no relation, no cursor and no cached lookup. The only possible conflict is the `UNIQUE` constraint on the target key, which the RPC checks explicitly (23505) before updating anything.

## 5. W8 evaluation — `external_ids` storage

There are two places where external identifiers live in Discovery:

| Store | Who writes it | Who reads it | Status |
|---|---|---|---|
| `discovery.external_ids` table (baseline 1.5: `work_id`, `source_key`, `external_id`, `source_url`, `is_primary`, timestamps; unique `(source_key, external_id)`, RLS on, policy `discovery_external_ids_service_all`) | **nobody in the live path** — `persistCandidateBatch`, `works_create`, `works_merge` and the adapters never insert into it (`rg "discovery\.external_ids" scripts` → 0 matches) | nothing in the runtime; only the schema, grants and RLS exist | empty / effectively dead table |
| `discovery.works.metadata` → `external_ids` (typed keys `anilist_anime` / `anilist_manga` / `mal_anime` / `mal_manga` / `wikidata`) plus legacy flat `anilist_id` / `mal_id` / `wikidata_qid` | adapters `scripts/discovery/anilist.mjs`, `wikidata.mjs` (and MAL through adapters), `dedup.mjs` → `mergeCandidateWithWork` | `discovery_rpc_works_resolve` (`metadata -> 'external_ids' ->> type = value`), `deriveIdentities`, `matchDecision`, `nativeIdentityType`, `works_find` consumers | authoritative live store |

Audit trail of identities is also in `metadata`: `metadata.sources[]` (source, external_type, external_id, source_url, fetched_at, confidence) and `metadata.conflicts[]` (kept vs seen values), plus `dedup_review` on non-exact matches. There is no separate history table for external_ids.

W8 follow-up (not part of W5.2, no schema change proposed here): decide whether `discovery.external_ids` is populated by the persistence pipeline (projection / index for resolution) or formally deprecated. Until then, `works_resolve` and dedup must continue to rely on `metadata.external_ids`; the W5.2 re-key does not depend on that table and adds no rows to it.

## 6. Limits of this audit

- Staging read-only only; no staging migration, RPC call, UPDATE/INSERT/DELETE or write-version reconciliation was executed.
- PGlite tests prove SQL behaviour (constraints, locks, grants, atomicity) against real PostgreSQL, not against Supabase/PostgREST or staging data.
- Dependency counts reflect the evidence captured 2027-01-01; the planner re-reads the fresh snapshot before apply (`--verify`), so any later dependency/drift drives the affected items to `DEPENDENCY_BLOCKED` / `SOURCE_MISMATCH` / `CONFLICT`.
