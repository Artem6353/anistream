/**
 * Stage 4 candidate: remote canary contract for the nine public Comics views.
 *
 * Extracted byte-for-byte from tests/comics-public-view-migration-guard.test.ts
 * (lines 530-596, 67 lines, SHA-256 1903d41c38613323b125842d673bd73c1d4e32898ec21c0afc52df1790f217ff).
 * Not part of PR #1/#2 and not activated until explicit owner approval.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PUBLIC_VIEWS = [
  'comic_public_works',
  'comic_public_chapters',
  'comic_public_catalog',
  'comic_public_adaptations',
  'comic_public_kind_counts',
  'comic_public_genre_counts',
  'comic_public_aliases',
  'comic_public_credits',
  'comic_public_relations',
] as const;

describe('remote canary for the nine public Comics views', () => {
  const scriptPath = join(ROOT, 'scripts', 'comics-public-views-canary.mjs');
  const workflowPath = join(ROOT, '.github', 'workflows', 'comics-public-views-canary.yml');

  it('ships a staging-only anon canary script and a scheduled workflow', () => {
    expect(existsSync(scriptPath)).toBe(true);
    expect(existsSync(workflowPath)).toBe(true);

    const script = readFileSync(scriptPath, 'utf8');
    const workflow = readFileSync(workflowPath, 'utf8');

    expect(script).toContain('lbuqkcwlvqfyfzwgokdu.supabase.co');
    expect(script).not.toContain('zroevqmqnsyglyodgunz');
    expect(script).toContain('COMICS_CANARY_SUPABASE_ANON_KEY');
    expect(script).toContain('COMICS_CANARY_SUPABASE_URL');
    for (const view of PUBLIC_VIEWS) expect(script, view).toContain(view);
    expect(script).toContain('42501');
    expect(script).not.toMatch(/sb_publishable_[A-Za-z0-9_-]{10,}/);
    expect(script).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/);
    expect(script).not.toMatch(/sbp_[A-Za-z0-9_-]{10,}/);

    expect(workflow).toMatch(/^\s*schedule:\s*$/m);
    expect(workflow).toMatch(/^\s*workflow_dispatch:/m);
    expect(workflow).toContain('COMICS_CANARY_SUPABASE_ANON_KEY');
    expect(workflow).toContain('secrets.COMICS_CANARY_SUPABASE_ANON_KEY');
    expect(workflow).toContain('scripts/comics-public-views-canary.mjs');
    expect(workflow).not.toContain('zroevqmqnsyglyodgunz');
    expect(workflow).not.toMatch(/sb_publishable_[A-Za-z0-9_-]{10,}/);
    expect(workflow).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}/);

    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.['comics:views:canary']).toBe('node scripts/comics-public-views-canary.mjs');
  });

  it('fails closed with a clear message when the anon key is missing (no network call)', () => {
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: ROOT,
      env: {
        ...process.env,
        COMICS_CANARY_SUPABASE_URL: '',
        COMICS_CANARY_SUPABASE_ANON_KEY: '',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/COMICS_CANARY_SUPABASE_ANON_KEY/);
  });

  it('refuses any host that is not staging before reading or sending the key', () => {
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: ROOT,
      env: {
        ...process.env,
        COMICS_CANARY_SUPABASE_URL: 'https://example.supabase.co',
        COMICS_CANARY_SUPABASE_ANON_KEY: 'not-a-real-key',
      },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/staging host|refusing/i);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('not-a-real-key');
  });
});
