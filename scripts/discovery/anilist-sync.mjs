#!/usr/bin/env node
// AniNova Discovery — AniList phase runner (staging only).
//
// Small, terms-aware wrapper around radar.mjs runAniListPhase: it runs the SAME
// pipeline as the AniList phase of scripts/discovery/radar.mjs
// (fetch -> normalizeAniListCandidate -> persistCandidateBatch through the
// 12 discovery_rpc_* functions), never performs direct table writes, and stops
// BEFORE any external request unless discovery.sources has an approved row for
// source_key = 'anilist' (terms_review_status = approved, metadata_allowed = true,
// direct_api_allowed = true, language_availability_allowed = false).
//
// Cursor: the shared search_state cursor keys
//   cursor.anilist_next, cursor["anilist:<type>:page"], cursor["anilist:<type>:has_next"]
// so an interrupted or repeated run resumes where the previous one stopped.
//
// The normal entry point is:  node scripts/discovery/radar.mjs
// This script exists for resuming ONLY the AniList phase without touching the
// Wikidata cursors.

import { createClient } from "@supabase/supabase-js";
import {
  ANILIST_SOURCE_KEY,
  getConfig,
  loadSearchState,
  requireApprovedSource,
  runAniListPhase,
  saveSearchState,
  updateRun,
} from "./radar.mjs";
import { createDiscoveryRpc, createRun } from "./rpc.mjs";

async function main() {
  const config = getConfig();
  const supabase = createClient(config.url, config.key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { "X-AniNova-Discovery": "metadata-only" } },
  });
  const db = createDiscoveryRpc(supabase);

  // Gate BEFORE any external request.
  await requireApprovedSource(db, ANILIST_SOURCE_KEY);

  let state = await loadSearchState(db);
  const attempts = Number(state && state.attempts ? state.attempts : 0) + 1;
  const cursor = { ...((state && state.cursor) || {}) };
  state = await saveSearchState(db, state, cursor, "partial", null, attempts);

  const runId = await createRun(db, ANILIST_SOURCE_KEY, 6, {
    source: ANILIST_SOURCE_KEY,
    phase: "anilist_started",
    cursors: cursor,
    target: 100,
  });

  const stats = { recordsSeen: 0, created: 0, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, requestsUsed: 0, rateLimited: 0, errors: [] };
  const onError = (message) => { stats.errors.push(message); };
  try {
    const outcome = await runAniListPhase(db, {
      cursor,
      observedAt: () => new Date().toISOString(),
      onRequest: () => { stats.requestsUsed += 1; },
      onRetry: ({ status, reason }) => {
        if (status === 429) stats.rateLimited += 1;
        console.warn("AniList retry: " + reason + (status ? " HTTP " + status : ""));
      },
      onError,
      onBatch: (_mediaType, itemsSeen, candidateCount, persisted) => {
        const rejected = Math.max(0, itemsSeen - candidateCount);
        stats.recordsSeen += itemsSeen - rejected;
        stats.invalid += rejected + persisted.invalid;
        stats.created += persisted.created;
        stats.updated += persisted.updated;
        stats.duplicates += persisted.duplicates;
        stats.exact += persisted.exact;
        stats.merged += persisted.merged;
        stats.strong += persisted.strong;
        stats.ambiguous += persisted.ambiguous;
      },
      saveCheckpoint: async () => {
        state = await saveSearchState(db, state, cursor, "partial", null, attempts);
      },
    });
    const status = stats.errors.length ? "partial" : outcome.status;
    await saveSearchState(db, state, cursor, "partial", stats.errors.join("; ") || null, attempts);
    await updateRun(db, runId, {
      status,
      finished_at: new Date().toISOString(),
      requests_used: stats.requestsUsed,
      records_seen: stats.recordsSeen,
      works_created: stats.created,
      duplicates_skipped: stats.duplicates,
      rate_limited: stats.rateLimited,
      checkpoint: { source: ANILIST_SOURCE_KEY, phase: "anilist", cursors: cursor, counts: stats },
      error_summary: stats.errors.length ? stats.errors.join("; ").slice(0, 1000) : null,
    });
    console.log(JSON.stringify({ source: ANILIST_SOURCE_KEY, status, ...stats }, null, 2));
    if (status !== "completed") process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateRun(db, runId, {
      status: "failed",
      finished_at: new Date().toISOString(),
      requests_used: stats.requestsUsed,
      records_seen: stats.recordsSeen,
      works_created: stats.created,
      duplicates_skipped: stats.duplicates,
      rate_limited: stats.rateLimited,
      checkpoint: { source: ANILIST_SOURCE_KEY, phase: "failed", cursors: cursor },
      error_summary: message.slice(0, 1000),
    }).catch(() => {});
    throw error;
  }
}

main().catch((error) => {
  console.error("AniList sync failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
