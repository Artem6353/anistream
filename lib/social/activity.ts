import type { SupabaseClient } from '@supabase/supabase-js';

/** Безопасная запись события ленты через RPC (auth.uid() на сервере, payload без спойлеров). */
export async function emitActivity(
  supabase: SupabaseClient,
  event: {
    type: 'watch' | 'review' | 'follow' | 'comment' | 'club_post' | 'list';
    kind?: 'anime' | 'comics' | null;
    workId?: string | null;
    dedupeKey: string;
    visibility?: 'public' | 'followers';
    payload?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await supabase.rpc('social_activity_emit', {
      p_type: event.type,
      p_kind: event.kind ?? null,
      p_work_id: event.workId ?? null,
      p_dedupe_key: event.dedupeKey,
      p_visibility: event.visibility ?? 'public',
      p_payload: event.payload ?? {},
    });
  } catch {
    /* лента не должна ломать основное действие */
  }
}

/** Превью текста для события: без спойлеров, обрезано. */
export function safeActivityPreview(text: string, isSpoiler: boolean): { preview: string | null; is_spoiler: boolean } {
  return { preview: isSpoiler ? null : text.slice(0, 160), is_spoiler: isSpoiler };
}
