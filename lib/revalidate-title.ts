/**
 * Точечная инвалидация ISR после скрытия/показа тайтла (P0: Vercel ISR Writes, 2026-12).
 *
 * Было: revalidatePath('/anime/<slug>') + revalidatePath('/', 'layout').
 * Второй вызов инвалидирует ВСЕ страницы под корневым layout (≈780 пререндеренных
 * маршрутов + on-demand страницы серий): после каждого скрытия следующий посетитель
 * запускал лавину регенераций — ISR Write Units, Fluid Active CPU, Fast Origin Transfer.
 *
 * Теперь инвалидируются только страницы, которые действительно показывают тайтл:
 * сама страница тайтла, главная, каталог, индексы, топ/сезоны/расписание/подборки
 * и жанровые страницы именно его жанров. Список детерминирован, без дублей;
 * ошибка инвалидации одной страницы не мешает остальным (ISR-запись всё равно
 * истечёт по своему revalidate).
 */

/** Общие срезы каталога, где может появиться/исчезнуть скрытый тайтл. */
export const CATALOG_INVALIDATION_PATHS = [
  '/',
  '/catalog',
  '/genres',
  '/top',
  '/season',
  '/schedule',
  '/collections',
] as const;

export interface TitleInvalidationInput {
  slug: string;
  genres?: readonly string[] | null;
}

/** Детерминированный список путей для revalidatePath (без дублей, с сортировкой жанров). */
export function titleInvalidationPaths(input: TitleInvalidationInput): string[] {
  const slug = String(input.slug ?? '').trim();
  const paths = new Set<string>(CATALOG_INVALIDATION_PATHS);
  if (slug) paths.add('/anime/' + slug);
  const genres = [...new Set((input.genres ?? []).map((g) => String(g ?? '').trim().toLowerCase()).filter(Boolean))].sort();
  for (const g of genres) paths.add('/genre/' + g);
  return [...paths];
}

/**
 * Вызывает revalidate для каждого пути ровно один раз. Возвращает применённые пути.
 * Никогда не бросает: сбой инвалидации не должен ломать уже выполненную модерацию.
 */
export function revalidateTitleChange(
  revalidate: (path: string) => void,
  input: TitleInvalidationInput,
): { paths: string[]; failed: string[] } {
  const paths = titleInvalidationPaths(input);
  const failed: string[] = [];
  for (const p of paths) {
    try {
      revalidate(p);
    } catch {
      failed.push(p);
    }
  }
  return { paths, failed };
}
