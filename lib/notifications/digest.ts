/**
 * Направление C: сборка дайджестов из накопленных уведомлений.
 */
import type { NotificationDto } from './types';
import { categoryLabel } from './types';
import type { PushPayload } from './push';

export interface DigestItem {
  id: string;
  title: string;
  body?: string | null;
  link?: string | null;
  category: string;
}

export interface DigestGroup {
  category: string;
  label: string;
  items: DigestItem[];
}

/** Группировка уведомлений по категориям (порядок категорий сохраняется по первому появлению). */
export function groupDigestItems(items: readonly DigestItem[]): DigestGroup[] {
  const map = new Map<string, DigestGroup>();
  for (const item of items) {
    let group = map.get(item.category);
    if (!group) {
      group = { category: item.category, label: categoryLabel(item.category), items: [] };
      map.set(item.category, group);
    }
    group.items.push(item);
  }
  return [...map.values()];
}

/** Push-payload дайджеста: заголовок + до трёх строк + «ещё N». */
export function buildDigestPushPayload(input: { digestId: string; items: readonly DigestItem[] }): PushPayload {
  const items = input.items;
  const count = items.length;
  const lines = items.slice(0, 3).map((item) => {
    const text = (item.body ? `${item.title}: ${item.body}` : item.title).replace(/\s+/g, ' ').trim();
    return text.length > 80 ? text.slice(0, 79) + '…' : text;
  });
  const tail = count > 3 ? `+ ещё ${count - 3}` : '';
  return {
    title: count === 1 ? items[0]?.title ?? 'AniNova' : `AniNova: ${count} новых уведомлений`,
    body: [...lines, tail].filter(Boolean).join('\n').slice(0, 300),
    url: '/notifications',
    tag: `digest:${input.digestId}`,
    kind: 'digest',
    count,
  };
}

export function digestItemsFromDtos(items: readonly NotificationDto[]): DigestItem[] {
  return items.map((n) => ({ id: n.id, title: n.title, body: n.body, link: n.link, category: n.category }));
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  const step = Math.max(1, Math.trunc(size));
  for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step));
  return out;
}
