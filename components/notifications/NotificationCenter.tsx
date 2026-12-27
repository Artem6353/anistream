'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useToast } from '@/components/ui/Toaster';
import { categoryLabel, type NotificationDto } from '@/lib/notifications/types';

type Filter = 'all' | 'unread' | 'archived';

const PAGE_SIZE = 20;

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'unread', label: 'Непрочитанные' },
  { id: 'archived', label: 'Архив' },
];

const CATEGORY_ICON: Record<string, string> = {
  follows: '👥',
  interactions: '💬',
  clubs: '🏛️',
  anime_releases: '📺',
  comics_releases: '📚',
  schedule: '🗓️',
  system: '🔔',
};

const dateFormatter = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : dateFormatter.format(date);
}

interface ListPayload {
  notifications: NotificationDto[];
  unreadCount: number;
  nextCursor: string | null;
}

interface ActionPayload {
  updated?: number;
  deleted?: number;
  removed?: number;
}

interface JsonResult<T> {
  ok: boolean;
  status: number;
  data: (T & { error?: string }) | null;
  error: string | null;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<JsonResult<T>> {
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const payload = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: payload,
        error: payload?.error ?? (res.status === 401 ? 'Требуется вход' : 'Не удалось выполнить запрос'),
      };
    }
    return { ok: true, status: res.status, data: payload, error: null };
  } catch {
    return { ok: false, status: 0, data: null, error: 'Нет соединения с сервером' };
  }
}

/**
 * Центр уведомлений: список с фильтрами (все / непрочитанные / архив),
 * счётчик непрочитанных, действия «прочитано/непрочитано», архив, удаление,
 * пагинация курсором и переход по внутренней ссылке.
 */
export function NotificationCenter() {
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>('all');
  const [items, setItems] = useState<NotificationDto[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const seqRef = useRef(0);

  const load = useCallback(async (target: Filter, cursor: string | null) => {
    const seq = ++seqRef.current;
    if (cursor) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    const params = new URLSearchParams({ filter: target, limit: String(PAGE_SIZE) });
    if (cursor) params.set('cursor', cursor);
    const res = await requestJson<ListPayload>(`/api/notifications?${params.toString()}`);
    if (seq !== seqRef.current) return;
    if (!res.ok || !res.data) {
      setError(res.error ?? 'Не удалось загрузить уведомления');
      if (!cursor) {
        setItems([]);
        setNextCursor(null);
      }
    } else {
      const page = res.data.notifications ?? [];
      setItems((prev) => (cursor ? [...prev, ...page] : page));
      setUnreadCount(Number.isFinite(res.data.unreadCount) ? res.data.unreadCount : 0);
      setNextCursor(res.data.nextCursor ?? null);
    }
    setLoading(false);
    setLoadingMore(false);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(filter, null);
  }, [filter, load]);

  const dropItem = useCallback((id: string) => {
    setItems((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const mutate = useCallback(
    async (id: string, action: 'read' | 'unread' | 'archive' | 'unarchive' | 'delete'): Promise<boolean> => {
      setBusy((b) => ({ ...b, [id]: true }));
      const res =
        action === 'delete'
          ? await requestJson<ActionPayload>(`/api/notifications?id=${encodeURIComponent(id)}`, { method: 'DELETE' })
          : await requestJson<ActionPayload>('/api/notifications', { method: 'PATCH', body: JSON.stringify({ action, id }) });
      setBusy((b) => {
        const next = { ...b };
        delete next[id];
        return next;
      });
      if (!res.ok) {
        toast.error(res.error ?? 'Не удалось обновить уведомление');
        void load(filter, null);
        return false;
      }
      return true;
    },
    [filter, load, toast],
  );

  const markRead = async (n: NotificationDto) => {
    if (n.read) return;
    setItems((prev) => prev.map((x) => (x.id === n.id ? { ...x, read: true, readAt: new Date().toISOString() } : x)));
    setUnreadCount((c) => Math.max(0, c - 1));
    const ok = await mutate(n.id, 'read');
    if (ok && filter === 'unread') dropItem(n.id);
  };

  const toggleRead = async (n: NotificationDto) => {
    const action = n.read ? 'unread' : 'read';
    if (action === 'read') {
      setItems((prev) => prev.map((x) => (x.id === n.id ? { ...x, read: true, readAt: new Date().toISOString() } : x)));
      setUnreadCount((c) => Math.max(0, c - 1));
    } else {
      setItems((prev) => prev.map((x) => (x.id === n.id ? { ...x, read: false, readAt: null } : x)));
      if (!n.archived) setUnreadCount((c) => c + 1);
    }
    const ok = await mutate(n.id, action);
    if (ok && action === 'read' && filter === 'unread') dropItem(n.id);
  };

  const toggleArchive = async (n: NotificationDto) => {
    const action = n.archived ? 'unarchive' : 'archive';
    const ok = await mutate(n.id, action);
    if (!ok) return;
    dropItem(n.id);
    if (!n.read) {
      if (action === 'archive') setUnreadCount((c) => Math.max(0, c - 1));
      else setUnreadCount((c) => c + 1);
    }
    toast.success(action === 'archive' ? 'Уведомление в архиве' : 'Уведомление возвращено из архива');
  };

  const removeItem = async (n: NotificationDto) => {
    const ok = await mutate(n.id, 'delete');
    if (!ok) return;
    dropItem(n.id);
    if (!n.read && !n.archived) setUnreadCount((c) => Math.max(0, c - 1));
    toast.success('Уведомление удалено');
  };

  const readAll = async () => {
    if (bulkBusy || unreadCount === 0) return;
    setBulkBusy(true);
    const res = await requestJson<ActionPayload>('/api/notifications', { method: 'PATCH', body: JSON.stringify({ action: 'read_all' }) });
    setBulkBusy(false);
    if (!res.ok) {
      toast.error(res.error ?? 'Не удалось отметить уведомления');
      return;
    }
    toast.success('Все уведомления прочитаны');
    if (filter === 'unread') {
      setItems([]);
      setNextCursor(null);
      setUnreadCount(0);
    } else {
      void load(filter, null);
    }
  };

  return (
    <section className="np-center" aria-label="Центр уведомлений">
      <div className="np-toolbar">
        <div className="up-chips" role="group" aria-label="Фильтр уведомлений">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`up-chip ${filter === f.id ? 'is-active' : ''}`}
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
              {f.id === 'unread' && unreadCount > 0 ? (
                <span className="np-count" aria-label={`Непрочитанных: ${unreadCount}`}>
                  {' '}
                  {unreadCount}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        <div className="np-toolbar__actions">
          <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => void readAll()} disabled={bulkBusy || unreadCount === 0}>
            {bulkBusy ? 'Отмечаем…' : 'Прочитать все'}
          </button>
          <Link className="ds-btn ds-btn--ghost ds-btn--sm" href="/profile/settings">
            Настройки
          </Link>
        </div>
      </div>

      {error ? (
        <div className="up-error" role="alert">
          {error}{' '}
          <button type="button" className="np-link-btn" onClick={() => void load(filter, null)}>
            Повторить
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="up-empty" role="status" aria-live="polite">
          <p>Загружаем уведомления…</p>
        </div>
      ) : items.length === 0 ? (
        <div className="up-empty">
          <p>
            {filter === 'unread'
              ? 'Непрочитанных уведомлений нет.'
              : filter === 'archived'
                ? 'Архив пуст.'
                : 'Уведомлений пока нет.'}
          </p>
          <p className="ds-muted">Подпишитесь на тайтлы, участвуйте в обсуждениях и клубах — события появятся здесь.</p>
        </div>
      ) : (
        <ul className="np-list">
          {items.map((n) => {
            const isBusy = Boolean(busy[n.id]);
            return (
              <li key={n.id} className={`np-item ${n.read ? '' : 'is-unread'}`}>
                <span className="np-item__icon" aria-hidden="true">
                  {CATEGORY_ICON[n.category] ?? '🔔'}
                </span>
                <div className="np-item__content">
                  <div className="np-item__head">
                    {!n.read ? <span className="np-item__dot" aria-hidden="true" /> : null}
                    <span className="np-item__title">
                      <span className="sr-only">{n.read ? 'Прочитано: ' : 'Не прочитано: '}</span>
                      {n.link ? (
                        <Link href={n.link} onClick={() => void markRead(n)}>
                          {n.title}
                        </Link>
                      ) : (
                        n.title
                      )}
                    </span>
                  </div>
                  {n.body ? <p className="np-item__body">{n.body}</p> : null}
                  <div className="np-item__meta">
                    <span className="up-badge">{categoryLabel(n.category)}</span>
                    <time dateTime={n.createdAt}>{formatWhen(n.createdAt)}</time>
                    {n.priority === 'urgent' ? <span className="up-badge up-badge--comics">Важно</span> : null}
                  </div>
                </div>
                <div className="np-item__actions">
                  <button
                    type="button"
                    className="up-icon-btn"
                    onClick={() => void toggleRead(n)}
                    disabled={isBusy}
                    aria-label={n.read ? 'Вернуть в непрочитанные' : 'Отметить прочитанным'}
                    title={n.read ? 'Вернуть в непрочитанные' : 'Прочитано'}
                  >
                    <span aria-hidden="true">{n.read ? '↩' : '✓'}</span>
                  </button>
                  <button
                    type="button"
                    className="up-icon-btn"
                    onClick={() => void toggleArchive(n)}
                    disabled={isBusy}
                    aria-label={n.archived ? 'Вернуть из архива' : 'В архив'}
                    title={n.archived ? 'Вернуть из архива' : 'В архив'}
                  >
                    <span aria-hidden="true">{n.archived ? '📤' : '🗄️'}</span>
                  </button>
                  <button
                    type="button"
                    className="up-icon-btn"
                    onClick={() => void removeItem(n)}
                    disabled={isBusy}
                    aria-label="Удалить уведомление"
                    title="Удалить"
                  >
                    <span aria-hidden="true">🗑️</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!loading && nextCursor && items.length > 0 ? (
        <div className="np-more">
          <button type="button" className="ds-btn ds-btn--ghost" onClick={() => void load(filter, nextCursor)} disabled={loadingMore}>
            {loadingMore ? 'Загружаем…' : 'Показать ещё'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
