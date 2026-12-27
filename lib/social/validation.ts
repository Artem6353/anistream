import { isValidKind, isValidWorkId, type WorkKind } from '@/lib/account/library';

/** Общие контракты направления B (социалка, отзывы, жалобы, рекомендации). */

export const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,23}$/;
export const REVIEW_SORTS = ['new', 'rating', 'helpful'] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];
export const REPORT_TARGETS = ['review', 'comment', 'profile', 'club', 'club_post'] as const;
export type ReportTarget = (typeof REPORT_TARGETS)[number];
export const REPORT_REASONS = ['spam', 'abuse', 'spoilers', 'copyright', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const FEEDBACK_ACTIONS = ['not_interested', 'hide', 'already_watched', 'less_like_this'] as const;
export type FeedbackAction = (typeof FEEDBACK_ACTIONS)[number];
export const MAX_REVIEW_TEXT = 4000;
export const MAX_COMMENT_TEXT = 1000;

export function isValidUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME_RE.test(value);
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function normalizeSort(value: unknown): ReviewSort {
  return typeof value === 'string' && (REVIEW_SORTS as readonly string[]).includes(value) ? (value as ReviewSort) : 'new';
}

/** Курсор ленты: только положительное целое (id события). */
export function parseFeedCursor(raw: string | null | undefined): number | null {
  if (!raw) return null;
  if (!/^[1-9][0-9]{0,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export function clampFeedLimit(raw: unknown): number {
  const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : typeof raw === 'number' ? raw : 20;
  if (!Number.isFinite(n)) return 20;
  return Math.max(1, Math.min(50, Math.trunc(n)));
}

export interface ReviewInput {
  kind: WorkKind;
  workId: string;
  rating: number;
  text: string;
  isSpoiler: boolean;
}

export type FieldErrors = Record<string, string>;

/** Валидация отзыва/оценки. Рейтинг — целое 1..10, текст 1..4000, спойлер — bool. */
export function validateReviewInput(body: Record<string, unknown>): { ok: true; value: ReviewInput } | { ok: false; fields: FieldErrors } {
  const fields: FieldErrors = {};
  const kind = body.kind;
  const workId = typeof body.work_id === 'string' ? body.work_id.trim() : body.work_id;
  if (!isValidKind(kind)) fields.kind = 'kind должен быть anime или comics';
  if (!isValidWorkId(workId)) fields.work_id = 'Некорректный идентификатор произведения';
  const rating = typeof body.rating === 'number' ? body.rating : Number.NaN;
  if (!Number.isInteger(rating) || rating < 1 || rating > 10) fields.rating = 'Оценка должна быть целым числом от 1 до 10';
  const rawText = typeof body.text === 'string' ? body.text.replace(/\r\n/g, '\n').trim() : '';
  if (rawText.length < 1) fields.text = 'Текст отзыва обязателен';
  if (rawText.length > MAX_REVIEW_TEXT) fields.text = `Текст не длиннее ${MAX_REVIEW_TEXT} символов`;
  if (body.is_spoiler !== undefined && typeof body.is_spoiler !== 'boolean') fields.is_spoiler = 'is_spoiler должен быть boolean';
  if (Object.keys(fields).length) return { ok: false, fields };
  return {
    ok: true,
    value: { kind: kind as WorkKind, workId: workId as string, rating, text: rawText, isSpoiler: body.is_spoiler === true },
  };
}

export interface CommentInput {
  text: string;
  isSpoiler: boolean;
  replyToId: string | null;
}

export function validateCommentInput(body: Record<string, unknown>): { ok: true; value: CommentInput } | { ok: false; fields: FieldErrors } {
  const fields: FieldErrors = {};
  const rawText = typeof body.text === 'string' ? body.text.replace(/\r\n/g, '\n').trim() : '';
  if (rawText.length < 1) fields.text = 'Текст комментария обязателен';
  if (rawText.length > MAX_COMMENT_TEXT) fields.text = `Комментарий не длиннее ${MAX_COMMENT_TEXT} символов`;
  if (body.is_spoiler !== undefined && typeof body.is_spoiler !== 'boolean') fields.is_spoiler = 'is_spoiler должен быть boolean';
  const replyTo = body.reply_to_id;
  if (replyTo !== undefined && replyTo !== null && !isValidUuid(replyTo)) fields.reply_to_id = 'Некорректный комментарий для ответа';
  if (Object.keys(fields).length) return { ok: false, fields };
  return { ok: true, value: { text: rawText, isSpoiler: body.is_spoiler === true, replyToId: typeof replyTo === 'string' ? replyTo : null } };
}

export interface ReportInput {
  targetType: ReportTarget;
  targetId: string;
  reason: ReportReason;
  details: string;
}

export function validateReportInput(body: Record<string, unknown>): { ok: true; value: ReportInput } | { ok: false; fields: FieldErrors } {
  const fields: FieldErrors = {};
  const targetType = body.target_type;
  const targetId = typeof body.target_id === 'string' ? body.target_id.trim() : '';
  const reason = body.reason;
  const details = typeof body.details === 'string' ? body.details.trim() : '';
  if (typeof targetType !== 'string' || !(REPORT_TARGETS as readonly string[]).includes(targetType)) fields.target_type = 'Неизвестный тип объекта жалобы';
  if (targetId.length < 1 || targetId.length > 120) fields.target_id = 'Некорректный идентификатор объекта';
  if (typeof reason !== 'string' || !(REPORT_REASONS as readonly string[]).includes(reason)) fields.reason = 'Выберите причину жалобы';
  if (details.length > 500) fields.details = 'Описание не длиннее 500 символов';
  if (Object.keys(fields).length) return { ok: false, fields };
  return { ok: true, value: { targetType: targetType as ReportTarget, targetId, reason: reason as ReportReason, details } };
}

export interface FeedbackInput {
  kind: WorkKind;
  workId: string;
  action: FeedbackAction;
}

export function validateFeedbackInput(body: Record<string, unknown>): { ok: true; value: FeedbackInput } | { ok: false; fields: FieldErrors } {
  const fields: FieldErrors = {};
  const kind = body.kind;
  const workId = typeof body.work_id === 'string' ? body.work_id.trim() : body.work_id;
  const action = body.action;
  if (!isValidKind(kind)) fields.kind = 'kind должен быть anime или comics';
  if (!isValidWorkId(workId)) fields.work_id = 'Некорректный идентификатор произведения';
  if (typeof action !== 'string' || !(FEEDBACK_ACTIONS as readonly string[]).includes(action)) fields.action = 'Неизвестное действие обратной связи';
  if (Object.keys(fields).length) return { ok: false, fields };
  return { ok: true, value: { kind: kind as WorkKind, workId: workId as string, action: action as FeedbackAction } };
}

export interface ClubInput {
  slug: string;
  name: string;
  description: string;
  isPrivate: boolean;
}

export function slugifyClub(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  return base.length >= 3 ? base : '';
}

export function validateClubInput(body: Record<string, unknown>): { ok: true; value: ClubInput } | { ok: false; fields: FieldErrors } {
  const fields: FieldErrors = {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  const rawSlug = typeof body.slug === 'string' && body.slug.trim() ? body.slug.trim().toLowerCase() : slugifyClub(name);
  if (name.length < 2 || name.length > 60) fields.name = 'Название от 2 до 60 символов';
  if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(rawSlug)) fields.slug = 'Слаг: латиница, цифры и дефис, 3–40 символов';
  if (description.length > 500) fields.description = 'Описание не длиннее 500 символов';
  if (body.is_private !== undefined && typeof body.is_private !== 'boolean') fields.is_private = 'is_private должен быть boolean';
  if (Object.keys(fields).length) return { ok: false, fields };
  return { ok: true, value: { slug: rawSlug, name, description, isPrivate: body.is_private === true } };
}

/** Текст спойлера никогда не отдаётся тому, кто не является автором. */
export function redactSpoilerText(text: string | null | undefined, isSpoiler: boolean, isOwn: boolean): string | null {
  if (isSpoiler && !isOwn) return null;
  return typeof text === 'string' ? text : null;
}

export interface ReviewDbRow {
  id: string;
  kind?: string | null;
  slug?: string | null;
  work_id?: string | null;
  rating: number | null;
  text: string;
  is_spoiler?: boolean | null;
  likes?: number | null;
  dislikes?: number | null;
  parent?: string | null;
  reply_to_id?: string | null;
  user_id?: string | null;
  name?: string | null;
  ts?: number | string | null;
  created_at?: string | null;
  deleted_at?: string | null;
  author?: { username?: string | null; display_name?: string | null; avatar_url?: string | null } | null;
}

export interface ReviewDto {
  id: string;
  kind: WorkKind;
  work_id: string;
  rating: number | null;
  text: string | null;
  is_spoiler: boolean;
  likes: number;
  dislikes: number;
  created_at: string | null;
  is_own: boolean;
  author: { username: string | null; display_name: string | null; avatar_url: string | null };
}

function toIso(value: number | string | null | undefined): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && value) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

/** Безопасная проекция строки reviews для API: спойлеры скрыты, удалённые не отдаются. */
export function toReviewDto(row: ReviewDbRow, viewerUid: string | null): ReviewDto | null {
  if (!row || row.deleted_at) return null;
  const isOwn = Boolean(viewerUid && row.user_id === viewerUid);
  const isSpoiler = row.is_spoiler === true;
  return {
    id: row.id,
    kind: row.kind === 'comics' ? 'comics' : 'anime',
    work_id: row.work_id ?? row.slug ?? '',
    rating: typeof row.rating === 'number' ? row.rating : null,
    text: redactSpoilerText(row.text, isSpoiler, isOwn),
    is_spoiler: isSpoiler,
    likes: row.likes ?? 0,
    dislikes: row.dislikes ?? 0,
    created_at: toIso(row.created_at ?? row.ts),
    is_own: isOwn,
    author: {
      username: row.author?.username ?? null,
      display_name: row.author?.display_name ?? null,
      avatar_url: row.author?.avatar_url ?? null,
    },
  };
}

/** Превью для ленты/метаданных: текст отзыва не содержит спойлеров и обрезан. */
export function feedPreview(payload: unknown, type: string): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (type === 'review' || type === 'comment') {
    if (p.is_spoiler === true) return null;
    const text = typeof p.preview === 'string' ? p.preview : '';
    return text.slice(0, 160) || null;
  }
  return null;
}

/** Проверка, что ссылка ленты ведёт только на внутренние разделы. */
export function feedInternalLink(item: { type: string; kind?: string | null; work_id?: string | null }): string | null {
  if (!item.work_id) return null;
  if (item.kind === 'comics') return null; // публичных комикс-маршрутов на этой базе нет
  const slug = encodeURIComponent(item.work_id);
  if (item.type === 'review' || item.type === 'comment' || item.type === 'watch') return `/anime/${slug}`;
  return null;
}
