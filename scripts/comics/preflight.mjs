#!/usr/bin/env node
/**
 * Read-only preflight для Comics Content Pipeline M1 (ops doc, раздел 1).
 *
 * Запускает scripts/comics/preflight.sql через psql и печатает отчёт.
 * Ничего не пишет в БД. Строка подключения берётся из PREFLIGHT_DB_URL
 * (или --db-url / SUPABASE_DB_URL) и НИКОГДА не печатается.
 *
 *   PREFLIGHT_DB_URL="postgresql://..." node scripts/comics/preflight.mjs
 *
 * Код выхода: 0 — FAIL-строк нет; 2 — есть строки с (FAIL) или WARN-подсказки;
 * 1 — psql недоступен или упал.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sqlPath = resolve(here, 'preflight.sql');

function argValue(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const dbUrl = argValue('--db-url') || process.env.PREFLIGHT_DB_URL || process.env.SUPABASE_DB_URL || '';
if (!dbUrl) {
  console.error('preflight: задайте PREFLIGHT_DB_URL (строка подключения staging, только чтение).');
  process.exit(1);
}
if (!existsSync(sqlPath)) {
  console.error(`preflight: не найден ${sqlPath}`);
  process.exit(1);
}

const psql = process.env.PSQL_BIN || 'psql';
const result = spawnSync(
  psql,
  [dbUrl, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-P', 'pager=off', '-f', sqlPath],
  { encoding: 'utf8', env: { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT || '15' } },
);

if (result.error) {
  console.error(`preflight: psql недоступен (${result.error.message}). Установите postgresql-client или выполните preflight.sql в SQL Editor.`);
  process.exit(1);
}
const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
process.stdout.write(out);
if (result.status !== 0) {
  console.error(`preflight: psql завершился с кодом ${result.status}`);
  process.exit(1);
}

const lines = out.split(/\r?\n/);
const fails = lines.filter((l) => l.includes('(FAIL)'));
const warns = lines.filter((l) => l.includes('(WARN'));
const missing = Number((out.match(/views_missing\s*\|\s*(\d+)/) || [])[1] ?? '0');
const invoker = Number((out.match(/views_with_security_invoker\s*\|\s*(\d+)/) || [])[1] ?? '0');
const noAnon = Number((out.match(/views_without_anon_select\s*\|\s*(\d+)/) || [])[1] ?? '0');
const noAuth = Number((out.match(/views_without_authenticated_select\s*\|\s*(\d+)/) || [])[1] ?? '0');

const problems = [];
if (fails.length) problems.push(`${fails.length} FAIL-строк(и) конфликтов имён`);
if (missing) problems.push(`отсутствуют view: ${missing}`);
if (invoker) problems.push(`view с security_invoker: ${invoker}`);
if (noAnon || noAuth) problems.push(`view без SELECT для anon/authenticated: ${noAnon}/${noAuth}`);
if (warns.length) problems.push(`${warns.length} предупреждени(й) (WARN)`);

if (problems.length) {
  console.error(`\nPREFLIGHT: ВНИМАНИЕ — ${problems.join('; ')}.`);
  process.exit(2);
}
console.error('\nPREFLIGHT: OK — конфликтов имён нет, view-слой в ожидаемом состоянии.');