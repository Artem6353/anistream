import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import { MAX_PUSH_SUBSCRIPTIONS, pushSubscriptionsFromRows, validatePushSubscription, type PushSubscriptionRow } from '@/lib/notifications/push';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SELECT_COLUMNS = 'id, device_label, user_agent, created_at, last_success_at, last_failure_at, expired_at, disabled_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** GET — список устройств пользователя (без endpoint и ключей шифрования). */
export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  try {
    const res = await supabase
      .from('push_subscriptions')
      .select(SELECT_COLUMNS)
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });
    if (res.error) return apiError(500, 'Не удалось загрузить устройства');
    const subscriptions = pushSubscriptionsFromRows((res.data ?? []) as PushSubscriptionRow[]);
    return apiOk({ subscriptions, limit: MAX_PUSH_SUBSCRIPTIONS });
  } catch {
    return apiError(500, 'Не удалось загрузить устройства');
  }
}

/** POST — регистрация подписки текущего браузера (upsert по endpoint через RPC). */
export async function POST(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  const body = await readJson(request);
  const parsed = validatePushSubscription(body);
  if (!parsed.ok) return apiError(400, parsed.error);
  const userAgent = (request.headers.get('user-agent') ?? '').slice(0, 300) || null;
  try {
    const res = await supabase.rpc('push_subscription_register', {
      p_endpoint: parsed.value.endpoint,
      p_p256dh: parsed.value.p256dh,
      p_auth: parsed.value.auth,
      p_user_agent: userAgent,
      p_label: parsed.value.deviceLabel,
    });
    if (res.error) {
      const message = String(res.error.message ?? '');
      if (message.includes('too many subscriptions')) {
        return apiError(409, `Достигнут лимит устройств (${MAX_PUSH_SUBSCRIPTIONS}). Удалите лишнее устройство.`);
      }
      if (message.includes('invalid')) return apiError(400, 'Некорректная подписка');
      if (message.includes('authentication')) return apiError(401, 'Требуется вход');
      return apiError(500, 'Не удалось сохранить подписку');
    }
    const data = (res.data ?? {}) as { id?: string };
    return apiOk({ subscriptionId: data.id ?? null, userId: user.id }, 201);
  } catch {
    return apiError(500, 'Не удалось сохранить подписку');
  }
}

/** DELETE ?id=<uuid> или {id} / {endpoint} — отписка устройства текущего пользователя. */
export async function DELETE(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  const url = new URL(request.url);
  const queryId = url.searchParams.get('id');
  const queryEndpoint = url.searchParams.get('endpoint');
  let id: string | null = queryId;
  let endpoint: string | null = queryEndpoint;
  if (!id && !endpoint) {
    const body = await readJson(request);
    if (typeof body?.id === 'string') id = body.id;
    if (typeof body?.endpoint === 'string') endpoint = body.endpoint;
  }
  if (id && !UUID_RE.test(id)) return apiError(400, 'Некорректный идентификатор устройства');
  if (!id && (!endpoint || endpoint.length < 12 || endpoint.length > 2048 || !endpoint.startsWith('https://'))) {
    return apiError(400, 'Укажите устройство для отписки');
  }
  try {
    let query = supabase.from('push_subscriptions').delete().eq('user_id', user.id);
    query = id ? query.eq('id', id) : query.eq('endpoint', endpoint as string);
    const res = await query.select('id');
    if (res.error) return apiError(500, 'Не удалось удалить устройство');
    const removed = (res.data ?? []).length;
    if (!removed) return apiError(404, 'Устройство не найдено');
    return apiOk({ removed });
  } catch {
    return apiError(500, 'Не удалось удалить устройство');
  }
}
