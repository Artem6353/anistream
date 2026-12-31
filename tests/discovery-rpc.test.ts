import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DISCOVERY_RPC,
  createDiscoveryRpc,
  createObservations,
  createRun,
  createWorks,
  findObservations,
  findWorks,
  getSourceRow,
  loadSearchState as loadSearchStateRpc,
  mergeWorks,
  resolveWorks,
  saveSearchState as saveSearchStateRpc,
  touchWorks,
  updateRun as updateRunRpc,
} from "../scripts/discovery/rpc.mjs";
import {
  ANILIST_SOURCE_KEY,
  loadSearchState,
  persistCandidateBatch,
  requireApprovedSource,
  saveSearchState,
  toObservation,
  toWorkRow,
  updateRun,
  withNewWorkMetadata,
} from "../scripts/discovery/radar.mjs";
import {
  assertApprovedSourceRow,
  buildSourceRequest,
  configuration,
  runPreflight,
} from "../scripts/discovery/preflight.mjs";

type RpcError = { message: string; code?: string };
type RpcResult = { data: unknown; error: RpcError | null };
type RpcHandler = (name: string, args: Record<string, unknown>) => RpcResult | Promise<RpcResult>;

function rpcCall(handler: RpcHandler) {
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => handler(name, args));
  const call = createDiscoveryRpc({ rpc });
  return { call, rpc };
}

function ok(data: unknown): RpcResult {
  return { data, error: null };
}
function fail(message: string, code?: string): RpcResult {
  return { data: null, error: code ? { message, code } : { message } };
}

const APPROVED_SOURCE = {
  source_key: "wikidata",
  terms_review_status: "approved",
  metadata_allowed: true,
  language_availability_allowed: false,
  direct_api_allowed: true,
};

const NEXT_ACTION =
  "Continue the per-domain Wikidata QID cursors; corroborate candidates with primary sources; do not infer RU availability, rights, chapters, or reader eligibility.";

describe("AniNova Discovery RPC layer (architecture B)", () => {
  it("declares exactly the 12 discovery RPC functions and no internal helper", () => {
    const names = Object.values(DISCOVERY_RPC);
    expect(names).toHaveLength(12);
    expect(new Set(names).size).toBe(12);
    for (const name of names) {
      expect(name).toMatch(/^discovery_rpc_[a-z_]+$/);
      expect(name).not.toContain("assert");
    }
    expect(DISCOVERY_RPC.worksResolve).toBe("discovery_rpc_works_resolve");
    expect(DISCOVERY_RPC.worksMerge).toBe("discovery_rpc_works_merge");
  });

  it("calls supabase.rpc(name, args) and returns data", async () => {
    const rpc = vi.fn(async () => ok([{ id: "row-1" }]));
    const call = createDiscoveryRpc({ rpc });
    await expect(call(DISCOVERY_RPC.sourceGet, { p_source_key: "wikidata" }, "prefix")).resolves.toEqual([{ id: "row-1" }]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_source_get", { p_source_key: "wikidata" });
  });

  it("wraps RPC errors with the operation prefix, function name and code", async () => {
    const { call } = rpcCall(() => fail("permission denied for function", "42501"));
    await expect(call(DISCOVERY_RPC.sourceGet, { p_source_key: "wikidata" }, "Cannot verify discovery source permissions"))
      .rejects.toMatchObject({
        message: "Cannot verify discovery source permissions: permission denied for function",
        rpc: "discovery_rpc_source_get",
        code: "42501",
      });
  });

  it("refuses unknown RPC names (including internal helpers) without calling the client", async () => {
    const rpc = vi.fn();
    const call = createDiscoveryRpc({ rpc });
    await expect(call("discovery_rpc_assert_caller", {}, "x")).rejects.toThrow(/Unknown discovery RPC/);
    await expect(call("discovery_rpc_assert_source_approved", { p_source_key: "wikidata" }, "x")).rejects.toThrow(/Unknown discovery RPC/);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("requires a Supabase client with .rpc()", () => {
    expect(() => createDiscoveryRpc({})).toThrow(/requires a Supabase client with \.rpc\(\)/);
    expect(() => createDiscoveryRpc(null)).toThrow(/requires a Supabase client/);
  });

  it("maps low-level helpers to the right RPC names and arguments", async () => {
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return ok([]);
      if (name === "discovery_rpc_works_resolve") return ok([{ id: "work-resolved", canonical_key: "anilist:anime:1" }]);
      if (name === "discovery_rpc_works_merge") return ok(1);
      if (name === "discovery_rpc_works_touch") return ok(2);
      if (name === "discovery_rpc_observations_find") return ok([{ payload_hash: "a".repeat(64) }]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      if (name === "discovery_rpc_run_create") return ok([{ id: "run-1" }]);
      if (name === "discovery_rpc_source_get") return ok([APPROVED_SOURCE]);
      if (name === "discovery_rpc_works_create") return ok([{ id: "work-1", canonical_key: "wikidata:Q1" }]);
      if (name === "discovery_rpc_search_state_get") return ok([]);
      if (name === "discovery_rpc_search_state_save") return ok([{ id: "state-1", attempts: 1 }]);
      return fail("unexpected " + name);
    });

    await expect(findWorks(call, ["wikidata:Q1"])).resolves.toEqual([]);
    await expect(resolveWorks(call, [])).resolves.toEqual([]);
    await expect(resolveWorks(call, [{ type: "mal_anime", value: "1" }])).resolves.toEqual([
      { id: "work-resolved", canonical_key: "anilist:anime:1" },
    ]);
    await expect(mergeWorks(call, "work-1", { title_ru: "Тайтл" })).resolves.toBe(1);
    await expect(touchWorks(call, [], "2026-12-21T00:00:00.000Z")).resolves.toBe(0);
    await expect(touchWorks(call, ["id-1", "id-2"], "2026-12-21T00:00:00.000Z")).resolves.toBe(2);
    await expect(findObservations(call, "wikidata", ["b".repeat(64)])).resolves.toEqual([{ payload_hash: "a".repeat(64) }]);
    await expect(createObservations(call, "wikidata", [{ entity_type: "work" }])).resolves.toBe(1);
    await expect(getSourceRow(call, "wikidata")).resolves.toEqual(APPROVED_SOURCE);
    await expect(createWorks(call, "wikidata", [{ canonical_key: "wikidata:Q1" }])).resolves.toEqual([
      { id: "work-1", canonical_key: "wikidata:Q1" },
    ]);
    await expect(loadSearchStateRpc(call, "wikidata")).resolves.toBeNull();
    await expect(saveSearchStateRpc(call, "wikidata", null, {}, "partial", null, 1, null)).resolves.toEqual({
      id: "state-1",
      attempts: 1,
    });

    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_resolve",
      "discovery_rpc_works_merge",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
      "discovery_rpc_source_get",
      "discovery_rpc_works_create",
      "discovery_rpc_search_state_get",
      "discovery_rpc_search_state_save",
    ]);
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_create", {
      p_source_key: "wikidata",
      p_works: [{ canonical_key: "wikidata:Q1" }],
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_search_state_get", { p_source_key: "wikidata" });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_search_state_save", {
      p_source_key: "wikidata",
      p_state_id: null,
      p_cursor: {},
      p_coverage_status: "partial",
      p_attempts: 1,
      p_last_error: null,
      p_next_action: null,
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q1"] });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_resolve", {
      p_identities: [{ type: "mal_anime", value: "1" }],
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_merge", {
      p_work_id: "work-1",
      p_patch: { title_ru: "Тайтл" },
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_touch", {
      p_work_ids: ["id-1", "id-2"],
      p_observed_at: "2026-12-21T00:00:00.000Z",
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_observations_find", {
      p_source_key: "wikidata",
      p_hashes: ["b".repeat(64)],
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_observations_create", {
      p_source_key: "wikidata",
      p_observations: [{ entity_type: "work" }],
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_source_get", { p_source_key: "wikidata" });
  });
});

describe("AniNova Discovery RPC layer — resolveWorks / mergeWorks fail-closed helpers", () => {
  it("resolveWorks short-circuits an empty or missing identity list without calling the RPC", async () => {
    const { call, rpc } = rpcCall(() => ok([{ id: "work-1", canonical_key: "wikidata:Q1" }]));
    await expect(resolveWorks(call, [])).resolves.toEqual([]);
    await expect(resolveWorks(call, null as unknown as [])).resolves.toEqual([]);
    await expect(resolveWorks(call, undefined as unknown as [])).resolves.toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("resolveWorks returns an empty list for an empty or null RPC payload", async () => {
    const empty = rpcCall(() => ok([]));
    await expect(resolveWorks(empty.call, [{ type: "mal_anime", value: "1" }])).resolves.toEqual([]);
    const nullPayload = rpcCall(() => ok(null));
    await expect(resolveWorks(nullPayload.call, [{ type: "mal_anime", value: "1" }])).resolves.toEqual([]);
  });

  it("resolveWorks wraps RPC errors with the operation prefix and code", async () => {
    const { call } = rpcCall(() => fail("identity count must be 1..400 (got 0)", "22023"));
    await expect(resolveWorks(call, [{ type: "mal_anime", value: "1" }]))
      .rejects.toThrow(/Cannot resolve discovery works by external IDs: identity count must be 1..400/);
  });

  it("resolveWorks passes the identity list unchanged as p_identities", async () => {
    const { call, rpc } = rpcCall(() => ok([]));
    const identities = [
      { type: "anilist_anime", value: "16498" },
      { type: "mal_anime", value: "16498" },
      { type: "wikidata", value: "Q696837" },
    ];
    await resolveWorks(call, identities);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_resolve", { p_identities: identities });
  });

  it("mergeWorks rejects a missing or non-string work id without calling the RPC", async () => {
    const { call, rpc } = rpcCall(() => ok(1));
    await expect(mergeWorks(call, "", { metadata: {} })).rejects.toThrow("Cannot merge discovery metadata: missing work id");
    await expect(mergeWorks(call, null as unknown as string, { metadata: {} })).rejects.toThrow(/missing work id/);
    await expect(mergeWorks(call, 42 as unknown as string, { metadata: {} })).rejects.toThrow(/missing work id/);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("mergeWorks rejects a null, array or non-object patch without calling the RPC", async () => {
    const { call, rpc } = rpcCall(() => ok(1));
    await expect(mergeWorks(call, "work-1", null as unknown as object)).rejects.toThrow("Cannot merge discovery metadata: patch must be an object");
    await expect(mergeWorks(call, "work-1", [1] as unknown as object)).rejects.toThrow(/patch must be an object/);
    await expect(mergeWorks(call, "work-1", "patch" as unknown as object)).rejects.toThrow(/patch must be an object/);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("mergeWorks accepts a row count of 1 (number or decimal string '1') and returns it", async () => {
    const numeric = rpcCall(() => ok(1));
    await expect(mergeWorks(numeric.call, "work-1", { title_ru: "Тайтл" })).resolves.toBe(1);
    expect(numeric.rpc).toHaveBeenCalledWith("discovery_rpc_works_merge", {
      p_work_id: "work-1",
      p_patch: { title_ru: "Тайтл" },
    });
    const asString = rpcCall(() => ok("1"));
    await expect(mergeWorks(asString.call, "work-1", {})).resolves.toBe(1);
  });

  it("mergeWorks fails closed when the target work is missing (row count 0)", async () => {
    const { call } = rpcCall(() => ok(0));
    await expect(mergeWorks(call, "work-missing", { metadata: {} }))
      .rejects.toThrow("Cannot merge discovery metadata: expected exactly 1 updated row, got 0");
  });

  it("mergeWorks treats a row count > 1 as an error", async () => {
    const { call } = rpcCall(() => ok(2));
    await expect(mergeWorks(call, "work-1", { metadata: {} }))
      .rejects.toThrow(/Cannot merge discovery metadata: expected exactly 1 updated row, got 2/);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["string '0'", "0"],
    ["string '2'", "2"],
    ["empty string", ""],
    ["non-numeric string", "one"],
    ["fraction 1.5", 1.5],
    ["negative -1", -1],
    ["boolean true", true],
    ["object", { count: 1 }],
    ["array", [1]],
  ])("mergeWorks rejects an invalid row count payload: %s", async (_label, data) => {
    const { call } = rpcCall(() => ok(data));
    await expect(mergeWorks(call, "work-1", { metadata: {} }))
      .rejects.toThrow(/Cannot merge discovery metadata: (invalid row count payload|expected exactly 1 updated row)/);
  });

  it("mergeWorks propagates RPC errors with the operation prefix, function name and code", async () => {
    const { call } = rpcCall(() => fail("discovery_rpc_works_merge: unsupported patch field", "22023"));
    await expect(mergeWorks(call, "work-1", { title_ru: "x" }))
      .rejects.toThrow(/Cannot merge discovery metadata: discovery_rpc_works_merge: unsupported patch field/);
  });
});

describe("AniNova Radar — source permission check and search state via RPC", () => {
  it("accepts an approved metadata-only Wikidata source row", async () => {
    const { call, rpc } = rpcCall(() => ok([APPROVED_SOURCE]));
    await expect(requireApprovedSource(call)).resolves.toEqual(APPROVED_SOURCE);
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_source_get", { p_source_key: "wikidata" });
  });

  it("checks the AniList source row with its own key and label", async () => {
    const anilistRow = { ...APPROVED_SOURCE, source_key: "anilist" };
    const approved = rpcCall(() => ok([anilistRow]));
    await expect(requireApprovedSource(approved.call, ANILIST_SOURCE_KEY)).resolves.toEqual(anilistRow);
    expect(approved.rpc).toHaveBeenCalledWith("discovery_rpc_source_get", { p_source_key: "anilist" });

    const missing = rpcCall(() => ok([]));
    await expect(requireApprovedSource(missing.call, ANILIST_SOURCE_KEY))
      .rejects.toThrow(/AniList is not approved for metadata discovery/);

    const language = rpcCall(() => ok([{ ...anilistRow, language_availability_allowed: true }]));
    await expect(requireApprovedSource(language.call, ANILIST_SOURCE_KEY))
      .rejects.toThrow(/AniList must not assert language availability/);
  });

  it.each([
    ["pending source", { ...APPROVED_SOURCE, terms_review_status: "pending_review" }, /not approved for metadata discovery/],
    ["metadata_allowed=false", { ...APPROVED_SOURCE, metadata_allowed: false }, /not approved for metadata discovery/],
    ["direct_api_allowed=false", { ...APPROVED_SOURCE, direct_api_allowed: false }, /not approved for metadata discovery/],
    ["language_availability_allowed=true", { ...APPROVED_SOURCE, language_availability_allowed: true }, /must not assert language availability/],
  ])("stops on %s before any external request", async (_label, row, pattern) => {
    const { call } = rpcCall(() => ok([row]));
    await expect(requireApprovedSource(call)).rejects.toThrow(pattern);
  });

  it("stops when the source registry returns no row", async () => {
    const { call } = rpcCall(() => ok([]));
    await expect(requireApprovedSource(call)).rejects.toThrow(/not approved for metadata discovery/);
  });

  it("surfaces RPC errors from the permission check", async () => {
    const { call } = rpcCall(() => fail("source registry unavailable"));
    await expect(requireApprovedSource(call)).rejects.toThrow(/Cannot verify discovery source permissions: source registry unavailable/);
  });

  it("loads the latest global checkpoint or null when none exists", async () => {
    const row = { id: "state-1", cursor: { anime: "Q10" }, attempts: 2 };
    const first = rpcCall(() => ok([row]));
    await expect(loadSearchState(first.call)).resolves.toEqual(row);
    expect(first.rpc).toHaveBeenCalledWith("discovery_rpc_search_state_get", { p_source_key: "wikidata" });

    const empty = rpcCall(() => ok([]));
    await expect(loadSearchState(empty.call)).resolves.toBeNull();
  });

  it("surfaces RPC errors when loading the checkpoint", async () => {
    const { call } = rpcCall(() => fail("checkpoint read denied"));
    await expect(loadSearchState(call)).rejects.toThrow(/Cannot load discovery checkpoint: checkpoint read denied/);
  });

  it("inserts a new checkpoint with p_state_id=null and server-side bounds", async () => {
    const { call, rpc } = rpcCall(() => ok([{ id: "state-1", attempts: 1 }]));
    const cursor = { anime: "Q10" };
    await expect(saveSearchState(call, null, cursor, "partial", null, 1)).resolves.toEqual({ id: "state-1", attempts: 1 });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_search_state_save", {
      p_source_key: "wikidata",
      p_state_id: null,
      p_cursor: cursor,
      p_coverage_status: "partial",
      p_attempts: 1,
      p_last_error: null,
      p_next_action: NEXT_ACTION,
    });
  });

  it("updates an existing checkpoint by id and truncates last_error to 500 characters", async () => {
    const { call, rpc } = rpcCall(() => ok([{ id: "state-1", attempts: 2 }]));
    const cursor = { anime: "Q20", comics: "Q30" };
    await saveSearchState(call, { id: "state-1", attempts: 1, cursor: {} }, cursor, "partial", "e".repeat(600), 2);
    const args = rpc.mock.calls[0][1];
    expect(args.p_state_id).toBe("state-1");
    expect(args.p_attempts).toBe(2);
    expect(args.p_cursor).toEqual(cursor);
    expect(String(args.p_last_error)).toHaveLength(500);
    expect(args.p_next_action).toBe(NEXT_ACTION);
  });

  it("fails when the RPC does not return a checkpoint id", async () => {
    const { call } = rpcCall(() => ok([]));
    await expect(saveSearchState(call, null, {}, "partial", null, 1)).rejects.toThrow(/missing checkpoint id/);
  });

  it("creates a run through discovery_rpc_run_create and returns its id", async () => {
    const { call, rpc } = rpcCall(() => ok([{ id: "run-1" }]));
    const checkpoint = { source: "wikidata", phase: "started", cursors: {}, target: 300 };
    await expect(createRun(call, "wikidata", 15, checkpoint)).resolves.toBe("run-1");
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_run_create", {
      p_source_key: "wikidata",
      p_domain: "all",
      p_request_budget: 15,
      p_checkpoint: checkpoint,
    });
  });

  it("fails when discovery_rpc_run_create returns no id", async () => {
    const { call } = rpcCall(() => ok([]));
    await expect(createRun(call, "wikidata", 15, { source: "wikidata" })).rejects.toThrow(/missing run id/);
  });
});

describe("AniNova Radar — run updates via discovery_rpc_run_update", () => {
  it("maps an intermediate progress update without status/finalize/error_summary", async () => {
    const { call, rpc } = rpcCall(() => ok(1));
    const checkpoint = { source: "wikidata", phase: "collecting", cursors: { anime: "Q10" }, target: 300 };
    await updateRun(call, "run-1", {
      requests_used: 3,
      records_seen: 5,
      works_created: 2,
      duplicates_skipped: 1,
      rate_limited: 0,
      checkpoint,
    });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_run_update", {
      p_run_id: "run-1",
      p_requests_used: 3,
      p_records_seen: 5,
      p_works_created: 2,
      p_duplicates_skipped: 1,
      p_rate_limited: 0,
      p_checkpoint: checkpoint,
    });
  });

  it("maps the final update to p_finalize=true with the final status and explicit error_summary", async () => {
    const { call, rpc } = rpcCall(() => ok(1));
    const checkpoint = { source: "wikidata", phase: "completed", cursors: {}, counts: {} };
    await updateRun(call, "run-1", {
      status: "completed",
      finished_at: "2026-12-21T00:00:00.000Z",
      requests_used: 4,
      records_seen: 6,
      works_created: 2,
      duplicates_skipped: 1,
      rate_limited: 0,
      checkpoint,
      error_summary: null,
    });
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_run_update", {
      p_run_id: "run-1",
      p_status: "completed",
      p_finalize: true,
      p_requests_used: 4,
      p_records_seen: 6,
      p_works_created: 2,
      p_duplicates_skipped: 1,
      p_rate_limited: 0,
      p_checkpoint: checkpoint,
      p_error_summary: null,
    });
  });

  it("maps the failure path to status=failed with the error message", async () => {
    const { call, rpc } = rpcCall(() => ok(1));
    await updateRun(call, "run-1", {
      status: "failed",
      finished_at: "2026-12-21T00:00:00.000Z",
      requests_used: 1,
      records_seen: 0,
      works_created: 0,
      duplicates_skipped: 0,
      rate_limited: 0,
      checkpoint: { source: "wikidata", phase: "failed", cursors: {} },
      error_summary: "boom",
    });
    const args = rpc.mock.calls[0][1];
    expect(args.p_status).toBe("failed");
    expect(args.p_finalize).toBe(true);
    expect(args.p_error_summary).toBe("boom");
    expect(args.p_finished_at).toBeUndefined();
  });

  it("surfaces RPC errors from run updates", async () => {
    const { call } = rpcCall(() => fail("run not found", "P0002"));
    await expect(updateRunRpc(call, "run-x", { requests_used: 1 })).rejects.toThrow(/Cannot update discovery run: run not found/);
  });

  it("succeeds when the RPC reports exactly one updated row (number 1 or decimal string '1')", async () => {
    const numeric = rpcCall(() => ok(1));
    await expect(updateRunRpc(numeric.call, "run-1", { requests_used: 1 })).resolves.toBeUndefined();
    expect(numeric.rpc).toHaveBeenCalledTimes(1);

    const asString = rpcCall(() => ok("1"));
    await expect(updateRunRpc(asString.call, "run-1", { requests_used: 1 })).resolves.toBeUndefined();
  });

  it("does not hide a no-op or an unknown run id: row count 0 is an error", async () => {
    const { call } = rpcCall(() => ok(0));
    await expect(updateRunRpc(call, "run-missing", { requests_used: 1 }))
      .rejects.toThrow(/Cannot update discovery run: expected exactly 1 updated row, got 0/);
  });

  it("treats row count > 1 as an error", async () => {
    const { call } = rpcCall(() => ok(2));
    await expect(updateRunRpc(call, "run-1", { requests_used: 1 }))
      .rejects.toThrow(/Cannot update discovery run: expected exactly 1 updated row, got 2/);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["string '0'", "0"],
    ["string '2'", "2"],
    ["empty string", ""],
    ["non-numeric string", "one"],
    ["fraction 1.5", 1.5],
    ["boolean true", true],
    ["object", { count: 1 }],
    ["array", [1]],
  ])("rejects an invalid run_update row count payload: %s", async (_label, data) => {
    const { call } = rpcCall(() => ok(data));
    await expect(updateRunRpc(call, "run-1", { requests_used: 1 }))
      .rejects.toThrow(/Cannot update discovery run: expected exactly 1 updated row/);
  });

  it("propagates the row-count failure through the radar updateRun wrapper", async () => {
    const { call } = rpcCall(() => ok(0));
    await expect(updateRun(call, "run-missing", {
      status: "failed",
      finished_at: "2026-12-21T00:00:00.000Z",
      requests_used: 1,
    })).rejects.toThrow(/Cannot update discovery run: expected exactly 1 updated row, got 0/);
  });
});

describe("AniNova Radar — works_touch scope and semantics", () => {
  const observedAt = "2026-12-21T00:00:00.000Z";
  const unknownId = "22222222-2222-4222-8222-222222222222";

  it("does not call discovery_rpc_works_touch for an empty id list", async () => {
    const { call, rpc } = rpcCall(() => fail("must not be called"));
    await expect(touchWorks(call, [], observedAt)).resolves.toBe(0);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("returns the SQL row count and treats unknown ids (0 rows) as a non-error", async () => {
    const { call, rpc } = rpcCall(() => ok(0));
    await expect(touchWorks(call, [unknownId], observedAt)).resolves.toBe(0);
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_touch", {
      p_work_ids: [unknownId],
      p_observed_at: observedAt,
    });
  });

  it("passes only verified work ids from works_find/works_create and the observed timestamp", async () => {
    const { call, rpc } = rpcCall(() => ok(2));
    const ids = ["11111111-1111-4111-8111-111111111111", "33333333-3333-4333-8333-333333333333"];
    await expect(touchWorks(call, ids, observedAt)).resolves.toBe(2);
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_works_touch", {
      p_work_ids: ids,
      p_observed_at: observedAt,
    });
  });

  it("surfaces works_touch RPC errors with the operation prefix", async () => {
    const { call } = rpcCall(() => fail("touch denied", "42501"));
    await expect(touchWorks(call, [unknownId], observedAt))
      .rejects.toThrow(/Cannot refresh discovery last-seen markers: touch denied/);
  });
});

describe("AniNova Radar — candidate batch persistence through RPC only", () => {
  const observedAt = "2026-12-21T00:00:00.000Z";
  const existingCandidate = {
    qid: "Q1",
    canonicalKey: "wikidata:Q1",
    mediaType: "anime",
    titlePrimary: "Existing Anime",
    titleOriginal: "原作",
    titleRu: "Существующее аниме",
    titleEn: "Existing Anime",
    sourceUrl: "https://www.wikidata.org/wiki/Q1",
    descriptionRu: "Описание",
    descriptionEn: "Description",
    publishedAt: null,
    metadata: { wikidata_qid: "Q1", license: "CC0", usage_scope: "metadata_only" },
  };
  const newCandidate = {
    ...existingCandidate,
    qid: "Q2",
    canonicalKey: "wikidata:Q2",
    titlePrimary: "New Anime",
    titleOriginal: "新作",
    titleRu: "Новое аниме",
    titleEn: "New Anime",
    sourceUrl: "https://www.wikidata.org/wiki/Q2",
    metadata: { wikidata_qid: "Q2", license: "CC0", usage_scope: "metadata_only" },
  };
  const invalidCandidate = {
    ...existingCandidate,
    qid: "Q3",
    canonicalKey: "wikidata:Q3",
    titlePrimary: "",
  };
  const hashOf = (observation: { observed_payload: unknown }) =>
    createHash("sha256").update(JSON.stringify(observation.observed_payload)).digest("hex");

  it("maps a candidate to the safe work row and observation payload", () => {
    const work = toWorkRow(newCandidate);
    expect(work).toEqual({
      canonical_key: "wikidata:Q2",
      media_type: "anime",
      part_kind: "main",
      title_primary: "New Anime",
      title_original: "新作",
      title_ru: "Новое аниме",
      title_en: "New Anime",
      release_status: "unknown",
      metadata_status: "needs_review",
      publication_review_status: "pending_review",
      source_key: "wikidata",
      source_url: "https://www.wikidata.org/wiki/Q2",
      confidence: 0.6,
      metadata: newCandidate.metadata,
    });
    const observation = toObservation(newCandidate, "work-new", observedAt);
    expect(observation).toMatchObject({
      entity_type: "work",
      entity_id: "work-new",
      source_key: "wikidata",
      source_item_key: "Q2",
      source_url: "https://www.wikidata.org/wiki/Q2",
      observed_at: observedAt,
    });
    expect(observation.payload_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(observation.observed_payload).toMatchObject({
      wikidata_qid: "Q2",
      source_license: "CC0",
      source_scope: "metadata_only",
    });
  });

  const existingWorkRow = (candidate: typeof existingCandidate, id: string) => ({
    id,
    canonical_key: candidate.canonicalKey,
    media_type: candidate.mediaType,
    part_kind: "main",
    title_primary: candidate.titlePrimary,
    title_original: candidate.titleOriginal,
    title_ru: candidate.titleRu,
    title_en: candidate.titleEn,
    source_key: "wikidata",
    source_url: candidate.sourceUrl,
    metadata: {
      wikidata_qid: candidate.qid,
      external_ids: { wikidata: candidate.qid },
      license: "CC0",
      usage_scope: "metadata_only",
    },
  });
  const expectedNewWork = (candidate: typeof existingCandidate) => ({
    ...toWorkRow(candidate),
    metadata: withNewWorkMetadata(candidate, "wikidata", observedAt),
  });

  it("persists a page using exactly the RPC sequence find → create → merge → touch → find observations → create observations", async () => {
    const existingObservation = toObservation(existingCandidate, "work-existing", observedAt);
    const newObservation = toObservation(newCandidate, "work-new", observedAt);
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return ok([existingWorkRow(existingCandidate, "work-existing")]);
      if (name === "discovery_rpc_works_create") return ok([{ id: "work-new", canonical_key: "wikidata:Q2" }]);
      if (name === "discovery_rpc_works_merge") return ok(1);
      if (name === "discovery_rpc_works_touch") return ok(1);
      if (name === "discovery_rpc_observations_find") return ok([{ payload_hash: existingObservation.payload_hash }]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      return fail("unexpected " + name);
    });

    const result = await persistCandidateBatch(
      call,
      [existingCandidate, newCandidate, invalidCandidate],
      observedAt,
    );

    expect(result).toEqual({
      created: 1, updated: 0, duplicates: 1, invalid: 1,
      exact: 1, merged: 1, strong: 0, ambiguous: 0, touches: 1,
    });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_create",
      "discovery_rpc_works_merge",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    expect(rpc.mock.calls[0][1]).toEqual({ p_canonical_keys: ["wikidata:Q1", "wikidata:Q2"] });
    expect(rpc.mock.calls[1][1]).toEqual({
      p_source_key: "wikidata",
      p_works: [expectedNewWork(newCandidate)],
    });
    const mergeArgs = rpc.mock.calls[2][1] as { p_work_id: string; p_patch: Record<string, unknown> };
    expect(mergeArgs.p_work_id).toBe("work-existing");
    expect(Object.keys(mergeArgs.p_patch)).toEqual(["metadata"]);
    expect(rpc.mock.calls[3][1]).toEqual({
      p_work_ids: ["work-existing"],
      p_observed_at: observedAt,
    });
    expect(rpc.mock.calls[4][1]).toEqual({
      p_source_key: "wikidata",
      p_hashes: [existingObservation.payload_hash, newObservation.payload_hash],
    });
    expect(rpc.mock.calls[5][1]).toEqual({
      p_source_key: "wikidata",
      p_observations: [newObservation],
    });
  });

  it("never touches newly created works: works_touch is skipped when works_find returned nothing", async () => {
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return ok([]);
      if (name === "discovery_rpc_works_create") return ok([{ id: "work-new", canonical_key: "wikidata:Q2" }]);
      if (name === "discovery_rpc_observations_find") return ok([]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      return fail("unexpected " + name);
    });

    const result = await persistCandidateBatch(call, [newCandidate], observedAt);

    expect(result).toEqual({
      created: 1, updated: 0, duplicates: 0, invalid: 0,
      exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0,
    });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_create",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
  });

  it("counts an existing work with a new payload hash as an update and does not create works", async () => {
    const existingObservation = toObservation(existingCandidate, "work-existing", observedAt);
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return ok([existingWorkRow(existingCandidate, "work-existing")]);
      if (name === "discovery_rpc_works_merge") return ok(1);
      if (name === "discovery_rpc_works_touch") return ok(1);
      if (name === "discovery_rpc_observations_find") return ok([]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      return fail("unexpected " + name);
    });

    const result = await persistCandidateBatch(
      call,
      [{ ...existingCandidate, descriptionRu: "Новое описание" }],
      observedAt,
    );

    expect(result).toEqual({
      created: 0, updated: 1, duplicates: 1, invalid: 0,
      exact: 1, merged: 1, strong: 0, ambiguous: 0, touches: 1,
    });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_merge",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    const createdObservation = (rpc.mock.calls[4][1] as { p_observations: Array<{ entity_id: string }> }).p_observations[0];
    expect(createdObservation.entity_id).toBe("work-existing");
    expect(hashOf(existingObservation)).toHaveLength(64);
  });

  it("skips all RPC calls when no candidate has a title", async () => {
    const { call, rpc } = rpcCall(() => fail("must not be called"));
    const result = await persistCandidateBatch(call, [invalidCandidate], observedAt);
    expect(result).toEqual({
      created: 0, updated: 0, duplicates: 0, invalid: 1,
      exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0,
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("stops on the first RPC error and does not write later steps", async () => {
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return fail("duplicate check denied");
      return ok(null);
    });
    await expect(persistCandidateBatch(call, [newCandidate], observedAt))
      .rejects.toThrow(/Cannot check discovery duplicates: duplicate check denied/);
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual(["discovery_rpc_works_find"]);
  });

  it("propagates works_create / works_merge / works_touch / observations errors with their operation prefixes", async () => {
    const scenario = (failAt: string, message: string, existingKey: string | null = null) => {
      const calls: string[] = [];
      const wrapped = rpcCall((name) => {
        calls.push(name);
        if (name === failAt) return fail(message);
        if (name === "discovery_rpc_works_find") {
          return ok(existingKey ? [existingWorkRow(existingCandidate, "work-existing")] : []);
        }
        if (name === "discovery_rpc_works_create") return ok([{ id: "work-new", canonical_key: "wikidata:Q2" }]);
        if (name === "discovery_rpc_works_merge") return ok(1);
        if (name === "discovery_rpc_works_touch") return ok(1);
        if (name === "discovery_rpc_observations_find") return ok([]);
        if (name === "discovery_rpc_observations_create") return ok(1);
        return fail("unexpected " + name);
      });
      return { ...wrapped, calls };
    };

    const createFail = scenario("discovery_rpc_works_create", "insert denied");
    await expect(persistCandidateBatch(createFail.call, [newCandidate], observedAt))
      .rejects.toThrow(/Cannot insert discovery candidates: insert denied/);
    expect(createFail.calls).toEqual(["discovery_rpc_works_find", "discovery_rpc_works_create"]);

    const mergeFail = scenario("discovery_rpc_works_merge", "merge denied", "wikidata:Q1");
    await expect(persistCandidateBatch(mergeFail.call, [existingCandidate], observedAt))
      .rejects.toThrow(/Cannot merge discovery metadata: merge denied/);
    expect(mergeFail.calls).toEqual(["discovery_rpc_works_find", "discovery_rpc_works_merge"]);

    const touchFail = scenario("discovery_rpc_works_touch", "touch denied", "wikidata:Q1");
    await expect(persistCandidateBatch(touchFail.call, [existingCandidate], observedAt))
      .rejects.toThrow(/Cannot refresh discovery last-seen markers: touch denied/);
    expect(touchFail.calls).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_merge",
      "discovery_rpc_works_touch",
    ]);

    const obsFindFail = scenario("discovery_rpc_observations_find", "obs find denied", "wikidata:Q1");
    await expect(persistCandidateBatch(obsFindFail.call, [existingCandidate], observedAt))
      .rejects.toThrow(/Cannot check discovery observations: obs find denied/);
    expect(obsFindFail.calls).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_merge",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
    ]);

    const obsCreateFail = scenario("discovery_rpc_observations_create", "obs create denied", "wikidata:Q1");
    await expect(persistCandidateBatch(obsCreateFail.call, [existingCandidate], observedAt))
      .rejects.toThrow(/Cannot persist discovery observations: obs create denied/);
    expect(obsCreateFail.calls).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_merge",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
  });

  it("resolves cross-source AniList candidates by external ID and merges into the existing work", async () => {
    const anilistCandidate = {
      canonicalKey: "anilist:anime:16498",
      sourceKey: "anilist",
      mediaType: "anime",
      titlePrimary: "Shingeki no Kyojin",
      titleOriginal: "進撃の巨人",
      titleRu: null,
      titleEn: "Attack on Titan",
      descriptionEn: "Several hundred years ago, humans were nearly exterminated by titans.",
      sourceUrl: "https://anilist.co/anime/16498",
      metadata: {
        anilist_id: 16498,
        mal_id: 5114,
        format: "TV",
        external_ids: { anilist_anime: "16498", mal_anime: "5114" },
      },
    };
    const resolvedWork = {
      id: "work-q3",
      canonical_key: "wikidata:Q3",
      media_type: "anime",
      part_kind: "main",
      title_primary: "Attack on Titan",
      title_original: "進撃の巨人",
      title_ru: null,
      title_en: "Attack on Titan",
      source_key: "wikidata",
      source_url: "https://www.wikidata.org/wiki/Q3",
      metadata: {
        wikidata_qid: "Q3",
        external_ids: { wikidata: "Q3", mal_anime: "5114" },
        descriptions: { en: "Manga and anime series." },
      },
    };
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return ok([]);
      if (name === "discovery_rpc_works_resolve") return ok([resolvedWork]);
      if (name === "discovery_rpc_works_merge") return ok(1);
      if (name === "discovery_rpc_works_touch") return ok(1);
      if (name === "discovery_rpc_observations_find") return ok([]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      return fail("unexpected " + name);
    });

    const result = await persistCandidateBatch(call, [anilistCandidate], observedAt, { sourceKey: "anilist" });

    expect(result).toEqual({
      created: 0, updated: 1, duplicates: 1, invalid: 0,
      exact: 1, merged: 1, strong: 0, ambiguous: 0, touches: 1,
    });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_resolve",
      "discovery_rpc_works_merge",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    expect(rpc.mock.calls[1][1]).toEqual({ p_identities: [{ type: "mal_anime", value: "5114" }] });
    const mergeArgs = rpc.mock.calls[2][1] as { p_work_id: string; p_patch: { metadata: Record<string, unknown> } };
    expect(mergeArgs.p_work_id).toBe("work-q3");
    const mergedMeta = mergeArgs.p_patch.metadata;
    expect((mergedMeta.external_ids as Record<string, string>).anilist_anime).toBe("16498");
    expect(mergedMeta.title_ru ?? null).toBeNull();
    expect(Array.isArray(mergedMeta.sources)).toBe(true);
    const created = (rpc.mock.calls[5][1] as { p_source_key: string; p_observations: Array<Record<string, unknown>> });
    expect(created.p_source_key).toBe("anilist");
    expect(created.p_observations[0]).toMatchObject({
      entity_id: "work-q3",
      source_key: "anilist",
      source_item_key: "16498",
    });
  });

  it("flags an in-batch strong title+year match with dedup_review and never merges the works", async () => {
    const first = {
      qid: "Q3",
      canonicalKey: "wikidata:Q3",
      sourceKey: "wikidata",
      mediaType: "anime",
      titlePrimary: "Attack on Titan",
      titleOriginal: null,
      titleRu: null,
      titleEn: "Attack on Titan",
      sourceUrl: "https://www.wikidata.org/wiki/Q3",
      publishedAt: "2013-04-07",
      metadata: { source: "wikidata", wikidata_qid: "Q3", publication_date: "2013-04-07" },
    };
    const second = {
      ...first,
      qid: "Q9",
      canonicalKey: "wikidata:Q9",
      sourceUrl: "https://www.wikidata.org/wiki/Q9",
      metadata: { source: "wikidata", wikidata_qid: "Q9", publication_date: "2013-04-07" },
    };
    const { call, rpc } = rpcCall((name, args) => {
      if (name === "discovery_rpc_works_find") return ok([]);
      if (name === "discovery_rpc_works_create") {
        return ok((args.p_works as Array<{ canonical_key: string }>).map((row, index) => ({
          id: "work-new-" + (index + 1),
          canonical_key: row.canonical_key,
        })));
      }
      if (name === "discovery_rpc_works_merge") return ok(1);
      if (name === "discovery_rpc_observations_find") return ok([]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      return fail("unexpected " + name);
    });

    const result = await persistCandidateBatch(call, [first, second], observedAt);

    expect(result).toEqual({
      created: 2, updated: 0, duplicates: 0, invalid: 0,
      exact: 0, merged: 1, strong: 1, ambiguous: 0, touches: 0,
    });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_create",
      "discovery_rpc_works_merge",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    const works = (rpc.mock.calls[1][1] as { p_source_key: string; p_works: Array<{ metadata: Record<string, unknown> }> }).p_works;
    expect(rpc.mock.calls[1][1]).toMatchObject({ p_source_key: "wikidata" });
    // First work: plain new work. Second work: created separately with a review marker.
    expect(works[0].metadata.dedup_review).toBeUndefined();
    expect(works[1].metadata.dedup_review).toMatchObject({
      decision: "strong",
      reason: "title_plus_corroboration",
      matched_work_id: null,
      matched_canonical_key: "wikidata:Q3",
      matched_work_in_batch: true,
      detected_at: observedAt,
    });
    // Merge pass only fills matched_work_id of the review marker on the second work.
    const mergeArgs = rpc.mock.calls[2][1] as { p_work_id: string; p_patch: { metadata: Record<string, unknown> } };
    expect(mergeArgs.p_work_id).toBe("work-new-2");
    expect(Object.keys(mergeArgs.p_patch)).toEqual(["metadata"]);
    expect(mergeArgs.p_patch.metadata.dedup_review).toMatchObject({
      decision: "strong",
      matched_work_id: "work-new-1",
      matched_work_in_batch: true,
    });
    const observations = (rpc.mock.calls[4][1] as { p_observations: Array<{ entity_id: string }> }).p_observations;
    expect(observations.map((entry) => entry.entity_id)).toEqual(["work-new-1", "work-new-2"]);
  });

  it("creates a separate work with dedup_review for a conflicting identity and never merges it", async () => {
    const anilistCandidate = {
      canonicalKey: "anilist:anime:2",
      sourceKey: "anilist",
      mediaType: "anime",
      titlePrimary: "Some Anime",
      titleOriginal: null,
      titleRu: null,
      titleEn: "Some Anime",
      descriptionEn: null,
      sourceUrl: "https://anilist.co/anime/2",
      metadata: {
        anilist_id: 2,
        mal_id: 111,
        external_ids: { anilist_anime: "2", mal_anime: "111" },
      },
    };
    const conflictingWork = {
      id: "work-q3",
      canonical_key: "wikidata:Q3",
      media_type: "anime",
      part_kind: "main",
      title_primary: "Another Anime",
      title_original: null,
      title_ru: null,
      title_en: "Another Anime",
      source_key: "wikidata",
      source_url: "https://www.wikidata.org/wiki/Q3",
      metadata: {
        wikidata_qid: "Q3",
        external_ids: { wikidata: "Q3", mal_anime: "111", anilist_anime: "999" },
      },
    };
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return ok([]);
      if (name === "discovery_rpc_works_resolve") return ok([conflictingWork]);
      if (name === "discovery_rpc_works_create") return ok([{ id: "work-new", canonical_key: "anilist:anime:2" }]);
      if (name === "discovery_rpc_observations_find") return ok([]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      return fail("unexpected " + name);
    });

    const result = await persistCandidateBatch(call, [anilistCandidate], observedAt, { sourceKey: "anilist" });

    expect(result).toEqual({
      created: 1, updated: 0, duplicates: 0, invalid: 0,
      exact: 0, merged: 0, strong: 0, ambiguous: 1, touches: 0,
    });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_resolve",
      "discovery_rpc_works_create",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    const works = (rpc.mock.calls[2][1] as { p_works: Array<{ metadata: Record<string, unknown> }> }).p_works;
    expect(works[0].metadata.dedup_review).toMatchObject({
      decision: "ambiguous",
      reason: "conflicting_identity",
      matched_work_id: "work-q3",
      matched_work_in_batch: false,
    });
  });

  it("merges an in-batch exact duplicate into the work created earlier in the same batch", async () => {
    const base = {
      sourceKey: "wikidata",
      mediaType: "anime",
      titlePrimary: "Same Show",
      titleOriginal: "同じ",
      titleRu: "Тот же сериал",
      titleEn: "Same Show",
      descriptionRu: null,
      descriptionEn: null,
      publishedAt: null,
    };
    const first = {
      ...base,
      qid: "Q775",
      canonicalKey: "wikidata:Q775",
      sourceUrl: "https://www.wikidata.org/wiki/Q775",
      metadata: { wikidata_qid: "Q775", external_ids: { wikidata: "Q775", mal_anime: "777" } },
    };
    const second = {
      ...base,
      qid: "Q776",
      canonicalKey: "wikidata:Q776",
      sourceUrl: "https://www.wikidata.org/wiki/Q776",
      metadata: { wikidata_qid: "Q776", external_ids: { wikidata: "Q776", mal_anime: "777" } },
    };
    const { call, rpc } = rpcCall((name, args) => {
      if (name === "discovery_rpc_works_find") return ok([]);
      if (name === "discovery_rpc_works_resolve") return ok([]);
      if (name === "discovery_rpc_works_create") {
        return ok((args.p_works as Array<{ canonical_key: string }>).map((row, index) => ({
          id: "work-new-" + (index + 1),
          canonical_key: row.canonical_key,
        })));
      }
      if (name === "discovery_rpc_works_merge") return ok(1);
      if (name === "discovery_rpc_observations_find") return ok([]);
      if (name === "discovery_rpc_observations_create") return ok(1);
      return fail("unexpected " + name);
    });

    const result = await persistCandidateBatch(call, [first, second], observedAt);

    expect(result).toEqual({
      created: 1, updated: 0, duplicates: 1, invalid: 0,
      exact: 1, merged: 1, strong: 0, ambiguous: 0, touches: 0,
    });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_resolve",
      "discovery_rpc_works_create",
      "discovery_rpc_works_merge",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    expect(rpc.mock.calls[1][1]).toEqual({ p_identities: [{ type: "mal_anime", value: "777" }] });
    const createdWorks = (rpc.mock.calls[2][1] as { p_works: Array<{ canonical_key: string }> }).p_works;
    expect(createdWorks.map((row) => row.canonical_key)).toEqual(["wikidata:Q775"]);
    const mergeArgs = rpc.mock.calls[3][1] as { p_work_id: string; p_patch: { metadata: Record<string, unknown> } };
    expect(mergeArgs.p_work_id).toBe("work-new-1");
    // The existing Wikidata QID is kept; the second QID is recorded as a conflict, not silently chosen.
    expect((mergeArgs.p_patch.metadata.external_ids as Record<string, string>).wikidata).toBe("Q775");
    const conflicts = mergeArgs.p_patch.metadata.conflicts as Array<Record<string, unknown>>;
    expect(conflicts).toContainEqual({ field: "external_ids.wikidata", kept: "Q775", seen: "Q776", source: "wikidata" });
    const mergedSources = mergeArgs.p_patch.metadata.sources as Array<{ source: string; external_id: string }>;
    expect(mergedSources.some((entry) => entry.source === "wikidata" && entry.external_id === "Q776")).toBe(true);
    const observations = (rpc.mock.calls[5][1] as { p_observations: Array<{ entity_id: string; source_key: string; source_item_key: string }> }).p_observations;
    expect(observations.map((entry) => [entry.entity_id, entry.source_key, entry.source_item_key])).toEqual([
      ["work-new-1", "wikidata", "Q775"],
      ["work-new-1", "wikidata", "Q776"],
    ]);
  });
});

describe("AniNova Discovery preflight via discovery_rpc_source_get", () => {
  const ENV = {
    NEXT_PUBLIC_SUPABASE_URL: "https://lbuqkcwlvqfyfzwgokdu.supabase.co",
    SUPABASE_SERVICE_KEY: "unit-test-placeholder-key",
  };

  it("accepts only the staging project URL over https", () => {
    expect(configuration(ENV)).toEqual({
      url: "https://lbuqkcwlvqfyfzwgokdu.supabase.co",
      key: "unit-test-placeholder-key",
    });
    expect(configuration({ SUPABASE_URL: "https://lbuqkcwlvqfyfzwgokdu.supabase.co/", SUPABASE_SERVICE_KEY: "k" }).url)
      .toBe("https://lbuqkcwlvqfyfzwgokdu.supabase.co");
    expect(() => configuration({})).toThrow(/Missing staging Supabase URL or service key/);
    expect(() => configuration({ NEXT_PUBLIC_SUPABASE_URL: "not a url", SUPABASE_SERVICE_KEY: "k" })).toThrow(/Supabase URL is invalid/);
    expect(() => configuration({ NEXT_PUBLIC_SUPABASE_URL: "http://lbuqkcwlvqfyfzwgokdu.supabase.co", SUPABASE_SERVICE_KEY: "k" }))
      .toThrow(/Refusing to probe a non-staging Supabase project/);
    expect(() => configuration({ NEXT_PUBLIC_SUPABASE_URL: "https://zroevqmqnsyglyodgunz.supabase.co", SUPABASE_SERVICE_KEY: "k" }))
      .toThrow(/Refusing to probe a non-staging Supabase project/);
  });

  it("builds a POST request to /rest/v1/rpc/discovery_rpc_source_get without Accept-Profile", () => {
    const request = buildSourceRequest("https://lbuqkcwlvqfyfzwgokdu.supabase.co", "unit-test-placeholder-key");
    expect(request.url).toBe("https://lbuqkcwlvqfyfzwgokdu.supabase.co/rest/v1/rpc/discovery_rpc_source_get");
    expect(request.init.method).toBe("POST");
    expect(JSON.parse(String(request.init.body))).toEqual({ p_source_key: "wikidata" });
    expect(request.init.headers).toMatchObject({
      apikey: "unit-test-placeholder-key",
      Authorization: "Bearer unit-test-placeholder-key",
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-AniNova-Discovery": "read-only-preflight",
    });
    expect(Object.keys(request.init.headers).map((name) => name.toLowerCase())).not.toContain("accept-profile");
    expect(request.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("accepts exactly one approved metadata-only source row", () => {
    expect(assertApprovedSourceRow([APPROVED_SOURCE])).toEqual(APPROVED_SOURCE);
    expect(() => assertApprovedSourceRow([])).toThrow(/Expected exactly one discovery\.sources\.wikidata registry row; received 0/);
    expect(() => assertApprovedSourceRow([APPROVED_SOURCE, APPROVED_SOURCE])).toThrow(/received 2/);
    expect(() => assertApprovedSourceRow({ length: 1 })).toThrow(/non-array/);
    expect(() => assertApprovedSourceRow([{ ...APPROVED_SOURCE, terms_review_status: "pending_review" }])).toThrow(/metadata-only approved state/);
    expect(() => assertApprovedSourceRow([{ ...APPROVED_SOURCE, metadata_allowed: false }])).toThrow(/metadata-only approved state/);
    expect(() => assertApprovedSourceRow([{ ...APPROVED_SOURCE, direct_api_allowed: false }])).toThrow(/metadata-only approved state/);
    expect(() => assertApprovedSourceRow([{ ...APPROVED_SOURCE, language_availability_allowed: true }])).toThrow(/metadata-only approved state/);
  });

  it("prints PASS and makes exactly one RPC read on a healthy staging response", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => [APPROVED_SOURCE],
    }));
    const lines: string[] = [];
    await runPreflight({ env: ENV, fetchImpl, log: (line: string) => lines.push(String(line)) });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, { method: string; headers: Record<string, string>; body: string }];
    expect(url).toBe("https://lbuqkcwlvqfyfzwgokdu.supabase.co/rest/v1/rpc/discovery_rpc_source_get");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ p_source_key: "wikidata" });
    expect(JSON.stringify(init.headers)).not.toContain("Accept-Profile");
    expect(lines).toEqual([
      "Discovery Data API preflight: PASS",
      "Project ref: lbuqkcwlvqfyfzwgokdu",
      "Schema: discovery",
      "RPC: public.discovery_rpc_source_get",
      "Source: wikidata (approved, metadata-only)",
      "No database writes or external source requests were made.",
    ]);
  });

  it("reports HTTP status and PostgREST code without leaking response bodies", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({ code: "PGRST202", message: "secret-detail-must-not-be-printed" }),
    }));
    await expect(runPreflight({ env: ENV, fetchImpl, log: () => {} }))
      .rejects.toThrow(/Supabase discovery RPC read failed: HTTP 404 \(code PGRST202\)/);
    try {
      await runPreflight({ env: ENV, fetchImpl, log: () => {} });
    } catch (error) {
      expect(String(error)).not.toContain("secret-detail-must-not-be-printed");
    }
  });

  it("falls back to code 'unknown' when the error body is not JSON", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => {
        throw new Error("not json");
      },
    }));
    await expect(runPreflight({ env: ENV, fetchImpl, log: () => {} }))
      .rejects.toThrow(/HTTP 401 \(code unknown\)/);
  });

  it("fails when the RPC returns an unapproved or missing row", async () => {
    const unapproved = vi.fn(async () => ({ ok: true, status: 200, json: async () => [{ ...APPROVED_SOURCE, language_availability_allowed: true }] }));
    await expect(runPreflight({ env: ENV, fetchImpl: unapproved, log: () => {} })).rejects.toThrow(/metadata-only approved state/);

    const empty = vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }));
    await expect(runPreflight({ env: ENV, fetchImpl: empty, log: () => {} })).rejects.toThrow(/Expected exactly one/);
  });
});

describe("AniNova Discovery — no direct discovery.* PostgREST access in the scripts", () => {
  const scriptsDir = path.resolve(__dirname, "..", "scripts", "discovery");
  // Full-line comments are stripped before scanning, so documentation that
  // names a forbidden pattern is not mistaken for an actual call.
  const stripComments = (source: string) =>
    source
      .split(/\r?\n/)
      .filter((line) => {
        const trimmed = line.trim();
        return !(trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*"));
      })
      .join("\n");
  const radarSource = readFileSync(path.join(scriptsDir, "radar.mjs"), "utf8");
  const preflightSource = readFileSync(path.join(scriptsDir, "preflight.mjs"), "utf8");
  const rpcSource = readFileSync(path.join(scriptsDir, "rpc.mjs"), "utf8");
  const radarCode = stripComments(radarSource);
  const preflightCode = stripComments(preflightSource);
  const rpcCode = stripComments(rpcSource);

  it("radar.mjs uses only supabase.rpc() and never .schema()/.from()/rest/v1 table paths", () => {
    // The only `.update(` in radar code is node:crypto createHash().update(...).
    expect(radarCode).toMatch(/const sha256 = /);
    const radarWithoutHashing = radarCode.replace(/const sha256 = .*/, "");
    expect(radarCode).not.toMatch(/\.schema\s*\(/);
    expect(radarCode).not.toMatch(/\.from\s*\(/);
    expect(radarWithoutHashing).not.toMatch(/\.insert\s*\(/);
    expect(radarWithoutHashing).not.toMatch(/\.update\s*\(/);
    expect(radarWithoutHashing).not.toMatch(/\.upsert\s*\(/);
    expect(radarWithoutHashing).not.toMatch(/\.delete\s*\(/);
    expect(radarCode).not.toContain("/rest/v1/");
    expect(radarCode).not.toContain("Accept-Profile");
    expect(radarCode).not.toContain('"discovery"');
    expect(radarCode).not.toContain("'discovery'");
  });

  it("rpc.mjs contains only the RPC function names and no schema/table access", () => {
    expect(rpcCode).not.toMatch(/\.schema\s*\(/);
    expect(rpcCode).not.toMatch(/\.from\s*\(/);
    expect(rpcCode).not.toContain("/rest/v1/");
    expect(rpcCode).not.toContain("Accept-Profile");
    expect(rpcCode).not.toMatch(/\.(insert|update|upsert|delete)\s*\(/);
  });

  it("preflight.mjs reads the source registry through the RPC endpoint only", () => {
    expect(preflightCode).not.toContain("Accept-Profile");
    expect(preflightCode).not.toContain("/rest/v1/sources");
    expect(preflightCode).not.toContain("source_key=eq.");
    expect(preflightCode).not.toMatch(/\.schema\s*\(/);
    expect(preflightCode).toContain('"/rest/v1/rpc/" + RPC_NAME');
    expect(preflightCode).toContain('RPC_NAME = "discovery_rpc_source_get"');
  });

  it("every RPC name referenced by radar/preflight/rpc belongs to the 10-RPC contract", () => {
    const allowed = new Set<string>(Object.values(DISCOVERY_RPC));
    for (const source of [radarCode, preflightCode, rpcCode]) {
      const found = source.match(/discovery_rpc_[a-z_]+/g) ?? [];
      for (const name of found) {
        expect(allowed.has(name)).toBe(true);
      }
    }
  });
});

describe("AniNova Radar — strict row counts for works_touch / observations_create (Phase 1E.2)", () => {
  const observedAt = "2026-12-21T00:00:00.000Z";
  const invalidPayloads: Array<[string, unknown]> = [
    ["null", null],
    ["undefined", undefined],
    ["boolean true", true],
    ["boolean false", false],
    ["object", { count: 1 }],
    ["array", [1]],
    ["empty string", ""],
    ["non-integer string", "1.5"],
    ["negative number", -1],
    ["non-integer number", 1.5],
    ["negative string", "-1"],
  ];

  it.each(invalidPayloads)("touchWorks rejects an invalid row count payload: %s", async (_label, data) => {
    const { call } = rpcCall(() => ok(data));
    await expect(touchWorks(call, ["11111111-1111-4111-8111-111111111111"], observedAt))
      .rejects.toThrow(/Cannot refresh discovery last-seen markers: invalid row count payload/);
  });

  it.each(invalidPayloads)("createObservations rejects an invalid row count payload: %s", async (_label, data) => {
    const { call } = rpcCall(() => ok(data));
    await expect(createObservations(call, "wikidata", [{ entity_type: "work" }]))
      .rejects.toThrow(/Cannot persist discovery observations: invalid row count payload/);
  });

  it("accepts pure decimal strings as row counts", async () => {
    const touch = rpcCall(() => ok("2"));
    await expect(touchWorks(touch.call, ["id-1", "id-2"], observedAt)).resolves.toBe(2);
    const obs = rpcCall(() => ok("1"));
    await expect(createObservations(obs.call, "wikidata", [{ entity_type: "work" }])).resolves.toBe(1);
  });
});
