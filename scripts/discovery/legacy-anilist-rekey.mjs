/**
 * W5.2 legacy AniList canonical-key re-key planner (pure, read-only, no I/O).
 *
 * 100 discovery.works rows carry the legacy key `anilist:<id>` (no media family).
 * The AniList adapter now emits `anilist:<anime|manga>:<id>`, so those rows can
 * never match by canonical key. This module builds the re-key manifest that the
 * owner-approved forward migration (20261232000000_discovery_works_rekey.sql)
 * applies through public.discovery_rpc_works_rekey_legacy_anilist(jsonb, text).
 *
 * Rules encoded here:
 *   - identity only from canonical_key / metadata.anilist_id / legacy_anilist_id;
 *     never from titles; re-key is NOT a merge (auto_merge is always false);
 *   - only canonical_key changes (update_scope = ["canonical_key"]);
 *   - every item is classified before apply:
 *       INVALID -> SOURCE_MISMATCH -> CONFLICT -> DEPENDENCY_BLOCKED ->
 *       ALREADY_REKEYED -> READY;
 *   - dependency evidence is fail-closed: no evidence or incomplete evidence
 *     means DEPENDENCY_BLOCKED, never READY;
 *   - the module never calls a network, a database or the filesystem; the CLI
 *     only builds request payloads, it never sends them.
 */
import { createHash } from "node:crypto";
import { stableStringify } from "../lib/titles-delta.mjs";
import { parseLegacyAniListKey, parseTypedAniListKey } from "./legacy-anilist-review.mjs";

export const REKEY_PLANNER_VERSION = "w5.2-legacy-anilist-rekey-planner/1";
export const REKEY_RPC = "discovery_rpc_works_rekey_legacy_anilist";
export const REKEY_ROLLBACK_RPC = "discovery_rpc_works_rekey_rollback_legacy_anilist";
export const REKEY_STATUSES = Object.freeze([
  "READY", "ALREADY_REKEYED", "CONFLICT", "SOURCE_MISMATCH", "DEPENDENCY_BLOCKED", "INVALID",
]);
export const REKEY_UPDATE_SCOPE = Object.freeze(["canonical_key"]);
export const DEPENDENCY_KINDS = Object.freeze([
  "external_ids_rows", "relations", "installments", "language_tracks", "observations", "search_state",
]);
export const MANIFEST_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Baseline vs fresh: only fields that must be byte-identical for the planned
// re-key to stay valid. Status fields, titles and timestamps are included so
// that any concurrent edit turns the item into SOURCE_MISMATCH.
// canonical_key is validated separately (it may legitimately be old_key or the
// typed new_key for ALREADY_REKEYED works), so it is not in this list.
const SOURCE_FIELDS = Object.freeze([
  "media_type", "part_kind", "title_primary", "title_original", "title_ru", "title_en",
  "source_key", "source_url", "confidence", "metadata_status", "publication_review_status",
  "first_seen_at", "last_seen_at",
]);

function sha256(value) {
  return createHash("sha256").update(typeof value === "string" ? value : stableStringify(value)).digest("hex");
}

function text(value) {
  return value === null || value === undefined ? null : String(value);
}

function normalizeField(field, value) {
  if (field === "confidence") {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : String(value);
  }
  return text(value);
}

function externalIdsOf(row) {
  if (row && row.external_ids !== undefined) return row.external_ids ?? null;
  if (row && row.metadata && typeof row.metadata === "object" && "external_ids" in row.metadata) {
    return row.metadata.external_ids ?? null;
  }
  return null;
}

function dedupReviewOf(row) {
  if (row && row.dedup_review !== undefined) return row.dedup_review ?? null;
  if (row && row.metadata && typeof row.metadata === "object" && "dedup_review" in row.metadata) {
    return row.metadata.dedup_review ?? null;
  }
  return null;
}

function worksFromInput(input, label) {
  if (Array.isArray(input)) return input;
  if (input && Array.isArray(input.works)) return input.works;
  throw new TypeError("buildRekeyManifest: " + label + " must be an array or an object with a works array");
}

function referencesCount(value) {
  if (value === null || value === undefined) return 0;
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") return value.trim() ? 1 : 0;
  if (typeof value === "object") return Object.keys(value).length;
  return 0;
}

function normalizeDependencyEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const aliasCounts = {
    external_ids_rows: ["external_ids_rows", "external_ids"],
    relations: ["relations", "work_relations"],
    installments: ["installments"],
    language_tracks: ["language_tracks"],
    observations: ["observations"],
    search_state: ["search_state"],
  };
  const counts = {};
  let complete = true;
  for (const kind of DEPENDENCY_KINDS) {
    let value;
    for (const alias of aliasCounts[kind]) {
      if (raw[alias] !== undefined) { value = raw[alias]; break; }
    }
    const n = Number(value);
    if (value === undefined || value === null || !Number.isFinite(n) || n < 0) {
      counts[kind] = null;
      complete = false;
    } else {
      counts[kind] = Math.floor(n);
    }
  }
  const total = complete ? DEPENDENCY_KINDS.reduce((sum, kind) => sum + counts[kind], 0) : null;
  return {
    counts,
    complete,
    total,
    blocking: raw.blocking === true,
    references_canonical_key: referencesCount(raw.references_canonical_key),
  };
}

function normalizeDependencies(input) {
  if (input === null || input === undefined) return { provided: false, byWork: new Map() };
  const byWork = new Map();
  const add = (id, entry) => {
    if (typeof id !== "string" || !id) return;
    byWork.set(id, normalizeDependencyEntry(entry));
  };
  const fromCollection = (collection) => {
    if (Array.isArray(collection)) {
      for (const row of collection) {
        if (!row || typeof row !== "object") continue;
        add(row.id ?? row.work_id, row);
      }
    } else if (collection && typeof collection === "object") {
      for (const [id, entry] of Object.entries(collection)) add(id, entry);
    }
  };
  if (Array.isArray(input)) fromCollection(input);
  else if (typeof input === "object") {
    if (input.works !== undefined) fromCollection(input.works);
    else if (input.dependencies !== undefined) fromCollection(input.dependencies);
    else fromCollection(input);
  } else {
    throw new TypeError("buildRekeyManifest: dependencies must be an array or an object");
  }
  return { provided: true, byWork };
}

/**
 * Build the re-key manifest.
 * @param {{ works?: any[], exportedAt?: string } | any[]} baseline  staging snapshot of legacy works
 * @param {{ fresh?: any[] | { works: any[] }, dependencies?: any, meta?: any }} [options]
 */
export function buildRekeyManifest(baseline, options = {}) {
  const baselineWorks = worksFromInput(baseline, "baseline");
  const freshInput = options.fresh === undefined || options.fresh === null ? baselineWorks : options.fresh;
  const freshWorks = worksFromInput(freshInput, "fresh");
  const deps = normalizeDependencies(options.dependencies);
  const meta = options.meta && typeof options.meta === "object" ? options.meta : {};
  const generatedAt = typeof meta.generatedAt === "string" && meta.generatedAt ? meta.generatedAt : new Date().toISOString();
  const manifestVersion = typeof meta.manifestVersion === "string" && meta.manifestVersion
    ? meta.manifestVersion
    : "w5.2-legacy-anilist-rekey-" + generatedAt.slice(0, 10);
  if (!MANIFEST_VERSION_RE.test(manifestVersion)) {
    throw new Error("buildRekeyManifest: manifest_version must match " + String(MANIFEST_VERSION_RE));
  }

  const sortedBaseline = [...baselineWorks].sort((a, b) => {
    const ai = String(a && a.id !== undefined ? a.id : "");
    const bi = String(b && b.id !== undefined ? b.id : "");
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  });
  const sourceSnapshotSha256 = sha256(sortedBaseline);
  if (meta.snapshotSha256 !== undefined && meta.snapshotSha256 !== null && meta.snapshotSha256 !== sourceSnapshotSha256) {
    throw new Error("buildRekeyManifest: meta.snapshotSha256 does not match the baseline content hash");
  }

  // Fresh view: rows by id (for per-item comparison) and all rows (occupancy).
  const freshRows = freshWorks.filter((row) => row && typeof row === "object");
  const freshById = new Map();
  for (const row of freshRows) {
    if (typeof row.id === "string" && !freshById.has(row.id)) freshById.set(row.id, row);
  }

  // Baseline duplicates (same id / same old_key / same typed target).
  const idCounts = new Map();
  const oldKeyCounts = new Map();
  const newKeyCounts = new Map();
  const parsed = baselineWorks.map((work) => {
    const legacy = parseLegacyAniListKey(work && work.canonical_key);
    const family = work && (work.media_type === "anime" || work.media_type === "manga") ? work.media_type : null;
    const oldKey = legacy ? "anilist:" + legacy.id : null;
    const newKey = legacy && family ? "anilist:" + family + ":" + legacy.id : null;
    const rawId = work && typeof work.id === "string" ? work.id : "";
    if (rawId) idCounts.set(rawId, (idCounts.get(rawId) ?? 0) + 1);
    if (oldKey) oldKeyCounts.set(oldKey, (oldKeyCounts.get(oldKey) ?? 0) + 1);
    if (newKey) newKeyCounts.set(newKey, (newKeyCounts.get(newKey) ?? 0) + 1);
    return { work, legacy, family, oldKey, newKey, rawId };
  });

  const items = parsed.map(({ work, legacy, family, oldKey, newKey, rawId }) => {
    const issues = [];
    const workId = rawId && UUID_RE.test(rawId) ? rawId : null;
    if (!workId) issues.push("invalid-work-id");
    if (!legacy) issues.push("canonical-key-not-legacy-anilist");
    else if (work.canonical_key !== oldKey) issues.push("canonical-key-not-canonical-legacy-form");
    if (!family) issues.push("media-type-not-anime-or-manga");
    if (legacy) {
      if (legacy.id > 999999999999999999) issues.push("anilist-id-out-of-range");
      const legacyIdField = work.legacy_anilist_id !== undefined ? work.legacy_anilist_id : work.anilist_id;
      if (legacyIdField !== null && legacyIdField !== undefined && Number(legacyIdField) !== legacy.id) {
        issues.push("legacy-anilist-id-mismatch");
      }
    }
    if (rawId && (idCounts.get(rawId) ?? 0) > 1) issues.push("duplicate-work-id-in-baseline");
    if (oldKey && (oldKeyCounts.get(oldKey) ?? 0) > 1) issues.push("duplicate-old-key-in-baseline");
    if (newKey && (newKeyCounts.get(newKey) ?? 0) > 1) issues.push("duplicate-new-key-in-baseline");
    const invalid = issues.length > 0;

    let sourceMismatch = false;
    let freshKey = null;
    let freshRow = null;
    if (!invalid) {
      freshRow = freshById.get(workId) ?? null;
      if (!freshRow) {
        sourceMismatch = true;
        issues.push("fresh-work-missing");
      } else {
        freshKey = text(freshRow.canonical_key);
        if (freshKey !== oldKey && freshKey !== newKey) {
          sourceMismatch = true;
          issues.push("fresh-canonical-key-unexpected:" + String(freshKey));
        } else if (freshKey === newKey) {
          // The typed key embeds the family: verify it against the typed form and media_type.
          const typed = parseTypedAniListKey(freshKey);
          if (!typed || typed.family !== family || freshKey !== "anilist:" + typed.family + ":" + typed.id) {
            sourceMismatch = true;
            issues.push("fresh-typed-key-family-mismatch");
          }
        }
        for (const field of SOURCE_FIELDS) {
          const a = normalizeField(field, work[field]);
          const b = normalizeField(field, freshRow[field]);
          if (a !== b) {
            sourceMismatch = true;
            issues.push("fresh-field-changed:" + field);
          }
        }
        if (stableStringify(externalIdsOf(work) ?? null) !== stableStringify(externalIdsOf(freshRow) ?? null)) {
          sourceMismatch = true;
          issues.push("fresh-external-ids-changed");
        }
        if (stableStringify(dedupReviewOf(work) ?? null) !== stableStringify(dedupReviewOf(freshRow) ?? null)) {
          sourceMismatch = true;
          issues.push("fresh-dedup-review-changed");
        }
      }
    }

    // Occupancy is evaluated over the whole fresh view, even when another check
    // already failed, so the manifest shows every conflict that needs attention.
    let conflict = false;
    if (oldKey && newKey) {
      for (const row of freshRows) {
        if (!row || row.id === workId) continue;
        if (row.canonical_key === oldKey || row.canonical_key === newKey) {
          conflict = true;
          issues.push("canonical-key-occupied:" + row.canonical_key + ":" + String(row.id ?? ""));
        }
      }
    }

    // Dependency evidence (fail-closed).
    let dependencyBlocked = false;
    let dependencyCount = null;
    let dependencyEntry = null;
    if (!invalid) {
      if (!deps.provided) {
        dependencyBlocked = true;
        issues.push("dependencies-not-provided");
      } else {
        const raw = deps.byWork.get(workId);
        dependencyEntry = raw ?? null;
        if (!raw) {
          dependencyBlocked = true;
          issues.push("dependency-evidence-missing");
        } else {
          dependencyCount = raw.total;
          if (!raw.complete) {
            dependencyBlocked = true;
            issues.push("dependency-evidence-incomplete");
          }
          if (raw.total > 0) {
            dependencyBlocked = true;
            issues.push("dependency-count-nonzero:" + raw.total);
          }
          if (raw.blocking) {
            dependencyBlocked = true;
            issues.push("dependency-blocking");
          }
          if (raw.references_canonical_key > 0) {
            dependencyBlocked = true;
            issues.push("references-canonical-key:" + raw.references_canonical_key);
          }
        }
      }
    }

    let status;
    if (invalid) status = "INVALID";
    else if (sourceMismatch) status = "SOURCE_MISMATCH";
    else if (conflict) status = "CONFLICT";
    else if (dependencyBlocked) status = "DEPENDENCY_BLOCKED";
    else if (freshKey === newKey) status = "ALREADY_REKEYED";
    else status = "READY";

    return {
      work_id: workId ?? null,
      anilist_id: legacy ? legacy.id : null,
      family: family ?? null,
      old_key: oldKey,
      new_key: newKey,
      source_snapshot_hash: sha256(work),
      status,
      dependency_count: dependencyCount,
      dependencies: dependencyEntry
        ? { ...dependencyEntry.counts, total: dependencyEntry.total, blocking: dependencyEntry.blocking, references_canonical_key: dependencyEntry.references_canonical_key }
        : null,
      update_scope: [...REKEY_UPDATE_SCOPE],
      rollback_key: oldKey,
      auto_merge: false,
      issues,
    };
  });

  items.sort((a, b) => {
    const ai = a.anilist_id === null ? Number.MAX_SAFE_INTEGER : a.anilist_id;
    const bi = b.anilist_id === null ? Number.MAX_SAFE_INTEGER : b.anilist_id;
    if (ai !== bi) return ai - bi;
    const af = String(a.family ?? "");
    const bf = String(b.family ?? "");
    if (af !== bf) return af < bf ? -1 : 1;
    const aw = String(a.work_id ?? "");
    const bw = String(b.work_id ?? "");
    return aw < bw ? -1 : aw > bw ? 1 : 0;
  });

  const byStatus = Object.fromEntries(REKEY_STATUSES.map((status) => [status, 0]));
  for (const item of items) byStatus[item.status] += 1;
  const blocking = byStatus.CONFLICT + byStatus.SOURCE_MISMATCH + byStatus.DEPENDENCY_BLOCKED + byStatus.INVALID;
  const freshSorted = [...freshRows].sort((a, b) => String(a.id ?? "") < String(b.id ?? "") ? -1 : String(a.id ?? "") > String(b.id ?? "") ? 1 : 0);

  return {
    planner_version: REKEY_PLANNER_VERSION,
    manifest_version: manifestVersion,
    generated_at: generatedAt,
    generation_date: generatedAt.slice(0, 10),
    branch: typeof meta.branch === "string" && meta.branch ? meta.branch : null,
    commit: typeof meta.commit === "string" && meta.commit ? meta.commit : null,
    source_snapshot_sha256: sourceSnapshotSha256,
    source_snapshot_exported_at: baseline && !Array.isArray(baseline) && typeof baseline.exportedAt === "string" ? baseline.exportedAt : null,
    fresh_works_sha256: sha256(freshSorted),
    readOnly: true,
    appliesWrites: false,
    requiresBackup: true,
    requiresOwnerApproval: true,
    auto_merge: false,
    rpc: REKEY_RPC,
    rollback_rpc: REKEY_ROLLBACK_RPC,
    update_scope: [...REKEY_UPDATE_SCOPE],
    total_records: items.length,
    expected_updated_count: byStatus.READY,
    counts: {
      total: items.length,
      by_status: { ...byStatus },
      expected_updated_count: byStatus.READY,
      already_rekeyed_count: byStatus.ALREADY_REKEYED,
      blocking_count: blocking,
      dependencies_provided: deps.provided,
    },
    has_blocking: blocking > 0,
    items,
  };
}

function requestItem(item) {
  return {
    work_id: item.work_id,
    old_key: item.old_key,
    new_key: item.new_key,
    family: item.family,
    anilist_id: item.anilist_id,
  };
}

function assertManifestForRequest(manifest) {
  if (!manifest || !Array.isArray(manifest.items)) throw new Error("manifest with items is required");
  if (manifest.readOnly !== true || manifest.appliesWrites !== false) {
    throw new Error("manifest must carry readOnly: true and appliesWrites: false");
  }
  if (typeof manifest.manifest_version !== "string" || !MANIFEST_VERSION_RE.test(manifest.manifest_version)) {
    throw new Error("manifest_version is invalid for the re-key RPC");
  }
}

/**
 * Re-key request payload (data only; nothing is sent, nothing is written).
 * Only READY and ALREADY_REKEYED items are included (ALREADY_REKEYED is an
 * idempotent no-op inside the RPC).
 */
export function buildRekeyRpcRequest(manifest) {
  assertManifestForRequest(manifest);
  const pItems = [];
  const excluded = [];
  for (const item of manifest.items) {
    if (item.status === "READY" || item.status === "ALREADY_REKEYED") {
      if (!item.work_id || !item.old_key || !item.new_key || !item.family || !Number.isSafeInteger(item.anilist_id)) {
        throw new Error("buildRekeyRpcRequest: item " + String(item.work_id) + " is missing a field required by the RPC");
      }
      pItems.push(requestItem(item));
    } else {
      excluded.push({ work_id: item.work_id, status: item.status });
    }
  }
  return {
    rpc: REKEY_RPC,
    args: { p_manifest_version: manifest.manifest_version, p_items: pItems },
    item_count: pItems.length,
    excluded,
    executed: false,
    readOnly: true,
    appliesWrites: false,
  };
}

/**
 * Rollback plan: only items this manifest can have re-keyed (READY) are
 * marked ROLLBACK; ALREADY_REKEYED and every non-ready status is SKIPPED
 * (this manifest did not change those keys).
 */
export function buildRekeyRollbackPlan(manifest) {
  assertManifestForRequest(manifest);
  const items = manifest.items.map((item) => {
    let action;
    if (item.status === "READY") action = "ROLLBACK";
    else if (item.status === "ALREADY_REKEYED") action = "SKIPPED";
    else action = "SKIPPED";
    return {
      work_id: item.work_id,
      anilist_id: item.anilist_id,
      family: item.family,
      old_key: item.old_key,
      new_key: item.new_key,
      manifest_status: item.status,
      rollback_action: action,
      rollback_key: item.old_key,
      source_snapshot_hash: item.source_snapshot_hash,
      auto_merge: false,
      issues: [...item.issues],
    };
  });
  const counts = { ROLLBACK: 0, SKIPPED: 0 };
  for (const item of items) counts[item.rollback_action] += 1;
  return {
    planner_version: REKEY_PLANNER_VERSION,
    manifest_version: manifest.manifest_version,
    source_snapshot_sha256: manifest.source_snapshot_sha256,
    rpc: REKEY_ROLLBACK_RPC,
    readOnly: true,
    appliesWrites: false,
    requiresBackup: true,
    requiresOwnerApproval: true,
    auto_merge: false,
    total_records: items.length,
    rollback_count: counts.ROLLBACK,
    skipped_count: counts.SKIPPED,
    counts,
    items,
  };
}

/**
 * Rollback request payload (data only). Includes only ROLLBACK items.
 */
export function buildRekeyRollbackRpcRequest(rollbackPlan) {
  if (!rollbackPlan || !Array.isArray(rollbackPlan.items)) throw new Error("rollback plan with items is required");
  if (rollbackPlan.readOnly !== true || rollbackPlan.appliesWrites !== false) {
    throw new Error("rollback plan must carry readOnly: true and appliesWrites: false");
  }
  if (typeof rollbackPlan.manifest_version !== "string" || !MANIFEST_VERSION_RE.test(rollbackPlan.manifest_version)) {
    throw new Error("manifest_version is invalid for the rollback RPC");
  }
  const pItems = [];
  const skipped = [];
  for (const item of rollbackPlan.items) {
    if (item.rollback_action !== "ROLLBACK") {
      skipped.push({ work_id: item.work_id, manifest_status: item.manifest_status });
      continue;
    }
    if (!item.work_id || !item.old_key || !item.new_key || !item.family || !Number.isSafeInteger(item.anilist_id)) {
      throw new Error("buildRekeyRollbackRpcRequest: item " + String(item.work_id) + " is missing a field required by the RPC");
    }
    pItems.push({
      work_id: item.work_id,
      old_key: item.old_key,
      new_key: item.new_key,
      family: item.family,
      anilist_id: item.anilist_id,
    });
  }
  return {
    rpc: REKEY_ROLLBACK_RPC,
    args: { p_manifest_version: rollbackPlan.manifest_version, p_items: pItems },
    item_count: pItems.length,
    skipped,
    executed: false,
    readOnly: true,
    appliesWrites: false,
  };
}

/** Recompute a manifest from current inputs with the manifest's own meta. */
export function rebuildManifestForVerification(manifest, baseline, options = {}) {
  if (!manifest || typeof manifest !== "object") throw new Error("manifest is required");
  const meta = {
    ...(options.meta ?? {}),
    generatedAt: manifest.generated_at,
    branch: manifest.branch,
    commit: manifest.commit,
    manifestVersion: manifest.manifest_version,
  };
  if (manifest.source_snapshot_sha256 && (meta.snapshotSha256 === undefined)) meta.snapshotSha256 = manifest.source_snapshot_sha256;
  return buildRekeyManifest(baseline, { ...options, meta });
}

/**
 * Compare a stored manifest with a freshly recomputed one.
 * Returns { ok, issues } where issues lists every mismatch.
 */
export function verifyManifest(manifest, recomputed) {
  const issues = [];
  if (!manifest || !Array.isArray(manifest.items)) return { ok: false, issues: ["manifest has no items"] };
  const topFields = [
    "manifest_version", "planner_version", "source_snapshot_sha256", "source_snapshot_exported_at",
    "total_records", "expected_updated_count", "readOnly", "appliesWrites", "requiresBackup", "requiresOwnerApproval",
    "auto_merge", "update_scope",
  ];
  for (const field of topFields) {
    if (stableStringify(manifest[field] ?? null) !== stableStringify(recomputed[field] ?? null)) {
      issues.push("manifest-field-changed:" + field);
    }
  }
  if (stableStringify(manifest.counts?.by_status ?? null) !== stableStringify(recomputed.counts?.by_status ?? null)) {
    issues.push("manifest-counts-changed");
  }
  const byId = new Map(recomputed.items.map((item) => [String(item.work_id ?? "") + "|" + String(item.old_key ?? ""), item]));
  if (manifest.items.length !== recomputed.items.length) issues.push("manifest-item-count-changed");
  const seen = new Set();
  const itemFields = [
    "work_id", "anilist_id", "family", "old_key", "new_key", "source_snapshot_hash", "status",
    "dependency_count", "update_scope", "rollback_key", "auto_merge",
  ];
  for (const item of manifest.items) {
    const key = String(item.work_id ?? "") + "|" + String(item.old_key ?? "");
    const fresh = byId.get(key);
    if (!fresh) { issues.push("manifest-item-unknown:" + key); continue; }
    seen.add(key);
    for (const field of itemFields) {
      if (stableStringify(item[field] ?? null) !== stableStringify(fresh[field] ?? null)) {
        issues.push("manifest-item-changed:" + String(item.work_id ?? "") + ":" + field);
      }
    }
  }
  for (const key of byId.keys()) if (!seen.has(key)) issues.push("manifest-item-missing:" + key);
  return { ok: issues.length === 0, issues };
}

/**
 * Duplicate / occupancy analysis over a baseline + fresh view.
 */
export function checkRekeyDuplicates(baseline, options = {}) {
  const baselineWorks = worksFromInput(baseline, "baseline");
  const freshWorks = worksFromInput(options.fresh === undefined || options.fresh === null ? baselineWorks : options.fresh, "fresh");
  const whitespace = [];
  const idToWorks = new Map();
  const keyToWorks = new Map();
  const typedTargets = new Map();
  for (const work of baselineWorks) {
    if (!work || typeof work !== "object") continue;
    const id = text(work.id);
    const legacy = parseLegacyAniListKey(work.canonical_key);
    const family = work.media_type === "anime" || work.media_type === "manga" ? work.media_type : null;
    if (id) idToWorks.set(id, [...(idToWorks.get(id) ?? []), work]);
    if (work.canonical_key) keyToWorks.set(work.canonical_key, [...(keyToWorks.get(work.canonical_key) ?? []), work]);
    if (legacy && family) {
      const newKey = "anilist:" + family + ":" + legacy.id;
      typedTargets.set(newKey, [...(typedTargets.get(newKey) ?? []), { work_id: id, old_key: work.canonical_key }]);
    }
  }
  const duplicates = [];
  for (const [id, rows] of idToWorks) if (rows.length > 1) duplicates.push({ kind: "duplicate-work-id", value: id, work_ids: rows.map((r) => text(r.id)) });
  for (const [key, rows] of keyToWorks) if (rows.length > 1) duplicates.push({ kind: "duplicate-canonical-key", value: key, work_ids: rows.map((r) => text(r.id)) });
  for (const [key, rows] of typedTargets) if (rows.length > 1) duplicates.push({ kind: "duplicate-typed-target", value: key, work_ids: rows.map((r) => r.work_id) });

  const occupied = [];
  const freshById = new Map();
  for (const row of freshWorks) if (row && typeof row.id === "string") freshById.set(row.id, row);
  for (const work of baselineWorks) {
    const legacy = parseLegacyAniListKey(work?.canonical_key);
    const family = work?.media_type === "anime" || work?.media_type === "manga" ? work.media_type : null;
    if (!legacy || !family) continue;
    const id = text(work.id);
    const oldKey = "anilist:" + legacy.id;
    const newKey = "anilist:" + family + ":" + legacy.id;
    const freshRow = freshById.get(id) ?? null;
    if (freshRow && freshRow.canonical_key !== oldKey && freshRow.canonical_key !== newKey) {
      duplicates.push({ kind: "fresh-key-changed", value: String(freshRow.canonical_key), work_id: id });
    }
    for (const row of freshWorks) {
      if (!row || row.id === id) continue;
      if (row.canonical_key === oldKey) occupied.push({ kind: "old-key-occupied", key: oldKey, work_id: id, by_work_id: text(row.id) });
      if (row.canonical_key === newKey) occupied.push({ kind: "target-key-occupied", key: newKey, work_id: id, by_work_id: text(row.id) });
    }
  }
  return {
    readOnly: true,
    appliesWrites: false,
    clean: duplicates.length === 0 && occupied.length === 0,
    baseline_works: baselineWorks.length,
    fresh_works: freshWorks.length,
    duplicates,
    occupied,
  };
}

/**
 * Dependency evidence report (per-work counts, non-zero works, missing evidence).
 */
export function checkRekeyDependencies(baseline, options = {}) {
  const baselineWorks = worksFromInput(baseline, "baseline");
  const deps = normalizeDependencies(options.dependencies);
  const works = [];
  const issues = [];
  if (!deps.provided) issues.push("dependencies-not-provided");
  let nonzero = 0;
  let missing = 0;
  let incomplete = 0;
  for (const work of baselineWorks) {
    if (!work || typeof work !== "object") continue;
    const id = text(work.id);
    const entry = id && deps.byWork.has(id) ? deps.byWork.get(id) : null;
    if (!entry) {
      missing += 1;
      works.push({ work_id: id, canonical_key: text(work.canonical_key), dependency_count: null, complete: false, counts: null });
      continue;
    }
    if (!entry.complete) incomplete += 1;
    if (entry.total > 0) nonzero += 1;
    works.push({
      work_id: id,
      canonical_key: text(work.canonical_key),
      dependency_count: entry.total,
      complete: entry.complete,
      blocking: entry.blocking,
      references_canonical_key: entry.references_canonical_key,
      counts: { ...entry.counts },
    });
  }
  const completeEvidence = deps.provided && missing === 0 && incomplete === 0;
  return {
    readOnly: true,
    appliesWrites: false,
    dependencies_provided: deps.provided,
    evidence_complete: completeEvidence,
    works_total: works.length,
    works_missing_evidence: missing,
    works_incomplete_evidence: incomplete,
    works_with_dependencies: nonzero,
    total_dependencies: works.reduce((sum, item) => sum + (item.dependency_count ?? 0), 0),
    clean: completeEvidence && nonzero === 0 && works.every((item) => !item.blocking && (item.references_canonical_key ?? 0) === 0),
    issues,
    works,
  };
}

/**
 * Validate the baseline snapshot itself (shape, key form, family, uniqueness).
 */
export function validateRekeySnapshot(baseline) {
  const issues = [];
  let works = [];
  if (!baseline || typeof baseline !== "object") {
    issues.push("snapshot-not-an-object");
  } else {
    if (!Array.isArray(baseline.works)) issues.push("snapshot-works-not-array");
    else works = baseline.works;
  }
  if (works.length === 0) issues.push("snapshot-no-works");
  const ids = new Map();
  const oldKeys = new Map();
  const newKeys = new Map();
  let anime = 0;
  let manga = 0;
  let invalid = 0;
  const perWork = [];
  works.forEach((work, index) => {
    const workIssues = [];
    if (!work || typeof work !== "object") {
      workIssues.push("item-not-an-object");
      invalid += 1;
      perWork.push({ index, work_id: null, canonical_key: null, issues: workIssues });
      return;
    }
    const id = typeof work.id === "string" ? work.id : "";
    if (!UUID_RE.test(id)) workIssues.push("invalid-work-id");
    const legacy = parseLegacyAniListKey(work.canonical_key);
    if (!legacy || work.canonical_key !== "anilist:" + legacy.id) workIssues.push("canonical-key-not-legacy-anilist");
    const family = work.media_type === "anime" || work.media_type === "manga" ? work.media_type : null;
    if (!family) workIssues.push("media-type-not-anime-or-manga");
    if (family === "anime") anime += 1;
    if (family === "manga") manga += 1;
    const legacyIdField = work.legacy_anilist_id !== undefined ? work.legacy_anilist_id : work.anilist_id;
    if (legacy && legacyIdField !== null && legacyIdField !== undefined && Number(legacyIdField) !== legacy.id) {
      workIssues.push("legacy-anilist-id-mismatch");
    }
    if (externalIdsOf(work) !== null) workIssues.push("unexpected-external-ids");
    if (dedupReviewOf(work) !== null) workIssues.push("unexpected-dedup-review");
    if (id) ids.set(id, (ids.get(id) ?? 0) + 1);
    if (legacy) oldKeys.set("anilist:" + legacy.id, (oldKeys.get("anilist:" + legacy.id) ?? 0) + 1);
    if (legacy && family) {
      const newKey = "anilist:" + family + ":" + legacy.id;
      newKeys.set(newKey, (newKeys.get(newKey) ?? 0) + 1);
    }
    if (workIssues.length) invalid += 1;
    perWork.push({ index, work_id: id || null, canonical_key: text(work.canonical_key), issues: workIssues });
  });
  for (const [id, count] of ids) if (count > 1) issues.push("duplicate-work-id:" + id);
  for (const [key, count] of oldKeys) if (count > 1) issues.push("duplicate-canonical-key:" + key);
  for (const [key, count] of newKeys) if (count > 1) issues.push("duplicate-typed-target:" + key);
  const invalidItems = perWork.filter((item) => item.issues.length > 0).length;
  if (invalidItems > 0) issues.push("invalid-items:" + invalidItems);
  if (externalIdsPresent(works)) issues.push("snapshot-has-external-ids");
  return {
    readOnly: true,
    valid: issues.length === 0,
    works_total: works.length,
    unique_work_ids: ids.size,
    unique_old_keys: oldKeys.size,
    unique_new_keys: newKeys.size,
    by_family: { anime, manga },
    invalid_items: invalidItems,
    issues,
    items: perWork.filter((item) => item.issues.length > 0),
  };
}

function externalIdsPresent(works) {
  return works.some((work) => work && typeof work === "object" && externalIdsOf(work) !== null);
}