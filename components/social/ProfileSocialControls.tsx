'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ReportForm } from '@/components/social/ReportForm';

interface Person {
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
}

interface Graph {
  username: string;
  is_self: boolean;
  authenticated: boolean;
  is_blocked: boolean;
  is_following: boolean;
  follow_requested: boolean;
  follows_me: boolean;
  incoming_request: boolean;
  can_view_connections: boolean;
  followers_count: number | null;
  following_count: number | null;
  followers: Person[];
  following: Person[];
}

function PersonLink({ person }: { person: Person }) {
  if (!person.username) return <span>{person.display_name ?? 'Участник'}</span>;
  return (
    <Link href={`/profile/${encodeURIComponent(person.username)}`}>
      {person.display_name || person.username}
    </Link>
  );
}

/** Подписки, заявки, блокировка и жалоба на публичном профиле. */
export function ProfileSocialControls({ username }: { username: string }) {
  const [graph, setGraph] = useState<Graph | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/social/graph?username=${encodeURIComponent(username)}`, { credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as { graph?: Graph; error?: string };
      if (!res.ok || !data.graph) {
        setError(data.error ?? 'Не удалось загрузить подписки');
        return;
      }
      setGraph(data.graph);
      setError(null);
    } catch {
      setError('Сеть недоступна. Попробуйте обновить страницу.');
    } finally {
      setLoading(false);
    }
  }, [username]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() асинхронный, setState после await
    void load();
  }, [load]);

  const act = async (action: string, run: () => Promise<Response>, success?: string) => {
    if (busy) return;
    setBusy(action);
    setError(null);
    try {
      const res = await run();
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? 'Не удалось выполнить действие');
        return;
      }
      await load();
      if (success) setError(null);
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setBusy(null);
    }
  };

  const json = (method: string, body?: unknown): RequestInit => ({
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (loading) return <p className="sp-muted" aria-live="polite">Загружаем подписки…</p>;
  if (!graph) {
    return (
      <p className="sp-error" role="alert">
        {error ?? 'Не удалось загрузить подписки'}{' '}
        <button type="button" className="sp-btn sp-btn--sm" onClick={() => void load()}>
          Повторить
        </button>
      </p>
    );
  }

  const followersCount = graph.can_view_connections ? (graph.followers_count ?? 0) : null;
  const followingCount = graph.can_view_connections ? (graph.following_count ?? 0) : null;

  return (
    <div className="sp-stack" style={{ marginTop: 12 }}>
      <div className="sp-row sp-row--between">
        <p className="sp-muted" style={{ margin: 0 }}>
          {graph.is_blocked
            ? 'Подписки и связи недоступны'
            : graph.can_view_connections
              ? `Подписчики: ${followersCount} · Подписки: ${followingCount}`
              : 'Подписчики и подписки скрыты'}
        </p>
        <div className="sp-row">
          {graph.authenticated && graph.is_self ? (
            <>
              <Link className="sp-btn sp-btn--sm" href="/profile/settings">
                Настройки профиля
              </Link>
              <Link className="sp-btn sp-btn--sm" href="/feed">
                Моя лента
              </Link>
            </>
          ) : null}

          {!graph.is_self && graph.authenticated && !graph.is_blocked ? (
            graph.is_following ? (
              <button
                type="button"
                className="sp-btn sp-btn--sm"
                disabled={busy !== null}
                onClick={() =>
                  void act('unfollow', () => fetch(`/api/social/follow?username=${encodeURIComponent(username)}`, json('DELETE')))
                }
              >
                {busy === 'unfollow' ? 'Отписываемся…' : 'Вы подписаны'}
              </button>
            ) : graph.follow_requested ? (
              <button
                type="button"
                className="sp-btn sp-btn--sm"
                disabled={busy !== null}
                onClick={() =>
                  void act('unfollow', () => fetch(`/api/social/follow?username=${encodeURIComponent(username)}`, json('DELETE')))
                }
              >
                {busy === 'unfollow' ? 'Отменяем…' : 'Заявка отправлена'}
              </button>
            ) : (
              <button
                type="button"
                className="sp-btn sp-btn--primary sp-btn--sm"
                disabled={busy !== null}
                onClick={() =>
                  void act('follow', () => fetch('/api/social/follow', json('POST', { username })))
                }
              >
                {busy === 'follow' ? 'Отправляем…' : 'Подписаться'}
              </button>
            )
          ) : null}

          {!graph.authenticated && !graph.is_self ? (
            <Link className="sp-btn sp-btn--primary sp-btn--sm" href={`/auth?next=${encodeURIComponent(`/profile/${username}`)}`}>
              Войти, чтобы подписаться
            </Link>
          ) : null}

          {graph.authenticated && graph.incoming_request && !graph.is_blocked ? (
            <>
              <button
                type="button"
                className="sp-btn sp-btn--primary sp-btn--sm"
                disabled={busy !== null}
                onClick={() =>
                  void act('accept', () => fetch('/api/social/follow/requests', json('POST', { username, accept: true })))
                }
              >
                {busy === 'accept' ? 'Принимаем…' : 'Принять заявку'}
              </button>
              <button
                type="button"
                className="sp-btn sp-btn--sm"
                disabled={busy !== null}
                onClick={() =>
                  void act('reject', () => fetch('/api/social/follow/requests', json('POST', { username, accept: false })))
                }
              >
                Отклонить
              </button>
            </>
          ) : null}

          {graph.authenticated && !graph.is_self ? (
            graph.is_blocked ? (
              <button
                type="button"
                className="sp-btn sp-btn--sm"
                disabled={busy !== null}
                onClick={() => void act('block', () => fetch('/api/social/block', json('POST', { username, blocked: false })))}
              >
                {busy === 'block' ? 'Сохраняем…' : 'Разблокировать'}
              </button>
            ) : (
              <button
                type="button"
                className="sp-btn sp-btn--danger sp-btn--sm"
                disabled={busy !== null}
                onClick={() => void act('block', () => fetch('/api/social/block', json('POST', { username, blocked: true })))}
              >
                {busy === 'block' ? 'Сохраняем…' : 'Заблокировать'}
              </button>
            )
          ) : null}

          {graph.authenticated && !graph.is_self ? <ReportForm targetType="profile" targetId={username} /> : null}
        </div>
      </div>

      {error ? <p className="sp-error" role="alert">{error}</p> : null}

      {graph.follows_me && !graph.is_self && !graph.is_blocked ? (
        <p className="sp-muted" style={{ margin: 0 }}>Этот пользователь подписан на вас.</p>
      ) : null}

      {graph.can_view_connections && !graph.is_blocked ? (
        <div className="sp-graph-lists">
          <details>
            <summary>Подписчики ({followersCount ?? 0})</summary>
            {graph.followers.length === 0 ? (
              <p className="sp-muted">Пока никого.</p>
            ) : (
              <ul className="sp-graph-list">
                {graph.followers.map((person, idx) => (
                  <li key={`${person.username ?? 'user'}-${idx}`}>
                    <PersonLink person={person} />
                  </li>
                ))}
              </ul>
            )}
          </details>
          <details>
            <summary>Подписки ({followingCount ?? 0})</summary>
            {graph.following.length === 0 ? (
              <p className="sp-muted">Пока никого.</p>
            ) : (
              <ul className="sp-graph-list">
                {graph.following.map((person, idx) => (
                  <li key={`${person.username ?? 'user'}-${idx}`}>
                    <PersonLink person={person} />
                  </li>
                ))}
              </ul>
            )}
          </details>
        </div>
      ) : null}
    </div>
  );
}
