'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { getBrowserSupabase } from '@/lib/supabase/browser';
import { supabaseConfigured } from '@/lib/supabase/env';
import { checkPassword, humanizeAuthError, validateEmail, validatePassword, validateUsername } from '@/lib/auth/validation';
import { mirrorSessionToLegacy } from '@/lib/auth/session-bridge';
import { notifyAuthChange } from '@/lib/auth-gate';
import { useToast } from '@/components/ui/Toaster';
import { IconGoogle } from '@/components/ui/icons';

type Mode = 'login' | 'register' | 'forgot';

export interface AuthPageClientProps {
  /** Куда вернуться после входа (внутренний путь, уже провалидированный на сервере). */
  next: string;
  /** Причина редиректа сюда — показываем ненавязчивой подсказкой. */
  reason?: 'protected' | 'expired' | null;
  /** Серверная заготовка: OAuth вернулся с ошибкой (?error=...). */
  oauthError?: string | null;
}

const passwordTone = ['ds-meter__fill--weak', 'ds-meter__fill--weak', 'ds-meter__fill--meh', 'ds-meter__fill--ok', 'ds-meter__fill--strong'];

interface ApiResult {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
}

async function postJson(url: string, payload: Record<string, unknown>): Promise<ApiResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      data = {};
    }
    return { ok: res.ok && data.ok !== false, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'Нет связи с сервером. Проверьте интернет' } };
  }
}

/**
 * Форма входа, регистрации и восстановления пароля.
 *
 * Email-операции идут через серверные маршруты /api/auth/*: Supabase-сессия
 * кладётся в httpOnly-cookies на сервере, пароли не сохраняются приложением,
 * ответы регистрации/восстановления не раскрывают существование аккаунта.
 * Google OAuth — настоящий PKCE-поток Supabase SDK (state + code_verifier в cookies).
 */
export function AuthPageClient({ next, reason, oauthError }: AuthPageClientProps) {
  const router = useRouter();
  const toast = useToast();
  const configured = supabaseConfigured();

  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState<'email' | 'google' | 'resend' | null>(null);
  // Ошибку OAuth приносит сервер в query — это начальное состояние, а не эффект.
  const [formError, setFormError] = useState<string | null>(oauthError ? humanizeAuthError(oauthError) : null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string | null; password?: string | null; username?: string | null }>({});
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [sentKind, setSentKind] = useState<'confirm' | 'recovery'>('confirm');
  const emailRef = useRef<HTMLInputElement>(null);

  const strength = useMemo(() => checkPassword(password), [password]);

  useEffect(() => {
    emailRef.current?.focus();
  }, [mode]);

  const finish = useCallback(
    async (message: string) => {
      // Зеркалим сессию SDK в память для legacy-компонентов (без записи токенов на диск).
      try {
        const supabase = getBrowserSupabase();
        const { data } = (await supabase?.auth.getSession()) ?? { data: { session: null } };
        mirrorSessionToLegacy(data.session ?? null);
      } catch {
        /* не критично: серверная cookie-сессия уже установлена */
      }
      notifyAuthChange();
      toast(message);
      router.replace(next);
      router.refresh();
    },
    [next, router, toast],
  );

  const onEmailSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setFormError(null);
    setNotice(null);

    const emailError = validateEmail(email);
    const usernameError = mode === 'register' ? validateUsername(username) : null;
    const passwordError = mode === 'forgot' ? null : validatePassword(password);
    setFieldErrors({ email: emailError, password: passwordError, username: usernameError });
    if (emailError || passwordError || usernameError) return;

    setBusy('email');
    try {
      if (mode === 'login') {
        const res = await postJson('/api/auth/login', { email: email.trim(), password });
        if (!res.ok) {
          setFormError(typeof res.data.error === 'string' ? res.data.error : 'Не удалось войти');
          return;
        }
        await finish('Вход выполнен — добро пожаловать!');
        return;
      }

      if (mode === 'register') {
        const res = await postJson('/api/auth/register', { email: email.trim(), password, username: username.trim(), next });
        if (!res.ok) {
          const fields = (res.data.fields ?? {}) as Record<string, string>;
          if (Object.keys(fields).length) setFieldErrors(fields);
          setFormError(typeof res.data.error === 'string' ? res.data.error : 'Не удалось зарегистрироваться');
          return;
        }
        if (res.data.requiresConfirmation === false) {
          await finish('Аккаунт создан');
          return;
        }
        setSentKind('confirm');
        setSentTo(email.trim());
        return;
      }

      const res = await postJson('/api/auth/recovery', { email: email.trim() });
      if (!res.ok) {
        setFormError(typeof res.data.error === 'string' ? res.data.error : 'Не удалось отправить письмо');
        return;
      }
      setSentKind('recovery');
      setSentTo(email.trim());
    } finally {
      setBusy(null);
    }
  };

  const onResend = async () => {
    if (busy || !sentTo) return;
    setBusy('resend');
    try {
      const res = await postJson('/api/auth/resend', { email: sentTo });
      setNotice(typeof res.data.message === 'string' ? res.data.message : 'Если адрес ждёт подтверждения, письмо отправлено повторно.');
    } finally {
      setBusy(null);
    }
  };

  const onGoogle = async () => {
    if (busy) return;
    setFormError(null);
    const supabase = getBrowserSupabase();
    if (!supabase) {
      setFormError('Вход через Google не настроен: нет ключей Supabase');
      return;
    }
    setBusy('google');
    try {
      // Реальный OAuth PKCE: SDK генерирует state и code_verifier (в cookies @supabase/ssr).
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`,
          queryParams: { prompt: 'select_account' },
        },
      });
      if (error) {
        setFormError(humanizeAuthError(error.message, error.code));
        setBusy(null);
      }
      // Успех — полный редирект на Google, поэтому busy не сбрасываем.
    } catch (error) {
      setFormError(humanizeAuthError(error instanceof Error ? error.message : String(error)));
      setBusy(null);
    }
  };

  const switchMode = (m: Mode) => {
    setMode(m);
    setFormError(null);
    setNotice(null);
    setFieldErrors({});
  };

  if (!configured) {
    return (
      <div className="ds-card ds-card--pad auth-card">
        <h1 className="auth-card__title">Вход пока не настроен</h1>
        <p className="ds-muted">
          В этой сборке нет <code>NEXT_PUBLIC_SUPABASE_URL</code> и <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code>.
          Добавьте их в <code>.env.local</code> (или в панели Vercel) и перезапустите приложение.
        </p>
        <Link className="ds-btn ds-btn--ghost" href="/">
          На главную
        </Link>
      </div>
    );
  }

  if (sentTo) {
    return (
      <div className="ds-card ds-card--pad auth-card">
        <div className="auth-card__badge" aria-hidden="true">✉️</div>
        <h1 className="auth-card__title">{sentKind === 'recovery' ? 'Письмо для смены пароля отправлено' : 'Проверьте почту'}</h1>
        <p className="ds-muted" role="status">
          {sentKind === 'recovery' ? (
            <>Если адрес <strong>{sentTo}</strong> зарегистрирован, мы отправили на него ссылку для смены пароля.</>
          ) : (
            <>Если адрес <strong>{sentTo}</strong> ещё не подтверждён, мы отправили письмо со ссылкой. Перейдите по ней — и вы внутри.</>
          )}
        </p>
        {notice && (
          <p className="auth-card__hint" role="status">
            {notice}
          </p>
        )}
        <div className="auth-card__row">
          {sentKind === 'confirm' && (
            <button type="button" className="ds-btn ds-btn--ghost" onClick={onResend} disabled={busy !== null}>
              {busy === 'resend' && <span className="ds-spinner" aria-hidden="true" />}
              Отправить письмо ещё раз
            </button>
          )}
          <button
            type="button"
            className="ds-btn ds-btn--ghost"
            onClick={() => {
              setSentTo(null);
              setNotice(null);
            }}
          >
            Изменить email
          </button>
          <button type="button" className="ds-btn ds-btn--primary" onClick={() => { setSentTo(null); switchMode('login'); }}>
            У меня уже есть аккаунт
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ds-card ds-card--pad auth-card">
      <header className="auth-card__head">
        <h1 className="auth-card__title">
          {mode === 'login' ? 'С возвращением' : mode === 'register' ? 'Создать аккаунт' : 'Восстановление пароля'}
        </h1>
        <p className="ds-muted">
          {mode === 'login'
            ? 'Списки, история и прогресс синхронизируются между устройствами.'
            : mode === 'register'
              ? 'Один аккаунт — библиотека аниме и комиксов, история, достижения и AniDNA.'
              : 'Пришлём ссылку для установки нового пароля. Ссылка действует ограниченное время.'}
        </p>
      </header>

      {reason === 'protected' && (
        <p className="auth-card__hint" role="status">
          Этот раздел доступен после входа.
        </p>
      )}
      {reason === 'expired' && (
        <p className="auth-card__hint" role="status">
          Сессия истекла — войдите снова.
        </p>
      )}
      {formError && (
        <p className="auth-card__error" role="alert">
          {formError}
        </p>
      )}

      {mode !== 'forgot' && (
        <>
          <div className="ds-segment" role="tablist" aria-label="Режим формы">
            {(['login', 'register'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                className={`ds-segment__item${mode === m ? ' is-active' : ''}`}
                onClick={() => switchMode(m)}
              >
                {m === 'login' ? 'Вход' : 'Регистрация'}
              </button>
            ))}
          </div>

          <button type="button" className="ds-btn ds-btn--google" onClick={onGoogle} disabled={busy !== null}>
            {busy === 'google' ? <span className="ds-spinner" aria-hidden="true" /> : <IconGoogle size={18} />}
            Продолжить с Google
          </button>

          <div className="auth-card__divider" role="separator" aria-label="или по email">
            <span>или по email</span>
          </div>
        </>
      )}

      <form className="auth-form" onSubmit={onEmailSubmit} noValidate>
        {mode === 'register' && (
          <label className="ds-field">
            <span className="ds-field__label">Ник</span>
            <input
              className={`ds-input${fieldErrors.username ? ' has-error' : ''}`}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onBlur={() => setFieldErrors((f) => ({ ...f, username: validateUsername(username) }))}
              autoComplete="nickname"
              placeholder="kirito_fan"
              aria-invalid={Boolean(fieldErrors.username)}
              aria-describedby={fieldErrors.username ? 'username-error' : undefined}
            />
            {fieldErrors.username ? (
              <span className="ds-field__error" id="username-error">{fieldErrors.username}</span>
            ) : (
              <span className="ds-field__hint">3–24 символа: латиница, цифры, «_», «-»</span>
            )}
          </label>
        )}

        <label className="ds-field">
          <span className="ds-field__label">Email</span>
          <input
            ref={emailRef}
            type="email"
            className={`ds-input${fieldErrors.email ? ' has-error' : ''}`}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onBlur={() => setFieldErrors((f) => ({ ...f, email: validateEmail(email) }))}
            autoComplete="email"
            inputMode="email"
            placeholder="you@example.com"
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'email-error' : undefined}
          />
          {fieldErrors.email && (
            <span className="ds-field__error" id="email-error">{fieldErrors.email}</span>
          )}
        </label>

        {mode !== 'forgot' && (
          <label className="ds-field">
            <span className="ds-field__label">Пароль</span>
            <span className="ds-input-wrap">
              <input
                type={showPassword ? 'text' : 'password'}
                className={`ds-input${fieldErrors.password ? ' has-error' : ''}`}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onBlur={() => setFieldErrors((f) => ({ ...f, password: validatePassword(password) }))}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                placeholder="••••••••"
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={mode === 'register' || fieldErrors.password ? 'password-help' : undefined}
              />
              <button
                type="button"
                className="ds-input__action"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
              >
                {showPassword ? '🙈' : '👁'}
              </button>
            </span>
            {mode === 'register' ? (
              <span className="ds-field__hint" id="password-help">
                <span className="ds-meter" aria-hidden="true">
                  <span className={`ds-meter__fill ${passwordTone[strength.score]}`} style={{ width: `${(strength.score / 4) * 100}%` }} />
                </span>
                {fieldErrors.password ?? (password ? passwordToneLabel(strength.score) : 'Минимум 8 символов, буква и цифра')}
              </span>
            ) : (
              fieldErrors.password && <span className="ds-field__error" id="password-help">{fieldErrors.password}</span>
            )}
          </label>
        )}

        <button type="submit" className="ds-btn ds-btn--primary ds-btn--block" disabled={busy !== null}>
          {busy === 'email' && <span className="ds-spinner" aria-hidden="true" />}
          {mode === 'login' ? 'Войти' : mode === 'register' ? 'Создать аккаунт' : 'Отправить ссылку'}
        </button>
      </form>

      {mode === 'login' && (
        <p className="auth-card__foot ds-muted">
          <button type="button" className="auth-card__link" onClick={() => switchMode('forgot')}>
            Забыли пароль?
          </button>
        </p>
      )}

      <p className="auth-card__foot ds-muted">
        {mode === 'login' && (
          <>
            Нет аккаунта?{' '}
            <button type="button" className="auth-card__link" onClick={() => switchMode('register')}>
              Зарегистрируйтесь
            </button>
          </>
        )}
        {mode === 'register' && (
          <>
            Уже есть аккаунт?{' '}
            <button type="button" className="auth-card__link" onClick={() => switchMode('login')}>
              Войти
            </button>
          </>
        )}
        {mode === 'forgot' && (
          <button type="button" className="auth-card__link" onClick={() => switchMode('login')}>
            ← Вернуться ко входу
          </button>
        )}
      </p>
    </div>
  );
}

function passwordToneLabel(score: number): string {
  if (score <= 1) return 'Слабый пароль';
  if (score === 2) return 'Так себе — добавьте цифру';
  if (score === 3) return 'Хороший пароль';
  return 'Отличный пароль';
}
