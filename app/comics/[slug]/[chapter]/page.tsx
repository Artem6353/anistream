import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ChapterActions } from '@/components/comics/ChapterActions';
import { HostedImagesReader } from '@/components/comics/HostedImagesReader';
import { HostedTextReader } from '@/components/comics/HostedTextReader';
import { IconChevronLeft, IconChevronRight } from '@/components/ui/icons';
import {
  getComicChapter,
  getComicChapterPages,
  getComicChapterText,
  getComicEmbedOrigins,
} from '@/lib/comics/data';
import { isAllowedEmbedUrl } from '@/lib/comics/embed';
import { isValidComicSlug, isUuid } from '@/lib/comics/query';
import { comicChapterContentLabel, comicChapterLabel, comicVolumeLabel } from '@/lib/comics/labels';
import type { ComicChapter } from '@/lib/comics/types';

/**
 * Страница чтения главы: /comics/<slug работы>/<UUID главы>.
 *
 *   external_link   — кнопка перехода на сайт источника (новая вкладка);
 *   permitted_embed — iframe ТОЛЬКО если origin источника в COMICS_EMBED_FRAME_ORIGINS
 *                     (тот же список попадает в CSP frame-src), иначе панель со ссылкой;
 *   licensed_hosted — чтение на сайте (GB-16): постраничные изображения
 *                     (comic_public_chapter_pages → /api/comics/pages/<id>) или
 *                     текст главы/новеллы (comic_public_chapter_texts) с прогрессом;
 *   иной режим/нет контента — честное сообщение, что чтение недоступно.
 */
export const dynamic = 'force-dynamic';

interface Props {
  params: Promise<{ slug: string; chapter: string }>;
}

const NOT_FOUND_META: Metadata = {
  title: 'Глава не найдена',
  robots: { index: false, follow: true },
};

function chapterLabel(ch: ComicChapter): string {
  return comicChapterLabel(ch);
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, chapter } = await params;
  if (!isValidComicSlug(slug) || !isUuid(chapter)) return NOT_FOUND_META;
  const view = await getComicChapter(slug, chapter);
  if (!view.work || !view.chapter) return NOT_FOUND_META;
  const { work, chapter: ch } = view;
  const label = chapterLabel(ch);
  return {
    title: `${work.title_ru} — ${label}`,
    description: ch.title_ru
      ? `${label} «${work.title_ru}» — ${ch.title_ru}. Чтение на AniNova.`
      : `${label} «${work.title_ru}»: чтение на AniNova.`,
    alternates: { canonical: `/comics/${work.slug}/${ch.id}` },
    /* Страница чтения не содержит оригинального контента (ссылка/iframe источника) — noindex. */
    robots: { index: false, follow: true },
  };
}

export default async function ComicChapterPage({ params }: Props) {
  const { slug, chapter: chapterId } = await params;
  if (!isValidComicSlug(slug) || !isUuid(chapterId)) notFound();

  const view = await getComicChapter(slug, chapterId);
  if (!view.available) {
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
  const work = view.work;
  const ch = view.chapter;
  if (!work || !ch) notFound();

  const origins = getComicEmbedOrigins();
  const isEmbed = ch.reading_mode === 'permitted_embed';
  const isExternal = ch.reading_mode === 'external_link';
  const isHosted = ch.reading_mode === 'licensed_hosted';
  const embedAllowed = isEmbed && !!ch.reading_url && isAllowedEmbedUrl(ch.reading_url, origins);
  const label = chapterLabel(ch);
  const sourceName = ch.source_name?.trim() || null;

  /* Hosted-глава: контент читается только из публичных представлений без storage_path. */
  const hostedType = isHosted ? ch.content_type : null;
  const hostedPages = hostedType === 'images' ? await getComicChapterPages(ch.id) : [];
  const hostedText = hostedType === 'text' ? await getComicChapterText(ch.id) : null;
  const hostedReady = (hostedType === 'images' && hostedPages.length > 0) || (hostedType === 'text' && !!hostedText);

  const volume = ch.volume_text?.trim() || (typeof ch.volume_number === 'number' ? comicVolumeLabel(ch.volume_number) : '');
  const contentLabel =
    hostedType === 'images' && hostedPages.length > 0 ? `${hostedPages.length} стр.` : comicChapterContentLabel(ch);
  const metaParts = [volume, contentLabel, ch.language ? ch.language.toUpperCase() : ''].filter(Boolean);

  const nextHref = view.next ? `/comics/${work.slug}/${view.next.id}` : null;
  const nextLabel = view.next ? chapterLabel(view.next) : null;

  const attribution = ch.attribution_text?.trim() || (sourceName ? `Источник: ${sourceName}.` : '');

  return (
    <div className="container comics-page">
      <nav className="comics-breadcrumbs" aria-label="Хлебные крошки">
        <Link href="/">Главная</Link>
        <span aria-hidden="true">/</span>
        <Link href="/comics">Комиксы</Link>
        <span aria-hidden="true">/</span>
        <Link href={`/comics/${work.slug}`}>{work.title_ru}</Link>
        <span aria-hidden="true">/</span>
        <span className="comics-breadcrumbs__current" aria-current="page">
          {label}
        </span>
      </nav>

      <header className="comic-reader-head">
        <span className="comic-reader-head__work">
          <Link href={`/comics/${work.slug}`}>{work.title_ru}</Link>
        </span>
        <h1 data-testid="comic-reader-title">
          {label}
          {ch.title_ru ? ` — ${ch.title_ru}` : ''}
        </h1>
        {metaParts.length ? <p className="comic-reader-head__meta">{metaParts.join(' · ')}</p> : null}
      </header>

      {hostedType === 'images' && hostedPages.length > 0 ? (
        <HostedImagesReader
          chapterId={ch.id}
          slug={work.slug}
          chapterLabel={label}
          pages={hostedPages}
          nextHref={nextHref}
          nextLabel={nextLabel}
        />
      ) : null}

      {hostedType === 'text' && hostedText ? (
        <HostedTextReader
          chapterId={ch.id}
          slug={work.slug}
          text={hostedText}
          nextHref={nextHref}
          nextLabel={nextLabel}
        />
      ) : null}

      {isHosted && !hostedReady ? (
        <div className="comic-reader__frame" data-testid="comic-reader-unavailable">
          <div className="comic-reader__fallback">
            <h2>Материалы главы пока недоступны</h2>
            <p>Страницы или текст этой главы не загрузились. Загляните позже.</p>
          </div>
        </div>
      ) : null}

      {embedAllowed && ch.reading_url ? (
        <div className="comic-reader__frame" data-testid="comic-embed-frame">
          <iframe
            src={ch.reading_url}
            title={`${work.title_ru} — ${label}`}
            loading="lazy"
            referrerPolicy="no-referrer"
            allow="fullscreen"
          />
        </div>
      ) : null}

      {isEmbed && !embedAllowed ? (
        <div className="comic-reader__frame" data-testid="comic-embed-fallback">
          <div className="comic-reader__fallback">
            <h2>Встроенное чтение недоступно</h2>
            <p>
              {ch.reading_url
                ? `Источник${sourceName ? ` «${sourceName}»` : ''} не входит в список сайтов, разрешённых для встраивания. Откройте главу на сайте источника.`
                : 'Для этой главы не указана ссылка на источник чтения.'}
            </p>
          </div>
        </div>
      ) : null}

      {isExternal && !ch.reading_url ? (
        <div className="comic-reader__frame" data-testid="comic-reader-unavailable">
          <div className="comic-reader__fallback">
            <h2>Ссылка на чтение пока недоступна</h2>
            <p>Источник главы не указал рабочую ссылку. Загляните позже.</p>
          </div>
        </div>
      ) : null}

      {!isEmbed && !isExternal && !isHosted ? (
        <div className="comic-reader__frame" data-testid="comic-reader-unavailable">
          <div className="comic-reader__fallback">
            <h2>Источник чтения пока недоступен</h2>
            <p>Для этой главы ещё не настроен подтверждённый источник чтения.</p>
          </div>
        </div>
      ) : null}

      {isExternal && ch.reading_url ? (
        <ChapterActions
          chapterId={ch.id}
          slug={work.slug}
          mode="external_link"
          href={ch.reading_url}
          sourceName={sourceName}
          showMarkButton={false}
        />
      ) : null}

      {isEmbed && ch.reading_url ? (
        <ChapterActions
          chapterId={ch.id}
          slug={work.slug}
          mode="permitted_embed"
          href={ch.reading_url}
          sourceName={sourceName}
          showMarkButton
        />
      ) : null}

      {attribution ? (
        <p className="comic-reader__attribution" data-testid="comic-attribution">
          {attribution}
        </p>
      ) : null}

      <nav className="comic-reader__nav" aria-label="Соседние главы">
        {view.prev ? (
          <Link
            className="btn btn--outline btn--md comic-reader__nav-link"
            href={`/comics/${work.slug}/${view.prev.id}`}
            rel="prev"
            data-testid="comic-prev"
          >
            <IconChevronLeft size={16} />
            <span>{chapterLabel(view.prev)}</span>
          </Link>
        ) : (
          <span className="comic-reader__nav-spacer" />
        )}
        <Link className="btn btn--ghost btn--md" href={`/comics/${work.slug}`}>
          Все главы
        </Link>
        {view.next ? (
          <Link
            className="btn btn--outline btn--md comic-reader__nav-link"
            href={`/comics/${work.slug}/${view.next.id}`}
            rel="next"
            data-testid="comic-next"
          >
            <span>{chapterLabel(view.next)}</span>
            <IconChevronRight size={16} />
          </Link>
        ) : (
          <span className="comic-reader__nav-spacer" />
        )}
      </nav>
    </div>
  );
}
