'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useToast } from '@/components/ui/Toaster';
import { Switch } from '@/components/ui/Switch';
import { COMMON_TIMEZONES } from '@/lib/account/validation';
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CHANNELS,
  type DeliveryMode,
  type DeliverySettings,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationPreferences,
  type PushSubscriptionDto,
} from '@/lib/notifications/types';
import {
  DELIVERY_LIMITS,
  defaultDeliverySettings,
  defaultNotificationPreferences,
} from '@/lib/notifications/preferences';
import {
  defaultDeviceLabel,
  getBrowserPushSubscription,
  pushPermission,
  pushSupport,
  requestPushPermission,
  subscribeBrowserToPush,
  unsubscribeBrowserPush,
  type BrowserPushSubscriptionPayload,
  type PushSupportState,
} from '@/lib/notifications/client';

const CHANNEL_LABEL: Record<NotificationChannel, string> = {
  in_app: 'В приложении',
  push: 'Web Push',
  email: 'Email',
};

const CHANNEL_SHORT: Record<NotificationChannel, string> = {
  in_app: 'В приложении',
  push: 'Push',
  email: 'Email',
};

interface JsonResult<T> {
  ok: boolean;
  status: number;
  data: (T & { error?: string }) | null;
  error: string | null;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<JsonResult<T>> {
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      headers: {
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const payload = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: payload,
        error: payload?.error ?? (res.status === 401 ? 'Требуется вход' : 'Не удалось выполнить запрос'),
      };
    }
    return { ok: true, status: res.status, data: payload, error: null };
  } catch {
    return { ok: false, status: 0, data: null, error: 'Нет соединения с сервером' };
  }
}

const subDateFormatter = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function formatWhen(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : subDateFormatter.format(date);
}

/**
 * Настройки уведомлений (направление C): матрица «категория × канал» с режимом
 * «сразу / в дайджест», master-переключатели каналов, тихие часы, дайджест,
 * часовой пояс (IANA), частотные лимиты и устройства Web Push текущего пользователя.
 * Разрешение браузера на push запрашивается только по нажатию кнопки.
 */
export function NotificationSettings() {
  const toast = useToast();
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [settings, setSettings] = useState<DeliverySettings | null>(null);
  const [subs, setSubs] = useState<PushSubscriptionDto[]>([]);
  const [subLimit, setSubLimit] = useState(10);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMsg, setPushMsg] = useState<string | null>(null);
  const [browserSub, setBrowserSub] = useState<BrowserPushSubscriptionPayload | null>(null);
  const [support, setSupport] = useState<PushSupportState>('unsupported');
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('unsupported');
  const [busySub, setBusySub] = useState<Record<string, boolean>>({});

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [prefRes, subRes] = await Promise.all([
      requestJson<{ preferences: NotificationPreferences; settings: DeliverySettings }>('/api/notifications/preferences'),
      requestJson<{ subscriptions: PushSubscriptionDto[]; limit: number }>('/api/notifications/push/subscriptions'),
    ]);
    if (!prefRes.ok || !prefRes.data) {
      setError(prefRes.error ?? 'Не удалось загрузить настройки уведомлений');
      setPrefs(defaultNotificationPreferences());
      setSettings(defaultDeliverySettings());
    } else {
      setPrefs(prefRes.data.preferences ?? defaultNotificationPreferences());
      setSettings(prefRes.data.settings ?? defaultDeliverySettings());
    }
    if (subRes.ok && subRes.data) {
      setSubs(subRes.data.subscriptions ?? []);
      setSubLimit(subRes.data.limit ?? 10);
    }
    setDirty(false);
    setLoading(false);
  }, []);

  const refreshSubs = useCallback(async () => {
    const res = await requestJson<{ subscriptions: PushSubscriptionDto[]; limit: number }>('/api/notifications/push/subscriptions');
    if (res.ok && res.data) {
      setSubs(res.data.subscriptions ?? []);
      setSubLimit(res.data.limit ?? 10);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadSettings();
    (async () => {
      const state = pushSupport();
      if (state !== 'supported') {
        if (alive) {
          setSupport(state);
          setPermission('unsupported');
        }
        return;
      }
      const perm = pushPermission();
      const sub = await getBrowserPushSubscription();
      if (!alive) return;
      setSupport(state);
      setPermission(perm);
      setBrowserSub(sub);
    })();
    return () => {
      alive = false;
    };
  }, [loadSettings]);

  const timezoneOptions = useMemo(() => {
    const list = new Set<string>(COMMON_TIMEZONES);
    if (settings?.timezone) list.add(settings.timezone);
    return [...list];
  }, [settings]);

  const setChannel = (category: NotificationCategory, channel: NotificationChannel, patch: Partial<{ enabled: boolean; mode: DeliveryMode }>) => {
    setPrefs((p) => {
      if (!p) return p;
      return { ...p, [category]: { ...p[category], [channel]: { ...p[category][channel], ...patch } } };
    });
    setDirty(true);
  };

  const setSetting = <K extends keyof DeliverySettings>(key: K, value: DeliverySettings[K]) => {
    setSettings((s) => (s ? { ...s, [key]: value } : s));
    setDirty(true);
  };

  const setLimit = (key: 'maxPerHour' | 'maxPerDay', raw: string) => {
    if (raw.trim() === '') return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    const bounds = DELIVERY_LIMITS[key];
    setSetting(key, Math.min(bounds.max, Math.max(bounds.min, Math.trunc(parsed))));
  };

  const save = async () => {
    if (!prefs || !settings || saving) return;
    setSaving(true);
    const res = await requestJson<{ preferences: NotificationPreferences; settings: DeliverySettings }>('/api/notifications/preferences', {
      method: 'PATCH',
      body: JSON.stringify({ preferences: prefs, settings }),
    });
    setSaving(false);
    if (!res.ok || !res.data) {
      toast.error(res.error ?? 'Не удалось сохранить настройки уведомлений');
      return;
    }
    setPrefs(res.data.preferences ?? prefs);
    setSettings(res.data.settings ?? settings);
    setDirty(false);
    toast.success('Настройки уведомлений сохранены');
  };

  const enableBrowserPush = async () => {
    if (pushBusy) return;
    setPushMsg(null);
    if (pushSupport() !== 'supported') {
      setPushMsg('Web Push недоступен в этом браузере (нужны HTTPS и поддержка Push API).');
      return;
    }
    setPushBusy(true);
    try {
      const perm = await requestPushPermission();
      setPermission(perm);
      if (perm !== 'granted') {
        setPushMsg(
          perm === 'denied'
            ? 'Уведомления запрещены в настройках браузера. Разрешите их для этого сайта и попробуйте снова.'
            : 'Без разрешения на уведомления подписка невозможна.',
        );
        return;
      }
      const keyRes = await requestJson<{ publicKey?: string }>('/api/push/vapid');
      const publicKey = keyRes.ok && keyRes.data?.publicKey ? keyRes.data.publicKey : '';
      if (!publicKey) {
        setPushMsg('Сервер не вернул публичный VAPID-ключ. Попробуйте позже.');
        return;
      }
      const payload = await subscribeBrowserToPush(publicKey, defaultDeviceLabel());
      setBrowserSub(payload);
      const reg = await requestJson<{ subscriptionId?: string | null }>('/api/notifications/push/subscriptions', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!reg.ok) {
        setPushMsg(reg.error ?? 'Не удалось сохранить подписку');
        return;
      }
      if (settings && !settings.pushEnabled) setSetting('pushEnabled', true);
      setPushMsg('Устройство подключено. Включите Web Push для нужных категорий и нажмите «Сохранить настройки уведомлений».');
      toast.success('Push-подписка сохранена');
      await refreshSubs();
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'vapid_unavailable') setPushMsg('Сервер не вернул публичный VAPID-ключ. Попробуйте позже.');
      else setPushMsg('Не удалось подписаться на push. Проверьте поддержку браузера и разрешение на уведомления.');
    } finally {
      setPushBusy(false);
    }
  };

  const disableBrowserPush = async () => {
    if (pushBusy) return;
    setPushBusy(true);
    setPushMsg(null);
    try {
      const endpoint = (await unsubscribeBrowserPush()) ?? browserSub?.endpoint ?? null;
      setBrowserSub(null);
      if (endpoint) {
        await requestJson<{ removed?: number }>('/api/notifications/push/subscriptions', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint }),
        });
      }
      await refreshSubs();
      toast.success('Push на этом устройстве отключён');
    } finally {
      setPushBusy(false);
    }
  };

  const removeDevice = async (id: string) => {
    setBusySub((b) => ({ ...b, [id]: true }));
    const res = await requestJson<{ removed?: number }>(`/api/notifications/push/subscriptions?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    setBusySub((b) => {
      const next = { ...b };
      delete next[id];
      return next;
    });
    if (!res.ok) {
      toast.error(res.error ?? 'Не удалось удалить устройство');
      return;
    }
    setSubs((list) => list.filter((s) => s.id !== id));
    toast.success('Устройство удалено');
  };

  if (loading) {
    return (
      <div className="np-settings">
        <p className="ds-muted" role="status">
          Загружаем настройки уведомлений…
        </p>
      </div>
    );
  }

  if (!prefs || !settings) {
    return (
      <div className="np-settings">
        <p className="up-error" role="alert">
          {error ?? 'Не удалось загрузить настройки уведомлений'}
        </p>
        <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => void loadSettings()}>
          Повторить
        </button>
      </div>
    );
  }

  const supportNote =
    support === 'unsupported'
      ? 'Этот браузер не поддерживает Web Push.'
      : support === 'insecure'
        ? 'Web Push работает только на HTTPS-страницах.'
        : permission === 'denied'
          ? 'Уведомления запрещены в настройках браузера для этого сайта.'
          : permission === 'granted'
            ? 'Разрешение на уведомления выдано.'
            : 'Разрешение на уведомления ещё не запрашивалось — запросим только после нажатия кнопки.';

  return (
    <div className="np-settings">
      {error ? (
        <p className="up-error" role="alert">
          {error}
        </p>
      ) : null}

      <h3 className="np-subtitle">Категории и каналы</h3>
      <p className="settings__note">
        Выберите, какие события и куда доставлять. «Сразу» — мгновенное уведомление, «В дайджест» — накопление к выбранному времени
        дайджеста. Push и email дополнительно управляются переключателями ниже.
      </p>

      <div className="np-master">
        <Switch
          id="np-master-push"
          label="Доставка Web Push на подключённые устройства"
          checked={settings.pushEnabled}
          onChange={(v) => setSetting('pushEnabled', v)}
        />
        <Switch
          id="np-master-email"
          label="Email-доставка (письма пойдут только после подключения почтового провайдера на сервере)"
          checked={settings.emailEnabled}
          onChange={(v) => setSetting('emailEnabled', v)}
        />
      </div>

      <div className="np-table-wrap">
        <table className="np-table">
          <caption className="sr-only">Категории уведомлений и каналы доставки</caption>
          <thead>
            <tr>
              <th scope="col">Категория</th>
              {NOTIFICATION_CHANNELS.map((channel) => (
                <th key={channel} scope="col">
                  {CHANNEL_LABEL[channel]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {NOTIFICATION_CATEGORIES.map((cat) => (
              <tr key={cat.id}>
                <th scope="row">
                  <span className="np-table__cat">{cat.label}</span>
                  <span className="np-table__desc">{cat.description}</span>
                </th>
                {NOTIFICATION_CHANNELS.map((channel) => {
                  const pref = prefs[cat.id][channel];
                  return (
                    <td key={channel}>
                      <label className="np-cell-check">
                        <input
                          type="checkbox"
                          checked={pref.enabled}
                          onChange={(e) => setChannel(cat.id, channel, { enabled: e.target.checked })}
                          aria-label={`${cat.label}: ${CHANNEL_SHORT[channel]}`}
                        />
                        <span>{pref.enabled ? 'Вкл.' : 'Выкл.'}</span>
                      </label>
                      <select
                        className="up-select np-cell-mode"
                        value={pref.mode}
                        disabled={!pref.enabled}
                        onChange={(e) => setChannel(cat.id, channel, { mode: e.target.value === 'digest' ? 'digest' : 'instant' })}
                        aria-label={`Режим доставки: ${cat.label}, ${CHANNEL_SHORT[channel]}`}
                      >
                        <option value="instant">Сразу</option>
                        <option value="digest">В дайджест</option>
                      </select>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3 className="np-subtitle">Тихие часы, дайджест и лимиты</h3>
      <div className="np-grid">
        <Switch id="np-digest-enabled" label="Дайджест уведомлений" checked={settings.digestEnabled} onChange={(v) => setSetting('digestEnabled', v)} />
        <label className="ds-field">
          <span className="ds-field__label">Время дайджеста</span>
          <input
            type="time"
            className="ds-input"
            value={settings.digestTime}
            onChange={(e) => setSetting('digestTime', e.target.value || settings.digestTime)}
            disabled={!settings.digestEnabled}
          />
        </label>
        <Switch id="np-quiet-enabled" label="Тихие часы" checked={settings.quietEnabled} onChange={(v) => setSetting('quietEnabled', v)} />
        <label className="ds-field">
          <span className="ds-field__label">Тихие часы: с</span>
          <input
            type="time"
            className="ds-input"
            value={settings.quietStart}
            onChange={(e) => setSetting('quietStart', e.target.value || settings.quietStart)}
            disabled={!settings.quietEnabled}
          />
        </label>
        <label className="ds-field">
          <span className="ds-field__label">Тихие часы: до</span>
          <input
            type="time"
            className="ds-input"
            value={settings.quietEnd}
            onChange={(e) => setSetting('quietEnd', e.target.value || settings.quietEnd)}
            disabled={!settings.quietEnabled}
          />
        </label>
        <label className="ds-field">
          <span className="ds-field__label">Часовой пояс</span>
          <select className="ds-input" value={settings.timezone} onChange={(e) => setSetting('timezone', e.target.value)}>
            {timezoneOptions.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
        </label>
        <label className="ds-field">
          <span className="ds-field__label">Лимит в час ({DELIVERY_LIMITS.maxPerHour.min}–{DELIVERY_LIMITS.maxPerHour.max})</span>
          <input
            type="number"
            className="ds-input"
            min={DELIVERY_LIMITS.maxPerHour.min}
            max={DELIVERY_LIMITS.maxPerHour.max}
            value={settings.maxPerHour}
            onChange={(e) => setLimit('maxPerHour', e.target.value)}
          />
        </label>
        <label className="ds-field">
          <span className="ds-field__label">Лимит в сутки ({DELIVERY_LIMITS.maxPerDay.min}–{DELIVERY_LIMITS.maxPerDay.max})</span>
          <input
            type="number"
            className="ds-input"
            min={DELIVERY_LIMITS.maxPerDay.min}
            max={DELIVERY_LIMITS.maxPerDay.max}
            value={settings.maxPerDay}
            onChange={(e) => setLimit('maxPerDay', e.target.value)}
          />
        </label>
      </div>
      <p className="settings__note">
        Тихие часы и время дайджеста считаются по указанному часовому поясу с учётом перехода на летнее/зимнее время. Срочные
        уведомления (например, безопасность аккаунта) тихие часы игнорируют.
      </p>

      <div className="settings__actions">
        <button type="button" className="ds-btn ds-btn--primary" onClick={() => void save()} disabled={saving || !dirty}>
          {saving && <span className="ds-spinner" aria-hidden="true" />}
          Сохранить настройки уведомлений
        </button>
      </div>

      <h3 className="np-subtitle">Устройства для Web Push</h3>
      <p className="settings__note">{supportNote}</p>
      {pushMsg ? (
        <p className="np-note" role="status">
          {pushMsg}
        </p>
      ) : null}
      <div className="np-push-actions">
        {browserSub ? (
          <button type="button" className="ds-btn ds-btn--ghost ds-btn--sm" onClick={() => void disableBrowserPush()} disabled={pushBusy}>
            {pushBusy ? 'Отключаем…' : 'Отключить push на этом устройстве'}
          </button>
        ) : (
          <button
            type="button"
            className="ds-btn ds-btn--primary ds-btn--sm"
            onClick={() => void enableBrowserPush()}
            disabled={pushBusy || support !== 'supported' || permission === 'denied'}
          >
            {pushBusy ? 'Подключаем…' : 'Включить push на этом устройстве'}
          </button>
        )}
        <span className="ds-muted">
          Подключено устройств: {subs.length} из {subLimit}
        </span>
      </div>

      {subs.length === 0 ? (
        <p className="ds-muted">Пока нет подключённых устройств. Push приходит только на устройства с действующей подпиской.</p>
      ) : (
        <ul className="up-list np-devices">
          {subs.map((sub) => {
            const isBusy = Boolean(busySub[sub.id]);
            return (
              <li key={sub.id} className="up-item">
                <div className="up-item__main up-item__main--column">
                  <span className="up-item__title">{sub.deviceLabel || 'Устройство без названия'}</span>
                  <span className="up-item__meta">
                    Добавлено: {formatWhen(sub.createdAt)}
                    {sub.lastSuccessAt ? ` · последняя доставка: ${formatWhen(sub.lastSuccessAt)}` : ''}
                  </span>
                  <span className="np-device-badges">
                    {sub.expired ? (
                      <span className="up-badge up-badge--private">Истекла</span>
                    ) : sub.disabled ? (
                      <span className="up-badge up-badge--private">Отключена</span>
                    ) : (
                      <span className="up-badge up-badge--public">Активна</span>
                    )}
                  </span>
                </div>
                <div className="up-item__actions">
                  <button
                    type="button"
                    className="ds-btn ds-btn--ghost ds-btn--sm"
                    onClick={() => void removeDevice(sub.id)}
                    disabled={isBusy}
                    aria-label={`Удалить устройство ${sub.deviceLabel || ''}`}
                  >
                    {isBusy ? 'Удаляем…' : 'Удалить'}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="settings__note">
        <Link href="/notifications">Открыть центр уведомлений</Link>
      </p>
    </div>
  );
}
