/* Перенос каталога lib/data/titles.json → Supabase public.titles (ТЗ 2.1).
 *
 * Безопасная дельта-синхронизация:
 *   • по умолчанию dry-run; запись только с --apply;
 *   • changed/new определяются по чекпоинту (id → fingerprint), а при расхождении
 *     количества строк — сверкой с БД;
 *   • upsert идемпотентен, пачки ограничены, applied пишется только после успешной
 *     записи titles + relations + characters;
 *   • прерванный прогон продолжается с последней успешной пачки;
 *   • несовместимый/чужой чекпоинт явно игнорируется (upsert безопасен).
 *
 * Запуск:
 *   node scripts/import-titles-to-db.mjs                 # dry-run
 *   node scripts/import-titles-to-db.mjs --apply         # запись
 *   node scripts/import-titles-to-db.mjs --verify        # только сверка
 *   node scripts/import-titles-to-db.mjs --apply --limit 50
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dedupeByKeys } from './lib/dedupe-rows.mjs';
import {
  diffRows,
  newCheckpoint,
  planBatches,
  readImportCheckpoint,
  recordFingerprint,
  saveImportCheckpoint,
  sourceFingerprint,
} from './lib/titles-delta.mjs';

const FILE = process.env.TITLES_FILE ?? 'lib/data/titles.json';
const SUPA_URL = (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/$/, '');
const SUPA_KEY = process.env.SUPABASE_SERVICE_KEY ?? '';
const CHECKPOINT_FILE = process.env.IMPORT_CHECKPOINT_FILE ?? '.cache/import-titles-db-checkpoint.json';
const batchRaw = Number(process.env.IMPORT_BATCH ?? 250);
if (!Number.isInteger(batchRaw) || batchRaw < 1) {
  console.error('::error::IMPORT_BATCH must be a positive integer');
  process.exit(2);
}
const BATCH = batchRaw;

const argv = process.argv.slice(2);
const DRY_RUN = !argv.includes('--apply');
const VERIFY = argv.includes('--verify');
const limitArg = argv.find((a) => a.startsWith('--limit=')) ?? null;
const limitIndex = argv.indexOf('--limit');
if (limitIndex >= 0 && !limitArg && limitIndex + 1 >= argv.length) {
  console.error('::error::--limit requires a non-negative integer');
  process.exit(2);
}
const limitRaw = limitArg ? limitArg.slice('--limit='.length) : limitIndex >= 0 ? argv[limitIndex + 1] : 0;
if (String(limitRaw).trim() === '') {
  console.error('::error::--limit requires a non-negative integer');
  process.exit(2);
}
const LIMIT = Number(limitRaw || 0);
if (!Number.isInteger(LIMIT) || LIMIT < 0) {
  console.error('::error::--limit must be a non-negative integer, got: ' + String(limitRaw));
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const REPORT_FILE = '.cache/import-titles-db-report.json';
const redact = (value) => String(value ?? '')
  .replace(/([?&](?:token|key|apikey|access_token|secret)=)[^&\s]+/gi, '$1[redacted]')
  .replace(/("?(?:token|key|apikey|access_token|secret)"?\s*[:=]\s*"?)[^"',}\s]+/gi, '$1[redacted]')
  .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [redacted]')
  .slice(0, 300);
let titles = [];
function writeReport(extra) {
  try {
    mkdirSync('.cache', { recursive: true });
    writeFileSync(REPORT_FILE, JSON.stringify({ generatedAt: new Date().toISOString(), catalog: titles.length, ...extra }, null, 2));
  } catch {}
}

function toRow(t) {
  return {
    id: Number(t.anilistId),
    slug: String(t.slug).trim(),
    anilist_id: Number(t.anilistId),
    mal_id: num(t.malId),
    shikimori_id: num(t.shikimori?.id),
    title_ru: t.ru ?? null,
    title_en: t.en ?? null,
    title_romaji: t.romaji ?? null,
    format: t.type ?? 'tv',
    status: t.status ?? 'finished',
    year: num(t.year),
    season: t.season ?? null,
    episodes_total: num(t.episodes),
    episodes_released: num(t.episodesReleased ?? (t.status === 'ongoing' ? maxKnown(t) : null)),
    score: num(t.score) ?? 0,
    popularity: num(t.favourites) ?? 0,
    genres: Array.isArray(t.genres) ? t.genres : [],
    studios: Array.isArray(t.studios) ? t.studios : [],
    source: t.source ?? null,
    duration: num(t.duration),
    is_adult: Boolean(t.isAdult),
    description_ru: t.description ?? null,
    description_alt: t.shikimori?.description ?? null,
    poster: t.poster ?? null,
    banner: t.banner ?? null,
    trailer: t.trailer ?? null,
    meta_source: t.metaSource ?? 'anilist',
    hidden: Boolean(t.hidden),
    updated_at: new Date().toISOString(),
  };
}

function maxKnown(t) {
  let max = 0;
  for (const a of Array.isArray(t.airing) ? t.airing : []) if (a.ep > max) max = a.ep;
  const ed = t.epdates;
  if (ed) for (const k of Object.keys(ed)) { const n = Number(k); if (Number.isFinite(n) && n > max) max = n; }
  return max || null;
}

async function upsert(table, rows, conflict) {
  if (DRY_RUN) return 0;
  const { rows: unique, dropped } = dedupeByKeys(rows, String(conflict).split(',').map((c) => c.trim()));
  if (dropped > 0) console.log(`  ${table}: отброшено дублей по ключу (${conflict}) — ${dropped}`);
  if (!unique.length) return 0;
  const res = await fetch(`${SUPA_URL}/rest/v1/${table}?on_conflict=${conflict}`, {
    method: 'POST',
    headers: {
      apikey: SUPA_KEY,
      Authorization: `Bearer ${SUPA_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(unique),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`${table} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return unique.length;
}

function authHeaders(extra = {}) {
  return { apikey: SUPA_KEY, Authorization: `Bearer ${SUPA_KEY}`, ...extra };
}

async function dbCount() {
  const res = await fetch(`${SUPA_URL}/rest/v1/titles?select=id&limit=1`, {
    headers: authHeaders({ Prefer: 'count=exact', Range: '0-0' }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error('titles count HTTP ' + res.status);
  const raw = res.headers.get('content-range')?.split('/')?.[1];
  const count = Number(raw);
  if (!Number.isFinite(count)) throw new Error('titles count header missing: ' + raw);
  return count;
}

function failReport(mode, error) {
  const message = redact(error instanceof Error ? error.message : String(error));
  console.error('::error::' + message);
  writeReport({ mode, status: 'failed', usefulWork: false, error: message });
  process.exit(1);
}

async function countOrFail(mode) {
  try {
    return await dbCount();
  } catch (error) {
    failReport(mode, error);
  }
}

async function fetchExistingIds() {
  const ids = new Set();
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const res = await fetch(`${SUPA_URL}/rest/v1/titles?select=id&order=id.asc`, {
      headers: authHeaders({ Range: offset + '-' + (offset + PAGE - 1), 'Range-Unit': 'items' }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error('titles ids HTTP ' + res.status);
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) break;
    for (const row of rows) ids.add(Number(row.id));
    if (rows.length < PAGE) break;
  }
  return ids;
}

async function fetchExistingTitles() {
  const out = [];
  const PAGE = 1000;
  for (let offset = 0; ; offset += PAGE) {
    const res = await fetch(`${SUPA_URL}/rest/v1/titles?select=*&order=id.asc`, {
      headers: authHeaders({ Range: offset + '-' + (offset + PAGE - 1), 'Range-Unit': 'items' }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error('titles read HTTP ' + res.status);
    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) break;
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

function sidesFor(t) {
  /* Битая вложенная запись не должна валить всю пачку: отбрасываем её до upsert
     и до fingerprint, чтобы повторный запуск не пытался писать её снова. */
  const relations = (Array.isArray(t.relations) ? t.relations : [])
    .map((r) => ({ id: Number(r?.id), type: typeof r?.type === 'string' ? r.type : '' }))
    .filter((r) => Number.isInteger(r.id) && r.id > 0 && r.type);
  const characters = (Array.isArray(t.characters) ? t.characters : [])
    .slice(0, 12)
    .map((c) => ({
      name: typeof c?.name === 'string' ? c.name.trim() : '',
      img: c?.img ?? null,
      role: c?.role ?? null,
    }))
    .filter((c) => c.name);
  return { relations, characters };
}

let parsedTitles;
try {
  parsedTitles = JSON.parse(readFileSync(FILE, 'utf8'));
} catch (error) {
  const message = 'catalog ' + FILE + ' is not valid JSON: ' + (error instanceof Error ? error.message : String(error));
  console.error('::error::' + message);
  writeReport({ mode: DRY_RUN ? 'dry-run' : 'apply', status: 'failed', usefulWork: false, error: message });
  process.exit(1);
}
if (!Array.isArray(parsedTitles)) {
  console.error('::error::catalog ' + FILE + ' must be a JSON array');
  writeReport({ mode: DRY_RUN ? 'dry-run' : 'apply', status: 'failed', usefulWork: false, error: 'catalog must be a JSON array' });
  process.exit(1);
}
/* До первой записи: битый/дублирующийся каталог не должен частично перезаписать БД. */
const seenIds = new Set();
const seenSlugs = new Set();
for (let i = 0; i < parsedTitles.length; i++) {
  const t = parsedTitles[i];
  const id = Number(t?.anilistId);
  const slug = typeof t?.slug === 'string' ? t.slug.trim() : '';
  if (!t || typeof t !== 'object' || Array.isArray(t) || !Number.isInteger(id) || id <= 0 || !slug) {
    const message = 'invalid catalog row at index ' + i + ' (anilistId/slug)';
    console.error('::error::' + message);
    writeReport({ mode: DRY_RUN ? 'dry-run' : 'apply', status: 'failed', usefulWork: false, error: message });
    process.exit(1);
  }
  if (seenIds.has(id) || seenSlugs.has(slug)) {
    const message = 'duplicate catalog row at index ' + i + ' (anilistId=' + id + ', slug=' + slug + ')';
    console.error('::error::' + message);
    writeReport({ mode: DRY_RUN ? 'dry-run' : 'apply', status: 'failed', usefulWork: false, error: message });
    process.exit(1);
  }
  seenIds.add(id);
  seenSlugs.add(slug);
}
titles = parsedTitles;
const sourceSha = sourceFingerprint(titles);
const planTitles = titles;
const rows = planTitles.map((t) => ({ ...toRow(t), _sides: sidesFor(t) }));
for (const row of rows) row._fingerprint = recordFingerprint(row, row._sides);
console.log(`каталог: ${titles.length} (пачки по ${BATCH}, лимит ${LIMIT || 'без'})` + (DRY_RUN ? ' · dry-run' : ' · apply'));

if ((!SUPA_URL || !SUPA_KEY) && (VERIFY || !DRY_RUN)) {
  console.error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_KEY не заданы — запись/сверка невозможна.');
  writeReport({ mode: VERIFY ? 'verify' : 'apply', status: 'unavailable', usefulWork: false, error: 'supabase is not configured' });
  process.exit(2);
}

if (!SUPA_URL || !SUPA_KEY) {
  console.log(`dry-run без Supabase: было бы проверено/записано ${rows.length} тайтлов; для записи нужен --apply и секреты.`);
  writeReport({ mode: 'dry-run', status: 'dry_run', usefulWork: false, planned: rows.length });
  process.exit(0);
}

if (VERIFY) {
  const total = await countOrFail('verify');
  let dbIds;
  try {
    dbIds = await fetchExistingIds();
  } catch (error) {
    failReport('verify', error);
  }
  const catalogIds = new Set(rows.map((row) => Number(row.id)));
  const missingIds = [...catalogIds].filter((id) => !dbIds.has(id));
  const extraIds = [...dbIds].filter((id) => !catalogIds.has(id));
  const missing = Math.max(0, titles.length - total);
  console.log(`в таблице titles строк: ${total} (в файле ${titles.length}, missing=${missing}, missingIds=${missingIds.length}, extraIds=${extraIds.length})`);
  const sample = planTitles[0];
  if (sample) {
    const one = await fetch(`${SUPA_URL}/rest/v1/titles?id=eq.${sample.anilistId}&select=slug,title_ru,episodes_total,episodes_released,status`, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(30_000),
    }).then((r) => r.json());
    console.log(`контрольная выборка (${sample.slug}):`, JSON.stringify(one));
    console.log(`в файле: episodes=${sample.episodes} released=${sample.episodesReleased ?? null} status=${sample.status}`);
  }
  const drift = missingIds.length || extraIds.length || total !== titles.length
    ? { dbRows: total, catalogRows: titles.length, missingIds: missingIds.slice(0, 50), extraIds: extraIds.slice(0, 50) }
    : null;
  writeReport({ mode: 'verify', status: drift ? 'partial' : 'success', usefulWork: false, dbRows: total, missing, ...(drift ? { drift } : {}) });
  process.exit(drift ? 1 : 0);
}

let loaded;
try {
  loaded = readImportCheckpoint(CHECKPOINT_FILE, { sourceSha });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  /* Новый формат чекпоинта нельзя трактовать как старый: это может быть
     другой worker. А вот битый JSON безопасно пересобрать — upsert идемпотентен. */
  if (/newer version/.test(message)) failReport(DRY_RUN ? 'dry-run' : 'apply', error);
  console.warn('::warning::чекпоинт импорта повреждён — пересобираю: ' + redact(message));
  loaded = { checkpoint: newCheckpoint(sourceSha), state: 'reset' };
}
if (loaded.state === 'legacy-ignored') console.warn('::warning::чекпоинт импорта несовместим — будет пересобран (upsert безопасен).');
if (loaded.state === 'source-changed') console.log('каталог изменился: applied-хеши сохранены, перезаписываются только новые/изменённые строки.');
const checkpoint = loaded.checkpoint;

const applied = checkpoint.applied ?? {};
if (LIMIT === 0) {
  const knownIds = new Set(rows.map((row) => String(row.id)));
  for (const id of Object.keys(applied)) if (!knownIds.has(id)) delete applied[id];
}
let candidates = rows.filter((row) => applied[String(row.id)] !== row._fingerprint);
let unchanged = rows.length - candidates.length;
let driftInfo = null;

/* Чекпоинт мог сохраниться, а БД — потерять строки (инцидент 402 egress).
   Дешёвая проверка count; полную сверку делаем только при расхождении. */
if (rows.length && candidates.length < rows.length && LIMIT === 0) {
  try {
  const total = await countOrFail('apply');
  /* count может совпасть, а id — разойтись. Поэтому при равном count сверяем
     набор id; полную выборку делаем только при реальном расхождении. */
  let missingIds = [];
  if (total === titles.length) {
    const dbIds = await fetchExistingIds();
    missingIds = rows.filter((row) => !dbIds.has(Number(row.id)));
  }
  if (total !== titles.length || missingIds.length) {
    console.log(`drift: в БД ${total}, в каталоге ${titles.length}, отсутствуют id: ${missingIds.length} — сверяю существующие строки.`);
    const existing = await fetchExistingTitles();
    const diff = diffRows(rows, existing, applied);
    driftInfo = { dbRows: total, catalogRows: titles.length, missingIds: missingIds.length, removedIds: diff.removedIds.length };
    if (diff.removedIds.length) console.warn(`::warning::в БД ${diff.removedIds.length} id вне каталога; не удаляю (ручное решение).`);
    const ids = new Set([...candidates.map((r) => r.id), ...diff.newRows.map((r) => r.id), ...diff.changedRows.map((r) => r.id)]);
    candidates = rows.filter((row) => ids.has(row.id));
    unchanged = rows.length - candidates.length;
  }
  } catch (error) {
    failReport('apply', error);
  }
}

const queue = LIMIT > 0 ? candidates.slice(0, LIMIT) : candidates;
const batches = planBatches(queue, BATCH);
const deltaNew = candidates.filter((row) => applied[String(row.id)] === undefined).length;
const deltaChanged = candidates.length - deltaNew;
const stats = { newRows: 0, changedRows: 0, unchangedRows: unchanged, writtenRows: 0, relations: 0, characters: 0, batches: 0, deltaNew, deltaChanged };
for (const row of queue) {
  if (applied[String(row.id)] === undefined) stats.newRows++;
  else stats.changedRows++;
}
console.log(`delta: new=${deltaNew}, changed=${deltaChanged}, unchanged=${unchanged}, к записи=${queue.length}`);

try {
for (let i = 0; i < batches.length; i++) {
  const batch = batches[i];
  const ids = new Set(batch.map((row) => row.id));
  const titleRows = batch.map((row) => {
    const copy = { ...row };
    delete copy._sides;
    delete copy._fingerprint;
    return copy;
  });
  const relations = [];
  const characters = [];
  for (const t of planTitles) {
    if (!ids.has(Number(t.anilistId))) continue;
    const sides = sidesFor(t);
    const animeId = Number(t.anilistId);
    for (const r of sides.relations) relations.push({ anime_id: animeId, related_id: r.id, relation_type: r.type });
    sides.characters.forEach((c, idx) =>
      characters.push({ anime_id: animeId, position: idx + 1, name: c.name, image: c.img, role: c.role }),
    );
  }
  const writtenTitles = await upsert('titles', titleRows, 'id');
  const writtenRelations = relations.length ? await upsert('title_relations', relations, 'anime_id,related_id') : 0;
  const writtenCharacters = characters.length ? await upsert('title_characters', characters, 'anime_id,position') : 0;
  for (const row of batch) applied[String(row.id)] = row._fingerprint;
  checkpoint.applied = applied;
  stats.writtenRows += writtenTitles;
  stats.relations += writtenRelations;
  stats.characters += writtenCharacters;
  stats.batches += 1;
  checkpoint.stats = { ...stats };
  checkpoint.complete = LIMIT === 0 && Object.keys(applied).length >= titles.length;
  saveImportCheckpoint(CHECKPOINT_FILE, checkpoint, { dryRun: DRY_RUN });
  console.log(`  ${Math.min((i + 1) * BATCH, queue.length)}/${queue.length} · titles: ${writtenTitles}, relations: ${writtenRelations}, characters: ${writtenCharacters}`);
  if (!DRY_RUN) await sleep(150);
}
} catch (error) {
  checkpoint.stats = { ...stats };
  try { saveImportCheckpoint(CHECKPOINT_FILE, checkpoint, { dryRun: DRY_RUN }); } catch {}
  failReport('apply', error);
}

if (DRY_RUN) {
  console.log(`dry-run: записано было бы ${queue.length} тайтлов (${batches.length} пачек), БД не тронута.`);
  writeReport({ mode: 'dry-run', status: 'dry_run', usefulWork: false, ...stats, planned: queue.length, batches: batches.length });
  process.exit(0);
}

if (LIMIT === 0 && Object.keys(applied).length >= titles.length) checkpoint.complete = true;
checkpoint.stats = { ...stats };
saveImportCheckpoint(CHECKPOINT_FILE, checkpoint);
const total = await countOrFail('apply');
let missing = Math.max(0, titles.length - total);
if (LIMIT === 0) {
  /* count может совпасть при другом наборе id (инцидент 402): для полного
     импорта сверяем точный набор, а не только число строк. */
  let dbIds;
  try { dbIds = await fetchExistingIds(); } catch (error) { failReport('apply', error); }
  const catalogIds = new Set(rows.map((row) => Number(row.id)));
  const missingIds = [...catalogIds].filter((id) => !dbIds.has(id));
  const extraIds = [...dbIds].filter((id) => !catalogIds.has(id));
  missing = missingIds.length;
  if (missingIds.length || extraIds.length) {
    driftInfo = {
      ...(driftInfo ?? {}),
      dbRows: total,
      catalogRows: titles.length,
      missingIds: missingIds.slice(0, 50),
      extraIds: extraIds.slice(0, 50),
    };
  }
  if (extraIds.length) {
    console.warn(`::warning::в БД ${extraIds.length} id вне каталога; не удаляю (ручное решение).`);
  }
} else if (total > titles.length) {
  driftInfo = { ...(driftInfo ?? {}), dbRows: total, catalogRows: titles.length, extraRows: total - titles.length };
  console.warn(`::warning::в БД ${total} тайтлов, в каталоге ${titles.length}: лишние строки не удаляются.`);
}
if (missing > 0 && LIMIT === 0) {
  checkpoint.complete = false;
  checkpoint.stats = { ...stats };
  saveImportCheckpoint(CHECKPOINT_FILE, checkpoint);
  console.error(`::error::частичный импорт: в БД ${total} из ${titles.length} (missing=${missing}). Чекпоинт сохранён, повторный --apply продолжит.`);
  writeReport({ mode: 'apply', status: 'partial', usefulWork: stats.writtenRows > 0, dbRows: total, missing, ...(driftInfo ? { drift: driftInfo } : {}), ...stats });
  process.exit(1);
}
console.log(`готово: записано ${stats.writtenRows} titles, ${stats.relations} relations, ${stats.characters} characters; в БД ${total}.`);
writeReport({
  mode: 'apply',
  status: stats.writtenRows > 0 ? 'success' : 'complete',
  usefulWork: stats.writtenRows > 0,
  dbRows: total,
  missing,
  limited: LIMIT > 0,
  ...(driftInfo ? { drift: driftInfo } : {}),
  ...stats,
});
