/* Серверная обёртка с metadata; объяснимая гибридная подборка — components/social/RecommendationsClient. */
import type { Metadata } from 'next';
import { sectionRobots } from '@/lib/section-index';
import { RecommendationsClient } from '@/components/social/RecommendationsClient';
import '../../social-platform.css';

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: 'Рекомендации для вас',
    description: 'Персональные рекомендации аниме на AniNova: объяснимые причины подбора, обратная связь и честный детерминированный алгоритм.',
    alternates: { canonical: '/feed/recommended' },
    robots: await sectionRobots('reviews'),
    openGraph: { type: 'website', url: '/feed/recommended', locale: 'ru_RU', siteName: 'AniNova' },
  };
}

export default function RecommendedPage() {
  return <RecommendationsClient />;
}
