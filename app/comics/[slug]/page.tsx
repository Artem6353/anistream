import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PosterArt } from '@/components/anime/PosterArt';
import { ChapterList } from '@/components/comics/ChapterList';
import { JsonLd, breadcrumbsLd } from '@/components/system/JsonLd';
import { getProvidersConfig } from '@/lib/config/providers.config';
import { getComicDetail } from '@/lib/comics/data';
import { isValidComicSlug } from '@/lib/comics/query';
import {
  comicAdaptationDirectionLabel,
  comicAliasTypeLabel,
  comicCreditRoleLabel,
  comicGenreLabel,
  comicKindLabel,
  comicRelationLabel,
  comicReleaseLabel,
  comicRoleLabel,
  comicStatusLabel,
} from '@/lib/comics/labels';

/** Карточка комикса (P4): только публичные представления comic_public_*. */
export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ slug: string }>;
}

const NOT_FOUND_META: Metadata = {
  title: 'Комикс не найден',
  robots: { index: false, follow: true },
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  if (!isValidComicSlug(slug)) return NOT_FOUND_META;
  const detail = await getComicDetail(slug);
  if (!detail.available) return { title: 'Комиксы', robots: { index: false, follow: true } };
  const work = detail.work;
  if (!work) return NOT_FOUND_META;

  const kind = comicKindLabel(work.kind);
  const desc =
    (work.description_ru ?? '').trim().slice(0, 160) ||
    `${kind} «${work.title_ru}»: главы, создатели и связанные аниме на AniNova.`;
  const url = `/comics/${work.slug}`;
  return {
    title: `${work.title_ru} — ${kind}`,
    description: desc,
    alternates: { canonical: url },
    openGraph: {
      type: 'website',
      url,
      locale: 'ru_RU',
      siteName: 'AniNova',
      title: work.title_ru,
      description: desc,
      ...(work.cover_url ? { images: [work.cover_url] } : {}),
    },
  };
}

export default async function ComicPage({ params }: Props) {
  const { slug } = await params;
  if (!isValidComicSlug(slug)) notFound();

  const detail = await getComicDetail(slug);
  if (!detail.available) {
    return (
      <div className="container comics-page">
        <div className="empty-state" data-testid="comics-unavailable">
          <h2>Каталог комиксов пока недоступен</h2>
          <p>Публичные данные комиксов сейчас не загружены. Попробуйте зайти позже.</p>
          <Link className="btn btn--outline btn--md" href="/catalog">
            Каталог аниме
          </Link>
        </div>
      </div>
    );
  }
  const work = detail.work;
  if (!work) notFound();

  const release = comicReleaseLabel(work.release_date, work.release_date_precision, work.publication_year);
  const status = comicStatusLabel(work.publishing_status);
  const role = comicRoleLabel(work.role);
  const kind = comicKindLabel(work.kind);
  const base = getProvidersConfig().site.url;

  const facts: Array<{ label: string; value: string }> = [
    { label: 'Тип', value: kind },
    { label: status && work.publishing_status !== 'unknown' ? 'Статус' : '', value: status && work.publishing_status !== 'unknown' ? status : '' },
    { label: 'Выход', value: release ?? '' },
    { label: 'Томов', value: work.volumes_known ? String(work.volumes_known) : '' },
    { label: 'Глав', value: work.total_chapters_known ? String(work.total_chapters_known) : '' },
    { label: 'Аниме-адаптаций', value: work.source_anime_count > 0 ? String(work.source_anime_count) : '' },
  ].filter((f) => f.value);

  return (
    <div className="container comics-page">
      <JsonLd data={breadcrumbsLd(base, [{ name: 'Комиксы', href: '/comics' }, { name: work.title_ru }])} />

      <nav className="comics-breadcrumbs" aria-label="Хлебные крошки">
        <Link href="/">Главная</Link>
        <span aria-hidden="true">/</span>
        <Link href="/comics">Комиксы</Link>
        <span aria-hidden="true">/</span>
        <span className="comics-breadcrumbs__current" aria-current="page">
          {work.title_ru}
        </span>
      </nav>

      <article className="comic-detail">
        <div className="comic-detail__cover">
          <PosterArt
            src={work.cover_url}
            seed={work.slug}
            initials={work.title_ru.slice(0, 1).toUpperCase()}
            alt={`Обложка: ${work.title_ru}`}
            width={240}
            eager
          />
        </div>

        <div className="comic-detail__info">
          <div className="comics-chips">
            <span className="chip">{kind}</span>
            {status && work.publishing_status !== 'unknown' ? <span className="chip">{status}</span> : null}
            {role && work.role !== 'related' ? <span className="chip">{role}</span> : null}
          </div>

          <h1 className="comic-detail__title">{work.title_ru}</h1>

          {work.description_ru ? <p className="comic-detail__desc">{work.description_ru}</p> : null}

          {work.genres.length ? (
            <div className="comics-tags" aria-label="Жанры">
              {work.genres.map((g) => (
                <Link key={g} className="chip" href={`/comics?genre=${encodeURIComponent(g)}`}>
                  {comicGenreLabel(g)}
                </Link>
              ))}
            </div>
          ) : null}

          {facts.length ? (
            <dl className="comics-facts">
              {facts.map((f) => (
                <div key={f.label}>
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}

          {detail.aliases.length ? (
            <section aria-label="Другие названия">
              <h2 className="field__label">Другие названия</h2>
              <ul className="comics-list">
                {detail.aliases.map((a, i) => (
                  <li key={`${a.alias}-${i}`}>
                    <span>{a.alias}</span>
                    {comicAliasTypeLabel(a.alias_type) ? (
                      <span className="comics-list__role">{comicAliasTypeLabel(a.alias_type)}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {detail.credits.length ? (
            <section aria-label="Создатели">
              <h2 className="field__label">Создатели</h2>
              <ul className="comics-list">
                {detail.credits.map((c, i) => (
                  <li key={`${c.name}-${c.role}-${i}`}>
                    <span>{c.name}</span>
                    {comicCreditRoleLabel(c.role) ? (
                      <span className="comics-list__role">{comicCreditRoleLabel(c.role)}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </article>

      <ChapterList slug={work.slug} chapters={detail.chapters} volumes={detail.volumes} />

      {detail.adaptations.length ? (
        <section className="comics-section" aria-label="Экранизации">
          <h2>Экранизации</h2>
          <ul className="comics-list">
            {detail.adaptations.map((a) => (
              <li key={a.animeId}>
                <Link href={`/anime/${a.slug}`}>{a.titleRu}</Link>
                {comicAdaptationDirectionLabel(a.direction) ? (
                  <span className="comics-list__role">{comicAdaptationDirectionLabel(a.direction)}</span>
                ) : null}
                {a.relationType && a.relationType !== 'ADAPTED_FROM' ? (
                  <span className="comics-list__role">{comicRelationLabel(a.relationType)}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {detail.relations.length ? (
        <section className="comics-section" aria-label="Связанные работы">
          <h2>Связанные работы</h2>
          <div className="comics-related">
            {detail.relations.map((r) => (
              <Link
                key={`${r.related_work_id}-${r.relation_type}`}
                className="comics-related__item"
                href={`/comics/${r.slug}`}
                data-testid="comic-related-item"
              >
                <span className="comics-related__cover">
                  <PosterArt
                    src={r.cover_url}
                    seed={r.slug}
                    initials={(r.title_ru ?? r.slug).slice(0, 1).toUpperCase()}
                    alt={`Обложка: ${r.title_ru ?? r.slug}`}
                    width={48}
                  />
                </span>
                <span className="comics-related__text">
                  <span className="comics-related__title">{r.title_ru ?? r.slug}</span>
                  <span className="comics-related__meta">
                    {[comicRelationLabel(r.relation_type), r.kind ? comicKindLabel(r.kind) : '', r.publication_year ? String(r.publication_year) : '']
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
              </Link>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
