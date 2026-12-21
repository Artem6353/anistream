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

## Data API prerequisite

The `discovery` schema must be exposed to the Supabase Data API with appropriately restricted service access before the runner can reach it through `supabase.schema("discovery")`. This automation does not change Data API settings, grants, or RLS. If the schema is not exposed, the run must fail and the setting must be reviewed separately; do not expose it to `anon` or `authenticated` just to make the workflow green.

## Environment and command

Required Actions secrets:
- `NEXT_PUBLIC_SUPABASE_URL` (or `SUPABASE_URL`) — must point to `lbuqkcwlvqfyfzwgokdu`
- `SUPABASE_SERVICE_KEY` — server-only staging key

The script rejects every Supabase project ref except `lbuqkcwlvqfyfzwgokdu`. All database calls use `supabase.schema("discovery")`; the runner reads `sources` and writes only `runs`, `search_state`, `works`, and `observations`.

Legacy workflows that can write to the public catalog, video-source tables, push tables, or Upstash are manual-only or guarded by repository variables. Production health, uptime, scheduled E2E, catalog/episode sync, push delivery, and the old hydration schedule are paused while hosting and non-discovery automation are under review.

```bash
node scripts/discovery/radar.mjs --limit 300
npm test -- tests/discovery-radar.test.ts
```

The GitHub workflow runs every six hours after merge to the default branch. It never invokes a deployment, host health check, or public-catalog mutation.
