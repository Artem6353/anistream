import type { ComicKind, ComicsListParams, ComicsListResult } from './types';

/**
 * Чистые функции Comics-слоя: валидация параметров, сборка PostgREST-запросов
 * к представлениям comic_public_* и разбор ответов. Без сети и env — покрываются
 * unit-тестами (tests/comics-query.test.ts).
 */

export const COMICS_PAGE_SIZE = 24;
export const COMICS_MAX_QUERY_LENGTH = 80;
export const COMICS_MAX_GENRE_LENGTH = 40;
export const COMICS_MAX_PAGE = 1000;

export const COMIC_KINDS: readonly ComicKind[] = [
  'manga',
  'manhwa',
  'manhua',
  'webtoon',
  'comic',
  'one_shot',
  'novel',
  'light_novel',
  'web_novel',
];

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GENRE_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Список колонок каталога (явный select — не тянем лишние поля). */
export const CATALOG_SELECT = [
  'id',
  'slug',
  'title_ru',
  'kind',
  'publication_year',
  'publishing_status',
  'description_ru',
  'cover_url',
  'total_chapters_known',
  'volumes_known',
  'genres',
  'release_date',
  'release_date_precision',
  'published_at',
  'updated_at',
  'country_code',
  'search_aliases',
  'source_anime_count',
  'role',
].join(',');

export const CHAPTER_SELECT = [
  'id',
  'work_id',
  'chapter_number',
  'chapter_number_text',
  'chapter_kind',
  'volume_number',
  'volume_text',
  'title_ru',
  'language',
  'page_count',
  'published_at',
  'reading_source_id',
  'source_name',
  'attribution_text',
  'reading_mode',
  'reading_url',
].join(',');

/**
 * Колонки hosted-глав (comic_public_hosted_chapters): тот же список, что у
 * comic_public_chapters, плюс content_type и word_count. Читается отдельным
 * представлением и сливается с внешними главами в порядке чтения.
 */
export const HOSTED_CHAPTER_SELECT = `${CHAPTER_SELECT},content_type,word_count`;

/** Метаданные страниц hosted-главы: без storage_path (он не покидает сервер). */
export const CHAPTER_PAGE_SELECT = [
  'id',
  'chapter_id',
  'work_id',
  'page_number',
  'width',
  'height',
  'format',
  'byte_size',
  'checksum_sha256',
].join(',');

export const CHAPTER_TEXT_SELECT = [
  'chapter_id',
  'work_id',
  'language',
  'format',
  'content',
  'char_count',
  'word_count',
  'updated_at',
].join(',');

export const VOLUME_SELECT = ['id', 'work_id', 'volume_number', 'title_ru', 'description_ru', 'published_at'].join(',');

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function isValidComicSlug(value: string): boolean {
  return value.length > 0 && value.length <= 96 && SLUG_RE.test(value);
}

export function isComicKind(value: string): value is ComicKind {
  return (COMIC_KINDS as readonly string[]).includes(value);
}

/**
 * PostgREST-безопасная поисковая строка: убирает управляющие символы и символы
 * синтаксиса фильтров (or/in/кавычки/звёздочки/скобки), схлопывает пробелы.
 * Символы \u2018/\u2019/\u201c/\u201d (типографские кавычки) заменяются на пробел.
 */
export function sanitizeComicSearch(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[(),.*"\\:{}[\]\u2018\u2019\u201c\u201d]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, COMICS_MAX_QUERY_LENGTH)
    .trim();
}

/** Жанр — простой слаг (латиница/цифры/дефис): всё остальное отбрасывается. */
export function sanitizeComicGenre(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const g = raw.trim().toLowerCase();
  return g.length > 0 && g.length <= COMICS_MAX_GENRE_LENGTH && GENRE_RE.test(g) ? g : '';
}

type SearchParamsInput = Record<string, string | string[] | undefined> | URLSearchParams;

function readParam(input: SearchParamsInput, key: string): string {
  if (input instanceof URLSearchParams) return input.get(key) ?? '';
  const v = input[key];
  return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
}

/** Разбирает query страницы/API: неизвестные значения безопасно сбрасываются. */
export function parseComicsListParams(input: SearchParamsInput): ComicsListParams {
  const q = sanitizeComicSearch(readParam(input, 'q'));
  const rawKind = readParam(input, 'kind').trim().toLowerCase();
  const kind = isComicKind(rawKind) ? rawKind : '';
  const genre = sanitizeComicGenre(readParam(input, 'genre'));
  const parsedPage = Number.parseInt(readParam(input, 'page'), 10);
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.min(parsedPage, COMICS_MAX_PAGE) : 1;
  return { q, kind, genre, page };
}

/** PostgREST-фильтры списка comic_public_catalog (без имени хоста). */
export function buildComicsListQuery(params: ComicsListParams): string {
  const p = new URLSearchParams();
  p.set('select', CATALOG_SELECT);
  if (params.q) {
    const pattern = `*${params.q}*`;
    p.set('or', `(title_ru.ilike."${pattern}",search_aliases.ilike."${pattern}")`);
  }
  if (params.kind && isComicKind(params.kind)) p.set('kind', `eq.${params.kind}`);
  if (params.genre && sanitizeComicGenre(params.genre)) p.set('genres', `cs.{${params.genre}}`);
  p.set('order', 'published_at.desc,title_ru.asc');
  p.set('limit', String(COMICS_PAGE_SIZE));
  p.set('offset', String((params.page - 1) * COMICS_PAGE_SIZE));
  return p.toString();
}

export function buildComicKindsFacetQuery(): string {
  return new URLSearchParams({ select: 'kind,work_count', order: 'work_count.desc,kind.asc' }).toString();
}

export function buildComicGenresFacetQuery(): string {
  return new URLSearchParams({ select: 'genre,work_count', order: 'work_count.desc,genre.asc' }).toString();
}

export function buildComicWorkBySlugQuery(slug: string): string {
  return new URLSearchParams({ select: CATALOG_SELECT, slug: `eq.${slug}`, limit: '1' }).toString();
}

export function buildComicChaptersByWorkQuery(workId: string): string {
  return new URLSearchParams({
    select: CHAPTER_SELECT,
    work_id: `eq.${workId}`,
    order: 'chapter_number.asc.nullslast,chapter_number_text.asc',
    limit: '500',
  }).toString();
}

export function buildComicHostedChaptersByWorkQuery(workId: string): string {
  return new URLSearchParams({
    select: HOSTED_CHAPTER_SELECT,
    work_id: `eq.${workId}`,
    order: 'chapter_number.asc.nullslast,chapter_number_text.asc',
    limit: '500',
  }).toString();
}

export function buildComicVolumesQuery(workId: string): string {
  return new URLSearchParams({
    select: VOLUME_SELECT,
    work_id: `eq.${workId}`,
    order: 'volume_number.asc',
    limit: '500',
  }).toString();
}

/** Страницы hosted-главы в порядке чтения (page_number ASC). */
export function buildComicChapterPagesQuery(chapterId: string): string {
  return new URLSearchParams({
    select: CHAPTER_PAGE_SELECT,
    chapter_id: `eq.${chapterId}`,
    order: 'page_number.asc',
    limit: '5000',
  }).toString();
}

/** Текст hosted-главы (не более одной строки на главу). */
export function buildComicChapterTextQuery(chapterId: string): string {
  return new URLSearchParams({
    select: CHAPTER_TEXT_SELECT,
    chapter_id: `eq.${chapterId}`,
    limit: '1',
  }).toString();
}

export function buildComicAliasesQuery(workId: string): string {
  return new URLSearchParams({ select: 'work_id,alias,alias_type', work_id: `eq.${workId}`, order: 'alias.asc', limit: '100' }).toString();
}

export function buildComicCreditsQuery(workId: string): string {
  return new URLSearchParams({
    select: 'work_id,name,role,billing_order',
    work_id: `eq.${workId}`,
    order: 'billing_order.asc.nullslast,name.asc',
    limit: '50',
  }).toString();
}

export function buildComicRelationsQuery(workId: string): string {
  return new URLSearchParams({
    select: 'work_id,related_work_id,relation_type,direction,slug,title_ru,kind,publication_year,cover_url',
    work_id: `eq.${workId}`,
    order: 'relation_type.asc,title_ru.asc',
    limit: '50',
  }).toString();
}

export function buildComicAdaptationsQuery(workId: string): string {
  return new URLSearchParams({
    select: 'anime_id,comic_work_id,normalized_relation_type,direction,is_primary',
    comic_work_id: `eq.${workId}`,
    order: 'is_primary.desc,anime_id.asc',
    limit: '50',
  }).toString();
}

/** Резолв аниме-адаптаций в публичные /anime/<slug> (только не скрытые тайтлы). */
export function buildComicAdaptationTitlesQuery(anilistIds: number[]): string {
  const ids = [...new Set(anilistIds)].filter((n) => Number.isInteger(n) && n > 0 && n < 1_000_000_000).slice(0, 50);
  return new URLSearchParams({
    select: 'anilist_id,slug,title_ru,hidden',
    anilist_id: `in.(${ids.join(',')})`,
    hidden: 'eq.false',
    limit: '50',
  }).toString();
}

/** `0-23/57` → 57; `*`/нет заголовка → null. */
export function parseContentRangeTotal(header: string | null | undefined): number | null {
  if (!header) return null;
  const m = /(?:^|\s)(?:\d+-\d+|\*)\/(\d+|\*)$/.exec(header.trim());
  if (!m || m[1] === '*') return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Размер страницы и число страниц по total (0 записей → 0 страниц). */
export function comicsPagination(total: number, page: number, pageSize = COMICS_PAGE_SIZE): Pick<ComicsListResult, 'total' | 'page' | 'pageSize' | 'pages' | 'hasMore'> {
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  const pages = safeTotal > 0 ? Math.ceil(safeTotal / pageSize) : 0;
  return { total: safeTotal, page, pageSize, pages, hasMore: page * pageSize < safeTotal };
}

type SortableChapter = {
  chapter_number: number | null;
  chapter_number_text: string;
  chapter_kind?: string | null;
};

/**
 * Порядок чтения: нумерованные главы по возрастанию номера, затем ненумерованные
 * (бонусы/спешлы/экстры) по номеру-тексту (numeric-коллатор), затем по типу.
 */
export function sortComicChapters<T extends SortableChapter>(chapters: readonly T[]): T[] {
  const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
  const num = (c: SortableChapter): number | null =>
    typeof c.chapter_number === 'number' && Number.isFinite(c.chapter_number) ? c.chapter_number : null;
  return [...chapters].sort((a, b) => {
    const an = num(a);
    const bn = num(b);
    if (an !== null && bn !== null && an !== bn) return an - bn;
    if (an !== null && bn === null) return -1;
    if (an === null && bn !== null) return 1;
    const byText = collator.compare(String(a.chapter_number_text ?? ''), String(b.chapter_number_text ?? ''));
    if (byText !== 0) return byText;
    const byKind = collator.compare(String(a.chapter_kind ?? ''), String(b.chapter_kind ?? ''));
    if (byKind !== 0) return byKind;
    return 0;
  });
}
