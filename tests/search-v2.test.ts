import { describe, expect, it } from 'vitest';
import {
  damerauLevenshtein,
  fuzzBudget,
  normalizeText,
  rankTitles,
  scoreTitle,
  searchCatalog,
  tokenize,
  translitRu,
  type SearchQuery,
} from '@/lib/search';
import { filterCatalog, searchTitles } from '@/lib/catalog';
import type { Title } from '@/lib/types';
import { GET } from '../app/api/search/route';

/** Синтетический тайтл: поля по умолчанию + переопределения. */
function mk(over: Partial<Title> & { slug: string; ru: string; romaji: string }): Title {
  return {
    anilistId: Math.floor(Math.random() * 1e6),
    type: 'tv',
    year: 2024,
    status: 'finished',
    episodes: 12,
    score: 8,
    favourites: 100,
    genres: [],
    poster: '',
    description: '',
    ...over,
  };
}

const alpha = mk({ slug: 'alpha-romance', ru: 'Альфа Романтика', romaji: 'Alpha Romance', genres: ['romance'], year: 2024 });
const alpha2 = mk({ slug: 'alpha', ru: 'Альфа', romaji: 'Alpha Beta', genres: ['action'], year: 2020 });
const klmok = mk({ slug: 'klinok', ru: 'Клинок', romaji: 'Klinok', genres: ['action'], year: 2019 });
const meh = mk({ slug: 'mekha', ru: 'Меха', romaji: 'Mekha', genres: ['mecha'], year: 2018 });
const frierenSyn = mk({ slug: 'frieren-syn', ru: 'Фрирен', romaji: 'Sousou no Frieren', en: 'Frieren', genres: ['fantasy'], year: 2023 });
const frierenMid = mk({ slug: 'frieren-mid', ru: 'Путь во Фриренленд', romaji: 'Path', genres: ['fantasy'], year: 2010 });
const synthetic = [alpha, alpha2, klmok, meh, frierenSyn, frierenMid];

describe('search: нормализация и транслитерация', () => {
  it('normalizeText: регистр, ё→е, пунктуация', () => {
    expect(normalizeText('  Твоё   ИМЯ!! ')).toBe('твое имя');
    expect(normalizeText('Re:Zero — жизнь с нуля')).toBe('re zero жизнь с нуля');
    expect(tokenize('  ')).toEqual([]);
  });
  it('translitRu: кириллица → латиница', () => {
    expect(translitRu('Фрирен')).toBe('friren');
    expect(translitRu('Твоё имя')).toBe('tvoe imya');
    expect(translitRu('Провожающая')).toBe('provozhayushchaya');
  });
});

describe('search: расстояние Дамерау–Левенштейна', () => {
  it('считает замену и перестановку соседних букв', () => {
    expect(damerauLevenshtein('фрирен', 'фриррен', 2)).toBe(1);
    expect(damerauLevenshtein('романтика', 'романитка', 2)).toBe(1);
    expect(damerauLevenshtein('клинок', 'клинек', 1)).toBe(1);
    expect(damerauLevenshtein('абв', 'где', 1)).toBe(2);
    expect(damerauLevenshtein('меч', 'мех', 0)).toBe(1);
  });
  it('fuzzBudget: короткие и числовые термины — только точно', () => {
    expect(fuzzBudget('меч')).toBe(0);
    expect(fuzzBudget('2024')).toBe(0);
    expect(fuzzBudget('меха')).toBe(1);
    expect(fuzzBudget('фрирен')).toBe(1);
    expect(fuzzBudget('провожающая')).toBe(2);
  });
});

describe('search: ранжирование', () => {
  it('AND-семантика: каждый термин должен найтись', () => {
    const res = rankTitles(synthetic, 'альфа романтика');
    expect(res.map((t) => t.slug)).toEqual(['alpha-romance']);
  });
  it('OR-подход ломал бы: «альфа меха» не находит ничего без обоих терминов', () => {
    expect(rankTitles(synthetic, 'альфа меха')).toEqual([]);
  });
  it('точное/префиксное название выше вхождения в середину слова', () => {
    const res = rankTitles(synthetic, 'фрирен');
    expect(res[0].slug).toBe('frieren-syn');
    expect(res.some((t) => t.slug === 'frieren-mid')).toBe(true);
  });
  it('опечатка в 4–6-символьном термине прощается (1 правка)', () => {
    expect(rankTitles(synthetic, 'клинек').map((t) => t.slug)).toContain('klinok');
    expect(rankTitles(synthetic, 'клинко').map((t) => t.slug)).toContain('klinok');
  });
  it('короткий термин не матчится по опечатке', () => {
    expect(rankTitles([meh], 'меч')).toEqual([]);
    expect(rankTitles([meh], 'мех').map((t) => t.slug)).toEqual(['mekha']);
  });
  it('латиница находит кириллицу через транслитерацию (frieren → Фрирен)', () => {
    expect(rankTitles(synthetic, 'frieren').map((t) => t.slug)).toContain('frieren-syn');
  });
  it('кириллица находит ромадзи через транслитерацию (фрирен → Frieren)', () => {
    const onlyRomaji = mk({ slug: 'rom-only', ru: 'Совсем другое', romaji: 'Sousou no Frieren' });
    expect(rankTitles([onlyRomaji], 'фрирен').map((t) => t.slug)).toEqual(['rom-only']);
  });
  it('алиасы участвуют в поиске', () => {
    const withAlias = mk({ slug: 'alias', ru: 'Провожающая в последний путь', romaji: 'Sousou', aliases: ['Фрирен'] });
    expect(scoreTitle(withAlias, tokenize('фрирен'))).toBeGreaterThan(0);
  });
  it('жанр по русской подписи и по слагу', () => {
    expect(rankTitles([alpha, alpha2], 'романтика').map((t) => t.slug)).toEqual(['alpha-romance']);
    expect(rankTitles([alpha, alpha2], 'romance').map((t) => t.slug)).toEqual(['alpha-romance']);
    expect(rankTitles([meh, alpha2], 'меха').map((t) => t.slug)).toContain('mekha');
  });
  it('год как термин', () => {
    expect(rankTitles([alpha, alpha2], '2020').map((t) => t.slug)).toEqual(['alpha']);
  });
  it('пустой запрос → пусто, limit соблюдается', () => {
    expect(rankTitles(synthetic, '   ')).toEqual([]);
    expect(rankTitles(synthetic, 'а', 1).length).toBeLessThanOrEqual(1);
  });
});

describe('search: фильтры, сортировки, пагинация', () => {
  it('фильтры комбинируются с поиском', () => {
    const q: SearchQuery = { type: 'tv', year: '2018-2020', genres: ['action'] };
    const res = searchCatalog(synthetic, q);
    expect(res.items.map((t) => t.slug).sort()).toEqual(['alpha', 'klinok']);
    expect(res.total).toBe(2);
  });
  it('year: точный год и диапазон', () => {
    expect(searchCatalog(synthetic, { year: '2024' }).items.map((t) => t.slug)).toEqual(['alpha-romance']);
    expect(searchCatalog(synthetic, { year: '2010-2019' }).items.map((t) => t.slug).sort()).toEqual(['frieren-mid', 'klinok', 'mekha']);
    expect(searchCatalog(synthetic, { year: 'abcd' }).total).toBe(synthetic.length);
  });
  it('фильтр не теряет результаты сверх лимита поиска (GB-02)', () => {
    const many = Array.from({ length: 620 }, (_, i) =>
      mk({ slug: 'x' + i, ru: 'Тестовый Тайтл ' + i, romaji: 'Test ' + i, genres: i % 2 ? ['action'] : ['romance'], type: i % 3 ? 'tv' : 'movie' }),
    );
    const res = searchCatalog(many, { q: 'тестовый', genres: ['action'], type: 'tv', perPage: 50 });
    expect(res.total).toBe(many.filter((t) => t.genres.includes('action') && t.type === 'tv').length);
    expect(res.total).toBeGreaterThan(200);
  });
  it('сортировки: az, score, pop, new', () => {
    const az = searchCatalog(synthetic, { sort: 'az' }).items.map((t) => t.ru);
    expect(az).toEqual([...az].sort((a, b) => a.localeCompare(b, 'ru')));
    const scored = searchCatalog(synthetic, { sort: 'score' }).items;
    expect(scored.length).toBe(synthetic.length);
    const fresh = searchCatalog(synthetic, { sort: 'new' }).items;
    expect(fresh[0].year).toBeGreaterThanOrEqual(fresh[fresh.length - 1].year);
  });
  it('без q сортировка по умолчанию — популярность, с q — релевантность', () => {
    const byPop = searchCatalog([alpha, alpha2], {}).items;
    expect(byPop[0].slug).toBe('alpha-romance');
    const rel = searchCatalog([frierenMid, frierenSyn], { q: 'фрирен' }).items;
    expect(rel[0].slug).toBe('frieren-syn');
  });
  it('пагинация: page/perPage и санитизация', () => {
    const base = searchCatalog(synthetic, { perPage: 2 });
    expect(base.pages).toBe(3);
    expect(base.items).toHaveLength(2);
    expect(searchCatalog(synthetic, { perPage: 2, page: Number.NaN }).page).toBe(1);
    expect(searchCatalog(synthetic, { perPage: 2, page: -5 }).page).toBe(1);
    expect(searchCatalog(synthetic, { perPage: 2, page: 999 }).page).toBe(3);
    expect(searchCatalog(synthetic, { perPage: 2, page: 999 }).items).toHaveLength(2);
    expect(searchCatalog(synthetic, { perPage: 0 }).perPage).toBe(24);
    expect(searchCatalog(synthetic, { perPage: 9999 }).perPage).toBeLessThanOrEqual(48);
  });
});

describe('search: реальный каталог (titles.json)', () => {
  it('searchTitles находит «Фрирен» по RU и по латинице', () => {
    expect(searchTitles('фрирен')[0]?.slug).toBe('sousou-no-frieren');
    expect(searchTitles('frieren').length).toBeGreaterThan(0);
  });
  it('опечатка «фриррен» всё ещё находит Фрирен', () => {
    expect(searchTitles('фриррен').some((t) => t.slug === 'sousou-no-frieren')).toBe(true);
  });
  it('«романтика 2024» — AND: только романтика 2024 года', () => {
    const res = searchTitles('романтика 2024', 50);
    expect(res.length).toBeGreaterThan(0);
    /* Тайтлы вроде «Ранма 1/2 (2024) 2» 2025 года содержат «2024» в названии —
       это честное совпадение термина, поэтому проверяем оба условия. */
    expect(res.every((t) => t.genres.includes('romance'))).toBe(true);
    expect(res.every((t) => t.year === 2024 || /2024/.test(t.ru + ' ' + t.romaji))).toBe(true);
    expect(res.some((t) => t.year === 2024)).toBe(true);
    expect(res.some((t) => t.slug === 'sousou-no-frieren')).toBe(false);
  });
  it('filterCatalog: поиск + фильтр применяются ко всей выборке', () => {
    const all = filterCatalog({ q: 'фрирен' });
    expect(all.total).toBeGreaterThan(0);
    const fantasy = filterCatalog({ q: 'фрирен', genres: ['fantasy'] });
    expect(fantasy.total).toBeGreaterThan(0);
    expect(fantasy.items.every((t) => t.genres.includes('fantasy'))).toBe(true);
    const movies = filterCatalog({ q: 'фрирен', type: 'movie' });
    expect(movies.items.every((t) => t.type === 'movie')).toBe(true);
    expect(movies.total).toBeLessThanOrEqual(all.total);
  });
});

describe('/api/search v2', () => {
  const call = (qs: string) => GET(new Request('https://aninova.test/api/search' + qs));

  it('совместимый ответ v1: { q, items } + total/page/pages', async () => {
    const res = await call('?q=' + encodeURIComponent('фрирен') + '&limit=5');
    expect(res.status).toBe(200);
    const j = (await res.json()) as {
      q: string;
      items: { slug: string; ru: string; romaji: string; year: number; score: number; poster: string; href: string }[];
      total: number;
      page: number;
      pages: number;
      limit: number;
    };
    expect(j.q).toBe('фрирен');
    expect(j.limit).toBe(5);
    expect(j.items.length).toBeGreaterThan(0);
    expect(j.items.length).toBeLessThanOrEqual(5);
    expect(j.items[0]).toMatchObject({ slug: expect.any(String), href: expect.stringMatching(/^\/anime\//) });
    expect(j.total).toBeGreaterThanOrEqual(j.items.length);
    expect(j.page).toBe(1);
    expect(j.pages).toBeGreaterThanOrEqual(1);
  });

  it('limit санитизируется (abc → 8, 999 → 20)', async () => {
    const a = (await (await call('?q=' + encodeURIComponent('а') + '&limit=abc')).json()) as { limit: number; items: unknown[] };
    expect(a.limit).toBe(8);
    expect(a.items.length).toBeLessThanOrEqual(8);
    const b = (await (await call('?q=' + encodeURIComponent('а') + '&limit=999')).json()) as { limit: number; items: unknown[] };
    expect(b.limit).toBe(20);
    expect(b.items.length).toBeLessThanOrEqual(20);
  });

  it('фильтры type/genre/year/status/sort и пагинация', async () => {
    const j = (await (
      await call('?q=' + encodeURIComponent('фрирен') + '&genre=fantasy&sort=score&limit=3&page=1')
    ).json()) as { items: { slug: string }[]; total: number; page: number; pages: number };
    expect(j.total).toBeGreaterThan(0);
    expect(j.page).toBe(1);
    expect(j.items.length).toBeLessThanOrEqual(3);

    const movies = (await (await call('?type=movie&status=finished&limit=20')).json()) as { items: { slug: string }[]; total: number };
    expect(movies.total).toBeGreaterThan(0);
    expect(movies.items.length).toBeGreaterThan(0);

    const anyGenre = (await (await call('?genre=romance,comedy&year=2024&limit=20')).json()) as { total: number; items: unknown[] };
    expect(anyGenre.total).toBeGreaterThan(0);

    const badSort = (await (await call('?q=frieren&sort=hack&page=abc')).json()) as { page: number; items: unknown[] };
    expect(badSort.page).toBe(1);
    expect(badSort.items.length).toBeGreaterThan(0);
  });

  it('романтика отсекает Фрирен (AND с жанром)', async () => {
    const j = (await (await call('?q=' + encodeURIComponent('фрирен') + '&genre=romance')).json()) as { items: { slug: string }[] };
    expect(j.items.some((i) => i.slug === 'sousou-no-frieren')).toBe(false);
  });

  it('пустой запрос без фильтров → пустой список (как в v1)', async () => {
    const j = (await (await call('')).json()) as { q: string; items: unknown[]; total: number; page: number; pages: number };
    expect(j).toMatchObject({ q: '', items: [], total: 0, page: 1, pages: 1 });
  });
});
