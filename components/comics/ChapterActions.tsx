'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { ComicProgressItem } from '@/lib/comics/types';

/**
 * Действия на странице чтения:
 *   - external_link: кнопка «Читать на <источник>» (новая вкладка), клик
 *     отправляет fire-and-forget отметку о прочтении (keepalive);
 *   - permitted_embed: «Отметить прочитанной» + запасная ссылка на источник.
 * Прогресс хранится в user_comic_progress (RLS own-row); аноним видит 401 и
 * ссылку на вход с возвратом на эту же главу.
 */

type ProgressState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'error' }
  | { status: 'ready'; item: ComicProgressItem | null };

interface Props {
  chapterId: string;
  slug: string;
  mode: 'external_link' | 'permitted_embed' | '';
  /** https-ссылка из comic_public_chapters.reading_url. */
  href: string | null;
  sourceName: string | null;
  /** Кнопка «Отметить прочитанной» (embed-режим; у external её роль играет клик по ссылке). */
  showMarkButton: boolean;
}

export function ChapterActions({ chapterId, slug, mode, href, sourceName, showMarkButton }: Props) {
  const [state, setState] = useState<ProgressState>({ status: 'loading' });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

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
        if (!cancelled) setState({ status: 'ready', item });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [chapterId]);

  const markRead = () => {
    if (saving || saved) return;
    setSaving(true);
    fetch('/api/comics/progress', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter_id: chapterId, completed: true, page: 1 }),
    })
      .then(async (res) => {
        if (res.status === 401 || res.status === 503) {
          setState({ status: 'anonymous' });
          return;
        }
        if (!res.ok) return;
        const json = (await res.json()) as { item?: ComicProgressItem | null };
        setSaved(true);
        if (json.item) setState({ status: 'ready', item: json.item });
      })
      .catch(() => {})
      .finally(() => setSaving(false));
  };

  /* Fire-and-forget: вкладка источника открывается отдельно, отметка уходит с keepalive. */
  const onExternalClick = () => {
    try {
      void fetch('/api/comics/progress', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chapter_id: chapterId, completed: true, page: 1 }),
      }).catch(() => {});
    } catch {
      /* клик по ссылке не должен блокироваться */
    }
  };

  const item = state.status === 'ready' ? state.item : null;
  const isCompleted = saved || item?.completed === true;
  const sourceLabel = sourceName?.trim() || 'сайте источника';

  return (
    <div className="comic-actions">
      <div className="comic-actions__row">
        {mode === 'external_link' && href ? (
          <a
            className="btn btn--primary btn--lg"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={onExternalClick}
            data-testid="comic-read-external"
          >
            Читать на {sourceLabel} ↗
          </a>
        ) : null}
        {showMarkButton ? (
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
        {mode === 'permitted_embed' && href ? (
          <a className="btn btn--outline btn--md" href={href} target="_blank" rel="noopener noreferrer">
            Открыть на сайте источника ↗
          </a>
        ) : null}
      </div>
      {state.status === 'anonymous' ? (
        <p className="comic-actions__hint" data-testid="comic-login-hint">
          <Link href={`/auth?next=/comics/${slug}/${chapterId}`}>Войдите</Link>, чтобы сохранять прогресс чтения.
        </p>
      ) : null}
      {state.status === 'ready' && !isCompleted && item && item.page > 0 ? (
        <p className="comic-actions__hint">Вы остановились на странице {item.page}.</p>
      ) : null}
      {state.status === 'error' ? <p className="comic-actions__hint">Прогресс чтения сейчас недоступен.</p> : null}
    </div>
  );
}
