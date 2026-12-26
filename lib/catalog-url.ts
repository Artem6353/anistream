import type { CatalogQuery } from './types';

/**
 * Построение ссылок каталога (P2, GB-10).
 *
 * Раньше `href()` и `chipHref()` в app/catalog/page.tsx не переносили `year`:
 * страница читала `sp.year` и фильтровала по нему, но любая пагинация, чип или
 * повторный поиск теряли точный год. Вынесено в чистые функции, чтобы покрыть тестами.
 */

function baseParams(query: CatalogQuery): URLSearchParams {
  const p = new URLSearchParams();
  if (query.q) p.set('q', query.q);
  query.genres?.forEach((g) => p.append('genre', g));
  if (query.type) p.set('type', query.type);
  if (query.status) p.set('status', query.status);
  if (query.year) p.set('year', query.year);
  if (query.yearFrom) p.set('year_from', query.yearFrom);
  if (query.yearTo) p.set('year_to', query.yearTo);
  if (query.length) p.set('length', query.length);
  if (query.view === 'list') p.set('view', 'list');
  if (query.sort && query.sort !== 'pop') p.set('sort', query.sort);
  return p;
}

/** Ссылка на страницу каталога с текущими фильтрами (page > 1 добавляется в URL). */
export function catalogHref(query: CatalogQuery, page = 1): string {
  const p = baseParams(query);
  if (page > 1) p.set('page', String(page));
  const s = p.toString();
  return `/catalog${s ? `?${s}` : ''}`;
}

/**
 * Ссылка каталога с точечной правкой параметров: `null` снимает фильтр, строка —
 * задаёт; `genreAdd`/`genreDel` добавляют/убирают один жанр, не трогая остальные.
 */
export function catalogChipHref(query: CatalogQuery, patch: Record<string, string | null>): string {
  const { genreAdd, genreDel, ...rest } = patch;
  const p = baseParams(query);
  for (const [k, v] of Object.entries(rest)) {
    if (v === null || v === '') p.delete(k);
    else p.set(k, v);
  }
  if (genreAdd) p.append('genre', genreAdd);
  if (genreDel) {
    const all = p.getAll('genre').filter((g) => g !== genreDel);
    p.delete('genre');
    all.forEach((g) => p.append('genre', g));
  }
  const s = p.toString();
  return `/catalog${s ? `?${s}` : ''}`;
}
