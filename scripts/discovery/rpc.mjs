// AniNova Discovery — RPC access layer (architecture B, Phase 1E).
//
// Schema `discovery` is NOT exposed through the PostgREST Data API (PGRST106).
// Every read/write of discovery.* goes through the 12 public.discovery_rpc_*
// SECURITY DEFINER functions (authoritative forward migration:
// supabase/migrations/20261230010000_discovery_rpc_architecture_b.sql, applied by
// the owner only). Direct PostgREST table access —
// supabase.schema("discovery").from(...) or /rest/v1/<table> with
// Accept-Profile: discovery — is not used anywhere.

export const DISCOVERY_RPC = Object.freeze({
  sourceGet: "discovery_rpc_source_get",
  searchStateGet: "discovery_rpc_search_state_get",
  searchStateSave: "discovery_rpc_search_state_save",
  runCreate: "discovery_rpc_run_create",
  runUpdate: "discovery_rpc_run_update",
  worksFind: "discovery_rpc_works_find",
  worksCreate: "discovery_rpc_works_create",
  worksTouch: "discovery_rpc_works_touch",
  worksResolve: "discovery_rpc_works_resolve",
  worksMerge: "discovery_rpc_works_merge",
  observationsFind: "discovery_rpc_observations_find",
  observationsCreate: "discovery_rpc_observations_create",
});

const ALLOWED_RPC = new Set(Object.values(DISCOVERY_RPC));

// Wraps supabase-js `.rpc()` into a single caller:
//  - rejects any function name that is not in DISCOVERY_RPC (fail closed);
//  - returns `data` on success;
//  - throws Error("<errorPrefix>: <message>") on RPC/HTTP error, with `.rpc`
//    (function name) and `.code` (PostgREST/PostgreSQL code, when present).
export function createDiscoveryRpc(supabase) {
  if (!supabase || typeof supabase.rpc !== "function") {
    throw new Error("createDiscoveryRpc requires a Supabase client with .rpc().");
  }
  return async function callDiscoveryRpc(name, args, errorPrefix) {
    if (!ALLOWED_RPC.has(name)) {
      throw new Error("Unknown discovery RPC: " + String(name));
    }
    const { data, error } = await supabase.rpc(name, args);
    if (error) {
      const wrapped = new Error((errorPrefix || "Discovery RPC failed") + ": " + (error.message || "unknown error"));
      wrapped.rpc = name;
      if (error.code) wrapped.code = error.code;
      throw wrapped;
    }
    return data;
  };
}

function firstRow(data) {
  return Array.isArray(data) ? data[0] ?? null : null;
}
function rowsOf(data) {
  return Array.isArray(data) ? data : [];
}
// discovery_rpc_works_touch / discovery_rpc_observations_create return a scalar
// integer row count. PostgREST encodes a scalar `returns integer` as a JSON
// number; a pure decimal string is accepted defensively. Anything else (null,
// undefined, boolean, object, array, negative, non-integer) is not a valid row
// count and must fail closed instead of being coerced with Number() to 0/NaN.
function countOf(data) {
  if (typeof data === "number") return Number.isInteger(data) && data >= 0 ? data : NaN;
  if (typeof data === "string" && /^\d+$/.test(data)) return Number(data);
  return NaN;
}
function requireRowCount(data, errorPrefix) {
  const count = countOf(data);
  if (!Number.isFinite(count)) {
    const received = data === undefined ? "undefined" : JSON.stringify(data);
    throw new Error(errorPrefix + ": invalid row count payload, got " + String(received));
  }
  return count;
}
// discovery_rpc_run_update returns a scalar integer row count. PostgREST encodes
// a scalar `returns integer` as a JSON number; a pure decimal string is accepted
// defensively. Anything else (null, undefined, boolean, object, array,
// non-integer) is not a valid row count and must not be coerced with Number().
function updatedRowCount(data) {
  if (typeof data === "number") return Number.isInteger(data) ? data : NaN;
  if (typeof data === "string" && /^\d+$/.test(data)) return Number(data);
  return NaN;
}

// discovery_rpc_source_get(p_source_key) -> 0..1 rows
export async function getSourceRow(call, sourceKey) {
  return firstRow(await call(
    DISCOVERY_RPC.sourceGet,
    { p_source_key: sourceKey },
    "Cannot verify discovery source permissions",
  ));
}

// discovery_rpc_search_state_get(p_source_key) -> 0..1 rows
export async function loadSearchState(call, sourceKey) {
  return firstRow(await call(
    DISCOVERY_RPC.searchStateGet,
    { p_source_key: sourceKey },
    "Cannot load discovery checkpoint",
  ));
}

// discovery_rpc_search_state_save(...) -> { id, attempts }
// Server sets last_checked_at = now(), next_check_at = now() + 6h, updated_at = now().
/**
 * @param {string} sourceKey
 * @param {{ id?: string | null, attempts?: number | null, cursor?: Record<string, unknown> } | null} state
 * @param {Record<string, unknown>} cursor
 * @param {string} status
 * @param {string | null} [errorMessage]
 * @param {number | null} [attempts]
 * @param {string | null} [nextAction]
 */
export async function saveSearchState(call, sourceKey, state, cursor, status, errorMessage = null, attempts = null, nextAction = null) {
  const row = firstRow(await call(
    DISCOVERY_RPC.searchStateSave,
    {
      p_source_key: sourceKey,
      p_state_id: state?.id ?? null,
      p_cursor: cursor,
      p_coverage_status: status,
      p_attempts: attempts ?? Number(state?.attempts || 0),
      p_last_error: errorMessage ? String(errorMessage).slice(0, 500) : null,
      p_next_action: nextAction,
    },
    "Cannot persist discovery checkpoint",
  ));
  if (!row?.id) throw new Error("Cannot persist discovery checkpoint: missing checkpoint id");
  return row;
}

// discovery_rpc_run_create(p_source_key, p_domain, p_request_budget, p_checkpoint) -> { id }
// The SQL RPC zeroes all counters, sets status='running', started_at=now(),
// finished_at=null and requires checkpoint->>'source' = p_source_key.
export async function createRun(call, sourceKey, requestBudget, checkpoint) {
  const row = firstRow(await call(
    DISCOVERY_RPC.runCreate,
    {
      p_source_key: sourceKey,
      p_domain: "all",
      p_request_budget: requestBudget,
      p_checkpoint: checkpoint,
    },
    "Cannot create discovery run",
  ));
  if (!row?.id) throw new Error("Cannot create discovery run: missing run id");
  return row.id;
}

// discovery_rpc_run_update(...) -> integer row count (must be exactly 1)
// Accepts the same snake_case `values` object the radar used for the old
// `.from("runs").update(values)` call:
//   status, requests_used, records_seen, works_created, duplicates_skipped,
//   rate_limited, checkpoint, error_summary, finished_at.
// Omitted fields are left unchanged by the RPC (NULL = keep previous value).
// `finished_at` is mapped to p_finalize=true: the server sets finished_at=now()
// and requires a final status (completed/partial/failed/interrupted).
// The SQL RPC raises P0002 when the run is missing; in addition this wrapper
// verifies the returned affected-row count: 1 = success, 0 (silent no-op or
// unknown run id) or >1 (unexpected) = error, as does any non-integer payload.
export async function updateRun(call, runId, values) {
  const args = { p_run_id: runId };
  if (values.status !== undefined) args.p_status = values.status;
  if (values.requests_used !== undefined) args.p_requests_used = values.requests_used;
  if (values.records_seen !== undefined) args.p_records_seen = values.records_seen;
  if (values.works_created !== undefined) args.p_works_created = values.works_created;
  if (values.duplicates_skipped !== undefined) args.p_duplicates_skipped = values.duplicates_skipped;
  if (values.rate_limited !== undefined) args.p_rate_limited = values.rate_limited;
  if (values.checkpoint !== undefined) args.p_checkpoint = values.checkpoint;
  if (values.error_summary !== undefined) args.p_error_summary = values.error_summary;
  if (values.finished_at !== undefined) args.p_finalize = true;
  const updated = await call(DISCOVERY_RPC.runUpdate, args, "Cannot update discovery run");
  if (updatedRowCount(updated) !== 1) {
    const received = updated === undefined ? "undefined" : JSON.stringify(updated);
    throw new Error("Cannot update discovery run: expected exactly 1 updated row, got " + String(received));
  }
}

// discovery_rpc_works_find(p_canonical_keys) -> rows { id, canonical_key, media_type,
//   title_primary, title_original, title_ru, title_en, source_key, source_url, metadata }
// Returns the full work row needed for cross-source merge decisions (W4).
export async function findWorks(call, canonicalKeys) {
  return rowsOf(await call(
    DISCOVERY_RPC.worksFind,
    { p_canonical_keys: canonicalKeys },
    "Cannot check discovery duplicates",
  ));
}

// discovery_rpc_works_resolve(p_identities) -> rows, same shape as works_find.
// identities: [{ type: "anilist_anime|anilist_manga|mal_anime|mal_manga|wikidata", value }].
// Looks up existing works by verified source-scoped external IDs in
// metadata.external_ids (1..400 identities per call, up to 200 rows).
export async function resolveWorks(call, identities) {
  const list = Array.isArray(identities) ? identities : [];
  if (!list.length) return [];
  return rowsOf(await call(
    DISCOVERY_RPC.worksResolve,
    { p_identities: list },
    "Cannot resolve discovery works by external IDs",
  ));
}

// discovery_rpc_works_merge(p_work_id, p_patch) -> integer row count.
// Applies an idempotent merge patch (title_primary/title_original/title_ru/title_en/
// metadata) built by mergeCandidateWithWork/buildMergePatch. Only titles, metadata
// and last_seen_at/updated_at change; review/rights statuses are never touched.
// A missing target (0 rows) or any non-1 row count fails closed.
export async function mergeWorks(call, workId, patch) {
  if (typeof workId !== "string" || !workId) {
    throw new Error("Cannot merge discovery metadata: missing work id");
  }
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Cannot merge discovery metadata: patch must be an object");
  }
  const count = requireRowCount(await call(
    DISCOVERY_RPC.worksMerge,
    { p_work_id: workId, p_patch: patch },
    "Cannot merge discovery metadata",
  ), "Cannot merge discovery metadata");
  if (count !== 1) {
    throw new Error("Cannot merge discovery metadata: expected exactly 1 updated row, got " + count);
  }
  return count;
}

// discovery_rpc_works_create(p_source_key, p_works) -> rows { id, canonical_key }
export async function createWorks(call, sourceKey, works) {
  return rowsOf(await call(
    DISCOVERY_RPC.worksCreate,
    { p_source_key: sourceKey, p_works: works },
    "Cannot insert discovery candidates",
  ));
}

// discovery_rpc_works_touch(p_work_ids, p_observed_at) -> integer (rows touched)
// workIds are discovery.works ids returned by works_find/works_create only;
// unknown ids are ignored by SQL (count < workIds.length is not an error) and
// only last_seen_at/updated_at are changed. last_seen_at is the global
// "last observed by any approved discovery source" marker of discovery.works
// (not per-source), so the RPC takes no source_key.
export async function touchWorks(call, workIds, observedAt) {
  if (!workIds.length) return 0;
  return requireRowCount(await call(
    DISCOVERY_RPC.worksTouch,
    { p_work_ids: workIds, p_observed_at: observedAt },
    "Cannot refresh discovery last-seen markers",
  ), "Cannot refresh discovery last-seen markers");
}

// discovery_rpc_observations_find(p_source_key, p_hashes) -> rows { payload_hash }
export async function findObservations(call, sourceKey, hashes) {
  return rowsOf(await call(
    DISCOVERY_RPC.observationsFind,
    { p_source_key: sourceKey, p_hashes: hashes },
    "Cannot check discovery observations",
  ));
}

// discovery_rpc_observations_create(p_source_key, p_observations) -> integer (rows inserted)
export async function createObservations(call, sourceKey, observations) {
  return requireRowCount(await call(
    DISCOVERY_RPC.observationsCreate,
    { p_source_key: sourceKey, p_observations: observations },
    "Cannot persist discovery observations",
  ), "Cannot persist discovery observations");
}
