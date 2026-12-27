/**
 * Направление C: безопасное форматирование уведомлений для API и UI.
 * Внутренние ссылки — только относительные пути этого же сайта.
 */
import type { NotificationCategory, NotificationDto } from './types';
import { isNotificationCategory } from './types';

/** Безопасная внутренняя ссылка: '/path', не '//host', без обратных слэшей и управляющих символов. */
export function sanitizeNotificationLink(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const link = value.trim();
  if (!link || link.length > 300) return null;
  if (!link.startsWith('/') || link.startsWith('//')) return null;
  if (link.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(link)) return null;
  // Разрешаем только безопасные символы пути/query/hash (кириллица в slug допустима).
  if (!/^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/?#\u0400-\u04FF]*$/.test(link)) return null;
  return link;
}

/** Безопасное превью текста: без управляющих символов, сжатые пробелы, ограничение длины. */
export function safeNotificationPreview(value: unknown, maxLength = 120): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, Math.max(1, maxLength));
}

export interface NotificationRow {
  id: string;
  type: string;
  category: string;
  title: string;
  body?: string | null;
  link?: string | null;
  entity_kind?: string | null;
  entity_id?: string | null;
  priority?: string | null;
  read_at?: string | null;
  archived_at?: string | null;
  cancelled_at?: string | null;
  created_at: string;
}

/** Строка public.notifications → DTO (отменённые не отдаются). */
export function toNotificationDto(row: NotificationRow): NotificationDto {
  const category: NotificationCategory = isNotificationCategory(row.category) ? row.category : 'system';
  return {
    id: row.id,
    type: row.type,
    category,
    title: safeNotificationPreview(row.title, 160) || 'Уведомление',
    body: row.body ? safeNotificationPreview(row.body, 400) || null : null,
    link: sanitizeNotificationLink(row.link),
    entityKind: row.entity_kind ?? null,
    entityId: row.entity_id ?? null,
    priority: row.priority === 'urgent' ? 'urgent' : 'normal',
    read: Boolean(row.read_at),
    archived: Boolean(row.archived_at),
    createdAt: row.created_at,
    readAt: row.read_at ?? null,
  };
}

export function notificationsFromRows(rows: readonly NotificationRow[] | null | undefined): NotificationDto[] {
  return (rows ?? []).filter((row) => !row.cancelled_at).map(toNotificationDto);
}
