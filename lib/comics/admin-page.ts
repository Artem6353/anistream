import { forbidden, redirect } from 'next/navigation';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServerSupabase } from '@/lib/supabase/server';
import { loginPath, normalizeWhoami, type Whoami } from './admin';

/**
 * Загрузка доступа к /admin/comics (spec 8.1): cookie-сессия Supabase Auth +
 * пользовательские роли из comic_pipeline_whoami(). Вызывается в каждом page
 * на каждом запросе, ничего не кешируется между запросами.
 *
 * Нет Supabase/сессии → redirect на /admin/login?next=…
 * Сессия есть, активных ролей нет → forbidden() (HTTP 403, app/forbidden.tsx).
 */
export interface ComicsAdminContext {
  supabase: SupabaseClient;
  userId: string;
  email: string;
  whoami: Whoami;
}

export async function loadComicsAdmin(nextPath: string): Promise<ComicsAdminContext> {
  let supabase: SupabaseClient | null = null;
  try {
    supabase = await createServerSupabase();
  } catch {
    supabase = null;
  }
  if (!supabase) redirect(loginPath(nextPath));

  let user: { id: string; email?: string | null } | null = null;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (!error) user = data.user ?? null;
  } catch {
    user = null;
  }
  if (!user) redirect(loginPath(nextPath));

  let whoamiData: unknown = null;
  try {
    const res = await supabase.rpc('comic_pipeline_whoami');
    if (!res.error) whoamiData = res.data;
  } catch {
    whoamiData = null;
  }
  const whoami = normalizeWhoami(whoamiData, user.id);
  if (whoami.roles.length === 0) forbidden();

  return { supabase, userId: user.id, email: user.email ?? '', whoami };
}