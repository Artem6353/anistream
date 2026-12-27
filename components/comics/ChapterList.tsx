'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { comicChapterContentLabel, comicChapterLabel, comicVolumeLabel } from '@/lib/comics/labels';
import type { ComicChapter, ComicProgressItem, ComicVolume } from '@/lib/comics/types';

/**
 * Список глав работы + кнопка «Продолжить чтение».
 *
 * Главы разных режимов (внешние, embed, hosted-изображения, hosted-текст)
 * показываются единым списком в порядке чтения и группируются по томам
 * (comic_public_volumes: номер тома + название).
 *
 * Прогресс (user_comic_progress) тянется с /api/comics/progress после монтирования:
 *   - гость (401/503) получает подсказку «Войдите, чтобы сохранять прогресс» и
 *     кнопку «Начать чтение» с первой главы;
 *   - пользователь с прогрессом — «Продолжить чтение» (последняя начатая и не
 *     завершённая глава), иначе первая непрочитанная, иначе «Перечитать» с начала.
 */

type ProgressState =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'error' }
  | { status: 'ready'; byChapter: Map<string, ComicProgressItem> };

interface Props {
  slug: string;
  chapters: ComicChapter[];
  /** Тома работы (comic_public_volumes); без них заголовки томов строятся по номеру главы. */
  volumes?: ComicVolume[];
}

function chapterVolume(ch: ComicChapter): string {
  if (ch.volume_text && ch.volume_text.trim()) return ch.volume_text.trim();
  return typeof ch.volume_number === 'number' ? comicVolumeLabel(ch.volume_number) : '';
}

type ChapterRow =
  | { kind: 'volume'; key: string; number: number; title: string | null }
  | { kind: 'chapter'; chapter: ComicChapter };

export function ChapterList({ slug, chapters, volumes = [] }: Props) {
  const [state, setState] = useState<ProgressState>({ status: 'loading' });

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
        const byChapter = new Map<string, ComicProgressItem>();
        for (const it of json.items ?? []) {
          if (it && typeof it.chapterId === 'string') byChapter.set(it.chapterId, it);
        }
        if (!cancelled) setState({ status: 'ready', byChapter });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const byChapter = state.status === 'ready' ? state.byChapter : null;

  /* Группировка по томам: заголовок тома один раз перед его главами (по порядку чтения). */
  const rows = useMemo<ChapterRow[]>(() => {
    const titles = new Map<number, string>();
    for (const v of volumes) {
      const title = v.title_ru?.trim();
      if (title) titles.set(v.volume_number, title);
    }
    const out: ChapterRow[] = [];
    let current: number | null | undefined;
    for (const ch of chapters) {
      const volumeNumber = typeof ch.volume_number === 'number' ? ch.volume_number : null;
      if (volumeNumber !== null && volumeNumber !== current) {
        out.push({ kind: 'volume', key: `volume-${volumeNumber}`, number: volumeNumber, title: titles.get(volumeNumber) ?? null });
      }
      current = volumeNumber;
      out.push({ kind: 'chapter', chapter: ch });
    }
    return out;
  }, [chapters, volumes]);

  const target = useMemo(() => {
    if (!chapters.length) return null;
    if (byChapter) {
      const started = chapters
        .filter((c) => {
          const p = byChapter.get(c.id);
          return p && !p.completed && p.page > 0;
        })
        .sort((a, b) => {
          const ta = byChapter.get(a.id)?.lastReadAt ?? '';
          const tb = byChapter.get(b.id)?.lastReadAt ?? '';
          return tb.localeCompare(ta);
        });
      if (started.length) return { chapter: started[0], label: 'Продолжить чтение' };
      const unread = chapters.find((c) => {
        const p = byChapter.get(c.id);
        return !p || !p.completed;
      });
      if (unread) return { chapter: unread, label: 'Начать чтение' };
      return { chapter: chapters[0], label: 'Перечитать' };
    }
    return { chapter: chapters[0], label: 'Начать чтение' };
  }, [chapters, byChapter]);

  return (
    <section className="comic-chapters" aria-label="Главы">
      <div className="comic-chapters__head">
        <h2>Главы</h2>
        {target ? (
          <Link
            className="btn btn--primary btn--md"
            href={`/comics/${slug}/${target.chapter.id}`}
            data-testid="comic-continue"
          >
            {target.label}
          </Link>
        ) : null}
      </div>

      {state.status === 'anonymous' ? (
        <p className="comic-actions__hint" data-testid="comic-list-login-hint">
          <Link href={`/auth?next=/comics/${slug}`}>Войдите</Link>, чтобы видеть прогресс чтения и продолжать с места остановки.
        </p>
      ) : null}
      {state.status === 'error' ? <p className="comic-actions__hint">Прогресс чтения сейчас недоступен.</p> : null}

      {chapters.length ? (
        <ul className="comic-chapter-list">
          {rows.map((row) => {
            if (row.kind === 'volume') {
              return (
                <li key={row.key} className="comic-volume" data-testid="comic-volume-header">
                  <span className="comic-volume__num">{comicVolumeLabel(row.number)}</span>
                  {row.title ? <span className="comic-volume__title">{row.title}</span> : null}
                </li>
              );
            }
            const ch = row.chapter;
            const p = byChapter?.get(ch.id) ?? null;
            const vol = chapterVolume(ch);
            const meta = [vol, comicChapterContentLabel(ch), ch.language ? ch.language.toUpperCase() : ''].filter(Boolean);
            const isTextChapter = ch.reading_mode === 'licensed_hosted' && ch.content_type === 'text';
            return (
              <li key={ch.id} className="comic-chapter" data-testid="comic-chapter-row">
                <Link className="comic-chapter__link" href={`/comics/${slug}/${ch.id}`}>
                  <span className="comic-chapter__num">{comicChapterLabel(ch)}</span>
                  {ch.title_ru ? <span className="comic-chapter__name">{ch.title_ru}</span> : null}
                  {meta.length ? <span className="comic-chapter__meta">{meta.join(' · ')}</span> : null}
                </Link>
                {p?.completed ? <span className="comic-chapter__badge is-done">Прочитано</span> : null}
                {p && !p.completed && p.page > 0 ? (
                  <span className="comic-chapter__badge">{isTextChapter ? 'Читается' : `Стр. ${p.page}`}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="empty-state" data-testid="comic-chapters-empty">
          <h2>Глав пока нет</h2>
          <p>Источники чтения для этой работы ещё не подключены.</p>
        </div>
      )}
    </section>
  );
}
