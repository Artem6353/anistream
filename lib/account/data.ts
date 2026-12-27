import { cache } from 'react';
import { createServerSupabase } from '@/lib/supabase/server';
import { sanitizeSettings, type SafeProfile, type Visibility, type UserSettings } from './validation';
import type {
  LibraryItem,
  LibraryStatus,
  ProgressRow,
  PublicLibraryItem,
  PublicProfileView,
  UserList,
  WorkKind,
} from './library';

/**
 * Серверные загрузчики направления A.
 *
 * Личные данные читаются cookie-сессией (RLS: только свои строки).
 * Публичные — через privacy-safe проекции public_profiles / public_library_items /
 * public_lists: без user_id, email, настроек, часового пояса и прогресса.
 */

interface ProfileDbRow {
  username?: string | null;
  display_name?: string | null;
  bio?: string | null;
  avatar_url?: string | null;
  banner_url?: string | null;
  visibility?: string | null;
  language?: string | null;
  timezone?: string | null;
  settings?: unknown;
  created_at?: string | null;
  updated_at?: string | null;
}

export function toSafeProfile(row: ProfileDbRow | null | undefined): SafeProfile | null {
  if (!row) return null;
  return {
    username: row.username ?? null,
    displayName: row.display_name ?? null,
    bio: row.bio ?? null,
    avatarUrl: row.avatar_url ?? null,
    bannerUrl: row.banner_url ?? null,
    visibility: row.visibility === 'private' ? 'private' : 'public',
    language: row.language || 'ru',
    timezone: row.timezone || 'Europe/Moscow',
    settings: sanitizeSettings(row.settings),
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

export interface AccountBundle {
  profile: SafeProfile | null;
  items: LibraryItem[];
  lists: UserList[];
  progress: ProgressRow[];
  error: string | null;
}

const EMPTY_BUNDLE: AccountBundle = { profile: null, items: [], lists: [], progress: [], error: null };

/** Полный срез аккаунта текущего пользователя (RLS-сессия). */
export const loadAccountBundle = cache(async (): Promise<AccountBundle> => {
  const supabase = await createServerSupabase();
  if (!supabase) return { ...EMPTY_BUNDLE, error: 'Supabase не настроен' };

  const [profileRes, itemsRes, listsRes, listItemsRes, progressRes] = await Promise.all([
    supabase
      .from('profiles')
      .select('username, display_name, bio, avatar_url, banner_url, visibility, language, timezone, settings, created_at, updated_at')
      .maybeSingle(),
    supabase.from('user_library_items').select('kind, work_id, status, is_favorite, created_at, updated_at').order('updated_at', { ascending: false }).limit(1000),
    supabase.from('user_lists').select('id, title, description, is_public, created_at, updated_at').order('updated_at', { ascending: false }).limit(200),
    supabase.from('user_list_items').select('list_id, kind, work_id, position, added_at').order('position', { ascending: true }).limit(5000),
    supabase
      .from('user_progress')
      .select('kind, work_id, unit, unit_number, position_seconds, duration_seconds, page, total_pages, completed, client_updated_at, updated_at')
      .order('updated_at', { ascending: false })
      .limit(500),
  ]);

  const firstError = profileRes.error ?? itemsRes.error ?? listsRes.error ?? listItemsRes.error ?? progressRes.error ?? null;
  const items = (itemsRes.data ?? []) as LibraryItem[];
  const rawLists = (listsRes.data ?? []) as Array<Omit<UserList, 'items'>>;
  type ListEntryRow = { list_id: string; kind: WorkKind; work_id: string; position: number; added_at?: string };
  const entries = (listItemsRes.data ?? []) as ListEntryRow[];
  const byList = new Map<string, NonNullable<UserList['items']>>();
  for (const entry of entries) {
    const list = byList.get(entry.list_id) ?? [];
    list.push({ kind: entry.kind, work_id: entry.work_id, position: entry.position, added_at: entry.added_at });
    byList.set(entry.list_id, list);
  }
  const lists: UserList[] = rawLists.map((l) => ({ ...l, items: byList.get(l.id) ?? [] }));

  return {
    profile: toSafeProfile(profileRes.data as ProfileDbRow | null),
    items,
    lists,
    progress: (progressRes.data ?? []) as ProgressRow[],
    error: firstError ? firstError.message : null,
  };
});

/** Публичный профиль по нику (без user_id/email/настроек). */
export const loadPublicProfile = cache(async (username: string): Promise<PublicProfileView | null> => {
  const supabase = await createServerSupabase();
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('public_profiles')
      .select('username, display_name, avatar_url, banner_url, bio, visibility, language, created_at, updated_at')
      .eq('username', username)
      .maybeSingle();
    if (error || !data) return null;
    const row = data as PublicProfileView;
    return { ...row, visibility: row.visibility === 'private' ? 'private' : 'public' };
  } catch {
    return null;
  }
});

export interface PublicLibrary {
  /** false — профиль/библиотека закрыты настройками приватности (данные не отдаются). */
  visible: boolean;
  items: PublicLibraryItem[];
  lists: Array<{ title: string; description: string; updated_at: string | null; items: Array<{ kind: WorkKind; work_id: string; position: number }> }>;
}

/** Публичная библиотека по нику: только если профиль публичный (privacy-safe view). */
export const loadPublicLibrary = cache(async (username: string): Promise<PublicLibrary> => {
  const supabase = await createServerSupabase();
  if (!supabase) return { visible: false, items: [], lists: [] };
  try {
    const profile = await loadPublicProfile(username);
    if (!profile || profile.visibility !== 'public') return { visible: false, items: [], lists: [] };
    const [itemsRes, listsRes] = await Promise.all([
      supabase
        .from('public_library_items')
        .select('kind, work_id, status, is_favorite, updated_at')
        .eq('username', username)
        .order('updated_at', { ascending: false })
        .limit(500),
      supabase.from('public_lists').select('title, description, updated_at, items').eq('username', username).limit(100),
    ]);
    const items = ((itemsRes.data ?? []) as PublicLibraryItem[]).map((item) => ({ ...item }));
    const lists = (listsRes.data ?? []) as PublicLibrary['lists'];
    return { visible: true, items, lists };
  } catch {
    return { visible: false, items: [], lists: [] };
  }
});

export type { LibraryStatus, UserSettings, Visibility };
