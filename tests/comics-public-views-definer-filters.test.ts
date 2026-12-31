/**
 * Stage 3: content-filter proof for the nine owner-rights public Comics views.
 *
 * Level of evidence: real PostgreSQL (PGlite) with the full migration chain,
 * real anon/authenticated roles and seeded rows. This is NOT PostgREST: the
 * HTTP read path is covered by scripts/comics-public-views-canary.mjs after
 * the repair migration is applied to staging.
 *
 * Every test below seeds negatives that isolate one gate, so a passing
 * positive cannot hide a missing filter:
 *   * works      — publication status/time, verified Russian title, non-adult
 *                  rating, approved metadata review and a currently valid
 *                  approved metadata right; cover_url needs its own valid right;
 *   * chapters   — public/RU chapter, page count, non-future date, active RU
 *                  source with approved terms, external_link/chapter_link or
 *                  permitted_embed/embed right in their valid window;
 *   * aliases    — public verified RU alternative/official/transliteration
 *                  aliases of public works only (search_alias stays catalog-only);
 *   * credits    — public verified safe-role credits of public verified people
 *                  with a Russian display name;
 *   * relations  — verified public relations where both endpoints are public;
 *   * adaptations— public verified confirmed links with an explicit direction
 *                  to a non-hidden anime title (no inferred/unknown/recorded);
 *   * catalog    — role and source_anime_count use the same confirmed predicate;
 *   * facets     — kind/genre counts are computed over comic_public_works only.
 *
 * Finally, all nine views are snapshotted as postgres, anon and authenticated
 * and must be identical while the base tables stay closed to client roles.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRole, createHarness } from '../scripts/lib/pglite-harness.mjs';

const PUBLIC_VIEWS = [
  'comic_public_works',
  'comic_public_chapters',
  'comic_public_catalog',
  'comic_public_adaptations',
  'comic_public_kind_counts',
  'comic_public_genre_counts',
  'comic_public_aliases',
  'comic_public_credits',
  'comic_public_relations',
] as const;

const W = {
  main: 'e1000000-0000-4000-8000-000000000001',
  second: 'e1000000-0000-4000-8000-000000000002',
  coverExpired: 'e1000000-0000-4000-8000-000000000003',
  draft: 'e1000000-0000-4000-8000-000000000004',
  pendingVerification: 'e1000000-0000-4000-8000-000000000005',
  rejectedPub: 'e1000000-0000-4000-8000-000000000006',
  expiredPub: 'e1000000-0000-4000-8000-000000000007',
  approvedNoPublished: 'e1000000-0000-4000-8000-000000000008',
  approvedFuture: 'e1000000-0000-4000-8000-000000000009',
  titleNull: 'e1000000-0000-4000-8000-000000000010',
  titleUnverified: 'e1000000-0000-4000-8000-000000000011',
  titleCandidate: 'e1000000-0000-4000-8000-000000000012',
  titleNameMismatch: 'e1000000-0000-4000-8000-000000000013',
  titleNoRu: 'e1000000-0000-4000-8000-000000000014',
  titleRejected: 'e1000000-0000-4000-8000-000000000015',
  adult: 'e1000000-0000-4000-8000-000000000016',
  ratingUnknown: 'e1000000-0000-4000-8000-000000000017',
  metaPending: 'e1000000-0000-4000-8000-000000000018',
  metaNeedsReview: 'e1000000-0000-4000-8000-000000000019',
  metaRejected: 'e1000000-0000-4000-8000-000000000020',
  metaIncomplete: 'e1000000-0000-4000-8000-000000000021',
  metaRightAbsent: 'e1000000-0000-4000-8000-000000000022',
  metaRightPending: 'e1000000-0000-4000-8000-000000000023',
  metaRightRejected: 'e1000000-0000-4000-8000-000000000024',
  metaRightFuture: 'e1000000-0000-4000-8000-000000000025',
  metaRightExpired: 'e1000000-0000-4000-8000-000000000026',
} as const;

const PUBLIC_WORKS = [W.main, W.second, W.coverExpired] as const;

const C = {
  external: 'e3000000-0000-4000-8000-000000000001',
  embed: 'e3000000-0000-4000-8000-000000000002',
  undated: 'e3000000-0000-4000-8000-000000000003',
  availabilityHidden: 'e3000000-0000-4000-8000-000000000004',
  chapterLanguageEn: 'e3000000-0000-4000-8000-000000000005',
  zeroPages: 'e3000000-0000-4000-8000-000000000006',
  publishedFuture: 'e3000000-0000-4000-8000-000000000007',
  externalNoSourceUrl: 'e3000000-0000-4000-8000-000000000008',
  embedNoEmbedUrl: 'e3000000-0000-4000-8000-000000000009',
  sourceInactive: 'e3000000-0000-4000-8000-000000000010',
  sourceLanguageEn: 'e3000000-0000-4000-8000-000000000011',
  termsPending: 'e3000000-0000-4000-8000-000000000012',
  licensedHosted: 'e3000000-0000-4000-8000-000000000013',
  wrongRightType: 'e3000000-0000-4000-8000-000000000014',
  embedWithoutRight: 'e3000000-0000-4000-8000-000000000015',
  linkRightExpired: 'e3000000-0000-4000-8000-000000000016',
  linkRightFuture: 'e3000000-0000-4000-8000-000000000017',
  hiddenWorkChapter: 'e3000000-0000-4000-8000-000000000018',
} as const;

const PUBLIC_CHAPTERS = [C.external, C.embed, C.undated] as const;

const ANIME = {
  source: 9601,
  comicByAnime: 9602,
  extraPublic: 9603,
  hidden: 9604,
  recordedOrInferred: 9605,
} as const;

const PUBLIC_CREDIT_ROWS = [
  { work_id: W.main, name: 'Иван Источников', role: 'author', billing_order: 1 },
  { work_id: W.main, name: 'Пётр Редакторов', role: 'illustrator', billing_order: 2 },
];

let db: any;

beforeAll(async () => {
  db = await createHarness({ all: true });

  await db.exec(`
    insert into public.titles (id, slug, anilist_id, title_ru, title_en, hidden) values
      (9601, 'filter-anime-9601', 9601, 'Фильтр аниме 9601', 'Filter Anime 9601', false),
      (9602, 'filter-anime-9602', 9602, 'Фильтр аниме 9602', 'Filter Anime 9602', false),
      (9603, 'filter-anime-9603', 9603, 'Фильтр аниме 9603', 'Filter Anime 9603', false),
      (9604, 'filter-anime-9604', 9604, 'Скрытое аниме 9604', 'Hidden Anime 9604', true),
      (9605, 'filter-anime-9605', 9605, 'Фильтр аниме 9605', 'Filter Anime 9605', false);

    insert into public.comic_works (
      id, internal_key, slug, title_ru, title_ru_status, kind, publication_year, cover_url,
      genres, is_adult, publication_status, published_at, metadata_review_status,
      content_rating_status, content_rating_source, content_rating_checked_at
    ) values
      /* Three public works. cover_url is a projection gate: only main has a valid cover right. */
      ('${W.main}', 'comic:filter:main', 'filter-main', 'Фильтр: основное', 'source_verified',
       'manga', 2020, 'https://example.test/filters/cover-main.jpg',
       array['драма', 'фэнтези'], false, 'approved', now() - interval '2 days', 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.second}', 'comic:filter:second', 'filter-second', 'Фильтр: второе', 'editorially_verified',
       'manhwa', 2021, 'https://example.test/filters/cover-second.jpg',
       array['драма'], false, 'approved', now() - interval '3 days', 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.coverExpired}', 'comic:filter:cover-expired', 'filter-cover-expired',
       'Фильтр: истёкшая обложка', 'source_verified', 'manga', 2019,
       'https://example.test/filters/cover-expired.jpg', array['фэнтези'], false, 'approved',
       now() - interval '4 days', 'approved', 'verified_non_adult', 'manual', now()),

      /* Publication status / time gates (published_at must be null unless approved). */
      ('${W.draft}', 'comic:filter:draft', 'filter-draft', 'Фильтр: черновик', 'source_verified',
       'webtoon', 2022, null, array['драма', 'скрытый-жанр'], false, 'draft', null, 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.pendingVerification}', 'comic:filter:pending-verification',
       'filter-pending-verification', 'Фильтр: на проверке', 'source_verified', 'one_shot', 2022,
       null, array['скрытый-жанр'], false, 'pending_verification', null, 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.rejectedPub}', 'comic:filter:rejected-pub', 'filter-rejected-pub',
       'Фильтр: отклонено', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'rejected', null, 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.expiredPub}', 'comic:filter:expired-pub', 'filter-expired-pub',
       'Фильтр: истекло', 'source_verified', 'manhwa', 2022, null, array['фэнтези'], false,
       'expired', null, 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.approvedNoPublished}', 'comic:filter:approved-no-published',
       'filter-approved-no-published', 'Фильтр: без даты', 'source_verified', 'manga', 2022, null,
       array['драма'], false, 'approved', null, 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.approvedFuture}', 'comic:filter:approved-future', 'filter-approved-future',
       'Фильтр: будущая дата', 'source_verified', 'manga', 2022, null, array['фэнтези'], false,
       'approved', now() + interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),

      /* Russian title gates. */
      ('${W.titleNull}', 'comic:filter:title-null', 'filter-title-null', null, 'unverified',
       'manga', 2022, null, array['драма'], false, 'approved', now() - interval '1 day', 'approved',
       'verified_non_adult', 'manual', now()),
      ('${W.titleUnverified}', 'comic:filter:title-unverified', 'filter-title-unverified',
       'Фильтр: непроверенный', 'unverified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.titleCandidate}', 'comic:filter:title-candidate', 'filter-title-candidate',
       'Фильтр: кандидат', 'candidate', 'manga', 2022, null, array['драма'], false, 'approved',
       now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.titleNameMismatch}', 'comic:filter:title-mismatch', 'filter-title-mismatch',
       'Фильтр: несовпадение', 'name_mismatch', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.titleNoRu}', 'comic:filter:title-no-ru', 'filter-title-no-ru',
       'Фильтр: нет русского', 'no_ru_title', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.titleRejected}', 'comic:filter:title-rejected', 'filter-title-rejected',
       'Фильтр: отклонённый', 'rejected', 'manga', 2022, null, array['драма'], false, 'approved',
       now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),

      /* Adult / unverified content-rating gates. */
      ('${W.adult}', 'comic:filter:adult', 'filter-adult', 'Фильтр: взрослый', 'source_verified',
       'manga', 2022, null, array['драма'], true, 'approved', now() - interval '1 day', 'approved',
       'adult', 'manual', now()),
      ('${W.ratingUnknown}', 'comic:filter:rating-unknown', 'filter-rating-unknown',
       'Фильтр: рейтинг неизвестен', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'unknown', null, null),

      /* Metadata editorial review gates. */
      ('${W.metaPending}', 'comic:filter:meta-pending', 'filter-meta-pending',
       'Фильтр: метаданные pending', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'pending', 'verified_non_adult', 'manual', now()),
      ('${W.metaNeedsReview}', 'comic:filter:meta-needs-review', 'filter-meta-needs-review',
       'Фильтр: метаданные needs_review', 'source_verified', 'manga', 2022, null, array['драма'],
       false, 'approved', now() - interval '1 day', 'needs_review', 'verified_non_adult', 'manual', now()),
      ('${W.metaRejected}', 'comic:filter:meta-rejected', 'filter-meta-rejected',
       'Фильтр: метаданные rejected', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'rejected', 'verified_non_adult', 'manual', now()),
      ('${W.metaIncomplete}', 'comic:filter:meta-incomplete', 'filter-meta-incomplete',
       'Фильтр: метаданные incomplete', 'source_verified', 'manga', 2022, null, array['драма'],
       false, 'approved', now() - interval '1 day', 'incomplete', 'verified_non_adult', 'manual', now()),

      /* Metadata-right gates: all other fields are public-valid. */
      ('${W.metaRightAbsent}', 'comic:filter:meta-absent', 'filter-meta-absent',
       'Фильтр: нет права', 'source_verified', 'manga', 2022, null, array['драма'], false, 'approved',
       now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.metaRightPending}', 'comic:filter:meta-right-pending', 'filter-meta-right-pending',
       'Фильтр: право pending', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.metaRightRejected}', 'comic:filter:meta-right-rejected', 'filter-meta-right-rejected',
       'Фильтр: право rejected', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.metaRightFuture}', 'comic:filter:meta-right-future', 'filter-meta-right-future',
       'Фильтр: право из будущего', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now()),
      ('${W.metaRightExpired}', 'comic:filter:meta-right-expired', 'filter-meta-right-expired',
       'Фильтр: право истекло', 'source_verified', 'manga', 2022, null, array['драма'], false,
       'approved', now() - interval '1 day', 'approved', 'verified_non_adult', 'manual', now());

    /* Approved metadata right for every work except the five metadata-right negatives. */
    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at)
    select w.id, null, 'metadata', 'approved', current_date - 30, null,
      'https://example.test/filters/rights/metadata/' || w.slug, 'filter-reviewer', now()
    from public.comic_works w
    where w.internal_key like 'comic:filter:%'
      and w.id not in (
        '${W.metaRightAbsent}', '${W.metaRightPending}', '${W.metaRightRejected}',
        '${W.metaRightFuture}', '${W.metaRightExpired}'
      );

    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at) values
      ('${W.metaRightPending}', null, 'metadata', 'pending_review', current_date - 30, null,
       null, null, null),
      ('${W.metaRightRejected}', null, 'metadata', 'rejected', current_date - 30, null,
       'https://example.test/filters/rights/metadata-rejected', 'filter-reviewer', now()),
      ('${W.metaRightFuture}', null, 'metadata', 'approved', current_date + 5, null,
       'https://example.test/filters/rights/metadata-future', 'filter-reviewer', now()),
      ('${W.metaRightExpired}', null, 'metadata', 'approved', current_date - 30, current_date - 1,
       'https://example.test/filters/rights/metadata-expired', 'filter-reviewer', now());

    /* Cover rights: main is valid, coverExpired is expired, second has none. */
    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at) values
      ('${W.main}', null, 'cover', 'approved', current_date - 30, null,
       'https://example.test/filters/rights/cover-main', 'filter-reviewer', now()),
      ('${W.coverExpired}', null, 'cover', 'approved', current_date - 30, current_date - 1,
       'https://example.test/filters/rights/cover-expired', 'filter-reviewer', now());

    /* Aliases: positives and one-gate negatives on main, plus a hidden-work alias. */
    insert into public.comic_aliases (work_id, alias, alias_type, language, is_public,
      source_name, verification_status) values
      ('${W.main}', 'Альтернативное имя', 'alternative_title', 'ru', true, 'filter_test', 'source_verified'),
      ('${W.main}', 'Официальное имя', 'official_russian', 'ru', true, 'filter_test', 'editorially_verified'),
      ('${W.main}', 'Translit Name', 'transliteration', 'ru', true, 'filter_test', 'source_verified'),
      ('${W.main}', 'поисковый алиас', 'search_alias', 'ru', true, 'filter_test', 'source_verified'),
      ('${W.main}', 'English Alt', 'alternative_title', 'en', true, 'filter_test', 'source_verified'),
      ('${W.main}', 'Скрытый по флагу', 'alternative_title', 'ru', false, 'filter_test', 'source_verified'),
      ('${W.main}', 'Оригинальное название', 'original_title', 'ru', true, 'filter_test', 'source_verified'),
      ('${W.main}', 'Родное название', 'native_title', 'ru', true, 'filter_test', 'source_verified'),
      ('${W.main}', 'Кандидат', 'alternative_title', 'ru', true, 'filter_test', 'candidate'),
      ('${W.main}', 'Отклонённый', 'alternative_title', 'ru', true, 'filter_test', 'rejected'),
      ('${W.main}', 'Конфликт', 'alternative_title', 'ru', true, 'filter_test', 'conflict'),
      ('${W.draft}', 'Алиас черновика', 'alternative_title', 'ru', true, 'filter_test', 'source_verified');

    /* People: every row satisfies the provenance CHECKs; only the gate under test differs. */
    insert into public.comic_people (id, canonical_name, display_name_ru, name_status, source_name,
      source_person_id, source_url, checked_at, verification_status, is_public, identity_status) values
      ('e6000000-0000-4000-8000-000000000001', 'Ivan Source', 'Иван Источников',
       'source_verified', 'filter_test', 'filter-person-1', 'https://example.test/filters/people/1',
       now(), 'source_verified', true, 'source_identified'),
      ('e6000000-0000-4000-8000-000000000002', 'Petr Manual', 'Пётр Редакторов',
       'editorially_verified', 'filter_test', null, 'https://example.test/filters/people/2',
       now(), 'editorially_verified', true, 'manually_verified'),
      ('e6000000-0000-4000-8000-000000000003', 'Hidden Person', 'Скрытый Человек',
       'source_verified', 'filter_test', 'filter-person-3', 'https://example.test/filters/people/3',
       now(), 'source_verified', false, 'source_identified'),
      ('e6000000-0000-4000-8000-000000000004', 'No Russian Name', null,
       'editorially_verified', 'filter_test', null, 'https://example.test/filters/people/4',
       now(), 'editorially_verified', true, 'manually_verified');

    insert into public.comic_credits (work_id, person_id, role, billing_order, source_name,
      verification_status, is_public) values
      ('${W.main}', 'e6000000-0000-4000-8000-000000000001', 'author', 1, 'filter_credit', 'source_verified', true),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000002', 'illustrator', 2, 'filter_credit', 'editorially_verified', true),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000001', 'writer', 3, 'filter_credit', 'source_verified', false),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000001', 'artist', 4, 'filter_credit', 'recorded', true),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000001', 'original_creator', 5, 'filter_credit', 'rejected', true),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000001', 'editor', 6, 'filter_credit', 'source_verified', true),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000001', 'other', 7, 'filter_credit', 'source_verified', true),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000003', 'writer', 8, 'filter_credit', 'source_verified', true),
      ('${W.main}', 'e6000000-0000-4000-8000-000000000004', 'writer', 9, 'filter_credit', 'source_verified', true),
      ('${W.draft}', 'e6000000-0000-4000-8000-000000000001', 'author', 1, 'filter_credit', 'source_verified', true);

    /* Relations: positives on public endpoints, one-gate negatives around them. */
    insert into public.comic_relations (from_work_id, to_work_id, relation_type, source_relation_type,
      source_name, source_url, verification_status, is_public) values
      ('${W.main}', '${W.second}', 'SEQUEL', 'SEQUEL', 'filter_rel',
       'https://example.test/filters/relations/sequel', 'source_verified', true),
      ('${W.main}', '${W.coverExpired}', 'ALTERNATIVE', 'ALTERNATIVE', 'filter_rel',
       'https://example.test/filters/relations/alternative', 'editorially_verified', true),
      ('${W.main}', '${W.draft}', 'SEQUEL', 'SEQUEL', 'filter_rel',
       'https://example.test/filters/relations/hidden-endpoint', 'source_verified', true),
      ('${W.draft}', '${W.coverExpired}', 'SEQUEL', 'SEQUEL', 'filter_rel',
       'https://example.test/filters/relations/hidden-source', 'source_verified', true),
      ('${W.second}', '${W.coverExpired}', 'SEQUEL', 'SEQUEL', 'filter_rel',
       'https://example.test/filters/relations/private', 'source_verified', false),
      ('${W.coverExpired}', '${W.second}', 'SEQUEL', 'SEQUEL', 'filter_rel',
       'https://example.test/filters/relations/recorded', 'recorded', true),
      ('${W.coverExpired}', '${W.main}', 'SEQUEL', 'SEQUEL', 'filter_rel',
       'https://example.test/filters/relations/rejected', 'rejected', true);

    /* Adaptations: two visible rows; every excluded shape is present on a public work. */
    insert into public.comic_adaptations (id, anime_id, comic_work_id, raw_relation_type,
      normalized_relation_type, direction, confidence_level, basis, is_primary, source_name,
      source_url, verification_status, is_public) values
      ('e4000000-0000-4000-8000-000000000001', ${ANIME.source}, '${W.main}', 'ADAPTATION',
       'ADAPTATION', 'comic_is_source', 'confirmed', 'anilist-relation', true, 'anilist',
       'https://example.test/filters/adaptations/1', 'source_verified', true),
      ('e4000000-0000-4000-8000-000000000002', ${ANIME.comicByAnime}, '${W.second}', 'ADAPTATION',
       'ADAPTATION', 'anime_is_source', 'confirmed', 'anilist-relation', true, 'anilist',
       'https://example.test/filters/adaptations/2', 'source_verified', true),
      ('e4000000-0000-4000-8000-000000000003', ${ANIME.extraPublic}, '${W.second}', 'ADAPTATION',
       'ADAPTATION', 'comic_is_source', 'inferred', 'anilist-relation', false, 'anilist',
       'https://example.test/filters/adaptations/3', 'source_verified', true),
      ('e4000000-0000-4000-8000-000000000004', ${ANIME.extraPublic}, '${W.coverExpired}', 'ADAPTATION',
       'ADAPTATION', 'unknown', 'unknown', 'unknown', false, 'anilist',
       'https://example.test/filters/adaptations/4', 'source_verified', true),
      ('e4000000-0000-4000-8000-000000000005', ${ANIME.recordedOrInferred}, '${W.main}', 'ADAPTATION',
       'ADAPTATION', 'unknown', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://example.test/filters/adaptations/5', 'source_verified', true),
      ('e4000000-0000-4000-8000-000000000006', ${ANIME.recordedOrInferred}, '${W.second}', 'ADAPTATION',
       'ADAPTATION', 'comic_is_source', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://example.test/filters/adaptations/6', 'source_verified', false),
      ('e4000000-0000-4000-8000-000000000007', ${ANIME.comicByAnime}, '${W.main}', 'ADAPTATION',
       'ADAPTATION', 'comic_is_source', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://example.test/filters/adaptations/7', 'recorded', true),
      ('e4000000-0000-4000-8000-000000000008', ${ANIME.source}, '${W.second}', 'ADAPTATION',
       'ADAPTATION', 'comic_is_source', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://example.test/filters/adaptations/8', 'rejected', true),
      ('e4000000-0000-4000-8000-000000000009', ${ANIME.hidden}, '${W.coverExpired}', 'ADAPTATION',
       'ADAPTATION', 'comic_is_source', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://example.test/filters/adaptations/9', 'source_verified', true),
      ('e4000000-0000-4000-8000-000000000010', ${ANIME.source}, '${W.draft}', 'ADAPTATION',
       'ADAPTATION', 'comic_is_source', 'confirmed', 'anilist-relation', false, 'anilist',
       'https://example.test/filters/adaptations/10', 'source_verified', true);
  `);

  await db.exec(`
    /* Three public external_link chapters and fifteen one-gate negatives on main. */
    insert into public.comic_reading_sources (id, work_id, source_name, reading_mode, language,
      source_url, attribution_text, terms_url, terms_review_status, terms_checked_at,
      terms_reviewed_by, is_active) values
      ('e2000000-0000-4000-8000-000000000001', '${W.main}', 'Filter External 1', 'external_link', 'ru',
       'https://example.test/filters/read/landing-1', 'Источник: Filter External 1',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000002', '${W.main}', 'Filter Embed 2', 'permitted_embed', 'ru',
       'https://example.test/filters/read/landing-2', 'Источник: Filter Embed 2',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000003', '${W.main}', 'Filter External 3', 'external_link', 'ru',
       'https://example.test/filters/read/landing-3', 'Источник: Filter External 3',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000004', '${W.main}', 'Filter Hidden Availability', 'external_link', 'ru',
       'https://example.test/filters/read/landing-4', 'Источник: Filter Hidden Availability',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000005', '${W.main}', 'Filter Chapter EN', 'external_link', 'ru',
       'https://example.test/filters/read/landing-5', 'Источник: Filter Chapter EN',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000006', '${W.main}', 'Filter Zero Pages', 'external_link', 'ru',
       'https://example.test/filters/read/landing-6', 'Источник: Filter Zero Pages',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000007', '${W.main}', 'Filter Future Chapter', 'external_link', 'ru',
       'https://example.test/filters/read/landing-7', 'Источник: Filter Future Chapter',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000008', '${W.main}', 'Filter No Source URL', 'external_link', 'ru',
       'https://example.test/filters/read/landing-8', 'Источник: Filter No Source URL',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000009', '${W.main}', 'Filter No Embed URL', 'permitted_embed', 'ru',
       'https://example.test/filters/read/landing-9', 'Источник: Filter No Embed URL',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000010', '${W.main}', 'Filter Inactive Source', 'external_link', 'ru',
       'https://example.test/filters/read/landing-10', 'Источник: Filter Inactive Source',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', false),
      ('e2000000-0000-4000-8000-000000000011', '${W.main}', 'Filter Source EN', 'external_link', 'en',
       'https://example.test/filters/read/landing-11', 'Источник: Filter Source EN',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000012', '${W.main}', 'Filter Terms Pending', 'external_link', 'ru',
       'https://example.test/filters/read/landing-12', 'Источник: Filter Terms Pending',
       'https://example.test/filters/terms', 'pending_review', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000013', '${W.main}', 'Filter Licensed Hosted', 'licensed_hosted', 'ru',
       'https://example.test/filters/read/landing-13', 'Источник: Filter Licensed Hosted',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000014', '${W.main}', 'Filter Wrong Right Type', 'external_link', 'ru',
       'https://example.test/filters/read/landing-14', 'Источник: Filter Wrong Right Type',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000015', '${W.main}', 'Filter Missing Embed Right', 'permitted_embed', 'ru',
       'https://example.test/filters/read/landing-15', 'Источник: Filter Missing Embed Right',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000016', '${W.main}', 'Filter Link Right Expired', 'external_link', 'ru',
       'https://example.test/filters/read/landing-16', 'Источник: Filter Link Right Expired',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000017', '${W.main}', 'Filter Link Right Future', 'external_link', 'ru',
       'https://example.test/filters/read/landing-17', 'Источник: Filter Link Right Future',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true),
      ('e2000000-0000-4000-8000-000000000018', '${W.draft}', 'Filter Draft Work Source', 'external_link', 'ru',
       'https://example.test/filters/read/landing-18', 'Источник: Filter Draft Work Source',
       'https://example.test/filters/terms', 'approved', now(), 'filter-reviewer', true);

    insert into public.comic_chapters (id, work_id, reading_source_id, chapter_number,
      chapter_number_text, chapter_kind, language, page_count, published_at, date_precision,
      availability, source_url, embed_url) values
      ('${C.external}', '${W.main}', 'e2000000-0000-4000-8000-000000000001', 1, '1', 'regular',
       'ru', 20, current_date - 5, 'day', 'public', 'https://example.test/filters/read/ext-1', null),
      ('${C.embed}', '${W.main}', 'e2000000-0000-4000-8000-000000000002', 2, '2', 'regular',
       'ru', 24, current_date - 4, 'day', 'public', 'https://example.test/filters/read/landing-2',
       'https://example.test/filters/embed/2'),
      ('${C.undated}', '${W.main}', 'e2000000-0000-4000-8000-000000000003', 3, '3', 'regular',
       'ru', 18, null, 'unknown', 'public', 'https://example.test/filters/read/ext-3', null),
      ('${C.availabilityHidden}', '${W.main}', 'e2000000-0000-4000-8000-000000000004', 4, '4', 'regular',
       'ru', 20, current_date - 3, 'day', 'hidden', 'https://example.test/filters/read/ext-4', null),
      ('${C.chapterLanguageEn}', '${W.main}', 'e2000000-0000-4000-8000-000000000005', 5, '5', 'regular',
       'en', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-5', null),
      ('${C.zeroPages}', '${W.main}', 'e2000000-0000-4000-8000-000000000006', 6, '6', 'regular',
       'ru', 0, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-6', null),
      ('${C.publishedFuture}', '${W.main}', 'e2000000-0000-4000-8000-000000000007', 7, '7', 'regular',
       'ru', 20, current_date + 1, 'day', 'public', 'https://example.test/filters/read/ext-7', null),
      ('${C.externalNoSourceUrl}', '${W.main}', 'e2000000-0000-4000-8000-000000000008', 8, '8', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', null, null),
      ('${C.embedNoEmbedUrl}', '${W.main}', 'e2000000-0000-4000-8000-000000000009', 9, '9', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/landing-9', null),
      ('${C.sourceInactive}', '${W.main}', 'e2000000-0000-4000-8000-000000000010', 10, '10', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-10', null),
      ('${C.sourceLanguageEn}', '${W.main}', 'e2000000-0000-4000-8000-000000000011', 11, '11', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-11', null),
      ('${C.termsPending}', '${W.main}', 'e2000000-0000-4000-8000-000000000012', 12, '12', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-12', null),
      ('${C.licensedHosted}', '${W.main}', 'e2000000-0000-4000-8000-000000000013', 13, '13', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-13',
       'https://example.test/filters/embed/13'),
      ('${C.wrongRightType}', '${W.main}', 'e2000000-0000-4000-8000-000000000014', 14, '14', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-14', null),
      ('${C.embedWithoutRight}', '${W.main}', 'e2000000-0000-4000-8000-000000000015', 15, '15', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/landing-15',
       'https://example.test/filters/embed/15'),
      ('${C.linkRightExpired}', '${W.main}', 'e2000000-0000-4000-8000-000000000016', 16, '16', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-16', null),
      ('${C.linkRightFuture}', '${W.main}', 'e2000000-0000-4000-8000-000000000017', 17, '17', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-17', null),
      ('${C.hiddenWorkChapter}', '${W.draft}', 'e2000000-0000-4000-8000-000000000018', 1, '1', 'regular',
       'ru', 20, current_date - 3, 'day', 'public', 'https://example.test/filters/read/ext-18', null);

    insert into public.comic_rights (work_id, reading_source_id, permission, status,
      valid_from, valid_until, evidence_ref, reviewed_by, reviewed_at) values
      ('${W.main}', 'e2000000-0000-4000-8000-000000000001', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-1', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000002', 'embed', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-2', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000003', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-3', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000004', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-4', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000005', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-5', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000006', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-6', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000007', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-7', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000008', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-8', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000009', 'embed', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-9', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000010', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-10', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000011', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-11', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000012', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-12', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000013', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-13-link', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000013', 'embed', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-13-embed', 'filter-reviewer', now()),
      /* Wrong right type: external_link chapter has only an approved embed right. */
      ('${W.main}', 'e2000000-0000-4000-8000-000000000014', 'embed', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-14', 'filter-reviewer', now()),
      /* Missing embed right: permitted_embed chapter has only an approved chapter_link right. */
      ('${W.main}', 'e2000000-0000-4000-8000-000000000015', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-15', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000016', 'chapter_link', 'approved',
       current_date - 30, current_date - 1, 'https://example.test/filters/rights/ch-16', 'filter-reviewer', now()),
      ('${W.main}', 'e2000000-0000-4000-8000-000000000017', 'chapter_link', 'approved',
       current_date + 5, null, 'https://example.test/filters/rights/ch-17', 'filter-reviewer', now()),
      ('${W.draft}', 'e2000000-0000-4000-8000-000000000018', 'chapter_link', 'approved',
       current_date - 30, null, 'https://example.test/filters/rights/ch-18', 'filter-reviewer', now());

    /* Canonical right predicate (20261230000002): approved rights need explicit validity
       and territory coverage; NULL valid_until is fail-closed. */
    update public.comic_rights r
       set valid_until = coalesce(r.valid_until, current_date + 365),
           territories = coalesce(r.territories, array['RU', 'WORLDWIDE']),
           chapters_all = true
     where r.status = 'approved'
       and r.work_id in (select id from public.comic_works where internal_key like 'comic:filter:%');
  `);
}, 180_000);

afterAll(async () => {
  if (db) await db.close();
});

async function rows(sql: string, params: unknown[] = []): Promise<any[]> {
  return (await db.query(sql, params)).rows;
}

async function visibleWorkIds(): Promise<string[]> {
  return (await rows('select id from public.comic_public_works order by id')).map((row) => row.id);
}

async function visibleChapterIds(): Promise<string[]> {
  return (await rows('select id from public.comic_public_chapters order by id')).map((row) => row.id);
}

async function snapshotAllViewsAs(role: string | null): Promise<string> {
  const run = async () => {
    const snapshot: Record<string, unknown> = {};
    for (const view of PUBLIC_VIEWS) {
      const result = await rows(
        `select coalesce(json_agg(t order by t::text), '[]'::json) as rows
           from (select * from public.${view}) t`,
      );
      snapshot[view] = result[0].rows;
    }
    return JSON.stringify(snapshot);
  };
  return role === null ? run() : asRole(db, role, run);
}

const HIDDEN_WORK_GROUPS: Array<{ label: string; ids: string[] }> = [
  { label: 'publication status/time', ids: [W.draft, W.pendingVerification, W.rejectedPub, W.expiredPub, W.approvedNoPublished, W.approvedFuture] },
  { label: 'Russian title verification', ids: [W.titleNull, W.titleUnverified, W.titleCandidate, W.titleNameMismatch, W.titleNoRu, W.titleRejected] },
  { label: 'content rating', ids: [W.adult, W.ratingUnknown] },
  { label: 'metadata review status', ids: [W.metaPending, W.metaNeedsReview, W.metaRejected, W.metaIncomplete] },
  { label: 'metadata right', ids: [W.metaRightAbsent, W.metaRightPending, W.metaRightRejected, W.metaRightFuture, W.metaRightExpired] },
];

const HIDDEN_CHAPTER_GROUPS: Array<{ label: string; ids: string[] }> = [
  { label: 'chapter availability/language/pages/date/urls', ids: [C.availabilityHidden, C.chapterLanguageEn, C.zeroPages, C.publishedFuture, C.externalNoSourceUrl, C.embedNoEmbedUrl] },
  { label: 'reading source gates', ids: [C.sourceInactive, C.sourceLanguageEn, C.termsPending, C.licensedHosted] },
  { label: 'chapter_link/embed rights and validity window', ids: [C.wrongRightType, C.embedWithoutRight, C.linkRightExpired, C.linkRightFuture] },
  { label: 'hidden work', ids: [C.hiddenWorkChapter] },
];

describe('comic_public_works: publication, title, adult, metadata review and metadata-right gates', () => {
  it('returns exactly the three public works, in SQL, not only in the UI', async () => {
    expect(await visibleWorkIds()).toEqual([...PUBLIC_WORKS].sort());
  });

  it.each(HIDDEN_WORK_GROUPS)('excludes every $label negative', async ({ ids }) => {
    const visible = new Set(await visibleWorkIds());
    for (const id of ids) expect(visible.has(id), id).toBe(false);
  });

  it('projects cover_url only when an approved cover right is currently valid', async () => {
    const works = await rows(
      `select id, slug, title_ru, kind, publication_year, cover_url
         from public.comic_public_works
        order by id`,
    );
    const byId = Object.fromEntries(works.map((row) => [row.id, row]));
    expect(byId[W.main]).toMatchObject({
      slug: 'filter-main',
      title_ru: 'Фильтр: основное',
      kind: 'manga',
      publication_year: 2020,
      cover_url: 'https://example.test/filters/cover-main.jpg',
    });
    expect(byId[W.second].cover_url).toBeNull();
    expect(byId[W.coverExpired].cover_url).toBeNull();
    expect(byId[W.second]).toMatchObject({ kind: 'manhwa', title_ru: 'Фильтр: второе' });
  });
});

describe('comic_public_chapters: chapter, source, terms and per-mode right gates', () => {
  it('returns exactly the three permitted chapter rows', async () => {
    expect(await visibleChapterIds()).toEqual([...PUBLIC_CHAPTERS].sort());
  });

  it.each(HIDDEN_CHAPTER_GROUPS)('excludes every $label negative', async ({ ids }) => {
    const visible = new Set(await visibleChapterIds());
    for (const id of ids) expect(visible.has(id), id).toBe(false);
  });

  it('derives reading_mode and reading_url from the source mode and right type', async () => {
    const chapters = await rows(
      `select id, work_id, reading_mode, reading_url, reading_source_id, published_at
         from public.comic_public_chapters
        order by id`,
    );
    expect(chapters).toEqual([
      expect.objectContaining({
        id: C.external,
        work_id: W.main,
        reading_mode: 'external_link',
        reading_url: 'https://example.test/filters/read/ext-1',
      }),
      expect.objectContaining({
        id: C.embed,
        work_id: W.main,
        reading_mode: 'permitted_embed',
        reading_url: 'https://example.test/filters/embed/2',
      }),
      expect.objectContaining({
        id: C.undated,
        work_id: W.main,
        reading_mode: 'external_link',
        reading_url: 'https://example.test/filters/read/ext-3',
        published_at: null,
      }),
    ]);
  });
});

describe('comic_public_aliases and catalog.search_aliases: verified public RU aliases only', () => {
  it('shows only the three verified public RU alias types', async () => {
    const aliases = await rows(
      `select work_id, alias, alias_type
         from public.comic_public_aliases
        order by alias_type, alias`,
    );
    expect(aliases).toEqual([
      { work_id: W.main, alias: 'Альтернативное имя', alias_type: 'alternative_title' },
      { work_id: W.main, alias: 'Официальное имя', alias_type: 'official_russian' },
      { work_id: W.main, alias: 'Translit Name', alias_type: 'transliteration' },
    ]);
  });

  it('keeps search_alias only in catalog.search_aliases and drops unverified, private, non-RU and other work aliases', async () => {
    const catalog = await rows(
      `select id, search_aliases from public.comic_public_catalog order by id`,
    );
    const byId = Object.fromEntries(catalog.map((row) => [row.id, row.search_aliases]));
    const expected = (
      await rows(
        `select string_agg(alias, ' ' order by alias) as search_aliases
           from unnest($1::text[]) as alias`,
        [['Альтернативное имя', 'Официальное имя', 'Translit Name', 'поисковый алиас']],
      )
    )[0].search_aliases;

    expect(byId[W.main]).toBe(expected);
    expect(byId[W.main].split(' ').length).toBeGreaterThanOrEqual(4);
    for (const forbidden of [
      'English Alt',
      'Скрытый по флагу',
      'Оригинальное название',
      'Родное название',
      'Кандидат',
      'Отклонённый',
      'Конфликт',
      'Алиас черновика',
    ]) {
      expect(byId[W.main], forbidden).not.toContain(forbidden);
    }
    expect(byId[W.second]).toBeNull();
    expect(byId[W.coverExpired]).toBeNull();
    expect(Object.keys(byId).sort()).toEqual([...PUBLIC_WORKS].sort());
  });
});

describe('comic_public_credits: public verified people, safe roles and Russian display name', () => {
  it('returns exactly the two permitted credit rows', async () => {
    const credits = await rows(
      `select work_id, name, role, billing_order
         from public.comic_public_credits
        order by billing_order`,
    );
    expect(credits).toEqual(PUBLIC_CREDIT_ROWS);
  });

  it('does not leak a credit of a hidden work, hidden person, unverified credit or unsafe role', async () => {
    const credits = await rows(`select work_id, name, role from public.comic_public_credits`);
    expect(credits.every((row) => row.work_id !== W.draft)).toBe(true);
    expect(credits.every((row) => row.name !== 'Скрытый Человек')).toBe(true);
    expect(credits.every((row) => row.role !== 'editor' && row.role !== 'other')).toBe(true);
    expect(credits.every((row) => row.role !== 'artist' && row.role !== 'original_creator')).toBe(true);
    expect(credits.every((row) => row.role !== 'writer')).toBe(true);
  });
});

describe('comic_public_relations: verified public relations with two public endpoints', () => {
  it('returns outgoing and incoming rows for exactly the two public/public relations', async () => {
    const relations = await rows(
      `select work_id, related_work_id, relation_type, direction, slug, title_ru, kind,
              publication_year, cover_url
         from public.comic_public_relations
        order by relation_type, direction desc`,
    );
    expect(relations).toEqual([
      {
        work_id: W.main,
        related_work_id: W.coverExpired,
        relation_type: 'ALTERNATIVE',
        direction: 'outgoing',
        slug: 'filter-cover-expired',
        title_ru: 'Фильтр: истёкшая обложка',
        kind: 'manga',
        publication_year: 2019,
        cover_url: null,
      },
      {
        work_id: W.coverExpired,
        related_work_id: W.main,
        relation_type: 'ALTERNATIVE',
        direction: 'incoming',
        slug: 'filter-main',
        title_ru: 'Фильтр: основное',
        kind: 'manga',
        publication_year: 2020,
        cover_url: 'https://example.test/filters/cover-main.jpg',
      },
      {
        work_id: W.main,
        related_work_id: W.second,
        relation_type: 'SEQUEL',
        direction: 'outgoing',
        slug: 'filter-second',
        title_ru: 'Фильтр: второе',
        kind: 'manhwa',
        publication_year: 2021,
        cover_url: null,
      },
      {
        work_id: W.second,
        related_work_id: W.main,
        relation_type: 'SEQUEL',
        direction: 'incoming',
        slug: 'filter-main',
        title_ru: 'Фильтр: основное',
        kind: 'manga',
        publication_year: 2020,
        cover_url: 'https://example.test/filters/cover-main.jpg',
      },
    ]);
  });

  it('drops private, unverified, rejected and hidden-endpoint relations', async () => {
    const relations = await rows(
      `select work_id, related_work_id, relation_type from public.comic_public_relations`,
    );
    expect(relations).toHaveLength(4);
    expect(relations.some((row) => row.work_id === W.draft || row.related_work_id === W.draft)).toBe(false);
    expect(
      relations.some((row) => row.work_id === W.coverExpired && row.related_work_id === W.second),
    ).toBe(false);
  });
});

describe('comic_public_adaptations and catalog: confirmed-direction-only contract', () => {
  it('comic_public_adaptations returns only public verified confirmed links with an explicit direction', async () => {
    const adaptations = await rows(
      `select anime_id, comic_work_id, direction, confidence_level, basis, is_primary
         from public.comic_public_adaptations
        order by comic_work_id`,
    );
    expect(adaptations).toEqual([
      expect.objectContaining({
        anime_id: ANIME.source,
        comic_work_id: W.main,
        direction: 'comic_is_source',
        confidence_level: 'confirmed',
        is_primary: true,
      }),
      expect.objectContaining({
        anime_id: ANIME.comicByAnime,
        comic_work_id: W.second,
        direction: 'anime_is_source',
        confidence_level: 'confirmed',
        is_primary: true,
      }),
    ]);
  });

  it.each([
    ['inferred confidence', ANIME.extraPublic, W.second],
    ['unknown confidence/direction', ANIME.extraPublic, W.coverExpired],
    ['confirmed with direction unknown', ANIME.recordedOrInferred, W.main],
    ['is_public=false', ANIME.recordedOrInferred, W.second],
    ['verification recorded', ANIME.comicByAnime, W.main],
    ['verification rejected', ANIME.source, W.second],
    ['hidden anime title', ANIME.hidden, W.coverExpired],
    ['hidden work', ANIME.source, W.draft],
  ])('comic_public_adaptations drops %s', async (_label, animeId, workId) => {
    const found = await rows(
      `select 1 from public.comic_public_adaptations
        where anime_id = $1 and comic_work_id = $2`,
      [animeId, workId],
    );
    expect(found).toHaveLength(0);
  });

  it('catalog computes role and source_anime_count from the same confirmed gate', async () => {
    const catalog = await rows(
      `select id, role, source_anime_count
         from public.comic_public_catalog
        order by id`,
    );
    expect(catalog).toEqual([
      { id: W.main, role: 'source', source_anime_count: 1 },
      { id: W.second, role: 'comic-by-anime', source_anime_count: 0 },
      { id: W.coverExpired, role: 'related', source_anime_count: 0 },
    ]);
  });
});

describe('comics facets: counts only over comic_public_works', () => {
  it('kind_counts and genre_counts equal the public works only', async () => {
    const kinds = await rows(
      `select kind, work_count from public.comic_public_kind_counts order by kind`,
    );
    const genres = await rows(
      `select genre, work_count from public.comic_public_genre_counts order by genre`,
    );

    expect(kinds).toEqual([
      { kind: 'manga', work_count: 2 },
      { kind: 'manhwa', work_count: 1 },
    ]);
    expect(genres).toEqual([
      { genre: 'драма', work_count: 2 },
      { genre: 'фэнтези', work_count: 2 },
    ]);
    expect(kinds.some((row) => row.kind === 'webtoon' || row.kind === 'one_shot')).toBe(false);
    expect(genres.some((row) => row.genre === 'скрытый-жанр')).toBe(false);

    const sums = await rows(
      `select (select coalesce(sum(work_count), 0)::int from public.comic_public_kind_counts) as kind_sum,
              (select count(*)::int from public.comic_public_works) as works,
              (select count(*)::int from public.comic_public_catalog) as catalog,
              (select coalesce(sum(work_count), 0)::int from public.comic_public_genre_counts) as genre_sum,
              (select coalesce(sum(cardinality(genres)), 0)::int from public.comic_public_works) as genre_memberships`,
    );
    expect(sums[0]).toEqual({ kind_sum: 3, works: 3, catalog: 3, genre_sum: 4, genre_memberships: 4 });
  });
});

describe('owner-rights read path: all nine views are identical for postgres, anon and authenticated', () => {
  it('returns the same full snapshot through owner rights while base tables stay closed', async () => {
    const asPostgres = await snapshotAllViewsAs(null);
    const asAnon = await snapshotAllViewsAs('anon');
    const asAuthenticated = await snapshotAllViewsAs('authenticated');

    expect(asAnon).toBe(asPostgres);
    expect(asAuthenticated).toBe(asPostgres);

    const parsed = JSON.parse(asAnon) as Record<string, any[]>;
    expect(Object.keys(parsed).sort()).toEqual([...PUBLIC_VIEWS].sort());
    expect(parsed.comic_public_works).toHaveLength(3);
    expect(parsed.comic_public_chapters).toHaveLength(3);
    expect(parsed.comic_public_catalog).toHaveLength(3);
    expect(parsed.comic_public_adaptations).toHaveLength(2);
    expect(parsed.comic_public_aliases).toHaveLength(3);
    expect(parsed.comic_public_credits).toHaveLength(2);
    expect(parsed.comic_public_relations).toHaveLength(4);

    for (const role of ['anon', 'authenticated']) {
      const denied = (await asRole(db, role, async () => {
        const result: Record<string, { code?: string; message: string } | null> = {};
        for (const table of [
          'comic_works',
          'comic_chapters',
          'comic_rights',
          'comic_reading_sources',
          'comic_aliases',
          'comic_credits',
          'comic_people',
          'comic_relations',
          'comic_adaptations',
          'comic_external_ids',
          'comic_sync_runs',
          'comic_review_queue',
        ]) {
          try {
            await db.query(`select 1 from public.${table} limit 1`);
            result[table] = null;
          } catch (error) {
            result[table] = error as { code?: string; message: string };
          }
        }
        return result;
      })) as Record<string, { code?: string; message: string } | null>;
      for (const [table, error] of Object.entries(denied)) {
        expect(error, `${role} direct read of ${table}`).not.toBeNull();
        expect(error?.code, `${role} direct read of ${table}`).toBe('42501');
      }
    }
  });
});
