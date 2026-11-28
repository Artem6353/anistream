/* Синхронизация серий: номера, даты выхода и названия → Supabase `episodes` (ТЗ 1.3).
 *
 * Зачем: на странице «Ван-Пис» последняя серия датировалась 29 июня 2025 (эп. 1134),
 * хотя на момент аудита (октябрь 2026) вышло 1180 серий, а названия серий везде были
 * «Episode 1123». Данные лежали в titles.json и после импорта не обновлялись.
 *
 * Источники (по надёжности):
 *   1. AniList `airingSchedule` батчами по 50 media-id — номера + ТОЧНЫЕ даты выхода.
 *      Это единственный источник, который отдаёт даты и для онгоингов, и для finished.
 *   2. Shikimori `/api/animes/{id}` — `episodes_aired` (сколько серий реально вышло;
 *      у «Ван-Пис» там 1180 при `episodes: 0`) и `next_episode_at`. Используется для
 *      сверки: для онгоинга берём БОЛЬШЕЕ из «вышло» (AniList vs Shikimori).
 *   3. Jikan `/anime/{mal_id}/episodes` — названия серий (title / title_japanese).
 *      Включается EPISODE_TITLES=jikan; API медленный (~3 req/min) и отдаёт только
 *      латиницу, поэтому по умолчанию выключен — UI в этом случае показывает «Серия N».
 *
 * Приоритет обхода: онгоинги → популярные → остальные (resumable по чекпоинту).
 * Секреты — только из env. Запуск:
 *   SUPABASE_SERVICE_KEY=... node scripts/sync-episodes.mjs --mode ongoing
 *   SUPABASE_SERVICE_KEY=... node scripts/sync-episodes.mjs --mode full --limit 500
 *   node scripts/sync-episodes.mjs --report        # только отчёт покрытия, без сети
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { readCheckpointFile, saveCheckpointFile, markDone, markFailed } from './lib/episodes-checkpoint.mjs';
import { createRateLimiter, retryRequest } from './lib/rate-limit.mjs';

const FILE = process.env.TITLES_FILE ?? 'lib/data/titles.json';
const REPORT_FILE = '.cache/sync-episodes-report.json';

const ANILIST = 'https://graphql.anilist.co';
const SHIKIMORI_HOSTS = ['https://shikimori.io', 'https://shikimori.one'];
const JIKAN = 'https://api.jikan.moe/v4';

const UA_ANILIST = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'User-Agent': process.env.SHIKIMORI_USER_AGENT || 'AniNova episodes sync (aninova-catalog.vercel.app)',
};
const UA_SHIKI = { 'User-Agent': process.env.SHIKIMORI_USER_AGENT || 'AniNova/2.0 (aninova-catalog.vercel.app)' };

const argv = process.argv.slice(2);
const argVal = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=')[1] : dflt;
};

const MODE = argVal('mode', process.env.MODE || 'ongoing'); // ongoing | full
const LIMIT = Number(argVal('limit', process.env.LIMIT ?? 0));
if (!Number.isInteger(LIMIT) || LIMIT < 0) {
  console.error('::error::invalid --limit: ' + argVal('limit', process.env.LIMIT ?? 0));
  process.exit(2);
}
const DRY_RUN = argv.includes('--dry-run');
const REPORT_ONLY = argv.includes('--report');
const WANT_JIKAN_TITLES = (process.env.EPISODE_TITLES ?? '').toLowerCase() === 'jikan';
const CYCLE = argVal('cycle', process.env.CYCLE_KEY || 'local:' + MODE);
const CHECKPOINT =
  process.env.CHECKPOINT_FILE ?? '.cache/sync-episodes-' + MODE + '-checkpoint.json';
if (!['ongoing', 'full'].includes(MODE)) {
  console.error('::error::unsupported mode: ' + MODE + ' (expected ongoing|full)');
  process.exit(2);
}

const ANILIST_CHUNK = Number(process.env.ANILIST_CHUNK ?? 50); // лимит AniList: батч по 50 id
/* Потолок записей на один mediaId в батче (замерено: 50). Всё, что уперлось в него,
   дозапрашивается постранично. */
const ANILIST_BATCH_CAP = Number(process.env.ANILIST_BATCH_CAP ?? 50);
/* 800 мс ≈ 75 запросов/мин — ниже лимита AniList 90/мин (LIMITS.md). */
const ANILIST_SLEEP_MS = Number(process.env.SLEEP_MS ?? 800);
const SHIKI_SLEEP_MS = Number(process.env.SHIKI_SLEEP_MS ?? 1100); // ~1 req/s по правилам Shikimori
const SHIKI_WORKERS = Math.min(3, Number(process.env.SHIKI_WORKERS ?? 3)); // «воркеров не больше 3»
const JIKAN_SLEEP_MS = Number(process.env.JIKAN_SLEEP_MS ?? 21_000); // ~3 req/min
const RUN_MAX_MINUTES = Number(process.env.SYNC_MAX_MINUTES ?? 0);
const ANILIST_MAX_REQUESTS = Number(process.env.ANILIST_MAX_REQUESTS ?? 0);
const SHIKI_MAX_REQUESTS = Number(process.env.SHIKI_MAX_REQUESTS ?? 0);
const JIKAN_MAX_REQUESTS = Number(process.env.JIKAN_MAX_REQUESTS ?? 0);
const DEADLINE_MS = Number.isFinite(RUN_MAX_MINUTES) && RUN_MAX_MINUTES > 0 ? Date.now() + RUN_MAX_MINUTES * 60_000 : 0;
const ANILIST_LIMITER = createRateLimiter({ minIntervalMs: ANILIST_SLEEP_MS, maxRequests: ANILIST_MAX_REQUESTS, deadlineMs: DEADLINE_MS });
const SHIKI_LIMITER = createRateLimiter({ minIntervalMs: SHIKI_SLEEP_MS, maxRequests: SHIKI_MAX_REQUESTS, deadlineMs: DEADLINE_MS });
const JIKAN_LIMITER = createRateLimiter({ minIntervalMs: JIKAN_SLEEP_MS, maxRequests: JIKAN_MAX_REQUESTS, deadlineMs: DEADLINE_MS });
const UPSERT_BATCH = 300;
/* Некорректный env не должен превращать цикл в бесконечный (NaN-инкремент). */
for (const [name, value, min] of [
  ['ANILIST_CHUNK', ANILIST_CHUNK, 1],
  ['ANILIST_BATCH_CAP', ANILIST_BATCH_CAP, 1],
  ['SHIKI_WORKERS', SHIKI_WORKERS, 1],
  ['ANILIST_MAX_REQUESTS', ANILIST_MAX_REQUESTS, 0],
  ['SHIKI_MAX_REQUESTS', SHIKI_MAX_REQUESTS, 0],
  ['JIKAN_MAX_REQUESTS', JIKAN_MAX_REQUESTS, 0],
  ['ANILIST_SLEEP_MS', ANILIST_SLEEP_MS, 0],
  ['SHIKI_SLEEP_MS', SHIKI_SLEEP_MS, 0],
  ['JIKAN_SLEEP_MS', JIKAN_SLEEP_MS, 0],
  ['SYNC_MAX_MINUTES', RUN_MAX_MINUTES, 0],
]) {
  if (!Number.isInteger(value) || value < min) {
    console.error('::error::invalid ' + name + ': ' + String(value));
    process.exit(2);
  }
}
if (ANILIST_CHUNK > 50) {
  console.error('::error::ANILIST_CHUNK must be <= 50 (AniList batch limit), got ' + ANILIST_CHUNK);
  process.exit(2);
}

const SUPA_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/$/, '');
const SUPA_KEY = process.env.SUPABASE_SERVICE_KEY ?? '';

const log = (...a) => console.log(...a);

/* ------------------------------- чекпоинт -------------------------------- */

function loadCheckpoint() {
  const loaded = readCheckpointFile(CHECKPOINT, { mode: MODE, cycle: CYCLE });
  if (loaded.state === 'legacy-ignored') {
    console.warn(
      '::warning::старый чекпоинт ' + CHECKPOINT + ' не содержит mode/cycle (' +
        (loaded.legacyDone ?? 0) + ' записей) — начинаем новый цикл, файл не удаляем.',
    );
  } else if (loaded.state === 'cycle-reset') {
    console.log(
      'checkpoint: новый логический цикл (' + CYCLE + '), предыдущий ' +
        (loaded.previous?.cycle ?? '?') + ' не переиспользуется.',
    );
  } else if (loaded.state === 'resumed') {
    console.log('checkpoint: resume цикла ' + CYCLE + ' (' + loaded.checkpoint.done.length + ' тайтлов).');
  }
  return loaded.checkpoint;
}
function saveCheckpoint(cp) {
  if (DRY_RUN) return;
  try {
    saveCheckpointFile(CHECKPOINT, cp);
  } catch (error) {
    console.error('::error::не удалось сохранить чекпоинт ' + CHECKPOINT + ': ' + (error instanceof Error ? error.message : String(error)));
    throw error;
  }
}

/* ------------------------------- HTTP/ретраи ------------------------------ */

const LIMITERS = { anilist: ANILIST_LIMITER, shikimori: SHIKI_LIMITER, jikan: JIKAN_LIMITER };
/** Причины, которые нельзя потерять: cap/дедлайн не должны выглядеть как обычный no_work. */
const providerWarnings = new Set();
function noteHttp(label, response) {
  if (response && (response.status === 429 || response.status >= 500)) {
    providerWarnings.add(label + ': HTTP ' + response.status + ' после ретраев');
  }
}
/** Запрос с общим лимитером, экспоненциальной задержкой и уважением Retry-After. */
async function withRetry(label, fn, tries = 5) {
  try {
    return await retryRequest(fn, {
      maxAttempts: tries,
      baseMs: 1500,
      maxMs: 60_000,
      limiter: LIMITERS[label],
      deadlineMs: DEADLINE_MS,
      onRetry: ({ waitMs, status, error }) => {
        const why = status ? 'HTTP ' + status : error instanceof Error ? error.message : String(error);
        log(`  [${label}] ${why}, повтор через ${Math.round(waitMs / 1000)} с`);
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/request cap|deadline/i.test(message)) providerWarnings.add(label + ': ' + message);
    log(`  [${label}] ${message} — запрос не выполнен`);
    return null;
  }
}

async function anilist(query, variables) {
  const res = await withRetry('anilist', () =>
    fetch(ANILIST, {
      method: 'POST',
      headers: UA_ANILIST,
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(25_000),
    }),
  );
  if (!res || !res.ok) {
    noteHttp('anilist', res);
    return null;
  }
  const json = await res.json().catch(() => null);
  if (!json || json.errors) {
    log(`  [anilist] graphql-ошибка: ${JSON.stringify(json?.errors ?? json).slice(0, 200)}`);
    return null;
  }
  return json.data;
}

async function shikimori(path) {
  for (const host of SHIKIMORI_HOSTS) {
    const res = await withRetry('shikimori', () =>
      fetch(`${host}${path}`, { headers: UA_SHIKI, signal: AbortSignal.timeout(20_000) }),
    );
    if (res && res.ok) return res.json().catch(() => null);
    noteHttp('shikimori', res);
    if (res && res.status === 404) return null;
  }
  return null;
}

async function jikanEpisodes(malId) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const res = await withRetry('jikan', () =>
      fetch(`${JIKAN}/anime/${malId}/episodes?page=${page}`, { headers: UA_SHIKI, signal: AbortSignal.timeout(25_000) }),
    );
    if (!res || !res.ok) {
      noteHttp('jikan', res);
      break;
    }
    const json = await res.json().catch(() => null);
    const data = json?.data ?? [];
    for (const e of data) {
      if (!Number.isFinite(e.mal_id)) continue;
      out.push({ number: e.mal_id, title_en: e.title ?? null, aired_at: e.aired ? Date.parse(e.aired) : null });
    }
    if (!json?.pagination?.has_next_page) break;
  }
  return out;
}

/* ------------------------------- данные ---------------------------------- */

/* ВАЖНО (проверено на реальном API 12.10.2026): Page с perPage:250 при
   mediaId_in:[21] («Ван-Пис») вернул только 50 записей (эп. 1123…1172) — AniList
   режет выдачу по одному mediaId. Поэтому батч даёт pageInfo, а подозрительные
   тайтлы дозапрашиваются постранично одним mediaId (QUERY_SINGLE). */
const QUERY_BATCH = `query($ids:[Int]){
  Page(page:1,perPage:250){
    pageInfo{ hasNextPage total }
    airingSchedules(mediaId_in:$ids, sort:TIME){ airingAt episode mediaId }
  }
}`;

/** Дозапрос для гигантов (>250 серий в батче): по одному mediaId со страницами. */
const QUERY_SINGLE = `query($id:Int!,$page:Int!){
  Page(page:$page,perPage:250){
    pageInfo{ hasNextPage }
    airingSchedules(mediaId:$id, sort:TIME){ airingAt episode mediaId }
  }
}`;

async function airingForIds(ids) {
  const byMedia = new Map();
  const data = await anilist(QUERY_BATCH, { ids });
  for (const n of data?.Page?.airingSchedules ?? []) {
    if (!Number.isFinite(n.mediaId) || !Number.isFinite(n.episode) || !Number.isFinite(n.airingAt)) continue;
    if (!byMedia.has(n.mediaId)) byMedia.set(n.mediaId, []);
    byMedia.get(n.mediaId).push({ number: n.episode, aired_at: n.airingAt * 1000 });
  }
  /* ok=false — транспорт/GraphQL/429 после всех ретраев. Пустая выдача при ok=true
     означает «расписания нет», а не сбой: эти состояния нельзя смешивать. */
  return { byMedia, truncated: Boolean(data?.Page?.pageInfo?.hasNextPage), ok: Boolean(data) };
}

/** Нужен ли постраничный дозапрос: батч упёрся в потолок или серий явно больше,
 *  чем вернулось (длинные онгоинги, гиганты вроде «Садзаэ-сан» на 2700+ серий). */
function needsDeepFetch(title, got) {
  if (got >= ANILIST_BATCH_CAP) return true;
  const declared = Number(title.episodes);
  return Number.isFinite(declared) && declared > got;
}

async function airingForOne(id) {
  const rows = [];
  for (let page = 1; page <= 12; page++) {
    const data = await anilist(QUERY_SINGLE, { id, page });
    if (!data) return { ok: false, rows };
    const nodes = data?.Page?.airingSchedules ?? [];
    for (const n of nodes) if (Number.isFinite(n.episode) && Number.isFinite(n.airingAt)) rows.push({ number: n.episode, aired_at: n.airingAt * 1000 });
    if (!data?.Page?.pageInfo?.hasNextPage) return { ok: true, rows };
    if (page === 12) return { ok: false, rows, truncated: true };
  }
  return { ok: true, rows };
}

/* ------------------------------- порядок --------------------------------- */

function orderedTitles(titles) {
  const rank = (t) => {
    if (t.status === 'ongoing') return 0; // онгоинги — сначала (даты устаревают быстрее всего)
    if (t.status === 'upcoming') return 3; // анонсы — в конце (серий ещё нет)
    return t.favourites > 20_000 ? 1 : 2; // популярные → остальные
  };
  return [...titles].sort((a, b) => rank(a) - rank(b) || b.favourites - a.favourites);
}

async function upsertEpisodes(rows) {
  if (!SUPA_URL || !SUPA_KEY || !rows.length) return 0;
  let written = 0;
  for (let i = 0; i < rows.length; i += UPSERT_BATCH) {
    const batch = rows.slice(i, i + UPSERT_BATCH);
    const res = await fetch(`${SUPA_URL}/rest/v1/episodes?on_conflict=anime_id,number`, {
      method: 'POST',
      headers: {
        apikey: SUPA_KEY,
        Authorization: `Bearer ${SUPA_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`supabase upsert ${res.status}: ${(await res.text()).slice(0, 300)}`);
    written += batch.length;
  }
  return written;
}

/* ------------------------------- отчёт ----------------------------------- */

function currentCheckpointSummary() {
  try {
    if (!existsSync(CHECKPOINT)) return { checkpoint: null, doneInCheckpoint: 0, failedInCheckpoint: 0 };
    const loaded = readCheckpointFile(CHECKPOINT, { mode: MODE, cycle: CYCLE });
    return {
      checkpoint: loaded.checkpoint.updatedAt,
      doneInCheckpoint: loaded.checkpoint.done.length,
      failedInCheckpoint: loaded.checkpoint.failed.length,
    };
  } catch (error) {
    return { checkpoint: null, doneInCheckpoint: 0, failedInCheckpoint: 0, checkpointError: String(error) };
  }
}

function report(titles, extra = {}) {
  const out = {
    generatedAt: new Date().toISOString(),
    mode: MODE,
    cycle: CYCLE,
    total: titles.length,
    ongoing: titles.filter((t) => t.status === 'ongoing').length,
    withMalId: titles.filter((t) => t.malId).length,
    ...currentCheckpointSummary(),
    ...extra,
  };
  mkdirSync('.cache', { recursive: true });
  writeFileSync(REPORT_FILE, JSON.stringify(out, null, 2));
  log(`\n=== Отчёт sync-episodes ===\n${JSON.stringify(out, null, 2)}\nфайл: ${REPORT_FILE}`);
  return out;
}

/* ------------------------------- основной цикл ---------------------------- */

let titles;
try {
  titles = JSON.parse(readFileSync(FILE, 'utf8'));
  if (!Array.isArray(titles)) throw new Error('titles.json должен быть JSON-массивом');
  const bad = titles.find((t) => !t || typeof t !== 'object' || !Number.isInteger(Number(t.anilistId)) || !t.slug);
  if (bad) throw new Error('titles.json: некорректная строка (нужны anilistId и slug)');
  /* API и чекпоинт работают с числовыми id; строковый id из JSON не должен
     превращаться в «нет расписания» при lookup по Map. */
  titles = titles.map((t) => ({ ...t, anilistId: Number(t.anilistId) }));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error('::error::каталог не прочитан: ' + message);
  report([], { status: 'failed', usefulWork: false, error: message.slice(0, 300) });
  process.exit(1);
}

if (REPORT_ONLY) {
  /* Не перезаписываем отчёт боевого прогона: coverage-step идёт после него,
     а Automation summary читает именно этот файл. Иначе status/ошибки
     потерялись бы и упавший sync выглядел бы как обычный coverage. */
  try {
    const existing = JSON.parse(readFileSync(REPORT_FILE, 'utf8'));
    log(`\n=== Отчёт sync-episodes (сохранённый) ===\n${JSON.stringify(existing, null, 2)}\nфайл: ${REPORT_FILE}`);
  } catch {
    report(titles, { status: 'report_only', usefulWork: false });
  }
  process.exit(0);
}

const pool = orderedTitles(MODE === 'ongoing' ? titles.filter((t) => t.status === 'ongoing') : titles);
let cp;
try {
  cp = loadCheckpoint();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error('::error::чекпоинт не прочитан: ' + message);
  report(titles, { status: 'failed', usefulWork: false, error: message.slice(0, 300) });
  process.exit(1);
}
const started = Date.now();
const done = new Set(cp.done ?? []);
/* done живёт только внутри одного логического цикла. Следующий cron-слот — новый
   cycle key, поэтому успешная обработка не блокирует следующую необходимую проверку. */
const queue = pool.filter((t) => !done.has(t.anilistId));
const plan = LIMIT > 0 ? queue.slice(0, LIMIT) : queue;
const runStats = {
  planned: plan.length,
  pool: pool.length,
  resumedDone: done.size,
  processed: 0,
  succeeded: 0,
  failed: 0,
  noEpisodes: 0,
  insertedRows: 0,
  elapsedSeconds: 0,
  throughputTitlesPerSec: 0,
  status: 'running',
  usefulWork: false,
};

log(`sync-episodes: mode=${MODE} · cycle=${CYCLE} · всего ${pool.length} · в чекпоинте ${done.size} · к обработке ${plan.length}${DRY_RUN ? ' (dry-run)' : ''}`);
if (!DRY_RUN) saveCheckpoint(cp);
if (!SUPA_URL || !SUPA_KEY) {
  log('SUPABASE_URL/SUPABASE_SERVICE_KEY не заданы — запись в БД пропускается.');
  if (!DRY_RUN) {
    runStats.status = 'unavailable';
    report(titles, runStats);
    process.exit(2);
  }
}
if (!plan.length) {
  runStats.status = 'complete';
  log('все тайтлы текущего цикла уже обработаны; следующий cron-слот начнёт новый цикл.');
  report(titles, runStats);
  process.exit(0);
}

let interrupted = false;
function onInterrupt(signal) {
  if (interrupted) return;
  interrupted = true;
  saveCheckpoint(cp);
  runStats.status = 'interrupted';
  runStats.processed = processed;
  runStats.insertedRows = written;
  runStats.usefulWork = written > 0;
  runStats.elapsedSeconds = Math.round((Date.now() - started) / 100) / 10;
  report(titles, runStats);
  log(`\n[${signal}] чекпоинт сохранён — повторный запуск продолжит с этого места`);
  process.exit(130);
}
process.on('SIGINT', () => onInterrupt('SIGINT'));
process.on('SIGTERM', () => onInterrupt('SIGTERM'));

let written = 0;
let processed = 0;
let shikiQueue = [];
/** anime_id → сколько серий реально вышло по Shikimori `episodes_aired`. */
const releasedFix = new Map();

/** Shikimori-сверка «сколько вышло» — отдельным медленным пулом (≤3 воркеров, ~1 req/s). */
async function drainShikimori() {
  while (shikiQueue.length) {
    const batch = shikiQueue.splice(0, SHIKI_WORKERS);
    await Promise.all(
      batch.map(async (item) => {
        const data = await shikimori(`/api/animes/${item.shikimoriId}`);
        if (!data) return;
        const aired = Number(data.episodes_aired);
        if (!Number.isFinite(aired) || aired <= 0) return;
        /* ТЗ 1.3.2: для онгоинга приоритет у БОЛЬШЕГО из «вышло».
           Shikimori отдаёт episodes_aired=1180 у «Ван-Пис» при episodes=0, а
           airingSchedule AniList на длинных сериалах может не содержать хвост. */
        item.released = Math.max(item.releasedFromAnilist, aired);
        if (item.released > item.releasedFromAnilist) releasedFix.set(item.animeId, item.released);
        item.nextEpisodeAt = data.next_episode_at ? Date.parse(data.next_episode_at) : null;
      }),
    );
  }
}

/** Пишет уточнённое число вышедших серий в public.titles через RPC.
 *
 *  Почему не POST /titles?on_conflict=id: частичная строка {id, episodes_released}
 *  СОЗДАЛА бы строку-огрызок с null во всех остальных колонках, если тайтла ещё нет
 *  в таблице (до импорта каталога). RPC `set_episodes_released` делает UPDATE
 *  существующих строк и только на увеличение — миграция
 *  supabase/migrations/20261012_set_episodes_released.sql. */
async function flushReleasedFix() {
  if (!releasedFix.size || !SUPA_URL || !SUPA_KEY || DRY_RUN) return;
  const rows = [...releasedFix.entries()].map(([id, released]) => ({ id, released }));
  const res = await fetch(`${SUPA_URL}/rest/v1/rpc/set_episodes_released`, {
    method: 'POST',
    headers: {
      apikey: SUPA_KEY,
      Authorization: `Bearer ${SUPA_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({ p_rows: rows }),
    signal: AbortSignal.timeout(30_000),
  }).catch(() => null);
  if (!res) {
    providerWarnings.add('titles.episodes_released: сеть/RPC недоступны');
    return;
  }
  if (res.ok) {
    const updated = await res.json().catch(() => null);
    log(`  episodes_released: отправлено ${rows.length}, обновлено строк ${updated ?? '?'}`);
  } else {
    providerWarnings.add('titles.episodes_released: HTTP ' + res.status);
    log(`  episodes_released не записан (${res.status}): нет RPC/таблицы titles — пропускаем`);
  }
  releasedFix.clear();
}

for (let i = 0; i < plan.length; i += ANILIST_CHUNK) {
  if (interrupted) break;
  const batch = plan.slice(i, i + ANILIST_CHUNK);
  const ids = batch.map((t) => t.anilistId);
  const batchResult = await airingForIds(ids);

  const rows = [];
  const summary = [];
  for (const t of batch) {
    let eps = batchResult.byMedia.get(t.anilistId) ?? [];
    let titleOk = batchResult.ok;
    /* Онгоинги и длинные тайтлы дозапрашиваем ВСЕГДА постранично: батч режет
       выдачу по одному mediaId, из-за чего «Ван-Пис» останавливался на 1172-й серии. */
    if (t.status === 'ongoing' || needsDeepFetch(t, eps.length)) {
      const single = await airingForOne(t.anilistId);
      if (!single.ok) {
        titleOk = false;
        log(`  [${t.slug}] постраничный AniList-запрос не удался — тайтл останется в retry текущего цикла`);
      } else {
        titleOk = true;
        if (single.rows.length >= eps.length) eps = single.rows.length ? single.rows : eps;
      }
    }
    const dedup = new Map();
    for (const e of eps) {
      const prev = dedup.get(e.number);
      if (!prev || (e.aired_at && !prev.aired_at)) dedup.set(e.number, e);
    }
    const list = [...dedup.values()].sort((a, b) => a.number - b.number);
    const item = {
      animeId: t.anilistId,
      shikimoriId: t.shikimori?.id ?? null,
      releasedFromAnilist: list.length ? list[list.length - 1].number : 0,
      released: list.length ? list[list.length - 1].number : 0,
      nextEpisodeAt: null,
      rows: list,
    };
    if (item.shikimoriId) shikiQueue.push(item);
    summary.push({ title: t, item, ok: titleOk });
    processed++;
  }

  await drainShikimori();

  // Названия серий (Jikan) — только когда явно включены: API медленный и без кириллицы.
  if (WANT_JIKAN_TITLES) {
    for (const { title: t, item } of summary) {
      if (!t.malId || !item.rows.length) continue;
      const named = await jikanEpisodes(t.malId);
      if (!named.length) continue;
      const byNumber = new Map(item.rows.map((r) => [r.number, r]));
      for (const n of named) {
        const target = byNumber.get(n.number);
        if (target && n.title_en && !target.title_en) target.title_en = n.title_en;
      }
    }
  }

  for (const { title: t, item } of summary) {
    for (const e of item.rows) {
      rows.push({
        anime_id: t.anilistId,
        number: e.number,
        title_ru: e.title_ru ?? null,
        title_en: e.title_en ?? null,
        aired_at: e.aired_at ? new Date(e.aired_at).toISOString() : null,
        updated_at: new Date().toISOString(),
      });
    }
  }

  let batchWritten = 0;
  /* Пишем КАЖДУЮ пачку до markDone: иначе тайтл из несохранённой пачки
     попадёт в done и после падения не будет повторён. */
  if (!DRY_RUN) {
    try {
      batchWritten = await upsertEpisodes(rows);
      written += batchWritten;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`::error::sync-episodes: запись в Supabase не удалась: ${message}`);
      runStats.status = 'failed';
      runStats.error = message.slice(0, 300);
      runStats.processed = processed;
      runStats.insertedRows = written;
      runStats.elapsedSeconds = Math.round((Date.now() - started) / 100) / 10;
      runStats.throughputTitlesPerSec = runStats.elapsedSeconds > 0 ? Math.round((processed / runStats.elapsedSeconds) * 100) / 100 : 0;
      runStats.usefulWork = written > 0;
      saveCheckpoint(cp);
      report(titles, runStats);
      process.exit(1);
    }
  } else {
    log(`  dry-run: в БД ушло бы ${rows.length} строк`);
  }
  rows.length = 0;

  await flushReleasedFix();

  /* Отмечаем done только успешные тайтлы. Если upsert бросил исключение выше,
     управление сюда не дойдёт — вся пачка останется в retry, а не «успешно»
     потеряется. */
  for (const { title: t, item, ok } of summary) {
    if (ok) {
      markDone(cp, t.anilistId);
      runStats.succeeded++;
      if (!item.rows.length) runStats.noEpisodes++;
    } else {
      markFailed(cp, t.anilistId, 'AniList request failed after retries');
      runStats.failed++;
    }
  }
  runStats.insertedRows += batchWritten;
  saveCheckpoint(cp);
  const elapsed = ((Date.now() - started) / 1000).toFixed(0);
  log(`  ${Math.min(i + ANILIST_CHUNK, plan.length)}/${plan.length} тайтлов · ${written} строк в БД · ${elapsed} с`);
}

runStats.processed = processed;
runStats.elapsedSeconds = Math.round((Date.now() - started) / 100) / 10;
runStats.throughputTitlesPerSec = runStats.elapsedSeconds > 0 ? Math.round((processed / runStats.elapsedSeconds) * 100) / 100 : 0;
runStats.usefulWork = written > 0;
runStats.providerWarnings = [...providerWarnings];
runStats.status = interrupted
  ? 'interrupted'
  : DRY_RUN
    ? 'dry_run'
    : runStats.failed > 0 || providerWarnings.size > 0
      ? 'partial'
      : written === 0
        ? 'no_work'
        : 'success';
if (!DRY_RUN) saveCheckpoint(cp);
log(
  `\nготово: обработано ${processed} тайтлов, успешно ${runStats.succeeded}, ошибок ${runStats.failed}, ` +
    `записано ${written} строк за ${runStats.elapsedSeconds} с · status=${runStats.status}`,
);
report(titles, runStats);
if (runStats.status === 'partial') process.exitCode = 1;
else if (runStats.status === 'no_work') {
  console.error('sync-episodes: ни одной строки не записано — это не success.');
  process.exitCode = 2;
}
