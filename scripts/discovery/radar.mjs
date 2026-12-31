import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { allocateGroupLimits, buildWikidataQuery, DISCOVERY_GROUPS, fetchWikidataPage } from "./wikidata.mjs";
import { buildAniListQuery, fetchAniListPage, normalizeAniListCandidate } from "./anilist.mjs";
import { findDuplicate, deduplicateCandidates } from "./dedup.mjs";
import {
  createDiscoveryRpc,
  createObservations,
  createRun,
  createWorks,
  findObservations,
  findWorks,
  getSourceRow,
  loadSearchState as loadSearchStateRpc,
  saveSearchState as saveSearchStateRpc,
  touchWorks,
  updateRun as updateRunRpc,
} from "./rpc.mjs";

const PROJECT_REF = "lbuqkcwlvqfyfzwgokdu";
const SOURCE_KEY = "wikidata";
const PAGE_SIZE = 100;
const RUN_BUDGET_MS = 14 * 60 * 1000;
const USER_AGENT = "AniNovaRadar/1.0 (https://github.com/Artem6353/anistream)";
const SEARCH_STATE_NEXT_ACTION = "Continue the per-domain Wikidata QID cursors; corroborate candidates with primary sources; do not infer RU availability, rights, chapters, or reader eligibility.";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function argValue(name, fallback) {
  const prefix = "--" + name + "=";
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf("--" + name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
function getConfig() {
  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "").trim();
  const key = String(process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!url || !key) throw new Error("Radar requires staging Supabase URL and SUPABASE_SERVICE_KEY.");
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error("Supabase URL is invalid."); }
  if (parsed.protocol !== "https:" || parsed.hostname !== PROJECT_REF + ".supabase.co") {
    throw new Error("Refusing to run Radar against a non-staging Supabase project. Expected ref " + PROJECT_REF + ".");
  }
  return { url: parsed.origin, key };
}
function getLimit() {
  const value = Number(argValue("limit", process.env.RADAR_LIMIT || "300"));
  if (!Number.isInteger(value) || value < 200 || value > 500) throw new Error("RADAR_LIMIT must be an integer from 200 to 500.");
  return value;
}
const sha256 = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function cleanText(value, max = 500) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}
function toWorkRow(candidate) {
  return {
    canonical_key: candidate.canonicalKey,
    media_type: candidate.mediaType,
    part_kind: "main",
    title_primary: candidate.titlePrimary,
    title_original: cleanText(candidate.titleOriginal),
    title_ru: cleanText(candidate.titleRu),
    title_en: cleanText(candidate.titleEn),
    release_status: "unknown",
    metadata_status: "needs_review",
    publication_review_status: "pending_review",
    source_key: SOURCE_KEY,
    source_url: candidate.sourceUrl,
    confidence: 0.6,
    metadata: candidate.metadata,
  };
}
function toObservation(candidate, workId, observedAt) {
  const payload = {
    wikidata_qid: candidate.qid,
    media_type: candidate.mediaType,
    title_primary: candidate.titlePrimary,
    title_ru: candidate.titleRu,
    title_en: candidate.titleEn,
    title_original: candidate.titleOriginal,
    description_ru: candidate.descriptionRu,
    description_en: candidate.descriptionEn,
    published_at: candidate.publishedAt,
    source_license: "CC0",
    source_scope: "metadata_only",
  };
  return {
    entity_type: "work", entity_id: workId, source_key: SOURCE_KEY,
    source_item_key: candidate.qid, source_url: candidate.sourceUrl,
    payload_hash: sha256(payload), observed_payload: payload, observed_at: observedAt,
  };
}
// `call` below is the function returned by createDiscoveryRpc(supabase): every
// database operation goes through public.discovery_rpc_* (see ./rpc.mjs).
async function requireApprovedSource(call) {
  const data = await getSourceRow(call, SOURCE_KEY);
  if (!data || data.terms_review_status !== "approved" || data.metadata_allowed !== true || data.direct_api_allowed !== true) {
    throw new Error("Wikidata is not approved for metadata discovery in discovery.sources; stopped before external requests.");
  }
  if (data.language_availability_allowed === true) {
    throw new Error("Wikidata must not assert language availability; disable language_availability_allowed before running.");
  }
}
async function loadSearchState(call) {
  return loadSearchStateRpc(call, SOURCE_KEY);
}
/**
 * @param {unknown} call
 * @param {{ id?: string, attempts?: number, cursor?: Record<string, unknown> } | null} state
 * @param {Record<string, unknown>} cursor
 * @param {string} status
 * @param {string | null} [errorMessage]
 * @param {number | null} [attempts]
 */
async function saveSearchState(call, state, cursor, status, errorMessage = null, attempts = null) {
  return saveSearchStateRpc(call, SOURCE_KEY, state, cursor, status, errorMessage, attempts, SEARCH_STATE_NEXT_ACTION);
}
async function persistCandidateBatch(call, candidates, observedAt) {
  const rawUnique = [...new Map(candidates.map((row) => [row.qid, row])).values()];
  const valid = rawUnique.filter((row) => row.titlePrimary);
  if (!valid.length) return { created: 0, updated: 0, duplicates: 0, invalid: rawUnique.length };

  const keys = valid.map((row) => row.canonicalKey);
  const existingRows = await findWorks(call, keys);
  const existing = new Map(existingRows.map((row) => [row.canonical_key, row]));
  const newCandidates = valid.filter((row) => !existing.has(row.canonicalKey));
  let insertedRows = [];
  if (newCandidates.length) {
    insertedRows = await createWorks(call, SOURCE_KEY, newCandidates.map(toWorkRow));
  }
  const workIds = new Map(existingRows.map((row) => [row.canonical_key, row.id]));
  for (const row of insertedRows) workIds.set(row.canonical_key, row.id);

  if (existingRows.length) {
    await touchWorks(call, existingRows.map((row) => row.id), observedAt);
  }

  const observationRows = valid.map((candidate) => toObservation(candidate, workIds.get(candidate.canonicalKey), observedAt))
    .filter((row) => row.entity_id);
  const hashes = observationRows.map((row) => row.payload_hash);
  let existingHashes = new Set();
  if (hashes.length) {
    const found = await findObservations(call, SOURCE_KEY, hashes);
    existingHashes = new Set(found.map((row) => row.payload_hash));
  }
  const newObservations = observationRows.filter((row) => !existingHashes.has(row.payload_hash));
  if (newObservations.length) {
    await createObservations(call, SOURCE_KEY, newObservations);
  }
  const existingKeys = new Set(existingRows.map((row) => row.canonical_key));
  const updated = newObservations.filter((row) => existingKeys.has("wikidata:" + row.source_item_key)).length;
  return {
    created: insertedRows.length,
    updated,
    duplicates: Math.max(0, existingRows.length - updated) + Math.max(0, candidates.length - rawUnique.length),
    invalid: candidates.length - valid.length,
  };
}
async function updateRun(call, runId, values) {
  await updateRunRpc(call, runId, values);
}

async function runRadar() {
  const limit = getLimit();
  const allocations = allocateGroupLimits(limit);
  // Split multi-type groups into individual type queries for Wikidata resilience.
  // Each type gets its own cursor key to avoid one heavy query blocking others.
  const TASKS = [
    { group: "anime", types: [["Q1107", "anime"]], cursorKey: "anime" },
    { group: "comics", types: [["Q8274", "manga"]], cursorKey: "comics:manga:Q8274" },
    { group: "comics", types: [["Q21198342", "manga"]], cursorKey: "comics:manga:Q21198342" },
    { group: "comics", types: [["Q562214", "manhwa"]], cursorKey: "comics:manhwa" },
    { group: "comics", types: [["Q754669", "manhua"]], cursorKey: "comics:manhua:Q754669" },
    { group: "comics", types: [["Q137637896", "manhua"]], cursorKey: "comics:manhua:Q137637896" },
    { group: "comics", types: [["Q7978994", "webtoon"]], cursorKey: "comics:webtoon" },
    { group: "comics", types: [["Q14406742", "comic"]], cursorKey: "comics:comic" },
    { group: "novels", types: [["Q8261", "novel"]], cursorKey: "novels:novel:Q8261" },
    { group: "novels", types: [["Q1667921", "novel"]], cursorKey: "novels:novel:Q1667921" },
    { group: "novels", types: [["Q747381", "light_novel"]], cursorKey: "novels:light_novel" },
    { group: "novels", types: [["Q2552040", "web_novel"]], cursorKey: "novels:web_novel" },
  ];
  const config = getConfig();
  const supabase = createClient(config.url, config.key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "X-AniNova-Discovery": "metadata-only" } },
  });
  // Architecture B: discovery.* is reached only through public.discovery_rpc_*.
  const db = createDiscoveryRpc(supabase);

  await requireApprovedSource(db);
  let state = await loadSearchState(db);
  const attempts = Number(state?.attempts || 0) + 1;
  let cursor = { ...(state?.cursor ?? {}) };
  state = await saveSearchState(db, state, cursor, "partial", null, attempts);

  const requestBudget = Object.values(allocations).reduce((sum, value) => sum + Math.ceil(value / PAGE_SIZE) * 3, 0);
  const runId = await createRun(db, SOURCE_KEY, requestBudget, {
    source: SOURCE_KEY, phase: "started", cursors: cursor, target: limit,
  });

  const deadlineMs = Date.now() + RUN_BUDGET_MS;
  const stats = { recordsSeen: 0, worksCreated: 0, worksUpdated: 0, duplicatesSkipped: 0, invalidCandidates: 0,
    requestsUsed: 0, rateLimited: 0, groupCounts: {}, errors: [] };

  try {
    for (const task of TASKS) {
      const group = task.group;
      const cursorKey = task.cursorKey;
      if (stats.recordsSeen > 0) await sleep(15_000);
      let remaining = Math.ceil(allocations[group] / TASKS.filter(t => t.group === group).length);
      let groupSeen = 0;
      while (remaining > 0) {
        if (Date.now() >= deadlineMs) {
          stats.errors.push(cursorKey + ": discovery run deadline reached; resume from checkpoint.");
          break;
        }
        const pageLimit = Math.min(PAGE_SIZE, remaining);
        const query = buildWikidataQuery({ group, types: task.types, afterQid: cursor[cursorKey] ?? null, limit: pageLimit });
        let candidates;
        try {
          candidates = await fetchWikidataPage({
            query, userAgent: USER_AGENT, deadlineMs,
            onRequest: () => { stats.requestsUsed += 1; },
            onRetry: ({ status, reason }) => {
              if (status === 429) stats.rateLimited += 1;
              console.warn(`Wikidata retry (${cursorKey}): ${reason}${status ? " HTTP " + status : ""}`);
            },
          });
        } catch (error) {
          stats.errors.push(cursorKey + ": " + (error instanceof Error ? error.message : String(error)));
          break;
        }
        if (!candidates.length) { cursor[cursorKey] = null; break; }

        const page = [...new Map(candidates.map((row) => [row.qid, row])).values()];
        const persisted = await persistCandidateBatch(db, page, new Date().toISOString());
        stats.recordsSeen += page.length;
        stats.worksCreated += persisted.created;
        stats.worksUpdated += persisted.updated;
        stats.duplicatesSkipped += persisted.duplicates;
        stats.invalidCandidates += persisted.invalid;
        groupSeen += page.length;
        remaining -= page.length;
        cursor[cursorKey] = page.at(-1)?.qid ?? cursor[cursorKey] ?? null;

        state = await saveSearchState(db, state, cursor, "partial", null, attempts);
        await updateRun(db, runId, {
          requests_used: stats.requestsUsed, records_seen: stats.recordsSeen, works_created: stats.worksCreated,
          duplicates_skipped: stats.duplicatesSkipped, rate_limited: stats.rateLimited,
          checkpoint: {
            source: SOURCE_KEY, phase: "collecting", cursors: cursor, target: limit,
            counts: { records_seen: stats.recordsSeen, works_created: stats.worksCreated,
              works_updated: stats.worksUpdated, duplicates_skipped: stats.duplicatesSkipped,
              invalid_candidates: stats.invalidCandidates },
          },
        });

        if (page.length < pageLimit) { cursor[cursorKey] = null; break; }
        if (remaining > 0) await sleep(5_000);
      }
      stats.groupCounts[cursorKey] = groupSeen;
    }


    // === AniList phase (multi-source) ===
    const anilistMediaTypes = ['anime', 'manga'];
    for (const mt of anilistMediaTypes) {
      if (Date.now() >= deadlineMs) {
        stats.errors.push('anilist:' + mt + ': discovery run deadline reached.');
        break;
      }
      const cursorKey = 'anilist:' + mt;
      let page = 1;
      let hasMore = true;
      let groupSeen = 0;
      while (hasMore && groupSeen < 50) {
        if (Date.now() >= deadlineMs) break;
        try {
          const result = await fetchAniListPage({ mediaType: mt, page, perPage: 50 });
          if (!result.items.length) break;

          const candidates = result.items
            .map(item => normalizeAniListCandidate(item, mt))
            .filter(Boolean);

          const keys = candidates.map(c => c.canonicalKey);
          const existingRows = await findWorks(db, keys);
          const existingKeySet = new Set(existingRows.map(r => r.canonical_key));
          const newCandidates = candidates.filter(c => !existingKeySet.has(c.canonicalKey));

          if (newCandidates.length) {
            await createWorks(db, 'anilist', newCandidates.map(c => ({
              canonical_key: c.canonicalKey,
              media_type: c.mediaType,
              part_kind: 'main',
              title_primary: c.titlePrimary,
              title_original: c.titleOriginal,
              title_ru: c.titleRu,
              title_en: c.titleEn,
              release_status: 'unknown',
              metadata_status: 'needs_review',
              publication_review_status: 'pending_review',
              source_key: 'anilist',
              source_url: c.sourceUrl,
              confidence: 0.7,
              metadata: c.metadata,
            })));
            stats.worksCreated += newCandidates.length;
          }

          stats.recordsSeen += candidates.length;
          stats.duplicatesSkipped += (candidates.length - newCandidates.length);
          groupSeen += candidates.length;
          hasMore = result.hasNextPage && groupSeen < 50;
          page++;
          await new Promise(r => setTimeout(r, 1000));
        } catch (error) {
          stats.errors.push('anilist:' + mt + ': ' + (error instanceof Error ? error.message : String(error)));
          break;
        }
      }
      stats.groupCounts[cursorKey] = groupSeen;
    }

    const status = stats.errors.length ? "partial" : "completed";
    const summary = {
      source: SOURCE_KEY, target: limit, records_seen: stats.recordsSeen, works_created: stats.worksCreated,
      works_updated_observations: stats.worksUpdated, duplicates_skipped: stats.duplicatesSkipped,
      invalid_candidates: stats.invalidCandidates, requests_used: stats.requestsUsed,
      group_counts: stats.groupCounts, errors: stats.errors, metadata_only: true,
      ru_availability_checked: false, rights_checked: false, public_catalog_written: false,
    };
    state = await saveSearchState(db, state, cursor, "partial", stats.errors.join("; ") || null, attempts);
    await updateRun(db, runId, {
      status, finished_at: new Date().toISOString(), requests_used: stats.requestsUsed,
      records_seen: stats.recordsSeen, works_created: stats.worksCreated,
      duplicates_skipped: stats.duplicatesSkipped, rate_limited: stats.rateLimited,
      checkpoint: { source: SOURCE_KEY, phase: status, cursors: cursor, counts: summary },
      error_summary: stats.errors.length ? stats.errors.join("; ").slice(0, 1000) : null,
    });
    console.log("AniNova Radar summary:", JSON.stringify(summary));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const fs = await import("node:fs/promises");
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, [
        "## AniNova Radar (Wikidata, metadata-only)", "", "| Metric | Value |", "|---|---:|",
        `| Target | ${limit} |`, `| Records seen | ${stats.recordsSeen} |`,
        `| Works created | ${stats.worksCreated} |`, `| New metadata observations | ${stats.worksUpdated} |`,
        `| Duplicates skipped | ${stats.duplicatesSkipped} |`, `| Requests used | ${stats.requestsUsed} |`,
        `| Rate-limited retries | ${stats.rateLimited} |`, `| Result | ${status} |`, "",
        "This pass writes only to discovery.*. It does not assert RU availability, rights, reader eligibility, or publish to the public catalog.", "",
      ].join("\n") + "\n");
    }
    if (stats.errors.length) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await saveSearchState(db, state, cursor, "partial", message, attempts).catch(() => {});
    await updateRun(db, runId, {
      status: "failed", finished_at: new Date().toISOString(), requests_used: stats.requestsUsed,
      records_seen: stats.recordsSeen, works_created: stats.worksCreated,
      duplicates_skipped: stats.duplicatesSkipped, rate_limited: stats.rateLimited,
      checkpoint: { source: SOURCE_KEY, phase: "failed", cursors: cursor },
      error_summary: message.slice(0, 1000),
    }).catch(() => {});
    throw error;
  }
}
export {
  cleanText,
  getConfig,
  getLimit,
  loadSearchState,
  persistCandidateBatch,
  requireApprovedSource,
  runRadar,
  saveSearchState,
  toObservation,
  toWorkRow,
  updateRun,
};

// Run only when executed directly (`node scripts/discovery/radar.mjs`), not when
// imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRadar().catch((error) => {
    console.error("AniNova Radar failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
