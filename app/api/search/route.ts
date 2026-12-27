import { NextResponse } from 'next/server';
import { searchCatalogQuery } from '@/lib/catalog';
import { catalogSearchV2CacheKey, readThroughJsonCache } from '@/lib/catalog-cache';
import type { SearchSort } from '@/lib/search';

export const revalidate = 0;

const SORTS = new Set<SearchSort>(['relevance', 'pop', 'score', 'new', 'az']);

/**
 * JSON-поиск v2: командная палитра и внешние интеграции.
 *
 * Параметры: q, limit (1..20, по умолчанию 8), page, type, genre (повторяемый
 * или через запятую), status, year (2024 или 2010-2020), sort (relevance|pop|
 * score|new|az). Ответ обратно совместим с v1: { q, items } + total/page/pages.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const sp = url.searchParams;
  const q = (sp.get('q') ?? '').trim();

  /* Аудит 30.09 (P2-17): limit=abc → NaN → пустой ответ; sanitize + границы. */
  const rawLimit = Number.parseInt(sp.get('limit') ?? '8', 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(20, Math.max(1, rawLimit)) : 8;
  const rawPage = Number.parseInt(sp.get('page') ?? '1', 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;

  const genres = sp
    .getAll('genre')
    .flatMap((g) => g.split(','))
    .map((g) => g.trim())
    .filter(Boolean);
  const type = sp.get('type')?.trim() || undefined;
  const status = sp.get('status')?.trim() || undefined;
  const year = sp.get('year')?.trim() || undefined;
  const sortRaw = sp.get('sort')?.trim() ?? '';
  const sort = SORTS.has(sortRaw as SearchSort) ? (sortRaw as SearchSort) : undefined;

  const hasCriteria = Boolean(q || genres.length || type || status || year);
  /* P5: готовая выдача кэшируется в Redis (TTL 5 мин, ключ catalog:search:v2:<hash>
     под префиксом пространства). В ключ входят ВСЕ критерии выдачи, чтобы разные
     фильтры/сортировки/страницы не смешивались. Redis недоступен/не настроен →
     обычный расчёт (read-through сам делает fallback). */
  const result = hasCriteria
    ? await readThroughJsonCache(catalogSearchV2CacheKey({ q, genres, type, status, year, sort, page, limit }), () =>
        searchCatalogQuery({ q, genres, type, status, year, sort, page, perPage: limit }),
      )
    : null;

  const items = (result?.items ?? []).map((t) => ({
    slug: t.slug,
    ru: t.ru,
    romaji: t.romaji,
    year: t.year,
    score: t.score,
    poster: t.poster,
    type: t.type,
    status: t.status,
    href: `/anime/${t.slug}`,
  }));

  return NextResponse.json({
    q,
    items,
    total: result?.total ?? 0,
    page: result?.page ?? 1,
    pages: result?.pages ?? 1,
    limit,
  });
}
