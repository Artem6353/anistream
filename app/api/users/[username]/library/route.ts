import { apiError, apiOk } from '@/lib/auth/route-helpers';
import { loadPublicLibrary, loadPublicProfile } from '@/lib/account/data';

export const dynamic = 'force-dynamic';

const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,23}$/;

/**
 * GET /api/users/[username]/library — публичная библиотека.
 * Приватный профиль → 403 и пустые данные (настройки приватности важнее удобства).
 */
export async function GET(_request: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  if (!USERNAME_RE.test(username)) return apiError(400, 'Некорректный ник');
  const profile = await loadPublicProfile(username);
  if (!profile) return apiError(404, 'Профиль не найден');
  const library = await loadPublicLibrary(username);
  if (!library.visible) {
    return apiError(403, 'Библиотека пользователя приватна', { profile: { username: profile.username, visibility: 'private' } });
  }
  return apiOk({ profile: { username: profile.username, visibility: profile.visibility }, items: library.items, lists: library.lists });
}
