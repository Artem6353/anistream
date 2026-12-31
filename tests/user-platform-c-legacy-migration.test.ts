/**
 * C migration: совместимость с унаследованной public.notification_preferences.
 *
 * На managed staging (aninova-staging) до миграции C уже существовала старая таблица
 * notification_preferences(user_id, new_episodes, general, updated_at) с PK (user_id)
 * из более ранней миграции ledger 20261213000001. Миграция C создаёт целевую таблицу
 * через CREATE TABLE IF NOT EXISTS и содержит идемпотентный блок приведения старой
 * таблицы к целевой схеме без потери данных.
 *
 * Уровень доказательства: настоящий PostgreSQL (PGlite), полная цепочка миграций,
 * старая таблица создаётся ДО применения миграции C — как на staging.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyFile, asRole, createHarness, setActor, sql } from '../scripts/lib/pglite-harness.mjs';

const C_MIGRATION = 'supabase/migrations/20261227030000_notifications_automation.sql';
const LEGACY_USER = 'c1000000-0000-4000-8000-000000000001';
const NEW_USER = 'c1000000-0000-4000-8000-000000000002';

let db: any;

beforeAll(async () => {
  db = await createHarness({ all: true, skip: ['20261213000001_notification_preferences.sql', '20261227030000_notifications_automation.sql'] });
  await db.exec(`
    create table public.notification_preferences (
      user_id uuid primary key references auth.users(id) on delete cascade,
      new_episodes boolean not null,
      general boolean not null,
      updated_at timestamptz not null
    );
    alter table public.notification_preferences enable row level security;
    create policy notification_preferences_own_select on public.notification_preferences
      for select to authenticated using (auth.uid() = user_id);
    create policy notification_preferences_own_insert on public.notification_preferences
      for insert to authenticated with check (auth.uid() = user_id);
    create policy notification_preferences_own_update on public.notification_preferences
      for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
    create policy notification_preferences_own_delete on public.notification_preferences
      for delete to authenticated using (auth.uid() = user_id);
    -- как в Supabase: default privileges public-схемы дают authenticated доступ к таблице (дальше решает RLS)
    grant select, insert, update, delete on public.notification_preferences to authenticated;
  `);
  await sql(db, 'insert into auth.users (id, email) values ($1, $2), ($3, $4)', [
    LEGACY_USER,
    'legacy@example.test',
    NEW_USER,
    'new@example.test',
  ]);
  await sql(db, 'insert into public.notification_preferences (user_id, new_episodes, general, updated_at) values ($1, $2, $3, now())', [
    LEGACY_USER,
    false,
    true,
  ]);
  await applyFile(db, C_MIGRATION);
}, 180_000);

afterAll(async () => {
  await db?.close();
});

describe('C migration on legacy notification_preferences', () => {
  it('приводит старую таблицу к целевой схеме C (колонки и PK)', async () => {
    const cols = await sql(
      db,
      "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'notification_preferences'",
    );
    const names = cols.map((r: any) => r.column_name);
    for (const c of ['user_id', 'category', 'channel', 'enabled', 'mode', 'updated_at']) expect(names).toContain(c);

    const pk = await sql(
      db,
      "select array_agg(a.attname::text order by k.ord) as cols from pg_constraint c join unnest(c.conkey) with ordinality as k(attnum, ord) on true join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum where c.conrelid = 'public.notification_preferences'::regclass and c.contype = 'p'",
    );
    expect(pk[0].cols).toEqual(['user_id', 'category', 'channel']);

    const checks = await sql(
      db,
      "select conname from pg_constraint where conrelid = 'public.notification_preferences'::regclass and contype = 'c'",
    );
    const checkNames = checks.map((r: any) => r.conname);
    expect(checkNames).toEqual(
      expect.arrayContaining([
        'notification_preferences_category_check',
        'notification_preferences_channel_check',
        'notification_preferences_mode_check',
      ]),
    );
  });

  it('переносит унаследованные флаги без потери смысла: general → system, new_episodes → anime_releases', async () => {
    const rows = await sql(
      db,
      'select category, channel, enabled, mode from public.notification_preferences where user_id = $1 order by category',
      [LEGACY_USER],
    );
    expect(rows).toEqual([
      { category: 'anime_releases', channel: 'in_app', enabled: false, mode: 'instant' },
      { category: 'system', channel: 'in_app', enabled: true, mode: 'instant' },
    ]);
  });

  it('новые строки матрицы вставляются/обновляются без указания унаследованных колонок', async () => {
    const up = await sql(
      db,
      "insert into public.notification_preferences (user_id, category, channel, enabled, mode) values ($1, 'follows', 'push', true, 'digest') on conflict (user_id, category, channel) do update set enabled = excluded.enabled, mode = excluded.mode returning category, channel, enabled, mode",
      [NEW_USER],
    );
    expect(up[0]).toEqual({ category: 'follows', channel: 'push', enabled: true, mode: 'digest' });
    const legacy = await sql(
      db,
      'select new_episodes, general from public.notification_preferences where user_id = $1 and category = $2',
      [NEW_USER, 'follows'],
    );
    expect(legacy[0]).toEqual({ new_episodes: false, general: false });

    await expect(
      sql(db, "insert into public.notification_preferences (user_id, category, channel) values ($1, 'bogus', 'in_app')", [NEW_USER]),
    ).rejects.toThrow(/notification_preferences_category_check/);
  });

  it('RLS: пользователь видит и меняет только свои настройки', async () => {
    await setActor(db, NEW_USER);
    const visible = await asRole(db, 'authenticated', () =>
      sql(db, 'select user_id, category from public.notification_preferences order by category'),
    );
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.every((r: any) => r.user_id === NEW_USER)).toBe(true);

    await setActor(db, NEW_USER);
    await expect(
      asRole(db, 'authenticated', () =>
        sql(db, "insert into public.notification_preferences (user_id, category, channel) values ($1, 'clubs', 'in_app')", [LEGACY_USER]),
      ),
    ).rejects.toThrow(/row-level security/i);
    await setActor(db, '');
  });

  it('notifications_ingest работает с приведённой таблицей (запрос настроек push/email не падает)', async () => {
    const first = await sql(db, "select public.notifications_ingest($1, 'new_follower', 'follows', 'Тест', 'Тело', '/notifications', 'user', 'x', 'legacy:test:1') as r", [
      LEGACY_USER,
    ]);
    expect(first[0].r.ok).toBe(true);
    expect(first[0].r.created).toBe(true);
    const second = await sql(db, "select public.notifications_ingest($1, 'new_follower', 'follows', 'Тест', 'Тело', '/notifications', 'user', 'x', 'legacy:test:1') as r", [
      LEGACY_USER,
    ]);
    expect(second[0].r.created).toBe(false);
  });
});
