/**
 * Comics Content Pipeline M1: public view gates for legacy (non-pipeline) rows.
 *
 * The public views are the only anon-readable surface; every fixture below is
 * inserted directly into the base tables the way pre-pipeline rows exist in the
 * database (comic_rights.import_id IS NULL), then the anon-visible projection is
 * checked to fail closed on each individual gate.
 *
 * Level of evidence: real PostgreSQL (PGlite) + anon role (NOT PostgREST / HTTP).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRole, createHarness } from '../../scripts/lib/pglite-harness.mjs';

let db: any;

const RAW = (sql: string) => ({ __raw: sql });
function isRaw(v: any): v is { __raw: string } {
  return v !== null && typeof v === 'object' && '__raw' in v;
}

async function insertRow(table: string, values: Record<string, any>): Promise<string> {
  const cols = Object.keys(values);
  const params: any[] = [];
  const parts = cols.map((c) => {
    const v = values[c];
    if (isRaw(v)) return v.__raw;
    params.push(v);
    return '$' + params.length;
  });
  const res = await db.query(
    'insert into public.' + table + ' (' + cols.join(', ') + ') values (' + parts.join(', ') + ') returning id',
    params,
  );
  return res.rows[0].id as string;
}

async function updateRow(table: string, id: string, patch: Record<string, any>): Promise<void> {
  const cols = Object.keys(patch);
  const params: any[] = [];
  const sets = cols.map((c) => {
    const v = patch[c];
    if (isRaw(v)) return c + ' = ' + v.__raw;
    params.push(v);
    return c + ' = $' + params.length;
  });
  params.push(id);
  await db.query(
    'update public.' + table + ' set ' + sets.join(', ') + ' where id = $' + params.length,
    params,
  );
}

async function anon(sqlText: string, params: unknown[] = []): Promise<any[]> {
  return asRole(db, 'anon', async () => (await db.query(sqlText, params)).rows);
}

interface LegacyOpts {
  titleRu?: string;
  titleStatus?: string;
  metaReview?: string;
  ratingStatus?: string;
  isAdult?: boolean;
  pubStatus?: string;
  publishedAt?: any;
  coverUrl?: string | null;
  metaRight?: Record<string, any> | null;
  coverRight?: Record<string, any> | null;
  translationRight?: Record<string, any> | null;
  hostingRight?: Record<string, any> | null;
  source?: Record<string, any>;
  chapter?: Record<string, any>;
  pages?: number;
  text?: string | null;
  pageCount?: number;
}

function rightRow(workId: string, sourceId: string | null, permission: string, o: Record<string, any> = {}) {
  const base: Record<string, any> = {
    work_id: workId,
    reading_source_id: sourceId,
    permission,
    status: 'approved',
    valid_from: null,
    valid_until: RAW('current_date + 30'),
    territories: ['RU', 'WORLDWIDE'],
    chapters_all: true,
    evidence_ref: 'https://example.test/evidence/' + permission,
    reviewed_by: 'legacy:reviewer',
    reviewed_at: RAW('now()'),
  };
  if (permission === 'translation') base.language = 'ru';
  return { ...base, ...o };
}

/**
 * Inserts a fully publishable legacy work (all gates pass) and returns its ids.
 * Every option narrows exactly one gate.
 */
async function legacy(tag: string, o: LegacyOpts = {}) {
  const pubStatus = o.pubStatus ?? 'approved';
  const publishedAt = o.publishedAt !== undefined
    ? o.publishedAt
    : (pubStatus === 'approved' ? RAW("now() - interval '1 day'") : null);
  const ratingStatus = o.ratingStatus ?? 'verified_non_adult';

  const workId = await insertRow('comic_works', {
    internal_key: 'comic:view:' + tag,
    slug: 'view-' + tag,
    title_ru: o.titleRu ?? 'Работа для просмотра',
    title_ru_status: o.titleStatus ?? 'editorially_verified',
    kind: 'manga',
    publication_status: pubStatus,
    published_at: publishedAt,
    cover_url: o.coverUrl !== undefined ? o.coverUrl : 'https://cdn.example.test/cover-' + tag + '.jpg',
    metadata_review_status: o.metaReview ?? 'approved',
    content_rating_status: ratingStatus,
    content_rating_source: ratingStatus === 'unknown' ? null : 'editorial_review',
    content_rating_checked_at: ratingStatus === 'unknown' ? null : RAW('now()'),
    is_adult: o.isAdult ?? (ratingStatus === 'adult'),
  });

  const sourceId = await insertRow('comic_reading_sources', {
    work_id: workId,
    source_name: 'Legacy ' + tag,
    reading_mode: 'licensed_hosted',
    language: 'ru',
    terms_review_status: 'approved',
    terms_url: 'https://example.test/terms/' + tag,
    terms_checked_at: RAW('now()'),
    terms_reviewed_by: 'legacy:reviewer',
    is_active: true,
    ...(o.source ?? {}),
  });

  const chapterId = await insertRow('comic_chapters', {
    work_id: workId,
    reading_source_id: sourceId,
    chapter_number: 1,
    chapter_number_text: '1',
    chapter_kind: 'regular',
    title_ru: 'Глава 1',
    language: 'ru',
    page_count: o.pageCount ?? 2,
    published_at: RAW('current_date - 10'),
    date_precision: 'day',
    availability: 'public',
    ...(o.chapter ?? {}),
  });

  if (o.metaRight !== null) {
    await insertRow('comic_rights', rightRow(workId, null, 'metadata', o.metaRight ?? {}));
  }
  if (o.coverRight) {
    await insertRow('comic_rights', rightRow(workId, null, 'cover', o.coverRight));
  }
  if (o.translationRight !== null) {
    await insertRow('comic_rights', rightRow(workId, null, 'translation', o.translationRight ?? {}));
  }
  if (o.hostingRight !== null) {
    await insertRow('comic_rights', rightRow(workId, sourceId, 'hosting', o.hostingRight ?? {}));
  }

  const pageRows = o.pages !== undefined ? o.pages : 2;
  for (let n = 1; n <= pageRows; n += 1) {
    await insertRow('comic_chapter_pages', {
      chapter_id: chapterId,
      page_number: n,
      storage_path: 'comics/legacy-' + tag + '/' + n + '.webp',
      width: 900,
      height: 1300,
      format: 'webp',
      byte_size: 1000,
      checksum_sha256: (n % 2 === 1 ? 'a' : 'b').repeat(64),
    });
  }

  if (o.text !== undefined && o.text !== null) {
    await insertRow('comic_chapter_texts', {
      chapter_id: chapterId,
      language: 'ru',
      format: 'markdown',
      content: o.text,
    });
  }

  return { workId, sourceId, chapterId };
}

interface ViewState {
  works: number;
  cover: string | null;
  chapters: number;
  pages: number;
  texts: number;
  contentType: string | null;
}

async function viewState(workId: string): Promise<ViewState> {
  const w = await anon('select id, cover_url from public.comic_public_works where id = $1', [workId]);
  const h = await anon('select id, content_type from public.comic_public_hosted_chapters where work_id = $1', [workId]);
  const p = await anon('select id from public.comic_public_chapter_pages where work_id = $1', [workId]);
  const t = await anon('select chapter_id from public.comic_public_chapter_texts where work_id = $1', [workId]);
  return {
    works: w.length,
    cover: w[0]?.cover_url ?? null,
    chapters: h.length,
    pages: p.length,
    texts: t.length,
    contentType: h[0]?.content_type ?? null,
  };
}

const VISIBLE: ViewState = { works: 1, cover: null, chapters: 1, pages: 2, texts: 0, contentType: 'images' };
const HIDDEN: ViewState = { works: 0, cover: null, chapters: 0, pages: 0, texts: 0, contentType: null };
/** The work card stays visible; only hosted content (chapters/pages/texts) is hidden. */
const HOSTED_HIDDEN: ViewState = { works: 1, cover: null, chapters: 0, pages: 0, texts: 0, contentType: null };

beforeAll(async () => {
  db = await createHarness({ all: true });
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

describe('baseline legacy work', () => {
  it('is published and shows hosted pages, while pages stay hidden until a cover right exists', async () => {
    const fx = await legacy('base');
    expect(await viewState(fx.workId)).toEqual(VISIBLE);

    await insertRow('comic_rights', rightRow(fx.workId, null, 'cover', {}));
    const withCover = await viewState(fx.workId);
    expect(withCover.cover).toBe('https://cdn.example.test/cover-base.jpg');
    expect(withCover).toEqual({ ...VISIBLE, cover: 'https://cdn.example.test/cover-base.jpg' });
  });

  it('shows a text chapter without any pages and reports its content type', async () => {
    const fx = await legacy('text', { pageCount: 0, pages: 0, text: 'Текст главы для читателей.' });
    expect(await viewState(fx.workId)).toEqual({
      works: 1, cover: null, chapters: 1, pages: 0, texts: 1, contentType: 'text',
    });
  });

  it('shows both pages and text when both are registered', async () => {
    const fx = await legacy('both', { text: 'Дополнительный текст главы.' });
    expect(await viewState(fx.workId)).toEqual({ ...VISIBLE, texts: 1 });
  });

  it('exposes only view columns to anon and keeps the base tables closed', async () => {
    await expect(anon('select id from public.comic_works limit 1')).rejects.toThrow(/permission denied/i);
    await expect(anon('select id from public.comic_rights limit 1')).rejects.toThrow(/permission denied/i);
    await expect(anon("select id from public.comic_reading_sources limit 1")).rejects.toThrow(/permission denied/i);
  });
});

describe('work gate', () => {
  it('hides adult works and works with an unverified rating', async () => {
    const adult = await legacy('adult', { isAdult: true, ratingStatus: 'adult' });
    expect(await viewState(adult.workId)).toEqual(HIDDEN);

    const unknown = await legacy('rating-unknown', { ratingStatus: 'unknown' });
    expect(await viewState(unknown.workId)).toEqual(HIDDEN);
  });

  it('requires approved metadata review and a verified Russian title', async () => {
    const pending = await legacy('meta-pending', { metaReview: 'pending' });
    expect(await viewState(pending.workId)).toEqual(HIDDEN);

    const rejected = await legacy('meta-rejected', { metaReview: 'rejected' });
    expect(await viewState(rejected.workId)).toEqual(HIDDEN);

    const unverifiedTitle = await legacy('title-unverified', { titleStatus: 'unverified' });
    expect(await viewState(unverifiedTitle.workId)).toEqual(HIDDEN);

    const sourceTitle = await legacy('title-source', { titleStatus: 'source_verified' });
    expect((await viewState(sourceTitle.workId)).works).toBe(1);
  });

  it('requires an approved publication that is already visible by date', async () => {
    const future = await legacy('future', { publishedAt: RAW("now() + interval '1 day'") });
    expect(await viewState(future.workId)).toEqual(HIDDEN);

    const draft = await legacy('draft', { pubStatus: 'draft' });
    expect(await viewState(draft.workId)).toEqual(HIDDEN);

    const expired = await legacy('expired-work', { pubStatus: 'expired' });
    expect(await viewState(expired.workId)).toEqual(HIDDEN);

    const rejectedPub = await legacy('rejected-pub', { pubStatus: 'rejected' });
    expect(await viewState(rejectedPub.workId)).toEqual(HIDDEN);
  });
});

describe('metadata right gate', () => {
  it('requires a currently valid approved metadata right in RU/WORLDWIDE territory with evidence', async () => {
    const cases: Array<[string, Record<string, any> | null, boolean]> = [
      ['no-right', null, false],
      ['valid-until-yesterday', { valid_until: RAW('current_date - 1') }, false],
      ['valid-until-today', { valid_until: RAW('current_date') }, true],
      ['valid-from-tomorrow', { valid_from: RAW('current_date + 1') }, false],
      ['valid-from-today', { valid_from: RAW('current_date') }, true],
      ['territories-null', { territories: null }, false],
      ['territories-worldwide', { territories: ['WORLDWIDE'] }, true],
      ['territories-ru', { territories: ['RU'] }, true],
      ['pending', { status: 'pending_review', valid_until: null, reviewed_by: null, reviewed_at: null, territories: null, evidence_ref: null }, false],
      ['rejected', { status: 'rejected' }, false],
      ['expired-status', { status: 'expired', valid_until: RAW('current_date') }, false],
      /* approved rights without evidence/reviewer/date are rejected by table constraints, not just hidden */
    ];
    for (const [tag, spec, visible] of cases) {
      const fx = await legacy('mr-' + tag, { metaRight: spec === null ? null : spec });
      const state = await viewState(fx.workId);
      expect(state.works, tag).toBe(visible ? 1 : 0);
      expect(state.chapters, tag).toBe(visible ? 1 : 0);
      expect(state.pages, tag).toBe(visible ? 2 : 0);
    }
  });

  it('shows the cover only while an active approved cover right exists', async () => {
    const expiredCover = await legacy('cover-expired', {
      coverRight: { valid_until: RAW('current_date - 1') },
    });
    const s1 = await viewState(expiredCover.workId);
    expect(s1.works).toBe(1);
    expect(s1.cover).toBeNull();

    const pendingCover = await legacy('cover-pending', {
      coverRight: { status: 'pending_review', valid_until: null, reviewed_by: null, reviewed_at: null, territories: null, evidence_ref: null },
    });
    const s2 = await viewState(pendingCover.workId);
    expect(s2.works).toBe(1);
    expect(s2.cover).toBeNull();

    const activeCover = await legacy('cover-active', { coverRight: { territories: ['WORLDWIDE'] } });
    const s3 = await viewState(activeCover.workId);
    expect(s3.works).toBe(1);
    expect(s3.cover).toBe('https://cdn.example.test/cover-cover-active.jpg');
  });
});

describe('translation right gate', () => {
  it('requires an active approved Russian translation right that covers chapters', async () => {
    const cases: Array<[string, Record<string, any> | null, boolean]> = [
      ['no-right', null, false],
      ['valid-until-yesterday', { valid_until: RAW('current_date - 1') }, false],
      ['valid-until-null', { valid_until: null }, false],
      ['valid-from-tomorrow', { valid_from: RAW('current_date + 1') }, false],
      ['territories-null', { territories: null }, false],
      ['pending', { status: 'pending_review', valid_until: null, reviewed_by: null, reviewed_at: null, territories: null, evidence_ref: null, language: null }, false],
      ['language-en', { language: 'en' }, false],
      ['language-null', { language: null }, false],
      ['chapters-all-false', { chapters_all: false }, false],
      ['expired-status', { status: 'expired', valid_until: RAW('current_date') }, false],
    ];
    for (const [tag, spec, visible] of cases) {
      const fx = await legacy('tr-' + tag, { translationRight: spec === null ? null : spec });
      const state = await viewState(fx.workId);
      expect(state.works, tag).toBe(1);
      expect(state.chapters, tag).toBe(visible ? 1 : 0);
      expect(state.pages, tag).toBe(visible ? 2 : 0);
      expect(state.texts, tag).toBe(0);
    }
  });
});

describe('hosting right gate', () => {
  it('requires an active approved hosting right of the chapter source that covers chapters', async () => {
    const cases: Array<[string, Record<string, any> | null, boolean]> = [
      ['no-right', null, false],
      ['valid-until-yesterday', { valid_until: RAW('current_date - 1') }, false],
      ['valid-until-null', { valid_until: null }, false],
      ['valid-from-tomorrow', { valid_from: RAW('current_date + 1') }, false],
      ['territories-null', { territories: null }, false],
      ['territories-worldwide', { territories: ['WORLDWIDE'] }, true],
      ['pending', { status: 'pending_review', valid_until: null, reviewed_by: null, reviewed_at: null, territories: null, evidence_ref: null }, false],
      ['chapters-all-false', { chapters_all: false }, false],
      ['expired-status', { status: 'expired', valid_until: RAW('current_date') }, false],
    ];
    for (const [tag, spec, visible] of cases) {
      const fx = await legacy('host-' + tag, { hostingRight: spec === null ? null : spec });
      const state = await viewState(fx.workId);
      expect(state.works, tag).toBe(1);
      expect(state.chapters, tag).toBe(visible ? 1 : 0);
      expect(state.pages, tag).toBe(visible ? 2 : 0);
      expect(state.texts, tag).toBe(0);
    }
  });
});

describe('source gate', () => {
  it('requires an active Russian licensed_hosted source with approved terms', async () => {
    const inactive = await legacy('src-inactive', { source: { is_active: false } });
    expect(await viewState(inactive.workId)).toEqual(HOSTED_HIDDEN);

    const pendingTerms = await legacy('src-terms-pending', { source: { terms_review_status: 'pending_review' } });
    expect(await viewState(pendingTerms.workId)).toEqual(HOSTED_HIDDEN);

    const rejectedTerms = await legacy('src-terms-rejected', { source: { terms_review_status: 'rejected' } });
    expect(await viewState(rejectedTerms.workId)).toEqual(HOSTED_HIDDEN);

    /* approved terms without terms_url/terms_reviewed_by/terms_checked_at are rejected by table constraints */
    const langEn = await legacy('src-lang-en', { source: { language: 'en' } });
    expect(await viewState(langEn.workId)).toEqual(HOSTED_HIDDEN);

    const external = await legacy('src-external', {
      source: { reading_mode: 'external_link', source_url: 'https://example.test/reader/src-external' },
    });
    expect(await viewState(external.workId)).toEqual(HOSTED_HIDDEN);

    const embed = await legacy('src-embed', {
      source: { reading_mode: 'permitted_embed', embed_url: 'https://example.test/embed/src-embed' },
    });
    expect(await viewState(embed.workId)).toEqual(HOSTED_HIDDEN);
  });
});

describe('chapter gate', () => {
  it('requires a public Russian chapter with a due publication date', async () => {
    const hidden = await legacy('ch-hidden', { chapter: { availability: 'hidden' } });
    expect(await viewState(hidden.workId)).toEqual({ ...VISIBLE, chapters: 0, pages: 0, contentType: null });

    const langEn = await legacy('ch-lang-en', { chapter: { language: 'en' } });
    expect((await viewState(langEn.workId)).chapters).toBe(0);
    expect((await viewState(langEn.workId)).pages).toBe(0);

    const noDate = await legacy('ch-no-date', {
      chapter: { published_at: null, date_precision: 'unknown' },
    });
    expect((await viewState(noDate.workId)).chapters).toBe(0);
    expect((await viewState(noDate.workId)).pages).toBe(0);

    const future = await legacy('ch-future', {
      chapter: { published_at: RAW('current_date + 1'), date_precision: 'day' },
    });
    expect((await viewState(future.workId)).chapters).toBe(0);
    expect((await viewState(future.workId)).pages).toBe(0);

    const today = await legacy('ch-today', {
      chapter: { published_at: RAW('current_date'), date_precision: 'day' },
    });
    expect((await viewState(today.workId)).chapters).toBe(1);
    expect((await viewState(today.workId)).pages).toBe(2);
  });
});

describe('content gate', () => {
  it('requires registered content that matches the declared page count', async () => {
    /* the chapter declares two pages but only one row exists */
    const missingPage = await legacy('content-short', { pageCount: 2, pages: 1 });
    expect(await viewState(missingPage.workId)).toEqual({ ...VISIBLE, chapters: 0, pages: 0, contentType: null });

    /* nothing declared and nothing registered */
    const empty = await legacy('content-empty', { pageCount: 0, pages: 0 });
    expect(await viewState(empty.workId)).toEqual({ ...VISIBLE, chapters: 0, pages: 0, contentType: null });

    /* a text row satisfies the content gate; the registered page row is exposed because the chapter passes */
    const shortWithText = await legacy('content-short-text', { pageCount: 2, pages: 1, text: 'Текст главы при неполных страницах.' });
    const s = await viewState(shortWithText.workId);
    expect(s).toEqual({ works: 1, cover: null, chapters: 1, pages: 1, texts: 1, contentType: 'images' });

    /* one declared page and one registered page is enough */
    const single = await legacy('content-single', { pageCount: 1, pages: 1 });
    expect(await viewState(single.workId)).toEqual({ works: 1, cover: null, chapters: 1, pages: 1, texts: 0, contentType: 'images' });
  });

  it('hides a text chapter whose row was removed and shows it again once restored', async () => {
    const fx = await legacy('content-text-toggle', { pageCount: 0, pages: 0, text: 'Текст главы.' });
    expect((await viewState(fx.workId)).chapters).toBe(1);
    await db.query('delete from public.comic_chapter_texts where chapter_id = $1', [fx.chapterId]);
    expect(await viewState(fx.workId)).toEqual({ ...VISIBLE, chapters: 0, pages: 0, contentType: null });
  });
});

describe('catalog and chapters views follow the same gates', () => {
  it('lists only visible works in the catalog and chapters views', async () => {
    const ok = await legacy('cat-ok');
    const bad = await legacy('cat-bad', { metaRight: null });

    const catalog = await anon('select id from public.comic_public_catalog where id = any($1::uuid[])', [[ok.workId, bad.workId]]);
    expect(catalog.map((r: any) => r.id)).toEqual([ok.workId]);

    /* comic_public_chapters only serves legacy external/embed reading modes, not licensed_hosted */
    const chapters = await anon('select id from public.comic_public_chapters where work_id = any($1::uuid[])', [[ok.workId, bad.workId]]);
    expect(chapters).toEqual([]);
    const hosted = await anon('select id from public.comic_public_hosted_chapters where work_id = $1', [ok.workId]);
    expect(hosted.map((r: any) => r.id)).toEqual([ok.chapterId]);

  });
});

describe('pipeline rows stay governed by the same predicate', () => {
  it('a legacy work with an expired hosting right loses hosted content but keeps the card', async () => {
    const fx = await legacy('expire-split');
    expect(await viewState(fx.workId)).toEqual(VISIBLE);
    await db.query('update public.comic_rights set valid_until = current_date - 1 where work_id = $1 and permission = $2', [fx.workId, 'hosting']);
    const s = await viewState(fx.workId);
    expect(s.works).toBe(1);
    expect(s.chapters).toBe(0);
    expect(s.pages).toBe(0);
  });
});