'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useToast } from '@/components/ui/Toaster';
import { library } from '@/lib/library';
import {
  LIBRARY_STATUS_LABEL,
  WORK_KIND_LABEL,
  WORK_KINDS,
  isContinueable,
  progressRatio,
  statusesForKind,
  type LibraryItem,
  type LibraryStatus,
  type ProgressRow,
  type UserList,
  type WorkKind,
} from '@/lib/account/library';

type TabId = 'library' | 'lists' | 'continue';

const KIND_OPTIONS: WorkKind[] = [...WORK_KINDS];
const LEGACY_STATUS: Record<string, LibraryStatus> = {
  watching: 'watching',
  completed: 'completed',
  onhold: 'on_hold',
  dropped: 'dropped',
  planned: 'planned',
  rewatching: 'rewatching',
};

interface ApiResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
}

async function api(url: string, init?: RequestInit): Promise<ApiResult> {
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
      ...init,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'Нет соединения с сервером' } };
  }
}

function errText(result: ApiResult, fallback: string): string {
  return typeof result.data.error === 'string' && result.data.error ? result.data.error : fallback;
}

function itemKey(kind: string, workId: string): string {
  return `${kind}:${workId}`;
}

/**
 * Единая библиотека: статусы и избранное, пользовательские списки (создание/правка/порядок/публичность),
 * «Продолжить» по прогрессу и импорт старых локальных данных в аккаунт.
 */
export function LibraryHub({
  initialItems,
  initialLists,
  initialProgress,
  dataError,
}: {
  initialItems: LibraryItem[];
  initialLists: UserList[];
  initialProgress: ProgressRow[];
  dataError: string | null;
}) {
  const toast = useToast();
  const router = useRouter();

  const [tab, setTab] = useState<TabId>('library');
  const [items, setItems] = useState<LibraryItem[]>(initialItems);
  const [lists, setLists] = useState<UserList[]>(initialLists);
  const [progress, setProgress] = useState<ProgressRow[]>(initialProgress);
  const [busy, setBusy] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'favorites' | LibraryStatus>('all');

  // Форма добавления в библиотеку
  const [addKind, setAddKind] = useState<WorkKind>('anime');
  const [addWorkId, setAddWorkId] = useState('');
  const [addStatus, setAddStatus] = useState<LibraryStatus>('planned');
  const [addFavorite, setAddFavorite] = useState(false);

  // Форма нового списка
  const [listTitle, setListTitle] = useState('');
  const [listDescription, setListDescription] = useState('');
  const [listPublic, setListPublic] = useState(false);

  // Редактирование списка
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editPublic, setEditPublic] = useState(false);

  // Добавление произведения в список
  const [listItemKind, setListItemKind] = useState<WorkKind>('anime');
  const [listItemWorkId, setListItemWorkId] = useState('');

  const addStatusOptions = useMemo(() => statusesForKind(addKind), [addKind]);
  const filteredItems = useMemo(() => {
    if (filter === 'all') return items;
    if (filter === 'favorites') return items.filter((i) => i.is_favorite);
    return items.filter((i) => i.status === filter);
  }, [items, filter]);
  const continueRows = useMemo(() => progress.filter(isContinueable), [progress]);
  const favoritesCount = useMemo(() => items.filter((i) => i.is_favorite).length, [items]);

  // ----- Библиотека -----
  const saveItem = async (kind: WorkKind, workId: string, status: LibraryStatus, isFavorite: boolean, busyKey: string) => {
    if (busy) return;
    if (!workId.trim()) return toast.error('Укажите id или слаг произведения');
    setBusy(busyKey);
    try {
      const res = await api('/api/library/items', {
        method: 'PUT',
        body: JSON.stringify({ kind, work_id: workId.trim(), status, is_favorite: isFavorite }),
      });
      if (!res.ok) throw new Error(errText(res, 'Не удалось сохранить запись'));
      const saved = (res.data.item ?? {}) as Partial<LibraryItem>;
      const next: LibraryItem = {
        kind,
        work_id: workId.trim(),
        status: (saved.status as LibraryStatus) ?? status,
        is_favorite: saved.is_favorite ?? isFavorite,
        created_at: saved.created_at,
        updated_at: saved.updated_at ?? new Date().toISOString(),
      };
      setItems((prev) => {
        const key = itemKey(kind, next.work_id);
        const exists = prev.some((i) => itemKey(i.kind, i.work_id) === key);
        return exists ? prev.map((i) => (itemKey(i.kind, i.work_id) === key ? { ...i, ...next } : i)) : [next, ...prev];
      });
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить запись');
      return false;
    } finally {
      setBusy(null);
    }
  };

  const removeItem = async (kind: WorkKind, workId: string) => {
    const key = `lib:${itemKey(kind, workId)}`;
    if (busy) return;
    setBusy(key);
    try {
      const res = await api(`/api/library/items?kind=${encodeURIComponent(kind)}&work_id=${encodeURIComponent(workId)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error(errText(res, 'Не удалось удалить запись'));
      setItems((prev) => prev.filter((i) => itemKey(i.kind, i.work_id) !== itemKey(kind, workId)));
      toast('Удалено из библиотеки');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось удалить запись');
    } finally {
      setBusy(null);
    }
  };

  const submitAdd = async () => {
    const ok = await saveItem(addKind, addWorkId, addStatus, addFavorite, 'lib:add');
    if (ok === true) {
      setAddWorkId('');
      setAddFavorite(false);
      toast('Добавлено в библиотеку');
    }
  };

  // ----- Списки -----
  const createList = async () => {
    if (busy) return;
    if (!listTitle.trim()) return toast.error('Укажите название списка');
    setBusy('list:create');
    try {
      const res = await api('/api/lists', {
        method: 'POST',
        body: JSON.stringify({ title: listTitle.trim(), description: listDescription.trim(), is_public: listPublic }),
      });
      if (!res.ok) throw new Error(errText(res, 'Не удалось создать список'));
      const created = res.data.list as UserList | undefined;
      if (created) setLists((prev) => [{ ...created, items: created.items ?? [] }, ...prev]);
      setListTitle('');
      setListDescription('');
      setListPublic(false);
      toast('Список создан');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось создать список');
    } finally {
      setBusy(null);
    }
  };

  const startEdit = (list: UserList) => {
    setEditingId(list.id);
    setEditTitle(list.title);
    setEditDescription(list.description ?? '');
    setEditPublic(list.is_public);
  };

  const saveList = async (list: UserList) => {
    if (busy) return;
    if (!editTitle.trim()) return toast.error('Укажите название списка');
    setBusy(`list:edit:${list.id}`);
    try {
      const res = await api(`/api/lists/${list.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: editTitle.trim(), description: editDescription.trim(), is_public: editPublic }),
      });
      if (!res.ok) throw new Error(errText(res, 'Не удалось сохранить список'));
      const updated = (res.data.list ?? {}) as Partial<UserList>;
      setLists((prev) =>
        prev.map((l) =>
          l.id === list.id
            ? {
                ...l,
                title: updated.title ?? editTitle.trim(),
                description: updated.description ?? editDescription.trim(),
                is_public: updated.is_public ?? editPublic,
              }
            : l,
        ),
      );
      setEditingId(null);
      toast('Список сохранён');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить список');
    } finally {
      setBusy(null);
    }
  };

  const toggleListPublic = async (list: UserList) => {
    if (busy) return;
    setBusy(`list:pub:${list.id}`);
    try {
      const res = await api(`/api/lists/${list.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_public: !list.is_public }),
      });
      if (!res.ok) throw new Error(errText(res, 'Не удалось изменить видимость'));
      setLists((prev) => prev.map((l) => (l.id === list.id ? { ...l, is_public: !list.is_public } : l)));
      toast(list.is_public ? 'Список теперь приватный' : 'Список опубликован');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось изменить видимость');
    } finally {
      setBusy(null);
    }
  };

  const deleteList = async (list: UserList) => {
    if (busy) return;
    if (!window.confirm(`Удалить список «${list.title}»? Произведения из библиотеки останутся.`)) return;
    setBusy(`list:del:${list.id}`);
    try {
      const res = await api(`/api/lists/${list.id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(errText(res, 'Не удалось удалить список'));
      setLists((prev) => prev.filter((l) => l.id !== list.id));
      if (editingId === list.id) setEditingId(null);
      toast('Список удалён');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось удалить список');
    } finally {
      setBusy(null);
    }
  };

  const addListItem = async (listId: string, kind: WorkKind, workId: string, busyKey: string) => {
    if (busy) return false;
    if (!workId.trim()) {
      toast.error('Укажите id или слаг произведения');
      return false;
    }
    setBusy(busyKey);
    try {
      const res = await api(`/api/lists/${listId}/items`, {
        method: 'POST',
        body: JSON.stringify({ kind, work_id: workId.trim() }),
      });
      if (!res.ok) throw new Error(errText(res, 'Не удалось добавить в список'));
      const saved = (res.data.item ?? {}) as { kind?: WorkKind; work_id?: string; position?: number };
      const entry = {
        kind: saved.kind ?? kind,
        work_id: saved.work_id ?? workId.trim(),
        position: typeof saved.position === 'number' ? saved.position : 0,
      };
      setLists((prev) =>
        prev.map((l) => {
          if (l.id !== listId) return l;
          const rest = (l.items ?? []).filter((i) => itemKey(i.kind, i.work_id) !== itemKey(entry.kind, entry.work_id));
          return { ...l, items: [...rest, entry].sort((a, b) => a.position - b.position) };
        }),
      );
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось добавить в список');
      return false;
    } finally {
      setBusy(null);
    }
  };

  const removeListItem = async (listId: string, kind: WorkKind, workId: string) => {
    const key = `li:${listId}:${itemKey(kind, workId)}`;
    if (busy) return;
    setBusy(key);
    try {
      const res = await api(
        `/api/lists/${listId}/items?kind=${encodeURIComponent(kind)}&work_id=${encodeURIComponent(workId)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) throw new Error(errText(res, 'Не удалось убрать из списка'));
      setLists((prev) =>
        prev.map((l) =>
          l.id === listId
            ? { ...l, items: (l.items ?? []).filter((i) => itemKey(i.kind, i.work_id) !== itemKey(kind, workId)) }
            : l,
        ),
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось убрать из списка');
    } finally {
      setBusy(null);
    }
  };

  /** Перемещение элемента списка: меняем позиции с соседом и сохраняем обе через POST (upsert). */
  const moveListItem = async (listId: string, index: number, dir: -1 | 1) => {
    const list = lists.find((l) => l.id === listId);
    const entries = list?.items ?? [];
    const target = index + dir;
    if (!list || target < 0 || target >= entries.length || busy) return;
    const a = entries[index];
    const b = entries[target];
    const reordered = [...entries];
    reordered[index] = { ...b, position: a.position };
    reordered[target] = { ...a, position: b.position };
    const nextItems = [...reordered].sort((x, y) => x.position - y.position);
    const prevItems = entries;
    setBusy(`move:${listId}`);
    setLists((prev) => prev.map((l) => (l.id === listId ? { ...l, items: nextItems } : l)));
    try {
      const r1 = await api(`/api/lists/${listId}/items`, {
        method: 'POST',
        body: JSON.stringify({ kind: b.kind, work_id: b.work_id, position: a.position }),
      });
      if (!r1.ok) throw new Error(errText(r1, 'Не удалось изменить порядок'));
      const r2 = await api(`/api/lists/${listId}/items`, {
        method: 'POST',
        body: JSON.stringify({ kind: a.kind, work_id: a.work_id, position: b.position }),
      });
      if (!r2.ok) {
        // Откатываем первую перестановку, чтобы порядок на сервере и в UI совпадали.
        await api(`/api/lists/${listId}/items`, {
          method: 'POST',
          body: JSON.stringify({ kind: b.kind, work_id: b.work_id, position: b.position }),
        });
        throw new Error(errText(r2, 'Не удалось изменить порядок'));
      }
    } catch (error) {
      setLists((prev) => prev.map((l) => (l.id === listId ? { ...l, items: prevItems } : l)));
      toast.error(error instanceof Error ? error.message : 'Не удалось изменить порядок');
    } finally {
      setBusy(null);
    }
  };

  // ----- Прогресс -----
  const completeProgress = async (row: ProgressRow) => {
    const key = `prog:${itemKey(row.kind, row.work_id)}:${row.unit_number}`;
    if (busy) return;
    setBusy(key);
    try {
      const res = await api('/api/progress', {
        method: 'PUT',
        body: JSON.stringify({
          kind: row.kind,
          work_id: row.work_id,
          unit_number: row.unit_number,
          position_seconds: row.position_seconds,
          duration_seconds: row.duration_seconds,
          page: row.page,
          total_pages: row.total_pages,
          completed: true,
          client_updated_at: new Date().toISOString(),
        }),
      });
      if (!res.ok) throw new Error(errText(res, 'Не удалось обновить прогресс'));
      const saved = res.data.progress as Partial<ProgressRow> | undefined;
      setProgress((prev) =>
        prev.map((p) =>
          p.kind === row.kind && p.work_id === row.work_id && p.unit_number === row.unit_number
            ? { ...p, ...(saved ?? {}), completed: true }
            : p,
        ),
      );
      toast('Отмечено завершённым');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось обновить прогресс');
    } finally {
      setBusy(null);
    }
  };

  /** Импорт локальной библиотеки (избранное, статусы, история просмотра) в аккаунт. */
  const importLocal = async () => {
    if (busy) return;
    const snapshot = library.state;
    const localBookmarks = snapshot.bookmarks ?? [];
    const localHistory = snapshot.history ?? [];
    const localLists = snapshot.lists ?? {};
    const slugs = new Set<string>([...localBookmarks, ...Object.keys(localLists), ...localHistory.map((h) => h.slug)]);
    if (slugs.size === 0) {
      toast.info('Локальных данных для импорта нет');
      return;
    }
    if (!window.confirm(`Импортировать локальные данные (${slugs.size} тайтлов, ${localHistory.length} записей истории) в аккаунт?`)) return;
    setBusy('import');
    let importedItems = 0;
    let importedProgress = 0;
    try {
      for (const slug of slugs) {
        const existing = items.find((i) => i.kind === 'anime' && i.work_id === slug) ?? null;
        const rawStatus = localLists[slug];
        const status: LibraryStatus = rawStatus ? (LEGACY_STATUS[rawStatus] ?? 'planned') : (existing?.status ?? 'planned');
        const favorite = localBookmarks.includes(slug) || Boolean(existing?.is_favorite);
        if (existing && existing.status === status && existing.is_favorite === favorite) continue;
        const res = await api('/api/library/items', {
          method: 'PUT',
          body: JSON.stringify({ kind: 'anime', work_id: slug, status, is_favorite: favorite }),
        });
        if (!res.ok) continue;
        importedItems += 1;
        const saved = (res.data.item ?? {}) as Partial<LibraryItem>;
        const next: LibraryItem = {
          kind: 'anime',
          work_id: slug,
          status: (saved.status as LibraryStatus) ?? status,
          is_favorite: saved.is_favorite ?? favorite,
          created_at: saved.created_at,
          updated_at: saved.updated_at ?? new Date().toISOString(),
        };
        setItems((prev) => {
          const k = itemKey('anime', slug);
          const has = prev.some((i) => itemKey(i.kind, i.work_id) === k);
          return has ? prev.map((i) => (itemKey(i.kind, i.work_id) === k ? { ...i, ...next } : i)) : [next, ...prev];
        });
      }

      // История: по одному тайтлу берём последнюю запись (самая свежая по updatedAt).
      const latest = new Map<string, (typeof localHistory)[number]>();
      for (const h of localHistory) {
        const cur = latest.get(h.slug);
        if (!cur || (h.updatedAt ?? 0) > (cur.updatedAt ?? 0)) latest.set(h.slug, h);
      }
      for (const h of latest.values()) {
        const position = Math.max(0, Math.round(h.position ?? 0));
        const duration = Math.max(0, Math.round(h.duration ?? 0));
        const completed = duration > 0 && position >= duration * 0.95;
        const updatedAt = h.updatedAt && Number.isFinite(h.updatedAt) ? new Date(h.updatedAt) : new Date();
        const res = await api('/api/progress', {
          method: 'PUT',
          body: JSON.stringify({
            kind: 'anime',
            work_id: h.slug,
            unit_number: Math.max(0, Math.trunc(h.episode ?? 0)),
            position_seconds: position,
            duration_seconds: duration,
            completed,
            client_updated_at: updatedAt.toISOString(),
          }),
        });
        if (!res.ok) continue;
        importedProgress += 1;
        const saved = res.data.progress as ProgressRow | undefined;
        if (saved) {
          setProgress((prev) => {
            const has = prev.some((p) => p.kind === saved.kind && p.work_id === saved.work_id && p.unit_number === saved.unit_number);
            return has
              ? prev.map((p) =>
                  p.kind === saved.kind && p.work_id === saved.work_id && p.unit_number === saved.unit_number ? saved : p,
                )
              : [saved, ...prev];
          });
        }
      }
      toast(`Импортировано: ${importedItems} записей библиотеки, ${importedProgress} записей прогресса`);
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Импорт прерван');
    } finally {
      setBusy(null);
    }
  };

  const filterOptions: Array<{ id: 'all' | 'favorites' | LibraryStatus; label: string }> = [
    { id: 'all', label: 'Все' },
    { id: 'favorites', label: 'Избранное' },
    ...statusesForKind('anime')
      .concat('reading')
      .filter((s, idx, arr) => arr.indexOf(s) === idx)
      .map((s) => ({ id: s, label: LIBRARY_STATUS_LABEL[s] })),
  ];

  return (
    <div className="up-root">
      <nav className="up-tabs" aria-label="Разделы библиотеки">
        <button type="button" className={`up-tab${tab === 'library' ? ' is-active' : ''}`} aria-pressed={tab === 'library'} onClick={() => setTab('library')}>
          Библиотека ({items.length})
        </button>
        <button type="button" className={`up-tab${tab === 'lists' ? ' is-active' : ''}`} aria-pressed={tab === 'lists'} onClick={() => setTab('lists')}>
          Списки ({lists.length})
        </button>
        <button type="button" className={`up-tab${tab === 'continue' ? ' is-active' : ''}`} aria-pressed={tab === 'continue'} onClick={() => setTab('continue')}>
          Продолжить ({continueRows.length})
        </button>
        <Link href="/profile/settings" className="up-tab">
          Настройки
        </Link>
      </nav>

      {dataError ? (
        <p className="up-error" role="alert">
          Часть данных не загрузилась: {dataError}
        </p>
      ) : null}

      {tab === 'library' && (
        <div className="up-hub">
          <section className="ds-card ds-card--pad up-section">
            <h2 className="settings__title">Добавить произведение</h2>
            <div className="up-form-grid">
              <label className="ds-field">
                <span className="ds-field__label">Тип</span>
                <select
                  className="ds-input"
                  value={addKind}
                  onChange={(e) => {
                    const kind = e.target.value as WorkKind;
                    setAddKind(kind);
                    if (!statusesForKind(kind).includes(addStatus)) setAddStatus('planned');
                  }}
                >
                  {KIND_OPTIONS.map((k) => (
                    <option key={k} value={k}>
                      {WORK_KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="ds-field">
                <span className="ds-field__label">ID или слаг произведения</span>
                <input
                  className="ds-input"
                  value={addWorkId}
                  onChange={(e) => setAddWorkId(e.target.value)}
                  placeholder={addKind === 'anime' ? 'например, one-piece' : 'например, solo-leveling'}
                  maxLength={160}
                  autoComplete="off"
                />
              </label>
              <label className="ds-field">
                <span className="ds-field__label">Статус</span>
                <select className="ds-input" value={addStatus} onChange={(e) => setAddStatus(e.target.value as LibraryStatus)}>
                  {addStatusOptions.map((s) => (
                    <option key={s} value={s}>
                      {LIBRARY_STATUS_LABEL[s]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="up-check">
                <input type="checkbox" checked={addFavorite} onChange={(e) => setAddFavorite(e.target.checked)} />
                <span>В избранное</span>
              </label>
            </div>
            <div className="settings__actions">
              <button type="button" className="ds-btn ds-btn--primary" onClick={submitAdd} disabled={busy !== null}>
                {busy === 'lib:add' && <span className="ds-spinner" aria-hidden="true" />}
                Добавить
              </button>
              <button type="button" className="ds-btn ds-btn--ghost" onClick={importLocal} disabled={busy !== null}>
                {busy === 'import' && <span className="ds-spinner" aria-hidden="true" />}
                Импортировать локальные данные
              </button>
            </div>
            <p className="settings__note">
              Повторное добавление обновляет запись, а не создаёт дубль. Локальный импорт переносит избранное, статусы и историю
              просмотров с этого устройства (только аниме).
            </p>
          </section>

          <section className="ds-card ds-card--pad up-section">
            <div className="up-section__head">
              <h2 className="settings__title">Моя библиотека</h2>
              <span className="ds-muted">Избранное: {favoritesCount}</span>
            </div>
            <div className="up-chips" role="group" aria-label="Фильтр по статусу">
              {filterOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`up-chip${filter === opt.id ? ' is-active' : ''}`}
                  aria-pressed={filter === opt.id}
                  onClick={() => setFilter(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {filteredItems.length === 0 ? (
              <div className="up-empty">
                <p className="ds-muted">
                  {items.length === 0
                    ? 'Библиотека пуста. Добавьте первое произведение или импортируйте локальные данные.'
                    : 'По выбранному фильтру ничего нет.'}
                </p>
              </div>
            ) : (
              <ul className="up-list">
                {filteredItems.map((item) => {
                  const key = itemKey(item.kind, item.work_id);
                  const rowBusy = busy === `lib:${key}`;
                  const options = statusesForKind(item.kind);
                  return (
                    <li key={key} className="up-item">
                      <span className="up-item__main">
                        <span className={`up-badge up-badge--${item.kind}`}>{WORK_KIND_LABEL[item.kind]}</span>
                        {item.kind === 'anime' ? (
                          <Link className="up-item__title" href={`/anime/${item.work_id}`}>
                            {item.work_id}
                          </Link>
                        ) : (
                          <span className="up-item__title">{item.work_id}</span>
                        )}
                      </span>
                      <span className="up-item__actions">
                        <select
                          className="ds-input up-select"
                          aria-label={`Статус ${item.work_id}`}
                          value={item.status}
                          disabled={busy !== null}
                          onChange={(e) => void saveItem(item.kind, item.work_id, e.target.value as LibraryStatus, item.is_favorite, `lib:${key}`)}
                        >
                          {options.map((s) => (
                            <option key={s} value={s}>
                              {LIBRARY_STATUS_LABEL[s]}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className={`up-icon-btn${item.is_favorite ? ' is-active' : ''}`}
                          aria-pressed={item.is_favorite}
                          aria-label={item.is_favorite ? `Убрать ${item.work_id} из избранного` : `Добавить ${item.work_id} в избранное`}
                          title={item.is_favorite ? 'Убрать из избранного' : 'В избранное'}
                          disabled={busy !== null}
                          onClick={() => void saveItem(item.kind, item.work_id, item.status, !item.is_favorite, `lib:${key}`)}
                        >
                          {item.is_favorite ? '★' : '☆'}
                        </button>
                        <button
                          type="button"
                          className="ds-btn ds-btn--ghost ds-btn--sm"
                          disabled={busy !== null}
                          onClick={() => void removeItem(item.kind, item.work_id)}
                        >
                          {rowBusy ? 'Удаляем…' : 'Убрать'}
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}

      {tab === 'lists' && (
        <div className="up-hub">
          <section className="ds-card ds-card--pad up-section">
            <h2 className="settings__title">Новый список</h2>
            <div className="up-form-grid">
              <label className="ds-field">
                <span className="ds-field__label">Название</span>
                <input
                  className="ds-input"
                  value={listTitle}
                  onChange={(e) => setListTitle(e.target.value)}
                  maxLength={80}
                  placeholder="Например, «Лучшие сёнены»"
                  autoComplete="off"
                />
                <span className="ds-field__hint">{listTitle.length}/80</span>
              </label>
              <label className="ds-field up-field--wide">
                <span className="ds-field__label">Описание</span>
                <textarea
                  className="ds-textarea"
                  value={listDescription}
                  onChange={(e) => setListDescription(e.target.value)}
                  maxLength={500}
                  rows={2}
                  placeholder="О чём этот список (необязательно)"
                />
                <span className="ds-field__hint">{listDescription.length}/500</span>
              </label>
              <label className="up-check">
                <input type="checkbox" checked={listPublic} onChange={(e) => setListPublic(e.target.checked)} />
                <span>Публичный список (виден в публичном профиле)</span>
              </label>
            </div>
            <div className="settings__actions">
              <button type="button" className="ds-btn ds-btn--primary" onClick={createList} disabled={busy !== null}>
                {busy === 'list:create' && <span className="ds-spinner" aria-hidden="true" />}
                Создать список
              </button>
            </div>
            <p className="settings__note">По умолчанию список приватный. Публичные списки видны другим только при публичном профиле.</p>
          </section>

          <section className="ds-card ds-card--pad up-section">
            <h2 className="settings__title">Мои списки</h2>
            {lists.length === 0 ? (
              <div className="up-empty">
                <p className="ds-muted">Списков пока нет. Создайте первый — например, подборку любимых тайтлов.</p>
              </div>
            ) : (
              <div className="up-public-lists">
                {lists.map((list) => {
                  const entries = list.items ?? [];
                  const isEditing = editingId === list.id;
                  const listBusy = busy !== null && busy.includes(list.id);
                  return (
                    <article key={list.id} className="up-list-card">
                      {isEditing ? (
                        <div className="up-form-grid">
                          <label className="ds-field">
                            <span className="ds-field__label">Название</span>
                            <input className="ds-input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} maxLength={80} autoComplete="off" />
                          </label>
                          <label className="ds-field up-field--wide">
                            <span className="ds-field__label">Описание</span>
                            <textarea
                              className="ds-textarea"
                              value={editDescription}
                              onChange={(e) => setEditDescription(e.target.value)}
                              maxLength={500}
                              rows={2}
                            />
                          </label>
                          <label className="up-check">
                            <input type="checkbox" checked={editPublic} onChange={(e) => setEditPublic(e.target.checked)} />
                            <span>Публичный список</span>
                          </label>
                          <div className="settings__actions">
                            <button type="button" className="ds-btn ds-btn--primary ds-btn--sm" onClick={() => void saveList(list)} disabled={busy !== null}>
                              Сохранить
                            </button>
                            <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => setEditingId(null)} disabled={busy !== null}>
                              Отмена
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="up-list-card__head">
                            <div>
                              <h3 className="up-list-card__title">{list.title}</h3>
                              {list.description ? <p className="ds-muted">{list.description}</p> : null}
                            </div>
                            <span className={`up-badge up-badge--${list.is_public ? 'public' : 'private'}`}>{list.is_public ? 'Публичный' : 'Приватный'}</span>
                          </div>
                          <div className="up-item__actions">
                            <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => startEdit(list)} disabled={busy !== null}>
                              Редактировать
                            </button>
                            <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => void toggleListPublic(list)} disabled={busy !== null}>
                              {list.is_public ? 'Сделать приватным' : 'Опубликовать'}
                            </button>
                            <button type="button" className="ds-btn ds-btn--danger ds-btn--sm" onClick={() => void deleteList(list)} disabled={busy !== null}>
                              Удалить
                            </button>
                          </div>
                        </>
                      )}

                      {entries.length === 0 ? (
                        <p className="ds-muted">Список пуст.</p>
                      ) : (
                        <ol className="up-list">
                          {entries.map((entry, index) => (
                            <li key={itemKey(entry.kind, entry.work_id)} className="up-item">
                              <span className="up-item__main">
                                <span className="up-item__pos">{index + 1}</span>
                                <span className={`up-badge up-badge--${entry.kind}`}>{WORK_KIND_LABEL[entry.kind]}</span>
                                <span className="up-item__title">{entry.work_id}</span>
                              </span>
                              <span className="up-item__actions">
                                <button
                                  type="button"
                                  className="up-icon-btn"
                                  aria-label={`Поднять ${entry.work_id} выше`}
                                  title="Выше"
                                  disabled={busy !== null || index === 0}
                                  onClick={() => void moveListItem(list.id, index, -1)}
                                >
                                  ↑
                                </button>
                                <button
                                  type="button"
                                  className="up-icon-btn"
                                  aria-label={`Опустить ${entry.work_id} ниже`}
                                  title="Ниже"
                                  disabled={busy !== null || index === entries.length - 1}
                                  onClick={() => void moveListItem(list.id, index, 1)}
                                >
                                  ↓
                                </button>
                                <button
                                  type="button"
                                  className="ds-btn ds-btn--ghost ds-btn--sm"
                                  aria-label={`Убрать ${entry.work_id} из списка`}
                                  disabled={busy !== null}
                                  onClick={() => void removeListItem(list.id, entry.kind, entry.work_id)}
                                >
                                  Убрать
                                </button>
                              </span>
                            </li>
                          ))}
                        </ol>
                      )}

                      <div className="up-inline-add">
                        <select
                          className="ds-input up-select"
                          aria-label={`Тип произведения для списка ${list.title}`}
                          value={listItemKind}
                          onChange={(e) => setListItemKind(e.target.value as WorkKind)}
                        >
                          {KIND_OPTIONS.map((k) => (
                            <option key={k} value={k}>
                              {WORK_KIND_LABEL[k]}
                            </option>
                          ))}
                        </select>
                        <input
                          className="ds-input"
                          value={listItemWorkId}
                          onChange={(e) => setListItemWorkId(e.target.value)}
                          placeholder="ID или слаг произведения"
                          maxLength={160}
                          aria-label={`Произведение для списка ${list.title}`}
                          autoComplete="off"
                        />
                        <button
                          type="button"
                          className="ds-btn ds-btn--ghost ds-btn--sm"
                          disabled={busy !== null || listBusy}
                          onClick={async () => {
                            const ok = await addListItem(list.id, listItemKind, listItemWorkId, `li:add:${list.id}`);
                            if (ok) setListItemWorkId('');
                          }}
                        >
                          Добавить в список
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {tab === 'continue' && (
        <section className="ds-card ds-card--pad up-section">
          <h2 className="settings__title">Продолжить просмотр и чтение</h2>
          {continueRows.length === 0 ? (
            <div className="up-empty">
              <p className="ds-muted">Незавершённого прогресса нет. Начните смотреть серию или читать главу — прогресс появится здесь.</p>
            </div>
          ) : (
            <ul className="up-list">
              {continueRows.map((row) => {
                const key = `prog:${itemKey(row.kind, row.work_id)}:${row.unit_number}`;
                const ratio = Math.round(progressRatio(row) * 100);
                return (
                  <li key={itemKey(row.kind, row.work_id)} className="up-item up-item--progress">
                    <span className="up-item__main up-item__main--column">
                      <span className="up-item__title">
                        {row.kind === 'anime' ? (
                          <Link href={`/anime/${row.work_id}`}>{row.work_id}</Link>
                        ) : (
                          row.work_id
                        )}
                      </span>
                      <span className="ds-muted">
                        {WORK_KIND_LABEL[row.kind]} · {row.unit === 'episode' ? 'Серия' : 'Глава'} {row.unit_number}
                        {row.kind === 'comics' && row.total_pages > 0 ? ` · стр. ${row.page}/${row.total_pages}` : ''}
                        {ratio > 0 ? ` · ${ratio}%` : ''}
                      </span>
                      <span className="up-bar" aria-hidden="true">
                        <span className="up-bar__fill" style={{ width: `${Math.max(2, ratio)}%` }} />
                      </span>
                    </span>
                    <span className="up-item__actions">
                      <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" disabled={busy !== null} onClick={() => void completeProgress(row)}>
                        {busy === key ? 'Сохраняем…' : 'Завершено'}
                      </button>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="settings__note">
            Прогресс хранится в аккаунте и синхронизируется между устройствами. Номер серии или главы не откатывается назад, а завершение
            сохраняется.
          </p>
        </section>
      )}
    </div>
  );
}
