import { apiError, apiOk, getAuthContext, readJson } from '@/lib/auth/route-helpers';
import {
  deliverySettingsFromRow,
  deliverySettingsToRow,
  mergeDeliverySettings,
  mergeNotificationPreferences,
  preferenceRowsForUpsert,
  preferencesFromRows,
  type PreferenceRow,
} from '@/lib/notifications/preferences';
import type { DeliverySettingsRow } from '@/lib/notifications/preferences';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SETTINGS_COLUMNS = 'timezone, quiet_enabled, quiet_start, quiet_end, digest_enabled, digest_time, push_enabled, email_enabled, max_per_hour, max_per_day';

/** GET /api/notifications/preferences — настройки категорий/каналов и доставки текущего пользователя. */
export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  try {
    const [prefsRes, settingsRes] = await Promise.all([
      supabase.from('notification_preferences').select('category, channel, enabled, mode').eq('user_id', user.id),
      supabase.from('user_notification_settings').select(SETTINGS_COLUMNS).eq('user_id', user.id).maybeSingle(),
    ]);
    if (prefsRes.error || settingsRes.error) return apiError(500, 'Не удалось загрузить настройки уведомлений');
    const preferences = preferencesFromRows((prefsRes.data ?? []) as PreferenceRow[]);
    const settings = deliverySettingsFromRow((settingsRes.data ?? null) as DeliverySettingsRow | null);
    return apiOk({ preferences, settings });
  } catch {
    return apiError(500, 'Не удалось загрузить настройки уведомлений');
  }
}

/** PATCH /api/notifications/preferences — атомарная валидация и сохранение переданных блоков. */
export async function PATCH(request: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return apiError(401, 'Требуется вход');
  const { supabase, user } = ctx;
  const body = await readJson(request);
  if (!body) return apiError(400, 'Некорректный запрос');
  for (const key of Object.keys(body)) {
    if (key !== 'preferences' && key !== 'settings') return apiError(400, `Неизвестное поле: ${key}`);
  }
  if (body.preferences === undefined && body.settings === undefined) return apiError(400, 'Нет данных для сохранения');

  try {
    const [prefsRes, settingsRes] = await Promise.all([
      supabase.from('notification_preferences').select('category, channel, enabled, mode').eq('user_id', user.id),
      supabase.from('user_notification_settings').select(SETTINGS_COLUMNS).eq('user_id', user.id).maybeSingle(),
    ]);
    if (prefsRes.error || settingsRes.error) return apiError(500, 'Не удалось загрузить настройки уведомлений');

    const currentPrefs = preferencesFromRows((prefsRes.data ?? []) as PreferenceRow[]);
    const currentSettings = deliverySettingsFromRow((settingsRes.data ?? null) as DeliverySettingsRow | null);
    const mergedPrefs = mergeNotificationPreferences(currentPrefs, body.preferences);
    if (!mergedPrefs.ok || !mergedPrefs.value) return apiError(400, mergedPrefs.error ?? 'Некорректные настройки категорий');
    const mergedSettings = mergeDeliverySettings(currentSettings, body.settings);
    if (!mergedSettings.ok || !mergedSettings.value) return apiError(400, mergedSettings.error ?? 'Некорректные настройки доставки');

    if (body.preferences !== undefined) {
      const rows = preferenceRowsForUpsert(user.id, mergedPrefs.value, body.preferences);
      if (rows.length) {
        const up = await supabase.from('notification_preferences').upsert(rows, { onConflict: 'user_id,category,channel' });
        if (up.error) return apiError(500, 'Не удалось сохранить настройки категорий');
      }
    }
    if (body.settings !== undefined) {
      const up = await supabase
        .from('user_notification_settings')
        .upsert(deliverySettingsToRow(user.id, mergedSettings.value), { onConflict: 'user_id' });
      if (up.error) return apiError(500, 'Не удалось сохранить настройки доставки');
    }
    return apiOk({ preferences: mergedPrefs.value, settings: mergedSettings.value });
  } catch {
    return apiError(500, 'Не удалось сохранить настройки уведомлений');
  }
}
