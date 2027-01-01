export type RekeyStatus = "READY" | "ALREADY_REKEYED" | "CONFLICT" | "SOURCE_MISMATCH" | "DEPENDENCY_BLOCKED" | "INVALID";

export interface RekeyDependencyCounts {
  external_ids_rows: number | null;
  relations: number | null;
  installments: number | null;
  language_tracks: number | null;
  observations: number | null;
  search_state: number | null;
}

export interface RekeyManifestItem {
  work_id: string | null;
  anilist_id: number | null;
  family: "anime" | "manga" | null;
  old_key: string | null;
  new_key: string | null;
  source_snapshot_hash: string;
  status: RekeyStatus;
  dependency_count: number | null;
  dependencies: (RekeyDependencyCounts & { total: number | null; blocking: boolean; references_canonical_key: number }) | null;
  update_scope: string[];
  rollback_key: string | null;
  auto_merge: false;
  issues: string[];
}

export interface RekeyManifest {
  planner_version: string;
  manifest_version: string;
  generated_at: string;
  generation_date: string;
  branch: string | null;
  commit: string | null;
  source_snapshot_sha256: string;
  source_snapshot_exported_at: string | null;
  fresh_works_sha256: string;
  readOnly: true;
  appliesWrites: false;
  requiresBackup: true;
  requiresOwnerApproval: true;
  auto_merge: false;
  rpc: string;
  rollback_rpc: string;
  update_scope: string[];
  total_records: number;
  expected_updated_count: number;
  counts: {
    total: number;
    by_status: Record<RekeyStatus, number>;
    expected_updated_count: number;
    already_rekeyed_count: number;
    blocking_count: number;
    dependencies_provided: boolean;
  };
  has_blocking: boolean;
  items: RekeyManifestItem[];
}

export interface RekeyRpcItem {
  work_id: string;
  old_key: string;
  new_key: string;
  family: "anime" | "manga";
  anilist_id: number;
}

export interface RekeyRpcRequest {
  rpc: string;
  args: { p_manifest_version: string; p_items: RekeyRpcItem[] };
  item_count: number;
  excluded: Array<{ work_id: string | null; status: RekeyStatus }>;
  executed: false;
  readOnly: true;
  appliesWrites: false;
}

export interface RekeyRollbackRpcRequest {
  rpc: string;
  args: { p_manifest_version: string; p_items: RekeyRpcItem[] };
  item_count: number;
  skipped: Array<{ work_id: string | null; manifest_status: RekeyStatus }>;
  executed: false;
  readOnly: true;
  appliesWrites: false;
}

export interface RekeyRollbackItem {
  work_id: string | null;
  anilist_id: number | null;
  family: "anime" | "manga" | null;
  old_key: string | null;
  new_key: string | null;
  manifest_status: RekeyStatus;
  rollback_action: "ROLLBACK" | "SKIPPED";
  rollback_key: string | null;
  source_snapshot_hash: string;
  auto_merge: false;
  issues: string[];
}

export interface RekeyRollbackPlan {
  planner_version: string;
  manifest_version: string;
  source_snapshot_sha256: string;
  rpc: string;
  readOnly: true;
  appliesWrites: false;
  requiresBackup: true;
  requiresOwnerApproval: true;
  auto_merge: false;
  total_records: number;
  rollback_count: number;
  skipped_count: number;
  counts: { ROLLBACK: number; SKIPPED: number };
  items: RekeyRollbackItem[];
}

export interface RekeyVerifyResult {
  ok: boolean;
  issues: string[];
}

export interface RekeyDuplicateReport {
  readOnly: true;
  appliesWrites: false;
  clean: boolean;
  baseline_works: number;
  fresh_works: number;
  duplicates: Array<Record<string, unknown>>;
  occupied: Array<Record<string, unknown>>;
}

export interface RekeyDependencyReport {
  readOnly: true;
  appliesWrites: false;
  dependencies_provided: boolean;
  evidence_complete: boolean;
  works_total: number;
  works_missing_evidence: number;
  works_incomplete_evidence: number;
  works_with_dependencies: number;
  total_dependencies: number;
  clean: boolean;
  issues: string[];
  works: Array<Record<string, unknown>>;
}

export interface RekeySnapshotValidation {
  readOnly: true;
  valid: boolean;
  works_total: number;
  unique_work_ids: number;
  unique_old_keys: number;
  unique_new_keys: number;
  by_family: { anime: number; manga: number };
  invalid_items: number;
  issues: string[];
  items: Array<Record<string, unknown>>;
}

export const REKEY_PLANNER_VERSION: string;
export const REKEY_RPC: string;
export const REKEY_ROLLBACK_RPC: string;
export const REKEY_STATUSES: readonly RekeyStatus[];
export const REKEY_UPDATE_SCOPE: readonly string[];
export const DEPENDENCY_KINDS: readonly string[];
export const MANIFEST_VERSION_RE: RegExp;
export function buildRekeyManifest(
  baseline: { works?: any[]; exportedAt?: string } | any[],
  options?: { fresh?: any[] | { works: any[] }; dependencies?: any; meta?: any },
): RekeyManifest;
export function buildRekeyRpcRequest(manifest: RekeyManifest | null): RekeyRpcRequest;
export function buildRekeyRollbackPlan(manifest: RekeyManifest | null): RekeyRollbackPlan;
export function buildRekeyRollbackRpcRequest(rollbackPlan: RekeyRollbackPlan | null): RekeyRollbackRpcRequest;
export function rebuildManifestForVerification(manifest: RekeyManifest, baseline: { works?: any[] } | any[], options?: { fresh?: any[] | { works: any[] }; dependencies?: any; meta?: any }): RekeyManifest;
export function verifyManifest(manifest: RekeyManifest | null, recomputed: RekeyManifest): RekeyVerifyResult;
export function checkRekeyDuplicates(baseline: { works?: any[] } | any[], options?: { fresh?: any[] | { works: any[] } }): RekeyDuplicateReport;
export function checkRekeyDependencies(baseline: { works?: any[] } | any[], options?: { dependencies?: any }): RekeyDependencyReport;
export function validateRekeySnapshot(baseline: unknown): RekeySnapshotValidation;