/**
 * Comics Content Pipeline M1: full happy path through the public RPCs.
 *
 * Stage -> submit -> metadata/rights/source-terms review -> page verification
 * (mismatch then confirm) -> text registration -> publish -> public views ->
 * queue/audit -> right revocation with immediate loss matrix.
 *
 * Level of evidence: real PostgreSQL (PGlite) + real roles + SECURITY DEFINER
 * functions (NOT PostgREST / HTTP).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRole, createHarness, setActor } from '../../scripts/lib/pglite-harness.mjs';
import {
  buildManifest, MIME, one, PAGE1, PAGE2, rows, rpc, rpcFail, rpcOne, seedUsers, serviceCall,
  SHA1, SHA2, TEXT_NORM, TEXT_RAW, TEXT_SHA, U, verifiedPages,
} from './helpers';

let db: any;

const MANIFEST = buildManifest({
  internalKey: 'comic:pipe:alpha',
  slug: 'pipe-alpha',
  titleRu: 'Пайплайн: Альфа',
});

let importId = '';
let workId = '';
let chapterImgId = '';
let chapterTextId = '';
let sourceId = '';
const rightIds: Record<string, string> = {};
let verificationId = '';
let importViewLater: any;

async function eventActions(): Promise<string[]> {
  const res = await rows(db, `select action from public.comic_pipeline_events where work_id = $1 order by id`, [workId]);
  return res.map((r) => r.action);
}

beforeAll(async () => {
  db = await createHarness({ all: true });
  await seedUsers(db);
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

describe('access, whoami and manifest validation', () => {
  it('whoami returns own active roles only', async () => {
    const res = await rpcOne(db, U.op1, 'select public.comic_pipeline_whoami() as r');
    expect(res.user_id).toBe(U.op1);
    expect(res.roles).toEqual(['operator']);
    const both = await rpcOne(db, U.both, 'select public.comic_pipeline_whoami() as r');
    expect(both.roles).toEqual(['operator', 'rights_reviewer']);
    const plain = await rpcOne(db, U.plain, 'select public.comic_pipeline_whoami() as r');
    expect(plain.roles).toEqual([]);
  });

  it('anonymous and unauthenticated calls are rejected', async () => {
    await setActor(db, null);
    await expect(
      asRole(db, 'authenticated', () => db.query(`select public.comic_pipeline_whoami()`)),
    ).rejects.toThrow(/AUTH_REQUIRED/);
    await expect(
      asRole(db, 'anon', () => db.query(`select public.comic_pipeline_whoami()`)),
    ).rejects.toThrow(/permission denied/i);
  });

  it('stage requires the operator role and a valid request key', async () => {
    const p = [JSON.stringify(MANIFEST)];
    await rpcFail(db, U.plain, 'select public.comic_stage_import($1::jsonb, $2::text)', [p[0], 'stage-plain-0001'], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, 'select public.comic_stage_import($1::jsonb, $2::text)', [p[0], 'stage-rev-0001'], /ROLE_REQUIRED/);
    await rpcFail(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text)', [p[0], 'short'], /INVALID_ARGUMENT/);
  });

  it('invalid manifests fail closed with MANIFEST_INVALID', async () => {
    const noTranslation = buildManifest({ internalKey: 'comic:pipe:bad1', slug: 'pipe-bad1' });
    noTranslation.rights = noTranslation.rights.filter((r: any) => r.permission !== 'translation');
    await rpcFail(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text)',
      [JSON.stringify(noTranslation), 'stage-bad-0001'], /MANIFEST_INVALID/);

    const badPages = buildManifest({ internalKey: 'comic:pipe:bad2', slug: 'pipe-bad2' });
    badPages.chapters[0].pages[1].page_number = 3;
    await rpcFail(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text)',
      [JSON.stringify(badPages), 'stage-bad-0002'], /MANIFEST_INVALID/);

    const expiredRight = buildManifest({ internalKey: 'comic:pipe:bad3', slug: 'pipe-bad3', metadataValidUntil: '2020-01-01' });
    await rpcFail(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text)',
      [JSON.stringify(expiredRight), 'stage-bad-0003'], /MANIFEST_INVALID/);

    expect((await rows(db, `select 1 from public.comic_works where internal_key like 'comic:pipe:bad%'`)).length).toBe(0);
  });
});

describe('stage', () => {
  it('stages work, source, chapters, items and pending rights', async () => {
    const res = await rpcOne(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text) as r',
      [JSON.stringify(MANIFEST), 'stage-alpha-0001']);
    expect(res.status).toBe('staged');
    expect(res.deduped).toBe(false);
    expect(res.import_id).toMatch(/^[0-9a-f-]{36}$/);
    importId = res.import_id;
    workId = res.work_id;

    const work = await one(db, `select * from public.comic_works where id = $1`, [workId]);
    expect(work.publication_status).toBe('draft');
    expect(work.metadata_review_status).toBe('pending');
    expect(work.title_ru_status).toBe('unverified');
    expect(work.is_adult).toBe(false);

    const src = await one(db, `select * from public.comic_reading_sources where work_id = $1`, [workId]);
    sourceId = src.id;
    expect(src.reading_mode).toBe('licensed_hosted');
    expect(src.language).toBe('ru');
    expect(src.terms_review_status).toBe('pending_review');
    expect(src.is_active).toBe(false);
    expect(src.terms_checked_at).toBeNull();

    const chs = await rows(db, `select * from public.comic_chapters where work_id = $1 order by chapter_number_text`, [workId]);
    expect(chs.map((c) => c.chapter_number_text)).toEqual(['1', '2']);
    expect(chs.every((c) => c.availability === 'hidden')).toBe(true);
    expect(chs.every((c) => c.page_count === 0)).toBe(true);
    chapterImgId = chs[0].id;
    chapterTextId = chs[1].id;

    const rights = await rows(db, `select * from public.comic_rights where import_id = $1 order by permission`, [importId]);
    expect(rights.map((r) => r.permission).sort()).toEqual(['hosting', 'metadata', 'translation']);
    for (const r of rights) {
      expect(r.status).toBe('pending_review');
      expect(r.reviewed_by).toBeNull();
      rightIds[r.permission] = r.id;
    }
    const hosting = rights.find((r) => r.permission === 'hosting');
    expect(hosting.reading_source_id).toBe(sourceId);
    const translation = rights.find((r) => r.permission === 'translation');
    expect(translation.language).toBe('ru');
    expect(translation.reading_source_id).toBeNull();

    const items = await rows(db, `select item_kind, count(*)::int as n from public.comic_pipeline_import_items where import_id = $1 group by item_kind order by item_kind`, [importId]);
    expect(Object.fromEntries(items.map((i) => [i.item_kind, i.n]))).toEqual({
      chapter: 2, page: 2, right: 3, source: 1, text: 1,
    });
    const pageItems = await rows(db, `select item_key, entity_id, data from public.comic_pipeline_import_items where import_id = $1 and item_kind = 'page' order by item_key`, [importId]);
    expect(pageItems.map((p) => p.item_key)).toEqual(['ch-1:p1', 'ch-1:p2']);
    expect(pageItems[0].data.storage_path).toBe(`comics/${workId}/${chapterImgId}/${importId}/1-${SHA1}.webp`);
    expect(pageItems[1].data.storage_path).toBe(`comics/${workId}/${chapterImgId}/${importId}/2-${SHA2}.png`);
    expect(pageItems.every((p) => p.entity_id === null)).toBe(true);

    const imp = await one(db, `select * from public.comic_pipeline_imports where id = $1`, [importId]);
    expect(imp.status).toBe('staged');
    expect(imp.imported_by).toBe(U.op1);
    expect(imp.manifest_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(imp.submitted_at).toBeNull();

    const actions = await eventActions();
    expect(actions).toEqual(['import_staged']);
  });

  it('is idempotent by request_key and rejects a conflicting payload', async () => {
    const again = await rpcOne(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text) as r',
      [JSON.stringify(MANIFEST), 'stage-alpha-0001']);
    expect(again.deduped).toBe(true);
    expect(again.import_id).toBe(importId);
    expect(again.work_id).toBe(workId);

    const changed = JSON.parse(JSON.stringify(MANIFEST));
    changed.work.description_ru = 'Другое описание.';
    await rpcFail(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text)',
      [JSON.stringify(changed), 'stage-alpha-0001'], /REQUEST_KEY_CONFLICT/);

    const count = await one(db, `select count(*)::int as n from public.comic_pipeline_imports where work_id = $1`, [workId]);
    expect(count.n).toBe(1);
  });

  it('rejects a second import with the same import_key for the same work', async () => {
    await rpcFail(db, U.op1, 'select public.comic_stage_import($1::jsonb, $2::text)',
      [JSON.stringify(MANIFEST), 'stage-alpha-0002'], /INVALID_STATE/);
    const imp = await one(db, `select status from public.comic_pipeline_imports where id = $1`, [importId]);
    expect(imp.status).toBe('staged');
  });
});

describe('submit and review', () => {
  it('only the importing operator can submit; status becomes submitted', async () => {
    await rpcFail(db, U.op2, 'select public.comic_submit_import($1::uuid, $2::text)', [importId, 'submit-alpha-0001'], /FORBIDDEN_OWNERSHIP/);
    await rpcFail(db, U.plain, 'select public.comic_submit_import($1::uuid, $2::text)', [importId, 'submit-plain-0001'], /ROLE_REQUIRED/);

    const res = await rpcOne(db, U.op1, 'select public.comic_submit_import($1::uuid, $2::text) as r', [importId, 'submit-alpha-0001']);
    expect(res.status).toBe('submitted');
    expect(res.deduped).toBe(false);

    const work = await one(db, `select publication_status, metadata_review_status from public.comic_works where id = $1`, [workId]);
    expect(work.publication_status).toBe('pending_verification');
    expect(work.metadata_review_status).toBe('pending');

    const dedupe = await rpcOne(db, U.op1, 'select public.comic_submit_import($1::uuid, $2::text) as r', [importId, 'submit-alpha-0001']);
    expect(dedupe.deduped).toBe(true);
    await rpcFail(db, U.op1, 'select public.comic_submit_import($1::uuid, $2::text)', [importId, 'submit-alpha-0002'], /INVALID_STATE/);
    expect(await eventActions()).toEqual(['import_staged', 'import_submitted']);
  });

  it('metadata review: role, argument and state checks; needs_review then approve', async () => {
    const sql = 'select public.comic_review_metadata($1::uuid, $2::text, $3::jsonb, $4::text, $5::text) as r';
    await rpcFail(db, U.op1, sql, [importId, 'approve', '{}', null, 'meta-op-0001'], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, sql, [importId, 'reject', '{}', 'short', 'meta-rej-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, sql, [importId, 'approve', JSON.stringify({ is_adult: false }), null, 'meta-bad-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, sql, [importId, 'approve', JSON.stringify({ kind: 'book' }), null, 'meta-bad-0002'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, sql, [importId, 'approve', JSON.stringify({ title_ru_status: 'source_verified', title_ru: 'Alpha' }), null, 'meta-bad-0003'], /INVALID_ARGUMENT/);

    const nr = await rpcOne(db, U.rev, sql, [importId, 'needs_review', JSON.stringify({ description_ru: 'Уточнённое описание.' }), 'Нужно уточнить метаданные', 'meta-nr-0001']);
    expect(nr.decision).toBe('needs_review');
    expect(nr.metadata_review_status).toBe('needs_review');
    let work = await one(db, `select metadata_review_status, description_ru, title_ru_status, content_rating_status from public.comic_works where id = $1`, [workId]);
    expect(work.metadata_review_status).toBe('needs_review');
    expect(work.description_ru).toBe('Уточнённое описание.');
    expect(work.content_rating_status).toBe('unknown');

    const ok = await rpcOne(db, U.rev, sql, [importId, 'approve', JSON.stringify({ title_ru_status: 'editorially_verified' }), null, 'meta-app-0001']);
    expect(ok.decision).toBe('approve');
    expect(ok.metadata_review_status).toBe('approved');
    work = await one(db, `select metadata_review_status, title_ru_status, content_rating_status, content_rating_source, content_rating_checked_at, is_adult, publication_status from public.comic_works where id = $1`, [workId]);
    expect(work.metadata_review_status).toBe('approved');
    expect(work.title_ru_status).toBe('editorially_verified');
    expect(work.content_rating_status).toBe('verified_non_adult');
    expect(work.content_rating_source).toBe('editorial_review');
    expect(work.content_rating_checked_at).not.toBeNull();
    expect(work.is_adult).toBe(false);
    expect(work.publication_status).toBe('pending_verification');
  });

  it('rights review: approve requires valid fields; approved rights are final', async () => {
    const sql = 'select public.comic_review_rights($1::uuid, $2::text, $3::jsonb, $4::text, $5::text) as r';
    const meta = rightIds.metadata;
    await rpcFail(db, U.op1, sql, [meta, 'approve', '{}', null, 'rights-op-0001'], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, sql, ['00000000-0000-4000-8000-000000000000', 'approve', '{}', null, 'rights-nf-0001'], /NOT_FOUND/);
    await rpcFail(db, U.rev, sql, [meta, 'approve', JSON.stringify({ valid_until: '2020-01-01' }), null, 'rights-bad-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, sql, [meta, 'approve', JSON.stringify({ territories: ['US'] }), null, 'rights-bad-0002'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, sql, [meta, 'reject', '{}', 'short', 'rights-bad-0003'], /INVALID_ARGUMENT/);

    const hostingPatch = { chapters_all: false, allowed_chapter_keys: ['no-such-chapter'] };
    await rpcFail(db, U.rev, sql, [rightIds.hosting, 'approve', JSON.stringify(hostingPatch), null, 'rights-bad-0004'], /INVALID_ARGUMENT/);

    for (const [perm, key] of [['metadata', 'rights-meta-0001'], ['translation', 'rights-trans-0001'], ['hosting', 'rights-host-0001']]) {
      const res = await rpcOne(db, U.rev, sql, [rightIds[perm], 'approve', '{}', null, key]);
      expect(res.status).toBe('approved');
      expect(res.permission).toBe(perm);
      expect(res.deduped).toBe(false);
    }
    const approved = await rows(db, `select * from public.comic_rights where import_id = $1 order by permission`, [importId]);
    expect(approved.every((r) => r.status === 'approved' && r.reviewed_by === 'user:' + U.rev && r.reviewed_at !== null)).toBe(true);

    await rpcFail(db, U.rev, sql, [meta, 'approve', '{}', null, 'rights-meta-0002'], /ALREADY_REVIEWED/);
  });

  it('source terms review activates the source only after approval', async () => {
    const sql = 'select public.comic_review_source_terms($1::uuid, $2::text, $3::text, $4::text, $5::text) as r';
    await rpcFail(db, U.op1, sql, [sourceId, 'approve', 'https://example.test/comics/terms/src-a', null, 'terms-op-0001'], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, sql, [sourceId, 'approve', null, null, 'terms-bad-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, sql, [sourceId, 'reject', null, 'short', 'terms-bad-0002'], /INVALID_ARGUMENT/);

    const res = await rpcOne(db, U.rev, sql, [sourceId, 'approve', 'https://example.test/comics/terms/src-a', null, 'terms-app-0001']);
    expect(res.terms_review_status).toBe('approved');
    const src = await one(db, `select * from public.comic_reading_sources where id = $1`, [sourceId]);
    expect(src.terms_review_status).toBe('approved');
    expect(src.is_active).toBe(true);
    expect(src.terms_url).toBe('https://example.test/comics/terms/src-a');
    expect(src.terms_checked_at).not.toBeNull();
    expect(src.terms_reviewed_by).toBe('user:' + U.rev);

    /* replay is idempotent and does not emit a second event or change the source */
    const replay = await rpcOne(db, U.rev, sql, [sourceId, 'approve', 'https://example.test/comics/terms/src-a', null, 'terms-app-0001']);
    expect(replay.deduped).toBe(true);
    expect(replay.terms_review_status).toBe('approved');
    const srcAfter = await one(db, 'select terms_review_status, is_active from public.comic_reading_sources where id = $1', [sourceId]);
    expect(srcAfter.terms_review_status).toBe('approved');
    expect(srcAfter.is_active).toBe(true);
  });
});

describe('page verification and text registration', () => {
  it('creates, reuses and guards pending verification requests', async () => {
    const sql = 'select public.comic_request_page_verification($1::uuid, $2::text) as r';
    await rpcFail(db, U.op2, sql, [chapterImgId, 'verify-op2-0001'], /FORBIDDEN_OWNERSHIP/);
    await rpcFail(db, U.op1, sql, [chapterTextId, 'verify-text-0001'], /INVALID_STATE/);
    await rpcFail(db, U.op1, sql, ['00000000-0000-4000-8000-000000000000', 'verify-nf-0001'], /NOT_FOUND/);

    const res = await rpcOne(db, U.op1, sql, [chapterImgId, 'verify-img-0001']);
    verificationId = res.verification_request_id;
    expect(res.status).toBe('pending');
    expect(res.reused).toBe(false);
    expect(res.deduped).toBe(false);

    const reuse = await rpcOne(db, U.op1, sql, [chapterImgId, 'verify-img-0002']);
    expect(reuse.reused).toBe(true);
    expect(reuse.verification_request_id).toBe(verificationId);

    const ver = await one(db, `select * from public.comic_pipeline_verification_requests where id = $1`, [verificationId]);
    expect(ver.status).toBe('pending');
    expect(ver.content_kind).toBe('images');
    expect(ver.expected.pages).toHaveLength(2);
    expect(ver.expected.pages.map((p: any) => p.page_number)).toEqual([1, 2]);
    expect(ver.expected.pages[0].storage_path).toBe(`comics/${workId}/${chapterImgId}/${importId}/1-${SHA1}.webp`);
    expect(ver.expected.pages[1].storage_path).toBe(`comics/${workId}/${chapterImgId}/${importId}/2-${SHA2}.png`);
    expect(ver.expected.pages[0].format).toBe('webp');
    expect(ver.expected.pages[1].format).toBe('png');
  });

  it('storage upload precondition allows only the operator expected paths of a pending verification', async () => {
    const path1 = `comics/${workId}/${chapterImgId}/${importId}/1-${SHA1}.webp`;
    const allowed = async (uid: string, bucket: string, name: string) => {
      const res = await rpc(db, uid, 'select public.comic_storage_page_upload_allowed($1::text, $2::text) as r', [bucket, name]);
      return res[0].r;
    };
    expect(await allowed(U.op1, 'comic-pages', path1)).toBe(true);
    expect(await allowed(U.op1, 'comic-pages', `comics/${workId}/${chapterImgId}/${importId}/2-${SHA2}.png`)).toBe(true);
    expect(await allowed(U.op2, 'comic-pages', path1)).toBe(false);
    expect(await allowed(U.op1, 'comics', path1)).toBe(false);
    expect(await allowed(U.op1, 'comic-pages', path1.replace('.webp', '.png'))).toBe(false);
    expect(await allowed(U.plain, 'comic-pages', path1)).toBe(false);
  });

  it('service verifier fetch is service_role only and returns the DB expected snapshot', async () => {
    await setActor(db, U.op1);
    await expect(
      asRole(db, 'authenticated', () => db.query('select comics_internal.comic_verifier_fetch($1::uuid, $2::uuid)', [verificationId, U.op1])),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      asRole(db, 'authenticated', () => db.query(`select comics_internal.emit_event('work', $1::uuid, $1::uuid, 'x', null, 'k', null, null, 'req-00000001', '{}'::jsonb, '{}'::jsonb, null, '{}'::jsonb)`, [workId])),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      serviceCall(db, 'select comics_internal.comic_verifier_fetch($1::uuid, $2::uuid) as r', [verificationId, U.op2]),
    ).rejects.toThrow(/ROLE_REQUIRED|FORBIDDEN_OWNERSHIP/);
    const fetched = (await serviceCall(db, 'select comics_internal.comic_verifier_fetch($1::uuid, $2::uuid) as r', [verificationId, U.op1]))[0].r;
    expect(fetched.verification_id).toBe(verificationId);
    expect(fetched.chapter_id).toBe(chapterImgId);
    expect(fetched.pages).toHaveLength(2);
    expect(fetched.pages[0].sha256).toBe(SHA1);
    expect(fetched.pages[1].sha256).toBe(SHA2);
  });

  it('rejects mismatched measured pages without registering anything, then confirms exact pages', async () => {
    const confirmSql = 'select comics_internal.comic_confirm_content($1::uuid, $2::uuid, $3::jsonb, $4::text) as r';
    const bad = verifiedPages();
    bad.pages[0].sha256 = 'f'.repeat(64);
    bad.pages[1].byte_size = 999;
    const rej = (await serviceCall(db, confirmSql, [verificationId, U.op1, JSON.stringify(bad), 'confirm-bad-0001']))[0].r;
    expect(rej.status).toBe('rejected');
    expect(rej.code).toBe('CONTENT_REJECTED');
    expect(rej.mismatches).toBe(2);
    expect(rej.deduped).toBe(false);

    const ver = await one(db, `select status, rejection_code, details from public.comic_pipeline_verification_requests where id = $1`, [verificationId]);
    expect(ver.status).toBe('rejected');
    expect(ver.rejection_code).toBe('CONTENT_REJECTED');
    expect(ver.details.mismatches).toHaveLength(2);
    expect((await rows(db, `select 1 from public.comic_chapter_pages where chapter_id = $1`, [chapterImgId])).length).toBe(0);

    /* invalid measured shape is INVALID_ARGUMENT and does not consume the verification */
    const req2 = await rpcOne(db, U.op1, 'select public.comic_request_page_verification($1::uuid, $2::text) as r', [chapterImgId, 'verify-img-0003']);
    expect(req2.reused).toBe(false);
    expect(req2.verification_request_id).not.toBe(verificationId);
    const vid2 = req2.verification_request_id;
    const malformed = verifiedPages();
    malformed.pages[0].extra = true;
    await expect(serviceCall(db, confirmSql, [vid2, U.op1, JSON.stringify(malformed), 'confirm-bad-0002'])).rejects.toThrow(/INVALID_ARGUMENT/);

    const ok = (await serviceCall(db, confirmSql, [vid2, U.op1, JSON.stringify(verifiedPages()), 'confirm-ok-0001']))[0].r;
    expect(ok.status).toBe('confirmed');
    expect(ok.page_count).toBe(2);
    expect(ok.chapter_id).toBe(chapterImgId);
    expect(ok.deduped).toBe(false);
    verificationId = vid2;

    const pages = await rows(db, `select * from public.comic_chapter_pages where chapter_id = $1 order by page_number`, [chapterImgId]);
    expect(pages).toHaveLength(2);
    expect(pages[0].storage_path).toBe(`comics/${workId}/${chapterImgId}/${importId}/1-${SHA1}.webp`);
    expect(pages[0].checksum_sha256).toBe(SHA1);
    expect(pages[0].width).toBe(900);
    expect(pages[0].height).toBe(1300);
    expect(pages[0].format).toBe('webp');
    expect(pages[0].byte_size).toBe(1000);
    expect(pages[1].storage_path).toBe(`comics/${workId}/${chapterImgId}/${importId}/2-${SHA2}.png`);
    expect(pages[1].format).toBe('png');
    expect(pages[1].byte_size).toBe(2000);

    const ch = await one(db, `select page_count from public.comic_chapters where id = $1`, [chapterImgId]);
    expect(ch.page_count).toBe(2);

    /* idempotent replay returns stored result; a new key on a finished verification is invalid state */
    const replay = (await serviceCall(db, confirmSql, [vid2, U.op1, JSON.stringify(verifiedPages()), 'confirm-ok-0001']))[0].r;
    expect(replay.deduped).toBe(true);
    expect(replay.status).toBe('confirmed');
    await expect(serviceCall(db, confirmSql, [vid2, U.op1, JSON.stringify(verifiedPages()), 'confirm-ok-0002'])).rejects.toThrow(/INVALID_STATE/);

    const reuse = await rpcOne(db, U.op1, 'select public.comic_request_page_verification($1::uuid, $2::text) as r', [chapterImgId, 'verify-img-0004']);
    expect(reuse.reused).toBe(true);
    expect(reuse.status).toBe('confirmed');
    expect(reuse.verification_request_id).toBe(vid2);

    const actions = await eventActions();
    expect(actions).toEqual([
      'import_staged', 'import_submitted', 'metadata_needs_review', 'metadata_approved',
      'rights_approved', 'rights_approved', 'rights_approved', 'source_terms_approved',
      'verification_requested', 'verification_rejected', 'verification_requested',
      'verification_confirmed', 'content_registered',
    ]);
  });

  it('registers normalized text with DB-side SHA-256 and locks it afterwards', async () => {
    const sql = 'select public.comic_register_text($1::uuid, $2::text, $3::text, $4::text) as r';
    await rpcFail(db, U.op2, sql, [chapterTextId, TEXT_RAW, 'markdown', 'text-op2-0001'], /FORBIDDEN_OWNERSHIP/);
    await rpcFail(db, U.op1, sql, [chapterTextId, TEXT_RAW, 'plain', 'text-fmt-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.op1, sql, [chapterTextId, 'Текст с управляющим символом\u0007внутри.\n', 'markdown', 'text-ctl-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.op1, sql, [chapterTextId, '   \n  ', 'markdown', 'text-empty-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.op1, sql, [chapterTextId, '# Глава 2\n\nДругой текст.\n', 'markdown', 'text-sha-0001'], /CONTENT_REJECTED/);
    await rpcFail(db, U.op1, sql, [chapterImgId, 'Текст для главы с картинками.\n', 'markdown', 'text-img-0001'], /INVALID_STATE/);

    const res = await rpcOne(db, U.op1, sql, [chapterTextId, TEXT_RAW, 'markdown', 'text-ok-0001']);
    expect(res.format).toBe('markdown');
    expect(res.sha256).toBe(TEXT_SHA);
    expect(res.char_count).toBe(TEXT_NORM.length);
    expect(res.deduped).toBe(false);

    const t = await one(db, `select * from public.comic_chapter_texts where chapter_id = $1`, [chapterTextId]);
    expect(t.content).toBe(TEXT_NORM);
    expect(t.content.endsWith('\n')).toBe(true);
    expect(t.content.includes('\r')).toBe(false);
    expect(t.content_sha256).toBe(TEXT_SHA);
    expect(t.char_count).toBe(TEXT_NORM.length);
    expect(t.language).toBe('ru');

    const replay = await rpcOne(db, U.op1, sql, [chapterTextId, TEXT_RAW, 'markdown', 'text-ok-0001']);
    expect(replay.deduped).toBe(true);
    expect(replay.text_id).toBe(res.text_id);
    await rpcFail(db, U.op1, sql, [chapterTextId, TEXT_RAW, 'markdown', 'text-ok-0002'], /CONTENT_LOCKED/);

    const item = await one(db, `select entity_id, data from public.comic_pipeline_import_items where import_id = $1 and item_kind = 'text'`, [importId]);
    expect(item.entity_id).toBe(res.text_id);
    expect(item.data.char_count).toBe(TEXT_NORM.length);
  });
});

describe('publish and public views', () => {
  it('publisher role is required; publish releases both chapters', async () => {
    const sql = 'select public.comic_publish($1::uuid, $2::text) as r';
    await rpcFail(db, U.rev, sql, [workId, 'publish-rev-0001'], /ROLE_REQUIRED/);
    await rpcFail(db, U.op1, sql, [workId, 'publish-op-0001'], /ROLE_REQUIRED/);

    const res = await rpcOne(db, U.pub, sql, [workId, 'publish-pub-0001']);
    expect(res.publication_status).toBe('approved');
    expect(res.published_at).not.toBeNull();
    expect([...res.published_chapters].sort()).toEqual([chapterImgId, chapterTextId].sort());
    expect(res.hidden_chapters).toEqual([]);
    expect(res.skipped).toEqual([]);

    const work = await one(db, `select publication_status, published_at from public.comic_works where id = $1`, [workId]);
    expect(work.publication_status).toBe('approved');
    expect(work.published_at).not.toBeNull();
    const chs = await rows(db, `select availability from public.comic_chapters where work_id = $1`, [workId]);
    expect(chs.every((c) => c.availability === 'public')).toBe(true);

    await rpcFail(db, U.pub, sql, [workId, 'publish-pub-0002'], /ALREADY_PUBLISHED/);
    expect((await eventActions()).at(-1)).toBe('work_published');
  });

  it('public views expose the published work, hosted chapters, pages and text to anon', async () => {
    const works = await asRole(db, 'anon', async () => (await db.query(`select id::text from public.comic_public_works where id = $1`, [workId])).rows);
    expect(works.map((r: { id: string }) => r.id)).toEqual([workId]);
    const chapters = await asRole(db, 'anon', async () => (await db.query(`select id::text from public.comic_public_hosted_chapters where work_id = $1 order by chapter_number`, [workId])).rows);
    expect(chapters.map((r: { id: string }) => r.id)).toEqual([chapterImgId, chapterTextId]);
    const pages = await asRole(db, 'anon', async () => (await db.query(`select page_number, id::text from public.comic_public_chapter_pages where chapter_id = $1 order by page_number`, [chapterImgId])).rows);
    expect(pages.map((p: { page_number: number }) => p.page_number)).toEqual([1, 2]);
    const texts = await asRole(db, 'anon', async () => (await db.query(`select chapter_id::text from public.comic_public_chapter_texts where chapter_id = $1`, [chapterTextId])).rows);
    expect(texts.map((t: { chapter_id: string }) => t.chapter_id)).toEqual([chapterTextId]);

    const basePages = await asRole(db, 'anon', async () => {
      let err = '';
      try { await db.query('select 1 from public.comic_chapter_pages limit 1'); } catch (e: any) { err = e.message; }
      return err;
    });
    expect(basePages).toMatch(/permission denied/i);
    const actorErr = await asRole(db, 'anon', async () => {
      try { await db.query('select 1 from public.comic_pipeline_actors limit 1'); return ''; } catch (e: any) { return String(e.message); }
    });
    expect(actorErr).toMatch(/permission denied/i);
    await expect(
      asRole(db, 'authenticated', async () => {
        await setActor(db, U.op1);
        await db.query('select 1 from public.comic_pipeline_imports limit 1');
      }),
    ).rejects.toThrow(/permission denied/i);
  });
});

describe('queue, import view and audit', () => {
  it('queue lists the published import for reviewer/publisher only', async () => {
    const q = await rpcOne(db, U.rev, `select public.comic_pipeline_queue('review', 50) as r`);
    const item = q.items.find((i: any) => i.import_id === importId);
    expect(item).toBeTruthy();
    expect(item.work_id).toBe(workId);
    expect(item.publication_status).toBe('approved');
    expect(item.rights_pending).toBe(0);
    expect(item.rights_approved).toBe(3);
    expect(item.rights_rejected).toBe(0);
    expect(item.terms_pending).toBe(0);
    expect(item.chapters_total).toBe(2);
    expect(item.chapters_verified).toBe(2);
    expect(item.chapters_pending).toBe(0);
    expect(q.total).toBeGreaterThanOrEqual(1);

    const pub = await rpcOne(db, U.pub, `select public.comic_pipeline_queue('published', 50) as r`);
    expect(pub.items.some((i: any) => i.import_id === importId)).toBe(true);
    const all = await rpcOne(db, U.rev, `select public.comic_pipeline_queue('all', 50) as r`);
    expect(all.items.some((i: any) => i.import_id === importId)).toBe(true);

    await rpcFail(db, U.op1, `select public.comic_pipeline_queue('review', 50)`, null, /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, `select public.comic_pipeline_queue('bogus', 50)`, null, /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, `select public.comic_pipeline_queue('review', 500)`, null, /INVALID_ARGUMENT/);
  });

  it('import view enforces ownership for operators and shows the import card', async () => {
    const own = await rpcOne(db, U.op1, 'select public.comic_import_view($1::uuid) as r', [importId]);
    expect(own.import.id).toBe(importId);
    expect(own.import.status).toBe('submitted');
    expect(own.work.id).toBe(workId);
    expect(own.sources).toHaveLength(1);
    expect(own.sources[0].terms_review_status).toBe('approved');
    expect(own.chapters).toHaveLength(2);
    const img = own.chapters.find((c: any) => c.chapter_id === chapterImgId);
    expect(img.content_registered).toBe(true);
    expect(img.verification.status).toBe('confirmed');
    const txt = own.chapters.find((c: any) => c.chapter_id === chapterTextId);
    expect(txt.content_registered).toBe(true);
    expect(txt.verification).toBeNull();
    expect(own.rights).toHaveLength(3);
    expect(own.rights.every((r: any) => r.status === 'approved')).toBe(true);
    expect(own.pages).toHaveLength(2);
    expect(own.pages[0].page_number).toBe(1);
    importViewLater = own;

    await rpcFail(db, U.op2, 'select public.comic_import_view($1::uuid)', [importId], /FORBIDDEN_OWNERSHIP/);
    await rpcFail(db, U.plain, 'select public.comic_import_view($1::uuid)', [importId], /ROLE_REQUIRED/);
    const asRev = await rpcOne(db, U.rev, 'select public.comic_import_view($1::uuid) as r', [importId]);
    expect(asRev.import.id).toBe(importId);
    const asPub = await rpcOne(db, U.pub, 'select public.comic_import_view($1::uuid) as r', [importId]);
    expect(asPub.import.id).toBe(importId);
    await rpcFail(db, U.rev, 'select public.comic_import_view($1::uuid)', ['00000000-0000-4000-8000-000000000000'], /NOT_FOUND/);
  });

  it('audit returns events newest first for reviewer/publisher only', async () => {
    const a = await rpcOne(db, U.rev, 'select public.comic_pipeline_audit($1::uuid, 100) as r', [workId]);
    const actions = a.events.map((e: any) => e.action);
    expect(actions[0]).toBe('work_published');
    expect(actions).toContain('import_staged');
    expect(actions).toContain('import_submitted');
    expect(actions).toContain('metadata_approved');
    expect(actions).toContain('rights_approved');
    expect(actions).toContain('source_terms_approved');
    expect(actions).toContain('verification_requested');
    expect(actions).toContain('verification_rejected');
    expect(actions).toContain('verification_confirmed');
    expect(actions).toContain('content_registered');
    expect(actions).toContain('text_registered');
    const ids = a.events.map((e: any) => Number(e.id));
    expect([...ids].sort((x, y) => y - x)).toEqual(ids);
    const limited = await rpcOne(db, U.pub, 'select public.comic_pipeline_audit($1::uuid, 2) as r', [workId]);
    expect(limited.events).toHaveLength(2);

    await rpcFail(db, U.op1, 'select public.comic_pipeline_audit($1::uuid, 100)', [workId], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, 'select public.comic_pipeline_audit($1::uuid, 0)', [workId], /INVALID_ARGUMENT/);
  });
});

describe('right revocation and loss matrix', () => {
  it('revoking the hosting right withdraws the work and hides all chapters immediately', async () => {
    const sql = 'select public.comic_revoke_right($1::uuid, $2::text, $3::text) as r';
    await rpcFail(db, U.op1, sql, [rightIds.hosting, 'Отзыв прав хостинга источника', 'revoke-op-0001'], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, sql, [rightIds.hosting, 'short', 'revoke-short-0001'], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, sql, ['00000000-0000-4000-8000-000000000000', 'Отзыв прав хостинга источника', 'revoke-nf-0001'], /NOT_FOUND/);

    const res = await rpcOne(db, U.rev, sql, [rightIds.hosting, 'Отзыв прав хостинга источника', 'revoke-host-0001']);
    expect(res.status).toBe('rejected');
    expect(res.permission).toBe('hosting');
    expect(res.withdrawn).toBe(true);
    expect([...res.hidden_chapters].sort()).toEqual([chapterImgId, chapterTextId].sort());

    const work = await one(db, `select publication_status, published_at from public.comic_works where id = $1`, [workId]);
    expect(work.publication_status).toBe('rejected');
    expect(work.published_at).toBeNull();
    const chs = await rows(db, `select availability from public.comic_chapters where work_id = $1`, [workId]);
    expect(chs.every((c) => c.availability === 'hidden')).toBe(true);
    const right = await one(db, `select status, reviewed_by, reviewed_at from public.comic_rights where id = $1`, [rightIds.hosting]);
    expect(right.status).toBe('rejected');
    expect(right.reviewed_by).toBe('user:' + U.rev);
    expect(right.reviewed_at).not.toBeNull();

    const actions = await eventActions();
    expect(actions.slice(-2)).toEqual(['publication_withdrawn', 'right_revoked']);
    const wd = await one(db, `select * from public.comic_pipeline_events where work_id = $1 and action = 'publication_withdrawn' order by id desc limit 1`, [workId]);
    expect(wd.details.trigger).toBe('right_revoked');
    expect(wd.to_state.publication_status).toBe('rejected');
    expect(wd.to_state.hidden_chapters).toBe(2);
    expect(wd.actor_role).toBe('rights_reviewer');

    /* idempotent replay and state guards */
    const replay = await rpcOne(db, U.rev, sql, [rightIds.hosting, 'Отзыв прав хостинга источника', 'revoke-host-0001']);
    expect(replay.deduped).toBe(true);
    await rpcFail(db, U.rev, sql, [rightIds.hosting, 'Повторный отзыв права хостинга', 'revoke-host-0002'], /INVALID_STATE/);

    /* nothing is public anymore */
    const works = await asRole(db, 'anon', async () => (await db.query(`select 1 from public.comic_public_works where id = $1`, [workId])).rows);
    expect(works).toEqual([]);
    const hosted = await asRole(db, 'anon', async () => (await db.query(`select 1 from public.comic_public_hosted_chapters where work_id = $1`, [workId])).rows);
    expect(hosted).toEqual([]);
    const pubPages = await asRole(db, 'anon', async () => (await db.query(`select 1 from public.comic_public_chapter_pages where chapter_id = $1`, [chapterImgId])).rows);
    expect(pubPages).toEqual([]);

    /* publishing again fails the work-level gate: hosting right is gone */
    await rpcFail(db, U.pub, 'select public.comic_publish($1::uuid, $2::text)', [workId, 'publish-pub-0003'], /GATE_FAILED/);
  });
});
