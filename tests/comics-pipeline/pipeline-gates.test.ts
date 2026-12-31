/**
 * Comics Content Pipeline M1: negative paths, gates, rejection, withdrawal,
 * scheduled expiry, trusted-verifier rejections, legacy rights and table guards.
 *
 * Level of evidence: real PostgreSQL (PGlite) + real roles + SECURITY DEFINER
 * functions (NOT PostgREST / HTTP).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRole, createHarness, setActor } from '../../scripts/lib/pglite-harness.mjs';
import {
  buildManifest, one, rows, rpc, rpcFail, rpcOne, seedUsers, serviceCall,
  TEXT_RAW, U, verifiedPages,
} from './helpers';

let db: any;
let seq = 0;

function key(prefix: string): string {
  seq += 1;
  return prefix + '-' + String(seq).padStart(4, '0');
}

const STAGE = 'select public.comic_stage_import($1::jsonb, $2::text) as r';
const SUBMIT = 'select public.comic_submit_import($1::uuid, $2::text) as r';
const REVIEW_META = 'select public.comic_review_metadata($1::uuid, $2::text, $3::jsonb, $4::text, $5::text) as r';
const REVIEW_RIGHT = 'select public.comic_review_rights($1::uuid, $2::text, $3::jsonb, $4::text, $5::text) as r';
const REVIEW_TERMS = 'select public.comic_review_source_terms($1::uuid, $2::text, $3::text, $4::text, $5::text) as r';
const REJECT_IMPORT = 'select public.comic_reject_import($1::uuid, $2::text, $3::text) as r';
const REQUEST_VERIFY = 'select public.comic_request_page_verification($1::uuid, $2::text) as r';
const CONFIRM = 'select comics_internal.comic_confirm_content($1::uuid, $2::uuid, $3::jsonb, $4::text) as r';
const VERIFIER_REJECT = 'select comics_internal.comic_reject_content_verification($1::uuid, $2::uuid, $3::text, $4::jsonb, $5::text) as r';
const REGISTER_TEXT = 'select public.comic_register_text($1::uuid, $2::text, $3::text, $4::text) as r';
const PUBLISH = 'select public.comic_publish($1::uuid, $2::text) as r';
const REVOKE = 'select public.comic_revoke_right($1::uuid, $2::text, $3::text) as r';
const WITHDRAW = 'select public.comic_withdraw_publication($1::uuid, $2::text, $3::text) as r';
const SYNC_EXPIRY = 'select comics_internal.comic_sync_expiry() as r';
const ZERO_UUID = '00000000-0000-4000-8000-000000000000';
const TERMS_URL = 'https://example.test/comics/terms/src-a';

async function eventActions(workId: string): Promise<string[]> {
  const res = await rows(db, 'select action from public.comic_pipeline_events where work_id = $1 order by id', [workId]);
  return res.map((r: any) => r.action);
}

/** Calls an RPC expecting failure and returns both the code (message) and detail. */
async function rpcErr(uid: string | null, sqlText: string, params: unknown[] = []): Promise<{ message: string; detail: string }> {
  await setActor(db, uid);
  try {
    await asRole(db, 'authenticated', async () => (await db.query(sqlText, params)).rows);
  } catch (e: any) {
    return { message: String(e?.message ?? e), detail: String(e?.detail ?? '') };
  }
  throw new Error('expected rejection but the call succeeded');
}

async function workIds(workId: string) {
  const src = await one(db, 'select id from public.comic_reading_sources where work_id = $1', [workId]);
  const chs = await rows(db, 'select id, chapter_number_text from public.comic_chapters where work_id = $1 order by chapter_number', [workId]);
  const rights = await rows(db, 'select id, permission from public.comic_rights where work_id = $1 and import_id is not null', [workId]);
  const by: Record<string, string> = {};
  for (const r of rights) by[r.permission] = r.id;
  return { sourceId: src.id as string, ch1: chs[0].id as string, ch2: chs[1].id as string, rights: by };
}

async function stage(op: string, manifest: any, prefix: string) {
  const r = await rpcOne(db, op, STAGE, [JSON.stringify(manifest), key(prefix)]);
  return r as { import_id: string; work_id: string; status: string; deduped: boolean };
}

async function submit(op: string, importId: string) {
  return rpcOne(db, op, SUBMIT, [importId, key('sub')]);
}

async function approveMeta(rev: string, importId: string) {
  return rpcOne(db, rev, REVIEW_META, [
    importId, 'approve', JSON.stringify({ title_ru_status: 'editorially_verified' }), null, key('meta-ok'),
  ]);
}

async function approveRights(rev: string, rightIds: string[]) {
  for (const id of rightIds) {
    await rpcOne(db, rev, REVIEW_RIGHT, [id, 'approve', '{}', null, key('right-ok')]);
  }
}

async function approveTerms(rev: string, sourceId: string) {
  return rpcOne(db, rev, REVIEW_TERMS, [sourceId, 'approve', TERMS_URL, null, key('terms-ok')]);
}

async function anonCount(view: string, col: string, id: string): Promise<number> {
  const res = await asRole(db, 'anon', async () => (await db.query('select 1 from public.' + view + ' where ' + col + ' = $1', [id])).rows);
  return res.length;
}

beforeAll(async () => {
  db = await createHarness({ all: true });
  await seedUsers(db);
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

describe('self-review is forbidden for a combined operator and rights reviewer', () => {
  it('blocks every review, rejection and revocation action of the importer', async () => {
    const m = buildManifest({
      internalKey: 'comic:gates:self', slug: 'gates-self', titleRu: 'Гейты: Самопроверка', importKey: 'import-self',
    });
    const st = await stage(U.both, m, 'stage-self');
    const ids = await workIds(st.work_id);
    await submit(U.both, st.import_id);

    await rpcFail(db, U.both, REVIEW_META, [st.import_id, 'approve', '{}', null, key('self-meta')], /SELF_REVIEW_FORBIDDEN/);
    await rpcFail(db, U.both, REVIEW_META, [st.import_id, 'reject', '{}', 'Причина отказа метаданных', key('self-meta')], /SELF_REVIEW_FORBIDDEN/);
    await rpcFail(db, U.both, REVIEW_META, [st.import_id, 'needs_review', '{}', 'Нужно уточнить метаданные', key('self-meta')], /SELF_REVIEW_FORBIDDEN/);

    for (const id of Object.values(ids.rights)) {
      await rpcFail(db, U.both, REVIEW_RIGHT, [id, 'approve', '{}', null, key('self-right')], /SELF_REVIEW_FORBIDDEN/);
    }
    await rpcFail(db, U.both, REVIEW_RIGHT, [ids.rights.metadata, 'reject', '{}', 'Причина отказа праву', key('self-right')], /SELF_REVIEW_FORBIDDEN/);

    await rpcFail(db, U.both, REVIEW_TERMS, [ids.sourceId, 'approve', TERMS_URL, null, key('self-terms')], /SELF_REVIEW_FORBIDDEN/);
    await rpcFail(db, U.both, REVIEW_TERMS, [ids.sourceId, 'reject', null, 'Причина отказа условиям', key('self-terms')], /SELF_REVIEW_FORBIDDEN/);

    await rpcFail(db, U.both, REJECT_IMPORT, [st.import_id, 'Отклонение собственного импорта', key('self-imp')], /SELF_REVIEW_FORBIDDEN/);

    /* the self-review guard fires before the right-status guard */
    await rpcFail(db, U.both, REVOKE, [ids.rights.metadata, 'Отзыв права совместителем', key('self-rev')], /SELF_REVIEW_FORBIDDEN/);

    const imp = await one(db, 'select status from public.comic_pipeline_imports where id = $1', [st.import_id]);
    expect(imp.status).toBe('submitted');
    const rights = await rows(db, 'select status from public.comic_rights where import_id = $1', [st.import_id]);
    expect(rights.every((r: any) => r.status === 'pending_review')).toBe(true);
    expect(await eventActions(st.work_id)).toEqual(['import_staged', 'import_submitted']);
  });
});

describe('metadata and rights rejection', () => {
  let workId = '';
  let importId = '';
  let ids: Awaited<ReturnType<typeof workIds>>;

  beforeAll(async () => {
    const m = buildManifest({
      internalKey: 'comic:gates:reject', slug: 'gates-reject', titleRu: 'Гейты: Отклонение', importKey: 'import-reject',
    });
    const st = await stage(U.op1, m, 'stage-reject');
    workId = st.work_id;
    importId = st.import_id;
    ids = await workIds(workId);
    await submit(U.op1, importId);
  });

  it('metadata reject requires a reason, rejects the work and blocks publish with a gate list', async () => {
    await rpcFail(db, U.rev, REVIEW_META, [importId, 'reject', '{}', 'short', key('meta-rej')], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, REVIEW_META, [importId, 'reject', '{}', null, key('meta-rej')], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, REVIEW_META, [ZERO_UUID, 'reject', '{}', 'Недостоверные метаданные', key('meta-rej')], /NOT_FOUND/);
    await rpcFail(db, U.op1, REVIEW_META, [importId, 'reject', '{}', 'Недостоверные метаданные', key('meta-rej')], /ROLE_REQUIRED/);

    const rejectKey = key('meta-rej');
    const res = await rpcOne(db, U.rev, REVIEW_META, [importId, 'reject', '{}', 'Недостоверные метаданные', rejectKey]);
    expect(res).toMatchObject({
      import_id: importId, work_id: workId, decision: 'reject', metadata_review_status: 'rejected', deduped: false,
    });

    const work = await one(db, 'select publication_status, metadata_review_status, published_at from public.comic_works where id = $1', [workId]);
    expect(work.publication_status).toBe('rejected');
    expect(work.metadata_review_status).toBe('rejected');
    expect(work.published_at).toBeNull();
    const chs = await rows(db, 'select availability from public.comic_chapters where work_id = $1', [workId]);
    expect(chs.every((c: any) => c.availability === 'hidden')).toBe(true);

    const ev = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'metadata_rejected' order by id desc limit 1", [workId]);
    expect(ev.actor_role).toBe('rights_reviewer');
    expect(ev.entity_type).toBe('work');
    expect(ev.entity_id).toBe(workId);
    expect(ev.to_state).toEqual({ metadata_review_status: 'rejected', publication_status: 'rejected' });

    /* publish fails on the work-level gates in canonical order */
    const gate = await rpcErr(U.pub, PUBLISH, [workId, key('publish')]);
    expect(gate.message).toBe('GATE_FAILED');
    expect(JSON.parse(gate.detail)).toEqual([
      'metadata_right_missing', 'metadata_review_pending', 'rating_not_verified', 'translation_right_missing',
    ]);

    /* idempotent replay; a new key on the rejected import is invalid state */
    const replay = await rpcOne(db, U.rev, REVIEW_META, [importId, 'reject', '{}', 'Недостоверные метаданные', rejectKey]);
    expect(replay.deduped).toBe(true);
  });

  it('rights reject marks the right rejected and is final', async () => {
    await rpcFail(db, U.rev, REVIEW_RIGHT, [ids.rights.hosting, 'reject', '{}', 'short', key('right-rej')], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, REVIEW_RIGHT, [ZERO_UUID, 'reject', '{}', 'Отказ права хостинга', key('right-rej')], /NOT_FOUND/);

    const res = await rpcOne(db, U.rev, REVIEW_RIGHT, [ids.rights.hosting, 'reject', '{}', 'Отказ права хостинга', key('right-rej')]);
    expect(res).toMatchObject({
      right_id: ids.rights.hosting, work_id: workId, permission: 'hosting', status: 'rejected', decision: 'reject', deduped: false,
    });
    const right = await one(db, 'select status, reviewed_by, reviewed_at from public.comic_rights where id = $1', [ids.rights.hosting]);
    expect(right.status).toBe('rejected');
    expect(right.reviewed_by).toBe('user:' + U.rev);
    expect(right.reviewed_at).not.toBeNull();

    const ev = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'rights_rejected' order by id desc limit 1", [workId]);
    expect(ev.entity_id).toBe(ids.rights.hosting);
    expect(ev.to_state).toEqual({ status: 'rejected' });
    expect(ev.actor_role).toBe('rights_reviewer');

    await rpcFail(db, U.rev, REVIEW_RIGHT, [ids.rights.hosting, 'reject', '{}', 'Повторный отказ права', key('right-rej')], /ALREADY_REVIEWED/);
    await rpcFail(db, U.rev, REVIEW_RIGHT, [ids.rights.hosting, 'approve', '{}', null, key('right-rej')], /ALREADY_REVIEWED/);
  });
});

describe('source terms rejection, pending verification cancellation and import rejection', () => {
  let workId = '';
  let importId = '';
  let ids: Awaited<ReturnType<typeof workIds>>;
  let verificationId = '';

  beforeAll(async () => {
    const m = buildManifest({
      internalKey: 'comic:gates:terms', slug: 'gates-terms', titleRu: 'Гейты: Условия', importKey: 'import-terms',
    });
    const st = await stage(U.op1, m, 'stage-terms');
    workId = st.work_id;
    importId = st.import_id;
    ids = await workIds(workId);
    await submit(U.op1, importId);
  });

  it('source terms can be rejected and then approved again before the import is submitted for review', async () => {
    await rpcFail(db, U.op1, REVIEW_TERMS, [ids.sourceId, 'reject', null, 'Условия источника неприемлемы', key('terms-op')], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, REVIEW_TERMS, [ids.sourceId, 'reject', null, 'short', key('terms-rej')], /INVALID_ARGUMENT/);
    await rpcFail(db, U.rev, REVIEW_TERMS, [ZERO_UUID, 'reject', null, 'Условия источника неприемлемы', key('terms-rej')], /NOT_FOUND/);

    const rej = await rpcOne(db, U.rev, REVIEW_TERMS, [ids.sourceId, 'reject', null, 'Условия источника неприемлемы', key('terms-rej')]);
    expect(rej).toMatchObject({ source_id: ids.sourceId, work_id: workId, terms_review_status: 'rejected', decision: 'reject', deduped: false });
    let src = await one(db, 'select * from public.comic_reading_sources where id = $1', [ids.sourceId]);
    expect(src.terms_review_status).toBe('rejected');
    expect(src.is_active).toBe(false);
    expect(src.terms_checked_at).not.toBeNull();
    expect(src.terms_reviewed_by).toBe('user:' + U.rev);
    expect((await eventActions(workId)).at(-1)).toBe('source_terms_rejected');

    const ok = await rpcOne(db, U.rev, REVIEW_TERMS, [ids.sourceId, 'approve', TERMS_URL, null, key('terms-ok')]);
    expect(ok.terms_review_status).toBe('approved');
    src = await one(db, 'select * from public.comic_reading_sources where id = $1', [ids.sourceId]);
    expect(src.terms_review_status).toBe('approved');
    expect(src.is_active).toBe(true);
    expect(src.terms_checked_at).not.toBeNull();
    expect(src.terms_reviewed_by).toBe('user:' + U.rev);
    expect(src.terms_url).toBe(TERMS_URL);
    expect((await eventActions(workId)).at(-1)).toBe('source_terms_approved');
  });

  it('reject import cancels pending verifications, rejects pending rights and hides the work', async () => {
    await approveMeta(U.rev, importId);
    /* request verification needs hosted + translation gates to pass */
    await rpcFail(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify')], /GATE_FAILED/);
    await approveRights(U.rev, [ids.rights.hosting, ids.rights.translation]);
    const vr = await rpcOne(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify')]);
    verificationId = vr.verification_request_id;
    expect(vr.status).toBe('pending');

    await rpcFail(db, U.op1, REJECT_IMPORT, [importId, 'Отклонение импорта оператором', key('imp-op')], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, REJECT_IMPORT, [ZERO_UUID, 'Отклонение импорта с заявкой', key('imp-rej')], /NOT_FOUND/);

    const rejKey = key('imp-rej');
    const res = await rpcOne(db, U.rev, REJECT_IMPORT, [importId, 'Отклонение импорта с заявкой', rejKey]);
    expect(res).toMatchObject({ import_id: importId, work_id: workId, status: 'rejected', deduped: false, request_key: rejKey });

    const imp = await one(db, 'select * from public.comic_pipeline_imports where id = $1', [importId]);
    expect(imp.status).toBe('rejected');
    expect(imp.rejected_by).toBe(U.rev);
    expect(imp.rejected_at).not.toBeNull();
    expect(imp.rejection_reason).toBe('Отклонение импорта с заявкой');

    const work = await one(db, 'select publication_status, metadata_review_status, published_at from public.comic_works where id = $1', [workId]);
    expect(work.publication_status).toBe('rejected');
    expect(work.metadata_review_status).toBe('rejected');
    expect(work.published_at).toBeNull();
    const chs = await rows(db, 'select availability from public.comic_chapters where work_id = $1', [workId]);
    expect(chs.every((c: any) => c.availability === 'hidden')).toBe(true);

    /* the pending rights that were not yet approved are rejected */
    const metaRight = await one(db, 'select status, reviewed_by from public.comic_rights where id = $1', [ids.rights.metadata]);
    expect(metaRight.status).toBe('rejected');
    expect(metaRight.reviewed_by).toBe('user:' + U.rev);
    const approvedRight = await one(db, 'select status from public.comic_rights where id = $1', [ids.rights.hosting]);
    expect(approvedRight.status).toBe('approved');

    const ver = await one(db, 'select * from public.comic_pipeline_verification_requests where id = $1', [verificationId]);
    expect(ver.status).toBe('cancelled');
    expect(ver.verified_by).toBe('user:' + U.rev);
    expect(ver.verified_at).not.toBeNull();
    expect(ver.details).toEqual({ trigger: 'import_rejected' });

    const actions = await eventActions(workId);
    expect(actions.slice(-2)).toEqual(['verification_cancelled', 'import_rejected']);
    const ev = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'import_rejected' order by id desc limit 1", [workId]);
    expect(ev.entity_type).toBe('import');
    expect(ev.entity_id).toBe(importId);
    expect(ev.details).toEqual({ import_id: importId, rejected_rights: 1, cancelled_verifications: 1 });
    const cancelEv = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'verification_cancelled' order by id desc limit 1", [workId]);
    expect(cancelEv.entity_id).toBe(verificationId);
    expect(cancelEv.details).toMatchObject({ chapter_id: ids.ch1, import_id: importId, requested_by: U.op1 });

    /* replay is idempotent; a finished import cannot be rejected twice */
    const replay = await rpcOne(db, U.rev, REJECT_IMPORT, [importId, 'Отклонение импорта с заявкой', rejKey]);
    expect(replay.deduped).toBe(true);
    await rpcFail(db, U.rev, REJECT_IMPORT, [importId, 'Повторное отклонение импорта', key('imp-rej')], /INVALID_STATE/);
  });

  it('reject import rejects all pending rights of an untouched submitted import', async () => {
    const m = buildManifest({
      internalKey: 'comic:gates:rej2', slug: 'gates-rej2', titleRu: 'Гейты: Отклонение два', importKey: 'import-rej2',
    });
    const st = await stage(U.op1, m, 'stage-rej2');
    const ids2 = await workIds(st.work_id);
    await submit(U.op1, st.import_id);

    const res = await rpcOne(db, U.rev, REJECT_IMPORT, [st.import_id, 'Отклонение импорта без проверок', key('imp-rej2')]);
    expect(res.status).toBe('rejected');

    const rights = await rows(db, 'select status, reviewed_by, reviewed_at from public.comic_rights where import_id = $1', [st.import_id]);
    expect(rights).toHaveLength(3);
    expect(rights.every((r: any) => r.status === 'rejected' && r.reviewed_by === 'user:' + U.rev && r.reviewed_at !== null)).toBe(true);

    const work = await one(db, 'select publication_status, metadata_review_status from public.comic_works where id = $1', [st.work_id]);
    expect(work.publication_status).toBe('rejected');
    expect(work.metadata_review_status).toBe('rejected');

    const ev = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'import_rejected' order by id desc limit 1", [st.work_id]);
    expect(ev.details).toEqual({ import_id: st.import_id, rejected_rights: 3, cancelled_verifications: 0 });
    expect(ids2.rights.metadata).toBeTruthy();
  });
});

describe('partial chapter coverage, live-edit guards, manual withdrawal and expiry', () => {
  let workId = '';
  let importId = '';
  let ids: Awaited<ReturnType<typeof workIds>>;
  let hostingPath1 = '';
  let hostingPath2 = '';

  const partialManifest = (importKey: string) => buildManifest({
    internalKey: 'comic:gates:partial', slug: 'gates-partial', titleRu: 'Гейты: Частичное покрытие', importKey,
    hostingChaptersAll: false, hostingAllowed: ['ch-1'], translationChaptersAll: false, translationAllowed: ['ch-1'],
  });

  beforeAll(async () => {
    const st = await stage(U.op1, partialManifest('import-partial'), 'stage-partial');
    workId = st.work_id;
    importId = st.import_id;
    ids = await workIds(workId);
    await submit(U.op1, importId);
    await approveMeta(U.rev, importId);
    await approveRights(U.rev, Object.values(ids.rights));
    await approveTerms(U.rev, ids.sourceId);

    const items = await rows(db, "select data->>'storage_path' as p from public.comic_pipeline_import_items where import_id = $1 and item_kind = 'page' order by item_key", [importId]);
    hostingPath1 = items[0].p;
    hostingPath2 = items[1].p;
    expect(hostingPath1).not.toBe(hostingPath2);
  });

  it('registers pages only for covered chapters and publishes the passing chapter alone', async () => {
    const vr = await rpcOne(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify')]);
    const ok = (await serviceCall(db, CONFIRM, [vr.verification_request_id, U.op1, JSON.stringify(verifiedPages()), key('confirm')]))[0].r;
    expect(ok.status).toBe('confirmed');

    const gate = await rpcErr(U.op1, REGISTER_TEXT, [ids.ch2, TEXT_RAW, 'markdown', key('text')]);
    expect(gate.message).toBe('GATE_FAILED');
    expect(gate.detail).toBe('hosting_right_missing');

    const res = await rpcOne(db, U.pub, PUBLISH, [workId, key('publish')]);
    expect(res.publication_status).toBe('approved');
    expect(res.published_chapters).toEqual([ids.ch1]);
    expect(res.hidden_chapters).toEqual([ids.ch2]);
    expect(res.skipped).toEqual([
      { chapter_id: ids.ch2, gates: ['hosting_right_missing', 'translation_right_missing', 'content_not_verified'] },
    ]);

    expect(await anonCount('comic_public_works', 'id', workId)).toBe(1);
    expect(await anonCount('comic_public_hosted_chapters', 'work_id', workId)).toBe(1);
    expect(await anonCount('comic_public_chapter_pages', 'work_id', workId)).toBe(2);
  });

  it('forbids live edits of an approved work', async () => {
    await rpcFail(db, U.op1, STAGE, [JSON.stringify(partialManifest('import-partial-2')), key('stage-live')], /WORK_LIVE_EDIT_FORBIDDEN/);
    await rpcFail(db, U.op1, REGISTER_TEXT, [ids.ch2, TEXT_RAW, 'markdown', key('text-live')], /WORK_LIVE_EDIT_FORBIDDEN/);
    await rpcFail(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify-live')], /WORK_LIVE_EDIT_FORBIDDEN/);

    /* submit order: ownership -> state -> live edit; the import is forced back to staged for this check only */
    await db.query("update public.comic_pipeline_imports set status = 'staged' where id = $1", [importId]);
    try {
      await rpcFail(db, U.op2, SUBMIT, [importId, key('sub-live')], /FORBIDDEN_OWNERSHIP/);
      await rpcFail(db, U.op1, SUBMIT, [importId, key('sub-live')], /WORK_LIVE_EDIT_FORBIDDEN/);
    } finally {
      await db.query("update public.comic_pipeline_imports set status = 'submitted' where id = $1", [importId]);
    }
  });

  it('manual withdrawal guards, hides the published chapter and can be followed by republish', async () => {
    await rpcFail(db, U.op1, WITHDRAW, [workId, 'Ручной отзыв публикации', key('withdraw')], /ROLE_REQUIRED/);
    await rpcFail(db, U.rev, WITHDRAW, [workId, 'Ручной отзыв публикации', key('withdraw')], /ROLE_REQUIRED/);
    await rpcFail(db, U.pub, WITHDRAW, [workId, 'short', key('withdraw')], /INVALID_ARGUMENT/);
    await rpcFail(db, U.pub, WITHDRAW, [ZERO_UUID, 'Ручной отзыв публикации', key('withdraw')], /NOT_FOUND/);

    const wKey = key('withdraw');
    const res = await rpcOne(db, U.pub, WITHDRAW, [workId, 'Ручной отзыв публикации', wKey]);
    expect(res).toMatchObject({
      work_id: workId, publication_status: 'rejected', hidden_chapters: [ids.ch1], request_key: wKey, deduped: false,
    });

    const work = await one(db, 'select publication_status, published_at from public.comic_works where id = $1', [workId]);
    expect(work.publication_status).toBe('rejected');
    expect(work.published_at).toBeNull();

    const ev = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'publication_withdrawn' order by id desc limit 1", [workId]);
    expect(ev.actor_role).toBe('publisher');
    expect(ev.entity_type).toBe('publication');
    expect(ev.entity_id).toBe(workId);
    expect(ev.request_key).toBe(wKey);
    expect(ev.from_state).toEqual({ publication_status: 'approved' });
    expect(ev.to_state).toEqual({ publication_status: 'rejected', hidden_chapters: 1 });
    expect(ev.details).toEqual({ trigger: 'manual_withdraw' });

    expect(await anonCount('comic_public_works', 'id', workId)).toBe(0);
    expect(await anonCount('comic_public_hosted_chapters', 'work_id', workId)).toBe(0);
    expect(await anonCount('comic_public_chapter_pages', 'work_id', workId)).toBe(0);
    const rights = await rows(db, 'select status from public.comic_rights where work_id = $1', [workId]);
    expect(rights.every((r: any) => r.status === 'approved')).toBe(true);

    await rpcFail(db, U.pub, WITHDRAW, [workId, 'Ручной отзыв публикации', key('withdraw')], /NOT_PUBLISHED/);

    const again = await rpcOne(db, U.pub, PUBLISH, [workId, key('publish')]);
    expect(again.publication_status).toBe('approved');
    expect(again.published_chapters).toEqual([ids.ch1]);
    expect(again.hidden_chapters).toEqual([ids.ch2]);
    expect(await anonCount('comic_public_works', 'id', workId)).toBe(1);
  });

  it('views hide hosted content on the first day after valid_until; expiry sync withdraws the work once', async () => {
    await db.query('update public.comic_rights set valid_until = current_date - 1 where id = $1', [ids.rights.hosting]);

    /* public views do not depend on the scheduler */
    expect(await anonCount('comic_public_works', 'id', workId)).toBe(1);
    expect(await anonCount('comic_public_hosted_chapters', 'work_id', workId)).toBe(0);
    expect(await anonCount('comic_public_chapter_pages', 'work_id', workId)).toBe(0);
    expect(await anonCount('comic_public_chapter_texts', 'work_id', workId)).toBe(0);

    const eventsBefore = (await rows(db, 'select id from public.comic_pipeline_events where work_id = $1', [workId])).length;

    const sync = (await serviceCall(db, SYNC_EXPIRY))[0].r;
    expect(sync).toEqual({ expired_rights: 1, withdrawn_works: 1, hidden_chapters: 1 });

    const work = await one(db, 'select publication_status, published_at from public.comic_works where id = $1', [workId]);
    expect(work.publication_status).toBe('expired');
    expect(work.published_at).toBeNull();
    const right = await one(db, 'select status, valid_until::text as vu from public.comic_rights where id = $1', [ids.rights.hosting]);
    expect(right.status).toBe('expired');
    const chs = await rows(db, 'select availability from public.comic_chapters where work_id = $1', [workId]);
    expect(chs.every((c: any) => c.availability === 'hidden')).toBe(true);

    const actions = await eventActions(workId);
    expect(actions.slice(-2)).toEqual(['right_expired', 'publication_withdrawn']);
    const expireKey = 'expire:' + ids.rights.hosting;
    const exp = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'right_expired' order by id desc limit 1", [workId]);
    expect(exp.entity_type).toBe('right');
    expect(exp.entity_id).toBe(ids.rights.hosting);
    expect(exp.actor_uid).toBeNull();
    expect(exp.actor_key).toBe('system:expiry');
    expect(exp.actor_role).toBe('system');
    expect(exp.request_key).toBe(expireKey);
    expect(exp.from_state).toEqual({ status: 'approved' });
    expect(exp.to_state).toEqual({ status: 'expired', valid_until: right.vu });

    const wd = await one(db, "select * from public.comic_pipeline_events where work_id = $1 and action = 'publication_withdrawn' order by id desc limit 1", [workId]);
    expect(wd.actor_role).toBe('system');
    expect(wd.request_key).toBe(expireKey);
    expect(wd.to_state).toEqual({ publication_status: 'expired', hidden_chapters: 1 });
    expect(wd.details).toEqual({ trigger: 'expiry', publication_status: 'expired' });

    /* idempotent: nothing left to expire, no new events */
    expect((await serviceCall(db, SYNC_EXPIRY))[0].r).toEqual({ expired_rights: 0, withdrawn_works: 0, hidden_chapters: 0 });
    const eventsAfter = (await rows(db, 'select id from public.comic_pipeline_events where work_id = $1', [workId])).length;
    expect(eventsAfter).toBe(eventsBefore + 2);

    /* expired hosting right blocks publish again */
    const gate = await rpcErr(U.pub, PUBLISH, [workId, key('publish')]);
    expect(gate.message).toBe('GATE_FAILED');
    const d = JSON.parse(gate.detail);
    expect(d.code).toBe('no_publishable_chapters');
    const skipped = Object.fromEntries(d.chapters.map((c: any) => [c.chapter_id, c.gates]));
    expect(skipped[ids.ch1]).toEqual(['hosting_right_missing']);
    expect(skipped[ids.ch2]).toEqual(['hosting_right_missing', 'translation_right_missing', 'content_not_verified']);
  });
});

describe('trusted verifier content rejection', () => {
  let workId = '';
  let importId = '';
  let ids: Awaited<ReturnType<typeof workIds>>;
  let verificationId = '';

  beforeAll(async () => {
    const m = buildManifest({
      internalKey: 'comic:gates:verify', slug: 'gates-verify', titleRu: 'Гейты: Верификация', importKey: 'import-verify',
    });
    const st = await stage(U.op1, m, 'stage-verify');
    workId = st.work_id;
    importId = st.import_id;
    ids = await workIds(workId);
    await submit(U.op1, importId);
    await approveMeta(U.rev, importId);
    await approveRights(U.rev, Object.values(ids.rights));
    await approveTerms(U.rev, ids.sourceId);
  });

  it('is service_role only and validates actor, code, details and ownership', async () => {
    const vr = await rpcOne(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify')]);
    verificationId = vr.verification_request_id;

    await setActor(db, U.op1);
    await expect(
      asRole(db, 'authenticated', () => db.query(VERIFIER_REJECT, [verificationId, U.op1, 'CONTENT_MISSING', '{}', key('vr-key')])),
    ).rejects.toThrow(/permission denied/i);

    const svcFail = async (params: unknown[], pattern: RegExp) => {
      try {
        await serviceCall(db, VERIFIER_REJECT, params);
      } catch (e: any) {
        expect(String(e?.message ?? e)).toMatch(pattern);
        return;
      }
      throw new Error('expected rejection ' + String(pattern) + ' but the call succeeded');
    };

    await svcFail([verificationId, null, 'CONTENT_MISSING', '{}', key('vr-key')], /AUTH_REQUIRED/);
    await svcFail([verificationId, U.rev, 'CONTENT_MISSING', '{}', key('vr-key')], /ROLE_REQUIRED/);
    await svcFail([verificationId, U.op1, 'NOT_A_CODE', '{}', key('vr-key')], /INVALID_ARGUMENT/);
    await svcFail([verificationId, U.op1, null, '{}', key('vr-key')], /INVALID_ARGUMENT/);
    await svcFail([verificationId, U.op1, 'CONTENT_MISSING', JSON.stringify(['x']), key('vr-key')], /INVALID_ARGUMENT/);
    await svcFail([verificationId, U.op1, 'CONTENT_MISSING', JSON.stringify({ pad: 'x'.repeat(4200) }), key('vr-key')], /INVALID_ARGUMENT/);
    await svcFail([ZERO_UUID, U.op1, 'CONTENT_MISSING', '{}', key('vr-key')], /NOT_FOUND/);
    await svcFail([verificationId, U.op2, 'CONTENT_MISSING', '{}', key('vr-key')], /FORBIDDEN_OWNERSHIP/);

    /* nothing was consumed by the failed calls */
    const ver = await one(db, 'select status from public.comic_pipeline_verification_requests where id = $1', [verificationId]);
    expect(ver.status).toBe('pending');
  });

  it('records the rejection, emits verification_rejected and blocks the content gate', async () => {
    const details = { reason: 'Формат страниц не поддерживается', checked_by: 'verifier' };
    const rKey = key('vr-rej');
    const res = (await serviceCall(db, VERIFIER_REJECT, [verificationId, U.op1, 'CONTENT_UNSUPPORTED', JSON.stringify(details), rKey]))[0].r;
    expect(res).toEqual({
      status: 'rejected', code: 'CONTENT_UNSUPPORTED', verification_id: verificationId, chapter_id: ids.ch1,
      request_key: rKey, deduped: false,
    });

    const ver = await one(db, 'select * from public.comic_pipeline_verification_requests where id = $1', [verificationId]);
    expect(ver.status).toBe('rejected');
    expect(ver.rejection_code).toBe('CONTENT_UNSUPPORTED');
    expect(ver.details).toEqual(details);
    expect(ver.verified_by).toBe('system:content_verifier');
    expect(ver.verified_at).not.toBeNull();

    const ev = await one(db, "select * from public.comic_pipeline_events where entity_id = $1 and action = 'verification_rejected' order by id desc limit 1", [verificationId]);
    expect(ev.entity_type).toBe('verification');
    expect(ev.actor_uid).toBeNull();
    expect(ev.actor_key).toBe('system:content_verifier');
    expect(ev.actor_role).toBe('system');
    expect(ev.to_state).toEqual({ status: 'rejected', code: 'CONTENT_UNSUPPORTED' });
    expect(ev.details).toEqual({ code: 'CONTENT_UNSUPPORTED', requested_by: U.op1 });

    /* idempotent replay; a new key on a finished verification is invalid state */
    const replay = (await serviceCall(db, VERIFIER_REJECT, [verificationId, U.op1, 'CONTENT_UNSUPPORTED', JSON.stringify(details), rKey]))[0].r;
    expect(replay.deduped).toBe(true);
    await expect(
      serviceCall(db, VERIFIER_REJECT, [verificationId, U.op1, 'CONTENT_MISSING', '{}', key('vr-rej')]),
    ).rejects.toThrow(/INVALID_STATE/);
  });

  it('publishes only the passing text chapter, then forbids verifier rejection on a live work', async () => {
    const txt = await rpcOne(db, U.op1, REGISTER_TEXT, [ids.ch2, TEXT_RAW, 'markdown', key('text')]);
    expect(txt.sha256).toBeTruthy();

    const vr2 = await rpcOne(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify')]);
    expect(vr2.reused).toBe(false);

    const res = await rpcOne(db, U.pub, PUBLISH, [workId, key('publish')]);
    expect(res.publication_status).toBe('approved');
    expect(res.published_chapters).toEqual([ids.ch2]);
    expect(res.hidden_chapters).toEqual([ids.ch1]);
    expect(res.skipped).toEqual([{ chapter_id: ids.ch1, gates: ['content_not_verified'] }]);

    await rpcFail(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify-live')], /WORK_LIVE_EDIT_FORBIDDEN/);
    await expect(
      serviceCall(db, VERIFIER_REJECT, [vr2.verification_request_id, U.op1, 'CONTENT_MISSING', '{}', key('vr-live')]),
    ).rejects.toThrow(/WORK_LIVE_EDIT_FORBIDDEN/);
  });
});

describe('page registration conflict (CONTENT_LOCKED)', () => {
  it('rolls back the whole confirmation when a page number is already registered', async () => {
    const m = buildManifest({
      internalKey: 'comic:gates:lock', slug: 'gates-lock', titleRu: 'Гейты: Блокировка', importKey: 'import-lock',
    });
    const st = await stage(U.op1, m, 'stage-lock');
    const ids = await workIds(st.work_id);
    await submit(U.op1, st.import_id);
    await approveMeta(U.rev, st.import_id);
    await approveRights(U.rev, Object.values(ids.rights));
    await approveTerms(U.rev, ids.sourceId);

    const vr = await rpcOne(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify')]);
    const vid = vr.verification_request_id;

    const items = await rows(db, "select data->>'storage_path' as p from public.comic_pipeline_import_items where import_id = $1 and item_kind = 'page' order by item_key", [st.import_id]);
    const path1 = items[0].p;
    const path2 = items[1].p;
    const allowed = async (uid: string, path: string) => (await rpc(db, uid, 'select public.comic_storage_page_upload_allowed($1::text, $2::text) as r', ['comic-pages', path]))[0].r;

    expect(await allowed(U.op1, path1)).toBe(true);
    expect(await allowed(U.op1, path2)).toBe(true);

    /* a page with page_number = 1 appears in the chapter through a side channel */
    await db.query(
      'insert into public.comic_chapter_pages (chapter_id, page_number, storage_path, width, height, format, byte_size, checksum_sha256) values ($1, 1, $2, 900, 1300, $3, 1000, $4)',
      [ids.ch1, 'comics/gates-lock-' + st.work_id + '/1.webp', 'webp', 'c'.repeat(64)],
    );

    expect(await allowed(U.op1, path1)).toBe(false);
    expect(await allowed(U.op1, path2)).toBe(true);

    await expect(
      serviceCall(db, CONFIRM, [vid, U.op1, JSON.stringify(verifiedPages()), key('confirm')]),
    ).rejects.toThrow(/CONTENT_LOCKED/);

    /* the transaction was rolled back: still pending, no extra pages, page_count untouched */
    const ver = await one(db, 'select status, rejection_code from public.comic_pipeline_verification_requests where id = $1', [vid]);
    expect(ver.status).toBe('pending');
    expect(ver.rejection_code).toBeNull();
    const pages = await rows(db, 'select page_number from public.comic_chapter_pages where chapter_id = $1', [ids.ch1]);
    expect(pages.map((p: any) => p.page_number)).toEqual([1]);
    const ch = await one(db, 'select page_count from public.comic_chapters where id = $1', [ids.ch1]);
    expect(ch.page_count).toBe(0);
  });
});

describe('legacy rights are out of pipeline scope', () => {
  it('review and revocation RPCs fail with LEGACY_RIGHT for import_id IS NULL rows', async () => {
    const w = await one(db, "insert into public.comic_works (internal_key, slug, title_ru, publication_status) values ('comic:gates:legacy', 'gates-legacy', 'Легаси Работа', 'draft') returning id");
    const s = await one(db, "insert into public.comic_reading_sources (work_id, source_name, reading_mode, language, terms_review_status) values ($1, 'Legacy Source', 'licensed_hosted', 'ru', 'pending_review') returning id", [w.id]);
    const rt = await one(db, "insert into public.comic_rights (work_id, reading_source_id, permission, status, valid_until, evidence_ref, reviewed_by, reviewed_at) values ($1, null, 'metadata', 'approved', '2099-12-31', 'https://example.test/ev/legacy', 'legacy:reviewer', now()) returning id", [w.id]);

    await rpcFail(db, U.rev, REVIEW_RIGHT, [rt.id, 'approve', '{}', null, key('leg-right')], /LEGACY_RIGHT/);
    await rpcFail(db, U.rev, REVIEW_RIGHT, [rt.id, 'reject', '{}', 'Отказ легаси праву', key('leg-right')], /LEGACY_RIGHT/);
    await rpcFail(db, U.rev, REVOKE, [rt.id, 'Отзыв легаси права', key('leg-rev')], /LEGACY_RIGHT/);
    await rpcFail(db, U.rev, REVIEW_TERMS, [s.id, 'approve', 'https://example.test/terms/legacy', null, key('leg-terms')], /LEGACY_RIGHT/);
    await rpcFail(db, U.rev, REVIEW_TERMS, [s.id, 'reject', null, 'Отказ условиям легаси', key('leg-terms')], /LEGACY_RIGHT/);

    const right = await one(db, 'select status from public.comic_rights where id = $1', [rt.id]);
    expect(right.status).toBe('approved');
  });
});

describe('storage insert policy and table guards', () => {
  let workId = '';
  let importId = '';
  let ids: Awaited<ReturnType<typeof workIds>>;
  let path1 = '';
  let path2 = '';

  beforeAll(async () => {
    const m = buildManifest({
      internalKey: 'comic:gates:rls', slug: 'gates-rls', titleRu: 'Гейты: Хранилище', importKey: 'import-rls',
    });
    const st = await stage(U.op1, m, 'stage-rls');
    workId = st.work_id;
    importId = st.import_id;
    ids = await workIds(workId);
    await submit(U.op1, importId);
    await approveMeta(U.rev, importId);
    await approveRights(U.rev, Object.values(ids.rights));
    await approveTerms(U.rev, ids.sourceId);
    const vr = await rpcOne(db, U.op1, REQUEST_VERIFY, [ids.ch1, key('verify')]);
    const ver = await one(db, 'select expected from public.comic_pipeline_verification_requests where id = $1', [vr.verification_request_id]);
    path1 = ver.expected.pages[0].storage_path;
    path2 = ver.expected.pages[1].storage_path;
    /* the PGlite storage stub creates storage.objects without RLS, like a plain table */
    await db.query('alter table storage.objects enable row level security');
  });

  it('comic_pages_insert_operator allows only the operator expected paths of a pending verification', async () => {
    const insert = (uid: string, bucket: string, name: string) => asRole(db, 'authenticated', async () => {
      await setActor(db, uid);
      return (await db.query('insert into storage.objects (bucket_id, name) values ($1, $2)', [bucket, name])).affectedRows;
    });

    /* wrong actor, wrong path, wrong bucket */
    await expect(insert(U.op2, 'comic-pages', path1)).rejects.toThrow(/row-level security/i);
    await expect(insert(U.plain, 'comic-pages', path1)).rejects.toThrow(/row-level security/i);
    await expect(insert(U.op1, 'comic-pages', path1.replace(/\.webp$/, '.png'))).rejects.toThrow(/row-level security/i);
    await expect(insert(U.rev, 'comic-pages', path1)).rejects.toThrow(/row-level security/i);

    /* anon has no table privilege at all */
    await setActor(db, null);
    await expect(asRole(db, 'anon', () => db.query('insert into storage.objects (bucket_id, name) values ($1, $2)', ['comic-pages', path1])))
      .rejects.toThrow(/permission denied/i);

    /* the owning operator may upload both expected pages */
    expect(await insert(U.op1, 'comic-pages', path1)).toBe(1);
    expect(await insert(U.op1, 'comic-pages', path2)).toBe(1);

    /* once page 1 exists the path is closed, page 2 stays open */
    const allowed = async (name: string) => (await rpc(db, U.op1, 'select public.comic_storage_page_upload_allowed($1::text, $2::text) as r', ['comic-pages', name]))[0].r;
    await db.query('insert into public.comic_chapter_pages (chapter_id, page_number, storage_path, width, height, format, byte_size, checksum_sha256) values ($1, 1, $2, 900, 1300, $3, 1000, $4)', [ids.ch1, 'comics/gates-rls-' + workId + '/1.webp', 'webp', 'd'.repeat(64)]);
    expect(await allowed(path1)).toBe(false);
    expect(await allowed(path2)).toBe(true);
  });

  it('pipeline events are append-only and import identity columns are immutable', async () => {
    const evId = (await one(db, 'select id from public.comic_pipeline_events order by id limit 1')).id;
    await expect(db.query("update public.comic_pipeline_events set action = 'tampered' where id = $1", [evId])).rejects.toThrow(/append-only/);
    await expect(db.query('delete from public.comic_pipeline_events where id = $1', [evId])).rejects.toThrow(/append-only/);
    await expect(db.query('truncate public.comic_pipeline_events')).rejects.toThrow(/append-only/);

    await expect(db.query("update public.comic_pipeline_imports set manifest = '{}'::jsonb where id = $1", [importId])).rejects.toThrow(/immutable/);
    await expect(db.query("update public.comic_pipeline_imports set manifest_sha256 = repeat('0', 64) where id = $1", [importId])).rejects.toThrow(/immutable/);
    await expect(db.query('update public.comic_pipeline_imports set imported_by = $2 where id = $1', [importId, U.op2])).rejects.toThrow(/immutable/);
    await expect(db.query("update public.comic_pipeline_imports set import_key = 'other-key' where id = $1", [importId])).rejects.toThrow(/immutable/);
    await expect(db.query('update public.comic_pipeline_imports set work_id = $2 where id = $1', [importId, ZERO_UUID])).rejects.toThrow(/immutable/);

    /* non-identity columns stay writable, e.g. internal notes on the import */
    await db.query("update public.comic_pipeline_imports set rejection_reason = null where id = $1", [importId]);
  });

  it('pipeline rights constraints hold for rows created by the pipeline', async () => {
    const hostId = ids.rights.hosting;
    await expect(db.query('update public.comic_rights set valid_until = null where id = $1', [hostId])).rejects.toThrow(/comic_rights_pipeline_approved_check/);
    await expect(db.query('update public.comic_rights set territories = null where id = $1', [hostId])).rejects.toThrow(/comic_rights_pipeline_approved_check/);
    await expect(db.query("update public.comic_rights set territories = array['US'] where id = $1", [hostId])).rejects.toThrow(/comic_rights_territories_check|comic_rights_pipeline_approved_check/);
    await expect(db.query("update public.comic_rights set evidence_ref = '' where id = $1", [hostId])).rejects.toThrow(/comic_rights_pipeline_approved_check|comic_rights_approved_evidence_check/);
    await expect(db.query('update public.comic_rights set reviewed_by = null where id = $1', [hostId])).rejects.toThrow(/comic_rights_review_check|comic_rights_approved_evidence_check|comic_rights_pipeline_approved_check/);
    await expect(db.query("update public.comic_rights set chapters_all = false, allowed_chapter_keys = '{}' where id = $1", [hostId])).rejects.toThrow(/comic_rights_pipeline_approved_check/);
    await expect(db.query("update public.comic_rights set language = 'en' where id = $1", [ids.rights.translation])).rejects.toThrow(/comic_rights_pipeline_approved_check/);
    await expect(db.query("update public.comic_rights set reading_source_id = null where id = $1", [hostId])).rejects.toThrow(/comic_rights_scope_check/);
  });
});

describe('request idempotency is scoped per actor', () => {
  it('the same request key is independent for different actors and conflicts only for the same actor', async () => {
    const sharedKey = 'shared-actor-key-0001';
    const mA = buildManifest({ internalKey: 'comic:gates:idem-a', slug: 'gates-idem-a', titleRu: 'Гейты: Идемпотентность А', importKey: 'import-idem-a' });
    const mB = buildManifest({ internalKey: 'comic:gates:idem-b', slug: 'gates-idem-b', titleRu: 'Гейты: Идемпотентность Б', importKey: 'import-idem-b' });

    const a = await rpcOne(db, U.op1, STAGE, [JSON.stringify(mA), sharedKey]);
    expect(a.deduped).toBe(false);
    expect(a.status).toBe('staged');
    const b = await rpcOne(db, U.op2, STAGE, [JSON.stringify(mB), sharedKey]);
    expect(b.deduped).toBe(false);
    expect(b.import_id).not.toBe(a.import_id);
    expect(b.work_id).not.toBe(a.work_id);

    /* replay of each actor returns its own stored result */
    const a2 = await rpcOne(db, U.op1, STAGE, [JSON.stringify(mA), sharedKey]);
    expect(a2.deduped).toBe(true);
    expect(a2.import_id).toBe(a.import_id);
    const b2 = await rpcOne(db, U.op2, STAGE, [JSON.stringify(mB), sharedKey]);
    expect(b2.deduped).toBe(true);
    expect(b2.import_id).toBe(b.import_id);

    /* same actor, same key, different payload */
    await rpcFail(db, U.op1, STAGE, [JSON.stringify(mB), sharedKey], /REQUEST_KEY_CONFLICT/);

    const works = await rows(db, "select id from public.comic_works where internal_key in ('comic:gates:idem-a', 'comic:gates:idem-b')");
    expect(works).toHaveLength(2);
  });
});