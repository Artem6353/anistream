import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Рендер страниц /admin/comics (spec 8.1–8.3) без браузера и БД:
 * next/navigation → sentinel-исключения, next/link → <a>, Supabase-клиент → мок.
 * Проверяется реальный loadComicsAdmin: сессия → comic_pipeline_whoami → роли.
 */

type RpcResult = { data?: unknown; error?: unknown };
type RpcCall = { name: string; args: Record<string, unknown> | undefined };

const h = vi.hoisted(() => ({
  supabase: null as null | {
    auth: { getUser: () => Promise<unknown> };
    rpc: (name: string, args?: Record<string, unknown>) => Promise<RpcResult>;
  },
  createServerSupabaseImpl: null as null | (() => Promise<unknown>),
  user: { id: 'u-1', email: 'user@example.test' } as { id: string; email?: string } | null,
  whoamiData: { user_id: 'u-1', roles: ['rights_reviewer'] } as unknown,
  rpcCalls: [] as RpcCall[],
  rpcHandler: null as null | ((name: string, args?: Record<string, unknown>) => RpcResult | Promise<RpcResult>),
  nav: {
    redirect: vi.fn((url: string): never => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    }),
    forbidden: vi.fn((): never => {
      throw new Error('NEXT_FORBIDDEN');
    }),
    notFound: vi.fn((): never => {
      throw new Error('NEXT_NOT_FOUND');
    }),
  },
}));

vi.mock('next/navigation', () => ({
  redirect: h.nav.redirect,
  forbidden: h.nav.forbidden,
  notFound: h.nav.notFound,
}));

vi.mock('next/link', async () => {
  const R = await import('react');
  return {
    default: function LinkMock(props: { href: string; children?: unknown; className?: string; 'aria-current'?: string }) {
      return R.createElement(
        'a',
        { href: props.href, className: props.className, 'aria-current': props['aria-current'] },
        props.children as React.ReactNode,
      );
    },
  };
});

vi.mock('@/lib/supabase/server', () => ({
  createServerSupabase: async () => (h.createServerSupabaseImpl ? h.createServerSupabaseImpl() : h.supabase),
}));

import * as QueuePageMod from '@/app/admin/comics/page';
import * as CardPageMod from '@/app/admin/comics/[importId]/page';
import * as AuditPageMod from '@/app/admin/comics/audit/[workId]/page';
import * as LayoutMod from '@/app/admin/comics/layout';

const AdminComicsQueuePage = QueuePageMod.default;
const AdminComicsCardPage = CardPageMod.default;
const AdminComicsAuditPage = AuditPageMod.default;
const AdminComicsLayout = LayoutMod.default;

const IMPORT_ID = '11111111-1111-4111-8111-111111111111';
const WORK_ID = '22222222-2222-4222-8222-222222222222';
const RIGHT_PENDING = '33333333-3333-4333-8333-333333333333';
const SOURCE_ID = '44444444-4444-4444-8444-444444444444';
const RIGHT_APPROVED = '55555555-5555-4555-8555-555555555555';
const CHAPTER_ID = '66666666-6666-4666-8666-666666666666';
const VERIFICATION_ID = '77777777-7777-4777-8777-777777777777';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ViewOptions {
  importStatus?: string;
  pubStatus?: string;
}

function makeView(opts: ViewOptions = {}) {
  return {
    import: {
      id: IMPORT_ID,
      import_key: 'imp-1',
      status: opts.importStatus ?? 'submitted',
      imported_at: '2026-12-30T10:00:00.000Z',
      submitted_at: '2026-12-30T11:00:00.000Z',
      rejected_at: null,
    },
    work: {
      id: WORK_ID,
      slug: 'demo-work',
      title_ru: 'Демо-работа',
      kind: 'manga',
      publication_status: opts.pubStatus ?? 'draft',
      metadata_review_status: 'pending_review',
      publication_year: 2026,
      genres: ['action', 'drama'],
      title_ru_status: 'editorially_verified',
      content_rating_status: 'verified_non_adult',
      content_rating_source: 'editorial_review',
    },
    sources: [
      {
        source_id: SOURCE_ID,
        source_key: 'src-1',
        source_name: 'Источник 1',
        reading_mode: 'hosted',
        language: 'ru',
        source_url: 'https://publisher.example.test/work',
        terms_url: 'https://publisher.example.test/terms',
        terms_review_status: 'pending_review',
        is_active: true,
      },
    ],
    chapters: [
      {
        chapter_id: CHAPTER_ID,
        chapter_key: 'ch-001',
        source_id: SOURCE_ID,
        chapter_number_text: '1',
        chapter_kind: 'hosted_pages',
        title_ru: 'Глава 1',
        published_at: '2026-12-29',
        availability: 'hidden',
        content_kind: 'pages',
        content_registered: true,
        verification: { id: VERIFICATION_ID, status: 'confirmed', rejection_code: null },
      },
    ],
    rights: [
      {
        right_id: RIGHT_PENDING,
        right_key: 'rt-1',
        permission: 'hosting',
        status: 'pending_review',
        chapters_all: true,
        territories: ['RU', 'WORLDWIDE'],
        valid_until: '2099-12-31',
      },
      {
        right_id: RIGHT_APPROVED,
        right_key: 'rt-2',
        permission: 'translation',
        status: 'approved',
        chapters_all: true,
        territories: ['RU'],
        valid_until: '2099-12-31',
        rights_holder: 'ООО Право',
        evidence_ref: 'https://docs.example.test/d.pdf',
        reviewed_at: '2026-12-30T09:00:00.000Z',
        reviewed_by: 'u-2',
      },
    ],
    pages: [
      {
        chapter_key: 'ch-001',
        chapter_id: CHAPTER_ID,
        page_number: 1,
        storage_path: 'comics/demo-work/ch-001/001.webp',
        sha256: 'a'.repeat(64),
        width: 800,
        height: 1200,
        format: 'webp',
        byte_size: 12345,
      },
    ],
  };
}

function installClient() {
  h.supabase = {
    auth: {
      getUser: async () => (h.user ? { data: { user: h.user }, error: null } : { data: { user: null }, error: { message: 'no session' } }),
    },
    rpc: async (name, args) => {
      h.rpcCalls.push({ name, args });
      if (name === 'comic_pipeline_whoami') return { data: h.whoamiData, error: null };
      const handler = h.rpcHandler;
      if (!handler) return { data: null, error: null };
      return await handler(name, args);
    },
  };
}

function setRoles(roles: string[], email = 'user@example.test') {
  h.user = { id: 'u-1', email };
  h.whoamiData = { user_id: 'u-1', roles };
}

function rpcNames(): string[] {
  return h.rpcCalls.map((c) => c.name);
}

function formActions(html: string): string[] {
  return [...html.matchAll(/<form[^>]*action="\/api\/admin\/comics\/([a-z-]+)"/g)].map((m) => m[1]);
}

function hiddenValues(html: string, name: string): string[] {
  return [...html.matchAll(new RegExp(`name="${name}" value="([^"]*)"`, 'g'))].map((m) => m[1]);
}

async function renderQueue(sp: Record<string, string | undefined> = {}): Promise<string> {
  const el = await AdminComicsQueuePage({ searchParams: Promise.resolve(sp) });
  return renderToStaticMarkup(el as React.ReactElement);
}

async function renderCard(
  importId: string,
  sp: Record<string, string | undefined> = {},
): Promise<string> {
  const el = await AdminComicsCardPage({
    params: Promise.resolve({ importId }),
    searchParams: Promise.resolve(sp),
  });
  return renderToStaticMarkup(el as React.ReactElement);
}

async function renderAudit(workId: string, sp: Record<string, string | undefined> = {}): Promise<string> {
  const el = await AdminComicsAuditPage({
    params: Promise.resolve({ workId }),
    searchParams: Promise.resolve(sp),
  });
  return renderToStaticMarkup(el as React.ReactElement);
}

beforeEach(() => {
  h.user = { id: 'u-1', email: 'user@example.test' };
  h.whoamiData = { user_id: 'u-1', roles: ['rights_reviewer'] };
  h.rpcCalls = [];
  h.rpcHandler = null;
  h.createServerSupabaseImpl = null;
  h.nav.redirect.mockClear();
  h.nav.forbidden.mockClear();
  h.nav.notFound.mockClear();
  installClient();
});

afterEach(() => {
  h.supabase = null;
  vi.clearAllMocks();
});

describe('loadComicsAdmin: доступ к /admin/comics (spec 8.1)', () => {
  it('нет Supabase (createServerSupabase → null) → redirect на /admin/login?next=…', async () => {
    h.createServerSupabaseImpl = async () => null;
    await expect(renderQueue()).rejects.toThrow('NEXT_REDIRECT:/admin/login?next=%2Fadmin%2Fcomics');
    expect(h.nav.redirect).toHaveBeenCalledWith('/admin/login?next=%2Fadmin%2Fcomics');
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('createServerSupabase бросает → тоже redirect', async () => {
    h.createServerSupabaseImpl = async () => {
      throw new Error('env missing');
    };
    await expect(renderQueue()).rejects.toThrow('NEXT_REDIRECT:/admin/login?next=%2Fadmin%2Fcomics');
  });

  it('нет сессии → redirect; whoami не вызывается', async () => {
    h.user = null;
    await expect(renderQueue()).rejects.toThrow('NEXT_REDIRECT:/admin/login?next=%2Fadmin%2Fcomics');
    expect(h.rpcCalls).toHaveLength(0);
  });

  it('getUser бросает → redirect', async () => {
    h.supabase!.auth.getUser = async () => {
      throw new Error('auth down');
    };
    await expect(renderQueue()).rejects.toThrow('NEXT_REDIRECT:/admin/login?next=%2Fadmin%2Fcomics');
  });

  it('сессия есть, ролей нет → forbidden() (403), очередь не запрашивается', async () => {
    setRoles([]);
    await expect(renderQueue()).rejects.toThrow('NEXT_FORBIDDEN');
    expect(rpcNames()).toEqual(['comic_pipeline_whoami']);
  });

  it('whoami вернул ошибку RPC → ролей нет → forbidden()', async () => {
    h.rpcCalls = [];
    h.rpcHandler = null;
    h.supabase!.rpc = async (name) => {
      h.rpcCalls.push({ name, args: undefined });
      if (name === 'comic_pipeline_whoami') return { data: null, error: { code: '42501', message: 'AUTH_REQUIRED' } };
      return { data: null, error: null };
    };
    await expect(renderQueue()).rejects.toThrow('NEXT_FORBIDDEN');
  });

  it('карточка: nextPath содержит importId в redirect', async () => {
    h.user = null;
    await expect(renderCard('not-a-uuid')).rejects.toThrow(
      `NEXT_REDIRECT:/admin/login?next=${encodeURIComponent('/admin/comics/not-a-uuid')}`,
    );
  });
});

describe('очередь /admin/comics', () => {
  it('operator: видит пояснение о ролях, comic_pipeline_queue НЕ вызывается, email в шапке', async () => {
    setRoles(['operator'], 'operator@example.test');
    const html = await renderQueue();
    expect(rpcNames()).toEqual(['comic_pipeline_whoami']);
    expect(html).toContain('operator@example.test');
    expect(html).toContain('Очередь импортов доступна ролям');
    expect(html).toContain('роли: Оператор');
    expect(html).not.toContain('/admin/comics?filter=');
  });

  it('rights_reviewer: comic_pipeline_queue({p_filter:"review", p_limit:100}) и таблица со ссылкой на карточку', async () => {
    h.rpcHandler = (name) => {
      if (name !== 'comic_pipeline_queue') return { data: null, error: null };
      return {
        data: {
          items: [
            {
              work_id: WORK_ID,
              import_id: IMPORT_ID,
              slug: 'demo-work',
              title_ru: 'Демо-работа',
              import_status: 'submitted',
              publication_status: 'draft',
              metadata_review_status: 'pending_review',
              rights_pending: 1,
              rights_approved: 1,
              rights_rejected: 0,
              terms_pending: 1,
              chapters_verified: 1,
              chapters_pending: 0,
              chapters_total: 1,
              updated_at: '2026-12-30T12:34:56.000Z',
            },
          ],
          total: 1,
        },
        error: null,
      };
    };
    const html = await renderQueue();
    expect(h.rpcCalls).toEqual([
      { name: 'comic_pipeline_whoami', args: undefined },
      { name: 'comic_pipeline_queue', args: { p_filter: 'review', p_limit: 100 } },
    ]);
    expect(html).toContain('Импорты (1)');
    expect(html).toContain('Демо-работа');
    expect(html).toContain(`href="/admin/comics/${IMPORT_ID}"`);
    expect(html).toContain('2026-12-30 12:34:56');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/admin/comics?filter=published"');
    expect(html).toContain('href="/admin/comics?filter=all"');
  });

  it('publisher + filter=published: p_filter=published; невалидный фильтр → review', async () => {
    setRoles(['publisher']);
    h.rpcHandler = () => ({ data: { items: [], total: 0 }, error: null });
    const html = await renderQueue({ filter: 'published' });
    expect(h.rpcCalls.at(-1)).toEqual({ name: 'comic_pipeline_queue', args: { p_filter: 'published', p_limit: 100 } });
    expect(html).toContain('Пусто — в этом фильтре импортов нет.');
    await renderQueue({ filter: 'evil' });
    expect(h.rpcCalls.at(-1)).toEqual({ name: 'comic_pipeline_queue', args: { p_filter: 'review', p_limit: 100 } });
    await renderQueue({ filter: 'all' });
    expect(h.rpcCalls.at(-1)).toEqual({ name: 'comic_pipeline_queue', args: { p_filter: 'all', p_limit: 100 } });
  });

  it('total больше items → «Импорты (1 из 5)»', async () => {
    h.rpcHandler = () => ({
      data: {
        items: [{ work_id: WORK_ID, import_id: IMPORT_ID, slug: 's', title_ru: 'Т', updated_at: null }],
        total: 5,
      },
      error: null,
    });
    const html = await renderQueue();
    expect(html).toContain('Импорты (1 из 5)');
  });

  it('ошибка RPC очереди → ErrorPanel с кодом (role=alert), без таблицы', async () => {
    h.rpcHandler = (name) =>
      name === 'comic_pipeline_queue'
        ? { data: null, error: { code: '42501', message: 'ROLE_REQUIRED', details: null } }
        : { data: null, error: null };
    const html = await renderQueue();
    expect(html).toContain('role="alert"');
    expect(html).toContain('ROLE_REQUIRED');
    expect(html).not.toContain('<table');
  });

  it('исключение RPC → ErrorPanel RPC_FAILED, сырой текст не пробрасывается', async () => {
    h.supabase!.rpc = async (name) => {
      h.rpcCalls.push({ name, args: undefined });
      if (name === 'comic_pipeline_whoami') return { data: h.whoamiData, error: null };
      throw new Error('secret_table boom');
    };
    const html = await renderQueue();
    expect(html).toContain('role="alert"');
    expect(html).toContain('RPC_FAILED');
    expect(html).not.toContain('secret_table');
  });

  it('flash=ok → сообщение об успехе с действием', async () => {
    h.rpcHandler = () => ({ data: { items: [], total: 0 }, error: null });
    const html = await renderQueue({ flash: 'ok', action: 'publish' });
    expect(html).toContain('role="status"');
    expect(html).toContain('Действие выполнено: publish.');
  });
});

describe('карточка импорта /admin/comics/[importId]', () => {
  it('невалидный uuid → notFound(); comic_import_view не вызывается', async () => {
    await expect(renderCard('not-a-uuid')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(rpcNames()).toEqual(['comic_pipeline_whoami']);
    expect(h.nav.notFound).toHaveBeenCalledTimes(1);
  });

  it('operator: данные видны, но ни одной формы действия нет', async () => {
    setRoles(['operator']);
    h.rpcHandler = (name, args) => {
      expect(name).toBe('comic_import_view');
      expect(args).toEqual({ p_import_id: IMPORT_ID });
      return { data: makeView(), error: null };
    };
    const html = await renderCard(IMPORT_ID);
    expect(formActions(html)).toEqual([]);
    expect(html).not.toContain('/api/admin/comics/');
    expect(html).toContain('Демо-работа');
    expect(html).toContain('demo-work · manga');
    expect(html).toContain('Импорт · Демо-работа');
    expect(html).toContain(`href="/admin/comics/audit/${WORK_ID}?import=${IMPORT_ID}"`);
    expect(html).toContain('Глава 1');
    expect(html).toContain('comics/demo-work/ch-001/001.webp');
    expect(html).toContain('ООО Право');
    expect(html).toContain('Источник 1 (src-1)');
    expect(html).not.toContain('Решение по импорту и публикации');
  });

  it('rights_reviewer (submitted, draft): reject-import, metadata, terms, rights(pending), revoke-right(approved)', async () => {
    setRoles(['rights_reviewer']);
    h.rpcHandler = () => ({ data: makeView(), error: null });
    const html = await renderCard(IMPORT_ID);
    expect(formActions(html)).toEqual(['reject-import', 'metadata', 'terms', 'rights', 'revoke-right']);
    // скрытые поля: import_id и уникальные request_key-UUID в каждой форме
    expect(hiddenValues(html, 'import_id').length).toBeGreaterThanOrEqual(5);
    expect(hiddenValues(html, 'import_id').every((v) => v === IMPORT_ID)).toBe(true);
    const keys = hiddenValues(html, 'request_key');
    expect(keys.length).toBe(formActions(html).length);
    expect(keys.every((k) => UUID_RE.test(k))).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
    // форма права привязана к pending-праву, отзыв — к approved
    expect(hiddenValues(html, 'right_id')).toEqual([RIGHT_PENDING, RIGHT_APPROVED]);
    // форма условий привязана к источнику
    expect(hiddenValues(html, 'source_id')).toEqual([SOURCE_ID]);
    // publisher-действий нет
    expect(formActions(html)).not.toContain('publish');
    expect(formActions(html)).not.toContain('withdraw');
  });

  it('publisher (submitted, draft): publish и revoke-right; модераторских форм нет', async () => {
    setRoles(['publisher']);
    h.rpcHandler = () => ({ data: makeView(), error: null });
    const html = await renderCard(IMPORT_ID);
    expect(formActions(html)).toEqual(['publish', 'revoke-right']);
    expect(hiddenValues(html, 'work_id')).toEqual([WORK_ID]);
    expect(hiddenValues(html, 'right_id')).toEqual([RIGHT_APPROVED]);
    expect(html).not.toContain('/api/admin/comics/metadata');
    expect(html).not.toContain('/api/admin/comics/terms');
    expect(html).not.toContain('/api/admin/comics/rights"');
    expect(html).not.toContain('/api/admin/comics/reject-import');
  });

  it('publisher (approved): withdraw вместо publish, кнопки «Опубликовать работу» нет', async () => {
    setRoles(['publisher']);
    h.rpcHandler = () => ({ data: makeView({ importStatus: 'submitted', pubStatus: 'approved' }), error: null });
    const html = await renderCard(IMPORT_ID);
    expect(formActions(html)).toEqual(['withdraw', 'revoke-right']);
    expect(html).not.toContain('Опубликовать работу');
    expect(html).toContain('Снять публикацию');
  });

  it('reject-import только для staged|submitted: при rejected импорта форма исчезает', async () => {
    setRoles(['rights_reviewer']);
    h.rpcHandler = () => ({ data: makeView({ importStatus: 'rejected' }), error: null });
    const html = await renderCard(IMPORT_ID);
    expect(formActions(html)).toEqual(['metadata', 'terms', 'rights', 'revoke-right']);
  });

  it('flash=ok → сообщение об успехе', async () => {
    h.rpcHandler = () => ({ data: makeView(), error: null });
    const html = await renderCard(IMPORT_ID, { flash: 'ok', action: 'metadata' });
    expect(html).toContain('role="status"');
    expect(html).toContain('Действие выполнено: metadata.');
  });

  it('ошибка comic_import_view → ErrorPanel с кодом, форм нет', async () => {
    h.rpcHandler = () => ({ data: null, error: { code: 'P0002', message: 'NOT_FOUND', details: 'import not found' } });
    const html = await renderCard(IMPORT_ID);
    expect(html).toContain('role="alert"');
    expect(html).toContain('NOT_FOUND');
    expect(html).toContain('import not found');
    expect(formActions(html)).toEqual([]);
    expect(html).not.toContain('Сводка');
  });

  it('неизвестная ошибка RPC → RPC_FAILED, сырой текст БД не попадает в HTML', async () => {
    h.rpcHandler = () => ({ data: null, error: { code: 'XX000', message: 'comic_pipeline_secret relation <script>alert(1)</script>' } });
    const html = await renderCard(IMPORT_ID);
    expect(html).toContain('RPC_FAILED');
    expect(html).not.toContain('comic_pipeline_secret');
    expect(html).not.toContain('<script>alert(1)</script>');
  });

  it('пустой view: секции «Источников нет», «Прав нет», «Глав нет», «Страниц нет»', async () => {
    setRoles(['operator']);
    h.rpcHandler = () => ({ data: {}, error: null });
    const html = await renderCard(IMPORT_ID);
    expect(html).toContain('Источников нет.');
    expect(html).toContain('Прав нет.');
    expect(html).toContain('Глав нет.');
    expect(html).toContain('Страниц нет (текстовые главы или пустой импорт).');
    expect(formActions(html)).toEqual([]);
  });
});

describe('журнал работы /admin/comics/audit/[workId]', () => {
  const events = [
    {
      id: 'e-2',
      entity_type: 'work',
      entity_id: WORK_ID,
      action: 'comic.publish',
      actor_key: 'a-2',
      actor_role: 'publisher',
      actor_display: 'Публикатор',
      request_key: 'req-key-2',
      from_state: { publication_status: 'draft' },
      to_state: { publication_status: 'approved' },
      reason: 'Готово к публикации',
      details: { chapters: 3 },
      created_at: '2026-12-30T13:00:00.000Z',
    },
    {
      id: 'e-1',
      entity_type: 'import',
      entity_id: IMPORT_ID,
      action: 'comic.stage_import',
      actor_key: 'a-1',
      actor_role: 'operator',
      actor_display: 'Оператор',
      request_key: 'req-key-1',
      from_state: null,
      to_state: { status: 'staged' },
      reason: null,
      details: null,
      created_at: '2026-12-30T10:00:00.000Z',
    },
  ];

  it('невалидный uuid → notFound(), comic_pipeline_audit не вызывается', async () => {
    await expect(renderAudit('bad')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(rpcNames()).toEqual(['comic_pipeline_whoami']);
  });

  it('вызывает comic_pipeline_audit({p_work_id, p_limit:100}) и рисует события в порядке RPC (новые сверху)', async () => {
    h.rpcHandler = (name, args) => {
      expect(name).toBe('comic_pipeline_audit');
      expect(args).toEqual({ p_work_id: WORK_ID, p_limit: 100 });
      return { data: { events }, error: null };
    };
    const html = await renderAudit(WORK_ID, { import: IMPORT_ID });
    expect(html).toContain('События (2, новые сверху)');
    const newIdx = html.indexOf('comic.publish');
    const oldIdx = html.indexOf('comic.stage_import');
    expect(newIdx).toBeGreaterThan(-1);
    expect(oldIdx).toBeGreaterThan(newIdx);
    expect(html).toContain('Публикатор (publisher, a-2)');
    expect(html).toContain('Готово к публикации');
    expect(html).toContain('req-key-2');
    expect(html).toContain('{&quot;chapters&quot;:3}');
    expect(html).toContain(`href="/admin/comics/${IMPORT_ID}"`);
    expect(html).toContain('← К карточке импорта');
  });

  it('?import=<uuid> → ссылка на карточку; невалидный import → ссылки нет', async () => {
    h.rpcHandler = () => ({ data: { events: [] }, error: null });
    const withImport = await renderAudit(WORK_ID, { import: IMPORT_ID });
    expect(withImport).toContain(`href="/admin/comics/${IMPORT_ID}"`);
    expect(withImport).toContain('← К карточке импорта');
    const badImport = await renderAudit(WORK_ID, { import: '../evil' });
    expect(badImport).not.toContain('К карточке импорта');
    expect(badImport).toContain('href="/admin/comics"');
  });

  it('событий нет → «Событий пока нет.»', async () => {
    h.rpcHandler = () => ({ data: { events: [] }, error: null });
    const html = await renderAudit(WORK_ID);
    expect(html).toContain('Событий пока нет.');
    expect(html).not.toContain('События (');
  });

  it('ошибка RPC → ErrorPanel с кодом', async () => {
    h.rpcHandler = () => ({ data: null, error: { code: '42501', message: 'ROLE_REQUIRED', details: null } });
    const html = await renderAudit(WORK_ID);
    expect(html).toContain('role="alert"');
    expect(html).toContain('ROLE_REQUIRED');
  });
});

describe('layout и метаданные', () => {
  it('layout рендерит навигацию и детей', () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminComicsLayout, null, React.createElement('p', null, 'контент')),
    );
    expect(html).toContain('href="/admin/comics"');
    expect(html).toContain('href="/admin"');
    expect(html).toContain('контент');
  });

  it('страницы: force-dynamic, noindex, заголовки', () => {
    for (const mod of [QueuePageMod, CardPageMod, AuditPageMod]) {
      const m = mod as unknown as { metadata: { robots: { index: boolean; follow: boolean }; title: string }; dynamic: string };
      expect(m.metadata.robots.index).toBe(false);
      expect(m.metadata.robots.follow).toBe(false);
      expect(m.metadata.title).toContain('Comics');
      expect(m.dynamic).toBe('force-dynamic');
    }
    const layout = LayoutMod as unknown as { metadata: { robots: { index: boolean; follow: boolean }; title: string } };
    expect(layout.metadata.robots.index).toBe(false);
    expect(layout.metadata.robots.follow).toBe(false);
    expect(layout.metadata.title).toContain('Comics');
  });
});