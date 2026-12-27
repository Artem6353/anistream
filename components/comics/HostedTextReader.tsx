'use client';

import { createElement, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { comicCharCountLabel, comicWordCountLabel } from '@/lib/comics/labels';
import { parseComicText } from '@/lib/comics/text';
import type { ComicChapterText, ComicProgressItem, ComicTextBlock } from '@/lib/comics/types';

/**
 * Читалка текстовой hosted-главы / новеллы (GB-16: licensed_hosted + text).
 * Текст приходит из comic_public_chapter_texts (только ru) и рендерится
 * React-элементами по блокам — без dangerouslySetInnerHTML и сырого HTML.
 *
 * Прогресс: при открытии главы authenticated-пользователю сохраняется
 * page: 1 (глава начата), кнопка «Отметить прочитанной» ставит completed.
 * Гость (401/503) читает текст свободно и видит подсказку о входе.
 */

type ProgressState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'error' }
  | { status: 'ready'; page: number; completed: boolean };

interface Props {
  chapterId: string;
  slug: string;
  text: ComicChapterText;
  nextHref: string | null;
  nextLabel: string | null;
}

function renderBlock(block: ComicTextBlock, key: number) {
  switch (block.type) {
    case 'heading': {
      const tag = `h${block.level}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return createElement(tag, { key, className: 'comic-text__heading' }, block.text);
    }
    case 'quote':
      return (
        <blockquote key={key} className="comic-text__quote">
          <p>{block.text}</p>
        </blockquote>
      );
    case 'list': {
      const items = block.items.map((item, i) => <li key={i}>{item}</li>);
      return block.ordered ? (
        <ol key={key} className="comic-text__list">
          {items}
        </ol>
      ) : (
        <ul key={key} className="comic-text__list">
          {items}
        </ul>
      );
    }
    case 'divider':
      return <hr key={key} className="comic-text__divider" />;
    default:
      return (
        <p key={key} className="comic-text__paragraph">
          {block.text}
        </p>
      );
  }
}

export function HostedTextReader({ chapterId, slug, text, nextHref, nextLabel }: Props) {
  const [state, setState] = useState<ProgressState>({ status: 'loading' });
  const [saving, setSaving] = useState(false);

  const blocks = useMemo(() => parseComicText(text.content, text.format), [text.content, text.format]);

  const postProgress = useCallback(
    (nextCompleted: boolean) => {
      setSaving(true);
      return fetch('/api/comics/progress', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chapter_id: chapterId, page: 1, completed: nextCompleted }),
      })
        .then(async (res) => {
          if (res.status === 401 || res.status === 503) {
            setState({ status: 'anonymous' });
            return;
          }
          if (!res.ok) return;
          const json = (await res.json()) as { item?: ComicProgressItem | null };
          if (json.item) setState({ status: 'ready', page: Math.max(1, json.item.page), completed: json.item.completed });
        })
        .catch(() => {})
        .finally(() => setSaving(false));
    },
    [chapterId],
  );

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
        const isDone = item?.completed === true;
        const page = item && Number.isInteger(item.page) && item.page > 0 ? item.page : 0;
        setState({ status: 'ready', page, completed: isDone });
        /* Новая или незавершённая глава: фиксируем начало чтения (page >= 1). */
        if (!isDone && page < 1) void postProgress(false);
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [chapterId, postProgress]);

  const isReady = state.status === 'ready';
  const isCompleted = state.status === 'ready' && state.completed;

  const markRead = () => {
    if (saving || !isReady || isCompleted) return;
    setState((prev) => (prev.status === 'ready' ? { ...prev, page: Math.max(1, prev.page), completed: true } : prev));
    void postProgress(true);
  };

  return (
    <div className="comic-hosted" data-testid="comic-hosted-reader" data-content-type="text">
      <p className="comic-hosted__meta" data-testid="comic-text-meta">
        {comicWordCountLabel(text.word_count)} · {comicCharCountLabel(text.char_count)}
      </p>

      <article className="comic-text" data-testid="comic-hosted-text-reader" lang="ru">
        {blocks.length ? (
          blocks.map((block, i) => renderBlock(block, i))
        ) : (
          <p className="comic-reader__fallback">Текст главы пуст.</p>
        )}
      </article>

      <div className="comic-hosted__end" data-testid="comic-hosted-end">
        <div className="comic-actions__row">
          {/* Кнопка отметки — только для авторизованного читателя; гостю ниже показана подсказка о входе. */}
          {isReady ? (
            <button
              type="button"
              className={`btn ${isCompleted ? 'btn--outline' : 'btn--primary'} btn--md`}
              onClick={markRead}
              disabled={saving || isCompleted}
              aria-pressed={isCompleted}
              data-testid="comic-mark-read"
            >
              {isCompleted ? 'Прочитано ✓' : saving ? 'Сохраняем…' : 'Отметить прочитанной'}
            </button>
          ) : null}
          {nextHref ? (
            <Link className="btn btn--outline btn--md" href={nextHref} data-testid="comic-hosted-next-chapter">
              {nextLabel ? `Читать: ${nextLabel}` : 'Следующая глава'}
            </Link>
          ) : null}
        </div>
      </div>

      {state.status === 'anonymous' ? (
        <p className="comic-actions__hint" data-testid="comic-login-hint">
          <Link href={`/auth?next=/comics/${slug}/${chapterId}`}>Войдите</Link>, чтобы сохранять прогресс чтения.
        </p>
      ) : null}
      {state.status === 'error' ? <p className="comic-actions__hint">Прогресс чтения сейчас недоступен.</p> : null}
    </div>
  );
}
