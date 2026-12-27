import { NextResponse } from 'next/server';
import { COMICS_CACHE_CONTROL, getComicDetail } from '@/lib/comics/data';
import { isValidComicSlug } from '@/lib/comics/query';

/** Карточка комикса: работа, главы, алиасы, авторы, связи, адаптации. */
export const dynamic = 'force-dynamic';

export async function GET(_request: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  if (!isValidComicSlug(slug)) {
    return NextResponse.json({ error: 'bad slug' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
  try {
    const detail = await getComicDetail(slug);
    if (!detail.available) {
      return NextResponse.json({ error: 'comics_unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    if (!detail.work) {
      return NextResponse.json({ error: 'not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json(detail, { headers: { 'Cache-Control': COMICS_CACHE_CONTROL } });
  } catch (error) {
    return NextResponse.json(
      { error: 'comics', message: error instanceof Error ? error.message : 'unknown error' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
