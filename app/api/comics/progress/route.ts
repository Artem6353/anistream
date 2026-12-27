import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/supabase/server';
import { isUuid } from '@/lib/comics/query';
import { normalizeComicProgress } from '@/lib/comics/data';
import type { ComicProgressItem } from '@/lib/comics/types';
import type { SupabaseClient, User } from '@supabase/supabase-js';

/**
 * Прогресс чтения текущего пользователя (user_comic_progress, RLS own-row).
 *
 * Анонимный доступ к таблице запрещён (гранты только authenticated), поэтому
 * запросы идут через cookie-сессию @supabase/ssr и anon-ключ: RLS сама режет
 * чужие строки. service_role здесь не нужен и не используется.
 *   GET  → { items: [{ chapterId, page, completed, lastReadAt }] }
 *   POST { chapter_id: uuid, page?: int>=0, completed?: boolean } → { item }
 */

export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

type AuthState =
  | { state: 'unconfigured' }
  | { state: 'anonymous' }
  | { state: 'authenticated'; supabase: SupabaseClient; user: User };

async function resolveAuth(): Promise<AuthState> {
  const supabase = await createServerSupabase();
  if (!supabase) return { state: 'unconfigured' };
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) return { state: 'anonymous' };
    return { state: 'authenticated', supabase, user: data.user };
  } catch {
    return { state: 'anonymous' };
  }
}

function authFailure(auth: AuthState): NextResponse | null {
  if (auth.state === 'unconfigured') {
    return NextResponse.json({ error: 'auth_unavailable' }, { status: 503, headers: NO_STORE });
  }
  if (auth.state === 'anonymous') {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });
  }
  return null;
}

export async function GET() {
  const auth = await resolveAuth();
  const failure = authFailure(auth);
  if (failure || auth.state !== 'authenticated') return failure ?? NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });

  try {
    const { data, error } = await auth.supabase
      .from('user_comic_progress')
      .select('chapter_id,page,completed,last_read_at')
      .eq('user_id', auth.user.id)
      .order('last_read_at', { ascending: false })
      .limit(2000);
    if (error) return NextResponse.json({ error: 'progress_read_failed' }, { status: 502, headers: NO_STORE });
    const items: ComicProgressItem[] = [];
    for (const row of data ?? []) {
      const item = normalizeComicProgress(row);
      if (item) items.push(item);
    }
    return NextResponse.json({ items }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: 'progress_read_failed' }, { status: 502, headers: NO_STORE });
  }
}

export async function POST(request: Request) {
  const auth = await resolveAuth();
  const failure = authFailure(auth);
  if (failure || auth.state !== 'authenticated') return failure ?? NextResponse.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const chapterId = typeof body?.chapter_id === 'string' ? body.chapter_id.trim() : '';
  if (!isUuid(chapterId)) {
    return NextResponse.json({ error: 'bad chapter_id' }, { status: 400, headers: NO_STORE });
  }
  const rawPage = body?.page;
  const page = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage >= 0 && rawPage <= 100000 ? rawPage : 0;
  const completed = body?.completed === true;

  try {
    const { data, error } = await auth.supabase
      .from('user_comic_progress')
      .upsert(
        {
          user_id: auth.user.id,
          chapter_id: chapterId,
          page,
          completed,
          last_read_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,chapter_id' },
      )
      .select('chapter_id,page,completed,last_read_at')
      .single();
    if (error) return NextResponse.json({ error: 'progress_write_failed' }, { status: 502, headers: NO_STORE });
    return NextResponse.json({ item: normalizeComicProgress(data) }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: 'progress_write_failed' }, { status: 502, headers: NO_STORE });
  }
}
