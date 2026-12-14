import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { allocateGroupLimits, buildWikidataQuery, DISCOVERY_GROUPS, fetchWikidataPage } from "./wikidata.mjs";

const PROJECT_REF = "lbuqkcwlvqfyfzwgokdu";
const SOURCE_KEY = "wikidata";
const PAGE_SIZE = 100;
const RUN_BUDGET_MS = 14 * 60 * 1000;
const USER_AGENT = "AniNovaRadar/1.0 (https://github.com/Artem6353/anistream)";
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
async function requireApprovedSource(db) {
  const { data, error } = await db.from("sources")
    .select("source_key,terms_review_status,metadata_allowed,language_availability_allowed,direct_api_allowed")
    .eq("source_key", SOURCE_KEY).limit(1).maybeSingle();
  if (error) throw new Error("Cannot verify discovery source permissions: " + error.message);
  if (!data || data.terms_review_status !== "approved" || data.metadata_allowed !== true || data.direct_api_allowed !== true) {
    throw new Error("Wikidata is not approved for metadata discovery in discovery.sources; stopped before external requests.");
  }
  if (data.language_availability_allowed === true) {
    throw new Error("Wikidata must not assert language availability; disable language_availability_allowed before running.");
  }
}
async function loadSearchState(db) {
  const { data, error } = await db.from("search_state")
    .select("id,cursor,attempts")
    .eq("scope_type", "global").is("scope_id", null).eq("source_key", SOURCE_KEY)
    .order("updated_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw new Error("Cannot load discovery checkpoint: " + error.message);
  return data ?? null;
}
async function saveSearchState(db, state, cursor, status, errorMessage = null, attempts = null) {
  const now = new Date();
  const row = {
    scope_type: "global", scope_id: null, source_key: SOURCE_KEY,
    coverage_status: status, cursor,
    attempts: attempts ?? Number(state?.attempts || 0),
    last_checked_at: now.toISOString(),
    next_check_at: new Date(now.getTime() + 6 * 60 * 60 * 1000).toISOString(),
    last_error: errorMessage ? String(errorMessage).slice(0, 500) : null,
    next_action: "Continue the per-domain Wikidata QID cursors; corroborate candidates with primary sources; do not infer RU availability, rights, chapters, or reader eligibility.",
    updated_at: now.toISOString(),
  };
  const query = state?.id
    ? db.from("search_state").update(row).eq("id", state.id).select("id,attempts").single()
    : db.from("search_state").insert(row).select("id,attempts").single();
  const { data, error } = await query;
  if (error) throw new Error("Cannot persist discovery checkpoint: " + error.message);
  return data;
}
async function persistCandidateBatch(db, candidates, observedAt) {
  const rawUnique = [...new Map(candidates.map((row) => [row.qid, row])).values()];
  const valid = rawUnique.filter((row) => row.titlePrimary);
  if (!valid.length) return { created: 0, updated: 0, duplicates: 0, invalid: rawUnique.length };

  const keys = valid.map((row) => row.canonicalKey);
  const { data: existingRowsRaw, error: existingError } = await db.from("works").select("id,canonical_key").in("canonical_key", keys);
  if (existingError) throw new Error("Cannot check discovery duplicates: " + existingError.message);
  const existingRows = existingRowsRaw ?? [];
  const existing = new Map(existingRows.map((row) => [row.canonical_key, row]));
  const newCandidates = valid.filter((row) => !existing.has(row.canonicalKey));
  let insertedRows = [];
  if (newCandidates.length) {
    const { data, error } = await db.from("works").insert(newCandidates.map(toWorkRow)).select("id,canonical_key");
    if (error) throw new Error("Cannot insert discovery candidates: " + error.message);
    insertedRows = data ?? [];
  }
  const workIds = new Map(existingRows.map((row) => [row.canonical_key, row.id]));
  for (const row of insertedRows) workIds.set(row.canonical_key, row.id);

  if (existingRows.length) {
    const { error } = await db.from("works").update({ last_seen_at: observedAt, updated_at: observedAt }).in("id", existingRows.map((row) => row.id));
    if (error) throw new Error("Cannot refresh discovery last-seen markers: " + error.message);
  }

  const observationRows = valid.map((candidate) => toObservation(candidate, workIds.get(candidate.canonicalKey), observedAt))
    .filter((row) => row.entity_id);
  const hashes = observationRows.map((row) => row.payload_hash);
  let existingHashes = new Set();
  if (hashes.length) {
    const { data, error } = await db.from("observations").select("payload_hash").eq("source_key", SOURCE_KEY).in("payload_hash", hashes);
    if (error) throw new Error("Cannot check discovery observations: " + error.message);
    existingHashes = new Set((data ?? []).map((row) => row.payload_hash));
  }
  const newObservations = observationRows.filter((row) => !existingHashes.has(row.payload_hash));
  if (newObservations.length) {
    const { error } = await db.from("observations").insert(newObservations);
    if (error) throw new Error("Cannot persist discovery observations: " + error.message);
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
async function updateRun(db, runId, values) {
  const { error } = await db.from("runs").update(values).eq("id", runId);
  if (error) throw new Error("Cannot update discovery run: " + error.message);
}

async function runRadar() {
  const limit = getLimit();
  const allocations = allocateGroupLimits(limit);
  const config = getConfig();
  const supabase = createClient(config.url, config.key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "X-AniNova-Discovery": "metadata-only" } },
  });
  const db = supabase.schema("discovery");

  await requireApprovedSource(db);
  let state = await loadSearchState(db);
  const attempts = Number(state?.attempts || 0) + 1;
  let cursor = { ...(state?.cursor ?? {}) };
  state = await saveSearchState(db, state, cursor, "partial", null, attempts);

  const requestBudget = Object.values(allocations).reduce((sum, value) => sum + Math.ceil(value / PAGE_SIZE) * 3, 0);
  const { data: runRow, error: runError } = await db.from("runs").insert({
    domain: "all", status: "running", request_budget: requestBudget, requests_used: 0, records_seen: 0,
    franchises_created: 0, works_created: 0, installments_created: 0,
    duplicates_skipped: 0, sources_blocked: 0, rate_limited: 0,
    checkpoint: { source: SOURCE_KEY, phase: "started", cursors: cursor, target: limit },
  }).select("id").single();
  if (runError || !runRow?.id) throw new Error("Cannot create discovery run: " + (runError?.message || "missing run id"));

  const deadlineMs = Date.now() + RUN_BUDGET_MS;
  const stats = { recordsSeen: 0, worksCreated: 0, worksUpdated: 0, duplicatesSkipped: 0, invalidCandidates: 0,
    requestsUsed: 0, rateLimited: 0, groupCounts: {}, errors: [] };

  try {
    for (const group of DISCOVERY_GROUPS) {
      let remaining = allocations[group];
      let groupSeen = 0;
      while (remaining > 0) {
        if (Date.now() >= deadlineMs) {
          stats.errors.push(group + ": discovery run deadline reached; resume from checkpoint.");
          break;
        }
        const pageLimit = Math.min(PAGE_SIZE, remaining);
        const query = buildWikidataQuery({ group, afterQid: cursor[group] ?? null, limit: pageLimit });
        let candidates;
        try {
          candidates = await fetchWikidataPage({
            query, userAgent: USER_AGENT, deadlineMs,
            onRequest: () => { stats.requestsUsed += 1; },
            onRetry: ({ status, reason }) => {
              if (status === 429) stats.rateLimited += 1;
              console.warn(`Wikidata retry (${group}): ${reason}${status ? " HTTP " + status : ""}`);
            },
          });
        } catch (error) {
          stats.errors.push(group + ": " + (error instanceof Error ? error.message : String(error)));
          break;
        }
        if (!candidates.length) { cursor[group] = null; break; }

        const page = [...new Map(candidates.map((row) => [row.qid, row])).values()];
        const persisted = await persistCandidateBatch(db, page, new Date().toISOString());
        stats.recordsSeen += page.length;
        stats.worksCreated += persisted.created;
        stats.worksUpdated += persisted.updated;
        stats.duplicatesSkipped += persisted.duplicates;
        stats.invalidCandidates += persisted.invalid;
        groupSeen += page.length;
        remaining -= page.length;
        cursor[group] = page.at(-1)?.qid ?? cursor[group] ?? null;

        state = await saveSearchState(db, state, cursor, "partial", null, attempts);
        await updateRun(db, runRow.id, {
          requests_used: stats.requestsUsed, records_seen: stats.recordsSeen, works_created: stats.worksCreated,
          duplicates_skipped: stats.duplicatesSkipped, rate_limited: stats.rateLimited,
          checkpoint: {
            source: SOURCE_KEY, phase: "collecting", cursors: cursor, target: limit,
            counts: { records_seen: stats.recordsSeen, works_created: stats.worksCreated,
              works_updated: stats.worksUpdated, duplicates_skipped: stats.duplicatesSkipped,
              invalid_candidates: stats.invalidCandidates },
          },
        });

        if (page.length < pageLimit) { cursor[group] = null; break; }
        if (remaining > 0) await sleep(2_000);
      }
      stats.groupCounts[group] = groupSeen;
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
    await updateRun(db, runRow.id, {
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
    await updateRun(db, runRow.id, {
      status: "failed", finished_at: new Date().toISOString(), requests_used: stats.requestsUsed,
      records_seen: stats.recordsSeen, works_created: stats.worksCreated,
      duplicates_skipped: stats.duplicatesSkipped, rate_limited: stats.rateLimited,
      checkpoint: { source: SOURCE_KEY, phase: "failed", cursors: cursor },
      error_summary: message.slice(0, 1000),
    }).catch(() => {});
    throw error;
  }
}
runRadar().catch((error) => {
  console.error("AniNova Radar failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
