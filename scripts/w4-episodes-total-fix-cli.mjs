#!/usr/bin/env node
/**
 * W4.1 episodes_total contradiction fix CLI (READ-ONLY).
 *
 * Turns the W4 dry-run group `totalLessThanReleased` into a reviewable,
 * auditable fix package. It never opens a network connection, never talks to
 * Supabase and never writes to a database: it only reads JSON evidence exported
 * by SELECT-only queries and writes local plan files. Applying the plan is a
 * separate owner-approved step (forward migration
 * 20261233000000_catalog_titles_episodes_total_fix.sql + RPC payload).
 *
 * Modes (exactly one):
 *   --plan               classify every planned title and print the summary
 *   --manifest           same, plus write manifest JSON/Markdown (--out/--md)
 *   --verify             re-classify from evidence and diff against --manifest
 *   --rollback-plan      rollback plan + restore RPC payload from --manifest
 *   --validate-snapshot  validate the W4 dry-run plan structure
 *
 * Evidence: --dry-run=<w4-gaps-dryrun.json> [--fresh=<fresh-titles.json>] [--audit=<history.json>]
 * Exit codes: 0 ok, 2 blocking findings, 1 usage/runtime error.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  FIX_STATUSES,
  buildFixManifest,
  buildFixRollbackPlan,
  buildFixRollbackRpcRequest,
  buildFixRpcRequest,
  validateDryRunPlan,
  verifyFixManifest,
} from './lib/w4-episodes-total-fix.mjs';

const MODES = new Set(['plan', 'manifest', 'verify', 'rollback-plan', 'validate-snapshot']);
const USAGE = [
  'Usage: node scripts/w4-episodes-total-fix-cli.mjs <mode> [options]',
  '',
  'Modes: --plan | --manifest | --verify | --rollback-plan | --validate-snapshot',
  '',
  'Options:',
  '  --dry-run=<file.json>        W4 dry-run plan { groups.totalLessThanReleased } (required)',
  '  --fresh=<file.json>          current titles { titles: [{ id, slug, episodes_total, episodes_released }] }',
  '  --audit=<file.json>          titles_episodes_total_history rows (array or { history })',
  '  --manifest=<file.json>       stored manifest (--verify, --rollback-plan)',
  '  --out=<file.json>            write the JSON artifact',
  '  --md=<file.md>               write the Markdown artifact',
  '  --rpc-out=<file.json>        write the RPC payload (data only, never sent)',
  '  --branch=<name> --commit=<sha> --manifest-version=<id>',
  '',
  'Read-only: no network calls, no database access, no writes outside --out/--md/--rpc-out.',
].join('\n');

function parseArgs(argv) {
  const options = { mode: '', dryRun: '', fresh: '', audit: '', manifest: '', out: '', md: '', rpcOut: '', branch: '', commit: '', manifestVersion: '', help: false };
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
      case 'dry-run': options.dryRun = value; break;
      case 'fresh': options.fresh = value; break;
      case 'audit': options.audit = value; break;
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
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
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

function requireOption(value, flag) {
  if (!value) throw new Error(flag + '=<file> is required for this mode');
  return value;
}

function manifestMarkdown(manifest, rpcRequest) {
  const c = manifest.counts;
  const lines = [];
  lines.push('# W4.1 episodes_total contradiction fix manifest (READ-ONLY)');
  lines.push('');
  lines.push('Generated: ' + manifest.generated_at + (manifest.branch ? ' · branch ' + manifest.branch : '') + (manifest.commit ? ' · commit ' + manifest.commit : '') + '.');
  lines.push('');
  lines.push('Manifest version: `' + manifest.manifest_version + '`  ');
  lines.push('Planner: `' + manifest.planner_version + '`  ');
  lines.push('Source snapshot SHA-256: `' + manifest.source_snapshot_sha256 + '`  ');
  lines.push('Fresh titles SHA-256: ' + (manifest.fresh_titles_sha256 ? '`' + manifest.fresh_titles_sha256 + '`' : '— (baseline only)'));
  lines.push('');
  lines.push('Read-only: **yes** · writes applied: **no** · requires fresh backup: **yes** · requires owner approval: **yes**');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---|');
  lines.push('| Total records | ' + manifest.total_records + ' |');
  lines.push('| Expected updated count (READY) | ' + manifest.expected_updated_count + ' |');
  for (const status of FIX_STATUSES) lines.push('| ' + status + ' | ' + c.by_status[status] + ' |');
  lines.push('| Fresh evidence provided | ' + (c.fresh_provided ? 'yes' : 'no') + ' |');
  lines.push('| Audit evidence provided | ' + (c.audit_provided ? 'yes' : 'no') + ' |');
  lines.push('| Update scope | ' + manifest.update_scope.join(', ') + ' |');
  lines.push('| Bookkeeping columns | ' + manifest.bookkeeping_scope.join(', ') + ' |');
  lines.push('| RPC | `' + manifest.rpc + '` |');
  lines.push('| Rollback RPC | `' + manifest.rollback_rpc + '` |');
  if (rpcRequest) lines.push('| RPC payload items | ' + rpcRequest.item_count + ' (' + rpcRequest.excluded.length + ' excluded) |');
  lines.push('');
  lines.push('## Items');
  lines.push('');
  lines.push('| # | title_id | slug | before total | released | proposed total | status | rollback value | issues / notes |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  manifest.items.forEach((item, index) => {
    const extra = [...item.issues, ...item.notes].join('; ');
    lines.push('| ' + (index + 1) + ' | ' + cell(item.title_id) + ' | ' + cell(item.slug) + ' | ' + cell(item.old_episodes_total) + ' | '
      + cell(item.episodes_released) + ' | ' + (item.proposed_episodes_total === null ? 'null' : cell(item.proposed_episodes_total)) + ' | '
      + item.status + ' | ' + cell(item.rollback_episodes_total) + ' | ' + (extra ? cell(extra) : '—') + ' |');
  });
  lines.push('');
  return lines.join('\n');
}

function rollbackMarkdown(plan, rpcRequest) {
  const lines = [];
  lines.push('# W4.1 episodes_total contradiction fix rollback plan (READ-ONLY)');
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
  lines.push('| # | title_id | slug | current total | restore total | manifest status | action |');
  lines.push('|---|---|---|---|---|---|---|');
  plan.items.forEach((item, index) => {
    lines.push('| ' + (index + 1) + ' | ' + cell(item.title_id) + ' | ' + cell(item.slug) + ' | null | '
      + cell(item.restore_episodes_total) + ' | ' + item.manifest_status + ' | ' + item.rollback_action + ' |');
  });
  lines.push('');
  return lines.join('\n');
}

function buildManifestFromOptions(options) {
  const plan = readJson(requireOption(options.dryRun, '--dry-run'), 'dry-run plan');
  const options2 = {
    fresh: options.fresh ? readJson(options.fresh, 'fresh titles') : undefined,
    audit: options.audit ? readJson(options.audit, 'audit history') : undefined,
    meta: {
      generatedAt: new Date().toISOString(),
      branch: options.branch || null,
      commit: options.commit || null,
      manifestVersion: options.manifestVersion || undefined,
    },
  };
  return buildFixManifest(plan, options2);
}

function summarize(manifest, options) {
  const c = manifest.counts;
  console.log('mode: ' + options.mode);
  console.log('manifest_version: ' + manifest.manifest_version);
  console.log('records: ' + manifest.total_records + ' | ' + FIX_STATUSES.map((status) => status + ': ' + c.by_status[status]).join(' | '));
  console.log('source_snapshot_sha256: ' + manifest.source_snapshot_sha256);
  console.log('fresh_titles_sha256: ' + (manifest.fresh_titles_sha256 ?? 'n/a') + ' | freshProvided: ' + c.fresh_provided + ' | auditProvided: ' + c.audit_provided);
  console.log('readOnly: ' + manifest.readOnly + ' | appliesWrites: ' + manifest.appliesWrites + ' | update_scope: ' + manifest.update_scope.join(', '));
  console.log('blocking: ' + (manifest.has_blocking ? 'YES' : 'no'));
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.mode) {
    console.log(USAGE);
    return options.help ? 0 : 1;
  }

  if (options.mode === 'validate-snapshot') {
    const report = validateDryRunPlan(readJson(requireOption(options.dryRun, '--dry-run'), 'dry-run plan'));
    if (options.out) writeArtifact(options.out, JSON.stringify(report, null, 2) + '\n');
    console.log('valid: ' + report.valid + ' | rows: ' + report.total + ' | contradictions: ' + (report.contradictions ?? 0)
      + ' | readOnly: ' + report.readOnly + ' | appliesWrites: ' + report.appliesWrites);
    if (report.issues.length) console.log('issues: ' + report.issues.join(', '));
    return report.valid ? 0 : 2;
  }

  if (options.mode === 'rollback-plan') {
    const manifest = readJson(requireOption(options.manifest, '--manifest'), 'manifest');
    const plan = buildFixRollbackPlan(manifest);
    const rpcRequest = buildFixRollbackRpcRequest(plan);
    if (options.out) writeArtifact(options.out, JSON.stringify(plan, null, 2) + '\n');
    if (options.md) writeArtifact(options.md, rollbackMarkdown(plan, rpcRequest) + '\n');
    if (options.rpcOut) writeArtifact(options.rpcOut, JSON.stringify(rpcRequest, null, 2) + '\n');
    console.log('rollback items: ' + plan.rollback_count + ' | skipped: ' + plan.skipped_count + ' | payload items: ' + rpcRequest.item_count);
    console.log('readOnly: ' + plan.readOnly + ' | appliesWrites: ' + plan.appliesWrites);
    return 0;
  }

  if (options.mode === 'verify') {
    const stored = readJson(requireOption(options.manifest, '--manifest'), 'manifest');
    const plan = readJson(requireOption(options.dryRun, '--dry-run'), 'dry-run plan');
    const recomputed = buildFixManifest(plan, {
      fresh: options.fresh ? readJson(options.fresh, 'fresh titles') : undefined,
      audit: options.audit ? readJson(options.audit, 'audit history') : undefined,
      meta: {
        generatedAt: stored.generated_at,
        branch: stored.branch,
        commit: stored.commit,
        manifestVersion: stored.manifest_version,
      },
    });
    const result = verifyFixManifest(stored, recomputed);
    const report = { ...result, readOnly: true, appliesWrites: false, has_blocking: recomputed.has_blocking };
    if (options.out) writeArtifact(options.out, JSON.stringify(report, null, 2) + '\n');
    console.log('manifest matches evidence: ' + (result.ok ? 'yes' : 'NO'));
    if (result.issues.length) console.log('issues (' + result.issues.length + '): ' + result.issues.slice(0, 20).join(', '));
    console.log('recomputed READY: ' + recomputed.counts.by_status.READY + ' | blocking: ' + (recomputed.has_blocking ? 'YES' : 'no'));
    return result.ok && !recomputed.has_blocking ? 0 : 2;
  }

  // --plan / --manifest
  const manifest = buildManifestFromOptions(options);
  const rpcRequest = !manifest.has_blocking && manifest.expected_updated_count > 0 ? buildFixRpcRequest(manifest) : null;
  summarize(manifest, options);
  if (rpcRequest) {
    console.log('rpc payload: ' + rpcRequest.item_count + ' items, excluded: ' + rpcRequest.excluded.length + ' (not sent)');
  } else {
    console.log('rpc payload: not built (' + (manifest.has_blocking ? 'blocking findings' : 'nothing READY') + ')');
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