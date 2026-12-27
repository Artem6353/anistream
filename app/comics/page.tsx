import type { Metadata } from 'next';
import Link from 'next/link';
import { getComicsFacets, listComics } from '@/lib/comics/data';
import { COMIC_KINDS, COMICS_MAX_QUERY_LENGTH, parseComicsListParams } from '@/lib/comics/query';
import { comicGenreLabel, comicKindLabel } from '@/lib/comics/labels';
import { ComicCard } from '@/components/comics/ComicCard';
import { Pagination } from '@/components/anime/Pagination';

/**
 * Каталог комиксов (P4). Только чтение публичных представлений comic_public_*
 * через anon REST; если Supabase не настроен или вьюхи недоступны — честное
 * пустое состояние вместо ошибки.
 */
export const dynamic = 'force-dynamic';

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const BASE_TITLE = 'Комиксы — манга, манхва, маньхуа и вебтуны';
const BASE_DESCRIPTION =
  'Каталог комиксов AniNova: манга, манхва, маньхуа, вебтуны и ваншоты, связанные с аниме. Фильтры по типу и жанру, поиск по названию.';

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const params = parseComicsListParams(await searchParams);
  const hasFilters = Boolean(params.q || params.kind || params.genre);
  const result = await listComics(params);
  const indexable = result.available && result.items.length > 0 && !hasFilters;
  return {
    title: hasFilters ? 'Поиск по комиксам' : BASE_TITLE,
    description: BASE_DESCRIPTION,
    alternates: { canonical: '/comics' },
    ...(indexable ? {} : { robots: { index: false, follow: true } }),
  };
}

export default async function ComicsPage({ searchParams }: Props) {
  const params = parseComicsListParams(await searchParams);
  const [result, facets] = await Promise.all([listComics(params), getComicsFacets()]);
  const hasFilters = Boolean(params.q || params.kind || params.genre);

  const hrefFor = (patch: Partial<typeof params>): string => {
    const next = { ...params, page: 1, ...patch };
    const p = new URLSearchParams();
    if (next.q) p.set('q', next.q);
    if (next.kind) p.set('kind', next.kind);
    if (next.genre) p.set('genre', next.genre);
    if (next.page > 1) p.set('page', String(next.page));
    const s = p.toString();
    return `/comics${s ? `?${s}` : ''}`;
  };
  const pageHref = (page: number) => hrefFor({ page });

  const kindCounts = new Map(facets.kinds.map((k) => [k.kind, k.work_count]));
  const genreFacets = facets.genres;
  const genreList =
    params.genre && !genreFacets.some((g) => g.genre === params.genre)
      ? [{ genre: params.genre, work_count: 0 }, ...genreFacets]
      : genreFacets;

  return (
    <div className="container catalog-layout comics-catalog">
      <div className="catalog-main">
        <header className="page-head">
          <h1>Комиксы</h1>
          <p>Манга, манхва, маньхуа, вебтуны и ваншоты, связанные с аниме-каталогом.</p>
          <form method="GET" action="/comics" className="catalog-searchrow" role="search">
            <input
              className="input"
              type="search"
              name="q"
              defaultValue={params.q}
              placeholder="Название комикса…"
              aria-label="Поиск по комиксам"
              maxLength={COMICS_MAX_QUERY_LENGTH}
            />
            {params.kind ? <input type="hidden" name="kind" value={params.kind} /> : null}
            {params.genre ? <input type="hidden" name="genre" value={params.genre} /> : null}
            <button className="btn btn--primary btn--md" type="submit">
              Найти
            </button>
          </form>
        </header>

        {result.available ? (
          <p className="comics-summary" data-testid="comics-summary">
            Найдено: <strong>{result.total}</strong>
            {hasFilters ? ' по выбранным фильтрам' : ''}
          </p>
        ) : null}

        {hasFilters ? (
          <div className="chips comics-active-chips" data-testid="comics-active-filters">
            {params.q ? (
              <Link className="chip is-active" href={hrefFor({ q: '' })}>
                Поиск: «{params.q}» ✕
              </Link>
            ) : null}
            {params.kind ? (
              <Link className="chip is-active" href={hrefFor({ kind: '' })}>
                {comicKindLabel(params.kind)} ✕
              </Link>
            ) : null}
            {params.genre ? (
              <Link className="chip is-active" href={hrefFor({ genre: '' })}>
                {comicGenreLabel(params.genre)} ✕
              </Link>
            ) : null}
          </div>
        ) : null}

        {!result.available ? (
          <div className="empty-state" data-testid="comics-unavailable">
            <h2>Каталог комиксов пока недоступен</h2>
            <p>
              Публичные данные комиксов сейчас не загружены. Это не ошибка страницы — попробуйте зайти позже или вернитесь к
              аниме-каталогу.
            </p>
            <Link className="btn btn--outline btn--md" href="/catalog">
              Каталог аниме
            </Link>
          </div>
        ) : result.items.length ? (
          <div className="comics-grid" data-testid="comics-grid">
            {result.items.map((item) => (
              <ComicCard key={item.id} item={item} />
            ))}
          </div>
        ) : hasFilters ? (
          <div className="empty-state" data-testid="comics-no-results">
            <h2>Ничего не нашлось</h2>
            <p>Попробуйте изменить запрос или снять фильтры.</p>
            <Link className="btn btn--primary btn--md" href="/comics">
              Сбросить фильтры
            </Link>
          </div>
        ) : (
          <div className="empty-state" data-testid="comics-empty">
            <h2>Каталог комиксов пока пуст</h2>
            <p>Работы и главы появятся здесь, как только будут подтверждены источники и права.</p>
          </div>
        )}

        <Pagination page={result.page} pages={result.pages} href={pageHref} />
      </div>

      <aside className="catalog-side" aria-label="Фильтры комиксов">
        <form method="GET" action="/comics" className="filters-side" data-testid="comics-filters">
          {params.q ? <input type="hidden" name="q" value={params.q} /> : null}
          {params.genre ? <input type="hidden" name="genre" value={params.genre} /> : null}

          <div className="filters-side__block">
            <span className="field__label">Тип</span>
            <div className="checks">
              {COMIC_KINDS.map((k) => (
                <label key={k} className="check">
                  <input type="radio" name="kind" value={k} defaultChecked={params.kind === k} />
                  <span>
                    {comicKindLabel(k)}
                    {kindCounts.get(k) ? <em> {kindCounts.get(k)}</em> : null}
                  </span>
                </label>
              ))}
              <label className="check">
                <input type="radio" name="kind" value="" defaultChecked={!params.kind} />
                <span>Все</span>
              </label>
            </div>
          </div>

          <div className="filters-side__block">
            <span className="field__label">Жанр</span>
            <div className="comics-side-genres">
              <Link
                className={`comic-facet-link ${!params.genre ? 'is-active' : ''}`}
                href={hrefFor({ genre: '' })}
                aria-current={!params.genre ? 'true' : undefined}
              >
                <span>Все жанры</span>
              </Link>
              {genreList.map((g) => {
                const active = params.genre === g.genre;
                return (
                  <Link
                    key={g.genre}
                    className={`comic-facet-link ${active ? 'is-active' : ''}`}
                    href={hrefFor({ genre: active ? '' : g.genre })}
                    aria-current={active ? 'true' : undefined}
                    data-testid="comics-genre-facet"
                  >
                    <span>{comicGenreLabel(g.genre)}</span>
                    <em>{g.work_count}</em>
                  </Link>
                );
              })}
            </div>
          </div>

          <div className="filters-side__actions">
            <button className="btn btn--primary btn--md" type="submit">
              Применить
            </button>
            <Link className="btn btn--ghost btn--md" href="/comics">
              Сброс
            </Link>
          </div>
        </form>
      </aside>
    </div>
  );
}
