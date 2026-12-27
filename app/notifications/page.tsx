import type { Metadata } from 'next';
import Link from 'next/link';
import { NotificationCenter } from '@/components/notifications/NotificationCenter';
import { getServerUser } from '@/lib/supabase/server';
import { supabaseConfigured } from '@/lib/supabase/env';
import '../user-platform.css';

export const metadata: Metadata = {
  title: 'Уведомления',
  description: 'Центр уведомлений AniNova: подписки, реакции, комментарии, клубы, релизы аниме и комиксов.',
};

export const dynamic = 'force-dynamic';

/**
 * Центр уведомлений (направление C): только для вошедших. Гостю показываем
 * пояснение и ссылку на вход с возвратом на эту страницу.
 */
export default async function NotificationsPage() {
  const user = supabaseConfigured() ? await getServerUser() : null;

  if (!user) {
    return (
      <div className="container ds-page">
        <header className="page-head">
          <h1>Уведомления</h1>
          <p>Здесь собраны события по вашим подпискам, отзывам, клубам и релизам.</p>
        </header>
        <div className="up-empty">
          <p>Чтобы увидеть свои уведомления, войдите в аккаунт.</p>
          <p>
            <Link className="ds-btn ds-btn--primary ds-btn--sm" href="/auth?reason=protected&next=%2Fnotifications">
              Войти
            </Link>
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="container ds-page">
      <header className="page-head">
        <h1>Уведомления</h1>
        <p>Новые подписчики, ответы и реакции, события клубов, выход серий и глав, изменения расписания.</p>
      </header>
      <nav className="up-tabs" aria-label="Разделы аккаунта">
        <Link href="/profile" className="up-tab">
          Кабинет
        </Link>
        <Link href="/profile/library" className="up-tab">
          Библиотека и списки
        </Link>
        <Link href="/profile/settings" className="up-tab">
          Настройки
        </Link>
        <span className="up-tab is-active" aria-current="page">
          Уведомления
        </span>
      </nav>
      <NotificationCenter />
    </div>
  );
}
