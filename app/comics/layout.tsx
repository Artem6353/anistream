import type { ReactNode } from 'react';
import './comics.css';

/** Раздел «Комиксы»: только публичные представления comic_public_* (read-only). */
export default function ComicsLayout({ children }: { children: ReactNode }) {
  return <div className="comics-shell">{children}</div>;
}
