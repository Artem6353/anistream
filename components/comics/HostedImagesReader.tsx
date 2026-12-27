'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import type { ComicChapterPage, ComicProgressItem } from '@/lib/comics/types';

/**
 * Читалка hosted-главы с изображениями (GB-16, reading_mode=licensed_hosted,
 * content_type=images). Страницы приходят из comic_public_chapter_pages (без
 * storage_path), каждая картинка грузится через серверный маршрут
 * /api/comics/pages/<UUID страницы> (проверка видимости + короткоживущая
 * signed-ссылка).
 *
 * Прогресс (user_comic_progress, RLS own-row):
 *   - при входе восстанавливаем недоконченную главу с сохранённой страницы;
 *   - при перелистывании сохраняем номер текущей страницы (page: N);
 *   - дойдя до последней страницы, глава отмечается прочитанной (completed).
 * Гость (401/503) читает страницы свободно и видит подсказку о входе.
 */

type ProgressState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'error' }
  | { status: 'ready'; page: number; completed: boolean };

interface Props {
  chapterId: string;
  slug: string;
  chapterLabel: string;
  pages: ComicChapterPage[];
  nextHref: string | null;
  nextLabel: string | null;
}

const pageImageUrl = (pageId: string): string => `/api/comics/pages/${encodeURIComponent(pageId)}`;

export function HostedImagesReader({ chapterId, slug, chapterLabel, pages, nextHref, nextLabel }: Props) {
  const total = pages.length;
  const [index, setIndex] = useState(0);
  const [state, setState] = useState<ProgressState>({ status: 'loading' });
  const [jump, setJump] = useState('');
  /* id страницы, чьё изображение не загрузилось: при листании сравнивается с текущей. */
  const [failedPageId, setFailedPageId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const navigatedRef = useRef(false);
  /* Последняя отправленная позиция: защищает от повторного POST с теми же значениями. */
  const lastPostedRef = useRef('');

  const ready = state.status === 'ready';
  const completed = state.status === 'ready' && state.completed;

  /* Начальный прогресс: догружаем после монтирования, как ChapterActions. */
  useEffect(() => {
    let cancelled = false;
    fetch('/api/comics/progress', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (res) => {
        if (cancelled) return;
        if (res.status === 401 || res.status === 503) {
          setState({ status: 'anonymous' });
          return;
        }
        if (!res.ok) {
          setState({ status: 'error' });
          return;
        }
        const json = (await res.json()) as { items?: ComicProgressItem[] };
        const item = (json.items ?? []).find((it) => it && it.chapterId === chapterId) ?? null;
        if (cancelled) return;
        const savedPage = item && Number.isInteger(item.page) && item.page > 0 ? item.page : 0;
        const isDone = item?.completed === true;
        setState({ status: 'ready', page: savedPage, completed: isDone });
        /* Продолжаем с места остановки, если пользователь ещё не листал сам. */
        if (savedPage >= 1 && !isDone && !navigatedRef.current) {
          setIndex(Math.min(savedPage, total) - 1);
        }
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [chapterId, total]);

  const postProgress = useCallback(
    (page: number, isCompleted: boolean) => {
      if (!ready) return Promise.resolve();
      const key = `${page}:${isCompleted}`;
      if (lastPostedRef.current === key) return Promise.resolve();
      lastPostedRef.current = key;
      setSaving(true);
      return fetch('/api/comics/progress', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chapter_id: chapterId, page, completed: isCompleted }),
      })
        .then(async (res) => {
          if (res.status === 401 || res.status === 503) {
            setState({ status: 'anonymous' });
            return;
          }
          if (!res.ok) {
            lastPostedRef.current = '';
            return;
          }
          const json = (await res.json()) as { item?: ComicProgressItem | null };
          if (json.item) setState({ status: 'ready', page: json.item.page, completed: json.item.completed });
        })
        .catch(() => {
          lastPostedRef.current = '';
        })
        .finally(() => setSaving(false));
    },
    [chapterId, ready],
  );

  /* Сохранение позиции при перелистывании: только после загрузки прогресса (ready). */
  useEffect(() => {
    if (!ready) return;
    const atLast = index === total - 1;
    void postProgress(index + 1, completed || atLast);
  }, [index, ready, completed, total, postProgress]);

  /* Предзагрузка следующей страницы. */
  useEffect(() => {
    const next = pages[index + 1];
    if (!next) return;
    const img = new Image();
    img.src = pageImageUrl(next.id);
  }, [index, pages]);

  const navigate = (nextIndex: number) => {
    if (nextIndex < 0 || nextIndex > total - 1) return;
    navigatedRef.current = true;
    setIndex(nextIndex);
  };

  const onJump = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const n = Number.parseInt(jump, 10);
    if (Number.isFinite(n) && n >= 1 && n <= total) {
      navigate(n - 1);
      setJump('');
    }
  };

  const markRead = () => {
    if (saving || !ready || completed) return;
    setState((prev) => (prev.status === 'ready' ? { ...prev, page: index + 1, completed: true } : prev));
    void postProgress(index + 1, true);
  };

  const page = pages[Math.min(index, total - 1)];
  if (!page) return null;
  const atEnd = index === total - 1;
  const isCompleted = ready && completed;
  const imgError = failedPageId === page.id;

  return (
    <div className="comic-hosted" data-testid="comic-hosted-reader" data-content-type="images">
      <div className="comic-hosted__toolbar">
        <button
          type="button"
          className="btn btn--outline btn--md"
          onClick={() => navigate(index - 1)}
          disabled={index <= 0}
          data-testid="comic-hosted-prev"
        >
          ← Назад
        </button>
        <span className="comic-hosted__counter" aria-live="polite" data-testid="comic-hosted-counter">
          Стр. {index + 1} из {total}
        </span>
        <button
          type="button"
          className="btn btn--outline btn--md"
          onClick={() => navigate(index + 1)}
          disabled={atEnd}
          data-testid="comic-hosted-next"
        >
          Вперёд →
        </button>
      </div>

      <div className="comic-hosted__stage">
        {imgError ? (
          <div className="comic-reader__fallback" data-testid="comic-hosted-page-error">
            <h2>Страница не загрузилась</h2>
            <p>Не удалось получить изображение. Обновите страницу или попробуйте позже.</p>
          </div>
        ) : (
          <img
            key={page.id}
            className="comic-hosted__page"
            data-testid="comic-hosted-page"
            src={pageImageUrl(page.id)}
            width={page.width}
            height={page.height}
            alt={`${chapterLabel}, страница ${page.page_number} из ${total}`}
            loading="eager"
            decoding="async"
            onError={() => setFailedPageId(page.id)}
          />
        )}
      </div>

      <div className="comic-hosted__toolbar comic-hosted__toolbar--bottom">
        <form className="comic-hosted__jump" onSubmit={onJump}>
          <label htmlFor={`comic-jump-${chapterId}`}>Страница</label>
          <input
            id={`comic-jump-${chapterId}`}
            type="number"
            inputMode="numeric"
            min={1}
            max={total}
            value={jump}
            onChange={(event) => setJump(event.target.value)}
            data-testid="comic-hosted-page-input"
          />
          <button type="submit" className="btn btn--ghost btn--md" data-testid="comic-hosted-go">
            Перейти
          </button>
        </form>
      </div>

      {state.status === 'anonymous' ? (
        <p className="comic-actions__hint" data-testid="comic-login-hint">
          <Link href={`/auth?next=/comics/${slug}/${chapterId}`}>Войдите</Link>, чтобы сохранять прогресс чтения.
        </p>
      ) : null}
      {state.status === 'error' ? <p className="comic-actions__hint">Прогресс чтения сейчас недоступен.</p> : null}

      {atEnd ? (
        <div className="comic-hosted__end" data-testid="comic-hosted-end">
          <p className="comic-hosted__end-text">
            {isCompleted ? 'Глава прочитана.' : 'Вы дочитали главу до конца.'}
          </p>
          <div className="comic-actions__row">
            {/* Кнопка отметки — только для авторизованного читателя; гостю ниже показана подсказка о входе. */}
            {ready && !isCompleted ? (
              <button
                type="button"
                className="btn btn--primary btn--md"
                onClick={markRead}
                disabled={saving}
                data-testid="comic-mark-read"
              >
                {saving ? 'Сохраняем…' : 'Отметить прочитанной'}
              </button>
            ) : null}
            {nextHref ? (
              <Link className="btn btn--primary btn--md" href={nextHref} data-testid="comic-hosted-next-chapter">
                {nextLabel ? `Читать: ${nextLabel}` : 'Следующая глава'}
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
