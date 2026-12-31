import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Мок Supabase + Storage для Playwright-тестов Comics (spec 10.1, «Playwright с моками»).
 * Граница мока — сетевые вызовы Supabase: Auth, PostgREST (RPC и view) и Storage.
 * Реальный Next-сервер (сборка из .next) обращается к моку по HTTP как к настоящему
 * Supabase; секреты и реальная БД не используются (ключи ниже — фиктивные e2e-строки).
 *
 * Реализовано только то, что вызывают страницы/маршруты Comics:
 *  - Auth: POST /auth/v1/token?grant_type=password, GET /auth/v1/user, POST /auth/v1/logout;
 *  - RPC: comic_pipeline_whoami, comic_pipeline_queue, comic_import_view,
 *         comic_pipeline_audit, comic_review_metadata, comic_review_rights,
 *         comic_review_source_terms, comic_reject_import, comic_publish,
 *         comic_revoke_right, comic_withdraw_publication;
 *  - RLS-подобные проверки ролей и идемпотентность request_key (deduped / REQUEST_KEY_CONFLICT);
 *  - view читателя: comic_public_catalog, comic_public_hosted_chapters,
 *         comic_public_chapter_pages, comic_public_chapter_texts, *_counts;
 *  - Storage: GET /storage/v1/object/comic-pages/<path> (крошечный валидный PNG);
 *  - управление из тестов: GET /__mock/state, POST /__mock/reset.
 */

export const MOCK_PORT = 3231;
export const APP_PORT = 3230;
export const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;
export const APP_BASE = `http://127.0.0.1:${APP_PORT}`;
export const ANON_KEY = 'e2e-anon-key';
export const SERVICE_KEY = 'e2e-service-key';

export const IDS = {
  importId: '11111111-1111-4111-8111-111111111111',
  workId: '22222222-2222-4222-8222-222222222222',
  sourceId: '44444444-4444-4444-8444-444444444444',
  rightHosting: '33333333-3333-4333-8333-333333333333',
  rightTranslation: '55555555-5555-4555-8555-555555555555',
  hostedChapter: '77777777-7777-4777-8777-777777777771',
  textChapter: '77777777-7777-4777-8777-777777777772',
  page1: '88888888-8888-4888-8888-888888888881',
  page2: '88888888-8888-4888-8888-888888888882',
  hiddenPage: '88888888-8888-4888-8888-888888888889',
  verificationId: '99999999-9999-4999-8999-999999999999',
  slug: 'demo-work',
} as const;

/** Валидный PNG 1×1 (декодируется браузером). */
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const STORAGE_PATHS = ['comics/demo-work/ch-001/001.png', 'comics/demo-work/ch-001/002.png'];

export type Role = 'operator' | 'rights_reviewer' | 'publisher';

export interface MockUser {
  id: string;
  email: string;
  password: string;
  roles: Role[];
  displayName: string;
}

export const USERS: Record<'operator' | 'reviewer' | 'publisher' | 'norole', MockUser> = {
  operator: { id: '00000000-0000-4000-8000-0000000000a1', email: 'operator@aninova.test', password: 'pw-operator', roles: ['operator'], displayName: 'Оператор Тест' },
  reviewer: { id: '00000000-0000-4000-8000-0000000000a2', email: 'reviewer@aninova.test', password: 'pw-reviewer', roles: ['rights_reviewer'], displayName: 'Ревьюер Тест' },
  publisher: { id: '00000000-0000-4000-8000-0000000000a3', email: 'publisher@aninova.test', password: 'pw-publisher', roles: ['publisher'], displayName: 'Публикатор Тест' },
  norole: { id: '00000000-0000-4000-8000-0000000000a4', email: 'norole@aninova.test', password: 'pw-norole', roles: [], displayName: 'Без роли' },
};

const ROLE_LABELS: Record<Role, string> = { operator: 'Оператор', rights_reviewer: 'Проверяющий права', publisher: 'Публикатор' };

interface RightRow {
  right_id: string;
  right_key: string;
  permission: 'hosting' | 'translation' | 'metadata';
  status: 'pending_review' | 'approved' | 'rejected';
  rights_holder: string;
  legal_basis: string;
  evidence_ref: string;
  valid_from: string | null;
  valid_until: string;
  territories: string[];
  chapters_all: boolean;
  allowed_chapter_keys: string[];
  language: string;
  notes_internal: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
}

interface SourceRow {
  source_id: string;
  source_key: string;
  source_name: string;
  reading_mode: 'hosted';
  language: string;
  source_url: string;
  terms_url: string | null;
  terms_review_status: 'pending_review' | 'approved' | 'rejected';
  terms_checked_at: string | null;
  terms_reviewed_by: string | null;
  attribution_text: string;
  is_active: boolean;
}

interface ChapterRow {
  chapter_id: string;
  chapter_key: string;
  source_id: string;
  chapter_number_text: string;
  chapter_kind: 'hosted_pages';
  title_ru: string;
  published_at: string;
  availability: 'public' | 'hidden';
  content_kind: 'pages';
  content_registered: boolean;
  verification: { id: string; status: string; rejection_code: string | null } | null;
}

interface EventRow {
  id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  actor_key: string;
  actor_role: string;
  actor_display: string;
  request_key: string;
  from_state: Record<string, unknown> | null;
  to_state: Record<string, unknown> | null;
  reason: string | null;
  details: Record<string, unknown> | null;
  created_at: string;
}

export interface MockState {
  calls: Array<{ fn: string; args: Record<string, unknown>; actor: string | null }>;
  events: EventRow[];
  eventSeq: number;
  importStatus: 'staged' | 'submitted' | 'rejected';
  work: {
    title_ru: string;
    description_ru: string | null;
    kind: string;
    publication_year: number;
    publishing_status: string;
    country_code: string;
    genres: string[];
    cover_url: string | null;
    title_ru_status: string;
    content_rating_status: string;
    content_rating_source: string;
    content_rating_evidence_url: string | null;
    metadata_review_status: 'pending_review' | 'approved' | 'needs_review' | 'rejected';
    publication_status: 'draft' | 'approved' | 'withdrawn';
  };
  rights: RightRow[];
  sources: SourceRow[];
  chapters: ChapterRow[];
  idem: Map<string, { hash: string; result: Record<string, unknown> }>;
  reader: { workVisible: boolean; chapterVisible: boolean; pagesVisible: boolean };
}

function freshState(): MockState {
  return {
    calls: [],
    events: [],
    eventSeq: 0,
    importStatus: 'submitted',
    work: {
      title_ru: 'Демо-работа',
      description_ru: 'Синтетическое описание для e2e.',
      kind: 'manga',
      publication_year: 2026,
      publishing_status: 'ongoing',
      country_code: 'JP',
      genres: ['action', 'drama'],
      cover_url: null,
      title_ru_status: 'editorially_verified',
      content_rating_status: 'verified_non_adult',
      content_rating_source: 'editorial_review',
      content_rating_evidence_url: 'https://docs.example.test/rating',
      metadata_review_status: 'pending_review',
      publication_status: 'draft',
    },
    rights: [
      {
        right_id: IDS.rightHosting,
        right_key: 'rt-hosting',
        permission: 'hosting',
        status: 'pending_review',
        rights_holder: 'ООО «Право-Хостинг»',
        legal_basis: 'Договор № 1',
        evidence_ref: 'https://docs.example.test/hosting.pdf',
        valid_from: '2026-01-01',
        valid_until: '2099-12-31',
        territories: ['RU', 'WORLDWIDE'],
        chapters_all: true,
        allowed_chapter_keys: [],
        language: 'ru',
        notes_internal: 'Синтетические данные',
        reviewed_by: null,
        reviewed_at: null,
      },
      {
        right_id: IDS.rightTranslation,
        right_key: 'rt-translation',
        permission: 'translation',
        status: 'pending_review',
        rights_holder: 'ООО «Право-Перевод»',
        legal_basis: 'Договор № 2',
        evidence_ref: 'https://docs.example.test/translation.pdf',
        valid_from: null,
        valid_until: '2099-12-31',
        territories: ['RU'],
        chapters_all: true,
        allowed_chapter_keys: [],
        language: 'ru',
        notes_internal: null,
        reviewed_by: null,
        reviewed_at: null,
      },
    ],
    sources: [
      {
        source_id: IDS.sourceId,
        source_key: 'src-demo',
        source_name: 'Синтетический источник',
        reading_mode: 'hosted',
        language: 'ru',
        source_url: 'https://publisher.example.test/demo-work',
        terms_url: 'https://publisher.example.test/terms',
        terms_review_status: 'pending_review',
        terms_checked_at: null,
        terms_reviewed_by: null,
        attribution_text: 'Материалы предоставлены синтетическим правообладателем.',
        is_active: true,
      },
    ],
    chapters: [
      {
        chapter_id: IDS.hostedChapter,
        chapter_key: 'ch-001',
        source_id: IDS.sourceId,
        chapter_number_text: '1',
        chapter_kind: 'hosted_pages',
        title_ru: 'Глава 1',
        published_at: '2026-12-20',
        availability: 'hidden',
        content_kind: 'pages',
        content_registered: true,
        verification: { id: IDS.verificationId, status: 'confirmed', rejection_code: null },
      },
    ],
    idem: new Map(),
    reader: { workVisible: true, chapterVisible: true, pagesVisible: true },
  };
}

/* ------------------------------------------------------------------ */
/* Токены и пользователи                                              */
/* ------------------------------------------------------------------ */

function b64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function tokenFor(user: MockUser): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      role: 'authenticated',
      aud: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  );
  return `${header}.${payload}.${b64url('e2e-signature')}`;
}

function userFromToken(token: string): MockUser | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { sub?: string };
    return Object.values(USERS).find((u) => u.id === payload.sub) ?? null;
  } catch {
    return null;
  }
}

function publicUser(user: MockUser): Record<string, unknown> {
  const now = '2026-12-30T00:00:00.000Z';
  return {
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    email_confirmed_at: now,
    phone: '',
    confirmed_at: now,
    last_sign_in_at: now,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    identities: [],
    created_at: now,
    updated_at: now,
    is_anonymous: false,
  };
}

/* ------------------------------------------------------------------ */
/* RPC-логика мока                                                     */
/* ------------------------------------------------------------------ */

type RpcReply = { status: number; body: unknown };

function rpcError(code: string, message: string, details: string | null = null): RpcReply {
  return { status: 400, body: { code, message, details, hint: null } };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

function nowIso(offsetSeq: number): string {
  return new Date(Date.UTC(2026, 11, 30, 12, 0, 0) + offsetSeq * 1000).toISOString();
}

function addEvent(state: MockState, ev: Omit<EventRow, 'id' | 'created_at' | 'actor_key' | 'actor_role' | 'actor_display'>, actor: MockUser | null): void {
  state.eventSeq += 1;
  state.events.push({
    id: `ev-${String(state.eventSeq).padStart(4, '0')}`,
    actor_key: actor ? actor.id : 'system',
    actor_role: actor ? actor.roles[0] ?? 'none' : 'system',
    actor_display: actor ? actor.displayName : 'Система',
    created_at: nowIso(state.eventSeq),
    ...ev,
  });
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const METADATA_PATCH_KEYS = [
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

const RIGHT_PATCH_KEYS = [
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

function applyPatch<T extends object>(target: T, patch: Record<string, unknown>, keys: readonly string[]): void {
  const rec = target as Record<string, unknown>;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) rec[key] = patch[key];
  }
}

function hasRight(state: MockState, permission: RightRow['permission']): boolean {
  return state.rights.some((r) => r.permission === permission && r.status === 'approved');
}

function buildView(state: MockState): Record<string, unknown> {
  return {
    import: {
      id: IDS.importId,
      work_id: IDS.workId,
      import_key: 'imp-demo-1',
      status: state.importStatus,
      imported_by: USERS.operator.id,
      imported_at: '2026-12-30T10:00:00.000Z',
      submitted_at: '2026-12-30T10:05:00.000Z',
      rejected_at: null,
      rejection_reason: null,
      manifest_sha256: '0'.repeat(64),
    },
    work: {
      id: IDS.workId,
      slug: IDS.slug,
      ...state.work,
    },
    sources: state.sources,
    chapters: state.chapters,
    rights: state.rights.map((r) => ({ ...r, work_id: IDS.workId, import_id: IDS.importId, reading_source_id: null, created_at: '2026-12-30T10:00:00.000Z', updated_at: '2026-12-30T10:00:00.000Z' })),
    pages: [
      {
        chapter_key: 'ch-001',
        chapter_id: IDS.hostedChapter,
        page_number: 1,
        storage_path: STORAGE_PATHS[0],
        sha256: 'a'.repeat(64),
        width: 1,
        height: 1,
        format: 'png',
        byte_size: TINY_PNG.length,
      },
      {
        chapter_key: 'ch-001',
        chapter_id: IDS.hostedChapter,
        page_number: 2,
        storage_path: STORAGE_PATHS[1],
        sha256: 'b'.repeat(64),
        width: 1,
        height: 1,
        format: 'png',
        byte_size: TINY_PNG.length,
      },
    ],
  };
}

function queueItem(state: MockState): Record<string, unknown> {
  return {
    work_id: IDS.workId,
    import_id: IDS.importId,
    slug: IDS.slug,
    title_ru: state.work.title_ru,
    import_status: state.importStatus,
    publication_status: state.work.publication_status,
    metadata_review_status: state.work.metadata_review_status,
    rights_pending: state.rights.filter((r) => r.status === 'pending_review').length,
    rights_approved: state.rights.filter((r) => r.status === 'approved').length,
    rights_rejected: state.rights.filter((r) => r.status === 'rejected').length,
    terms_pending: state.sources.filter((s) => s.terms_review_status === 'pending_review').length,
    chapters_verified: state.chapters.filter((c) => c.verification?.status === 'confirmed').length,
    chapters_pending: state.chapters.filter((c) => c.verification?.status === 'pending').length,
    chapters_total: state.chapters.length,
    updated_at: nowIso(state.eventSeq),
  };
}

function handleRpc(state: MockState, fn: string, args: Record<string, unknown>, actor: MockUser | null, isService: boolean): RpcReply {
  state.calls.push({ fn, args, actor: actor ? actor.email : isService ? 'service_role' : 'anon' });

  if (fn === 'comic_pipeline_whoami') {
    if (!actor) return rpcError('42501', 'AUTH_REQUIRED');
    const display_names: Record<string, string> = {};
    for (const role of actor.roles) display_names[role] = ROLE_LABELS[role];
    return { status: 200, body: { user_id: actor.id, roles: actor.roles, display_names } };
  }

  const roleOf = actor ? actor.roles : [];
  const requireRole = (...allowed: Role[]): RpcReply | null => {
    if (!actor) return rpcError('42501', 'AUTH_REQUIRED');
    if (roleOf.length === 0 || !allowed.some((r) => roleOf.includes(r))) return rpcError('42501', 'ROLE_REQUIRED');
    return null;
  };

  switch (fn) {
    case 'comic_pipeline_queue': {
      const denied = requireRole('rights_reviewer', 'publisher');
      if (denied) return denied;
      const filter = str(args.p_filter) ?? 'review';
      const items = filter === 'published' && state.work.publication_status !== 'approved' ? [] : filter === 'review' && state.work.publication_status === 'approved' ? [] : [queueItem(state)];
      return { status: 200, body: { items, total: items.length } };
    }
    case 'comic_import_view': {
      const denied = requireRole('operator', 'rights_reviewer', 'publisher');
      if (denied) return denied;
      if (args.p_import_id !== IDS.importId) return rpcError('P0002', 'NOT_FOUND');
      return { status: 200, body: buildView(state) };
    }
    case 'comic_pipeline_audit': {
      const denied = requireRole('operator', 'rights_reviewer', 'publisher');
      if (denied) return denied;
      if (args.p_work_id !== IDS.workId) return rpcError('P0002', 'NOT_FOUND');
      const limit = typeof args.p_limit === 'number' ? args.p_limit : 100;
      return { status: 200, body: { events: [...state.events].reverse().slice(0, limit) } };
    }
    default:
      break;
  }

  /* Мутирующие RPC: сначала идемпотентность request_key, затем проверки. */
  const requestKey = str(args.p_request_key);
  if (!requestKey) return rpcError('22023', 'INVALID_ARGUMENT', 'p_request_key');
  const hash = stableStringify({ fn, args });
  const seen = state.idem.get(requestKey);
  if (seen) {
    if (seen.hash !== hash) return rpcError('23505', 'REQUEST_KEY_CONFLICT', 'request_key reused with different payload');
    return { status: 200, body: { ...seen.result, deduped: true } };
  }

  let reply: RpcReply;
  switch (fn) {
    case 'comic_review_metadata': {
      const denied = requireRole('rights_reviewer');
      if (denied) return denied;
      if (state.work.metadata_review_status === 'approved') return rpcError('55000', 'ALREADY_REVIEWED');
      const decision = str(args.p_decision) ?? '';
      if (decision !== 'approve' && decision !== 'needs_review' && decision !== 'reject') return rpcError('22023', 'INVALID_ARGUMENT', 'p_decision');
      const from = { metadata_review_status: state.work.metadata_review_status };
      if (decision === 'approve') {
        applyPatch(state.work, asRecord(args.p_patch), METADATA_PATCH_KEYS);
        state.work.metadata_review_status = 'approved';
      } else if (decision === 'needs_review') {
        state.work.metadata_review_status = 'needs_review';
      } else {
        state.work.metadata_review_status = 'rejected';
      }
      addEvent(state, {
        entity_type: 'import',
        entity_id: IDS.importId,
        action: decision === 'approve' ? 'metadata_approved' : decision === 'reject' ? 'metadata_rejected' : 'metadata_needs_review',
        request_key: requestKey,
        from_state: from,
        to_state: { metadata_review_status: state.work.metadata_review_status },
        reason: str(args.p_reason),
        details: null,
      }, actor);
      reply = { status: 200, body: { import_id: IDS.importId, work_id: IDS.workId, decision, metadata_review_status: state.work.metadata_review_status } };
      break;
    }
    case 'comic_review_rights': {
      const denied = requireRole('rights_reviewer');
      if (denied) return denied;
      const right = state.rights.find((r) => r.right_id === args.p_right_id);
      if (!right) return rpcError('P0002', 'NOT_FOUND');
      if (right.status !== 'pending_review') return rpcError('55000', 'ALREADY_REVIEWED');
      const decision = str(args.p_decision) ?? '';
      if (decision !== 'approve' && decision !== 'reject') return rpcError('22023', 'INVALID_ARGUMENT', 'p_decision');
      const from = { status: right.status };
      if (decision === 'approve') {
        applyPatch(right, asRecord(args.p_patch), RIGHT_PATCH_KEYS);
        right.status = 'approved';
      } else {
        right.status = 'rejected';
      }
      right.reviewed_by = actor ? actor.id : null;
      right.reviewed_at = nowIso(state.eventSeq + 1);
      addEvent(state, {
        entity_type: 'comic_right',
        entity_id: right.right_id,
        action: decision === 'approve' ? 'rights_approved' : 'rights_rejected',
        request_key: requestKey,
        from_state: from,
        to_state: { status: right.status },
        reason: str(args.p_reason),
        details: { permission: right.permission },
      }, actor);
      reply = { status: 200, body: { right_id: right.right_id, work_id: IDS.workId, decision, status: right.status } };
      break;
    }
    case 'comic_review_source_terms': {
      const denied = requireRole('rights_reviewer');
      if (denied) return denied;
      const source = state.sources.find((s) => s.source_id === args.p_source_id);
      if (!source) return rpcError('P0002', 'NOT_FOUND');
      const decision = str(args.p_decision) ?? '';
      if (decision !== 'approve' && decision !== 'reject') return rpcError('22023', 'INVALID_ARGUMENT', 'p_decision');
      const from = { terms_review_status: source.terms_review_status };
      if (decision === 'approve') {
        const url = str(args.p_terms_url);
        if (!url || !/^https:\/\//.test(url)) return rpcError('22023', 'INVALID_ARGUMENT', 'p_terms_url');
        source.terms_review_status = 'approved';
        source.terms_url = url;
      } else {
        source.terms_review_status = 'rejected';
      }
      source.terms_checked_at = nowIso(state.eventSeq + 1);
      source.terms_reviewed_by = actor ? actor.id : null;
      addEvent(state, {
        entity_type: 'comic_source',
        entity_id: source.source_id,
        action: decision === 'approve' ? 'source_terms_approved' : 'source_terms_rejected',
        request_key: requestKey,
        from_state: from,
        to_state: { terms_review_status: source.terms_review_status },
        reason: str(args.p_reason),
        details: null,
      }, actor);
      reply = { status: 200, body: { source_id: source.source_id, decision, terms_review_status: source.terms_review_status } };
      break;
    }
    case 'comic_reject_import': {
      const denied = requireRole('rights_reviewer');
      if (denied) return denied;
      if (args.p_import_id !== IDS.importId) return rpcError('P0002', 'NOT_FOUND');
      if (state.importStatus !== 'staged' && state.importStatus !== 'submitted') return rpcError('55000', 'INVALID_STATE');
      const from = { import_status: state.importStatus };
      state.importStatus = 'rejected';
      for (const right of state.rights) if (right.status === 'pending_review') right.status = 'rejected';
      for (const chapter of state.chapters) if (chapter.verification?.status === 'pending') chapter.verification = { ...chapter.verification, status: 'cancelled', rejection_code: 'IMPORT_REJECTED' };
      addEvent(state, {
        entity_type: 'import',
        entity_id: IDS.importId,
        action: 'import_rejected',
        request_key: requestKey,
        from_state: from,
        to_state: { import_status: 'rejected' },
        reason: str(args.p_reason),
        details: null,
      }, actor);
      reply = { status: 200, body: { import_id: IDS.importId, status: 'rejected' } };
      break;
    }
    case 'comic_publish': {
      const denied = requireRole('publisher');
      if (denied) return denied;
      if (args.p_work_id !== IDS.workId) return rpcError('P0002', 'NOT_FOUND');
      if (state.work.publication_status === 'approved') return rpcError('55000', 'ALREADY_PUBLISHED');
      const gates: string[] = [];
      if (state.work.metadata_review_status !== 'approved') gates.push('metadata_review_pending');
      if (!hasRight(state, 'translation')) gates.push('translation_right_missing');
      if (!hasRight(state, 'hosting')) gates.push('hosting_right_missing');
      if (state.sources.some((s) => s.terms_review_status !== 'approved')) gates.push('source_terms_not_approved');
      if (state.chapters.some((c) => c.verification?.status !== 'confirmed')) gates.push('content_not_verified');
      if (gates.length > 0) return rpcError('55000', 'GATE_FAILED', stableStringify(gates));
      const from = { publication_status: state.work.publication_status };
      state.work.publication_status = 'approved';
      for (const chapter of state.chapters) chapter.availability = 'public';
      state.reader.chapterVisible = true;
      state.reader.pagesVisible = true;
      addEvent(state, {
        entity_type: 'work',
        entity_id: IDS.workId,
        action: 'work_published',
        request_key: requestKey,
        from_state: from,
        to_state: { publication_status: 'approved' },
        reason: null,
        details: { work_published: true, published_chapters: state.chapters.length },
      }, actor);
      reply = { status: 200, body: { work_id: IDS.workId, status: 'approved', published_chapters: state.chapters.length, hidden_chapters: 0 } };
      break;
    }
    case 'comic_revoke_right': {
      const denied = requireRole('rights_reviewer', 'publisher');
      if (denied) return denied;
      const right = state.rights.find((r) => r.right_id === args.p_right_id);
      if (!right) return rpcError('P0002', 'NOT_FOUND');
      if (right.status !== 'approved') return rpcError('55000', 'INVALID_STATE');
      const from = { status: right.status };
      right.status = 'rejected';
      let withdrawn = false;
      if (state.work.publication_status === 'approved') {
        state.work.publication_status = 'withdrawn';
        withdrawn = true;
      }
      for (const chapter of state.chapters) chapter.availability = 'hidden';
      if (right.permission === 'hosting') {
        /* Отзыв hosting-права: hosted-главы и страницы исчезают из публичных view. */
        state.reader.chapterVisible = false;
        state.reader.pagesVisible = false;
      }
      addEvent(state, {
        entity_type: 'comic_right',
        entity_id: right.right_id,
        action: 'right_revoked',
        request_key: requestKey,
        from_state: from,
        to_state: { status: 'rejected', withdrawn },
        reason: str(args.p_reason),
        details: { permission: right.permission, withdrawn },
      }, actor);
      if (withdrawn) {
        addEvent(state, {
          entity_type: 'work',
          entity_id: IDS.workId,
          action: 'publication_withdrawn',
          request_key: requestKey,
          from_state: { publication_status: 'approved' },
          to_state: { publication_status: 'withdrawn' },
          reason: str(args.p_reason),
          details: null,
        }, actor);
      }
      reply = { status: 200, body: { right_id: right.right_id, work_id: IDS.workId, status: 'rejected', withdrawn } };
      break;
    }
    case 'comic_withdraw_publication': {
      const denied = requireRole('publisher');
      if (denied) return denied;
      if (args.p_work_id !== IDS.workId) return rpcError('P0002', 'NOT_FOUND');
      if (state.work.publication_status !== 'approved') return rpcError('55000', 'NOT_PUBLISHED');
      const from = { publication_status: state.work.publication_status };
      state.work.publication_status = 'withdrawn';
      for (const chapter of state.chapters) chapter.availability = 'hidden';
      addEvent(state, {
        entity_type: 'work',
        entity_id: IDS.workId,
        action: 'publication_withdrawn',
        request_key: requestKey,
        from_state: from,
        to_state: { publication_status: 'withdrawn' },
        reason: str(args.p_reason),
        details: null,
      }, actor);
      reply = { status: 200, body: { work_id: IDS.workId, status: 'withdrawn' } };
      break;
    }
    default:
      return rpcError('42883', 'NOT_FOUND', `unknown rpc ${fn}`);
  }

  if (reply.status === 200) {
    const result = reply.body as Record<string, unknown>;
    state.idem.set(requestKey, { hash, result });
    return { status: 200, body: { ...result, deduped: false } };
  }
  return reply;
}

/* ------------------------------------------------------------------ */
/* Публичные view для читателя                                         */
/* ------------------------------------------------------------------ */

function catalogRow(state: MockState): Record<string, unknown> {
  return {
    id: IDS.workId,
    slug: IDS.slug,
    title_ru: state.work.title_ru,
    kind: state.work.kind,
    publication_year: state.work.publication_year,
    publishing_status: state.work.publishing_status,
    description_ru: state.work.description_ru,
    cover_url: null,
    total_chapters_known: 2,
    volumes_known: null,
    genres: state.work.genres,
    release_date: null,
    release_date_precision: 'unknown',
    published_at: '2026-12-30T00:00:00Z',
    updated_at: '2026-12-30T00:00:00Z',
    country_code: state.work.country_code,
    search_aliases: null,
    source_anime_count: 0,
    role: 'source',
  };
}

function hostedChapterRows(state: MockState): Record<string, unknown>[] {
  if (!state.reader.chapterVisible) return [];
  return [
    {
      id: IDS.hostedChapter,
      work_id: IDS.workId,
      chapter_number: 1,
      chapter_number_text: '1',
      chapter_kind: 'regular',
      volume_number: null,
      volume_text: null,
      title_ru: 'Глава 1. Начало',
      language: 'ru',
      page_count: 2,
      published_at: '2026-12-20T00:00:00Z',
      reading_source_id: IDS.sourceId,
      source_name: 'Синтетический источник',
      attribution_text: 'Материалы предоставлены синтетическим правообладателем.',
      reading_mode: 'licensed_hosted',
      reading_url: null,
      content_type: 'images',
      word_count: 0,
    },
    {
      id: IDS.textChapter,
      work_id: IDS.workId,
      chapter_number: 2,
      chapter_number_text: '2',
      chapter_kind: 'regular',
      volume_number: null,
      volume_text: null,
      title_ru: 'Глава 2. Текст',
      language: 'ru',
      page_count: 0,
      published_at: '2026-12-21T00:00:00Z',
      reading_source_id: IDS.sourceId,
      source_name: 'Синтетический источник',
      attribution_text: 'Материалы предоставлены синтетическим правообладателем.',
      reading_mode: 'licensed_hosted',
      reading_url: null,
      content_type: 'text',
      word_count: 5,
    },
  ];
}

function pageRows(state: MockState): Record<string, unknown>[] {
  if (!state.reader.pagesVisible) return [];
  return [
    { id: IDS.page1, chapter_id: IDS.hostedChapter, work_id: IDS.workId, page_number: 1, width: 1, height: 1, format: 'png', byte_size: TINY_PNG.length, checksum_sha256: 'a'.repeat(64) },
    { id: IDS.page2, chapter_id: IDS.hostedChapter, work_id: IDS.workId, page_number: 2, width: 1, height: 1, format: 'png', byte_size: TINY_PNG.length, checksum_sha256: 'b'.repeat(64) },
  ];
}

function storedPageRows(state: MockState): Record<string, unknown>[] {
  if (!state.reader.pagesVisible) return [];
  return [
    { id: IDS.page1, storage_path: STORAGE_PATHS[0], format: 'png', byte_size: TINY_PNG.length },
    { id: IDS.page2, storage_path: STORAGE_PATHS[1], format: 'png', byte_size: TINY_PNG.length },
  ];
}

function eqFilter(rows: Record<string, unknown>[], params: URLSearchParams, keys: string[]): Record<string, unknown>[] {
  let out = rows;
  for (const key of keys) {
    const raw = params.get(key);
    if (raw && raw.startsWith('eq.')) {
      const expected = raw.slice(3);
      out = out.filter((r) => String(r[key]) === expected);
    }
  }
  return out;
}

function handleRestGet(state: MockState, table: string, params: URLSearchParams): Record<string, unknown>[] {
  switch (table) {
    case 'comic_public_catalog': {
      const rows = state.reader.workVisible ? [catalogRow(state)] : [];
      return eqFilter(rows, params, ['slug', 'id']);
    }
    case 'comic_public_hosted_chapters':
      return eqFilter(hostedChapterRows(state), params, ['work_id', 'id']);
    case 'comic_public_chapters':
      return [];
    case 'comic_public_chapter_pages':
      return eqFilter(pageRows(state), params, ['id', 'chapter_id']);
    case 'comic_chapter_pages':
      return eqFilter(storedPageRows(state), params, ['id', 'chapter_id']);
    case 'comic_public_chapter_texts': {
      if (!state.reader.pagesVisible) return [];
      const rows = [
        {
          chapter_id: IDS.textChapter,
          work_id: IDS.workId,
          language: 'ru',
          format: 'markdown',
          content: '# Глава 2\n\nСинтетический текст для e2e-читателя.',
          char_count: 48,
          word_count: 5,
          updated_at: '2026-12-21T00:00:00Z',
        },
      ];
      return eqFilter(rows, params, ['chapter_id', 'work_id']);
    }
    case 'comic_public_kind_counts':
      return [{ kind: 'manga', work_count: 1 }];
    case 'comic_public_genre_counts':
      return [{ genre: 'drama', work_count: 1 }];
    default:
      return [];
  }
}

/* ------------------------------------------------------------------ */
/* HTTP-сервер                                                         */
/* ------------------------------------------------------------------ */

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(Buffer.byteLength(text)), ...extraHeaders });
  res.end(text);
}

export interface ComicsMock {
  base: string;
  state: MockState;
  reset: () => void;
  close: () => Promise<void>;
}

export async function startComicsMock(): Promise<ComicsMock> {
  let state = freshState();

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', MOCK_BASE);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';
      const apikey = String(req.headers['apikey'] ?? '');
      const authHeader = String(req.headers['authorization'] ?? '');
      const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const isAnon = bearer === ANON_KEY;
      const isService = bearer === SERVICE_KEY;
      const actor = isAnon || isService ? null : userFromToken(bearer);

      /* --- Управление из тестов --- */
      if (pathname === '/__mock/state') {
        sendJson(res, 200, {
          calls: state.calls,
          events: state.events,
          importStatus: state.importStatus,
          work: state.work,
          rights: state.rights.map((r) => ({ right_id: r.right_id, permission: r.permission, status: r.status, territories: r.territories, valid_until: r.valid_until })),
          sources: state.sources.map((s) => ({ source_id: s.source_id, terms_review_status: s.terms_review_status, terms_url: s.terms_url })),
          chapters: state.chapters.map((c) => ({ chapter_id: c.chapter_id, availability: c.availability })),
          reader: state.reader,
          idemKeys: [...state.idem.keys()],
        });
        return;
      }
      if (pathname === '/__mock/reset' && method === 'POST') {
        state = freshState();
        sendJson(res, 200, { ok: true });
        return;
      }

      /* --- Auth (GoTrue) --- */
      if (pathname === '/auth/v1/token' && method === 'POST') {
        const raw = await readBody(req);
        let email = '';
        let password = '';
        try {
          const parsed = JSON.parse(raw) as { email?: string; password?: string };
          email = typeof parsed.email === 'string' ? parsed.email : '';
          password = typeof parsed.password === 'string' ? parsed.password : '';
        } catch {
          /* пустое тело → invalid_grant ниже */
        }
        const user = Object.values(USERS).find((u) => u.email === email && u.password === password);
        if (!user) {
          sendJson(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials', message: 'Invalid login credentials', error: 'invalid_grant', error_description: 'Invalid login credentials' });
          return;
        }
        state.calls.push({ fn: 'auth.signInWithPassword', args: { email }, actor: email });
        sendJson(res, 200, {
          access_token: tokenFor(user),
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          refresh_token: `refresh-${user.id}`,
          user: publicUser(user),
        });
        return;
      }
      if (pathname === '/auth/v1/user' && method === 'GET') {
        if (!actor || !apikey) {
          sendJson(res, 401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT: unable to parse or verify signature', message: 'invalid JWT' });
          return;
        }
        sendJson(res, 200, publicUser(actor));
        return;
      }
      if (pathname === '/auth/v1/logout' && method === 'POST') {
        res.writeHead(204);
        res.end();
        return;
      }

      /* --- PostgREST RPC --- */
      if (pathname.startsWith('/rest/v1/rpc/') && method === 'POST') {
        if (!apikey) {
          sendJson(res, 401, { code: '42501', message: 'No API key found in request', details: null, hint: null });
          return;
        }
        const fn = pathname.slice('/rest/v1/rpc/'.length);
        const raw = await readBody(req);
        let args: Record<string, unknown> = {};
        try {
          args = asRecord(raw ? JSON.parse(raw) : {});
        } catch {
          sendJson(res, 400, { code: '22023', message: 'INVALID_ARGUMENT', details: 'invalid json body', hint: null });
          return;
        }
        const reply = handleRpc(state, fn, args, actor, isService);
        sendJson(res, reply.status, reply.body);
        return;
      }

      /* --- PostgREST view (GET) --- */
      if (pathname.startsWith('/rest/v1/') && method === 'GET') {
        if (!apikey) {
          sendJson(res, 401, { code: '42501', message: 'No API key found in request', details: null, hint: null });
          return;
        }
        const table = pathname.slice('/rest/v1/'.length);
        const rows = handleRestGet(state, table, url.searchParams);
        const prefer = String(req.headers['prefer'] ?? '');
        const headers: Record<string, string> = {};
        if (prefer.includes('count=exact')) {
          headers['Content-Range'] = rows.length > 0 ? `0-${rows.length - 1}/${rows.length}` : '*/0';
        }
        sendJson(res, 200, rows, headers);
        return;
      }

      /* --- Storage (приватный bucket comic-pages) --- */
      if (pathname.startsWith('/storage/v1/object/') && method === 'GET') {
        const rest = decodeURIComponent(pathname.slice('/storage/v1/object/'.length));
        const [bucket, ...pathParts] = rest.split('/');
        const objectPath = pathParts.join('/');
        if (!isService && !actor) {
          sendJson(res, 403, { statusCode: '403', error: 'Unauthorized', message: 'Invalid key' });
          return;
        }
        if (bucket !== 'comic-pages' || !STORAGE_PATHS.includes(objectPath) || !state.reader.pagesVisible) {
          sendJson(res, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(TINY_PNG.length) });
        res.end(TINY_PNG);
        return;
      }

      sendJson(res, 404, { message: `mock: ${method} ${pathname} not mocked` });
    })().catch((err: unknown) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(err));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(MOCK_PORT, '127.0.0.1', () => resolve());
  });

  return {
    base: MOCK_BASE,
    get state() {
      return state;
    },
    reset: () => {
      state = freshState();
    },
    close: () =>
      new Promise<void>((resolve) => {
        (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/* ------------------------------------------------------------------ */
/* Запуск Next-сервера с env мока                                      */
/* ------------------------------------------------------------------ */

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function startComicsApp(): Promise<ChildProcess> {
  /* CSP хранится в routes-manifest.json с момента сборки. Если сборка сделана без
     COMICS_E2E_LOCAL_HTTP=1, upgrade-insecure-requests апгрейдит form POST к
     http://127.0.0.1 до https и CSP form-action 'self' блокирует формы админки. */
  const manifestPath = path.join(process.cwd(), '.next', 'routes-manifest.json');
  let manifest: string;
  try {
    manifest = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    throw new Error(`Нет сборки .next (routes-manifest.json): сначала COMICS_E2E_LOCAL_HTTP=1 npm run build (${String(err)})`);
  }
  if (manifest.includes('upgrade-insecure-requests')) {
    throw new Error(
      'Сборка .next сделана без COMICS_E2E_LOCAL_HTTP=1: CSP upgrade-insecure-requests блокирует формы админки по HTTP. ' +
        'Пересоберите: COMICS_E2E_LOCAL_HTTP=1 npm run build (PowerShell: $env:COMICS_E2E_LOCAL_HTTP=\'1\'; npm run build).',
    );
  }
  const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [nextBin, 'start', '-p', String(APP_PORT)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: MOCK_BASE,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_KEY,
      NEXT_PUBLIC_SUPABASE_URL_ANON_KEY: '',
      SUPABASE_SERVICE_KEY: SERVICE_KEY,
      SUPABASE_SERVICE_ROLE_KEY: '',
      COMICS_EMBED_FRAME_ORIGINS: '',
      /* Legacy-вход по ADMIN_TOKEN в e2e выключен */
      ADMIN_TOKEN: '',
    },
    stdio: 'ignore',
    windowsHide: true,
  });

  const started = Date.now();
  let detail = 'нет ответа';
  while (Date.now() - started < 60_000) {
    if (child.exitCode !== null) throw new Error(`Next-сервер e2e завершился с кодом ${child.exitCode} (порт ${APP_PORT} занят?)`);
    try {
      const res = await fetch(`${APP_BASE}/api/comics`);
      if (res.ok) {
        const body = (await res.json()) as { available?: boolean };
        if (body.available === true) return child;
        detail = 'порт отвечает, но available!=true (старая сборка или занят другим сервером?)';
      } else {
        detail = `HTTP ${res.status}`;
      }
    } catch (err) {
      detail = String(err);
    }
    await delay(300);
  }
  child.kill();
  throw new Error(`Next-сервер ${APP_BASE} не поднялся за 60 с: ${detail}`);
}

export async function stopComicsApp(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill();
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    if (child.exitCode !== null) break;
    await delay(150);
  }
  /* Дожидаемся освобождения порта, чтобы следующий spec-файл поднял сервер без EADDRINUSE. */
  while (Date.now() - started < 10_000) {
    try {
      await fetch(`${APP_BASE}/api/comics`, { signal: AbortSignal.timeout(500) });
      await delay(150);
    } catch {
      break;
    }
  }
}

/** POST в API админки с cookie сессии (собирает Cookie из контекста Playwright). */
export interface CookieLike {
  name: string;
  value: string;
}

export function cookieHeader(cookies: CookieLike[]): string {
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}