import { apiError, apiOk } from '@/lib/auth/route-helpers';
import { loadPublicProfile } from '@/lib/account/data';

export const dynamic = 'force-dynamic';

const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,23}$/;

/** GET /api/users/[username] — публичный профиль без user_id/email/настроек. */
export async function GET(_request: Request, { params }: { params: Promise<{ username: string }> }) {
  const { username } = await params;
  if (!USERNAME_RE.test(username)) return apiError(400, 'Некорректный ник');
  const profile = await loadPublicProfile(username);
  if (!profile) return apiError(404, 'Профиль не найден');
  return apiOk({ profile });
}
