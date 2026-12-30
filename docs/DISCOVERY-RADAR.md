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

The radar's GitHub workflow (`discovery-radar.yml`) is manual-only (`workflow_dispatch`) until preflight passes on staging; its automatic six-hour cron stays disabled until then. It never invokes a deployment, host health check, or public-catalog mutation. Writes remain metadata-only: new works enter as `publication_review_status = pending_review`, `metadata_status = needs_review`, `release_status = unknown`.
