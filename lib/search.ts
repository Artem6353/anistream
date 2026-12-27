import type { Title } from './types';
import { LENGTH_BUCKETS, genreLabel } from './labels';
import { episodeCount } from './episodes';

/**
 * Глобальный поиск v2 (P2, GB-02): серверный ранжированный поиск по каталогу.
 *
 * Раньше 'searchTitles' (lib/catalog.ts) умел только OR-семантику по подстрокам
 * (ru/romaji/en/жанр/год): запрос «фрирен романтика» находил всё, где есть хоть
 * одно слово, опечатки («фриррен», «frierenn») не находились вовсе, запрос
 * латиницей не искал по русскому названию, а у /search не было фильтров,
 * сортировок и пагинации.
 *
 * Здесь — чистый модуль без fs/сети (тестируется в vitest):
 *  - нормализация (регистр, ё→е, пунктуация → пробел);
 *  - разбивка на термины и AND-семантика (каждый термин должен найтись);
 *  - взвешенное ранжирование по полям (ru, алиасы, shikimori.ru, romaji, en,
 *    slug, студии, жанры, год);
 *  - транслитерация RU↔EN (запрос «frieren» находит «Фрирен» и наоборот);
 *  - опечатки: ограниченное расстояние Дамерау–Левенштейна (1 правка для
 *    4–6 символов, 2 правки для 7+; короткие и числовые термины — точно);
 *  - фильтры (type, genres, status, year/yearFrom/yearTo, length), сортировки
 *    (relevance/pop/score/new/az) и пагинация с санитизацией page/perPage.
 */

export type SearchSort = 'relevance' | 'pop' | 'score' | 'new' | 'az';

export interface SearchQuery {
  q?: string;
  type?: string;
  genres?: string[];
  status?: string;
  year?: string;
  yearFrom?: string;
  yearTo?: string;
  length?: string;
  sort?: SearchSort;
  page?: number;
  perPage?: number;
}

export interface SearchResult {
  items: Title[];
  total: number;
  page: number;
  pages: number;
  perPage: number;
  query: string;
}

export const SEARCH_PER_PAGE = 24;
export const SEARCH_MAX_PER_PAGE = 48;
/** Алиасы — через запятую в строке (для будущего поля в каталоге/БД). */
export const SEARCH_ALIAS_SEPARATOR = /\s*[|;]\s*/;

/* ------------------------------- Нормализация ------------------------------- */

/** Нижний регистр, ё→е, всё кроме латиницы/кириллицы/цифр → пробел. */
export function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-z0-9а-я]+/g, ' ')
    .trim();
}

export function tokenize(input: string): string[] {
  const n = normalizeText(input);
  return n ? n.split(' ') : [];
}

const CYR_RE = /[а-я]/;

export function hasCyrillic(input: string): boolean {
  return CYR_RE.test(input);
}

const TRANSLIT_RU: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u',
  ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e',
  ю: 'yu', я: 'ya',
};

/** Транслитерация кириллицы в латиницу (для кросс-язычного сравнения). */
export function translitRu(input: string): string {
  let out = '';
  for (const ch of input.toLowerCase()) out += TRANSLIT_RU[ch] ?? ch;
  return out.replace(/[^a-z0-9]+/g, ' ').trim();
}

/* -------------------------- Расстояние Дамерау–Лев. ------------------------- */

/**
 * Расстояние Дамерау–Левенштейна (оптимальное строковое выравнивание:
 * вставка/удаление/замена/перестановка соседних букв), ограниченное 'max'.
 * Если истинное расстояние больше max, возвращается max + 1.
 */
export function damerauLevenshtein(a: string, b: string, max = 2): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  const inf = max + 1;
  if (Math.abs(la - lb) > max) return inf;
  if (la === 0) return Math.min(lb, inf);
  if (lb === 0) return Math.min(la, inf);

  let prev2: number[] = new Array<number>(lb + 1).fill(inf);
  let prev: number[] = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = Math.min(j, inf);

  for (let i = 1; i <= la; i++) {
    const cur: number[] = new Array<number>(lb + 1).fill(inf);
    cur[0] = Math.min(i, inf);
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = Math.min(v, inf);
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[lb];
}

/** Допуск опечаток для термина: 0 для коротких/числовых, 1 для 4–6, 2 для 7+. */
export function fuzzBudget(term: string): number {
  if (/^[0-9]+$/.test(term)) return 0;
  if (term.length >= 7) return 2;
  if (term.length >= 4) return 1;
  return 0;
}

/* --------------------------------- Документ --------------------------------- */

interface Field {
  text: string;
  tokens: string[];
  weight: number;
}

interface SearchDoc {
  title: Title;
  fields: Field[];
  /** Латинизированные кириллические поля: для запросов латиницей. */
  translitFields: Field[];
  genreTokens: string[];
  genreSlugs: string[];
  years: string[];
}

function field(text: string, weight: number): Field {
  return { text, tokens: text ? text.split(' ') : [], weight };
}

function buildDoc(t: Title): SearchDoc {
  const ru = normalizeText(t.ru ?? '');
  const aliasesRaw = (t.aliases ?? []).join(' | ');
  const aliases = normalizeText(aliasesRaw);
  const shikiRu = normalizeText(t.shikimori?.ru ?? '');
  const romaji = normalizeText(t.romaji ?? '');
  const en = normalizeText(t.en ?? '');
  const slug = normalizeText((t.slug ?? '').replace(/-/g, ' '));
  const studios = normalizeText((t.studios ?? []).join(' '));

  const fields: Field[] = [
    field(ru, 10),
    field(aliases, 9),
    field(shikiRu, 8),
    field(romaji, 8),
    field(en, 5),
    field(slug, 4),
    field(studios, 3),
  ].filter((f) => f.text.length > 0);

  const translitFields: Field[] = [];
  for (const src of [field(ru, 10), field(aliases, 9), field(shikiRu, 8)]) {
    if (!src.text) continue;
    const tr = translitRu(src.text);
    if (tr) translitFields.push({ text: tr, tokens: tr.split(' '), weight: src.weight * 0.8 });
  }

  const genreLabels = (t.genres ?? []).map((g) => normalizeText(genreLabel(g))).filter(Boolean);
  const genreSlugs = (t.genres ?? []).map((g) => normalizeText(g)).filter(Boolean);
  const genreTokens = [...new Set([...genreLabels, ...genreSlugs].flatMap((g) => g.split(' ')).filter(Boolean))];

  return {
    title: t,
    fields,
    translitFields,
    genreTokens,
    genreSlugs,
    years: t.year > 0 ? [String(t.year)] : [],
  };
}

/**
 * Совпадение термина с полем: точное совпадение всего поля, префикс поля,
 * вхождение подстрокой (от 3 символов), точное слово, префикс слова, опечатка.
 */
function scoreField(term: string, f: Field): number {
  let best = 0;
  const text = f.text;
  if (!text) return 0;
  if (text === term) return f.weight * 6;
  if (text.startsWith(term)) best = Math.max(best, f.weight * 3.2);
  else if (term.length >= 3 && text.includes(term)) best = Math.max(best, f.weight * 1.4);

  for (const tok of f.tokens) {
    if (tok === term) return f.weight * 3;
    if (term.length >= 2 && tok.startsWith(term)) best = Math.max(best, f.weight * 2.3);
  }

  const budget = fuzzBudget(term);
  if (budget > 0) {
    for (const tok of f.tokens) {
      if (tok === term) continue;
      if (Math.abs(tok.length - term.length) > budget) continue;
      const d = damerauLevenshtein(term, tok, budget);
      if (d <= budget) best = Math.max(best, f.weight * (d === 1 ? 1.5 : 1.1));
    }
    /* Короткое название целиком: «фрирен» ↔ «фриррен» без разбиения на слова. */
    if (best < f.weight * 1.5 && text.length <= term.length + budget + 2) {
      const d = damerauLevenshtein(term, text, budget);
      if (d <= budget) best = Math.max(best, f.weight * (d === 1 ? 1.8 : 1.3));
    }
  }
  return best;
}

function scoreDocTerm(term: string, doc: SearchDoc): number {
  let best = 0;
  for (const f of doc.fields) best = Math.max(best, scoreField(term, f));

  /* Кросс-язычные совпадения: кириллический запрос → латинские поля через
     транслитерацию запроса; латинский запрос → кириллические поля через
     транслитерацию полей. */
  if (hasCyrillic(term)) {
    const lat = translitRu(term);
    if (lat && lat !== term) {
      for (const f of doc.fields) {
        if (/[а-я]/.test(f.text)) continue; // кириллическое поле уже проверено выше
        best = Math.max(best, scoreField(lat, { ...f, weight: f.weight * 0.7 }));
      }
    }
  } else {
    for (const f of doc.translitFields) best = Math.max(best, scoreField(term, f));
  }

  /* Год: точное совпадение с термином. */
  for (const y of doc.years) if (y === term) best = Math.max(best, 8);

  /* Жанры: подпись («романтика») и слаг («sci-fi»). */
  for (const g of doc.genreSlugs) {
    if (g === term) best = Math.max(best, 6);
    else if (term.length >= 3 && g.startsWith(term)) best = Math.max(best, 4);
  }
  for (const tok of doc.genreTokens) {
    if (tok === term) best = Math.max(best, 5);
    else if (term.length >= 3 && tok.startsWith(term)) best = Math.max(best, 3);
  }

  return best;
}

/** Итоговый счёт тайтла по запросу; 0 — хотя бы один термин не нашёлся (AND). */
export function scoreTitle(title: Title, terms: string[], doc?: SearchDoc): number {
  if (!terms.length) return 0;
  const d = doc ?? buildDoc(title);
  let sum = 0;
  for (const term of terms) {
    const s = scoreDocTerm(term, d);
    if (s <= 0) return 0;
    sum += s;
  }
  const pop = Math.log10((title.favourites ?? 0) + 1) * 0.5;
  const rating = (title.score ?? 0) * 0.05;
  return sum + pop + rating;
}

/** Ранжированный поиск по готовому списку тайтлов (AND по терминам). */
export function rankTitles(titles: Title[], q: string, limit?: number): Title[] {
  const terms = tokenize(q);
  if (!terms.length) return [];
  const scored: { title: Title; score: number; order: number }[] = [];
  for (let i = 0; i < titles.length; i++) {
    const t = titles[i];
    const score = scoreTitle(t, terms);
    if (score > 0) scored.push({ title: t, score, order: i });
  }
  scored.sort((a, b) => b.score - a.score || b.title.favourites - a.title.favourites || a.order - b.order);
  const out = scored.map((x) => x.title);
  return typeof limit === 'number' ? out.slice(0, Math.max(0, limit)) : out;
}

/* -------------------------------- Фильтры ---------------------------------- */

function parseYearRange(year: string | undefined): { from?: number; to?: number } | null {
  if (!year) return null;
  const m = /^(\d{4})\s*-\s*(\d{4})$/.exec(year.trim());
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return { from: Math.min(a, b), to: Math.max(a, b) };
  }
  const n = Number(year.trim());
  if (Number.isInteger(n) && n > 0) return { from: n, to: n };
  return null;
}

function num(v: string | number | undefined): number | undefined {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}

const effScore = (t: Title) => ((t.metaSource === 'jikan' ? t.score * 0.95 : t.score) || 0);
const effPop = (t: Title) => ((t.metaSource === 'jikan' ? t.favourites * 0.95 : t.favourites) || 0);

function sortBy(items: { title: Title; score: number }[], sort: SearchSort): void {
  switch (sort) {
    case 'score':
      items.sort((a, b) => effScore(b.title) - effScore(a.title) || effPop(b.title) - effPop(a.title));
      break;
    case 'new':
      items.sort(
        (a, b) =>
          Number(a.title.status === 'upcoming') - Number(b.title.status === 'upcoming') ||
          b.title.year - a.title.year ||
          b.title.favourites - a.title.favourites,
      );
      break;
    case 'az':
      items.sort((a, b) => a.title.ru.localeCompare(b.title.ru, 'ru'));
      break;
    case 'relevance':
      items.sort((a, b) => b.score - a.score || b.title.favourites - a.title.favourites);
      break;
    default:
      items.sort((a, b) => effPop(b.title) - effPop(a.title));
  }
}

/** Поиск + фильтры + сортировка + пагинация (используется /search, /api/search, filterCatalog). */
export function searchCatalog(titles: Title[], query: SearchQuery, defaultPerPage = SEARCH_PER_PAGE): SearchResult {
  const q = (query.q ?? '').trim();
  const terms = tokenize(q);

  let scored: { title: Title; score: number }[];
  if (terms.length) {
    scored = [];
    for (const t of titles) {
      const score = scoreTitle(t, terms);
      if (score > 0) scored.push({ title: t, score });
    }
  } else {
    scored = titles.map((title) => ({ title, score: 0 }));
  }

  const genres = (query.genres ?? []).map((g) => g.trim()).filter(Boolean);
  if (genres.length) scored = scored.filter((x) => genres.every((g) => x.title.genres.includes(g)));
  if (query.type) scored = scored.filter((x) => x.title.type === query.type);
  if (query.status) scored = scored.filter((x) => x.title.status === query.status);

  const yr = parseYearRange(query.year);
  if (yr?.from !== undefined) scored = scored.filter((x) => x.title.year >= yr.from!);
  if (yr?.to !== undefined) scored = scored.filter((x) => x.title.year <= yr.to!);
  const yFrom = num(query.yearFrom);
  const yTo = num(query.yearTo);
  if (yFrom !== undefined) scored = scored.filter((x) => x.title.year >= yFrom);
  if (yTo !== undefined) scored = scored.filter((x) => x.title.year <= yTo);

  if (query.length) {
    const bucket = LENGTH_BUCKETS[query.length as keyof typeof LENGTH_BUCKETS];
    if (bucket) {
      scored = scored.filter((x) => {
        const n = episodeCount(x.title);
        return n !== null && bucket.test(n);
      });
    }
  }

  const sort: SearchSort = query.sort ?? (terms.length ? 'relevance' : 'pop');
  sortBy(scored, sort);

  const total = scored.length;
  const rawPerPage = Number(query.perPage);
  const perPage =
    Number.isFinite(rawPerPage) && rawPerPage >= 1
      ? Math.min(SEARCH_MAX_PER_PAGE, Math.trunc(rawPerPage))
      : defaultPerPage;
  const pages = Math.max(1, Math.ceil(total / perPage));
  const rawPage = Number(query.page ?? 1);
  const page = Number.isFinite(rawPage) ? Math.min(Math.max(1, Math.trunc(rawPage)), pages) : 1;

  return {
    items: scored.slice((page - 1) * perPage, page * perPage).map((x) => x.title),
    total,
    page,
    pages,
    perPage,
    query: q,
  };
}
