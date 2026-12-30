import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Comics · пайплайн',
  description: 'Внутренняя админка Comics-пайплайна AniNova.',
  robots: { index: false, follow: false },
};

/** Сессия проверяется в каждом page (loadComicsAdmin), layout только оформляет. */
export default function AdminComicsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="container" style={{ paddingTop: 24, paddingBottom: 48 }}>
      <nav
        aria-label="Разделы админки Comics"
        style={{ display: 'flex', gap: 16, fontSize: 13, marginBottom: 12, flexWrap: 'wrap' }}
      >
        <Link href="/admin/comics">Очередь Comics</Link>
        <Link href="/admin">Старая админка</Link>
      </nav>
      {children}
    </div>
  );
}