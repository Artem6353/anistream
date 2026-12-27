'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useToast } from '@/components/ui/Toaster';

interface Club {
  id: string;
  slug: string;
  name: string;
  description: string;
  is_private: boolean;
  created_at: string | null;
  members: number;
  joined: boolean;
}

/** Клубы по интересам: список, поиск, создание (открытый/закрытый), вступление и выход через API. */
export default function ClubsPage() {
  const [clubs, setClubs] = useState<Club[]>([]);
  const [authenticated, setAuthenticated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [isPrivate, setIsPrivate] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const toast = useToast();

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/social/clubs', { credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as { clubs?: Club[]; authenticated?: boolean; error?: string };
      if (!res.ok) {
        setError(data.error ?? 'Не удалось загрузить клубы');
        return;
      }
      setClubs(Array.isArray(data.clubs) ? data.clubs : []);
      setAuthenticated(data.authenticated === true);
      setError(null);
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

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy('create');
    setCreateError(null);
    try {
      const res = await fetch('/api/social/clubs', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), description: desc.trim(), is_private: isPrivate }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setCreateError(data.error ?? 'Не удалось создать клуб');
        return;
      }
      setName('');
      setDesc('');
      setIsPrivate(false);
      toast('Клуб создан');
      await load();
    } catch {
      setCreateError('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (club: Club) => {
    if (busy) return;
    if (!authenticated) {
      toast('Сначала войдите в аккаунт');
      return;
    }
    setBusy(club.slug);
    setError(null);
    try {
      const res = await fetch(
        `/api/social/clubs/${encodeURIComponent(club.slug)}/membership`,
        { method: club.joined ? 'DELETE' : 'POST', credentials: 'same-origin' },
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        toast(data.error ?? 'Не удалось изменить участие');
        return;
      }
      await load();
    } catch {
      toast('Сеть недоступна. Попробуйте ещё раз.');
    } finally {
      setBusy(null);
    }
  };

  const shown = clubs.filter((c) => {
    const needle = q.trim().toLowerCase();
    if (!needle) return true;
    return c.name.toLowerCase().includes(needle) || c.slug.includes(needle) || c.description.toLowerCase().includes(needle);
  });

  return (
    <div className="container clubs sp-stack" style={{ paddingTop: 16, paddingBottom: 32 }}>
      <div className="sp-row sp-row--between">
        <div>
          <h1 className="sp-title" style={{ fontSize: 24 }}>Клубы по интересам</h1>
          <p className="sp-muted" style={{ marginTop: 4 }}>
            Сообщества по жанрам и тайтлам: обсуждения внутри клуба, открытые и закрытые по приглашению.
          </p>
        </div>
        <div className="sp-row">
          <Link className="sp-btn sp-btn--sm" href="/feed">Лента</Link>
          <Link className="sp-btn sp-btn--sm" href="/reviews">Отзывы</Link>
        </div>
      </div>

      <label className="sp-label">
        Поиск клуба
        <input
          className="sp-input"
          placeholder="Название, адрес или описание…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          maxLength={80}
        />
      </label>

      {authenticated ? (
        <form className="sp-card" onSubmit={create}>
          <h2 className="sp-title">Создать клуб</h2>
          <div className="sp-grid-2">
            <label className="sp-label">
              Название
              <input
                className="sp-input"
                placeholder="Например, Уютные онгоинги"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={60}
                required
              />
            </label>
            <label className="sp-label">
              Описание
              <input
                className="sp-input"
                placeholder="О чём клуб (необязательно)"
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                maxLength={500}
              />
            </label>
          </div>
          <div className="sp-row sp-row--between">
            <label className="sp-check">
              <input type="checkbox" checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} />
              Закрытый клуб (вступление только по приглашению)
            </label>
            <button type="submit" className="sp-btn sp-btn--primary" disabled={busy === 'create' || !name.trim()}>
              {busy === 'create' ? 'Создаём…' : 'Создать клуб'}
            </button>
          </div>
          {createError ? <p className="sp-error" role="alert">{createError}</p> : null}
          <p className="sp-muted" style={{ margin: 0 }}>
            Адрес клуба формируется из латинских букв и цифр названия; если их нет — укажите название латиницей.
          </p>
        </form>
      ) : (
        <p className="sp-muted" style={{ margin: 0 }}>
          <Link href="/auth?next=%2Fclubs">Войдите</Link>, чтобы создавать клубы и вступать в них.
        </p>
      )}

      {error ? (
        <div className="sp-card" role="alert">
          <p className="sp-error" style={{ margin: 0 }}>{error}</p>
          <div className="sp-row">
            <button type="button" className="sp-btn sp-btn--sm" onClick={() => void load()}>Повторить</button>
          </div>
        </div>
      ) : null}

      {loading ? <p className="sp-muted" aria-live="polite">Загружаем клубы…</p> : null}

      {!loading && !error && shown.length === 0 ? (
        <section className="sp-card">
          <h2 className="sp-title">{clubs.length === 0 ? 'Клубов пока нет' : 'Ничего не найдено'}</h2>
          <p className="sp-muted" style={{ margin: 0 }}>
            {clubs.length === 0
              ? 'Создайте первый клуб по интересам — он появится в списке для всех участников.'
              : 'Попробуйте изменить поисковый запрос.'}
          </p>
        </section>
      ) : null}

      {shown.length > 0 ? (
        <ul className="sp-list">
          {shown.map((c) => (
            <li key={c.id} className="sp-card">
              <div className="sp-card__head">
                <div className="sp-row">
                  <Link href={`/clubs/${encodeURIComponent(c.slug)}`} style={{ color: 'var(--text)', fontWeight: 700, fontSize: 17, textDecoration: 'none' }}>
                    {c.name}
                  </Link>
                  {c.is_private ? <span className="sp-badge">Закрытый</span> : <span className="sp-badge sp-badge--accent">Открытый</span>}
                </div>
                <span className="sp-muted">{c.members} участников</span>
              </div>
              {c.description ? <p className="sp-text" style={{ fontSize: 14 }}>{c.description}</p> : null}
              <div className="sp-row sp-row--between">
                <Link className="sp-btn sp-btn--sm" href={`/clubs/${encodeURIComponent(c.slug)}`}>
                  Обсуждения клуба
                </Link>
                {c.is_private && !c.joined ? (
                  <span className="sp-muted">Вступление по приглашению владельца</span>
                ) : (
                  <button
                    type="button"
                    className={`sp-btn sp-btn--sm ${c.joined ? '' : 'sp-btn--primary'}`}
                    onClick={() => void toggle(c)}
                    disabled={busy !== null}
                  >
                    {busy === c.slug ? 'Сохраняем…' : c.joined ? 'Выйти из клуба' : 'Вступить'}
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
