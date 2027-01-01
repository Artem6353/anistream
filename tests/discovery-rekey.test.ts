import type { RekeyManifest } from "../scripts/discovery/legacy-anilist-rekey.mjs";
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEPENDENCY_KINDS,
  REKEY_PLANNER_VERSION,
  REKEY_ROLLBACK_RPC,
  REKEY_RPC,
  REKEY_STATUSES,
  REKEY_UPDATE_SCOPE,
  buildRekeyManifest,
  buildRekeyRollbackPlan,
  buildRekeyRollbackRpcRequest,
  buildRekeyRpcRequest,
  checkRekeyDependencies,
  checkRekeyDuplicates,
  rebuildManifestForVerification,
  validateRekeySnapshot,
  verifyManifest,
} from "../scripts/discovery/legacy-anilist-rekey.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "scripts", "discovery", "legacy-anilist-rekey-cli.mjs");
const META = {
  generatedAt: "2027-01-01T12:00:00.000Z",
  branch: "integration/aninova-full-stack-2026-12",
  commit: "0123456789abcdef0123456789abcdef01234567",
  manifestVersion: "w5.2-test-2027-01-01",
};

type Row = Record<string, any>;

function workId(index: number): string {
  return "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
}

function anilistIdFor(index: number): number {
  return index <= 50 ? 100 + index : 50000 + index;
}

function familyFor(index: number): "anime" | "manga" {
  return index <= 50 ? "anime" : "manga";
}

function legacyWork(index: number, overrides: Row = {}): Row {
  const family = familyFor(index);
  const anilistId = anilistIdFor(index);
  return {
    id: workId(index),
    canonical_key: "anilist:" + anilistId,
    media_type: family,
    part_kind: "main",
    title_primary: "Legacy " + family + " " + anilistId,
    title_original: "Original " + anilistId,
    title_ru: "Работа " + anilistId,
    title_en: null,
    source_key: "anilist",
    source_url: "https://anilist.co/" + family + "/" + anilistId,
    confidence: 0.7,
    metadata_status: "needs_review",
    publication_review_status: "pending_review",
    first_seen_at: "2026-12-30 23:24:55+00",
    last_seen_at: "2026-12-30 23:24:55+00",
    legacy_anilist_id: anilistId,
    ...overrides,
  };
}

function baselineWorks(count = 100): Row[] {
  return Array.from({ length: count }, (_, offset) => legacyWork(offset + 1));
}

function freshRow(work: Row): Row {
  return { ...work, external_ids: null, dedup_review: null, anilist_id: String(work.legacy_anilist_id) };
}

function freshWorks(works: Row[] = baselineWorks()): Row[] {
  return works.map(freshRow);
}

const ZERO_DEP = Object.freeze({
  external_ids_rows: 0, relations: 0, installments: 0, language_tracks: 0, observations: 0,
  search_state: 0, blocking: false, references_canonical_key: 0,
});

function zeroDeps(works: Row[] = baselineWorks(), overrides: Record<string, Row> = {}): Row {
  const map: Record<string, Row> = {};
  for (const work of works) map[work.id] = { ...ZERO_DEP };
  for (const [id, value] of Object.entries(overrides)) map[id] = { ...ZERO_DEP, ...value };
  return { works: map };
}

function baseline(count = 100): Row {
  return { exportedAt: "2026-12-31T00:00:00.000Z", works: baselineWorks(count) };
}

function manifestOf(works: Row[] = baselineWorks(), fresh: Row[] = freshWorks(works), deps: Row | undefined = zeroDeps(works)): RekeyManifest {
  return buildRekeyManifest({ exportedAt: "2026-12-31T00:00:00.000Z", works }, { fresh: { works: fresh }, dependencies: deps, meta: META });
}

function itemFor(manifest: Row, index: number): Row {
  const found = manifest.items.filter((item: Row) => item.work_id === workId(index));
  expect(found, "item for work " + index).toHaveLength(1);
  return found[0];
}

function rpcItemFor(index: number): Row {
  const anilistId = anilistIdFor(index);
  const family = familyFor(index);
  return {
    work_id: workId(index), old_key: "anilist:" + anilistId, new_key: "anilist:" + family + ":" + anilistId,
    family, anilist_id: anilistId,
  };
}

describe("W5.2 re-key manifest: shape, flags and determinism", () => {
  it("classifies the 100 legacy works as READY: 50 anime + 50 manga, only canonical_key in scope", () => {
    const manifest = manifestOf();
    expect(manifest.total_records).toBe(100);
    expect(manifest.expected_updated_count).toBe(100);
    expect(manifest.counts.by_status).toEqual({
      READY: 100, ALREADY_REKEYED: 0, CONFLICT: 0, SOURCE_MISMATCH: 0, DEPENDENCY_BLOCKED: 0, INVALID: 0,
    });
    expect(manifest.has_blocking).toBe(false);
    expect(manifest.counts.dependencies_provided).toBe(true);
    const families = manifest.items.reduce((acc: Row, item: Row) => { acc[item.family] = (acc[item.family] ?? 0) + 1; return acc; }, {});
    expect(families).toEqual({ anime: 50, manga: 50 });
    expect(Object.keys(manifest.counts.by_status).sort()).toEqual([...REKEY_STATUSES].sort());
  });

  it("carries the read-only / no-auto-merge safety flags and RPC names", () => {
    const manifest = manifestOf();
    expect(manifest.planner_version).toBe(REKEY_PLANNER_VERSION);
    expect(manifest.manifest_version).toBe(META.manifestVersion);
    expect(manifest.generated_at).toBe(META.generatedAt);
    expect(manifest.generation_date).toBe("2027-01-01");
    expect(manifest.branch).toBe(META.branch);
    expect(manifest.commit).toBe(META.commit);
    expect(manifest.readOnly).toBe(true);
    expect(manifest.appliesWrites).toBe(false);
    expect(manifest.requiresBackup).toBe(true);
    expect(manifest.requiresOwnerApproval).toBe(true);
    expect(manifest.auto_merge).toBe(false);
    expect(manifest.update_scope).toEqual(["canonical_key"]);
    expect(manifest.rpc).toBe(REKEY_RPC);
    expect(manifest.rollback_rpc).toBe(REKEY_ROLLBACK_RPC);
    expect(REKEY_RPC).toBe("discovery_rpc_works_rekey_legacy_anilist");
    expect(REKEY_ROLLBACK_RPC).toBe("discovery_rpc_works_rekey_rollback_legacy_anilist");
  });

  it("emits every required per-item field with the exact old/new key pair and a sha256 snapshot hash", () => {
    const manifest = manifestOf();
    for (const item of manifest.items) {
      expect(Object.keys(item)).toEqual(expect.arrayContaining([
        "work_id", "anilist_id", "family", "old_key", "new_key", "source_snapshot_hash", "status",
        "dependency_count", "update_scope", "rollback_key", "auto_merge",
      ]));
      expect(item.old_key).toBe("anilist:" + item.anilist_id);
      expect(item.new_key).toBe("anilist:" + item.family + ":" + item.anilist_id);
      expect(item.work_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(item.source_snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(item.status).toBe("READY");
      expect(item.dependency_count).toBe(0);
      expect(item.update_scope).toEqual(["canonical_key"]);
      expect(item.rollback_key).toBe(item.old_key);
      expect(item.auto_merge).toBe(false);
      expect(item.issues).toEqual([]);
      expect(item.dependencies).toMatchObject({ total: 0, blocking: false, references_canonical_key: 0 });
      for (const kind of DEPENDENCY_KINDS) expect((item.dependencies as unknown as Row)[kind]).toBe(0);
    }
    expect(manifest.source_snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.fresh_works_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.source_snapshot_exported_at).toBe("2026-12-31T00:00:00.000Z");
  });

  it("orders items by anilist_id and is byte-identical for the same inputs regardless of input order", () => {
    const first = manifestOf();
    const ids = first.items.map((item: Row) => item.anilist_id);
    expect(ids).toEqual([...ids].sort((a: number, b: number) => a - b));
    expect(ids[0]).toBe(101);
    expect(ids[99]).toBe(50100);

    const works = baselineWorks();
    const shuffledWorks = [...works].reverse();
    const shuffled = buildRekeyManifest({ exportedAt: "2026-12-31T00:00:00.000Z", works: shuffledWorks }, {
      fresh: { works: freshWorks().reverse() },
      dependencies: zeroDeps(works),
      meta: META,
    });
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(first));
  });

  it("changes the snapshot hash when any baseline field changes", () => {
    const works = baselineWorks();
    const before = manifestOf(works).source_snapshot_sha256;
    const changed = baselineWorks();
    changed[3] = { ...changed[3], title_ru: "Другое название" };
    const after = manifestOf(changed, freshWorks(changed)).source_snapshot_sha256;
    expect(after).not.toBe(before);
    expect(itemFor(manifestOf(changed, freshWorks(changed)), 4).source_snapshot_hash)
      .not.toBe(itemFor(manifestOf(works), 4).source_snapshot_hash);
  });

  it("rejects an invalid manifest_version, a mismatching snapshotSha256 and malformed baseline input", () => {
    const works = baselineWorks();
    expect(() => buildRekeyManifest({ works }, { fresh: freshWorks(), dependencies: zeroDeps(), meta: { ...META, manifestVersion: "bad version!" } }))
      .toThrow(/manifest_version must match/);
    expect(() => buildRekeyManifest({ works }, { fresh: freshWorks(), dependencies: zeroDeps(), meta: { ...META, manifestVersion: "x".repeat(81) } }))
      .toThrow(/manifest_version must match/);
    expect(() => buildRekeyManifest({ works }, { fresh: freshWorks(), dependencies: zeroDeps(), meta: { ...META, snapshotSha256: "0".repeat(64) } }))
      .toThrow(/snapshotSha256 does not match/);
    expect(() => buildRekeyManifest({ nothing: true } as any, { meta: META })).toThrow(/must be an array or an object with a works array/);
    expect(() => buildRekeyManifest({ works }, { fresh: 42 as any, meta: META })).toThrow(/fresh must be an array/);
  });

  it("derives the default manifest_version from the generation date", () => {
    const works = baselineWorks();
    const manifest = buildRekeyManifest({ works }, { fresh: freshWorks(), dependencies: zeroDeps(), meta: { generatedAt: "2027-01-01T12:00:00.000Z" } });
    expect(manifest.manifest_version).toBe("w5.2-legacy-anilist-rekey-2027-01-01");
    expect(manifest.branch).toBeNull();
    expect(manifest.commit).toBeNull();
  });
});

describe("W5.2 re-key manifest: dependency evidence is fail-closed", () => {
  it("marks every work DEPENDENCY_BLOCKED when no dependency evidence is provided", () => {
    const manifest = buildRekeyManifest({ works: baselineWorks() }, { fresh: { works: freshWorks() }, meta: META });
    expect(manifest.counts.by_status).toEqual({
      READY: 0, ALREADY_REKEYED: 0, CONFLICT: 0, SOURCE_MISMATCH: 0, DEPENDENCY_BLOCKED: 100, INVALID: 0,
    });
    expect(manifest.has_blocking).toBe(true);
    expect(manifest.expected_updated_count).toBe(0);
    expect(manifest.counts.dependencies_provided).toBe(false);
    for (const item of manifest.items) {
      expect(item.status).toBe("DEPENDENCY_BLOCKED");
      expect(item.issues).toEqual(["dependencies-not-provided"]);
      expect(item.dependency_count).toBeNull();
      expect(item.dependencies).toBeNull();
    }
  });

  it("blocks only the work with missing evidence", () => {
    const works = baselineWorks();
    const deps = zeroDeps(works);
    delete deps.works[workId(7)];
    const manifest = manifestOf(works, freshWorks(works), deps);
    expect(manifest.counts.by_status.DEPENDENCY_BLOCKED).toBe(1);
    expect(manifest.counts.by_status.READY).toBe(99);
    expect(itemFor(manifest, 7)).toMatchObject({ status: "DEPENDENCY_BLOCKED", dependency_count: null, issues: ["dependency-evidence-missing"] });
    expect(itemFor(manifest, 8).status).toBe("READY");
  });

  it("blocks a work whose evidence is incomplete (a dependency kind is missing)", () => {
    const works = baselineWorks();
    const deps = zeroDeps(works, { [workId(60)]: { search_state: undefined as any } });
    const manifest = manifestOf(works, freshWorks(works), deps);
    const item = itemFor(manifest, 60);
    expect(item.status).toBe("DEPENDENCY_BLOCKED");
    expect(item.dependency_count).toBeNull();
    expect(item.issues).toEqual(["dependency-evidence-incomplete"]);
    expect(manifest.counts.dependencies_provided).toBe(true);
  });

  it("blocks a work with a non-zero dependency count and reports the count", () => {
    const works = baselineWorks();
    const deps = zeroDeps(works, { [workId(10)]: { relations: 2, observations: 1 } });
    const manifest = manifestOf(works, freshWorks(works), deps);
    const item = itemFor(manifest, 10);
    expect(item.status).toBe("DEPENDENCY_BLOCKED");
    expect(item.dependency_count).toBe(3);
    expect(item.issues).toContain("dependency-count-nonzero:3");
    expect(item.dependencies).toMatchObject({ relations: 2, observations: 1, total: 3 });
    expect(manifest.counts.by_status.READY).toBe(99);
  });

  it("blocks a work flagged blocking or referencing its canonical key in another table", () => {
    const works = baselineWorks();
    const deps = zeroDeps(works, {
      [workId(11)]: { blocking: true },
      [workId(12)]: { references_canonical_key: 4 },
    });
    const manifest = manifestOf(works, freshWorks(works), deps);
    expect(itemFor(manifest, 11)).toMatchObject({ status: "DEPENDENCY_BLOCKED", issues: ["dependency-blocking"] });
    expect(itemFor(manifest, 12)).toMatchObject({ status: "DEPENDENCY_BLOCKED", issues: ["references-canonical-key:4"] });
    expect(itemFor(manifest, 13).status).toBe("READY");
  });

  it("accepts dependency evidence as an array of { id, counts } rows and ignores unknown aliases correctly", () => {
    const works = baselineWorks();
    const asArray = works.map((work) => ({ id: work.id, ...ZERO_DEP }));
    const asAliases = { works: Object.fromEntries(works.map((work) => [work.id, { external_ids: 0, work_relations: 0, installments: 0, language_tracks: 0, observations: 0, search_state: 0 }])) };
    const fromArray = manifestOf(works, freshWorks(works), asArray as any);
    const fromAliases = manifestOf(works, freshWorks(works), asAliases as any);
    expect(fromArray.counts.by_status.READY).toBe(100);
    expect(fromAliases.counts.by_status.READY).toBe(100);
    expect(fromArray.source_snapshot_sha256).toBe(fromAliases.source_snapshot_sha256);
  });
});

describe("W5.2 re-key manifest: status priority and classification", () => {
  it("classifies a work already on the typed key as ALREADY_REKEYED and keeps it out of expected_updated_count", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works);
    fresh[0] = { ...fresh[0], canonical_key: "anilist:anime:101" };
    const manifest = manifestOf(works, fresh);
    expect(itemFor(manifest, 1)).toMatchObject({
      status: "ALREADY_REKEYED", old_key: "anilist:101", new_key: "anilist:anime:101", issues: [],
    });
    expect(manifest.counts.by_status.ALREADY_REKEYED).toBe(1);
    expect(manifest.expected_updated_count).toBe(99);
    expect(manifest.has_blocking).toBe(false);
    const request = buildRekeyRpcRequest(manifest);
    expect(request.item_count).toBe(100);
    expect(request.excluded).toEqual([]);
    expect(request.args.p_items.find((entry: Row) => entry.work_id === workId(1))).toEqual(rpcItemFor(1));
  });

  it("classifies a fully re-keyed set as 100 ALREADY_REKEYED with nothing to update", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works).map((row) => ({ ...row, canonical_key: "anilist:" + row.media_type + ":" + row.legacy_anilist_id }));
    const manifest = manifestOf(works, fresh);
    expect(manifest.counts.by_status.ALREADY_REKEYED).toBe(100);
    expect(manifest.expected_updated_count).toBe(0);
    expect(manifest.has_blocking).toBe(false);
  });

  it("detects CONFLICT when another row in the fresh view already holds the target typed key", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works);
    fresh.push({ ...fresh[0], id: workId(900), canonical_key: "anilist:anime:101", source_url: "https://anilist.co/anime/101" });
    const manifest = manifestOf(works, fresh);
    const item = itemFor(manifest, 1);
    expect(item.status).toBe("CONFLICT");
    expect(item.issues).toEqual(["canonical-key-occupied:anilist:anime:101:" + workId(900)]);
    expect(manifest.counts.by_status.CONFLICT).toBe(1);
    expect(manifest.has_blocking).toBe(true);
    expect(itemFor(manifest, 2).status).toBe("READY");
  });

  it("detects CONFLICT when another row holds the legacy old_key", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works);
    fresh.push({ ...fresh[59], id: workId(901), canonical_key: "anilist:50060" });
    const manifest = manifestOf(works, fresh);
    expect(itemFor(manifest, 60).status).toBe("CONFLICT");
    expect(itemFor(manifest, 60).issues).toEqual(["canonical-key-occupied:anilist:50060:" + workId(901)]);
    expect(manifest.counts.by_status.CONFLICT).toBe(1);
  });

  it("ranks CONFLICT above DEPENDENCY_BLOCKED (conflict is reported even without dependency evidence)", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works);
    fresh.push({ ...fresh[0], id: workId(902), canonical_key: "anilist:anime:101" });
    const manifest = buildRekeyManifest({ works }, { fresh: { works: fresh }, meta: META });
    expect(itemFor(manifest, 1).status).toBe("CONFLICT");
    expect(itemFor(manifest, 1).issues).toContain("canonical-key-occupied:anilist:anime:101:" + workId(902));
    expect(itemFor(manifest, 1).dependency_count).toBeNull();
    expect(itemFor(manifest, 2).status).toBe("DEPENDENCY_BLOCKED");
  });

  it("marks SOURCE_MISMATCH when the work is missing from the fresh export", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works).filter((row) => row.id !== workId(5));
    const manifest = manifestOf(works, fresh);
    expect(itemFor(manifest, 5)).toMatchObject({ status: "SOURCE_MISMATCH", issues: ["fresh-work-missing"] });
    expect(manifest.counts.by_status.SOURCE_MISMATCH).toBe(1);
    expect(manifest.counts.by_status.READY).toBe(99);
  });

  it("marks SOURCE_MISMATCH when the fresh canonical key is neither old nor typed", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works);
    fresh[9] = { ...fresh[9], canonical_key: "wikidata:Q123" };
    const manifest = manifestOf(works, fresh);
    expect(itemFor(manifest, 10)).toMatchObject({
      status: "SOURCE_MISMATCH", issues: ["fresh-canonical-key-unexpected:wikidata:Q123"],
    });
  });

  it("marks SOURCE_MISMATCH for every protected field that drifted since the baseline", () => {
    const fields: Array<[string, unknown]> = [
      ["media_type", "manga"],
      ["part_kind", "film"],
      ["title_primary", "Renamed"],
      ["title_original", "Renamed original"],
      ["title_ru", "Переименовано"],
      ["title_en", "Renamed EN"],
      ["source_key", "wikidata"],
      ["source_url", "https://anilist.co/anime/102?x=1"],
      ["confidence", 0.9],
      ["metadata_status", "verified"],
      ["publication_review_status", "approved"],
      ["first_seen_at", "2026-12-31 00:00:00+00"],
      ["last_seen_at", "2026-12-31 00:00:00+00"],
    ];
    for (const [field, value] of fields) {
      const works = baselineWorks();
      const fresh = freshWorks(works);
      fresh[1] = { ...fresh[1], [field]: value };
      const manifest = manifestOf(works, fresh);
      const item = itemFor(manifest, 2);
      expect(item.status, "field " + field).toBe("SOURCE_MISMATCH");
      if (field === "media_type") {
        // media_type drift also makes the typed key family-conflicting, which surfaces as CONFLICT as well;
        // the item must never be READY.
        expect(item.issues).toContain("fresh-field-changed:media_type");
      } else {
        expect(item.issues).toContain("fresh-field-changed:" + field);
      }
    }
  });

  it("marks SOURCE_MISMATCH when external_ids or dedup_review appeared in the fresh row", () => {
    const works = baselineWorks();
    const withExternal = freshWorks(works);
    withExternal[2] = { ...withExternal[2], external_ids: { anilist_anime: "103" } };
    const manifestA = manifestOf(works, withExternal);
    expect(itemFor(manifestA, 3).status).toBe("SOURCE_MISMATCH");
    expect(itemFor(manifestA, 3).issues).toContain("fresh-external-ids-changed");

    const withReview = freshWorks(works);
    withReview[3] = { ...withReview[3], dedup_review: { decision: "strong" } };
    const manifestB = manifestOf(works, withReview);
    expect(itemFor(manifestB, 4).status).toBe("SOURCE_MISMATCH");
    expect(itemFor(manifestB, 4).issues).toContain("fresh-dedup-review-changed");
  });

  it("ranks SOURCE_MISMATCH above CONFLICT and DEPENDENCY_BLOCKED", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works);
    fresh[0] = { ...fresh[0], title_primary: "Drifted" };
    fresh.push({ ...fresh[0], id: workId(903), canonical_key: "anilist:anime:101", title_primary: "Legacy anime 101" });
    const manifest = buildRekeyManifest({ works }, { fresh: { works: fresh }, meta: META });
    const item = itemFor(manifest, 1);
    expect(item.status).toBe("SOURCE_MISMATCH");
    expect(item.issues).toEqual(expect.arrayContaining(["fresh-field-changed:title_primary", "canonical-key-occupied:anilist:anime:101:" + workId(903)]));
  });

  it("marks INVALID for a non anime/manga media_type, never guessing a family from the title", () => {
    const works = baselineWorks();
    works[0] = { ...works[0], media_type: "novel", canonical_key: "anilist:101", legacy_anilist_id: 101 };
    const manifest = manifestOf(works, freshWorks(works));
    const item = itemFor(manifest, 1);
    expect(item.status).toBe("INVALID");
    expect(item.new_key).toBeNull();
    expect(item.old_key).toBe("anilist:101");
    expect(item.issues).toEqual(["media-type-not-anime-or-manga"]);
    expect(manifest.counts.by_status.INVALID).toBe(1);
    expect(manifest.counts.by_status.READY).toBe(99);
    expect(manifest.has_blocking).toBe(true);
  });

  it("marks INVALID for a non-uuid work id, a non-legacy key, a non-canonical legacy key and an id mismatch", () => {
    const works = baselineWorks(4);
    works[0] = { ...works[0], id: "not-a-uuid" };
    works[1] = { ...works[1], canonical_key: "anilist:anime:" + anilistIdFor(2) };
    works[2] = { ...works[2], canonical_key: "anilist:0" + anilistIdFor(3) };
    works[3] = { ...works[3], legacy_anilist_id: 999 };
    const manifest = manifestOf(works, freshWorks(works));
    const byId = new Map(manifest.items.map((item: Row) => [String(item.anilist_id), item]));
    const invalidIdItem = manifest.items.find((item: Row) => item.old_key === "anilist:" + anilistIdFor(1));
    expect(invalidIdItem).toMatchObject({ work_id: null, status: "INVALID" });
    expect(invalidIdItem?.issues).toContain("invalid-work-id");
    expect(itemFor(manifest, 2).issues).toEqual(["canonical-key-not-legacy-anilist"]);
    expect(itemFor(manifest, 3).issues).toEqual(["canonical-key-not-canonical-legacy-form"]);
    expect(itemFor(manifest, 4).issues).toEqual(["legacy-anilist-id-mismatch"]);
    expect(manifest.counts.by_status.INVALID).toBe(4);
    expect(manifest.counts.by_status.READY).toBe(0);
    expect(byId.size).toBe(4);
  });

  it("marks INVALID for duplicate work ids, duplicate old keys and duplicate typed targets in the baseline", () => {
    const works = baselineWorks(6);
    works[1] = { ...works[1], id: works[0].id };
    works[3] = { ...works[3], canonical_key: works[2].canonical_key };
    works[5] = { ...works[5], canonical_key: works[4].canonical_key, media_type: works[4].media_type, legacy_anilist_id: works[4].legacy_anilist_id };
    const manifest = manifestOf(works, freshWorks(works));
    expect(manifest.counts.by_status.INVALID).toBe(6);
    const issues = manifest.items.flatMap((item: Row) => item.issues);
    expect(issues).toContain("duplicate-work-id-in-baseline");
    expect(issues).toContain("duplicate-old-key-in-baseline");
    expect(issues).toContain("duplicate-new-key-in-baseline");
  });

  it("never treats a same-title work with another AniList id as a conflict or a match", () => {
    const works = baselineWorks();
    const fresh = freshWorks(works);
    fresh.push({
      ...fresh[0], id: workId(904), canonical_key: "anilist:anime:999999", legacy_anilist_id: 999999,
      title_primary: fresh[0].title_primary, title_ru: fresh[0].title_ru,
    });
    const manifest = manifestOf(works, fresh);
    expect(manifest.counts.by_status.READY).toBe(100);
    expect(itemFor(manifest, 1).status).toBe("READY");
    expect(manifest.items.some((item: Row) => item.work_id === workId(904))).toBe(false);
  });
});

describe("W5.2 re-key request payloads and rollback plan", () => {
  it("builds a data-only re-key request with exactly the five RPC fields per item", () => {
    const manifest = manifestOf();
    const request = buildRekeyRpcRequest(manifest);
    expect(request).toMatchObject({
      rpc: REKEY_RPC, item_count: 100, excluded: [], executed: false, readOnly: true, appliesWrites: false,
    });
    expect(request.args.p_manifest_version).toBe(META.manifestVersion);
    expect(request.args.p_items).toHaveLength(100);
    for (const entry of request.args.p_items) {
      expect(Object.keys(entry).sort()).toEqual(["anilist_id", "family", "new_key", "old_key", "work_id"]);
    }
    expect(request.args.p_items.find((entry: Row) => entry.work_id === workId(51))).toEqual(rpcItemFor(51));
  });

  it("excludes every blocking status from the request payload", () => {
    const works = baselineWorks(4);
    const fresh = freshWorks(works);
    fresh[1] = { ...fresh[1], canonical_key: "anilist:anime:" + anilistIdFor(2) }; // item 2 already rekeyed
    fresh[2] = { ...fresh[2], title_primary: "Drifted" }; // item 3 mismatch
    works[3] = { ...works[3], media_type: "novel" }; // item 4 invalid
    fresh[3] = freshRow(works[3]);
    const manifest = manifestOf(works, fresh);
    expect(manifest.items.map((item: Row) => [item.work_id, item.status])).toEqual([
      [workId(1), "READY"], [workId(2), "ALREADY_REKEYED"], [workId(3), "SOURCE_MISMATCH"], [workId(4), "INVALID"],
    ]);
    const request = buildRekeyRpcRequest(manifest);
    expect(request.item_count).toBe(2);
    expect(request.args.p_items.map((entry: Row) => entry.work_id)).toEqual([workId(1), workId(2)]);
    expect(request.excluded).toEqual(expect.arrayContaining([
      { work_id: workId(3), status: "SOURCE_MISMATCH" },
      { work_id: workId(4), status: "INVALID" },
    ]));
    expect(manifest.has_blocking).toBe(true);
  });

  it("refuses to build a request from a mutable or invalid manifest", () => {
    const manifest = manifestOf();
    expect(() => buildRekeyRpcRequest({ ...manifest, readOnly: false } as any)).toThrow(/readOnly: true and appliesWrites: false/);
    expect(() => buildRekeyRpcRequest({ ...manifest, appliesWrites: true } as any)).toThrow(/readOnly: true and appliesWrites: false/);
    expect(() => buildRekeyRpcRequest({ ...manifest, manifest_version: "bad version" })).toThrow(/manifest_version is invalid/);
    expect(() => buildRekeyRpcRequest(null)).toThrow(/manifest with items is required/);
    const broken = { ...manifest, items: [{ ...manifest.items[0], work_id: null }] };
    expect(() => buildRekeyRpcRequest(broken)).toThrow(/missing a field required by the RPC/);
  });

  it("builds a rollback plan covering every READY item and skipping everything else", () => {
    const works = baselineWorks(4);
    const fresh = freshWorks(works);
    fresh[1] = { ...fresh[1], canonical_key: "anilist:anime:" + anilistIdFor(2) };
    fresh[2] = { ...fresh[2], title_primary: "Drifted" };
    const manifest = manifestOf(works, fresh);
    const plan = buildRekeyRollbackPlan(manifest);
    expect(plan).toMatchObject({
      rpc: REKEY_ROLLBACK_RPC, readOnly: true, appliesWrites: false, requiresBackup: true, requiresOwnerApproval: true,
      auto_merge: false, total_records: 4, rollback_count: 2, skipped_count: 2, counts: { ROLLBACK: 2, SKIPPED: 2 },
    });
    expect(plan.items.map((item: Row) => [item.work_id, item.manifest_status, item.rollback_action])).toEqual([
      [workId(1), "READY", "ROLLBACK"], [workId(2), "ALREADY_REKEYED", "SKIPPED"],
      [workId(3), "SOURCE_MISMATCH", "SKIPPED"], [workId(4), "READY", "ROLLBACK"],
    ]);
    for (const item of plan.items) {
      expect(item.rollback_key).toBe(item.old_key);
      expect(item.auto_merge).toBe(false);
    }
    const request = buildRekeyRollbackRpcRequest(plan);
    expect(request).toMatchObject({ rpc: REKEY_ROLLBACK_RPC, item_count: 2, executed: false, readOnly: true, appliesWrites: false });
    expect(request.args.p_items.map((entry: Row) => entry.work_id)).toEqual([workId(1), workId(4)]);
    expect(request.skipped).toEqual([
      { work_id: workId(2), manifest_status: "ALREADY_REKEYED" },
      { work_id: workId(3), manifest_status: "SOURCE_MISMATCH" },
    ]);
    expect(plan.items.every((item: Row) => item.old_key !== item.new_key)).toBe(true);
  });

  it("full manifest: 100 rollback items; rollback payload validation rejects tampered plans", () => {
    const manifest = manifestOf();
    const plan = buildRekeyRollbackPlan(manifest);
    expect(plan.rollback_count).toBe(100);
    expect(plan.skipped_count).toBe(0);
    const request = buildRekeyRollbackRpcRequest(plan);
    expect(request.item_count).toBe(100);
    expect(request.args.p_items).toEqual(buildRekeyRpcRequest(manifest).args.p_items);
    expect(() => buildRekeyRollbackRpcRequest({ ...plan, appliesWrites: true } as any)).toThrow(/readOnly: true and appliesWrites: false/);
    expect(() => buildRekeyRollbackRpcRequest({ ...plan, manifest_version: "" })).toThrow(/manifest_version is invalid/);
    expect(() => buildRekeyRollbackPlan({ readOnly: true, appliesWrites: false } as any)).toThrow(/manifest with items is required/);
  });
});

describe("W5.2 re-key verification helpers", () => {
  it("verifyManifest accepts a manifest recomputed from the same evidence", () => {
    const works = baselineWorks();
    const stored = manifestOf(works, freshWorks(works));
    const snapshot = { exportedAt: "2026-12-31T00:00:00.000Z", works };
    const recomputed = buildRekeyManifest(snapshot, { fresh: { works: freshWorks(works) }, dependencies: zeroDeps(works), meta: META });
    expect(verifyManifest(stored, recomputed)).toEqual({ ok: true, issues: [] });
    const rebuilt = rebuildManifestForVerification(stored, snapshot, { fresh: { works: freshWorks(works) }, dependencies: zeroDeps(works) });
    expect(verifyManifest(stored, rebuilt)).toEqual({ ok: true, issues: [] });
    expect(rebuilt.generated_at).toBe(stored.generated_at);
    expect(rebuilt.branch).toBe(stored.branch);
    expect(rebuilt.commit).toBe(stored.commit);
    expect(rebuilt.manifest_version).toBe(stored.manifest_version);
  });

  it("verifyManifest reports every tampered item field, count and top-level flag", () => {
    const works = baselineWorks();
    const stored = manifestOf(works, freshWorks(works));
    const recomputed = () => manifestOf(works, freshWorks(works));

    const tamperedStatus = JSON.parse(JSON.stringify(stored));
    tamperedStatus.items[0].status = "ALREADY_REKEYED";
    const statusResult = verifyManifest(tamperedStatus, recomputed());
    expect(statusResult.ok).toBe(false);
    expect(statusResult.issues).toContain("manifest-item-changed:" + workId(1) + ":status");

    const tamperedDep = JSON.parse(JSON.stringify(stored));
    tamperedDep.items[5].dependency_count = 3;
    expect(verifyManifest(tamperedDep, recomputed()).issues).toContain("manifest-item-changed:" + workId(6) + ":dependency_count");

    const tamperedScope = JSON.parse(JSON.stringify(stored));
    tamperedScope.items[1].update_scope = ["canonical_key", "metadata"];
    expect(verifyManifest(tamperedScope, recomputed()).issues).toContain("manifest-item-changed:" + workId(2) + ":update_scope");

    const tamperedFlags = { ...JSON.parse(JSON.stringify(stored)), readOnly: false, auto_merge: true, expected_updated_count: 99 };
    const flagIssues = verifyManifest(tamperedFlags, recomputed()).issues;
    expect(flagIssues).toEqual(expect.arrayContaining([
      "manifest-field-changed:readOnly", "manifest-field-changed:auto_merge", "manifest-field-changed:expected_updated_count",
    ]));

    const tamperedCounts = JSON.parse(JSON.stringify(stored));
    tamperedCounts.counts.by_status.READY = 99;
    expect(verifyManifest(tamperedCounts, recomputed()).issues).toContain("manifest-counts-changed");

    const tamperedHash = { ...JSON.parse(JSON.stringify(stored)), source_snapshot_sha256: "f".repeat(64) };
    expect(verifyManifest(tamperedHash, recomputed()).issues).toContain("manifest-field-changed:source_snapshot_sha256");

    const missing = JSON.parse(JSON.stringify(stored));
    missing.items.pop();
    const missingIssues = verifyManifest(missing, recomputed()).issues;
    expect(missingIssues).toContain("manifest-item-count-changed");
    expect(missingIssues.some((issue: string) => issue.startsWith("manifest-item-missing:" + workId(100)))).toBe(true);

    const extra = JSON.parse(JSON.stringify(stored));
    extra.items.push({ ...extra.items[0], work_id: workId(999), old_key: "anilist:777" });
    expect(verifyManifest(extra, recomputed()).issues.some((issue: string) => issue.startsWith("manifest-item-unknown:"))).toBe(true);

    expect(verifyManifest(null, recomputed())).toEqual({ ok: false, issues: ["manifest has no items"] });
  });

  it("verifyManifest flags evidence drift: the same stored manifest no longer matches changed evidence", () => {
    const works = baselineWorks();
    const stored = manifestOf(works, freshWorks(works));
    const changedFresh = freshWorks(works);
    changedFresh[4] = { ...changedFresh[4], title_primary: "Changed upstream" };
    const recomputed = buildRekeyManifest({ works }, { fresh: { works: changedFresh }, dependencies: zeroDeps(works), meta: META });
    const result = verifyManifest(stored, recomputed);
    expect(result.ok).toBe(false);
    expect(result.issues).toContain("manifest-item-changed:" + workId(5) + ":status");
    expect(result.issues).toContain("manifest-counts-changed");
    // rebuild fixes the meta to the stored manifest, so a changed baseline is rejected by the snapshot hash.
    expect(() => rebuildManifestForVerification(stored, { works: changedFresh }, { fresh: { works: changedFresh }, dependencies: zeroDeps(changedFresh) }))
      .toThrow(/snapshotSha256 does not match/);
  });

  it("checkRekeyDuplicates reports a clean baseline and catches duplicate typed targets", () => {
    const works = baselineWorks();
    const clean = checkRekeyDuplicates({ works }, { fresh: { works: freshWorks(works) } });
    expect(clean).toMatchObject({
      readOnly: true, appliesWrites: false, clean: true, baseline_works: 100, fresh_works: 100, duplicates: [], occupied: [],
    });

    const dup = baselineWorks();
    dup[1] = { ...dup[1], canonical_key: dup[0].canonical_key, legacy_anilist_id: dup[0].legacy_anilist_id };
    const report = checkRekeyDuplicates({ works: dup });
    expect(report.clean).toBe(false);
    const kinds = report.duplicates.map((entry: Row) => entry.kind);
    expect(kinds).toContain("duplicate-canonical-key");
    expect(kinds).toContain("duplicate-typed-target");
  });

  it("checkRekeyDuplicates reports occupied old/target keys and drifted fresh keys", () => {
    const works = baselineWorks(3);
    const fresh = freshWorks(works);
    fresh.push({ ...fresh[0], id: workId(910), canonical_key: "anilist:anime:" + anilistIdFor(1) });
    fresh.push({ ...fresh[0], id: workId(911), canonical_key: "anilist:" + anilistIdFor(2) });
    fresh[2] = { ...fresh[2], canonical_key: "wikidata:Q55" };
    const report = checkRekeyDuplicates({ works }, { fresh: { works: fresh } });
    expect(report.clean).toBe(false);
    expect(report.occupied).toEqual(expect.arrayContaining([
      { kind: "target-key-occupied", key: "anilist:anime:" + anilistIdFor(1), work_id: workId(1), by_work_id: workId(910) },
      { kind: "old-key-occupied", key: "anilist:" + anilistIdFor(2), work_id: workId(2), by_work_id: workId(911) },
    ]));
    expect(report.duplicates).toContainEqual({ kind: "fresh-key-changed", value: "wikidata:Q55", work_id: workId(3) });
  });

  it("checkRekeyDependencies reports clean evidence, and fails on missing, incomplete, non-zero, blocking or key references", () => {
    const works = baselineWorks(4);
    const clean = checkRekeyDependencies({ works }, { dependencies: zeroDeps(works) });
    expect(clean).toMatchObject({
      readOnly: true, appliesWrites: false, dependencies_provided: true, evidence_complete: true, works_total: 4,
      works_missing_evidence: 0, works_incomplete_evidence: 0, works_with_dependencies: 0, total_dependencies: 0, clean: true, issues: [],
    });

    const notProvided = checkRekeyDependencies({ works });
    expect(notProvided.clean).toBe(false);
    expect(notProvided.evidence_complete).toBe(false);
    expect(notProvided.works_missing_evidence).toBe(4);
    expect(notProvided.issues).toEqual(["dependencies-not-provided"]);

    const partial = zeroDeps(works, {
      [workId(1)]: { observations: 2 },
      [workId(2)]: { blocking: true },
      [workId(3)]: { references_canonical_key: 1, search_state: undefined as any },
    });
    delete partial.works[workId(4)];
    const report = checkRekeyDependencies({ works }, { dependencies: partial });
    expect(report.clean).toBe(false);
    expect(report.works_missing_evidence).toBe(1);
    expect(report.works_incomplete_evidence).toBe(1);
    expect(report.works_with_dependencies).toBe(1);
    expect(report.total_dependencies).toBe(2);
    const byId = new Map(report.works.map((row: Row) => [row.work_id, row]));
    expect(byId.get(workId(1))).toMatchObject({ dependency_count: 2, complete: true });
    expect(byId.get(workId(2))).toMatchObject({ blocking: true });
    expect(byId.get(workId(3))).toMatchObject({ complete: false, references_canonical_key: 1, dependency_count: null });
    expect(byId.get(workId(4))).toMatchObject({ dependency_count: null, complete: false });
  });

  it("validateRekeySnapshot accepts the 100-work legacy snapshot and rejects shape violations", () => {
    const report = validateRekeySnapshot(baseline());
    expect(report).toMatchObject({
      readOnly: true, valid: true, works_total: 100, unique_work_ids: 100, unique_old_keys: 100, unique_new_keys: 100,
      by_family: { anime: 50, manga: 50 }, invalid_items: 0, issues: [], items: [],
    });

    for (const bad of [null, {}, { works: [] }, { works: "nope" }]) {
      const result = validateRekeySnapshot(bad);
      expect(result.valid).toBe(false);
      expect(result.issues.length).toBeGreaterThan(0);
    }

    const withExternal = freshWorks(baselineWorks(3));
    withExternal[0] = { ...withExternal[0], external_ids: { anilist_anime: String(anilistIdFor(1)) } };
    const externalReport = validateRekeySnapshot({ works: withExternal });
    expect(externalReport.valid).toBe(false);
    expect(externalReport.issues).toEqual(expect.arrayContaining(["snapshot-has-external-ids", "invalid-items:1"]));
    expect(externalReport.items[0].issues).toContain("unexpected-external-ids");

    const broken = baselineWorks(3);
    broken[0] = { ...broken[0], media_type: "novel" };
    broken[1] = { ...broken[1], dedup_review: { decision: "strong" } };
    broken[2] = { ...broken[2], id: "nope" };
    const bad = validateRekeySnapshot({ works: broken });
    expect(bad.valid).toBe(false);
    expect(bad.invalid_items).toBe(3);
    expect(bad.issues).toContain("invalid-items:3");
    const itemIssues = bad.items.flatMap((item: Row) => item.issues);
    expect(itemIssues).toEqual(expect.arrayContaining([
      "media-type-not-anime-or-manga", "unexpected-dedup-review", "invalid-work-id",
    ]));
  });
});

describe("W5.2 re-key CLI (read-only, no network)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aninova-rekey-cli-"));
  const works = baselineWorks();
  const files = {
    snapshot: path.join(dir, "snapshot.json"),
    fresh: path.join(dir, "fresh.json"),
    deps: path.join(dir, "deps.json"),
    occupiedFresh: path.join(dir, "fresh-occupied.json"),
    badSnapshot: path.join(dir, "snapshot-bad.json"),
    outManifest: path.join(dir, "out", "manifest.json"),
    outMd: path.join(dir, "out", "manifest.md"),
    outRpc: path.join(dir, "out", "rpc.json"),
    outValidation: path.join(dir, "out", "validation.json"),
    outVerify: path.join(dir, "out", "verify.json"),
    outRollback: path.join(dir, "out", "rollback.json"),
    outRollbackMd: path.join(dir, "out", "rollback.md"),
    outRollbackRpc: path.join(dir, "out", "rollback-rpc.json"),
    tamperedManifest: path.join(dir, "manifest-tampered.json"),
  };
  writeFileSync(files.snapshot, JSON.stringify(baseline(), null, 2));
  writeFileSync(files.fresh, JSON.stringify({ works: freshWorks(works) }, null, 2));
  writeFileSync(files.deps, JSON.stringify(zeroDeps(works), null, 2));
  const occupiedFresh = freshWorks(works);
  occupiedFresh.push({ ...occupiedFresh[0], id: workId(920), canonical_key: "anilist:anime:" + anilistIdFor(1) });
  writeFileSync(files.occupiedFresh, JSON.stringify({ works: occupiedFresh }, null, 2));
  const badWorks = baselineWorks(3);
  badWorks[0] = { ...badWorks[0], media_type: "novel" };
  writeFileSync(files.badSnapshot, JSON.stringify({ works: badWorks }, null, 2));

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8" });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  const common = ["--snapshot=" + files.snapshot, "--fresh=" + files.fresh, "--deps=" + files.deps,
    "--branch=" + META.branch, "--commit=" + META.commit, "--manifest-version=" + META.manifestVersion];

  it("prints usage on --help and rejects a missing, unknown or duplicated mode with exit code 1", () => {
    const help = run(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/Usage: node scripts\/discovery\/legacy-anilist-rekey-cli\.mjs/);
    expect(run([]).status).toBe(1);
    expect(run(["--nope"]).status).toBe(1);
    expect(run(["--plan", "--manifest"]).status).toBe(1);
    expect(run(["--plan", "--unknown=1"]).status).toBe(1);
    expect(run(["--plan", "--snapshot=" + path.join(dir, "missing.json")]).status).toBe(1);
  });

  it("--validate-snapshot exits 0 for the 100-work snapshot and 2 for a snapshot with an invalid item", () => {
    const ok = run(["--validate-snapshot", "--snapshot=" + files.snapshot, "--out=" + files.outValidation]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("valid: true | works: 100 | anime: 50 | manga: 50 | unique old keys: 100 | unique new keys: 100");
    expect(JSON.parse(readFileSync(files.outValidation, "utf8"))).toMatchObject({ valid: true, works_total: 100, readOnly: true });

    const bad = run(["--validate-snapshot", "--snapshot=" + files.badSnapshot]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain("valid: false | works: 3");
  });

  it("--plan prints the READY summary and writes nothing; missing evidence is exit code 2 (fail-closed)", () => {
    const plan = run(["--plan", ...common]);
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain("records: 100 | READY: 100 | ALREADY_REKEYED: 0 | CONFLICT: 0 | SOURCE_MISMATCH: 0 | DEPENDENCY_BLOCKED: 0 | INVALID: 0");
    expect(plan.stdout).toContain("readOnly: true | appliesWrites: false | dependenciesProvided: true");
    expect(plan.stdout).toContain("blocking: no");
    expect(plan.stdout).toContain("rpc payload: 100 items, excluded: 0 (not sent)");
    expect(plan.stdout).toContain("nothing was written to any database");

    const noDeps = run(["--plan", "--snapshot=" + files.snapshot, "--fresh=" + files.fresh]);
    expect(noDeps.status).toBe(2);
    expect(noDeps.stdout).toContain("DEPENDENCY_BLOCKED: 100");
    expect(noDeps.stdout).toContain("blocking: YES");
    expect(noDeps.stdout).toContain("rpc payload: not built (blocking findings)");
  });

  it("--manifest requires --out and writes the pure manifest JSON, Markdown and a separate RPC payload", () => {
    const missingOut = run(["--manifest", ...common]);
    expect(missingOut.status).toBe(1);
    expect(missingOut.stderr).toMatch(/--manifest mode requires --out=<file\.json>/);

    const result = run(["--manifest", ...common, "--out=" + files.outManifest, "--md=" + files.outMd, "--rpc-out=" + files.outRpc]);
    expect(result.status).toBe(0);
    const manifest = JSON.parse(readFileSync(files.outManifest, "utf8"));
    expect(manifest).toMatchObject({
      manifest_version: META.manifestVersion, planner_version: REKEY_PLANNER_VERSION, total_records: 100,
      expected_updated_count: 100, readOnly: true, appliesWrites: false, requiresBackup: true,
      requiresOwnerApproval: true, auto_merge: false, branch: META.branch, commit: META.commit,
    });
    expect(manifest.items).toHaveLength(100);
    expect(manifest.rpc_request).toBeUndefined();
    expect(manifest.source_snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(validateRekeySnapshot(baseline()).valid).toBe(true);

    const md = readFileSync(files.outMd, "utf8");
    expect(md).toMatch(/^# W5\.2 legacy AniList re-key manifest \(READ-ONLY\)/);
    expect(md).toContain("Source snapshot SHA-256: `" + manifest.source_snapshot_sha256 + "`");
    expect(md).toContain("Read-only: **yes** · writes applied: **no**");
    const mdRows = md.split(/\r?\n/).filter((line) => /^\| \d+ \| \d+ \| (anime|manga) \|/.test(line));
    expect(mdRows).toHaveLength(100);

    const rpc = JSON.parse(readFileSync(files.outRpc, "utf8"));
    expect(rpc).toMatchObject({ rpc: REKEY_RPC, item_count: 100, executed: false, readOnly: true, appliesWrites: false });
    expect(rpc.args.p_manifest_version).toBe(META.manifestVersion);
    expect(rpc.args.p_items).toHaveLength(100);
  });

  it("--verify exits 0 for a manifest matching the evidence and 2 for a tampered one", () => {
    const ok = run(["--verify", ...common, "--manifest=" + files.outManifest, "--out=" + files.outVerify]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("manifest matches evidence: yes");
    expect(JSON.parse(readFileSync(files.outVerify, "utf8"))).toMatchObject({ ok: true, issues: [], readOnly: true, appliesWrites: false, has_blocking: false });

    const manifest = JSON.parse(readFileSync(files.outManifest, "utf8"));
    manifest.items[0].status = "ALREADY_REKEYED";
    manifest.items[0].new_key = "anilist:manga:101";
    writeFileSync(files.tamperedManifest, JSON.stringify(manifest, null, 2));
    const bad = run(["--verify", ...common, "--manifest=" + files.tamperedManifest]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toContain("manifest matches evidence: NO");
    expect(bad.stdout).toMatch(/issues \(\d+\):/);

    const driftedFresh = freshWorks(works);
    driftedFresh[0] = { ...driftedFresh[0], title_primary: "Drifted upstream" };
    const driftedPath = path.join(dir, "fresh-drifted.json");
    writeFileSync(driftedPath, JSON.stringify({ works: driftedFresh }, null, 2));
    const drifted = run(["--verify", "--snapshot=" + files.snapshot, "--fresh=" + driftedPath, "--deps=" + files.deps, "--manifest=" + files.outManifest]);
    expect(drifted.status).toBe(2);
    expect(drifted.stdout).toContain("manifest matches evidence: NO");
  });

  it("--check-duplicates exits 0 on a clean view and 2 when a target key is occupied", () => {
    const clean = run(["--check-duplicates", "--snapshot=" + files.snapshot, "--fresh=" + files.fresh]);
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain("clean: true | baseline works: 100 | fresh works: 100");
    expect(clean.stdout).toContain("duplicates: 0 | occupied keys: 0");

    const occupied = run(["--check-duplicates", "--snapshot=" + files.snapshot, "--fresh=" + files.occupiedFresh]);
    expect(occupied.status).toBe(2);
    expect(occupied.stdout).toContain("clean: false");
    expect(occupied.stdout).toContain("occupied keys: 1");
    expect(occupied.stdout).toContain("target-key-occupied");
  });

  it("--check-dependencies exits 0 with full zero evidence and 2 when evidence is absent", () => {
    const clean = run(["--check-dependencies", "--snapshot=" + files.snapshot, "--deps=" + files.deps]);
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain("clean: true | evidence complete: true | works: 100 | with dependencies: 0 | missing evidence: 0 | incomplete: 0 | total dependency rows: 0");

    const missing = run(["--check-dependencies", "--snapshot=" + files.snapshot]);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toContain("clean: false | evidence complete: false");
    expect(missing.stdout).toContain("missing evidence: 100");
  });

  it("--rollback-plan derives a 100-item rollback plan and payload from the stored manifest", () => {
    const result = run(["--rollback-plan", "--manifest=" + files.outManifest, "--out=" + files.outRollback,
      "--md=" + files.outRollbackMd, "--rpc-out=" + files.outRollbackRpc]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("rollback items: 100 | skipped: 0 | payload items: 100");
    expect(result.stdout).toContain("readOnly: true | appliesWrites: false");
    const plan = JSON.parse(readFileSync(files.outRollback, "utf8"));
    expect(plan).toMatchObject({
      rpc: REKEY_ROLLBACK_RPC, manifest_version: META.manifestVersion, rollback_count: 100, skipped_count: 0,
      readOnly: true, appliesWrites: false, requiresBackup: true, requiresOwnerApproval: true, auto_merge: false,
    });
    expect(plan.items).toHaveLength(100);
    expect(plan.items.every((item: Row) => item.rollback_action === "ROLLBACK" && item.rollback_key === item.old_key)).toBe(true);
    const md = readFileSync(files.outRollbackMd, "utf8");
    expect(md).toMatch(/^# W5\.2 legacy AniList re-key rollback plan \(READ-ONLY\)/);
    expect(md.split(/\r?\n/).filter((line) => /^\| \d+ \| \d+ \| (anime|manga) \|/.test(line))).toHaveLength(100);
    const rpc = JSON.parse(readFileSync(files.outRollbackRpc, "utf8"));
    expect(rpc).toMatchObject({ rpc: REKEY_ROLLBACK_RPC, item_count: 100, executed: false, readOnly: true, appliesWrites: false });
    expect(rpc.args.p_items).toHaveLength(100);

    const noManifest = run(["--rollback-plan"]);
    expect(noManifest.status).toBe(1);
    expect(noManifest.stderr).toMatch(/--manifest=<file> is required/);
  });
});