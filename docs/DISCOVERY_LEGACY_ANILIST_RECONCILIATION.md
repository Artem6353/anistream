# AniNova Discovery — legacy `anilist:<id>` re-key: reconciliation package (W5.2)

Date: 2027-01-01 · Branch `integration/aninova-full-stack-2026-12` · Code commit `5f1eddc0a0c41ec73d66d59401e7ea52a00b038c`
Manifest: `_local-work/w5-legacy-anilist-rekey-manifest.json` / `.md` · Version `w5.2-legacy-anilist-rekey-2027-01-01`
Migration `supabase/migrations/20261232000000_discovery_works_rekey.sql` · Rollback file `supabase/rollback/20261232000000_discovery_works_rekey_rollback.sql`

Status: **PREPARED, NOT APPLIED.** Staging was read-only; **0 staging writes**. Apply is BLOCKED until a fresh backup + restore rehearsal (PITR) exists and the owner approves this exact operation. Re-key is not a merge (`auto_merge: false` everywhere, `update_scope: ["canonical_key"]`).

## 1. Problem

The 2026-12-30 discovery run created 100 works with `canonical_key = 'anilist:<id>'`. The adapter now emits `anilist:<anime|manga>:<id>`, so those rows never match by canonical key. A later AniList ingestion therefore creates a duplicate work instead of merging (proved by Radar Scenario A in PGlite: candidate `anilist:anime:101` created a second work next to legacy `anilist:101`).

## 2. Scope and invariants

- Only `discovery.works.canonical_key` changes: `anilist:<id>` → `anilist:<family>:<id>`.
- Never changed: `work.id`, `title_primary`, `title_original`, `title_ru`, `title_en`, `release_status`, `metadata_status`, `publication_review_status`, `source_key`, `source_url`, `confidence`, `metadata`, `franchise_id`, `part_kind`, `part_order`, `part_label`, `first_seen_at`, `last_seen_at`, `created_at`.
- Identity comes only from the canonical key, typed external IDs and `public.titles.anilist_id` — never from a title. Anime and manga with the same numeric id are different works. No cross-family or title-only merge. Re-key ≠ merge.
- The migration adds one audit table and two RPCs. It does not alter any existing column, grant, RLS policy or exposed schema of `discovery`. The ingestion RPC allow-list in `scripts/discovery/rpc.mjs` stays at 12 names; the two re-key RPCs are called by direct SQL only.

## 3. Migration design (transaction + concurrency)

`discovery.works_canonical_key_history`: `id bigint identity PK`, `work_id uuid NOT NULL REFERENCES discovery.works(id) ON DELETE RESTRICT`, `operation text CHECK IN ('rekey','rollback')`, `from_key`/`to_key` (`text`, 3..400, `from_key <> to_key`), `manifest_version` (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$` or null), `applied_at timestamptz default now()`. Index `(work_id, applied_at desc)`, RLS enabled, single policy `discovery_works_canonical_key_history_service_all` for `service_role`, `revoke all` from `public, anon, authenticated`, `grant select, insert, update, delete` + sequence `usage` to `service_role`.

`public.discovery_rpc_works_rekey_legacy_anilist(p_items jsonb, p_manifest_version text)` and `…_rekey_rollback_legacy_anilist(...)` are `SECURITY DEFINER`, `set search_path = ''` (stored as `proconfig = ['search_path=""']`), `EXECUTE` granted only to `service_role`, `assert_caller` first (service_role only, legacy `request.jwt.claim.role` fallback accepted).

One call = one transaction = all-or-nothing:

1. Validate `p_manifest_version` (1..80 chars, regex) and `p_items` (JSON array, 1..100 items, exactly the keys `work_id,old_key,new_key,family,anilist_id`, uuid work ids, `family ∈ {anime,manga}`, numeric canonical AniList id without leading zeros, `old_key = 'anilist:<id>'`, `new_key = 'anilist:<family>:<id>'`, no duplicate work_id/old_key/new_key inside the batch).
2. Per item: `SELECT … FROM discovery.works WHERE id = work_id OR canonical_key IN (old_key,new_key) FOR UPDATE` (ordered by id).
   - row for the *other* work present → `23505` `canonical key <key> is already used by work <id>`;
   - no row → `23503` `work <id> not found`;
   - `media_type` family differs from the planned family → `55000`;
   - current key is neither `old_key` nor `new_key` → `55000` `work <id> is in an unexpected key state <key>` (never "repaired").
   - `old_key` → READY, `new_key` → ALREADY_REKEYED (idempotent no-op).
3. **One** `UPDATE discovery.works … FROM unnest(...) WHERE w.id = … AND w.canonical_key = <old_key>` for all READY items; the affected row count must equal the READY count, otherwise `55000` (defence against a row changing under the lock).
4. Insert one audit row per READY item (operation `rekey`) in the same transaction.
5. Return one row per input item: `(work_id, state, previous_key, current_key)` with `state ∈ {READY, ALREADY_REKEYED}`.

Rollback RPC mirrors it in the opposite direction (`new_key` → `old_key`, states `ROLLBACK_READY` / `ALREADY_ROLLED_BACK`, audit `operation = 'rollback'`).

Locks are taken in a deterministic (id) order, so two concurrent calls cannot deadlock; a concurrent ingestion run that tries to insert the same target key blocks on the unique index until the transaction ends and then fails or matches, never interleaves.

## 4. Manifest (100 records)

| Field group | Value |
|---|---|
| generation | `generated_at 2027-01-01T19:06:21.539Z`, `generation_date 2027-01-01`, `manifest_version w5.2-legacy-anilist-rekey-2027-01-01`, `planner_version w5.2-legacy-anilist-rekey-planner/1` |
| provenance | `branch integration/aninova-full-stack-2026-12`, `commit 5f1eddc0…038c`, `source_snapshot_sha256 25bb5460…7b78`, `fresh_works_sha256 2088459a…173e` |
| totals | `total_records 100`, `expected_updated_count 100`, `counts.by_status {READY 100, ALREADY_REKEYED 0, CONFLICT 0, SOURCE_MISMATCH 0, DEPENDENCY_BLOCKED 0, INVALID 0}`, `blocking_count 0`, `has_blocking false` |
| flags | `readOnly true`, `appliesWrites false`, `requiresBackup true`, `requiresOwnerApproval true`, `auto_merge false`, `update_scope ["canonical_key"]` |
| rpc | `discovery_rpc_works_rekey_legacy_anilist` / rollback `discovery_rpc_works_rekey_rollback_legacy_anilist` |

Per item: `work_id, anilist_id, family, old_key, new_key, source_snapshot_hash, status, dependency_count, dependencies{external_ids_rows, relations, installments, language_tracks, observations, search_state, total, blocking, references_canonical_key}, update_scope, rollback_key, auto_merge, issues`. Example (`anilist_id 20`): `work_id aeb7e538-a075-4c17-995c-7242b0202768`, `anilist:20 → anilist:anime:20`, `status READY`, `dependency_count 0`, `rollback_key anilist:20`.

Statuses: `READY` (will be updated), `ALREADY_REKEYED` (already typed, no-op), `CONFLICT` (target key occupied or state mismatch), `SOURCE_MISMATCH` (fresh row drifted from the baseline), `DEPENDENCY_BLOCKED` (blocking dependencies present), `INVALID` (not a uuid / not a canonical legacy key / id mismatch).

RPC payload `_local-work/w5-legacy-anilist-rekey-rpc-request.json`: `rpc discovery_rpc_works_rekey_legacy_anilist`, `item_count 100`, `excluded 0`, `executed false`, `readOnly true`, `appliesWrites false` — data only, never sent by the tooling.

## 5. CLI (read-only, 7 modes)

`node scripts/discovery/legacy-anilist-rekey-cli.mjs <mode> --snapshot= --fresh= --deps= --manifest= --out= --md= --rpc-out= --branch= --commit= --manifest-version=`

| Mode | Purpose | Last run (real evidence) |
|---|---|---|
| `--validate-snapshot` | schema/uniqueness/family check of the baseline | `valid: true`, 100 ids/old/new unique, anime 50 / manga 50 |
| `--check-duplicates` | duplicate keys and occupied targets, baseline vs fresh | `clean: true`, duplicates 0, occupied 0 |
| `--check-dependencies` | per-work dependency evidence and blocking check | `clean: true`, works_with_dependencies 0, total 0 |
| `--plan` | statuses + counts + RPC payload size, no writes | 100 READY, blocking no, exit 0 |
| `--manifest` | write JSON/Markdown manifest + RPC payload | 100 items, exit 0 |
| `--verify` | recompute from evidence and diff against the stored manifest | `manifest matches evidence: yes` |
| `--rollback-plan` | inverse plan/payload for the READY items | `rollback items 100 | skipped 0` |

Defaults: `readOnly: true`, `appliesWrites: false`, no network, no database access, no secret use; a non-zero exit code signals a blocking conflict.

## 6. Rollback

1. **Data rollback** (audited, preferred): `discovery_rpc_works_rekey_rollback_legacy_anilist` with the rollback payload from `_local-work/w5-legacy-anilist-rekey-rollback-rpc-request.json` (100 items, `executed: false`). Each item writes a `rollback` audit row; re-running is a no-op (`ALREADY_ROLLED_BACK`).
2. **Schema rollback** (owner, `postgres`): `supabase/rollback/20261232000000_discovery_works_rekey_rollback.sql` drops the two functions only. It deliberately does **not** restore keys (that is the data operation above) and does **not** drop `discovery.works_canonical_key_history` (audit must survive; drop manually only after archiving).

PGlite round trip proves it: 100 re-key → 100 rollback restores the exact pre-state (`preservedSnapshot()` equality, 0 legacy keys after apply, 100 after rollback) and keeps the audit trail intact (202 rows after the full cycle).

## 7. Discovery behaviour (Radar path, PGlite Scenarios A–G)

The live path is `persistCandidateBatch` → `findWorks` / `resolveWorks` → `matchDecision` / `pickBestDecision` → `buildMergePatch` → `mergeCandidateWithWork`; only `exact` decisions merge, `strong`/`ambiguous` create a separate work carrying `metadata.dedup_review`.

| Scenario | Situation | Proven result |
|---|---|---|
| A | before re-key, candidate `anilist:anime:101` | duplicate created next to legacy `anilist:101` (101 works total) |
| B | re-key works 1 and 51 | both addressable by typed key |
| C | same candidate after re-key | exact merge into the same `work.id`: `created 0, duplicates 1, exact 1, merged 1`; `metadata.external_ids.anilist_anime = "101"`; titles/RU/review status untouched |
| D | re-run same candidate | idempotent: `updated 0, merged 0`, metadata byte-identical, no new observation |
| E | same numeric id in manga | separate `anilist:manga:101` work, anime work untouched |
| F | same title, different AniList id (9001) | never merges: separate work with `metadata.dedup_review {decision strong, reason title_plus_corroboration, matched_work_id work 1}` |
| G | after rollback | legacy key returns, the duplicate problem returns (proves the re-key is what fixes it) |

## 8. Tests and evidence levels

| Test | Cases | Level |
|---|---|---|
| `tests/discovery-rekey.test.ts` | 47 | UNIT + CLI (spawned process, temp files) |
| `tests/discovery-rekey-sql.test.ts` | 26 | LOCAL_INTEGRATION: real PostgreSQL (PGlite), full migration chain, real roles, atomicity/idempotency/conflicts/grants/audit + Radar A–G |
| `tests/discovery-rpc-sql.test.ts` | 35 | LOCAL_INTEGRATION: 14 RPCs (12 ingestion + 2 W5.2) and their grants |

Full suite: 1597 passed / 13 skipped (111 files). `tsc --noEmit` 0, `eslint` 0 errors, `npm run build` 0, `git diff --check` 0.

Not proven (honest limits): no staging apply, no Supabase/PostgREST call of the new RPCs, no live AniList ingestion after re-key, no live rollback.

## 9. Owner action required (exact)

1. Fresh staging backup + **restore rehearsal / PITR** on `lbuqkcwlvqfyfzwgokdu`; record the restore point.
2. Approve the operation: `db push`/apply of `20261232000000_discovery_works_rekey.sql` **and** execution of the 100-item payload `w5-legacy-anilist-rekey-rpc-request.json` as `service_role` (`p_manifest_version = w5.2-legacy-anilist-rekey-2027-01-01`).
3. Post-apply verification (read-only): `canonical_key ~ '^anilist:[0-9]+$'` → 0; `anilist:anime:%` → 50; `anilist:manga:%` → 50; `works_canonical_key_history` → 100 `rekey` rows; re-run `--plan`/`--verify` with a fresh snapshot → expected `ALREADY_REKEYED 100`, exit 0.
4. Keep the rollback payload ready; if anything is off, run the rollback RPC (100 items) and re-check the pre-state.

## 10. Residual risks

- R-36 stays **OPEN** until the staging apply and post-checks actually run; the package only removes the code/planning gap.
- A first AniList ingestion after apply will merge (`exact`) into the re-keyed works and add `metadata.external_ids`; that merge is a metadata-only change and is expected, but it has not been observed live.
- `discovery.external_ids` remains unpopulated (see the dependency audit §5) — a W8 decision, independent of this re-key.
- Staging ledger drift (R-31/R-32) still requires the owner's backup/restore path before any write.
