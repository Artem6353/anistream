import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Направление B: API-контракты (подписки/заявки/блокировки/граф, отзывы и спойлеры,
 * реакции, комментарии, лента, рекомендации и обратная связь, жалобы, клубы).
 * Supabase, каталог и запись активности замоканы — реальные данные не затрагиваются.
 */

vi.mock('@/lib/supabase/server', () => ({ createServerSupabase: vi.fn() }));
vi.mock('@/lib/social/activity', () => ({
  emitActivity: vi.fn(async () => {}),
  safeActivityPreview: (text: string, isSpoiler: boolean) => ({ preview: isSpoiler ? null : text.slice(0, 160), is_spoiler: isSpoiler }),
}));
vi.mock('@/lib/reco/candidates', () => ({ animeCandidates: vi.fn(), loadComicsCandidates: vi.fn() }));

import { createServerSupabase } from '@/lib/supabase/server';
import { emitActivity } from '@/lib/social/activity';
import { animeCandidates, loadComicsCandidates } from '@/lib/reco/candidates';
import type { RecoCandidate } from '@/lib/reco/engine';
import * as followRoute from '@/app/api/social/follow/route';
import * as followRequestsRoute from '@/app/api/social/follow/requests/route';
import * as blockRoute from '@/app/api/social/block/route';
import * as graphRoute from '@/app/api/social/graph/route';
import * as reviewsRoute from '@/app/api/reviews/route';
import * as reviewByIdRoute from '@/app/api/reviews/[id]/route';
import * as reactionsRoute from '@/app/api/reviews/[id]/reactions/route';
import * as commentsRoute from '@/app/api/reviews/[id]/comments/route';
import * as feedRoute from '@/app/api/feed/route';
import * as recommendationsRoute from '@/app/api/recommendations/route';
import * as feedbackRoute from '@/app/api/recommendations/feedback/route';
import * as reportsRoute from '@/app/api/reports/route';
import * as clubsRoute from '@/app/api/social/clubs/route';
import * as clubBySlugRoute from '@/app/api/social/clubs/[slug]/route';
import * as membershipRoute from '@/app/api/social/clubs/[slug]/membership/route';
import * as progressRoute from '@/app/api/progress/route';

type Call = [string, unknown[]];

const UID = '11111111-2222-4333-8444-555555555555';
const OTHER_UID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const USER = { id: UID, email: 'alice@test.local', created_at: '2026-01-01T00:00:00.000Z', identities: [{ provider: 'email' }] };
const AUTH_OK = { data: { user: USER }, error: null };
const AUTH_GUEST = { data: { user: null }, error: null };

/** Цепочка PostgREST: любой метод возвращает себя, await отдаёт следующий результат из очереди. */
function makeChain(results: unknown[], calls: Call[], guest: boolean) {
  let idx = 0;
  const next = () => {
    const value = results[Math.min(idx, results.length - 1)];
    idx += 1;
    return value;
  };
  const resolved = (value: unknown): unknown =>
    new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => Promise.resolve(value).then(resolve, reject);
        return resolved(value);
      },
      apply() {
        return resolved(value);
      },
    });
  const thenFn = (resolve: (v: unknown) => void, reject: (e: unknown) => void) => Promise.resolve(next()).then(resolve, reject);
  const named = (prop: PropertyKey): unknown =>
    new Proxy(function () {}, {
      get(_t, p) {
        if (p === 'then') return thenFn;
        return named(p);
      },
      apply(_t, _this, args) {
        calls.push([String(prop), args as unknown[]]);
        if (prop === 'getUser') return resolved(guest ? AUTH_GUEST : AUTH_OK);
        return root;
      },
    });
  const root: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return thenFn;
      return named(prop);
    },
    apply() {
      return root;
    },
  });
  return root as Record<string, unknown>;
}

function mockSupabase(raw: unknown[] | null, opts: { guest?: boolean } = {}) {
  const guest = opts.guest === true;
  const calls: Call[] = [];
  let fake: { client: Record<string, unknown>; calls: Call[] } | null = null;
  if (raw !== null) {
    const root = makeChain(raw.length ? raw : [{}], calls, guest);
    fake = { client: { from: root.from, rpc: root.rpc, auth: root.auth, storage: root.storage }, calls };
  }
  vi.mocked(createServerSupabase).mockResolvedValue(fake ? (fake.client as never) : null);
  return { fake, calls };
}

function jsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(`http://localhost${url}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const CATALOG: RecoCandidate[] = [
  { kind: 'anime', id: 'a1', title: 'Экшен-1', genres: ['экшен', 'фэнтези'], score: 9, popularity: 50000 },
  { kind: 'anime', id: 'a2', title: 'Экшен-2', genres: ['экшен'], score: 8, popularity: 20000 },
  { kind: 'anime', id: 'a3', title: 'Экшен-3', genres: ['экшен', 'драма'], score: 7.5, popularity: 15000 },
  { kind: 'anime', id: 'r1', title: 'Романтика-1', genres: ['романтика'], score: 8.5, popularity: 30000 },
  { kind: 'anime', id: 'r2', title: 'Романтика-2', genres: ['романтика'], score: 7, popularity: 8000 },
  { kind: 'anime', id: 'c1', title: 'Комедия-1', genres: ['комедия'], score: 6.5, popularity: 5000 },
];

const REVIEW_ROW = {
  id: 'rv-1',
  kind: 'anime',
  slug: 'a1',
  rating: 9,
  text: 'Отличный тайтл',
  is_spoiler: false,
  likes: 0,
  dislikes: 0,
  parent: null,
  reply_to_id: null,
  user_id: UID,
  ts: 1767000000000,
  created_at: '2026-12-27T10:00:00.000Z',
  updated_at: '2026-12-27T10:00:00.000Z',
  deleted_at: null,
};

beforeEach(() => {
  vi.mocked(emitActivity).mockClear();
  vi.mocked(animeCandidates).mockReturnValue(CATALOG);
  vi.mocked(loadComicsCandidates).mockReturnValue({ candidates: [], available: false });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('B API: подписки, заявки, блокировки, граф', () => {
  it('follow: успех → 200 accepted и событие follow; заявка для закрытого профиля → pending без события', async () => {
    const ok = mockSupabase([{ data: { status: 'accepted' }, error: null }]);
    const res = await followRoute.POST(jsonRequest('/api/social/follow', 'POST', { username: 'Bob_01' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'accepted', username: 'Bob_01' });
    expect(ok.calls).toContainEqual(['rpc', ['social_follow', { p_username: 'Bob_01' }]]);
    expect(emitActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'follow', dedupeKey: `follow:${UID}:bob_01` }));

    vi.mocked(emitActivity).mockClear();
    mockSupabase([{ data: { status: 'pending' }, error: null }]);
    const pending = await followRoute.POST(jsonRequest('/api/social/follow', 'POST', { username: 'Bob_01' }));
    expect(pending.status).toBe(200);
    expect(await pending.json()).toMatchObject({ status: 'pending' });
    expect(emitActivity).not.toHaveBeenCalled();
  });

  it('follow: гость → 401, плохой ник → 400, блокировка → 403, не найден → 404', async () => {
    mockSupabase(null);
    expect((await followRoute.POST(jsonRequest('/api/social/follow', 'POST', { username: 'bob_01' }))).status).toBe(401);
    mockSupabase([]);
    expect((await followRoute.POST(jsonRequest('/api/social/follow', 'POST', { username: 'x' }))).status).toBe(400);
    mockSupabase([{ data: null, error: { message: 'blocked' } }]);
    expect((await followRoute.POST(jsonRequest('/api/social/follow', 'POST', { username: 'bob_01' }))).status).toBe(403);
    mockSupabase([{ data: null, error: { message: 'user not found' } }]);
    expect((await followRoute.POST(jsonRequest('/api/social/follow', 'POST', { username: 'bob_01' }))).status).toBe(404);
  });

  it('unfollow: DELETE с query/body → 200 none и RPC social_unfollow', async () => {
    const { calls } = mockSupabase([{ data: null, error: null }]);
    const res = await followRoute.DELETE(jsonRequest('/api/social/follow?username=bob_01', 'DELETE'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'none', username: 'bob_01' });
    expect(calls).toContainEqual(['rpc', ['social_unfollow', { p_username: 'bob_01' }]]);
    expect((await followRoute.DELETE(jsonRequest('/api/social/follow', 'DELETE', { username: 'bob_01' }))).status).toBe(200);
  });

  it('follow requests: accept/reject → 200, неверный accept → 400, нет заявки → 404', async () => {
    const accept = mockSupabase([{ data: { status: 'accepted' }, error: null }]);
    const ok = await followRequestsRoute.POST(jsonRequest('/api/social/follow/requests', 'POST', { username: 'bob_01', accept: true }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'accepted' });
    expect(accept.calls).toContainEqual(['rpc', ['social_respond_follow', { p_username: 'bob_01', p_accept: true }]]);

    mockSupabase([{ data: { status: 'rejected' }, error: null }]);
    const reject = await followRequestsRoute.POST(jsonRequest('/api/social/follow/requests', 'POST', { username: 'bob_01', accept: false }));
    expect(await reject.json()).toMatchObject({ status: 'rejected' });

    mockSupabase([]);
    expect((await followRequestsRoute.POST(jsonRequest('/api/social/follow/requests', 'POST', { username: 'bob_01', accept: 'yes' }))).status).toBe(400);

    mockSupabase([{ data: null, error: { message: 'request not found' } }]);
    expect((await followRequestsRoute.POST(jsonRequest('/api/social/follow/requests', 'POST', { username: 'bob_01', accept: true }))).status).toBe(404);
  });

  it('block: block/unblock → 200, себя → 400, гость → 401', async () => {
    const block = mockSupabase([{ data: { blocked: true }, error: null }]);
    const res = await blockRoute.POST(jsonRequest('/api/social/block', 'POST', { username: 'bob_01', blocked: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ blocked: true });
    expect(block.calls).toContainEqual(['rpc', ['social_block', { p_username: 'bob_01', p_block: true }]]);

    mockSupabase([{ data: { blocked: false }, error: null }]);
    const un = await blockRoute.POST(jsonRequest('/api/social/block', 'POST', { username: 'bob_01', blocked: false }));
    expect(await un.json()).toMatchObject({ blocked: false });

    mockSupabase([{ data: null, error: { message: 'cannot block self' } }]);
    expect((await blockRoute.POST(jsonRequest('/api/social/block', 'POST', { username: 'alice', blocked: true }))).status).toBe(400);

    mockSupabase(null);
    expect((await blockRoute.POST(jsonRequest('/api/social/block', 'POST', { username: 'bob_01' }))).status).toBe(401);
  });

  it('graph: гость получает публичный граф через RPC, плохой ник → 400, пусто → 404', async () => {
    const graph = { username: 'alice', is_self: false, authenticated: false, is_blocked: false, is_following: false, follow_requested: false, follows_me: false, incoming_request: false, can_view_connections: true, followers_count: 1, following_count: 0, followers: [{ username: 'bob_01', display_name: 'Боб', avatar_url: null }], following: [] };
    const { calls } = mockSupabase([{ data: graph, error: null }], { guest: true });
    const res = await graphRoute.GET(jsonRequest('/api/social/graph?username=alice', 'GET'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, graph });
    expect(calls).toContainEqual(['rpc', ['social_graph', { p_username: 'alice' }]]);

    mockSupabase([], { guest: true });
    expect((await graphRoute.GET(jsonRequest('/api/social/graph?username=bad%20name', 'GET'))).status).toBe(400);
    mockSupabase([{ data: null, error: null }], { guest: true });
    expect((await graphRoute.GET(jsonRequest('/api/social/graph?username=nobody', 'GET'))).status).toBe(404);
  });
});

describe('B API: отзывы, спойлеры, реакции, комментарии', () => {
  it('reviews GET: публичный список через RPC, параметры валидируются и ограничиваются', async () => {
    const { calls } = mockSupabase(
      [{ data: { items: [{ id: 'rv-1', text: null, is_spoiler: true }], total: 1, count: 1, average: 9 }, error: null }],
      { guest: true },
    );
    const res = await reviewsRoute.GET(jsonRequest('/api/reviews?kind=anime&work_id=a1&sort=rating&limit=999&offset=-5', 'GET'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reviews: [{ id: 'rv-1', text: null }], total: 1, average: 9, sort: 'rating' });
    expect(calls).toContainEqual(['rpc', ['social_reviews_list', { p_kind: 'anime', p_work_id: 'a1', p_sort: 'rating', p_limit: 50, p_offset: 0 }]]);

    mockSupabase([], { guest: true });
    expect((await reviewsRoute.GET(jsonRequest('/api/reviews?kind=book&work_id=a1', 'GET'))).status).toBe(400);
    expect((await reviewsRoute.GET(jsonRequest('/api/reviews?kind=anime&work_id=bad%20id', 'GET'))).status).toBe(400);
  });

  it('reviews POST: создание → 201, спойлер виден автору, dedupe-событие review', async () => {
    const inserted = { ...REVIEW_ROW, text: 'Спойлер: финал', is_spoiler: true };
    const { calls } = mockSupabase([
      { data: null, error: null }, // существующая оценка
      { data: { username: 'alice', display_name: 'Алиса', avatar_url: null }, error: null }, // профиль
      { data: inserted, error: null }, // insert ... select ... maybeSingle
    ]);
    const res = await reviewsRoute.POST(jsonRequest('/api/reviews', 'POST', { kind: 'anime', work_id: 'a1', rating: 9, text: 'Спойлер: финал', is_spoiler: true }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { review: { id: string; text: string | null; is_spoiler: boolean; is_own: boolean; author: { username: string } } };
    expect(body.review).toMatchObject({ id: 'rv-1', text: 'Спойлер: финал', is_spoiler: true, is_own: true });
    expect(body.review.author.username).toBe('alice');
    expect(calls.some((c) => c[0] === 'from' && c[1][0] === 'reviews')).toBe(true);
    expect(calls.some((c) => c[0] === 'insert')).toBe(true);
    expect(emitActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'review',
        kind: 'anime',
        workId: 'a1',
        payload: expect.objectContaining({ rating: 9, preview: null, is_spoiler: true }),
      }),
    );
  });

  it('reviews POST: вторая активная оценка → 409 existingId; ошибка уникальности → 409; валидация → 400; гость → 401', async () => {
    mockSupabase([{ data: { id: 'rv-old' }, error: null }]);
    const dup = await reviewsRoute.POST(jsonRequest('/api/reviews', 'POST', { kind: 'anime', work_id: 'a1', rating: 8, text: 'Ещё один' }));
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ existingId: 'rv-old' });

    mockSupabase([
      { data: null, error: null },
      { data: { username: 'alice' }, error: null },
      { data: null, error: { code: '23505', message: 'duplicate key' } },
    ]);
    const race = await reviewsRoute.POST(jsonRequest('/api/reviews', 'POST', { kind: 'anime', work_id: 'a1', rating: 8, text: 'Гонка' }));
    expect(race.status).toBe(409);

    mockSupabase([]);
    const invalid = await reviewsRoute.POST(jsonRequest('/api/reviews', 'POST', { kind: 'anime', work_id: 'a1', rating: 99, text: '' }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toHaveProperty('fields.rating');

    mockSupabase(null);
    expect((await reviewsRoute.POST(jsonRequest('/api/reviews', 'POST', { kind: 'anime', work_id: 'a1', rating: 8, text: 'ok' }))).status).toBe(401);
  });

  it('reviews PATCH: только автор, произведение менять нельзя; DELETE — мягкое удаление через RPC', async () => {
    const patched = { ...REVIEW_ROW, text: 'Обновлённый текст', rating: 10, is_spoiler: true };
    const { calls } = mockSupabase([
      { data: { ...REVIEW_ROW, parent: null }, error: null },
      { data: patched, error: null },
    ]);
    const res = await reviewByIdRoute.PATCH(
      jsonRequest('/api/reviews/rv-1', 'PATCH', { kind: 'anime', work_id: 'a1', rating: 10, text: 'Обновлённый текст', is_spoiler: true }),
      { params: Promise.resolve({ id: 'rv-1' }) },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ review: { id: 'rv-1', rating: 10, text: 'Обновлённый текст', is_spoiler: true } });
    expect(calls.some((c) => c[0] === 'update')).toBe(true);

    // чужой отзыв
    mockSupabase([{ data: { ...REVIEW_ROW, user_id: OTHER_UID, parent: null }, error: null }]);
    const foreign = await reviewByIdRoute.PATCH(
      jsonRequest('/api/reviews/rv-1', 'PATCH', { rating: 5, text: 'Чужое' }),
      { params: Promise.resolve({ id: 'rv-1' }) },
    );
    expect(foreign.status).toBe(403);

    // смена произведения запрещена
    mockSupabase([{ data: { ...REVIEW_ROW, parent: null }, error: null }]);
    const moved = await reviewByIdRoute.PATCH(
      jsonRequest('/api/reviews/rv-1', 'PATCH', { kind: 'anime', work_id: 'a2', rating: 9, text: 'Текст' }),
      { params: Promise.resolve({ id: 'rv-1' }) },
    );
    expect(moved.status).toBe(400);

    const del = mockSupabase([{ data: true, error: null }]);
    const okDel = await reviewByIdRoute.DELETE(jsonRequest('/api/reviews/rv-1', 'DELETE'), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(okDel.status).toBe(200);
    expect(del.calls).toContainEqual(['rpc', ['social_delete_review', { p_id: 'rv-1' }]]);

    mockSupabase([{ data: false, error: null }]);
    expect((await reviewByIdRoute.DELETE(jsonRequest('/api/reviews/rv-1', 'DELETE'), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(404);

    mockSupabase(null);
    expect((await reviewByIdRoute.DELETE(jsonRequest('/api/reviews/rv-1', 'DELETE'), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(401);
  });

  it('reactions: поставить/сменить/снять реакцию, повторный клик снимает; блокировка → 403', async () => {
    // новая реакция like
    const first = mockSupabase([
      { data: { id: 'rv-1', user_id: OTHER_UID, deleted_at: null }, error: null },
      { data: false, error: null }, // social_blocked
      { data: null, error: null }, // существующая реакция
      { error: null }, // insert
      { data: { likes: 1, dislikes: 0 }, error: null }, // перечитанные счётчики
    ]);
    const res = await reactionsRoute.POST(jsonRequest('/api/reviews/rv-1/reactions', 'POST', { kind: 'like' }), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ likes: 1, dislikes: 0, myReaction: 'like' });
    expect(first.calls).toContainEqual(['insert', [{ review_id: 'rv-1', user_id: UID, kind: 'like' }]]);

    // повторный клик — удаление
    const toggle = mockSupabase([
      { data: { id: 'rv-1', user_id: UID, deleted_at: null }, error: null }, // свой отзыв: без blocked RPC
      { data: { kind: 'like' }, error: null },
      { error: null },
      { data: { likes: 0, dislikes: 0 }, error: null },
    ]);
    const off = await reactionsRoute.POST(jsonRequest('/api/reviews/rv-1/reactions', 'POST', { kind: 'like' }), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(await off.json()).toMatchObject({ likes: 0, myReaction: null });
    expect(toggle.calls).toContainEqual(['delete', []]);

    // смена like → dislike
    const change = mockSupabase([
      { data: { id: 'rv-1', user_id: UID, deleted_at: null }, error: null },
      { data: { kind: 'like' }, error: null },
      { error: null },
      { data: { likes: 0, dislikes: 1 }, error: null },
    ]);
    const ch = await reactionsRoute.POST(jsonRequest('/api/reviews/rv-1/reactions', 'POST', { kind: 'dislike' }), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(await ch.json()).toMatchObject({ likes: 0, dislikes: 1, myReaction: 'dislike' });
    expect(change.calls).toContainEqual(['update', [{ kind: 'dislike' }]]);

    // блокировка
    mockSupabase([
      { data: { id: 'rv-1', user_id: OTHER_UID, deleted_at: null }, error: null },
      { data: true, error: null },
    ]);
    expect((await reactionsRoute.POST(jsonRequest('/api/reviews/rv-1/reactions', 'POST', { kind: 'like' }), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(403);

    // неверный kind / гость / удалённый отзыв
    mockSupabase([]);
    expect((await reactionsRoute.POST(jsonRequest('/api/reviews/rv-1/reactions', 'POST', { kind: 'love' }), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(400);
    mockSupabase(null);
    expect((await reactionsRoute.POST(jsonRequest('/api/reviews/rv-1/reactions', 'POST', { kind: 'like' }), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(401);
  });

  it('comments GET: публичный список через RPC, спойлеры приходят скрытыми', async () => {
    const { calls } = mockSupabase(
      [{ data: [{ id: 'cm-1', parent: 'rv-1', text: null, is_spoiler: true, author: { username: 'bob_01' } }], error: null }],
      { guest: true },
    );
    const res = await commentsRoute.GET(jsonRequest('/api/reviews/rv-1/comments', 'GET'), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ comments: [{ id: 'cm-1', text: null, is_spoiler: true }] });
    expect(calls).toContainEqual(['rpc', ['social_comments_list', { p_review_id: 'rv-1' }]]);
  });

  it('comments POST: комментарий и ответ, проверка блока и reply_to_id, событие comment', async () => {
    const inserted = { ...REVIEW_ROW, id: 'cm-1', parent: 'rv-1', rating: null, text: 'Согласен', likes: 0, dislikes: 0 };
    mockSupabase([
      { data: { id: 'rv-1', kind: 'anime', slug: 'a1', parent: null, user_id: UID, deleted_at: null }, error: null },
      { data: inserted, error: null },
    ]);
    const res = await commentsRoute.POST(jsonRequest('/api/reviews/rv-1/comments', 'POST', { text: 'Согласен', is_spoiler: false }), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ comment: { id: 'cm-1', text: 'Согласен', is_own: true, parent: 'rv-1', reply_to_id: null } });
    const commentCall = vi.mocked(emitActivity).mock.calls[0]?.[1];
    const createdId = (commentCall?.dedupeKey ?? '').split(':')[2];
    expect(createdId).toMatch(/^[0-9a-f-]{36}$/);
    expect(commentCall).toMatchObject({
      type: 'comment',
      kind: 'anime',
      workId: 'a1',
      dedupeKey: `comment:${UID}:${createdId}`,
      payload: { review_id: 'rv-1', comment_id: createdId, preview: 'Согласен', is_spoiler: false },
    });

    // ответ на комментарий (глубина 1) — проверяем, что reply_to_id валидируется и parent=c id
    vi.mocked(emitActivity).mockClear();
    const COMMENT_ID = '22222222-3333-4444-8555-666666666666';
    const replyInserted = { ...inserted, id: 'cm-2', text: 'Ответ', reply_to_id: COMMENT_ID };
    mockSupabase([
      { data: { id: 'rv-1', kind: 'anime', slug: 'a1', parent: null, user_id: UID, deleted_at: null }, error: null },
      { data: { id: COMMENT_ID, parent: 'rv-1', deleted_at: null }, error: null }, // родительский комментарий найден
      { data: replyInserted, error: null },
    ]);
    const reply = await commentsRoute.POST(jsonRequest('/api/reviews/rv-1/comments', 'POST', { text: 'Ответ', reply_to_id: COMMENT_ID }), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(reply.status).toBe(201);
    const replyBody = (await reply.json()) as { comment: { id: string; reply_to_id: string | null; parent: string | null; text: string | null } };
    expect(replyBody.comment).toMatchObject({ id: 'cm-2', reply_to_id: COMMENT_ID, parent: 'rv-1', text: 'Ответ' });

    // не-UUID / несуществующий родительский комментарий → 400
    mockSupabase([]);
    expect((await commentsRoute.POST(jsonRequest('/api/reviews/rv-1/comments', 'POST', { text: 'Ответ', reply_to_id: 'cm-1' }), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(400);
    mockSupabase([
      { data: { id: 'rv-1', kind: 'anime', slug: 'a1', parent: null, user_id: UID, deleted_at: null }, error: null },
      { data: null, error: null },
    ]);
    expect((await commentsRoute.POST(jsonRequest('/api/reviews/rv-1/comments', 'POST', { text: 'Ответ', reply_to_id: COMMENT_ID }), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(400);
    const replyCall = vi.mocked(emitActivity).mock.calls[0]?.[1];
    expect(replyCall).toMatchObject({ type: 'comment', kind: 'anime', workId: 'a1', payload: { review_id: 'rv-1', preview: 'Ответ' } });
    expect(replyCall?.dedupeKey).toMatch(new RegExp(`^comment:${UID}:[0-9a-f-]{36}$`));

    // блокировка автора отзыва
    mockSupabase([
      { data: { id: 'rv-1', kind: 'anime', slug: 'a1', parent: null, user_id: OTHER_UID, deleted_at: null }, error: null },
      { data: true, error: null },
    ]);
    const blocked = await commentsRoute.POST(jsonRequest('/api/reviews/rv-1/comments', 'POST', { text: 'Привет' }), { params: Promise.resolve({ id: 'rv-1' }) });
    expect(blocked.status).toBe(403);

    // комментарий к комментарию как к корню запрещён (parent != null)
    mockSupabase([{ data: { id: 'cm-1', parent: 'rv-1', deleted_at: null }, error: null }]);
    expect((await commentsRoute.POST(jsonRequest('/api/reviews/cm-1/comments', 'POST', { text: 'Глубже' }), { params: Promise.resolve({ id: 'cm-1' }) })).status).toBe(404);

    mockSupabase(null);
    expect((await commentsRoute.POST(jsonRequest('/api/reviews/rv-1/comments', 'POST', { text: 'Гость' }), { params: Promise.resolve({ id: 'rv-1' }) })).status).toBe(401);
  });
});

describe('B API: лента, рекомендации, обратная связь, жалобы', () => {
  it('feed: курсор и nextCursor, неверный курсор → 400, гость → 401', async () => {
    const { calls } = mockSupabase([{ data: { items: [{ id: 10, type: 'watch', kind: 'anime', work_id: 'a1' }], next_cursor: 5 }, error: null }]);
    const res = await feedRoute.GET(jsonRequest('/api/feed?before=11&limit=999', 'GET'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ items: [{ id: 10 }], nextCursor: '5', hasMore: true });
    expect(calls).toContainEqual(['rpc', ['social_feed', { p_before_id: 11, p_limit: 50 }]]);

    mockSupabase([{ data: { items: [], next_cursor: null }, error: null }]);
    const empty = await feedRoute.GET(jsonRequest('/api/feed', 'GET'));
    expect(await empty.json()).toMatchObject({ items: [], nextCursor: null, hasMore: false });

    mockSupabase([]);
    expect((await feedRoute.GET(jsonRequest('/api/feed?before=1%20or%201=1', 'GET'))).status).toBe(400);
    mockSupabase(null);
    expect((await feedRoute.GET(jsonRequest('/api/feed', 'GET'))).status).toBe(401);
  });

  it('recommendations: гость → холодный старт без персональных данных и без сетевых таблиц', async () => {
    const { calls } = mockSupabase([{}], { guest: true });
    const res = await recommendationsRoute.GET(jsonRequest('/api/recommendations?limit=3', 'GET'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { algorithm: string; mode: string; items: Array<{ id: string; reasons: Array<{ code: string }> }>; authenticated: boolean; comicsAvailable: boolean; catalogSize: number };
    expect(body.algorithm).toBe('hybrid-v1-deterministic');
    expect(body.mode).toBe('cold_start');
    expect(body.items).toHaveLength(3);
    expect(body.items[0].id).toBe('a1');
    expect(body.items[0].reasons.some((r) => r.code === 'cold_start')).toBe(true);
    expect(body.authenticated).toBe(false);
    expect(body.comicsAvailable).toBe(false);
    expect(body.catalogSize).toBe(CATALOG.length);
    expect(calls.some((c) => c[0] === 'from')).toBe(false);
  });

  it('recommendations: авторизованный — персонализация, исключение библиотеки/прогресса/скрытого, объяснимые причины', async () => {
    const { calls } = mockSupabase([
      // user_library_items
      { data: [{ kind: 'anime', work_id: 'a1', status: 'completed', is_favorite: true }], error: null },
      // user_progress
      { data: [{ kind: 'anime', work_id: 'r1', completed: false, unit_number: 3 }], error: null },
      // recommendation_feedback
      { data: [{ kind: 'anime', work_id: 'a2', action: 'not_interested' }], error: null },
      // public_library_items
      { data: [{ username: 'bob', kind: 'anime', work_id: 'a1' }, { username: 'bob', kind: 'anime', work_id: 'a3' }, { username: 'bob', kind: 'anime', work_id: 'r2' }], error: null },
    ]);
    const res = await recommendationsRoute.GET(jsonRequest('/api/recommendations?limit=10', 'GET'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string; authenticated: boolean; items: Array<{ id: string; reasons: Array<{ code: string; text: string }> }> };
    const ids = body.items.map((i) => i.id);
    expect(body.mode).toBe('personalized');
    expect(body.authenticated).toBe(true);
    expect(ids).not.toContain('a1');
    expect(ids).not.toContain('r1');
    expect(ids).not.toContain('a2');
    expect(ids).toContain('a3');
    const a3 = body.items.find((i) => i.id === 'a3')!;
    expect(a3.reasons.some((r) => r.code === 'genre_affinity' || r.code === 'similar_users')).toBe(true);
    expect(calls.filter((c) => c[0] === 'from').map((c) => c[1][0])).toEqual(
      expect.arrayContaining(['user_library_items', 'user_progress', 'recommendation_feedback', 'public_library_items']),
    );
  });

  it('feedback: список, сохранение действия, валидация, сброс и гость → 401', async () => {
    mockSupabase([{ data: [{ kind: 'anime', work_id: 'a1', action: 'hide', created_at: '2026-12-27T10:00:00.000Z' }], error: null }]);
    const list = await feedbackRoute.GET();
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ feedback: [{ kind: 'anime', work_id: 'a1', action: 'hide' }] });

    const save = mockSupabase([{ error: null }]);
    const saved = await feedbackRoute.POST(jsonRequest('/api/recommendations/feedback', 'POST', { kind: 'anime', work_id: 'a1', action: 'less_like_this' }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ saved: true, kind: 'anime', work_id: 'a1', action: 'less_like_this' });
    expect(save.calls).toContainEqual(['from', ['recommendation_feedback']]);
    expect(save.calls.some((c) => c[0] === 'upsert')).toBe(true);

    mockSupabase([]);
    expect((await feedbackRoute.POST(jsonRequest('/api/recommendations/feedback', 'POST', { kind: 'anime', work_id: 'a1', action: 'forever' }))).status).toBe(400);

    const cleared = mockSupabase([{ error: null }]);
    const del = await feedbackRoute.DELETE(jsonRequest('/api/recommendations/feedback?kind=anime&work_id=a1', 'DELETE'));
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ cleared: true });
    expect(cleared.calls.some((c) => c[0] === 'delete')).toBe(true);

    mockSupabase([], { guest: true });
    expect((await feedbackRoute.DELETE(jsonRequest('/api/recommendations/feedback?kind=anime&work_id=a1', 'DELETE'))).status).toBe(401);
    mockSupabase(null);
    expect((await feedbackRoute.GET()).status).toBe(401);
  });

  it('reports: создание → 201, дубль → 200 duplicate, валидация → 400, гость → 401', async () => {
    const first = mockSupabase([{ error: null }]);
    const res = await reportsRoute.POST(jsonRequest('/api/reports', 'POST', { target_type: 'review', target_id: 'rv-1', reason: 'spoilers', details: 'Спойлер' }));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ reported: true, duplicate: false });
    expect(first.calls).toContainEqual(['insert', [{ reporter_id: UID, target_type: 'review', target_id: 'rv-1', reason: 'spoilers', details: 'Спойлер' }]]);

    mockSupabase([{ error: { code: '23505', message: 'duplicate key' } }]);
    const dup = await reportsRoute.POST(jsonRequest('/api/reports', 'POST', { target_type: 'review', target_id: 'rv-1', reason: 'spoilers' }));
    expect(dup.status).toBe(200);
    expect(await dup.json()).toMatchObject({ reported: true, duplicate: true });

    mockSupabase([]);
    expect((await reportsRoute.POST(jsonRequest('/api/reports', 'POST', { target_type: 'review', target_id: '', reason: 'nope' }))).status).toBe(400);
    mockSupabase(null);
    expect((await reportsRoute.POST(jsonRequest('/api/reports', 'POST', { target_type: 'review', target_id: 'rv-1', reason: 'spam' }))).status).toBe(401);
  });
});

describe('B API: клубы (приватность, участники, сообщения) и активность прогресса', () => {
  it('clubs GET: гостю не отдают user_id, считают участников; авторизованному — joined', async () => {
    mockSupabase(
      [
        { data: [{ id: 'c1', slug: 'open-club', name: 'Открытый', description: 'Описание', is_private: false, created_at: '2026-12-27T10:00:00.000Z' }, { id: 'c2', slug: 'closed-club', name: 'Закрытый', description: null, is_private: true, created_at: null }], error: null },
        { data: [{ club_id: 'c1', user_id: UID }, { club_id: 'c1', user_id: OTHER_UID }, { club_id: 'c2', user_id: OTHER_UID }], error: null },
      ],
      { guest: true },
    );
    const guestRes = await clubsRoute.GET();
    expect(guestRes.status).toBe(200);
    const guestBody = (await guestRes.json()) as { clubs: Array<Record<string, unknown>>; authenticated: boolean };
    expect(guestBody.authenticated).toBe(false);
    expect(guestBody.clubs[0]).toMatchObject({ slug: 'open-club', members: 2, joined: false, description: 'Описание' });
    expect(JSON.stringify(guestBody)).not.toContain(UID);
    expect(JSON.stringify(guestBody)).not.toContain('owner_id');

    mockSupabase([
      { data: [{ id: 'c1', slug: 'open-club', name: 'Открытый', description: 'Описание', is_private: false, created_at: null }], error: null },
      { data: [{ club_id: 'c1', user_id: UID }], error: null },
    ]);
    const authBody = (await (await clubsRoute.GET()).json()) as { clubs: Array<{ joined: boolean }>; authenticated: boolean };
    expect(authBody.authenticated).toBe(true);
    expect(authBody.clubs[0].joined).toBe(true);
  });

  it('clubs POST: создание → 201, занятый слаг → 409, ошибка валидации → 400, гость → 401', async () => {
    const created = mockSupabase([{ data: { id: 'c1', slug: 'cozy-anime', name: 'Cozy Anime', is_private: true }, error: null }]);
    const res = await clubsRoute.POST(jsonRequest('/api/social/clubs', 'POST', { name: 'Cozy Anime', description: 'Тёплый клуб', is_private: true }));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ club: { slug: 'cozy-anime', name: 'Cozy Anime', is_private: true, members: 1, joined: true, description: 'Тёплый клуб' } });
    expect(created.calls).toContainEqual(['rpc', ['social_club_create', { p_slug: 'cozy-anime', p_name: 'Cozy Anime', p_description: 'Тёплый клуб', p_is_private: true }]]);

    mockSupabase([{ data: null, error: { message: 'club slug exists' } }]);
    expect((await clubsRoute.POST(jsonRequest('/api/social/clubs', 'POST', { name: 'Cozy Anime' }))).status).toBe(409);
    mockSupabase([{ data: null, error: { message: 'invalid name' } }]);
    expect((await clubsRoute.POST(jsonRequest('/api/social/clubs', 'POST', { name: 'Cozy Anime' }))).status).toBe(400);
    mockSupabase(null);
    expect((await clubsRoute.POST(jsonRequest('/api/social/clubs', 'POST', { name: 'Cozy Anime' }))).status).toBe(401);
  });

  it('club GET: участники и сообщения без user_id, имена из профилей, флаги владельца/участия', async () => {
    mockSupabase([
      { data: { id: 'c1', slug: 'cozy-anime', name: 'Cozy Anime', description: 'Тёплый', owner_id: UID, is_private: false, created_at: '2026-12-27T10:00:00.000Z' }, error: null },
      { data: [{ user_id: UID, role: 'owner', joined_at: '2026-12-27T10:00:00.000Z' }, { user_id: OTHER_UID, role: 'member', joined_at: '2026-12-27T11:00:00.000Z' }], error: null },
      { data: [{ id: 'p1', author_id: UID, text: 'Привет, клуб!', ts: '2026-12-27T12:00:00.000Z' }, { id: 'p2', author_id: OTHER_UID, text: 'Привет!', ts: '2026-12-27T12:05:00.000Z' }], error: null },
      { data: [{ user_id: UID, username: 'alice', display_name: 'Алиса', avatar_url: null }, { user_id: OTHER_UID, username: 'bob_01', display_name: 'Боб', avatar_url: null }], error: null },
    ]);
    const res = await clubBySlugRoute.GET(jsonRequest('/api/social/clubs/cozy-anime', 'GET'), { params: Promise.resolve({ slug: 'cozy-anime' }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { club: Record<string, unknown> };
    const club = body.club as {
      is_owner: boolean;
      joined: boolean;
      authenticated: boolean;
      members: Array<{ username: string | null; role: string }>;
      posts: Array<{ id: string; is_own: boolean; author: { username: string | null } }>;
    };
    expect(club).toMatchObject({ is_owner: true, joined: true, authenticated: true });
    expect(club.members[0]).toMatchObject({ username: 'alice', role: 'owner' });
    expect(club.posts[0]).toMatchObject({ id: 'p1', is_own: true });
    expect(club.posts[1]).toMatchObject({ id: 'p2', is_own: false });
    expect(club.posts[1].author.username).toBe('bob_01');
    expect(JSON.stringify(club.members)).not.toContain(UID);
    expect(JSON.stringify(club.posts)).not.toContain(OTHER_UID);
    expect(JSON.stringify(body)).not.toContain('owner_id');

    // закрытый клуб скрыт RLS → null → 404; неверный слаг → 400
    mockSupabase([{ data: null, error: null }], { guest: true });
    expect((await clubBySlugRoute.GET(jsonRequest('/api/social/clubs/closed-club', 'GET'), { params: Promise.resolve({ slug: 'closed-club' }) })).status).toBe(404);
    expect((await clubBySlugRoute.GET(jsonRequest('/api/social/clubs/BAD', 'GET'), { params: Promise.resolve({ slug: 'BAD' }) })).status).toBe(400);
  });

  it('club POST: участник пишет → 201 и событие club_post без user_id в payload; не участник → 403; закрытый → 404; валидация → 400', async () => {
    const ok = mockSupabase([
      { data: { id: 'c1', owner_id: UID, is_private: false }, error: null },
      { data: { club_id: 'c1' }, error: null },
      { error: null },
    ]);
    const res = await clubBySlugRoute.POST(jsonRequest('/api/social/clubs/cozy-anime', 'POST', { text: '  Новое сообщение  ' }), { params: Promise.resolve({ slug: 'cozy-anime' }) });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { post: { id: string; text: string; is_own: boolean } };
    expect(body.post).toMatchObject({ text: 'Новое сообщение', is_own: true });
    expect(ok.calls).toContainEqual(['from', ['club_posts']]);
    expect(emitActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: 'club_post', payload: expect.objectContaining({ club_slug: 'cozy-anime', preview: 'Новое сообщение' }) }),
    );
    const evt = vi.mocked(emitActivity).mock.calls[0][1];
    expect(JSON.stringify(evt.payload)).not.toContain(UID);

    // не участник открытого клуба
    mockSupabase([
      { data: { id: 'c1', owner_id: OTHER_UID, is_private: false }, error: null },
      { data: null, error: null },
    ]);
    expect((await clubBySlugRoute.POST(jsonRequest('/api/social/clubs/cozy-anime', 'POST', { text: 'Привет' }), { params: Promise.resolve({ slug: 'cozy-anime' }) })).status).toBe(403);

    // не участник закрытого клуба — не раскрываем существование
    mockSupabase([
      { data: { id: 'c2', owner_id: OTHER_UID, is_private: true }, error: null },
      { data: null, error: null },
    ]);
    expect((await clubBySlugRoute.POST(jsonRequest('/api/social/clubs/closed-club', 'POST', { text: 'Привет' }), { params: Promise.resolve({ slug: 'closed-club' }) })).status).toBe(404);

    // участник, но владелец заблокировал
    mockSupabase([
      { data: { id: 'c1', owner_id: OTHER_UID, is_private: false }, error: null },
      { data: { club_id: 'c1' }, error: null },
      { data: true, error: null },
    ]);
    expect((await clubBySlugRoute.POST(jsonRequest('/api/social/clubs/cozy-anime', 'POST', { text: 'Привет' }), { params: Promise.resolve({ slug: 'cozy-anime' }) })).status).toBe(403);

    mockSupabase([]);
    expect((await clubBySlugRoute.POST(jsonRequest('/api/social/clubs/cozy-anime', 'POST', { text: '   ' }), { params: Promise.resolve({ slug: 'cozy-anime' }) })).status).toBe(400);
    mockSupabase(null);
    expect((await clubBySlugRoute.POST(jsonRequest('/api/social/clubs/cozy-anime', 'POST', { text: 'Привет' }), { params: Promise.resolve({ slug: 'cozy-anime' }) })).status).toBe(401);
  });

  it('membership: вход в открытый клуб, отказ для закрытого, выход и запрет выхода владельцу', async () => {
    const join = mockSupabase([
      { data: { id: 'c1', owner_id: OTHER_UID, is_private: false }, error: null },
      { error: null },
    ]);
    const joined = await membershipRoute.POST(jsonRequest('/api/social/clubs/cozy-anime/membership', 'POST'), { params: Promise.resolve({ slug: 'cozy-anime' }) });
    expect(joined.status).toBe(200);
    expect(await joined.json()).toMatchObject({ joined: true });
    expect(join.calls).toContainEqual(['upsert', [{ club_id: 'c1', user_id: UID, role: 'member' }, { onConflict: 'club_id,user_id', ignoreDuplicates: true }]]);

    mockSupabase([{ data: { id: 'c2', owner_id: OTHER_UID, is_private: true }, error: null }]);
    expect((await membershipRoute.POST(jsonRequest('/api/social/clubs/closed-club/membership', 'POST'), { params: Promise.resolve({ slug: 'closed-club' }) })).status).toBe(403);

    mockSupabase([
      { data: { id: 'c1', owner_id: OTHER_UID }, error: null },
      { error: null },
    ]);
    const left = await membershipRoute.DELETE(jsonRequest('/api/social/clubs/cozy-anime/membership', 'DELETE'), { params: Promise.resolve({ slug: 'cozy-anime' }) });
    expect(left.status).toBe(200);
    expect(await left.json()).toMatchObject({ joined: false });

    mockSupabase([{ data: { id: 'c1', owner_id: UID }, error: null }]);
    expect((await membershipRoute.DELETE(jsonRequest('/api/social/clubs/cozy-anime/membership', 'DELETE'), { params: Promise.resolve({ slug: 'cozy-anime' }) })).status).toBe(400);

    mockSupabase(null);
    expect((await membershipRoute.POST(jsonRequest('/api/social/clubs/cozy-anime/membership', 'POST'), { params: Promise.resolve({ slug: 'cozy-anime' }) })).status).toBe(401);
  });

  it('progress PUT: пишет прогресс через RPC и эмитит watch-событие с dedupe-ключом', async () => {
    const { calls } = mockSupabase([{ data: { kind: 'anime', work_id: 'a1', unit_number: 3 }, error: null }]);
    const res = await progressRoute.PUT(
      jsonRequest('/api/progress', 'PUT', {
        kind: 'anime',
        work_id: 'a1',
        unit_number: 3,
        position_seconds: 120,
        duration_seconds: 1440,
        completed: false,
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ progress: { work_id: 'a1', unit_number: 3 } });
    expect(calls.some((c) => c[0] === 'rpc' && c[1][0] === 'upsert_user_progress')).toBe(true);
    expect(emitActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'watch',
        kind: 'anime',
        workId: 'a1',
        dedupeKey: `watch:${UID}:anime:a1:episode:3`,
        payload: { unit: 'episode', unit_number: 3, completed: false },
      }),
    );
  });
});
