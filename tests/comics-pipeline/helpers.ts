/**
 * Shared helpers for the Comics Content Pipeline M1 PGlite tests.
 *
 * Level of evidence: real PostgreSQL (PGlite) with the full migration chain,
 * real anon/authenticated/service_role roles and SECURITY DEFINER RPCs
 * (NOT PostgREST / HTTP).
 */
import { createHash } from 'node:crypto';
import { asRole, setActor } from '../../scripts/lib/pglite-harness.mjs';

export type Db = any;

export const U = {
  op1: 'a0000000-0000-4000-8000-000000000001',
  op2: 'a0000000-0000-4000-8000-000000000002',
  rev: 'a0000000-0000-4000-8000-000000000003',
  pub: 'a0000000-0000-4000-8000-000000000004',
  both: 'a0000000-0000-4000-8000-000000000005',
  plain: 'a0000000-0000-4000-8000-000000000006',
} as const;

export async function seedUsers(db: Db): Promise<void> {
  await db.exec(`
    insert into auth.users (id, email) values
      ('${U.op1}', 'op1@example.test'),
      ('${U.op2}', 'op2@example.test'),
      ('${U.rev}', 'rev1@example.test'),
      ('${U.pub}', 'pub1@example.test'),
      ('${U.both}', 'both@example.test'),
      ('${U.plain}', 'plain@example.test');
    insert into public.comic_pipeline_actors (user_id, role, display_name) values
      ('${U.op1}', 'operator', 'Оператор Один'),
      ('${U.op2}', 'operator', 'Оператор Два'),
      ('${U.rev}', 'rights_reviewer', 'Ревьюер Прав'),
      ('${U.pub}', 'publisher', 'Паблишер'),
      ('${U.both}', 'operator', 'Совместитель'),
      ('${U.both}', 'rights_reviewer', 'Совместитель');
  `);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Same normalization as comic_register_text (spec 4.3.8). */
export function normalizeText(content: string): string {
  let t = content;
  if (t.startsWith('\uFEFF')) t = t.slice(1);
  t = t.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  t = t.replace(/\n+$/, '');
  return t + '\n';
}

export const TEXT_RAW = '# Глава 2\r\n\r\nТекст второй главы.\r\n\r\n';
export const TEXT_NORM = normalizeText(TEXT_RAW);
export const TEXT_SHA = sha256Hex(TEXT_NORM);

export const SHA1 = '1'.repeat(64);
export const SHA2 = '2'.repeat(64);

export const PAGE1 = {
  page_number: 1, sha256: SHA1, width: 900, height: 1300, format: 'webp', byte_size: 1000,
} as const;
export const PAGE2 = {
  page_number: 2, sha256: SHA2, width: 900, height: 1300, format: 'png', byte_size: 2000,
} as const;
Object.freeze(PAGE1);
Object.freeze(PAGE2);

export const MIME: Record<string, string> = {
  webp: 'image/webp', png: 'image/png', jpeg: 'image/jpeg', avif: 'image/avif',
};

export interface ManifestOptions {
  internalKey: string;
  slug: string;
  titleRu?: string;
  importKey?: string;
  sourceKey?: string;
  sourceName?: string;
  sourceUrl?: string;
  termsUrl?: string;
  hostingChaptersAll?: boolean;
  hostingAllowed?: string[];
  translationChaptersAll?: boolean;
  translationAllowed?: string[];
  metadataValidUntil?: string;
}

export function buildManifest(o: ManifestOptions): any {
  const sourceKey = o.sourceKey ?? 'src-a';
  const sourceName = o.sourceName ?? 'Pipe Hosted Source';
  const hosting = o.hostingChaptersAll !== false
    ? { chapters_all: true }
    : { chapters_all: false, allowed_chapter_keys: o.hostingAllowed ?? ['ch-1'] };
  const translation = o.translationChaptersAll !== false
    ? { chapters_all: true }
    : { chapters_all: false, allowed_chapter_keys: o.translationAllowed ?? ['ch-1'] };
  return {
    schema_version: 1,
    import_key: o.importKey ?? 'import-1',
    work: {
      internal_key: o.internalKey,
      slug: o.slug,
      title_ru: o.titleRu ?? 'Пайплайн: Альфа',
      kind: 'manga',
      description_ru: 'Тестовое описание работы.',
      publication_year: 2024,
      publishing_status: 'ongoing',
      country_code: 'JP',
      genres: ['драма'],
      cover_url: null,
    },
    sources: [{
      source_key: sourceKey,
      reading_mode: 'licensed_hosted',
      language: 'ru',
      source_name: sourceName,
      source_url: o.sourceUrl ?? 'https://example.test/comics/read/src-a',
      terms_url: o.termsUrl ?? 'https://example.test/comics/terms/src-a',
      attribution_text: 'Источник: ' + sourceName,
    }],
    chapters: [
      {
        chapter_key: 'ch-1',
        source_key: sourceKey,
        chapter_number_text: '1',
        chapter_number: 1,
        chapter_kind: 'regular',
        title_ru: 'Глава 1',
        published_at: '2025-01-10',
        content_kind: 'images',
        pages: [{ ...PAGE1 }, { ...PAGE2 }],
      },
      {
        chapter_key: 'ch-2',
        source_key: sourceKey,
        chapter_number_text: '2',
        chapter_number: 2,
        chapter_kind: 'regular',
        title_ru: 'Глава 2',
        published_at: '2025-01-17',
        content_kind: 'text',
        text: { format: 'markdown', sha256: TEXT_SHA },
      },
    ],
    rights: [
      {
        right_key: 'metadata',
        permission: 'metadata',
        rights_holder: 'Правообладатель Метa',
        legal_basis: 'Договор № M-1 от 2025-01-01',
        evidence_ref: 'https://example.test/comics/evidence/metadata',
        valid_from: '2025-01-01',
        valid_until: o.metadataValidUntil ?? '2099-12-31',
        territories: ['RU'],
        chapters_all: true,
      },
      {
        right_key: 'translation',
        permission: 'translation',
        rights_holder: 'Правообладатель Перевод',
        legal_basis: 'Договор № T-1 от 2025-01-01',
        evidence_ref: 'https://example.test/comics/evidence/translation',
        valid_from: '2025-01-01',
        valid_until: '2099-12-31',
        territories: ['RU'],
        language: 'ru',
        ...translation,
      },
      {
        right_key: 'hosting-' + sourceKey,
        permission: 'hosting',
        source_key: sourceKey,
        rights_holder: 'Правообладатель Хостинг',
        legal_basis: 'Договор № H-1 от 2025-01-01',
        evidence_ref: 'https://example.test/comics/evidence/hosting',
        valid_from: '2025-01-01',
        valid_until: '2099-12-31',
        territories: ['WORLDWIDE'],
        ...hosting,
      },
    ],
  };
}

export function verifiedPages(pages: Array<typeof PAGE1 | typeof PAGE2> = [PAGE1, PAGE2]): any {
  return {
    pages: pages.map((p) => ({
      page_number: p.page_number,
      sha256: p.sha256,
      byte_size: p.byte_size,
      mime_sig: MIME[p.format],
      width: p.width,
      height: p.height,
    })),
  };
}

/** Calls a public RPC as the authenticated role with the given JWT subject. */
export async function rpc(db: Db, uid: string | null, sqlText: string, params: unknown[] = []): Promise<any> {
  await setActor(db, uid);
  return asRole(db, 'authenticated', async () => (await db.query(sqlText, params)).rows);
}

/** Calls a public RPC as authenticated and returns the first row as a plain object. */
export async function rpcOne(db: Db, uid: string | null, sqlText: string, params: unknown[] = []): Promise<any> {
  const rows = await rpc(db, uid, sqlText, params);
  return rows[0]?.r ?? rows[0];
}

/** Expects an RPC to fail; returns the error message (after asserting the pattern). */
export async function rpcFail(
  db: Db,
  uid: string | null,
  sqlText: string,
  params: unknown[] | null,
  pattern: RegExp | string,
): Promise<string> {
  await setActor(db, uid);
  try {
    await asRole(db, 'authenticated', async () => (await db.query(sqlText, params ?? [])).rows);
  } catch (error: any) {
    const msg = String(error?.message ?? error);
    if (!new RegExp(pattern).test(msg)) {
      throw new Error('unexpected error message: ' + msg + ' (expected ' + String(pattern) + ')');
    }
    return msg;
  }
  throw new Error('expected rejection ' + String(pattern) + ' but the call succeeded');
}

/** Calls a function as service_role (trusted verifier / expiry). */
export async function serviceCall(db: Db, sqlText: string, params: unknown[] = []): Promise<any> {
  return asRole(db, 'service_role', async () => (await db.query(sqlText, params)).rows);
}

export async function rows(db: Db, sqlText: string, params: unknown[] = []): Promise<any[]> {
  return (await db.query(sqlText, params)).rows;
}

export async function one(db: Db, sqlText: string, params: unknown[] = []): Promise<any> {
  const r = await rows(db, sqlText, params);
  return r[0];
}
