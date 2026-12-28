/**
 * Локальное зеркало RLS-контрактов из tests/rls-contracts.test.ts (6 контрактов).
 *
 * Почему отдельный файл: tests/rls-contracts.test.ts требует живой локальный
 * Supabase-стек (HTTP/PostgREST) и в обычном `npm test` пропускается. Здесь те же
 * контракты проверяются на настоящем PostgreSQL (PGlite) с полной цепочкой
 * миграций и реальными ролями anon / authenticated / service_role.
 *
 * Уровень доказательства: PostgreSQL (WASM) + RLS + гранты, но НЕ PostgREST и
 * НЕ hosted Supabase. HTTP-статусы 401/403 здесь соответствуют SQLSTATE 42501.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRole, createHarness, setActor } from '../scripts/lib/pglite-harness.mjs';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const SEED_REVIEW = 'rls-seed-review';

let db: any;

type SqlError = { code?: string; message?: string };

/** Ожидает отказ БД с конкретным SQLSTATE (42501 = insufficient_privilege / RLS). */
async function expectSqlError(fn: () => Promise<unknown>, pattern: RegExp, code = '42501') {
  try {
    await fn();
  } catch (error) {
    const sqlError = error as SqlError;
    expect(sqlError.code, sqlError.message).toBe(code);
    expect(sqlError.message ?? '').toMatch(pattern);
    return sqlError.message ?? '';
  }
  throw new Error('ожидался отказ базы, но запрос прошёл');
}

async function count(table: string, where = 'true', params: unknown[] = []): Promise<number> {
  const result = await db.query(`select count(*)::int as n from public.${table} where ${where}`, params);
  return Number(result.rows[0].n);
}

beforeAll(async () => {
  db = await createHarness({ all: true });

  await db.exec(`
    insert into auth.users (id, email) values
      ('${ALICE}', 'alice@test.local'),
      ('${BOB}', 'bob@test.local')
    on conflict (id) do nothing;

    -- Эмулируем default privileges Supabase (anon/authenticated имеют доступ к
    -- public-таблицам), но с учётом отзывов из миграций:
    --   * 20261227020000: revoke update, delete on reviews from anon;
    --                     revoke insert, update, delete on review_reactions from anon.
    grant select, insert on public.reviews to anon;
    grant select, insert, update, delete on public.reviews to authenticated;
    grant select on public.review_reactions to anon;
    grant select, insert, update, delete on public.review_reactions to authenticated;
    grant select, insert, update, delete
      on public.push_subs, public.dmca_requests, public.source_reports, public.profile_history
      to anon, authenticated;
    grant all
      on public.reviews, public.review_reactions, public.push_subs,
         public.dmca_requests, public.source_reports, public.profile_history
      to service_role;
  `);

  await asRole(db, 'service_role', async () => {
    await db.query(
      `insert into public.reviews (id, slug, name, text, ts, rating, user_id)
       values ($1, 'rls-contract', 'Alice', 'contract seed', $2, 5, $3)`,
      [SEED_REVIEW, Date.now(), ALICE],
    );
  });
});

afterAll(async () => {
  await setActor(db, '');
  await db?.close();
});

describe('RLS-контракты локально (PGlite): зеркало tests/rls-contracts.test.ts', () => {
  it('гранты после миграций: anon не может UPDATE/DELETE reviews и INSERT/UPDATE/DELETE review_reactions', async () => {
    const row = (
      await db.query(`
        select
          has_table_privilege('anon', 'public.reviews', 'SELECT') as anon_reviews_select,
          has_table_privilege('anon', 'public.reviews', 'INSERT') as anon_reviews_insert,
          has_table_privilege('anon', 'public.reviews', 'UPDATE') as anon_reviews_update,
          has_table_privilege('anon', 'public.reviews', 'DELETE') as anon_reviews_delete,
          has_table_privilege('anon', 'public.review_reactions', 'SELECT') as anon_reactions_select,
          has_table_privilege('anon', 'public.review_reactions', 'INSERT') as anon_reactions_insert,
          has_table_privilege('anon', 'public.review_reactions', 'UPDATE') as anon_reactions_update,
          has_table_privilege('anon', 'public.review_reactions', 'DELETE') as anon_reactions_delete
      `)
    ).rows[0];
    expect(row).toEqual({
      anon_reviews_select: true,
      anon_reviews_insert: true,
      anon_reviews_update: false,
      anon_reviews_delete: false,
      anon_reactions_select: true,
      anon_reactions_insert: false,
      anon_reactions_update: false,
      anon_reactions_delete: false,
    });
  });

  it('anon НЕ пишет реакции (010/012: insert только service_role, у anon отозван)', async () => {
    const message = await expectSqlError(
      () =>
        asRole(db, 'anon', () =>
          db.query(
            `insert into public.review_reactions (review_id, user_id, kind)
             values ($1, 'anon-uid', 'like')`,
            [SEED_REVIEW],
          ),
        ),
      /permission denied for table review_reactions/,
    );
    expect(message).toContain('permission denied');
    expect(await count('review_reactions', 'review_id = $1', [SEED_REVIEW])).toBe(0);
  });

  it('anon НЕ пишет отзывы (insert только service_role/authenticated-own) — RLS отклоняет', async () => {
    await expectSqlError(
      () =>
        asRole(db, 'anon', () =>
          db.query(
            `insert into public.reviews (id, slug, name, text, ts, user_id)
             values ('anon-review', 'x', 'x', 'x', $1, 'anon')`,
            [Date.now()],
          ),
        ),
      /row-level security policy for table "reviews"/,
    );
    expect(await count('reviews', 'id = $1', ['anon-review'])).toBe(0);
  });

  it('anon НЕ пишет push_subs / dmca_requests / source_reports (service_role-only insert)', async () => {
    const now = Date.now();
    const attempts: Array<[string, string, unknown[]]> = [
      ['push_subs', `insert into public.push_subs (id, endpoint, keys) values ('anon-push', 'https://push.example/anon', '{}'::jsonb)`, []],
      [
        'dmca_requests',
        `insert into public.dmca_requests (id, email, url, rights, text, ts) values ('anon-dmca', 'a@b.c', 'https://x', true, 'x', $1)`,
        [now],
      ],
      [
        'source_reports',
        `insert into public.source_reports (id, slug, episode, source, problem, ts) values ('anon-report', 'x', 1, 'src', 'broken', $1)`,
        [now],
      ],
    ];
    for (const [table, statement, params] of attempts) {
      await expectSqlError(
        () => asRole(db, 'anon', () => db.query(statement, params)),
        new RegExp(`row-level security policy for table "${table}"`),
      );
      expect(await count(table), table).toBe(0);
    }
  });

  it('authenticated тоже НЕ пишет push_subs / dmca_requests / source_reports (политика только service_role)', async () => {
    const now = Date.now();
    await setActor(db, ALICE);
    try {
      const attempts: Array<[string, string, unknown[]]> = [
        ['push_subs', `insert into public.push_subs (id, endpoint, keys) values ('auth-push', 'https://push.example/auth', '{}'::jsonb)`, []],
        [
          'dmca_requests',
          `insert into public.dmca_requests (id, email, url, rights, text, ts) values ('auth-dmca', 'a@b.c', 'https://x', true, 'x', $1)`,
          [now],
        ],
        [
          'source_reports',
          `insert into public.source_reports (id, slug, episode, source, problem, ts) values ('auth-report', 'x', 1, 'src', 'broken', $1)`,
          [now],
        ],
      ];
      for (const [table, statement, params] of attempts) {
        await expectSqlError(
          () => asRole(db, 'authenticated', () => db.query(statement, params)),
          new RegExp(`row-level security policy for table "${table}"`),
        );
        expect(await count(table), table).toBe(0);
      }
    } finally {
      await setActor(db, '');
    }
  });

  it('service_role пишет push_subs / dmca_requests / source_reports', async () => {
    const now = Date.now();
    await asRole(db, 'service_role', async () => {
      await db.query(`insert into public.push_subs (id, endpoint, keys) values ('svc-push', 'https://push.example/svc', '{}'::jsonb)`);
      await db.query(
        `insert into public.dmca_requests (id, email, url, rights, text, ts) values ('svc-dmca', 'a@b.c', 'https://x', true, 'x', $1)`,
        [now],
      );
      await db.query(
        `insert into public.source_reports (id, slug, episode, source, problem, ts) values ('svc-report', 'x', 1, 'src', 'broken', $1)`,
        [now],
      );
    });
    expect(await count('push_subs', 'id = $1', ['svc-push'])).toBe(1);
    expect(await count('dmca_requests', 'id = $1', ['svc-dmca'])).toBe(1);
    expect(await count('source_reports', 'id = $1', ['svc-report'])).toBe(1);
  });

  it('service_role пишет отзыв; anon читает его в публичной ленте', async () => {
    const id = 'svc-review';
    await asRole(db, 'service_role', async () => {
      const inserted = await db.query(
        `insert into public.reviews (id, slug, name, text, ts, rating, user_id)
         values ($1, 'rls-contract-2', 'Alice', 'contract seed 2', $2, 5, $3)
         returning id`,
        [id, Date.now(), ALICE],
      );
      expect(inserted.rows).toEqual([{ id }]);
    });
    const seen = await asRole(db, 'anon', () =>
      db.query(`select id, text from public.reviews where id = $1`, [id]),
    );
    expect(seen.rows).toEqual([{ id, text: 'contract seed 2' }]);
  });

  it('автор правит СВОЙ отзыв; чужой и анонимный — нет (010/20261227: reviews_update author-only)', async () => {
    const ownEdit = async () => {
      await setActor(db, ALICE);
      return asRole(db, 'authenticated', () =>
        db.query(`update public.reviews set text = 'edited by owner' where id = $1 returning text`, [SEED_REVIEW]),
      );
    };
    const own = await ownEdit();
    expect(own.rows).toEqual([{ text: 'edited by owner' }]);
    await setActor(db, '');

    const foreignEdit = async () => {
      await setActor(db, BOB);
      return asRole(db, 'authenticated', () =>
        db.query(`update public.reviews set text = 'hacked by bob' where id = $1 returning text`, [SEED_REVIEW]),
      );
    };
    const foreign = await foreignEdit();
    expect(foreign.rows).toEqual([]); // 0 строк: USING отфильтровал чужой отзыв
    await setActor(db, '');

    await expectSqlError(
      () =>
        asRole(db, 'anon', () =>
          db.query(`update public.reviews set text = 'hacked by anon' where id = $1`, [SEED_REVIEW]),
        ),
      /permission denied for table reviews/,
    );

    const after = await asRole(db, 'anon', () =>
      db.query(`select text from public.reviews where id = $1`, [SEED_REVIEW]),
    );
    expect(after.rows).toEqual([{ text: 'edited by owner' }]);
  });

  it('authenticated вставляет только свой отзыв (reviews_insert_authenticated), чужой user_id — отказ', async () => {
    await setActor(db, ALICE);
    try {
      const own = await asRole(db, 'authenticated', () =>
        db.query(
          `insert into public.reviews (id, slug, name, text, ts, user_id)
           values ('alice-own-review', 'rls-contract', 'Alice', 'own review', $1, $2)
           returning id`,
          [Date.now(), ALICE],
        ),
      );
      expect(own.rows).toEqual([{ id: 'alice-own-review' }]);
    } finally {
      await setActor(db, '');
    }

    await setActor(db, ALICE);
    try {
      await expectSqlError(
        () =>
          asRole(db, 'authenticated', () =>
            db.query(
              `insert into public.reviews (id, slug, name, text, ts, user_id)
               values ('alice-spoofed-review', 'rls-contract', 'Bob', 'spoofed', $1, $2)`,
              [Date.now(), BOB],
            ),
          ),
        /row-level security policy for table "reviews"/,
      );
    } finally {
      await setActor(db, '');
    }
    expect(await count('reviews', 'id = $1', ['alice-spoofed-review'])).toBe(0);
  });

  it('service_role пишет реакцию и anon её читает; anon удалять не может; authenticated удаляет только свою', async () => {
    await asRole(db, 'service_role', async () => {
      const inserted = await db.query(
        `insert into public.review_reactions (review_id, user_id, kind)
         values ($1, 'device-uid-1', 'like') returning kind`,
        [SEED_REVIEW],
      );
      expect(inserted.rows).toEqual([{ kind: 'like' }]);
    });
    // Триггер 003 пересчитал счётчик отзыва.
    expect((await db.query(`select likes from public.reviews where id = $1`, [SEED_REVIEW])).rows[0].likes).toBe(1);

    const seen = await asRole(db, 'anon', () =>
      db.query(`select kind from public.review_reactions where review_id = $1`, [SEED_REVIEW]),
    );
    expect(seen.rows).toEqual([{ kind: 'like' }]);

    await expectSqlError(
      () =>
        asRole(db, 'anon', () =>
          db.query(`delete from public.review_reactions where review_id = $1 and user_id = 'device-uid-1'`, [SEED_REVIEW]),
        ),
      /permission denied for table review_reactions/,
    );

    // Bob не может удалить чужую реакцию (0 строк), а свою — может.
    await asRole(db, 'service_role', async () => {
      await db.query(
        `insert into public.review_reactions (review_id, user_id, kind) values ($1, $2, 'like')`,
        [SEED_REVIEW, BOB],
      );
    });
    await setActor(db, BOB);
    try {
      const foreign = await asRole(db, 'authenticated', () =>
        db.query(
          `delete from public.review_reactions where review_id = $1 and user_id = 'device-uid-1' returning user_id`,
          [SEED_REVIEW],
        ),
      );
      expect(foreign.rows).toEqual([]);
      const own = await asRole(db, 'authenticated', () =>
        db.query(`delete from public.review_reactions where review_id = $1 and user_id = $2 returning user_id`, [
          SEED_REVIEW,
          BOB,
        ]),
      );
      expect(own.rows).toEqual([{ user_id: BOB }]);
    } finally {
      await setActor(db, '');
    }
    expect(await count('review_reactions', 'review_id = $1', [SEED_REVIEW])).toBe(1); // осталась только чужая для bob
  });

  it('profile_history: service пишет; anon видит пусто; владелец видит свою запись; чужой — нет; чужую вставку отклоняет RLS', async () => {
    await asRole(db, 'service_role', async () => {
      const inserted = await db.query(
        `insert into public.profile_history (user_id, slug, episode, updated_at)
         values ($1, 'rls-contract', 1, now()) returning slug`,
        [ALICE],
      );
      expect(inserted.rows).toEqual([{ slug: 'rls-contract' }]);
    });

    const anon = await asRole(db, 'anon', () =>
      db.query(`select slug from public.profile_history where user_id = $1`, [ALICE]),
    );
    expect(anon.rows).toEqual([]);

    await setActor(db, ALICE);
    try {
      const mine = await asRole(db, 'authenticated', () =>
        db.query(`select slug from public.profile_history where user_id = $1`, [ALICE]),
      );
      expect(mine.rows).toEqual([{ slug: 'rls-contract' }]);
    } finally {
      await setActor(db, '');
    }

    await setActor(db, BOB);
    try {
      const foreign = await asRole(db, 'authenticated', () =>
        db.query(`select slug from public.profile_history where user_id = $1`, [ALICE]),
      );
      expect(foreign.rows).toEqual([]);

      await expectSqlError(
        () =>
          asRole(db, 'authenticated', () =>
            db.query(
              `insert into public.profile_history (user_id, slug, episode, updated_at)
               values ($1, 'spoofed', 1, now())`,
              [ALICE],
            ),
          ),
        /row-level security policy for table "profile_history"/,
      );
    } finally {
      await setActor(db, '');
    }
    expect(await count('profile_history', 'slug = $1', ['spoofed'])).toBe(0);
  });
});