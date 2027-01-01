#!/usr/bin/env node
/**
 * W5.2 legacy AniList canonical-key re-key CLI (READ-ONLY).
 *
 * Builds, verifies and renders the re-key manifest for the 100 legacy
 * `anilist:<id>` discovery works. It never opens a network connection, never
 * talks to Supabase and never writes to a database: it only reads JSON evidence
 * exported by SELECT-only staging queries and writes local plan files.
 * Applying the plan is a separate owner-approved step (forward migration
 * 20261232000000_discovery_works_rekey.sql).
 *
 * Modes (exactly one):
 *   --plan                classify every work and print the summary
 *   --manifest            same, plus write manifest JSON/Markdown (--out/--md)
 *   --verify              re-classify from evidence and diff against --manifest
 *   --check-duplicates    duplicate / occupied-key analysis
 *   --check-dependencies  per-work dependency evidence report
 *   --rollback-plan       rollback plan + rollback RPC payload from --manifest
 *   --validate-snapshot   validate the baseline snapshot structure
 *
 * Evidence: --snapshot=<baseline.json> [--fresh=<fresh.json>] [--deps=<deps.json>]
 * Exit codes: 0 ok, 2 blocking findings, 1 usage/runtime error.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildRekeyManifest,
  buildRekeyRollbackPlan,
  buildRekeyRollbackRpcRequest,
  buildRekeyRpcRequest,
  checkRekeyDependencies,
  checkRekeyDuplicates,
  validateRekeySnapshot,
  verifyManifest,
} from './legacy-anilist-rekey.mjs';

const MODES = new Set([
  'plan', 'manifest', 'verify', 'check-duplicates', 'check-dependencies', 'rollback-plan', 'validate-snapshot',
]);
const USAGE = [
  'Usage: node scripts/discovery/legacy-anilist-rekey-cli.mjs <mode> [options]',
  '',
  'Modes: --plan | --manifest | --verify | --check-duplicates | --check-dependencies | --rollback-plan | --validate-snapshot',
  '',
  'Options:',
  '  --snapshot=<baseline.json>   legacy works snapshot { works: [...] } (required except --rollback-plan)',
  '  --fresh=<fresh.json>         current works export { works: [...] } (default: the baseline)',
  '  --deps=<deps.json>           per-work dependency evidence (array or { work_id: counts })',
  '  --manifest=<manifest.json>   stored manifest (--verify, --rollback-plan)',
  '  --out=<file.json>            write the JSON artifact',
  '  --md=<file.md>               write the Markdown artifact',
  '  --rpc-out=<file.json>        write the RPC payload (data only, never sent)',
  '  --branch=<name> --commit=<sha> --manifest-version=<id>',
  '',
  'Read-only: no network calls, no database access, no writes outside --out/--md/--rpc-out.',
].join('\n');

function parseArgs(argv) {
  const options = { mode: '', snapshot: '', fresh: '', deps: '', manifest: '', out: '', md: '', rpcOut: '', branch: '', commit: '', manifestVersion: '', help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    const match = /^--([a-z-]+)=(.*)$/.exec(arg);
    if (!match) {
      if (arg.startsWith('--') && MODES.has(arg.slice(2))) {
        if (options.mode) throw new Error('Only one mode is allowed (got --' + options.mode + ' and ' + arg + ')');
        options.mode = arg.slice(2);
        continue;
      }
      throw new Error('Unknown argument: ' + arg);
    }
    const [, name, value] = match;
    switch (name) {
      case 'snapshot': options.snapshot = value; break;
      case 'fresh': options.fresh = value; break;
      case 'deps': options.deps = value; break;
      case 'manifest': options.manifest = value; break;
      case 'out': options.out = value; break;
      case 'md': options.md = value; break;
      case 'rpc-out': options.rpcOut = value; break;
      case 'branch': options.branch = value; break;
      case 'commit': options.commit = value; break;
      case 'manifest-version': options.manifestVersion = value; break;
      default: throw new Error('Unknown argument: ' + arg);
    }
  }
  return options;
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('Cannot read ' + label + ' JSON from ' + file + ': ' + (error instanceof Error ? error.message : String(error)));
  }
}

function writeArtifact(file, content) {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, content);
}

function cell(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function manifestMarkdown(manifest, rpcRequest) {
  const c = manifest.counts;
  const lines = [];
  lines.push('# W5.2 legacy AniList re-key manifest (READ-ONLY)');
  lines.push('');
  lines.push('Generated: ' + manifest.generated_at + (manifest.branch ? ' · branch ' + manifest.branch : '') + (manifest.commit ? ' · commit ' + manifest.commit : '') + '.');
  lines.push('');
  lines.push('Manifest version: `' + manifest.manifest_version + '`  ');
  lines.push('Planner: `' + manifest.planner_version + '`  ');
  lines.push('Source snapshot SHA-256: `' + manifest.source_snapshot_sha256 + '`  ');
  lines.push('Fresh works SHA-256: `' + manifest.fresh_works_sha256 + '`');
  lines.push('');
  lines.push('Read-only: **yes** · writes applied: **no** · requires fresh backup: **yes** · requires owner approval: **yes** · auto-merge: **no**');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---|');
  lines.push('| Total records | ' + manifest.total_records + ' |');
  lines.push('| Expected updated count (READY) | ' + manifest.expected_updated_count + ' |');
  for (const status of ['READY', 'ALREADY_REKEYED', 'CONFLICT', 'SOURCE_MISMATCH', 'DEPENDENCY_BLOCKED', 'INVALID']) {
    lines.push('| ' + status + ' | ' + c.by_status[status] + ' |');
  }
  lines.push('| Dependencies evidence provided | ' + (c.dependencies_provided ? 'yes' : 'no') + ' |');
  lines.push('| Update scope | ' + manifest.update_scope.join(', ') + ' |');
  lines.push('| RPC | `' + manifest.rpc + '` |');
  lines.push('| Rollback RPC | `' + manifest.rollback_rpc + '` |');
  if (rpcRequest) lines.push('| RPC payload items | ' + rpcRequest.item_count + ' (' + rpcRequest.excluded.length + ' excluded) |');
  lines.push('');
  lines.push('## Items');
  lines.push('');
  lines.push('| # | anilist_id | family | old key | new key | status | dep. count | work_id | issues |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  manifest.items.forEach((item, index) => {
    lines.push('| ' + (index + 1) + ' | ' + cell(item.anilist_id) + ' | ' + cell(item.family) + ' | ' + cell(item.old_key) + ' | '
      + cell(item.new_key) + ' | ' + item.status + ' | ' + cell(item.dependency_count) + ' | ' + cell(item.work_id) + ' | '
      + (item.issues.length ? cell(item.issues.join(', ')) : '—') + ' |');
  });
  lines.push('');
  return lines.join('\n');
}

function rollbackMarkdown(plan, rpcRequest) {
  const lines = [];
  lines.push('# W5.2 legacy AniList re-key rollback plan (READ-ONLY)');
  lines.push('');
  lines.push('Derived from manifest `' + plan.manifest_version + '` (' + plan.source_snapshot_sha256 + ').');
  lines.push('Read-only: **yes** · writes applied: **no** · requires backup: **yes** · requires owner approval: **yes**.');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---|');
  lines.push('| Total records | ' + plan.total_records + ' |');
  lines.push('| Rollback items (manifest READY) | ' + plan.rollback_count + ' |');
  lines.push('| Skipped (not changed by this manifest) | ' + plan.skipped_count + ' |');
  lines.push('| Rollback payload items | ' + rpcRequest.item_count + ' |');
  lines.push('| RPC | `' + plan.rpc + '` |');
  lines.push('');
  lines.push('## Items');
  lines.push('');
  lines.push('| # | anilist_id | family | from key | to key (rollback) | manifest status | action |');
  lines.push('|---|---|---|---|---|---|---|');
  plan.items.forEach((item, index) => {
    lines.push('| ' + (index + 1) + ' | ' + cell(item.anilist_id) + ' | ' + cell(item.family) + ' | ' + cell(item.new_key) + ' | '
      + cell(item.rollback_key) + ' | ' + item.manifest_status + ' | ' + item.rollback_action + ' |');
  });
  lines.push('');
  return lines.join('\n');
}

function requireOption(value, flag) {
  if (!value) throw new Error(flag + '=<file> is required for this mode');
  return value;
}

function buildManifest(options) {
  const snapshot = readJson(requireOption(options.snapshot, '--snapshot'), 'snapshot');
  const fresh = options.fresh ? readJson(options.fresh, 'fresh') : undefined;
  const dependencies = options.deps ? readJson(options.deps, 'dependencies') : undefined;
  return buildRekeyManifest(snapshot, {
    fresh,
    dependencies,
    meta: {
      generatedAt: new Date().toISOString(),
      branch: options.branch || null,
      commit: options.commit || null,
      manifestVersion: options.manifestVersion || undefined,
    },
  });
}

function summarize(manifest, options) {
  const c = manifest.counts;
  console.log('mode: ' + options.mode);
  console.log('manifest_version: ' + manifest.manifest_version);
  console.log('records: ' + manifest.total_records + ' | READY: ' + c.by_status.READY
    + ' | ALREADY_REKEYED: ' + c.by_status.ALREADY_REKEYED
    + ' | CONFLICT: ' + c.by_status.CONFLICT
    + ' | SOURCE_MISMATCH: ' + c.by_status.SOURCE_MISMATCH
    + ' | DEPENDENCY_BLOCKED: ' + c.by_status.DEPENDENCY_BLOCKED
    + ' | INVALID: ' + c.by_status.INVALID);
  console.log('source_snapshot_sha256: ' + manifest.source_snapshot_sha256);
  console.log('readOnly: ' + manifest.readOnly + ' | appliesWrites: ' + manifest.appliesWrites
    + ' | dependenciesProvided: ' + c.dependencies_provided);
  console.log('blocking: ' + (manifest.has_blocking ? 'YES' : 'no'));
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.mode) {
    console.log(USAGE);
    return options.help ? 0 : 1;
  }

  if (options.mode === 'validate-snapshot') {
    const report = validateRekeySnapshot(readJson(requireOption(options.snapshot, '--snapshot'), 'snapshot'));
    if (options.out) writeArtifact(options.out, JSON.stringify(report, null, 2) + '\n');
    console.log('valid: ' + report.valid + ' | works: ' + report.works_total + ' | anime: ' + report.by_family.anime
      + ' | manga: ' + report.by_family.manga + ' | unique old keys: ' + report.unique_old_keys
      + ' | unique new keys: ' + report.unique_new_keys);
    if (report.issues.length) console.log('issues: ' + report.issues.join(', '));
    return report.valid ? 0 : 2;
  }

  if (options.mode === 'check-duplicates') {
    const snapshot = readJson(requireOption(options.snapshot, '--snapshot'), 'snapshot');
    const report = checkRekeyDuplicates(snapshot, options.fresh ? { fresh: readJson(options.fresh, 'fresh') } : {});
    if (options.out) writeArtifact(options.out, JSON.stringify(report, null, 2) + '\n');
    console.log('clean: ' + report.clean + ' | baseline works: ' + report.baseline_works + ' | fresh works: ' + report.fresh_works);
    console.log('duplicates: ' + report.duplicates.length + ' | occupied keys: ' + report.occupied.length);
    for (const entry of [...report.duplicates, ...report.occupied].slice(0, 20)) console.log('  ' + JSON.stringify(entry));
    return report.clean ? 0 : 2;
  }

  if (options.mode === 'check-dependencies') {
    const snapshot = readJson(requireOption(options.snapshot, '--snapshot'), 'snapshot');
    const report = checkRekeyDependencies(snapshot, options.deps ? { dependencies: readJson(options.deps, 'deps') } : {});
    if (options.out) writeArtifact(options.out, JSON.stringify(report, null, 2) + '\n');
    console.log('clean: ' + report.clean + ' | evidence complete: ' + report.evidence_complete
      + ' | works: ' + report.works_total + ' | with dependencies: ' + report.works_with_dependencies
      + ' | missing evidence: ' + report.works_missing_evidence + ' | incomplete: ' + report.works_incomplete_evidence
      + ' | total dependency rows: ' + report.total_dependencies);
    if (report.issues.length) console.log('issues: ' + report.issues.join(', '));
    return report.clean ? 0 : 2;
  }

  if (options.mode === 'rollback-plan') {
    const manifest = readJson(requireOption(options.manifest, '--manifest'), 'manifest');
    const plan = buildRekeyRollbackPlan(manifest);
    const rpcRequest = buildRekeyRollbackRpcRequest(plan);
    if (options.out) writeArtifact(options.out, JSON.stringify(plan, null, 2) + '\n');
    if (options.md) writeArtifact(options.md, rollbackMarkdown(plan, rpcRequest) + '\n');
    if (options.rpcOut) writeArtifact(options.rpcOut, JSON.stringify(rpcRequest, null, 2) + '\n');
    console.log('rollback items: ' + plan.rollback_count + ' | skipped: ' + plan.skipped_count + ' | payload items: ' + rpcRequest.item_count);
    console.log('readOnly: ' + plan.readOnly + ' | appliesWrites: ' + plan.appliesWrites);
    return 0;
  }

  if (options.mode === 'verify') {
    const stored = readJson(requireOption(options.manifest, '--manifest'), 'manifest');
    const snapshot = readJson(requireOption(options.snapshot, '--snapshot'), 'snapshot');
    const fresh = options.fresh ? readJson(options.fresh, 'fresh') : undefined;
    const dependencies = options.deps ? readJson(options.deps, 'deps') : undefined;
    const recomputed = buildRekeyManifest(snapshot, {
      fresh,
      dependencies,
      meta: {
        generatedAt: stored.generated_at,
        branch: stored.branch,
        commit: stored.commit,
        manifestVersion: stored.manifest_version,
      },
    });
    const result = verifyManifest(stored, recomputed);
    const report = { ...result, readOnly: true, appliesWrites: false, has_blocking: recomputed.has_blocking };
    if (options.out) writeArtifact(options.out, JSON.stringify(report, null, 2) + '\n');
    console.log('manifest matches evidence: ' + (result.ok ? 'yes' : 'NO'));
    if (result.issues.length) console.log('issues (' + result.issues.length + '): ' + result.issues.slice(0, 20).join(', '));
    console.log('recomputed READY: ' + recomputed.counts.by_status.READY + ' | blocking: ' + (recomputed.has_blocking ? 'YES' : 'no'));
    return result.ok && !recomputed.has_blocking ? 0 : 2;
  }

  // --plan / --manifest
  const manifest = buildManifest(options);
  const rpcRequest = manifest.has_blocking ? null : buildRekeyRpcRequest(manifest);
  summarize(manifest, options);
  if (rpcRequest) {
    console.log('rpc payload: ' + rpcRequest.item_count + ' items, excluded: ' + rpcRequest.excluded.length + ' (not sent)');
  } else {
    console.log('rpc payload: not built (blocking findings)');
  }
  if (options.out) writeArtifact(options.out, JSON.stringify(manifest, null, 2) + '\n');
  if (options.md) writeArtifact(options.md, manifestMarkdown(manifest, rpcRequest) + '\n');
  if (options.rpcOut && rpcRequest) writeArtifact(options.rpcOut, JSON.stringify(rpcRequest, null, 2) + '\n');
  if (options.mode === 'manifest' && !options.out) throw new Error('--manifest mode requires --out=<file.json>');
  console.log('read-only plan: nothing was written to any database');
  return manifest.has_blocking ? 2 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}