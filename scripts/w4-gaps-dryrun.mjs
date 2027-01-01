#!/usr/bin/env node
/**
 * W4 catalog data-gap dry-run (READ-ONLY).
 *
 * Reads titles + episode rows from Supabase (REST GET only, never POST/PATCH/
 * DELETE) or from a local titles JSON file, classifies the known data gaps and
 * writes a reviewable plan with concrete IDs, before/after values, risk and
 * rollback. Applying the plan to staging is a separate owner-approved step
 * that requires a fresh backup + restore rehearsal first.
 *
 * Usage:
 *   node scripts/w4-gaps-dryrun.mjs [--out=.cache/w4-gaps-dryrun.json]
 *   node scripts/w4-gaps-dryrun.mjs --catalog=lib/data/titles.json
 *   node scripts/w4-gaps-dryrun.mjs --fixture=tests/fixtures/w4-titles.json
 *
 * Env: NEXT_PUBLIC_SUPABASE_URL + (NEXT_PUBLIC_SUPABASE_ANON_KEY | SUPABASE_SERVICE_KEY)
 *      or .env.local in the repo root.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildDryRunPlan, countEpisodesByAnime } from './lib/w4-gaps.mjs';

const PAGE = 1000;

function readEnvFile(file) {
  if (!existsSync(file)) return {};
  const values = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values[match[1]] = value;
  }
  return values;
}

function parseArgs(args) {
  const options = { out: '.cache/w4-gaps-dryrun.json', catalog: '', fixture: '', help: false };
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else if (arg.startsWith('--catalog=')) options.catalog = arg.slice('--catalog='.length);
    else if (arg.startsWith('--fixture=')) options.fixture = arg.slice('--fixture='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

async function fetchAllPages(baseUrl, key, pathAndQuery) {
  const rows = [];
  let from = 0;
  for (;;) {
    const url = `${baseUrl}/rest/v1/${pathAndQuery}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Range: `${from}-${from + PAGE - 1}`,
        'Range-Unit': 'items',
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`GET ${pathAndQuery} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const page = await res.json();
    if (!Array.isArray(page)) throw new Error(`GET ${pathAndQuery} returned non-array`);
    rows.push(...page);
    if (page.length < PAGE) break;
    from += PAGE;
  }
  return rows;
}

/** Map DB titles to the planner shape (year 0 stays 0 = unknown). */
function normalizeDbTitles(rows) {
  return rows.map((r) => ({
    id: Number(r.id),
    slug: String(r.slug ?? ''),
    title_ru: r.title_ru ?? null,
    status: r.status ?? null,
    year: r.year ?? 0,
    episodes_total: r.episodes_total ?? null,
    episodes_released: r.episodes_released ?? null,
  }));
}

/** Map lib/data/titles.json (camelCase) to the planner shape. */
function normalizeJsonTitles(rows) {
  return rows.map((r) => ({
    id: Number(r.anilistId ?? r.id),
    slug: String(r.slug ?? ''),
    title_ru: r.ru ?? r.title_ru ?? null,
    status: r.status ?? null,
    year: r.year ?? 0,
    episodes_total: r.episodes ?? r.episodes_total ?? null,
    episodes_released: r.episodesReleased ?? r.episodes_released ?? null,
  }));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node scripts/w4-gaps-dryrun.mjs [--out=.cache/w4-gaps-dryrun.json] [--catalog=lib/data/titles.json] [--fixture=path]');
    return;
  }

  let titles;
  let episodeCounts = new Map();
  let source;

  if (options.fixture || options.catalog) {
    const file = options.fixture || options.catalog;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    titles = Array.isArray(raw) ? normalizeJsonTitles(raw) : normalizeJsonTitles(raw.titles ?? []);
    if (raw && Array.isArray(raw.episodes)) episodeCounts = countEpisodesByAnime(raw.episodes);
    source = `file:${file}`;
  } else {
    const env = { ...readEnvFile('.env.local'), ...process.env };
    const baseUrl = (env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/\/$/, '');
    const key = env.NEXT_PUBLIC_SUPABASE_ANON_KEY || env.SUPABASE_SERVICE_KEY || '';
    if (!baseUrl || !key) {
      console.log('NEXT_PUBLIC_SUPABASE_URL / anon key не заданы — укажите env или --catalog=file.');
      process.exit(2);
    }
    const titleRows = await fetchAllPages(
      baseUrl,
      key,
      'titles?select=id,slug,title_ru,status,year,episodes_total,episodes_released&order=id.asc',
    );
    const episodeRows = await fetchAllPages(baseUrl, key, 'episodes?select=anime_id&order=anime_id.asc');
    titles = normalizeDbTitles(titleRows);
    episodeCounts = countEpisodesByAnime(episodeRows);
    source = 'supabase:read-only-get';
  }

  const plan = { ...buildDryRunPlan(titles, episodeCounts), source, generatedAt: new Date().toISOString() };
  mkdirSync(path.dirname(options.out), { recursive: true });
  writeFileSync(options.out, JSON.stringify(plan, null, 2));
  console.log(`источник: ${source}`);
  console.log(`тайтлов: ${plan.titlesScanned}, эпизодных строк (anime_id): ${episodeCounts.size}`);
  console.log(`year=0/unknown: ${plan.counts.unknownYear}`);
  console.log(`ongoing released>0 без строк: ${plan.counts.releasedWithoutEpisodes}`);
  console.log(`строк меньше released: ${plan.counts.rowsLessThanReleased}`);
  console.log(`episodes_total < released: ${plan.counts.totalLessThanReleased}`);
  console.log(`план (read-only): ${options.out}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
