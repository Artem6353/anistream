import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { join, resolve } from 'node:path';

/**
 * Общий PGlite-харнесс миграций (B2/B3).
 *
 * Накатывает файлы из supabase/migrations в ЛЕКСИКОГРАФИЧЕСКОМ порядке — ровно
 * так, как это делает Supabase CLI. Заглушки вместо схем Supabase (auth, storage,
 * роли) лежат в supabase/tests/migrations/supabase_stubs.sql.
 *
 * Уровень доказательства: это настоящий PostgreSQL (WASM) со схемой и триггерами,
 * но НЕ Supabase и НЕ PostgREST. Проверяются объекты БД, а не HTTP-слой.
 */

export const ROOT = resolve(import.meta.dirname, '..', '..');

const MIGRATIONS_DIR = join(ROOT, 'supabase', 'migrations');
const STUBS = join(ROOT, 'supabase', 'tests', 'migrations', 'supabase_stubs.sql');

/** Все миграции каталога в порядке применения (лексикографический = порядок CLI). */
export const MIGRATION_FILES = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort();

/*
 * B3: набор, который накатывается тестами канонической цепочки.
 *
 * Устаревшие файлы, которые заменены переименованными версиями, в этот список не
 * входят — иначе одна и та же миграция применилась бы дважды.
 */
export const MIGRATIONS = MIGRATION_FILES.filter(
  (name) => name >= '20261123000001_comics_foundation.sql' || name.startsWith('202611'),
);

/*
 * B4: базовая цепочка (001_schema.sql → 20261119_audit…).
 *
 * Тесты B3-I…B3-K и каталога комиксов сеют данные в public.profiles и ждут
 * полноценную схему, поэтому им нужен режим createHarness({ all: true }). При этом
 * два файла нельзя накатывать поверх заглушек:
 *
 *   20261012000001_titles.sql — заглушка supabase_stubs.sql уже создаёт
 *     public.titles в «Supabase-форме», и миграция падает с `column "status"
 *     does not exist` (её индексы опираются на legacy-схему файла каталога);
 *   20261118_db_storage_report.sql — опирается на объекты отчёта Supabase CLI.
 *
 * Такой харнесс накатывает базовую цепочку целиком и пропускает эти два файла.
 * Уровень доказательства не меняется: это настоящий PostgreSQL (WASM), не Supabase.
 */
export const BASE_DEPENDENCIES = [
  '001_schema.sql',
  '002_profile_rls.sql',
  '003_review_reactions.sql',
  '004_profiles_storage.sql',
  '005_profiles_username_backfill.sql',
  '006_follows.sql',
  '007_clubs.sql',
  '008_dm.sql',
  '009_forum.sql',
  '010_rls_hardening.sql',
  '011_dmca_reports_rls.sql',
  '012_drop_stray_reaction_policies.sql',
  '20261010215216_harden_social_rls.sql',
  '20261010215240_fix_review_function_search_path.sql',
  '20261010215346_optimize_rls_policy_checks_and_fk_indexes.sql',
  '20261012000002_episodes.sql',
  '20261012000003_episode_sources.sql',
  '20261012000004_airing_schedule.sql',
  '20261012000005_set_episodes_released.sql',
  '20261111202603_20261112_push_subs_endpoint_unique.sql',
  '20261119023629_audit_p0_p1_20261119.sql',
];

/** Файлы, несовместимые с заглушками (см. комментарий выше). */
export const SKIPPED_ON_STUBS = ['20261012000001_titles.sql', '20261118_db_storage_report.sql'];

/*
 * Discovery RPC (architecture B) создаёт public.discovery_rpc_*, тела которых
 * обращаются к schema discovery. Сама schema discovery.* в репозиторий не входит
 * (foundation создан out-of-band на staging), поэтому в общем PGlite-харнессе
 * миграция падает с "schema discovery does not exist". Её контракт проверяется
 * статически (tests/discovery-preflight-ci.test.ts), а на staging она
 * применяется владельцем вручную; здесь файл сознательно не накатывается.
 */
export const REQUIRES_OUT_OF_BAND_SCHEMA = ['20261221030941_discovery_rpc_architecture_b.sql'];

function readMigration(name) {
  return readFileSync(name.includes('/') ? join(ROOT, name) : join(MIGRATIONS_DIR, name), 'utf8');
}

/** Применяет файл миграции или rollback по пути относительно корня репозитория. */
export async function applyFile(db, relativePath) {
  await db.exec(readFileSync(join(ROOT, relativePath), 'utf8'));
}

/** Построчный запуск: удобно для тестов, которым нужны параметры. */
export async function sql(db, statement, params = []) {
  const result = await db.query(statement, params);
  return result.rows;
}

/**
 * Подменяет `request.jwt.claim.sub` — так PostgREST сообщает Supabase, кто клиент.
 *
 * ВАЖНО: сам по себе это ещё не RLS. Харнесс подключается ролью postgres, а она,
 * как service_role в Supabase, политики обходит. Чтобы проверить политику,
 * используйте asRole(db, 'authenticated', fn) — только тогда строки фильтруются.
 */
export async function setActor(db, uid) {
  await db.exec(`select set_config('request.jwt.claim.sub', '${uid ?? ''}', false);`);
}

/** Выполняет fn от имени роли БД (authenticated/anon) — реальная проверка RLS. */
export async function asRole(db, role, fn) {
  await db.exec(`set role ${role};`);
  try {
    return await fn();
  } finally {
    await db.exec('reset role;');
  }
}

/** Ожидает провал запроса с сообщением, подходящим под регулярку. */
export async function expectReject(db, statement, pattern, params = []) {
  try {
    await db.query(statement, params);
  } catch (error) {
    /* Возвращаем сообщение: тесту часто мало «упало», нужно ещё и почему. */
    expect(error.message).toMatch(pattern);
    return error.message;
  }
  throw new Error('ожидался отказ базы, но запрос прошёл');
}

/**
 * Создаёт пустую базу и накатывает миграции.
 *
 * options.all     — накатить ВСЕ файлы, включая базовые (001_schema.sql и т.п.).
 * options.before  — применить эти файлы ПЕРВЫМИ (в указанном порядке).
 * options.skip    — не применять эти файлы.
 * options.only    — применить ровно эти файлы (без базовой цепочки).
 */
export async function createHarness(options = {}) {
  const { all = false, skip = [], only = null } = options;
  const before = [...BASE_DEPENDENCIES, ...(options.before ?? [])];

  const base = only ? [...only] : all ? [...MIGRATION_FILES] : [...MIGRATIONS];
  const ordered = [...new Set([...before, ...base])].filter(
    (name) =>
      !skip.includes(name) &&
      !SKIPPED_ON_STUBS.includes(name) &&
      !REQUIRES_OUT_OF_BAND_SCHEMA.includes(name),
  );

  const db = new PGlite();
  await db.waitReady;
  await db.exec(readFileSync(STUBS, 'utf8'));
  for (const name of ordered) await db.exec(readMigration(name));
  return db;
}