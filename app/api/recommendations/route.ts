import { apiError, apiOk, getAuthContext } from '@/lib/auth/route-helpers';
import { createServerSupabase } from '@/lib/supabase/server';
import { animeCandidates, loadComicsCandidates } from '@/lib/reco/candidates';
import { recommend, workKey, type RecoCandidate, type RecoFeedback, type RecoSignal, type RecoUserProfile } from '@/lib/reco/engine';
import type { FeedbackAction } from '@/lib/social/validation';

export const dynamic = 'force-dynamic';

const WATCHING = new Set(['watching', 'reading']);
const PLANNED = new Set(['planned', 'on_hold']);

/** GET /api/recommendations?limit=12 — детерминированная объяснимая гибридная подборка. */
export async function GET(request: Request) {
  const rawLimit = Number.parseInt(new URL(request.url).searchParams.get('limit') ?? '12', 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(24, rawLimit)) : 12;
  const ctx = await getAuthContext();
  const supabase = ctx?.supabase ?? (await createServerSupabase());
  if (!supabase) return apiError(503, 'Сервис временно недоступен');

  const anime = animeCandidates();
  const comics = loadComicsCandidates();
  const candidates: RecoCandidate[] = [...anime, ...comics.candidates];
  const lookup = new Map(candidates.map((c) => [workKey(c.kind, c.id), c]));

  let profile: RecoUserProfile | null = null;
  if (ctx) {
    const [libRes, progRes, fbRes, pubRes] = await Promise.all([
      supabase.from('user_library_items').select('kind, work_id, status, is_favorite').limit(1000),
      supabase.from('user_progress').select('kind, work_id, completed, unit_number').limit(500),
      supabase.from('recommendation_feedback').select('kind, work_id, action').limit(500),
      supabase.from('public_library_items').select('username, kind, work_id').limit(2000),
    ]);
    const lib = (libRes.data ?? []) as Array<{ kind: 'anime' | 'comics'; work_id: string; status: string; is_favorite?: boolean }>;
    const prog = (progRes.data ?? []) as Array<{ kind: 'anime' | 'comics'; work_id: string; completed?: boolean }>;
    const fb = (fbRes.data ?? []) as Array<{ kind: 'anime' | 'comics'; work_id: string; action: FeedbackAction }>;
    const pub = (pubRes.data ?? []) as Array<{ username?: string | null; kind: 'anime' | 'comics'; work_id: string }>;

    const signalMap = new Map<string, RecoSignal>();
    const excluded: string[] = [];
    for (const x of lib) {
      if (x.kind !== 'anime' && x.kind !== 'comics') continue;
      const key = workKey(x.kind, x.work_id);
      excluded.push(key);
      let w = x.is_favorite ? 3 : 0;
      if (x.status === 'completed') w = Math.max(w, 3);
      else if (WATCHING.has(x.status)) w = Math.max(w, 2);
      else if (PLANNED.has(x.status)) w = Math.max(w, 1);
      if (w > 0) signalMap.set(key, { kind: x.kind, id: x.work_id, weight: Math.min(5, w) });
    }
    for (const x of prog) {
      if (x.kind !== 'anime' && x.kind !== 'comics') continue;
      const key = workKey(x.kind, x.work_id);
      excluded.push(key);
      if (!signalMap.has(key)) signalMap.set(key, { kind: x.kind, id: x.work_id, weight: x.completed ? 3 : 2 });
    }
    const otherHistories: Record<string, string[]> = {};
    for (const row of pub) {
      if (!row.username || (row.kind !== 'anime' && row.kind !== 'comics')) continue;
      (otherHistories[row.username] ??= []).push(workKey(row.kind, row.work_id));
    }
    const feedback: RecoFeedback[] = fb
      .filter((f) => f.kind === 'anime' || f.kind === 'comics')
      .map((f) => {
        const c = lookup.get(workKey(f.kind, f.work_id));
        return { kind: f.kind, work_id: f.work_id, action: f.action, genres: c?.genres };
      });
    profile = { signals: [...signalMap.values()], excluded, feedback, otherHistories };
  }

  const result = recommend(candidates, profile, { limit });
  return apiOk({
    ...result,
    authenticated: Boolean(ctx),
    comicsAvailable: comics.available,
    catalogSize: candidates.length,
  });
}
