import { isUuid } from './admin';

/**
 * Формы /admin/comics → вызовы пользовательских RPC (spec 4.3, 8.3).
 * Чистый модуль без сети: окончательная валидация всё равно в БД, здесь —
 * типы/длины/обязательность до RPC (шаг 3 spec 8.3).
 */

export interface ActionPlan {
  rpc: string;
  args: Record<string, unknown>;
  /** Куда вернуть браузер после успеха (PRG). Только /admin/comics*. */
  redirect: string;
}

export type PlanResult = { ok: true; plan: ActionPlan } | { ok: false; detail: string };

export const ADMIN_ACTIONS = [
  'metadata',
  'rights',
  'terms',
  'reject-import',
  'publish',
  'revoke-right',
  'withdraw',
] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

export const METADATA_PATCH_KEYS = [
  'title_ru',
  'description_ru',
  'kind',
  'publication_year',
  'publishing_status',
  'country_code',
  'genres',
  'title_ru_status',
  'content_rating_status',
  'content_rating_source',
  'content_rating_evidence_url',
  'cover_url',
] as const;

export const RIGHTS_PATCH_KEYS = [
  'rights_holder',
  'legal_basis',
  'evidence_ref',
  'valid_from',
  'valid_until',
  'territories',
  'chapters_all',
  'allowed_chapter_keys',
  'language',
  'notes_internal',
] as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_REASON = 8;
const MAX_REASON = 500;

function field(form: Record<string, string>, key: string): string {
  const v = form[key];
  return typeof v === 'string' ? v.trim() : '';
}

function csv(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function readRequestKey(form: Record<string, string>): string | null {
  const key = field(form, 'request_key');
  return key.length >= 8 && key.length <= 120 ? key : null;
}

function checkReason(reason: string, required: boolean): string | null {
  if (!reason) return required ? 'reason_required' : null;
  if (reason.length < MIN_REASON || reason.length > MAX_REASON) return 'reason_length';
  return null;
}

function cardRedirect(form: Record<string, string>): string {
  const importId = field(form, 'import_id');
  return isUuid(importId) ? `/admin/comics/${importId}` : '/admin/comics';
}

function workRedirect(form: Record<string, string>): string {
  const importId = field(form, 'import_id');
  if (isUuid(importId)) return `/admin/comics/${importId}`;
  const workId = field(form, 'work_id');
  if (isUuid(workId)) return `/admin/comics/audit/${workId}`;
  return '/admin/comics';
}

function fail(detail: string): PlanResult {
  return { ok: false, detail };
}

/** p_patch для comic_review_metadata: только непустые поля из allowlist. */
function buildMetadataPatch(form: Record<string, string>): { ok: true; patch: Record<string, unknown> } | { ok: false; detail: string } {
  const patch: Record<string, unknown> = {};
  for (const key of METADATA_PATCH_KEYS) {
    const raw = field(form, key);
    if (!raw) continue;
    if (key === 'genres') {
      patch.genres = csv(raw);
      continue;
    }
    if (key === 'publication_year') {
      if (!/^\d{4}$/.test(raw)) return { ok: false, detail: 'publication_year' };
      patch.publication_year = Number(raw);
      continue;
    }
    patch[key] = raw;
  }
  return { ok: true, patch };
}

/** p_patch для comic_review_rights: только непустые поля из allowlist. */
function buildRightsPatch(form: Record<string, string>): { ok: true; patch: Record<string, unknown> } | { ok: false; detail: string } {
  const patch: Record<string, unknown> = {};
  for (const key of RIGHTS_PATCH_KEYS) {
    const raw = field(form, key);
    if (key === 'chapters_all') {
      if (!raw) continue;
      const low = raw.toLowerCase();
      if (low === 'true' || low === 'on' || low === '1') patch.chapters_all = true;
      else if (low === 'false' || low === '0') patch.chapters_all = false;
      else return { ok: false, detail: 'chapters_all' };
      continue;
    }
    if (key === 'territories') {
      if (raw) patch.territories = csv(raw);
      continue;
    }
    if (key === 'allowed_chapter_keys') {
      if (raw) patch.allowed_chapter_keys = csv(raw);
      else if (patch.chapters_all === false) patch.allowed_chapter_keys = [];
      continue;
    }
    if (key === 'valid_from' || key === 'valid_until') {
      if (!raw) continue;
      if (!DATE_RE.test(raw)) return { ok: false, detail: key };
      patch[key] = raw;
      continue;
    }
    if (!raw) continue;
    patch[key] = raw;
  }
  return { ok: true, patch };
}

export function buildActionPlan(action: string, form: Record<string, string>): PlanResult {
  const requestKey = readRequestKey(form);
  if (!requestKey) return fail('request_key');

  switch (action) {
    case 'metadata': {
      const importId = field(form, 'import_id');
      if (!isUuid(importId)) return fail('import_id');
      const decision = field(form, 'decision');
      if (decision !== 'approve' && decision !== 'reject' && decision !== 'needs_review') return fail('decision');
      const reason = field(form, 'reason');
      const reasonIssue = checkReason(reason, decision !== 'approve');
      if (reasonIssue) return fail(reasonIssue);
      const built = buildMetadataPatch(form);
      if (!built.ok) return fail(built.detail);
      return {
        ok: true,
        plan: {
          rpc: 'comic_review_metadata',
          args: {
            p_import_id: importId,
            p_decision: decision,
            p_patch: built.patch,
            p_reason: reason || null,
            p_request_key: requestKey,
          },
          redirect: `/admin/comics/${importId}`,
        },
      };
    }

    case 'rights': {
      const rightId = field(form, 'right_id');
      if (!isUuid(rightId)) return fail('right_id');
      const decision = field(form, 'decision');
      if (decision !== 'approve' && decision !== 'reject') return fail('decision');
      const reason = field(form, 'reason');
      const reasonIssue = checkReason(reason, decision === 'reject');
      if (reasonIssue) return fail(reasonIssue);
      const built = buildRightsPatch(form);
      if (!built.ok) return fail(built.detail);
      return {
        ok: true,
        plan: {
          rpc: 'comic_review_rights',
          args: {
            p_right_id: rightId,
            p_decision: decision,
            p_patch: built.patch,
            p_reason: reason || null,
            p_request_key: requestKey,
          },
          redirect: cardRedirect(form),
        },
      };
    }

    case 'terms': {
      const sourceId = field(form, 'source_id');
      if (!isUuid(sourceId)) return fail('source_id');
      const decision = field(form, 'decision');
      if (decision !== 'approve' && decision !== 'reject') return fail('decision');
      const termsUrl = field(form, 'terms_url');
      const reason = field(form, 'reason');
      if (decision === 'approve') {
        if (!termsUrl.startsWith('https://') || termsUrl.length > 500) return fail('terms_url');
        if (termsUrl.length < 8) return fail('terms_url');
      } else if (termsUrl && (!termsUrl.startsWith('https://') || termsUrl.length > 500)) {
        return fail('terms_url');
      }
      const reasonIssue = checkReason(reason, decision === 'reject');
      if (reasonIssue) return fail(reasonIssue);
      return {
        ok: true,
        plan: {
          rpc: 'comic_review_source_terms',
          args: {
            p_source_id: sourceId,
            p_decision: decision,
            p_terms_url: termsUrl || null,
            p_reason: reason || null,
            p_request_key: requestKey,
          },
          redirect: cardRedirect(form),
        },
      };
    }

    case 'reject-import': {
      const importId = field(form, 'import_id');
      if (!isUuid(importId)) return fail('import_id');
      const reason = field(form, 'reason');
      const reasonIssue = checkReason(reason, true);
      if (reasonIssue) return fail(reasonIssue);
      return {
        ok: true,
        plan: {
          rpc: 'comic_reject_import',
          args: { p_import_id: importId, p_reason: reason, p_request_key: requestKey },
          redirect: `/admin/comics/${importId}`,
        },
      };
    }

    case 'publish': {
      const workId = field(form, 'work_id');
      if (!isUuid(workId)) return fail('work_id');
      return {
        ok: true,
        plan: {
          rpc: 'comic_publish',
          args: { p_work_id: workId, p_request_key: requestKey },
          redirect: workRedirect(form),
        },
      };
    }

    case 'revoke-right': {
      const rightId = field(form, 'right_id');
      if (!isUuid(rightId)) return fail('right_id');
      const reason = field(form, 'reason');
      const reasonIssue = checkReason(reason, true);
      if (reasonIssue) return fail(reasonIssue);
      return {
        ok: true,
        plan: {
          rpc: 'comic_revoke_right',
          args: { p_right_id: rightId, p_reason: reason, p_request_key: requestKey },
          redirect: cardRedirect(form),
        },
      };
    }

    case 'withdraw': {
      const workId = field(form, 'work_id');
      if (!isUuid(workId)) return fail('work_id');
      const reason = field(form, 'reason');
      const reasonIssue = checkReason(reason, true);
      if (reasonIssue) return fail(reasonIssue);
      return {
        ok: true,
        plan: {
          rpc: 'comic_withdraw_publication',
          args: { p_work_id: workId, p_reason: reason, p_request_key: requestKey },
          redirect: workRedirect(form),
        },
      };
    }

    default:
      return fail('unknown_action');
  }
}

export function isAdminAction(action: string): action is AdminAction {
  return (ADMIN_ACTIONS as readonly string[]).includes(action);
}