/**
 * AniNova Discovery — W5.2 legacy AniList canonical-key re-key against real PostgreSQL.
 *
 * Level of evidence: LOCAL_INTEGRATION (real PostgreSQL via PGlite, full
 * migration chain, real anon/authenticated/service_role roles, the two new
 * SECURITY DEFINER RPCs, the audit table grants/RLS and persistCandidateBatch
 * over the real SQL functions). NOT Supabase / PostgREST / HTTP and NOT staging.
 *
 * Synthetic 100-work fixture (50 anime ids 101..150, 50 manga ids 50051..50100)
 * mirroring the shape of the staging legacy rows: canonical_key `anilist:<id>`,
 * metadata without external_ids / dedup_review.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asRole, createHarness } from "../scripts/lib/pglite-harness.mjs";
import { createDiscoveryRpc } from "../scripts/discovery/rpc.mjs";
import { normalizeAniListCandidate } from "../scripts/discovery/anilist.mjs";
import { persistCandidateBatch } from "../scripts/discovery/radar.mjs";

type Db = any;
type Row = Record<string, any>;

let db: Db;
let call: any;

const VERSION = "w5.2-sql-test-2027-01-01";
const REKEY_FN = "public.discovery_rpc_works_rekey_legacy_anilist";
const ROLLBACK_FN = "public.discovery_rpc_works_rekey_rollback_legacy_anilist";

// --- minimal supabase-js stand-in (same shape as tests/discovery-rpc-sql.test.ts) ---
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
const SCALAR_RPCS = new Set([
  "discovery_rpc_run_update", "discovery_rpc_works_touch",
  "discovery_rpc_works_merge", "discovery_rpc_observations_create",
]);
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

function buildStatement(name: string, rawArgs: Record<string, unknown>): { sql: string; values: unknown[] } {
  const params = RPC_PARAMS[name];
  if (!params) throw new Error("Unknown discovery RPC " + name);
  const args: Record<string, unknown> = {};
  for (const param of params) args[param] = param in (rawArgs || {}) ? rawArgs[param] : null;
  const keys = Object.keys(args);
  if (!keys.length) {
    return { sql: "select public." + name + "() as result", values: [] };
  }
  const positional = keys.map((key, index) => key + " => $" + (index + 1) + castFor(key));
  const values = keys.map((key) => bindValue(key, args[key]));
  if (SCALAR_RPCS.has(name)) return { sql: "select public." + name + "(" + positional.join(", ") + ") as result", values };
  return { sql: "select * from public." + name + "(" + positional.join(", ") + ")", values };
}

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

// --- helpers ---
async function rows(statement: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query(statement, params);
  return result.rows;
}

async function serviceClaims(): Promise<void> {
  await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ role: "service_role" })]);
  await db.query("select set_config('request.jwt.claim.role', $1, false)", [""]);
}

async function setClaims(claims: string | null): Promise<void> {
  await db.query("select set_config('request.jwt.claims', $1, false)", [claims ?? ""]);
  await db.query("select set_config('request.jwt.claim.role', $1, false)", [""]);
}

async function expectSqlError(fn: () => Promise<unknown>, pattern: RegExp, code: string): Promise<void> {
  let caught: any = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, "expected SQL error " + String(pattern)).not.toBeNull();
  expect(String(caught.message)).toMatch(pattern);
  expect(caught.code).toBe(code);
}

async function rpc(name: string, args: Record<string, unknown> = {}): Promise<any> {
  return call(name, args, "RPC " + name + " failed");
}

function workId(index: number): string {
  return "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
}

function anilistIdFor(index: number): number {
  return index <= 50 ? 100 + index : 50000 + index;
}

function familyFor(index: number): "anime" | "manga" {
  return index <= 50 ? "anime" : "manga";
}

function rpcItem(index: number): Row {
  const anilistId = anilistIdFor(index);
  const family = familyFor(index);
  return {
    work_id: workId(index), old_key: "anilist:" + anilistId, new_key: "anilist:" + family + ":" + anilistId,
    family, anilist_id: anilistId,
  };
}

function allItems(): Row[] {
  return Array.from({ length: 100 }, (_, offset) => rpcItem(offset + 1));
}

async function rekey(items: unknown, version: unknown = VERSION): Promise<Row[]> {
  const result = await db.query(
    "select * from " + REKEY_FN + "(p_items => $1::jsonb, p_manifest_version => $2::text)",
    [JSON.stringify(items), version ?? null],
  );
  return result.rows;
}

async function rekeyError(items: unknown, pattern: RegExp, code: string, version: unknown = VERSION): Promise<void> {
  await expectSqlError(() => rekey(items, version), pattern, code);
}

async function rollback(items: unknown, version: unknown = VERSION): Promise<Row[]> {
  const result = await db.query(
    "select * from " + ROLLBACK_FN + "(p_items => $1::jsonb, p_manifest_version => $2::text)",
    [JSON.stringify(items), version ?? null],
  );
  return result.rows;
}

async function rollbackError(items: unknown, pattern: RegExp, code: string, version: unknown = VERSION): Promise<void> {
  await expectSqlError(() => rollback(items, version), pattern, code);
}

async function historyRows(): Promise<Row[]> {
  return rows("select work_id, operation, from_key, to_key, manifest_version from discovery.works_canonical_key_history order by id");
}

const PRESERVED_COLUMNS =
  "id, media_type, part_kind, part_order, part_label, title_primary, title_original, title_ru, title_en, " +
  "release_status, metadata_status, publication_review_status, source_key, source_url, confidence, metadata, " +
  "franchise_id, first_seen_at, last_seen_at, created_at";

async function preservedSnapshot(): Promise<Row[]> {
  const result = await rows("select " + PRESERVED_COLUMNS + " from discovery.works order by id");
  return result.map((row) => JSON.parse(JSON.stringify(row)));
}

async function insertWork(id: string, canonicalKey: string, mediaType: string, title: string): Promise<void> {
  await db.query(
    "insert into discovery.works (id, canonical_key, media_type, part_kind, title_primary, release_status, " +
    "metadata_status, publication_review_status, source_key, confidence, metadata) " +
    "values ($1::uuid, $2::text, $3::text, 'main', $4::text, 'unknown', 'needs_review', 'pending_review', 'anilist', 0.7, '{}'::jsonb)",
    [id, canonicalKey, mediaType, title],
  );
}

function anilistItem(id: number, title: string, extra: Row = {}): Row {
  return {
    id,
    idMal: null,
    title: { romaji: title, english: title, native: title },
    synonyms: [],
    description: null,
    startDate: null,
    endDate: null,
    season: null,
    seasonYear: null,
    format: "TV",
    status: "FINISHED",
    episodes: null,
    chapters: null,
    volumes: null,
    genres: [],
    siteUrl: "https://anilist.co/anime/" + id,
    externalLinks: [],
    ...extra,
  };
}

function anilistCandidate(item: Row, mediaType: "anime" | "manga", fetchedAt: string): Row {
  const candidate = normalizeAniListCandidate(item, mediaType, { fetchedAt });
  expect(candidate, "AniList fixture must normalize").toBeTruthy();
  return candidate as Row;
}

beforeAll(async () => {
  db = await createHarness({ all: true });
  call = createDiscoveryRpc(createPgliteClient());
  await db.exec(
    "insert into discovery.sources (source_key, display_name, source_kind, terms_review_status, metadata_allowed, language_availability_allowed, direct_api_allowed) values " +
    "('anilist', 'AniList', 'metadata_api', 'approved', true, false, true), " +
    "('wikidata', 'Wikidata', 'metadata_api', 'approved', true, false, true);",
  );
  for (let index = 1; index <= 100; index += 1) {
    const anilistId = anilistIdFor(index);
    const family = familyFor(index);
    await db.query(
      "insert into discovery.works (id, canonical_key, media_type, part_kind, title_primary, title_original, title_ru, " +
      "title_en, release_status, metadata_status, publication_review_status, source_key, source_url, confidence, metadata, " +
      "first_seen_at, last_seen_at) values ($1::uuid, $2, $3, 'main', $4, $5, $6, null, 'unknown', 'needs_review', " +
      "'pending_review', 'anilist', $7, 0.7, $8::jsonb, '2026-12-30 23:24:55+00', '2026-12-30 23:24:55+00')",
      [
        workId(index), "anilist:" + anilistId, family, "Legacy " + family + " " + anilistId, "Original " + anilistId,
        "Работа " + anilistId, "https://anilist.co/" + family + "/" + anilistId,
        JSON.stringify({ anilist_id: String(anilistId), genres: ["Action"], status: "FINISHED", license: "AniList terms", usage_scope: "metadata_only" }),
      ],
    );
  }
  await serviceClaims();
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

describe("W5.2 re-key: caller guard, grants and audit table", () => {
  it("both RPCs reject missing, authenticated and anon JWT claims with 42501 before validating input", async () => {
    for (const claims of [null, JSON.stringify({ role: "authenticated" }), JSON.stringify({ role: "anon" }), "{not json"]) {
      await setClaims(claims);
      await rekeyError([], /caller role is not allowed/, "42501");
      await rollbackError([], /caller role is not allowed/, "42501");
    }
    await serviceClaims();
    // service_role passes the guard and then hits the batch-size validation.
    await rekeyError([], /batch size must be 1\.\.100/, "22023");
  });

  it("accepts the legacy request.jwt.claim.role fallback only when it equals service_role", async () => {
    await setClaims(null);
    await db.query("select set_config('request.jwt.claim.role', $1, false)", ["service_role"]);
    await rekeyError([], /batch size must be 1\.\.100/, "22023");
    await setClaims(null);
    await db.query("select set_config('request.jwt.claim.role', $1, false)", ["authenticated"]);
    await rekeyError([], /caller role is not allowed/, "42501");
    await serviceClaims();
  });

  it("grants EXECUTE on exactly these two functions to service_role only; both are SECURITY DEFINER with a pinned search_path", async () => {
    const grants = await rows(
      "select p.proname, p.prosecdef, p.proconfig, has_function_privilege('anon', p.oid, 'execute') as anon_exec, " +
      "has_function_privilege('authenticated', p.oid, 'execute') as auth_exec, " +
      "has_function_privilege('service_role', p.oid, 'execute') as service_exec, " +
      "has_function_privilege('public', p.oid, 'execute') as public_exec " +
      "from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
      "where n.nspname = 'public' and p.proname in ('discovery_rpc_works_rekey_legacy_anilist', 'discovery_rpc_works_rekey_rollback_legacy_anilist') " +
      "order by p.proname",
    );
    expect(grants.map((row) => row.proname)).toEqual([
      "discovery_rpc_works_rekey_legacy_anilist", "discovery_rpc_works_rekey_rollback_legacy_anilist",
    ]);
    for (const row of grants) {
      expect(row.prosecdef).toBe(true);
      expect(row.proconfig).toEqual(['search_path=""']);
      expect(row.anon_exec).toBe(false);
      expect(row.auth_exec).toBe(false);
      expect(row.public_exec).toBe(false);
      expect(row.service_exec).toBe(true);
    }
  });

  it("denies anon and authenticated at the SQL privilege level and lets service_role call the RPC", async () => {
    const payload = JSON.stringify([]);
    await expect(asRole(db, "anon", () => db.query("select * from " + REKEY_FN + "(p_items => $1::jsonb, p_manifest_version => $2::text)", [payload, VERSION])))
      .rejects.toThrow(/permission denied/i);
    await expect(asRole(db, "authenticated", () => db.query("select * from " + ROLLBACK_FN + "(p_items => $1::jsonb, p_manifest_version => $2::text)", [payload, VERSION])))
      .rejects.toThrow(/permission denied/i);
    const asService = await asRole(db, "service_role", () =>
      db.query("select * from public.discovery_rpc_works_find(p_canonical_keys => $1::text[])", ['{"anilist:101"}']));
    expect(asService.rows).toHaveLength(1);
    expect(asService.rows[0].canonical_key).toBe("anilist:101");
  });

  it("protects the audit table: RLS enabled, single service_role policy, no anon/authenticated privileges", async () => {
    const meta = (await rows(
      "select c.relrowsecurity, c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace " +
      "where n.nspname = 'discovery' and c.relname = 'works_canonical_key_history'",
    ))[0];
    expect(meta.relrowsecurity).toBe(true);

    const policy = await rows(
      "select policyname, roles::text as roles, cmd from pg_policies " +
      "where schemaname = 'discovery' and tablename = 'works_canonical_key_history'",
    );
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ policyname: "discovery_works_canonical_key_history_service_all", cmd: "ALL" });
    expect(policy[0].roles).toContain("service_role");

    const privileges = (await rows(
      "select " +
      "has_table_privilege('service_role', 'discovery.works_canonical_key_history', 'select') as s_select, " +
      "has_table_privilege('service_role', 'discovery.works_canonical_key_history', 'insert') as s_insert, " +
      "has_table_privilege('service_role', 'discovery.works_canonical_key_history', 'update') as s_update, " +
      "has_table_privilege('service_role', 'discovery.works_canonical_key_history', 'delete') as s_delete, " +
      "has_table_privilege('anon', 'discovery.works_canonical_key_history', 'select') as a_select, " +
      "has_table_privilege('authenticated', 'discovery.works_canonical_key_history', 'select') as u_select, " +
      "has_table_privilege('anon', 'discovery.works_canonical_key_history', 'insert') as a_insert, " +
      "has_table_privilege('authenticated', 'discovery.works_canonical_key_history', 'insert') as u_insert",
    ))[0];
    expect(privileges).toEqual({
      s_select: true, s_insert: true, s_update: true, s_delete: true,
      a_select: false, u_select: false, a_insert: false, u_insert: false,
    });
    await expect(asRole(db, "anon", () => db.query("select * from discovery.works_canonical_key_history")))
      .rejects.toThrow(/permission denied/i);
    await expect(asRole(db, "authenticated", () => db.query("select * from discovery.works_canonical_key_history")))
      .rejects.toThrow(/permission denied/i);
    expect(await historyRows()).toHaveLength(0);
  });

  it("the ingestion RPC allow-list still has 12 names and does not expose the re-key RPCs", async () => {
    const wrapped = createDiscoveryRpc({ rpc: async () => { throw new Error("must not be called"); } });
    await expect(wrapped("discovery_rpc_works_rekey_legacy_anilist", {})).rejects.toThrow(/Unknown discovery RPC/);
    await expect(wrapped("discovery_rpc_works_rekey_rollback_legacy_anilist", {})).rejects.toThrow(/Unknown discovery RPC/);
  });
});

describe("W5.2 re-key: atomic 100-work re-key, audit trail and rollback", () => {
  let before: Row[] = [];

  it("re-keys all 100 legacy works in one call and changes only canonical_key", async () => {
    before = await preservedSnapshot();
    expect(before).toHaveLength(100);
    expect(await rows("select count(*)::int as n from discovery.works where canonical_key ~ '^anilist:[0-9]+$'")).toEqual([{ n: 100 }]);

    const result = await rekey(allItems());
    expect(result).toHaveLength(100);
    for (const [offset, row] of result.entries()) {
      const index = offset + 1;
      const item = rpcItem(index);
      expect(row).toEqual({ work_id: workId(index), state: "READY", previous_key: item.old_key, current_key: item.new_key });
    }

    const keys = await rows("select id, canonical_key from discovery.works order by id");
    expect(keys).toHaveLength(100);
    for (let index = 1; index <= 100; index += 1) {
      const key = keys.find((row) => row.id === workId(index))?.canonical_key;
      expect(key, "work " + index).toBe(rpcItem(index).new_key);
    }
    expect(await rows("select count(*)::int as n from discovery.works where canonical_key ~ '^anilist:[0-9]+$'")).toEqual([{ n: 0 }]);
    expect(await rows("select count(*)::int as n from discovery.works where media_type = 'anime' and canonical_key like 'anilist:anime:%'")).toEqual([{ n: 50 }]);
    expect(await rows("select count(*)::int as n from discovery.works where media_type = 'manga' and canonical_key like 'anilist:manga:%'")).toEqual([{ n: 50 }]);

    // Every other column is byte-identical: id, titles, RU, metadata, statuses, timestamps, franchise_id.
    const after = await preservedSnapshot();
    expect(after).toEqual(before);
  });

  it("writes exactly 100 rekey audit rows with the manifest version", async () => {
    const history = await historyRows();
    expect(history).toHaveLength(100);
    for (const [offset, row] of history.entries()) {
      const item = rpcItem(offset + 1);
      expect(row).toEqual({
        work_id: item.work_id, operation: "rekey", from_key: item.old_key, to_key: item.new_key, manifest_version: VERSION,
      });
    }
  });

  it("works_find resolves the typed keys and no longer finds the legacy keys", async () => {
    const typed = await rpc("discovery_rpc_works_find", { p_canonical_keys: allItems().map((item) => item.new_key) });
    expect(typed).toHaveLength(100);
    expect(new Set(typed.map((row: Row) => row.canonical_key)).size).toBe(100);
    for (const key of allItems().map((item) => item.new_key)) {
      expect(typed.some((row: Row) => row.canonical_key === key)).toBe(true);
    }
    const legacy = await rpc("discovery_rpc_works_find", { p_canonical_keys: allItems().map((item) => item.old_key) });
    expect(legacy).toEqual([]);
  });

  it("re-applying the same manifest is an idempotent no-op: ALREADY_REKEYED, no audit rows, nothing touched", async () => {
    const timestampsBefore = await rows("select id, updated_at from discovery.works order by id");
    const result = await rekey(allItems());
    expect(result).toHaveLength(100);
    for (const [offset, row] of result.entries()) {
      const item = rpcItem(offset + 1);
      expect(row).toEqual({ work_id: workId(offset + 1), state: "ALREADY_REKEYED", previous_key: item.new_key, current_key: item.new_key });
    }
    expect(await historyRows()).toHaveLength(100);
    expect(await rows("select id, updated_at from discovery.works order by id")).toEqual(timestampsBefore);
  });

  it("a mixed batch (some READY, some ALREADY_REKEYED) only updates the READY ones", async () => {
    // Roll back one work out of band via the rollback RPC, then re-apply the pair.
    const rolled = await rollback([rpcItem(40)]);
    expect(rolled).toEqual([{ work_id: workId(40), state: "ROLLBACK_READY", previous_key: rpcItem(40).new_key, current_key: rpcItem(40).old_key }]);
    const result = await rekey([rpcItem(40), rpcItem(41)]);
    expect(result).toEqual([
      { work_id: workId(40), state: "READY", previous_key: rpcItem(40).old_key, current_key: rpcItem(40).new_key },
      { work_id: workId(41), state: "ALREADY_REKEYED", previous_key: rpcItem(41).new_key, current_key: rpcItem(41).new_key },
    ]);
    const history = await historyRows();
    expect(history).toHaveLength(102);
    expect(history[100]).toMatchObject({ work_id: workId(40), operation: "rollback", from_key: rpcItem(40).new_key, to_key: rpcItem(40).old_key });
    expect(history[101]).toMatchObject({ work_id: workId(40), operation: "rekey", from_key: rpcItem(40).old_key, to_key: rpcItem(40).new_key });
  });

  it("rolls back all 100 works to the legacy keys with rollback audit rows and is idempotent", async () => {
    const result = await rollback(allItems());
    expect(result).toHaveLength(100);
    for (const [offset, row] of result.entries()) {
      const item = rpcItem(offset + 1);
      expect(row).toEqual({ work_id: item.work_id, state: "ROLLBACK_READY", previous_key: item.new_key, current_key: item.old_key });
    }
    expect(await rows("select count(*)::int as n from discovery.works where canonical_key ~ '^anilist:[0-9]+$'")).toEqual([{ n: 100 }]);
    expect(await preservedSnapshot()).toEqual(before);

    const history = await historyRows();
    expect(history).toHaveLength(202);
    const rollbackRows = history.slice(102);
    expect(rollbackRows).toHaveLength(100);
    expect(rollbackRows.every((row) => row.operation === "rollback" && row.manifest_version === VERSION)).toBe(true);
    // 101 rollback rows in total: work 40 from the mixed-batch test plus the 100 rolled back here.
    expect(await rows("select count(*)::int as n from discovery.works_canonical_key_history where operation = 'rollback'")).toEqual([{ n: 101 }]);

    const again = await rollback(allItems());
    expect(again.every((row) => row.state === "ALREADY_ROLLED_BACK")).toBe(true);
    expect(await historyRows()).toHaveLength(202);
    expect(await rows("select count(*)::int as n from discovery.works where canonical_key ~ '^anilist:[0-9]+$'")).toEqual([{ n: 100 }]);
  });
});

describe("W5.2 re-key: conflicts, atomicity and input validation", () => {
  it("an occupied target key aborts the whole batch with 23505 and leaves earlier READY items untouched", async () => {
    const historyBefore = (await historyRows()).length;
    await insertWork(workId(200), rpcItem(2).new_key, "anime", "Blocker holding the typed key");
    try {
      await rekeyError(
        [rpcItem(1), rpcItem(2)],
        /canonical key anilist:anime:102 is already used by work 00000000-0000-4000-8000-000000000200/,
        "23505",
      );
      // work 1 was READY earlier in the same call and must still be on its legacy key.
      expect((await rows("select canonical_key from discovery.works where id = $1::uuid", [workId(1)]))[0].canonical_key).toBe("anilist:101");
      expect((await rows("select canonical_key from discovery.works where id = $1::uuid", [workId(2)]))[0].canonical_key).toBe("anilist:102");
      expect((await historyRows()).length).toBe(historyBefore);
      expect(await rows("select count(*)::int as n from discovery.works where canonical_key ~ '^anilist:[0-9]+$'")).toEqual([{ n: 100 }]);
    } finally {
      await db.query("delete from discovery.works where id = $1::uuid", [workId(200)]);
    }
  });

  it("a missing work aborts the batch with 23503 and rolls back earlier READY items", async () => {
    const historyBefore = (await historyRows()).length;
    const missing = { work_id: workId(777), old_key: "anilist:777001", new_key: "anilist:anime:777001", family: "anime", anilist_id: 777001 };
    await rekeyError([rpcItem(1), missing], /work 00000000-0000-4000-8000-000000000777 not found/, "23503");
    expect((await rows("select canonical_key from discovery.works where id = $1::uuid", [workId(1)]))[0].canonical_key).toBe("anilist:101");
    expect((await historyRows()).length).toBe(historyBefore);
  });

  it("a planned family that differs from media_type fails with 55000 and never changes the row", async () => {
    const historyBefore = (await historyRows()).length;
    const wrongFamily = { ...rpcItem(3), family: "manga", new_key: "anilist:manga:" + anilistIdFor(3) };
    await rekeyError([wrongFamily], /work 00000000-0000-4000-8000-000000000003 has media_type anime, planned family is manga/, "55000");
    expect((await rows("select canonical_key from discovery.works where id = $1::uuid", [workId(3)]))[0].canonical_key).toBe("anilist:" + anilistIdFor(3));
    expect((await historyRows()).length).toBe(historyBefore);
    await rollbackError([wrongFamily], /has media_type anime, planned family is manga/, "55000");
  });

  it("a work in an unexpected key state fails with 55000 instead of being repaired", async () => {
    const historyBefore = (await historyRows()).length;
    await insertWork(workId(201), "wikidata:Q777001", "anime", "Foreign key work");
    const foreign = { work_id: workId(201), old_key: "anilist:777002", new_key: "anilist:anime:777002", family: "anime", anilist_id: 777002 };
    try {
      await rekeyError([foreign], /work 00000000-0000-4000-8000-000000000201 is in an unexpected key state wikidata:Q777001/, "55000");
      await rollbackError([foreign], /is in an unexpected key state wikidata:Q777001/, "55000");
      expect((await rows("select canonical_key from discovery.works where id = $1::uuid", [workId(201)]))[0].canonical_key).toBe("wikidata:Q777001");
      expect((await historyRows()).length).toBe(historyBefore);
    } finally {
      await db.query("delete from discovery.works where id = $1::uuid", [workId(201)]);
    }
  });

  it("rejects an invalid manifest version with 22023 for both RPCs", async () => {
    for (const version of [null, "", "bad version!", "-leading-dash", "x".repeat(81)]) {
      await rekeyError([rpcItem(1)], /p_manifest_version is required \(1\.\.80 chars\)/, "22023", version);
      await rollbackError([rpcItem(1)], /p_manifest_version is required \(1\.\.80 chars\)/, "22023", version);
    }
  });

  it("rejects a malformed batch or item with 22023 for both RPCs and changes nothing", async () => {
    const historyBefore = (await historyRows()).length;
    const base = rpcItem(1);
    const cases: Array<[string, unknown, RegExp]> = [
      ["null items", null, /p_items must be a JSON array/],
      ["object items", { a: 1 }, /p_items must be a JSON array/],
      ["empty batch", [], /batch size must be 1\.\.100 \(got 0\)/],
      ["101 items", [...allItems(), { work_id: workId(101), old_key: "anilist:900001", new_key: "anilist:anime:900001", family: "anime", anilist_id: 900001 }], /batch size must be 1\.\.100 \(got 101\)/],
      ["non-object item", ["x"], /every item must contain exactly work_id, old_key, new_key, family, anilist_id/],
      ["extra field", [{ ...base, reason: "manual" }], /every item must contain exactly work_id, old_key, new_key, family, anilist_id/],
      ["missing field", [{ work_id: base.work_id, old_key: base.old_key, new_key: base.new_key, family: base.family }], /every item must contain exactly work_id, old_key, new_key, family, anilist_id/],
      ["non-uuid work_id", [{ ...base, work_id: "nope" }], /every item needs a uuid work_id/],
      ["uppercase uuid", [{ ...base, work_id: "AAAAAAAA-0000-4000-8000-000000000001" }], /every item needs a uuid work_id/],
      ["family novel", [{ ...base, family: "novel", new_key: "anilist:novel:101" }], /every item needs a uuid work_id/],
      ["leading zero id", [{ ...base, anilist_id: "0101", old_key: "anilist:0101", new_key: "anilist:anime:0101" }], /every item needs a uuid work_id/],
      ["zero id", [{ ...base, anilist_id: "0", old_key: "anilist:0", new_key: "anilist:anime:0" }], /every item needs a uuid work_id/],
      ["non-numeric id", [{ ...base, anilist_id: "10a", old_key: "anilist:10a", new_key: "anilist:anime:10a" }], /every item needs a uuid work_id/],
      ["old_key mismatch", [{ ...base, old_key: "anilist:999" }], /every item needs a uuid work_id/],
      ["new_key mismatch", [{ ...base, new_key: "anilist:manga:101" }], /every item needs a uuid work_id/],
      ["duplicate work_id", [base, base], /duplicate work_id, old_key or new_key inside the batch/],
      ["duplicate old/new key", [base, { work_id: workId(2), old_key: "anilist:101", new_key: "anilist:anime:101", family: "anime", anilist_id: 101 }], /duplicate work_id, old_key or new_key inside the batch/],
    ];
    for (const [label, items, pattern] of cases) {
      await rekeyError(items, pattern, "22023");
      if (label === "null items" || label === "object items" || label === "empty batch" || label === "101 items" || label === "duplicate work_id" || label === "duplicate old/new key" || label === "non-object item" || label === "extra field" || label === "missing field") {
        await rollbackError(items, pattern, "22023");
      }
    }
    expect((await rows("select canonical_key from discovery.works where id = $1::uuid", [workId(1)]))[0].canonical_key).toBe("anilist:101");
    expect((await historyRows()).length).toBe(historyBefore);
  });

  it("rollback fails with 23505 when the legacy key is occupied and with 23503 for a missing work", async () => {
    const historyBefore = (await historyRows()).length;
    const rekeyed = await rekey([rpcItem(3)]);
    expect(rekeyed[0].state).toBe("READY");
    await insertWork(workId(202), rpcItem(3).old_key, "anime", "Blocker holding the legacy key");
    try {
      await rollbackError([rpcItem(3)], /canonical key anilist:103 is already used by work 00000000-0000-4000-8000-000000000202/, "23505");
      expect((await rows("select canonical_key from discovery.works where id = $1::uuid", [workId(3)]))[0].canonical_key).toBe(rpcItem(3).new_key);
      expect((await historyRows()).length).toBe(historyBefore + 1);
    } finally {
      await db.query("delete from discovery.works where id = $1::uuid", [workId(202)]);
    }
    const restored = await rollback([rpcItem(3)]);
    expect(restored[0]).toEqual({ work_id: workId(3), state: "ROLLBACK_READY", previous_key: rpcItem(3).new_key, current_key: rpcItem(3).old_key });
    expect((await historyRows()).length).toBe(historyBefore + 2);

    const missing = { work_id: workId(778), old_key: "anilist:777003", new_key: "anilist:anime:777003", family: "anime", anilist_id: 777003 };
    await rollbackError([missing], /work 00000000-0000-4000-8000-000000000778 not found/, "23503");
    expect((await historyRows()).length).toBe(historyBefore + 2);
    expect(await rows("select count(*)::int as n from discovery.works where canonical_key ~ '^anilist:[0-9]+$'")).toEqual([{ n: 100 }]);
  });
});

async function workById(id: string): Promise<Row> {
  const found = await rows("select * from discovery.works where id = $1::uuid", [id]);
  expect(found, "work " + id + " must exist").toHaveLength(1);
  return found[0];
}

// Deletes works created by a Radar scenario; the seeded fixture (workId(1..100)) is never touched.
async function removeWorkByKey(canonicalKey: string): Promise<void> {
  const fixture = new Set(Array.from({ length: 100 }, (_, offset) => workId(offset + 1)));
  const found = (await rows("select id from discovery.works where canonical_key = $1", [canonicalKey])).filter((row) => !fixture.has(row.id));
  for (const row of found) {
    await db.query("delete from discovery.observations where entity_id = $1::uuid", [row.id]);
    await db.query("delete from discovery.works where id = $1::uuid", [row.id]);
  }
}

describe("W5.2 re-key: Radar persistence scenarios A-G (persistCandidateBatch over the real RPCs)", () => {
  const observedA = "2027-01-01T10:00:00.000Z";
  const observedC = "2027-01-01T10:05:00.000Z";
  const observedE = "2027-01-01T10:10:00.000Z";
  const observedF = "2027-01-01T10:15:00.000Z";
  const observedG = "2027-01-01T10:20:00.000Z";
  let metadataAfterMerge = "";

  it("Scenario A (before re-key): the typed candidate for legacy anilist:101 creates a duplicate work", async () => {
    const candidate = anilistCandidate(anilistItem(101, "Legacy anime 101"), "anime", observedA);
    expect(candidate.canonicalKey).toBe("anilist:anime:101");
    const stats = await persistCandidateBatch(call, [candidate], observedA, { sourceKey: "anilist" });
    expect(stats).toEqual({ created: 1, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0 });

    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(101);
    const byAnilistId = await rows("select canonical_key from discovery.works where metadata->>'anilist_id' = '101' order by canonical_key");
    expect(byAnilistId.map((row) => row.canonical_key)).toEqual(["anilist:101", "anilist:anime:101"]);
    const legacy = await workById(workId(1));
    expect(legacy.canonical_key).toBe("anilist:101");
    expect(legacy.metadata.external_ids).toBeUndefined();

    await removeWorkByKey("anilist:anime:101");
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(100);
  });

  it("Scenario B: re-keying work 1 (anime 101) and work 51 (manga 50051) makes them addressable by typed key", async () => {
    const result = await rekey([rpcItem(1), rpcItem(51)]);
    expect(result).toEqual([
      { work_id: workId(1), state: "READY", previous_key: "anilist:101", current_key: "anilist:anime:101" },
      { work_id: workId(51), state: "READY", previous_key: "anilist:50051", current_key: "anilist:manga:50051" },
    ]);
    expect((await workById(workId(1))).canonical_key).toBe("anilist:anime:101");
    expect((await workById(workId(51))).canonical_key).toBe("anilist:manga:50051");
  });

  it("Scenario C: the same candidate now merges into the existing work and gains external_ids without losing its id, RU title or review status", async () => {
    const candidate = anilistCandidate(anilistItem(101, "Legacy anime 101"), "anime", observedC);
    const stats = await persistCandidateBatch(call, [candidate], observedC, { sourceKey: "anilist" });
    expect(stats).toEqual({ created: 0, updated: 1, duplicates: 1, invalid: 0, exact: 1, merged: 1, strong: 0, ambiguous: 0, touches: 1 });

    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(100);
    const merged = await workById(workId(1));
    expect(merged.canonical_key).toBe("anilist:anime:101");
    expect(merged).toMatchObject({
      id: workId(1), media_type: "anime", title_primary: "Legacy anime 101", title_ru: "Работа 101",
      metadata_status: "needs_review", publication_review_status: "pending_review", source_key: "anilist",
    });
    expect(merged.metadata.anilist_id).toBe("101");
    expect(merged.metadata.external_ids).toEqual({ anilist_anime: "101" });
    expect(merged.metadata.usage_scope).toBe("metadata_only");
    expect(merged.metadata.dedup_review).toBeUndefined();
    expect(merged.metadata.conflicts).toBeUndefined();
    metadataAfterMerge = JSON.stringify(merged.metadata);

    const observations = await rows("select source_key, source_item_key, entity_id from discovery.observations where source_key = 'anilist' order by id");
    expect(observations).toHaveLength(1);
    expect(observations[0]).toEqual({ source_key: "anilist", source_item_key: "101", entity_id: workId(1) });
    // The workbook still has no child rows in the other discovery tables.
    expect((await rows("select count(*)::int as n from discovery.observations"))[0].n).toBe(1);
  });

  it("Scenario D: re-running the same candidate is an exact idempotent merge (no new work, no new observation, no metadata change)", async () => {
    const candidate = anilistCandidate(anilistItem(101, "Legacy anime 101"), "anime", observedC);
    const stats = await persistCandidateBatch(call, [candidate], observedC, { sourceKey: "anilist" });
    expect(stats).toEqual({ created: 0, updated: 0, duplicates: 1, invalid: 0, exact: 1, merged: 0, strong: 0, ambiguous: 0, touches: 1 });
    const merged = await workById(workId(1));
    expect(JSON.stringify(merged.metadata)).toBe(metadataAfterMerge);
    expect(merged.canonical_key).toBe("anilist:anime:101");
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(100);
    expect((await rows("select count(*)::int as n from discovery.observations where source_key = 'anilist'"))[0].n).toBe(1);
  });

  it("Scenario E: the same numeric id in another family is a separate work (anime 101 vs manga 101 never collide)", async () => {
    const mangaItem = anilistItem(101, "Legacy manga 101", { format: "MANGA", siteUrl: "https://anilist.co/manga/101" });
    const candidate = anilistCandidate(mangaItem, "manga", observedE);
    expect(candidate.canonicalKey).toBe("anilist:manga:101");
    const stats = await persistCandidateBatch(call, [candidate], observedE, { sourceKey: "anilist" });
    expect(stats).toEqual({ created: 1, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0 });

    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(101);
    const created = (await rows("select * from discovery.works where canonical_key = $1", ["anilist:manga:101"]))[0];
    expect(created).toMatchObject({ media_type: "manga", title_primary: "Legacy manga 101" });
    expect(created.id).not.toBe(workId(1));
    // The anime work is untouched.
    const animeWork = await workById(workId(1));
    expect(animeWork.canonical_key).toBe("anilist:anime:101");
    expect(JSON.stringify(animeWork.metadata)).toBe(metadataAfterMerge);

    await removeWorkByKey("anilist:manga:101");
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(100);
  });

  it("Scenario F: same title with a different AniList id never merges: a separate work with dedup_review is created", async () => {
    // Radar compares a candidate only against key-matched, identity-attributed or
    // in-batch works. Pairing the known candidate 101 (exact match on work 1) with
    // id 9001 in one batch puts work 1 into the in-run pool, so the title-only
    // lookalike is actually evaluated against it.
    const known = anilistCandidate(anilistItem(101, "Legacy anime 101"), "anime", observedC);
    const lookalike = anilistCandidate(anilistItem(9001, "Legacy anime 101", { siteUrl: "https://anilist.co/anime/9001" }), "anime", observedF);
    expect(lookalike.canonicalKey).toBe("anilist:anime:9001");
    const stats = await persistCandidateBatch(call, [known, lookalike], observedF, { sourceKey: "anilist" });
    // Strong (title + identical format) is still never merged automatically.
    expect(stats).toEqual({
      created: 1, updated: 0, duplicates: 1, invalid: 0, exact: 1, merged: 0,
      strong: 1, ambiguous: 0, touches: 1,
    });

    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(101);
    const created = (await rows("select * from discovery.works where canonical_key = $1", ["anilist:anime:9001"]))[0];
    expect(created.canonical_key).toBe("anilist:anime:9001");
    expect(created.media_type).toBe("anime");
    expect(created.metadata.dedup_review).toMatchObject({
      decision: "strong", reason: "title_plus_corroboration",
      matched_work_id: workId(1), matched_canonical_key: "anilist:anime:101", matched_work_in_batch: false,
    });
    expect(created.metadata.dedup_review.signals).toMatchObject({ title: true, media_family: "anime", format: ["tv", "tv"] });
    const animeWork = await workById(workId(1));
    expect(animeWork.canonical_key).toBe("anilist:anime:101");
    expect(JSON.stringify(animeWork.metadata)).toBe(metadataAfterMerge);
    expect(animeWork.metadata.dedup_review).toBeUndefined();
    // The known candidate still owns its original observation; the new work has its own row.
    const observationRows = await rows("select source_item_key, entity_id from discovery.observations where source_key = 'anilist' order by source_item_key");
    expect(observationRows.map((row) => row.source_item_key)).toEqual(["101", "9001"]);
    expect(observationRows[1].entity_id).toBe(created.id);

    await removeWorkByKey("anilist:anime:9001");
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(100);
    expect((await rows("select count(*)::int as n from discovery.observations where source_key = 'anilist'"))[0].n).toBe(1);
  });

  it("Scenario G: after rollback the legacy key returns and the duplicate problem comes back", async () => {
    const rolled = await rollback([rpcItem(1)]);
    expect(rolled).toEqual([{ work_id: workId(1), state: "ROLLBACK_READY", previous_key: "anilist:anime:101", current_key: "anilist:101" }]);
    expect((await workById(workId(1))).canonical_key).toBe("anilist:101");

    const candidate = anilistCandidate(anilistItem(101, "Legacy anime 101"), "anime", observedG);
    const stats = await persistCandidateBatch(call, [candidate], observedG, { sourceKey: "anilist" });
    expect(stats).toEqual({ created: 1, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0 });
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(101);
    expect((await workById(workId(1))).canonical_key).toBe("anilist:101");
    expect((await workById(workId(1))).metadata.dedup_review).toBeUndefined();

    await removeWorkByKey("anilist:anime:101");
    const restored51 = await rollback([rpcItem(51)]);
    expect(restored51[0].state).toBe("ROLLBACK_READY");
    expect((await rows("select count(*)::int as n from discovery.works"))[0].n).toBe(100);
    expect((await rows("select count(*)::int as n from discovery.works where canonical_key ~ '^anilist:[0-9]+$'"))[0].n).toBe(100);
  });
});
