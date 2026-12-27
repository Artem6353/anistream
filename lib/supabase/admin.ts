import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { SUPABASE_URL, supabaseConfigured } from './env';

/**
 * Service-role клиент для узких серверных операций (удаление аккаунта по
 * подтверждённому запросу владельца). Ключ читается только из окружения
 * SUPABASE_SERVICE_KEY и никогда не покидает сервер.
 */
export function createAdminSupabase(): SupabaseClient | null {
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!supabaseConfigured() || !key) return null;
  return createClient(SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
