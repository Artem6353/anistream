import type {
  ComicAdaptationLink,
  ComicAlias,
  ComicCatalogItem,
  ComicChapter,
  ComicChapterContentType,
  ComicChapterPage,
  ComicChapterText,
  ComicChapterView,
  ComicCredit,
  ComicDetail,
  ComicProgressItem,
  ComicRelation,
  ComicVolume,
  ComicWork,
  ComicsFacets,
  ComicsListParams,
  ComicsListResult,
} from './types';
import {
  COMICS_PAGE_SIZE,
  buildComicAdaptationTitlesQuery,
  buildComicAdaptationsQuery,
  buildComicAliasesQuery,
  buildComicChapterPagesQuery,
  buildComicChapterTextQuery,
  buildComicChaptersByWorkQuery,
  buildComicCreditsQuery,
  buildComicHostedChaptersByWorkQuery,
  buildComicVolumesQuery,
  buildComicGenresFacetQuery,
  buildComicKindsFacetQuery,
  buildComicRelationsQuery,
  buildComicWorkBySlugQuery,
  buildComicsListQuery,
  comicsPagination,
  isValidComicSlug,
  isUuid,
  parseContentRangeTotal,
  sortComicChapters,
} from './query';
import { COMIC_KIND_ORDER } from './labels';
import { parseEmbedOrigins } from './embed';

/**
 * Серверный слой чтения публичных комиксов.
 *
 * Источник — ТОЛЬКО представления comic_public_* (Supabase PostgREST) с публичным
 * anon-ключом: они уже применяют гейты публикации, прав, возраста и языка, а
 * service-ключ здесь не нужен и не используется. Env читается динамически на
 * каждый запрос (process.env[key]) — сборка без Supabase не «запекает» пустые
 * значения, а e2e может поднять сервер с тестовым REST-моком.
 *
 * Любая недоступность (нет env, сеть, таймаут, не-2xx, неожиданный JSON)
 * деградирует мирно: available=false / пустые списки, без исключений наружу.
 */

const REQUEST_TIMEOUT_MS = 6000;

/**
 * Заголовок кэширования ответов /api/comics* (spec 5.1): гейты вычисляются на
 * каждом SELECT, поэтому публичный/CDN/ISR-кеш запрещён — только private, no-store.
 */
export const COMICS_CACHE_CONTROL = 'private, no-store';

type PublicEnv = { url: string; anonKey: string };

function readPublicEnv(): PublicEnv | null {
  const url = (process.env['NEXT_PUBLIC_SUPABASE_URL'] ?? '').trim().replace(/\/+$/, '');
  const anonKey =
    (process.env['NEXT_PUBLIC_SUPABASE_ANON_KEY'] ?? '').trim() ||
    (process.env['NEXT_PUBLIC_SUPABASE_URL_ANON_KEY'] ?? '').trim();
  if (!/^https?:\/\//i.test(url) || !anonKey) return null;
  return { url, anonKey };
}

type RestResult<T> =
  | { ok: true; data: T; total: number | null }
  | { ok: false; reason: 'unconfigured' | 'network' | 'http' | 'parse' };

async function restGet<T>(query: string, opts: { count?: boolean } = {}): Promise<RestResult<T>> {
  const env = readPublicEnv();
  if (!env) return { ok: false, reason: 'unconfigured' };
  const headers: Record<string, string> = {
    apikey: env.anonKey,
    Authorization: `Bearer ${env.anonKey}`,
    Accept: 'application/json',
  };
  if (opts.count) headers.Prefer = 'count=exact';
  let res: Response;
  try {
    res = await fetch(`${env.url}/rest/v1/${query}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      /* Гейты публичных view должны пересчитываться на каждом запросе (spec 5, 9):
         без Next Data Cache/CDN/ISR — отзыв права скрывает главу сразу, а не через 5 минут. */
      cache: 'no-store',
    });
  } catch {
    return { ok: false, reason: 'network' };
  }
  if (!res.ok) return { ok: false, reason: 'http' };
  try {
    const data = (await res.json()) as T;
    return { ok: true, data, total: parseContentRangeTotal(res.headers.get('content-range')) };
  } catch {
    return { ok: false, reason: 'parse' };
  }
}

/* ------------------------------------------------------------------ */
/* Нормализация строк (защита от неожиданной формы JSON)              */
/* ------------------------------------------------------------------ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function numOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

const intOrNull = (v: unknown): number | null => {
  const n = numOrNull(v);
  return n === null ? null : Math.trunc(n);
};

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
}

function isHttpsUrl(v: string | null): v is string {
  return !!v && /^https:\/\//i.test(v);
}

export function normalizeComicWork(row: unknown): ComicWork | null {
  if (!isRecord(row)) return null;
  const id = str(row.id);
  const slug = str(row.slug);
  const title = str(row.title_ru);
  if (!id || !slug || !title) return null;
  const cover = strOrNull(row.cover_url);
  return {
    id,
    slug,
    title_ru: title,
    kind: str(row.kind) || 'comic',
    publication_year: intOrNull(row.publication_year),
    publishing_status: strOrNull(row.publishing_status),
    description_ru: strOrNull(row.description_ru),
    cover_url: isHttpsUrl(cover) ? cover : null,
    total_chapters_known: intOrNull(row.total_chapters_known),
    volumes_known: intOrNull(row.volumes_known),
    genres: strArray(row.genres),
    release_date: strOrNull(row.release_date),
    release_date_precision: strOrNull(row.release_date_precision),
    published_at: strOrNull(row.published_at),
    updated_at: strOrNull(row.updated_at),
  };
}

export function normalizeComicCatalogItem(row: unknown): ComicCatalogItem | null {
  const work = normalizeComicWork(row);
  if (!work || !isRecord(row)) return null;
  return {
    ...work,
    country_code: strOrNull(row.country_code),
    search_aliases: strOrNull(row.search_aliases),
    source_anime_count: intOrNull(row.source_anime_count) ?? 0,
    role: str(row.role) || 'related',
  };
}

export function normalizeComicChapter(row: unknown): ComicChapter | null {
  if (!isRecord(row)) return null;
  const id = str(row.id);
  const workId = str(row.work_id);
  if (!id || !workId) return null;
  const rawMode = str(row.reading_mode);
  const mode =
    rawMode === 'permitted_embed'
      ? 'permitted_embed'
      : rawMode === 'external_link'
        ? 'external_link'
        : rawMode === 'licensed_hosted'
          ? 'licensed_hosted'
          : '';
  const rawUrl = strOrNull(row.reading_url);
  const rawContentType = str(row.content_type);
  /* content_type имеет смысл только у hosted-глав: для внешних режимов — null. */
  const contentType: ComicChapterContentType | null =
    mode === 'licensed_hosted' && (rawContentType === 'images' || rawContentType === 'text') ? rawContentType : null;
  const hostedText = mode === 'licensed_hosted' && contentType === 'text';
  const external = mode === 'external_link' || mode === 'permitted_embed';
  return {
    id,
    work_id: workId,
    chapter_number: numOrNull(row.chapter_number),
    chapter_number_text: str(row.chapter_number_text) || String(numOrNull(row.chapter_number) ?? ''),
    chapter_kind: str(row.chapter_kind) || 'regular',
    volume_number: numOrNull(row.volume_number),
    volume_text: strOrNull(row.volume_text),
    title_ru: strOrNull(row.title_ru),
    language: str(row.language) || 'ru',
    page_count: intOrNull(row.page_count),
    published_at: strOrNull(row.published_at),
    reading_source_id: strOrNull(row.reading_source_id),
    source_name: strOrNull(row.source_name),
    attribution_text: strOrNull(row.attribution_text),
    reading_mode: mode,
    /* Только https и только для внешнего режима: hosted-глава ссылок на источник не имеет. */
    reading_url: external && isHttpsUrl(rawUrl) ? rawUrl : null,
    content_type: contentType,
    word_count: hostedText ? Math.max(0, intOrNull(row.word_count) ?? 0) : null,
  };
}

export function normalizeComicVolume(row: unknown): ComicVolume | null {
  if (!isRecord(row)) return null;
  const id = str(row.id);
  const workId = str(row.work_id);
  const number = numOrNull(row.volume_number);
  if (!id || !workId || number === null || number <= 0) return null;
  return {
    id,
    work_id: workId,
    volume_number: number,
    title_ru: strOrNull(row.title_ru),
    description_ru: strOrNull(row.description_ru),
    published_at: strOrNull(row.published_at),
  };
}

export function normalizeComicChapterPage(row: unknown): ComicChapterPage | null {
  if (!isRecord(row)) return null;
  const id = str(row.id);
  const chapterId = str(row.chapter_id);
  const pageNumber = intOrNull(row.page_number);
  const width = intOrNull(row.width);
  const height = intOrNull(row.height);
  const byteSize = intOrNull(row.byte_size);
  const format = str(row.format);
  const checksum = str(row.checksum_sha256);
  if (!id || !chapterId || pageNumber === null || pageNumber < 1) return null;
  if (width === null || width < 1 || height === null || height < 1) return null;
  if (format !== 'webp' && format !== 'avif' && format !== 'jpeg' && format !== 'png') return null;
  if (byteSize === null || byteSize < 1) return null;
  if (!/^[a-f0-9]{64}$/.test(checksum)) return null;
  return {
    id,
    chapter_id: chapterId,
    page_number: pageNumber,
    width,
    height,
    format,
    byte_size: byteSize,
    checksum_sha256: checksum,
  };
}

export function normalizeComicChapterText(row: unknown): ComicChapterText | null {
  if (!isRecord(row)) return null;
  const chapterId = str(row.chapter_id);
  const workId = str(row.work_id);
  const content = str(row.content);
  const language = str(row.language);
  const format = str(row.format);
  if (!chapterId || !workId || !content.trim()) return null;
  /* Тексты только на русском: неожиданный язык — отбрасываем (fail-closed). */
  if (language !== 'ru') return null;
  if (format !== 'markdown' && format !== 'plain') return null;
  const computedWords = content.trim().split(/\s+/).filter(Boolean).length;
  return {
    chapter_id: chapterId,
    work_id: workId,
    language,
    format,
    content,
    char_count: Math.max(0, intOrNull(row.char_count) ?? content.length),
    word_count: Math.max(0, intOrNull(row.word_count) ?? computedWords),
    updated_at: strOrNull(row.updated_at),
  };
}

function normalizeComicAlias(row: unknown): ComicAlias | null {
  if (!isRecord(row)) return null;
  const workId = str(row.work_id);
  const alias = str(row.alias);
  if (!workId || !alias) return null;
  return { work_id: workId, alias, alias_type: str(row.alias_type) };
}

function normalizeComicCredit(row: unknown): ComicCredit | null {
  if (!isRecord(row)) return null;
  const workId = str(row.work_id);
  const name = str(row.name);
  if (!workId || !name) return null;
  return { work_id: workId, name, role: str(row.role), billing_order: intOrNull(row.billing_order) };
}

function normalizeComicRelation(row: unknown): ComicRelation | null {
  if (!isRecord(row)) return null;
  const workId = str(row.work_id);
  const relatedId = str(row.related_work_id);
  const slug = str(row.slug);
  if (!workId || !relatedId || !slug) return null;
  const cover = strOrNull(row.cover_url);
  return {
    work_id: workId,
    related_work_id: relatedId,
    relation_type: str(row.relation_type),
    direction: str(row.direction),
    slug,
    title_ru: strOrNull(row.title_ru),
    kind: strOrNull(row.kind),
    publication_year: intOrNull(row.publication_year),
    cover_url: isHttpsUrl(cover) ? cover : null,
  };
}

/** Строка user_comic_progress → безопасная форма для клиента. */
export function normalizeComicProgress(row: unknown): ComicProgressItem | null {
  if (!isRecord(row)) return null;
  const chapterId = str(row.chapter_id);
  if (!chapterId) return null;
  const page = intOrNull(row.page) ?? 0;
  return {
    chapterId,
    page: page >= 0 ? page : 0,
    completed: row.completed === true,
    lastReadAt: strOrNull(row.last_read_at),
  };
}

function typedRows<T>(res: RestResult<unknown>, normalize: (row: unknown) => T | null): T[] {
  if (!res.ok || !Array.isArray(res.data)) return [];
  const out: T[] = [];
  for (const row of res.data) {
    const item = normalize(row);
    if (item) out.push(item);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Публичные функции слоя                                             */
/* ------------------------------------------------------------------ */

const EMPTY_LIST: Omit<ComicsListResult, 'page'> = {
  available: false,
  items: [],
  total: 0,
  pageSize: COMICS_PAGE_SIZE,
  pages: 0,
  hasMore: false,
};

/** Каталог: страница списка + total из Content-Range (Prefer: count=exact). */
export async function listComics(params: ComicsListParams): Promise<ComicsListResult> {
  const res = await restGet<unknown[]>(`comic_public_catalog?${buildComicsListQuery(params)}`, { count: true });
  if (!res.ok || !Array.isArray(res.data)) return { ...EMPTY_LIST, page: params.page };
  const items = typedRows(res, normalizeComicCatalogItem);
  const total = res.total ?? items.length;
  return { available: true, items, ...comicsPagination(total, params.page) };
}

export function sortComicKinds(rows: Array<{ kind: string; work_count: number }>): Array<{ kind: string; work_count: number }> {
  const rank = (kind: string) => {
    const i = COMIC_KIND_ORDER.indexOf(kind);
    return i === -1 ? COMIC_KIND_ORDER.length : i;
  };
  return [...rows].sort((a, b) => b.work_count - a.work_count || rank(a.kind) - rank(b.kind) || a.kind.localeCompare(b.kind));
}

/** Фасеты фильтров: счётчики по kind и genre (пустые при недоступности). */
export async function getComicsFacets(): Promise<ComicsFacets> {
  const [kindsRes, genresRes] = await Promise.all([
    restGet<unknown[]>(`comic_public_kind_counts?${buildComicKindsFacetQuery()}`),
    restGet<unknown[]>(`comic_public_genre_counts?${buildComicGenresFacetQuery()}`),
  ]);
  const kinds = typedRows(kindsRes, (row) => {
    if (!isRecord(row)) return null;
    const kind = str(row.kind);
    const count = intOrNull(row.work_count);
    if (!kind || count === null || count <= 0) return null;
    return { kind, work_count: count };
  });
  const genres = typedRows(genresRes, (row) => {
    if (!isRecord(row)) return null;
    const genre = str(row.genre);
    const count = intOrNull(row.work_count);
    if (!genre || count === null || count <= 0) return null;
    return { genre, work_count: count };
  });
  return {
    kinds: sortComicKinds(kinds),
    genres: [...genres].sort((a, b) => b.work_count - a.work_count || a.genre.localeCompare(b.genre)),
  };
}

async function resolveAdaptations(rows: unknown[]): Promise<ComicAdaptationLink[]> {
  const parsed: Array<{ animeId: number; relationType: string; direction: string; isPrimary: boolean }> = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const animeId = intOrNull(row.anime_id);
    if (animeId === null || animeId <= 0) continue;
    parsed.push({
      animeId,
      relationType: str(row.normalized_relation_type) || 'RELATED',
      direction: str(row.direction),
      isPrimary: row.is_primary === true,
    });
  }
  if (!parsed.length) return [];
  const titlesRes = await restGet<unknown[]>(`titles?${buildComicAdaptationTitlesQuery(parsed.map((p) => p.animeId))}`);
  if (!titlesRes.ok || !Array.isArray(titlesRes.data)) return [];
  const titles = new Map<number, { slug: string; titleRu: string }>();
  for (const row of titlesRes.data) {
    if (!isRecord(row)) continue;
    const aid = intOrNull(row.anilist_id);
    const slug = str(row.slug);
    if (aid === null || !slug) continue;
    titles.set(aid, { slug, titleRu: str(row.title_ru) || slug });
  }
  const links: ComicAdaptationLink[] = [];
  for (const p of parsed) {
    const t = titles.get(p.animeId);
    if (!t) continue;
    links.push({ animeId: p.animeId, slug: t.slug, titleRu: t.titleRu, direction: p.direction, relationType: p.relationType, isPrimary: p.isPrimary });
  }
  return links.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.animeId - b.animeId);
}

const EMPTY_DETAIL: ComicDetail = {
  available: false,
  work: null,
  chapters: [],
  volumes: [],
  aliases: [],
  credits: [],
  relations: [],
  adaptations: [],
};

/**
 * Главы работы = внешние (comic_public_chapters: external_link/permitted_embed)
 * + hosted (comic_public_hosted_chapters: licensed_hosted, изображения или текст),
 * слитые и отсортированные в едином порядке чтения. Дубликаты по id отбрасываются
 * в пользу hosted-записи.
 */
function mergeChapters(externalRes: RestResult<unknown>, hostedRes: RestResult<unknown>): ComicChapter[] {
  const hosted = typedRows(hostedRes, normalizeComicChapter);
  const seen = new Set(hosted.map((c) => c.id));
  const external = typedRows(externalRes, normalizeComicChapter).filter((c) => !seen.has(c.id));
  return sortComicChapters([...external, ...hosted]);
}

async function fetchWorkChapters(workId: string): Promise<[RestResult<unknown>, RestResult<unknown>]> {
  return Promise.all([
    restGet<unknown[]>(`comic_public_chapters?${buildComicChaptersByWorkQuery(workId)}`),
    restGet<unknown[]>(`comic_public_hosted_chapters?${buildComicHostedChaptersByWorkQuery(workId)}`),
  ]);
}

/** Карточка работы: каталог-строка + главы + тома + алиасы + авторы + связи + адаптации. */
export async function getComicDetail(slug: string): Promise<ComicDetail> {
  if (!isValidComicSlug(slug)) return { ...EMPTY_DETAIL, available: true };
  const workRes = await restGet<unknown[]>(`comic_public_catalog?${buildComicWorkBySlugQuery(slug)}`);
  if (!workRes.ok || !Array.isArray(workRes.data)) return EMPTY_DETAIL;
  const work = workRes.data.length ? normalizeComicCatalogItem(workRes.data[0]) : null;
  if (!work) return { ...EMPTY_DETAIL, available: true };

  const [chaptersRes, hostedChaptersRes] = await fetchWorkChapters(work.id);
  const [volumesRes, aliasesRes, creditsRes, relationsRes, adaptationsRes] = await Promise.all([
    restGet<unknown[]>(`comic_public_volumes?${buildComicVolumesQuery(work.id)}`),
    restGet<unknown[]>(`comic_public_aliases?${buildComicAliasesQuery(work.id)}`),
    restGet<unknown[]>(`comic_public_credits?${buildComicCreditsQuery(work.id)}`),
    restGet<unknown[]>(`comic_public_relations?${buildComicRelationsQuery(work.id)}`),
    restGet<unknown[]>(`comic_public_adaptations?${buildComicAdaptationsQuery(work.id)}`),
  ]);

  const chapters = mergeChapters(chaptersRes, hostedChaptersRes);
  const volumes = typedRows(volumesRes, normalizeComicVolume).sort((a, b) => a.volume_number - b.volume_number);
  const aliases = typedRows(aliasesRes, normalizeComicAlias);
  const credits = typedRows(creditsRes, normalizeComicCredit);
  const relations = typedRows(relationsRes, normalizeComicRelation);
  const adaptations = adaptationsRes.ok && Array.isArray(adaptationsRes.data) ? await resolveAdaptations(adaptationsRes.data) : [];

  return { available: true, work, chapters, volumes, aliases, credits, relations, adaptations };
}

const EMPTY_CHAPTER_VIEW: ComicChapterView = { available: false, work: null, chapter: null, prev: null, next: null };

/**
 * Страница чтения: работа + конкретная глава (UUID) + соседи по порядку чтения.
 * Глава ищется только среди глав этой работы (work_id из публичного каталога).
 */
export async function getComicChapter(slug: string, chapterId: string): Promise<ComicChapterView> {
  if (!isValidComicSlug(slug) || !isUuid(chapterId)) return { ...EMPTY_CHAPTER_VIEW, available: true };
  const workRes = await restGet<unknown[]>(`comic_public_catalog?${buildComicWorkBySlugQuery(slug)}`);
  if (!workRes.ok || !Array.isArray(workRes.data)) return EMPTY_CHAPTER_VIEW;
  const work = workRes.data.length ? normalizeComicCatalogItem(workRes.data[0]) : null;
  if (!work) return { ...EMPTY_CHAPTER_VIEW, available: true };

  const [chaptersRes, hostedChaptersRes] = await fetchWorkChapters(work.id);
  const chapters = mergeChapters(chaptersRes, hostedChaptersRes);
  const idx = chapters.findIndex((c) => c.id === chapterId);
  if (idx === -1) return { available: true, work, chapter: null, prev: null, next: null };
  return {
    available: true,
    work,
    chapter: chapters[idx],
    prev: idx > 0 ? chapters[idx - 1] : null,
    next: idx < chapters.length - 1 ? chapters[idx + 1] : null,
  };
}

/**
 * Страницы hosted-главы (изображения) в порядке page_number ASC. Читаются
 * ТОЛЬКО из comic_public_chapter_pages (без storage_path): сам файл отдаёт
 * серверный streaming-proxy /api/comics/pages/[page] (signed URL не выдаются).
 * Пустой массив — глава не видна, страниц нет или Supabase недоступен.
 */
export async function getComicChapterPages(chapterId: string): Promise<ComicChapterPage[]> {
  if (!isUuid(chapterId)) return [];
  const res = await restGet<unknown[]>(`comic_public_chapter_pages?${buildComicChapterPagesQuery(chapterId)}`);
  return typedRows(res, normalizeComicChapterPage).sort((a, b) => a.page_number - b.page_number);
}

/**
 * Текст hosted-главы/новеллы (только ru) из comic_public_chapter_texts.
 * null — глава не видна, текста нет или Supabase недоступен.
 */
export async function getComicChapterText(chapterId: string): Promise<ComicChapterText | null> {
  if (!isUuid(chapterId)) return null;
  const res = await restGet<unknown[]>(`comic_public_chapter_texts?${buildComicChapterTextQuery(chapterId)}`);
  return typedRows(res, normalizeComicChapterText)[0] ?? null;
}

/** Allowlist embed-origin'ов из env (тот же, что попадает в CSP frame-src). */
export function getComicEmbedOrigins(): string[] {
  return parseEmbedOrigins(process.env['COMICS_EMBED_FRAME_ORIGINS']);
}
