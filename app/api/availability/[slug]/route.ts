import { NextResponse } from 'next/server';
import { getTitle } from '@/lib/catalog';
import { cacheEntriesForSlug } from '@/lib/providers/cache';
import { releasedCountFor } from '@/lib/episode-data';
import { titleHasSources } from '@/lib/episode-sources';
import { computeAvailability } from '@/lib/availability';
import { DATA_REVALIDATE } from '@/lib/cache-policy';

/** Доступность серий: cache (прямой ответ провайдера) | synth (шаблон CVH/AniBoom)
 *  | guess (подбор пулом озвучек) | none.
 *
 *  Аудит 2026-10 (ТЗ 1.6.4): раньше `guess`/`demo` рисовали зелёную точку у каждой
 *  серии — на проде у «Ван-Пис» все 24 «серии» выглядели доступными, хотя ни один URL
 *  не был получен от провайдера. Теперь:
 *   - длина списка = число ВЫШЕДШИХ серий (lib/episodes.ts), а не заглушка 24;
 *   - `demo` больше не выдаётся за источник: нет записи → 'none';
 *   - дополнительно возвращается `verified` — есть ли у тайтла подтверждённый источник
 *     (таблица episode_sources со статусом ok, иначе кэш прямых резолвов).
 *
 *  P2, GB-01: сам расчёт вынесен в lib/availability.ts#computeAvailability —
 *  `synth` только в пределах подтверждённого провайдером диапазона серий,
 *  `guess` — только первая серия и только без подтверждённого диапазона.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const title = getTitle(slug);
  if (!title) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const total = (await releasedCountFor(title)) ?? 0;
  const entries = await cacheEntriesForSlug(slug);
  const episodes = computeAvailability({ total, entries, shikimoriId: title.shikimori?.id ?? null });
  /* У маршрута собственный s-maxage=600: сохраняем прежнюю свежесть проверки (600 с),
     не опуская при этом ISR страниц серий (там titleHasSources кэшируется на сутки). */
  const verified = await titleHasSources(title, { revalidate: DATA_REVALIDATE.availability });
  /* Аудит 01.10, итерация 2: роут читает searchParams → это dynamic-FUNCTION,
     revalidate=600 на таких не работает (зонд: x-vercel-cache MISS на повторах),
     а край уважает s-maxage в ответе функции. Поэтому: без revalidate, с явным
     s-maxage+SWR — CDN кэширует по полному URL (ключ = набор слагов). */
  return NextResponse.json(
    { slug, episodes, verified, total },
    { headers: { 'Cache-Control': 'public, s-maxage=600, stale-while-revalidate=60' } },
  );
}
