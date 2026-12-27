'use client';

import Link from 'next/link';
import { use, useCallback, useEffect, useState } from 'react';
import { useToast } from '@/components/ui/Toaster';
import { ReportForm } from '@/components/social/ReportForm';
import { timeAgo } from '@/lib/format';

interface Person {
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
}

interface ClubMember extends Person {
  role: 'owner' | 'member';
  joined_at: string | null;
}

interface ClubPost {
  id: string;
  text: string;
  created_at: string | null;
  is_own: boolean;
  author: Person;
}

interface ClubDetail {
  id: string;
  slug: string;
  name: string;
  description: string;
  is_private: boolean;
  created_at: string | null;
  is_owner: boolean;
  joined: boolean;
  authenticated: boolean;
  members: ClubMember[];
  posts: ClubPost[];
}

/** Страница клуба: участники, обсуждения, вступление/выход, жалобы на сообщения. */
export default function ClubPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const [club, setClub] = useState<ClubDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [membershipBusy, setMembershipBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/social/clubs/${encodeURIComponent(slug)}`, { credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as { club?: ClubDetail; error?: string };
      if (res.status === 404) {
        setNotFound(true);
        setClub(null);
        return;
      }
      if (!res.ok || !data.club) {
        setError(data.error ?? 'Не удалось загрузить клуб');
        return;
      }
      setClub(data.club);
      setNotFound(false);
      setError(null);
    } catch {
      setError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() асинхронный, setState после await
    void load();
  }, [load]);

  const send = async (event: React.FormEvent) => {
    event.preventDefault();
    if (sending || !text.trim() || !club) return;
    setSending(true);
    setFormError(null);
    try {
      const res = await fetch(`/api/social/clubs/${encodeURIComponent(slug)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setFormError(data.error ?? 'Не удалось отправить сообщение');
        return;
      }
      setText('');
      toast('Сообщение отправлено');
      await load();
    } catch {
      setFormError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setSending(false);
    }
  };

  const toggleMembership = async () => {
    if (!club || membershipBusy) return;
    if (!club.authenticated) {
      toast('Сначала войдите в аккаунт');
      return;
    }
    setMembershipBusy(true);
    try {
      const res = await fetch(`/api/social/clubs/${encodeURIComponent(slug)}/membership`, {
        method: club.joined ? 'DELETE' : 'POST',
        credentials: 'same-origin',
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        toast(data.error ?? 'Не удалось изменить участие');
        return;
      }
      setFormError(null);
      await load();
    } catch {
      toast('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setMembershipBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="container sp-stack" style={{ paddingTop: 16 }}>
        <p className="sp-muted" aria-live="polite">Загружаем клуб…</p>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="container sp-stack" style={{ paddingTop: 16 }}>
        <section className="sp-card">
          <h1 className="sp-title">Клуб не найден</h1>
          <p className="sp-muted" style={{ margin: 0 }}>Возможно, клуб удалён или является закрытым и недоступен для просмотра.</p>
          <div className="sp-row">
            <Link className="sp-btn sp-btn--primary sp-btn--sm" href="/clubs">К списку клубов</Link>
          </div>
        </section>
      </div>
    );
  }

  if (!club) {
    return (
      <div className="container sp-stack" style={{ paddingTop: 16 }}>
        <div className="sp-card" role="alert">
          <p className="sp-error" style={{ margin: 0 }}>{error ?? 'Не удалось загрузить клуб'}</p>
          <div className="sp-row">
            <button type="button" className="sp-btn sp-btn--sm" onClick={() => void load()}>Повторить</button>
            <Link className="sp-btn sp-btn--sm" href="/clubs">К клубам</Link>
          </div>
        </div>
      </div>
    );
  }

  const canWrite = club.joined && !(club.is_private && !club.authenticated);

  return (
    <div className="container club sp-stack" style={{ paddingTop: 16, paddingBottom: 32 }}>
      <div className="sp-row sp-row--between">
        <div>
          <div className="sp-row">
            <h1 className="sp-title" style={{ fontSize: 24 }}>{club.name}</h1>
            {club.is_private ? <span className="sp-badge">Закрытый</span> : <span className="sp-badge sp-badge--accent">Открытый</span>}
          </div>
          {club.description ? <p className="sp-text" style={{ marginTop: 6 }}>{club.description}</p> : null}
        </div>
        <div className="sp-row">
          <Link className="sp-btn sp-btn--sm" href="/clubs">← К клубам</Link>
          {club.authenticated ? (
            club.is_owner ? (
              <span className="sp-badge">Вы владелец</span>
            ) : (
              <button
                type="button"
                className={`sp-btn sp-btn--sm ${club.joined ? '' : 'sp-btn--primary'}`}
                onClick={() => void toggleMembership()}
                disabled={membershipBusy}
              >
                {membershipBusy ? 'Сохраняем…' : club.joined ? 'Выйти из клуба' : club.is_private ? 'Закрытый клуб' : 'Вступить'}
              </button>
            )
          ) : (
            <Link className="sp-btn sp-btn--primary sp-btn--sm" href={`/auth?next=${encodeURIComponent(`/clubs/${slug}`)}`}>
              Войти
            </Link>
          )}
        </div>
      </div>

      {club.is_private && !club.joined ? (
        <p className="sp-muted" style={{ margin: 0 }}>Закрытый клуб: вступление возможно только по приглашению владельца.</p>
      ) : null}

      <section className="sp-card">
        <h2 className="sp-title">Участники ({club.members.length})</h2>
        {club.members.length === 0 ? (
          <p className="sp-muted" style={{ margin: 0 }}>Пока никого.</p>
        ) : (
          <div className="sp-row">
            {club.members.map((m, idx) => (
              <span key={`${m.username ?? 'member'}-${idx}`} className="sp-badge">
                {m.username ? (
                  <Link href={`/profile/${encodeURIComponent(m.username)}`} style={{ color: 'inherit', textDecoration: 'none' }}>
                    {m.display_name || m.username}
                  </Link>
                ) : (
                  m.display_name ?? 'Участник'
                )}
                {m.role === 'owner' ? ' · владелец' : ''}
              </span>
            ))}
          </div>
        )}
      </section>

      <section className="sp-stack">
        <h2 className="sp-title">Обсуждения ({club.posts.length})</h2>

        {canWrite ? (
          <form className="sp-card" onSubmit={send}>
            <label className="sp-label">
              Сообщение в клуб
              <textarea
                className="sp-textarea"
                rows={3}
                maxLength={1000}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Написать в клуб…"
                required
                disabled={sending}
              />
            </label>
            {formError ? <p className="sp-error" role="alert">{formError}</p> : null}
            <div className="sp-row sp-row--between">
              <span className="sp-muted">{text.length}/1000</span>
              <button type="submit" className="sp-btn sp-btn--primary" disabled={sending || !text.trim()}>
                {sending ? 'Отправляем…' : 'Отправить'}
              </button>
            </div>
          </form>
        ) : (
          <p className="sp-muted" style={{ margin: 0 }}>
            {club.authenticated
              ? club.is_private
                ? 'Писать в закрытом клубе могут только участники.'
                : 'Вступите в клуб, чтобы участвовать в обсуждении.'
              : 'Войдите в аккаунт и вступите в клуб, чтобы писать в обсуждениях.'}
          </p>
        )}

        {error ? <p className="sp-error" role="alert">{error}</p> : null}

        {club.posts.length === 0 ? (
          <section className="sp-card">
            <p className="sp-muted" style={{ margin: 0 }}>Сообщений пока нет. Начните обсуждение первым.</p>
          </section>
        ) : (
          <ul className="sp-list">
            {club.posts.map((p) => {
              const name = p.author.display_name || p.author.username || 'Участник';
              const created = p.created_at ? Date.parse(p.created_at) : Number.NaN;
              return (
                <li key={p.id} className="sp-card">
                  <div className="sp-card__head">
                    <span>
                      {p.author.username ? (
                        <Link href={`/profile/${encodeURIComponent(p.author.username)}`} style={{ color: 'var(--text)', fontWeight: 700, textDecoration: 'none' }}>
                          {name}
                        </Link>
                      ) : (
                        <strong>{name}</strong>
                      )}
                      {p.is_own ? <span className="sp-muted"> · это вы</span> : null}
                    </span>
                    {Number.isFinite(created) ? <span className="sp-muted">{timeAgo(created)}</span> : null}
                  </div>
                  <p className="sp-text">{p.text}</p>
                  {!p.is_own ? (
                    <div className="sp-row">
                      <ReportForm targetType="club_post" targetId={p.id} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
