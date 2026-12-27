import { NextResponse } from 'next/server';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { createServerSupabase } from '@/lib/supabase/server';

/** Единый JSON-ответ об ошибке: без внутренних деталей и стектрейсов. */
export function apiError(status: number, error: string, extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ error, ...extra }, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function apiOk(data: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json({ ok: true, ...data }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** Безопасное чтение JSON-тела (битый JSON или не-объект → null). */
export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await request.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface AuthContext {
  supabase: SupabaseClient;
  user: User;
}

/** Сессия из cookie (валидируется в Supabase); null — гость. */
export async function getAuthContext(): Promise<AuthContext | null> {
  const supabase = await createServerSupabase();
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) return null;
    return { supabase, user: data.user };
  } catch {
    return null;
  }
}

/** Origin для email-редиректов: только http(s) и только текущий хост запроса. */
export function requestOrigin(request: Request): string {
  try {
    const url = new URL(request.url);
    return url.origin;
  } catch {
    return '';
  }
}

/** Декодирует payload JWT без проверки подписи (сессия уже проверена getUser). */
export function decodeJwtPayload(token: string | undefined | null): Record<string, unknown> | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
