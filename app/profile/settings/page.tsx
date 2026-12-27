import type { Metadata } from 'next';
import Link from 'next/link';
import { SettingsPanel } from '@/components/profile/SettingsPanel';
import { ProfileTabs } from '@/components/profile/ProfileTabs';
import { AccountSettings } from '@/components/profile/dashboard/AccountSettings';
import { getServerUser } from '@/lib/supabase/server';
import { loadAccountBundle } from '@/lib/account/data';
import { supabaseConfigured } from '@/lib/supabase/env';
import '../../user-platform.css';

export const metadata: Metadata = { title: 'Настройки' };

/**
 * Настройки: для вошедших — облачные настройки аккаунта (профиль, приватность, интерфейс,
 * уведомления, безопасность, экспорт и удаление). Для гостей — прежняя локальная панель.
 * Маршрут намеренно не закрыт middleware: гость видит локальные настройки плеера и темы.
 */
export default async function SettingsPage() {
  const user = supabaseConfigured() ? await getServerUser() : null;

  if (!user) {
    return (
      <div className="container">
        <header className="page-head">
          <h1>Профиль</h1>
          <p>Настройки плеера и внешнего вида применяются мгновенно и хранятся локально.</p>
        </header>
        <ProfileTabs />
        <SettingsPanel />
      </div>
    );
  }

  const bundle = await loadAccountBundle();
  return (
    <div className="container ds-page">
      <header className="page-head">
        <h1>Настройки аккаунта</h1>
        <p>Профиль, приватность, интерфейс, уведомления и безопасность синхронизируются между устройствами.</p>
      </header>
      <ProfileTabs />
      <nav className="up-tabs" aria-label="Разделы аккаунта">
        <Link href="/profile" className="up-tab">
          Кабинет
        </Link>
        <Link href="/profile/library" className="up-tab">
          Библиотека и списки
        </Link>
        <span className="up-tab is-active" aria-current="page">
          Настройки
        </span>
      </nav>
      {bundle.error ? (
        <p className="up-error" role="alert">
          Не удалось загрузить часть данных: {bundle.error}
        </p>
      ) : null}
      <AccountSettings profile={bundle.profile} email={user.email ?? null} />
    </div>
  );
}
