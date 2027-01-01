/**
 * AniNova Catalog — W4.1 episodes_total contradiction fix: planner + CLI.
 *
 * Level of evidence: LOCAL_UNIT (pure planner functions + the read-only CLI run
 * through a child process). No database, no network, no Supabase, no staging.
 * The dry-run fixture mirrors the 10 real `totalLessThanReleased` rows of
 * _local-work/w4-gaps-dryrun-staging.json.
 */
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FIX_BOOKKEEPING_SCOPE,
  FIX_PLANNER_VERSION,
  FIX_ROLLBACK_RPC,
  FIX_RPC,
  FIX_STATUSES,
  FIX_UPDATE_SCOPE,
  buildFixManifest,
  buildFixRollbackPlan,
  buildFixRollbackRpcRequest,
  buildFixRpcRequest,
  canonicalJson,
  normalizeAuditLatest,
  normalizeFreshTitles,
  normalizePlanRows,
  sha256Hex,
  sourceSnapshotHash,
  toPositiveInt,
  validateDryRunPlan,
  verifyFixManifest,
} from "../scripts/lib/w4-episodes-total-fix.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "scripts", "w4-episodes-total-fix-cli.mjs");
const META = {
  generatedAt: "2027-01-01T18:00:00.000Z",
  branch: "integration/aninova-full-stack-2026-12",
  commit: "0123456789abcdef0123456789abcdef01234567",
  manifestVersion: "w4.1-test-2027-01-01",
};

type Row = Record<string, any>;

/** The 10 real contradictions (ids, totals, released counts) from the staging dry-run. */
const TARGETS = [
  { id: 101184, slug: "fate-grand-order-cms", episodes_total: 24, episodes_released: 27 },
  { id: 150580, slug: "yichan-xiao-heshang", episodes_total: 24, episodes_released: 389 },
  { id: 155323, slug: "wangu-xie-di", episodes_total: 20, episodes_released: 39 },
  { id: 179916, slug: "ling-wu-dalu", episodes_total: 24, episodes_released: 245 },
  { id: 185720, slug: "wan-jie-du-zun-3", episodes_total: 224, episodes_released: 238 },
  { id: 196613, slug: "dou-po-cangqiong-nian-fan-4", episodes_total: 62, episodes_released: 219 },
  { id: 206270, slug: "cang-yuan-tu-3", episodes_total: 24, episodes_released: 40 },
  { id: 206282, slug: "wangu-zhizun-li-yunxiao-zhuan", episodes_total: 24, episodes_released: 34 },
  { id: 212308, slug: "pan-no-akachan-tv", episodes_total: 24, episodes_released: 26 },
  { id: 212969, slug: "dongda-gao-wu-xueyuan", episodes_total: 24, episodes_released: 25 },
];

function planRow(target: { id: number; slug: string; episodes_total: number; episodes_released: number }): Row {
  return {
    id: target.id,
    slug: target.slug,
    before: { episodes_total: target.episodes_total, episodes_released: target.episodes_released },
    proposed: { episodes_total: null },
    action: "set-episodes-total-null",
    risk: "low: metadata contradiction; null = total unknown handled by lib/episodes.ts",
    rollback: "restore episodes_total = " + target.episodes_total,
  };
}

function buildPlan(rows: Row[] = TARGETS.map(planRow), overrides: Row = {}): Row {
  return {
    readOnly: true,
    appliesWrites: false,
    titlesScanned: 8033,
    generatedAt: "2027-01-01T17:51:27.027Z",
    counts: {
      unknownYear: 972,
      releasedWithoutEpisodes: 41,
      rowsLessThanReleased: 39,
      totalLessThanReleased: rows.length,
    },
    groups: {
      unknownYear: [],
      releasedWithoutEpisodes: [],
      rowsLessThanReleased: [],
      totalLessThanReleased: rows,
    },
    ...overrides,
  };
}

function freshFromTargets(rows: Row[] = TARGETS): { titles: Row[] } {
  return {
    titles: rows.map((target) => ({
      id: target.id,
      slug: target.slug,
      episodes_total: target.episodes_total,
      episodes_released: target.episodes_released,
    })),
  };
}

describe("W4.1 planner: primitives", () => {
  it("toPositiveInt accepts only positive safe integers (number or digit string)", () => {
    expect(toPositiveInt(24)).toBe(24);
    expect(toPositiveInt("24")).toBe(24);
    expect(toPositiveInt("389")).toBe(389);
    for (const bad of [null, undefined, 0, -1, -24, 1.5, "0", "024", "-1", "24.5", "", " 24", true, {}, []]) {
      expect(toPositiveInt(bad as any), String(bad)).toBeNull();
    }
    expect(toPositiveInt(Number.MAX_SAFE_INTEGER + 2)).toBeNull();
  });

  it("canonicalJson is key-order independent and sha256Hex is stable", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] })).toBe('{"a":[2,{"c":3,"d":4}],"b":1}');
    expect(canonicalJson({ a: [2, { c: 3, d: 4 }], b: 1 })).toBe(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }));
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson("text")).toBe('"text"');
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("normalizePlanRows flattens the group, coerces numbers and sorts by title_id", () => {
    const reversed = [...TARGETS].reverse().map(planRow);
    const rows = normalizePlanRows(buildPlan(reversed));
    expect(rows.map((row: Row) => row.title_id)).toEqual(TARGETS.map((t) => t.id));
    expect(rows[0]).toEqual({
      title_id: 101184, slug: "fate-grand-order-cms", old_episodes_total: 24, episodes_released: 27,
    });
    // Plan files store numbers; string digits must normalize too.
    const stringified = buildPlan([{ ...planRow(TARGETS[0]), before: { episodes_total: "24", episodes_released: "27" } }]);
    expect(normalizePlanRows(stringified)[0]).toMatchObject({ old_episodes_total: 24, episodes_released: 27 });
    expect(() => normalizePlanRows({ groups: {} })).toThrow(/totalLessThanReleased must be an array/);
  });

  it("normalizeFreshTitles accepts both shapes and skips rows without a usable id", () => {
    const fromObject = normalizeFreshTitles({
      titles: [
        { id: 101184, slug: "a", episodes_total: 24, episodes_released: 27 },
        { id: "150580", episodes_total: "24", episodes_released: 389 },
        { id: 0, episodes_total: 1, episodes_released: 2 },
        { id: null, episodes_total: 1, episodes_released: 2 },
        { id: 212969, episodes_total: null, episodes_released: 25 },
      ],
    });
    expect([...fromObject.keys()]).toEqual([101184, 150580, 212969]);
    expect(fromObject.get(150580)).toMatchObject({ episodes_total: 24, episodes_released: 389, slug: "" });
    expect(fromObject.get(212969)!.episodes_total).toBeNull();
    const fromArray = normalizeFreshTitles([{ title_id: 206270, episodes_total: 24, episodes_released: 40 }]);
    expect([...fromArray.keys()]).toEqual([206270]);
    for (const bad of [null, {}, { titles: "nope" }, 42]) {
      expect(() => normalizeFreshTitles(bad as any)).toThrow(/fresh evidence must be an array/);
    }
  });

  it("normalizeAuditLatest keeps the last row per title, ordered by id when ids exist", () => {
    const byOrder = normalizeAuditLatest({
      history: [
        { title_id: 101184, operation: "nullify", old_episodes_total: 24 },
        { title_id: 101184, operation: "restore", old_episodes_total: null, new_episodes_total: 24 },
      ],
    });
    expect(byOrder.get(101184)).toMatchObject({ operation: "restore", new_episodes_total: 24 });

    const byId = normalizeAuditLatest([
      { id: 9, title_id: 206270, operation: "restore", new_episodes_total: 24 },
      { id: 3, title_id: 206270, operation: "nullify", old_episodes_total: 24 },
    ]);
    expect(byId.get(206270)).toMatchObject({ operation: "restore" });

    expect([...normalizeAuditLatest([{ titleId: 155323, operation: "nullify", old_episodes_total: 20 }]).keys()]).toEqual([155323]);
    expect(normalizeAuditLatest([{ title_id: 0, operation: "nullify" }]).size).toBe(0);
    for (const bad of [null, {}, { history: "nope" }, 7]) {
      expect(() => normalizeAuditLatest(bad as any)).toThrow(/audit evidence must be an array/);
    }
  });
});

describe("W4.1 planner: dry-run plan validation", () => {
  it("accepts the real 10-row plan and reports the honest flags", () => {
    const report = validateDryRunPlan(buildPlan());
    expect(report).toMatchObject({ valid: true, issues: [], total: 10, contradictions: 10, readOnly: true, appliesWrites: false });
  });

  it("rejects a plan that claims to write or is malformed", () => {
    expect(validateDryRunPlan(null as any).valid).toBe(false);
    expect(validateDryRunPlan([] as any).issues).toEqual(["plan is not an object"]);
    expect(validateDryRunPlan(buildPlan(TARGETS.map(planRow), { readOnly: false })).issues).toContain("plan.readOnly must be true");
    expect(validateDryRunPlan(buildPlan(TARGETS.map(planRow), { appliesWrites: true })).issues).toContain("plan.appliesWrites must be false");
    const noGroup = validateDryRunPlan({ readOnly: true, appliesWrites: false, groups: {} });
    expect(noGroup).toMatchObject({ valid: false, total: 0, readOnly: true, appliesWrites: false });
    expect(noGroup.issues).toEqual(["plan.groups.totalLessThanReleased must be an array"]);
  });

  it("rejects duplicate ids, non-contradictions, wrong proposals, wrong actions and a count mismatch", () => {
    const duplicate = buildPlan([planRow(TARGETS[0]), planRow(TARGETS[0])]);
    expect(validateDryRunPlan(duplicate).issues).toContain("row 2: duplicate id 101184");

    const noContradiction = buildPlan([{ ...planRow(TARGETS[0]), before: { episodes_total: 24, episodes_released: 24 } }]);
    expect(validateDryRunPlan(noContradiction).issues).toContain("row 1: episodes_released must be greater than episodes_total");

    const wrongProposal = buildPlan([{ ...planRow(TARGETS[0]), proposed: { episodes_total: 12 } }]);
    expect(validateDryRunPlan(wrongProposal).issues).toContain("row 1: proposed.episodes_total must be null");

    const wrongAction = buildPlan([{ ...planRow(TARGETS[0]), action: "set-episodes-total" }]);
    expect(validateDryRunPlan(wrongAction).issues).toContain("row 1: unexpected action set-episodes-total");

    const mismatch = buildPlan(TARGETS.map(planRow), {
      counts: { unknownYear: 972, releasedWithoutEpisodes: 41, rowsLessThanReleased: 39, totalLessThanReleased: 11 },
    });
    expect(validateDryRunPlan(mismatch).issues).toContain("counts.totalLessThanReleased does not match the group length");

    const badIds = buildPlan([{ id: 0, before: { episodes_total: 1, episodes_released: 2 }, proposed: { episodes_total: null }, action: "set-episodes-total-null" }]);
    const report = validateDryRunPlan(badIds);
    expect(report.valid).toBe(false);
    expect(report.contradictions).toBe(1);
    expect(report.issues).toEqual(["row 1: invalid id"]);
  });
});

describe("W4.1 planner: manifest without fresh evidence (baseline dry-run plan)", () => {
  const plan = buildPlan();
  const manifest = buildFixManifest(plan, { meta: META }) as Row;

  it("carries the read-only contract and the auditable metadata", () => {
    expect(manifest).toMatchObject({
      manifest_version: META.manifestVersion,
      planner_version: FIX_PLANNER_VERSION,
      generated_at: META.generatedAt,
      branch: META.branch,
      commit: META.commit,
      readOnly: true,
      appliesWrites: false,
      requiresBackup: true,
      requiresOwnerApproval: true,
      operation: "nullify",
      rpc: FIX_RPC,
      rollback_rpc: FIX_ROLLBACK_RPC,
      source_plan_generated_at: plan.generatedAt,
      fresh_provided: false,
      fresh_titles_sha256: null,
      audit_provided: false,
      total_records: 10,
      expected_updated_count: 10,
      has_blocking: false,
    });
    expect(manifest.update_scope).toEqual([...FIX_UPDATE_SCOPE]);
    expect(manifest.bookkeeping_scope).toEqual([...FIX_BOOKKEEPING_SCOPE]);
    expect(Object.keys(manifest.counts.by_status).sort()).toEqual([...FIX_STATUSES].sort());
    expect(manifest.counts.by_status).toEqual({
      READY: 10, ALREADY_APPLIED: 0, CONFLICT: 0, SOURCE_MISMATCH: 0, INVALID: 0,
    });
    expect(manifest.source_snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.source_snapshot_sha256).toBe(sourceSnapshotHash(normalizePlanRows(plan)));
  });

  it("classifies every row as READY with the exact proposed and rollback values", () => {
    expect(manifest.items).toHaveLength(10);
    expect(manifest.items).toEqual(TARGETS.map((target) => ({
      title_id: target.id,
      slug: target.slug,
      old_episodes_total: target.episodes_total,
      episodes_released: target.episodes_released,
      proposed_episodes_total: null,
      rollback_episodes_total: target.episodes_total,
      operation: "nullify",
      status: "READY",
      issues: [],
      notes: [],
    })));
  });

  it("is deterministic for the same inputs and version, and derives the default version from the date", () => {
    const again = buildFixManifest(plan, { meta: META }) as Row;
    expect(again).toEqual(manifest);
    expect(buildFixManifest(plan, { meta: { generatedAt: "2027-01-01T00:00:00.000Z" } }).manifest_version)
      .toBe("w4.1-episodes-total-null-2027-01-01");
    for (const bad of ["", "bad version!", "-leading", "x".repeat(81)]) {
      expect(() => buildFixManifest(plan, { meta: { ...META, manifestVersion: bad } })).toThrow(/manifest_version must match/);
    }
  });

  it("rejects a plan with duplicate ids instead of silently deduplicating", () => {
    expect(() => buildFixManifest(buildPlan([planRow(TARGETS[0]), planRow(TARGETS[0])]), { meta: META })).toThrow(/duplicate title_id in plan: 101184/);
  });
});

describe("W4.1 planner: fresh evidence classification", () => {
  function classify(overrides: Row[] = [], options: Row = {}): Row {
    const rows = TARGETS.map(planRow);
    for (const override of overrides) {
      const index = rows.findIndex((row) => row.id === override.id);
      rows[index] = { ...rows[index], ...override };
    }
    const freshRows = TARGETS.map((target) => {
      const override = overrides.find((item) => item.id === target.id) ?? {};
      return {
        id: target.id,
        slug: target.slug,
        episodes_total: override.fresh_total === undefined ? target.episodes_total : override.fresh_total,
        episodes_released: override.fresh_released === undefined ? target.episodes_released : override.fresh_released,
      };
    });
    return buildFixManifest(buildPlan(rows), {
      fresh: options.fresh ?? { titles: freshRows },
      audit: options.audit,
      meta: META,
    }) as Row;
  }

  function itemOf(manifest: Row, id: number): Row {
    return manifest.items.find((item: Row) => item.title_id === id);
  }

  it("keeps 10 READY when the fresh snapshot matches the plan", () => {
    const manifest = classify();
    expect(manifest.counts.by_status).toEqual({ READY: 10, ALREADY_APPLIED: 0, CONFLICT: 0, SOURCE_MISMATCH: 0, INVALID: 0 });
    expect(manifest.fresh_provided).toBe(true);
    expect(manifest.fresh_titles_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.items.every((item: Row) => item.notes.length === 0)).toBe(true);
  });

  it("records a note (not a conflict) when episodes_released grew since the plan", () => {
    const manifest = classify([{ id: 212969, fresh_released: 31 }]);
    expect(itemOf(manifest, 212969).status).toBe("READY");
    expect(itemOf(manifest, 212969).notes).toEqual(["episodes_released grew since the plan: 25 -> 31"]);
    expect(manifest.has_blocking).toBe(false);
  });

  it("recognises an idempotent re-run only with matching nullify audit evidence", () => {
    const applied = classify(
      TARGETS.map((target) => ({ id: target.id, fresh_total: null })),
      { audit: { history: TARGETS.map((target) => ({ title_id: target.id, operation: "nullify", old_episodes_total: target.episodes_total })) } },
    );
    expect(applied.counts.by_status).toEqual({ READY: 0, ALREADY_APPLIED: 10, CONFLICT: 0, SOURCE_MISMATCH: 0, INVALID: 0 });
    expect(applied.has_blocking).toBe(false);
    expect(applied.expected_updated_count).toBe(0);

    // Same fresh state, no audit evidence: fail closed instead of guessing.
    const noAudit = classify(TARGETS.map((target) => ({ id: target.id, fresh_total: null })));
    expect(noAudit.counts.by_status.CONFLICT).toBe(10);
    expect(noAudit.has_blocking).toBe(true);
    expect(itemOf(noAudit, 101184).issues).toEqual(["episodes_total is null without a matching nullify audit row"]);

    // A latest `restore` row means the null was already rolled back: also a conflict.
    const restored = classify(
      TARGETS.map((target) => ({ id: target.id, fresh_total: null })),
      { audit: { history: TARGETS.map((target) => ({ title_id: target.id, operation: "restore", old_episodes_total: null, new_episodes_total: target.episodes_total })) } },
    );
    expect(restored.counts.by_status.CONFLICT).toBe(10);
    expect(restored.has_blocking).toBe(true);
  });

  it("refuses drift on the total, a vanished contradiction and a regressed released count", () => {
    expect(itemOf(classify([{ id: 101184, fresh_total: 26 }]), 101184)).toMatchObject({
      status: "CONFLICT", issues: ["episodes_total is 26, plan expects 24"],
    });
    expect(itemOf(classify([{ id: 150580, fresh_released: 24 }]), 150580)).toMatchObject({
      status: "CONFLICT", issues: ["contradiction is gone (released 24, total 24)"],
    });
    expect(itemOf(classify([{ id: 155323, fresh_released: 30 }]), 155323)).toMatchObject({
      status: "CONFLICT", issues: ["episodes_released regressed to 30 (plan recorded 39)"],
    });
    const missingReleased = classify([], { fresh: { titles: [...TARGETS.filter((t) => t.id !== 206282), { id: 206282, slug: "x", episodes_total: 24, episodes_released: null }] } as any });
    expect(itemOf(missingReleased, 206282)).toMatchObject({
      status: "CONFLICT", issues: ["episodes_released is null in the fresh snapshot"],
    });
  });

  it("marks a title missing from the fresh snapshot as SOURCE_MISMATCH and a broken plan row as INVALID", () => {
    const missing = classify([], { fresh: { titles: TARGETS.filter((target) => target.id !== 185720) } });
    expect(itemOf(missing, 185720)).toMatchObject({ status: "SOURCE_MISMATCH", issues: ["title not found in fresh snapshot"] });
    expect(missing.counts.by_status.SOURCE_MISMATCH).toBe(1);
    expect(missing.has_blocking).toBe(true);

    const broken = buildFixManifest(
      buildPlan([{ ...planRow(TARGETS[0]), before: { episodes_total: 24, episodes_released: 24 } }, planRow(TARGETS[1])]),
      { meta: META },
    ) as Row;
    expect(broken.items[0]).toMatchObject({
      status: "INVALID", issues: ["episodes_released must be greater than old_episodes_total"],
    });
    expect(broken.has_blocking).toBe(true);
  });

  it("keeps non-READY rows out of the expected update count", () => {
    const mixed = classify(
      [{ id: 101184, fresh_total: null }, { id: 150580, fresh_total: 30 }, { id: 155323, fresh_released: 30 }],
      { audit: { history: [{ title_id: 101184, operation: "nullify", old_episodes_total: 24 }] } },
    );
    expect(mixed.counts.by_status).toEqual({ READY: 7, ALREADY_APPLIED: 1, CONFLICT: 2, SOURCE_MISMATCH: 0, INVALID: 0 });
    expect(mixed.expected_updated_count).toBe(7);
    expect(mixed.has_blocking).toBe(true);
  });
});

describe("W4.1 planner: RPC payload, verification and rollback", () => {
  const manifest = buildFixManifest(buildPlan(), { meta: META });

  it("builds a data-only nullify payload with READY items and an explicit excluded list", () => {
    const request = buildFixRpcRequest(manifest) as Row;
    expect(request).toMatchObject({
      rpc: FIX_RPC,
      plan_version: META.manifestVersion,
      manifest_version: META.manifestVersion,
      planner_version: FIX_PLANNER_VERSION,
      source_snapshot_sha256: manifest.source_snapshot_sha256,
      readOnly: true,
      appliesWrites: false,
      executed: false,
      requiresBackup: true,
      requiresOwnerApproval: true,
      item_count: 10,
      excluded: [],
    });
    expect(request.items).toEqual(TARGETS.map((target) => ({
      title_id: target.id, old_episodes_total: target.episodes_total, episodes_released: target.episodes_released,
    })));
    expect(request).not.toHaveProperty("sql");
    expect(request).not.toHaveProperty("connectionString");
  });

  it("excludes non-READY rows from the payload and lists them", () => {
    const mixed = buildFixManifest(buildPlan(), {
      fresh: { titles: TARGETS.map((target) => ({ ...target, episodes_total: target.id === 101184 ? null : target.episodes_total, episodes_released: target.id === 150580 ? 24 : target.episodes_released })) },
      audit: { history: [{ title_id: 101184, operation: "nullify", old_episodes_total: 24 }] },
      meta: META,
    }) as any;
    const request = buildFixRpcRequest(mixed);
    expect(request.item_count).toBe(8);
    expect(request.items.map((item: Row) => item.title_id)).not.toContain(101184);
    expect(request.items.map((item: Row) => item.title_id)).not.toContain(150580);
    expect(request.excluded).toEqual([
      { title_id: 101184, status: "ALREADY_APPLIED" },
      { title_id: 150580, status: "CONFLICT" },
    ]);
  });

  it("refuses to build a payload from a manifest that does not carry the read-only contract", () => {
    expect(() => buildFixRpcRequest({ ...manifest, readOnly: false } as any)).toThrow(/readOnly: true and appliesWrites: false/);
    expect(() => buildFixRpcRequest({ ...manifest, appliesWrites: true } as any)).toThrow(/readOnly: true and appliesWrites: false/);
  });

  it("verifies a manifest against recomputed evidence and reports every divergence", () => {
    const recomputed = buildFixManifest(buildPlan(), { meta: META });
    expect(verifyFixManifest(manifest, recomputed)).toEqual({ ok: true, issues: [] });

    const tamperedItem = JSON.parse(JSON.stringify(manifest));
    tamperedItem.items[3].old_episodes_total = 25;
    const itemResult = verifyFixManifest(tamperedItem, recomputed);
    expect(itemResult.ok).toBe(false);
    expect(itemResult.issues).toEqual(["item 179916 differs from evidence"]);

    const tamperedHash = { ...manifest, source_snapshot_sha256: "0".repeat(64) };
    expect(verifyFixManifest(tamperedHash as any, recomputed).issues).toEqual(["field source_snapshot_sha256 differs from evidence"]);

    const shortItems = { ...manifest, items: manifest.items.slice(0, 9) };
    expect(verifyFixManifest(shortItems as any, recomputed).issues).toContain("item count differs: stored 9, recomputed 10");

    const tamperedStatus = JSON.parse(JSON.stringify(manifest));
    tamperedStatus.items[0].status = "ALREADY_APPLIED";
    expect(verifyFixManifest(tamperedStatus, recomputed).issues).toEqual(["item 101184 differs from evidence"]);

    expect(verifyFixManifest(null as any, recomputed)).toEqual({ ok: false, issues: ["manifest is missing or not an object"] });
    expect(verifyFixManifest(manifest, null as any)).toEqual({ ok: false, issues: ["recomputed manifest is missing"] });
  });

  it("builds the rollback plan and restore payload from the stored manifest", () => {
    const rollbackPlan = buildFixRollbackPlan(manifest);
    expect(rollbackPlan).toMatchObject({
      planner_version: FIX_PLANNER_VERSION,
      manifest_version: META.manifestVersion,
      source_snapshot_sha256: manifest.source_snapshot_sha256,
      readOnly: true,
      appliesWrites: false,
      requiresBackup: true,
      requiresOwnerApproval: true,
      rpc: FIX_ROLLBACK_RPC,
      total_records: 10,
      rollback_count: 10,
      skipped_count: 0,
    });
    expect(rollbackPlan.items.map((item: Row) => ({
      title_id: item.title_id, restore: item.restore_episodes_total, action: item.rollback_action, status: item.manifest_status,
    }))).toEqual(TARGETS.map((target) => ({
      title_id: target.id, restore: target.episodes_total, action: "restore-episodes-total", status: "READY",
    })));

    const rollbackRequest = buildFixRollbackRpcRequest(rollbackPlan);
    expect(rollbackRequest).toMatchObject({
      rpc: FIX_ROLLBACK_RPC,
      plan_version: META.manifestVersion + "-rollback",
      manifest_version: META.manifestVersion,
      readOnly: true,
      appliesWrites: false,
      executed: false,
      item_count: 10,
      skipped: [],
    });
    expect(rollbackRequest.items).toEqual(TARGETS.map((target) => ({ title_id: target.id, episodes_total: target.episodes_total })));
  });

  it("skips rollback for rows the manifest never changed", () => {
    const mixed = buildFixManifest(buildPlan(), {
      fresh: { titles: TARGETS.map((target) => ({ ...target, episodes_released: target.id === 155323 ? 30 : target.episodes_released })) },
      meta: META,
    }) as any;
    const rollbackPlan = buildFixRollbackPlan(mixed);
    expect(rollbackPlan.rollback_count).toBe(9);
    expect(rollbackPlan.skipped_count).toBe(1);
    const skipped = rollbackPlan.items.find((item: Row) => item.title_id === 155323);
    expect(skipped).toMatchObject({ rollback_action: "skip", manifest_status: "CONFLICT" });
    const request = buildFixRollbackRpcRequest(rollbackPlan);
    expect(request.item_count).toBe(9);
    expect(request.skipped).toEqual([{ title_id: 155323, status: "CONFLICT" }]);
    expect(request.items.map((item: Row) => item.title_id)).not.toContain(155323);
  });

  it("refuses to build a rollback plan from an invalid manifest", () => {
    expect(() => buildFixRollbackPlan({ ...manifest, readOnly: false } as any)).toThrow(/readOnly: true and appliesWrites: false/);
    expect(() => buildFixRollbackPlan({ ...manifest, items: "nope" } as any)).toThrow(/manifest.items must be an array/);
    const rollbackPlan = buildFixRollbackPlan(manifest);
    expect(() => buildFixRollbackRpcRequest({ ...rollbackPlan, appliesWrites: true } as any)).toThrow(/readOnly: true and appliesWrites: false/);
  });
});

describe("W4.1 CLI (read-only, no network)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aninova-w41-cli-"));
  const files = {
    plan: path.join(dir, "dry-run.json"),
    fresh: path.join(dir, "fresh.json"),
    audit: path.join(dir, "audit.json"),
    driftedFresh: path.join(dir, "fresh-drifted.json"),
    appliedFresh: path.join(dir, "fresh-applied.json"),
    badPlan: path.join(dir, "dry-run-bad.json"),
    outPlan: path.join(dir, "out", "plan.json"),
    outManifest: path.join(dir, "out", "manifest.json"),
    outMd: path.join(dir, "out", "manifest.md"),
    outRpc: path.join(dir, "out", "rpc.json"),
    outValidate: path.join(dir, "out", "validate.json"),
    outVerify: path.join(dir, "out", "verify.json"),
    outRollback: path.join(dir, "out", "rollback.json"),
    outRollbackMd: path.join(dir, "out", "rollback.md"),
    outRollbackRpc: path.join(dir, "out", "rollback-rpc.json"),
    tamperedManifest: path.join(dir, "manifest-tampered.json"),
  };
  writeFileSync(files.plan, JSON.stringify(buildPlan(), null, 2));
  writeFileSync(files.fresh, JSON.stringify(freshFromTargets(), null, 2));
  writeFileSync(files.audit, JSON.stringify({
    history: TARGETS.map((target, index) => ({
      id: index + 1, title_id: target.id, operation: "nullify", old_episodes_total: target.episodes_total,
    })),
  }, null, 2));
  writeFileSync(files.driftedFresh, JSON.stringify({
    titles: TARGETS.map((target) => ({ ...target, episodes_total: target.id === 185720 ? 225 : target.episodes_total })),
  }, null, 2));
  writeFileSync(files.appliedFresh, JSON.stringify({
    titles: TARGETS.map((target) => ({ ...target, episodes_total: null })),
  }, null, 2));
  writeFileSync(files.badPlan, JSON.stringify(buildPlan([
    { ...planRow(TARGETS[0]), before: { episodes_total: 24, episodes_released: 24 } },
  ]), null, 2));

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8" });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  const common = ["--dry-run=" + files.plan, "--fresh=" + files.fresh, "--branch=" + META.branch,
    "--commit=" + META.commit, "--manifest-version=" + META.manifestVersion];

  it("prints usage on --help and rejects a missing, unknown, duplicated or file-less invocation with exit code 1", () => {
    const help = run(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage: node scripts/w4-episodes-total-fix-cli.mjs <mode> [options]");
    expect(help.stdout).toContain("Read-only: no network calls, no database access");
    expect(run([]).status).toBe(1);
    expect(run(["--nope"]).status).toBe(1);
    expect(run(["--plan", "--manifest"]).status).toBe(1);
    expect(run(["--plan", "--unknown=1"]).status).toBe(1);
    const missing = run(["--plan", "--dry-run=" + path.join(dir, "missing.json")]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/Cannot read dry-run plan JSON/);
    expect(run(["--plan"]).status).toBe(1);
    expect(run(["--plan"]).stderr).toMatch(/--dry-run=<file> is required/);
    const dual = run(["--plan", "--plan"]);
    expect(dual.status).toBe(1);
    expect(dual.stderr).toMatch(/Only one mode is allowed/);
  });

  it("--validate-snapshot exits 0 for the 10-row plan and 2 for a non-contradictory row", () => {
    const ok = run(["--validate-snapshot", "--dry-run=" + files.plan, "--out=" + files.outValidate]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("valid: true | rows: 10 | contradictions: 10 | readOnly: true | appliesWrites: false");
    expect(JSON.parse(readFileSync(files.outValidate, "utf8"))).toMatchObject({
      valid: true, total: 10, contradictions: 10, readOnly: true, appliesWrites: false, issues: [],
    });

    const bad = run(["--validate-snapshot", "--dry-run=" + files.badPlan]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain("valid: false | rows: 1");
    expect(bad.stdout).toContain("episodes_released must be greater than episodes_total");
  });

  it("--plan classifies against fresh evidence, prints the honest summary and writes nothing", () => {
    const result = run(["--plan", ...common]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("mode: plan");
    expect(result.stdout).toContain("manifest_version: " + META.manifestVersion);
    expect(result.stdout).toContain("records: 10 | READY: 10 | ALREADY_APPLIED: 0 | CONFLICT: 0 | SOURCE_MISMATCH: 0 | INVALID: 0");
    expect(result.stdout).toContain("fresh_titles_sha256: ");
    expect(result.stdout).toContain("freshProvided: true | auditProvided: false");
    expect(result.stdout).toContain("readOnly: true | appliesWrites: false | update_scope: episodes_total");
    expect(result.stdout).toContain("blocking: no");
    expect(result.stdout).toContain("rpc payload: 10 items, excluded: 0 (not sent)");
    expect(result.stdout).toContain("read-only plan: nothing was written to any database");
    expect(result.stdout).not.toContain("readOnly: false");

    // Baseline (no --fresh) is still 10 READY, and says so.
    const baseline = run(["--plan", "--dry-run=" + files.plan, "--manifest-version=" + META.manifestVersion]);
    expect(baseline.status).toBe(0);
    expect(baseline.stdout).toContain("freshProvided: false | auditProvided: false");
    expect(baseline.stdout).toContain("rpc payload: 10 items, excluded: 0 (not sent)");
  });

  it("--plan fails closed (exit 2) when fresh drift blocks the batch and builds no payload", () => {
    const result = run(["--plan", "--dry-run=" + files.plan, "--fresh=" + files.driftedFresh, "--manifest-version=" + META.manifestVersion]);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("CONFLICT: 1");
    expect(result.stdout).toContain("blocking: YES");
    expect(result.stdout).toContain("rpc payload: not built (blocking findings)");
  });

  it("--plan says 'nothing READY' for an already applied plan with audit evidence", () => {
    const result = run(["--plan", "--dry-run=" + files.plan, "--fresh=" + files.appliedFresh, "--audit=" + files.audit,
      "--manifest-version=" + META.manifestVersion]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ALREADY_APPLIED: 10");
    expect(result.stdout).toContain("blocking: no");
    expect(result.stdout).toContain("rpc payload: not built (nothing READY)");
  });

  it("--manifest requires --out and writes the JSON, Markdown and a separate RPC payload", () => {
    const missingOut = run(["--manifest", ...common]);
    expect(missingOut.status).toBe(1);
    expect(missingOut.stderr).toMatch(/--manifest mode requires --out=<file\.json>/);

    const result = run(["--manifest", ...common, "--out=" + files.outManifest, "--md=" + files.outMd, "--rpc-out=" + files.outRpc]);
    expect(result.status).toBe(0);
    const manifest = JSON.parse(readFileSync(files.outManifest, "utf8"));
    expect(manifest).toMatchObject({
      manifest_version: META.manifestVersion,
      planner_version: FIX_PLANNER_VERSION,
      total_records: 10,
      expected_updated_count: 10,
      readOnly: true,
      appliesWrites: false,
      requiresBackup: true,
      requiresOwnerApproval: true,
      fresh_provided: true,
      branch: META.branch,
      commit: META.commit,
      has_blocking: false,
    });
    expect(manifest.items).toHaveLength(10);
    expect(manifest.rpc_request).toBeUndefined();
    expect(manifest.source_snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);

    const md = readFileSync(files.outMd, "utf8");
    expect(md).toMatch(/^# W4\.1 episodes_total contradiction fix manifest \(READ-ONLY\)/);
    expect(md).toContain("Manifest version: `" + META.manifestVersion + "`");
    expect(md).toContain("Source snapshot SHA-256: `" + manifest.source_snapshot_sha256 + "`");
    expect(md).toContain("Read-only: **yes** · writes applied: **no** · requires fresh backup: **yes** · requires owner approval: **yes**");
    expect(md).toContain("| READY | 10 |");
    expect(md).toContain("| RPC payload items | 10 (0 excluded) |");
    const mdRows = md.split(/\r?\n/).filter((line) => /^\| \d+ \| \d+ \| /.test(line));
    expect(mdRows).toHaveLength(10);
    expect(mdRows[0]).toContain("| 101184 | fate-grand-order-cms | 24 | 27 | null | READY | 24 |");

    const rpc = JSON.parse(readFileSync(files.outRpc, "utf8"));
    expect(rpc).toMatchObject({ rpc: FIX_RPC, item_count: 10, executed: false, readOnly: true, appliesWrites: false });
    expect(rpc.plan_version).toBe(META.manifestVersion);
    expect(rpc.items).toHaveLength(10);
  });

  it("--verify exits 0 for a matching manifest, 2 for a tampered one and 2 without fresh evidence", () => {
    const ok = run(["--verify", ...common, "--manifest=" + files.outManifest, "--out=" + files.outVerify]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("manifest matches evidence: yes");
    expect(ok.stdout).toContain("recomputed READY: 10 | blocking: no");
    expect(JSON.parse(readFileSync(files.outVerify, "utf8"))).toMatchObject({
      ok: true, issues: [], readOnly: true, appliesWrites: false, has_blocking: false,
    });

    const manifest = JSON.parse(readFileSync(files.outManifest, "utf8"));
    manifest.items[2].episodes_released = 40;
    writeFileSync(files.tamperedManifest, JSON.stringify(manifest, null, 2));
    const bad = run(["--verify", ...common, "--manifest=" + files.tamperedManifest]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain("manifest matches evidence: NO");
    expect(bad.stdout).toMatch(/issues \(\d+\): .*item 155323 differs from evidence/);

    // No --fresh: the recomputation is a baseline manifest, so it cannot match.
    const withoutFresh = run(["--verify", "--dry-run=" + files.plan, "--manifest=" + files.outManifest]);
    expect(withoutFresh.status).toBe(2);
    expect(withoutFresh.stdout).toContain("manifest matches evidence: NO");
  });

  it("--rollback-plan writes the rollback plan and restore payload from the stored manifest", () => {
    const missing = run(["--rollback-plan"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/--manifest=<file> is required/);

    const result = run(["--rollback-plan", "--manifest=" + files.outManifest,
      "--out=" + files.outRollback, "--md=" + files.outRollbackMd, "--rpc-out=" + files.outRollbackRpc]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("rollback items: 10 | skipped: 0 | payload items: 10");
    expect(result.stdout).toContain("readOnly: true | appliesWrites: false");

    const plan = JSON.parse(readFileSync(files.outRollback, "utf8"));
    expect(plan).toMatchObject({ manifest_version: META.manifestVersion, rollback_count: 10, skipped_count: 0,
      rpc: FIX_ROLLBACK_RPC, readOnly: true, appliesWrites: false });
    expect(plan.items.every((item: Row) => item.rollback_action === "restore-episodes-total")).toBe(true);

    const md = readFileSync(files.outRollbackMd, "utf8");
    expect(md).toMatch(/^# W4\.1 episodes_total contradiction fix rollback plan \(READ-ONLY\)/);
    expect(md).toContain("| Rollback items (manifest READY) | 10 |");
    expect(md).toContain("| Skipped (not changed by this manifest) | 0 |");

    const rpc = JSON.parse(readFileSync(files.outRollbackRpc, "utf8"));
    expect(rpc).toMatchObject({ rpc: FIX_ROLLBACK_RPC, item_count: 10, executed: false,
      plan_version: META.manifestVersion + "-rollback" });
    expect(rpc.items).toEqual(TARGETS.map((target) => ({ title_id: target.id, episodes_total: target.episodes_total })));
  });
});