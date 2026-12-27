import type { Metadata } from 'next';
import Link from 'next/link';
import { genreStats, searchCatalogQuery } from '@/lib/catalog';
import { SEARCH_PER_PAGE, type SearchSort } from '@/lib/search';
import type { TitleStatus, TitleType } from '@/lib/types';
import { GENRE_LABELS, SORT_LABELS, STATUS_LABELS, TYPE_LABELS } from '@/lib/labels';
import { PosterGrid } from '@/components/anime/PosterGrid';
import { Pagination } from '@/components/anime/Pagination';
import { SortSelect } from '@/components/anime/SortSelect';
import { SearchForm, type SearchFormParams } from '@/components/layout/SearchForm';

export const metadata: Metadata = {
  title: 'Поиск',
  description: 'Поиск по каталогу AniNova: русские и ромадзи-названия, жанры, годы; опечатки и транслитерация прощаются.',
  /* S3.2: все /search?q=… канонизируются на чистый /search — поисковые страницы
     не должны плодить индексируемые дубли. */
  alternates: { canonical: '/search' },
};

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const asString = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? '') : (v ?? ''));
const asList = (v: string | string[] | undefined): string[] => {
  const raw = Array.isArray(v) ? v : v ? [v] : [];
  return [...new Set(raw.flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean))];
};

const SEARCH_SORTS: SearchSort[] = ['relevance', 'pop', 'score', 'new', 'az'];
const SEARCH_SORT_LABELS: Record<string, string> = {
  relevance: 'По релевантности',
  ...SORT_LABELS,
};
const TYPE_KEYS = Object.keys(TYPE_LABELS) as TitleType[];
const STATUS_KEYS = Object.keys(STATUS_LABELS) as TitleStatus[];
const SORTS = new Set<string>(SEARCH_SORTS);

export default async function SearchPage({ searchParams }: Props) {
  const sp = await searchParams;
  const query = asString(sp.q).trim();
  const genres = asList(sp.genre);
  const typeRaw = asString(sp.type);
  const type = TYPE_KEYS.includes(typeRaw as TitleType) ? (typeRaw as TitleType) : '';
  const statusRaw = asString(sp.status);
  const status = STATUS_KEYS.includes(statusRaw as TitleStatus) ? (statusRaw as TitleStatus) : '';
  const yearRaw = asString(sp.year).trim();
  const year = /^\d{4}(\s*-\s*\d{4})?$/.test(yearRaw) ? yearRaw.replace(/\s+/g, '') : '';
  const sortRaw = asString(sp.sort);
  const sort: SearchSort | undefined = SORTS.has(sortRaw) ? (sortRaw as SearchSort) : undefined;
  const pageNum = Number.parseInt(asString(sp.page) || '1', 10);
  const page = Number.isFinite(pageNum) && pageNum > 0 ? pageNum : 1;

  const hasCriteria = Boolean(query || genres.length || type || status || year);
  const result = hasCriteria
    ? searchCatalogQuery({ q: query, genres, type: type || undefined, status: status || undefined, year: year || undefined, sort, page, perPage: SEARCH_PER_PAGE })
    : null;

  const genreCounts = genreStats();
  const topGenres = genreCounts.slice(0, 24);
  const effectiveSort: SearchSort = sort ?? (query ? 'relevance' : 'pop');

  /* Параметры, которые форма обязана сохранять при вводе нового запроса. */
  const formParams: SearchFormParams = {
    type: type || undefined,
    status: status || undefined,
    year: year || undefined,
    sort: sort && sort !== 'relevance' ? sort : undefined,
    genre: genres.length ? genres.join(',') : undefined,
  };

  const urlWith = (patch: Record<string, string | null>, pageOverride?: number): string => {
    const p = new URLSearchParams();
    const base: Record<string, string | null> = {
      q: query || null,
      type: type || null,
      status: status || null,
      year: year || null,
      sort: sort && sort !== 'relevance' ? sort : null,
      ...patch,
    };
    for (const [k, v] of Object.entries(base)) {
      if (k === 'genre' || k === 'genreDel' || k === 'genreAdd') continue;
      if (v) p.set(k, v);
    }
    let list = genres;
    if (patch.genreDel) list = list.filter((g) => g !== patch.genreDel);
    if (patch.genreAdd && !list.includes(patch.genreAdd)) list = [...list, patch.genreAdd];
    if (patch.genre) {
      list = [];
      p.set('genre', patch.genre);
    } else if (list.length) {
      p.set('genre', list.join(','));
    }
    if (pageOverride && pageOverride > 1) p.set('page', String(pageOverride));
    const s = p.toString();
    return `/search${s ? `?${s}` : ''}`;
  };

  const activeChips: { label: string; href: string }[] = [];
  if (type) activeChips.push({ label: TYPE_LABELS[type], href: urlWith({ type: null }) });
  if (status) activeChips.push({ label: STATUS_LABELS[status], href: urlWith({ status: null }) });
  if (year) activeChips.push({ label: `Год: ${year}`, href: urlWith({ year: null }) });
  if (sort && sort !== 'relevance' && sort !== 'pop') activeChips.push({ label: SEARCH_SORT_LABELS[sort] ?? sort, href: urlWith({ sort: null }) });
  for (const g of genres) activeChips.push({ label: GENRE_LABELS[g] ?? g, href: urlWith({ genreDel: g }) });

  return (
    <div className="container catalog-layout search-layout">
      <div className="search-main">
        <header className="page-head">
          <h1>Поиск</h1>
          <p>Ищем по русскому названию, ромадзи, английскому имени, жанрам и годам — опечатки и раскладка не страшны.</p>
        </header>
        <SearchForm initial={query} params={formParams} />

        {activeChips.length ? (
          <div className="chips search-chips" aria-label="Активные фильтры">
            {activeChips.map((c) => (
              <Link key={c.label} className="chip is-active" href={c.href}>
                {c.label} ✕
              </Link>
            ))}
            <Link className="chip" href={query ? `/search?q=${encodeURIComponent(query)}` : '/search'}>
              Сбросить всё
            </Link>
          </div>
        ) : null}

        {result && result.total > 0 ? (
          <>
            <p className="search-count" aria-live="polite">
              Нашлось: {result.total}
              {result.pages > 1 ? ` · страница ${result.page} из ${result.pages}` : ''}
            </p>
            <PosterGrid titles={result.items} />
            <Pagination page={result.page} pages={result.pages} href={(p) => urlWith({}, p)} />
          </>
        ) : result ? (
          <div className="empty-state">
            <h2>Пусто</h2>
            <p>
              {query ? `По запросу «${query}»` : 'По выбранным фильтрам'} ничего нет. Попробуйте короче («фрирен», «клинок», «меха»), уберите часть
              фильтров или проверьте раскладку.
            </p>
          </div>
        ) : (
          <div className="empty-state">
            <h2>Начните вводить запрос</h2>
            <p>Например: «Фрирен», «Sousou», «романтика 2024», «frieren» или «Твоё имя».</p>
          </div>
        )}
      </div>

      <aside className="catalog-side search-side" aria-label="Фильтры поиска">
        <form method="GET" action="/search" className="filters-side">
          {query ? <input type="hidden" name="q" value={query} /> : null}
          <div className="filters-side__block">
            <span className="field__label">Год</span>
            <input className="input" type="text" inputMode="numeric" name="year" defaultValue={year} placeholder="2024 или 2010-2020" aria-label="Год или диапазон" />
          </div>
          <div className="filters-side__block">
            <span className="field__label">Тип</span>
            <div className="checks checks--2col">
              {TYPE_KEYS.map((t) => (
                <label key={t} className="check">
                  <input type="radio" name="type" value={t} defaultChecked={type === t} />
                  <span>{TYPE_LABELS[t]}</span>
                </label>
              ))}
              <label className="check">
                <input type="radio" name="type" value="" defaultChecked={!type} />
                <span>Все</span>
              </label>
            </div>
          </div>
          <div className="filters-side__block">
            <span className="field__label">Статус</span>
            <div className="checks checks--2col">
              {STATUS_KEYS.map((s) => (
                <label key={s} className="check">
                  <input type="radio" name="status" value={s} defaultChecked={status === s} />
                  <span>{STATUS_LABELS[s]}</span>
                </label>
              ))}
              <label className="check">
                <input type="radio" name="status" value="" defaultChecked={!status} />
                <span>Любой</span>
              </label>
            </div>
          </div>
          <details className="filters-side__block filters-side__genres" open={Boolean(genres.length)}>
            <summary className="field__label">Жанры {genres.length ? `· ${genres.length}` : ''}</summary>
            <div className="checks">
              {topGenres.map((g) => (
                <label key={g.slug} className="check">
                  <input type="checkbox" name="genre" value={g.slug} defaultChecked={genres.includes(g.slug)} />
                  <span>
                    {GENRE_LABELS[g.slug] ?? g.slug} <em>{g.count}</em>
                  </span>
                </label>
              ))}
            </div>
          </details>
          <div className="filters-side__block">
            <span className="field__label">Сортировка</span>
            <SortSelect value={effectiveSort} labels={SEARCH_SORT_LABELS} />
          </div>
          <div className="filters-side__actions">
            <button className="btn btn--primary btn--md" type="submit">
              Применить
            </button>
            <Link className="btn btn--ghost btn--md" href={query ? `/search?q=${encodeURIComponent(query)}` : '/search'}>
              Сброс
            </Link>
          </div>
        </form>
      </aside>
    </div>
  );
}
