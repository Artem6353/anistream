'use client';

import { useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { getBrowserSupabase } from '@/lib/supabase/browser';
import { validateBio, validatePassword, validateUsername } from '@/lib/auth/validation';
import { useToast } from '@/components/ui/Toaster';
import { library, useLibrary } from '@/lib/library';
import { Switch } from '@/components/ui/Switch';
import { NotificationSettings } from '@/components/notifications/NotificationSettings';
import { clearLegacySession } from '@/lib/auth/session-bridge';
import { notifyAuthChange } from '@/lib/auth-gate';
import {
  COMMON_TIMEZONES,
  LANGUAGES,
  isValidTimezone,
  type SafeProfile,
  type UserSettings,
  type Visibility,
} from '@/lib/account/validation';
import { avatarObjectName, avatarPathFromPublicUrl, isSafeAvatarUrl, validateAvatarBytes } from '@/lib/account/avatar';

type Theme = 'dark' | 'light' | 'system';

/**
 * Настройки аккаунта AniNova: профиль, аватар, приватность, язык/часовой пояс,
 * интерфейс и плеер, уведомления (базово), безопасность, экспорт и удаление аккаунта.
 * Сохранение — через PATCH /api/profile (cookie-сессия, RLS), пароли не хранятся приложением.
 */
export function AccountSettings({ profile, email }: { profile: SafeProfile | null; email: string | null }) {
  const toast = useToast();
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const { settings: localSettings } = useLibrary();

  const initialSettings: UserSettings = profile?.settings ?? {};
  const [username, setUsername] = useState(profile?.username ?? '');
  const [displayName, setDisplayName] = useState(profile?.displayName ?? '');
  const [bio, setBio] = useState(profile?.bio ?? '');
  const [visibility, setVisibility] = useState<Visibility>(profile?.visibility ?? 'public');
  const [language, setLanguage] = useState(profile?.language ?? 'ru');
  const [timezone, setTimezone] = useState(profile?.timezone ?? 'Europe/Moscow');
  const [avatarUrl, setAvatarUrl] = useState(profile?.avatarUrl ?? '');
  const [prefs, setPrefs] = useState<Required<Pick<UserSettings, 'theme' | 'player' | 'reading' | 'privacy' | 'notifications'>>>({
    theme: initialSettings.theme ?? 'dark',
    player: {
      autoplayNext: initialSettings.player?.autoplayNext ?? true,
      reduceMotion: initialSettings.player?.reduceMotion ?? false,
      tvMode: initialSettings.player?.tvMode ?? false,
      defaultProvider: initialSettings.player?.defaultProvider ?? 'demo',
    },
    reading: {
      autoTrack: initialSettings.reading?.autoTrack ?? true,
      markCompletedAtEnd: initialSettings.reading?.markCompletedAtEnd ?? true,
      showSpoilers: initialSettings.reading?.showSpoilers ?? false,
    },
    privacy: {
      showLibrary: initialSettings.privacy?.showLibrary ?? true,
      showFavorites: initialSettings.privacy?.showFavorites ?? true,
      showLists: initialSettings.privacy?.showLists ?? true,
      showActivity: initialSettings.privacy?.showActivity ?? true,
      allowFollowRequests: initialSettings.privacy?.allowFollowRequests ?? true,
      allowMessages: initialSettings.privacy?.allowMessages ?? true,
      searchable: initialSettings.privacy?.searchable ?? true,
    },
    notifications: {
      inApp: initialSettings.notifications?.inApp ?? true,
      push: initialSettings.notifications?.push ?? false,
      email: initialSettings.notifications?.email ?? false,
      newEpisodes: initialSettings.notifications?.newEpisodes ?? true,
      newChapters: initialSettings.notifications?.newChapters ?? true,
      social: initialSettings.notifications?.social ?? true,
    },
  });

  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [errors, setErrors] = useState<{ username?: string | null; bio?: string | null }>({});
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [repeatPassword, setRepeatPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deletePhrase, setDeletePhrase] = useState('');
  const [deleting, setDeleting] = useState(false);

  const timezoneOptions = useMemo(() => {
    const list = new Set<string>(COMMON_TIMEZONES);
    list.add(timezone);
    return [...list];
  }, [timezone]);

  const theme = (localSettings.theme ?? prefs.theme ?? 'system') as Theme;

  const applyTheme = (next: Theme) => {
    library.setSettings({ theme: next });
    setPrefs((p) => ({ ...p, theme: next }));
    toast(`Тема: ${next === 'system' ? 'как в системе' : next === 'light' ? 'светлая' : 'тёмная'}`);
  };

  const saveProfile = async () => {
    if (savingProfile) return;
    const usernameError = username.trim() && username.trim() !== profile?.username ? validateUsername(username) : null;
    const bioError = validateBio(bio);
    setErrors({ username: usernameError, bio: bioError });
    if (usernameError || bioError) {
      toast.error(usernameError ?? bioError ?? 'Проверьте поля');
      return;
    }
    setSavingProfile(true);
    try {
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          username: username.trim(),
          displayName: displayName.trim() || null,
          bio: bio.trim(),
          visibility,
          language,
          timezone,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; fields?: Record<string, string> };
      if (!res.ok) {
        if (data.fields) setErrors((e) => ({ ...e, ...data.fields }));
        throw new Error(data.error || 'Не удалось сохранить профиль');
      }
      toast('Профиль сохранён');
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить профиль');
    } finally {
      setSavingProfile(false);
    }
  };

  const savePrefs = async () => {
    if (savingPrefs) return;
    setSavingPrefs(true);
    try {
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ settings: prefs }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Не удалось сохранить настройки');
      // Плеер/тема дублируются в локальные настройки, чтобы работали и без входа.
      library.setSettings({
        autoplayNext: prefs.player.autoplayNext ?? true,
        reduceMotion: prefs.player.reduceMotion ?? false,
        tvMode: prefs.player.tvMode ?? false,
        defaultProvider: prefs.player.defaultProvider ?? 'demo',
      });
      toast('Настройки сохранены');
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось сохранить настройки');
    } finally {
      setSavingPrefs(false);
    }
  };

  const uploadAvatar = async (file: File) => {
    if (uploading) return;
    if (file.size > 0 && file.size > 2 * 1024 * 1024) {
      toast.error('Файл больше 2 МБ — сожмите картинку');
      return;
    }
    const supabase = getBrowserSupabase();
    if (!supabase) {
      toast.error('Supabase не настроен');
      return;
    }
    setUploading(true);
    try {
      // Проверяем сигнатуру файла (magic bytes), а не только заявленный MIME.
      const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
      const check = validateAvatarBytes(head, file.type, file.size);
      if (!check.ok) throw new Error(check.error);

      const { data: auth } = await supabase.auth.getUser();
      const userId = auth.user?.id;
      if (!userId) throw new Error('Сессия истекла — войдите заново');

      const path = avatarObjectName(userId, check.ext);
      const { error: uploadError } = await supabase.storage.from('avatars').upload(path, file, {
        cacheControl: '31536000',
        upsert: false,
        contentType: check.mime,
      });
      if (uploadError) throw new Error(uploadError.message);

      const { data: publicUrl } = supabase.storage.from('avatars').getPublicUrl(path);
      const url = publicUrl.publicUrl;
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ avatarUrl: url }),
      });
      if (!res.ok) {
        // Откатываем только что загруженный объект, если профиль не обновился.
        await supabase.storage.from('avatars').remove([path]).catch(() => undefined);
        throw new Error('Не удалось сохранить аватар');
      }
      // Удаляем прежний аватар владельца (политика storage: только своя папка).
      const previousPath = avatarPathFromPublicUrl(avatarUrl, userId);
      if (previousPath && previousPath !== path) {
        await supabase.storage.from('avatars').remove([previousPath]).catch(() => undefined);
      }
      setAvatarUrl(url);
      toast('Аватар обновлён');
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Загрузка не удалась');
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const removeAvatar = async () => {
    if (!avatarUrl || uploading) return;
    const supabase = getBrowserSupabase();
    if (!supabase) return;
    setUploading(true);
    try {
      const { data: auth } = await supabase.auth.getUser();
      const userId = auth.user?.id;
      if (!userId) throw new Error('Сессия истекла — войдите заново');
      const res = await fetch('/api/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ avatarUrl: null }),
      });
      if (!res.ok) throw new Error('Не удалось удалить аватар');
      const path = avatarPathFromPublicUrl(avatarUrl, userId);
      if (path) await supabase.storage.from('avatars').remove([path]).catch(() => undefined);
      setAvatarUrl('');
      toast('Аватар удалён');
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось удалить аватар');
    } finally {
      setUploading(false);
    }
  };

  const changePassword = async () => {
    if (changingPassword) return;
    const newError = validatePassword(newPassword);
    if (newError) return toast.error(newError);
    if (newPassword !== repeatPassword) return toast.error('Пароли не совпадают');
    setChangingPassword(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Не удалось сменить пароль');
      setCurrentPassword('');
      setNewPassword('');
      setRepeatPassword('');
      toast('Пароль обновлён');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось сменить пароль');
    } finally {
      setChangingPassword(false);
    }
  };

  const deleteAccount = async () => {
    if (deleting) return;
    if (deletePhrase.trim() !== 'УДАЛИТЬ') return toast.error('Введите контрольную фразу УДАЛИТЬ');
    if (!window.confirm('Удалить аккаунт и все данные без возможности восстановления?')) return;
    setDeleting(true);
    try {
      const res = await fetch('/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ password: deletePassword, confirmUsername: deleteConfirm, confirmation: deletePhrase.trim() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || 'Не удалось удалить аккаунт');
      try {
        await getBrowserSupabase()?.auth.signOut();
        await fetch('/api/auth/signout', { method: 'POST' });
      } catch {
        /* cookies уже погашены сервером */
      }
      clearLegacySession();
      notifyAuthChange();
      toast('Аккаунт удалён');
      router.replace('/');
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Не удалось удалить аккаунт');
      setDeleting(false);
    }
  };

  return (
    <div className="settings">
      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Аватар</h2>
        <div className="settings__avatar-row">
          <span className="ds-avatar settings__avatar" aria-hidden="true">
            {avatarUrl && isSafeAvatarUrl(avatarUrl) ? (
              // eslint-disable-next-line @next/next/no-img-element -- аватар из Storage на отдельном хосте
              <img src={avatarUrl} alt="" width={88} height={88} />
            ) : (
              (username || email || 'A').slice(0, 1).toUpperCase()
            )}
          </span>
          <div className="settings__avatar-actions">
            <input
              ref={inputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void uploadAvatar(file);
              }}
            />
            <div className="settings__actions">
              <button type="button" className="ds-btn ds-btn--ghost" onClick={() => inputRef.current?.click()} disabled={uploading}>
                {uploading && <span className="ds-spinner" aria-hidden="true" />}
                {uploading ? 'Загружаем…' : 'Загрузить фото'}
              </button>
              {avatarUrl && (
                <button type="button" className="ds-btn ds-btn--ghost" onClick={removeAvatar} disabled={uploading}>
                  Удалить фото
                </button>
              )}
            </div>
            <p className="ds-muted">
              PNG/JPEG/WebP до 2 МБ. Проверяются тип и содержимое файла; хранится в Supabase Storage, бакет «avatars».
            </p>
          </div>
        </div>
      </section>

      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Профиль</h2>
        <div className="settings__grid">
          <label className="ds-field">
            <span className="ds-field__label">Ник (уникальный)</span>
            <input
              className={`ds-input${errors.username ? ' has-error' : ''}`}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onBlur={() => setErrors((s) => ({ ...s, username: username.trim() ? validateUsername(username) : null }))}
              placeholder="kirito_fan"
              autoComplete="nickname"
            />
            {errors.username ? (
              <span className="ds-field__error">{errors.username}</span>
            ) : (
              <span className="ds-field__hint">Виден в публичном профиле и отзывах</span>
            )}
          </label>

          <label className="ds-field">
            <span className="ds-field__label">Отображаемое имя</span>
            <input
              className="ds-input"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={60}
              placeholder="Как к вам обращаться"
              autoComplete="name"
            />
            <span className="ds-field__hint">{displayName.length}/60</span>
          </label>

          <label className="ds-field">
            <span className="ds-field__label">Био</span>
            <textarea
              className="ds-textarea"
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              maxLength={280}
              rows={3}
              placeholder="Люблю сёнены и опенинги 90-х"
            />
            <span className="ds-field__hint">{bio.length}/280</span>
          </label>

          <div className="ds-field">
            <span className="ds-field__label">Видимость профиля</span>
            <div className="ds-segment" role="group" aria-label="Видимость профиля">
              {(['public', 'private'] as Visibility[]).map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`ds-segment__item${visibility === option ? ' is-active' : ''}`}
                  aria-pressed={visibility === option}
                  onClick={() => setVisibility(option)}
                >
                  {option === 'public' ? 'Публичный' : 'Приватный'}
                </button>
              ))}
            </div>
            <span className="ds-field__hint">
              {visibility === 'public'
                ? 'Публичная библиотека и списки видны всем (если не выключены ниже).'
                : 'Библиотека, списки и активность скрыты от других пользователей.'}
            </span>
          </div>

          <label className="ds-field">
            <span className="ds-field__label">Язык интерфейса</span>
            <select className="ds-input" value={language} onChange={(e) => setLanguage(e.target.value)}>
              {LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>

          <label className="ds-field">
            <span className="ds-field__label">Часовой пояс</span>
            <select className="ds-input" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
              {timezoneOptions.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
            {!isValidTimezone(timezone) && <span className="ds-field__error">Некорректный часовой пояс</span>}
            <span className="ds-field__hint">Нужен для тихих часов и дайджестов уведомлений.</span>
          </label>
        </div>

        <div className="settings__actions">
          <button type="button" className="ds-btn ds-btn--primary" onClick={saveProfile} disabled={savingProfile}>
            {savingProfile && <span className="ds-spinner" aria-hidden="true" />}
            Сохранить профиль
          </button>
        </div>
      </section>

      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Интерфейс и плеер</h2>
        <div className="ds-field">
          <span className="ds-field__label">Тема интерфейса</span>
          <div className="ds-segment settings__theme" role="group" aria-label="Тема оформления">
            {(['dark', 'light', 'system'] as Theme[]).map((option) => (
              <button
                key={option}
                type="button"
                className={`ds-segment__item${theme === option ? ' is-active' : ''}`}
                aria-pressed={theme === option}
                onClick={() => applyTheme(option)}
              >
                {option === 'dark' ? 'Тёмная' : option === 'light' ? 'Светлая' : 'Как в системе'}
              </button>
            ))}
          </div>
        </div>
        <Switch
          label="Автопереход к следующей серии"
          checked={prefs.player.autoplayNext ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, player: { ...p.player, autoplayNext: v } }))}
        />
        <Switch
          label="Меньше анимаций (reduce motion)"
          checked={prefs.player.reduceMotion ?? false}
          onChange={(v) => setPrefs((p) => ({ ...p, player: { ...p.player, reduceMotion: v } }))}
        />
        <Switch
          label="ТВ-режим: навигация стрелками (D-pad)"
          checked={prefs.player.tvMode ?? false}
          onChange={(v) => setPrefs((p) => ({ ...p, player: { ...p.player, tvMode: v } }))}
        />
        <label className="ds-field">
          <span className="ds-field__label">Провайдер плеера по умолчанию</span>
          <select
            className="ds-input"
            value={prefs.player.defaultProvider ?? 'demo'}
            onChange={(e) => setPrefs((p) => ({ ...p, player: { ...p.player, defaultProvider: e.target.value } }))}
          >
            <option value="demo">AniNova Demo (без ключей)</option>
            <option value="kodik">Kodik (нужен KODIK_TOKEN)</option>
            <option value="aniboom">Aniboom (в разработке)</option>
          </select>
        </label>
      </section>

      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Просмотр и чтение</h2>
        <Switch
          label="Автоматически сохранять прогресс просмотра и чтения"
          checked={prefs.reading.autoTrack ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, reading: { ...p.reading, autoTrack: v } }))}
        />
        <Switch
          label="Отмечать серию/главу завершённой в конце"
          checked={prefs.reading.markCompletedAtEnd ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, reading: { ...p.reading, markCompletedAtEnd: v } }))}
        />
        <Switch
          label="Показывать спойлеры в отзывах и комментариях"
          checked={prefs.reading.showSpoilers ?? false}
          onChange={(v) => setPrefs((p) => ({ ...p, reading: { ...p.reading, showSpoilers: v } }))}
        />
      </section>

      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Приватность</h2>
        <Switch
          label="Показывать библиотеку в публичном профиле"
          checked={prefs.privacy.showLibrary ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, privacy: { ...p.privacy, showLibrary: v } }))}
        />
        <Switch
          label="Показывать избранное"
          checked={prefs.privacy.showFavorites ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, privacy: { ...p.privacy, showFavorites: v } }))}
        />
        <Switch
          label="Показывать публичные списки"
          checked={prefs.privacy.showLists ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, privacy: { ...p.privacy, showLists: v } }))}
        />
        <Switch
          label="Показывать активность в ленте"
          checked={prefs.privacy.showActivity ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, privacy: { ...p.privacy, showActivity: v } }))}
        />
        <Switch
          label="Разрешать запросы на подписку"
          checked={prefs.privacy.allowFollowRequests ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, privacy: { ...p.privacy, allowFollowRequests: v } }))}
        />
        <Switch
          label="Разрешать личные сообщения"
          checked={prefs.privacy.allowMessages ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, privacy: { ...p.privacy, allowMessages: v } }))}
        />
        <Switch
          label="Разрешать поиск по профилю"
          checked={prefs.privacy.searchable ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, privacy: { ...p.privacy, searchable: v } }))}
        />
      </section>

      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Уведомления</h2>
        <Switch
          label="Уведомления в приложении"
          checked={prefs.notifications.inApp ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, notifications: { ...p.notifications, inApp: v } }))}
        />
        <Switch
          label="Web Push (подключение — на странице уведомлений)"
          checked={prefs.notifications.push ?? false}
          onChange={(v) => setPrefs((p) => ({ ...p, notifications: { ...p.notifications, push: v } }))}
        />
        <Switch
          label="Email-уведомления (когда подключён почтовый провайдер)"
          checked={prefs.notifications.email ?? false}
          onChange={(v) => setPrefs((p) => ({ ...p, notifications: { ...p.notifications, email: v } }))}
        />
        <Switch
          label="Новые серии аниме"
          checked={prefs.notifications.newEpisodes ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, notifications: { ...p.notifications, newEpisodes: v } }))}
        />
        <Switch
          label="Новые главы и тома"
          checked={prefs.notifications.newChapters ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, notifications: { ...p.notifications, newChapters: v } }))}
        />
        <Switch
          label="Социальные события (подписчики, реакции, комментарии)"
          checked={prefs.notifications.social ?? true}
          onChange={(v) => setPrefs((p) => ({ ...p, notifications: { ...p.notifications, social: v } }))}
        />
        <p className="settings__note">Тихие часы, дайджесты и каналы доставки настраиваются в центре уведомлений.</p>
        <NotificationSettings />
        <div className="settings__actions">
          <button type="button" className="ds-btn ds-btn--primary" onClick={savePrefs} disabled={savingPrefs}>
            {savingPrefs && <span className="ds-spinner" aria-hidden="true" />}
            Сохранить настройки
          </button>
        </div>
      </section>

      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Безопасность</h2>
        <p className="ds-muted">
          {email ? <>Email: <strong>{email}</strong>. </> : null}
          Смена пароля требует текущий пароль. Если вы вошли через Google и пароля ещё нет — оставьте поле текущего пароля пустым.
        </p>
        <div className="settings__grid">
          <label className="ds-field">
            <span className="ds-field__label">Текущий пароль</span>
            <input
              type="password"
              className="ds-input"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              autoComplete="current-password"
            />
          </label>
          <label className="ds-field">
            <span className="ds-field__label">Новый пароль</span>
            <input
              type="password"
              className="ds-input"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              autoComplete="new-password"
            />
          </label>
          <label className="ds-field">
            <span className="ds-field__label">Повторите новый пароль</span>
            <input
              type="password"
              className="ds-input"
              value={repeatPassword}
              onChange={(e) => setRepeatPassword(e.target.value)}
              autoComplete="new-password"
            />
          </label>
        </div>
        <div className="settings__actions">
          <button type="button" className="ds-btn ds-btn--primary" onClick={changePassword} disabled={changingPassword}>
            {changingPassword && <span className="ds-spinner" aria-hidden="true" />}
            Сменить пароль
          </button>
        </div>
      </section>

      <section className="ds-card ds-card--pad settings__block">
        <h2 className="settings__title">Данные аккаунта</h2>
        <p className="ds-muted">
          Выгрузите профиль, библиотеку, списки, прогресс и историю в JSON. Файл формируется на сервере и доступен только вам.
        </p>
        <div className="settings__actions">
          <a className="ds-btn ds-btn--ghost" href="/api/account/export" download>
            Скачать экспорт данных
          </a>
        </div>
      </section>

      <section className="ds-card ds-card--pad settings__block settings__card--danger">
        <h2 className="settings__title">Удаление аккаунта</h2>
        <p className="ds-muted">
          Действие необратимо: профиль, библиотека, списки, прогресс и история будут удалены. Потребуется подтвердить пароль
          (для входа через Google — без пароля), ввести свой ник и фразу УДАЛИТЬ.
        </p>
        <div className="settings__grid">
          <label className="ds-field">
            <span className="ds-field__label">Пароль</span>
            <input
              type="password"
              className="ds-input"
              value={deletePassword}
              onChange={(e) => setDeletePassword(e.target.value)}
              autoComplete="current-password"
            />
          </label>
          <label className="ds-field">
            <span className="ds-field__label">Ваш ник</span>
            <input
              className="ds-input"
              value={deleteConfirm}
              onChange={(e) => setDeleteConfirm(e.target.value)}
              autoComplete="off"
              placeholder={profile?.username ?? 'username'}
            />
          </label>
          <label className="ds-field">
            <span className="ds-field__label">Контрольная фраза</span>
            <input
              className="ds-input"
              value={deletePhrase}
              onChange={(e) => setDeletePhrase(e.target.value)}
              autoComplete="off"
              placeholder="УДАЛИТЬ"
            />
          </label>
        </div>
        <div className="settings__actions">
          <button type="button" className="ds-btn ds-btn--danger" onClick={deleteAccount} disabled={deleting}>
            {deleting && <span className="ds-spinner" aria-hidden="true" />}
            Удалить аккаунт навсегда
          </button>
        </div>
      </section>
    </div>
  );
}
