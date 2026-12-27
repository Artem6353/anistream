import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * GB-13: все GitHub Actions workflow используют Node 24.
 * Node 20 — EOL (апрель 2026), а npm-зависимости и next уже требуют 20.9+/22+.
 * Тест статический: на feature-ветках без PR workflow в CI не запускаются,
 * поэтому контракт проверяется здесь (дубль — tests/test_workflow_node_version.py).
 */
const workflowsDir = path.resolve(__dirname, '..', '.github', 'workflows');

function workflowFiles(): { name: string; text: string }[] {
  return readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
    .map((name) => ({ name, text: readFileSync(path.join(workflowsDir, name), 'utf8') }));
}

describe('GitHub Actions workflows: Node 24 (GB-13)', () => {
  it('there are at least a dozen workflows and none pins Node 20', () => {
    const files = workflowFiles();
    expect(files.length).toBeGreaterThan(10);

    const offenders: string[] = [];
    for (const file of files) {
      file.text.split(/\r?\n/).forEach((line, index) => {
        if (/^\s*#/.test(line)) return;
        if (/node-version\s*:\s*['"]?20(?:\.|['"]|\s|,|\}|$)/.test(line)) {
          offenders.push(`${file.name}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('every actions/setup-node block pins node-version to 24', () => {
    const offenders: string[] = [];
    for (const file of workflowFiles()) {
      const lines = file.text.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!/^\s*#/.test(line) && /actions\/setup-node@/.test(line)) {
          /* node-version может быть на следующих строках (with:) или в inline-форме e2e.yml. */
          const window = lines.slice(index, index + 6).join('\n');
          if (!/node-version\s*:\s*['"]?24['"]?/.test(window)) {
            offenders.push(`${file.name}:${index + 1}: ${line.trim()}`);
          }
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('every node-version pin in workflows is 24', () => {
    const versions = new Set<string>();
    for (const file of workflowFiles()) {
      for (const match of file.text.matchAll(/node-version\s*:\s*['"]?([0-9][0-9A-Za-z.]*)/g)) {
        versions.add(match[1].replace(/['"]$/, ''));
      }
    }
    expect([...versions]).toEqual(['24']);
  });
});
