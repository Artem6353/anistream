# Discovery staging baseline

**Observed:** 2026-12-30, read-only checks against Supabase staging project `lbuqkcwlvqfyfzwgokdu`.

The staging database already contains the `discovery` schema and these ten tables:

`external_ids`, `franchises`, `installments`, `language_tracks`, `observations`, `runs`, `search_state`, `sources`, `work_relations`, `works`.

The five tables required by Architecture B (`sources`, `search_state`, `runs`, `works`, and `observations`) exist. No `public.discovery_rpc_*` functions were present at the time of the check. The latest migration ledger version observed in the dashboard was `20261227030000` (`notifications_automation`).

The discovery schema was created out of band. An exact source migration was not found in the available Git history. Do not invent historical SQL or mark a guessed version as applied. The Architecture B migration only creates RPC functions in `public`; it does not alter discovery tables, grants, RLS, or exposed schemas. Its version was moved from `20261221030941` to `20261230010000`, after the observed staging head and the Comics M1 migration versions `20261230000001` and `20261230000002`.

The new version fixes ordering but does not reconstruct the missing historical baseline. Before applying the RPC migration, compare the live definitions of the five prerequisite tables against the exact columns used in the migration. If a clean local reset must include Discovery, first recover or author a separately reviewed forward baseline from a verified schema export; do not infer it from table names alone.

No staging migration or data write was performed for this check.
