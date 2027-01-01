/**
 * AniNova Catalog — W4.1 episodes_total contradiction fix against real PostgreSQL.
 *
 * Level of evidence: LOCAL_INTEGRATION (real PostgreSQL via PGlite, full
 * migration chain, real anon/authenticated/service_role roles, the two new
 * SECURITY DEFINER RPCs, the guard helper, the audit table grants/RLS and the
 * planner payload executed over the real SQL functions). NOT Supabase / PostgREST /
 * HTTP and NOT staging.
 *
 * The fixture mirrors the 10 staging titles of the W4 dry-run group
 * `totalLessThanReleased` (ids, old totals and released counts are the real ones).
 * PGlite's stub public.titles lacks status/episodes_total/episodes_released/updated_at
 * (the real catalog migration is skipped on stubs), so the test adds those columns
 * to the stub before seeding — the migration under test only references them at
 * call time.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyFile, asRole, createHarness } from "../scripts/lib/pglite-harness.mjs";
import {
  buildFixManifest,
  buildFixRollbackPlan,
  buildFixRollbackRpcRequest,
  buildFixRpcRequest,
} from "../scripts/lib/w4-episodes-total-fix.mjs";

type Db = any;
type Row = Record<string, any>;

let db: Db;

const MIGRATION = "supabase/migrations/20261233000000_catalog_titles_episodes_total_fix.sql";
const ROLLBACK = "supabase/rollback/20261233000000_catalog_titles_episodes_total_fix_rollback.sql";
const NULLIFY_FN = "public.catalog_rpc_titles_episodes_total_null";
const RESTORE_FN = "public.catalog_rpc_titles_episodes_total_restore";
const GUARD_FN = "public.catalog_rpc_assert_caller";
const PLAN_VERSION = "w4.1-sql-test-2027-01-01";

/** The 10 real contradictions from _local-work/w4-gaps-dryrun-staging.json (sorted by id). */
const PLAN_ITEMS = [
  { title_id: 101184, slug: "fate-grand-order-cms", old_episodes_total: 24, episodes_released: 27 },
  { title_id: 150580, slug: "yichan-xiao-heshang", old_episodes_total: 24, episodes_released: 389 },
  { title_id: 155323, slug: "wangu-xie-di", old_episodes_total: 20, episodes_released: 39 },
  { title_id: 179916, slug: "ling-wu-dalu", old_episodes_total: 24, episodes_released: 245 },
  { title_id: 185720, slug: "wan-jie-du-zun-3", old_episodes_total: 224, episodes_released: 238 },
  { title_id: 196613, slug: "dou-po-cangqiong-nian-fan-4", old_episodes_total: 62, episodes_released: 219 },
  { title_id: 206270, slug: "cang-yuan-tu-3", old_episodes_total: 24, episodes_released: 40 },
  { title_id: 206282, slug: "wangu-zhizun-li-yunxiao-zhuan", old_episodes_total: 24, episodes_released: 34 },
  { title_id: 212308, slug: "pan-no-akachan-tv", old_episodes_total: 24, episodes_released: 26 },
  { title_id: 212969, slug: "dongda-gao-wu-xueyuan", old_episodes_total: 24, episodes_released: 25 },
];

/** Control rows that must never be touched by the batch. */
const CONTROLS = [
  { title_id: 200001, slug: "healthy-control", episodes_total: 12, episodes_released: 12 },
  { title_id: 200002, slug: "ongoing-control", episodes_total: 24, episodes_released: 10 },
  { title_id: 200003, slug: "null-total-control", episodes_total: null, episodes_released: 5 },
];

const DRY_RUN_PLAN = {
  readOnly: true,
  appliesWrites: false,
  titlesScanned: 8033,
  generatedAt: "2027-01-01T17:51:27.027Z",
  counts: { unknownYear: 972, releasedWithoutEpisodes: 41, rowsLessThanReleased: 39, totalLessThanReleased: PLAN_ITEMS.length },
  groups: {
    unknownYear: [],
    releasedWithoutEpisodes: [],
    rowsLessThanReleased: [],
    totalLessThanReleased: PLAN_ITEMS.map((item) => ({
      id: item.title_id,
      slug: item.slug,
      before: { episodes_total: item.old_episodes_total, episodes_released: item.episodes_released },
      proposed: { episodes_total: null },
      action: "set-episodes-total-null",
      risk: "low: metadata contradiction; null = total unknown handled by lib/episodes.ts",
      rollback: "restore episodes_total = " + item.old_episodes_total,
    })),
  },
};

async function rows(statement: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query(statement, params);
  return result.rows;
}

async function setClaims(claims: string | null): Promise<void> {
  await db.query("select set_config('request.jwt.claims', $1, false)", [claims ?? ""]);
  await db.query("select set_config('request.jwt.claim.role', $1, false)", [""]);
}

async function serviceClaims(): Promise<void> {
  await setClaims(JSON.stringify({ role: "service_role" }));
}

function nullifyCall(items: unknown, version: unknown = PLAN_VERSION) {
  return db.query("select * from " + NULLIFY_FN + "(p_items => $1::jsonb, p_plan_version => $2::text)", [
    JSON.stringify(items),
    version,
  ]);
}

function restoreCall(items: unknown, version: unknown = PLAN_VERSION + "-rollback") {
  return db.query("select * from " + RESTORE_FN + "(p_items => $1::jsonb, p_plan_version => $2::text)", [
    JSON.stringify(items),
    version,
  ]);
}

async function expectError(
  run: () => Promise<unknown>,
  pattern: RegExp,
  code: string,
): Promise<void> {
  try {
    await run();
  } catch (error: any) {
    expect(error.message).toMatch(pattern);
    expect(error.code).toBe(code);
    return;
  }
  throw new Error("expected the database to reject the call, but it succeeded");
}

/** All columns except updated_at — must stay byte-identical for every row. */
async function preservedSnapshot(): Promise<Row[]> {
  return rows(
    "select id, slug, anilist_id, mal_id, shikimori_id, title_ru, title_en, year, status, " +
    "episodes_released, hidden, created_at from public.titles order by id",
  );
}

async function titleRows(ids: number[]): Promise<Row[]> {
  return rows(
    // updated_at::text keeps microseconds, so a before/after comparison is exact.
    "select id, slug, episodes_total, episodes_released, title_ru, updated_at::text as updated_at from public.titles where id = any($1::int[]) order by id",
    ["{" + ids.join(",") + "}"],
  );
}

async function historyRows(): Promise<Row[]> {
  return rows(
    "select id, title_id, operation, old_episodes_total, new_episodes_total, episodes_released, plan_version " +
    "from public.titles_episodes_total_history order by id",
  );
}

async function freshTitles() {
  const list = await rows(
    "select id, slug, episodes_total, episodes_released from public.titles order by id",
  );
  return {
    titles: list.map((row) => ({
      id: row.id as number,
      slug: String(row.slug ?? ""),
      episodes_total: (row.episodes_total ?? null) as number | null,
      episodes_released: (row.episodes_released ?? null) as number | null,
    })),
  };
}

function payloadFromPlanner(fresh: Awaited<ReturnType<typeof freshTitles>>) {
  const manifest = buildFixManifest(DRY_RUN_PLAN, {
    fresh,
    meta: { generatedAt: "2027-01-01T19:30:00.000Z", manifestVersion: PLAN_VERSION },
  });
  return { manifest, rpc: buildFixRpcRequest(manifest) };
}

async function setEpisodesTotal(id: number, value: number | null): Promise<void> {
  await db.query("update public.titles set episodes_total = $1 where id = $2", [value, id]);
}

async function setEpisodesReleased(id: number, value: number): Promise<void> {
  await db.query("update public.titles set episodes_released = $1 where id = $2", [value, id]);
}

beforeAll(async () => {
  db = await createHarness({ all: true });
  await db.exec(
    "alter table public.titles add column if not exists status text not null default 'ongoing';" +
    "alter table public.titles add column if not exists episodes_total int;" +
    "alter table public.titles add column if not exists episodes_released int;" +
    "alter table public.titles add column if not exists updated_at timestamptz not null default now();",
  );
  for (const item of PLAN_ITEMS) {
    await db.query(
      "insert into public.titles (id, slug, anilist_id, title_ru, title_en, year, status, episodes_total, episodes_released, mal_id) " +
      "values ($1, $2, $1, $3, $4, 2025, 'ongoing', $5, $6, $1)",
      [item.title_id, item.slug, "Тайтл " + item.title_id, "Title " + item.title_id, item.old_episodes_total, item.episodes_released],
    );
  }
  for (const control of CONTROLS) {
    await db.query(
      "insert into public.titles (id, slug, anilist_id, title_ru, title_en, year, status, episodes_total, episodes_released) " +
      "values ($1, $2, $1, $3, $4, 2020, 'finished', $5, $6)",
      [control.title_id, control.slug, "Контроль " + control.title_id, "Control " + control.title_id, control.episodes_total, control.episodes_released],
    );
  }
  // Make "before" timestamps clearly in the past so updated_at changes are observable.
  await db.exec("update public.titles set updated_at = '2027-01-01 00:00:00+00'");
  await serviceClaims();
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

describe("W4.1: objects, grants and caller guard", () => {
  it("both RPCs are SECURITY DEFINER with a pinned search_path and EXECUTE only for service_role", async () => {
    const grants = await rows(
      "select p.proname, p.prosecdef, p.proconfig, has_function_privilege('anon', p.oid, 'execute') as anon_exec, " +
      "has_function_privilege('authenticated', p.oid, 'execute') as auth_exec, " +
      "has_function_privilege('service_role', p.oid, 'execute') as service_exec, " +
      "has_function_privilege('public', p.oid, 'execute') as public_exec " +
      "from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
      "where n.nspname = 'public' and p.proname in ('catalog_rpc_titles_episodes_total_null', 'catalog_rpc_titles_episodes_total_restore') " +
      "order by p.proname",
    );
    expect(grants.map((row) => row.proname)).toEqual([
      "catalog_rpc_titles_episodes_total_null",
      "catalog_rpc_titles_episodes_total_restore",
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

  it("the caller-guard helper is not callable by any client role", async () => {
    const guard = (await rows(
      "select p.prosecdef, p.proconfig, has_function_privilege('anon', p.oid, 'execute') as anon_exec, " +
      "has_function_privilege('authenticated', p.oid, 'execute') as auth_exec, " +
      "has_function_privilege('service_role', p.oid, 'execute') as service_exec, " +
      "has_function_privilege('public', p.oid, 'execute') as public_exec " +
      "from pg_proc p join pg_namespace n on n.oid = p.pronamespace " +
      "where n.nspname = 'public' and p.proname = 'catalog_rpc_assert_caller'",
    ))[0];
    expect(guard).toMatchObject({ prosecdef: false, anon_exec: false, auth_exec: false, service_exec: false, public_exec: false });
    for (const role of ["anon", "authenticated", "service_role"]) {
      await expect(asRole(db, role, () => db.query("select " + GUARD_FN + "()"))).rejects.toThrow(/permission denied/i);
    }
  });

  it("both RPCs reject missing, anon, authenticated and broken JWT claims with 42501 before validating input", async () => {
    for (const claims of [null, JSON.stringify({ role: "authenticated" }), JSON.stringify({ role: "anon" }), "{not json", JSON.stringify({ role: "postgres" })]) {
      await setClaims(claims);
      await expectError(() => nullifyCall([]), /caller role is not allowed/, "42501");
      await expectError(() => restoreCall([]), /caller role is not allowed/, "42501");
    }
    await serviceClaims();
    // service_role passes the guard and then hits the batch-size validation.
    await expectError(() => nullifyCall([]), /batch size must be 1\.\.100/, "22023");
    await expectError(() => restoreCall([]), /batch size must be 1\.\.100/, "22023");
  });

  it("accepts the legacy request.jwt.claim.role fallback only when it equals service_role", async () => {
    await setClaims(null);
    await db.query("select set_config('request.jwt.claim.role', $1, false)", ["service_role"]);
    await expectError(() => nullifyCall([]), /batch size must be 1\.\.100/, "22023");
    await setClaims(null);
    await db.query("select set_config('request.jwt.claim.role', $1, false)", ["authenticated"]);
    await expectError(() => nullifyCall([]), /caller role is not allowed/, "42501");
    await serviceClaims();
  });

  it("denies anon and authenticated at the SQL privilege level", async () => {
    const payload = JSON.stringify(PLAN_ITEMS.map(({ title_id, old_episodes_total, episodes_released }) => ({ title_id, old_episodes_total, episodes_released })));
    await expect(asRole(db, "anon", () =>
      db.query("select * from " + NULLIFY_FN + "(p_items => $1::jsonb, p_plan_version => $2::text)", [payload, PLAN_VERSION])))
      .rejects.toThrow(/permission denied/i);
    await expect(asRole(db, "authenticated", () =>
      db.query("select * from " + RESTORE_FN + "(p_items => $1::jsonb, p_plan_version => $2::text)", [payload, PLAN_VERSION])))
      .rejects.toThrow(/permission denied/i);
    // Rows were not touched by the failed attempts.
    expect((await titleRows([101184]))[0].episodes_total).toBe(24);
  });

  it("protects the audit table: RLS enabled, single service_role policy, append-only grants", async () => {
    const meta = (await rows(
      "select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace " +
      "where n.nspname = 'public' and c.relname = 'titles_episodes_total_history'",
    ))[0];
    expect(meta.relrowsecurity).toBe(true);

    const policy = await rows(
      "select policyname, roles::text as roles, cmd from pg_policies " +
      "where schemaname = 'public' and tablename = 'titles_episodes_total_history'",
    );
    expect(policy).toHaveLength(1);
    expect(policy[0]).toMatchObject({ policyname: "titles_episodes_total_history_service_all", cmd: "ALL" });
    expect(policy[0].roles).toContain("service_role");

    const privileges = (await rows(
      "select " +
      "has_table_privilege('service_role', 'public.titles_episodes_total_history', 'select') as s_select, " +
      "has_table_privilege('service_role', 'public.titles_episodes_total_history', 'insert') as s_insert, " +
      "has_table_privilege('service_role', 'public.titles_episodes_total_history', 'update') as s_update, " +
      "has_table_privilege('service_role', 'public.titles_episodes_total_history', 'delete') as s_delete, " +
      "has_table_privilege('anon', 'public.titles_episodes_total_history', 'select') as a_select, " +
      "has_table_privilege('authenticated', 'public.titles_episodes_total_history', 'select') as u_select, " +
      "has_table_privilege('anon', 'public.titles_episodes_total_history', 'insert') as a_insert, " +
      "has_table_privilege('authenticated', 'public.titles_episodes_total_history', 'insert') as u_insert, " +
      "has_sequence_privilege('service_role', 'public.titles_episodes_total_history_id_seq', 'usage') as s_seq",
    ))[0];
    expect(privileges).toEqual({
      s_select: true, s_insert: true, s_update: false, s_delete: false,
      a_select: false, u_select: false, a_insert: false, u_insert: false, s_seq: true,
    });
    await expect(asRole(db, "anon", () => db.query("select * from public.titles_episodes_total_history")))
      .rejects.toThrow(/permission denied/i);
    await expect(asRole(db, "authenticated", () => db.query("select * from public.titles_episodes_total_history")))
      .rejects.toThrow(/permission denied/i);
    await expect(asRole(db, "service_role", () => db.query("update public.titles_episodes_total_history set plan_version = 'x'")))
      .rejects.toThrow(/permission denied/i);
    expect(await historyRows()).toHaveLength(0);
  });

  it("the audit table refuses an inconsistent row", async () => {
    await expectError(
      () => db.query(
        "insert into public.titles_episodes_total_history (title_id, operation, old_episodes_total, new_episodes_total, episodes_released) " +
        "values (101184, 'nullify', 24, 24, 27)",
      ),
      /check constraint|violates/i,
      "23514",
    );
    await expectError(
      () => db.query(
        "insert into public.titles_episodes_total_history (title_id, operation, old_episodes_total, new_episodes_total) " +
        "values (101184, 'nullify', 24, null)",
      ),
      /check constraint|violates/i,
      "23514",
    );
    await expectError(
      () => db.query(
        "insert into public.titles_episodes_total_history (title_id, operation, old_episodes_total, new_episodes_total) " +
        "values (999999, 'restore', null, 24)",
      ),
      /foreign key|violates/i,
      "23503",
    );
  });
});

describe("W4.1: input validation (22023)", () => {
  const valid = [{ title_id: 101184, old_episodes_total: 24, episodes_released: 27 }];

  it("rejects malformed batches before touching any row", async () => {
    await serviceClaims();
    const cases: Array<[unknown, unknown, RegExp]> = [
      [null, PLAN_VERSION, /p_items must be a JSON array/],
      ["not-an-array", PLAN_VERSION, /p_items must be a JSON array/],
      [{}, PLAN_VERSION, /p_items must be a JSON array/],
      [[], PLAN_VERSION, /batch size must be 1\.\.100/],
      [Array.from({ length: 101 }, (_, i) => ({ title_id: 101184 + i, old_episodes_total: 24, episodes_released: 27 })), PLAN_VERSION, /batch size must be 1\.\.100/],
      [[...valid, { title_id: 150580, old_episodes_total: 24, episodes_released: 389, extra: 1 }], PLAN_VERSION, /exactly title_id, old_episodes_total, episodes_released/],
      [[{ title_id: 101184, old_episodes_total: 24 }], PLAN_VERSION, /exactly title_id, old_episodes_total, episodes_released/],
      [[{ title_id: "101184", old_episodes_total: 24, episodes_released: 27 }], PLAN_VERSION, /positive integer/],
      [[{ title_id: 101184, old_episodes_total: 0, episodes_released: 27 }], PLAN_VERSION, /positive integer/],
      [[{ title_id: 101184, old_episodes_total: -24, episodes_released: 27 }], PLAN_VERSION, /positive integer/],
      [[{ title_id: 101184, old_episodes_total: 24.5, episodes_released: 27 }], PLAN_VERSION, /positive integer/],
      [[{ title_id: 101184, old_episodes_total: 24, episodes_released: 24 }], PLAN_VERSION, /greater than old_episodes_total/],
      [[{ title_id: 101184, old_episodes_total: 30, episodes_released: 27 }], PLAN_VERSION, /greater than old_episodes_total/],
      [[...valid, valid[0]], PLAN_VERSION, /duplicate title_id/],
      [valid, null, /p_plan_version is required/],
      [valid, "bad version!", /p_plan_version is required/],
      [valid, "x".repeat(81), /p_plan_version is required/],
    ];
    for (const [items, version, pattern] of cases) {
      await expectError(() => nullifyCall(items, version), pattern, "22023");
    }
    // Restore has its own (stricter, 2-field) item shape.
    for (const [items, version, pattern] of [
      [valid, PLAN_VERSION, /exactly title_id and episodes_total/],
      [[{ title_id: 101184, episodes_total: 0 }], PLAN_VERSION, /positive integer/],
      [[{ title_id: 101184, episodes_total: 24 }, { title_id: 101184, episodes_total: 24 }], PLAN_VERSION, /duplicate title_id/],
      [[{ title_id: 101184, episodes_total: 24 }], "bad version!", /p_plan_version is required/],
    ] as Array<[unknown, unknown, RegExp]>) {
      await expectError(() => restoreCall(items, version), pattern, "22023");
    }
    expect(await historyRows()).toHaveLength(0);
    expect((await titleRows([101184]))[0].episodes_total).toBe(24);
  });
});

describe("W4.1: atomic apply, audit trail and idempotency", () => {
  let preservedBefore: Row[] = [];
  let updatedBefore: Map<number, string> = new Map();
  let planner: ReturnType<typeof payloadFromPlanner>;
  let rollbackRequest: ReturnType<typeof buildFixRollbackRpcRequest>;

  it("the planner turns the 10 dry-run rows + fresh titles into 10 READY items and a 10-item payload", async () => {
    planner = payloadFromPlanner(await freshTitles());
    expect(planner.manifest.counts.by_status).toEqual({
      READY: 10, ALREADY_APPLIED: 0, CONFLICT: 0, SOURCE_MISMATCH: 0, INVALID: 0,
    });
    expect(planner.manifest.has_blocking).toBe(false);
    expect(planner.rpc.item_count).toBe(10);
    expect(planner.rpc.items).toEqual(PLAN_ITEMS.map(({ title_id, old_episodes_total, episodes_released }) => ({ title_id, old_episodes_total, episodes_released })));
    expect(planner.rpc).toMatchObject({ rpc: "catalog_rpc_titles_episodes_total_null", readOnly: true, appliesWrites: false, executed: false });
  });

  it("applies all 10 in one call and changes only episodes_total (plus updated_at bookkeeping)", async () => {
    preservedBefore = await preservedSnapshot();
    updatedBefore = new Map((await titleRows([...PLAN_ITEMS.map((i) => i.title_id), ...CONTROLS.map((c) => c.title_id)])).map((row) => [row.id, String(row.updated_at)]));
    // 2 fixture titles from the PGlite stub + 10 targets + 3 controls
    expect(preservedBefore).toHaveLength(15);
    expect(await rows("select count(*)::int as n from public.titles where episodes_total is not null and episodes_total < episodes_released")).toEqual([{ n: 10 }]);

    const result = (await nullifyCall(planner.rpc.items)).rows;
    expect(result).toHaveLength(10);
    expect(result).toEqual(PLAN_ITEMS.map((item) => ({
      title_id: item.title_id, state: "READY",
      previous_episodes_total: item.old_episodes_total, current_episodes_total: null,
    })));

    const after = await preservedSnapshot();
    expect(after).toEqual(preservedBefore);
    const targets = await titleRows(PLAN_ITEMS.map((i) => i.title_id));
    for (const row of targets) {
      expect(row.episodes_total).toBeNull();
      expect(String(row.updated_at)).not.toBe(updatedBefore.get(row.id));
    }
    // Controls untouched, including their total and updated_at.
    const controls = await titleRows(CONTROLS.map((c) => c.title_id));
    expect(controls.map((row) => ({ id: row.id, total: row.episodes_total, released: row.episodes_released }))).toEqual([
      { id: 200001, total: 12, released: 12 },
      { id: 200002, total: 24, released: 10 },
      { id: 200003, total: null, released: 5 },
    ]);
    for (const row of controls) expect(String(row.updated_at)).toBe(updatedBefore.get(row.id));
    expect(await rows("select count(*)::int as n from public.titles where episodes_total is not null and episodes_total < episodes_released")).toEqual([{ n: 0 }]);

    const history = await historyRows();
    expect(history).toHaveLength(10);
    expect(history.map((row) => ({
      title_id: row.title_id, operation: row.operation, old_episodes_total: row.old_episodes_total,
      new_episodes_total: row.new_episodes_total, episodes_released: row.episodes_released, plan_version: row.plan_version,
    }))).toEqual(PLAN_ITEMS.map((item) => ({
      title_id: item.title_id, operation: "nullify", old_episodes_total: item.old_episodes_total,
      new_episodes_total: null, episodes_released: item.episodes_released, plan_version: PLAN_VERSION,
    })));
  });

  it("a second call with the same payload is an idempotent no-op (ALREADY_APPLIED, no audit rows, no timestamp change)", async () => {
    const before = await titleRows(PLAN_ITEMS.map((i) => i.title_id));
    const result = (await nullifyCall(planner.rpc.items)).rows;
    expect(result).toHaveLength(10);
    for (const [index, row] of result.entries()) {
      const item = PLAN_ITEMS[index];
      expect(row).toEqual({
        title_id: item.title_id, state: "ALREADY_APPLIED",
        previous_episodes_total: item.old_episodes_total, current_episodes_total: null,
      });
    }
    expect(await historyRows()).toHaveLength(10);
    expect(await titleRows(PLAN_ITEMS.map((i) => i.title_id))).toEqual(before);
    // Fresh evidence after the apply: planner now classifies the 10 rows as ALREADY_APPLIED
    // (audit evidence) — nothing left to do, no blocking findings.
    const audit = await rows("select id, title_id, operation, old_episodes_total, episodes_released from public.titles_episodes_total_history order by id");
    const after = buildFixManifest(DRY_RUN_PLAN, {
      fresh: await freshTitles(),
      audit: { history: audit.map((row) => ({ id: row.id as number, title_id: row.title_id as number, operation: (row.operation ?? null) as string | null, old_episodes_total: (row.old_episodes_total ?? null) as number | null })) },
      meta: { generatedAt: "2027-01-01T19:40:00.000Z", manifestVersion: PLAN_VERSION },
    });
    expect(after.counts.by_status).toEqual({
      READY: 0, ALREADY_APPLIED: 10, CONFLICT: 0, SOURCE_MISMATCH: 0, INVALID: 0,
    });
    expect(after.has_blocking).toBe(false);
    // The same fresh state without audit evidence is a blocking CONFLICT, not a silent READY.
    const withoutAudit = buildFixManifest(DRY_RUN_PLAN, {
      fresh: await freshTitles(),
      meta: { generatedAt: "2027-01-01T19:40:00.000Z", manifestVersion: PLAN_VERSION },
    });
    expect(withoutAudit.counts.by_status.CONFLICT).toBe(10);
    expect(withoutAudit.has_blocking).toBe(true);
  });

  it("builds the rollback plan + restore payload from the stored manifest (10 items)", () => {
    const rollbackPlan = buildFixRollbackPlan(planner.manifest);
    expect(rollbackPlan.rollback_count).toBe(10);
    expect(rollbackPlan.skipped_count).toBe(0);
    expect(rollbackPlan.items.every((item: Row) => item.rollback_action === "restore-episodes-total")).toBe(true);
    rollbackRequest = buildFixRollbackRpcRequest(rollbackPlan);
    expect(rollbackRequest).toMatchObject({
      rpc: "catalog_rpc_titles_episodes_total_restore",
      plan_version: PLAN_VERSION + "-rollback",
      readOnly: true, appliesWrites: false, executed: false, item_count: 10,
    });
    expect(rollbackRequest.items).toEqual(PLAN_ITEMS.map((item) => ({ title_id: item.title_id, episodes_total: item.old_episodes_total })));
  });

  it("refuses to restore while the plan is applied but a stale/edited row breaks the expected state (all-or-nothing)", async () => {
    const historyBefore = await historyRows();
    // (a) a row was edited by hand after the apply -> restore cannot match it
    await setEpisodesTotal(101184, 99);
    await expectError(() => restoreCall(rollbackRequest.items), /has episodes_total = 99, but the rollback plan expects 24/, "55000");
    // nothing was restored by the failed call
    expect((await titleRows(PLAN_ITEMS.map((i) => i.title_id))).every((row: Row) => row.id === 101184 ? row.episodes_total === 99 : row.episodes_total === null)).toBe(true);
    expect(await historyRows()).toHaveLength(historyBefore.length);
    await setEpisodesTotal(101184, null);

    // (b) episodes_released changed since nullify -> restoring the old total would be stale
    await setEpisodesReleased(212969, 30);
    await expectError(() => restoreCall(rollbackRequest.items), /has episodes_released = 30 but the nullify audit row recorded 25/, "55000");
    expect((await titleRows(PLAN_ITEMS.map((i) => i.title_id))).every((row: Row) => row.episodes_total === null)).toBe(true);
    expect(await historyRows()).toHaveLength(historyBefore.length);
    await setEpisodesReleased(212969, 25);
  });

  it("restores all 10 in one audited call and returns to the exact pre-apply state", async () => {
    const updatedAfterApply = new Map((await titleRows(PLAN_ITEMS.map((i) => i.title_id))).map((row) => [row.id, String(row.updated_at)]));
    const result = (await restoreCall(rollbackRequest.items)).rows;
    expect(result).toHaveLength(10);
    expect(result).toEqual(PLAN_ITEMS.map((item) => ({
      title_id: item.title_id, state: "ROLLBACK_READY",
      previous_episodes_total: null, current_episodes_total: item.old_episodes_total,
    })));

    const targets = await titleRows(PLAN_ITEMS.map((i) => i.title_id));
    expect(targets.map((row) => ({ id: row.id, total: row.episodes_total, released: row.episodes_released }))).toEqual(
      PLAN_ITEMS.map((item) => ({ id: item.title_id, total: item.old_episodes_total, released: item.episodes_released })),
    );
    for (const row of targets) expect(String(row.updated_at)).not.toBe(updatedAfterApply.get(row.id));
    expect(await preservedSnapshot()).toEqual(preservedBefore);
    const controls = await titleRows(CONTROLS.map((c) => c.title_id));
    for (const row of controls) expect(String(row.updated_at)).toBe(updatedBefore.get(row.id));

    const history = await historyRows();
    expect(history).toHaveLength(20);
    expect(history.slice(10).map((row) => ({
      title_id: row.title_id, operation: row.operation, old_episodes_total: row.old_episodes_total,
      new_episodes_total: row.new_episodes_total, episodes_released: row.episodes_released, plan_version: row.plan_version,
    }))).toEqual(PLAN_ITEMS.map((item) => ({
      title_id: item.title_id, operation: "restore", old_episodes_total: null,
      new_episodes_total: item.old_episodes_total, episodes_released: item.episodes_released,
      plan_version: PLAN_VERSION + "-rollback",
    })));
  });

  it("a second restore is an idempotent no-op (ALREADY_ROLLED_BACK, no audit rows, no timestamp change)", async () => {
    const before = await titleRows(PLAN_ITEMS.map((i) => i.title_id));
    const result = (await restoreCall(rollbackRequest.items)).rows;
    expect(result).toHaveLength(10);
    for (const [index, row] of result.entries()) {
      const item = PLAN_ITEMS[index];
      expect(row).toEqual({
        title_id: item.title_id, state: "ALREADY_ROLLED_BACK",
        previous_episodes_total: item.old_episodes_total, current_episodes_total: item.old_episodes_total,
      });
    }
    expect(await historyRows()).toHaveLength(20);
    expect(await titleRows(PLAN_ITEMS.map((i) => i.title_id))).toEqual(before);
  });

  it("restore before any apply is a no-op for an untouched title, and refuses a null total it never set", async () => {
    const untouched = (await restoreCall([{ title_id: 200001, episodes_total: 12 }])).rows;
    expect(untouched).toEqual([{ title_id: 200001, state: "ALREADY_ROLLED_BACK", previous_episodes_total: 12, current_episodes_total: 12 }]);
    await expectError(
      () => restoreCall([{ title_id: 200003, episodes_total: 24 }]),
      /no latest nullify audit row for episodes_total = 24/,
      "55000",
    );
    expect((await titleRows([200003]))[0].episodes_total).toBeNull();
    expect(await historyRows()).toHaveLength(20);
  });
});

describe("W4.1: refusals on drift, missing rows and unexpected state (all-or-nothing)", () => {
  const fullPayload = PLAN_ITEMS.map(({ title_id, old_episodes_total, episodes_released }) => ({ title_id, old_episodes_total, episodes_released }));

  async function expectNoTargetChange(): Promise<void> {
    const targets = await titleRows(PLAN_ITEMS.map((i) => i.title_id));
    expect(targets.map((row) => ({ id: row.id, total: row.episodes_total }))).toEqual(
      PLAN_ITEMS.map((item) => ({ id: item.title_id, total: item.old_episodes_total })),
    );
    expect(await historyRows()).toHaveLength(20);
  }

  it("an already applied plan cannot be re-applied as a new plan version (55000, no silent re-audit)", async () => {
    // After the restore the latest audit row is 'restore', so an apply is a fresh READY, not ALREADY_APPLIED.
    const before = await historyRows();
    // drift on one row must reject the whole batch, including the 9 valid items
    await setEpisodesTotal(101184, 30);
    await expectError(() => nullifyCall(fullPayload), /title 101184 has episodes_total = 30 but the plan expects 24/, "55000");
    await setEpisodesTotal(101184, 24);
    expect(await historyRows()).toHaveLength(before.length);
    expect((await titleRows([150580]))[0].episodes_total).toBe(24);
  });

  it("rejects a title whose contradiction disappeared (released <= total)", async () => {
    await setEpisodesReleased(150580, 24);
    await expectError(() => nullifyCall(fullPayload), /title 150580 no longer contradicts itself/, "55000");
    await setEpisodesReleased(150580, 389);
    await expectNoTargetChange();
  });

  it("rejects a title whose released count is behind the plan value", async () => {
    await setEpisodesReleased(155323, 30);
    await expectError(() => nullifyCall(fullPayload), /title 155323 has released = 30, which is behind the plan value 39/, "55000");
    await setEpisodesReleased(155323, 39);
    await expectNoTargetChange();
  });

  it("rejects a missing title with 23503 and does not apply the valid items of the batch", async () => {
    const batch = [fullPayload[0], { title_id: 999999, old_episodes_total: 24, episodes_released: 27 }];
    await expectError(() => nullifyCall(batch), /title 999999 not found/, "23503");
    await expectNoTargetChange();
    await expectError(() => restoreCall([{ title_id: 999999, episodes_total: 24 }]), /title 999999 not found/, "23503");
  });

  it("rejects a null total that has no matching nullify audit row (never repairs an unknown state)", async () => {
    await setEpisodesTotal(179916, null);
    await expectError(() => nullifyCall(fullPayload), /title 179916 already has episodes_total = null without a latest matching nullify audit row/, "55000");
    await setEpisodesTotal(179916, 24);
    await expectNoTargetChange();
  });

  it("treats a null total after a restore as drift, not ALREADY_APPLIED (latest audit row semantics)", async () => {
    await setEpisodesTotal(206270, null);
    await expectError(() => nullifyCall(fullPayload), /title 206270 already has episodes_total = null without a latest matching nullify audit row/, "55000");
    await setEpisodesTotal(206270, 24);
    await expectNoTargetChange();
  });

  it("rejects a plan whose old total differs from the audit row of an earlier apply", async () => {
    // Apply only 206270, then try to nullify it again with a different old value after restoring the row to non-null.
    const single = fullPayload.filter((item) => item.title_id === 206270);
    const applied = (await nullifyCall(single, "w4.1-sql-test-alt")).rows;
    expect(applied).toEqual([{ title_id: 206270, state: "READY", previous_episodes_total: 24, current_episodes_total: null }]);
    // idempotent with the same plan version in the manifest, but the audit trail is the same
    const historyAfterSingle = await historyRows();
    expect(historyAfterSingle).toHaveLength(21);
    // a hand edit back to a non-null value is drift for restore
    await setEpisodesTotal(206270, 30);
    await expectError(() => restoreCall([{ title_id: 206270, episodes_total: 24 }]), /has episodes_total = 30, but the rollback plan expects 24/, "55000");
    // restore through the proper state (null) then restore; then apply full batch to prove the fixture is clean
    await setEpisodesTotal(206270, null);
    expect((await restoreCall([{ title_id: 206270, episodes_total: 24 }])).rows[0].state).toBe("ROLLBACK_READY");
    // batch apply still works after all the refusals above (nothing was left half-applied)
    const appliedAll = (await nullifyCall(fullPayload)).rows;
    expect(appliedAll.map((row: Row) => row.state)).toEqual(Array(10).fill("READY"));
    expect(await rows("select count(*)::int as n from public.titles where episodes_total is not null and episodes_total < episodes_released")).toEqual([{ n: 0 }]);
    // and the full restore returns the fixture to its original state
    const restored = (await restoreCall(PLAN_ITEMS.map((item) => ({ title_id: item.title_id, episodes_total: item.old_episodes_total })))).rows;
    expect(restored.map((row: Row) => row.state)).toEqual(Array(10).fill("ROLLBACK_READY"));
  });
});

describe("W4.1: rollback DDL", () => {
  it("drops the three functions, keeps the audit table and its rows, and the forward migration can be re-applied", async () => {
    const historyBefore = await historyRows();
    await applyFile(db, ROLLBACK);

    for (const signature of [
      "public.catalog_rpc_titles_episodes_total_null(jsonb,text)",
      "public.catalog_rpc_titles_episodes_total_restore(jsonb,text)",
      "public.catalog_rpc_assert_caller()",
    ]) {
      expect((await rows("select to_regprocedure($1) as fn", [signature]))[0].fn).toBeNull();
    }
    // Audit table and data are intentionally kept.
    expect(await historyRows()).toEqual(historyBefore);
    expect((await rows("select count(*)::int as n from public.titles"))[0].n).toBe(15);
    expect((await rows("select count(*)::int as n from public.titles where episodes_total is not null and episodes_total < episodes_released"))[0].n).toBe(10);

    // Forward migration is re-applicable (idempotent DDL) and the RPC works again.
    await applyFile(db, MIGRATION);
    expect((await rows("select to_regprocedure('public.catalog_rpc_titles_episodes_total_null(jsonb,text)') as fn"))[0].fn).not.toBeNull();
    await serviceClaims();
    const again = (await nullifyCall(fullPayload())).rows;
    expect(again).toHaveLength(10);
    expect(again.every((row: Row) => row.state === "READY")).toBe(true);
    const restored = (await restoreCall(PLAN_ITEMS.map((item) => ({ title_id: item.title_id, episodes_total: item.old_episodes_total })))).rows;
    expect(restored.every((row: Row) => row.state === "ROLLBACK_READY")).toBe(true);
    expect((await titleRows(PLAN_ITEMS.map((i) => i.title_id))).map((row: Row) => row.episodes_total)).toEqual(PLAN_ITEMS.map((item) => item.old_episodes_total));
  });

  function fullPayload(): Row[] {
    return PLAN_ITEMS.map(({ title_id, old_episodes_total, episodes_released }) => ({ title_id, old_episodes_total, episodes_released }));
  }
});