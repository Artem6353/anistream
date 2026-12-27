import { loadTitles } from '@/lib/catalog';
import type { RecoCandidate } from './engine';

/** Кандидаты-аниме из реального каталога: без скрытых DMCA и ещё не вышедших тайтлов. */
export function animeCandidates(): RecoCandidate[] {
  const titles = loadTitles();
  const out: RecoCandidate[] = [];
  for (const t of titles) {
    if (!t || !t.slug || t.hidden === true) continue;
    if (t.status === 'upcoming') continue;
    out.push({
      kind: 'anime',
      id: t.slug,
      title: t.ru || t.romaji || t.slug,
      genres: Array.isArray(t.genres) ? t.genres : [],
      score: typeof t.score === 'number' ? t.score : 0,
      popularity: typeof t.favourites === 'number' ? t.favourites : 0,
      year: t.year ?? null,
      poster: t.poster ?? null,
    });
  }
  return out;
}

/**
 * Комиксы для рекомендаций: только публичная проекция с подтверждёнными правами,
 * русским текстом и публикацией. На базе направления B публичных комикс-views нет
 * (они принадлежат ветке Comics), поэтому адаптер явно возвращает пустой список,
 * а не читает служебные таблицы. Гейты проверяются в comicsCandidatesFromPublic.
 */
export function loadComicsCandidates(): { candidates: RecoCandidate[]; available: boolean } {
  return { candidates: [], available: false };
}
