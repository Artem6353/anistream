export type FixStatus = 'READY' | 'ALREADY_APPLIED' | 'CONFLICT' | 'SOURCE_MISMATCH' | 'INVALID';
export interface FixPlanRow { title_id: number | null; slug: string; old_episodes_total: number | null; episodes_released: number | null }
export interface FixFreshTitle { id: number; slug: string; episodes_total: number | null; episodes_released: number | null }
export interface FixAuditRow { id?: number | string; title_id: number; operation: string | null; old_episodes_total: number | null; new_episodes_total?: number | null; episodes_released?: number | null }
export interface FixManifestItem { title_id: number | null; slug: string; old_episodes_total: number | null; episodes_released: number | null; proposed_episodes_total: null; rollback_episodes_total: number | null; operation: 'nullify'; status: FixStatus; issues: string[]; notes: string[] }
export interface FixManifestCounts { total: number; expected_updated_count: number; by_status: Record<FixStatus, number>; fresh_provided: boolean; audit_provided: boolean; has_blocking: boolean }
export interface FixManifest {
  manifest_version: string; planner_version: string; generated_at: string; branch: string | null; commit: string | null;
  readOnly: true; appliesWrites: false; requiresBackup: true; requiresOwnerApproval: true;
  operation: 'nullify'; update_scope: string[]; bookkeeping_scope: string[];
  rpc: string; rollback_rpc: string;
  source_plan_generated_at: string | null; source_snapshot_sha256: string;
  fresh_provided: boolean; fresh_titles_sha256: string | null; audit_provided: boolean;
  total_records: number; expected_updated_count: number; has_blocking: boolean;
  counts: FixManifestCounts; items: FixManifestItem[];
}
export interface FixRpcRequest { rpc: string; plan_version: string; manifest_version: string; planner_version: string; source_snapshot_sha256: string; readOnly: true; appliesWrites: false; executed: false; requiresBackup: true; requiresOwnerApproval: true; item_count: number; excluded: Array<{ title_id: number | null; status: FixStatus }>; items: Array<{ title_id: number | null; old_episodes_total: number | null; episodes_released: number | null }> }
export interface FixRollbackItem { title_id: number | null; slug: string; old_episodes_total: number | null; restore_episodes_total: number | null; manifest_status: FixStatus; rollback_action: 'restore-episodes-total' | 'skip' }
export interface FixRollbackPlan { planner_version: string; manifest_version: string; source_snapshot_sha256: string; generated_at: string; readOnly: true; appliesWrites: false; requiresBackup: true; requiresOwnerApproval: true; rpc: string; total_records: number; rollback_count: number; skipped_count: number; items: FixRollbackItem[] }
export interface FixRollbackRpcRequest { rpc: string; plan_version: string; manifest_version: string; planner_version: string; source_snapshot_sha256: string; readOnly: true; appliesWrites: false; executed: false; requiresBackup: true; requiresOwnerApproval: true; item_count: number; skipped: Array<{ title_id: number | null; status: FixStatus }>; items: Array<{ title_id: number | null; episodes_total: number | null }> }
export interface FixManifestMeta { generatedAt?: string; branch?: string | null; commit?: string | null; manifestVersion?: string }
export interface FixManifestOptions { fresh?: FixFreshTitle[] | { titles: FixFreshTitle[] } | null; audit?: FixAuditRow[] | { history: FixAuditRow[] } | null; meta?: FixManifestMeta }
export interface FixPlanValidation { valid: boolean; issues: string[]; total: number; contradictions?: number; readOnly: boolean; appliesWrites: boolean }
export interface FixVerifyResult { ok: boolean; issues: string[] }

export const FIX_PLANNER_VERSION: string;
export const FIX_RPC: string;
export const FIX_ROLLBACK_RPC: string;
export const FIX_STATUSES: readonly FixStatus[];
export const FIX_UPDATE_SCOPE: readonly string[];
export const FIX_BOOKKEEPING_SCOPE: readonly string[];
export const FIX_PLAN_VERSION_RE: RegExp;

export function toPositiveInt(value: unknown): number | null;
export function canonicalJson(value: unknown): string;
export function sha256Hex(text: string): string;
export function validateDryRunPlan(plan: unknown): FixPlanValidation;
export function normalizePlanRows(plan: unknown): FixPlanRow[];
export function normalizeFreshTitles(fresh: unknown): Map<number, FixFreshTitle>;
export function normalizeAuditLatest(audit: unknown): Map<number, { title_id: number; operation: string | null; old_episodes_total: number | null; new_episodes_total: number | null; episodes_released: number | null }>;
export function sourceSnapshotHash(rows: FixPlanRow[]): string;
export function buildFixManifest(plan: unknown, options?: FixManifestOptions): FixManifest;
export function buildFixRpcRequest(manifest: FixManifest): FixRpcRequest;
export function buildFixRollbackPlan(manifest: FixManifest): FixRollbackPlan;
export function buildFixRollbackRpcRequest(rollbackPlan: FixRollbackPlan): FixRollbackRpcRequest;
export function verifyFixManifest(manifest: FixManifest | null, recomputed: FixManifest | null): FixVerifyResult;