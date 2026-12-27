import { NextResponse } from 'next/server';
import { apiError, getAuthContext } from '@/lib/auth/route-helpers';
import { loadAccountBundle } from '@/lib/account/data';

export const dynamic = 'force-dynamic';

/**
 * GET /api/account/export — выгрузка данных владельца аккаунта в JSON.
 * Отдаётся только по cookie-сессии; ответ помечен no-store и как attachment.
 */
export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const { supabase, user } = ctx;

  const [bundle, legacyLists, legacyHistory] = await Promise.all([
    loadAccountBundle(),
    supabase.from('profile_lists').select('slug, status, updated_at').order('updated_at', { ascending: false }).limit(1000),
    supabase.from('profile_history').select('slug, episode, position, duration, updated_at').order('updated_at', { ascending: false }).limit(2000),
  ]);

  const payload = {
    format: 'aninova-account-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    account: {
      email: user.email ?? null,
      createdAt: user.created_at ?? null,
      providers: (user.identities ?? []).map((identity) => identity.provider),
    },
    profile: bundle.profile,
    library: { items: bundle.items, lists: bundle.lists, progress: bundle.progress },
    legacy: {
      lists: legacyLists.data ?? [],
      history: legacyHistory.data ?? [],
    },
  };

  const day = new Date().toISOString().slice(0, 10);
  return new NextResponse(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="aninova-export-${day}.json"`,
      'Cache-Control': 'no-store',
    },
  });
}
