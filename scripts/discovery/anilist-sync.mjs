#!/usr/bin/env node
// AniNova Discovery — AniList multi-source sync (staging only).

import { createClient } from "@supabase/supabase-js";
import { createDiscoveryRpc, createWorks } from "./rpc.mjs";
import { fetchAniListPage, normalizeAniListCandidate, toWorkRow } from "./anilist.mjs";
import { findDuplicate, deduplicateCandidates } from "./dedup.mjs";

const PROJECT_REF = "lbuqkcwlvqfyfzwgokdu";
const SOURCE_KEY = "anilist";
const LIMIT_PER_TYPE = 50;

function getConfig() {
  const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || "").trim();
  const key = String(process.env.SUPABASE_SERVICE_KEY || "").trim();
  if (!url || !key) throw new Error("Missing staging Supabase URL or service key.");
  const parsed = new URL(url);
  if (parsed.hostname !== PROJECT_REF + ".supabase.co") throw new Error("Refusing to run against non-staging project.");
  return { url: parsed.origin, key };
}

async function main() {
  const config = getConfig();
  const supabase = createClient(config.url, config.key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const db = createDiscoveryRpc(supabase);
  const call = db;

  // Load existing works for dedup
  const existing = [];
  // findWorks requires 1..200 keys; skip for initial load
  console.log("Existing works (sample):", existing.length);

  // Actually, findWorks needs canonical keys. Let me load all works via RPC.
  // For now, we'll just create works and rely on DB constraints for dedup.

  let totalCreated = 0;
  let totalSkipped = 0;
  let totalDuplicates = 0;

  for (const mediaType of ["anime", "manga"]) {
    let page = 1;
    let hasNext = true;
    let typeCreated = 0;

    while (hasNext && typeCreated < LIMIT_PER_TYPE) {
      try {
        const result = await fetchAniListPage({ mediaType, page, perPage: 25 });
        const candidates = result.items
          .map((item) => normalizeAniListCandidate(item, mediaType))
          .filter(Boolean);

        // Convert to work rows
        const rows = candidates.map(toWorkRow);

        // Create works (DB handles dedup via canonical_key unique constraint)
        try {
          const inserted = await createWorks(call, SOURCE_KEY, rows);
          const created = Array.isArray(inserted) ? inserted.length : 0;
          totalCreated += created;
          typeCreated += created;
          totalSkipped += candidates.length - created;
        } catch (e) {
          console.warn("Batch create failed:", e.message);
          totalSkipped += candidates.length;
        }

        hasNext = result.hasNextPage && (page * 25 < LIMIT_PER_TYPE * 2);
        page++;

        await new Promise((r) => setTimeout(r, 1000));
      } catch (e) {
        console.error("AniList fetch failed:", e.message);
        break;
      }
    }

    console.log(`${mediaType}: created ${typeCreated}`);
  }

  console.log(JSON.stringify({ source: SOURCE_KEY, total_created: totalCreated, total_skipped: totalSkipped }, null, 2));
}

main().catch((e) => {
  console.error("AniList sync failed:", e.message);
  process.exit(1);
});
