import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CliError,
  RpcCallError,
  SINGLE_UPLOAD_LIMIT,
  buildUploadPlan,
  canonicalJson,
  createRpcClient,
  formatError,
  loadState,
  normalizeText,
  parseArgs,
  resolveRequest,
  saveState,
  sha256Hex,
  summarizeImport,
  uploadObject,
  validateManifest,
  validateNormalizedText,
} from '../../scripts/comics/lib.mjs';
import { run } from '../../scripts/comics/cli.mjs';

const FAKE_TOKEN = 'jwt-operator-token-secret-value';
const FAKE_ANON = 'anon-key-value';
const SUPABASE_URL = 'https://staging.supabase.test';

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

function manifest(overrides: Record<string, any> = {}) {
  return {
    schema_version: 1,
    import_key: 'imp-2026-12-30',
    work: {
      internal_key: 'comic:direct:example',
      slug: 'example-comic',
      title_ru: 'Пример',
      kind: 'manga',
      description_ru: 'Описание',
      publication_year: 2026,
      publishing_status: 'ongoing',
      country_code: 'JP',
      genres: ['action'],
      cover_url: 'https://cdn.example.test/cover.webp',
      is_adult: false,
    },
    sources: [
      {
        source_key: 'src-main',
        source_name: 'Издатель',
        reading_mode: 'licensed_hosted',
        language: 'ru',
        source_url: 'https://publisher.example.test/work',
        terms_url: 'https://publisher.example.test/terms',
        attribution_text: '© Издатель',
      },
    ],
    chapters: [
      {
        chapter_key: 'ch-001',
        source_key: 'src-main',
        chapter_number_text: '1',
        chapter_kind: 'regular',
        chapter_number: 1,
        title_ru: 'Глава 1',
        published_at: '2026-12-01',
        content_kind: 'images',
        pages: [
          { page_number: 1, sha256: HEX_A, width: 1200, height: 1700, format: 'png', byte_size: 345678 },
          { page_number: 2, sha256: HEX_B, width: 1200, height: 1700, format: 'png', byte_size: 345679 },
        ],
      },
      {
        chapter_key: 'ch-002',
        source_key: 'src-main',
        chapter_number_text: '2',
        chapter_kind: 'regular',
        chapter_number: 2,
        content_kind: 'text',
        text: { format: 'markdown', sha256: HEX_A },
      },
    ],
    rights: [
      {
        right_key: 'r-metadata',
        permission: 'metadata',
        rights_holder: 'ООО «Правообладатель»',
        legal_basis: 'Договор №1',
        evidence_ref: 'https://docs.example.test/dogovor-1.pdf',
        valid_from: '2026-12-01',
        valid_until: '2099-12-31',
        territories: ['RU'],
        chapters_all: true,
        allowed_chapter_keys: [],
      },
      {
        right_key: 'r-translation',
        permission: 'translation',
        language: 'ru',
        rights_holder: 'ООО «Правообладатель»',
        legal_basis: 'Договор №1, п. 3.1',
        evidence_ref: 'https://docs.example.test/dogovor-1.pdf',
        valid_from: '2026-12-01',
        valid_until: '2099-12-31',
        territories: ['RU'],
        chapters_all: false,
        allowed_chapter_keys: ['ch-001', 'ch-002'],
      },
      {
        right_key: 'r-hosting',
        permission: 'hosting',
        source_key: 'src-main',
        rights_holder: 'ООО «Правообладатель»',
        legal_basis: 'Договор №1, п. 4.1',
        evidence_ref: 'https://docs.example.test/dogovor-1.pdf',
        valid_from: '2026-12-01',
        valid_until: '2099-12-31',
        territories: ['RU', 'WORLDWIDE'],
        chapters_all: true,
        allowed_chapter_keys: [],
      },
    ],
    ...overrides,
  };
}

function patch(base: any, fn: (copy: any) => void) {
  const copy = structuredClone(base);
  fn(copy);
  return copy;
}

describe('canonicalJson + sha256Hex', () => {
  it('сортирует ключи рекурсивно и не добавляет пробелов', () => {
    const value = { b: 1, a: { z: [3, { y: 2, x: 1 }], m: 'привет\n"x"' }, c: null, d: true };
    expect(canonicalJson(value)).toBe(
      '{"a":{"m":"привет\\n\\"x\\"","z":[3,{"x":1,"y":2}]},"b":1,"c":null,"d":true}',
    );
  });

  it('порядок вставки ключей не влияет на результат; undefined-значения опускаются', () => {
    const one = canonicalJson({ b: 1, a: 2, skip: undefined });
    const two = canonicalJson({ a: 2, b: 1 });
    expect(one).toBe(two);
    expect(one).toBe('{"a":2,"b":1}');
  });

  it('sha256Hex: вектор "abc" и UTF-8', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(sha256Hex('abc'));
    expect(sha256Hex('привет')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('normalizeText / validateNormalizedText (spec 4.3.8)', () => {
  it('снимает BOM, унифицирует переводы строк, оставляет ровно один \\n', () => {
    expect(normalizeText('\uFEFF# Заголовок\r\n\r\nТекст\r\r\n\n')).toBe('# Заголовок\n\nТекст\n');
    expect(normalizeText('строка')).toBe('строка\n');
    expect(normalizeText('a\n\n\n')).toBe('a\n');
  });

  it('отклоняет пустой/пробельный текст и запрещённые управляющие символы', () => {
    expect(validateNormalizedText(normalizeText('   \n'))).toMatch(/1\.\.2000000/);
    expect(validateNormalizedText(normalizeText('ok\u0007bell'))).toMatch(/control/);
    expect(validateNormalizedText(normalizeText('tab\tok\n'))).toBeNull();
    expect(validateNormalizedText(normalizeText('мягкий\u007Fdel'))).toMatch(/control/);
  });

  it('перевод строки не считается пробелом при btrim (как в PostgreSQL)', () => {
    expect(validateNormalizedText('\n')).toMatch(/1\.\.2000000/);
    expect(validateNormalizedText(' \n')).toMatch(/1\.\.2000000/);
    expect(validateNormalizedText('x\n')).toBeNull();
  });
});

describe('validateManifest', () => {
  it('валидный манифест проходит без замечаний', () => {
    expect(validateManifest(manifest())).toEqual([]);
    expect(validateManifest(manifest(), { today: '2026-12-30' })).toEqual([]);
  });

  it('текстовая глава без pages и с text проходит', () => {
    const m = patch(manifest(), (c) => {
      c.chapters = [c.chapters[1]];
      c.rights[1].chapters_all = true;
      c.rights[1].allowed_chapter_keys = [];
    });
    expect(validateManifest(m)).toEqual([]);
  });

  const cases: Array<[string, (c: any) => void, string]> = [
    ['schema_version != 1', (c) => (c.schema_version = 2), 'schema_version'],
    ['import_key с пробелом', (c) => (c.import_key = 'bad key'), 'import_key'],
    ['work.internal_key', (c) => (c.work.internal_key = 'Comic:Direct:Example'), 'work.internal_key'],
    ['slug', (c) => (c.work.slug = 'Bad_Slug'), 'work.slug'],
    ['title_ru пустой', (c) => (c.work.title_ru = '   '), 'work.title_ru'],
    ['kind=unknown', (c) => (c.work.kind = 'unknown'), 'work.kind'],
    ['is_adult=true', (c) => (c.work.is_adult = true), 'work.is_adult'],
    ['cover_url http', (c) => (c.work.cover_url = 'http://example.test/c.png'), 'work.cover_url'],
    ['publication_year 1800', (c) => (c.work.publication_year = 1800), 'work.publication_year'],
    ['sources пустой', (c) => (c.sources = []), 'sources'],
    ['source reading_mode', (c) => (c.sources[0].reading_mode = 'external_link'), 'sources[0].reading_mode'],
    ['source language', (c) => (c.sources[0].language = 'en'), 'sources[0].language'],
    ['source terms_url http', (c) => (c.sources[0].terms_url = 'http://x.test/t'), 'sources[0].terms_url'],
    ['duplicate source_key', (c) => c.sources.push({ ...c.sources[0] }), 'sources[1].source_key'],
    ['chapter_key duplicate', (c) => c.chapters.push({ ...c.chapters[1], chapter_number_text: '3' }), 'chapters[2].chapter_key'],
    ['chapter source_key unknown', (c) => (c.chapters[0].source_key = 'nope'), 'chapters[0].source_key'],
    ['regular chapter_number 0', (c) => (c.chapters[0].chapter_number = 0), 'chapters[0].chapter_number'],
    ['bonus chapter_number set', (c) => { c.chapters[0].chapter_kind = 'bonus'; }, 'chapters[0].chapter_number'],
    ['chapter_kind bad', (c) => (c.chapters[0].chapter_kind = 'filler'), 'chapters[0].chapter_kind'],
    ['published_at invalid', (c) => (c.chapters[0].published_at = '2026-02-30'), 'chapters[0].published_at'],
    ['pages empty', (c) => (c.chapters[0].pages = []), 'chapters[0].pages'],
    ['pages gap', (c) => (c.chapters[0].pages[1].page_number = 3), 'chapters[0].pages'],
    ['page duplicate number', (c) => (c.chapters[0].pages[1].page_number = 1), 'chapters[0].pages[1].page_number'],
    ['page storage_path запрещён', (c) => (c.chapters[0].pages[0].storage_path = 'comics/x.png'), 'chapters[0].pages[0]'],
    ['page sha256 uppercase', (c) => (c.chapters[0].pages[0].sha256 = 'A'.repeat(64)), 'chapters[0].pages[0].sha256'],
    ['page format svg', (c) => (c.chapters[0].pages[0].format = 'svg'), 'chapters[0].pages[0].format'],
    ['page byte_size 0', (c) => (c.chapters[0].pages[0].byte_size = 0), 'chapters[0].pages[0].byte_size'],
    ['page byte_size > 20MiB', (c) => (c.chapters[0].pages[0].byte_size = 20_971_521), 'chapters[0].pages[0].byte_size'],
    ['page width 0', (c) => (c.chapters[0].pages[0].width = 0), 'chapters[0].pages[0].width'],
    ['text chapter with pages', (c) => (c.chapters[1].pages = [{ page_number: 1 }]), 'chapters[1].pages'],
    ['text format html', (c) => (c.chapters[1].text.format = 'html'), 'chapters[1].text.format'],
    ['text sha256 bad', (c) => (c.chapters[1].text.sha256 = 'xyz'), 'chapters[1].text.sha256'],
    ['rights пустой', (c) => (c.rights = []), 'rights'],
    ['right duplicate key', (c) => c.rights.push({ ...c.rights[0] }), 'rights[3].right_key'],
    ['permission embed запрещён', (c) => (c.rights[0].permission = 'embed'), 'rights[0].permission'],
    ['valid_until в прошлом', (c) => { c.rights[0].valid_until = '2020-01-01'; c.rights[0].valid_from = null; }, 'rights[0].valid_until'],
    ['valid_until < valid_from', (c) => { c.rights[0].valid_from = '2099-12-01'; c.rights[0].valid_until = '2099-01-01'; }, 'rights[0].valid_until'],
    ['territories duplicate', (c) => (c.rights[0].territories = ['RU', 'RU']), 'rights[0].territories'],
    ['territories bad code', (c) => (c.rights[0].territories = ['US']), 'rights[0].territories'],
    ['hosting без source_key', (c) => delete c.rights[2].source_key, 'rights[2].source_key'],
    ['metadata с source_key', (c) => (c.rights[0].source_key = 'src-main'), 'rights[0].source_key'],
    ['translation language en', (c) => (c.rights[1].language = 'en'), 'rights[1].language'],
    ['translation chapters_all=false без allowed', (c) => (c.rights[1].allowed_chapter_keys = []), 'rights[1].allowed_chapter_keys'],
    ['allowed_chapter_keys unknown', (c) => (c.rights[1].allowed_chapter_keys = ['ch-001', 'ch-999']), 'rights[1].allowed_chapter_keys'],
    ['evidence_ref пустой', (c) => (c.rights[0].evidence_ref = '  '), 'rights[0].evidence_ref'],
  ];

  for (const [name, mutate, expectedPath] of cases) {
    it(`отклоняет: ${name} → ${expectedPath}`, () => {
      const issues = validateManifest(patch(manifest(), mutate), { today: '2026-12-30' });
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.map((i: any) => i.path)).toContain(expectedPath);
    });
  }

  it('требует metadata и translation права и hosting для источника главы', () => {
    const noMeta = patch(manifest(), (c) => (c.rights = c.rights.filter((r: any) => r.permission !== 'metadata')));
    expect(validateManifest(noMeta).map((i: any) => [i.path, i.message])).toContainEqual(['rights', 'metadata right is required']);
    const noTrans = patch(manifest(), (c) => (c.rights = c.rights.filter((r: any) => r.permission !== 'translation')));
    expect(validateManifest(noTrans).map((i: any) => i.message)).toContain('translation right is required');
    const noHosting = patch(manifest(), (c) => (c.rights = c.rights.filter((r: any) => r.permission !== 'hosting')));
    expect(validateManifest(noHosting).map((i: any) => i.message)).toContain('hosting right is required for source src-main');
  });

  it('отклоняет манифест больше 262144 байт', () => {
    const big = patch(manifest(), (c) => (c.work.description_ru = 'x'.repeat(300_000)));
    expect(validateManifest(big).map((i: any) => i.path)).toContain('manifest');
  });
});

describe('parseArgs + resolveRequest + state', () => {
  it('разбирает флаги, --k=v и позиционную команду', () => {
    expect(parseArgs(['stage', '--manifest', 'm.json', '--request-key=rk-1', '--flag'])).toEqual({
      command: 'stage',
      positional: [],
      flags: { manifest: 'm.json', 'request-key': 'rk-1', flag: true },
    });
    expect(parseArgs([])).toEqual({ command: '', positional: [], flags: {} });
  });

  it('resolveRequest: новый ключ, повтор с тем же телом, новый ключ при другом теле, явный ключ', () => {
    const state: any = { requests: {} };
    let n = 0;
    const gen = () => `key-${++n}`;
    const first = resolveRequest(state, 'op', 'hash-1', undefined, gen);
    expect(first).toEqual({ key: 'key-1', hash: 'hash-1', reused: false });
    const retry = resolveRequest(state, 'op', 'hash-1', undefined, gen);
    expect(retry).toEqual({ key: 'key-1', hash: 'hash-1', reused: true });
    const changed = resolveRequest(state, 'op', 'hash-2', undefined, gen);
    expect(changed).toEqual({ key: 'key-2', hash: 'hash-2', reused: false });
    const explicit = resolveRequest(state, 'op', 'hash-2', 'my-key', gen);
    expect(explicit).toEqual({ key: 'my-key', hash: 'hash-2', reused: false });
    expect(resolveRequest(state, 'op', 'hash-2', undefined, gen).key).toBe('my-key');
  });

  it('loadState/saveState: читает и пишет файл состояния, битый JSON → пустое состояние', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comics-cli-'));
    try {
      expect(loadState(fs, dir, 'imp-1')).toEqual({ requests: {} });
      saveState(fs, dir, 'imp-1', { requests: { submit: { key: 'k', hash: 'h' } } });
      expect(loadState(fs, dir, 'imp-1').requests.submit.key).toBe('k');
      fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
      expect(loadState(fs, dir, 'bad')).toEqual({ requests: {} });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createRpcClient (PostgREST, offline fetch)', () => {
  it('вызывает /rest/v1/rpc/<name> с apikey и Bearer-токеном и возвращает JSON', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ import_id: 'imp-1' }), { status: 200 }));
    const client = createRpcClient({ url: SUPABASE_URL + '/', anonKey: FAKE_ANON, token: FAKE_TOKEN, fetchImpl });
    const result = await client.rpc('comic_stage_import', { p_manifest: { a: 1 }, p_request_key: 'rk' });
    expect(result).toEqual({ import_id: 'imp-1' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${SUPABASE_URL}/rest/v1/rpc/comic_stage_import`);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['apikey']).toBe(FAKE_ANON);
    expect(headers['Authorization']).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({ p_manifest: { a: 1 }, p_request_key: 'rk' });
  });

  it('ошибка RPC → RpcCallError с code/details/httpStatus и человекочитаемым форматом', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ code: 'MANIFEST_INVALID', message: 'MANIFEST_INVALID', details: 'work.slug' }), {
          status: 400,
        }),
    );
    const client = createRpcClient({ url: SUPABASE_URL, anonKey: FAKE_ANON, token: FAKE_TOKEN, fetchImpl });
    await expect(client.rpc('comic_stage_import', {})).rejects.toMatchObject({
      name: 'RpcCallError',
      code: 'MANIFEST_INVALID',
      details: 'work.slug',
      httpStatus: 400,
    });
    try {
      await client.rpc('comic_stage_import', {});
    } catch (e) {
      expect(e).toBeInstanceOf(RpcCallError);
      const text = formatError(e);
      expect(text).toContain('RPC error MANIFEST_INVALID');
      expect(text).toContain('work.slug');
      expect(formatError(new RpcCallError('REQUEST_KEY_CONFLICT', 'REQUEST_KEY_CONFLICT', null, 409))).toContain('новый ключ');
    }
  });

  it('сетевая ошибка → CliError с network=true; пустой ответ 200 → null', async () => {
    const failing = createRpcClient({
      url: SUPABASE_URL,
      anonKey: FAKE_ANON,
      token: FAKE_TOKEN,
      fetchImpl: vi.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    });
    await expect(failing.rpc('x', {})).rejects.toMatchObject({ name: 'CliError', network: true });
    const empty = createRpcClient({
      url: SUPABASE_URL,
      anonKey: FAKE_ANON,
      token: FAKE_TOKEN,
      fetchImpl: vi.fn(async () => new Response(null, { status: 204 })),
    });
    await expect(empty.rpc('x', {})).resolves.toBeNull();
  });
});

describe('uploadObject: single (<= 6 MiB) и TUS (> 6 MiB)', () => {
  it('маленький файл: POST /storage/v1/object/comic-pages/<path>, x-upsert: false, JWT оператора', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ Key: 'comic-pages/x' }), { status: 200 }));
    const result = await uploadObject({
      url: SUPABASE_URL,
      anonKey: FAKE_ANON,
      token: FAKE_TOKEN,
      objectName: 'comics/w/c/i/1-abc.png',
      bytes,
      format: 'png',
      fetchImpl,
    });
    expect(result.method).toBe('single');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${SUPABASE_URL}/storage/v1/object/comic-pages/comics/w/c/i/1-abc.png`);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-upsert']).toBe('false');
    expect(headers['Content-Type']).toBe('image/png');
    expect(headers['Authorization']).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(headers['apikey']).toBe(FAKE_ANON);
  });

  it('ошибка Storage → CliError с httpStatus (409 = объект уже существует)', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }), { status: 409 }),
    );
    await expect(
      uploadObject({
        url: SUPABASE_URL,
        anonKey: FAKE_ANON,
        token: FAKE_TOKEN,
        objectName: 'comics/a.png',
        bytes: new Uint8Array([1]),
        format: 'png',
        fetchImpl,
      }),
    ).rejects.toMatchObject({ name: 'CliError', httpStatus: 409 });
  });

  it('большой файл (> 6 MiB): TUS create + PATCH чанками, metadata base64, upsert=false', async () => {
    const total = SINGLE_UPLOAD_LIMIT + 10;
    const bytes = new Uint8Array(total);
    bytes.fill(7);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      if (init.method === 'POST') {
        return new Response(null, { status: 201, headers: { Location: '/storage/v1/upload/resumable/sign-123' } });
      }
      const offset = Number((init.headers as Record<string, string>)['upload-offset']);
      const len = (init.body as Uint8Array).length;
      return new Response(null, { status: 204, headers: { 'Upload-Offset': String(offset + len) } });
    });
    const result = await uploadObject({
      url: SUPABASE_URL,
      anonKey: FAKE_ANON,
      token: FAKE_TOKEN,
      objectName: 'comics/w/c/i/1-abc.webp',
      bytes,
      format: 'webp',
      fetchImpl,
    });
    expect(result.method).toBe('tus');
    expect(calls).toHaveLength(3);
    const create = calls[0];
    expect(create.url).toBe(`${SUPABASE_URL}/storage/v1/upload/resumable`);
    const ch = create.init.headers as Record<string, string>;
    expect(ch['tus-resumable']).toBe('1.0.0');
    expect(ch['upload-length']).toBe(String(total));
    expect(ch['x-upsert']).toBe('false');
    expect(ch['Authorization']).toBe(`Bearer ${FAKE_TOKEN}`);
    const meta = Object.fromEntries(
      ch['upload-metadata'].split(',').map((pair: string) => {
        const [k, v] = pair.split(' ');
        return [k, Buffer.from(v, 'base64').toString('utf8')];
      }),
    );
    expect(meta).toEqual({
      bucketName: 'comic-pages',
      objectName: 'comics/w/c/i/1-abc.webp',
      contentType: 'image/webp',
    });
    const patch1 = calls[1];
    expect(patch1.url).toBe(`${SUPABASE_URL}/storage/v1/upload/resumable/sign-123`);
    expect(patch1.init.method).toBe('PATCH');
    expect((patch1.init.headers as Record<string, string>)['upload-offset']).toBe('0');
    expect((patch1.init.headers as Record<string, string>)['Content-Type']).toBe('application/offset+octet-stream');
    expect((patch1.init.body as Uint8Array).length).toBe(SINGLE_UPLOAD_LIMIT);
    const patch2 = calls[2];
    expect((patch2.init.headers as Record<string, string>)['upload-offset']).toBe(String(SINGLE_UPLOAD_LIMIT));
    expect((patch2.init.body as Uint8Array).length).toBe(10);
  });

  it('неподдерживаемый формат → CliError', async () => {
    await expect(
      uploadObject({
        url: SUPABASE_URL,
        anonKey: FAKE_ANON,
        token: FAKE_TOKEN,
        objectName: 'x',
        bytes: new Uint8Array([1]),
        format: 'gif',
        fetchImpl: vi.fn(),
      }),
    ).rejects.toMatchObject({ name: 'CliError', exitCode: 2 });
  });
});

describe('buildUploadPlan / summarizeImport', () => {
  const view = {
    import: { id: 'imp-1', import_key: 'k', status: 'submitted', manifest_sha256: HEX_A },
    work: { id: 'work-1', slug: 'example-comic', title_ru: 'Пример', publication_status: 'draft', metadata_review_status: 'approved' },
    sources: [{ source_key: 'src-main', source_name: 'Издатель', terms_review_status: 'approved', is_active: true }],
    rights: [
      { right_key: 'r1', status: 'approved' },
      { right_key: 'r2', status: 'pending_review' },
    ],
    chapters: [
      {
        chapter_id: 'ch-uuid-1',
        chapter_key: 'ch-001',
        content_kind: 'images',
        content_registered: false,
        availability: 'hidden',
        verification: { id: 'ver-1', status: 'pending', rejection_code: null },
      },
    ],
    pages: [
      { chapter_key: 'ch-001', chapter_id: 'ch-uuid-1', page_number: 2, storage_path: 'comics/w/c/i/2-b.png', format: 'png', byte_size: 20, sha256: HEX_B },
      { chapter_key: 'ch-001', chapter_id: 'ch-uuid-1', page_number: 1, storage_path: 'comics/w/c/i/1-a.png', format: 'png', byte_size: 10, sha256: HEX_A },
    ],
  };

  it('группирует страницы по главам с верификацией', () => {
    const groups = buildUploadPlan(view);
    expect(groups).toHaveLength(1);
    expect(groups[0].chapter_id).toBe('ch-uuid-1');
    expect(groups[0].verification).toEqual({ id: 'ver-1', status: 'pending', rejection_code: null });
    expect(groups[0].pages.map((p: any) => p.page_number)).toEqual([2, 1]);
    expect(buildUploadPlan(view, 'nope')).toEqual([]);
  });

  it('summarizeImport считает статусы прав и глав', () => {
    const s = summarizeImport(view);
    expect(s.import.id).toBe('imp-1');
    expect(s.rights).toEqual({ total: 2, pending: 1, approved: 1, rejected: 0 });
    expect(s.chapters[0]).toMatchObject({ chapter_key: 'ch-001', verification: { id: 'ver-1', status: 'pending' } });
  });
});

/* ------------------------------------------------------------------ */
/* End-to-end offline runs of run() with a fake fetch                  */
/* ------------------------------------------------------------------ */

type Call = { url: string; method: string; headers: Record<string, string>; body: any };

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeHarness() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'comics-cli-e2e-'));
  const calls: Call[] = [];
  const routes: Array<(c: Call) => Response | null> = [];
  const fetchImpl = vi.fn(async (input: any, init: any = {}) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k] = String(v);
    const call: Call = { url: String(input), method: init.method ?? 'GET', headers, body: init.body };
    calls.push(call);
    for (const route of routes) {
      const res = route(call);
      if (res) return res;
    }
    throw new Error('unexpected fetch: ' + call.url);
  });
  const env = {
    COMICS_OPERATOR_ACCESS_TOKEN: FAKE_TOKEN,
    NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: FAKE_ANON,
    ANINOVA_BASE_URL: 'https://aninova.test',
  };
  const outputs: string[] = [];
  const errors: string[] = [];
  const runCli = (argv: string[], envOverride: Record<string, string> = {}) =>
    run(argv, {
      env: { ...env, ...envOverride },
      cwd,
      stdout: (l: string) => outputs.push(l),
      stderr: (l: string) => errors.push(l),
      fetchImpl,
    });
  return { cwd, calls, routes, fetchImpl, runCli, outputs, errors };
}

describe('cli run(): сквозные сценарии с фейковым fetch', () => {
  let h: ReturnType<typeof makeHarness>;

  beforeEach(() => {
    h = makeHarness();
  });
  afterEach(() => {
    fs.rmSync(h.cwd, { recursive: true, force: true });
  });

  it('help и неизвестная команда', async () => {
    expect(await h.runCli(['help'])).toBe(0);
    expect(h.outputs.join('\n')).toContain('stage --manifest');
    expect(await h.runCli(['bogus'])).toBe(2);
    expect(h.errors.join('\n')).toContain('unknown command');
  });

  it('stage: сетевой сбой → ключ сохранён; повтор переиспользует ключ; другой манифест → новый ключ', async () => {
    const m = manifest();
    const file = path.join(h.cwd, 'manifest.json');
    fs.writeFileSync(file, JSON.stringify(m, null, 2));

    /* 1) сетевой сбой */
    h.fetchImpl.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await h.runCli(['stage', '--manifest', file])).toBe(1);
    expect(h.errors.join('\n')).toContain('network error calling comic_stage_import');
    const stageIndexKey = () => {
      const files = fs.readdirSync(path.join(h.cwd, '.comics-state'));
      expect(files).toContain('_stage.json');
      return JSON.parse(fs.readFileSync(path.join(h.cwd, '.comics-state', '_stage.json'), 'utf8'));
    };
    const firstKey = stageIndexKey().requests.stage.key;
    expect(firstKey).toMatch(/^[0-9a-f-]{36}$/);

    /* 2) повтор с тем же манифестом → тот же request_key */
    h.routes.push((c) => {
      if (c.url.endsWith('/rest/v1/rpc/comic_stage_import')) {
        return jsonResponse(200, { import_id: 'imp-uuid-1', work_id: 'work-uuid-1', status: 'staged', request_key: firstKey, deduped: true });
      }
      return null;
    });
    expect(await h.runCli(['stage', '--manifest', file])).toBe(0);
    const stageCalls = h.calls.filter((c) => c.url.endsWith('/rpc/comic_stage_import'));
    expect(stageCalls).toHaveLength(1);
    expect(JSON.parse(stageCalls[0].body).p_request_key).toBe(firstKey);
    expect(h.outputs.join('\n')).toContain('import_id: imp-uuid-1');
    expect(h.outputs.join('\n')).toContain('work_id: work-uuid-1');
    expect(h.outputs.join('\n')).toContain('deduped: true');

    /* состояние импорта: сохраняет манифест, sha, текстовые дескрипторы, ключ, без токена */
    const stateRaw = fs.readFileSync(path.join(h.cwd, '.comics-state', 'imp-uuid-1.json'), 'utf8');
    expect(stateRaw).not.toContain(FAKE_TOKEN);
    const state = JSON.parse(stateRaw);
    expect(state.manifest_path).toBe(file);
    expect(state.canonical_sha256).toBe(sha256Hex(canonicalJson(m)));
    expect(state.text_chapters).toEqual({ 'ch-002': { format: 'markdown', sha256: HEX_A } });
    expect(state.requests.stage.key).toBe(firstKey);

    /* 3) изменённый манифест → новый ключ */
    const changed = patch(m, (c) => (c.work.title_ru = 'Другой заголовок'));
    fs.writeFileSync(file, JSON.stringify(changed));
    expect(await h.runCli(['stage', '--manifest', file])).toBe(0);
    const again = h.calls.filter((c) => c.url.endsWith('/rpc/comic_stage_import'));
    expect(JSON.parse(again.at(-1)!.body).p_request_key).not.toBe(firstKey);
  });

  it('stage: невалидный манифест → exit 2 без сетевых вызовов', async () => {
    const file = path.join(h.cwd, 'bad.json');
    fs.writeFileSync(file, JSON.stringify(patch(manifest(), (c) => (c.work.is_adult = true))));
    expect(await h.runCli(['stage', '--manifest', file])).toBe(2);
    expect(h.errors.join('\n')).toContain('MANIFEST_INVALID work.is_adult');
    expect(h.calls).toHaveLength(0);
  });

  it('stage: --request-key задаёт ключ явно; без токена → exit 2', async () => {
    const file = path.join(h.cwd, 'manifest.json');
    fs.writeFileSync(file, JSON.stringify(manifest()));
    h.routes.push((c) =>
      c.url.endsWith('/rpc/comic_stage_import')
        ? jsonResponse(200, { import_id: 'imp-2', work_id: 'work-2', status: 'staged', request_key: 'explicit-key-1', deduped: false })
        : null,
    );
    expect(await h.runCli(['stage', '--manifest', file, '--request-key', 'explicit-key-1'])).toBe(0);
    expect(JSON.parse(h.calls[0].body).p_request_key).toBe('explicit-key-1');
    const callsBefore = h.calls.length;
    expect(await h.runCli(['stage', '--manifest', file], { COMICS_OPERATOR_ACCESS_TOKEN: '' })).toBe(2);
    expect(h.calls.length).toBe(callsBefore);
    expect(h.errors.join('\n')).toContain('operator access token is required');
  });

  it('submit и request-verification: ключи переиспользуются на повторе', async () => {
    h.routes.push((c) => {
      if (c.url.endsWith('/rpc/comic_import_view')) {
        return jsonResponse(200, {
          import: { id: 'imp-1', status: 'staged' },
          work: { id: 'work-1', slug: 'example-comic' },
          chapters: [
            { chapter_id: 'ch-uuid-1', chapter_key: 'ch-001', content_kind: 'images', content_registered: false, verification: null },
            { chapter_id: 'ch-uuid-2', chapter_key: 'ch-002', content_kind: 'text', content_registered: false, verification: null },
          ],
          pages: [],
          rights: [],
          sources: [],
        });
      }
      if (c.url.endsWith('/rpc/comic_submit_import')) {
        return jsonResponse(200, { status: 'submitted', submitted_at: '2026-12-30T10:00:00Z', deduped: false });
      }
      if (c.url.endsWith('/rpc/comic_request_page_verification')) {
        return jsonResponse(200, { verification_request_id: 'ver-uuid-1', chapter_id: 'ch-uuid-1', status: 'pending', reused: false, deduped: false });
      }
      return null;
    });

    expect(await h.runCli(['submit', '--import', 'imp-1'])).toBe(0);
    const submit1 = h.calls.filter((c) => c.url.endsWith('/rpc/comic_submit_import'))[0];
    const key1 = JSON.parse(submit1.body).p_request_key;
    expect(h.outputs.join('\n')).toContain('status: submitted');

    expect(await h.runCli(['submit', '--import', 'imp-1'])).toBe(0);
    const submit2 = h.calls.filter((c) => c.url.endsWith('/rpc/comic_submit_import'))[1];
    expect(JSON.parse(submit2.body).p_request_key).toBe(key1);

    expect(await h.runCli(['request-verification', '--import', 'imp-1', '--chapter', 'ch-001'])).toBe(0);
    const rv1 = h.calls.filter((c) => c.url.endsWith('/rpc/comic_request_page_verification'))[0];
    const rvBody = JSON.parse(rv1.body);
    expect(rvBody.p_chapter_id).toBe('ch-uuid-1');
    expect(h.outputs.join('\n')).toContain('verification_request_id: ver-uuid-1');

    /* повтор того же запроса (верификация ещё pending) → тот же ключ */
    expect(await h.runCli(['request-verification', '--import', 'imp-1', '--chapter', 'ch-001'])).toBe(0);
    const rv2 = h.calls.filter((c) => c.url.endsWith('/rpc/comic_request_page_verification'))[1];
    expect(JSON.parse(rv2.body).p_request_key).toBe(rvBody.p_request_key);

    /* неизвестная глава → exit 2 */
    expect(await h.runCli(['request-verification', '--import', 'imp-1', '--chapter', 'missing'])).toBe(2);
    expect(h.errors.join('\n')).toContain('not found in import');
  });

  it('upload: проверяет локальные файлы против плана, грузит по storage_path только при pending-верификации', async () => {
    const pageBytes = new TextEncoder().encode('page-one-bytes');
    const pageHash = sha256Hex(pageBytes);
    const chaptersDir = path.join(h.cwd, 'ch-001');
    fs.mkdirSync(chaptersDir, { recursive: true });
    fs.writeFileSync(path.join(chaptersDir, '1.png'), pageBytes);

    let verification: any = { id: 'ver-uuid-1', status: 'pending', rejection_code: null };
    h.routes.push((c) => {
      if (c.url.endsWith('/rpc/comic_import_view')) {
        return jsonResponse(200, {
          import: { id: 'imp-1', status: 'submitted' },
          work: { id: 'work-1' },
          chapters: [{ chapter_id: 'ch-uuid-1', chapter_key: 'ch-001', content_kind: 'images', content_registered: false, verification }],
          pages: [
            {
              chapter_key: 'ch-001',
              chapter_id: 'ch-uuid-1',
              page_number: 1,
              storage_path: 'comics/work-uuid-1/ch-uuid-1/imp-1/1-' + pageHash + '.png',
              format: 'png',
              byte_size: pageBytes.length,
              sha256: pageHash,
            },
          ],
          rights: [],
          sources: [],
        });
      }
      if (c.url.startsWith(`${SUPABASE_URL}/storage/v1/object/comic-pages/`)) {
        return jsonResponse(200, { Key: 'ok' });
      }
      return null;
    });

    /* нет pending-верификации → ошибка, загрузки нет */
    verification = { id: 'ver-old', status: 'confirmed', rejection_code: null };
    expect(await h.runCli(['upload', '--import', 'imp-1'], { COMICS_STATE_DIR: '.comics-state' })).toBe(1);
    expect(h.errors.join('\n')).toContain('no pending verification request');
    expect(h.calls.some((c) => c.url.includes('/storage/v1/object/'))).toBe(false);

    /* pending есть, но файла нет → ошибка */
    verification = { id: 'ver-uuid-1', status: 'pending', rejection_code: null };
    fs.renameSync(chaptersDir, path.join(h.cwd, 'elsewhere'));
    expect(await h.runCli(['upload', '--import', 'imp-1'])).toBe(1);
    expect(h.errors.join('\n')).toContain('missing page file');
    fs.renameSync(path.join(h.cwd, 'elsewhere'), chaptersDir);

    /* файл не совпадает с манифестом → ошибка */
    fs.writeFileSync(path.join(chaptersDir, '1.png'), new TextEncoder().encode('tampered-bytes'));
    expect(await h.runCli(['upload', '--import', 'imp-1'])).toBe(1);
    expect(h.errors.join('\n')).toContain('does not match manifest');
    expect(h.calls.some((c) => c.url.includes('/storage/v1/object/'))).toBe(false);

    /* корректный файл → загрузка по storage_path из плана, upsert=false, JWT оператора */
    fs.writeFileSync(path.join(chaptersDir, '1.png'), pageBytes);
    expect(await h.runCli(['upload', '--import', 'imp-1'])).toBe(0);
    const put = h.calls.find((c) => c.url.includes('/storage/v1/object/'));
    expect(put).toBeTruthy();
    expect(put!.url).toBe(`${SUPABASE_URL}/storage/v1/object/comic-pages/comics/work-uuid-1/ch-uuid-1/imp-1/1-${pageHash}.png`);
    expect(put!.headers['x-upsert']).toBe('false');
    expect(put!.headers['Authorization']).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(h.outputs.join('\n')).toContain('uploaded [single]');
  });

  it('verify: вызывает /api/comics/pipeline/verify-content с Bearer-токеном, печатает итог, не светит токен', async () => {
    h.routes.push((c) => {
      if (c.url === 'https://aninova.test/api/comics/pipeline/verify-content') {
        return jsonResponse(200, { status: 'confirmed', verification_id: 'ver-uuid-1', chapter_id: 'ch-uuid-1', page_count: 2 });
      }
      return null;
    });
    expect(await h.runCli(['verify', '--verification', 'ver-uuid-1'])).toBe(0);
    const call = h.calls[0];
    expect(call.method).toBe('POST');
    expect(call.headers['Authorization']).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(JSON.parse(call.body)).toEqual({ verification_id: 'ver-uuid-1' });
    const text = h.outputs.join('\n');
    expect(text).toContain('status: confirmed');
    expect(text).toContain('page_count: 2');
    expect(text).not.toContain(FAKE_TOKEN);

    /* rejected → ненулевой код выхода */
    h.routes.length = 0;
    h.routes.push(() => jsonResponse(200, { status: 'rejected', code: 'CONTENT_REJECTED', verification_id: 'ver-uuid-1', chapter_id: 'ch-uuid-1', mismatches: 1 }));
    expect(await h.runCli(['verify', '--verification', 'ver-uuid-1'])).toBe(1);
    expect(h.outputs.join('\n')).toContain('mismatches: 1');

    /* ошибка route → RpcCallError-формат */
    h.routes.length = 0;
    h.routes.push(() => jsonResponse(409, { error: 'INVALID_STATE', detail: 'pages already registered' }));
    expect(await h.runCli(['verify', '--verification', 'ver-uuid-1'])).toBe(1);
    expect(h.errors.join('\n')).toContain('INVALID_STATE');
  });

  it('register-text: несовпадение sha256 с манифестом → exit 1 без RPC; совпадение → отправляет исходный текст', async () => {
    const original = '\uFEFF# Глава 2\r\n\r\nТекст главы.\r\n';
    const normalized = normalizeText(original);
    const sha = sha256Hex(normalized);
    const file = path.join(h.cwd, 'ch2.md');
    fs.writeFileSync(file, original);

    /* state после stage: дескриптор текста с ожидаемым sha256 */
    saveState(fs, path.join(h.cwd, '.comics-state'), 'imp-1', {
      import_id: 'imp-1',
      manifest_path: path.join(h.cwd, 'manifest.json'),
      text_chapters: { 'ch-002': { format: 'markdown', sha256: HEX_A } },
      requests: {},
    });

    h.routes.push((c) => {
      if (c.url.endsWith('/rpc/comic_import_view')) {
        return jsonResponse(200, {
          import: { id: 'imp-1', status: 'submitted' },
          work: { id: 'work-1' },
          chapters: [{ chapter_id: 'ch-uuid-2', chapter_key: 'ch-002', content_kind: 'text', content_registered: false, verification: null }],
          pages: [],
          rights: [],
          sources: [],
        });
      }
      if (c.url.endsWith('/rpc/comic_register_text')) {
        return jsonResponse(200, {
          text_id: 'text-uuid-1',
          chapter_id: 'ch-uuid-2',
          format: 'markdown',
          sha256: sha,
          char_count: normalized.length,
          deduped: false,
        });
      }
      return null;
    });

    /* manifest ждёт HEX_A — файл не совпадает → локальный отказ, RPC не вызван */
    expect(await h.runCli(['register-text', '--import', 'imp-1', '--chapter', 'ch-002', '--file', file])).toBe(1);
    expect(h.errors.join('\n')).toContain('does not match manifest');
    expect(h.calls.some((c) => c.url.endsWith('/rpc/comic_register_text'))).toBe(false);

    /* исправляем дескриптор в state на фактический sha → RPC вызывается с ИСХОДНЫМ текстом и форматом из state */
    saveState(fs, path.join(h.cwd, '.comics-state'), 'imp-1', {
      import_id: 'imp-1',
      manifest_path: path.join(h.cwd, 'manifest.json'),
      text_chapters: { 'ch-002': { format: 'markdown', sha256: sha } },
      requests: {},
    });
    expect(await h.runCli(['register-text', '--import', 'imp-1', '--chapter', 'ch-002', '--file', file])).toBe(0);
    const call = h.calls.find((c) => c.url.endsWith('/rpc/comic_register_text'))!;
    const body = JSON.parse(call.body);
    expect(body.p_chapter_id).toBe('ch-uuid-2');
    expect(body.p_format).toBe('markdown');
    expect(body.p_content).toBe(original);
    expect(body.p_request_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.outputs.join('\n')).toContain('text_id: text-uuid-1');
  });

  it('status печатает сводку JSON', async () => {
    h.routes.push((c) =>
      c.url.endsWith('/rpc/comic_import_view')
        ? jsonResponse(200, {
            import: { id: 'imp-1', import_key: 'k', status: 'submitted', manifest_sha256: HEX_A },
            work: { id: 'work-1', slug: 's', title_ru: 'T', publication_status: 'draft', metadata_review_status: 'approved' },
            sources: [],
            rights: [{ right_key: 'r1', status: 'approved' }],
            chapters: [],
            pages: [],
          })
        : null,
    );
    expect(await h.runCli(['status', '--import', 'imp-1'])).toBe(0);
    const parsed = JSON.parse(h.outputs.join('\n'));
    expect(parsed.import.status).toBe('submitted');
    expect(parsed.rights).toEqual({ total: 1, pending: 0, approved: 1, rejected: 0 });
  });
});