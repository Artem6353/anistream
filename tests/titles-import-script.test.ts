import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const script = resolve(process.cwd(), 'scripts/import-titles-to-db.mjs');

function run(catalog: unknown, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'titles-import-'));
  const file = join(dir, 'titles.json');
  writeFileSync(file, typeof catalog === 'string' ? catalog : JSON.stringify(catalog));
  return spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, TITLES_FILE: file, NEXT_PUBLIC_SUPABASE_URL: '', SUPABASE_SERVICE_KEY: '' },
    timeout: 30_000,
  });
}

describe('titles import script guards', () => {
  it('accepts an empty catalog as a dry-run no-op', () => {
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('dry-run');
  });

  it('rejects malformed JSON before writing anything', () => {
    const result = run('{oops');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not valid JSON');
  });

  it('rejects a row without a valid anilistId or slug', () => {
    const result = run([{ slug: 'ok', anilistId: 1 }, { slug: '', anilistId: 2 }]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalid catalog row');
  });

  it('rejects duplicate ids and slugs', () => {
    const result = run([{ slug: 'same', anilistId: 1 }, { slug: 'other', anilistId: 1 }]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('duplicate catalog row');
  });

  it('rejects --limit without a value', () => {
    const result = run([], ['--limit']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--limit requires');
  });
});
