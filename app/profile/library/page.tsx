import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ProfileTabs } from '@/components/profile/ProfileTabs';
import { LibraryHub } from '@/components/profile/LibraryHub';
import { getServerUser } from '@/lib/supabase/server';
import { loadAccountBundle } from '@/lib/account/data';
import { supabaseConfigured } from '@/lib/supabase/env';
import '../../user-platform.css';

export const metadata: Metadata = { title: 'Библиотека и списки' };

/** Единая библиотека (аниме + комиксы), списки и прогресс. Только для вошедших. */
export default async function LibraryPage() {
  if (!supabaseConfigured()) redirect('/auth?reason=protected');
  const user = await getServerUser();
  if (!user) redirect('/auth?reason=protected&next=%2Fprofile%2Flibrary');

  const bundle = await loadAccountBundle();
  return (
    <div className="container ds-page">
      <header className="page-head">
        <h1>Библиотека и списки</h1>
        <p>Аниме и комиксы в одном месте: статусы, избранное, свои списки и прогресс — синхронизируются через аккаунт.</p>
      </header>
      <ProfileTabs />
      <LibraryHub initialItems={bundle.items} initialLists={bundle.lists} initialProgress={bundle.progress} dataError={bundle.error} />
    </div>
  );
}
