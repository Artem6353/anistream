'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useDebouncedValue } from '@/lib/hooks';
import { formatYear } from '@/lib/text';
import { PosterArt } from '@/components/anime/PosterArt';
import { IconCalendar, IconGrid, IconSearch, IconSparkles } from '@/components/ui/icons';

interface Item {
  id: string;
  label: string;
  hint?: string;
  href: string;
  poster?: string;
  seed?: string;
  group: string;
}

const ACTIONS: Item[] = [
  { id: 'a1', label: 'Открыть каталог', href: '/catalog', group: 'Действия', hint: 'Все тайтлы и фильтры' },
  { id: 'a2', label: 'Расписание выхода серий', href: '/schedule', group: 'Действия', hint: 'Неделя эфиров' },
  { id: 'a3', label: 'Мои закладки', href: '/profile/bookmarks', group: 'Действия' },
  { id: 'a4', label: 'История просмотров', href: '/profile/history', group: 'Действия' },
  { id: 'a5', label: 'Комиксы', href: '/comics', group: 'Действия', hint: 'Манга, манхва, манхуа, вебтуны' },
];

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const debounced = useDebouncedValue(q, 150);

  /* Аудит 30.09 (react-hooks/set-state-in-effect): сброс q/cursor убран —
     SiteHeader монтирует палитру условно, свежее состояние даёт сам mount
     (заодно чанк палитры грузится лениво при ПЕРВОМ открытии, как и задумано
     в «ТЗ блок 8»). Остаётся только фокус (таймер — асинхронный). */
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => inputRef.current?.focus(), 30);
    return () => clearTimeout(t);
  }, [open]);

  const [remoteState, setRemoteState] = useState<{ key: string; items: Item[]; error?: boolean } | null>(null);
  useEffect(() => {
    if (!debounced) return;
    let cancelled = false;
    fetch(`/api/search?q=${encodeURIComponent(debounced)}&limit=7`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((j) => {
        if (cancelled) return;
        setRemoteState({
          key: debounced,
          items: (j?.items ?? []).map((t: { slug: string; ru: string; year: number; score: number; poster: string }) => ({
            id: t.slug,
            label: t.ru,
            hint: [formatYear(t.year), t.score.toFixed(1)].filter(Boolean).join(' · '),
            href: `/anime/${t.slug}`,
            poster: t.poster,
            seed: t.slug,
            group: 'Тайтлы',
          })),
        });
      })
      .catch(() => {
        /* P2, GB-11: раньше ошибка глушилась и палитра писала «Ничего не нашлось».
           Теперь состояние ошибки выводится отдельно — сеть/500 не маскируются под пустоту. */
        if (!cancelled) setRemoteState({ key: debounced, items: [], error: true });
      });
    return () => {
      cancelled = true;
    };
  }, [debounced]);
  /* Результаты — только для ТЕКУЩего запроса: старые не мигают, sync-setState не нужен.
     useMemo — стабильная ссылка для deps списка items. */
  const remote = useMemo<Item[]>(() => (remoteState?.key === debounced ? remoteState.items : []), [remoteState, debounced]);
  const remoteLoading = Boolean(debounced) && remoteState?.key !== debounced;
  const remoteError = remoteState?.key === debounced && Boolean(remoteState.error);
  const listId = 'palette-listbox';

  const items = useMemo<Item[]>(() => {
    const actions = debounced ? ACTIONS.filter((a) => a.label.toLowerCase().includes(debounced.toLowerCase())) : ACTIONS.slice(0, 3);
    return [...remote, ...actions];
  }, [remote, debounced]);

  /* Аудит 30.09: вместо эффекта-сброса — кламп при рендере (список сузился —
     курсор автоматически в пределах; при новом открытии компонент перемонтируется). */
  const cursorIdx = items.length ? Math.min(cursor, items.length - 1) : 0;
  const activeId = items[cursorIdx] ? `palette-opt-${cursorIdx}` : undefined;

  if (!open) return null;

  const go = (item: Item) => {
    onClose();
    router.push(item.href);
  };

  return (
    <div
      className="palette-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Командная палитра поиска"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="palette">
        <div className="palette__head">
          <IconSearch size={16} />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Тайтл, жанр или действие…"
            aria-label="Поисковый запрос"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            autoComplete="off"
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setCursor((c) => Math.min(items.length - 1, c + 1));
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setCursor((c) => Math.max(0, c - 1));
              }
              if (e.key === 'Enter' && items[cursorIdx]) go(items[cursorIdx]);
            }}
          />
          <kbd className="palette__esc">Esc</kbd>
        </div>
        <div className="palette__list" role="listbox" id={listId} aria-label="Результаты поиска">
          {items.length === 0 ? (
            <p className="palette__empty" role={remoteError ? 'alert' : undefined}>
              <IconSparkles size={16} />
              {remoteLoading
                ? 'Ищем…'
                : remoteError
                  ? 'Не удалось выполнить поиск. Проверьте соединение и попробуйте ещё раз.'
                  : 'Ничего не нашлось. Попробуйте «Фрирен» или «экшен».'}
            </p>
          ) : (
            items.map((item, i) => (
              <button
                key={item.id}
                id={`palette-opt-${i}`}
                role="option"
                aria-selected={i === cursorIdx}
                className={`palette__item ${i === cursorIdx ? 'is-active' : ''}`}
                onMouseEnter={() => setCursor(i)}
                onClick={() => go(item)}
              >
                {item.poster && item.seed ? (
                  <span className="palette__poster">
                    <PosterArt src={item.poster} seed={item.seed} initials={item.label} alt="" width={34} />
                  </span>
                ) : (
                  <span className="palette__icon">
                    {item.group === 'Жанры' ? <IconGrid size={15} /> : <IconCalendar size={15} />}
                  </span>
                )}
                <span className="palette__label">{item.label}</span>
                <span className="palette__hint">{item.hint ?? item.group}</span>
              </button>
            ))
          )}
        </div>
        <div className="palette__foot">
          <span>↑↓ навигация</span>
          <span>Enter — открыть</span>
          <Link href="/search" onClick={onClose}>
            Расширенный поиск
          </Link>
        </div>
      </div>
    </div>
  );
}
