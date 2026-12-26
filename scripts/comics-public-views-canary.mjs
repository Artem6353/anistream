#!/usr/bin/env node
/**
 * Stage 3 remote canary for the nine public Comics views (staging only).
 *
 * What it proves through real PostgREST:
 *   1. anon can read every comic_public_* view (HTTP 200 + JSON array);
 *   2. anon still gets no direct read of public.comic_works (HTTP 401 + 42501).
 *
 * It uses only the public anon key and only against the staging project host.
 * The key is read after the host check, stays in request headers and is never
 * printed. A failure exits with code 1 and emits a GitHub `::error::` line.
 *
 * Usage:
 *   COMICS_CANARY_SUPABASE_ANON_KEY=... node scripts/comics-public-views-canary.mjs
 *   COMICS_CANARY_SUPABASE_URL=https://lbuqkcwlvqfyfzwgokdu.supabase.co
 */
import { appendFileSync } from 'node:fs';

const STAGING_HOST = 'lbuqkcwlvqfyfzwgokdu.supabase.co';
const STAGING_ORIGIN = `https://${STAGING_HOST}`;
const DEFAULT_URL = STAGING_ORIGIN;
const TIMEOUT_MS = 15_000;

/* Read path order: the main works view goes first, so a failure there is the headline. */
const PUBLIC_VIEWS = [
  'comic_public_works',
  'comic_public_chapters',
  'comic_public_catalog',
  'comic_public_adaptations',
  'comic_public_kind_counts',
  'comic_public_genre_counts',
  'comic_public_aliases',
  'comic_public_credits',
  'comic_public_relations',
];

function fail(message) {
  const error = new Error(message);
  error.canaryFatal = true;
  throw error;
}

function resolveBaseUrl(raw) {
  const candidate = (raw ?? '').trim() || DEFAULT_URL;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    fail(`refusing to run: COMICS_CANARY_SUPABASE_URL is not a valid URL (staging host only)`);
  }
  if (
    url.protocol !== 'https:' ||
    url.origin !== STAGING_ORIGIN ||
    url.username !== '' ||
    url.password !== '' ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    fail(
      `refusing to run: COMICS_CANARY_SUPABASE_URL must be the staging origin ${STAGING_ORIGIN} (not another host/protocol/port/path)`,
    );
  }
  return STAGING_ORIGIN;
}

async function get(url, key, { accept = 'application/json' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Accept: accept,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

function safeBody(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

async function checkView(view, key) {
  const url = `${STAGING_ORIGIN}/rest/v1/${encodeURIComponent(view)}?select=*&limit=1`;
  try {
    const response = await get(url, key);
    const body = await response.text();
    if (response.status !== 200) {
      return {
        name: view,
        ok: false,
        detail: `HTTP ${response.status} (expected 200): ${safeBody(body)}`,
      };
    }
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { name: view, ok: false, detail: `HTTP 200 but body is not JSON` };
    }
    if (!Array.isArray(parsed)) {
      return { name: view, ok: false, detail: `HTTP 200 but body is not a JSON array` };
    }
    return { name: view, ok: true, detail: `HTTP 200, rows=${parsed.length}` };
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `timeout after ${TIMEOUT_MS} ms` : `fetch failed: ${error?.message ?? error}`;
    return { name: view, ok: false, detail: reason };
  }
}

async function checkBaseTableClosed(key) {
  const url = `${STAGING_ORIGIN}/rest/v1/comic_works?select=id&limit=1`;
  try {
    const response = await get(url, key);
    const body = await response.text();
    if (response.status !== 401) {
      return {
        name: 'comic_works direct read (must be denied)',
        ok: false,
        detail: `HTTP ${response.status} (expected 401): ${safeBody(body)}`,
      };
    }
    if (!body.includes('42501')) {
      return {
        name: 'comic_works direct read (must be denied)',
        ok: false,
        detail: `HTTP 401 but body has no 42501 code: ${safeBody(body)}`,
      };
    }
    return {
      name: 'comic_works direct read (must be denied)',
      ok: true,
      detail: `HTTP 401, SQLSTATE 42501`,
    };
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `timeout after ${TIMEOUT_MS} ms` : `fetch failed: ${error?.message ?? error}`;
    return { name: 'comic_works direct read (must be denied)', ok: false, detail: reason };
  }
}

function writeSummary(lines) {
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (!target) return;
  try {
    appendFileSync(target, `${lines.join('\n')}\n`, 'utf8');
  } catch (error) {
    console.error(`::warning::could not write GITHUB_STEP_SUMMARY: ${error?.message ?? error}`);
  }
}

async function main() {
  /* Host check goes first: a non-staging target is refused before the key is even read. */
  resolveBaseUrl(process.env.COMICS_CANARY_SUPABASE_URL);

  const key = (process.env.COMICS_CANARY_SUPABASE_ANON_KEY ?? '').trim();
  if (!key) {
    fail('COMICS_CANARY_SUPABASE_ANON_KEY is not set; refusing to run the staging canary');
  }

  const results = [];
  for (const view of PUBLIC_VIEWS) {
    results.push(await checkView(view, key));
  }
  results.push(await checkBaseTableClosed(key));

  const failed = results.filter((result) => !result.ok);
  const timestamp = new Date().toISOString();
  const summaryLines = [
    `### Comics public views canary (staging)`,
    ``,
    `Checked at ${timestamp} against \`${STAGING_HOST}\` via PostgREST as \`anon\`.`,
    ``,
    `| Check | Result | Detail |`,
    `| --- | --- | --- |`,
    ...results.map(
      (result) =>
        `| \`${result.name}\` | ${result.ok ? 'PASS' : 'FAIL'} | ${String(result.detail).replace(/\|/g, '\\|')} |`,
    ),
  ];
  writeSummary(summaryLines);

  for (const result of results) {
    const line = `${result.ok ? 'PASS' : 'FAIL'} ${result.name}: ${result.detail}`;
    if (result.ok) console.log(line);
    else console.error(line);
  }

  if (failed.length > 0) {
    fail(
      `${failed.length} of ${results.length} canary checks failed: ${failed
        .map((result) => result.name)
        .join(', ')}`,
    );
  }
  console.log(`OK: all ${results.length} staging canary checks passed`);
}

main().catch((error) => {
  const message = String(error?.message ?? error).replace(/\s+/g, ' ').trim();
  console.error(`::error::${message}`);
  process.exitCode = 1;
});
