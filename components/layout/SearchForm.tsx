'use client';

import { useEffect, useId, useRef, useState, useTransition, type MouseEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useDebouncedValue } from '@/lib/hooks';
import { IconSearch } from '@/components/ui/icons';

interface Suggestion {
  slug: string;
  ru: string;
  romaji: string;
  year: number;
  score: number;
  poster: string;
}

/** Активные параметры /search, которые форма обязана сохранять при новом запросе. */
export type SearchFormParams = Record<string, string | undefined>;

/** URL страницы поиска: q + фильтры (page сбрасывается — новая выдача с 1-й страницы). */
export function buildSearchUrl(q: string, params?: SearchFormParams): string {
  const p = new URLSearchParams();
  const trimmed = q.trim();
  if (trimmed) p.set('q', trimmed);
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v && k !== 'q' && k !== 'page') p.set(k, v);
  }
  const s = p.toString();
  return `/search${s ? `?${s}` : ''}`;
}

type Remote =
  | { key: string; status: 'ok'; items: Suggestion[] }
  | { key: string; status: 'error' };

/**
 * Живой поиск v2 (P2, GB-11).
 *
 * Что изменилось против v1:
 *  - на монтировании URL больше НЕ перезаписывается (v1 делал router.replace
 *    даже без ввода и ломал точку входа);
 *  - переход — router.push в startTransition: запросы попадают в историю
 *    («Назад» возвращает предыдущий запрос), есть pending-индикатор — гонки
 *    устаревших ответов больше не мигают выдачей;
 *  - подсказки из /api/search с AbortController (отмена предыдущего запроса),
 *    состояниями загрузки/ошибки/пусто, Retry и навигацией ↑↓/Enter/Esc;
 *  - кнопка очистки, aria-combobox/listbox/activedescendant;
 *  - фильтры текущей выдачи сохраняются при вводе нового запроса.
 */
export function SearchForm({
  initial,
  params,
  autoFocus = true,
}: {
  initial: string;
  params?: SearchFormParams;
  autoFocus?: boolean;
}) {
  const [value, setValue] = useState(initial);
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<{ key: string; i: number }>({ key: '', i: -1 });
  const [remote, setRemote] = useState<Remote | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const debounced = useDebouncedValue(value, 300);
  const sugQuery = useDebouncedValue(value.trim(), 180);
  const sugKey = sugQuery.trim();

  /* Последний запрос, который мы сами отправили в URL (или получили с сервера).
     Нужен, чтобы: (1) не пушить повторно; (2) синхронизировать поле при
     «Назад/Вперёд» — сервер присылает новый initial. */
  const lastPushed = useRef(initial.trim());
  useEffect(() => {
    if (initial.trim() === lastPushed.current) return;
    lastPushed.current = initial.trim();
    /* Синхронизация поля с URL при history-навигации («Назад/Вперёд»). */
    setValue(initial);
  }, [initial]);

  /* Навигация по debounced-значению. На монтировании lastPushed === initial → no-op. */
  useEffect(() => {
    const next = debounced.trim();
    if (next === lastPushed.current) return;
    lastPushed.current = next;
    const url = buildSearchUrl(next, params);
    startTransition(() => {
      router.push(url, { scroll: false });
    });
  }, [debounced, params, router]);

  /* S5: цель Метрики «search» — первый непустой запрос сессии ввода
     (событие aninova:goal ловит components/system/Metrika.tsx). */
  const prevDebounced = useRef(debounced);
  useEffect(() => {
    if (debounced.trim() && !prevDebounced.current.trim()) {
      window.dispatchEvent(new CustomEvent('aninova:goal', { detail: 'search' }));
    }
    prevDebounced.current = debounced;
  }, [debounced]);

  /* Подсказки: отмена устаревшего запроса через AbortController. */
  useEffect(() => {
    if (!sugKey) return;
    const ac = new AbortController();
    fetch(`/api/search?q=${encodeURIComponent(sugKey)}&limit=6`, { signal: ac.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<{ items?: Suggestion[] }>;
      })
      .then((j) => {
        if (ac.signal.aborted) return;
        setRemote({ key: sugKey, status: 'ok', items: Array.isArray(j?.items) ? j!.items! : [] });
      })
      .catch(() => {
        if (ac.signal.aborted) return;
        setRemote({ key: sugKey, status: 'error' });
      });
    return () => ac.abort();
  }, [sugKey, retryKey]);

  /* Выводимые состояния: для текущего sugKey — из remote, иначе «загружается». */
  const remoteFor = remote && remote.key === sugKey ? remote : null;
  const loading = Boolean(sugKey) && !remoteFor;
  const suggestions = remoteFor?.status === 'ok' ? remoteFor.items : [];
  const remoteError = remoteFor?.status === 'error';
  const showList = open && Boolean(sugKey);
  const cursorIdx = cursor.key === sugKey && suggestions.length ? Math.min(cursor.i, suggestions.length - 1) : -1;

  const push = (q: string) => {
    const next = q.trim();
    if (next === lastPushed.current) return;
    lastPushed.current = next;
    startTransition(() => {
      router.push(buildSearchUrl(next, params), { scroll: false });
    });
  };

  const clear = () => {
    setValue('');
    setOpen(false);
    inputRef.current?.focus();
  };

  const pick = (s: Suggestion) => {
    setOpen(false);
    router.push(`/anime/${s.slug}`);
  };

  const keepFocus = (e: MouseEvent) => e.preventDefault();

  return (
    <div
      className="search-form__wrap"
      ref={rootRef}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <form
        className="search-form"
        role="search"
        aria-busy={pending}
        onSubmit={(e) => {
          e.preventDefault();
          setOpen(false);
          push(value);
        }}
      >
        <IconSearch size={17} />
        <input
          ref={inputRef}
          className="input"
          type="search"
          value={value}
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && cursorIdx >= 0 ? `${listId}-opt-${cursorIdx}` : undefined}
          aria-label="Поисковый запрос"
          autoComplete="off"
          enterKeyHint="search"
          placeholder="Название, жанр или год…"
          autoFocus={autoFocus}
          onChange={(e) => {
            setValue(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              if (!open) setOpen(true);
              if (suggestions.length) setCursor({ key: sugKey, i: Math.min(suggestions.length - 1, cursorIdx + 1) });
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              if (suggestions.length) setCursor({ key: sugKey, i: Math.max(-1, cursorIdx - 1) });
            } else if (e.key === 'Enter') {
              if (showList && cursorIdx >= 0 && suggestions[cursorIdx]) {
                e.preventDefault();
                pick(suggestions[cursorIdx]);
              }
            } else if (e.key === 'Escape') {
              e.preventDefault();
              if (showList) setOpen(false);
              else if (value) clear();
              else inputRef.current?.blur();
            }
          }}
        />
        {pending ? <span className="search-form__spinner" role="status" aria-label="Идёт поиск" /> : null}
        {value ? (
          <button type="button" className="search-form__clear" aria-label="Очистить запрос" onClick={clear}>
            ✕
          </button>
        ) : null}
      </form>

      {showList ? (
        <div className="search-suggest" id={listId} role="listbox" aria-label="Подсказки поиска">
          {loading ? (
            <p className="search-suggest__state" role="status">
              Ищем…
            </p>
          ) : remoteError ? (
            <p className="search-suggest__state search-suggest__state--error" role="alert">
              Не удалось загрузить подсказки.{' '}
              <button
                type="button"
                className="search-suggest__retry"
                onMouseDown={keepFocus}
                onClick={() => {
                  setRemote(null);
                  setRetryKey((k) => k + 1);
                }}
              >
                Повторить
              </button>
            </p>
          ) : suggestions.length === 0 ? (
            <p className="search-suggest__state">Подсказок нет — нажмите Enter для полного поиска.</p>
          ) : (
            <>
              {suggestions.map((s, i) => (
                <button
                  key={s.slug}
                  id={`${listId}-opt-${i}`}
                  type="button"
                  role="option"
                  aria-selected={i === cursorIdx}
                  className={`search-suggest__item ${i === cursorIdx ? 'is-active' : ''}`}
                  onMouseDown={keepFocus}
                  onMouseEnter={() => setCursor({ key: sugKey, i })}
                  onClick={() => pick(s)}
                >
                  <span className="search-suggest__title">{s.ru}</span>
                  <span className="search-suggest__meta">
                    {s.romaji}
                    {s.year ? ` · ${s.year}` : ''}
                  </span>
                </button>
              ))}
              <button
                type="button"
                className="search-suggest__all"
                onMouseDown={keepFocus}
                onClick={() => {
                  setOpen(false);
                  push(value);
                }}
              >
                Все результаты поиска →
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
