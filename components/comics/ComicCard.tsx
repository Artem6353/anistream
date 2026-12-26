import Link from 'next/link';
import { PosterArt } from '@/components/anime/PosterArt';
import { comicKindLabel, comicRoleLabel } from '@/lib/comics/labels';
import type { ComicCatalogItem } from '@/lib/comics/types';

/** Карточка каталога комиксов (серверный компонент: только ссылка и обложка). */
export function ComicCard({ item }: { item: ComicCatalogItem }) {
  const role = comicRoleLabel(item.role);
  const meta = [item.publication_year ? String(item.publication_year) : null, comicKindLabel(item.kind)].filter(Boolean).join(' · ');
  return (
    <article className="comic-card" data-testid="comic-card">
      <Link className="comic-card__media" href={`/comics/${item.slug}`} aria-label={item.title_ru} tabIndex={-1}>
        <PosterArt src={item.cover_url} seed={item.slug} initials={item.title_ru.slice(0, 1).toUpperCase()} alt={`Обложка: ${item.title_ru}`} width={200} />
        <span className="comic-card__kind">{comicKindLabel(item.kind)}</span>
      </Link>
      <Link className="comic-card__title" href={`/comics/${item.slug}`}>
        {item.title_ru}
      </Link>
      <span className="comic-card__meta">{meta}</span>
      {role && item.role !== 'related' ? <span className="comic-card__role">{role}</span> : null}
    </article>
  );
}
