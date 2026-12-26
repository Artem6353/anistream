import { NextResponse } from 'next/server';
import { COMICS_CACHE_CONTROL, listComics } from '@/lib/comics/data';
import { parseComicsListParams } from '@/lib/comics/query';

/** Лента каталога комиксов (read-only, anon REST поверх comic_public_catalog). */
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const params = parseComicsListParams(new URL(request.url).searchParams);
  try {
    const result = await listComics(params);
    return NextResponse.json(
      {
        available: result.available,
        items: result.items,
        total: result.total,
        page: result.page,
        pageSize: result.pageSize,
        pages: result.pages,
        hasMore: result.hasMore,
        query: params,
      },
      { headers: { 'Cache-Control': COMICS_CACHE_CONTROL } },
    );
  } catch (error) {
    return NextResponse.json(
      { error: 'comics', message: error instanceof Error ? error.message : 'unknown error' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
