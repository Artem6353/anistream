/**
 * Точечная инвалидация ISR после скрытия/показа тайтла (P0: Vercel ISR Writes, 2026-12).
 *
 * Было: revalidatePath('/anime/<slug>') + revalidatePath('/', 'layout').
 * Второй вызов инвалидирует ВСЕ страницы под корневым layout (≈780 пререндеренных
 * маршрутов + on-demand страницы серий): после каждого скрытия следующий посетитель
 * запускал лавину регенераций — ISR Write Units, Fluid Active CPU, Fast Origin Transfer.
 *
 * Теперь инвалидируются только страницы, которые действительно показывают тайтл:
 * сама страница тайтла, главная, каталог, индексы, топ/сезоны/расписание/подборки,
 * жанровые страницы именно его жанров и динамические маршруты каталога
 * (/genre/[slug], /genre/[slug]/[page], /season/[slug]) — они вызываются со вторым
 * аргументом 'page', иначе Next 16 не инвалидирует пререндеренные страницы паттерна.
 * Список детерминирован, без дублей (ключ — путь + тип); ошибка инвалидации одной
 * страницы не мешает остальным (ISR-запись всё равно истечёт по своему revalidate).
 */

/** Второй аргумент revalidatePath. Только 'page': широкая layout-инвалидация запрещена. */
export type RevalidationType = 'page';

export interface InvalidationTarget {
  path: string;
  /**
   * Передаётся вторым аргументом revalidatePath. Обязателен для динамических
   * паттернов ('[slug]'): без 'page' Next пишет warning и вызов не имеет эффекта.
   * Для литеральных путей не задаётся — вызов идёт с одним аргументом, как раньше.
   */
  type?: RevalidationType;
}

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

/**
 * Динамические маршруты каталога, зависящие от флага hidden:
 *  - /genre/[slug]        — первая страница жанра (любого жанра);
 *  - /genre/[slug]/[page] — отсортированные и пагинированные страницы жанра;
 *  - /season/[slug]       — сезонные подборки.
 *
 * Next 16.4.6 (revalidatePath → тег NEXT_CACHE_IMPLICIT_TAG_ID + path + '/page')
 * сопоставляет паттерн с route module page ('/genre/[slug]/page' и т.д.) и
 * инвалидирует все пререндеренные страницы этого маршрута — только если передан
 * type = 'page'. Литерал '/genre/<g>' инвалидирует одну конкретную страницу и
 * пагинацию не покрывает, поэтому паттерны нужны отдельно.
 */
export const DYNAMIC_INVALIDATION_TARGETS: readonly InvalidationTarget[] = [
  { path: '/genre/[slug]', type: 'page' },
  { path: '/genre/[slug]/[page]', type: 'page' },
  { path: '/season/[slug]', type: 'page' },
];

export interface TitleInvalidationInput {
  slug: string;
  genres?: readonly string[] | null;
}

/** Детерминированный список литеральных путей для revalidatePath (без дублей, с сортировкой жанров). */
export function titleInvalidationPaths(input: TitleInvalidationInput): string[] {
  const slug = String(input.slug ?? '').trim();
  const paths = new Set<string>(CATALOG_INVALIDATION_PATHS);
  if (slug) paths.add('/anime/' + slug);
  const genres = [...new Set((input.genres ?? []).map((g) => String(g ?? '').trim().toLowerCase()).filter(Boolean))].sort();
  for (const g of genres) paths.add('/genre/' + g);
  return [...paths];
}

/** Ключ дедупликации: путь + тип (литерал и динамический паттерн — разные цели). */
function targetKey(t: InvalidationTarget): string {
  return (t.type ?? '') + ':' + t.path;
}

/** Полный список целей инвалидации: литералы (без type) + динамические паттерны (type='page'). */
export function titleInvalidationTargets(input: TitleInvalidationInput): InvalidationTarget[] {
  const targets: InvalidationTarget[] = titleInvalidationPaths(input).map((path) => ({ path }));
  const seen = new Set(targets.map(targetKey));
  for (const target of DYNAMIC_INVALIDATION_TARGETS) {
    const key = targetKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ path: target.path, type: target.type });
  }
  return targets;
}

/** Сигнатура revalidatePath из next/cache (принимает 'page' | 'layout'); нашему коду нужен только 'page'. */
export type RevalidateTitleFn = (path: string, type?: RevalidationType) => void;

/**
 * Вызывает revalidate для каждой цели ровно один раз (динамические паттерны — с 'page').
 * Возвращает пути целей и пути, на которых вызов бросил исключение.
 * Никогда не бросает: сбой инвалидации не должен ломать уже выполненную модерацию.
 */
export function revalidateTitleChange(
  revalidate: RevalidateTitleFn,
  input: TitleInvalidationInput,
): { paths: string[]; failed: string[] } {
  const targets = titleInvalidationTargets(input);
  const failed: string[] = [];
  for (const target of targets) {
    try {
      if (target.type) revalidate(target.path, target.type);
      else revalidate(target.path);
    } catch {
      failed.push(target.path);
    }
  }
  return { paths: targets.map((t) => t.path), failed };
}
