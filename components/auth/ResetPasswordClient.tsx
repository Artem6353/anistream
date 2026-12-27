'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { checkPassword, validatePassword } from '@/lib/auth/validation';
import { useToast } from '@/components/ui/Toaster';

const passwordTone = ['ds-meter__fill--weak', 'ds-meter__fill--weak', 'ds-meter__fill--meh', 'ds-meter__fill--ok', 'ds-meter__fill--strong'];

/** Форма нового пароля (после ссылки восстановления или из настроек). */
export function ResetPasswordClient({ email, fromRecovery = true }: { email: string | null; fromRecovery?: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const strength = useMemo(() => checkPassword(password), [password]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    const passwordError = validatePassword(password);
    if (passwordError) return setError(passwordError);
    if (password !== repeat) return setError('Пароли не совпадают');

    setBusy(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ newPassword: password, recovery: fromRecovery }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Не удалось обновить пароль');
        return;
      }
      toast('Пароль обновлён');
      router.replace('/profile');
      router.refresh();
    } catch {
      setError('Нет связи с сервером. Попробуйте ещё раз');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ds-card ds-card--pad auth-card">
      <h1 className="auth-card__title">Новый пароль</h1>
      <p className="ds-muted">
        {email ? <>Аккаунт <strong>{email}</strong>. </> : null}
        Придумайте новый пароль — минимум 8 символов, буква и цифра.
      </p>
      {error && (
        <p className="auth-card__error" role="alert">
          {error}
        </p>
      )}
      <form className="auth-form" onSubmit={submit} noValidate>
        <label className="ds-field">
          <span className="ds-field__label">Новый пароль</span>
          <span className="ds-input-wrap">
            <input
              type={show ? 'text' : 'password'}
              className="ds-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              placeholder="••••••••"
            />
            <button type="button" className="ds-input__action" onClick={() => setShow((v) => !v)} aria-label={show ? 'Скрыть пароль' : 'Показать пароль'}>
              {show ? '🙈' : '👁'}
            </button>
          </span>
          <span className="ds-field__hint">
            <span className="ds-meter" aria-hidden="true">
              <span className={`ds-meter__fill ${passwordTone[strength.score]}`} style={{ width: `${(strength.score / 4) * 100}%` }} />
            </span>
            {password ? (strength.ok ? 'Пароль достаточно надёжный' : strength.error ?? '') : 'Минимум 8 символов, буква и цифра'}
          </span>
        </label>
        <label className="ds-field">
          <span className="ds-field__label">Повторите пароль</span>
          <input
            type={show ? 'text' : 'password'}
            className="ds-input"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
            autoComplete="new-password"
            placeholder="••••••••"
          />
        </label>
        <button type="submit" className="ds-btn ds-btn--primary ds-btn--block" disabled={busy}>
          {busy && <span className="ds-spinner" aria-hidden="true" />}
          Сохранить пароль
        </button>
      </form>
      <p className="auth-card__foot ds-muted">
        <Link className="auth-card__link" href="/profile">
          Перейти в кабинет
        </Link>
      </p>
    </div>
  );
}
