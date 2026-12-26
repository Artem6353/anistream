import { describe, expect, it } from 'vitest';
import {
  COMICS_MAX_PAGE,
  COMICS_MAX_QUERY_LENGTH,
  COMICS_PAGE_SIZE,
  buildComicAdaptationTitlesQuery,
  buildComicChaptersByWorkQuery,
  buildComicWorkBySlugQuery,
  buildComicsListQuery,
  comicsPagination,
  isComicKind,
  isValidComicSlug,
  isUuid,
  parseComicsListParams,
  parseContentRangeTotal,
  sanitizeComicGenre,
  sanitizeComicSearch,
  sortComicChapters,
} from '@/lib/comics/query';
import {
  comicChapterKindLabel,
  comicChapterLabel,
  comicGenreLabel,
  comicKindLabel,
  comicReleaseLabel,
  comicRoleLabel,
  comicStatusLabel,
} from '@/lib/comics/labels';
import { isAllowedEmbedUrl, parseEmbedOrigins } from '@/lib/comics/embed';

const UUID = '11111111-2222-4333-8444-555555555555';

describe('comics/query: валидация значений', () => {
  it('isUuid принимает UUID v4-формы и отвергает мусор', () => {
    expect(isUuid(UUID)).toBe(true);
    expect(isUuid(UUID.toUpperCase())).toBe(true);
    expect(isUuid('not-a-uuid')).toBe(false);
    expect(isUuid(`${UUID}-extra`)).toBe(false);
    expect(isUuid('')).toBe(false);
  });

  it('isValidComicSlug: латиница/цифры/дефис, без ведущих/двойных дефисов, ≤96', () => {
    expect(isValidComicSlug('sousou-no-frieren')).toBe(true);
    expect(isValidComicSlug('work2')).toBe(true);
    expect(isValidComicSlug('Work-Upper')).toBe(false);
    expect(isValidComicSlug('-work')).toBe(false);
    expect(isValidComicSlug('work--two')).toBe(false);
    expect(isValidComicSlug('work_two')).toBe(false);
    expect(isValidComicSlug('a'.repeat(96))).toBe(true);
    expect(isValidComicSlug('a'.repeat(97))).toBe(false);
    expect(isValidComicSlug('')).toBe(false);
  });

  it('isComicKind знает только 6 публичных типов', () => {
    expect(isComicKind('manga')).toBe(true);
    expect(isComicKind('one_shot')).toBe(true);
    expect(isComicKind('manhwa2')).toBe(false);
    expect(isComicKind('')).toBe(false);
  });
});

describe('comics/query: санитизация поиска и жанра', () => {
  it('sanitizeComicSearch убирает синтаксис PostgREST-фильтров и управляющие символы', () => {
    const dirty = '  (a),b.c*d"e\\f:g{h}[i]\u0000\u001f\u201cж\u201d  ';
    const clean = sanitizeComicSearch(dirty);
    expect(clean).not.toMatch(/[(),.*"\\:{}\[\]\u0000-\u001f\u201c\u201d]/);
    expect(clean).toContain('a');
    expect(clean).toContain('b');
    expect(clean).toContain('ж');
  });

  it('sanitizeComicSearch схлопывает пробелы, режет до лимита и терпит не-строки', () => {
    expect(sanitizeComicSearch('  клинок   рассекающий   демонов ')).toBe('клинок рассекающий демонов');
    expect(sanitizeComicSearch(123 as unknown)).toBe('');
    expect(sanitizeComicSearch(undefined)).toBe('');
    const long = sanitizeComicSearch('я'.repeat(200));
    expect(long.length).toBeLessThanOrEqual(COMICS_MAX_QUERY_LENGTH);
  });

  it('sanitizeComicGenre пропускает только простой слаг', () => {
    expect(sanitizeComicGenre(' Drama ')).toBe('drama');
    expect(sanitizeComicGenre('sci-fi')).toBe('sci-fi');
    expect(sanitizeComicGenre('slice_of_life')).toBe('slice_of_life');
    expect(sanitizeComicGenre('драма')).toBe('');
    expect(sanitizeComicGenre('a b')).toBe('');
    expect(sanitizeComicGenre('a,b')).toBe('');
    expect(sanitizeComicGenre('g'.repeat(41))).toBe('');
    expect(sanitizeComicGenre(null)).toBe('');
  });
});

describe('comics/query: разбор параметров и сборка запросов', () => {
  it('parseComicsListParams из URLSearchParams: неизвестные значения сбрасываются', () => {
    const sp = new URLSearchParams({ q: '  фрирен (2023) ', kind: 'MANGA', genre: 'Drama', page: '3' });
    expect(parseComicsListParams(sp)).toEqual({ q: 'фрирен 2023', kind: 'manga', genre: 'drama', page: 3 });
  });

  it('parseComicsListParams из record: массивы берут первый элемент, плохой page → 1', () => {
    expect(parseComicsListParams({ q: ['a', 'b'], kind: 'unknown', genre: '../etc', page: 'abc' })).toEqual({
      q: 'a',
      kind: '',
      genre: '',
      page: 1,
    });
    expect(parseComicsListParams({ page: '0' }).page).toBe(1);
    expect(parseComicsListParams({ page: '-5' }).page).toBe(1);
    expect(parseComicsListParams({ page: '999999' }).page).toBe(COMICS_MAX_PAGE);
    expect(parseComicsListParams({}).page).toBe(1);
  });

  it('buildComicsListQuery: select, or-ilike по двум полям, kind, genres, order, limit/offset', () => {
    const qs = new URLSearchParams(buildComicsListQuery({ q: 'фрирен', kind: 'manga', genre: 'drama', page: 2 }));
    expect(qs.get('select')).toContain('title_ru');
    expect(qs.get('select')).toContain('search_aliases');
    expect(qs.get('select')).toContain('role');
    expect(qs.get('or')).toBe('(title_ru.ilike."*фрирен*",search_aliases.ilike."*фрирен*")');
    expect(qs.get('kind')).toBe('eq.manga');
    expect(qs.get('genres')).toBe('cs.{drama}');
    expect(qs.get('order')).toBe('published_at.desc,title_ru.asc');
    expect(qs.get('limit')).toBe(String(COMICS_PAGE_SIZE));
    expect(qs.get('offset')).toBe(String(COMICS_PAGE_SIZE));
  });

  it('buildComicsListQuery без фильтров не добавляет or/kind/genres, page 1 → offset 0', () => {
    const qs = new URLSearchParams(buildComicsListQuery({ q: '', kind: '', genre: '', page: 1 }));
    expect(qs.has('or')).toBe(false);
    expect(qs.has('kind')).toBe(false);
    expect(qs.has('genres')).toBe(false);
    expect(qs.get('offset')).toBe('0');
  });

  it('buildComicWorkBySlugQuery и buildComicChaptersByWorkQuery экранируют значения', () => {
    const w = new URLSearchParams(buildComicWorkBySlugQuery('sousou-no-frieren'));
    expect(w.get('slug')).toBe('eq.sousou-no-frieren');
    expect(w.get('limit')).toBe('1');
    const c = new URLSearchParams(buildComicChaptersByWorkQuery(UUID));
    expect(c.get('work_id')).toBe(`eq.${UUID}`);
    expect(c.get('select')).toContain('reading_url');
    expect(c.get('select')).toContain('attribution_text');
  });

  it('buildComicAdaptationTitlesQuery: дедуп, только положительные id, hidden=eq.false, не больше 50', () => {
    const qs = new URLSearchParams(
      buildComicAdaptationTitlesQuery([154587, 154587, 0, -1, 1.5, Number.NaN, 21, 2_000_000_000, 1, 2]),
    );
    expect(qs.get('anilist_id')).toBe('in.(154587,21,1,2)');
    expect(qs.get('hidden')).toBe('eq.false');
    const many = new URLSearchParams(buildComicAdaptationTitlesQuery(Array.from({ length: 60 }, (_, i) => i + 1)));
    expect(many.get('anilist_id')?.split(',').length).toBe(50);
  });
});

describe('comics/query: Content-Range, пагинация, порядок глав', () => {
  it('parseContentRangeTotal разбирает PostgREST-заголовок', () => {
    expect(parseContentRangeTotal('0-23/57')).toBe(57);
    expect(parseContentRangeTotal('0-23/*')).toBeNull();
    expect(parseContentRangeTotal('*/0')).toBe(0);
    expect(parseContentRangeTotal('')).toBeNull();
    expect(parseContentRangeTotal(null)).toBeNull();
    expect(parseContentRangeTotal('garbage')).toBeNull();
  });

  it('comicsPagination считает страницы и hasMore', () => {
    expect(comicsPagination(0, 1)).toEqual({ total: 0, page: 1, pageSize: 24, pages: 0, hasMore: false });
    expect(comicsPagination(24, 1)).toEqual({ total: 24, page: 1, pageSize: 24, pages: 1, hasMore: false });
    expect(comicsPagination(25, 1)).toEqual({ total: 25, page: 1, pageSize: 24, pages: 2, hasMore: true });
    expect(comicsPagination(57, 3)).toEqual({ total: 57, page: 3, pageSize: 24, pages: 3, hasMore: false });
    expect(comicsPagination(-5, 1).total).toBe(0);
  });

  it('sortComicChapters: нумерованные по возрастанию, затем ненумерованные по тексту, затем по типу', () => {
    const chapters = [
      { id: 'sp', chapter_number: null, chapter_number_text: 'Спешл 10', chapter_kind: 'special' },
      { id: 'c10', chapter_number: 10, chapter_number_text: '10', chapter_kind: 'regular' },
      { id: 'b2', chapter_number: null, chapter_number_text: 'Бонус 2', chapter_kind: 'bonus' },
      { id: 'c2', chapter_number: 2, chapter_number_text: '2', chapter_kind: 'regular' },
      { id: 'b1', chapter_number: null, chapter_number_text: 'Бонус 1', chapter_kind: 'bonus' },
      { id: 'c2.5', chapter_number: 2.5, chapter_number_text: '2.5', chapter_kind: 'regular' },
    ];
    expect(sortComicChapters(chapters).map((c) => c.id)).toEqual(['c2', 'c2.5', 'c10', 'b1', 'b2', 'sp']);
    expect(sortComicChapters([])).toEqual([]);
  });
});

describe('comics/labels и comics/embed', () => {
  it('подписи типов/статусов/ролей с безопасным фолбэком', () => {
    expect(comicKindLabel('manga')).toBe('Манга');
    expect(comicKindLabel('unknown-kind')).toBe('Комикс');
    expect(comicKindLabel(null)).toBe('Комикс');
    expect(comicStatusLabel('ongoing')).toBe('Выходит');
    expect(comicStatusLabel(null)).toBe('');
    expect(comicRoleLabel('source')).toBe('Первоисточник для аниме');
    expect(comicRoleLabel('nope')).toBe('');
    expect(comicChapterKindLabel('bonus')).toBe('Бонус');
    expect(comicChapterKindLabel(undefined)).toBe('Глава');
    expect(comicGenreLabel('action')).toBe('Экшен');
    expect(comicGenreLabel('unknown-genre')).toBe('unknown-genre');
  });

  it('comicChapterLabel: тип + номер, без дублирования, если текст уже начинается с типа', () => {
    expect(comicChapterLabel({ chapter_kind: 'regular', chapter_number_text: '1' })).toBe('Глава 1');
    expect(comicChapterLabel({ chapter_kind: 'bonus', chapter_number_text: 'Бонус 1' })).toBe('Бонус 1');
    expect(comicChapterLabel({ chapter_kind: 'bonus', chapter_number_text: 'бонус 12' })).toBe('бонус 12');
    expect(comicChapterLabel({ chapter_kind: 'bonus', chapter_number_text: 'Бонус' })).toBe('Бонус');
    expect(comicChapterLabel({ chapter_kind: 'special', chapter_number_text: '  ' })).toBe('Спешл');
    expect(comicChapterLabel({ chapter_kind: null, chapter_number_text: '2.5' })).toBe('Глава 2.5');
    expect(comicChapterLabel({})).toBe('Глава');
  });

  it('comicReleaseLabel: день / месяц / год / неизвестная точность', () => {
    expect(comicReleaseLabel('2023-07-05', 'day', 2023)).toBe('5 июля 2023');
    expect(comicReleaseLabel('2023-07-05', 'month', 2023)).toBe('июля 2023');
    expect(comicReleaseLabel('2023-07-05', 'year', 2023)).toBe('2023');
    expect(comicReleaseLabel('2023-07-05', 'unknown', 2023)).toBe('2023');
    expect(comicReleaseLabel(null, 'unknown', 2019)).toBe('2019');
    expect(comicReleaseLabel(null, null, null)).toBeNull();
  });

  it('parseEmbedOrigins: только https-origin без учётных данных и дублей', () => {
    const origins = parseEmbedOrigins(
      'https://reader.example.com/path, http://insecure.example.com https://user:pass@evil.example.com https://reader.example.com https://cdn.example.org:8443/x not-a-url',
    );
    expect(origins).toEqual(['https://reader.example.com', 'https://cdn.example.org:8443']);
    expect(parseEmbedOrigins('')).toEqual([]);
    expect(parseEmbedOrigins(null)).toEqual([]);
  });

  it('isAllowedEmbedUrl: origin в allowlist, https, без учётных данных', () => {
    const origins = ['https://reader.example.com'];
    expect(isAllowedEmbedUrl('https://reader.example.com/ch/1?x=1', origins)).toBe(true);
    expect(isAllowedEmbedUrl('http://reader.example.com/ch/1', origins)).toBe(false);
    expect(isAllowedEmbedUrl('https://evil.example.com/ch/1', origins)).toBe(false);
    expect(isAllowedEmbedUrl('https://user:pass@reader.example.com/ch/1', origins)).toBe(false);
    expect(isAllowedEmbedUrl('https://reader.example.com.evil.com/ch/1', origins)).toBe(false);
    expect(isAllowedEmbedUrl('not a url', origins)).toBe(false);
    expect(isAllowedEmbedUrl('https://reader.example.com/ch/1', [])).toBe(false);
    expect(isAllowedEmbedUrl(null, origins)).toBe(false);
  });
});
