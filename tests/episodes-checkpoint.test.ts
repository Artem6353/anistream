/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  emptyCheckpoint,
  markDone,
  markFailed,
  readCheckpointFile,
  saveCheckpointFile,
} from '../scripts/lib/episodes-checkpoint.mjs';

const empty: any = emptyCheckpoint;
const read: any = readCheckpointFile;
const save: any = saveCheckpointFile;
const done: any = markDone;
const failed: any = markFailed;
const dir = () => mkdtempSync(join(tmpdir(), 'episodes-cp-'));
const base = { mode: 'ongoing', cycle: 'ongoing:2026-11-28T06:15:00.000Z' };

describe('sync-episodes checkpoint v2', () => {
  it('starts empty and round-trips independently for a mode/cycle', () => {
    const file = join(dir(), 'cp.json');
    const cp = empty(base);
    done(cp, 10);
    save(file, cp);
    const loaded = read(file, base);
    expect(loaded.state).toBe('resumed');
    expect(loaded.checkpoint.done).toEqual([10]);
  });

  it('does not mix ongoing and full progress', () => {
    const file = join(dir(), 'cp.json');
    const ongoing = done(empty(base), 1);
    save(file, ongoing);
    const full = read(file, { mode: 'full', cycle: 'full:2026-11-28T03:40:00.000Z' });
    expect(full.state).toBe('cycle-reset');
    expect(full.checkpoint.done).toEqual([]);
  });

  it('resets a different logical cycle of the same mode', () => {
    const file = join(dir(), 'cp.json');
    save(file, done(empty(base), 1));
    const next = read(file, { mode: 'ongoing', cycle: 'ongoing:2026-11-28T12:15:00.000Z' });
    expect(next.state).toBe('cycle-reset');
    expect(next.checkpoint.done).toEqual([]);
  });

  it('ignores legacy checkpoints without version instead of trusting done', () => {
    const file = join(dir(), 'cp.json');
    writeFileSync(file, JSON.stringify({ done: [1, 2, 3], at: '2026-11-28T06:00:00Z' }));
    const loaded = read(file, base);
    expect(loaded.state).toBe('legacy-ignored');
    expect(loaded.legacyDone).toBe(3);
    expect(loaded.checkpoint.done).toEqual([]);
  });

  it('ignores an older explicit version instead of throwing or trusting it', () => {
    const file = join(dir(), 'cp.json');
    writeFileSync(file, JSON.stringify({ version: 1, mode: base.mode, cycle: base.cycle, done: [9] }));
    const loaded = read(file, base);
    expect(loaded.state).toBe('legacy-ignored');
    expect(loaded.checkpoint.done).toEqual([]);
  });

  it('fails closed on corrupt JSON or a newer version', () => {
    const corrupt = join(dir(), 'cp.json');
    writeFileSync(corrupt, '{oops');
    expect(() => read(corrupt, base)).toThrow(/not valid JSON/);
    const newer = join(dir(), 'cp.json');
    writeFileSync(newer, JSON.stringify({ version: 99, mode: base.mode, cycle: base.cycle, done: [] }));
    expect(() => read(newer, base)).toThrow(/newer version/);
    const malformed = join(dir(), 'cp.json');
    writeFileSync(malformed, JSON.stringify({ version: 2, mode: base.mode, cycle: base.cycle }));
    expect(() => read(malformed, base)).toThrow(/invalid v2 shape/);
  });

  it('moves a failed title back to retry and removes it from done', () => {
    const cp = done(empty(base), 7);
    failed(cp, 7, 'AniList timeout');
    expect(cp.done).toEqual([]);
    expect(cp.failed[0]).toMatchObject({ id: 7, reason: 'AniList timeout' });
    done(cp, 7);
    expect(cp.failed).toEqual([]);
  });

  it('writes atomically and keeps a valid JSON file', () => {
    const file = join(dir(), 'cp.json');
    save(file, done(empty(base), 1));
    save(file, done(read(file, base).checkpoint, 2));
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    expect(parsed.version).toBe(2);
    expect(parsed.done).toEqual([1, 2]);
  });
});
