/* Воркер источников видео: Kodik → Supabase `episode_sources` / `episode_source_urls` (ТЗ 1.6.5).
 *
 * Зачем: на Vercel нет локальных Python-bridge (127.0.0.1:8765/8766), а прямой Kodik
 * с дата-центр IP отвечает 401 (LIMITS.md, проверено 23.09.2026). Поэтому источники
 * собирает этот воркер НЕ на Vercel (GitHub Actions с секретом или VPS), а рантайм
 * читает готовый результат из БД.
 *
 * Два режима:
 *   --mode bulk   (по умолчанию) один проход POST /list по всему каталогу Kodik
 *                 с пагинацией `next` и сопоставлением по shikimori_id. Это
 *                 ~200–400 запросов вместо 8000 запросов /search (лимит Kodik ~1 req/s),
 *                 поэтому bulk — основной путь для воркера по расписанию.
 *   --mode title  точечный POST /search?shikimori_id=… (ТЗ 1.6.5 «один поиск по тайтлу»);
 *                 удобно для онгоингов в день выхода серии и для ручного добора.
 *
 * Про один embed на тайтл (ТЗ 1.6.1 требовал проверить на реальном ответе API):
 * собственный KODIK_TOKEN для проверки в рамках аудита отсутствовал, но фактический
 * формат данных виден в scripts/import-kodik-bulk.py и .cache/providers-resolve-cache.json —
 * Kodik отдаёт ОТДЕЛЬНУЮ ссылку на каждую серию (/seria/<id>/<hash>), hash уникален,
 * поэтому «один embed + ?episode=N» для Kodik не работает. Отсюда две таблицы:
 * озвучка тайтла в episode_sources, ссылки серий в episode_source_urls.
 *
 * Память БД: Supabase Free даёт 500 МБ. Ссылка серии ≈ 90–150 байт, поэтому per-episode
 * строки пишем с лимитом MAX_EPISODE_URLS (по умолчанию 1200 последних серий на озвучку) —
 * иначе один «Садзаэ-сан» на 2784 серии × 10 озвучек дал бы ~4 МБ на тайтл.
 *
 * Секреты — только из env: KODIK_TOKEN (собственный, выдаётся Kodik разработчикам),
 * NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_KEY. Без токена воркер выходит с кодом 2
 * и ничего не ломает (провайдер просто остаётся пустым).
 *
 * Запуск:
 *   KODIK_TOKEN=… SUPABASE_SERVICE_KEY=… node scripts/sync-sources.mjs --mode bulk
 *   node scripts/sync-sources.mjs --mode title --slug one-piece
 *   node scripts/sync-sources.mjs --report
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { isDoneRecently, markDone, parseDone, serializeDone } from './lib/sync-checkpoint.mjs';
import { parseRetryAfter } from './lib/rate-limit.mjs';

const FILE = process.env.TITLES_FILE ?? 'lib/data/titles.json';
const CHECKPOINT = process.env.CHECKPOINT_FILE ?? '.cache/sync-sources-checkpoint.json';
const REPORT_FILE = '.cache/sync-sources-report.json';

const API_BASE = (process.env.KODIK_API_BASE_URL ?? 'https://kodik-api.com').replace(/\/$/, '');
const TOKEN = process.env.KODIK_TOKEN ?? '';
const SUPA_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/$/, '');
const SUPA_KEY = process.env.SUPABASE_SERVICE_KEY ?? '';

const argv = process.argv.slice(2);
const argVal = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=')[1] : dflt;
};

const MODE = argVal('mode', 'bulk'); // bulk | title
const SLUG = argVal('slug', '');
const DRY_RUN = argv.includes('--dry-run');
const REPORT_ONLY = argv.includes('--report');
/* ~1 запрос/с по практике Kodik (LIMITS.md). */
const SLEEP_MS = Number(process.env.KODIK_SLEEP_MS ?? 1000);
const PAGE_LIMIT = Number(process.env.KODIK_PAGE_LIMIT ?? 200);
const MAX_EPISODE_URLS = Number(process.env.MAX_EPISODE_URLS ?? 1200);
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 5);
const MAX_PAGES = Number(process.env.KODIK_MAX_PAGES ?? 1000);
const QUERY_TYPES = process.env.KODIK_TYPES ?? 'anime';
const ONGOING_ONLY = (process.env.SCOPE ?? '').toLowerCase() === 'ongoing';
const LIMIT = Number(argVal('limit', process.env.LIMIT ?? 0));
if (!Number.isInteger(LIMIT) || LIMIT < 0) {
  console.error('::error::invalid --limit: ' + argVal('limit', process.env.LIMIT ?? 0));
  process.exit(2);
}
for (const [name, value, min] of [
  ['KODIK_SLEEP_MS', SLEEP_MS, 0],
  ['KODIK_PAGE_LIMIT', PAGE_LIMIT, 1],
  ['MAX_EPISODE_URLS', MAX_EPISODE_URLS, 0],
  ['MAX_ATTEMPTS', MAX_ATTEMPTS, 1],
  ['KODIK_MAX_PAGES', MAX_PAGES, 1],
]) {
  if (!Number.isFinite(value) || value < min) {
    console.error('::error::invalid ' + name + ': ' + String(value));
    process.exit(2);
  }
}
if (!['bulk', 'title'].includes(MODE)) {
  console.error('::error::unsupported mode: ' + MODE + ' (expected bulk|title)');
  process.exit(2);
}
/* Онгоинг перепроверяем не реже раза в 6 часов: иначе новая серия не попадёт
   в БД до ручного сброса чекпоинта. 0 отключает TTL (перепроверять каждый запуск). */
const TITLE_TTL_MINUTES = Number(process.env.SYNC_TITLE_TTL_MINUTES ?? 360);
if (!Number.isFinite(TITLE_TTL_MINUTES) || TITLE_TTL_MINUTES < 0) {
  console.error('::error::invalid SYNC_TITLE_TTL_MINUTES: ' + String(TITLE_TTL_MINUTES));
  process.exit(2);
}
const TITLE_TTL_MS = TITLE_TTL_MINUTES * 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const redact = (value) => String(value ?? '')
  .replace(/([?&](?:token|key|apikey|access_token|secret)=)[^&\s]+/gi, '$1[redacted]')
  .replace(/("?(?:token|key|apikey|access_token|secret)"?\s*[:=]\s*"?)[^"',}\s]+/gi, '$1[redacted]')
  .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]')
  .slice(0, 300);

/* Единое состояние провайдера: отсутствие токена — это disabled, а не success. */
const providerState = {
  id: 'kodik',
  status: TOKEN ? 'skipped' : 'disabled',
  reason: TOKEN ? '' : 'KODIK_TOKEN is not set',
  requests: 0,
  errors: 0,
  matched: 0,
  rateLimited: false,
  timedOut: false,
  authRejected: false,
  lastError: null,
};

/* --------------------------------- HTTP ---------------------------------- */

function retryAfterSeconds(res, attempt) {
  const raw = parseRetryAfter(res.headers.get('retry-after'));
  /* Retry-After — требование сервера; не урезаем его нашим backoff. */
  if (raw !== null) return raw / 1000;
  return Math.min(60, 2 * 2 ** attempt);
}

async function kodik(endpoint, payload) {
  const body = new URLSearchParams({ token: TOKEN, ...payload });
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let res;
    providerState.requests++;
    try {
      res = await fetch(`${API_BASE}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      providerState.errors++;
      providerState.lastError = e instanceof Error ? e.message : String(e);
      if (/timeout|abort/i.test(providerState.lastError)) providerState.timedOut = true;
      const wait = Math.min(60, 2 * 2 ** attempt) * 1000;
      log(`  [kodik] ${providerState.lastError}, повтор через ${wait / 1000} с`);
      await sleep(wait);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      providerState.errors++;
      providerState.lastError = 'HTTP ' + res.status;
      if (res.status === 429) providerState.rateLimited = true;
      const wait = retryAfterSeconds(res, attempt) * 1000;
      log(`  [kodik] HTTP ${res.status}, ждём ${wait / 1000} с (Retry-After)`);
      await sleep(wait);
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      providerState.errors++;
      providerState.authRejected = true;
      providerState.lastError = 'HTTP ' + res.status;
      throw new Error(`Kodik отклонил токен (HTTP ${res.status}). Нужен собственный KODIK_TOKEN; с дата-центр IP Kodik часто блокирует доступ.`);
    }
    if (!res.ok) {
      providerState.errors++;
      providerState.lastError = 'HTTP ' + res.status;
      throw new Error(`Kodik HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const json = await res.json().catch(() => null);
    if (!json || json.error) {
      providerState.errors++;
      providerState.lastError = 'invalid provider response';
      throw new Error(`Kodik error: ${JSON.stringify(json?.error ?? json).slice(0, 200)}`);
    }
    return json;
  }
  throw new Error('Kodik: лимит повторов исчерпан (429/5xx)');
}

/* ------------------------------ разбор ответа ----------------------------- */

const abs = (u) => (!u ? null : String(u).startsWith('//') ? `https:${u}` : String(u));

function materialsOf(body) {
  /* Пустой results=[] — честный no_match; отсутствие results — битый ответ,
     который нельзя трактовать как «источников нет» и помечать живые строки dead. */
  if (!body || !Array.isArray(body.results)) throw new Error('Kodik response without results array');
  return body.results;
}

function episodeLinks(material) {
  const found = new Map(); // number → link
  const collect = (raw) => {
    if (!raw) return;
    const entries = Array.isArray(raw)
      ? raw.map((e, i) => [String(e?.episode ?? i + 1), e])
      : Object.entries(raw);
    for (const [num, ep] of entries) {
      const n = Number(num);
      const link = abs(typeof ep === 'string' ? ep : ep?.link);
      if (Number.isFinite(n) && n > 0 && link) found.set(n, link);
    }
  };
  const seasons = material?.seasons;
  if (seasons) {
    for (const season of Array.isArray(seasons) ? seasons : Object.values(seasons)) collect(season?.episodes);
  }
  collect(material?.episodes);
  // Фильм/спецл из одного видео: ссылка лежит прямо в материале.
  if (!found.size && material?.type === 'anime') {
    const link = abs(material?.link);
    if (link) found.set(1, link);
  }
  return found;
}

function translationsOf(material) {
  const tr = material?.translation ?? {};
  const id = tr.id !== undefined && tr.id !== null ? String(tr.id) : '';
  if (!id) return [];
  return [
    {
      translation_id: id,
      translation_title: tr.title ?? null,
      translation_type: String(tr.type ?? 'voice').toLowerCase().includes('sub') ? 'sub' : 'voice',
    },
  ];
}

/* ------------------------------- Supabase -------------------------------- */

async function supaUpsert(table, conflict, rows) {
  if (!rows.length || DRY_RUN) return rows.length;
  const res = await fetch(`${SUPA_URL}/rest/v1/${table}?on_conflict=${conflict}`, {
    method: 'POST',
    headers: {
      apikey: SUPA_KEY,
      Authorization: `Bearer ${SUPA_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`supabase ${table} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return rows.length;
}

/** Пометить источники тайтла, которых больше нет в ответе провайдера, как dead. */
async function markDead(animeId, provider, aliveKeys) {
  if (DRY_RUN || !SUPA_URL || !SUPA_KEY) return;
  const res = await fetch(
    `${SUPA_URL}/rest/v1/episode_sources?anime_id=eq.${animeId}&provider=eq.${provider}&select=translation_id`,
    { headers: { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}` }, signal: AbortSignal.timeout(20_000) },
  ).catch(() => null);
  if (!res || !res.ok) return;
  const rows = await res.json().catch(() => []);
  const dead = (Array.isArray(rows) ? rows : []).map((r) => r.translation_id).filter((id) => !aliveKeys.has(id));
  if (!dead.length) return;
  for (const id of dead) {
    await fetch(
      `${SUPA_URL}/rest/v1/episode_sources?anime_id=eq.${animeId}&provider=eq.${provider}&translation_id=eq.${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: {
          apikey: SUPA_KEY,
          Authorization: `Bearer ${SUPA_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({ status: 'dead', checked_at: new Date().toISOString() }),
        signal: AbortSignal.timeout(20_000),
      },
    ).catch(() => null);
  }
}

/* -------------------------------- каталог -------------------------------- */

function loadTitles() {
  let titles;
  try {
    titles = JSON.parse(readFileSync(FILE, 'utf8'));
  } catch (error) {
    throw new Error('catalog ' + FILE + ' is not valid JSON: ' + (error instanceof Error ? error.message : String(error)));
  }
  if (!Array.isArray(titles)) throw new Error('catalog ' + FILE + ' must be a JSON array');
  const bad = titles.find((t) => !t || typeof t !== 'object' || !t.slug);
  if (bad) throw new Error('catalog ' + FILE + ' contains a row without slug');
  return titles.filter((t) => !t.hidden && (ONGOING_ONLY ? t.status === 'ongoing' : t.status !== 'upcoming'));
}

const shikimoriIdOf = (t) => {
  const v = t.shikimori?.id ?? t.shikimoriId ?? null;
  return v && String(v) !== '0' ? String(v) : null;
};

function loadCheckpoint() {
  try {
    const parsed = JSON.parse(readFileSync(CHECKPOINT, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('checkpoint must be an object');
    return parsed;
  } catch (error) {
    if (existsSync(CHECKPOINT)) {
      console.warn('::warning::чекпоинт sync-sources повреждён, начинаю с чистого курсора: ' + (error instanceof Error ? error.message : String(error)));
    }
    return { cursor: null, done: [], at: null, reset: true };
  }
}
function saveCheckpoint(cp) {
  if (DRY_RUN) return;
  mkdirSync('.cache', { recursive: true });
  cp.at = new Date().toISOString();
  const done = cp.done instanceof Map ? cp.done : parseDone(cp.done);
  cp.done = serializeDone(done, Date.now());
  const tmp = CHECKPOINT + '.tmp';
  writeFileSync(tmp, JSON.stringify(cp));
  renameSync(tmp, CHECKPOINT);
}

/* ------------------------------- запись тайтла ---------------------------- */

/** material → строки БД. Для Kodik ссылки серий уникальны, поэтому пишем и
 *  озвучку (episode_sources), и per-episode URL (episode_source_urls). */
function rowsFor(animeId, provider, material) {
  const links = episodeLinks(material);
  const sources = [];
  const urls = [];
  for (const tr of translationsOf(material)) {
    sources.push({
      anime_id: animeId,
      provider,
      translation_id: tr.translation_id,
      translation_title: tr.translation_title,
      translation_type: tr.translation_type,
      kind: 'embed',
      embed_url: abs(material?.link) ?? null,
      episodes_count: links.size || null,
      checked_at: new Date().toISOString(),
      status: 'ok',
    });
    if (!links.size) continue;
    /* Лимит памяти БД: берём ПОСЛЕДНИЕ серии — их смотрят чаще всего. */
    const numbers = [...links.keys()].sort((a, b) => b - a).slice(0, MAX_EPISODE_URLS);
    for (const n of numbers) {
      urls.push({
        anime_id: animeId,
        provider,
        translation_id: tr.translation_id,
        episode: n,
        kind: 'embed',
        embed_url: links.get(n),
        checked_at: new Date().toISOString(),
        status: 'ok',
      });
    }
  }
  return { sources, urls, episodes: links.size };
}

/* --------------------------------- режимы --------------------------------- */

async function runBulk() {
  const titles = loadTitles();
  const byShiki = new Map();
  for (const t of titles) {
    const sid = shikimoriIdOf(t);
    if (!sid) continue;
    if (!byShiki.has(sid)) byShiki.set(sid, []);
    byShiki.get(sid).push(t);
  }
  log(`bulk: ${titles.length} тайтлов, из них с shikimori_id — ${byShiki.size}`);

  const cp = loadCheckpoint();
  let cursor = cp.cursor ?? null;
  let pages = 0;
  let matched = 0;
  let sourcesWritten = 0;
  let urlsWritten = 0;
  const seenMaterials = new Set();
  let complete = false;

  for (;;) {
    const payload = { limit: String(PAGE_LIMIT), types: QUERY_TYPES, with_episodes_data: 'true' };
    if (cursor) payload.next = cursor;
    const body = await kodik('/list', payload);
    pages++;
    const materials = materialsOf(body);
    if (!materials.length) {
      complete = true;
      break;
    }

    const srcBatch = [];
    const urlBatch = [];
    for (const m of materials) {
      const sid = m.shikimori_id !== undefined && m.shikimori_id !== null ? String(m.shikimori_id) : null;
      const candidates = sid ? byShiki.get(sid) : null;
      if (!candidates?.length) continue;
      for (const t of candidates) {
        const key = `${t.anilistId}:${m.translation?.id ?? ''}:${m.id ?? ''}`;
        if (seenMaterials.has(key)) continue;
        seenMaterials.add(key);
        const rows = rowsFor(t.anilistId, 'kodik', m);
        srcBatch.push(...rows.sources);
        urlBatch.push(...rows.urls);
        if (rows.sources.length) { matched++; providerState.matched++; }
      }
    }
    sourcesWritten += await supaUpsert('episode_sources', 'anime_id,provider,translation_id', srcBatch);
    urlsWritten += await supaUpsert('episode_source_urls', 'anime_id,provider,translation_id,episode', urlBatch);

    cursor = body.next ?? null;
    cp.cursor = cursor;
    saveCheckpoint(cp);
    log(`  стр ${pages}: материалов ${materials.length}, совпало ${matched}, записано ${sourcesWritten}+${urlsWritten}`);
    if (!cursor) {
      complete = true;
      break;
    }
    if (LIMIT && pages >= LIMIT) {
      log(`  достигнут лимит страниц LIMIT=${LIMIT} — курсор сохранён для продолжения`);
      break;
    }
    if (pages >= MAX_PAGES) {
      log(`::warning::достигнут KODIK_MAX_PAGES=${MAX_PAGES} — курсор сохранён, проход не завершён`);
      break;
    }
    await sleep(SLEEP_MS);
  }

  /* При лимите страниц курсор НЕ сбрасываем: следующий запуск продолжит
     с этого места, а не начнёт проход заново. */
  if (complete) cp.cursor = null;
  saveCheckpoint(cp);
  return { pages, matched, sourcesWritten, urlsWritten, complete, truncated: !complete && pages >= MAX_PAGES };
}

async function runTitles() {
  const titles = loadTitles().filter((t) => (SLUG ? t.slug === SLUG : true));
  if (SLUG && !titles.length) throw new Error(`тайтл не найден или исключён: ${SLUG}`);
  const cp = loadCheckpoint();
  const done = parseDone(cp.done);
  const now = Date.now();
  /* TTL — ключевое отличие от старого массива done: онгоинг снова попадает
     в очередь, когда истекает окно, даже если его уже проверяли. */
  const queue = titles.filter((t) =>
    shikimoriIdOf(t) &&
    !isDoneRecently(done, t.anilistId, now, TITLE_TTL_MS),
  );
  const plan = LIMIT > 0 ? queue.slice(0, LIMIT) : queue;
  log(`title: к обработке ${plan.length} (в чекпоинте ${done.size}, TTL ${TITLE_TTL_MINUTES} мин)`);

  let matched = 0;
  let sourcesWritten = 0;
  let urlsWritten = 0;
  for (const t of plan) {
    const sid = shikimoriIdOf(t);
    const body = await kodik('/search', { shikimori_id: sid, limit: '20', with_episodes_data: 'true' }).catch((e) => {
      log(`  [${t.slug}] ${redact(e.message)}`);
      return null;
    });
    await sleep(SLEEP_MS);
    if (!body) continue;

    const srcBatch = [];
    const urlBatch = [];
    const alive = new Set();
    for (const m of materialsOf(body)) {
      const rows = rowsFor(t.anilistId, 'kodik', m);
      srcBatch.push(...rows.sources);
      urlBatch.push(...rows.urls);
      for (const s of rows.sources) alive.add(s.translation_id);
      if (rows.sources.length) { matched++; providerState.matched++; }
    }
    sourcesWritten += await supaUpsert('episode_sources', 'anime_id,provider,translation_id', srcBatch);
    urlsWritten += await supaUpsert('episode_source_urls', 'anime_id,provider,translation_id,episode', urlBatch);
    await markDead(t.anilistId, 'kodik', alive);

    markDone(done, t.anilistId, Date.now());
    cp.done = done;
    saveCheckpoint(cp);
    log(`  ${t.slug}: озвучек ${alive.size}, серий ${urlBatch.length}`);
  }
  return { matched, sourcesWritten, urlsWritten };
}

function providerSnapshot() {
  let status = providerState.status;
  if (!TOKEN) status = 'disabled';
  else if (providerState.authRejected) status = 'unavailable';
  else if (providerState.rateLimited && providerState.matched === 0) status = 'rate_limited';
  else if (providerState.timedOut && providerState.matched === 0) status = 'timeout';
  else if (providerState.errors > 0 && providerState.matched === 0) status = 'error';
  else if (providerState.matched > 0) status = 'success';
  else if (providerState.requests > 0) status = 'no_match';
  return {
    ...providerState,
    status,
    tokenPresent: Boolean(TOKEN),
    lastError: providerState.lastError ? redact(providerState.lastError) : null,
  };
}

function report(extra = {}) {
  let titles = [];
  try { titles = loadTitles(); } catch { /* отчёт всё равно должен записаться */ }
  const provider = providerSnapshot();
  const checkpointState = loadCheckpoint();
  const sourcesWritten = Number(extra.sourcesWritten ?? 0);
  const urlsWritten = Number(extra.urlsWritten ?? 0);
  const out = {
    generatedAt: new Date().toISOString(),
    mode: MODE,
    status: extra.status ?? 'unknown',
    usefulWork: Boolean(extra.usefulWork ?? (!DRY_RUN && sourcesWritten + urlsWritten > 0)),
    eligibleTitles: titles.length,
    withShikimoriId: titles.filter((t) => shikimoriIdOf(t)).length,
    ongoing: titles.filter((t) => t.status === 'ongoing').length,
    kodikToken: Boolean(TOKEN),
    supabase: Boolean(SUPA_URL && SUPA_KEY),
    checkpoint: checkpointState.at,
    checkpointReset: Boolean(checkpointState.reset),
    titleTtlMinutes: TITLE_TTL_MINUTES,
    maxEpisodeUrlsPerTranslation: MAX_EPISODE_URLS,
    limited: LIMIT > 0,
    ...extra,
    provider,
  };
  mkdirSync('.cache', { recursive: true });
  writeFileSync(REPORT_FILE, JSON.stringify(out, null, 2));
  log(`\n=== Отчёт sync-sources ===\n${JSON.stringify(out, null, 2)}\nфайл: ${REPORT_FILE}`);
  return out;
}

if (REPORT_ONLY) {
  /* Не перезаписываем отчёт окружением шага report: там нет KODIK_TOKEN, и
     прежняя версия всегда показывала kodikToken=false даже после успешного sync. */
  try {
    const saved = JSON.parse(readFileSync(REPORT_FILE, 'utf8'));
    log(`\n=== Отчёт sync-sources (сохранённый) ===\n${JSON.stringify(saved, null, 2)}\nфайл: ${REPORT_FILE}`);
  } catch {
    log('::warning::отчёт sync-sources ещё не сформирован');
  }
  process.exit(0);
}
try {
  loadTitles();
} catch (error) {
  console.error('::error::' + redact(error instanceof Error ? error.message : String(error)));
  report({ status: 'failed', usefulWork: false, error: redact(error instanceof Error ? error.message : String(error)) });
  process.exit(1);
}
if (!TOKEN) {
  log('KODIK_TOKEN не задан — провайдер остаётся disabled, воркер ничего не ломает (ТЗ 1.6.6).');
  log('Токен выдаёт Kodik разработчикам; автоподбор публичных токенов в продакшен-пути не используется.');
  report({ status: 'disabled', usefulWork: false });
  process.exit(2);
}
if (!SUPA_URL || !SUPA_KEY) {
  log('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_KEY не заданы — записывать некуда.');
  report({ status: 'unavailable', usefulWork: false });
  process.exit(2);
}

const started = Date.now();
log(`sync-sources: mode=${MODE}${DRY_RUN ? ' (dry-run)' : ''} · API ${API_BASE}`);
try {
  const res = MODE === 'bulk' ? await runBulk() : await runTitles();
  const provider = providerSnapshot();
  const usefulWork = !DRY_RUN && (Number(res.sourcesWritten) + Number(res.urlsWritten) > 0);
  const status = DRY_RUN
    ? 'dry_run'
    : provider.status === 'error' || provider.status === 'timeout' || provider.status === 'rate_limited' || provider.status === 'unavailable'
      ? 'failed'
      : res.truncated || (provider.errors > 0 && usefulWork)
        ? 'partial'
        : provider.errors > 0
          ? 'failed'
          : usefulWork
            ? 'success'
            : 'no_work';
  log(`\nготово за ${((Date.now() - started) / 1000).toFixed(0)} с: ${JSON.stringify(res)} · status=${status}`);
  report({ ...res, status, usefulWork, elapsedSeconds: Math.round((Date.now() - started) / 100) / 10 });
  if (status === 'failed' || status === 'partial') process.exit(1);
  if (status === 'no_work') {
    console.error('sync-sources: ни одного источника/URL не записано — это не success.');
    process.exit(2);
  }
} catch (e) {
  providerState.errors++;
  providerState.lastError = e instanceof Error ? e.message : String(e);
  log(`::error::sync-sources упал: ${redact(e.message)}`);
  report({ status: 'failed', usefulWork: false, error: redact(e.message) });
  process.exit(1);
}
