import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P3 (episode automation): Daily episode push падал с 14.12.2026 с
 * "Supabase read failed: 401 Invalid API key", потому что workflow передавали
 * устаревший секрет SUPABASE_URL, а актуальный URL проекта лежит в
 * NEXT_PUBLIC_SUPABASE_URL (им пользуются sync-*, hydrate, db-size и др.).
 * QA e2e падал по той же причине (401 в блоке data). Тест статически закрепляет:
 *   - ни один workflow не пробрасывает SUPABASE_URL: secrets.SUPABASE_URL без fallback;
 *   - push-daily, push-test, qa-e2e и hydrate используют NEXT_PUBLIC_SUPABASE_URL || SUPABASE_URL;
 *   - send-push.mjs и qa-e2e.mjs предпочитают NEXT_PUBLIC_SUPABASE_URL.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = path.join(root, '.github', 'workflows');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');
const workflowFiles = readdirSync(workflowsDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
const FALLBACK = /SUPABASE_URL:\s*\$\{\{\s*secrets\.NEXT_PUBLIC_SUPABASE_URL \|\| secrets\.SUPABASE_URL\s*\}\}/;

describe('episode automation workflows and scripts (P3)', () => {
  it('no workflow passes the stale SUPABASE_URL secret without the NEXT_PUBLIC_SUPABASE_URL fallback', () => {
    const offenders: string[] = [];
    for (const file of workflowFiles) {
      const lines = readFileSync(path.join(workflowsDir, file), 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (/^\s*SUPABASE_URL:\s*\$\{\{\s*secrets\.SUPABASE_URL\s*\}\}\s*$/.test(line)) {
          offenders.push(file + ': ' + line.trim());
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('push-daily, push-test, qa-e2e and hydrate resolve SUPABASE_URL through NEXT_PUBLIC_SUPABASE_URL', () => {
    for (const file of ['push-daily.yml', 'push-test.yml', 'qa-e2e.yml', 'hydrate.yml']) {
      expect(readFileSync(path.join(workflowsDir, file), 'utf8'), file).toMatch(FALLBACK);
    }
  });

  it('push-daily and push-test still pass VAPID and service-key secrets to send-push.mjs', () => {
    for (const file of ['push-daily.yml', 'push-test.yml']) {
      const text = readFileSync(path.join(workflowsDir, file), 'utf8');
      expect(text, file).toContain('node scripts/send-push.mjs');
      expect(text, file).toMatch(/VAPID_PUBLIC:\s*\$\{\{\s*secrets\.VAPID_PUBLIC\s*\}\}/);
      expect(text, file).toMatch(/VAPID_PRIVATE:\s*\$\{\{\s*secrets\.VAPID_PRIVATE\s*\}\}/);
      expect(text, file).toMatch(/SUPABASE_SERVICE_KEY:\s*\$\{\{\s*secrets\.SUPABASE_SERVICE_KEY\s*\}\}/);
    }
  });

  it('send-push.mjs prefers NEXT_PUBLIC_SUPABASE_URL and normalizes the trailing slash', () => {
    const line = read('scripts/send-push.mjs').split(/\r?\n/).find((l) => l.startsWith('const SUPA_URL'));
    expect(line).toBeTruthy();
    expect(line!.indexOf('NEXT_PUBLIC_SUPABASE_URL')).toBeGreaterThan(-1);
    expect(line!.indexOf('NEXT_PUBLIC_SUPABASE_URL')).toBeLessThan(line!.indexOf('process.env.SUPABASE_URL'));
    expect(line).toContain("replace(/\\/$/, '')");
  });

  it('send-push.mjs reports the project host (not the key) when the Supabase read fails', () => {
    const text = read('scripts/send-push.mjs');
    expect(text).toContain('new URL(SUPA_URL).host');
    expect(text).toMatch(/Supabase read failed/);
    expect(text).not.toMatch(/console\.(log|error)\([^)]*SUPA_KEY/);
  });

  it('qa-e2e.mjs prefers NEXT_PUBLIC_SUPABASE_URL over the stale SUPABASE_URL', () => {
    const line = read('scripts/qa-e2e.mjs').split(/\r?\n/).find((l) => l.startsWith('const SUPA_URL'));
    expect(line).toBeTruthy();
    expect(line!.indexOf('NEXT_PUBLIC_SUPABASE_URL')).toBeLessThan(line!.indexOf('process.env.SUPABASE_URL'));
  });
});
