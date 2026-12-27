import { apiError, apiOk, getAuthContext } from '@/lib/auth/route-helpers';

export const dynamic = 'force-dynamic';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,39}$/;

/** POST /api/social/clubs/[slug]/membership — вступить в открытый клуб. */
export async function POST(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!SLUG_RE.test(slug)) return apiError(400, 'Некорректный адрес клуба');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { data: clubData, error: clubError } = await ctx.supabase
    .from('clubs')
    .select('id, owner_id, is_private')
    .eq('slug', slug)
    .maybeSingle();
  if (clubError) return apiError(500, 'Не удалось загрузить клуб');
  const club = clubData as { id: string; owner_id?: string | null; is_private?: boolean } | null;
  if (!club) return apiError(404, 'Клуб не найден');
  if (club.is_private === true && club.owner_id !== ctx.user.id) {
    return apiError(403, 'Закрытый клуб: вступление только по приглашению');
  }
  const { error } = await ctx.supabase
    .from('club_members')
    .upsert({ club_id: club.id, user_id: ctx.user.id, role: club.owner_id === ctx.user.id ? 'owner' : 'member' }, { onConflict: 'club_id,user_id', ignoreDuplicates: true });
  if (error) return apiError(500, 'Не удалось вступить в клуб');
  return apiOk({ joined: true });
}

/** DELETE /api/social/clubs/[slug]/membership — покинуть клуб (владелец не может). */
export async function DELETE(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!SLUG_RE.test(slug)) return apiError(400, 'Некорректный адрес клуба');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { data: clubData, error: clubError } = await ctx.supabase
    .from('clubs')
    .select('id, owner_id')
    .eq('slug', slug)
    .maybeSingle();
  if (clubError) return apiError(500, 'Не удалось загрузить клуб');
  const club = clubData as { id: string; owner_id?: string | null } | null;
  if (!club) return apiError(404, 'Клуб не найден');
  if (club.owner_id === ctx.user.id) return apiError(400, 'Владелец не может покинуть клуб');
  const { error } = await ctx.supabase.from('club_members').delete().eq('club_id', club.id).eq('user_id', ctx.user.id);
  if (error) return apiError(500, 'Не удалось покинуть клуб');
  return apiOk({ joined: false });
}
