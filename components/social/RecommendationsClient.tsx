'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { FeedbackAction } from '@/lib/social/validation';

interface Reason {
  code: string;
  text: string;
}

interface RecoItem {
  kind: 'anime' | 'comics';
  id: string;
  title: string;
  genres: string[];
  poster?: string | null;
  score: number;
  reasons: Reason[];
}

interface RecoResponse {
  algorithm: string;
  mode: 'personalized' | 'cold_start';
  items: RecoItem[];
  authenticated: boolean;
  comicsAvailable: boolean;
  catalogSize: number;
  error?: string;
}

const FEEDBACK: Array<{ action: FeedbackAction; label: string }> = [
  { action: 'not_interested', label: 'Не интересно' },
  { action: 'hide', label: 'Скрыть' },
  { action: 'already_watched', label: 'Уже смотрел(а)' },
  { action: 'less_like_this', label: 'Меньше такого' },
];

/** Объяснимая гибридная подборка: детерминированный ранкер, не ML. */
export function RecommendationsClient() {
  const [data, setData] = useState<RecoResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/recommendations?limit=12', { credentials: 'same-origin' });
      const json = (await res.json().catch(() => ({}))) as RecoResponse;
      if (!res.ok) {
        setError(json.error ?? 'Не удалось построить рекомендации');
        return;
      }
      setData(json);
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() асинхронный, setState после await
    void load();
  }, [load]);

  const sendFeedback = async (item: RecoItem, action: FeedbackAction) => {
    const key = `${item.kind}:${item.id}`;
    if (busyId) return;
    setBusyId(key);
    setFeedbackError(null);
    try {
      const res = await fetch('/api/recommendations/feedback', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: item.kind, work_id: item.id, action }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setFeedbackError(json.error ?? 'Не удалось сохранить обратную связь');
        return;
      }
      const res2 = await fetch('/api/recommendations?limit=12', { credentials: 'same-origin' });
      const next = (await res2.json().catch(() => ({}))) as RecoResponse;
      if (res2.ok) setData(next);
      else await load();
    } catch {
      setFeedbackError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="container sp-stack" style={{ paddingTop: 16, paddingBottom: 32 }}>
      <div className="sp-row sp-row--between">
        <div>
          <h1 className="sp-title" style={{ fontSize: 24 }}>Рекомендации для вас</h1>
          <p className="sp-muted" style={{ marginTop: 4 }}>
            Детерминированный гибридный алгоритм: жанровые предпочтения, качество, популярность и интересы схожих читателей библиотек.
            Это не нейросеть и не машинное обучение — у каждой рекомендации есть понятная причина.
          </p>
        </div>
        <div className="sp-row">
          <Link className="sp-btn sp-btn--sm" href="/feed">Лента</Link>
          <Link className="sp-btn sp-btn--sm" href="/profile/library">Моя библиотека</Link>
          <button type="button" className="sp-btn sp-btn--primary sp-btn--sm" onClick={() => void load()} disabled={loading}>
            {loading ? 'Обновляем…' : 'Обновить'}
          </button>
        </div>
      </div>

      {loading && !data ? <p className="sp-muted" aria-live="polite">Подбираем произведения…</p> : null}

      {error ? (
        <div className="sp-card" role="alert">
          <p className="sp-error" style={{ margin: 0 }}>{error}</p>
          <div className="sp-row">
            <button type="button" className="sp-btn sp-btn--sm" onClick={() => void load()}>Повторить</button>
          </div>
        </div>
      ) : null}

      {data ? (
        <>
          <div className="sp-row">
            <span className="sp-badge sp-badge--accent">
              {data.mode === 'personalized' ? 'Персональная подборка' : 'Холодный старт'}
            </span>
            <span className="sp-muted">
              {data.mode === 'personalized'
                ? 'Учитываются ваша библиотека, прогресс и обратная связь.'
                : 'Добавьте произведения в библиотеку и оцените их — подборка станет персональной.'}
            </span>
          </div>

          {!data.authenticated ? (
            <div className="sp-card">
              <p className="sp-muted" style={{ margin: 0 }}>
                Вы не вошли: показаны популярные и качественные тайтлы. Чтобы получать персональные рекомендации и настраивать их, войдите в аккаунт.
              </p>
              <div className="sp-row">
                <Link className="sp-btn sp-btn--primary sp-btn--sm" href="/auth?next=%2Ffeed%2Frecommended">Войти</Link>
              </div>
            </div>
          ) : null}

          {!data.comicsAvailable ? (
            <p className="sp-muted" style={{ margin: 0 }}>
              Комиксы появятся в рекомендациях после подключения публичного каталога с подтверждёнными правами и русским текстом.
            </p>
          ) : null}

          {feedbackError ? <p className="sp-error" role="alert">{feedbackError}</p> : null}

          {data.items.length === 0 ? (
            <section className="sp-card">
              <h2 className="sp-title">Подборка пока пуста</h2>
              <p className="sp-muted" style={{ margin: 0 }}>
                Возможно, вы скрыли все кандидатов или каталог временно недоступен. Сбросьте обратную связь или вернитесь в каталог.
              </p>
              <div className="sp-row">
                <Link className="sp-btn sp-btn--sm" href="/catalog">В каталог</Link>
                <Link className="sp-btn sp-btn--sm" href="/profile/settings">Настройки</Link>
              </div>
            </section>
          ) : (
            <ul className="sp-list" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', display: 'grid' }}>
              {data.items.map((item) => {
                const key = `${item.kind}:${item.id}`;
                const href = item.kind === 'anime' ? `/anime/${encodeURIComponent(item.id)}` : null;
                return (
                  <li key={key} className="sp-reco-card">
                    {/* eslint-disable-next-line @next/next/no-img-element -- постер из каталога/Storage */}
                    {item.poster ? <img className="sp-reco-poster" src={item.poster} alt={`Постер: ${item.title}`} loading="lazy" /> : <div className="sp-reco-poster sp-reco-poster--empty">Нет постера</div>}
                    <div className="sp-row" style={{ gap: 6 }}>
                      <span className={`sp-badge ${item.kind === 'comics' ? '' : 'sp-badge--accent'}`}>
                        {item.kind === 'comics' ? 'Комикс' : 'Аниме'}
                      </span>
                      {item.genres.slice(0, 2).map((g) => (
                        <span key={g} className="sp-badge">{g}</span>
                      ))}
                    </div>
                    <h2 className="sp-reco-title">
                      {href ? <Link href={href}>{item.title}</Link> : item.title}
                    </h2>
                    <ul className="sp-reasons" aria-label="Почему рекомендуется">
                      {item.reasons.map((reason, idx) => (
                        <li key={`${reason.code}-${idx}`}>{reason.text}</li>
                      ))}
                    </ul>
                    <div className="sp-row" style={{ marginTop: 'auto' }}>
                      {href ? <Link className="sp-btn sp-btn--primary sp-btn--sm" href={href}>Открыть</Link> : null}
                      {data.authenticated
                        ? FEEDBACK.map((f) => (
                            <button
                              key={f.action}
                              type="button"
                              className="sp-btn sp-btn--sm"
                              disabled={busyId !== null}
                              onClick={() => void sendFeedback(item, f.action)}
                            >
                              {busyId === key ? '…' : f.label}
                            </button>
                          ))
                        : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : null}
    </div>
  );
}
