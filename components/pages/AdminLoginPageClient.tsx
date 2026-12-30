'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

/** Только внутренние пути /admin/comics* — открытый редирект после входа недопустим. */
function safeNext(raw: string | null): string {
  if (!raw) return '';
  if (/[\r\n\\]/.test(raw)) return '';
  if (!/^\/admin\/comics(?:[/?#]|$)/.test(raw)) return '/admin/comics';
  return raw;
}

export default function AdminLoginPage() {
  const [token, setToken] = useState('');
  const [err, setErr] = useState('');
  const router = useRouter();

  /* Comics-админка (spec 8.1): /admin/login?next=/admin/comics… — вход по обычной
     cookie-сессии Supabase Auth (email+пароль). Legacy-токен ниже продолжает работать. */
  const searchParams = useSearchParams();
  const rawNext = searchParams.get('next');
  const next = rawNext === null ? '' : safeNext(rawNext);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authErr, setAuthErr] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <div className="container" style={{ paddingTop: 48 }}>
      {next ? (
        <form
          className="panel"
          style={{ maxWidth: 420, margin: '0 auto 16px', display: 'flex', flexDirection: 'column', gap: 10 }}
          onSubmit={async (e) => {
            e.preventDefault();
            setAuthErr('');
            setBusy(true);
            try {
              const r = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password }),
              });
              if (r.ok) {
                window.location.assign(next);
                return;
              }
              const data = (await r.json().catch(() => ({}))) as { error?: string };
              setAuthErr(data.error ?? 'Не удалось войти');
            } catch {
              setAuthErr('Нет связи с сервером. Проверьте интернет');
            } finally {
              setBusy(false);
            }
          }}
        >
          <h1 className="section-title">Вход в админку Comics</h1>
          <p className="panel__note" style={{ margin: 0 }}>
            Нужна учётная запись AniNova с ролью в пайплайне Comics (operator, rights_reviewer или publisher).
          </p>
          <input
            className="input"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="Email"
            autoComplete="username"
            required
          />
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Пароль"
            autoComplete="current-password"
            required
          />
          {authErr ? <p className="panel__note" style={{ color: 'var(--danger)' }}>{authErr}</p> : null}
          <button className="btn btn--primary btn--md" type="submit" disabled={busy}>
            {busy ? 'Входим…' : 'Войти по аккаунту AniNova'}
          </button>
        </form>
      ) : null}
      <form
        className="panel"
        style={{ maxWidth: 420, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 10 }}
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
          if (r.ok) router.push('/admin');
          else setErr((await r.json()).error ?? 'ошибка');
        }}
      >
        <h1 className="section-title">Вход в админ-панель</h1>
        <input className="input" type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="ADMIN_TOKEN" autoComplete="off" />
        {err ? <p className="panel__note" style={{ color: 'var(--danger)' }}>{err}</p> : null}
        <button className="btn btn--primary btn--md" type="submit">
          Войти
        </button>
        <p className="panel__note">Токен задаётся в env (ADMIN_TOKEN); после входа хранится в httpOnly-cookie, в URL не светится.</p>
      </form>
    </div>
  );
}
