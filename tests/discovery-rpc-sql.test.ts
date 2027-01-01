/**
 * AniNova Discovery — SQL RPC layer (architecture B) against real PostgreSQL.
 *
 * Level of evidence: LOCAL_INTEGRATION (real PostgreSQL via PGlite, full
 * migration chain, real anon/authenticated/service_role roles, the 14
 * SECURITY DEFINER RPCs — 12 ingestion RPCs exposed through createDiscoveryRpc
 * plus the 2 W5.2 re-key RPCs called by direct SQL — and their grants).
 * NOT Supabase / PostgREST / HTTP.
 *
 * A minimal supabase-js stand-in translates named RPC arguments
 * (p_x => $n::type) into parameterised SQL, so scripts/discovery/rpc.mjs and
 * radar.mjs persistCandidateBatch run unchanged over the real functions.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { asRole, createHarness } from "../scripts/lib/pglite-harness.mjs";
import { createDiscoveryRpc } from "../scripts/discovery/rpc.mjs";
import { normalizeAniListCandidate } from "../scripts/discovery/anilist.mjs";
import { parseWikidataBindings } from "../scripts/discovery/wikidata.mjs";
import { persistCandidateBatch } from "../scripts/discovery/radar.mjs";

type Db = any;
type Row = Record<string, any>;

let db: Db;
let call: any;

const JSONB_PARAMS = new Set(["p_cursor", "p_checkpoint", "p_works", "p_identities", "p_patch", "p_observations"]);
const TEXT_ARRAY_PARAMS = new Set(["p_canonical_keys", "p_hashes"]);
const UUID_ARRAY_PARAMS = new Set(["p_work_ids"]);
const UUID_PARAMS = new Set(["p_state_id", "p_run_id", "p_work_id"]);
const INT_PARAMS = new Set([
  "p_request_budget", "p_attempts", "p_requests_used", "p_records_seen",
  "p_works_created", "p_duplicates_skipped", "p_rate_limited",
]);
const BOOL_PARAMS = new Set(["p_finalize"]);
const TIMESTAMP_PARAMS = new Set(["p_observed_at"]);
// RPCs that return a scalar integer row count (PostgREST -> JSON number).
const SCALAR_RPCS = new Set([
  "discovery_rpc_run_update", "discovery_rpc_works_touch",
  "discovery_rpc_works_merge", "discovery_rpc_observations_create",
]);

function castFor(param: string): string {
  if (JSONB_PARAMS.has(param)) return "::jsonb";
  if (TEXT_ARRAY_PARAMS.has(param)) return "::text[]";
  if (UUID_ARRAY_PARAMS.has(param)) return "::uuid[]";
  if (UUID_PARAMS.has(param)) return "::uuid";
  if (INT_PARAMS.has(param)) return "::integer";
  if (BOOL_PARAMS.has(param)) return "::boolean";
  if (TIMESTAMP_PARAMS.has(param)) return "::timestamptz";
  return "::text";
}

function pgArrayLiteral(values: unknown[]): string {
  const parts = values.map((value) => {
    if (value === null || value === undefined) return "NULL";
    return '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  });
  return "{" + parts.join(",") + "}";
}

function bindValue(param: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (JSONB_PARAMS.has(param)) return JSON.stringify(value);
  if (TEXT_ARRAY_PARAMS.has(param) || UUID_ARRAY_PARAMS.has(param)) return pgArrayLiteral(value as unknown[]);
  if (TIMESTAMP_PARAMS.has(param)) return value instanceof Date ? value.toISOString() : String(value);
  return value;
}

// Every RPC parameter is positional-required in SQL. PostgREST calls with a
// missing named argument fail before reaching the function body, so the test
// client passes omitted parameters as NULL to exercise the SQL "is required"
// checks instead.
const RPC_PARAMS: Record<string, string[]> = {
  discovery_rpc_assert_caller: [],
  discovery_rpc_assert_source_approved: ["p_source_key"],
  discovery_rpc_source_get: ["p_source_key"],
  discovery_rpc_search_state_get: ["p_source_key"],
  discovery_rpc_search_state_save: ["p_source_key", "p_state_id", "p_cursor", "p_coverage_status", "p_attempts", "p_last_error", "p_next_action"],
  discovery_rpc_run_create: ["p_source_key", "p_domain", "p_request_budget", "p_checkpoint"],
  discovery_rpc_run_update: ["p_run_id", "p_status", "p_requests_used", "p_records_seen", "p_works_created", "p_duplicates_skipped", "p_rate_limited", "p_checkpoint", "p_error_summary", "p_finalize"],
  discovery_rpc_works_find: ["p_canonical_keys"],
  discovery_rpc_works_create: ["p_source_key", "p_works"],
  discovery_rpc_works_touch: ["p_work_ids", "p_observed_at"],
  discovery_rpc_works_resolve: ["p_identities"],
  discovery_rpc_works_merge: ["p_work_id", "p_patch"],
  discovery_rpc_observations_find: ["p_source_key", "p_hashes"],
  discovery_rpc_observations_create: ["p_source_key", "p_observations"],
};

function normalizeArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const params = RPC_PARAMS[name];
  if (!params) return args || {};
  const result: Record<string, unknown> = {};
  for (const param of params) result[param] = args && param in args ? args[param] : null;
  return result;
}

function buildStatement(name: string, rawArgs: Record<string, unknown>): { sql: string; values: unknown[] } {
  const args = normalizeArgs(name, rawArgs);
  const keys = Object.keys(args);
  if (!keys.length) {
    return {
      sql: SCALAR_RPCS.has(name) ? "select public." + name + "() as result" : "select * from public." + name + "()",
      values: [],
    };
  }
  const positional = keys.map((key, index) => key + " => $" + (index + 1) + castFor(key));
  const values = keys.map((key) => bindValue(key, args[key]));
  if (SCALAR_RPCS.has(name)) {
    return { sql: "select public." + name + "(" + positional.join(", ") + ") as result", values };
  }
  return { sql: "select * from public." + name + "(" + positional.join(", ") + ")", values };
}

// Minimal supabase-js stand-in: rpc(name, args) -> PostgREST-shaped { data, error }.
function createPgliteClient() {
  return {
    rpc: async (name: string, args: Record<string, unknown> = {}) => {
      try {
        const statement = buildStatement(name, args);
        const result = await db.query(statement.sql, statement.values);
        if (SCALAR_RPCS.has(name)) return { data: result.rows[0]?.result ?? null, error: null };
        return { data: result.rows, error: null };
      } catch (error) {
        const err = error as { message?: string; code?: string };
        return { data: null, error: { message: err?.message ?? String(error), code: err?.code ?? null } };
      }
    },
  };
}

async function rows(statement: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query(statement, params);
  return result.rows;
}

async function setClaims(claims: string | null, legacyRole: string | null = null): Promise<void> {
  await db.query("select set_config('request.jwt.claims', $1, false)", [claims ?? ""]);
  await db.query("select set_config('request.jwt.claim.role', $1, false)", [legacyRole ?? ""]);
}

async function serviceClaims(): Promise<void> {
  await setClaims(JSON.stringify({ role: "service_role" }));
}

async function expectRpcError(promise: Promise<unknown>, pattern: RegExp, code?: string): Promise<void> {
  let caught: any = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, "expected RPC error " + String(pattern)).not.toBeNull();
  expect(String(caught.message)).toMatch(pattern);
  if (code) expect(caught.code).toBe(code);
}

function rpc(name: string, args: Record<string, unknown> = {}): Promise<any> {
  return call(name, args, "RPC " + name + " failed");
}

const RPC_NAMES = [
  "discovery_rpc_observations_create", "discovery_rpc_observations_find",
  "discovery_rpc_run_create", "discovery_rpc_run_update",
  "discovery_rpc_search_state_get", "discovery_rpc_search_state_save",
  "discovery_rpc_source_get", "discovery_rpc_works_create",
  "discovery_rpc_works_find", "discovery_rpc_works_merge",
  "discovery_rpc_works_rekey_legacy_anilist", "discovery_rpc_works_rekey_rollback_legacy_anilist",
  "discovery_rpc_works_resolve", "discovery_rpc_works_touch",
];
const HELPER_NAMES = ["discovery_rpc_assert_caller", "discovery_rpc_assert_source_approved"];

function wikidataWorkItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    canonical_key: "wikidata:Q100254928",
    media_type: "anime",
    part_kind: "main",
    title_primary: "SK8: На скейте в бесконечность",
    title_original: "SK∞ エスケーエイト",
    title_ru: "SK8: На скейте в бесконечность",
    title_en: "SK8 the Infinity",
    release_status: "completed",
    metadata_status: "needs_review",
    publication_review_status: "pending_review",
    source_key: "wikidata",
    source_url: "https://www.wikidata.org/wiki/Q100254928",
    confidence: 0.6,
    metadata: {
      source: "wikidata",
      wikidata_qid: "Q100254928",
      external_ids: { wikidata: "Q100254928", anilist_anime: "124153", mal_anime: "42923" },
      license: "CC0",
      usage_scope: "metadata_only",
    },
    ...overrides,
  };
}

let sk8Id = "";

beforeAll(async () => {
  db = await createHarness({ all: true });
  call = createDiscoveryRpc(createPgliteClient());
  await db.exec(
    "insert into discovery.sources (source_key, display_name, source_kind, terms_review_status, metadata_allowed, language_availability_allowed, direct_api_allowed) values " +
    "('wikidata', 'Wikidata', 'metadata_api', 'approved', true, false, true), " +
    "('anilist', 'AniList', 'metadata_api', 'approved', true, false, true), " +
    "('pending-src', 'Pending source', 'metadata_api', 'pending_review', true, false, true), " +
    "('no-api-src', 'No direct API', 'metadata_api', 'approved', true, false, false), " +
    "('lang-src', 'Language allowed', 'metadata_api', 'approved', true, true, true);",
  );
  await serviceClaims();
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

describe("architecture B: caller guard, grants and fail-closed RPC access", () => {
  it("requires the service_role JWT claim (missing, authenticated, malformed claims are rejected)", async () => {
    await setClaims(null, null);
    await expectRpcError(
      rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q1"] }),
      /discovery_rpc: caller role is not allowed/,
      "42501",
    );
    await setClaims(JSON.stringify({ role: "authenticated" }));
    await expectRpcError(
      rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q1"] }),
      /caller role is not allowed/,
      "42501",
    );
    await setClaims(JSON.stringify({ role: "anon" }));
    await expectRpcError(
      rpc("discovery_rpc_source_get", { p_source_key: "wikidata" }),
      /caller role is not allowed/,
      "42501",
    );
    await setClaims("{not json");
    await expectRpcError(
      rpc("discovery_rpc_source_get", { p_source_key: "wikidata" }),
      /caller role is not allowed/,
      "42501",
    );
    await serviceClaims();
    const allowed = await rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q1"] });
    expect(allowed).toEqual([]);
  });

  it("accepts the legacy request.jwt.claim.role fallback only when it equals service_role", async () => {
    await setClaims(null, "service_role");
    expect(await rpc("discovery_rpc_source_get", { p_source_key: "wikidata" })).toHaveLength(1);
    await setClaims(null, "authenticated");
    await expectRpcError(
      rpc("discovery_rpc_source_get", { p_source_key: "wikidata" }),
      /caller role is not allowed/,
      "42501",
    );
    await serviceClaims();
  });

  it("grant matrix: exactly the 14 RPCs (12 ingestion + 2 W5.2 re-key) are executable by service_role; anon/authenticated get none; helpers are not RPCs", async () => {
    const grants = await rows(
      "select p.proname, has_function_privilege('anon', p.oid, 'execute') as anon_exec, " +
      "has_function_privilege('authenticated', p.oid, 'execute') as auth_exec, " +
      "has_function_privilege('service_role', p.oid, 'execute') as service_exec " +
      "from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
      "where n.nspname = 'public' and p.proname like 'discovery_rpc_%' order by p.proname",
    );
    const rpcs = grants.filter((row) => !String(row.proname).startsWith("discovery_rpc_assert_"));
    const helpers = grants.filter((row) => String(row.proname).startsWith("discovery_rpc_assert_"));
    expect(rpcs.map((row) => row.proname)).toEqual([...RPC_NAMES].sort());
    expect(rpcs.every((row) => row.service_exec === true && row.anon_exec === false && row.auth_exec === false)).toBe(true);
    expect(helpers.map((row) => row.proname).sort()).toEqual([...HELPER_NAMES].sort());
    expect(helpers.every((row) => row.service_exec === false && row.anon_exec === false && row.auth_exec === false)).toBe(true);
  });

  it("denies anon and authenticated at the SQL privilege level", async () => {
    await expect(
      asRole(db, "anon", () => db.query("select * from public.discovery_rpc_source_get(p_source_key => $1::text)", ["wikidata"])),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      asRole(db, "authenticated", () => db.query("select * from public.discovery_rpc_works_find(p_canonical_keys => $1::text[])", ['{"wikidata:Q1"}'])),
    ).rejects.toThrow(/permission denied/i);
    const asService = await asRole(db, "service_role", () =>
      db.query("select * from public.discovery_rpc_source_get(p_source_key => $1::text)", ["wikidata"]));
    expect(asService.rows).toHaveLength(1);
  });

  it("createDiscoveryRpc rejects names outside the 12-RPC allow-list before any call", async () => {
    let invoked = 0;
    const wrapped = createDiscoveryRpc({ rpc: async () => { invoked += 1; return { data: null, error: null }; } });
    await expect(wrapped("discovery_rpc_assert_caller", {})).rejects.toThrow(/Unknown discovery RPC/);
    await expect(wrapped("discovery_works", {})).rejects.toThrow(/Unknown discovery RPC/);
    expect(invoked).toBe(0);
    expect(() => createDiscoveryRpc({})).toThrow(/requires a Supabase client/);
  });
});

describe("discovery_rpc_source_get and source approval", () => {
  it("returns the 5 permission columns for a registered source and no row for an unknown key", async () => {
    expect(await rpc("discovery_rpc_source_get", { p_source_key: "wikidata" })).toEqual([
      {
        source_key: "wikidata", terms_review_status: "approved", metadata_allowed: true,
        language_availability_allowed: false, direct_api_allowed: true,
      },
    ]);
    expect(await rpc("discovery_rpc_source_get", { p_source_key: "ghost-src" })).toEqual([]);
    await expectRpcError(rpc("discovery_rpc_source_get", { p_source_key: "Bad Key!" }), /invalid source key/, "22023");
    await expectRpcError(rpc("discovery_rpc_source_get", { p_source_key: null }), /invalid source key/, "22023");
  });
});

describe("discovery_rpc_search_state_get / search_state_save", () => {
  it("rejects unregistered and not-approved sources for both read and write", async () => {
    await expectRpcError(rpc("discovery_rpc_search_state_get", { p_source_key: "ghost-src" }), /discovery source is not registered/, "22023");
    await expectRpcError(rpc("discovery_rpc_search_state_get", { p_source_key: "pending-src" }), /not approved for metadata-only discovery/, "42501");
    await expectRpcError(rpc("discovery_rpc_search_state_get", { p_source_key: "no-api-src" }), /not approved for metadata-only discovery/, "42501");
    await expectRpcError(rpc("discovery_rpc_search_state_get", { p_source_key: "lang-src" }), /not approved for metadata-only discovery/, "42501");
    await expectRpcError(
      rpc("discovery_rpc_search_state_save", { p_source_key: "pending-src", p_state_id: null, p_cursor: {}, p_coverage_status: "partial", p_attempts: 1 }),
      /not approved for metadata-only discovery/, "42501",
    );
  });

  it("creates the global checkpoint, updates it in place and truncates error/action text", async () => {
    expect(await rpc("discovery_rpc_search_state_get", { p_source_key: "anilist" })).toEqual([]);
    const created = await rpc("discovery_rpc_search_state_save", {
      p_source_key: "anilist", p_state_id: null, p_cursor: { anilist_next: { anime: "cursor-1" } },
      p_coverage_status: "partial", p_attempts: 1, p_last_error: "first", p_next_action: "continue",
    });
    expect(created).toHaveLength(1);
    expect(created[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created[0].attempts).toBe(1);
    const stateId = created[0].id as string;

    const longError = "e".repeat(600);
    const longAction = "a".repeat(1200);
    const updated = await rpc("discovery_rpc_search_state_save", {
      p_source_key: "anilist", p_state_id: stateId, p_cursor: { anilist_next: { anime: "cursor-2", manga: "m-1" } },
      p_coverage_status: "rate_limited", p_attempts: 2, p_last_error: longError, p_next_action: longAction,
    });
    expect(updated).toEqual([{ id: stateId, attempts: 2 }]);

    const stored = await rows(
      "select id, scope_type, scope_id, source_key, coverage_status, cursor, attempts, last_error, next_action, " +
      "last_checked_at, next_check_at, extract(epoch from (next_check_at - last_checked_at))::int as delta_seconds " +
      "from discovery.search_state where source_key = 'anilist'",
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: stateId, scope_type: "global", scope_id: null, source_key: "anilist", coverage_status: "rate_limited",
      cursor: { anilist_next: { anime: "cursor-2", manga: "m-1" } }, attempts: 2, delta_seconds: 6 * 3600,
    });
    expect(stored[0].last_error).toBe("e".repeat(500));
    expect(stored[0].next_action).toBe("a".repeat(1000));
    expect(stored[0].last_checked_at).toBeInstanceOf(Date);

    const loaded = await rpc("discovery_rpc_search_state_get", { p_source_key: "anilist" });
    expect(loaded).toEqual([{ id: stateId, attempts: 2, cursor: { anilist_next: { anime: "cursor-2", manga: "m-1" } } }]);
  });

  it("validates cursor, coverage status, attempts and a missing update target", async () => {
    const base = { p_source_key: "anilist", p_state_id: null, p_cursor: { ok: true }, p_coverage_status: "partial", p_attempts: 0 };
    await expectRpcError(rpc("discovery_rpc_search_state_save", { ...base, p_cursor: [1, 2] }), /p_cursor must be a JSON object/, "22023");
    await expectRpcError(rpc("discovery_rpc_search_state_save", { ...base, p_cursor: null }), /p_cursor must be a JSON object/, "22023");
    await expectRpcError(rpc("discovery_rpc_search_state_save", { ...base, p_cursor: { blob: "c".repeat(9000) } }), /p_cursor is too large \(max 8192 bytes\)/, "22023");
    await expectRpcError(rpc("discovery_rpc_search_state_save", { ...base, p_coverage_status: "done" }), /invalid coverage status/, "22023");
    await expectRpcError(rpc("discovery_rpc_search_state_save", { ...base, p_attempts: -1 }), /p_attempts out of range/, "22023");
    await expectRpcError(rpc("discovery_rpc_search_state_save", { ...base, p_attempts: 1000001 }), /p_attempts out of range/, "22023");
    await expectRpcError(
      rpc("discovery_rpc_search_state_save", { ...base, p_state_id: "00000000-0000-4000-8000-000000000999" }),
      /global search_state row not found for update/, "P0002",
    );
    await expectRpcError(rpc("discovery_rpc_search_state_get", { p_source_key: "Bad!" }), /invalid source key/, "22023");
  });
});

describe("discovery_rpc_run_create / run_update", () => {
  let runId = "";

  it("creates a running run with zero counters and validates its inputs", async () => {
    const created = await rpc("discovery_rpc_run_create", {
      p_source_key: "wikidata", p_domain: "all", p_request_budget: 50, p_checkpoint: { source: "wikidata", phase: "starting" },
    });
    expect(created).toHaveLength(1);
    runId = created[0].id;
    const run = (await rows("select * from discovery.runs where id = $1", [runId]))[0];
    expect(run).toMatchObject({
      domain: "all", status: "running", finished_at: null, request_budget: 50, requests_used: 0,
      records_seen: 0, works_created: 0, installments_created: 0, duplicates_skipped: 0, rate_limited: 0,
      checkpoint: { source: "wikidata", phase: "starting" },
    });

    const args = { p_source_key: "wikidata", p_domain: "all", p_request_budget: 10, p_checkpoint: { source: "wikidata" } };
    await expectRpcError(rpc("discovery_rpc_run_create", { ...args, p_checkpoint: { phase: "x" } }), /checkpoint\.source must equal p_source_key/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_create", { ...args, p_checkpoint: { source: "anilist" } }), /checkpoint\.source must equal p_source_key/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_create", { ...args, p_domain: "music" }), /invalid domain/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_create", { ...args, p_request_budget: -1 }), /p_request_budget out of range/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_create", { ...args, p_request_budget: 100001 }), /p_request_budget out of range/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_create", { ...args, p_checkpoint: ["wikidata"] }), /p_checkpoint must be a JSON object/, "22023");
    await expectRpcError(
      rpc("discovery_rpc_run_create", { ...args, p_checkpoint: { source: "wikidata", blob: "d".repeat(9000) } }),
      /p_checkpoint is too large \(max 8192 bytes\)/, "22023",
    );
    await expectRpcError(rpc("discovery_rpc_run_create", { ...args, p_source_key: "pending-src", p_checkpoint: { source: "pending-src" } }), /not approved for metadata-only discovery/, "42501");
  });

  it("updates counters/checkpoint/error_summary; NULL keeps the old value and finalize sets finished_at", async () => {
    expect(await rpc("discovery_rpc_run_update", {
      p_run_id: runId, p_requests_used: 3, p_records_seen: 120, p_works_created: 80,
      p_duplicates_skipped: 40, p_rate_limited: 1, p_checkpoint: { source: "wikidata", phase: "pages" },
      p_error_summary: "partial: 429 on one task",
    })).toBe(1);
    let run = (await rows("select * from discovery.runs where id = $1", [runId]))[0];
    expect(run).toMatchObject({
      status: "running", requests_used: 3, records_seen: 120, works_created: 80, duplicates_skipped: 40,
      rate_limited: 1, checkpoint: { source: "wikidata", phase: "pages" }, error_summary: "partial: 429 on one task",
      finished_at: null,
    });

    expect(await rpc("discovery_rpc_run_update", { p_run_id: runId, p_records_seen: 130 })).toBe(1);
    run = (await rows("select * from discovery.runs where id = $1", [runId]))[0];
    expect(run).toMatchObject({ requests_used: 3, records_seen: 130, works_created: 80, error_summary: "partial: 429 on one task" });

    expect(await rpc("discovery_rpc_run_update", { p_run_id: runId, p_error_summary: "x".repeat(1200) })).toBe(1);
    run = (await rows("select * from discovery.runs where id = $1", [runId]))[0];
    expect(run.error_summary).toHaveLength(1000);
    expect(await rpc("discovery_rpc_run_update", { p_run_id: runId, p_error_summary: "" })).toBe(1);
    run = (await rows("select * from discovery.runs where id = $1", [runId]))[0];
    expect(run.error_summary).toBe("");

    expect(await rpc("discovery_rpc_run_update", { p_run_id: runId, p_status: "completed", p_finalize: true, p_checkpoint: { source: "wikidata", phase: "done" } })).toBe(1);
    run = (await rows("select * from discovery.runs where id = $1", [runId]))[0];
    expect(run.status).toBe("completed");
    expect(run.finished_at).toBeInstanceOf(Date);
    expect(run.checkpoint).toEqual({ source: "wikidata", phase: "done" });
  });

  it("rejects missing runs, bad statuses, finalize without a final status and out-of-range counters", async () => {
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: "00000000-0000-4000-8000-000000000999", p_records_seen: 1 }), /run not found/, "P0002");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: null, p_records_seen: 1 }), /p_run_id is required/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: runId, p_status: "done" }), /invalid status/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: runId, p_finalize: true }), /finalize requires a final status/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: runId, p_status: "running", p_finalize: true }), /finalize requires a final status/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: runId, p_requests_used: -1 }), /counters must be within 0\.\.100000000/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: runId, p_works_created: 100000001 }), /counters must be within 0\.\.100000000/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: runId, p_checkpoint: ["x"] }), /p_checkpoint must be a JSON object/, "22023");
    await expectRpcError(rpc("discovery_rpc_run_update", { p_run_id: runId, p_checkpoint: { blob: "d".repeat(17000) } }), /p_checkpoint is too large \(max 16384 bytes\)/, "22023");
  });
});

// ============================================================================
// Part 2: works / resolve / merge / touch / observations + persistCandidateBatch
// ============================================================================

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MISSING_UUID = "00000000-0000-4000-8000-000000000777";
const ANILIST_SK8_URL = "https://anilist.co/anime/124153";

function sha256hex(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(text).digest("hex");
}

async function workByKey(canonicalKey: string): Promise<Row> {
  const found = await rows("select * from discovery.works where canonical_key = $1", [canonicalKey]);
  expect(found, "work " + canonicalKey + " must exist").toHaveLength(1);
  return found[0];
}

async function expectCreateError(works: unknown, pattern: RegExp, code: string | null = "22023", sourceKey: string | null = "wikidata") {
  await expectRpcError(
    rpc("discovery_rpc_works_create", { p_source_key: sourceKey, p_works: works }),
    pattern,
    code === null ? undefined : code,
  );
}

function sparqlBinding(qid: string, fields: Record<string, string>) {
  const binding: Record<string, { value: string }> = { item: { value: "http://www.wikidata.org/entity/" + qid } };
  for (const [key, value] of Object.entries(fields)) binding[key] = { value };
  return binding;
}

// Radar-like Wikidata page: parseWikidataBindings + the same metadata stamping
// runRadar applies before persistCandidateBatch.
function radarWikidataPage(qid: string, fields: Record<string, string>, cursorKey: string, observedAt: string): Row[] {
  const candidates = parseWikidataBindings({ results: { bindings: [sparqlBinding(qid, fields)] } }) as Row[];
  expect(candidates).toHaveLength(1);
  return candidates.map((row) => ({ ...row, metadata: { ...row.metadata, query_task: cursorKey, fetched_at: observedAt } }));
}

const SK8_FIELDS: Record<string, string> = {
  mediaTypes: "anime",
  ru: "SK8: На скейте в бесконечность",
  en: "SK8 the Infinity",
  ja: "SK∞ エスケーエイト",
  descriptionRu: "Аниме о скейтбординге.",
  descriptionEn: "Anime about skateboarding.",
  publishedAt: "2021-01-10T00:00:00Z",
  anilistAnimeIds: "124153",
  malAnimeIds: "42923",
  aliases: "SK8|SK∞ エスケーエイト",
};
const SPRIGGAN_FIELDS: Record<string, string> = {
  mediaTypes: "anime",
  ru: "Спригган",
  en: "Spriggan",
  ja: "スプリガン",
  publishedAt: "2022-06-18T00:00:00Z",
  anilistAnimeIds: "4200",
  malAnimeIds: "420",
};
const ORIGINAL_FIELDS: Record<string, string> = {
  mediaTypes: "anime",
  en: "Radar Fixture Original",
  descriptionEn: "Synthetic radar fixture without external identifiers.",
};

function anilistItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 124153,
    idMal: 42923,
    title: { romaji: "SK∞ エスケーエイト", english: "SK8 the Infinity", native: "SK∞ エスケーエイト" },
    synonyms: [],
    description: "Anime about skateboarding.",
    startDate: { year: 2021, month: 1, day: 10 },
    endDate: null,
    season: "WINTER",
    seasonYear: 2021,
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    volumes: null,
    genres: ["Action"],
    siteUrl: ANILIST_SK8_URL,
    externalLinks: [],
    ...overrides,
  };
}

function anilistCandidate(overrides: Record<string, unknown> = {}, fetchedAt: string = new Date().toISOString()): Row {
  const candidate = normalizeAniListCandidate(anilistItem(overrides), "anime", { fetchedAt });
  expect(candidate, "AniList fixture must normalize").toBeTruthy();
  return candidate as Row;
}

describe("discovery_rpc_works_create", () => {
  it("inserts the full wikidata work row with safe review statuses", async () => {
    const created = await rpc("discovery_rpc_works_create", { p_source_key: "wikidata", p_works: [wikidataWorkItem()] });
    expect(created).toHaveLength(1);
    expect(created[0].canonical_key).toBe("wikidata:Q100254928");
    expect(created[0].id).toMatch(UUID_RE);
    sk8Id = created[0].id;

    const row = await workByKey("wikidata:Q100254928");
    expect(row).toMatchObject({
      id: sk8Id,
      canonical_key: "wikidata:Q100254928",
      media_type: "anime",
      part_kind: "main",
      title_primary: "SK8: На скейте в бесконечность",
      title_original: "SK∞ エスケーエイト",
      title_ru: "SK8: На скейте в бесконечность",
      title_en: "SK8 the Infinity",
      release_status: "completed",
      metadata_status: "needs_review",
      publication_review_status: "pending_review",
      source_key: "wikidata",
      source_url: "https://www.wikidata.org/wiki/Q100254928",
      metadata: wikidataWorkItem().metadata,
      franchise_id: null,
      part_order: null,
      part_label: null,
      last_verified_at: null,
    });
    expect(Number(row.confidence)).toBe(0.6);
    for (const column of ["first_seen_at", "last_seen_at", "created_at", "updated_at"]) {
      expect(row[column], column).toBeInstanceOf(Date);
    }
  });

  it("applies safe defaults for the minimal accepted item and rejects duplicate canonical keys with 23505", async () => {
    const minimal = { canonical_key: "wikidata:Q100254929", media_type: "anime", title_primary: "Minimal Fixture", source_key: "wikidata" };
    const created = await rpc("discovery_rpc_works_create", { p_source_key: "wikidata", p_works: [minimal] });
    expect(created).toHaveLength(1);
    const row = await workByKey("wikidata:Q100254929");
    expect(row).toMatchObject({
      id: created[0].id, part_kind: "main", release_status: "unknown", metadata_status: "needs_review",
      publication_review_status: "pending_review", title_original: null, title_ru: null, title_en: null,
      source_url: null, metadata: {},
    });
    expect(row.confidence).toBeNull();

    await expectCreateError([minimal], /duplicate key|unique constraint/i, "23505");
    expect(await rows("select id from discovery.works where canonical_key = $1", ["wikidata:Q100254929"])).toHaveLength(1);
  });

  it("rejects invalid batches and items with 22023 and rolls the whole batch back", async () => {
    const validKey = "wikidata:Q100254931";
    await expectCreateError(null, /p_works must be a JSON array/);
    await expectCreateError({ canonical_key: validKey }, /p_works must be a JSON array/);
    await expectCreateError([], /batch size must be 1\.\.100 \(got 0\)/);
    await expectCreateError(Array.from({ length: 101 }, () => wikidataWorkItem({ canonical_key: validKey })), /batch size must be 1\.\.100 \(got 101\)/);
    await expectCreateError(["x"], /item 1 must be a JSON object/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, franchise_id: "x" })], /item 1 contains unsupported field/);

    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, media_type: 5 })], /media_type must be a string/);

    // canonical_key
    await expectCreateError([wikidataWorkItem({ canonical_key: 123 })], /canonical_key must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: "ab" })], /item 1 has invalid canonical_key/);
    await expectCreateError([wikidataWorkItem({ canonical_key: "bad key!" })], /item 1 has invalid canonical_key/);
    await expectCreateError([wikidataWorkItem({ canonical_key: "wikidata:" + "1".repeat(393) })], /item 1 has invalid canonical_key/);
    // media_type
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, media_type: "music" })], /item 1 has invalid media_type/);
    // part_kind
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, part_kind: 7 })], /item 1 part_kind must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, part_kind: "seasonx" })], /item 1 has invalid part_kind/);
    // title_primary
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_primary: null })], /title_primary must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_primary: "   " })], /item 1 has invalid title_primary/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_primary: "x".repeat(501) })], /item 1 has invalid title_primary/);
    // title_original / title_ru / title_en
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_original: 7 })], /title_original must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_original: "x".repeat(501) })], /title_original is too long/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_ru: 7 })], /title_ru must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_ru: "x".repeat(501) })], /title_ru is too long/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_en: 7 })], /title_en must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, title_en: "x".repeat(501) })], /title_en is too long/);
    // release_status
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, release_status: 7 })], /release_status must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, release_status: "aired" })], /item 1 has invalid release_status/);
    // metadata_status / publication_review_status
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, metadata_status: "published" })], /metadata_status must be 'pending' or 'needs_review'/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, publication_review_status: "approved" })], /publication_review_status must be 'pending_review'/);
    // source_key
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, source_key: 7 })], /source_key must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, source_key: "anilist" })], /source_key must equal p_source_key/);
    // source_url
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, source_url: 7 })], /source_url must be a string/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, source_url: "ftp://example.test/x" })], /item 1 has invalid source_url/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, source_url: "https://example.test/" + "x".repeat(2050) })], /item 1 has invalid source_url/);
    // confidence
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, confidence: "0.5" })], /confidence must be a number/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, confidence: 1.5 })], /confidence must be within 0\.\.1/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, confidence: -0.1 })], /confidence must be within 0\.\.1/);
    // metadata
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, metadata: [1] })], /metadata must be a JSON object/);
    await expectCreateError([wikidataWorkItem({ canonical_key: validKey, metadata: { blob: "x".repeat(17000) } })], /item 1 metadata is too large \(max 16384 bytes\)/);

    // Nothing from any rejected call above may have been inserted.
    expect(await rpc("discovery_rpc_works_find", { p_canonical_keys: [validKey] })).toEqual([]);
  });

  it("rolls back the whole batch when a later item is invalid (single-statement atomicity)", async () => {
    const validKey = "wikidata:Q100254932";
    await expectCreateError(
      [wikidataWorkItem({ canonical_key: validKey }), wikidataWorkItem({ canonical_key: "wikidata:Q100254933", title_primary: "   " })],
      /item 2 has invalid title_primary/,
    );
    expect(await rpc("discovery_rpc_works_find", { p_canonical_keys: [validKey, "wikidata:Q100254933"] })).toEqual([]);
  });

  it("rejects unregistered and not-approved sources before looking at items", async () => {
    await expectCreateError([wikidataWorkItem({ source_key: "pending-src" })], /not approved for metadata-only discovery/, "42501", "pending-src");
    await expectCreateError([wikidataWorkItem({ source_key: "no-api-src" })], /not approved for metadata-only discovery/, "42501", "no-api-src");
    await expectCreateError([wikidataWorkItem({ source_key: "lang-src" })], /not approved for metadata-only discovery/, "42501", "lang-src");
    await expectCreateError([wikidataWorkItem({ source_key: "ghost-src" })], /discovery source is not registered/, "22023", "ghost-src");
    await expectCreateError([wikidataWorkItem()], /discovery_rpc: invalid source key/, "22023", "Bad Key!");
  });
});

describe("discovery_rpc_works_find", () => {
  it("returns the full work row set for known canonical keys and nothing for unknown keys", async () => {
    const found = await rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q100254928", "wikidata:Q100254929", "wikidata:Q999999"] });
    expect(found).toHaveLength(2);
    const sk8 = found.find((row: Row) => row.canonical_key === "wikidata:Q100254928");
    const minimal = found.find((row: Row) => row.canonical_key === "wikidata:Q100254929");
    expect(Object.keys(sk8).sort()).toEqual([
      "canonical_key", "id", "media_type", "metadata", "source_key", "source_url",
      "title_en", "title_original", "title_primary", "title_ru",
    ]);
    expect(sk8).toMatchObject({
      id: sk8Id, media_type: "anime", title_primary: "SK8: На скейте в бесконечность",
      title_original: "SK∞ エスケーエイト", title_ru: "SK8: На скейте в бесконечность", title_en: "SK8 the Infinity",
      source_key: "wikidata", source_url: "https://www.wikidata.org/wiki/Q100254928", metadata: wikidataWorkItem().metadata,
    });
    expect(minimal).toMatchObject({ id: expect.any(String), title_primary: "Minimal Fixture", title_ru: null, metadata: {} });
    expect(await rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q999999"] })).toEqual([]);
  });

  it("validates the key list (required, 1..200 keys, 3..400 characters each)", async () => {
    await expectRpcError(rpc("discovery_rpc_works_find", { p_canonical_keys: null }), /p_canonical_keys is required/, "22023");
    await expectRpcError(rpc("discovery_rpc_works_find", { p_canonical_keys: [] }), /key count must be 1\.\.200 \(got 0\)/, "22023");
    const tooMany = Array.from({ length: 201 }, (_unused, index) => "wikidata:Q" + (100000000 + index));
    await expectRpcError(rpc("discovery_rpc_works_find", { p_canonical_keys: tooMany }), /key count must be 1\.\.200 \(got 201\)/, "22023");
    await expectRpcError(rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q1", "ab"] }), /every canonical_key must be 3\.\.400 characters/, "22023");
    await expectRpcError(rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q1", null] }), /every canonical_key must be 3\.\.400 characters/, "22023");
    await expectRpcError(rpc("discovery_rpc_works_find", { p_canonical_keys: ["x".repeat(401)] }), /every canonical_key must be 3\.\.400 characters/, "22023");
    expect(await rpc("discovery_rpc_works_find", { p_canonical_keys: ["wikidata:Q100254928"] })).toHaveLength(1);
  });
});

describe("discovery_rpc_works_resolve", () => {
  it("resolves existing works by verified typed external IDs and returns distinct full rows", async () => {
    const one = await rpc("discovery_rpc_works_resolve", { p_identities: [{ type: "mal_anime", value: "42923" }] });
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({
      id: sk8Id, canonical_key: "wikidata:Q100254928", media_type: "anime",
      title_primary: "SK8: На скейте в бесконечность", source_key: "wikidata",
      metadata: wikidataWorkItem().metadata,
    });

    const many = await rpc("discovery_rpc_works_resolve", {
      p_identities: [
        { type: "mal_anime", value: "42923" },
        { type: "anilist_anime", value: "124153" },
        { type: "wikidata", value: "Q100254928" },
        { type: "mal_anime", value: "999999" },
      ],
    });
    expect(many).toHaveLength(1);
    expect(many[0].id).toBe(sk8Id);
  });

  it("matches only metadata.external_ids with the exact type (legacy flat keys and other types do not match)", async () => {
    expect(await rpc("discovery_rpc_works_resolve", { p_identities: [{ type: "anilist_manga", value: "124153" }] })).toEqual([]);
    expect(await rpc("discovery_rpc_works_resolve", { p_identities: [{ type: "wikidata", value: "Q100254929" }] })).toEqual([]);
    expect(await rpc("discovery_rpc_works_resolve", { p_identities: [{ type: "anilist_anime", value: "4200" }] })).toEqual([]);
    // The minimal work has no external_ids at all.
    expect(await rpc("discovery_rpc_works_resolve", { p_identities: [{ type: "mal_anime", value: "0" }] })).toEqual([]);
  });

  it("validates the identity list shape, type and value patterns", async () => {
    const bad = (identities: unknown, pattern: RegExp) =>
      expectRpcError(rpc("discovery_rpc_works_resolve", { p_identities: identities }), pattern, "22023");
    await bad(null, /p_identities must be a JSON array/);
    await bad({ type: "mal_anime", value: "42923" }, /p_identities must be a JSON array/);
    await bad([], /identity count must be 1\.\.400 \(got 0\)/);
    await bad(Array.from({ length: 401 }, () => ({ type: "mal_anime", value: "1" })), /identity count must be 1\.\.400 \(got 401\)/);
    const shape = /every identity must be \{"type","value"\} with a valid type and value/;
    await bad(["mal_anime=42923"], shape);
    await bad([{ type: "Mal-Anime", value: "42923" }], shape);
    await bad([{ type: "a", value: "42923" }], shape);
    await bad([{ type: "mal_anime" }], shape);
    await bad([{ type: "mal_anime", value: "bad value!" }], shape);
    await bad([{ type: "mal_anime", value: "" }], shape);
    await bad([{ type: "mal_anime", value: null }], shape);
    await bad([{ type: "mal_anime", value: "x".repeat(65) }], shape);
    await bad([{ type: "mal_anime", value: "-leading-dash" }], shape);
    expect(await rpc("discovery_rpc_works_resolve", { p_identities: [{ type: "mal_anime", value: "42923" }] })).toHaveLength(1);
  });
});

describe("discovery_rpc_works_merge", () => {
  it("applies only whitelisted title/metadata fields, nullifies empty title strings and keeps review statuses", async () => {
    const minimal = await workByKey("wikidata:Q100254929");
    const before = await rows(
      "select metadata_status, publication_review_status, release_status, source_key, confidence, canonical_key, media_type, part_kind, franchise_id from discovery.works where id = $1",
      [minimal.id],
    );

    const patch = {
      title_primary: "Minimal Fixture Updated",
      title_original: null,
      title_ru: "Минимальный пример",
      title_en: "",
      metadata: { merged: true, nested: { a: 1, b: ["x"] } },
    };
    expect(await rpc("discovery_rpc_works_merge", { p_work_id: minimal.id, p_patch: patch })).toBe(1);
    let row = await workByKey("wikidata:Q100254929");
    expect(row).toMatchObject({
      title_primary: "Minimal Fixture Updated", title_original: null, title_ru: "Минимальный пример", title_en: null,
      metadata: { merged: true, nested: { a: 1, b: ["x"] } },
    });
    expect(row.last_seen_at).toBeInstanceOf(Date);
    expect(row.updated_at).toBeInstanceOf(Date);
    expect(await rows(
      "select metadata_status, publication_review_status, release_status, source_key, confidence, canonical_key, media_type, part_kind, franchise_id from discovery.works where id = $1",
      [minimal.id],
    )).toEqual(before);

    // Idempotent: the same patch is a no-op on the data (row count stays 1).
    expect(await rpc("discovery_rpc_works_merge", { p_work_id: minimal.id, p_patch: patch })).toBe(1);
    row = await workByKey("wikidata:Q100254929");
    expect(row).toMatchObject({
      title_primary: "Minimal Fixture Updated", title_original: null, title_ru: "Минимальный пример", title_en: null,
      metadata: { merged: true, nested: { a: 1, b: ["x"] } },
    });

    // An empty patch touches nothing but still reports the matched row.
    expect(await rpc("discovery_rpc_works_merge", { p_work_id: minimal.id, p_patch: {} })).toBe(1);
    const afterEmpty = await workByKey("wikidata:Q100254929");
    expect(afterEmpty).toMatchObject({
      title_primary: "Minimal Fixture Updated", title_ru: "Минимальный пример",
      metadata: { merged: true, nested: { a: 1, b: ["x"] } },
    });
  });

  it("returns 0 for a missing work and the rpc wrapper fails closed on it", async () => {
    expect(await rpc("discovery_rpc_works_merge", { p_work_id: MISSING_UUID, p_patch: { title_primary: "Nobody" } })).toBe(0);
    await expect(rpc("discovery_rpc_works_merge", { p_work_id: MISSING_UUID })).rejects.toThrow(/p_patch must be a JSON object/);
    expect(await rows("select id from discovery.works where id = $1", [MISSING_UUID])).toEqual([]);
  });

  it("validates the patch shape, whitelist, sizes and metadata limit", async () => {
    const minimal = await workByKey("wikidata:Q100254929");
    const bad = (args: Record<string, unknown>, pattern: RegExp) =>
      expectRpcError(rpc("discovery_rpc_works_merge", args), pattern, "22023");
    await bad({ p_patch: { title_primary: "X" } }, /p_work_id is required/);
    await bad({ p_work_id: minimal.id, p_patch: null }, /p_patch must be a JSON object/);
    await bad({ p_work_id: minimal.id, p_patch: ["title_primary"] }, /p_patch must be a JSON object/);
    await bad({ p_work_id: minimal.id, p_patch: { canonical_key: "wikidata:Q100254999" } }, /unsupported patch field/);
    await bad({ p_work_id: minimal.id, p_patch: { publication_review_status: "approved" } }, /unsupported patch field/);
    await bad({ p_work_id: minimal.id, p_patch: { metadata_status: "verified" } }, /unsupported patch field/);
    await bad({ p_work_id: minimal.id, p_patch: { source_key: "anilist" } }, /unsupported patch field/);
    await bad({ p_work_id: minimal.id, p_patch: { metadata: [] } }, /metadata must be a JSON object up to 64 KiB/);
    await bad({ p_work_id: minimal.id, p_patch: { title_primary: "   " } }, /title_primary must be 1\.\.500 characters/);
    await bad({ p_work_id: minimal.id, p_patch: { title_primary: "x".repeat(501) } }, /title_primary must be 1\.\.500 characters/);
    await bad({ p_work_id: minimal.id, p_patch: { title_primary: null } }, /title_primary must be 1\.\.500 characters/);
    await bad({ p_work_id: minimal.id, p_patch: { title_ru: "x".repeat(501) } }, /title fields must be at most 500 characters/);
    await bad({ p_work_id: minimal.id, p_patch: { title_en: "x".repeat(501) } }, /title fields must be at most 500 characters/);
    await bad({ p_work_id: minimal.id, p_patch: { title_original: "x".repeat(501) } }, /title fields must be at most 500 characters/);

    const unchanged = await workByKey("wikidata:Q100254929");
    expect(unchanged).toMatchObject({
      title_primary: "Minimal Fixture Updated", title_ru: "Минимальный пример",
      metadata: { merged: true, nested: { a: 1, b: ["x"] } },
    });
  });
});

describe("discovery_rpc_works_touch", () => {
  it("updates last_seen_at/updated_at for existing ids and ignores unknown ids", async () => {
    const minimal = await workByKey("wikidata:Q100254929");
    const observedAt = new Date().toISOString();
    expect(await rpc("discovery_rpc_works_touch", { p_work_ids: [sk8Id, minimal.id], p_observed_at: observedAt })).toBe(2);
    const touched = new Date(observedAt).getTime();
    for (const id of [sk8Id, minimal.id]) {
      const row = (await rows("select last_seen_at, updated_at from discovery.works where id = $1", [id]))[0];
      expect(row.last_seen_at.getTime()).toBe(touched);
      expect(row.updated_at.getTime()).toBe(touched);
    }

    expect(await rpc("discovery_rpc_works_touch", { p_work_ids: [MISSING_UUID], p_observed_at: observedAt })).toBe(0);
    expect(await rpc("discovery_rpc_works_touch", { p_work_ids: [minimal.id, MISSING_UUID], p_observed_at: observedAt })).toBe(1);
  });

  it("validates the id list and the observed_at window", async () => {
    const bad = (args: Record<string, unknown>, pattern: RegExp) =>
      expectRpcError(rpc("discovery_rpc_works_touch", args), pattern, "22023");
    const now = new Date().toISOString();
    await bad({ p_observed_at: now }, /p_work_ids is required/);
    await bad({ p_work_ids: [], p_observed_at: now }, /id count must be 1\.\.200 \(got 0\)/);
    await bad({ p_work_ids: Array.from({ length: 201 }, () => sk8Id), p_observed_at: now }, /id count must be 1\.\.200 \(got 201\)/);
    await bad({ p_work_ids: [null], p_observed_at: now }, /null id in array/);
    await bad({ p_work_ids: [sk8Id], p_observed_at: null }, /p_observed_at is out of the allowed window/);
    await bad({ p_work_ids: [sk8Id], p_observed_at: "2000-01-01T00:00:00.000Z" }, /p_observed_at is out of the allowed window/);
    await bad({ p_work_ids: [sk8Id], p_observed_at: "2999-01-01T00:00:00.000Z" }, /p_observed_at is out of the allowed window/);
    await bad({ p_work_ids: [sk8Id], p_observed_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }, /p_observed_at is out of the allowed window/);
    expect(await rpc("discovery_rpc_works_touch", { p_work_ids: [sk8Id], p_observed_at: now })).toBe(1);
  });
});

describe("discovery_rpc_observations_find / observations_create", () => {
  const observedHash = sha256hex({ fixture: "observations-create", n: 1 });
  const otherHash = sha256hex({ fixture: "observations-create", n: 2 });

  it("inserts observations only for existing works, skips duplicates and finds them source-scoped", async () => {
    const observedAt = new Date().toISOString();
    const observation = {
      entity_type: "work", entity_id: sk8Id, source_key: "wikidata", source_item_key: "Q100254928",
      source_url: "https://www.wikidata.org/wiki/Q100254928", payload_hash: observedHash,
      observed_payload: { fixture: "observations-create", n: 1 }, observed_at: observedAt,
    };
    expect(await rpc("discovery_rpc_observations_create", { p_source_key: "wikidata", p_observations: [observation] })).toBe(1);
    // Duplicate (entity_type, source_key, source_item_key, payload_hash) is skipped.
    expect(await rpc("discovery_rpc_observations_create", { p_source_key: "wikidata", p_observations: [observation] })).toBe(0);
    // Duplicate inside one batch counts once.
    const sibling = { ...observation, payload_hash: sha256hex({ fixture: "observations-create", n: 1.5 }), observed_payload: { fixture: "observations-create", n: 1.5 } };
    expect(await rpc("discovery_rpc_observations_create", { p_source_key: "wikidata", p_observations: [observation, sibling, sibling] })).toBe(1);

    const stored = await rows("select entity_type, entity_id, source_key, source_item_key, source_url, observed_payload from discovery.observations where payload_hash = $1", [observedHash]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      entity_type: "work", entity_id: sk8Id, source_key: "wikidata", source_item_key: "Q100254928",
      source_url: "https://www.wikidata.org/wiki/Q100254928", observed_payload: { fixture: "observations-create", n: 1 },
    });

    expect(await rpc("discovery_rpc_observations_find", { p_source_key: "wikidata", p_hashes: [observedHash, otherHash] }))
      .toEqual([{ payload_hash: observedHash }]);
    expect(await rpc("discovery_rpc_observations_find", { p_source_key: "wikidata", p_hashes: [otherHash] })).toEqual([]);
    // Source-scoped: the same hash is not reported for another approved source.
    expect(await rpc("discovery_rpc_observations_find", { p_source_key: "anilist", p_hashes: [observedHash] })).toEqual([]);
  });

  it("observations_find validates source approval and the hash list", async () => {
    const bad = (args: Record<string, unknown>, pattern: RegExp, code = "22023") =>
      expectRpcError(rpc("discovery_rpc_observations_find", args), pattern, code);
    await bad({ p_source_key: "Bad Key!", p_hashes: [observedHash] }, /invalid source key/);
    await bad({ p_source_key: "ghost-src", p_hashes: [observedHash] }, /discovery source is not registered/);
    await bad({ p_source_key: "pending-src", p_hashes: [observedHash] }, /not approved for metadata-only discovery/, "42501");
    await bad({ p_source_key: "no-api-src", p_hashes: [observedHash] }, /not approved for metadata-only discovery/, "42501");
    await bad({ p_source_key: "wikidata" }, /p_hashes is required/);
    await bad({ p_source_key: "wikidata", p_hashes: [] }, /hash count must be 1\.\.200 \(got 0\)/);
    await bad({ p_source_key: "wikidata", p_hashes: Array.from({ length: 201 }, () => observedHash) }, /hash count must be 1\.\.200 \(got 201\)/);
    await bad({ p_source_key: "wikidata", p_hashes: ["abc"] }, /every hash must be 64 lowercase hex characters/);
    await bad({ p_source_key: "wikidata", p_hashes: ["A".repeat(64)] }, /every hash must be 64 lowercase hex characters/);
    await bad({ p_source_key: "wikidata", p_hashes: [observedHash, null] }, /every hash must be 64 lowercase hex characters/);
  });

  it("observations_create rejects invalid items with 22023 and approves nothing for unregistered/pending sources", async () => {
    const observedAt = new Date().toISOString();
    const base = () => ({
      entity_type: "work", entity_id: sk8Id, source_key: "wikidata", source_item_key: "Q100254928",
      source_url: "https://www.wikidata.org/wiki/Q100254928", payload_hash: sha256hex({ fixture: "validate", at: Math.random() }),
      observed_payload: { fixture: "validate" }, observed_at: observedAt,
    });
    const bad = (observations: unknown, pattern: RegExp, code = "22023", sourceKey = "wikidata") =>
      expectRpcError(rpc("discovery_rpc_observations_create", { p_source_key: sourceKey, p_observations: observations }), pattern, code);
    const withField = (patch: Record<string, unknown>) => [{ ...base(), ...patch }];

    await bad(null, /p_observations must be a JSON array/);
    await bad([], /batch size must be 1\.\.100 \(got 0\)/);
    await bad(Array.from({ length: 101 }, () => base()), /batch size must be 1\.\.100 \(got 101\)/);
    await bad(["x"], /item 1 must be a JSON object/);
    await bad(withField({ extra: 1 }), /item 1 contains unsupported field/);
    await bad(withField({ entity_type: "installment" }), /entity_type must be 'work'/);
    await bad(withField({ entity_type: null }), /entity_type must be 'work'/);
    await bad(withField({ entity_id: "not-a-uuid" }), /entity_id must be a UUID/);
    await bad(withField({ entity_id: null }), /entity_id must be a UUID/);
    await bad(withField({ entity_id: MISSING_UUID }), /item 1 references a missing work/, "22023");
    await bad(withField({ source_key: "anilist" }), /source_key must equal p_source_key/);
    await bad(withField({ source_key: 7 }), /source_key must be a string/);
    // Wikidata keeps the strict QID form.
    await bad(withField({ source_item_key: "124153" }), /item 1 has invalid source_item_key/);
    await bad(withField({ source_item_key: "Q0" }), /item 1 has invalid source_item_key/);
    await bad(withField({ source_item_key: null }), /source_item_key must be a string/);
    // AniList (non-wikidata approved source) accepts a bounded identifier, not arbitrary text.
    await bad(withField({ source_key: "anilist", source_item_key: "bad key!" }), /item 1 has invalid source_item_key/, "22023", "anilist");
    await bad(withField({ source_key: "anilist", source_item_key: "x".repeat(201) }), /item 1 has invalid source_item_key/, "22023", "anilist");
    await bad(withField({ source_item_key: "Q100254928", source_url: 7 }), /source_url must be a string/);
    await bad(withField({ source_item_key: "Q100254928", source_url: "ftp://example.test/x" }), /item 1 has invalid source_url/);
    await bad(withField({ payload_hash: "abc" }), /payload_hash must be 64 lowercase hex characters/);
    await bad(withField({ payload_hash: "A".repeat(64) }), /payload_hash must be 64 lowercase hex characters/);
    await bad(withField({ payload_hash: 5 }), /payload_hash must be 64 lowercase hex characters/);
    await bad(withField({ observed_payload: [1] }), /observed_payload must be a JSON object/);
    await bad(withField({ observed_payload: { blob: "x".repeat(33000) } }), /item 1 observed_payload is too large \(max 32768 bytes\)/);
    await bad(withField({ observed_at: 5 }), /observed_at must be an ISO-8601 string/);
    await bad(withField({ observed_at: "not-a-date" }), /item 1 observed_at is not a valid timestamp/);
    await bad(withField({ observed_at: "2000-01-01T00:00:00.000Z" }), /item 1 observed_at is out of the allowed window/);
    await bad(withField({ observed_at: "2999-01-01T00:00:00.000Z" }), /item 1 observed_at is out of the allowed window/);
    await bad([{ ...base(), source_key: "pending-src" }], /not approved for metadata-only discovery/, "42501", "pending-src");
    await bad([{ ...base(), source_key: "no-api-src" }], /not approved for metadata-only discovery/, "42501", "no-api-src");
    await bad([{ ...base(), source_key: "lang-src" }], /not approved for metadata-only discovery/, "42501", "lang-src");
    await bad(withField({ source_key: "ghost-src" }), /discovery source is not registered/, "22023", "ghost-src");
    await bad(withField({}), /discovery_rpc: invalid source key/, "22023", "Bad Key!");

    // Only the two observations inserted by the previous test exist.
    expect((await rows("select count(*)::int as n from discovery.observations"))[0].n).toBe(2);
  });
});

describe("persistCandidateBatch end-to-end over the real SQL RPC functions", () => {
  let sk8Work: Row;
  let cleanObservedAt = "";

  it("first Wikidata run creates SK8 and the synthetic original work with provenance; a second run is an idempotent no-op", async () => {
    // Start from a clean discovery.works / discovery.observations state (the
    // earlier describes wrote direct RPC fixtures into this in-memory database).
    await db.exec("delete from discovery.observations; delete from discovery.works;");
    cleanObservedAt = new Date().toISOString();
    const firstBatch = [
      ...radarWikidataPage("Q100254928", SK8_FIELDS, "anime", cleanObservedAt),
      ...radarWikidataPage("Q990000501", ORIGINAL_FIELDS, "anime", cleanObservedAt),
    ];
    const first = await persistCandidateBatch(call, firstBatch, cleanObservedAt, { sourceKey: "wikidata" });
    expect(first).toEqual({ created: 2, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0 });

    sk8Work = await workByKey("wikidata:Q100254928");
    expect(sk8Work).toMatchObject({
      media_type: "anime", part_kind: "main", title_primary: "SK8: На скейте в бесконечность", title_ru: "SK8: На скейте в бесконечность",
      title_en: "SK8 the Infinity", title_original: "SK∞ エスケーエイト", release_status: "unknown", metadata_status: "needs_review",
      publication_review_status: "pending_review", source_key: "wikidata", source_url: "https://www.wikidata.org/wiki/Q100254928",
    });
    expect(Number(sk8Work.confidence)).toBe(0.6);
    expect(sk8Work.metadata).toMatchObject({
      source: "wikidata", wikidata_qid: "Q100254928", license: "CC0", usage_scope: "metadata_only",
      external_ids: { wikidata: "Q100254928", anilist_anime: "124153", mal_anime: "42923" },
      anilist_id: "124153", mal_id: "42923",
    });
    expect(sk8Work.metadata.sources).toEqual([
      {
        source: "wikidata", external_id: "Q100254928", external_type: "wikidata",
        source_url: "https://www.wikidata.org/wiki/Q100254928", fetched_at: cleanObservedAt,
        language: "ru", confidence: 0.6,
      },
    ]);
    expect(sk8Work.metadata.dedup_review).toBeUndefined();
    expect(sk8Work.metadata.fetched_at).toBe(cleanObservedAt);
    expect(sk8Work.metadata.query_task).toBe("anime");

    const original = await workByKey("wikidata:Q990000501");
    expect(original).toMatchObject({
      title_primary: "Radar Fixture Original", title_ru: null, title_en: "Radar Fixture Original", media_type: "anime",
      source_key: "wikidata", metadata_status: "needs_review", publication_review_status: "pending_review",
    });
    expect(original.metadata.external_ids).toEqual({ wikidata: "Q990000501" });
    expect(original.metadata.dedup_review).toBeUndefined();

    const observations = await rows("select source_key, source_item_key, entity_id from discovery.observations where source_key = 'wikidata' order by source_item_key");
    expect(observations).toEqual([
      { source_key: "wikidata", source_item_key: "Q100254928", entity_id: sk8Work.id },
      { source_key: "wikidata", source_item_key: "Q990000501", entity_id: original.id },
    ]);

    // Second run of the same batch with a fresh observedAt: exact canonical-key
    // matches only, the merge patch is empty, nothing new is inserted.
    const rerunObservedAt = new Date().toISOString();
    const rerunBatch = [
      ...radarWikidataPage("Q100254928", SK8_FIELDS, "anime", rerunObservedAt),
      ...radarWikidataPage("Q990000501", ORIGINAL_FIELDS, "anime", rerunObservedAt),
    ];
    const second = await persistCandidateBatch(call, rerunBatch, rerunObservedAt, { sourceKey: "wikidata" });
    expect(second).toEqual({ created: 0, updated: 0, duplicates: 2, invalid: 0, exact: 2, merged: 0, strong: 0, ambiguous: 0, touches: 2 });
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(2);
    expect((await rows("select count(*)::int as n from discovery.observations where source_key = 'wikidata'"))[0].n).toBe(2);
    const afterRerun = await workByKey("wikidata:Q100254928");
    expect(afterRerun.metadata).toEqual(sk8Work.metadata);
    expect(afterRerun).toMatchObject({ title_primary: sk8Work.title_primary, title_ru: sk8Work.title_ru, title_en: sk8Work.title_en, title_original: sk8Work.title_original });
    expect(afterRerun.last_seen_at.getTime()).toBe(new Date(rerunObservedAt).getTime());
  });

  it("adds the second Wikidata work on its own page without any review marker", async () => {
    const observedAt = new Date().toISOString();
    const page = radarWikidataPage("Q100231000", SPRIGGAN_FIELDS, "anime", observedAt);
    const stats = await persistCandidateBatch(call, page, observedAt, { sourceKey: "wikidata" });
    expect(stats).toEqual({ created: 1, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0 });
    const spriggan = await workByKey("wikidata:Q100231000");
    expect(spriggan).toMatchObject({
      title_primary: "Спригган", title_ru: "Спригган", title_en: "Spriggan", title_original: "スプリガン",
      source_key: "wikidata", metadata_status: "needs_review", publication_review_status: "pending_review",
    });
    expect(spriggan.metadata.external_ids).toEqual({ wikidata: "Q100231000", anilist_anime: "4200", mal_anime: "420" });
    expect(spriggan.metadata.dedup_review).toBeUndefined();
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(3);
    expect((await rows("select count(*)::int as n from discovery.observations where source_key = 'wikidata'"))[0].n).toBe(3);
  });

  it("merges the AniList SK8 candidate into the Wikidata work via the shared MAL identity and keeps RU titles and review status", async () => {
    const observedAt = new Date().toISOString();
    const candidate = anilistCandidate({}, observedAt);
    const stats = await persistCandidateBatch(call, [candidate], observedAt, { sourceKey: "anilist" });
    expect(stats).toEqual({ created: 0, updated: 1, duplicates: 1, invalid: 0, exact: 1, merged: 1, strong: 0, ambiguous: 0, touches: 1 });

    const works = await rows("select canonical_key from discovery.works order by canonical_key");
    expect(works.map((row) => row.canonical_key)).toEqual(["wikidata:Q100231000", "wikidata:Q100254928", "wikidata:Q990000501"]);
    expect(works).toHaveLength(3);

    const merged = await workByKey("wikidata:Q100254928");
    expect(merged.id).toBe(sk8Work.id);
    expect(merged).toMatchObject({
      canonical_key: "wikidata:Q100254928", media_type: "anime", title_primary: "SK8: На скейте в бесконечность",
      title_ru: "SK8: На скейте в бесконечность", title_en: "SK8 the Infinity", title_original: "SK∞ エスケーエイト",
      source_key: "wikidata", source_url: "https://www.wikidata.org/wiki/Q100254928",
      metadata_status: "needs_review", publication_review_status: "pending_review",
    });
    expect(merged.metadata.external_ids).toEqual({ wikidata: "Q100254928", anilist_anime: "124153", mal_anime: "42923" });
    expect(merged.metadata.wikidata_qid).toBe("Q100254928");
    expect(merged.metadata.anilist_id).toBe("124153");
    expect(merged.metadata.mal_id).toBe("42923");
    expect(merged.metadata.sources).toHaveLength(2);
    expect(merged.metadata.sources[0]).toMatchObject({ source: "wikidata", external_type: "wikidata", external_id: "Q100254928" });
    expect(merged.metadata.sources[1]).toEqual({
      source: "anilist", external_id: "124153", external_type: "anilist_anime", source_url: ANILIST_SK8_URL,
      fetched_at: observedAt, language: "en", confidence: 0.7,
    });
    expect(merged.metadata.conflicts).toBeUndefined();
    expect(merged.metadata.aliases).toEqual(["SK8", "SK∞ エスケーエイト"]);
    expect(merged.metadata.genres).toEqual(["Action"]);
    expect(merged.metadata.descriptions).toEqual({ ru: "Аниме о скейтбординге.", en: "Anime about skateboarding." });
    expect(merged.metadata.fetched_at).toBe(cleanObservedAt);
    expect(merged.metadata.dedup_review).toBeUndefined();

    const observations = await rows("select source_key, source_item_key, entity_id, observed_payload from discovery.observations where source_key = 'anilist'");
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ source_key: "anilist", source_item_key: "124153", entity_id: sk8Work.id });
    expect(observations[0].observed_payload).toMatchObject({
      anilist_id: "124153", id_mal: "42923", media_type: "anime", title_primary: "SK8 the Infinity",
      format: "TV", status: "FINISHED", episodes: 12, source_license: "AniList terms (metadata only)", source_scope: "metadata_only",
      external_ids: { anilist_anime: "124153", mal_anime: "42923" },
    });

    // Re-running the same AniList candidate: exact merge, empty patch, no new observation.
    const rerunObservedAt = new Date().toISOString();
    const rerun = await persistCandidateBatch(call, [anilistCandidate({}, rerunObservedAt)], rerunObservedAt, { sourceKey: "anilist" });
    expect(rerun).toEqual({ created: 0, updated: 0, duplicates: 1, invalid: 0, exact: 1, merged: 0, strong: 0, ambiguous: 0, touches: 1 });
    const afterAniListRerun = await workByKey("wikidata:Q100254928");
    expect(afterAniListRerun.metadata).toEqual(merged.metadata);
    expect(afterAniListRerun).toMatchObject({ title_primary: merged.title_primary, title_ru: merged.title_ru, title_en: merged.title_en, title_original: merged.title_original });
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(3);
    expect((await rows("select count(*)::int as n from discovery.observations"))[0].n).toBe(4);
  });

  it("never auto-merges strong, ambiguous or conflicting candidates: they become separate works carrying dedup_review", async () => {
    const observedAt = new Date().toISOString();
    const twinA = anilistCandidate({ id: 880010, idMal: null, title: { romaji: "Twin Fixture", english: "Twin Fixture", native: "Twin Fixture" }, startDate: { year: 2021, month: 1, day: 1 }, seasonYear: 2021, description: null, siteUrl: "https://anilist.co/anime/880010" }, observedAt);
    const twinB = anilistCandidate({ id: 880011, idMal: null, title: { romaji: "Twin Fixture", english: "Twin Fixture", native: "Twin Fixture" }, startDate: { year: 2021, month: 1, day: 1 }, seasonYear: 2021, description: null, siteUrl: "https://anilist.co/anime/880011" }, observedAt);
    const chronicleLong = anilistCandidate({ id: 880020, idMal: null, title: { romaji: "Twin Fixture Chronicle Alpha Beta Gamma", english: "Twin Fixture Chronicle Alpha Beta Gamma", native: "Twin Fixture Chronicle Alpha Beta Gamma" }, startDate: { year: 2024, month: 1, day: 1 }, seasonYear: 2024, description: null, siteUrl: "https://anilist.co/anime/880020" }, observedAt);
    const chronicleShort = anilistCandidate({ id: 880021, idMal: null, title: { romaji: "Twin Fixture Chronicle Alpha Beta", english: "Twin Fixture Chronicle Alpha Beta", native: "Twin Fixture Chronicle Alpha Beta" }, startDate: { year: 2024, month: 1, day: 1 }, seasonYear: 2024, description: null, siteUrl: "https://anilist.co/anime/880021" }, observedAt);
    const conflicting = anilistCandidate({ id: 880022, idMal: 42923, title: { romaji: "SK8 the Infinity", english: "SK8 the Infinity", native: "SK8 the Infinity" }, description: null, siteUrl: "https://anilist.co/anime/880022" }, observedAt);
    expect(twinA.canonicalKey).toBe("anilist:anime:880010");
    expect(chronicleLong.canonicalKey).toBe("anilist:anime:880020");
    expect(conflicting.canonicalKey).toBe("anilist:anime:880022");

    const stats = await persistCandidateBatch(call, [twinA, twinB, chronicleLong, chronicleShort, conflicting], observedAt, { sourceKey: "anilist" });
    // 5 new works; merged counts only the dedup_review pointer fills for the two
    // in-batch matches (matched_work_id null -> created work id). Nothing is
    // merged into another work.
    expect(stats).toEqual({ created: 5, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 2, strong: 1, ambiguous: 2, touches: 0 });

    const total = (await rows("select count(*)::int as n from discovery.works"))[0].n;
    expect(total).toBe(8);

    const workA = await workByKey("anilist:anime:880010");
    const workB = await workByKey("anilist:anime:880011");
    const workLong = await workByKey("anilist:anime:880020");
    const workShort = await workByKey("anilist:anime:880021");
    const workConflicting = await workByKey("anilist:anime:880022");
    for (const work of [workA, workB, workLong, workShort, workConflicting]) {
      expect(work).toMatchObject({
        media_type: "anime", part_kind: "main", release_status: "completed", metadata_status: "needs_review",
        publication_review_status: "pending_review", source_key: "anilist",
      });
      expect(Number(work.confidence)).toBe(0.7);
    }

    expect(workA.metadata.dedup_review).toBeUndefined();
    expect(workB.id).not.toBe(workA.id);
    expect(workB.metadata.dedup_review).toEqual({
      decision: "strong", reason: "title_plus_corroboration", matched_work_id: workA.id,
      matched_canonical_key: "anilist:anime:880010", matched_work_in_batch: true,
      signals: { title: true, media_family: "anime", year: [2021, 2021], format: ["tv", "tv"] },
      detected_at: observedAt,
    });
    expect(workShort.id).not.toBe(workLong.id);
    expect(workShort.metadata.dedup_review).toMatchObject({
      decision: "ambiguous", reason: "title_similarity_only", matched_work_id: workLong.id,
      matched_canonical_key: "anilist:anime:880020", matched_work_in_batch: true, detected_at: observedAt,
    });
    expect(workShort.metadata.dedup_review.signals.similarity).toBeCloseTo(5 / 6, 2);
    expect(workLong.metadata.dedup_review).toBeUndefined();

    // Conflicting identity against an EXISTING work (the merged Wikidata SK8):
    // keeps its own canonical key and MAL id in external_ids, never merged.
    expect(workConflicting.metadata.dedup_review).toEqual({
      decision: "ambiguous", reason: "conflicting_identity", matched_work_id: sk8Work.id,
      matched_canonical_key: "wikidata:Q100254928", matched_work_in_batch: false,
      signals: {
        identities: null,
        conflicts: [{ type: "anilist_anime", candidate: "880022", existing: "124153" }],
        similarity: null, normalized_title: null,
      },
      detected_at: observedAt,
    });
    expect(workConflicting.metadata.external_ids).toEqual({ anilist_anime: "880022", mal_anime: "42923" });

    // The Wikidata SK8 work stayed clean: still 2 sources, no dedup_review, no foreign ids.
    const sk8 = await workByKey("wikidata:Q100254928");
    expect(sk8.metadata.sources).toHaveLength(2);
    expect(sk8.metadata.dedup_review).toBeUndefined();
    const serialized = JSON.stringify(sk8.metadata);
    for (const id of ["880010", "880011", "880020", "880021", "880022"]) expect(serialized).not.toContain(id);
    expect(sk8).toMatchObject({ title_primary: "SK8: На скейте в бесконечность", title_ru: "SK8: На скейте в бесконечность" });

    // AniList observations: 5 new + the SK8 one from the previous test.
    const anilistObservations = await rows("select source_item_key, entity_id from discovery.observations where source_key = 'anilist' order by source_item_key");
    expect(anilistObservations).toEqual([
      { source_item_key: "124153", entity_id: sk8Work.id },
      { source_item_key: "880010", entity_id: workA.id },
      { source_item_key: "880011", entity_id: workB.id },
      { source_item_key: "880020", entity_id: workLong.id },
      { source_item_key: "880021", entity_id: workShort.id },
      { source_item_key: "880022", entity_id: workConflicting.id },
    ]);
  });

  it("quality gate: candidates without a usable title are counted as invalid and never reach SQL", async () => {
    const observedAt = new Date().toISOString();
    const broken = anilistCandidate({ id: 880030, idMal: null, title: { romaji: "Broken Fixture", english: "Broken Fixture", native: "Broken Fixture" }, description: null, siteUrl: "https://anilist.co/anime/880030" }, observedAt);
    broken.titlePrimary = "   ";
    const brokenKey = anilistCandidate({ id: 880031, idMal: null, title: { romaji: "Broken Key Fixture", english: "Broken Key Fixture", native: "Broken Key Fixture" }, description: null, siteUrl: "https://anilist.co/anime/880031" }, observedAt);
    brokenKey.canonicalKey = "bad key!";
    const stats = await persistCandidateBatch(call, [broken, brokenKey], observedAt, { sourceKey: "anilist" });
    expect(stats).toEqual({ created: 0, updated: 0, duplicates: 0, invalid: 2, exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0 });
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(8);
    expect((await rows("select count(*)::int as n from discovery.observations"))[0].n).toBe(9);
  });
});

