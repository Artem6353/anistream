import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { createServerSupabase } from '@/lib/supabase/server';
import { validateClubInput } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

/** GET /api/social/clubs — видимые клубы (приватные — только участникам/владельцу). */
export async function GET() {
  const ctx = await getAuthContext();
  const supabase = ctx?.supabase ?? (await createServerSupabase());
  if (!supabase) return apiError(503, 'Сервис временно недоступен');
  const [clubsRes, membersRes] = await Promise.all([
    supabase.from('clubs').select('id, slug, name, description, is_private, created_at').order('created_at', { ascending: false }).limit(100),
    supabase.from('club_members').select('club_id, user_id').limit(5000),
  ]);
  if (clubsRes.error) return apiError(500, 'Не удалось загрузить клубы');
  const counts = new Map<string, number>();
  const mine = new Set<string>();
  for (const m of (membersRes.data ?? []) as Array<{ club_id: string; user_id: string }>) {
    counts.set(m.club_id, (counts.get(m.club_id) ?? 0) + 1);
    if (ctx && m.user_id === ctx.user.id) mine.add(m.club_id);
  }
  const clubs = ((clubsRes.data ?? []) as Array<Record<string, unknown>>).map((c) => ({
    id: c.id,
    slug: c.slug,
    name: c.name,
    description: c.description ?? '',
    is_private: c.is_private === true,
    created_at: c.created_at ?? null,
    members: counts.get(String(c.id)) ?? 0,
    joined: mine.has(String(c.id)),
  }));
  return apiOk({ clubs, authenticated: Boolean(ctx) });
}

/** POST /api/social/clubs — создать клуб (владелец автоматически участник). */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const parsed = validateClubInput(body);
  if (!parsed.ok) return apiError(400, 'Проверьте поля клуба', { fields: parsed.fields });
  const { slug, name, description, isPrivate } = parsed.value;
  const { data, error } = await ctx.supabase.rpc('social_club_create', {
    p_slug: slug,
    p_name: name,
    p_description: description,
    p_is_private: isPrivate,
  });
  if (error) {
    const message = error.message ?? '';
    if (message.includes('club slug exists')) return apiError(409, 'Клуб с таким адресом уже есть');
    if (message.includes('invalid')) return apiError(400, 'Проверьте поля клуба');
    if (message.includes('authentication required')) return apiError(401, 'Нужно войти в аккаунт');
    return apiError(500, 'Не удалось создать клуб');
  }
  const club = (data ?? {}) as Record<string, unknown>;
  return apiOk({ club: { ...club, description, members: 1, joined: true } }, 201);
}
