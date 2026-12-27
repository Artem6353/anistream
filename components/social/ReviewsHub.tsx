'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ReportForm } from '@/components/social/ReportForm';
import { timeAgo } from '@/lib/format';
import { WORK_KIND_LABEL, type WorkKind } from '@/lib/account/library';
import { MAX_COMMENT_TEXT, MAX_REVIEW_TEXT, type ReviewSort } from '@/lib/social/validation';

interface Author {
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
}

interface ReviewItem {
  id: string;
  kind: WorkKind;
  work_id: string;
  rating: number | null;
  text: string | null;
  is_spoiler: boolean;
  likes: number;
  dislikes: number;
  created_at: string | null;
  updated_at?: string | null;
  is_own: boolean;
  author: Author;
  my_reaction?: 'like' | 'dislike' | null;
  comments_count?: number;
}

interface CommentItem {
  id: string;
  parent: string;
  reply_to_id?: string | null;
  text: string | null;
  is_spoiler: boolean;
  created_at: string | null;
  likes?: number;
  dislikes?: number;
  is_own: boolean;
  author: Author;
}

const SORTS: Array<{ value: ReviewSort; label: string }> = [
  { value: 'new', label: 'Сначала новые' },
  { value: 'rating', label: 'По оценке' },
  { value: 'helpful', label: 'Самые полезные' },
];

function authorName(author: Author | null | undefined): string {
  return author?.display_name || author?.username || 'Участник';
}

function AuthorLine({ author, isOwn }: { author: Author; isOwn: boolean }) {
  const label = authorName(author);
  return (
    <span className="sp-muted" style={{ fontSize: 13 }}>
      {author.username ? (
        <Link href={`/profile/${encodeURIComponent(author.username)}`} style={{ color: 'var(--text)', fontWeight: 700, textDecoration: 'none' }}>
          {label}
        </Link>
      ) : (
        <strong style={{ color: 'var(--text)' }}>{label}</strong>
      )}
      {isOwn ? ' · это вы' : ''}
    </span>
  );
}

/** Ветка комментариев к отзыву: загрузка по требованию, ответы глубины 1, спойлеры. */
function ReviewComments({ reviewId, onCountChange }: { reviewId: string; onCountChange: (delta: number) => void }) {
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [spoiler, setSpoiler] = useState(false);
  const [replyTo, setReplyTo] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsAuth, setNeedsAuth] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/reviews/${encodeURIComponent(reviewId)}/comments`, { credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as { comments?: CommentItem[]; error?: string };
      if (!res.ok) {
        setError(data.error ?? 'Не удалось загрузить комментарии');
        return;
      }
      setComments(Array.isArray(data.comments) ? data.comments : []);
      setError(null);
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setLoading(false);
    }
  }, [reviewId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() асинхронный, setState после await
    void load();
  }, [load]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/reviews/${encodeURIComponent(reviewId)}/comments`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, is_spoiler: spoiler, reply_to_id: replyTo?.id ?? null }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status === 401) {
        setNeedsAuth(true);
        setError(data.error ?? 'Нужно войти в аккаунт');
        return;
      }
      if (!res.ok) {
        setError(data.error ?? 'Не удалось отправить комментарий');
        return;
      }
      setText('');
      setSpoiler(false);
      setReplyTo(null);
      onCountChange(1);
      await load();
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/reviews/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? 'Не удалось удалить комментарий');
        return;
      }
      onCountChange(-1);
      await load();
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sp-comments">
      {loading ? <p className="sp-muted">Загружаем комментарии…</p> : null}
      {error ? <p className="sp-error" role="alert">{error}</p> : null}
      {!loading && comments.length === 0 && !error ? <p className="sp-muted" style={{ margin: 0 }}>Комментариев пока нет.</p> : null}

      {comments.length > 0 ? (
        <ul className="sp-list">
          {comments.map((c) => {
            const isReply = Boolean(c.reply_to_id);
            const target = isReply ? comments.find((x) => x.id === c.reply_to_id) : null;
            return (
              <li key={c.id} className={`sp-comment ${isReply ? 'sp-comment--reply' : ''}`}>
                <div className="sp-row sp-row--between">
                  <span className="sp-row" style={{ gap: 6 }}>
                    <AuthorLine author={c.author} isOwn={c.is_own} />
                    {target ? <span className="sp-muted">→ {authorName(target.author)}</span> : null}
                    {c.is_spoiler ? <span className="sp-badge sp-badge--spoiler">Спойлер</span> : null}
                  </span>
                  {c.created_at ? <span className="sp-muted">{timeAgo(Date.parse(c.created_at))}</span> : null}
                </div>
                {c.text === null ? (
                  <p className="sp-muted" style={{ margin: 0 }}>Комментарий содержит спойлер и скрыт.</p>
                ) : (
                  <p className="sp-text" style={{ fontSize: 14 }}>{c.text}</p>
                )}
                <div className="sp-row">
                  {!isReply ? (
                    <button
                      type="button"
                      className="sp-btn sp-btn--sm"
                      onClick={() => setReplyTo({ id: c.id, name: authorName(c.author) })}
                    >
                      Ответить
                    </button>
                  ) : null}
                  {c.is_own ? (
                    <button type="button" className="sp-btn sp-btn--danger sp-btn--sm" disabled={busy} onClick={() => void remove(c.id)}>
                      Удалить
                    </button>
                  ) : (
                    <ReportForm targetType="comment" targetId={c.id} />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {needsAuth ? (
        <p className="sp-muted" style={{ margin: 0 }}>
          <Link href="/auth">Войдите</Link>, чтобы комментировать и отвечать.
        </p>
      ) : (
        <form className="sp-form" onSubmit={submit}>
          {replyTo ? (
            <div className="sp-row">
              <span className="sp-muted">Ответ для {replyTo.name}</span>
              <button type="button" className="sp-btn sp-btn--sm" onClick={() => setReplyTo(null)} disabled={busy}>
                Отменить ответ
              </button>
            </div>
          ) : null}
          <label className="sp-label">
            {replyTo ? 'Ваш ответ' : 'Ваш комментарий'}
            <textarea
              className="sp-textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={MAX_COMMENT_TEXT}
              rows={2}
              required
              disabled={busy}
              placeholder="Поделитесь мнением без спойлеров или отметьте их заранее"
            />
          </label>
          <div className="sp-row sp-row--between">
            <label className="sp-check">
              <input type="checkbox" checked={spoiler} onChange={(e) => setSpoiler(e.target.checked)} disabled={busy} />
              Содержит спойлер
            </label>
            <button type="submit" className="sp-btn sp-btn--primary sp-btn--sm" disabled={busy || !text.trim()}>
              {busy ? 'Отправляем…' : replyTo ? 'Ответить' : 'Отправить'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/** Хаб отзывов и оценок: фильтр по произведению, сортировка, спойлеры, реакции, комментарии, жалобы. */
export function ReviewsHub({
  initialKind = 'anime',
  initialWorkId = '',
  initialSort = 'new',
}: {
  initialKind?: WorkKind;
  initialWorkId?: string;
  initialSort?: ReviewSort;
}) {
  const [kind, setKind] = useState<WorkKind>(initialKind);
  const [workInput, setWorkInput] = useState(initialWorkId);
  const [sort, setSort] = useState<ReviewSort>(initialSort);
  const [applied, setApplied] = useState<{ kind: WorkKind; workId: string; sort: ReviewSort }>({
    kind: initialKind,
    workId: initialWorkId,
    sort: initialSort,
  });
  const [reviews, setReviews] = useState<ReviewItem[]>([]);
  const [total, setTotal] = useState(0);
  const [average, setAverage] = useState(0);
  const [loading, setLoading] = useState(Boolean(initialWorkId));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterError, setFilterError] = useState<string | null>(null);

  const [rating, setRating] = useState('8');
  const [text, setText] = useState('');
  const [spoiler, setSpoiler] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editRating, setEditRating] = useState('8');
  const [editText, setEditText] = useState('');
  const [editSpoiler, setEditSpoiler] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [reacting, setReacting] = useState<string | null>(null);

  const loadReviews = useCallback(async (target: { kind: WorkKind; workId: string; sort: ReviewSort }, offset: number, append: boolean) => {
    if (!target.workId) return;
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        kind: target.kind,
        work_id: target.workId,
        sort: target.sort,
        limit: '20',
        offset: String(offset),
      });
      const res = await fetch(`/api/reviews?${qs.toString()}`, { credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as {
        reviews?: ReviewItem[];
        total?: number;
        count?: number;
        average?: number;
        error?: string;
      };
      if (!res.ok) {
        setError(data.error ?? 'Не удалось загрузить отзывы');
        return;
      }
      const incoming = Array.isArray(data.reviews) ? data.reviews : [];
      setReviews((prev) => {
        if (!append) return incoming;
        const seen = new Set(prev.map((r) => r.id));
        return [...prev, ...incoming.filter((r) => !seen.has(r.id))];
      });
      setTotal(Number(data.total ?? 0));
      setAverage(Number(data.average ?? 0));
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    if (!applied.workId) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loadReviews() асинхронный, setState после await
    void loadReviews(applied, 0, false);
  }, [applied, loadReviews]);

  const applyFilter = (event: React.FormEvent) => {
    event.preventDefault();
    const workId = workInput.trim();
    if (!workId) {
      setFilterError('Укажите slug или идентификатор произведения');
      return;
    }
    setFilterError(null);
    setExpanded({});
    setEditingId(null);
    setApplied({ kind, workId, sort });
  };

  const changeSort = (next: ReviewSort) => {
    setSort(next);
    if (applied.workId) {
      setExpanded({});
      setEditingId(null);
      setApplied({ ...applied, sort: next });
    }
  };

  const submitReview = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !applied.workId) return;
    setSubmitting(true);
    setFormError(null);
    try {
      const res = await fetch('/api/reviews', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: applied.kind,
          work_id: applied.workId,
          rating: Number(rating),
          text,
          is_spoiler: spoiler,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; existingId?: string };
      if (res.status === 401) {
        setNeedsAuth(true);
        setFormError(data.error ?? 'Нужно войти в аккаунт');
        return;
      }
      if (res.status === 409) {
        setFormError(data.error ?? 'Вы уже оценили это произведение — отредактируйте существующий отзыв.');
        await loadReviews(applied, 0, false);
        if (data.existingId) setEditingId(data.existingId);
        return;
      }
      if (!res.ok) {
        setFormError(data.error ?? 'Не удалось сохранить отзыв');
        return;
      }
      setText('');
      setSpoiler(false);
      setRating('8');
      setNeedsAuth(false);
      await loadReviews(applied, 0, false);
    } catch {
      setFormError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setSubmitting(false);
    }
  };

  const startEdit = (review: ReviewItem) => {
    setEditingId(review.id);
    setEditRating(String(review.rating ?? 8));
    setEditText(review.text ?? '');
    setEditSpoiler(review.is_spoiler);
    setEditError(null);
  };

  const saveEdit = async (event: React.FormEvent, review: ReviewItem) => {
    event.preventDefault();
    if (editBusy) return;
    setEditBusy(true);
    setEditError(null);
    try {
      const res = await fetch(`/api/reviews/${encodeURIComponent(review.id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: review.kind,
          work_id: review.work_id,
          rating: Number(editRating),
          text: editText,
          is_spoiler: editSpoiler,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setEditError(data.error ?? 'Не удалось сохранить изменения');
        return;
      }
      setEditingId(null);
      await loadReviews(applied, 0, false);
    } catch {
      setEditError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setEditBusy(false);
    }
  };

  const removeReview = async (review: ReviewItem) => {
    if (typeof window !== 'undefined' && !window.confirm('Удалить отзыв? Вместе с ним будут скрыты комментарии к нему.')) return;
    setError(null);
    try {
      const res = await fetch(`/api/reviews/${encodeURIComponent(review.id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? 'Не удалось удалить отзыв');
        return;
      }
      await loadReviews(applied, 0, false);
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    }
  };

  const react = async (review: ReviewItem, reaction: 'like' | 'dislike') => {
    if (reacting) return;
    setReacting(review.id);
    setError(null);
    try {
      const res = await fetch(`/api/reviews/${encodeURIComponent(review.id)}/reactions`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: reaction }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        likes?: number;
        dislikes?: number;
        myReaction?: 'like' | 'dislike' | null;
        error?: string;
      };
      if (res.status === 401) {
        setNeedsAuth(true);
        setError(data.error ?? 'Нужно войти в аккаунт');
        return;
      }
      if (!res.ok) {
        setError(data.error ?? 'Не удалось сохранить реакцию');
        return;
      }
      setReviews((prev) =>
        prev.map((r) =>
          r.id === review.id
            ? { ...r, likes: Number(data.likes ?? r.likes), dislikes: Number(data.dislikes ?? r.dislikes), my_reaction: data.myReaction ?? null }
            : r,
        ),
      );
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setReacting(null);
    }
  };

  const toggleComments = (id: string) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));

  const changeCommentCount = (id: string, delta: number) => {
    setReviews((prev) =>
      prev.map((r) => (r.id === id ? { ...r, comments_count: Math.max(0, (r.comments_count ?? 0) + delta) } : r)),
    );
  };

  const workHref = applied.kind === 'anime' && applied.workId ? `/anime/${encodeURIComponent(applied.workId)}` : null;

  return (
    <div className="container sp-stack" style={{ paddingTop: 16, paddingBottom: 32 }}>
      <div className="sp-row sp-row--between">
        <div>
          <h1 className="sp-title" style={{ fontSize: 24 }}>Отзывы и оценки</h1>
          <p className="sp-muted" style={{ marginTop: 4 }}>
            Оценки по 10-балльной шкале, отзывы, реакции и обсуждения. Спойлеры скрыты по умолчанию для всех, кроме автора.
          </p>
        </div>
        <div className="sp-row">
          <Link className="sp-btn sp-btn--sm" href="/feed">Лента</Link>
          <Link className="sp-btn sp-btn--sm" href="/feed/recommended">Рекомендации</Link>
          <Link className="sp-btn sp-btn--sm" href="/clubs">Клубы</Link>
        </div>
      </div>

      <form className="sp-card" onSubmit={applyFilter}>
        <div className="sp-grid-2">
          <label className="sp-label">
            Тип произведения
            <select className="sp-select" value={kind} onChange={(e) => setKind(e.target.value === 'comics' ? 'comics' : 'anime')}>
              <option value="anime">{WORK_KIND_LABEL.anime}</option>
              <option value="comics">{WORK_KIND_LABEL.comics}</option>
            </select>
          </label>
          <label className="sp-label">
            Произведение (slug или id)
            <input
              className="sp-input"
              value={workInput}
              onChange={(e) => setWorkInput(e.target.value)}
              placeholder="например, slug тайтла из каталога"
              maxLength={160}
              required
            />
          </label>
          <label className="sp-label">
            Сортировка
            <select className="sp-select" value={sort} onChange={(e) => changeSort(e.target.value as ReviewSort)}>
              {SORTS.map((s) => (
                <option key={s.value} value={s.value}>{s.label}</option>
              ))}
            </select>
          </label>
          <div className="sp-row" style={{ alignItems: 'end' }}>
            <button type="submit" className="sp-btn sp-btn--primary">Показать отзывы</button>
          </div>
        </div>
        {filterError ? <p className="sp-error" role="alert">{filterError}</p> : null}
      </form>

      {!applied.workId ? (
        <section className="sp-card">
          <h2 className="sp-title">Выберите произведение</h2>
          <p className="sp-muted" style={{ margin: 0 }}>
            Укажите тип и slug произведения, чтобы увидеть оценки и отзывы. Ссылки на отзывы также есть в ленте активности.
          </p>
        </section>
      ) : (
        <>
          <div className="sp-row sp-row--between">
            <div className="sp-row">
              <span className="sp-badge sp-badge--accent">{WORK_KIND_LABEL[applied.kind]}</span>
              <strong>{applied.workId}</strong>
            </div>
            <div className="sp-row">
              {workHref ? <Link className="sp-btn sp-btn--sm" href={workHref}>Страница произведения</Link> : null}
              <button type="button" className="sp-btn sp-btn--sm" onClick={() => void loadReviews(applied, 0, false)} disabled={loading}>
                Обновить
              </button>
            </div>
          </div>

          <section className="sp-card" aria-live="polite">
            <div className="sp-row sp-row--between">
              <div className="sp-row" style={{ gap: 12 }}>
                <span className="sp-badge sp-badge--rating" style={{ fontSize: 16, padding: '6px 12px' }}>
                  ★ {total > 0 ? average.toFixed(1) : '—'} / 10
                </span>
                <span className="sp-muted">Оценок и отзывов: {total}</span>
              </div>
              <span className="sp-muted">Сортировка: {SORTS.find((s) => s.value === applied.sort)?.label}</span>
            </div>
          </section>

          <form className="sp-card" onSubmit={submitReview}>
            <h2 className="sp-title">Оставить отзыв</h2>
            {needsAuth ? (
              <p className="sp-muted" style={{ margin: 0 }}>
                <Link href={`/auth?next=${encodeURIComponent('/reviews')}`}>Войдите в аккаунт</Link>, чтобы оценивать, комментировать и жаловаться.
              </p>
            ) : null}
            <div className="sp-grid-2">
              <label className="sp-label">
                Оценка (1–10)
                <select className="sp-select" value={rating} onChange={(e) => setRating(e.target.value)} disabled={submitting}>
                  {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={String(n)}>{n} / 10</option>
                  ))}
                </select>
              </label>
            </div>
            <label className="sp-label">
              Текст отзыва
              <textarea
                className="sp-textarea"
                value={text}
                onChange={(e) => setText(e.target.value)}
                maxLength={MAX_REVIEW_TEXT}
                rows={4}
                required
                disabled={submitting}
                placeholder="Чем понравилось или не понравилось произведение? Без спойлеров или с пометкой ниже."
              />
            </label>
            <div className="sp-row sp-row--between">
              <label className="sp-check">
                <input type="checkbox" checked={spoiler} onChange={(e) => setSpoiler(e.target.checked)} disabled={submitting} />
                Отзыв содержит спойлеры
              </label>
              <span className="sp-muted">{text.length}/{MAX_REVIEW_TEXT}</span>
            </div>
            {formError ? <p className="sp-error" role="alert">{formError}</p> : null}
            <div className="sp-row">
              <button type="submit" className="sp-btn sp-btn--primary" disabled={submitting || !text.trim()}>
                {submitting ? 'Сохраняем…' : 'Опубликовать отзыв'}
              </button>
              <span className="sp-muted">Одна активная оценка на пользователя и произведение.</span>
            </div>
          </form>

          {error ? (
            <div className="sp-card" role="alert">
              <p className="sp-error" style={{ margin: 0 }}>{error}</p>
              <div className="sp-row">
                <button type="button" className="sp-btn sp-btn--sm" onClick={() => void loadReviews(applied, 0, false)}>Повторить</button>
              </div>
            </div>
          ) : null}

          {loading && reviews.length === 0 ? <p className="sp-muted" aria-live="polite">Загружаем отзывы…</p> : null}

          {!loading && !error && reviews.length === 0 ? (
            <section className="sp-card">
              <h2 className="sp-title">Отзывов пока нет</h2>
              <p className="sp-muted" style={{ margin: 0 }}>Станьте первым, кто оценит это произведение.</p>
            </section>
          ) : null}

          {reviews.length > 0 ? (
            <ul className="sp-list">
              {reviews.map((review) => {
                const isEditing = editingId === review.id;
                const commentsOpen = expanded[review.id] === true;
                const created = review.created_at ? Date.parse(review.created_at) : Number.NaN;
                const edited = review.updated_at && review.created_at && Date.parse(review.updated_at) > Date.parse(review.created_at) + 1000;
                return (
                  <li key={review.id} className="sp-card">
                    <div className="sp-card__head">
                      <span className="sp-row" style={{ gap: 8 }}>
                        <AuthorLine author={review.author} isOwn={review.is_own} />
                        {typeof review.rating === 'number' ? (
                          <span className="sp-badge sp-badge--rating">★ {review.rating}/10</span>
                        ) : null}
                        {review.is_spoiler ? <span className="sp-badge sp-badge--spoiler">Спойлер</span> : null}
                      </span>
                      <span className="sp-muted">
                        {Number.isFinite(created) ? timeAgo(created) : ''}
                        {edited ? ' · изменён' : ''}
                      </span>
                    </div>

                    {isEditing ? (
                      <form className="sp-form" onSubmit={(e) => void saveEdit(e, review)}>
                        <div className="sp-grid-2">
                          <label className="sp-label">
                            Оценка
                            <select className="sp-select" value={editRating} onChange={(e) => setEditRating(e.target.value)} disabled={editBusy}>
                              {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                                <option key={n} value={String(n)}>{n} / 10</option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <label className="sp-label">
                          Текст отзыва
                          <textarea
                            className="sp-textarea"
                            value={editText}
                            onChange={(e) => setEditText(e.target.value)}
                            maxLength={MAX_REVIEW_TEXT}
                            rows={4}
                            required
                            disabled={editBusy}
                          />
                        </label>
                        <label className="sp-check">
                          <input type="checkbox" checked={editSpoiler} onChange={(e) => setEditSpoiler(e.target.checked)} disabled={editBusy} />
                          Содержит спойлеры
                        </label>
                        {editError ? <p className="sp-error" role="alert">{editError}</p> : null}
                        <div className="sp-row">
                          <button type="submit" className="sp-btn sp-btn--primary sp-btn--sm" disabled={editBusy || !editText.trim()}>
                            {editBusy ? 'Сохраняем…' : 'Сохранить'}
                          </button>
                          <button type="button" className="sp-btn sp-btn--sm" onClick={() => setEditingId(null)} disabled={editBusy}>
                            Отмена
                          </button>
                        </div>
                      </form>
                    ) : review.text === null ? (
                      <p className="sp-muted" style={{ margin: 0 }}>
                        Отзыв помечен как спойлер. Текст скрыт — его видит только автор.
                      </p>
                    ) : (
                      <p className="sp-text">{review.text}</p>
                    )}

                    {!isEditing ? (
                      <div className="sp-row sp-row--between">
                        <div className="sp-row">
                          <button
                            type="button"
                            className={`sp-btn sp-btn--sm ${review.my_reaction === 'like' ? 'sp-btn--primary' : ''}`}
                            disabled={reacting !== null}
                            onClick={() => void react(review, 'like')}
                            aria-pressed={review.my_reaction === 'like'}
                          >
                            👍 Полезно · {review.likes}
                          </button>
                          <button
                            type="button"
                            className={`sp-btn sp-btn--sm ${review.my_reaction === 'dislike' ? 'sp-btn--primary' : ''}`}
                            disabled={reacting !== null}
                            onClick={() => void react(review, 'dislike')}
                            aria-pressed={review.my_reaction === 'dislike'}
                          >
                            👎 Не согласен · {review.dislikes}
                          </button>
                          <button
                            type="button"
                            className="sp-btn sp-btn--sm"
                            onClick={() => toggleComments(review.id)}
                            aria-expanded={commentsOpen}
                          >
                            💬 Комментарии ({review.comments_count ?? 0})
                          </button>
                        </div>
                        <div className="sp-row">
                          {review.is_own ? (
                            <>
                              <button type="button" className="sp-btn sp-btn--sm" onClick={() => startEdit(review)}>
                                Редактировать
                              </button>
                              <button type="button" className="sp-btn sp-btn--danger sp-btn--sm" onClick={() => void removeReview(review)}>
                                Удалить
                              </button>
                            </>
                          ) : (
                            <ReportForm targetType="review" targetId={review.id} />
                          )}
                        </div>
                      </div>
                    ) : null}

                    {commentsOpen ? (
                      <ReviewComments
                        reviewId={review.id}
                        onCountChange={(delta) => changeCommentCount(review.id, delta)}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          {reviews.length > 0 && reviews.length < total ? (
            <div className="sp-pagination">
              <button
                type="button"
                className="sp-btn"
                disabled={loadingMore}
                onClick={() => void loadReviews(applied, reviews.length, true)}
              >
                {loadingMore ? 'Загружаем…' : 'Загрузить ещё'}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
