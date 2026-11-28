/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  diffRows,
  planBatches,
  readImportCheckpoint,
  recordFingerprint,
  saveImportCheckpoint,
  sourceFingerprint,
} from '../scripts/lib/titles-delta.mjs';

const readCp: any = readImportCheckpoint;
const saveCp: any = saveImportCheckpoint;
const row = (id: number, title = 'T' + id) => ({ id, slug: 's' + id, title_ru: title, updated_at: '2026-01-01T00:00:00Z' });
const sides = { relations: [{ id: 2, type: 'SEQUEL' }], characters: [{ name: 'A', role: 'MAIN' }] };

describe('titles delta sync', () => {
  it('fingerprint ignores updated_at and is stable across key order', () => {
    const a = { ...row(1), updated_at: '2026-01-01T00:00:00Z' };
    const b = { title_ru: 'T1', slug: 's1', id: 1, updated_at: '2026-02-01T00:00:00Z' };
    expect(recordFingerprint(a, sides)).toBe(recordFingerprint(b, sides));
  });

  it('reports new, changed, unchanged and removed ids', () => {
    const existing = [row(1), row(2)];
    const incoming = [row(1), row(2, 'changed'), row(3)];
    const diff = diffRows(incoming, existing);
    expect(diff.newRows.map((r: { id: number }) => r.id)).toEqual([3]);
    expect(diff.changedRows.map((r: { id: number }) => r.id)).toEqual([2]);
    expect(diff.unchangedRows.map((r: { id: number }) => r.id)).toEqual([1]);
    expect(diff.removedIds).toEqual([]);
  });

  it('trusts an applied fingerprint so an unchanged row is not rewritten', () => {
    const incoming = { ...row(1), _sides: sides };
    const fp = recordFingerprint(incoming, sides);
    const diff = diffRows([incoming], [row(1)], { '1': fp });
    expect(diff.unchangedRows).toHaveLength(1);
    expect(diff.changedRows).toHaveLength(0);
  });

  it('treats a row missing from the database as new even if the checkpoint knows it', () => {
    const incoming = { ...row(1), _sides: sides };
    const fp = recordFingerprint(incoming, sides);
    const diff = diffRows([incoming], [], { '1': fp });
    expect(diff.newRows).toHaveLength(1);
  });

  it('source fingerprint changes when the catalog changes', () => {
    expect(sourceFingerprint([row(1)])).not.toBe(sourceFingerprint([row(1), row(2)]));
  });

  it('batches are bounded and preserve order', () => {
    const rows = [1, 2, 3, 4, 5].map((id) => row(id));
    expect(planBatches(rows, 2).map((b: unknown[]) => b.length)).toEqual([2, 2, 1]);
    expect(() => planBatches(rows, 0)).toThrow();
  });

  it('resumes an interrupted checkpoint and rejects invalid JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'titles-cp-'));
    const file = join(dir, 'cp.json');
    const sourceSha = sourceFingerprint([row(1)]);
    const first = readCp(file, { sourceSha });
    first.checkpoint.applied['1'] = recordFingerprint(row(1));
    saveCp(file, first.checkpoint);
    const resumed = readCp(file, { sourceSha });
    expect(resumed.state).toBe('resume');
    expect(resumed.checkpoint.applied['1']).toBeTruthy();
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{oops');
    expect(() => readCp(bad, { sourceSha })).toThrow(/not valid JSON/);
    const newer = join(mkdtempSync(join(tmpdir(), 'titles-newer-')), 'newer.json');
    writeFileSync(newer, JSON.stringify({ version: 99, applied: {} }));
    expect(() => readCp(newer, { sourceSha })).toThrow(/newer version/);
    const wrongShape = join(dir, 'wrong-shape.json');
    writeFileSync(wrongShape, JSON.stringify({ version: 1, applied: [] }));
    expect(readCp(wrongShape, { sourceSha }).state).toBe('legacy-ignored');
    const badVersion = join(dir, 'bad-version.json');
    writeFileSync(badVersion, JSON.stringify({ version: '2', applied: {} }));
    expect(() => readCp(badVersion, { sourceSha })).toThrow(/invalid version/);
  });

  it('treats an empty catalog against an empty database as a no-op', () => {
    const diff = diffRows([], []);
    expect(diff.newRows).toEqual([]);
    expect(diff.changedRows).toEqual([]);
    expect(diff.unchangedRows).toEqual([]);
    expect(diff.removedIds).toEqual([]);
  });

  it('reports removals in a mixed new/changed/unchanged delta', () => {
    const diff = diffRows([row(1), row(2, 'changed'), row(4)], [row(1), row(2), row(3)]);
    expect(diff.newRows.map((r: { id: number }) => r.id)).toEqual([4]);
    expect(diff.changedRows.map((r: { id: number }) => r.id)).toEqual([2]);
    expect(diff.unchangedRows.map((r: { id: number }) => r.id)).toEqual([1]);
    expect(diff.removedIds).toEqual([3]);
  });

  it('resumes after the first batch and a completed rerun is a no-op', () => {
    const dir = mkdtempSync(join(tmpdir(), 'titles-batch-'));
    const file = join(dir, 'cp.json');
    const incoming = [1, 2, 3, 4, 5].map((id) => ({ ...row(id), _sides: sides }));
    const sourceSha = sourceFingerprint(incoming);
    const first = readCp(file, { sourceSha });
    for (const item of incoming.slice(0, 2)) first.checkpoint.applied[String(item.id)] = recordFingerprint(item, sides);
    saveCp(file, first.checkpoint);

    const resumed = readCp(file, { sourceSha });
    expect(resumed.state).toBe('resume');
    const remaining = diffRows(incoming, [row(1), row(2)], resumed.checkpoint.applied);
    expect(remaining.newRows.map((r: { id: number }) => r.id)).toEqual([3, 4, 5]);

    for (const item of incoming.slice(2)) resumed.checkpoint.applied[String(item.id)] = recordFingerprint(item, sides);
    resumed.checkpoint.complete = true;
    saveCp(file, resumed.checkpoint);
    const rerun = readCp(file, { sourceSha });
    expect(rerun.state).toBe('complete');
    const allRows = incoming.map((item) => row(item.id));
    const noop = diffRows(incoming, allRows, rerun.checkpoint.applied);
    expect(noop.newRows).toEqual([]);
    expect(noop.changedRows).toEqual([]);
    expect(noop.unchangedRows).toHaveLength(5);
  });

  it('keeps applied hashes when the source changes so one new title is a delta, not a full rewrite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'titles-cp-'));
    const file = join(dir, 'cp.json');
    const oldSha = sourceFingerprint([row(1)]);
    const newSha = sourceFingerprint([row(1), row(2)]);
    saveCp(file, { ...readCp(file, { sourceSha: oldSha }).checkpoint, applied: { '1': 'x' } });
    const changed = readCp(file, { sourceSha: newSha });
    expect(changed.state).toBe('source-changed');
    expect(changed.checkpoint.applied).toEqual({ '1': 'x' });
    expect(changed.checkpoint.complete).toBe(false);
  });
});
