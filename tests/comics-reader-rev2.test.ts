/**
 * GB-16 / Comics Reader rev2: database-level proof for hosted reading.
 *
 * Level of evidence: real PostgreSQL (PGlite) with the full migration chain,
 * real anon/authenticated roles and seeded rows (NOT PostgREST). Covers:
 *   * novel kinds accepted by comic_works.kind;
 *   * comic_chapter_pages / comic_chapter_texts / comic_volumes constraints;
 *   * the four NEW owner-rights views (comic_public_hosted_chapters,
 *     comic_public_chapter_pages, comic_public_chapter_texts,
 *     comic_public_volumes): positive rows for anon/authenticated and one-gate
 *     negatives (work publication/time/title/adult/rating/metadata review/
 *     metadata right; chapter availability/language/future date; source
 *     inactive/non-RU/terms/mode; hosting right absent/pending/rejected/expired/
 *     future/wrong permission; empty content);
 *   * texts are a separate table from pages (novels never reuse image pages);
 *   * storage_path never appears in any public view;
 *   * base tables closed to anon/authenticated/PUBLIC, private comic-pages bucket.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRole, createHarness } from '../scripts/lib/pglite-harness.mjs';

let db: any;

const W = {
  main: 'f1000000-0000-4000-8000-000000000001',
  novel: 'f1000000-0000-4000-8000-000000000002',
  draft: 'f1000000-0000-4000-8000-000000000003',
  futurePub: 'f1000000-0000-4000-8000-000000000004',
  titleUnverified: 'f1000000-0000-4000-8000-000000000005',
  adult: 'f1000000-0000-4000-8000-000000000006',
  ratingUnknown: 'f1000000-0000-4000-8000-000000000007',
  metaPending: 'f1000000-0000-4000-8000-000000000008',
  noMetaRight: 'f1000000-0000-4000-8000-000000000009',
} as const;

const NEGATIVE_WORKS = [
  W.draft,
  W.futurePub,
  W.titleUnverified,
  W.adult,
  W.ratingUnknown,
  W.metaPending,
  W.noMetaRight,
] as const;

const S = {
  img: 'f2000000-0000-4000-8000-000000000001',
  text: 'f2000000-0000-4000-8000-000000000002',
  both: 'f2000000-0000-4000-8000-000000000003',
  empty: 'f2000000-0000-4000-8000-000000000004',
  inactive: 'f2000000-0000-4000-8000-000000000005',
  sourceEn: 'f2000000-0000-4000-8000-000000000006',
  termsPending: 'f2000000-0000-4000-8000-000000000007',
  embedMode: 'f2000000-0000-4000-8000-000000000008',
  noRight: 'f2000000-0000-4000-8000-000000000009',
  rightPending: 'f2000000-0000-4000-8000-000000000010',
  rightRejected: 'f2000000-0000-4000-8000-000000000011',
  rightExpired: 'f2000000-0000-4000-8000-000000000012',
  rightFuture: 'f2000000-0000-4000-8000-000000000013',
  wrongPermission: 'f2000000-0000-4000-8000-000000000014',
  novel: 'f2000000-0000-4000-8000-000000000015',
} as const;

const C = {
  img: 'f3000000-0000-4000-8000-000000000001',
  text: 'f3000000-0000-4000-8000-000000000002',
  both: 'f3000000-0000-4000-8000-000000000003',
  undated: 'f3000000-0000-4000-8000-000000000004',
  empty: 'f3000000-0000-4000-8000-000000000005',
  chapterEn: 'f3000000-0000-4000-8000-000000000006',
  futureChapter: 'f3000000-0000-4000-8000-000000000007',
  hiddenChapter: 'f3000000-0000-4000-8000-000000000008',
  sourceInactive: 'f3000000-0000-4000-8000-000000000009',
  sourceEn: 'f3000000-0000-4000-8000-000000000010',
  termsPending: 'f3000000-0000-4000-8000-000000000011',
  embedMode: 'f3000000-0000-4000-8000-000000000012',
  noRight: 'f3000000-0000-4000-8000-000000000013',
  rightPending: 'f3000000-0000-4000-8000-000000000014',
  rightRejected: 'f3000000-0000-4000-8000-000000000015',
  rightExpired: 'f3000000-0000-4000-8000-000000000016',
  rightFuture: 'f3000000-0000-4000-8000-000000000017',
  wrongPermission: 'f3000000-0000-4000-8000-000000000018',
  novelText: 'f3000000-0000-4000-8000-000000000019',
} as const;

const P = {
  cImg1: 'f4000000-0000-4000-8000-000000000001',
  cImg2: 'f4000000-0000-4000-8000-000000000002',
  cImg3: 'f4000000-0000-4000-8000-000000000003',
  cBoth1: 'f4000000-0000-4000-8000-000000000004',
} as const;

/* C.undated is hidden since 20261230000002: hosted chapters require a non-null due published_at. */
const HOSTED_PUBLIC_CHAPTERS = [C.img, C.text, C.both, C.novelText] as const;
const PUBLIC_PAGES = [P.cImg1, P.cImg2, P.cImg3, P.cBoth1] as const;
const PUBLIC_TEXT_CHAPTERS = [C.text, C.both, C.novelText] as const;
const HOSTED_HIDDEN_CHAPTERS: Array<{ label: string; ids: string[] }> = [
  { label: 'empty content', ids: [C.empty] },
  { label: 'chapter availability/language/date', ids: [C.chapterEn, C.futureChapter, C.hiddenChapter, C.undated] },
  { label: 'reading source gates', ids: [C.sourceInactive, C.sourceEn, C.termsPending, C.embedMode] },
  {
    label: 'hosting right gates',
    ids: [C.noRight, C.rightPending, C.rightRejected, C.rightExpired, C.rightFuture, C.wrongPermission],
  },
];

const TEXT_MD = '# Глава 2\n\nПервый абзац текста главы.';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);

beforeAll(async () => {
  db = await createHarness({ all: true });

  await db.exec(`
    insert into public.comic_works (
      id, internal_key, slug, title_ru, title_ru_status, kind, publication_year, cover_url,
      genres, is_adult, publication_status, published_at, metadata_review_status,
      content_rating_status, content_rating_source, content_rating_checked_at
    ) values
      ('${W.main}', 'comic:rev2:main', 'rev2-main', 'Ревизия: основное', 'source_verified',
       'manga', 2020, null, array['драма'], false, 'approved', now() - interval '2 days',
       'approved', 'verified_non_adult', 'manual', now()),
      ('${W.novel}', 'comic:rev2:novel', 'rev2-novel', 'Ревизия: новелла', 'editorially_verified',
       'web_novel', 2021, null, array['фэнтези'], false, 'approved', now() - interval '3 days',
       'approved', 'verified_non_adult', 'manual', now()),
      /* One-gate work negatives: every other field is public-valid. */
      ('${W.draft}', 'comic:rev2:draft', 'rev2-draft', 'Ревизия: черновик', 'source_verified',
       'manga', 2022, null, array['драма'], false, 'draft', null, 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.futurePub}', 'comic:rev2:future-pub', 'rev2-future-pub', 'Ревизия: будущая публикация', 'source_verified',
       'manga', 2022, null, array['драма'], false, 'approved', now() + interval '1 day', 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.titleUnverified}', 'comic:rev2:title-unverified', 'rev2-title-unverified', 'Ревизия: непроверенный заголовок', 'unverified',
       'manga', 2022, null, array['драма'], false, 'approved', now() - interval '1 day', 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.adult}', 'comic:rev2:adult', 'rev2-adult', 'Ревизия: взрослый', 'source_verified',
       'manga', 2022, null, array['драма'], true, 'approved', now() - interval '1 day', 'approved',
       'adult', 'manual', now()),
      ('${W.ratingUnknown}', 'comic:rev2:rating-unknown', 'rev2-rating-unknown', 'Ревизия: рейтинг неизвестен', 'source_verified',
       'manga', 2022, null, array['драма'], false, 'approved', now() - interval '1 day', 'approved',
       'unknown', null, null),
      ('${W.metaPending}', 'comic:rev2:meta-pending', 'rev2-meta-pending', 'Ревизия: метаданные pending', 'source_verified',
       'manga', 2022, null, array['драма'], false, 'approved', now() - interval '1 day', 'pending',
       'verified_non_adult', 'manual', now()),
      ('${W.noMetaRight}', 'comic:rev2:no-meta-right', 'rev2-no-meta-right', 'Ревизия: нет права на метаданные', 'source_verified',
       'manga', 2022, null, array['драма'], false, 'approved', now() - interval '1 day', 'approved',
       'verified_non_adult', 'manual', now());

    /* Metadata right for every work except the no-meta-right negative. */
    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at)
    select w.id, null, 'metadata', 'approved', current_date - 30, null,
      'https://example.test/rev2/rights/metadata/' || w.slug, 'rev2-reviewer', now()
    from public.comic_works w
    where w.internal_key like 'comic:rev2:%' and w.id <> '${W.noMetaRight}';

    /* Canonical RU translation right (20261230000002): hosted views require an approved
       work-level translation right with language='ru' covering the chapter. */
    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, territories, chapters_all, language, evidence_ref, reviewed_by, reviewed_at)
    select w.id, null, 'translation', 'approved', current_date - 30, current_date + 365,
      array['RU', 'WORLDWIDE'], true, 'ru',
      'https://example.test/rev2/rights/translation/' || w.slug, 'rev2-reviewer', now()
    from public.comic_works w
    where w.internal_key like 'comic:rev2:%' and w.id <> '${W.noMetaRight}';


    /* Hosted reading sources on the two public works. */
    insert into public.comic_reading_sources (id, work_id, source_name, reading_mode, language,
      source_url, attribution_text, terms_url, terms_review_status, terms_checked_at,
      terms_reviewed_by, is_active) values
      ('${S.img}', '${W.main}', 'Rev2 Hosted Images', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/images', 'Источник: Rev2 Hosted Images',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.text}', '${W.main}', 'Rev2 Hosted Text', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/text', 'Источник: Rev2 Hosted Text',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.both}', '${W.main}', 'Rev2 Hosted Both', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/both', 'Источник: Rev2 Hosted Both',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.empty}', '${W.main}', 'Rev2 Hosted Empty', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/empty', 'Источник: Rev2 Hosted Empty',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.inactive}', '${W.main}', 'Rev2 Source Inactive', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/inactive', 'Источник: Rev2 Source Inactive',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', false),
      ('${S.sourceEn}', '${W.main}', 'Rev2 Source EN', 'licensed_hosted', 'en',
       'https://example.test/rev2/read/source-en', 'Источник: Rev2 Source EN',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.termsPending}', '${W.main}', 'Rev2 Source Terms Pending', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/terms', 'Источник: Rev2 Source Terms Pending',
       'https://example.test/rev2/terms', 'pending_review', now(), 'rev2-reviewer', true),
      ('${S.embedMode}', '${W.main}', 'Rev2 Source Embed Mode', 'permitted_embed', 'ru',
       'https://example.test/rev2/read/embed', 'Источник: Rev2 Source Embed Mode',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.noRight}', '${W.main}', 'Rev2 Source No Right', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/no-right', 'Источник: Rev2 Source No Right',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.rightPending}', '${W.main}', 'Rev2 Source Right Pending', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/right-pending', 'Источник: Rev2 Source Right Pending',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.rightRejected}', '${W.main}', 'Rev2 Source Right Rejected', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/right-rejected', 'Источник: Rev2 Source Right Rejected',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.rightExpired}', '${W.main}', 'Rev2 Source Right Expired', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/right-expired', 'Источник: Rev2 Source Right Expired',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.rightFuture}', '${W.main}', 'Rev2 Source Right Future', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/right-future', 'Источник: Rev2 Source Right Future',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.wrongPermission}', '${W.main}', 'Rev2 Source Wrong Permission', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/wrong-permission', 'Источник: Rev2 Source Wrong Permission',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true),
      ('${S.novel}', '${W.novel}', 'Rev2 Novel Text', 'licensed_hosted', 'ru',
       'https://example.test/rev2/read/novel', 'Источник: Rev2 Novel Text',
       'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true);

    /* Valid approved hosting rights for every hosted source except the right negatives. */
    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at) values
      ('${W.main}', '${S.img}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/img', 'rev2-reviewer', now()),
      ('${W.main}', '${S.text}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/text', 'rev2-reviewer', now()),
      ('${W.main}', '${S.both}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/both', 'rev2-reviewer', now()),
      ('${W.main}', '${S.empty}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/empty', 'rev2-reviewer', now()),
      ('${W.main}', '${S.inactive}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/inactive', 'rev2-reviewer', now()),
      ('${W.main}', '${S.sourceEn}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/source-en', 'rev2-reviewer', now()),
      ('${W.main}', '${S.termsPending}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/terms-pending', 'rev2-reviewer', now()),
      ('${W.main}', '${S.embedMode}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/embed-mode', 'rev2-reviewer', now()),
      ('${W.novel}', '${S.novel}', 'hosting', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/novel', 'rev2-reviewer', now()),
      /* Hosting right negatives. */
      ('${W.main}', '${S.rightPending}', 'hosting', 'pending_review', current_date - 30, null,
       null, null, null),
      ('${W.main}', '${S.rightRejected}', 'hosting', 'rejected', current_date - 30, null,
       'https://example.test/rev2/rights/hosting/rejected', 'rev2-reviewer', now()),
      ('${W.main}', '${S.rightExpired}', 'hosting', 'approved', current_date - 30, current_date - 1,
       'https://example.test/rev2/rights/hosting/expired', 'rev2-reviewer', now()),
      ('${W.main}', '${S.rightFuture}', 'hosting', 'approved', current_date + 5, null,
       'https://example.test/rev2/rights/hosting/future', 'rev2-reviewer', now()),
      /* Wrong permission: approved embed right only, no hosting right. */
      ('${W.main}', '${S.wrongPermission}', 'embed', 'approved', current_date - 30, null,
       'https://example.test/rev2/rights/embed/wrong-permission', 'rev2-reviewer', now());
  `);

  await db.exec(`
    /* Hosted chapters on the two public works. */
    insert into public.comic_chapters (id, work_id, reading_source_id, chapter_number,
      chapter_number_text, chapter_kind, language, page_count, published_at, date_precision,
      availability, source_url, embed_url) values
      ('${C.img}', '${W.main}', '${S.img}', 1, '1', 'regular', 'ru', 3, current_date - 3, 'day', 'public', null, null),
      ('${C.text}', '${W.main}', '${S.text}', 2, '2', 'regular', 'ru', 0, current_date - 2, 'day', 'public', null, null),
      ('${C.both}', '${W.main}', '${S.both}', 3, '3', 'regular', 'ru', 1, current_date - 1, 'day', 'public', null, null),
      ('${C.undated}', '${W.main}', '${S.text}', 4, '4', 'regular', 'ru', 0, null, 'unknown', 'public', null, null),
      ('${C.empty}', '${W.main}', '${S.empty}', 5, '5', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      /* One-gate chapter negatives: every one has non-empty RU text below. */
      ('${C.chapterEn}', '${W.main}', '${S.text}', 6, '6', 'regular', 'en', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.futureChapter}', '${W.main}', '${S.text}', 7, '7', 'regular', 'ru', 0, current_date + 1, 'day', 'public', null, null),
      ('${C.hiddenChapter}', '${W.main}', '${S.text}', 8, '8', 'regular', 'ru', 0, current_date - 1, 'day', 'hidden', null, null),
      ('${C.sourceInactive}', '${W.main}', '${S.inactive}', 9, '9', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.sourceEn}', '${W.main}', '${S.sourceEn}', 10, '10', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.termsPending}', '${W.main}', '${S.termsPending}', 11, '11', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.embedMode}', '${W.main}', '${S.embedMode}', 12, '12', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.noRight}', '${W.main}', '${S.noRight}', 13, '13', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.rightPending}', '${W.main}', '${S.rightPending}', 14, '14', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.rightRejected}', '${W.main}', '${S.rightRejected}', 15, '15', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.rightExpired}', '${W.main}', '${S.rightExpired}', 16, '16', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.rightFuture}', '${W.main}', '${S.rightFuture}', 17, '17', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      ('${C.wrongPermission}', '${W.main}', '${S.wrongPermission}', 18, '18', 'regular', 'ru', 0, current_date - 1, 'day', 'public', null, null),
      /* Novel (text-only) work. */
      ('${C.novelText}', '${W.novel}', '${S.novel}', 1, '1', 'regular', 'ru', 0, current_date - 2, 'day', 'public', null, null);

    /* Hosted chapters on the one-gate negative works (source + hosting right are valid). */
    insert into public.comic_reading_sources (id, work_id, source_name, reading_mode, language,
      source_url, attribution_text, terms_url, terms_review_status, terms_checked_at,
      terms_reviewed_by, is_active)
    select md5('rev2-neg-src:' || w.id)::uuid, w.id, 'Rev2 Neg ' || w.slug, 'licensed_hosted', 'ru',
      'https://example.test/rev2/read/neg/' || w.slug, 'Источник: ' || w.slug,
      'https://example.test/rev2/terms', 'approved', now(), 'rev2-reviewer', true
    from public.comic_works w
    where w.id in (${NEGATIVE_WORKS.map((id) => `'${id}'`).join(', ')});

    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at)
    select s.work_id, s.id, 'hosting', 'approved', current_date - 30, null,
      'https://example.test/rev2/rights/hosting/neg/' || s.source_name, 'rev2-reviewer', now()
    from public.comic_reading_sources s where s.source_name like 'Rev2 Neg %';

    /* Legacy rights carry explicit validity and territory coverage (NULL valid_until is fail-closed). */
    update public.comic_rights r
       set valid_until = coalesce(r.valid_until, current_date + 365),
           territories = coalesce(r.territories, array['RU', 'WORLDWIDE']),
           chapters_all = true
     where r.status = 'approved'
       and r.work_id in (select id from public.comic_works where internal_key like 'comic:rev2:%');

    insert into public.comic_chapters (id, work_id, reading_source_id, chapter_number,
      chapter_number_text, chapter_kind, language, page_count, published_at, date_precision,
      availability, source_url, embed_url)
    select md5('rev2-neg-ch:' || w.id)::uuid, w.id,
      (select s.id from public.comic_reading_sources s where s.source_name = 'Rev2 Neg ' || w.slug),
      1, '1', 'regular', 'ru', 0, current_date - 2, 'day', 'public', null, null
    from public.comic_works w
    where w.id in (${NEGATIVE_WORKS.map((id) => `'${id}'`).join(', ')});

    insert into public.comic_chapter_texts (chapter_id, language, format, content)
    select c.id, 'ru', 'plain', 'Текст негативной главы.'
    from public.comic_chapters c
    where c.work_id in (${NEGATIVE_WORKS.map((id) => `'${id}'`).join(', ')});

    /* Text chapters: separate table, one row per chapter. */
    insert into public.comic_chapter_texts (chapter_id, language, format, content) values
      ('${C.text}', 'ru', 'markdown', '${TEXT_MD}'),
      ('${C.both}', 'ru', 'plain', 'Оба материала.'),
      ('${C.undated}', 'ru', 'plain', 'Глава без даты публикации.'),
      ('${C.chapterEn}', 'ru', 'plain', 'Текст англоязычной главы.'),
      ('${C.futureChapter}', 'ru', 'plain', 'Текст будущей главы.'),
      ('${C.hiddenChapter}', 'ru', 'plain', 'Текст скрытой главы.'),
      ('${C.sourceInactive}', 'ru', 'plain', 'Текст неактивного источника.'),
      ('${C.sourceEn}', 'ru', 'plain', 'Текст источника EN.'),
      ('${C.termsPending}', 'ru', 'plain', 'Текст без одобренных условий.'),
      ('${C.embedMode}', 'ru', 'plain', 'Текст главы embed-режима.'),
      ('${C.noRight}', 'ru', 'plain', 'Текст без права на хостинг.'),
      ('${C.rightPending}', 'ru', 'plain', 'Текст права pending.'),
      ('${C.rightRejected}', 'ru', 'plain', 'Текст отклонённого права.'),
      ('${C.rightExpired}', 'ru', 'plain', 'Текст истёкшего права.'),
      ('${C.rightFuture}', 'ru', 'plain', 'Текст будущего права.'),
      ('${C.wrongPermission}', 'ru', 'plain', 'Текст права embed.'),
      ('${C.novelText}', 'ru', 'markdown', '# Том 1. Глава 1\n\nТекст новеллы.');

    /* Ordered image pages: inserted out of order on purpose. */
    insert into public.comic_chapter_pages (id, chapter_id, page_number, storage_path,
      width, height, format, byte_size, checksum_sha256) values
      ('${P.cImg2}', '${C.img}', 2, 'comics/rev2/main/img/002.webp', 900, 1300, 'webp', 120000, '${SHA_B}'),
      ('${P.cImg1}', '${C.img}', 1, 'comics/rev2/main/img/001.png', 900, 1300, 'png', 150000, '${SHA_A}'),
      ('${P.cImg3}', '${C.img}', 3, 'comics/rev2/main/img/003.jpg', 1000, 1400, 'jpeg', 180000, '${SHA_C}'),
      ('${P.cBoth1}', '${C.both}', 1, 'comics/rev2/main/both/001.webp', 800, 1200, 'webp', 90000, '${SHA_D}');

    /* Volumes: public works and one-gate negative works. */
    insert into public.comic_volumes (id, work_id, volume_number, title_ru, description_ru, published_at) values
      ('f5000000-0000-4000-8000-000000000001', '${W.main}', 1, 'Том 1', 'Первый том', current_date - 30),
      ('f5000000-0000-4000-8000-000000000002', '${W.main}', 2, 'Том 2', null, current_date - 20),
      ('f5000000-0000-4000-8000-000000000003', '${W.main}', 1.5, null, 'Дополнительный том', null),
      ('f5000000-0000-4000-8000-000000000004', '${W.novel}', 1, 'Том 1 (новелла)', 'Первый том новеллы', current_date - 25),
      ('f5000000-0000-4000-8000-000000000005', '${W.novel}', 2, 'Том 2 (новелла)', null, null);

    insert into public.comic_volumes (id, work_id, volume_number, title_ru, description_ru, published_at)
    select md5('rev2-neg-vol:' || w.id)::uuid, w.id, 1, 'Том 1', 'Том негативной работы', null
    from public.comic_works w
    where w.id in (${NEGATIVE_WORKS.map((id) => `'${id}'`).join(', ')});
  `);
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

async function rows(sql: string, params: unknown[] = []): Promise<any[]> {
  return (await db.query(sql, params)).rows;
}

async function inRole<T>(role: string, fn: () => Promise<T>): Promise<T> {
  return asRole(db, role, fn);
}

async function visibleIds(view: string, column = 'id'): Promise<string[]> {
  const res = await rows(`select ${column}::text as id from public.${view} order by ${column}`);
  return res.map((row) => row.id);
}

describe('GB-16 schema: kinds, constraints, private bucket', () => {
  it('comic_works.kind accepts novel, light_novel and web_novel; rejects unknown kinds', async () => {
    await db.exec(`
      insert into public.comic_works (id, internal_key, slug, title_ru, kind)
      values
        ('f6000000-0000-4000-8000-000000000001', 'comic:rev2:kind-novel', 'rev2-kind-novel', 'Книга', 'novel'),
        ('f6000000-0000-4000-8000-000000000002', 'comic:rev2:kind-light', 'rev2-kind-light', 'Книга 2', 'light_novel');
    `);
    await db.exec("delete from public.comic_works where internal_key like 'comic:rev2:kind-%'");
    for (const kind of ['book', 'text', 'graphic_novel']) {
      await expect(
        db.exec(`insert into public.comic_works (id, internal_key, slug, title_ru, kind)
          values (gen_random_uuid(), 'comic:rev2:bad-kind', 'rev2-bad-kind', 'Плохой тип', '${kind}')`),
      ).rejects.toThrow();
    }
  });

  it('comic_chapter_texts: only ru, non-empty content, markdown/plain', async () => {
    await expect(
      db.exec(`insert into public.comic_chapter_texts (chapter_id, language, content)
        values ('${C.empty}', 'en', 'English text')`),
    ).rejects.toThrow();
    await expect(
      db.exec(`insert into public.comic_chapter_texts (chapter_id, language, content)
        values ('${C.empty}', 'ru', '   ')`),
    ).rejects.toThrow();
    await expect(
      db.exec(`insert into public.comic_chapter_texts (chapter_id, language, format, content)
        values ('${C.empty}', 'ru', 'html', '<p>x</p>')`),
    ).rejects.toThrow();
    /* One text row per chapter. */
    await expect(
      db.exec(`insert into public.comic_chapter_texts (chapter_id, language, content)
        values ('${C.text}', 'ru', 'Дубликат текста.')`),
    ).rejects.toThrow();
  });

  it('comic_chapter_pages: rejects bad storage_path, format/extension mismatch, page_number 0, duplicates and bad checksum', async () => {
    const insert = (over: string) => `insert into public.comic_chapter_pages
      (chapter_id, page_number, storage_path, width, height, format, byte_size, checksum_sha256)
      values (${over})`;
    await expect(db.exec(insert(`'${C.empty}', 1, '../secret/001.webp', 900, 1300, 'webp', 1000, '${SHA_A}'`))).rejects.toThrow();
    await expect(db.exec(insert(`'${C.empty}', 1, 'comics/rev2/main/001.exe', 900, 1300, 'webp', 1000, '${SHA_A}'`))).rejects.toThrow();
    await expect(db.exec(insert(`'${C.empty}', 1, 'comics/rev2/main/001.webp', 900, 1300, 'png', 1000, '${SHA_A}'`))).rejects.toThrow();
    await expect(db.exec(insert(`'${C.empty}', 0, 'comics/rev2/main/001.webp', 900, 1300, 'webp', 1000, '${SHA_A}'`))).rejects.toThrow();
    await expect(db.exec(insert(`'${C.empty}', 1, 'comics/rev2/main/001.webp', 900, 1300, 'webp', 1000, 'short'`))).rejects.toThrow();
    await expect(db.exec(insert(`'${C.img}', 1, 'comics/rev2/main/dup/001.webp', 900, 1300, 'webp', 1000, '${SHA_A}'`))).rejects.toThrow();
    await expect(db.exec(insert(`'${C.empty}', 1, 'comics/rev2/main/img/001.png', 900, 1300, 'png', 1000, '${SHA_A}'`))).rejects.toThrow();
  });

  it('comic_volumes: rejects non-positive numbers and duplicate (work_id, volume_number)', async () => {
    await expect(
      db.exec(`insert into public.comic_volumes (work_id, volume_number) values ('${W.main}', 0)`),
    ).rejects.toThrow();
    await expect(
      db.exec(`insert into public.comic_volumes (work_id, volume_number) values ('${W.main}', -1)`),
    ).rejects.toThrow();
    await expect(
      db.exec(`insert into public.comic_volumes (work_id, volume_number) values ('${W.main}', 2)`),
    ).rejects.toThrow();
  });

  it('texts live in comic_chapter_texts, never in comic_chapter_pages (separate model)', async () => {
    const textWorks = await rows(`select distinct c.work_id::text as id from public.comic_chapter_texts t
      join public.comic_chapters c on c.id = t.chapter_id`);
    expect(textWorks.map((r) => r.id)).toContain(W.novel);
    const pageChapters = await rows('select distinct chapter_id::text as id from public.comic_chapter_pages');
    expect(pageChapters.map((r) => r.id).sort()).toEqual([C.both, C.img].sort());
    const novelPages = await rows(`select 1 from public.comic_chapter_pages p
      join public.comic_chapters c on c.id = p.chapter_id where c.work_id = '${W.novel}'`);
    expect(novelPages).toEqual([]);
  });

  it('comic-pages Storage bucket exists, is private and allows image mime types only', async () => {
    const bucket = (await rows("select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'comic-pages'"))[0];
    expect(bucket).toMatchObject({ id: 'comic-pages', public: false, file_size_limit: 20971520 });
    expect(bucket.allowed_mime_types).toEqual(['image/webp', 'image/avif', 'image/jpeg', 'image/png']);
  });
});

describe('DIAGSEED', () => {
  it('dump', async () => {
    const fs = await import('node:fs');
    const rights = await rows("select work_id::text, reading_source_id::text as src, permission, status, valid_from::text, valid_until::text, territories::text as terr, chapters_all, language, import_id::text as imp, reviewed_by, reviewed_at is not null as has_rev_at, evidence_ref from public.comic_rights where work_id = '" + W.main + "' order by permission, src nulls first");
    const src = await rows("select id::text, source_name, reading_mode, language, is_active, terms_review_status, terms_url, terms_checked_at is not null as chk, terms_reviewed_by from public.comic_reading_sources where work_id = '" + W.main + "' order by id");
    const ch = await rows("select id::text, reading_source_id::text as src, availability, language, published_at::text as pub, current_date::text as today, chapter_kind, page_count from public.comic_chapters where work_id = '" + W.main + "' order by id");
    const pg = await rows("select chapter_id::text, count(*)::int as n from public.comic_chapter_pages group by 1");
    const tx = await rows("select chapter_id::text, language, char_length(btrim(content)) as len from public.comic_chapter_texts");
    const w = await rows("select publication_status, published_at::text as pub, title_ru_status, is_adult, content_rating_status, metadata_review_status, current_timestamp::text as now from public.comic_works where id = '" + W.main + "'");
    const hv = await rows('select count(*)::int as n from public.comic_public_hosted_chapters');
    const mv = await rows('select count(*)::int as n from public.comic_public_works');
    fs.writeFileSync('C:/Users/artem/AppData/Local/Temp/opencode/diag2.json', JSON.stringify({ rights, src, ch, pg, tx, w, hv, mv }, null, 1));
  });
});

describe('GB-16 views: comic_public_hosted_chapters', () => {
  it('returns exactly the hosted chapters of public works with valid hosting rights', async () => {
    expect(await visibleIds('comic_public_hosted_chapters')).toEqual([...HOSTED_PUBLIC_CHAPTERS].sort());
  });

  it.each(HOSTED_HIDDEN_CHAPTERS)('excludes every $label negative', async ({ ids }) => {
    const visible = new Set(await visibleIds('comic_public_hosted_chapters'));
    for (const id of ids) expect(visible.has(id), id).toBe(false);
  });

  it('never exposes licensed_hosted chapters through the external comic_public_chapters view', async () => {
    const external = await visibleIds('comic_public_chapters');
    expect(external).toEqual([]);
  });

  it('derives content_type, page_count and word_count; reading_url is always null', async () => {
    const chapters = await rows(`select id, work_id, reading_mode, reading_url, content_type,
        page_count, word_count, reading_source_id, volume_number, published_at
      from public.comic_public_hosted_chapters order by id`);
    const byId = Object.fromEntries(chapters.map((row) => [row.id, row]));
    expect(byId[C.img]).toMatchObject({
      work_id: W.main,
      reading_mode: 'licensed_hosted',
      reading_url: null,
      content_type: 'images',
      page_count: 3,
      word_count: 0,
      reading_source_id: S.img,
    });
    expect(byId[C.text]).toMatchObject({
      work_id: W.main,
      reading_mode: 'licensed_hosted',
      reading_url: null,
      content_type: 'text',
      page_count: 0,
      word_count: 7,
      reading_source_id: S.text,
    });
    /* Both pages and text: images win, page_count is real, word_count still reported. */
    expect(byId[C.both]).toMatchObject({ content_type: 'images', page_count: 1, word_count: 2 });
    expect(byId[C.undated]).toBeUndefined();
    expect(byId[C.novelText]).toMatchObject({
      work_id: W.novel,
      reading_mode: 'licensed_hosted',
      content_type: 'text',
      page_count: 0,
      word_count: 7,
    });
  });

  it('does not expose storage_path or internal columns', async () => {
    const columns = (
      await rows("select column_name from information_schema.columns where table_schema = 'public' and table_name = 'comic_public_hosted_chapters'")
    ).map((r) => r.column_name);
    expect(columns).not.toContain('storage_path');
    expect(columns).not.toContain('terms_url');
  });
});

describe('GB-16 views: comic_public_chapter_pages, comic_public_chapter_texts, comic_public_volumes', () => {
  it('pages: only pages of hosted-visible image chapters; storage_path is absent from the view', async () => {
    expect(await visibleIds('comic_public_chapter_pages')).toEqual([...PUBLIC_PAGES].sort());
    const columns = (
      await rows("select column_name from information_schema.columns where table_schema = 'public' and table_name = 'comic_public_chapter_pages'")
    ).map((r) => r.column_name);
    expect(columns).not.toContain('storage_path');
    expect(columns).toEqual(
      expect.arrayContaining(['id', 'chapter_id', 'work_id', 'page_number', 'width', 'height', 'format', 'byte_size', 'checksum_sha256']),
    );
    const ordered = await rows(`select id, page_number from public.comic_public_chapter_pages
      where chapter_id = '${C.img}' order by page_number asc`);
    expect(ordered).toEqual([
      { id: P.cImg1, page_number: 1 },
      { id: P.cImg2, page_number: 2 },
      { id: P.cImg3, page_number: 3 },
    ]);
  });

  it('texts: only RU text of hosted-visible chapters; word_count and char_count computed', async () => {
    expect(await visibleIds('comic_public_chapter_texts', 'chapter_id')).toEqual([...PUBLIC_TEXT_CHAPTERS].sort());
    const texts = await rows('select chapter_id, work_id, language, format, content, char_count, word_count from public.comic_public_chapter_texts');
    const byId = Object.fromEntries(texts.map((row) => [row.chapter_id, row]));
    expect(byId[C.text]).toMatchObject({
      work_id: W.main,
      language: 'ru',
      format: 'markdown',
      content: TEXT_MD,
      char_count: TEXT_MD.length,
      word_count: 7,
    });
    expect(byId[C.novelText]).toMatchObject({ work_id: W.novel, language: 'ru', format: 'markdown', word_count: 7 });
    /* No text row for hidden/negative chapters leaks through. */
    for (const id of [C.chapterEn, C.futureChapter, C.hiddenChapter, C.noRight, C.empty]) {
      expect(byId[id], id).toBeUndefined();
    }
  });

  it('volumes: only volumes of public works, ordered by number', async () => {
    const volumes = await rows('select id, work_id, volume_number::float8 as volume_number, title_ru, description_ru from public.comic_public_volumes order by work_id, volume_number');
    expect(volumes.map((v) => [v.work_id, v.volume_number, v.title_ru])).toEqual([
      [W.main, 1, 'Том 1'],
      [W.main, 1.5, null],
      [W.main, 2, 'Том 2'],
      [W.novel, 1, 'Том 1 (новелла)'],
      [W.novel, 2, 'Том 2 (новелла)'],
    ]);
    const negativeVols = await rows(`select 1 from public.comic_public_volumes where work_id in (${NEGATIVE_WORKS.map((id) => `'${id}'`).join(', ')})`);
    expect(negativeVols).toEqual([]);
  });
});

describe('GB-16 views: roles and fail-closed boundary', () => {
  async function snapshotAs(role: string): Promise<string> {
    return inRole(role, async () => {
      const snapshot: Record<string, unknown> = {};
      for (const view of ['comic_public_hosted_chapters', 'comic_public_chapter_pages', 'comic_public_chapter_texts', 'comic_public_volumes']) {
        const res = await rows(`select coalesce(json_agg(t order by t::text), '[]'::json) as rows from (select * from public.${view}) t`);
        snapshot[view] = res[0].rows;
      }
      return JSON.stringify(snapshot);
    });
  }

  it('anon and authenticated read the same rows as the owner (views run with owner rights by design)', async () => {
    const owner = await (async () => {
      const snapshot: Record<string, unknown> = {};
      for (const view of ['comic_public_hosted_chapters', 'comic_public_chapter_pages', 'comic_public_chapter_texts', 'comic_public_volumes']) {
        const res = await rows(`select coalesce(json_agg(t order by t::text), '[]'::json) as rows from (select * from public.${view}) t`);
        snapshot[view] = res[0].rows;
      }
      return JSON.stringify(snapshot);
    })();
    expect(await snapshotAs('anon')).toBe(owner);
    expect(await snapshotAs('authenticated')).toBe(owner);
    expect(JSON.parse(owner).comic_public_chapter_texts.length).toBe(PUBLIC_TEXT_CHAPTERS.length);
  });

  it.each(['anon', 'authenticated'])('%s cannot read or write the new base tables directly', async (role) => {
    for (const table of ['comic_chapter_pages', 'comic_chapter_texts', 'comic_volumes']) {
      await inRole(role, async () => {
        await expect(rows(`select * from public.${table} limit 1`)).rejects.toThrow();
        await expect(
          rows(`insert into public.${table} (chapter_id) values ('${C.empty}')`),
        ).rejects.toThrow();
      });
    }
  });

  it('anon cannot modify the new views (SELECT only)', async () => {
    await inRole('anon', async () => {
      await expect(rows("delete from public.comic_public_volumes where title_ru = 'Том 1'")).rejects.toThrow();
      await expect(rows("update public.comic_public_chapter_texts set content = 'hacked'")).rejects.toThrow();
      await expect(
        rows(`insert into public.comic_public_chapter_pages (chapter_id, page_number) values ('${C.empty}', 99)`),
      ).rejects.toThrow();
    });
  });

  it('service_role keeps full access to the new base tables and views', async () => {
    const canSelect = async (table: string) =>
      hasPrivilege('service_role', table, 'SELECT');
    for (const table of ['comic_chapter_pages', 'comic_chapter_texts', 'comic_volumes']) {
      expect(await canSelect(table), table).toBe(true);
    }
    const count = await inRole('service_role', async () => (await rows('select count(*)::int as n from public.comic_chapter_pages'))[0].n);
    expect(count).toBe(4);
  });

  it('PUBLIC has no privileges on the new base tables or views', async () => {
    for (const relation of [
      'comic_chapter_pages',
      'comic_chapter_texts',
      'comic_volumes',
      'comic_public_hosted_chapters',
      'comic_public_chapter_pages',
      'comic_public_chapter_texts',
      'comic_public_volumes',
    ]) {
      expect(await hasPrivilege('public', relation, 'SELECT'), relation).toBe(false);
    }
  });
});

async function hasPrivilege(role: string, relation: string, privilege: string): Promise<boolean> {
  const res = await rows(`select has_table_privilege('${role}', ${"'public." + relation + "'"}, '${privilege}') as ok`);
  return res[0].ok === true;
}
