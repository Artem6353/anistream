#!/usr/bin/env node
/**
 * AniNova metadata-only Radar.
 * The only enabled adapter is the explicitly approved Wikidata source.
 * It never reads or writes the public catalog, rights tables, or reader flags.
 */
const PROJECT_REF = 'lbuqkcwlvqfyfzwgokdu';
const SOURCE_KEY = 'wikidata';
const PAGE_SIZE = Math.max(200, Math.min(500, Number(process.env.RADAR_PAGE_SIZE || 500)));

export function mapWikidataKind(kindUri) {
  const qid = String(kindUri || '').split('/').pop();
  if (qid === 'Q1107') return 'anime';
  if (qid === 'Q8274') return 'manga';
  if (qid === 'Q1004') return 'comic';
  if (qid === 'Q8261') return 'novel';
  return null;
}

export function normalizeWikidataItem(binding) {
  const qid = String(binding?.item?.value || '').split('/').pop();
  const mediaType = mapWikidataKind(binding?.kind?.value);
  const titleEn = binding?.enLabel?.value?.trim() || null;
  const titleRu = binding?.ruLabel?.value?.trim() || null;
  const title = titleEn || titleRu;
  if (!/^Q[1-9][0-9]*$/.test(qid) || !mediaType || !title) return null;
  const sourceUrl = `https://www.wikidata.org/wiki/${qid}`;
  return {
    canonical_key: `wikidata:${qid}`,
    media_type: mediaType,
    part_kind: mediaType === 'anime' ? 'main' :
      mediaType === 'manga' ? 'manga_series' :
      mediaType === 'novel' ? 'novel_series' : 'main',
    title_primary: title.slice(0, 500),
    title_en: titleEn?.slice(0, 500) ?? null,
    title_ru: titleRu?.slice(0, 500) ?? null,
    release_status: 'unknown',
    metadata_status: 'needs_review',
    publication_review_status: 'pending_review',
    source_key: SOURCE_KEY,
    source_url: sourceUrl,
    metadata: {
      wikidata_qid: qid,
      wikidata_kind: mediaType,
      description_en: binding?.itemDescription?.value?.slice(0, 1000) ?? null,
      provenance: 'Wikidata structured data; metadata-only',
      language_availability_verified: false,
      rights_verified: false
    }
  };
}

export function buildSparqlQuery(offset = 0, limit = PAGE_SIZE) {
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const safeLimit = Math.max(200, Math.min(500, Math.floor(Number(limit) || 500)));
  return `
SELECT ?item ?kind ?enLabel ?ruLabel ?itemDescription WHERE {
  ?item wdt:P31/wdt:P279* ?kind.
  VALUES ?kind { wd:Q1107 wd:Q8274 wd:Q1004 wd:Q8261 }
  OPTIONAL { ?item rdfs:label ?enLabel. FILTER(LANG(?enLabel) = "en") }
  OPTIONAL { ?item rdfs:label ?ruLabel. FILTER(LANG(?ruLabel) = "ru") }
  OPTIONAL { ?item schema:description ?itemDescription. FILTER(LANG(?itemDescription) = "en") }
  FILTER(BOUND(?enLabel) || BOUND(?ruLabel))
}
ORDER BY ?item
LIMIT ${safeLimit}
OFFSET ${safeOffset}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}
function supabaseConfig() {
  const url = new URL(requiredEnv('SUPABASE_STAGING_URL'));
  const key = requiredEnv('SUPABASE_STAGING_SERVICE_ROLE_KEY');
  if (url.hostname !== `${PROJECT_REF}.supabase.co`) {
    throw new Error(`Refusing non-staging Supabase host: ${url.hostname}`);
  }
  return { base: url.origin, key };
}
async function request(url, init = {}, retries = 3) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, init);
      if (response.ok) return response;
      const body = await response.text();
      if ((response.status === 429 || response.status >= 500) && attempt < retries) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(60000, retryAfter * 1000)
          : Math.min(30000, 1500 * (2 ** attempt));
        await sleep(delay);
        continue;
      }
      throw new Error(`HTTP ${response.status}: ${body.slice(0, 500)}`);
    } catch (error) {
      last = error;
      if (attempt === retries || /HTTP 4(?!29)/.test(String(error))) break;
      await sleep(Math.min(30000, 1500 * (2 ** attempt)));
    }
  }
  throw last || new Error('Request failed');
}
function dbHeaders(key, schema = true) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...(schema ? { 'Accept-Profile': 'discovery', 'Content-Profile': 'discovery' } : {})
  };
}
async function dbGet(config, table, query) {
  const response = await request(`${config.base}/rest/v1/${table}?${query}`, {
    headers: dbHeaders(config.key)
  });
  return response.json();
}
async function dbPost(config, table, rows, query = '', prefer = 'resolution=merge-duplicates,return=representation') {
  const response = await request(`${config.base}/rest/v1/${table}${query ? `?${query}` : ''}`, {
    method: 'POST',
    headers: { ...dbHeaders(config.key), Prefer: prefer },
    body: JSON.stringify(rows)
  });
  return response.json();
}
async function dbPatch(config, table, query, patch) {
  await request(`${config.base}/rest/v1/${table}?${query}`, {
    method: 'PATCH',
    headers: { ...dbHeaders(config.key), Prefer: 'return=minimal' },
    body: JSON.stringify(patch)
  });
}

async function wikidataPage(offset) {
  const endpoint = new URL('https://query.wikidata.org/sparql');
  endpoint.searchParams.set('query', buildSparqlQuery(offset, PAGE_SIZE));
  endpoint.searchParams.set('format', 'json');
  const response = await request(endpoint, {
    headers: {
      Accept: 'application/sparql-results+json',
      'User-Agent': 'AniNova-Radar/1.0 (https://github.com/Artem6353/anistream)'
    }
  });
  const payload = await response.json();
  const unique = new Map();
  for (const binding of payload?.results?.bindings || []) {
    const item = normalizeWikidataItem(binding);
    if (item && !unique.has(item.canonical_key)) unique.set(item.canonical_key, item);
  }
  return [...unique.values()];
}

async function main() {
  const config = supabaseConfig();
  const sources = await dbGet(config, 'sources',
    `select=source_key,terms_review_status,metadata_allowed,direct_api_allowed&source_key=eq.${SOURCE_KEY}`);
  const source = sources[0];
  if (!source || source.terms_review_status !== 'approved' ||
      source.metadata_allowed !== true || source.direct_api_allowed !== true) {
    throw new Error('Wikidata source is not explicitly approved for metadata/API access; discovery stopped before external requests.');
  }

  const stateRows = await dbGet(config, 'search_state',
    'select=id,cursor,attempts&scope_type=eq.global&source_key=eq.wikidata&limit=1');
  const state = stateRows[0] || null;
  const offset = Math.max(0, Number(state?.cursor?.offset || 0));
  const startedAt = new Date().toISOString();
  const runRows = await dbPost(config, 'runs', [{
    domain: 'all', status: 'running', request_budget: 1, requests_used: 0,
    checkpoint: { source: SOURCE_KEY, phase: 'preflight', offset, page_size: PAGE_SIZE }
  }]);
  const runId = runRows[0]?.id;
  if (!runId) throw new Error('Could not create discovery run record.');

  try {
    const candidates = await wikidataPage(offset);
    const keys = candidates.map((item) => item.canonical_key);
    const existing = new Set();
    for (let i = 0; i < keys.length; i += 80) {
      const batch = keys.slice(i, i + 80);
      if (!batch.length) continue;
      const inValue = batch.map((key) => `"${key.replaceAll('"', '')}"`).join(',');
      const rows = await dbGet(config, 'works',
        `select=canonical_key&canonical_key=in.(${encodeURIComponent(inValue)})`);
      for (const row of rows) existing.add(row.canonical_key);
    }
    let inserted = 0;
    let updated = 0;
    for (let i = 0; i < candidates.length; i += 100) {
      const batch = candidates.slice(i, i + 100);
      const saved = await dbPost(config, 'works', batch, 'on_conflict=canonical_key', 'resolution=ignore-duplicates,return=representation');
      inserted += Array.isArray(saved) ? saved.length : 0;
      for (const item of batch) if (existing.has(item.canonical_key)) updated++;
    }

    const nextOffset = candidates.length === PAGE_SIZE ? offset + PAGE_SIZE : 0;
    const coverage = candidates.length === PAGE_SIZE ? 'partial' : 'exhaustive';
    const cursor = { offset: nextOffset, page_size: PAGE_SIZE, last_page_seen: candidates.length };
    if (state) {
      await dbPatch(config, 'search_state', `id=eq.${state.id}`, {
        cursor, coverage_status: coverage, attempts: Number(state.attempts || 0) + 1,
        last_checked_at: new Date().toISOString(),
        next_check_at: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
        last_error: null,
        next_action: candidates.length === PAGE_SIZE ? 'Continue next Wikidata page on next scheduled run.' : 'Page scan reached end; next scheduled run restarts at offset 0.'
      });
    } else {
      await dbPost(config, 'search_state', [{
        scope_type: 'global', scope_id: null, source_key: SOURCE_KEY,
        coverage_status: coverage, cursor, attempts: 1,
        last_checked_at: new Date().toISOString(),
        next_check_at: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
        next_action: candidates.length === PAGE_SIZE ? 'Continue next Wikidata page on next scheduled run.' : 'Page scan reached end; next scheduled run restarts at offset 0.'
      }]);
    }
    await dbPatch(config, 'runs', `id=eq.${runId}`, {
      status: candidates.length === PAGE_SIZE ? 'partial' : 'completed',
      finished_at: new Date().toISOString(),
      requests_used: 1,
      records_seen: candidates.length,
      works_created: inserted,
      checkpoint: {
        source: SOURCE_KEY, phase: 'metadata_batch_saved', offset,
        next_offset: nextOffset, page_size: PAGE_SIZE,
        works_created: inserted, works_updated: updated,
        language_availability_verified: false,
        rights_verified: false,
        publication_review_status: 'pending_review'
      },
      error_summary: candidates.length === PAGE_SIZE
        ? 'Page saved; more Wikidata pages remain.'
        : null
    });
    console.log(JSON.stringify({
      status: candidates.length === PAGE_SIZE ? 'partial' : 'completed',
      source: SOURCE_KEY, offset, records_seen: candidates.length,
      works_created: inserted, works_updated: updated,
      duplicates_or_existing: candidates.length - inserted,
      next_offset: nextOffset,
      language_availability_verified: false,
      rights_verified: false,
      publication_review_status: 'pending_review'
    }, null, 2));
  } catch (error) {
    await dbPatch(config, 'runs', `id=eq.${runId}`, {
      status: 'failed', finished_at: new Date().toISOString(),
      requests_used: 1, sources_blocked: 1,
      error_summary: String(error).slice(0, 1000),
      checkpoint: { source: SOURCE_KEY, phase: 'failed', offset }
    }).catch(() => {});
    throw error;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`AniNova Radar failed: ${error.message}`);
    process.exitCode = 1;
  });
}
