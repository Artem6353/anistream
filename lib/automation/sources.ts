/**
 * Направление C: адаптеры источников релиз-автоматизации.
 *
 * Аниме читается из реального каталога (loadTitles / titles.json / public.titles).
 * Комиксы на базе направления A не имеют публичных таблиц/вьюх/маршрутов, поэтому
 * адаптер ЧЕСТНО возвращает { available: false } — релиз-события комиксов не
 * выдумываются. Для тестов и будущей интеграции есть фабрика из строк.
 */
import { loadTitles } from '@/lib/catalog';
import type { Title } from '@/lib/types';
import type { AnimeReleaseInput, ComicsReleaseInput } from './releases';

export interface AnimeReleaseSource {
  source: 'catalog';
  available: boolean;
  titles: AnimeReleaseInput[];
}

export interface ComicsReleaseSource {
  source: 'comics';
  available: boolean;
  reason: string | null;
  works: ComicsReleaseInput[];
}

function toAnimeInput(t: Title): AnimeReleaseInput {
  return {
    slug: t.slug,
    title: t.ru || t.romaji || t.slug,
    romaji: t.romaji ?? null,
    en: t.en ?? null,
    type: t.type,
    status: t.status,
    year: t.year ?? null,
    episodes: t.episodes ?? null,
    episodesReleased: t.episodesReleased ?? null,
    epdates: (t.epdates as Record<string, number> | undefined) ?? null,
    airing: t.airing ?? null,
    hidden: Boolean(t.hidden),
  };
}

/** Реальный источник аниме; параметр titles позволяет тестам подставить фикстуры. */
export function loadAnimeReleaseSource(titles?: readonly Title[]): AnimeReleaseSource {
  try {
    const raw = titles ?? loadTitles();
    return { source: 'catalog', available: true, titles: raw.map(toAnimeInput) };
  } catch {
    return { source: 'catalog', available: false, titles: [] };
  }
}

export const COMICS_RELEASE_UNAVAILABLE_REASON = 'comics_catalog_not_available';

/** Адаптер комиксов: на базе A публичного каталога комиксов нет — гейт закрыт. */
export function loadComicsReleaseSource(): ComicsReleaseSource {
  return { source: 'comics', available: false, reason: COMICS_RELEASE_UNAVAILABLE_REASON, works: [] };
}

/** Фабрика источника комиксов из строк (для тестов/будущих адаптеров). */
export function comicsReleaseSourceFromRows(rows: readonly ComicsReleaseInput[]): ComicsReleaseSource {
  return { source: 'comics', available: true, reason: null, works: [...rows] };
}
