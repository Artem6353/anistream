import type { EpisodeSource, EpisodeSources } from '@/lib/providers/types';

/**
 * Честный расчёт доступности серий (P2, GB-01).
 *
 * Раньше `/api/availability/[slug]` помечал `synth` ВСЕ серии 1..total, если у тайтла
 * находилась хоть одна кэшированная запись CVH/AniBoom, а при наличии `shikimori.id`
 * все остальные серии становились `guess` — без проверки, сколько серий провайдер
 * реально подтвердил. Это завышало доступность (зелёные/жёлтые точки у серий, которых
 * у провайдера может не быть).
 *
 * Теперь:
 *  - `cache` — прямой ответ провайдера именно за эту серию;
 *  - `synth` — серия в пределах подтверждённого диапазона CVH/AniBoom: максимум из
 *    `episodesCount` (провайдер сам сообщил число серий) и номеров серий, на которые
 *    провайдер уже отдал прямой ответ. Без подтверждённого диапазона `synth` не ставится;
 *  - `guess` (CVH-пул озвучек по shikimori id) — только для серии 1 и только когда
 *    у тайтла нет ни одного подтверждённого диапазона CVH/AniBoom: shikimori id
 *    номинально указывает на сам тайтл, но не подтверждает наличие остальных серий.
 *    Если провайдер подтвердил диапазон N, серии сверх N честно получают `none`;
 *  - `none` — всё остальное.
 */

export type AvailabilityKind = 'cache' | 'synth' | 'guess' | 'none';

/** Провайдеры, чьи embed-URL синтезируются заменой номера серии (lib/providers/url.ts). */
const SYNTH_PROVIDERS = new Set(['cvh', 'aniboom']);

/** Без подтверждённого диапазона `guess` допускается только для первой серии. */
export const GUESS_WITHOUT_EVIDENCE_MAX_EP = 1;

export type AvailabilitySource = Pick<
  EpisodeSource,
  'providerId' | 'id' | 'episodesCount' | 'guessed' | 'synthesized'
>;

export interface AvailabilityEntry {
  episode: number;
  sources: Pick<EpisodeSources, 'sources'> | null | undefined;
}

export interface AvailabilityInput {
  /** Сколько серий вышло (releasedCountFor). */
  total: number;
  entries: AvailabilityEntry[];
  /** shikimori id тайтла: нужен для CVH-подбора пулом озвучек. */
  shikimoriId?: number | null;
}

/** Копия правила lib/providers/cache.ts#isDirectProviderSource (без импорта тяжёлого кэша). */
function isDirectSource(s: AvailabilitySource): boolean {
  return (
    s.providerId !== 'demo' &&
    !s.guessed &&
    !s.synthesized &&
    !(typeof s.id === 'string' && /:s\d+$/.test(s.id))
  );
}

export function computeAvailability({ total, entries, shikimoriId }: AvailabilityInput): Record<number, AvailabilityKind> {
  const directEpisodes = new Set<number>();
  /** До какой серии (включительно) провайдер подтвердил наличие серий (синтез по шаблону). */
  let confirmedUpTo = 0;

  for (const entry of entries ?? []) {
    const ep = Number(entry?.episode);
    if (!Number.isInteger(ep) || ep < 1) continue;
    for (const s of entry.sources?.sources ?? []) {
      if (!s) continue;
      const direct = isDirectSource(s);
      if (direct) directEpisodes.add(ep);
      if (!direct || !SYNTH_PROVIDERS.has(s.providerId)) continue;
      /* Свидетельство — только прямой ответ провайдера: номер серии, за которую он
         реально ответил, и (если провайдер сообщил) общее число серий. Синтезированные
         и подобранные записи доказательством не считаются вовсе. */
      const reported = Number.isFinite(s.episodesCount) && (s.episodesCount as number) > 0
        ? Math.trunc(s.episodesCount as number)
        : 0;
      const upTo = Math.max(reported, ep);
      if (upTo > confirmedUpTo) confirmedUpTo = upTo;
    }
  }

  const canGuess = Boolean(shikimoriId && Number.isFinite(shikimoriId) && shikimoriId > 0);
  const limit = Math.max(0, Math.trunc(Number.isFinite(total) ? total : 0));
  const episodes: Record<number, AvailabilityKind> = {};
  for (let ep = 1; ep <= limit; ep++) {
    if (directEpisodes.has(ep)) episodes[ep] = 'cache';
    else if (ep <= confirmedUpTo) episodes[ep] = 'synth';
    else if (canGuess && confirmedUpTo === 0 && ep <= GUESS_WITHOUT_EVIDENCE_MAX_EP) episodes[ep] = 'guess';
    else episodes[ep] = 'none';
  }
  return episodes;
}
