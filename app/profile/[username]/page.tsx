import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ProfileHeader, type PublicProfile } from '@/components/profile/ProfileHeader';
import { ProfileSocialControls } from '@/components/social/ProfileSocialControls';
import { loadPublicLibrary, loadPublicProfile } from '@/lib/account/data';
import { LIBRARY_STATUS_LABEL, WORK_KIND_LABEL, type LibraryStatus, type WorkKind } from '@/lib/account/library';
import '../../user-platform.css';
import '../../social-platform.css';

export const metadata: Metadata = { title: 'Профиль пользователя' };
export const dynamic = 'force-dynamic';

const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,23}$/;

function formatJoined(value: string | null): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(d);
  } catch {
    return null;
  }
}

/**
 * Публичный профиль: только privacy-safe проекции public_profiles / public_library_items / public_lists.
 * Email, internal user_id, настройки, часовой пояс и прогресс сюда не попадают.
 */
export default async function PublicProfilePage({ params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  if (!USERNAME_RE.test(username)) notFound();
  const profile = await loadPublicProfile(username);
  if (!profile) notFound();

  const library = profile.visibility === 'public' ? await loadPublicLibrary(username) : { visible: false, items: [], lists: [] };
  const headerProfile: PublicProfile = {
    username: profile.username,
    avatar_url: profile.avatar_url,
    banner_url: profile.banner_url,
    bio: profile.bio,
    pinned_achievements: null,
  };
  const joined = formatJoined(profile.created_at);
  const favorites = library.items.filter((i) => i.is_favorite);

  return (
    <div className="container ds-page">
      <ProfileHeader profile={headerProfile} displayName={profile.display_name ?? undefined}>
        <ProfileSocialControls username={profile.username ?? username} />
      </ProfileHeader>
      <p className="pheader__pubnote">
        {joined ? `В AniNova с ${joined}. ` : ''}
        {profile.visibility === 'public' ? 'Публичный профиль.' : 'Закрытый профиль: библиотека и списки скрыты владельцем.'}
      </p>

      {!library.visible ? (
        <section className="ds-card ds-card--pad up-empty" aria-live="polite">
          <h2 className="settings__title">Библиотека закрыта</h2>
          <p className="ds-muted">Пользователь ограничил видимость своего профиля. Публично доступны только ник, аватар и био.</p>
        </section>
      ) : (
        <div className="up-hub">
          <section className="ds-card ds-card--pad up-section">
            <h2 className="settings__title">Избранное</h2>
            {favorites.length === 0 ? (
              <p className="ds-muted">Пока ничего не добавлено в избранное.</p>
            ) : (
              <ul className="up-list">
                {favorites.map((item) => (
                  <li key={`${item.kind}:${item.work_id}`} className="up-item">
                    <span className="up-item__main">
                      <span className={`up-badge up-badge--${item.kind}`}>{WORK_KIND_LABEL[item.kind as WorkKind] ?? item.kind}</span>
                      <span className="up-item__title">{item.work_id}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="ds-card ds-card--pad up-section">
            <h2 className="settings__title">Библиотека</h2>
            {library.items.length === 0 ? (
              <p className="ds-muted">Библиотека пуста.</p>
            ) : (
              <ul className="up-list">
                {library.items.map((item) => (
                  <li key={`${item.kind}:${item.work_id}`} className="up-item">
                    <span className="up-item__main">
                      <span className={`up-badge up-badge--${item.kind}`}>{WORK_KIND_LABEL[item.kind as WorkKind] ?? item.kind}</span>
                      <span className="up-item__title">{item.work_id}</span>
                    </span>
                    <span className="up-item__meta">{LIBRARY_STATUS_LABEL[item.status as LibraryStatus] ?? item.status}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="ds-card ds-card--pad up-section">
            <h2 className="settings__title">Публичные списки</h2>
            {library.lists.length === 0 ? (
              <p className="ds-muted">Публичных списков нет.</p>
            ) : (
              <div className="up-public-lists">
                {library.lists.map((list, idx) => (
                  <article key={`${list.title}:${idx}`} className="up-list-card">
                    <h3 className="up-list-card__title">{list.title}</h3>
                    {list.description ? <p className="ds-muted">{list.description}</p> : null}
                    {list.items.length === 0 ? (
                      <p className="ds-muted">Список пуст.</p>
                    ) : (
                      <ol className="up-list">
                        {list.items.map((entry) => (
                          <li key={`${entry.kind}:${entry.work_id}`} className="up-item">
                            <span className="up-item__main">
                              <span className={`up-badge up-badge--${entry.kind}`}>{WORK_KIND_LABEL[entry.kind as WorkKind] ?? entry.kind}</span>
                              <span className="up-item__title">{entry.work_id}</span>
                            </span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      <p className="pheader__pubnote">
        <Link href="/catalog">← В каталог</Link>
      </p>
    </div>
  );
}
