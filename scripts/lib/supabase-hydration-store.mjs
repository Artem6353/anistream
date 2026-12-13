import { setTimeout as sleepTimer } from 'node:timers/promises';

export const STAGING_PROJECT_REF = 'lbuqkcwlvqfyfzwgokdu';
export const HYDRATION_PROVIDERS = Object.freeze(['kodik', 'cvh', 'aniboom']);

function getConfig(env = process.env) {
  const rawUrl = String(env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || '').trim();
  const serviceKey = String(env.SUPABASE_SERVICE_KEY || '').trim();
  if (!rawUrl || !serviceKey) throw new Error('Hydration persistence requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_KEY.');
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('Supabase URL is invalid.'); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== STAGING_PROJECT_REF + '.supabase.co') {
    throw new Error('Refusing to run hydration against a non-staging Supabase project. Expected project ref ' + STAGING_PROJECT_REF + '.');
  }
  return { url: parsed.origin, key: serviceKey };
}
async function request(path, options = {}) {
  const cfg = getConfig();
  const response = await fetch(cfg.url + '/rest/v1/' + path, {
    ...options,
    headers: {
      apikey: cfg.key,
      Authorization: 'Bearer ' + cfg.key,
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    signal: options.signal || AbortSignal.timeout(30_000),
  });
  const bodyText = await response.text();
  if (!response.ok) {
    const safeText = bodyText.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]').slice(0, 400);
    throw new Error('Supabase HTTP ' + response.status + ' for ' + path.split('?')[0] + ': ' + safeText);
  }
  if (!bodyText) return null;
  try { return JSON.parse(bodyText); }
  catch { throw new Error('Supabase returned invalid JSON for ' + path.split('?')[0] + '.'); }
}
export function assertStagingSupabase() {
  return getConfig();
}
export async function checkHydrationSchema() {
  assertStagingSupabase();
  await request('provider_hydration_state?select=slug&limit=1');
  await request('provider_hydration_runs?select=run_key&limit=1');
  return { projectRef: STAGING_PROJECT_REF, tables: ['provider_hydration_state', 'provider_hydration_runs'] };
}
export async function loadActiveProviderState(now = new Date()) {
  const active = new Map();
  const query = new URLSearchParams({
    scope: 'eq.anime_episode',
    retry_after: 'gt.' + now.toISOString(),
    select: 'slug,episode,provider_id,status,retry_after,checked_at,source_count,last_error',
    order: 'slug.asc,episode.asc,provider_id.asc',
  });
  const pageSize = 1000;
  let offset = 0;
  for (;;) {
    const rows = await request('provider_hydration_state?' + query.toString(), {
      headers: { Range: offset + '-' + (offset + pageSize - 1), 'Range-Unit': 'items' },
      signal: AbortSignal.timeout(60_000),
    });
    if (!Array.isArray(rows)) throw new Error('provider_hydration_state returned a non-array response.');
    for (const row of rows) {
      const slug = String(row.slug || '');
      const episode = Number(row.episode);
      const providerId = String(row.provider_id || '');
      const retryAt = Date.parse(row.retry_after || '');
      if (!slug || !Number.isInteger(episode) || episode < 1 || !HYDRATION_PROVIDERS.includes(providerId) || !Number.isFinite(retryAt)) continue;
      const key = slug + ':' + episode;
      let byProvider = active.get(key);
      if (!byProvider) { byProvider = new Map(); active.set(key, byProvider); }
      byProvider.set(providerId, {
        status: String(row.status || 'error'),
        retryAfter: retryAt,
        checkedAt: Date.parse(row.checked_at || '') || 0,
        sourceCount: Math.max(0, Number(row.source_count) || 0),
        lastError: row.last_error ? String(row.last_error) : null,
      });
    }
    offset += rows.length;
    if (rows.length < pageSize) break;
  }
  return active;
}
function normalizeStateRow(row) {
  const slug = String(row.slug || '').trim();
  const episode = Number(row.episode);
  const providerId = String(row.provider_id || '');
  const statuses = ['success', 'no_match', 'disabled', 'unavailable', 'rate_limited', 'timeout', 'error', 'skipped'];
  if (!slug || !Number.isInteger(episode) || episode < 1) throw new Error('Invalid provider hydration state key.');
  if (!HYDRATION_PROVIDERS.includes(providerId)) throw new Error('Invalid provider hydration id: ' + providerId);
  if (!statuses.includes(row.status)) throw new Error('Invalid provider hydration status: ' + row.status);
  const checkedAt = row.checked_at ? new Date(row.checked_at).toISOString() : new Date().toISOString();
  return {
    scope: 'anime_episode',
    slug,
    anime_id: Number.isInteger(Number(row.anime_id)) && Number(row.anime_id) > 0 ? Number(row.anime_id) : null,
    episode,
    provider_id: providerId,
    status: row.status,
    source_count: Math.max(0, Math.floor(Number(row.source_count) || 0)),
    checked_at: checkedAt,
    retry_after: row.retry_after ? new Date(row.retry_after).toISOString() : null,
    last_error: row.last_error ? String(row.last_error).slice(0, 300) : null,
    last_run_key: row.run_key ? String(row.run_key).slice(0, 120) : null,
    updated_at: checkedAt,
  };
}
export async function upsertProviderStates(rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const normalized = rows.map(normalizeStateRow);
  for (let offset = 0; offset < normalized.length; offset += 100) {
    const batch = normalized.slice(offset, offset + 100);
    let lastError;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await request('provider_hydration_state?on_conflict=scope,slug,episode,provider_id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(60_000),
        });
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 3) await sleepTimer(Math.min(8000, 500 * (2 ** attempt)));
      }
    }
    if (lastError) throw lastError;
  }
  return normalized.length;
}
export async function upsertHydrationRun(row) {
  await request('provider_hydration_runs?on_conflict=run_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(row),
  });
}
