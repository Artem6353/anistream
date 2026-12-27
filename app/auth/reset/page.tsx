import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ResetPasswordClient } from '@/components/auth/ResetPasswordClient';
import { getServerUser } from '@/lib/supabase/server';
import { supabaseConfigured } from '@/lib/supabase/env';

export const metadata: Metadata = {
  title: 'Новый пароль',
  description: 'Установка нового пароля для аккаунта AniNova.',
  alternates: { canonical: '/auth/reset' },
  robots: { index: false, follow: false },
};

/** Страница установки нового пароля после перехода по ссылке восстановления. */
export default async function ResetPasswordPage() {
  if (!supabaseConfigured()) redirect('/auth');
  const user = await getServerUser();
  if (!user) redirect('/auth?reason=expired');
  return (
    <div className="container ds-page">
      <ResetPasswordClient email={user.email ?? null} />
    </div>
  );
}
