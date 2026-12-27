/**
 * Направление C: типы центра уведомлений. Чистый модуль без серверных импортов —
 * используется в API, заданиях автоматизации и UI.
 */

export const NOTIFICATION_CHANNELS = ['in_app', 'push', 'email'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_CATEGORIES = [
  { id: 'follows', label: 'Подписки', description: 'Новые подписчики, заявки на подписку и их принятие' },
  { id: 'interactions', label: 'Отзывы и комментарии', description: 'Реакции на ваши отзывы, комментарии и ответы' },
  { id: 'clubs', label: 'Клубы', description: 'Новые сообщения в клубах, где вы состоите' },
  { id: 'anime_releases', label: 'Релизы аниме', description: 'Новые серии, сезоны, фильмы и анонсы' },
  { id: 'comics_releases', label: 'Релизы комиксов', description: 'Новые главы, тома и работы' },
  { id: 'schedule', label: 'Изменения расписания', description: 'Переносы выхода серий и глав' },
  { id: 'system', label: 'Системные', description: 'Служебные уведомления сервиса' },
] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number]['id'];
export const NOTIFICATION_CATEGORY_IDS = NOTIFICATION_CATEGORIES.map((c) => c.id) as readonly NotificationCategory[];

export const NOTIFICATION_TYPES = [
  'new_follower',
  'follow_request',
  'follow_accepted',
  'review_reaction',
  'comment',
  'reply',
  'club_post',
  'new_episode',
  'new_season',
  'new_movie',
  'new_work',
  'expected_release',
  'schedule_change',
  'new_chapter',
  'new_volume',
  'comics_work',
  'text_update',
  'system',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type DeliveryMode = 'instant' | 'digest';

export interface ChannelPreference {
  enabled: boolean;
  mode: DeliveryMode;
}

export type NotificationPreferences = Record<NotificationCategory, Record<NotificationChannel, ChannelPreference>>;

export interface DeliverySettings {
  timezone: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  digestEnabled: boolean;
  digestTime: string;
  pushEnabled: boolean;
  emailEnabled: boolean;
  maxPerHour: number;
  maxPerDay: number;
}

export interface NotificationDto {
  id: string;
  type: string;
  category: NotificationCategory;
  title: string;
  body: string | null;
  link: string | null;
  entityKind: string | null;
  entityId: string | null;
  priority: 'normal' | 'urgent';
  read: boolean;
  archived: boolean;
  createdAt: string;
  readAt: string | null;
}

export interface PushSubscriptionDto {
  id: string;
  deviceLabel: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  expired: boolean;
  disabled: boolean;
}

/** Базовая категория по типу события (категория релиза уточняется по виду произведения). */
export function categoryForType(type: string): NotificationCategory {
  switch (type) {
    case 'new_follower':
    case 'follow_request':
    case 'follow_accepted':
      return 'follows';
    case 'review_reaction':
    case 'comment':
    case 'reply':
      return 'interactions';
    case 'club_post':
      return 'clubs';
    case 'new_episode':
    case 'new_season':
    case 'new_movie':
    case 'new_work':
    case 'expected_release':
      return 'anime_releases';
    case 'schedule_change':
      return 'schedule';
    case 'new_chapter':
    case 'new_volume':
    case 'comics_work':
    case 'text_update':
      return 'comics_releases';
    default:
      return 'system';
  }
}

export function isNotificationCategory(value: unknown): value is NotificationCategory {
  return typeof value === 'string' && (NOTIFICATION_CATEGORY_IDS as readonly string[]).includes(value);
}

export function isNotificationChannel(value: unknown): value is NotificationChannel {
  return typeof value === 'string' && (NOTIFICATION_CHANNELS as readonly string[]).includes(value);
}

export function categoryLabel(category: string): string {
  return NOTIFICATION_CATEGORIES.find((c) => c.id === category)?.label ?? 'Уведомление';
}
