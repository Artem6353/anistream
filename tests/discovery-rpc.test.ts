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
  saveSearchState as saveSearchStateRpc,
  touchWorks,
  updateRun as updateRunRpc,
} from "../scripts/discovery/rpc.mjs";
import {
  loadSearchState,
  persistCandidateBatch,
  requireApprovedSource,
  saveSearchState,
  toObservation,
  toWorkRow,
  updateRun,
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
  it("declares exactly the 10 discovery RPC functions and no internal helper", () => {
    const names = Object.values(DISCOVERY_RPC);
    expect(names).toHaveLength(10);
    expect(new Set(names).size).toBe(10);
    for (const name of names) {
      expect(name).toMatch(/^discovery_rpc_[a-z_]+$/);
      expect(name).not.toContain("assert");
    }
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

describe("AniNova Radar — source permission check and search state via RPC", () => {
  it("accepts an approved metadata-only Wikidata source row", async () => {
    const { call, rpc } = rpcCall(() => ok([APPROVED_SOURCE]));
    await expect(requireApprovedSource(call)).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledWith("discovery_rpc_source_get", { p_source_key: "wikidata" });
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
      title_original: "原作",
      title_ru: "Существующее аниме",
      title_en: "Existing Anime",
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

  it("persists a page using exactly the RPC sequence find → create → touch → find observations → create observations", async () => {
    const existingObservation = toObservation(existingCandidate, "work-existing", observedAt);
    const newObservation = toObservation(newCandidate, "work-new", observedAt);
    const { call, rpc } = rpcCall((name) => {
      if (name === "discovery_rpc_works_find") return ok([{ id: "work-existing", canonical_key: "wikidata:Q1" }]);
      if (name === "discovery_rpc_works_create") return ok([{ id: "work-new", canonical_key: "wikidata:Q2" }]);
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

    expect(result).toEqual({ created: 1, updated: 0, duplicates: 1, invalid: 1 });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_create",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    expect(rpc.mock.calls[0][1]).toEqual({ p_canonical_keys: ["wikidata:Q1", "wikidata:Q2"] });
    expect(rpc.mock.calls[1][1]).toEqual({
      p_source_key: "wikidata",
      p_works: [toWorkRow(newCandidate)],
    });
    expect(rpc.mock.calls[2][1]).toEqual({
      p_work_ids: ["work-existing"],
      p_observed_at: observedAt,
    });
    expect(rpc.mock.calls[3][1]).toEqual({
      p_source_key: "wikidata",
      p_hashes: [existingObservation.payload_hash, newObservation.payload_hash],
    });
    expect(rpc.mock.calls[4][1]).toEqual({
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

    expect(result).toEqual({ created: 1, updated: 0, duplicates: 0, invalid: 0 });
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
      if (name === "discovery_rpc_works_find") return ok([{ id: "work-existing", canonical_key: "wikidata:Q1" }]);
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

    expect(result).toEqual({ created: 0, updated: 1, duplicates: 0, invalid: 0 });
    expect(rpc.mock.calls.map((entry) => entry[0])).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
    ]);
    const createdObservation = (rpc.mock.calls[3][1] as { p_observations: Array<{ entity_id: string }> }).p_observations[0];
    expect(createdObservation.entity_id).toBe("work-existing");
    expect(hashOf(existingObservation)).toHaveLength(64);
  });

  it("skips all RPC calls when no candidate has a title", async () => {
    const { call, rpc } = rpcCall(() => fail("must not be called"));
    const result = await persistCandidateBatch(call, [invalidCandidate], observedAt);
    expect(result).toEqual({ created: 0, updated: 0, duplicates: 0, invalid: 1 });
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

  it("propagates works_create / works_touch / observations errors with their operation prefixes", async () => {
    const scenario = (failAt: string, message: string, existingKey: string | null = null) => {
      const calls: string[] = [];
      const wrapped = rpcCall((name) => {
        calls.push(name);
        if (name === failAt) return fail(message);
        if (name === "discovery_rpc_works_find") {
          return ok(existingKey ? [{ id: "work-existing", canonical_key: existingKey }] : []);
        }
        if (name === "discovery_rpc_works_create") return ok([{ id: "work-new", canonical_key: "wikidata:Q2" }]);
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

    const touchFail = scenario("discovery_rpc_works_touch", "touch denied", "wikidata:Q1");
    await expect(persistCandidateBatch(touchFail.call, [existingCandidate], observedAt))
      .rejects.toThrow(/Cannot refresh discovery last-seen markers: touch denied/);
    expect(touchFail.calls).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_touch",
    ]);

    const obsFindFail = scenario("discovery_rpc_observations_find", "obs find denied", "wikidata:Q1");
    await expect(persistCandidateBatch(obsFindFail.call, [existingCandidate], observedAt))
      .rejects.toThrow(/Cannot check discovery observations: obs find denied/);
    expect(obsFindFail.calls).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
    ]);

    const obsCreateFail = scenario("discovery_rpc_observations_create", "obs create denied", "wikidata:Q1");
    await expect(persistCandidateBatch(obsCreateFail.call, [existingCandidate], observedAt))
      .rejects.toThrow(/Cannot persist discovery observations: obs create denied/);
    expect(obsCreateFail.calls).toEqual([
      "discovery_rpc_works_find",
      "discovery_rpc_works_touch",
      "discovery_rpc_observations_find",
      "discovery_rpc_observations_create",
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
