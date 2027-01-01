#!/usr/bin/env node
/**
 * W5 legacy AniList works manual-review report (READ-ONLY).
 *
 * Reads a JSON snapshot { works: [...], catalog: [...] } exported by SELECT-only
 * staging queries and writes a review plan (JSON + optional Markdown). The CLI
 * performs no network calls and no database writes.
 *
 * Usage:
 *   node scripts/discovery/legacy-anilist-review-cli.mjs --snapshot=<file> --out=<file>.json [--md=<file>.md]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildLegacyAniListReview } from './legacy-anilist-review.mjs';

function parseArgs(args) {
  const options = { snapshot: '', out: '.cache/legacy-anilist-review.json', md: '', help: false };
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--snapshot=')) options.snapshot = arg.slice('--snapshot='.length);
    else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else if (arg.startsWith('--md=')) options.md = arg.slice('--md='.length);
    else throw new Error('Unknown argument: ' + arg);
  }
  return options;
}

function cell(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderMarkdown(plan, generatedAt) {
  const c = plan.counts;
  const lines = [];
  lines.push('# W5 legacy AniList works — manual review plan (READ-ONLY)');
  lines.push('');
  lines.push('Generated: ' + generatedAt + '. No writes, no automatic merges. Identity is derived only from canonical_key / external_ids / catalog anilist_id — never from titles.');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---|');
  lines.push('| Works scanned | ' + plan.worksScanned + ' |');
  lines.push('| Legacy `anilist:<id>` works | ' + c.legacyAniList + ' |');
  lines.push('| Typed `anilist:<family>:<id>` works | ' + c.typedAniList + ' |');
  lines.push('| Re-key review candidates | ' + c.rekeyCandidates + ' |');
  lines.push('| Merge review candidates (typed duplicate exists) | ' + c.mergeCandidates + ' |');
  lines.push('| Unknown media_type (keep key) | ' + c.unknownMediaType + ' |');
  lines.push('| Matched in public.titles by anilist_id | ' + c.catalogMatches + ' |');
  lines.push('| Not in public.titles | ' + c.catalogMissing + ' |');
  lines.push('| With external_ids | ' + c.withExternalIds + ' |');
  lines.push('| With dedup_review | ' + c.withDedupReview + ' |');
  lines.push('| By family | anime ' + c.byFamily.anime + ', manga ' + c.byFamily.manga + ', unknown ' + c.byFamily.unknown + ' |');
  lines.push('');
  lines.push('## Items');
  lines.push('');
  lines.push('| # | anilist_id | media | current key | proposed key | title | catalog match | action | rollback |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  plan.items.forEach((item, index) => {
    const catalog = item.catalog_match ? cell(item.catalog_match.slug) + ' (' + cell(item.catalog_match.year) + ')' : '—';
    lines.push('| ' + (index + 1) + ' | ' + item.anilist_id + ' | ' + cell(item.media_type) + ' | ' + cell(item.current_key) + ' | ' + cell(item.proposed_key) + ' | ' + cell(item.title_primary) + ' | ' + catalog + ' | ' + item.action + ' | ' + cell(item.rollback) + ' |');
  });
  lines.push('');
  return lines.join('\n');
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node scripts/discovery/legacy-anilist-review-cli.mjs --snapshot=<file> --out=<file>.json [--md=<file>.md]');
    return;
  }
  if (!options.snapshot) throw new Error('--snapshot=<file> is required');
  const snapshot = JSON.parse(readFileSync(options.snapshot, 'utf8'));
  const plan = { ...buildLegacyAniListReview(snapshot), source: 'snapshot:' + options.snapshot, generatedAt: new Date().toISOString() };
  mkdirSync(path.dirname(options.out), { recursive: true });
  writeFileSync(options.out, JSON.stringify(plan, null, 2));
  if (options.md) {
    mkdirSync(path.dirname(options.md), { recursive: true });
    writeFileSync(options.md, renderMarkdown(plan, plan.generatedAt));
  }
  console.log('legacy anilist works: ' + plan.counts.legacyAniList + '; rekey: ' + plan.counts.rekeyCandidates + '; merge-review: ' + plan.counts.mergeCandidates + '; catalog matches: ' + plan.counts.catalogMatches);
  console.log('plan (read-only): ' + options.out);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}