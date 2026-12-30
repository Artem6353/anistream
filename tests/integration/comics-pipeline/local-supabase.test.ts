/**
 * Comics Content Pipeline M1 — Local Supabase Integration (spec 10.2).
 *
 * Уровень доказательства: настоящий стек Supabase (Postgres + PostgREST +
 * GoTrue + Storage) в CI (GitHub-hosted ubuntu-latest + Docker), запросы идут
 * через HTTP с реальными JWT пользователей и ролями из comic_pipeline_actors.
 *
 * Набор запускается только при наличии SUPA_TEST_URL / SUPA_TEST_ANON /
 * SUPA_TEST_SERVICE (как tests/rls-contracts.test.ts); локально без стека
 * пропускается. Роли сидируются напрямую в БД через psql (SUPA_TEST_DB_URL),
 * т.к. comic_pipeline_actors закрыта для anon/authenticated/service_role.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const URL = process.env.SUPA_TEST_URL ?? '';
const ANON = process.env.SUPA_TEST_ANON ?? '';
const SERVICE = process.env.SUPA_TEST_SERVICE ?? '';
const DB_URL = process.env.SUPA_TEST_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const run = URL && ANON && SERVICE ? describe : describe.skip;

/* ------------------------------------------------------------------ */
/* Низкоуровневые helpers                                              */
/* ------------------------------------------------------------------ */

interface User {
  id: string;
  token: string;
  email: string;
}

interface HttpResult {
  status: number;
  body: any;
  text: string;
}

function psql(sql: string): string {
  const res = spawnSync('psql', [DB_URL, '-v', 'ON_ERROR_STOP=1', '-q', '-t', '-A', '-c', sql], { encoding: 'utf8' });
  if (res.error) throw new Error('psql недоступен (нужен postgresql-client): ' + res.error.message);
  if (res.status !== 0) throw new Error(`psql failed (${res.status}): ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

async function signup(prefix: string): Promise<User> {
  const stamp = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const email = `${prefix}-${stamp}@test.local`;
  const res = await fetch(`${URL}/auth/v1/signup`, {
    method: 'POST',
    headers: { apikey: ANON, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'passw0rd-123' }),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  const token = body.access_token ?? '';
  const id = body.id ?? body.user?.id ?? '';
  if (res.status !== 200 || !token || !id) {
    throw new Error(`signup ${prefix} failed: ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  return { id, token, email };
}

async function rpc(
  token: string,
  fn: string,
  args: Record<string, unknown>,
  schema: 'public' | 'comics_internal' = 'public',
): Promise<HttpResult> {
  const key = token === SERVICE ? SERVICE : ANON;
  const res = await fetch(`${URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(schema === 'public' ? {} : { 'Content-Profile': schema, 'Accept-Profile': schema }),
    },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}

function ok(r: HttpResult, label = ''): any {
  expect(r.status, `${label} ожидался 200, получено ${r.status}: ${r.text.slice(0, 400)}`).toBe(200);
  return r.body;
}

function err(r: HttpResult, code: string, messagePart?: string): any {
  expect(r.status, `ожидалась ошибка ${code}, получено ${r.status}: ${r.text.slice(0, 300)}`).toBeGreaterThanOrEqual(400);
  // Direct PostgREST exposes raised SQLSTATE 55000 as HTTP 500. The Next.js
  // admin route maps the same domain conflict to HTTP 409 for browser clients.
  if (code === '55000') {
    expect(r.status, `SQLSTATE 55000 via PostgREST: ${r.text.slice(0, 300)}`).toBe(500);
  } else {
    expect(r.status, `ожидалась клиентская ошибка ${code}: ${r.text.slice(0, 300)}`).toBeLessThan(500);
  }
  expect(r.body?.code, `код ошибки (${r.text.slice(0, 300)})`).toBe(code);
  if (messagePart) expect(String(r.body?.message ?? '')).toContain(messagePart);
  return r.body;
}

async function uploadObject(token: string, objectPath: string, bytes: Uint8Array): Promise<HttpResult> {
  const res = await fetch(`${URL}/storage/v1/object/comic-pages/${objectPath}`, {
    method: 'POST',
    headers: { apikey: ANON, Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
    body: bytes as unknown as BodyInit,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* текст */
  }
  return { status: res.status, body, text };
}

/* ------------------------------------------------------------------ */
/* Доменные данные (синтетические, без реальных прав/контента)         */
/* ------------------------------------------------------------------ */

const SHA1 = '1'.repeat(64);
const SHA2 = '2'.repeat(64);
const TERMS_URL = 'https://example.test/comics/terms/src-a';
const TEXT_RAW = '# Глава 2\r\n\r\nТекст второй главы.\r\n\r\n';
const TEXT_NORM = TEXT_RAW.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '') + '\n';
const TEXT_SHA = createHash('sha256').update(TEXT_NORM, 'utf8').digest('hex');
const MIME_SIG: Record<string, string> = { webp: 'image/webp', png: 'image/png', jpeg: 'image/jpeg', avif: 'image/avif' };

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function manifest(tag: string): any {
  const sourceKey = 'src-a';
  return {
    schema_version: 1,
    import_key: `import-${tag}`,
    work: {
      internal_key: `comic:int:${tag}`,
      slug: `int-${tag}`,
      title_ru: `Интеграция: ${tag}`,
      kind: 'manga',
      description_ru: 'Синтетическое описание работы.',
      publication_year: 2024,
      publishing_status: 'ongoing',
      country_code: 'JP',
      genres: ['драма'],
      cover_url: null,
    },
    sources: [
      {
        source_key: sourceKey,
        reading_mode: 'licensed_hosted',
        language: 'ru',
        source_name: 'Синтетический источник',
        source_url: 'https://example.test/comics/read/src-a',
        terms_url: TERMS_URL,
        attribution_text: 'Источник: Синтетический источник',
      },
    ],
    chapters: [
      {
        chapter_key: 'ch-1',
        source_key: sourceKey,
        chapter_number_text: '1',
        chapter_number: 1,
        chapter_kind: 'regular',
        title_ru: 'Глава 1',
        published_at: '2025-01-10',
        content_kind: 'images',
        pages: [
          { page_number: 1, sha256: SHA1, width: 900, height: 1300, format: 'png', byte_size: 1000 },
          { page_number: 2, sha256: SHA2, width: 900, height: 1300, format: 'png', byte_size: 2000 },
        ],
      },
      {
        chapter_key: 'ch-2',
        source_key: sourceKey,
        chapter_number_text: '2',
        chapter_number: 2,
        chapter_kind: 'regular',
        title_ru: 'Глава 2',
        published_at: '2025-01-17',
        content_kind: 'text',
        text: { format: 'markdown', sha256: TEXT_SHA },
      },
    ],
    rights: [
      {
        right_key: 'metadata',
        permission: 'metadata',
        rights_holder: 'Синтетический правообладатель Мета',
        legal_basis: 'Договор № M-1 от 2025-01-01',
        evidence_ref: 'https://example.test/comics/evidence/metadata',
        valid_from: '2025-01-01',
        valid_until: '2099-12-31',
        territories: ['RU'],
        chapters_all: true,
      },
      {
        right_key: 'translation',
        permission: 'translation',
        rights_holder: 'Синтетический правообладатель Перевод',
        legal_basis: 'Договор № T-1 от 2025-01-01',
        evidence_ref: 'https://example.test/comics/evidence/translation',
        valid_from: '2025-01-01',
        valid_until: '2099-12-31',
        territories: ['RU'],
        language: 'ru',
        chapters_all: true,
      },
      {
        right_key: `hosting-${sourceKey}`,
        permission: 'hosting',
        source_key: sourceKey,
        rights_holder: 'Синтетический правообладатель Хостинг',
        legal_basis: 'Договор № H-1 от 2025-01-01',
        evidence_ref: 'https://example.test/comics/evidence/hosting',
        valid_from: '2025-01-01',
        valid_until: '2099-12-31',
        territories: ['WORLDWIDE'],
        chapters_all: true,
      },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Сценарий: stage → submit → (опц.) одобрения → верификация → publish */
/* ------------------------------------------------------------------ */

interface Scenario {
  tag: string;
  importId: string;
  workId: string;
  sourceId: string;
  chapterImg: string;
  chapterText: string;
  rights: Record<string, string>;
}

let users: {
  op1: User;
  op2: User;
  rev1: User;
  rev2: User;
  pub: User;
  plain: User;
};

async function stageAndSubmit(tag: string, op: User = users.op1): Promise<Scenario> {
  const staged = ok(
    await rpc(op.token, 'comic_stage_import', { p_manifest: manifest(tag), p_request_key: `stage-${tag}-0001` }),
    'comic_stage_import',
  );
  expect(staged.status).toBe('staged');
  const importId: string = staged.import_id;
  const workId: string = staged.work_id;
  ok(await rpc(op.token, 'comic_submit_import', { p_import_id: importId, p_request_key: `submit-${tag}-0001` }), 'submit');

  const view = ok(await rpc(users.rev1.token, 'comic_import_view', { p_import_id: importId }), 'import_view');
  const rights: Record<string, string> = {};
  for (const r of view.rights as Array<{ permission: string; right_id: string }>) rights[r.permission] = r.right_id;
  const chapters = view.chapters as Array<{ chapter_key: string; chapter_id: string }>;
  const chapterImg = chapters.find((c) => c.chapter_key === 'ch-1')?.chapter_id ?? '';
  const chapterText = chapters.find((c) => c.chapter_key === 'ch-2')?.chapter_id ?? '';
  expect(chapterImg).toBeTruthy();
  expect(chapterText).toBeTruthy();
  return { tag, importId, workId, sourceId: view.sources[0].source_id, chapterImg, chapterText, rights };
}

async function approveAll(s: Scenario, reviewer: User = users.rev1, prefix = 'appr'): Promise<void> {
  ok(
    await rpc(reviewer.token, 'comic_review_metadata', {
      p_import_id: s.importId,
      p_decision: 'approve',
      p_patch: { title_ru_status: 'editorially_verified' },
      p_reason: null,
      p_request_key: `${prefix}-meta-${s.tag}`,
    }),
    'review_metadata',
  );
  for (const perm of ['metadata', 'translation', 'hosting']) {
    ok(
      await rpc(reviewer.token, 'comic_review_rights', {
        p_right_id: s.rights[perm],
        p_decision: 'approve',
        p_patch: {},
        p_reason: null,
        p_request_key: `${prefix}-${perm}-${s.tag}`,
      }),
      `review_rights:${perm}`,
    );
  }
  ok(
    await rpc(reviewer.token, 'comic_review_source_terms', {
      p_source_id: s.sourceId,
      p_decision: 'approve',
      p_terms_url: TERMS_URL,
      p_reason: null,
      p_request_key: `${prefix}-terms-${s.tag}`,
    }),
    'review_terms',
  );
}

function measuredFrom(fetched: any): any {
  return {
    pages: (fetched.pages as any[]).map((p) => ({
      page_number: p.page_number,
      sha256: p.sha256,
      byte_size: p.byte_size,
      mime_sig: MIME_SIG[p.format],
      width: p.width,
      height: p.height,
    })),
  };
}

async function requestVerification(s: Scenario, op: User = users.op1): Promise<{ verificationId: string; fetched: any }> {
  const req = ok(
    await rpc(op.token, 'comic_request_page_verification', {
      p_chapter_id: s.chapterImg,
      p_request_key: `verify-${s.tag}-0001`,
    }),
    'request_page_verification',
  );
  const verificationId: string = req.verification_request_id;
  expect(verificationId).toBeTruthy();
  const fetched = ok(
    await rpc(SERVICE, 'comic_verifier_fetch', { p_verification_id: verificationId, p_actor_uid: op.id }, 'comics_internal'),
    'verifier_fetch',
  );
  return { verificationId, fetched };
}

async function verifyPages(s: Scenario, op: User = users.op1): Promise<{ verificationId: string; fetched: any }> {
  const { verificationId, fetched } = await requestVerification(s, op);
  const confirmed = ok(
    await rpc(
      SERVICE,
      'comic_confirm_content',
      { p_verification_id: verificationId, p_actor_uid: op.id, p_verified: measuredFrom(fetched), p_request_key: `confirm-${s.tag}-0001` },
      'comics_internal',
    ),
    'confirm_content',
  );
  expect(confirmed.status).toBe('confirmed');
  return { verificationId, fetched };
}

async function registerText(s: Scenario, op: User = users.op1): Promise<void> {
  const res = ok(
    await rpc(op.token, 'comic_register_text', {
      p_chapter_id: s.chapterText,
      p_content: TEXT_RAW,
      p_format: 'markdown',
      p_request_key: `text-${s.tag}-0001`,
    }),
    'register_text',
  );
  expect(res.sha256).toBe(TEXT_SHA);
}

async function readyToPublish(tag: string): Promise<Scenario> {
  const s = await stageAndSubmit(tag);
  await approveAll(s);
  await verifyPages(s);
  await registerText(s);
  return s;
}

async function auditActions(s: Scenario, token: string = users.rev1.token): Promise<string[]> {
  const audit = ok(await rpc(token, 'comic_pipeline_audit', { p_work_id: s.workId, p_limit: 200 }), 'audit');
  return (audit.events as Array<{ action: string }>).map((e) => e.action);
}

const stamp = `${Date.now().toString(36)}${randomBytes(2).toString('hex')}`;

/* ------------------------------------------------------------------ */
/* Тесты                                                              */
/* ------------------------------------------------------------------ */

run('Comics Pipeline M1 — Local Supabase Integration (spec 10.2)', () => {
  beforeAll(async () => {
    const [op1, op2, rev1, rev2, pub, plain] = await Promise.all([
      signup('op1'),
      signup('op2'),
      signup('rev1'),
      signup('rev2'),
      signup('pub'),
      signup('plain'),
    ]);
    users = { op1, op2, rev1, rev2, pub, plain };
    psql(`
      insert into public.comic_pipeline_actors (user_id, role, display_name) values
        ('${op1.id}', 'operator', 'Оператор Один'),
        ('${op2.id}', 'operator', 'Оператор Два'),
        ('${rev1.id}', 'rights_reviewer', 'Ревьюер Один'),
        ('${rev2.id}', 'rights_reviewer', 'Ревьюер Два'),
        ('${pub.id}', 'publisher', 'Публикатор');
    `);
    const who = ok(await rpc(rev1.token, 'comic_pipeline_whoami', {}), 'whoami');
    expect(who.roles).toEqual(['rights_reviewer']);
  }, 120_000);

  afterAll(() => {
    /* Синтетические данные остаются в одноразовом локальном стеке CI;
       он уничтожается `supabase stop` после прогона. */
  });

  it('1. два одновременных comic_publish: ровно один approved и одно work_published', async () => {
    const s = await readyToPublish(`pub-${stamp}`);
    const [a, b] = await Promise.all([
      rpc(users.pub.token, 'comic_publish', { p_work_id: s.workId, p_request_key: `publish-${s.tag}-a1` }),
      rpc(users.pub.token, 'comic_publish', { p_work_id: s.workId, p_request_key: `publish-${s.tag}-b2` }),
    ]);
    const success = [a, b].filter((r) => r.status === 200);
    const failure = [a, b].filter((r) => r.status !== 200);
    expect(success, `оба запроса: ${a.text.slice(0, 200)} | ${b.text.slice(0, 200)}`).toHaveLength(1);
    expect(failure, `оба запроса: ${a.text.slice(0, 200)} | ${b.text.slice(0, 200)}`).toHaveLength(1);
    expect(success[0].body.publication_status).toBe('approved');
    expect([...(success[0].body.published_chapters as string[])].sort()).toEqual([s.chapterImg, s.chapterText].sort());
    err(failure[0], '55000', 'ALREADY_PUBLISHED');

    const actions = await auditActions(s);
    expect(actions.filter((x) => x === 'work_published')).toHaveLength(1);
    const view = ok(await rpc(users.pub.token, 'comic_import_view', { p_import_id: s.importId }), 'import_view');
    expect(view.work.publication_status).toBe('approved');
  }, 120_000);

  it('2. два одновременных comic_review_rights approve: один успех, второй ALREADY_REVIEWED, одно событие', async () => {
    const s = await stageAndSubmit(`raceappr-${stamp}`);
    const [a, b] = await Promise.all([
      rpc(users.rev1.token, 'comic_review_rights', {
        p_right_id: s.rights.hosting,
        p_decision: 'approve',
        p_patch: {},
        p_reason: null,
        p_request_key: `race-appr-${s.tag}-r1`,
      }),
      rpc(users.rev2.token, 'comic_review_rights', {
        p_right_id: s.rights.hosting,
        p_decision: 'approve',
        p_patch: {},
        p_reason: null,
        p_request_key: `race-appr-${s.tag}-r2`,
      }),
    ]);
    const success = [a, b].filter((r) => r.status === 200);
    const failure = [a, b].filter((r) => r.status !== 200);
    expect(success, `${a.text.slice(0, 200)} | ${b.text.slice(0, 200)}`).toHaveLength(1);
    expect(failure, `${a.text.slice(0, 200)} | ${b.text.slice(0, 200)}`).toHaveLength(1);
    expect(success[0].body.status).toBe('approved');
    err(failure[0], '55000', 'ALREADY_REVIEWED');

    const actions = await auditActions(s);
    expect(actions.filter((x) => x === 'rights_approved')).toHaveLength(1);
    const view = ok(await rpc(users.rev1.token, 'comic_import_view', { p_import_id: s.importId }), 'import_view');
    const hosting = (view.rights as Array<{ permission: string; status: string }>).find((r) => r.permission === 'hosting');
    expect(hosting?.status).toBe('approved');
  }, 120_000);

  it('3. approve права и comic_revoke_right одновременно: только допустимые исходы', async () => {
    const s = await stageAndSubmit(`racerev-${stamp}`);
    const [approve, revoke] = await Promise.all([
      rpc(users.rev1.token, 'comic_review_rights', {
        p_right_id: s.rights.hosting,
        p_decision: 'approve',
        p_patch: {},
        p_reason: null,
        p_request_key: `race-rev-appr-${s.tag}`,
      }),
      rpc(users.rev1.token, 'comic_revoke_right', {
        p_right_id: s.rights.hosting,
        p_reason: 'Отзыв права в конкурентном сценарии',
        p_request_key: `race-rev-revoke-${s.tag}`,
      }),
    ]);
    expect(approve.status, `approve: ${approve.text.slice(0, 300)}`).toBe(200);
    expect(approve.body.status).toBe('approved');

    const actions = await auditActions(s);
    const rightEvents = actions.filter((x) => x === 'rights_approved' || x === 'right_revoked');
    const view = ok(await rpc(users.rev1.token, 'comic_import_view', { p_import_id: s.importId }), 'import_view');
    const hosting = (view.rights as Array<{ permission: string; status: string }>).find((r) => r.permission === 'hosting');

    if (revoke.status === 200) {
      /* approve → revoke: итог rejected, события строго подряд. */
      expect(revoke.body.status).toBe('rejected');
      // comic_pipeline_audit returns newest-first, so reverse before asserting
      // the chronological order of this concurrent state transition.
      expect(rightEvents.slice().reverse()).toEqual(['rights_approved', 'right_revoked']);
      expect(hosting?.status).toBe('rejected');
    } else {
      /* revoke увидел pending_review и получил INVALID_STATE: итог approved, события отзыва нет. */
      err(revoke, '55000', 'INVALID_STATE');
      expect(rightEvents).toEqual(['rights_approved']);
      expect(hosting?.status).toBe('approved');
    }
  }, 120_000);

  it('4. отзыв права во время верификации: confirm → GATE_FAILED, контент не зарегистрирован', async () => {
    const s = await stageAndSubmit(`revver-${stamp}`);
    await approveAll(s);
    const { verificationId, fetched } = await requestVerification(s);
    expect(fetched.pages).toHaveLength(2);

    const revoked = ok(
      await rpc(users.rev1.token, 'comic_revoke_right', {
        p_right_id: s.rights.hosting,
        p_reason: 'Отзыв hosting-права во время верификации',
        p_request_key: `rev-during-verify-${s.tag}`,
      }),
      'revoke_right',
    );
    expect(revoked.status).toBe('rejected');

    const confirm = await rpc(
      SERVICE,
      'comic_confirm_content',
      { p_verification_id: verificationId, p_actor_uid: users.op1.id, p_verified: measuredFrom(fetched), p_request_key: `confirm-rev-${s.tag}` },
      'comics_internal',
    );
    expect(confirm.status).toBeGreaterThanOrEqual(400);
    expect(confirm.body.code).toBe('55000');
    expect(String(confirm.body.message)).toContain('GATE_FAILED');

    const pagesCount = Number(psql(`select count(*) from public.comic_chapter_pages where chapter_id = '${s.chapterImg}'`));
    expect(pagesCount).toBe(0);
    const actions = await auditActions(s);
    expect(actions).not.toContain('content_registered');
    expect(actions).not.toContain('verification_confirmed');
    const verificationStatus = psql(`select status from public.comic_pipeline_verification_requests where id = '${verificationId}'`);
    expect(verificationStatus).toBe('pending');

    /* Регистрация текста и публикация тоже невозможны без права. */
    err(
      await rpc(users.op1.token, 'comic_register_text', {
        p_chapter_id: s.chapterText,
        p_content: TEXT_RAW,
        p_format: 'markdown',
        p_request_key: `text-rev-${s.tag}`,
      }),
      '55000',
      'GATE_FAILED',
    );
    const publish = await rpc(users.pub.token, 'comic_publish', { p_work_id: s.workId, p_request_key: `publish-rev-${s.tag}` });
    expect(publish.status).toBeGreaterThanOrEqual(400);
    expect(String(publish.body.message)).toContain('GATE_FAILED');
  }, 120_000);

  it('5. одинаковый request_key: один эффект и deduped:true; другое тело — REQUEST_KEY_CONFLICT (23505)', async () => {
    /* (а) одновременный stage с одним ключом и телом. */
    const tag = `idem-${stamp}`;
    const m = manifest(tag);
    const key = `idem-stage-${tag}`;
    const [a, b] = await Promise.all([
      rpc(users.op1.token, 'comic_stage_import', { p_manifest: m, p_request_key: key }),
      rpc(users.op1.token, 'comic_stage_import', { p_manifest: m, p_request_key: key }),
    ]);
    const bodyA = ok(a, 'stage A');
    const bodyB = ok(b, 'stage B');
    expect(bodyA.import_id).toBe(bodyB.import_id);
    expect(bodyA.work_id).toBe(bodyB.work_id);
    expect([bodyA.deduped, bodyB.deduped].filter((d) => d === false)).toHaveLength(1);
    expect([bodyA.deduped, bodyB.deduped].filter((d) => d === true)).toHaveLength(1);

    /* (б) последовательный повтор с тем же телом → deduped:true, без второго импорта. */
    const again = ok(await rpc(users.op1.token, 'comic_stage_import', { p_manifest: m, p_request_key: key }), 'stage again');
    expect(again.deduped).toBe(true);
    expect(again.import_id).toBe(bodyA.import_id);
    const importsCount = Number(psql(`select count(*) from public.comic_pipeline_imports where import_key = 'import-${tag}'`));
    expect(importsCount).toBe(1);

    /* (в) тот же ключ, другое тело → 23505 REQUEST_KEY_CONFLICT. */
    const changed = manifest(tag);
    changed.work.description_ru = 'Другое описание для конфликта ключа.';
    err(await rpc(users.op1.token, 'comic_stage_import', { p_manifest: changed, p_request_key: key }), '23505', 'REQUEST_KEY_CONFLICT');

    /* (г) review_rights: тот же ключ + другое тело → REQUEST_KEY_CONFLICT. */
    const s = await stageAndSubmit(`idem2-${stamp}`);
    const rightKey = `idem-rights-${s.tag}`;
    const first = ok(
      await rpc(users.rev1.token, 'comic_review_rights', {
        p_right_id: s.rights.metadata,
        p_decision: 'approve',
        p_patch: {},
        p_reason: null,
        p_request_key: rightKey,
      }),
      'rights first',
    );
    expect(first.deduped).toBe(false);
    const replay = ok(
      await rpc(users.rev1.token, 'comic_review_rights', {
        p_right_id: s.rights.metadata,
        p_decision: 'approve',
        p_patch: {},
        p_reason: null,
        p_request_key: rightKey,
      }),
      'rights replay',
    );
    expect(replay.deduped).toBe(true);
    err(
      await rpc(users.rev1.token, 'comic_review_rights', {
        p_right_id: s.rights.translation,
        p_decision: 'approve',
        p_patch: {},
        p_reason: null,
        p_request_key: rightKey,
      }),
      '23505',
      'REQUEST_KEY_CONFLICT',
    );

    /* (д) publish: тот же ключ на другую работу → REQUEST_KEY_CONFLICT. */
    const s1 = await readyToPublish(`pubk1-${stamp}`);
    const s2 = await readyToPublish(`pubk2-${stamp}`);
    const pubKey = `idem-publish-${stamp}`;
    const pub1 = ok(await rpc(users.pub.token, 'comic_publish', { p_work_id: s1.workId, p_request_key: pubKey }), 'publish 1');
    expect(pub1.publication_status).toBe('approved');
    const pubReplay = ok(await rpc(users.pub.token, 'comic_publish', { p_work_id: s1.workId, p_request_key: pubKey }), 'publish replay');
    expect(pubReplay.deduped).toBe(true);
    err(await rpc(users.pub.token, 'comic_publish', { p_work_id: s2.workId, p_request_key: pubKey }), '23505', 'REQUEST_KEY_CONFLICT');
  }, 180_000);

  it('6. безопасность: сервисная/анонимная роль, лишние ключи, закрытая comics_internal', async () => {
    /* service_role и anon не могут вызывать пользовательские RPC. */
    const svc = await rpc(SERVICE, 'comic_pipeline_whoami', {});
    err(svc, '42501');
    const anon = await rpc(ANON, 'comic_pipeline_whoami', {});
    err(anon, '42501');
    const plain = await rpc(users.plain.token, 'comic_pipeline_whoami', {});
    ok(plain, 'whoami plain');
    expect(plain.body.roles).toEqual([]);

    /* comics_internal.* недоступен anon и authenticated даже при экспонированной схеме. */
    err(await rpc(ANON, 'comic_sync_expiry', {}, 'comics_internal'), '42501');
    err(await rpc(users.rev1.token, 'comic_sync_expiry', {}, 'comics_internal'), '42501');
    const expiry = ok(await rpc(SERVICE, 'comic_sync_expiry', {}, 'comics_internal'), 'sync_expiry');
    expect(expiry).toHaveProperty('expired_rights');
    expect(expiry).toHaveProperty('withdrawn_works');
    expect(expiry).toHaveProperty('hidden_chapters');

    /* Лишние ключи в patch → INVALID_ARGUMENT (22023). */
    const s = await stageAndSubmit(`sec-${stamp}`);
    err(
      await rpc(users.rev1.token, 'comic_review_rights', {
        p_right_id: s.rights.hosting,
        p_decision: 'approve',
        p_patch: { reviewer_id: users.rev2.id },
        p_reason: null,
        p_request_key: `sec-rights-extra-${s.tag}`,
      }),
      '22023',
      'INVALID_ARGUMENT',
    );
    err(
      await rpc(users.rev1.token, 'comic_review_metadata', {
        p_import_id: s.importId,
        p_decision: 'approve',
        p_patch: { actor: 'system:admin' },
        p_reason: null,
        p_request_key: `sec-meta-extra-${s.tag}`,
      }),
      '22023',
      'INVALID_ARGUMENT',
    );

    /* Лишний storage_path в манифесте → MANIFEST_INVALID (22023). */
    const bad = manifest(`sec-bad-${stamp}`);
    bad.chapters[0].pages[0].storage_path = 'comics/foreign/path.png';
    err(await rpc(users.op1.token, 'comic_stage_import', { p_manifest: bad, p_request_key: `sec-stage-bad-${stamp}` }), '22023', 'MANIFEST_INVALID');

    /* Нетерминированные поля запроса (reviewer_id) в аргументах RPC не принимаются PostgREST. */
    const extraArg = await rpc(users.rev1.token, 'comic_review_rights', {
      p_right_id: s.rights.hosting,
      p_decision: 'approve',
      p_patch: {},
      p_reason: null,
      p_request_key: `sec-rights-arg-${s.tag}`,
      reviewer_id: users.rev2.id,
    });
    expect(extraArg.status).toBeGreaterThanOrEqual(400);
    expect(extraArg.status).toBeLessThan(500);
  }, 120_000);

  it('7. Storage: загрузка страниц только оператором-владельцем в ожидаемый путь', async () => {
    const s = await stageAndSubmit(`storage-${stamp}`);
    await approveAll(s);
    const { fetched } = await requestVerification(s);
    const pages = fetched.pages as Array<{ storage_path: string; page_number: number }>;
    expect(pages).toHaveLength(2);
    const expected = pages[0].storage_path;
    expect(expected).toContain(`comics/${s.workId}/${s.chapterImg}/${s.importId}/`);

    /* anon не может писать в бакет. */
    const anonUpload = await uploadObject(ANON, expected, TINY_PNG);
    expect([400, 401, 403]).toContain(anonUpload.status);

    /* Другой оператор и чужой путь — отказ RLS. */
    const foreign = await uploadObject(users.op2.token, expected, TINY_PNG);
    expect([400, 401, 403]).toContain(foreign.status);
    const wrongPath = await uploadObject(users.op1.token, `${expected}.png`, TINY_PNG);
    expect([400, 401, 403]).toContain(wrongPath.status);

    /* Владелец в ожидаемый путь — успех. */
    const allowed = await uploadObject(users.op1.token, expected, TINY_PNG);
    expect(allowed.status, `upload: ${allowed.text.slice(0, 300)}`).toBe(200);
  }, 120_000);
});
