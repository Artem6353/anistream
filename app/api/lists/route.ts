import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { validateListInput } from '@/lib/account/library';

export const dynamic = 'force-dynamic';

const MAX_LISTS_PER_USER = 50;

/** GET /api/lists — собственные списки с элементами. */
export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const [listsRes, itemsRes] = await Promise.all([
    ctx.supabase.from('user_lists').select('id, title, description, is_public, created_at, updated_at').order('updated_at', { ascending: false }).limit(200),
    ctx.supabase.from('user_list_items').select('list_id, kind, work_id, position, added_at').order('position', { ascending: true }).limit(5000),
  ]);
  if (listsRes.error || itemsRes.error) return apiError(500, 'Не удалось загрузить списки');
  const byList = new Map<string, Array<{ kind: string; work_id: string; position: number; added_at?: string }>>();
  for (const row of (itemsRes.data ?? []) as Array<{ list_id: string; kind: string; work_id: string; position: number; added_at?: string }>) {
    const arr = byList.get(row.list_id) ?? [];
    arr.push({ kind: row.kind, work_id: row.work_id, position: row.position, added_at: row.added_at });
    byList.set(row.list_id, arr);
  }
  const lists = ((listsRes.data ?? []) as Array<{ id: string }>).map((l) => ({ ...l, items: byList.get(l.id) ?? [] }));
  return apiOk({ lists });
}

/** POST /api/lists — создать список (по умолчанию приватный). */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Нужно войти в аккаунт');
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  const validation = validateListInput(body);
  if (validation) return apiError(400, validation);

  const { count } = await ctx.supabase.from('user_lists').select('id', { count: 'exact', head: true });
  if ((count ?? 0) >= MAX_LISTS_PER_USER) return apiError(409, 'Достигнут лимит списков (50)');

  const nowIso = new Date().toISOString();
  const { data, error } = await ctx.supabase
    .from('user_lists')
    .insert({
      user_id: ctx.user.id,
      title: (body.title as string).trim(),
      description: typeof body.description === 'string' ? body.description.trim() : '',
      is_public: body.is_public === true,
      created_at: nowIso,
      updated_at: nowIso,
    })
    .select('id, title, description, is_public, created_at, updated_at')
    .maybeSingle();
  if (error) return apiError(500, 'Не удалось создать список');
  return apiOk({ list: { ...(data as object), items: [] } }, 201);
}
