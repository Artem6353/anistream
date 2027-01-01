/**
 * W4.1 episodes_total contradiction fix planner (pure, no I/O, no writes).
 *
 * Input: the read-only W4 dry-run plan produced by `scripts/w4-gaps-dryrun.mjs`
 * (group `totalLessThanReleased`). The planner turns those 10 proposal rows into
 * an executable, auditable plan that sets `episodes_total = null` (catalog
 * sentinel for "total unknown") for titles where the stored total contradicts
 * the released count. It never guesses a new total and never writes to a DB.
 *
 * Optional evidence:
 *   fresh — current titles export { titles: [{id, slug, episodes_total, episodes_released}] }
 *           (SELECT-only snapshot); without it the dry-run plan itself is the source.
 *   audit — rows of public.titles_episodes_total_history (or a subset export) with
 *           { title_id, operation, old_episodes_total }; the LAST row per title wins.
 *           Used only to recognise an idempotent re-run (ALREADY_APPLIED).
 *
 * Applying the plan is a separate owner-approved step: forward migration
 * 20261233000000_catalog_titles_episodes_total_fix.sql + RPC payload from here,
 * after a fresh backup + PITR/restore rehearsal.
 */
import { createHash } from 'node:crypto';

export const FIX_PLANNER_VERSION = 'w4.1-episodes-total-fix-planner/1';
export const FIX_RPC = 'catalog_rpc_titles_episodes_total_null';
export const FIX_ROLLBACK_RPC = 'catalog_rpc_titles_episodes_total_restore';
export const FIX_STATUSES = Object.freeze(['READY', 'ALREADY_APPLIED', 'CONFLICT', 'SOURCE_MISMATCH', 'INVALID']);
export const FIX_UPDATE_SCOPE = Object.freeze(['episodes_total']);
export const FIX_BOOKKEEPING_SCOPE = Object.freeze(['updated_at']);
export const FIX_PLAN_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

/** Strict positive integer (number or digit string); anything else -> null. */
export function toPositiveInt(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/** Deterministic JSON (object keys sorted) used for hashing. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function intOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && Number.isInteger(n) ? n : null;
}

/**
 * Validate the dry-run plan file structure and its target group.
 * @returns {{valid: boolean, issues: string[], total: number, readOnly: boolean, appliesWrites: boolean}}
 */
export function validateDryRunPlan(plan) {
  const issues = [];
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    return { valid: false, issues: ['plan is not an object'], total: 0, readOnly: false, appliesWrites: false };
  }
  if (plan.readOnly !== true) issues.push('plan.readOnly must be true');
  if (plan.appliesWrites !== false) issues.push('plan.appliesWrites must be false');
  const group = plan.groups && plan.groups.totalLessThanReleased;
  if (!Array.isArray(group)) {
    issues.push('plan.groups.totalLessThanReleased must be an array');
    return { valid: false, issues, total: 0, readOnly: plan.readOnly === true, appliesWrites: plan.appliesWrites === true };
  }
  const seen = new Set();
  let contradictions = 0;
  group.forEach((row, index) => {
    const label = 'row ' + (index + 1);
    if (row === null || typeof row !== 'object') { issues.push(label + ': not an object'); return; }
    const id = toPositiveInt(row.id);
    const total = toPositiveInt(row.before && row.before.episodes_total);
    const released = toPositiveInt(row.before && row.before.episodes_released);
    if (id === null) issues.push(label + ': invalid id');
    else if (seen.has(id)) issues.push(label + ': duplicate id ' + id);
    else seen.add(id);
    if (total === null) issues.push(label + ': invalid before.episodes_total');
    if (released === null) issues.push(label + ': invalid before.episodes_released');
    if (total !== null && released !== null) {
      if (released <= total) issues.push(label + ': episodes_released must be greater than episodes_total');
      else contradictions += 1;
    }
    if (row.proposed?.episodes_total !== null) issues.push(label + ': proposed.episodes_total must be null');
    if (row.action !== 'set-episodes-total-null') issues.push(label + ': unexpected action ' + row.action);
  });
  if (plan.counts && typeof plan.counts.totalLessThanReleased === 'number' && plan.counts.totalLessThanReleased !== group.length) {
    issues.push('counts.totalLessThanReleased does not match the group length');
  }
  return {
    valid: issues.length === 0,
    issues,
    total: group.length,
    contradictions,
    readOnly: plan.readOnly === true,
    appliesWrites: plan.appliesWrites === true,
  };
}

/** Normalize the planned rows (sorted by title_id, deterministic). */
export function normalizePlanRows(plan) {
  const group = plan?.groups?.totalLessThanReleased;
  if (!Array.isArray(group)) throw new Error('plan.groups.totalLessThanReleased must be an array');
  const rows = group.map((row) => ({
    title_id: toPositiveInt(row.id),
    slug: row.slug === null || row.slug === undefined ? '' : String(row.slug),
    old_episodes_total: toPositiveInt(row.before && row.before.episodes_total),
    episodes_released: toPositiveInt(row.before && row.before.episodes_released),
  }));
  rows.sort((a, c) => (a.title_id ?? 0) - (c.title_id ?? 0));
  return rows;
}

/** Accept { titles: [...] } or [...] and return a Map(id -> normalized row). */
export function normalizeFreshTitles(fresh) {
  const list = Array.isArray(fresh) ? fresh : fresh && Array.isArray(fresh.titles) ? fresh.titles : null;
  if (!list) throw new Error('fresh evidence must be an array or an object with a titles array');
  const map = new Map();
  for (const row of list) {
    const id = toPositiveInt(row?.id ?? row?.title_id);
    if (id === null) continue;
    map.set(id, {
      id,
      slug: row.slug === null || row.slug === undefined ? '' : String(row.slug),
      episodes_total: intOrNull(row.episodes_total),
      episodes_released: intOrNull(row.episodes_released),
    });
  }
  return map;
}

/** Accept { history: [...] } or [...] and return the LAST row per title_id. */
export function normalizeAuditLatest(audit) {
  const list = Array.isArray(audit) ? audit : audit && Array.isArray(audit.history) ? audit.history : null;
  if (!list) throw new Error('audit evidence must be an array or an object with a history array');
  const latest = new Map();
  const withId = list.every((row) => typeof row?.id === 'number' || typeof row?.id === 'string');
  const ordered = withId ? [...list].sort((a, c) => Number(a.id) - Number(c.id)) : list;
  for (const row of ordered) {
    const id = toPositiveInt(row?.title_id ?? row?.titleId);
    if (id === null) continue;
    latest.set(id, {
      title_id: id,
      operation: typeof row.operation === 'string' ? row.operation : null,
      old_episodes_total: intOrNull(row.old_episodes_total),
      new_episodes_total: intOrNull(row.new_episodes_total),
      episodes_released: intOrNull(row.episodes_released),
    });
  }
  return latest;
}

/** Hash of the planned rows (the source snapshot this plan is derived from). */
export function sourceSnapshotHash(rows) {
  return sha256Hex(canonicalJson(rows));
}

function freshHash(freshMap) {
  const rows = [...freshMap.values()].sort((a, c) => a.id - c.id);
  return sha256Hex(canonicalJson(rows));
}

/**
 * Classify one planned row against the fresh snapshot (or the baseline when no
 * fresh evidence was supplied) and the latest audit row.
 */
function classifyRow(row, freshMap, auditLatest) {
  const issues = [];
  const notes = [];
  const base = {
    title_id: row.title_id,
    slug: row.slug,
    old_episodes_total: row.old_episodes_total,
    episodes_released: row.episodes_released,
    proposed_episodes_total: null,
    rollback_episodes_total: row.old_episodes_total,
    operation: 'nullify',
  };
  if (row.title_id === null) return { ...base, status: 'INVALID', issues: ['invalid title_id'], notes };
  if (row.old_episodes_total === null) return { ...base, status: 'INVALID', issues: ['invalid old_episodes_total'], notes };
  if (row.episodes_released === null) return { ...base, status: 'INVALID', issues: ['invalid episodes_released'], notes };
  if (row.episodes_released <= row.old_episodes_total) {
    return { ...base, status: 'INVALID', issues: ['episodes_released must be greater than old_episodes_total'], notes };
  }
  if (!freshMap) return { ...base, status: 'READY', issues, notes };

  const fresh = freshMap.get(row.title_id);
  if (!fresh) return { ...base, status: 'SOURCE_MISMATCH', issues: ['title not found in fresh snapshot'], notes };

  const audit = auditLatest ? auditLatest.get(row.title_id) : undefined;
  if (fresh.episodes_total === null) {
    if (audit && audit.operation === 'nullify' && audit.old_episodes_total === row.old_episodes_total) {
      return { ...base, status: 'ALREADY_APPLIED', issues, notes };
    }
    return { ...base, status: 'CONFLICT', issues: ['episodes_total is null without a matching nullify audit row'], notes };
  }
  if (fresh.episodes_total !== row.old_episodes_total) {
    return {
      ...base,
      status: 'CONFLICT',
      issues: ['episodes_total is ' + fresh.episodes_total + ', plan expects ' + row.old_episodes_total],
      notes,
    };
  }
  if (fresh.episodes_released === null) {
    return { ...base, status: 'CONFLICT', issues: ['episodes_released is null in the fresh snapshot'], notes };
  }
  if (fresh.episodes_released <= fresh.episodes_total) {
    return {
      ...base,
      status: 'CONFLICT',
      issues: ['contradiction is gone (released ' + fresh.episodes_released + ', total ' + fresh.episodes_total + ')'],
      notes,
    };
  }
  if (fresh.episodes_released < row.episodes_released) {
    return {
      ...base,
      status: 'CONFLICT',
      issues: ['episodes_released regressed to ' + fresh.episodes_released + ' (plan recorded ' + row.episodes_released + ')'],
      notes,
    };
  }
  if (fresh.episodes_released > row.episodes_released) {
    notes.push('episodes_released grew since the plan: ' + row.episodes_released + ' -> ' + fresh.episodes_released);
  }
  return { ...base, status: 'READY', issues, notes };
}

function defaultManifestVersion(generatedAt) {
  return 'w4.1-episodes-total-null-' + String(generatedAt).slice(0, 10);
}

/**
 * Build the full manifest from the dry-run plan (+ optional fresh/audit evidence).
 */
export function buildFixManifest(plan, options = {}) {
  const meta = options.meta ?? {};
  const generatedAt = meta.generatedAt || new Date().toISOString();
  const manifestVersion = (meta.manifestVersion ?? defaultManifestVersion(generatedAt));
  if (!FIX_PLAN_VERSION_RE.test(manifestVersion)) {
    throw new Error('manifest_version must match ' + FIX_PLAN_VERSION_RE);
  }
  const rows = normalizePlanRows(plan);
  const seen = new Set();
  for (const row of rows) {
    if (row.title_id === null) continue;
    if (seen.has(row.title_id)) throw new Error('duplicate title_id in plan: ' + row.title_id);
    seen.add(row.title_id);
  }
  const freshMap = options.fresh ? normalizeFreshTitles(options.fresh) : null;
  const auditLatest = options.audit ? normalizeAuditLatest(options.audit) : null;

  const items = rows.map((row) => classifyRow(row, freshMap, auditLatest));
  const byStatus = Object.fromEntries(FIX_STATUSES.map((status) => [status, 0]));
  for (const item of items) byStatus[item.status] += 1;
  const expectedUpdated = byStatus.READY;
  const hasBlocking = byStatus.CONFLICT + byStatus.SOURCE_MISMATCH + byStatus.INVALID > 0;

  return {
    manifest_version: manifestVersion,
    planner_version: FIX_PLANNER_VERSION,
    generated_at: generatedAt,
    branch: meta.branch ?? null,
    commit: meta.commit ?? null,
    readOnly: true,
    appliesWrites: false,
    requiresBackup: true,
    requiresOwnerApproval: true,
    operation: 'nullify',
    update_scope: [...FIX_UPDATE_SCOPE],
    bookkeeping_scope: [...FIX_BOOKKEEPING_SCOPE],
    rpc: FIX_RPC,
    rollback_rpc: FIX_ROLLBACK_RPC,
    source_plan_generated_at: plan?.generatedAt ?? null,
    source_snapshot_sha256: sourceSnapshotHash(rows),
    fresh_provided: freshMap !== null,
    fresh_titles_sha256: freshMap ? freshHash(freshMap) : null,
    audit_provided: auditLatest !== null,
    total_records: items.length,
    expected_updated_count: expectedUpdated,
    has_blocking: hasBlocking,
    counts: {
      total: items.length,
      expected_updated_count: expectedUpdated,
      by_status: byStatus,
      fresh_provided: freshMap !== null,
      audit_provided: auditLatest !== null,
      has_blocking: hasBlocking,
    },
    items,
  };
}

/** RPC payload for the nullify RPC — READY items only, data only, never sent. */
export function buildFixRpcRequest(manifest) {
  if (manifest.readOnly !== true || manifest.appliesWrites !== false) {
    throw new Error('manifest must carry readOnly: true and appliesWrites: false');
  }
  const ready = manifest.items.filter((item) => item.status === 'READY');
  const excluded = manifest.items
    .filter((item) => item.status !== 'READY')
    .map((item) => ({ title_id: item.title_id, status: item.status }));
  return {
    rpc: FIX_RPC,
    plan_version: manifest.manifest_version,
    manifest_version: manifest.manifest_version,
    planner_version: manifest.planner_version,
    source_snapshot_sha256: manifest.source_snapshot_sha256,
    readOnly: true,
    appliesWrites: false,
    executed: false,
    requiresBackup: true,
    requiresOwnerApproval: true,
    item_count: ready.length,
    excluded,
    items: ready.map((item) => ({
      title_id: item.title_id,
      old_episodes_total: item.old_episodes_total,
      episodes_released: item.episodes_released,
    })),
  };
}

/** Rollback plan derived from a stored manifest (READY items only, like W5.2). */
export function buildFixRollbackPlan(manifest) {
  if (!manifest || manifest.readOnly !== true || manifest.appliesWrites !== false) {
    throw new Error('manifest must carry readOnly: true and appliesWrites: false');
  }
  if (!Array.isArray(manifest.items)) throw new Error('manifest.items must be an array');
  const items = manifest.items.map((item) => {
    const shouldRestore = item.status === 'READY';
    return {
      title_id: item.title_id,
      slug: item.slug,
      old_episodes_total: item.old_episodes_total,
      restore_episodes_total: item.old_episodes_total,
      manifest_status: item.status,
      rollback_action: shouldRestore ? 'restore-episodes-total' : 'skip',
    };
  });
  const rollbackCount = items.filter((item) => item.rollback_action !== 'skip').length;
  return {
    planner_version: FIX_PLANNER_VERSION,
    manifest_version: manifest.manifest_version,
    source_snapshot_sha256: manifest.source_snapshot_sha256,
    generated_at: new Date().toISOString(),
    readOnly: true,
    appliesWrites: false,
    requiresBackup: true,
    requiresOwnerApproval: true,
    rpc: FIX_ROLLBACK_RPC,
    total_records: items.length,
    rollback_count: rollbackCount,
    skipped_count: items.length - rollbackCount,
    items,
  };
}

/** Rollback RPC payload (restore RPC items are {title_id, episodes_total}). */
export function buildFixRollbackRpcRequest(rollbackPlan) {
  if (rollbackPlan.readOnly !== true || rollbackPlan.appliesWrites !== false) {
    throw new Error('rollback plan must carry readOnly: true and appliesWrites: false');
  }
  const ready = rollbackPlan.items.filter((item) => item.rollback_action !== 'skip');
  const skipped = rollbackPlan.items
    .filter((item) => item.rollback_action === 'skip')
    .map((item) => ({ title_id: item.title_id, status: item.manifest_status }));
  return {
    rpc: FIX_ROLLBACK_RPC,
    plan_version: rollbackPlan.manifest_version + '-rollback',
    manifest_version: rollbackPlan.manifest_version,
    planner_version: FIX_PLANNER_VERSION,
    source_snapshot_sha256: rollbackPlan.source_snapshot_sha256,
    readOnly: true,
    appliesWrites: false,
    executed: false,
    requiresBackup: true,
    requiresOwnerApproval: true,
    item_count: ready.length,
    skipped,
    items: ready.map((item) => ({ title_id: item.title_id, episodes_total: item.restore_episodes_total })),
  };
}

const VERIFY_FIELDS = [
  'manifest_version', 'planner_version', 'source_snapshot_sha256', 'source_plan_generated_at',
  'fresh_provided', 'fresh_titles_sha256', 'audit_provided', 'total_records', 'expected_updated_count',
  'readOnly', 'appliesWrites', 'requiresBackup', 'requiresOwnerApproval', 'operation', 'update_scope',
  'bookkeeping_scope', 'rpc', 'rollback_rpc', 'has_blocking',
];

/** Compare a stored manifest with a freshly recomputed one. */
export function verifyFixManifest(manifest, recomputed) {
  const issues = [];
  if (!manifest || typeof manifest !== 'object') return { ok: false, issues: ['manifest is missing or not an object'] };
  if (!recomputed || typeof recomputed !== 'object') return { ok: false, issues: ['recomputed manifest is missing'] };
  for (const field of VERIFY_FIELDS) {
    if (canonicalJson(manifest[field] ?? null) !== canonicalJson(recomputed[field] ?? null)) {
      issues.push('field ' + field + ' differs from evidence');
    }
  }
  if (canonicalJson(manifest.counts ?? null) !== canonicalJson(recomputed.counts ?? null)) {
    issues.push('counts differ from evidence');
  }
  const storedItems = Array.isArray(manifest.items) ? manifest.items : [];
  if (storedItems.length !== recomputed.items.length) {
    issues.push('item count differs: stored ' + storedItems.length + ', recomputed ' + recomputed.items.length);
  } else {
    recomputed.items.forEach((item, index) => {
      if (canonicalJson(storedItems[index]) !== canonicalJson(item)) {
        issues.push('item ' + item.title_id + ' differs from evidence');
      }
    });
  }
  return { ok: issues.length === 0, issues };
}