import { describe, expect, it } from 'vitest';
import {
  COMICS_ADMIN_HEADERS,
  SQLSTATE_HTTP,
  checkMutationOrigin,
  hasAnyRole,
  hasRole,
  isFormContentType,
  isUuid,
  loginPath,
  mapRpcError,
  normalizeWhoami,
  readFormFields,
  requestBaseUrl,
  safeAdminPath,
  wantsJson,
} from '../../lib/comics/admin';
import { ADMIN_ACTIONS, buildActionPlan, isAdminAction } from '../../lib/comics/admin-actions';

const ORIGIN = 'https://aninova.test';
const IMPORT_ID = '11111111-1111-4111-8111-111111111111';
const WORK_ID = '22222222-2222-4222-8222-222222222222';
const RIGHT_ID = '33333333-3333-4333-8333-333333333333';
const SOURCE_ID = '44444444-4444-4444-8444-444444444444';
const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function req(headers: Record<string, string> = {}, body = ''): Request {
  return new Request(`${ORIGIN}/api/admin/comics/publish`, { method: 'POST', headers, body });
}

describe('COMICS_ADMIN_HEADERS', () => {
  it('private/no-store, DENY, same-origin, nosniff', () => {
    expect(COMICS_ADMIN_HEADERS['Cache-Control']).toBe('private, no-store');
    expect(COMICS_ADMIN_HEADERS['X-Frame-Options']).toBe('DENY');
    expect(COMICS_ADMIN_HEADERS['Referrer-Policy']).toBe('same-origin');
    expect(COMICS_ADMIN_HEADERS['X-Content-Type-Options']).toBe('nosniff');
  });
});

describe('normalizeWhoami / роли', () => {
  it('читает роли и display_names; мусор → пустые роли', () => {
    expect(normalizeWhoami({ user_id: 'u1', roles: ['operator', 5], display_names: { operator: 'Аня', x: 1 } }, 'fallback')).toEqual({
      user_id: 'u1',
      roles: ['operator'],
      display_names: { operator: 'Аня' },
    });
    expect(normalizeWhoami(null, 'u2')).toEqual({ user_id: 'u2', roles: [], display_names: {} });
    expect(normalizeWhoami(['operator'], 'u3').roles).toEqual([]);
  });

  it('hasRole / hasAnyRole', () => {
    const who = normalizeWhoami({ roles: ['rights_reviewer'] });
    expect(hasRole(who, 'rights_reviewer')).toBe(true);
    expect(hasRole(who, 'publisher')).toBe(false);
    expect(hasAnyRole(who, ['publisher', 'rights_reviewer'])).toBe(true);
    expect(hasAnyRole(who, ['operator'])).toBe(false);
  });
});

describe('safeAdminPath / loginPath / isUuid', () => {
  it('пропускает только /admin/comics*', () => {
    expect(safeAdminPath('/admin/comics')).toBe('/admin/comics');
    expect(safeAdminPath(`/admin/comics/${IMPORT_ID}?flash=ok`)).toBe(`/admin/comics/${IMPORT_ID}?flash=ok`);
    expect(safeAdminPath('/admin/comics/audit/' + WORK_ID)).toBe('/admin/comics/audit/' + WORK_ID);
    expect(safeAdminPath('https://evil.test')).toBe('/admin/comics');
    expect(safeAdminPath('//evil.test/admin/comics')).toBe('/admin/comics');
    expect(safeAdminPath('/admin/comics/../other')).toBe('/admin/comics/../other');
    expect(safeAdminPath('/admin')).toBe('/admin/comics');
    expect(safeAdminPath(null)).toBe('/admin/comics');
    expect(safeAdminPath('/admin/comics\r\nX: y')).toBe('/admin/comics');
  });

  it('loginPath кодирует next', () => {
    expect(loginPath('/admin/comics/audit/' + WORK_ID)).toBe(
      '/admin/login?next=' + encodeURIComponent('/admin/comics/audit/' + WORK_ID),
    );
    expect(loginPath('https://evil.test')).toBe('/admin/login?next=%2Fadmin%2Fcomics');
  });

  it('isUuid', () => {
    expect(isUuid(IMPORT_ID)).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid(123)).toBe(false);
  });
});

describe('checkMutationOrigin (CSRF, spec 8.3)', () => {
  it('Origin совпадает с origin приложения → ok', () => {
    expect(checkMutationOrigin(req({ origin: ORIGIN }))).toBe(true);
  });
  it('Origin чужой / null → отказ', () => {
    expect(checkMutationOrigin(req({ origin: 'https://evil.test' }))).toBe(false);
    expect(checkMutationOrigin(req({ origin: 'null' }))).toBe(false);
  });
  it('без Origin: только Sec-Fetch-Site: same-origin', () => {
    expect(checkMutationOrigin(req({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(checkMutationOrigin(req({ 'sec-fetch-site': 'cross-site' }))).toBe(false);
    expect(checkMutationOrigin(req({}))).toBe(false);
  });
  it('Origin есть и не совпадает — Sec-Fetch-Site не спасает', () => {
    expect(checkMutationOrigin(req({ origin: 'https://evil.test', 'sec-fetch-site': 'same-origin' }))).toBe(false);
  });
  it('Origin: null / мусор → отказ', () => {
    expect(checkMutationOrigin(req({ origin: 'null' }))).toBe(false);
    expect(checkMutationOrigin(req({ origin: 'not a url' }))).toBe(false);
  });
  it('origin из Host/X-Forwarded-Host учитывается (next start -p, прокси)', () => {
    /* next start -p 3230: request.url = http://localhost:3230, браузер шлёт Origin по Host. */
    expect(checkMutationOrigin(req({ origin: 'http://127.0.0.1:3230', host: '127.0.0.1:3230' }))).toBe(true);
    expect(
      checkMutationOrigin(
        req({ origin: 'https://aninova.example', host: 'internal:3000', 'x-forwarded-host': 'aninova.example', 'x-forwarded-proto': 'https' }),
      ),
    ).toBe(true);
    /* X-Forwarded-Proto не https → http-кандидат не совпадает с https-Origin. */
    expect(
      checkMutationOrigin(req({ origin: 'https://aninova.example', host: 'internal:3000', 'x-forwarded-host': 'aninova.example' })),
    ).toBe(false);
    /* Чужой Origin не спасает даже при наличии Host. */
    expect(checkMutationOrigin(req({ origin: 'https://evil.test', host: '127.0.0.1:3230' }))).toBe(false);
    /* Схема не совпадает: Origin https, а http-запрос и Host без X-Forwarded-Proto дают http. */
    expect(
      checkMutationOrigin(
        new Request('http://aninova.test/api/admin/comics/publish', {
          method: 'POST',
          headers: { origin: 'https://aninova.test', host: 'aninova.test' },
        }),
      ),
    ).toBe(false);
  });
});

describe('requestBaseUrl (база для 303-редиректов)', () => {
  it('без Host — origin из request.url', () => {
    expect(requestBaseUrl(new Request('https://aninova.test/api/admin/comics/publish', { method: 'POST' }))).toBe('https://aninova.test');
  });
  it('Host важнее request.url (next start -p: localhost в request.url, браузер на 127.0.0.1)', () => {
    const r = new Request('http://localhost:3230/api/admin/comics/publish', { method: 'POST', headers: { host: '127.0.0.1:3230' } });
    expect(requestBaseUrl(r)).toBe('http://127.0.0.1:3230');
  });
  it('X-Forwarded-Host/Proto учитываются (первое значение цепочки)', () => {
    const r = new Request('http://internal:3000/api/admin/comics/publish', {
      method: 'POST',
      headers: { host: 'internal:3000', 'x-forwarded-host': 'aninova.example, proxy.internal', 'x-forwarded-proto': 'https, http' },
    });
    expect(requestBaseUrl(r)).toBe('https://aninova.example');
  });
  it('мусорный Host → запасной origin из request.url', () => {
    const r = new Request('http://localhost:3230/api/admin/comics/publish', { method: 'POST', headers: { host: 'bad host' } });
    expect(requestBaseUrl(r)).toBe('http://localhost:3230');
  });
});

describe('isFormContentType / readFormFields / wantsJson', () => {
  it('принимает urlencoded и multipart, отклоняет JSON', () => {
    expect(isFormContentType(req({ 'content-type': 'application/x-www-form-urlencoded' }))).toBe(true);
    expect(isFormContentType(req({ 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }))).toBe(true);
    expect(isFormContentType(req({ 'content-type': 'multipart/form-data; boundary=x' }))).toBe(true);
    expect(isFormContentType(req({ 'content-type': 'application/json' }))).toBe(false);
    expect(isFormContentType(req({}))).toBe(false);
  });

  it('readFormFields читает urlencoded и multipart', async () => {
    const form = await readFormFields(req({ 'content-type': 'application/x-www-form-urlencoded' }, 'a=1&b=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82'));
    expect(form).toEqual({ a: '1', b: 'привет' });
    const fd = new FormData();
    fd.set('decision', 'approve');
    fd.set('x', 'y');
    const mp = new Request(`${ORIGIN}/x`, { method: 'POST', body: fd });
    expect(await readFormFields(mp)).toEqual({ decision: 'approve', x: 'y' });
  });

  it('wantsJson: x-comics-json или явный Accept', () => {
    expect(wantsJson(req({ 'x-comics-json': '1' }))).toBe(true);
    expect(wantsJson(req({ accept: 'application/json' }))).toBe(true);
    expect(wantsJson(req({ accept: 'text/html,application/xhtml+xml' }))).toBe(false);
    expect(wantsJson(req({ accept: 'text/html, application/json' }))).toBe(false);
    expect(wantsJson(req({}))).toBe(false);
  });
});

describe('mapRpcError (spec 8.3 шаг 6)', () => {
  it('42501-семейство → 403', () => {
    for (const code of ['ROLE_REQUIRED', 'SELF_REVIEW_FORBIDDEN', 'FORBIDDEN_OWNERSHIP', 'FORBIDDEN', 'AUTH_REQUIRED']) {
      const m = mapRpcError({ code: '42501', message: code });
      expect(m.status).toBe(403);
      expect(m.code).toBe(code);
      expect(m.message.length).toBeGreaterThan(5);
    }
    expect(mapRpcError({ code: '42501', message: 'permission denied' }).status).toBe(403);
  });

  it('55000-семейство → 409 с кодом и DETAIL', () => {
    for (const code of [
      'INVALID_STATE',
      'ALREADY_REVIEWED',
      'ALREADY_PUBLISHED',
      'NOT_PUBLISHED',
      'GATE_FAILED',
      'CONTENT_LOCKED',
      'LEGACY_RIGHT',
      'WORK_LIVE_EDIT_FORBIDDEN',
    ]) {
      const m = mapRpcError({ code: '55000', message: code, details: 'no_publishable_chapters' });
      expect(m.status).toBe(409);
      expect(m.code).toBe(code);
      expect(m.detail).toBe('no_publishable_chapters');
    }
    const gates = mapRpcError({ code: '55000', message: 'GATE_FAILED', details: '["metadata_right_missing","rating_not_verified"]' });
    expect(gates.status).toBe(409);
    expect(gates.detail).toContain('rating_not_verified');
  });

  it('REQUEST_KEY_CONFLICT / 23505 → 409; INVALID_ARGUMENT / 22023 → 422; NOT_FOUND / P0002 → 404', () => {
    expect(mapRpcError({ code: '23505', message: 'REQUEST_KEY_CONFLICT' })).toMatchObject({ status: 409, code: 'REQUEST_KEY_CONFLICT' });
    expect(mapRpcError({ code: '23505', message: 'duplicate key' })).toMatchObject({ status: 409, code: '23505' });
    expect(mapRpcError({ code: '22023', message: 'INVALID_ARGUMENT', details: 'reason' })).toMatchObject({ status: 422, code: 'INVALID_ARGUMENT', detail: 'reason' });
    expect(mapRpcError({ code: '22023', message: 'MANIFEST_INVALID' })).toMatchObject({ status: 422, code: 'MANIFEST_INVALID' });
    expect(mapRpcError({ code: 'P0002', message: 'NOT_FOUND' })).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(mapRpcError({ code: 'P0002', message: 'no rows' })).toMatchObject({ status: 404, code: 'P0002' });
  });

  it('неизвестная ошибка → 502, без проброса сырого текста БД', () => {
    const m = mapRpcError({ code: 'XX000', message: 'relation "secret_table" does not exist' });
    expect(m.status).toBe(502);
    expect(m.code).toBe('RPC_FAILED');
    expect(m.message).not.toContain('secret_table');
    expect(m.detail).toBeNull();
    expect(mapRpcError(null).status).toBe(502);
  });

  it('DETAIL обрезается до 500 символов', () => {
    const m = mapRpcError({ code: '55000', message: 'GATE_FAILED', details: 'x'.repeat(700) });
    expect(m.detail!.length).toBe(501);
    expect(m.detail!.endsWith('…')).toBe(true);
  });

  it('таблица SQLSTATE покрывает 5 кодов', () => {
    expect(Object.keys(SQLSTATE_HTTP).sort()).toEqual(['22023', '23505', '42501', '55000', 'P0002']);
  });
});

describe('buildActionPlan: metadata', () => {
  it('approve: patch из allowlist, пустые поля опущены, genres → массив, publication_year → число', () => {
    const r = buildActionPlan('metadata', {
      import_id: IMPORT_ID,
      request_key: KEY,
      decision: 'approve',
      title_ru: '  Пример  ',
      description_ru: '',
      kind: 'manga',
      publication_year: '2026',
      publishing_status: 'ongoing',
      country_code: 'JP',
      genres: 'action, drama, ,',
      title_ru_status: 'editorially_verified',
      content_rating_status: 'verified_non_adult',
      content_rating_source: 'editorial_review',
      content_rating_evidence_url: 'https://docs.example.test/rating',
      cover_url: '',
      reason: '',
      evil_key: 'ignored',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.rpc).toBe('comic_review_metadata');
    expect(r.plan.redirect).toBe(`/admin/comics/${IMPORT_ID}`);
    expect(r.plan.args).toEqual({
      p_import_id: IMPORT_ID,
      p_decision: 'approve',
      p_patch: {
        title_ru: 'Пример',
        kind: 'manga',
        publication_year: 2026,
        publishing_status: 'ongoing',
        country_code: 'JP',
        genres: ['action', 'drama'],
        title_ru_status: 'editorially_verified',
        content_rating_status: 'verified_non_adult',
        content_rating_source: 'editorial_review',
        content_rating_evidence_url: 'https://docs.example.test/rating',
      },
      p_reason: null,
      p_request_key: KEY,
    });
  });

  it('reject/needs_review требуют reason 8..500', () => {
    const base = { import_id: IMPORT_ID, request_key: KEY, decision: 'reject' };
    expect(buildActionPlan('metadata', base)).toEqual({ ok: false, detail: 'reason_required' });
    expect(buildActionPlan('metadata', { ...base, reason: 'short' })).toEqual({ ok: false, detail: 'reason_length' });
    expect(buildActionPlan('metadata', { ...base, reason: 'x'.repeat(501) })).toEqual({ ok: false, detail: 'reason_length' });
    const ok = buildActionPlan('metadata', { ...base, reason: '  Не хватает доказательств  ' });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.plan.args.p_reason).toBe('Не хватает доказательств');
  });

  it('ошибки валидации: import_id, decision, publication_year, request_key', () => {
    const good = { import_id: IMPORT_ID, request_key: KEY, decision: 'approve' };
    expect(buildActionPlan('metadata', { ...good, import_id: 'bad' })).toEqual({ ok: false, detail: 'import_id' });
    expect(buildActionPlan('metadata', { ...good, decision: 'maybe' })).toEqual({ ok: false, detail: 'decision' });
    expect(buildActionPlan('metadata', { ...good, publication_year: '20x6' })).toEqual({ ok: false, detail: 'publication_year' });
    expect(buildActionPlan('metadata', { ...good, request_key: 'short' })).toEqual({ ok: false, detail: 'request_key' });
    expect(buildActionPlan('metadata', { ...good, request_key: 'k'.repeat(121) })).toEqual({ ok: false, detail: 'request_key' });
  });
});

describe('buildActionPlan: rights / terms / reject-import / publish / revoke-right / withdraw', () => {
  it('rights approve: patch allowlist, territories и allowed_chapter_keys → массивы, chapters_all → boolean', () => {
    const r = buildActionPlan('rights', {
      right_id: RIGHT_ID,
      import_id: IMPORT_ID,
      request_key: KEY,
      decision: 'approve',
      rights_holder: 'ООО Право',
      legal_basis: 'Договор 1',
      evidence_ref: 'https://docs.example.test/d1.pdf',
      valid_from: '2026-12-01',
      valid_until: '2099-12-31',
      territories: 'RU, WORLDWIDE',
      chapters_all: 'false',
      allowed_chapter_keys: 'ch-001, ch-002',
      language: 'ru',
      notes_internal: 'заметка',
      status: 'approved',
      notes: '',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.rpc).toBe('comic_review_rights');
    expect(r.plan.args).toEqual({
      p_right_id: RIGHT_ID,
      p_decision: 'approve',
      p_patch: {
        rights_holder: 'ООО Право',
        legal_basis: 'Договор 1',
        evidence_ref: 'https://docs.example.test/d1.pdf',
        valid_from: '2026-12-01',
        valid_until: '2099-12-31',
        territories: ['RU', 'WORLDWIDE'],
        chapters_all: false,
        allowed_chapter_keys: ['ch-001', 'ch-002'],
        language: 'ru',
        notes_internal: 'заметка',
      },
      p_reason: null,
      p_request_key: KEY,
    });
    expect(r.plan.redirect).toBe(`/admin/comics/${IMPORT_ID}`);
  });

  it('rights: chapters_all=false без списка → allowed_chapter_keys: []; пустой patch → {}', () => {
    const r = buildActionPlan('rights', { right_id: RIGHT_ID, request_key: KEY, decision: 'approve', chapters_all: 'false' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.plan.args.p_patch).toEqual({ chapters_all: false, allowed_chapter_keys: [] });
    const empty = buildActionPlan('rights', { right_id: RIGHT_ID, request_key: KEY, decision: 'approve' });
    expect(empty.ok && empty.plan.args.p_patch).toEqual({});
  });

  it('rights: reject требует reason; плохие поля отклоняются', () => {
    expect(buildActionPlan('rights', { right_id: RIGHT_ID, request_key: KEY, decision: 'reject' })).toEqual({ ok: false, detail: 'reason_required' });
    expect(buildActionPlan('rights', { right_id: RIGHT_ID, request_key: KEY, decision: 'approve', valid_until: '31.12.2026' })).toEqual({ ok: false, detail: 'valid_until' });
    expect(buildActionPlan('rights', { right_id: RIGHT_ID, request_key: KEY, decision: 'approve', chapters_all: 'maybe' })).toEqual({ ok: false, detail: 'chapters_all' });
    expect(buildActionPlan('rights', { right_id: 'x', request_key: KEY, decision: 'approve' })).toEqual({ ok: false, detail: 'right_id' });
    expect(buildActionPlan('rights', { right_id: RIGHT_ID, request_key: KEY, decision: 'other' })).toEqual({ ok: false, detail: 'decision' });
  });

  it('terms: approve требует https terms_url; reject требует reason', () => {
    const ok = buildActionPlan('terms', {
      source_id: SOURCE_ID,
      import_id: IMPORT_ID,
      request_key: KEY,
      decision: 'approve',
      terms_url: 'https://publisher.example.test/terms',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.plan.rpc).toBe('comic_review_source_terms');
      expect(ok.plan.args).toEqual({
        p_source_id: SOURCE_ID,
        p_decision: 'approve',
        p_terms_url: 'https://publisher.example.test/terms',
        p_reason: null,
        p_request_key: KEY,
      });
    }
    expect(buildActionPlan('terms', { source_id: SOURCE_ID, request_key: KEY, decision: 'approve', terms_url: 'http://x.test/t' })).toEqual({ ok: false, detail: 'terms_url' });
    expect(buildActionPlan('terms', { source_id: SOURCE_ID, request_key: KEY, decision: 'approve' })).toEqual({ ok: false, detail: 'terms_url' });
    expect(buildActionPlan('terms', { source_id: SOURCE_ID, request_key: KEY, decision: 'reject' })).toEqual({ ok: false, detail: 'reason_required' });
    const rej = buildActionPlan('terms', { source_id: SOURCE_ID, request_key: KEY, decision: 'reject', reason: 'Условия запрещают хранение' });
    expect(rej.ok && rej.plan.args).toMatchObject({ p_terms_url: null, p_reason: 'Условия запрещают хранение' });
    expect(buildActionPlan('terms', { source_id: 'bad', request_key: KEY, decision: 'approve', terms_url: 'https://a.test' })).toEqual({ ok: false, detail: 'source_id' });
  });

  it('reject-import: import_id + reason 8..500', () => {
    const r = buildActionPlan('reject-import', { import_id: IMPORT_ID, request_key: KEY, reason: 'Неполный пакет прав' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.plan.rpc).toBe('comic_reject_import');
      expect(r.plan.args).toEqual({ p_import_id: IMPORT_ID, p_reason: 'Неполный пакет прав', p_request_key: KEY });
      expect(r.plan.redirect).toBe(`/admin/comics/${IMPORT_ID}`);
    }
    expect(buildActionPlan('reject-import', { import_id: IMPORT_ID, request_key: KEY, reason: 'мало' })).toEqual({ ok: false, detail: 'reason_length' });
  });

  it('publish: work_id, редирект на карточку при import_id или в аудит', () => {
    const withImport = buildActionPlan('publish', { work_id: WORK_ID, import_id: IMPORT_ID, request_key: KEY });
    expect(withImport.ok).toBe(true);
    if (withImport.ok) {
      expect(withImport.plan.rpc).toBe('comic_publish');
      expect(withImport.plan.args).toEqual({ p_work_id: WORK_ID, p_request_key: KEY });
      expect(withImport.plan.redirect).toBe(`/admin/comics/${IMPORT_ID}`);
    }
    const audit = buildActionPlan('publish', { work_id: WORK_ID, request_key: KEY });
    expect(audit.ok && audit.plan.redirect).toBe(`/admin/comics/audit/${WORK_ID}`);
    expect(buildActionPlan('publish', { work_id: 'bad', request_key: KEY })).toEqual({ ok: false, detail: 'work_id' });
  });

  it('revoke-right: right_id + reason; withdraw: work_id + reason', () => {
    const rev = buildActionPlan('revoke-right', { right_id: RIGHT_ID, import_id: IMPORT_ID, request_key: KEY, reason: 'Договор расторгнут' });
    expect(rev.ok).toBe(true);
    if (rev.ok) {
      expect(rev.plan.rpc).toBe('comic_revoke_right');
      expect(rev.plan.args).toEqual({ p_right_id: RIGHT_ID, p_reason: 'Договор расторгнут', p_request_key: KEY });
      expect(rev.plan.redirect).toBe(`/admin/comics/${IMPORT_ID}`);
    }
    expect(buildActionPlan('revoke-right', { right_id: RIGHT_ID, request_key: KEY })).toEqual({ ok: false, detail: 'reason_required' });

    const wd = buildActionPlan('withdraw', { work_id: WORK_ID, import_id: IMPORT_ID, request_key: KEY, reason: 'Жалоба правообладателя' });
    expect(wd.ok).toBe(true);
    if (wd.ok) {
      expect(wd.plan.rpc).toBe('comic_withdraw_publication');
      expect(wd.plan.args).toEqual({ p_work_id: WORK_ID, p_reason: 'Жалоба правообладателя', p_request_key: KEY });
      expect(wd.plan.redirect).toBe(`/admin/comics/${IMPORT_ID}`);
    }
    expect(buildActionPlan('withdraw', { work_id: WORK_ID, request_key: KEY, reason: 'x' })).toEqual({ ok: false, detail: 'reason_length' });
  });

  it('неизвестное действие и список действий', () => {
    expect(buildActionPlan('drop-table', { request_key: KEY })).toEqual({ ok: false, detail: 'unknown_action' });
    expect(ADMIN_ACTIONS).toEqual(['metadata', 'rights', 'terms', 'reject-import', 'publish', 'revoke-right', 'withdraw']);
    expect(isAdminAction('publish')).toBe(true);
    expect(isAdminAction('login')).toBe(false);
  });
});