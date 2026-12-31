/* Аудит 2026-10 (ТЗ 1.5/1.7.4): страница была клиентским компонентом, а в App Router
 * клиентский компонент НЕ МОЖЕТ экспортировать metadata. В результате страница
 * наследовала title/og главной («AniNova — каталог аниме: онгоинги, расписание и плеер»),
 * не имела собственного canonical и og:url и не могла быть закрыта от индексации.
 * Проверка на проде 12.10.2026: /feed, /clubs, /forum, /quiz, /messages и
 * /profile/settings отдавали title главной и пустой canonical.
 * Теперь это серверная обёртка с metadata, а прежний компонент живёт в components/pages/. */
import { Suspense } from 'react';
import type { Metadata } from 'next';
import AdminLoginPageClient from '@/components/pages/AdminLoginPageClient';

export const metadata: Metadata = {
  title: 'Вход в панель модерации',
  description: 'Служебная страница входа в панель модерации AniNova.',
  alternates: { canonical: '/admin/login' },
  robots: { index: false, follow: true },
  openGraph: { type: 'website', url: '/admin/login', locale: 'ru_RU', siteName: 'AniNova' },
};

export default function AdminLoginPage() {
  /* Comics-админка (spec 8.1): клиент читает ?next= через useSearchParams — нужен Suspense-барьер. */
  return (
    <Suspense fallback={null}>
      <AdminLoginPageClient />
    </Suspense>
  );
}
