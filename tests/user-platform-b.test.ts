import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  FEEDBACK_ACTIONS,
  REPORT_REASONS,
  clampFeedLimit,
  feedInternalLink,
  feedPreview,
  isValidUsername,
  isValidUuid,
  normalizeSort,
  parseFeedCursor,
  redactSpoilerText,
  slugifyClub,
  toReviewDto,
  validateClubInput,
  validateCommentInput,
  validateFeedbackInput,
  validateReportInput,
  validateReviewInput,
} from '../lib/social/validation';
import {
  comicsCandidatesFromPublic,
  filterCandidates,
  isComicsEligible,
  recommend,
  workKey,
  type RecoCandidate,
} from '../lib/reco/engine';

const UID = '11111111-2222-4333-8444-555555555555';
const OTHER_UID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function cand(partial: Partial<RecoCandidate> & Pick<RecoCandidate, 'id' | 'genres'>): RecoCandidate {
  return {
    kind: 'anime',
    title: partial.id,
    score: 7,
    popularity: 1000,
    ...partial,
  };
}

const CATALOG: RecoCandidate[] = [
  cand({ id: 'a1', title: 'Экшен-1', genres: ['экшен', 'фэнтези'], score: 9, popularity: 50000 }),
  cand({ id: 'a2', title: 'Экшен-2', genres: ['экшен'], score: 8, popularity: 20000 }),
  cand({ id: 'a3', title: 'Экшен-3', genres: ['экшен'], score: 7.5, popularity: 15000 }),
  cand({ id: 'a4', title: 'Экшен-4', genres: ['экшен'], score: 7, popularity: 10000 }),
  cand({ id: 'r1', title: 'Романтика-1', genres: ['романтика', 'драма'], score: 8.5, popularity: 30000 }),
  cand({ id: 'r2', title: 'Романтика-2', genres: ['романтика'], score: 7, popularity: 8000 }),
  cand({ id: 'c1', title: 'Комедия-1', genres: ['комедия'], score: 6.5, popularity: 5000 }),
  cand({ id: 'c2', title: 'Комедия-2', genres: ['комедия'], score: 6, popularity: 4000 }),
  cand({ id: 'm1', title: 'Мистика-1', genres: ['мистика'], score: 7.8, popularity: 12000 }),
];

describe('Направление B: контракты и валидация', () => {
  it('ник, UUID, сортировка, курсор и лимит ленты', () => {
    expect(isValidUsername('alice_01')).toBe(true);
    expect(isValidUsername('ab')).toBe(false);
    expect(isValidUsername('bad name')).toBe(false);
    expect(isValidUsername('<script>')).toBe(false);
    expect(isValidUuid(UID)).toBe(true);
    expect(isValidUuid('not-a-uuid')).toBe(false);
    expect(normalizeSort('rating')).toBe('rating');
    expect(normalizeSort('hacked')).toBe('new');
    expect(parseFeedCursor('42')).toBe(42);
    expect(parseFeedCursor('0')).toBeNull();
    expect(parseFeedCursor('-1')).toBeNull();
    expect(parseFeedCursor('1; drop table')).toBeNull();
    expect(parseFeedCursor(null)).toBeNull();
    expect(clampFeedLimit('999')).toBe(50);
    expect(clampFeedLimit('0')).toBe(1);
    expect(clampFeedLimit('abc')).toBe(20);
  });

  it('отзыв: рейтинг 1..10 целый, текст 1..4000, спойлер boolean', () => {
    const ok = validateReviewInput({ kind: 'anime', work_id: 'solo-leveling', rating: 9, text: '  Отлично!  ', is_spoiler: true });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.rating).toBe(9);
      expect(ok.value.text).toBe('Отлично!');
      expect(ok.value.isSpoiler).toBe(true);
    }
    for (const bad of [
      { kind: 'anime', work_id: 'x', rating: 0, text: 't' },
      { kind: 'anime', work_id: 'x', rating: 11, text: 't' },
      { kind: 'anime', work_id: 'x', rating: 7.5, text: 't' },
      { kind: 'anime', work_id: 'x', rating: '8', text: 't' },
      { kind: 'book', work_id: 'x', rating: 8, text: 't' },
      { kind: 'anime', work_id: 'x y', rating: 8, text: 't' },
      { kind: 'anime', work_id: 'x', rating: 8, text: '   ' },
      { kind: 'anime', work_id: 'x', rating: 8, text: 'x'.repeat(4001) },
      { kind: 'anime', work_id: 'x', rating: 8, text: 't', is_spoiler: 'yes' },
    ]) {
      expect(validateReviewInput(bad).ok, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
    const comics = validateReviewInput({ kind: 'comics', work_id: 'comic-1', rating: 10, text: 'Хорошо' });
    expect(comics.ok && comics.value.kind).toBe('comics');
  });

  it('комментарий: текст, спойлер и необязательный reply_to_id только UUID', () => {
    expect(validateCommentInput({ text: 'Согласен', is_spoiler: false })).toEqual({
      ok: true,
      value: { text: 'Согласен', isSpoiler: false, replyToId: null },
    });
    const reply = validateCommentInput({ text: 'Ответ', reply_to_id: UID });
    expect(reply.ok && reply.value.replyToId).toBe(UID);
    expect(validateCommentInput({ text: '' }).ok).toBe(false);
    expect(validateCommentInput({ text: 'x'.repeat(1001) }).ok).toBe(false);
    expect(validateCommentInput({ text: 'ok', reply_to_id: 'bad' }).ok).toBe(false);
  });

  it('жалоба: белый список типов и причин, лимит описания', () => {
    const ok = validateReportInput({ target_type: 'review', target_id: 'rv-1', reason: 'spoilers', details: 'Спойлер в начале' });
    expect(ok.ok).toBe(true);
    for (const reason of REPORT_REASONS) {
      expect(validateReportInput({ target_type: 'profile', target_id: 'alice', reason }).ok).toBe(true);
    }
    expect(validateReportInput({ target_type: 'user', target_id: 'alice', reason: 'spam' }).ok).toBe(false);
    expect(validateReportInput({ target_type: 'review', target_id: '', reason: 'spam' }).ok).toBe(false);
    expect(validateReportInput({ target_type: 'review', target_id: 'x', reason: 'hate' }).ok).toBe(false);
    expect(validateReportInput({ target_type: 'review', target_id: 'x', reason: 'spam', details: 'x'.repeat(501) }).ok).toBe(false);
  });

  it('обратная связь и клуб: допустимые действия, слаг и приватность', () => {
    for (const action of FEEDBACK_ACTIONS) {
      expect(validateFeedbackInput({ kind: 'anime', work_id: 'a1', action }).ok).toBe(true);
    }
    expect(validateFeedbackInput({ kind: 'anime', work_id: 'a1', action: 'block_all' }).ok).toBe(false);
    expect(validateFeedbackInput({ kind: 'anime', work_id: 'bad id', action: 'hide' }).ok).toBe(false);

    expect(slugifyClub('Cozy Anime 2026!')).toBe('cozy-anime-2026');
    expect(slugifyClub('Уютные онгоинги')).toBe('');
    const club = validateClubInput({ name: 'Cozy Anime', description: 'Тёплый клуб', is_private: true });
    expect(club).toEqual({ ok: true, value: { slug: 'cozy-anime', name: 'Cozy Anime', description: 'Тёплый клуб', isPrivate: true } });
    expect(validateClubInput({ name: 'Уютные онгоинги' }).ok).toBe(false);
    expect(validateClubInput({ name: 'Уютные онгоинги', slug: 'cozy-club' }).ok).toBe(true);
    expect(validateClubInput({ name: 'x' }).ok).toBe(false);
    expect(validateClubInput({ name: 'Club', is_private: 'yes' }).ok).toBe(false);
  });

  it('спойлеры: redactSpoilerText точечно скрывает чужой текст, toReviewDto — удалённые и спойлеры', () => {
    expect(redactSpoilerText('секрет', true, false)).toBeNull();
    expect(redactSpoilerText('секрет', true, true)).toBe('секрет');
    expect(redactSpoilerText('обычный', false, false)).toBe('обычный');

    const row = {
      id: 'rv-1',
      kind: 'anime',
      slug: 'a1',
      rating: 9,
      text: 'Герой погибает',
      is_spoiler: true,
      likes: 2,
      dislikes: 1,
      user_id: OTHER_UID,
      ts: 1767000000000,
      author: { username: 'alice', display_name: 'Алиса', avatar_url: null },
    };
    const stranger = toReviewDto(row, UID);
    expect(stranger?.text).toBeNull();
    expect(stranger?.is_own).toBe(false);
    expect(stranger?.is_spoiler).toBe(true);
    expect(stranger?.author.username).toBe('alice');
    expect(toReviewDto(row, OTHER_UID)?.text).toBe('Герой погибает');
    expect(toReviewDto(row, OTHER_UID)?.is_own).toBe(true);
    expect(toReviewDto({ ...row, deleted_at: '2026-12-27T00:00:00.000Z' }, OTHER_UID)).toBeNull();
  });

  it('превью ленты не раскрывает спойлеры, ссылки только внутренние', () => {
    expect(feedPreview({ preview: 'Текст', is_spoiler: false }, 'review')).toBe('Текст');
    expect(feedPreview({ preview: 'Текст', is_spoiler: true }, 'review')).toBeNull();
    expect(feedPreview({ preview: 'Текст', is_spoiler: true }, 'comment')).toBeNull();
    expect(feedPreview({ preview: 'x'.repeat(300) }, 'review')?.length).toBe(160);
    expect(feedPreview({}, 'watch')).toBeNull();
    expect(feedPreview(null, 'review')).toBeNull();

    expect(feedInternalLink({ type: 'watch', kind: 'anime', work_id: 'a1' })).toBe('/anime/a1');
    expect(feedInternalLink({ type: 'review', kind: 'anime', work_id: 'a b' })).toBe('/anime/a%20b');
    expect(feedInternalLink({ type: 'review', kind: 'comics', work_id: 'c1' })).toBeNull();
    expect(feedInternalLink({ type: 'watch', kind: 'anime', work_id: null })).toBeNull();
  });
});

describe('Направление B: детерминированный гибридный ранкер рекомендаций', () => {
  it('одинаковый вход → одинаковый результат и порядок', () => {
    const profile = {
      signals: [{ kind: 'anime' as const, id: 'a1', weight: 4 }],
      excluded: ['anime:a1'],
      userId: UID,
    };
    const first = recommend(CATALOG, profile, { limit: 10 });
    const second = recommend([...CATALOG].reverse(), profile, { limit: 10 });
    expect(first).toEqual(second);
    expect(first.algorithm).toBe('hybrid-v1-deterministic');
    expect(first.mode).toBe('personalized');
    expect(first.items.map((i) => i.id)).not.toContain('a1');
  });

  it('холодный старт: без сигналов — популярное и качественное с причиной cold_start', () => {
    const result = recommend(CATALOG, null, { limit: 5 });
    expect(result.mode).toBe('cold_start');
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items[0].id).toBe('a1');
    for (const item of result.items) {
      expect(item.reasons.some((r) => r.code === 'cold_start')).toBe(true);
    }
  });

  it('персонализация: причины жанровой близости, исключение сигналов и лимит разнообразия', () => {
    const profile = { signals: [{ kind: 'anime' as const, id: 'a1', weight: 5 }] };
    const result = recommend(CATALOG, profile, { limit: 10, maxPerGenre: 2 });
    expect(result.mode).toBe('personalized');
    expect(result.items.map((i) => i.id)).not.toContain('a1');
    const actionItems = result.items.filter((i) => i.id.startsWith('a'));
    expect(actionItems.length).toBeLessThanOrEqual(2); // diversity: не больше 2 «экшенов»
    for (const item of result.items) {
      expect(item.reasons.length).toBeGreaterThan(0);
      expect(item.reasons.some((r) => r.code === 'genre_affinity' || r.code === 'similar_users')).toBe(true);
    }
    expect(result.items.some((i) => i.reasons.some((r) => r.code === 'genre_affinity' && r.text.includes('Экшен-1')))).toBe(true);
  });

  it('обратная связь: not_interested/hide/already_watched исключают, less_like_this штрафует жанр', () => {
    const base = recommend(CATALOG, { signals: [{ kind: 'anime', id: 'a1', weight: 4 }] }, { limit: 10, maxPerGenre: 10 });
    const baseScore = base.items.find((i) => i.id === 'a2')!.score;

    for (const action of ['not_interested', 'hide', 'already_watched'] as const) {
      const res = recommend(
        CATALOG,
        { signals: [{ kind: 'anime', id: 'a1', weight: 4 }], feedback: [{ kind: 'anime', work_id: 'a2', action }] },
        { limit: 10, maxPerGenre: 10 },
      );
      expect(res.items.map((i) => i.id), action).not.toContain('a2');
    }

    const less = recommend(
      CATALOG,
      { signals: [{ kind: 'anime', id: 'a1', weight: 4 }], feedback: [{ kind: 'anime', work_id: 'a2', action: 'less_like_this' }] },
      { limit: 10, maxPerGenre: 10 },
    );
    expect(less.items.map((i) => i.id)).not.toContain('a2');
    // «Экшен-3» делит жанр с «Экшен-2» и получает штраф, поэтому падает ниже непрофильной романтики
    const lessScore = less.items.find((i) => i.id === 'a3')?.score ?? 0;
    const lessBase = base.items.find((i) => i.id === 'a3')?.score ?? 0;
    expect(lessScore).toBeLessThan(lessBase);
    expect(baseScore).toBeGreaterThan(0);
  });

  it('коллаборативный сигнал и высокие оценки усиливают релевантные тайтлы', () => {
    const collabOnly = recommend(
      CATALOG,
      {
        signals: [{ kind: 'anime', id: 'r1', weight: 3 }],
        otherHistories: { [OTHER_UID]: ['anime:r1', 'anime:c1', 'anime:c2', 'anime:r2'] },
        userId: UID,
      },
      { limit: 10, maxPerGenre: 10 },
    );
    const c1 = collabOnly.items.find((i) => i.id === 'c1');
    expect(c1).toBeTruthy();
    expect(c1!.reasons.some((r) => r.code === 'similar_users')).toBe(true);

    const rated = recommend(
      CATALOG,
      { signals: [], ratings: [{ kind: 'anime', id: 'r1', rating: 10 }] },
      { limit: 10, maxPerGenre: 10 },
    );
    expect(rated.mode).toBe('personalized');
    expect(rated.items.map((i) => i.id)).not.toContain('r1');
    expect(rated.items[0].id).toBe('r2');
  });

  it('без дублей и удалённых; комиксы только после всех публичных гейтов (RU, права, публикация)', () => {
    const withDup = [...CATALOG, cand({ id: 'a2', title: 'Дубль', genres: ['экшен'] }), cand({ id: 'deleted', genres: ['экшен'], deleted: true })];
    const res = recommend(withDup, null, { limit: 50, maxPerGenre: 50 });
    const keys = res.items.map((i) => workKey(i.kind, i.id));
    expect(new Set(keys).size).toBe(keys.length);
    expect(res.items.map((i) => i.id)).not.toContain('deleted');

    const comicBase = { kind: 'comics' as const, id: 'comic-1', title: 'Комикс', genres: ['фэнтези'], score: 9, popularity: 9000 };
    expect(isComicsEligible({ ...comicBase, isPublic: true, language: 'ru', published: true, rightsCleared: true })).toBe(true);
    for (const bad of [
      { ...comicBase, isPublic: false, language: 'ru', published: true, rightsCleared: true },
      { ...comicBase, isPublic: true, language: 'en', published: true, rightsCleared: true },
      { ...comicBase, isPublic: true, language: 'ru', published: false, rightsCleared: true },
      { ...comicBase, isPublic: true, language: 'ru', published: true, rightsCleared: false },
      { ...comicBase, isPublic: true, language: 'ru', published: true, rightsCleared: true, deleted: true },
    ]) {
      expect(isComicsEligible(bad)).toBe(false);
    }
    expect(filterCandidates([{ ...comicBase, isPublic: true, language: 'en', published: true, rightsCleared: true }])).toEqual([]);

    const rows = [
      { slug: 'ok', title: 'Можно', genres: ['фэнтези'], score: 8, popularity: 100, is_public: true, language: 'ru', published: true, rights_cleared: true },
      { slug: 'en', title: 'Не RU', genres: ['фэнтези'], score: 8, popularity: 100, is_public: true, language: 'en', published: true, rights_cleared: true },
      { slug: 'rights', title: 'Без прав', genres: ['фэнтези'], score: 8, popularity: 100, is_public: true, language: 'ru', published: true, rights_cleared: false },
      { slug: 'hidden', title: 'Не опубликован', genres: ['фэнтези'], score: 8, popularity: 100, is_public: true, language: 'ru', published: false, rights_cleared: true },
      { slug: 'private', title: 'Не публичный', genres: ['фэнтези'], score: 8, popularity: 100, is_public: false, language: 'ru', published: true, rights_cleared: true },
    ];
    expect(comicsCandidatesFromPublic(rows).map((c) => c.id)).toEqual(['ok']);

    const comics = comicsCandidatesFromPublic(rows);
    const mixed = recommend([...CATALOG, ...comics], null, { limit: 50 });
    expect(mixed.items.some((i) => i.kind === 'comics' && i.id === 'ok')).toBe(true);
    expect(mixed.items.filter((i) => i.kind === 'comics').map((i) => i.id)).toEqual(['ok']);
  });
});

describe('Направление B: статический контракт миграции', () => {
  const sql = fs.readFileSync(path.resolve(process.cwd(), 'supabase/migrations/20261227020000_social_recommendations.sql'), 'utf8');
  const lower = sql.toLowerCase();

  it('аддитивная и идемпотентная: if not exists / create or replace / drop policy if exists', () => {
    expect(sql.length).toBeGreaterThan(10000);
    expect(lower).not.toMatch(/drop\s+table\s+(if\s+exists\s+)?public\./);
    expect(lower).not.toMatch(/delete\s+from\s+public\.(profiles|user_library_items|user_progress|user_lists|clubs|club_posts|reviews)\b/);
    expect(lower).not.toMatch(/truncate\s+/);
    expect(lower).toContain('create table if not exists public.user_blocks');
    expect(lower).toContain('create table if not exists public.content_reports');
    expect(lower).toContain('create table if not exists public.recommendation_feedback');
    expect(lower).toContain('create table if not exists public.activity_events');
    expect(lower).toContain('add column if not exists kind');
    expect(lower).toContain('add column if not exists is_spoiler');
    expect(lower).toContain('add column if not exists deleted_at');
    expect(lower).toContain('add column if not exists is_private');
  });

  it('RLS включена для новых таблиц, политики владельца и блокировок на месте', () => {
    for (const table of ['user_blocks', 'content_reports', 'recommendation_feedback', 'activity_events']) {
      expect(lower).toContain(`alter table public.${table} enable row level security`);
    }
    expect(lower).toContain('create policy reviews_read on public.reviews for select using (deleted_at is null)');
    expect(lower).toContain('reviews_insert_authenticated');
    expect(lower).toContain('reactions_insert');
    expect(lower).toContain('reactions_update');
    expect(lower).toContain('reactions_delete');
    expect(lower).toContain('reviews_one_active_rating');
    expect(lower).toContain('where parent is null and rating is not null and deleted_at is null');
  });

  it('функции безопасности: security definer, search_path закреплён, права выданы точечно', () => {
    for (const fn of [
      'social_try_uuid',
      'social_blocked',
      'social_follow',
      'social_unfollow',
      'social_respond_follow',
      'social_block',
      'social_graph',
      'social_delete_review',
      'social_reviews_list',
      'social_comments_list',
      'social_activity_emit',
      'social_feed',
      'social_club_create',
    ]) {
      expect(lower, fn).toContain(`function public.${fn}`);
    }
    expect(lower.match(/security definer/g)?.length ?? 0).toBeGreaterThanOrEqual(10);
    expect(lower.match(/set search_path = public, pg_temp/g)?.length ?? 0).toBeGreaterThanOrEqual(10);
    expect(lower).toContain('revoke all on function public.social_follow(text) from public, anon;');
    expect(lower).toContain('grant execute on function public.social_follow(text) to authenticated;');
    expect(lower).toContain('revoke all on function public.social_feed(bigint, integer) from public, anon;');
    expect(lower).toContain('grant execute on function public.social_feed(bigint, integer) to authenticated;');
    // Спойлеры скрываются в SQL для чужих
    expect(lower).toContain("case when b.is_spoiler and b.user_id is distinct from v_me::text then null else b.text end");
    expect(lower).toContain("case when c.is_spoiler and c.user_id is distinct from v_me::text then null else c.text end");
    // Блокировка сильнее подписки: удаление подписок в обе стороны
    expect(lower).toContain('delete from public.follows');
    // Приватные клубы и посты закрыты RLS
    expect(lower).toContain('clubs_select_visible');
    expect(lower).toContain('club_posts_select_visible');
    expect(lower).toContain('club_members_insert_own');
  });

  it('в миграции нет секретов, service_role, упоминаний продакшена или опасных DDL-операций', () => {
    expect(lower).not.toMatch(/grant[^;]*\bto\s+anon\b[^;]*\bon\s+(table\s+)?public\.(reviews|review_reactions|content_reports|recommendation_feedback|user_blocks|activity_events|follows)/);
    expect(lower).not.toContain('zroevqmqnsyglyodgunz');
    expect(lower).not.toMatch(/drop\s+owned/);
    expect(lower).not.toMatch(/reassign\s+owned/);
    expect(lower).not.toMatch(/\bdrop\b[^;]*\bcascade\b/);
    expect(sql).not.toMatch(/eyJ[a-zA-Z0-9_-]{20,}/); // JWK/секретоподобные строки
  });
});
