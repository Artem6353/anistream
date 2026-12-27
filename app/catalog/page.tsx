import type { Metadata } from 'next';
import Link from 'next/link';
import { filterCatalog, genreStats, yearsAvailable } from '@/lib/catalog';
import { cachedCatalogPage } from '@/lib/catalog-cache';
import type { CatalogQuery, SortKey, TitleStatus, TitleType } from '@/lib/types';
import { GENRE_LABELS, LENGTH_BUCKETS, SORT_LABELS, STATUS_LABELS, TYPE_LABELS } from '@/lib/labels';
import { PosterCard } from '@/components/anime/PosterCard';
import { PosterRow } from '@/components/anime/PosterRow';
import { Pagination } from '@/components/anime/Pagination';
import { SortSelect } from '@/components/anime/SortSelect';
import { IconGrid, IconList } from '@/components/ui/icons';
import { catalogChipHref, catalogHref } from '@/lib/catalog-url';

export const revalidate = 1800;
export const metadata: Metadata = {
  /* S3.2: убран ручной суффикс «— AniNova» — его добавляет title.template из layout
     (на проде было «… — AniNova · AniNova»). */
  title: 'Каталог аниме онлайн — все тайтлы, фильтры и жанры',
  alternates: { canonical: '/catalog' },
  openGraph: { type: 'website', url: '/catalog', locale: 'ru_RU', siteName: 'AniNova', images: '/opengraph-image' },
  description: 'Полный каталог аниме: фильтры по годам, жанрам, типу, статусу и длине; виды «сетка» и «список».',
};

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const asString = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function CatalogPage({ searchParams }: Props) {
  const sp = await searchParams;
  const query: CatalogQuery = {
    q: asString(sp.q) ?? '',
    genres: sp.genre ? (Array.isArray(sp.genre) ? sp.genre : [sp.genre]) : [],
    type: (asString(sp.type) as TitleType) ?? '',
    status: (asString(sp.status) as TitleStatus) ?? '',
    year: asString(sp.year) ?? '',
    yearFrom: asString(sp.year_from) ?? '',
    yearTo: asString(sp.year_to) ?? '',
    length: (asString(sp.length) as CatalogQuery['length']) ?? '',
    view: asString(sp.view) === 'list' ? 'list' : 'grid',
    sort: (asString(sp.sort) as SortKey) ?? 'pop',
    /* Аудит 30.09 (P2-17): Number('abc')=NaN проваливался в slice → пустая выдача. */
    page: (() => {
      const n = Number.parseInt(asString(sp.page) ?? '1', 10);
      return Number.isFinite(n) && n > 0 ? n : 1;
    })(),
  };
  /* P5: страница каталога (фильтры + сортировка + page) кэшируется в Redis на 5 мин.
     Ключ catalog:page:v1:<hash> под префиксом пространства; без Redis — прежний расчёт. */
  const result = await cachedCatalogPage(query, () => filterCatalog(query));
  const years = yearsAvailable();
  const genres = genreStats();

  /* P2, GB-10: ссылки строят чистые функции lib/catalog-url.ts — они переносят year. */
  const href = (page: number) => catalogHref(query, page);
  const chipHref = (patch: Record<string, string | null>) => catalogChipHref(query, patch);

  return (
    <div className="container catalog-layout">
      <div className="catalog-main">
        <header className="page-head">
          <h1>Список аниме</h1>
          <p>
            Найдено: {result.total} · серверные фильтры, ссылкой можно делиться. Вид:{' '}
            <Link className={query.view === 'grid' ? 'is-active-link' : ''} href={chipHref({ view: null })} aria-label="Сетка">
              <IconGrid size={14} />
            </Link>{' '}
            /{' '}
            <Link className={query.view === 'list' ? 'is-active-link' : ''} href={chipHref({ view: 'list' })} aria-label="Список">
              <IconList size={14} />
            </Link>
          </p>
          <form method="GET" action="/catalog" className="catalog-searchrow">
            <input className="input" type="search" name="q" defaultValue={query.q} placeholder="Название, жанр, год…" />
            {query.genres?.map((g) => (
              <input key={g} type="hidden" name="genre" value={g} />
            ))}
            {/* P2, GB-10: новый поиск сохраняет точный год и остальные фильтры выдачи. */}
            {query.type ? <input type="hidden" name="type" value={query.type} /> : null}
            {query.status ? <input type="hidden" name="status" value={query.status} /> : null}
            {query.year ? <input type="hidden" name="year" value={query.year} /> : null}
            {query.yearFrom ? <input type="hidden" name="year_from" value={query.yearFrom} /> : null}
            {query.yearTo ? <input type="hidden" name="year_to" value={query.yearTo} /> : null}
            {query.length ? <input type="hidden" name="length" value={query.length} /> : null}
            {query.sort && query.sort !== 'pop' ? <input type="hidden" name="sort" value={query.sort} /> : null}
            {query.view === 'list' ? <input type="hidden" name="view" value="list" /> : null}
            <button className="btn btn--primary btn--md" type="submit">
              Найти
            </button>
          </form>
        </header>

        {result.items.length ? (
          query.view === 'list' ? (
            <div className="rows">
              {result.items.map((t) => (
                <PosterRow key={t.slug} title={t} />
              ))}
            </div>
          ) : (
            <div className="poster-grid">
              {result.items.map((t) => (
                <PosterCard key={t.slug} title={t} />
              ))}
            </div>
          )
        ) : (
          <div className="empty-state">
            <h2>Ничего не нашлось</h2>
            <p>Ослабьте фильтры: снимите жанры или расширьте годы.</p>
            <a className="btn btn--primary btn--md" href="/catalog">
              Сбросить фильтры
            </a>
          </div>
        )}

        <Pagination page={result.page} pages={result.pages} href={href} />
      </div>

      <aside className="catalog-side" aria-label="Фильтры">
        <form method="GET" action="/catalog" className="filters-side">
          {query.view === 'list' ? <input type="hidden" name="view" value="list" /> : null}
          {/* P2, GB-10 / поиск с фильтрами: форма фильтров не должна терять q и точный год. */}
          {query.q ? <input type="hidden" name="q" value={query.q} /> : null}
          {query.year ? <input type="hidden" name="year" value={query.year} /> : null}
          <div className="filters-side__block">
            <span className="field__label">Годы</span>
            <div className="years-row">
              <input className="input" type="number" name="year_from" defaultValue={query.yearFrom} placeholder={String(years[years.length - 1] ?? 1960)} min="1950" max="2100" aria-label="Год с" />
              <input className="input" type="number" name="year_to" defaultValue={query.yearTo} placeholder={String(years[0] ?? 2026)} min="1950" max="2100" aria-label="Год по" />
            </div>
          </div>

          <div className="filters-side__block">
            <span className="field__label">Тип</span>
            <div className="checks checks--2col">
              {(Object.keys(TYPE_LABELS) as TitleType[]).map((t) => (
                <label key={t} className="check">
                  <input type="radio" name="type" value={t} defaultChecked={query.type === t} />
                  <span>{TYPE_LABELS[t]}</span>
                </label>
              ))}
              <label className="check">
                <input type="radio" name="type" value="" defaultChecked={!query.type} />
                <span>Все</span>
              </label>
            </div>
          </div>

          <div className="filters-side__block">
            <span className="field__label">Статус</span>
            <div className="checks checks--2col">
              {(Object.keys(STATUS_LABELS) as TitleStatus[]).map((s) => (
                <label key={s} className="check">
                  <input type="radio" name="status" value={s} defaultChecked={query.status === s} />
                  <span>{STATUS_LABELS[s]}</span>
                </label>
              ))}
              <label className="check">
                <input type="radio" name="status" value="" defaultChecked={!query.status} />
                <span>Любой</span>
              </label>
            </div>
          </div>

          <div className="filters-side__block">
            <span className="field__label">Количество серий</span>
            <div className="checks">
              {Object.entries(LENGTH_BUCKETS).map(([key, b]) => (
                <label key={key} className="check">
                  <input type="radio" name="length" value={key} defaultChecked={query.length === key} />
                  <span>{b.label}</span>
                </label>
              ))}
              <label className="check">
                <input type="radio" name="length" value="" defaultChecked={!query.length} />
                <span>Любое</span>
              </label>
            </div>
          </div>

          <details className="filters-side__block filters-side__genres" open={Boolean(query.genres?.length)}>
            <summary className="field__label">Жанры {query.genres?.length ? `· ${query.genres.length}` : ''}</summary>
            <div className="checks">
              {genres.slice(0, 30).map((g) => (
                <label key={g.slug} className="check">
                  <input type="checkbox" name="genre" value={g.slug} defaultChecked={query.genres?.includes(g.slug)} />
                  <span>
                    {GENRE_LABELS[g.slug] ?? g.slug} <em>{g.count}</em>
                  </span>
                </label>
              ))}
            </div>
          </details>

          <div className="filters-side__block">
            <span className="field__label">Сортировка</span>
            <SortSelect value={query.sort ?? 'pop'} labels={SORT_LABELS} />
          </div>

          <div className="filters-side__actions">
            <button className="btn btn--primary btn--md" type="submit">
              Применить
            </button>
            <a className="btn btn--ghost btn--md" href={query.view === 'list' ? '/catalog?view=list' : '/catalog'}>
              Сброс
            </a>
          </div>
        </form>

        {query.genres?.length || query.year ? (
          <div className="chips" style={{ marginTop: 12 }}>
            {query.genres?.map((g) => (
              <Link key={g} className="chip is-active" href={chipHref({ genreDel: g })}>
                {GENRE_LABELS[g] ?? g} ✕
              </Link>
            ))}
            {query.year ? (
              <Link className="chip is-active" href={chipHref({ year: null })}>
                Год: {query.year} ✕
              </Link>
            ) : null}
          </div>
        ) : null}
      </aside>
    </div>
  );
}
