'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { timeAgo } from '@/lib/format';
import { feedInternalLink, feedPreview } from '@/lib/social/validation';

interface FeedActor {
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
}

interface FeedItem {
  id: number | string;
  type: string;
  kind?: string | null;
  work_id?: string | null;
  payload?: Record<string, unknown> | null;
  created_at?: string | null;
  actor?: FeedActor | null;
}

function describe(item: FeedItem): string {
  const p = item.payload ?? {};
  switch (item.type) {
    case 'watch': {
      const unit = p.unit === 'chapter' || item.kind === 'comics' ? 'главу' : 'серию';
      const n = typeof p.unit_number === 'number' ? p.unit_number : null;
      return item.kind === 'comics'
        ? `читает ${n !== null ? `главу ${n}` : 'комикс'}`
        : `смотрит ${n !== null ? `${unit} ${n}` : unit}`;
    }
    case 'review': {
      const rating = typeof p.rating === 'number' ? ` — оценка ${p.rating}/10` : '';
      return `оставил(а) отзыв${rating}`;
    }
    case 'comment':
      return 'прокомментировал(а) отзыв';
    case 'follow':
      return 'подписался(-ась) на пользователя';
    case 'club_post': {
      const slug = typeof p.club_slug === 'string' ? p.club_slug : null;
      return slug ? `написал(а) в клубе ${slug}` : 'написал(а) в клубе';
    }
    default:
      return 'обновил(а) активность';
  }
}

/** Лента событий подписок: курсор, дедупликация, скрытые спойлеры. */
export function FeedClient() {
  const [items, setItems] = useState<FeedItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const seen = useRef<Set<string>>(new Set());

  const load = useCallback(async (before: string | null, append: boolean) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const qs = before ? `?before=${encodeURIComponent(before)}&limit=20` : '?limit=20';
      const res = await fetch(`/api/feed${qs}`, { credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as {
        items?: FeedItem[];
        nextCursor?: string | null;
        error?: string;
      };
      if (res.status === 401) {
        setNeedsAuth(true);
        setItems([]);
        setCursor(null);
        return;
      }
      if (!res.ok) {
        setError(data.error ?? 'Не удалось загрузить ленту');
        return;
      }
      setNeedsAuth(false);
      if (!append) seen.current = new Set();
      const next: FeedItem[] = [];
      for (const item of data.items ?? []) {
        const key = String(item.id);
        if (seen.current.has(key)) continue;
        seen.current.add(key);
        next.push(item);
      }
      setItems((prev) => (append ? [...prev, ...next] : next));
      setCursor(data.nextCursor ?? null);
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() асинхронный, setState после await
    void load(null, false);
  }, [load]);

  return (
    <div className="container sp-stack" style={{ paddingTop: 16, paddingBottom: 32 }}>
      <div className="sp-row sp-row--between">
        <div>
          <h1 className="sp-title" style={{ fontSize: 24 }}>Лента активности</h1>
          <p className="sp-muted" style={{ marginTop: 4 }}>
            Серии, отзывы, комментарии и клубы людей, на которых вы подписаны.
          </p>
        </div>
        <div className="sp-row">
          <Link className="sp-btn sp-btn--sm" href="/feed/recommended">
            Рекомендации
          </Link>
          <Link className="sp-btn sp-btn--sm" href="/reviews">
            Отзывы
          </Link>
          <button
            type="button"
            className="sp-btn sp-btn--primary sp-btn--sm"
            onClick={() => void load(null, false)}
            disabled={loading || loadingMore}
          >
            {loading ? 'Обновляем…' : 'Обновить'}
          </button>
        </div>
      </div>

      {needsAuth ? (
        <section className="sp-card" aria-live="polite">
          <h2 className="sp-title">Нужно войти в аккаунт</h2>
          <p className="sp-muted" style={{ margin: 0 }}>Лента показывает активность ваших подписок и доступна после входа.</p>
          <div className="sp-row">
            <Link className="sp-btn sp-btn--primary" href="/auth?next=%2Ffeed">Войти</Link>
            <Link className="sp-btn" href="/catalog">Перейти в каталог</Link>
          </div>
        </section>
      ) : null}

      {!needsAuth && error ? (
        <div className="sp-card" role="alert">
          <p className="sp-error" style={{ margin: 0 }}>{error}</p>
          <div className="sp-row">
            <button type="button" className="sp-btn sp-btn--sm" onClick={() => void load(null, false)}>Повторить</button>
          </div>
        </div>
      ) : null}

      {!needsAuth && loading && items.length === 0 ? (
        <p className="sp-muted" aria-live="polite">Загружаем ленту…</p>
      ) : null}

      {!needsAuth && !loading && !error && items.length === 0 ? (
        <section className="sp-card">
          <h2 className="sp-title">Пока тихо</h2>
          <p className="sp-muted" style={{ margin: 0 }}>
            Подпишитесь на других пользователей, и здесь появятся их серии, отзывы и обсуждения. Найти людей можно через профили в каталоге и отзывах.
          </p>
          <div className="sp-row">
            <Link className="sp-btn sp-btn--sm" href="/reviews">Смотреть отзывы</Link>
            <Link className="sp-btn sp-btn--sm" href="/clubs">Клубы</Link>
          </div>
        </section>
      ) : null}

      {!needsAuth && items.length > 0 ? (
        <ul className="sp-list">
          {items.map((item) => {
            const actorName = item.actor?.display_name || item.actor?.username || 'Участник';
            const actorLink = item.actor?.username ? `/profile/${encodeURIComponent(item.actor.username)}` : null;
            const workLink = feedInternalLink({ type: item.type, kind: item.kind, work_id: item.work_id });
            const preview = feedPreview(item.payload, item.type);
            const isSpoiler = item.payload?.is_spoiler === true;
            const clubSlug = typeof item.payload?.club_slug === 'string' ? item.payload.club_slug : null;
            const created = item.created_at ? Date.parse(item.created_at) : Number.NaN;
            return (
              <li key={String(item.id)} className="sp-card">
                <div className="sp-card__head">
                  <span>
                    {actorLink ? (
                      <Link href={actorLink} style={{ color: 'var(--text)', fontWeight: 700, textDecoration: 'none' }}>
                        {actorName}
                      </Link>
                    ) : (
                      <strong>{actorName}</strong>
                    )}{' '}
                    <span className="sp-muted">{describe(item)}</span>
                  </span>
                  {Number.isFinite(created) ? <span className="sp-muted">{timeAgo(created)}</span> : null}
                </div>

                {item.work_id ? (
                  <div className="sp-row">
                    <span className={`sp-badge ${item.kind === 'comics' ? '' : 'sp-badge--accent'}`}>
                      {item.kind === 'comics' ? 'Комикс' : 'Аниме'}
                    </span>
                    <strong>{item.work_id}</strong>
                    {workLink ? (
                      <Link className="sp-btn sp-btn--sm" href={workLink}>Открыть</Link>
                    ) : (
                      <span className="sp-muted">публичная страница пока недоступна</span>
                    )}
                    {item.kind === 'anime' ? (
                      <Link
                        className="sp-btn sp-btn--sm"
                        href={`/reviews?kind=anime&work_id=${encodeURIComponent(item.work_id)}`}
                      >
                        Отзывы
                      </Link>
                    ) : null}
                  </div>
                ) : null}

                {clubSlug ? (
                  <div className="sp-row">
                    <Link className="sp-btn sp-btn--sm" href={`/clubs/${encodeURIComponent(clubSlug)}`}>
                      Клуб {clubSlug}
                    </Link>
                  </div>
                ) : null}

                {isSpoiler ? (
                  <p className="sp-muted" style={{ margin: 0 }}>
                    <span className="sp-badge sp-badge--spoiler">Спойлер</span> Текст скрыт, чтобы не испортить впечатление.
                  </p>
                ) : preview ? (
                  <p className="sp-text sp-text--clamped">{preview}</p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {!needsAuth && cursor ? (
        <div className="sp-pagination">
          <button
            type="button"
            className="sp-btn"
            disabled={loadingMore}
            onClick={() => void load(cursor, true)}
          >
            {loadingMore ? 'Загружаем…' : 'Загрузить ещё'}
          </button>
        </div>
      ) : null}
    </div>
  );
}
