/* Hydrator v5: fills all catalog episodes without a direct provider result.
 *
 * HYDRATE_MODE=gaps (default): query every episode not backed by a direct result in cache.
 * "synth" and "guess" availability states are gaps, not completed episodes.
 * HYDRATE_MODE=live: refresh every eligible episode, bypassing cache and URL synthesis.
 *
 * Safe controls:
 *   --dry-run                  inventory and save .cache/hydrate-plan.json; no provider resolves
 *   --reset-state              забыть resume-состояние (повторить все ранее неудачные серии)
 *   LIMIT=25                   only the 25 most popular eligible titles
 *   MAX_EPISODES=200           cap a run to a fixed number of episodes
 *   SKIP_UPCOMING=1             skip not-yet-aired titles (default)
 *   SKIP_NO_SHIKIMORI=1         optionally skip titles without a Shikimori ID
 *   SKIP_EPISODES_GREATER_THAN=500  пропустить длинные онгоинги (sazae-san, one-piece) в этом прогоне
 *   HYDRATE_CONCURRENCY=10      параллельных резолвов (1..32; было 1)
 *   HYDRATE_DELAY_MS=0          пауза между задачами (по умолчанию 0 — троттлит сам bridge)
 *   HYDRATE_RETRY_MINUTES=360   сколько не повторять серию, по которой источник не нашёлся
 *
 * Resume: прогресс пишется в .cache/hydrate-state.json. Прерванный прогон (Ctrl+C)
 * продолжается с того же места: уже залитые серии отсекает кэш, недавние «пустые» —
 * состояние (см. HYDRATE_RETRY_MINUTES).
 *
 * Requires a running Next.js server and configured live bridge(s).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  markTask,
  parseState,
  pruneState,
  selectTitles,
  shouldSkipTask,
  taskKey,
} from './lib/hydrate-plan.mjs';
import { aggregateProviderReports, persistenceStatus, redact, reportsFromResponse } from './lib/hydrate-report.mjs';

const BASE = (process.env.BASE ?? 'http://localhost:3000').replace(/\/$/, '');
/* Аудит (P2-9): `?live=1` (обход кэша) требует админ-cookie или сервисного
   BACKFILL_TOKEN — передаём его заголовком (не светится в логах прокси/URL).
   Значение берём через configValue(): plain node не читает .env.local сам,
   а именно там лежит токен (см. локальный .env.local / env на хостинге). */
const BACKFILL_TOKEN = () => configValue('BACKFILL_TOKEN') ?? '';
const MODE = process.env.HYDRATE_MODE ?? 'gaps';
const numberEnv = (name, fallback) => {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) ? value : fallback;
};
const CONCURRENCY = Math.max(1, Math.min(32, Math.floor(numberEnv('HYDRATE_CONCURRENCY', numberEnv('CONCURRENCY', 1)))));
const INVENTORY_CONCURRENCY = Math.max(1, Math.min(8, Math.floor(numberEnv('HYDRATE_INVENTORY_CONCURRENCY', 1))));
const INVENTORY_DELAY_MS = Math.max(0, numberEnv('HYDRATE_INVENTORY_DELAY_MS', 0));
const ALLOW_PARTIAL_INVENTORY = process.env.HYDRATE_ALLOW_INVENTORY_ERRORS === '1';
const INVENTORY_SOURCE = (process.env.HYDRATE_INVENTORY_SOURCE ?? 'auto').toLowerCase();
const TIMEOUT_MS = Math.max(3000, numberEnv('HYDRATE_TIMEOUT_MS', 30000));
/* 1800 мс по умолчанию были страховкой от rate-limit, но throttle уже живёт в самом
   bridge (BRIDGE_UPSTREAM_CONC + single-flight + негативный кэш), а лишняя пауза на
   каждой из 128k серий стоила ~64 часов чистого ожидания. */
const DELAY_MS = Math.max(0, numberEnv('HYDRATE_DELAY_MS', 0));
const SETTLE_MS = Math.max(0, numberEnv('HYDRATE_SETTLE_MS', 6000));
const SKIP_UPCOMING = (process.env.SKIP_UPCOMING ?? '1') !== '0';
const SKIP_NO_SHIKIMORI = (process.env.SKIP_NO_SHIKIMORI ?? '0') !== '0';
const SKIP_EPISODES_GREATER_THAN = Math.max(0, Math.floor(numberEnv('SKIP_EPISODES_GREATER_THAN', 0)));
const RETRY_MINUTES = Math.max(0, numberEnv('HYDRATE_RETRY_MINUTES', 360));
/* Приоритет свежих серий: онгоинги выше backlog, внутри тайтла — последние серии. */
const ONGOING_FIRST = (process.env.HYDRATE_ONGOING_FIRST ?? '1') !== '0';
const NEWEST_FIRST = (process.env.HYDRATE_NEWEST_FIRST ?? '1') !== '0';
/* Мягкий дедлайн: воркер сам останавливается и сохраняет состояние до того,
   как GitHub Actions убьёт job по timeout-minutes. 0 — без ограничения. */
const MAX_RUN_MINUTES = Math.max(0, numberEnv('HYDRATE_MAX_MINUTES', 0));
const MAX_RUN_MS = MAX_RUN_MINUTES * 60_000;
/* Точечный прогон для проверки/ручного добора: один тайтл и/или одна серия. */
const SLUG_FILTER = (process.env.HYDRATE_SLUG ?? '').trim();
const EPISODE_FILTER = Math.max(0, Math.floor(numberEnv('HYDRATE_EPISODE', 0)));
const LIMIT = Math.max(0, Math.floor(numberEnv('LIMIT', 0)));
const MAX_EPISODES = Math.max(0, Math.floor(numberEnv('MAX_EPISODES', 0)));
const DRY_RUN = process.argv.includes('--dry-run') || process.env.DRY_RUN === '1';
const RESET_STATE = process.argv.includes('--reset-state');
const STATE_FILE = process.env.HYDRATE_STATE_FILE || '.cache/hydrate-state.json';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resume-состояние: читаем терпимо к отсутствию/битому файлу. */
function readStateFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Запись состояния — атомарная (tmp+rename), чтобы Ctrl+C не оставил половину JSON. */
function saveStateFile(file, value) {
  try {
    mkdirSync('.cache', { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, file);
  } catch {
    /* состояние — подсказка для resume, не источник правды (истина — кэш) */
  }
}
function readEnvFile(file) {
  if (!existsSync(file)) return {};
  const values = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    values[match[1]] = value;
  }
  return values;
}

const localEnv = { ...readEnvFile('.env'), ...readEnvFile('.env.local') };
const configValue = (key) => process.env[key] ?? localEnv[key];
const cacheFile = configValue('KODIK_CACHE_FILE') || '.cache/providers-resolve-cache.json';
const cacheEnabledValue = configValue('PROVIDER_CACHE_ENABLED');
const localCacheEnabled = cacheEnabledValue === undefined
  ? true
  : ['1', 'true', 'yes', 'on'].includes(String(cacheEnabledValue).toLowerCase());
const kvConfigured = Boolean(
  configValue('UPSTASH_REDIS_REST_URL') && configValue('UPSTASH_REDIS_REST_TOKEN'),
);
const configuredTtl = Number(configValue('KODIK_CACHE_TTL_MS') ?? 86_400_000);
const cacheDefaultTtlMs = Number.isFinite(configuredTtl) && configuredTtl > 0
  ? configuredTtl
  : 86_400_000;

function isDirectSource(source) {
  return source &&
    typeof source === 'object' &&
    source.providerId !== 'demo' &&
    !source.guessed &&
    !source.synthesized &&
    !/:s\d+$/.test(String(source.id ?? ''));
}

/** Supabase: основной источник правды после feat/db-cache (JSON-файл убран из git). */
const SUPA_URL = (configValue('NEXT_PUBLIC_SUPABASE_URL') ?? '').replace(/\/$/, '');
const SUPA_KEY = configValue('SUPABASE_SERVICE_KEY') || configValue('NEXT_PUBLIC_SUPABASE_ANON_KEY') || '';
const dbInventoryAvailable = () => Boolean(SUPA_URL && SUPA_KEY);

/**
 * Инвентарь покрытия из Supabase (episode_source_urls).
 *
 * Раньше читали `.cache/providers-resolve-cache.json`: 93 МБ при лимите GitHub 100 МБ,
 * парсинг на каждый запуск и никакой возможности параллельной записи. Теперь —
 * одна пагинированная выборка пар (anime_id, episode) страницами по 1000 строк.
 */
async function readDbCacheInventory(titles) {
  const slugByAnimeId = new Map();
  for (const title of titles) if (title?.anilistId) slugByAnimeId.set(Number(title.anilistId), title.slug);
  const bySlug = new Map(titles.map((title) => [title.slug, {}]));
  const PAGE = 1000;
  let directEpisodeCount = 0;
  let offset = 0;
  for (;;) {
    const res = await fetch(
      SUPA_URL + '/rest/v1/episode_source_urls?status=eq.ok&select=anime_id,episode' +
        '&order=anime_id.asc,episode.asc',
      {
        headers: {
          apikey: SUPA_KEY,
          Authorization: 'Bearer ' + SUPA_KEY,
          Range: offset + '-' + (offset + PAGE - 1),
          'Range-Unit': 'items',
        },
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!res.ok) throw new Error('episode_source_urls HTTP ' + res.status);
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) break;
    for (const row of rows) {
      const slug = slugByAnimeId.get(Number(row?.anime_id));
      const episode = Number(row?.episode);
      if (!slug || !Number.isInteger(episode) || episode < 1) continue;
      const bucket = bySlug.get(slug);
      if (!bucket) continue;
      if (bucket[episode] !== 'cache') {
        bucket[episode] = 'cache';
        directEpisodeCount++;
      }
    }
    offset += rows.length;
    if (rows.length < PAGE) break;
  }
  return { bySlug, directEpisodeCount };
}

/**
 * Проверяет, что найденные ссылки реально дошли до Supabase. Раньше hydrate
 * считал resolved по ответу API и не замечал, что cacheSet упал/не сохранил:
 * «нашли 65» выглядело как успех, хотя в БД могло не быть ничего.
 */
async function verifyPersistence(foundTasks) {
  if (!foundTasks.length) {
    return persistenceStatus({ available: dbInventoryAvailable(), found: 0, saved: 0, checked: 0 });
  }
  if (!dbInventoryAvailable()) {
    return persistenceStatus({ available: false, found: foundTasks.length, saved: 0, checked: 0 });
  }
  const byAnime = new Map();
  for (const task of foundTasks) {
    const episodes = byAnime.get(task.animeId) ?? new Set();
    episodes.add(task.episode);
    byAnime.set(task.animeId, episodes);
  }
  const urlSaved = new Set();
  const foundProviders = new Map();
  for (const task of foundTasks) {
    const key = Number(task.animeId) + ':' + Number(task.episode);
    const set = foundProviders.get(key) ?? new Set();
    for (const provider of task.providers ?? []) set.add(String(provider));
    foundProviders.set(key, set);
  }
  try {
    /* Один тайтл за запрос и не больше 200 серий: длинные онгоинги иначе
       раздувают URL PostgREST за пределы, и проверка ложно падает. */
    for (const [animeId, episodes] of byAnime) {
      const list = [...episodes];
      for (let i = 0; i < list.length; i += 200) {
        const episodeFilter = 'in.(' + list.slice(i, i + 200).join(',') + ')';
        const headers = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY };
        const urlsRes = await fetch(
          SUPA_URL + '/rest/v1/episode_source_urls?status=eq.ok&anime_id=eq.' + animeId +
            '&episode=' + episodeFilter + '&select=anime_id,episode,provider',
          { headers, signal: AbortSignal.timeout(60_000) },
        );
        if (!urlsRes.ok) throw new Error('episode_source_urls HTTP ' + urlsRes.status);
        const urlRows = await urlsRes.json();
        for (const row of Array.isArray(urlRows) ? urlRows : []) {
          if (Number(row?.anime_id) !== Number(animeId)) continue;
          const key = Number(row.anime_id) + ':' + Number(row.episode);
          if (foundProviders.get(key)?.has(String(row.provider))) urlSaved.add(key);
        }
      }
    }
    let saved = 0;
    let inserted = 0;
    let alreadyExists = 0;
    for (const task of foundTasks) {
      /* Только конкретная серия в episode_source_urls доказывает сохранение.
         Шапка episode_sources по тайтлу могла существовать от другой серии. */
      if (!urlSaved.has(Number(task.animeId) + ':' + Number(task.episode))) continue;
      saved++;
      if (task.preexisting) alreadyExists++;
      else inserted++;
    }
    return {
      ...persistenceStatus({ available: true, found: foundTasks.length, saved, checked: foundTasks.length }),
      inserted,
      alreadyExists,
      savedKeys: [...urlSaved],
    };
  } catch (error) {
    return persistenceStatus({ available: true, found: foundTasks.length, saved: 0, checked: 0, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Легаси-инвентарь из JSON-файла (self-hosted без Supabase). Файл больше не в git. */
function readLocalCacheInventory(titles) {
  const store = JSON.parse(readFileSync(cacheFile, 'utf8'));
  if (!store || typeof store !== 'object' || Array.isArray(store)) {
    throw new Error('Unexpected provider cache format');
  }
  const now = Date.now();
  const bySlug = new Map(titles.map((title) => [title.slug, {}]));
  let directEpisodeCount = 0;
  for (const [key, entry] of Object.entries(store)) {
    const match = /^ep:([^:]+):(\d+)$/.exec(key);
    if (!match || !entry || typeof entry !== 'object') continue;
    const episodes = bySlug.get(match[1]);
    if (!episodes) continue;
    const at = Number(entry.at);
    const ttlMs = Number(entry.ttlMs ?? cacheDefaultTtlMs);
    if (!Number.isFinite(at) || !Number.isFinite(ttlMs) || now - at > ttlMs) continue;
    const sources = Array.isArray(entry.sources?.sources) ? entry.sources.sources : [];
    if (!sources.some(isDirectSource)) continue;
    episodes[Number(match[2])] = 'cache';
    directEpisodeCount++;
  }
  return { bySlug, directEpisodeCount };
}


if (!['gaps', 'live'].includes(MODE)) {
  console.error('HYDRATE_MODE must be "gaps" or "live".');
  process.exit(1);
}
if (!['auto', 'api', 'db', 'file'].includes(INVENTORY_SOURCE)) {
  console.error('HYDRATE_INVENTORY_SOURCE must be "auto", "api", "db", or "file".');
  process.exit(1);
}

function retryDelayMs(response, attempt) {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(300_000, seconds * 1000);
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.min(300_000, Math.max(0, date - Date.now()));
  }
  // 429 gets a slower exponential backoff; 5xx/network failures use a shorter one.
  const base = response.status === 429 ? 1000 : 400;
  const max = response.status === 429 ? 30_000 : 8000;
  return Math.min(max, base * (2 ** attempt)) + Math.floor(Math.random() * 250);
}

async function fetchJson(url, timeoutMs, extraHeaders, options = {}) {
  const { tolerateNonJson = false } = options;
  let lastError = 'unknown error';
  let lastStatus = 0;
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let delayMs = Math.min(8000, 400 * (2 ** attempt));
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        ...(extraHeaders ? { headers: extraHeaders } : {}),
      });
      lastStatus = response.status;
      if (response.ok) {
        try {
          return { ok: true, status: response.status, body: await response.json(), error: null };
        } catch (error) {
          /* Readiness-проверка не должна зависеть от разбора тела: `next start`
             отдаёт часть JSON-маршрутов предсжатым статическим телом, и
             `response.json()` падает на gzip-байтах («Unexpected token ''»).
             Инцидент 2026-11-17: из-за этого hydrate падал на шаге «Hydrate
             episodes» при полностью живом приложении. Для реальных запросов к
             API терпимость к не-JSON НЕ включаем. */
          if (tolerateNonJson) {
            return { ok: true, status: response.status, body: null, error: 'non-JSON body (readiness ok)' };
          }
          lastError = 'invalid JSON: ' + String(error);
        }
      } else {
        lastError = 'HTTP ' + response.status;
        if (response.status !== 429 && response.status < 500) {
          return { ok: false, status: response.status, body: null, error: lastError };
        }
        delayMs = retryDelayMs(response, attempt);
      }
    } catch (error) {
      lastError = String(error);
    }
    if (attempt < maxAttempts - 1) await sleep(delayMs);
  }
  return { ok: false, status: lastStatus, body: null, error: lastError };
}

/* Готовность приложения: сначала дешёвый динамический /api/ping (его нет в старых
   деплоях — тогда откатываемся на /api/health). Раньше здесь был /api/schedule:
   маршрут кэшируемый, `next start` отдавал предсжатое тело, и парсинг JSON падал
   при живом приложении — hydrate не стартовал вовсе. */
const READINESS_PATHS = ['/api/ping', '/api/health'];
let health = { ok: false, status: 0, body: null, error: 'not attempted' };
/* В dry_run приложение не нужно: план строится по инвентарю, провайдеры не
   вызываются, а workflow намеренно не собирает и не запускает next start.
   Живой сервер требуется только когда инвентарь берётся из API. */
const NEEDS_APP = !DRY_RUN || INVENTORY_SOURCE === 'api';
for (const path of NEEDS_APP ? READINESS_PATHS : []) {
  health = await fetchJson(BASE + path, 5000, undefined, { tolerateNonJson: true });
  if (health.ok) {
    if (health.error) console.warn('readiness: ' + health.error);
    break;
  }
  if (health.status !== 404) break;
}
if (NEEDS_APP && !health.ok) {
  console.error('Next.js is not responding at ' + BASE + ': ' + health.error);
  console.error('Start npm run dev (or npm run start) and retry. No provider calls were made.');
  process.exit(1);
}

mkdirSync('.cache', { recursive: true });
const allTitles = JSON.parse(readFileSync('lib/data/titles.json', 'utf8'));
const animeIdBySlug = new Map();
for (const title of allTitles) if (title?.slug && title?.anilistId) animeIdBySlug.set(String(title.slug), Number(title.anilistId));
/* Фильтры и граница серий — в scripts/lib/hydrate-plan.mjs (покрыто тестами).
   Граница = число ВЫШЕДШИХ серий: у тайтлов с `episodes: null` (в т.ч. one-piece)
   иначе проверялась бы только первая серия. */
const { selected: eligibleTitles, skipped } = selectTitles(allTitles, {
  skipUpcoming: SKIP_UPCOMING,
  skipNoShikimori: SKIP_NO_SHIKIMORI,
  skipEpisodesGreaterThan: SKIP_EPISODES_GREATER_THAN,
  ongoingFirst: ONGOING_FIRST,
});
const scopedTitles = SLUG_FILTER
  ? eligibleTitles.filter((title) => title.slug === SLUG_FILTER)
  : eligibleTitles;
if (SLUG_FILTER && !scopedTitles.length) {
  console.error('HYDRATE_SLUG=' + SLUG_FILTER + ': тайтл не найден среди вышедших серий каталога.');
  process.exit(1);
}
const selectedTitles = LIMIT ? scopedTitles.slice(0, LIMIT) : scopedTitles;
const skippedUpcoming = skipped.upcoming;
const skippedNoShikimori = skipped.noShikimori;

console.log(
  'Mode: ' + MODE +
  ' · server: ' + BASE +
  ' · eligible titles: ' + selectedTitles.length +
  ' · concurrency: ' + CONCURRENCY +
  ' · delay: ' + DELAY_MS + ' ms' +
  ' · inventory requested: ' + INVENTORY_SOURCE +
  ' · inventory concurrency: ' + INVENTORY_CONCURRENCY +
  ' · inventory delay: ' + INVENTORY_DELAY_MS + ' ms' +
  ' · timeout: ' + TIMEOUT_MS + ' ms' +
  ' · upcoming skipped: ' + skippedUpcoming +
  ' · no-Shikimori skipped: ' + skippedNoShikimori +
  ' · giants skipped (>' + SKIP_EPISODES_GREATER_THAN + ' eps): ' + skipped.giants +
  ' · retry-failed after: ' + RETRY_MINUTES + ' min' +
  ' · ongoing first: ' + (ONGOING_FIRST ? 'yes' : 'no') +
  ' · newest first: ' + (NEWEST_FIRST ? 'yes' : 'no') +
  ' · max run: ' + (MAX_RUN_MINUTES ? MAX_RUN_MINUTES + ' min' : 'off') +
  (SLUG_FILTER ? ' · slug: ' + SLUG_FILTER : '') +
  (EPISODE_FILTER ? ' · episode: ' + EPISODE_FILTER : ''),
);

/* Resume-состояние: что уже отработано (ok) и что недавно не нашлось (none/err). */
let state = RESET_STATE ? { version: 1, updatedAt: 0, tasks: {} } : parseState(readStateFile(STATE_FILE));
if (RESET_STATE) console.log('Resume state reset: ' + STATE_FILE);
const RETRY_MS = RETRY_MINUTES * 60_000;

const availability = new Map();
let inventoryErrors = 0;
let inventoryTitlesChecked = 0;
let inventoryEarlyStopped = false;
let actualInventorySource = 'none';

if (MODE === 'gaps') {
  const canUseLocalFile = localCacheEnabled && !kvConfigured && existsSync(cacheFile);
  const useDb = INVENTORY_SOURCE === 'db' ||
    (INVENTORY_SOURCE === 'auto' && dbInventoryAvailable());
  const useLocalFile = !useDb && (INVENTORY_SOURCE === 'file' ||
    (INVENTORY_SOURCE === 'auto' && canUseLocalFile));

  if (useDb && !dbInventoryAvailable()) {
    console.error(
      'HYDRATE_INVENTORY_SOURCE=db требует NEXT_PUBLIC_SUPABASE_URL и SUPABASE_SERVICE_KEY ' +
        '(в env или .env.local): покрытие серий теперь живёт в episode_source_urls.',
    );
    process.exit(1);
  }

  if (useDb) {
    try {
      const inventory = await readDbCacheInventory(allTitles);
      for (const [slug, episodes] of inventory.bySlug) availability.set(slug, episodes);
      inventoryTitlesChecked = selectedTitles.length;
      actualInventorySource = 'db';
      console.log(
        'Inventory loaded from Supabase: ' + inventory.directEpisodeCount +
        ' direct episode entries across ' + selectedTitles.length + ' selected titles.',
      );
    } catch (error) {
      if (INVENTORY_SOURCE === 'db') {
        console.error('Could not read episode_source_urls from Supabase: ' + String(error));
        process.exit(1);
      }
      console.warn('Supabase inventory unavailable; falling back to API: ' + String(error));
    }
  }

  if (useLocalFile && (!localCacheEnabled || kvConfigured || !existsSync(cacheFile))) {
    console.error(
      'HYDRATE_INVENTORY_SOURCE=file requires an enabled local file cache and no configured Upstash KV.',
    );
    process.exit(1);
  }

  if (useLocalFile && actualInventorySource === 'none') {
    console.warn(
      'HYDRATE_INVENTORY_SOURCE=file: JSON-кэш больше не хранится в git (feat/db-cache) — ' +
        'это легаси-путь для self-hosted без Supabase.',
    );
    try {
      const inventory = readLocalCacheInventory(selectedTitles);
      for (const [slug, episodes] of inventory.bySlug) availability.set(slug, episodes);
      inventoryTitlesChecked = selectedTitles.length;
      actualInventorySource = 'file';
      console.log(
        'Inventory loaded from local cache: ' + inventory.directEpisodeCount +
        ' direct episode entries across ' + selectedTitles.length + ' selected titles.',
      );
    } catch (error) {
      if (INVENTORY_SOURCE === 'file') {
        console.error('Could not read local provider cache: ' + String(error));
        process.exit(1);
      }
      console.warn('Local cache inventory unavailable; falling back to API: ' + String(error));
    }
  }

  if (actualInventorySource === 'none') {
    actualInventorySource = 'api';
    let knownGapEpisodes = 0;
    let knownGapTitles = 0;

    const recordResult = (title, result) => {
      inventoryTitlesChecked++;
      if (result?.ok && result.body?.episodes) {
        const known = result.body.episodes;
        availability.set(title.slug, known);
        let titleGaps = 0;
        for (let episode = 1; episode <= title.episodes; episode++) {
          if (known[episode] !== 'cache') {
            knownGapEpisodes++;
            titleGaps++;
          }
        }
        if (titleGaps > 0) knownGapTitles++;
      } else {
        inventoryErrors++;
        availability.set(title.slug, null);
        console.warn(
          '\nInventory failed for ' + title.slug + ': ' + (result?.error ?? 'no episode map'),
        );
      }

      if (inventoryTitlesChecked % 25 === 0 || inventoryTitlesChecked === selectedTitles.length) {
        process.stdout.write(
          '\rInventory: ' + inventoryTitlesChecked + '/' + selectedTitles.length +
          ' titles · known gaps=' + knownGapEpisodes + ' · gap titles=' + knownGapTitles + ' · errors=' + inventoryErrors + '   ',
        );
      }
    };

    if (INVENTORY_CONCURRENCY === 1) {
      for (const title of selectedTitles) {
        let result;
        try {
          result = await fetchJson(
            BASE + '/api/availability/' + encodeURIComponent(title.slug),
            Math.min(TIMEOUT_MS, 15000),
          );
        } catch (error) {
          result = { ok: false, body: null, error: String(error) };
        }
        recordResult(title, result);

        // A capped batch is spread round-robin across titles. Only stop after we
        // know at least MAX_EPISODES distinct titles have gaps, otherwise a handful
        // of long-running series could consume the entire batch.
        if (
          MAX_EPISODES > 0 &&
          inventoryErrors === 0 &&
          knownGapTitles >= Math.min(MAX_EPISODES, selectedTitles.length)
        ) {
          inventoryEarlyStopped = inventoryTitlesChecked < selectedTitles.length;
          break;
        }
        if (INVENTORY_DELAY_MS) await sleep(INVENTORY_DELAY_MS);
      }
    } else {
      // Parallel mode deliberately scans the complete selection so results can be
      // ordered by title priority before MAX_EPISODES is applied.
      const queue = [...selectedTitles];
      const workers = Array.from(
        { length: Math.min(INVENTORY_CONCURRENCY, queue.length || 1) },
        async () => {
          while (queue.length) {
            const title = queue.shift();
            if (!title) break;
            let result;
            try {
              result = await fetchJson(
                BASE + '/api/availability/' + encodeURIComponent(title.slug),
                Math.min(TIMEOUT_MS, 15000),
              );
            } catch (error) {
              result = { ok: false, body: null, error: String(error) };
            }
            recordResult(title, result);
            if (INVENTORY_DELAY_MS) await sleep(INVENTORY_DELAY_MS);
          }
        },
      );
      await Promise.all(workers);
    }

    if (inventoryTitlesChecked) {
      process.stdout.write(
        '\rInventory: ' + inventoryTitlesChecked + '/' + selectedTitles.length +
        ' titles · known gaps=' + knownGapEpisodes + ' · gap titles=' + knownGapTitles + ' · errors=' + inventoryErrors + '   ',
      );
      console.log('');
    }
  }
}

const plan = [];
const resumeSkipped = { resolved: 0, recentFailure: 0 };
for (const title of selectedTitles) {
  const known = availability.get(title.slug);
  const episodes = [];
  const episodeNumbers = EPISODE_FILTER
    ? (EPISODE_FILTER <= title.episodes ? [EPISODE_FILTER] : [])
    : Array.from({ length: title.episodes }, (_, index) => index + 1);
  for (const episode of episodeNumbers) {
    const hasDirectCache = known?.[episode] === 'cache';
    // In gaps mode, any state except a direct cache record is a gap.
    // If inventory failed, attempt all episodes rather than silently omitting the title.
    if (MODE === 'live' || !hasDirectCache) {
      /* Resume: не повторяем то, что уже отработало в прошлых прогонах.
         «ok» отсекает кэш (инвентарь), но если запись истекла по TTL — состояние
         всё равно скажет, что серия уже заливалась; свежие «пустые» не долбим снова. */
      if (MODE === 'gaps') {
        const key = taskKey(title.slug, episode);
        if (shouldSkipTask(state, key, Date.now(), RETRY_MS)) {
          if (state.tasks[key]?.s === 'ok') resumeSkipped.resolved++;
          else resumeSkipped.recentFailure++;
          continue;
        }
      }
      episodes.push(episode);
    }
  }
  if (NEWEST_FIRST) episodes.reverse();
  if (episodes.length) plan.push({ slug: title.slug, episodes, favourites: title.favourites });
}

// When capped, fill one missing episode per title before moving to the next
// missing episode of those titles. This keeps a 500-episode batch broad rather
// than spending almost all of it on a few long-running anime.
const allTasks = [];
if (MAX_EPISODES > 0) {
  const maxGapDepth = Math.max(0, ...plan.map((item) => item.episodes.length));
  for (let depth = 0; depth < maxGapDepth; depth++) {
    for (const item of plan) {
      const episode = item.episodes[depth];
      if (episode !== undefined) {
        allTasks.push({ slug: item.slug, episode, favourites: item.favourites });
      }
    }
  }
} else {
  for (const item of plan) {
    for (const episode of item.episodes) {
      allTasks.push({ slug: item.slug, episode, favourites: item.favourites });
    }
  }
}
const tasks = MAX_EPISODES ? allTasks.slice(0, MAX_EPISODES) : allTasks;
const planSummary = {
  generatedAt: new Date().toISOString(),
  mode: MODE,
  server: BASE,
  catalogTitles: allTitles.length,
  eligibleTitles: selectedTitles.length,
  plannedTitles: new Set(tasks.map((task) => task.slug)).size,
  episodesTotal: tasks.length,
  dryRun: DRY_RUN,
  concurrency: CONCURRENCY,
  skippedUpcoming,
  skippedNoShikimori,
  skippedGiants: skipped.giants,
  skippedUnknownEpisodes: skipped.unknownEpisodes,
  resumeSkippedResolved: resumeSkipped.resolved,
  resumeSkippedRecentFailure: resumeSkipped.recentFailure,
  retryMinutes: RETRY_MINUTES,
  delayMs: DELAY_MS,
  inventoryErrors,
  inventorySource: actualInventorySource,
  inventoryTitlesChecked,
  inventoryEarlyStopped,
  limitTitles: LIMIT || null,
  limitEpisodes: MAX_EPISODES || null,
  ongoingFirst: ONGOING_FIRST,
  newestFirst: NEWEST_FIRST,
  maxRunMinutes: MAX_RUN_MINUTES || null,
  slug: SLUG_FILTER || null,
  episode: EPISODE_FILTER || null,
  taskSelection: MAX_EPISODES ? 'round-robin by title and missing-episode depth' : 'title-priority, then episode order',
  note: 'Only direct non-demo resolver results count as filled; guessed/synthesized URLs are not treated as verified coverage.',
};
writeFileSync('.cache/hydrate-plan.json', JSON.stringify({
  ...planSummary,
  tasks: tasks.map(({ slug, episode }) => ({ slug, episode })),
}, null, 2));

console.log('Planned: ' + planSummary.plannedTitles + ' titles / ' + tasks.length + ' episodes.');
console.log('Plan written to .cache/hydrate-plan.json');
if (inventoryErrors > 0) {
  console.warn(
    'WARNING: inventory failed for ' + inventoryErrors + ' title(s). The plan may overestimate gaps for those titles.',
  );
  if (!DRY_RUN && !ALLOW_PARTIAL_INVENTORY) {
    console.error(
      'ABORT: no provider resolutions were started. Wait for rate limits to clear and retry. ' +
      'Set HYDRATE_ALLOW_INVENTORY_ERRORS=1 only if you intentionally want to continue with incomplete inventory.',
    );
    process.exit(1);
  }
}
if (DRY_RUN) {
  console.log('DRY RUN: provider resolution was not started.');
  console.log('Sample: ' + tasks.slice(0, 12).map((task) => task.slug + ':' + task.episode).join(', '));
  writeFileSync('.cache/hydrate-report.json', JSON.stringify({
    ...planSummary,
    status: 'dry_run',
    usefulWork: false,
    completedEpisodes: 0,
    plannedEpisodes: tasks.length,
    processedEpisodes: 0,
    resolvedEpisodes: 0,
    savedEpisodes: 0,
    persistence: { status: 'skipped', checked: 0, saved: 0 },
    note: 'Dry-run: provider resolution and persistence were not started.',
  }, null, 2));
} else {
  let done = 0;
  let resolved = 0;
  let noSource = 0;
  let requestErrors = 0;
  let sourcesFound = 0;
  let unmappedFound = 0;
  const providerCounts = {};
  const failures = [];
  const queue = [...tasks];
  const startedAt = Date.now();
  const runStartedAt = startedAt;
  let stopping = false;
  let lastStateSave = 0;

  /* Ctrl+C: перестаём брать новые задачи, дожидаемся in-flight, сохраняем состояние.
     Без этого прерванный на 40-й тысяче прогон терял бы всю информацию о «пустых»
     сериях и следующий запуск начинал бы их заново. */
  const onSignal = (signal) => {
    if (stopping) process.exit(130);
    stopping = true;
    console.warn('\n' + signal + ': остановка после текущих запросов (повторное — выйти сразу)…');
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const taskReports = [];
  const foundTasks = [];
  async function resolveTask(task) {
    const url = BASE + '/api/providers/' + encodeURIComponent(task.slug) + '/' + task.episode + '?live=1';
    const backfillToken = BACKFILL_TOKEN();
    const result = await fetchJson(url, TIMEOUT_MS, backfillToken ? { 'x-backfill-token': backfillToken } : undefined);
    const key = taskKey(task.slug, task.episode);
    if (!result.ok || !result.body) {
      requestErrors++;
      markTask(state, key, 'err', Date.now());
      if (failures.length < 1000) failures.push({
        slug: task.slug,
        episode: task.episode,
        kind: 'request-error',
        error: redact(result.error),
      });
      return;
    }

    // ?live=1 disables cache and URL-template synthesis on the server. Only an exact
    // provider/bridge result can count as a filled episode.
    const directSources = (Array.isArray(result.body.sources) ? result.body.sources : [])
      .filter((source) =>
        source &&
        source.providerId !== 'demo' &&
        !source.guessed &&
        !source.synthesized &&
        !/:s\d+$/.test(String(source.id ?? '')),
      );
    const providerReports = reportsFromResponse(result.body);
    taskReports.push({ slug: task.slug, episode: task.episode, reports: providerReports });
    if (directSources.length) {
      resolved++;
      sourcesFound += directSources.length;
      /* Не подтверждаем «ok» до проверки Supabase: источник мог не сохраниться.
         «err» заставит следующий прогон повторить задачу после retry-окна. */
      markTask(state, key, 'err', Date.now());
      const providers = new Set();
      for (const source of directSources) {
        const provider = String(source.providerId ?? 'unknown');
        providers.add(provider);
        providerCounts[provider] = (providerCounts[provider] ?? 0) + 1;
      }
      const animeId = animeIdBySlug.get(String(task.slug));
      if (!animeId) unmappedFound++;
      if (animeId) foundTasks.push({
        slug: task.slug,
        episode: task.episode,
        animeId,
        providers: [...providers],
        preexisting: availability.get(task.slug)?.[task.episode] === 'cache',
      });
    } else {
      noSource++;
      markTask(state, key, 'none', Date.now());
      if (failures.length < 1000) failures.push({
        slug: task.slug,
        episode: task.episode,
        kind: 'no-direct-source',
        providerErrors: Object.fromEntries(Object.entries(result.body.errors ?? {}).map(([id, error]) => [id, redact(error)])),
        providerStatuses: providerReports.map((report) => report.id + ':' + report.status),
      });
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, tasks.length)) }, async () => {
    while (queue.length && !stopping) {
      if (MAX_RUN_MS && Date.now() - runStartedAt >= MAX_RUN_MS) {
        stopping = true;
        console.warn('Hydrate: достигнут мягкий лимит ' + MAX_RUN_MINUTES + ' мин — сохраняем состояние.');
        break;
      }
      const task = queue.shift();
      if (!task) break;
      try {
        await resolveTask(task);
      } catch (error) {
        requestErrors++;
        if (failures.length < 1000) failures.push({
          slug: task.slug,
          episode: task.episode,
          kind: 'request-error',
          error: redact(error),
        });
      }
      done++;
      /* Состояние пишем не на каждую задачу (128k файловых записей), а раз в 5 с
         и на каждом 50-м эпизоде — потери при жёстком kill минимальны. */
      const now = Date.now();
      if (now - lastStateSave > 5000) {
        lastStateSave = now;
        saveStateFile(STATE_FILE, state);
      }
      if (DELAY_MS) await sleep(DELAY_MS);
      if (done % 50 === 0 || done === tasks.length) {
        const elapsed = (Date.now() - startedAt) / 1000;
        const rate = done ? done / elapsed : 0;
        const eta = rate > 0 ? Math.round((tasks.length - done) / rate) : 0;
        process.stdout.write(
          '\r' + done + '/' + tasks.length +
          ' · direct=' + resolved +
          ' · no-source=' + noSource +
          ' · errors=' + requestErrors +
          ' · ' + rate.toFixed(2) + ' eps/s' +
          ' · ETA ~' + eta + ' s   ',
        );
      }
    }
  });
  await Promise.all(workers);
  console.log('');
  saveStateFile(STATE_FILE, pruneState(state, Date.now()));

  if (resolved > 0 && SETTLE_MS) {
    console.log('Waiting ' + SETTLE_MS + ' ms for the server to finish cache writes…');
    await sleep(SETTLE_MS);
  }

  const durationSeconds = Math.round((Date.now() - startedAt) / 1000);
  const providerDiagnostics = aggregateProviderReports(taskReports);
  const providerStatusCounts = providerDiagnostics.statusCounts;
  const providerErrors = ['error', 'timeout', 'rate_limited', 'unavailable'].reduce(
    (sum, status) => sum + Number(providerStatusCounts[status] ?? 0),
    0,
  );
  const persistence = await verifyPersistence(foundTasks);
  const savedKeys = new Set(persistence.savedKeys ?? []);
  const stateNow = Date.now();
  for (const task of foundTasks) {
    const key = taskKey(task.slug, task.episode);
    const saved = savedKeys.has(Number(task.animeId) + ':' + Number(task.episode));
    markTask(state, key, saved ? 'ok' : 'err', stateNow);
  }
  saveStateFile(STATE_FILE, pruneState(state, stateNow));
  const persistenceForReport = { ...persistence };
  delete persistenceForReport.savedKeys;
  const interrupted = stopping || done < tasks.length;
  const status = interrupted
    ? 'interrupted'
    : tasks.length === 0
      ? 'complete'
      : persistence.status === 'failed' || unmappedFound > 0 || (requestErrors > 0 && resolved === 0)
        ? 'failed'
        : resolved === 0
          ? providerErrors > 0
            ? 'failed'
            : providerStatusCounts.disabled > 0
              ? 'disabled'
              : 'no_work'
          : persistence.status === 'partial' || requestErrors > 0 || providerErrors > 0 || persistence.status === 'unverified'
            ? 'partial'
            : 'success';
  const report = {
    ...planSummary,
    generatedAt: new Date().toISOString(),
    dryRun: false,
    status,
    usefulWork: persistence.saved > 0,
    interrupted,
    completedEpisodes: done,
    plannedEpisodes: tasks.length,
    processedEpisodes: done,
    resolvedEpisodes: resolved,
    unresolvedEpisodes: noSource,
    requestErrors,
    providerErrors,
    unmappedFound,
    providerDisabled: providerStatusCounts.disabled,
    noMatchChecks: providerStatusCounts.no_match,
    directSourcesFound: sourcesFound,
    savedEpisodes: persistence.saved,
    insertedEpisodes: persistence.inserted ?? null,
    alreadyExistsEpisodes: persistence.alreadyExists ?? null,
    insertedApproximate: inventoryErrors > 0 || foundTasks.some((task) => !availability.has(task.slug)),
    persistence: persistenceForReport,
    providerCounts,
    providerStatusCounts,
    providerDiagnostics: providerDiagnostics.byProvider,
    durationSeconds,
    elapsedSeconds: durationSeconds,
    throughputEpsPerSec: durationSeconds > 0 ? Number((done / durationSeconds).toFixed(2)) : null,
    unresolvedSample: failures.slice(0, 100),
    unresolvedTruncated: Math.max(0, failures.length - 100),
  };
  writeFileSync('.cache/hydrate-report.json', JSON.stringify(report, null, 2));
  console.log('Hydrator finished: direct=' + resolved + '/' + done +
    ', no-source=' + noSource + ', request-errors=' + requestErrors +
    (report.interrupted ? ' [прервано, осталось ' + (tasks.length - done) + ']' : ''));
  console.log('Providers: ' + JSON.stringify(providerCounts));
  console.log('Throughput: ' + (report.throughputEpsPerSec ?? 0) + ' eps/s · ' + durationSeconds + ' s');
  console.log('Report: .cache/hydrate-report.json · state: ' + STATE_FILE);

  if (report.interrupted) {
    process.exitCode = 130;
  } else if (status === 'failed' || status === 'partial') {
    if (persistence.status === 'failed' || persistence.status === 'partial' || persistence.status === 'unverified') {
      console.error('Found sources were not fully persisted: ' + JSON.stringify(persistenceForReport));
    }
    if (requestErrors > 0) console.error('Hydrate had request errors: ' + requestErrors);
    if (providerErrors > 0) console.error('Provider errors/timeouts/rate-limits: ' + providerErrors);
    process.exitCode = 1;
  } else if (status === 'disabled' || status === 'no_work') {
    console.error('No direct source was found. Check bridge health, provider tokens and upstream access.');
    process.exitCode = 2;
  }
}
