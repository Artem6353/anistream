import type { Metadata } from 'next';
import { sectionRobots } from '@/lib/section-index';
import { isValidKind, isValidWorkId } from '@/lib/account/library';
import { normalizeSort, type ReviewSort } from '@/lib/social/validation';
import { ReviewsHub } from '@/components/social/ReviewsHub';
import '../social-platform.css';

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: 'Отзывы и оценки',
    description: 'Отзывы и оценки аниме и комиксов на AniNova: рейтинги, реакции, комментарии и скрытые спойлеры.',
    alternates: { canonical: '/reviews' },
    robots: await sectionRobots('reviews'),
    openGraph: { type: 'website', url: '/reviews', locale: 'ru_RU', siteName: 'AniNova' },
  };
}

export const dynamic = 'force-dynamic';

export default async function ReviewsPage({
  searchParams,
}: {
  searchParams: Promise<{ kind?: string; work_id?: string; sort?: string }>;
}) {
  const sp = await searchParams;
  const kind = isValidKind(sp.kind) ? sp.kind : 'anime';
  const workId = isValidWorkId(sp.work_id) ? sp.work_id.trim() : '';
  const sort: ReviewSort = normalizeSort(sp.sort);
  return <ReviewsHub initialKind={kind} initialWorkId={workId} initialSort={sort} />;
}
