import { randomUUID } from 'node:crypto';
import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { createServerSupabase } from '@/lib/supabase/server';
import { emitActivity } from '@/lib/social/activity';
import { isValidUuid } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,39}$/;
const MAX_POST = 1000;

function iso(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** GET /api/social/clubs/[slug] — клуб, участники (без user_id) и обсуждения. */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!SLUG_RE.test(slug)) return apiError(400, 'Некорректный адрес клуба');
  const ctx = await getAuthContext();
  const supabase = ctx?.supabase ?? (await createServerSupabase());
  if (!supabase) return apiError(503, 'Сервис временно недоступен');
  const { data: clubData, error: clubError } = await supabase
    .from('clubs')
    .select('id, slug, name, description, owner_id, is_private, created_at')
    .eq('slug', slug)
    .maybeSingle();
  if (clubError) return apiError(500, 'Не удалось загрузить клуб');
  const club = clubData as Record<string, unknown> | null;
  if (!club) return apiError(404, 'Клуб не найден');
  const clubId = String(club.id);
  const [membersRes, postsRes] = await Promise.all([
    supabase.from('club_members').select('user_id, role, joined_at').eq('club_id', clubId).order('joined_at', { ascending: true }).limit(200),
    supabase.from('club_posts').select('id, author_id, text, ts').eq('club_id', clubId).order('ts', { ascending: false }).limit(100),
  ]);
  const memberRows = (membersRes.data ?? []) as Array<{ user_id: string; role?: string | null; joined_at?: string | null }>;
  const postRows = (postsRes.data ?? []) as Array<{ id: string; author_id: string; text: string; ts: string }>;
  const uids = [...new Set([...memberRows.map((m) => m.user_id), ...postRows.map((p) => p.author_id)])].filter(Boolean);
  const names = new Map<string, { username: string | null; display_name: string | null; avatar_url: string | null }>();
  if (uids.length) {
    const { data: profs } = await supabase.from('profiles').select('user_id, username, display_name, avatar_url').in('user_id', uids);
    for (const pr of (profs ?? []) as Array<{ user_id: string; username?: string | null; display_name?: string | null; avatar_url?: string | null }>) {
      names.set(pr.user_id, { username: pr.username ?? null, display_name: pr.display_name ?? null, avatar_url: pr.avatar_url ?? null });
    }
  }
  const isOwner = Boolean(ctx && club.owner_id === ctx.user.id);
  const isMember = Boolean(ctx && memberRows.some((m) => m.user_id === ctx.user!.id));
  const members = memberRows.map((m) => ({
    ...(names.get(m.user_id) ?? { username: null, display_name: null, avatar_url: null }),
    role: m.role === 'owner' ? 'owner' : 'member',
    joined_at: iso(m.joined_at),
  }));
  const posts = postRows.map((p) => ({
    id: p.id,
    text: p.text,
    created_at: iso(p.ts),
    is_own: Boolean(ctx && p.author_id === ctx.user.id),
    author: names.get(p.author_id) ?? { username: null, display_name: null, avatar_url: null },
  }));
  return apiOk({
    club: {
      id: clubId,
      slug: club.slug,
      name: club.name,
      description: club.description ?? '',
      is_private: club.is_private === true,
      created_at: iso(club.created_at),
      is_owner: isOwner,
      joined: isMember,
      authenticated: Boolean(ctx),
      members,
      posts,
    },
  });
}

/** POST /api/social/clubs/[slug] — сообщение в клуб (только участники, с учётом блокировок). */
export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!SLUG_RE.test(slug)) return apiError(400, 'Некорректный адрес клуба');
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  const text = typeof body?.text === 'string' ? body.text.replace(/\r\n/g, '\n').trim() : '';
  if (text.length < 1 || text.length > MAX_POST) return apiError(400, `Сообщение должно быть от 1 до ${MAX_POST} символов`);

  const { data: clubData, error: clubError } = await ctx.supabase
    .from('clubs')
    .select('id, owner_id, is_private')
    .eq('slug', slug)
    .maybeSingle();
  if (clubError) return apiError(500, 'Не удалось загрузить клуб');
  const club = clubData as { id: string; owner_id?: string | null; is_private?: boolean } | null;
  if (!club) return apiError(404, 'Клуб не найден');
  const { data: member, error: memberError } = await ctx.supabase
    .from('club_members')
    .select('club_id')
    .eq('club_id', club.id)
    .eq('user_id', ctx.user.id)
    .maybeSingle();
  if (memberError) return apiError(500, 'Не удалось проверить участие');
  if (!member) {
    return club.is_private ? apiError(404, 'Клуб не найден') : apiError(403, 'Сначала вступите в клуб');
  }
  if (club.owner_id && club.owner_id !== ctx.user.id && isValidUuid(club.owner_id)) {
    const { data: blocked } = await ctx.supabase.rpc('social_blocked', { p_a: ctx.user.id, p_b: club.owner_id });
    if (blocked === true) return apiError(403, 'Действие недоступно');
  }
  const id = randomUUID();
  const now = new Date();
  const { error } = await ctx.supabase.from('club_posts').insert({ id, club_id: club.id, author_id: ctx.user.id, text, ts: now.toISOString() });
  if (error) return apiError(500, 'Не удалось отправить сообщение');
  await emitActivity(ctx.supabase, {
    type: 'club_post',
    dedupeKey: `club_post:${ctx.user.id}:${id}`,
    payload: { club_slug: slug, post_id: id, preview: text.slice(0, 120) },
  });
  return apiOk({ post: { id, text, created_at: now.toISOString(), is_own: true } }, 201);
}
