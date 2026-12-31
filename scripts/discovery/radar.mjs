import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { allocateGroupLimits, buildWikidataQuery, fetchWikidataPage } from "./wikidata.mjs";
import { fetchAniListPage, normalizeAniListCandidate, toWorkRow as toAniListWorkRow } from "./anilist.mjs";
import {
  buildMergePatch,
  deriveIdentities,
  identityList,
  matchDecision,
  mediaFamily,
  SOURCE_CONFIDENCE,
} from "./dedup.mjs";
import {
  createDiscoveryRpc,
  createObservations,
  createRun,
  createWorks,
  findObservations,
  findWorks,
  getSourceRow,
  loadSearchState as loadSearchStateRpc,
  mergeWorks,
  resolveWorks,
  saveSearchState as saveSearchStateRpc,
  touchWorks,
  updateRun as updateRunRpc,
} from "./rpc.mjs";

const PROJECT_REF = "lbuqkcwlvqfyfzwgokdu";
const SOURCE_KEY = "wikidata";
const ANILIST_SOURCE_KEY = "anilist";
const PAGE_SIZE = 100;
const RUN_BUDGET_MS = 14 * 60 * 1000;
const USER_AGENT = "AniNovaRadar/1.0 (https://github.com/Artem6353/anistream)";
const SEARCH_STATE_NEXT_ACTION = "Continue the per-domain Wikidata QID cursors; corroborate candidates with primary sources; do not infer RU availability, rights, chapters, or reader eligibility.";
const ANILIST_LIMIT_PER_TYPE = 50;
const MAX_FIND_KEYS = 200;
const MAX_IDENTITIES = 400;
const MAX_WORKS_PER_CREATE = 100;
const MAX_OBSERVATIONS_PER_CREATE = 100;
const MAX_OBSERVATION_HASHES = 200;
const MAX_METADATA_BYTES = 16384;
const DEFAULT_THRESHOLD = 0.82;
const ADDITIONAL_SOURCES = [ANILIST_SOURCE_KEY];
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
function textSize(value) {
  return new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value ?? null)).length;
}
function chunk(items, size) {
  const out = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}
function sourceLabel(sourceKey) {
  if (sourceKey === SOURCE_KEY) return "Wikidata";
  if (sourceKey === ANILIST_SOURCE_KEY) return "AniList";
  return sourceKey;
}

// Gateway mapping: a normalized candidate becomes a discovery.works row. Wikidata
// keeps its historical shape (part_kind main, release_status unknown, confidence 0.6);
// AniList uses the adapter mapping (format part_kind, release status, confidence 0.7).
function toWorkRow(candidate, sourceKeyKey = SOURCE_KEY) {
  if (sourceKeyKey === ANILIST_SOURCE_KEY) return toAniListWorkRow(candidate);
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
    source_key: sourceKeyKey,
    source_url: candidate.sourceUrl,
    confidence: 0.6,
    metadata: candidate.metadata,
  };
}

function sourceItemKeyOf(candidate, sourceKeyKey = SOURCE_KEY) {
  const meta = candidate && typeof candidate.metadata === "object" && candidate.metadata ? candidate.metadata : {};
  if (sourceKeyKey === ANILIST_SOURCE_KEY) {
    return meta.anilist_id ? String(meta.anilist_id) : String(candidate.canonicalKey || "").split(":").pop();
  }
  return candidate.qid ? String(candidate.qid) : String(candidate.canonicalKey || "").split(":").pop();
}

// Observation payloads stay source-scoped. The Wikidata payload is byte-compatible
// with the payloads already stored in staging (same fields => same payload_hash).
function toObservation(candidate, workId, observedAt, sourceKeyKey = SOURCE_KEY) {
  let payload;
  if (sourceKeyKey === ANILIST_SOURCE_KEY) {
    const meta = candidate.metadata && typeof candidate.metadata === "object" ? candidate.metadata : {};
    payload = {
      anilist_id: meta.anilist_id ?? null,
      id_mal: meta.mal_id ?? null,
      media_type: candidate.mediaType,
      title_primary: candidate.titlePrimary,
      title_original: candidate.titleOriginal,
      title_ru: candidate.titleRu,
      title_en: candidate.titleEn,
      description_en: cleanText(candidate.descriptionEn, 2000),
      format: meta.format ?? null,
      season: meta.season ?? null,
      season_year: meta.season_year ?? null,
      start_date: meta.start_date ?? null,
      end_date: meta.end_date ?? null,
      status: meta.status ?? null,
      episodes: meta.episodes ?? null,
      chapters: meta.chapters ?? null,
      volumes: meta.volumes ?? null,
      external_ids: meta.external_ids ?? null,
      source_license: "AniList terms (metadata only)",
      source_scope: "metadata_only",
    };
  } else {
    payload = {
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
  }
  return {
    entity_type: "work",
    entity_id: workId,
    source_key: sourceKeyKey,
    source_item_key: sourceItemKeyOf(candidate, sourceKeyKey),
    source_url: candidate.sourceUrl,
    payload_hash: sha256(payload),
    observed_payload: payload,
    observed_at: observedAt,
  };
}

// The call function below is returned by createDiscoveryRpc(supabase): every
// database operation goes through public.discovery_rpc_* (see ./rpc.mjs).
async function requireApprovedSource(call, sourceKeyKey = SOURCE_KEY) {
  const data = await getSourceRow(call, sourceKeyKey);
  const label = sourceLabel(sourceKeyKey);
  if (!data || data.terms_review_status !== "approved" || data.metadata_allowed !== true || data.direct_api_allowed !== true) {
    throw new Error(label + " is not approved for metadata discovery in discovery.sources; stopped before external requests.");
  }
  if (data.language_availability_allowed === true) {
    throw new Error(label + " must not assert language availability; disable language_availability_allowed before running.");
  }
  return data;
}
function isSourceGateError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("is not approved for metadata discovery") || message.includes("must not assert language availability");
}
async function loadSearchState(call) {
  return loadSearchStateRpc(call, SOURCE_KEY);
}
/**
 * @param {any} call
 * @param {any} state
 * @param {any} cursor
 * @param {string} status
 * @param {string | null} [errorMessage]
 * @param {number | null} [attempts]
 */
async function saveSearchState(call, state, cursor, status, errorMessage = null, attempts = null) {
  return saveSearchStateRpc(call, SOURCE_KEY, state, cursor, status, errorMessage, attempts, SEARCH_STATE_NEXT_ACTION);
}
async function updateRun(call, runId, values) {
  await updateRunRpc(call, runId, values);
}

function candidateKeyOf(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  return candidate.canonicalKey ?? candidate.qid ?? null;
}
// Quality gate before any staging write: canonical key + title + media type + metadata size.
function isValidCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return false;
  if (typeof candidate.canonicalKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{2,399}$/.test(candidate.canonicalKey)) return false;
  if (typeof candidate.mediaType !== "string" || !candidate.mediaType) return false;
  if (typeof candidate.titlePrimary !== "string" || !candidate.titlePrimary.trim() || candidate.titlePrimary.trim().length > 500) return false;
  const metadata = candidate.metadata && typeof candidate.metadata === "object" ? candidate.metadata : {};
  return textSize(metadata) <= MAX_METADATA_BYTES;
}
// The source-scoped identity already encoded by the canonical key (wikidata:Q.. /
// anilist:<type>:<id>). It is checked by works_find and need not be resolved again.
function selfIdentityType(candidate) {
  const canonical = String(candidate.canonicalKey || "");
  if (/^wikidata:Q[1-9][0-9]*$/.test(canonical)) return "wikidata";
  const anilist = canonical.match(/^anilist:(?:(anime|manga):)?[1-9][0-9]*$/);
  if (anilist) {
    const family = anilist[1] ?? (mediaFamily(candidate.mediaType) === "manga" ? "manga" : "anime");
    return "anilist_" + family;
  }
  return null;
}

// Builds metadata for a NEW work row: original adapter metadata + structured
// provenance entry in metadata.sources + optional dedup_review marker.
function withNewWorkMetadata(candidate, sourceKeyKey, observedAt, review = null) {
  const base = candidate.metadata && typeof candidate.metadata === "object" ? candidate.metadata : {};
  const meta = { ...base };
  const identities = identityList(deriveIdentities(candidate));
  const primary = identities.find((entry) => entry.type.indexOf(sourceKeyKey) === 0) ?? identities[0] ?? null;
  const sources = Array.isArray(meta.sources) ? meta.sources.filter((entry) => entry && typeof entry === "object") : [];
  const entry = {
    source: sourceKeyKey,
    external_id: primary ? primary.value : null,
    external_type: primary ? primary.type : null,
    source_url: candidate.sourceUrl ?? meta.source_url ?? null,
    fetched_at: observedAt ?? meta.fetched_at ?? null,
    language: candidate.titleRu ? "ru" : candidate.titleEn ? "en" : null,
    confidence: SOURCE_CONFIDENCE[sourceKeyKey] ?? 0.6,
  };
  const provenanceKey = (value) => [value.source, value.external_type, value.external_id, value.source_url].join("|");
  if (!sources.some((value) => provenanceKey(value) === provenanceKey(entry))) sources.push(entry);
  meta.sources = sources;
  if (review) meta.dedup_review = review;
  return meta;
}

// Picks the strongest match decision against a pool of work-like rows:
// exact (canonical key or shared external ID) > strong (title + corroboration) >
// ambiguous (similarity/conflict/no corroboration). null when nothing matches.
function pickBestDecision(candidate, works, threshold) {
  let exact = null;
  let strong = null;
  let ambiguous = null;
  for (const work of works) {
    const decision = matchDecision(candidate, work, { threshold });
    if (!decision) continue;
    if (decision.decision === "exact") { exact = { work, decision }; break; }
    if (decision.decision === "strong") { if (!strong) strong = { work, decision }; }
    else if (!ambiguous) ambiguous = { work, decision };
  }
  return exact ?? strong ?? ambiguous ?? null;
}

/**
 * Persists one fetched batch through the discovery RPC layer.
 *
 * Pipeline (W4): raw dedupe -> quality gate -> canonical-key lookup ->
 * external-ID resolution -> match decision -> (new work with dedup_review)
 * or (exact match -> mergeCandidateWithWork -> works_merge + touch) ->
 * observations. Only exact matches are merged. Strong and ambiguous matches
 * never merge automatically; they become separate works carrying
 * metadata.dedup_review for manual review.
 */
async function persistCandidateBatch(call, candidates, observedAt, options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const sourceKeyKey = (typeof options.sourceKey === "string" && options.sourceKey)
    || (list.find((row) => row && typeof row.sourceKey === "string") || {}).sourceKey
    || SOURCE_KEY;
  const threshold = typeof options.threshold === "number" ? options.threshold : DEFAULT_THRESHOLD;
  const stats = { created: 0, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, touches: 0 };
  const rawUnique = [...new Map(list.map((row) => [candidateKeyOf(row), row])).values()];
  const valid = rawUnique.filter(isValidCandidate);
  stats.invalid = list.length - valid.length;
  if (!valid.length) return stats;

  // 1. Existing works by canonical key (full rows needed for merge decisions).
  const existingByKey = new Map();
  for (const keys of chunk(valid.map((row) => row.canonicalKey), MAX_FIND_KEYS)) {
    const rows = await findWorks(call, keys);
    for (const row of rows) {
      if (row && typeof row.id === "string" && typeof row.canonical_key === "string") existingByKey.set(row.canonical_key, row);
    }
  }
  const matchedByKey = new Map();
  const unmatched = [];
  for (const candidate of valid) {
    const row = existingByKey.get(candidate.canonicalKey);
    if (row) matchedByKey.set(candidate, row);
    else unmatched.push(candidate);
  }

  // 2. Cross-source resolution: only external IDs that come from ANOTHER source
  //    (e.g. AniList idMal -> mal_anime, Wikidata P4086/P4087/P8729/P8731 -> mal_*/anilist_*).
  //    Matches are attributed per identity: a work resolved through one candidate's
  //    MAL id is only compared against candidates carrying that same identity, never
  //    against unrelated candidates of the batch.
  const resolvedByIdentity = new Map();
  const candidateIdentityMarkers = new Map();
  if (unmatched.length) {
    const identities = [];
    const seen = new Set();
    for (const candidate of unmatched) {
      const selfType = selfIdentityType(candidate);
      const markers = [];
      for (const identity of identityList(deriveIdentities(candidate))) {
        if (identity.type === selfType) continue;
        const marker = identity.type + "=" + identity.value;
        markers.push(marker);
        if (seen.has(marker)) continue;
        seen.add(marker);
        identities.push(identity);
      }
      candidateIdentityMarkers.set(candidate, markers);
    }
    for (const part of chunk(identities, MAX_IDENTITIES)) {
      const rows = await resolveWorks(call, part);
      for (const row of rows) {
        if (!row || typeof row.id !== "string" || typeof row.canonical_key !== "string") continue;
        const rowIdentities = deriveIdentities(row);
        for (const identity of part) {
          if (rowIdentities[identity.type] !== identity.value) continue;
          const marker = identity.type + "=" + identity.value;
          if (!resolvedByIdentity.has(marker)) resolvedByIdentity.set(marker, []);
          const bucket = resolvedByIdentity.get(marker);
          if (!bucket.some((entry) => entry.id === row.id)) bucket.push(row);
        }
      }
    }
  }

  // 3. Decision pass (sequential, so in-batch duplicates/matches are visible).
  const units = [];
  const inRunWorks = [];
  const knownIds = new Set();
  const planned = [];
  for (const candidate of valid) {
    const keyMatch = matchedByKey.get(candidate);
    if (keyMatch) {
      const decision = matchDecision(candidate, keyMatch, { threshold });
      units.push({ kind: "existing", candidate, work: keyMatch, decision });
      if (!knownIds.has(keyMatch.id)) { knownIds.add(keyMatch.id); inRunWorks.push(keyMatch); }
      continue;
    }
    const attributed = [];
    for (const marker of candidateIdentityMarkers.get(candidate) ?? []) {
      for (const row of resolvedByIdentity.get(marker) ?? []) {
        if (!attributed.some((entry) => entry.id === row.id)) attributed.push(row);
      }
    }
    const pool = [...attributed, ...inRunWorks];
    const best = pickBestDecision(candidate, pool, threshold);
    if (best && best.decision.decision === "exact") {
      const target = best.work;
      if (target.__pending && target.__unit) {
        units.push({ kind: "pending_duplicate", candidate, targetUnit: target.__unit, decision: best.decision });
      } else {
        units.push({ kind: "existing", candidate, work: target, decision: best.decision });
        if (!knownIds.has(target.id)) { knownIds.add(target.id); inRunWorks.push(target); }
      }
      continue;
    }
    let review = null;
    if (best) {
      const decision = best.decision;
      const matched = best.work;
      review = {
        decision: decision.decision,
        reason: decision.reason,
        matched_work_id: typeof matched.id === "string" ? matched.id : null,
        matched_canonical_key: matched.canonical_key ?? matched.canonicalKey ?? null,
        matched_work_in_batch: Boolean(matched.__pending),
        signals: decision.signals ?? {
          identities: decision.identities ?? null,
          conflicts: decision.conflicts ?? null,
          similarity: decision.similarity ?? null,
          normalized_title: decision.normalizedTitle ?? null,
        },
        detected_at: observedAt,
      };
    }
    const metadata = withNewWorkMetadata(candidate, sourceKeyKey, observedAt, review);
    const row = { ...toWorkRow(candidate, sourceKeyKey), metadata };
    const unit = { kind: "create", candidate, row, review, work: null };
    const poolWork = {
      id: null, canonical_key: row.canonical_key, media_type: row.media_type, part_kind: row.part_kind,
      title_primary: row.title_primary, title_original: row.title_original, title_ru: row.title_ru,
      title_en: row.title_en, source_key: row.source_key, source_url: row.source_url,
      metadata: row.metadata, __pending: true, __unit: unit,
    };
    unit.work = poolWork;
    units.push(unit);
    planned.push(unit);
    inRunWorks.push(poolWork);
    if (review) {
      if (review.decision === "strong") stats.strong += 1;
      else stats.ambiguous += 1;
    }
  }

  // 4. Create new works (chunked at the RPC batch limit).
  for (const part of chunk(planned, MAX_WORKS_PER_CREATE)) {
    const inserted = await createWorks(call, sourceKeyKey, part.map((unit) => unit.row));
    if (!Array.isArray(inserted) || inserted.length !== part.length) {
      throw new Error("Cannot insert discovery candidates: expected " + part.length + " inserted rows, got " + (Array.isArray(inserted) ? inserted.length : "non-array"));
    }
    const idsByKey = new Map(inserted.map((row) => [row.canonical_key, row.id]));
    for (const unit of part) {
      const id = idsByKey.get(unit.row.canonical_key);
      if (typeof id !== "string" || !id) throw new Error("Cannot insert discovery candidates: missing id for " + unit.row.canonical_key);
      unit.work.id = id;
      stats.created += 1;
    }
  }

  // 5. Merge pass for EXACT matches only (existing works and in-batch duplicates).
  const createdByCanonical = new Map(planned.map((unit) => [unit.row.canonical_key, unit]));
  const touchIds = new Set();
  const observations = [];
  const pushObservation = (candidate, work, isExisting) => {
    if (!work || typeof work.id !== "string") return;
    observations.push({ row: toObservation(candidate, work.id, observedAt, sourceKeyKey), existing: isExisting });
  };
  for (const unit of units) {
    if (unit.kind === "create") {
      // Review marker built before create: fill matched_work_id when the matched
      // work was another new work from this same batch.
      if (unit.review && unit.review.matched_work_id === null && unit.review.matched_work_in_batch) {
        const matchedUnit = createdByCanonical.get(unit.review.matched_canonical_key);

        if (matchedUnit && matchedUnit.work && typeof matchedUnit.work.id === "string") {
          const review = { ...unit.review, matched_work_id: matchedUnit.work.id };
          const metadata = { ...unit.work.metadata, dedup_review: review };
          await mergeWorks(call, unit.work.id, { metadata });
          unit.work.metadata = metadata;
          unit.review = review;
          stats.merged += 1;
        }
      }
      pushObservation(unit.candidate, unit.work, false);
      continue;
    }
    const targetWork = unit.kind === "pending_duplicate" ? unit.targetUnit.work : unit.work;
    if (!targetWork || typeof targetWork.id !== "string") {
      throw new Error("Cannot merge discovery metadata: missing target work id for " + unit.candidate.canonicalKey);
    }
    const patch = buildMergePatch(unit.candidate, targetWork, observedAt);
    if (patch && Object.keys(patch).length > 0) {
      await mergeWorks(call, targetWork.id, patch);
      Object.assign(targetWork, patch);
      stats.merged += 1;
    }
    stats.duplicates += 1;
    stats.exact += 1;
    if (unit.kind === "existing") {
      touchIds.add(targetWork.id);
      pushObservation(unit.candidate, targetWork, true);
    } else {
      pushObservation(unit.candidate, targetWork, false);
    }
  }

  // 6. Touch only pre-existing works (newly created works already have fresh timestamps).
  if (touchIds.size > 0) {
    stats.touches = await touchWorks(call, [...touchIds], observedAt);
  }

  // 7. Observations: append only unseen (source_key, source_item_key, payload_hash) rows.
  const uniqueObservations = [];
  const seenHashes = new Set();
  for (const entry of observations) {
    if (seenHashes.has(entry.row.payload_hash)) continue;
    seenHashes.add(entry.row.payload_hash);
    uniqueObservations.push(entry);
  }
  const existingHashes = new Set();
  for (const hashes of chunk(uniqueObservations.map((entry) => entry.row.payload_hash), MAX_OBSERVATION_HASHES)) {
    const found = await findObservations(call, sourceKeyKey, hashes);
    for (const row of found) if (row && typeof row.payload_hash === "string") existingHashes.add(row.payload_hash);
  }
  const newObservations = uniqueObservations.filter((entry) => !existingHashes.has(entry.row.payload_hash));
  for (const part of chunk(newObservations, MAX_OBSERVATIONS_PER_CREATE)) {
    await createObservations(call, sourceKeyKey, part.map((entry) => entry.row));
  }
  stats.updated = newObservations.filter((entry) => entry.existing).length;
  return stats;
}

function emptySourceCounts() {
  return { records_seen: 0, created: 0, updated: 0, duplicates: 0, invalid: 0, exact: 0, merged: 0, strong: 0, ambiguous: 0, requests_used: 0 };
}
function ensureBucket(stats, sourceKeyKey) {
  if (!stats.bySource[sourceKeyKey]) stats.bySource[sourceKeyKey] = emptySourceCounts();
  return stats.bySource[sourceKeyKey];
}
function applyPersisted(stats, sourceKeyKey, persisted, records = 0) {
  stats.worksCreated += persisted.created;
  stats.worksUpdated += persisted.updated;
  stats.duplicatesSkipped += persisted.duplicates;
  stats.invalidCandidates += persisted.invalid;
  stats.exactMatches += persisted.exact;
  stats.merged += persisted.merged;
  stats.strongCandidates += persisted.strong;
  stats.ambiguousCandidates += persisted.ambiguous;
  const bucket = ensureBucket(stats, sourceKeyKey);
  bucket.records_seen += records;
  bucket.created += persisted.created;
  bucket.updated += persisted.updated;
  bucket.duplicates += persisted.duplicates;
  bucket.invalid += persisted.invalid;
  bucket.exact += persisted.exact;
  bucket.merged += persisted.merged;
  bucket.strong += persisted.strong;
  bucket.ambiguous += persisted.ambiguous;
}

async function persistRunProgress(call, runId, stats, cursor, limit, phase) {
  await updateRun(call, runId, {
    requests_used: stats.requestsUsed,
    records_seen: stats.recordsSeen,
    works_created: stats.worksCreated,
    duplicates_skipped: stats.duplicatesSkipped,
    rate_limited: stats.rateLimited,
    checkpoint: {
      source: SOURCE_KEY, phase, cursors: cursor, target: limit,
      counts: {
        records_seen: stats.recordsSeen, works_created: stats.worksCreated,
        works_updated: stats.worksUpdated, duplicates_skipped: stats.duplicatesSkipped,
        invalid_candidates: stats.invalidCandidates, exact_matches: stats.exactMatches,
        merged: stats.merged, strong_candidates: stats.strongCandidates,
        ambiguous_candidates: stats.ambiguousCandidates,
      },
    },
  });
}

/**
 * AniList phase (secondary source, small and terms-aware): at most one popular
 * page (50 items) per media type per run, sequential. Runs only after the caller
 * verified an approved anilist row in discovery.sources. Cursor key
 * cursor.anilist_next records the next media type so an interrupted phase
 * resumes on the following run.
 */
async function runAniListPhase(call, options = {}) {
  const cursor = options.cursor ?? {};
  const deadlineMs = typeof options.deadlineMs === "number" ? options.deadlineMs : Date.now() + RUN_BUDGET_MS;
  const observedAt = options.observedAt ?? (() => new Date().toISOString());
  const fetchPage = options.fetchPage ?? fetchAniListPage;
  const sleepImpl = options.sleepImpl ?? sleep;
  const saveCheckpoint = options.saveCheckpoint ?? (async () => {});
  const onBatch = options.onBatch ?? (() => {});
  const onError = options.onError ?? (() => {});
  const onRequest = options.onRequest ?? (() => {});
  const onRetry = options.onRetry ?? (() => {});
  const mediaTypes = ["anime", "manga"];
  const startType = typeof cursor.anilist_next === "string" && mediaTypes.includes(cursor.anilist_next) ? cursor.anilist_next : mediaTypes[0];
  let processedAny = false;
  for (let index = mediaTypes.indexOf(startType); index < mediaTypes.length; index += 1) {
    const mediaType = mediaTypes[index];
    cursor.anilist_next = mediaType;
    if (Date.now() >= deadlineMs) {
      onError("anilist:" + mediaType + ": discovery run deadline reached; resume from checkpoint.");
      return { status: "partial" };
    }
    if (processedAny) await sleepImpl(1000);
    let result;
    try {
      result = await fetchPage({
        mediaType, page: 1, perPage: ANILIST_LIMIT_PER_TYPE, deadlineMs, onRequest, onRetry,
      });
    } catch (error) {
      onError("anilist:" + mediaType + ": " + (error instanceof Error ? error.message : String(error)));
      return { status: "partial" };
    }
    const items = Array.isArray(result && result.items) ? result.items : [];
    const candidates = items
      .map((item) => normalizeAniListCandidate(item, mediaType, { fetchedAt: observedAt() }))
      .filter(Boolean);
    let persisted;
    try {
      persisted = await persistCandidateBatch(call, candidates, observedAt(), { sourceKey: ANILIST_SOURCE_KEY });
    } catch (error) {
      onError("anilist:" + mediaType + ": " + (error instanceof Error ? error.message : String(error)));
      return { status: "partial" };
    }
    onBatch(mediaType, items.length, candidates.length, persisted);
    cursor["anilist:" + mediaType + ":page"] = 1;
    cursor["anilist:" + mediaType + ":has_next"] = Boolean(result && result.hasNextPage);
    cursor.anilist_next = mediaTypes[index + 1] ?? null;
    await saveCheckpoint();
    processedAny = true;
  }
  return { status: "completed" };
}

function summaryLines(limit, stats, status) {
  const rows = [
    "## AniNova Radar (Wikidata + AniList, metadata-only)", "",
    "| Metric | Value |", "|---|---:|",
    "| Target | " + limit + " |",
    "| Records seen | " + stats.recordsSeen + " |",
    "| Works created | " + stats.worksCreated + " |",
    "| New metadata observations | " + stats.worksUpdated + " |",
    "| Duplicates skipped (exact) | " + stats.duplicatesSkipped + " |",
    "| Exact matches | " + stats.exactMatches + " |",
    "| Metadata merges applied | " + stats.merged + " |",
    "| Strong review candidates | " + stats.strongCandidates + " |",
    "| Ambiguous review candidates | " + stats.ambiguousCandidates + " |",
    "| Invalid / rejected | " + stats.invalidCandidates + " |",
    "| Requests used | " + stats.requestsUsed + " |",
    "| Rate-limited retries | " + stats.rateLimited + " |",
    "| Phases | wikidata=" + stats.phases.wikidata + ", anilist=" + stats.phases.anilist + " |",
    "| Result | " + status + " |", "",
  ];
  for (const sourceKeyKey of Object.keys(stats.bySource)) {
    const bucket = stats.bySource[sourceKeyKey];
    rows.push("- " + sourceKeyKey + ": seen " + bucket.records_seen + ", created " + bucket.created + ", updated " + bucket.updated
      + ", exact " + bucket.exact + ", duplicates " + bucket.duplicates + ", merged " + bucket.merged
      + ", strong " + bucket.strong + ", ambiguous " + bucket.ambiguous + ", invalid " + bucket.invalid
      + ", requests " + bucket.requests_used);
  }
  rows.push("", "This pass writes only to discovery.*. It does not assert RU availability, rights, reader eligibility, or publish to the public catalog.", "");
  return rows.join("\n") + "\n";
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
  // Architecture B: discovery schema access goes only through public.discovery_rpc_*.
  const db = createDiscoveryRpc(supabase);

  await requireApprovedSource(db, SOURCE_KEY);
  let state = await loadSearchState(db);
  const attempts = Number(state && state.attempts ? state.attempts : 0) + 1;
  let cursor = { ...((state && state.cursor) || {}) };
  state = await saveSearchState(db, state, cursor, "partial", null, attempts);

  const requestBudget = Object.values(allocations).reduce((sum, value) => sum + Math.ceil(value / PAGE_SIZE) * 3, 0) + ADDITIONAL_SOURCES.length * 6;
  const runId = await createRun(db, SOURCE_KEY, requestBudget, {
    source: SOURCE_KEY, phase: "started", cursors: cursor, target: limit,
  });

  const deadlineMs = Date.now() + RUN_BUDGET_MS;
  const stats = {
    recordsSeen: 0, worksCreated: 0, worksUpdated: 0, duplicatesSkipped: 0, invalidCandidates: 0,
    exactMatches: 0, merged: 0, strongCandidates: 0, ambiguousCandidates: 0,
    requestsUsed: 0, rateLimited: 0, groupCounts: {}, errors: [], notes: [],
    phases: { wikidata: "pending", anilist: "skipped_not_approved" }, bySource: {},
  };
  ensureBucket(stats, SOURCE_KEY);

  try {
    for (const task of TASKS) {
      const group = task.group;
      const cursorKey = task.cursorKey;
      if (stats.recordsSeen > 0) await sleep(15_000);
      let remaining = Math.ceil(allocations[group] / TASKS.filter((entry) => entry.group === group).length);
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
            onRequest: () => { stats.requestsUsed += 1; ensureBucket(stats, SOURCE_KEY).requests_used += 1; },
            onRetry: ({ status, reason }) => {
              if (status === 429) stats.rateLimited += 1;
              console.warn("Wikidata retry (" + cursorKey + "): " + reason + (status ? " HTTP " + status : ""));
            },
          });
        } catch (error) {
          stats.errors.push(cursorKey + ": " + (error instanceof Error ? error.message : String(error)));
          break;
        }
        if (!candidates.length) { cursor[cursorKey] = null; break; }

        const observedAt = new Date().toISOString();
        const page = [...new Map(candidates.map((row) => [row.qid, row])).values()].map((row) => ({
          ...row,
          metadata: { ...row.metadata, query_task: cursorKey, fetched_at: observedAt },
        }));
        const persisted = await persistCandidateBatch(db, page, observedAt, { sourceKey: SOURCE_KEY });
        stats.recordsSeen += page.length;
        applyPersisted(stats, SOURCE_KEY, persisted, page.length);
        groupSeen += page.length;
        remaining -= page.length;
        cursor[cursorKey] = (page[page.length - 1] && page[page.length - 1].qid) ?? cursor[cursorKey] ?? null;

        state = await saveSearchState(db, state, cursor, "partial", null, attempts);
        await persistRunProgress(db, runId, stats, cursor, limit, "collecting");

        if (page.length < pageLimit) { cursor[cursorKey] = null; break; }
        if (remaining > 0) await sleep(5_000);
      }
      stats.groupCounts[cursorKey] = groupSeen;
    }
    stats.phases.wikidata = "completed";

    // === AniList phase (secondary source, requires an approved discovery.sources row) ===
    let anilistApproved = false;
    try {
      await requireApprovedSource(db, ANILIST_SOURCE_KEY);
      anilistApproved = true;
    } catch (error) {
      if (isSourceGateError(error)) stats.notes.push("anilist phase skipped: " + (error instanceof Error ? error.message : String(error)));
      else throw error;
    }
    if (anilistApproved) {
      if (stats.recordsSeen > 0) await sleep(15_000);
      stats.phases.anilist = "running";
      const outcome = await runAniListPhase(db, {
        cursor, deadlineMs,
        observedAt: () => new Date().toISOString(),
        onRequest: () => { stats.requestsUsed += 1; ensureBucket(stats, ANILIST_SOURCE_KEY).requests_used += 1; },
        onRetry: ({ status, reason }) => {
          if (status === 429) stats.rateLimited += 1;
          console.warn("AniList retry: " + reason + (status ? " HTTP " + status : ""));
        },
        onError: (message) => { stats.errors.push(message); },
        onBatch: (mediaType, itemsSeen, candidateCount, persisted) => {
          const rejected = Math.max(0, itemsSeen - candidateCount);
          stats.invalidCandidates += rejected;
          const bucket = ensureBucket(stats, ANILIST_SOURCE_KEY);
          stats.recordsSeen += itemsSeen - rejected;
          bucket.records_seen += itemsSeen - rejected;
          bucket.invalid += rejected;
          const key = "anilist:" + mediaType;
          stats.groupCounts[key] = (stats.groupCounts[key] ?? 0) + itemsSeen;
          applyPersisted(stats, ANILIST_SOURCE_KEY, persisted, 0);
        },
        saveCheckpoint: async () => {
          state = await saveSearchState(db, state, cursor, "partial", null, attempts);
          await persistRunProgress(db, runId, stats, cursor, limit, "anilist");
        },
      });
      stats.phases.anilist = outcome.status;
    }

    const status = stats.errors.length ? "partial" : "completed";
    const summary = {
      source: SOURCE_KEY, sources: [SOURCE_KEY, ...(anilistApproved ? [ANILIST_SOURCE_KEY] : [])],
      target: limit, records_seen: stats.recordsSeen, works_created: stats.worksCreated,
      works_updated_observations: stats.worksUpdated, duplicates_skipped: stats.duplicatesSkipped,
      invalid_candidates: stats.invalidCandidates, exact_matches: stats.exactMatches,
      merged: stats.merged, strong_candidates: stats.strongCandidates,
      ambiguous_candidates: stats.ambiguousCandidates,
      requests_used: stats.requestsUsed, rate_limited: stats.rateLimited,
      group_counts: stats.groupCounts, phases: stats.phases, by_source: stats.bySource,
      notes: stats.notes, errors: stats.errors, metadata_only: true,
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
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summaryLines(limit, stats, status));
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
  ANILIST_SOURCE_KEY,
  cleanText,
  getConfig,
  getLimit,
  loadSearchState,
  persistCandidateBatch,
  requireApprovedSource,
  runAniListPhase,
  runRadar,
  saveSearchState,
  SOURCE_KEY,
  toObservation,
  toWorkRow,
  updateRun,
  withNewWorkMetadata,
};

// Run only when executed directly (node scripts/discovery/radar.mjs), not when
// imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runRadar().catch((error) => {
    console.error("AniNova Radar failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
