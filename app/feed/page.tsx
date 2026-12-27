/* Серверная обёртка с metadata; лента подписок реализована в components/social/FeedClient. */
import type { Metadata } from 'next';
import { sectionRobots } from '@/lib/section-index';
import { FeedClient } from '@/components/social/FeedClient';
import '../social-platform.css';

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: 'Лента активности',
    description: 'Лента активности подписок AniNova: какие серии смотрят и что обсуждают участники сообщества.',
    alternates: { canonical: '/feed' },
    robots: await sectionRobots('feed'),
    openGraph: { type: 'website', url: '/feed', locale: 'ru_RU', siteName: 'AniNova' },
  };
}

export default function FeedPage() {
  return <FeedClient />;
}
